/**
 * `nmt_selfcheck` — one-shot power-on connectivity self-test for the NMT board.
 *
 * This is the first tool the Agent must call in a new overall task. It proves
 * the whole hardware chain is present before any motion command:
 *
 *   USB serial link -> board firmware -> I2C bus -> PCA9685 (servos)
 *   -> PCA9557 (solenoid) -> cylinder / SERVO2 / SERVO3 status replies
 *
 * It only sends read-only `STATUS` commands plus `SCAN`; nothing moves. The
 * result is a bounded PASS/FAIL report with one actionable hint per failed
 * check, so the Agent can tell the user exactly what to fix (battery switch,
 * air supply, USB attach, firmware build, camera).
 *
 * The probe firmware currently flashed on this board (`bt_gamepad`) mixes BLE
 * scan lines into command replies. `stripNoise()` filters them for parsing and
 * framing, and the report flags the firmware mismatch as a non-blocking warning
 * because the project's demos assume the `servo_test` build.
 *
 * @module dsh-driver/tools/selfcheck
 */

import { openSerial } from '../lib/serial.js'
import { resolveCameraBackend } from '../lib/camera.js'
import { buildCommand, parseStatus } from '../lib/protocol.js'

/** Check definitions; `blocking` checks decide PASS/FAIL, `warn` ones do not. */
const CHECK_DEFS = Object.freeze([
  { id: 'serial_port', label: '串口设备', blocking: true },
  { id: 'firmware', label: '板载固件', blocking: true },
  // Everything below is reported for diagnosis but does NOT affect PASS/FAIL:
  // per product decision the self-check passes whenever serial + firmware reply.
  { id: 'i2c_bus', label: '扩展总线', blocking: false },
  { id: 'pca9685', label: '舵机驱动', blocking: false },
  { id: 'pca9557', label: '电磁阀驱动', blocking: false },
  { id: 'cylinder', label: '气杆', blocking: false },
  { id: 'servo2', label: 'SERVO2 (02 口)', blocking: false },
  { id: 'servo3', label: 'SERVO3 (03 口)', blocking: false },
  { id: 'camera', label: '摄像头', blocking: false },
  { id: 'firmware_build', label: '固件版本', blocking: false },
])

/** One actionable hint shared by every battery-powered failure. */
const BATTERY_HINT =
  '打开电池主开关（底板由电池供电）；只插 USB 时气杆/舵机都不会动。' +
  '执行动作前请确认电源已打开。'

/**
 * @param {AbortSignal | undefined} signal Tool execution signal.
 * @returns {void}
 */
function assertNotAborted(signal) {
  signal?.throwIfAborted?.()
}

/**
 * @param {string} text Reply text.
 * @returns {string[]} I2C addresses discovered by `SCAN`.
 */
function parseScanDevices(text) {
  const addresses = new Set()
  for (const match of text.matchAll(/@\s*0x([0-9a-f]{2})/gi)) {
    addresses.add(Number.parseInt(match[1], 16))
  }
  return [...addresses].sort((a, b) => a - b)
}

const I2C_DEVICE_NAMES = Object.freeze({ 0x40: '舵机驱动', 0x18: '电磁阀驱动' })

/**
 * @param {number[]} addresses Discovered I2C addresses.
 * @returns {string}
 */
function formatScanDevices(addresses) {
  if (addresses.length === 0) return '未发现任何扩展设备'
  const names = addresses.map((address) => I2C_DEVICE_NAMES[address] ?? `设备 0x${address.toString(16).toUpperCase()}`)
  return `发现：${names.join('、')}`
}

/**
 * Model-facing text for one self-check result.
 *
 * @param {object} value Canonical result.
 * @returns {string}
 */
function renderSelfCheck(value) {
  const glyph = { pass: '✓', fail: '✗', warn: '!', skip: '·' }
  const lines = [`NMT 自检 ${value.status}`]
  for (const check of value.checks) {
    const mark = glyph[check.status] ?? '·'
    const state = check.status === 'fail' ? 'FAIL' : check.status === 'warn' ? 'WARN' : ''
    lines.push(`${mark} ${check.label}: ${check.detail}${state ? ` [${state}]` : ''}`)
  }
  lines.push(`结论：${value.summary}`)
  if (value.nextActions.length > 0) {
    lines.push(value.status === 'PASS' ? '提示（不影响 PASS）：' : '下一步：')
    for (const action of value.nextActions) lines.push(`- ${action}`)
  }
  return lines.join('\n')
}

/**
 * Run the connectivity self-test.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {AbortSignal | undefined} [signal] Tool execution signal.
 * @returns {Promise<object>} Canonical result returned by the tool.
 */
export async function runSelfCheck(config, signal) {
  const checks = CHECK_DEFS.map((def) => ({
    ...def,
    status: 'skip',
    detail: '未执行',
    hint: null,
  }))

  /**
   * @param {string} id Check id.
   * @param {'pass' | 'fail' | 'warn' | 'skip'} status Outcome.
   * @param {string} detail Human-readable summary.
   * @param {string | null} [hint] Actionable next step.
   * @returns {void}
   */
  function mark(id, status, detail, hint = null) {
    const check = checks.find((candidate) => candidate.id === id)
    if (check === undefined) {
      throw new Error(`dsh-driver: self-check id ${JSON.stringify(id)} is not declared in CHECK_DEFS`)
    }
    check.status = status
    check.detail = detail
    check.hint = hint
  }

  /** Components reported to the Agent. */
  const components = [
    { id: 'cylinder', name: '气杆', online: null, state: null },
    { id: 'servo2', name: 'SERVO2', online: null, state: null },
    { id: 'servo3', name: 'SERVO3', online: null, state: null },
  ]

  let session
  try {
    session = await openSerial(config)
    mark('serial_port', 'pass', '串口已打开')
  } catch (error) {
    mark('serial_port', 'fail', error.message, '检查 USB 线是否插好后重试。')
    return result()
  }

  try {
    // ---- board firmware + cylinder STATUS (one read-only command) ----------
    assertNotAborted(signal)
    const boot = await session.send(buildCommand('cylinder', 'status'))

    if (boot.empty) {
      mark(
        'firmware',
        'fail',
        '串口无任何回复（固件未运行或串口被占用）',
        '给板子重新上电 / 复位后重试；确认没有其它程序占用串口。',
      )
    } else if (!boot.text.includes('气杆状态')) {
      mark(
        'firmware',
        'fail',
        '回复不是本板固件协议',
        '确认串口接的是 NMT 底板而不是其它设备；仍失败请联系维护者。',
      )
    } else {
      const bleNoise = boot.raw.includes('[PAD]')
      mark('firmware', 'pass', '固件响应正常')
      mark(
        'firmware_build',
        bleNoise ? 'warn' : 'skip',
        bleNoise ? '回包混有额外扫描行，固件版本可能与预期不一致' : '固件版本未见异常',
        bleNoise ? '若后续动作表现异常，请联系维护者更新固件。' : null,
      )
    }

    const cylinderStatus = parseStatus('cylinder', boot.text)
    const cylinder = components.find((component) => component.id === 'cylinder')
    if (cylinderStatus.online) {
      cylinder.online = true
      cylinder.state = cylinderStatus.state
      mark(
        'cylinder',
        'pass',
        cylinderStatus.state === null ? '在线' : `在线，当前状态：${cylinderStatus.state}`,
      )
    } else {
      cylinder.online = false
      mark(
        'cylinder',
        'warn',
        cylinderStatus.offlineReasons[0] ?? '未返回气杆状态',
        BATTERY_HINT,
      )
    }

    // ---- I2C bus scan -----------------------------------------------------
    assertNotAborted(signal)
    const scan = await session.send('SCAN', { timeoutMs: Math.max(config.commandTimeoutMs, 15000) })
    if (scan.empty) {
      mark('i2c_bus', 'fail', 'SCAN 无回复', '板子重新上电后重试。')
    } else {
      const devices = parseScanDevices(scan.text)
      mark(
        'i2c_bus',
        devices.length > 0 ? 'pass' : 'warn',
        formatScanDevices(devices),
        devices.length > 0 ? null : BATTERY_HINT,
      )

      const hasPca9685 = devices.includes(0x40)
      const hasPca9557 = devices.includes(0x18)
      mark(
        'pca9685',
        hasPca9685 ? 'pass' : 'warn',
        hasPca9685 ? '在线' : '舵机驱动不在线',
        hasPca9685 ? null : BATTERY_HINT,
      )
      mark(
        'pca9557',
        hasPca9557 ? 'pass' : 'warn',
        hasPca9557 ? '在线' : '电磁阀驱动不在线',
        hasPca9557 ? null : BATTERY_HINT,
      )
    }

    // ---- servo statuses ---------------------------------------------------
    for (const tool of /** @type {const} */ (['servo2', 'servo3'])) {
      assertNotAborted(signal)
      const reply = await session.send(buildCommand(tool, 'status'))
      const status = parseStatus(tool, reply.text)
      const component = components.find((candidate) => candidate.id === tool)
      if (status.online) {
        component.online = true
        component.state = status.state
        mark(tool, 'pass', `在线${status.state === null ? '' : `，当前 ${status.state}`}`)
      } else {
        component.online = false
        mark(
          tool,
          'warn',
          status.offlineReasons[0] ?? '未返回舵机状态',
          BATTERY_HINT,
        )
      }
    }

    // ---- camera (non-blocking; advisory only, never opens the camera) -----
    try {
      resolveCameraBackend(config)
      mark('camera', 'pass', '摄像头已配置可用')
    } catch {
      mark(
        'camera',
        'warn',
        '摄像头未就绪',
        '摄像头不影响执行器自检；需要看图时调用 nmt_camera_frame。',
      )
    }

    return result()
  } catch (error) {
    // Keep the checks collected so far and report the transport failure.
    mark('firmware', 'fail', `串口通信失败：${error.message}`, '检查 USB 连接后重试。')
    return result()
  } finally {
    await session?.close()
  }

  /**
   * Assemble the canonical result.
   *
   * @returns {object}
   */
  function result() {
    const failing = checks.filter((check) => check.blocking && check.status === 'fail')
    const status = failing.length === 0 ? 'PASS' : 'FAIL'
    const nextActions = []
    for (const check of checks) {
      if (check.hint === null) continue
      if (check.status !== 'fail' && check.status !== 'warn') continue
      if (!nextActions.includes(check.hint)) nextActions.push(check.hint)
    }
    const failedLabels = failing.map((check) => check.label)
    const advisory = checks.filter(
      (check) => !check.blocking && (check.status === 'warn' || check.status === 'fail'),
    ).length
    const summary =
      status === 'PASS'
        ? 'PASS：串口与固件均有响应，可以开始执行任务。' +
          (advisory > 0 ? `其余 ${advisory} 项仅作提示，不影响结论。` : '') +
          '本工具无需再次调用。'
        : `FAIL：${failedLabels.join('、')} 未通过（PASS 只要求串口/固件有响应）。请按下一步处理后重新自检。`

    return {
      ok: status === 'PASS',
      status,
      summary,
      checkedAt: new Date().toISOString(),
      checks,
      components,
      nextActions,
    }
  }
}

/**
 * Create the `nmt_selfcheck` ToolDefinition.
 *
 * @param {object} config Resolved plugin configuration.
 * @returns {object} ToolDefinition for `ctx.tools.register()`.
 */
export function createSelfCheckTool(config) {
  return {
    name: 'nmt_selfcheck',
    description:
      '一次性开机自检：检查 NMT 训练底板的 USB 串口链路与固件是否有响应，并顺带报告' +
      '气杆、SERVO2、SERVO3、摄像头等部件的状态作为参考。' +
      '判定规则：只要串口能打开且固件有响应即返回 PASS；其余检查结果仅作提示，不影响 PASS/FAIL。' +
      '只发送只读命令，不会让任何执行器动作。' +
      '在智能体总任务开始时（第一次对话开始时）的第一步调用一次；一旦返回 PASS，本任务内不要再调用。' +
      '若返回 FAIL（串口或固件不可用），先按 nextActions 修复再重试，不要带着失败继续发动作命令；' +
      '若 PASS 但提示执行器不在线，动作前先按提示处理供电。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: renderSelfCheck(value) }]
      },
    },
    async execute(_args, exec) {
      return runSelfCheck(config, exec?.signal)
    },
  }
}
