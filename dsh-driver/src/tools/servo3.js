/**
 * `nmt_servo3` — SERVO3 absolute-angle control in the observer's frame.
 *
 * The rod (气杆) is driven by the servo on board port `03` (PCA9685 ch2, 50 Hz,
 * 500–2500 µs = 0–180°). This tool exposes an *observer-clockwise* angle:
 *
 *   observer 0°   = 复位 / 正前方
 *   observer 90°  = 侧向（观察者视角顺时针四分之一圈）
 *   observer 180° = 正后方（观察者视角顺时针半圈）
 *
 * 标定不再硬编码在本文件：观察者角度 ↔ 舵机代码的三点映射（min / reset /
 * max，相邻点线性插值）统一由 `config/servo-calibration.json` 提供，经
 * `src/lib/servo-calibration.js` 加载校验，nmt-web 与 Harness 插件共用同一
 * 份配置与同一个换算模块。重新安装舵机 / 调零位 / 缩行程时只改 JSON，再
 * 重载插件即可；当前量程与配置版本见每次工具返回的 `calibration` 字段。
 *
 * 本机当前标定（2026-11-27 重新安装舵机后实测，当晚修正零点）：
 *   θ = 0°（复位/正前方）→ 舵机代码 0°（500 µs / 102 ticks）
 *   θ = 180°（正后方）→ 舵机代码 180°（2500 µs / 512 ticks）
 *   1:1；复位位是量程下端，逆时针无行程。
 *
 * The tool talks to the firmware's *raw* channel commands instead of the
 * `SV3 ...` state machine: the firmware constants `SV3_RESET_DEG = 65` /
 * `SV3_ROT_DEG = 90` (65°/155°) were calibrated for an earlier horn mounting
 * and no longer match the physical forward direction, so `SV3 RESET` would
 * command a wrong angle. `SET 2 <deg>` is exact, general and needs no reflash.
 *
 * Idempotency is implemented host-side (the firmware's `SET` always rewrites
 * the PWM register): the tool first reads the channel register and only sends
 * `SET` when the target tick differs from the current one.
 *
 * Like `nmt_cylinder`, this is an execution tool: no `nmt_selfcheck` is needed
 * before a move; the port is opened lazily inside `execute()`.
 *
 * @module dsh-driver/tools/servo3
 */

import { openSerial } from '../lib/serial.js'
import {
  SERVO3_CHANNEL,
  buildReadChannelCommand,
  buildSetAngleCommand,
  parseChannelRead,
  parseSetAngleReply,
} from '../lib/protocol.js'
import {
  PWM,
  degToPulseUs,
  getServoCalibration,
  pulseUsToTicks,
  ticksToServoDeg,
} from '../lib/servo-calibration.js'

/**
 * 当前标定下 SERVO3 的角度量程；配置无效时为 null（调用方禁止动作）。
 *
 * @returns {{ minAngle: number, maxAngle: number, resetAngle: number } | null}
 */
function servo3Range() {
  return getServoCalibration().servo3
}

/**
 * 本机/board 常量（不含标定；标定见 config/servo-calibration.json，
 * 角度量程请以 `getServoCalibration()` 为准）。
 */
export const SERVO3_GEOMETRY = Object.freeze({
  channel: SERVO3_CHANNEL,
  /** Board port silkscreen label. */
  port: '03',
  minUs: PWM.minUs,
  maxUs: PWM.maxUs,
  pwmPeriodUs: PWM.pwmPeriodUs,
  tickCount: PWM.tickCount,
})

/** Actions the tool accepts. */
export const SERVO3_ACTIONS = Object.freeze(['status', 'reset', 'rotate'])

/** Model-facing action labels. */
const ACTION_LABELS = Object.freeze({
  status: '读取当前位置',
  reset: '回到复位位（观察者视角复位角，正前方）',
  rotate: '顺时针旋转到指定观察者视角角度',
})

/** One actionable hint per failure class. */
const HINTS = Object.freeze({
  offline:
    '打开电池主开关（舵机由电池供电）；只插 USB 时舵机不会动。打开开关后直接重试本工具即可。',
  supply: '若命令显示成功但气杆不动：检查舵机供电与 03 口插头；仍不行请重新执行一次 rotate/reset。',
  timeout: '串口响应超时：检查 USB 连接，确认没有其它程序占用串口，然后重试。',
  parse: '固件回复无法解析：请联系维护者；此时不要继续连发动作命令。',
  mismatch: '写入后回读不一致：请联系维护者。',
})

/**
 * @param {AbortSignal | undefined} signal Tool execution signal.
 * @returns {void}
 */
function assertNotAborted(signal) {
  signal?.throwIfAborted?.()
}

export { degToPulseUs, pulseUsToTicks }

/**
 * Observer clockwise angle → servo code（按当前标定线性插值后取整）。
 * 量程校验由调用方负责；标定无效时抛错（调用方已提前拦截）。
 *
 * @param {number} deg Observer angle (0 = 复位/正前方).
 * @returns {number} Servo code in degrees.
 */
export function observerAngleToServoDeg(deg) {
  return getServoCalibration().servo3.toServoDeg(deg)
}

/**
 * Servo code → observer clockwise angle.
 *
 * @param {number} deg Servo code in degrees.
 * @returns {number | null} Observer angle in degrees.
 */
export function servoDegToObserverAngle(deg) {
  const softwareDeg = getServoCalibration().servo3.toSoftwareDeg(deg)
  // Normalize -0 (rounding of a tick read-back at the 500 µs end) to 0.
  if (softwareDeg === null) return null
  return softwareDeg === 0 ? 0 : Math.round(softwareDeg)
}

/**
 * 12-bit tick → angle in the observer's frame, or null when the channel has no
 * PWM output (register 0 or the full-off bit). Rounded to whole degrees: the
 * tick quantization is ~0.09°, well below the servo's mechanical accuracy.
 *
 * @param {number} ticks OFF register value.
 * @returns {number | null} Observer angle in degrees, or null.
 */
export function ticksToObserverAngle(ticks) {
  const deg = ticksToServoDeg(ticks)
  return deg === null ? null : servoDegToObserverAngle(deg)
}

/**
 * Target tick for an observer angle.
 *
 * @param {number} deg Observer angle.
 * @returns {number}
 */
export function observerAngleToTicks(deg) {
  return pulseUsToTicks(degToPulseUs(observerAngleToServoDeg(deg)))
}

/**
 * Execute one SERVO3 action.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {'status' | 'reset' | 'rotate'} action One of SERVO3_ACTIONS.
 * @param {object} [options]
 * @param {number} [options.angle] Observer-clockwise angle for `rotate`.
 * @param {AbortSignal | undefined} [signal] Tool execution signal.
 * @returns {Promise<object>} Canonical result.
 */
export async function runServo3Action(config, action, options = {}, signal) {
  const cal = getServoCalibration()
  const map = cal.servo3
  /** @type {any} */
  const result = {
    ok: false,
    action,
    outcome: 'failed',
    changed: null,
    requestedAngle: action === 'reset' ? (map?.resetAngle ?? 0) : null,
    currentAngle: null,
    targetAngle: null,
    message: '',
    nextActions: [],
  }

  /**
   * @param {string} hint Hint text.
   * @returns {void}
   */
  const addHint = (hint) => {
    if (!result.nextActions.includes(hint)) result.nextActions.push(hint)
  }

  const finish = () => result

  // ---- 标定无效：禁止任何舵机动作。 ----
  if (!cal.ok || map === null) {
    result.message = '舵机标定配置无效，已禁止动作'
    addHint('请联系维护者修复后重试。')
    return finish()
  }

  /** @type {{ command: string, targetTicks: number } | null} */
  let plan = null

  // ---- Validate the requested angle before touching the hardware. ----
  if (action === 'rotate') {
    const requested = Number(options.angle)
    if (!Number.isFinite(requested)) {
      result.message = `rotate 需要 angle 参数（观察者视角顺时针 ${map.minAngle}° ~ ${map.maxAngle}°）`
      addHint(`角度必须在量程 ${map.minAngle}° ~ ${map.maxAngle}° 内。`)
      return finish()
    }
    if (requested < map.minAngle || requested > map.maxAngle) {
      result.message = `角度超量程：请求 ${requested}°，可用范围 ${map.minAngle}° ~ ${map.maxAngle}°`
      addHint(`只接受 ${map.minAngle}° ~ ${map.maxAngle}°。`)
      return finish()
    }
    result.requestedAngle = Math.round(requested)
    result.targetAngle = result.requestedAngle
    plan = {
      command: buildSetAngleCommand(SERVO3_GEOMETRY.channel, map.toServoDeg(result.targetAngle)),
      targetTicks: observerAngleToTicks(result.targetAngle),
    }
  } else if (action === 'reset') {
    result.targetAngle = map.resetAngle
    plan = {
      command: buildSetAngleCommand(SERVO3_GEOMETRY.channel, map.toServoDeg(result.targetAngle)),
      targetTicks: observerAngleToTicks(result.targetAngle),
    }
  }

  assertNotAborted(signal)
  let session
  try {
    session = await openSerial(config)
  } catch (error) {
    result.message = error.message
    addHint(
      error.code === 'SERIAL_PORT_MISSING'
        ? '检查 USB 线是否插好后重试。'
        : '检查串口是否被其它程序占用，然后重试。',
    )
    return finish()
  }

  /** Read back the channel register; returns the parsed reply. */
  const readChannel = async () => {
    const reply = await session.send(buildReadChannelCommand(SERVO3_GEOMETRY.channel), {
      idleMs: config.commandIdleMs,
      timeoutMs: config.commandTimeoutMs,
    })
    if (reply.empty) {
      const read = parseChannelRead(reply.raw)
      read.online = false
      read.message = reply.timedOut ? '固件无响应：串口上没有收到任何字节' : '固件无响应：没有收到任何字节'
      return { reply, read }
    }
    return { reply, read: parseChannelRead(reply.raw) }
  }

  try {
    // ---- 1. Always start from a read-back so `status` is read-only and moves
    //         can be skipped when the target position is already satisfied.
    const { reply: readReply, read } = await readChannel()

    if (!read.online) {
      result.message = read.message ?? (readReply.timedOut ? '状态回复超时，只收到部分内容' : '状态回复无法解析')
      addHint(read.text.includes('不在线') ? HINTS.offline : readReply.timedOut ? HINTS.timeout : HINTS.parse)
      return finish()
    }

    result.currentAngle = ticksToObserverAngle(read.offTicks)

    if (action === 'status') {
      result.ok = true
      result.outcome = 'status'
      result.message =
        result.currentAngle === null
          ? '当前位置未知：舵机无保持力（可能未上电）'
          : `当前位置 ${result.currentAngle}°（观察者视角，0°=正前方）`
      if (result.currentAngle === null) addHint(HINTS.supply)
      return finish()
    }

    // ---- 2. Idempotency: skip the write when the position already matches. ----
    if (read.offTicks === plan.targetTicks) {
      result.ok = true
      result.outcome = 'noop'
      result.changed = false
      result.message = `已在 ${result.targetAngle}°（观察者视角），未重复动作`
      return finish()
    }

    // ---- 3. Write the target angle once, then verify by reading the register. ----
    const setReply = await session.send(plan.command, {
      idleMs: config.commandIdleMs,
      timeoutMs: config.commandTimeoutMs,
    })
    const ack = parseSetAngleReply(setReply.raw)

    if (!ack.online) {
      result.message = ack.message ?? (setReply.timedOut ? '写入回复超时，只收到部分内容' : '写入回复无法解析')
      addHint(ack.text.includes('不在线') ? HINTS.offline : setReply.timedOut ? HINTS.timeout : HINTS.parse)
      return finish()
    }

    result.outcome = 'changed'
    result.changed = true
    result.message = ack.message ?? `已转到 ${result.targetAngle}°`

    if (ack.mismatch) {
      result.ok = false
      result.outcome = 'failed'
      result.message = `写入后回读不一致：${result.message}`
      addHint(HINTS.mismatch)
      return finish()
    }

    // Verify the register actually holds the target position.
    const { read: verify } = await readChannel()
    if (verify.online && verify.offTicks !== plan.targetTicks) {
      result.ok = false
      result.outcome = 'failed'
      result.message = '回读校验失败：实际位置与目标不一致'
      addHint(HINTS.mismatch)
      return finish()
    }

    result.ok = true
    addHint(HINTS.supply)
    return finish()
  } catch (error) {
    result.message = `串口通信失败：${error.message}`
    addHint(HINTS.timeout)
    return finish()
  } finally {
    await session?.close()
  }
}

/**
 * Human-readable position hint for notable angles.
 *
 * @param {number | null} deg Observer angle.
 * @returns {string} Hint appended to the rendered state line.
 */
function angleScene(deg) {
  if (deg === null) return ''
  const rounded = Math.round(deg)
  const map = servo3Range()
  if (map === null) return ''
  const mid = Math.round((map.minAngle + map.maxAngle) / 2)
  const scenes = {
    [map.resetAngle]: '正前方（复位）',
    [mid]: `顺时针 ${mid}°（侧面）`,
    [map.maxAngle]: '正后方（顺时针最大角）',
  }
  if (scenes[rounded] !== undefined) return ` —— ${scenes[rounded]}`
  return ` —— 观察者视角顺时针 ${rounded}°`
}

/**
 * Model-facing text for one SERVO3 result.
 *
 * @param {object} value Canonical result.
 * @returns {string}
 */
function renderServo3(value) {
  const headline = {
    status: '已读取位置',
    changed: '已执行（舵机已转动）',
    noop: '已在目标角度（未重复动作）',
    failed: '失败',
  }
  const lines = [`SERVO3 ${value.action}（${ACTION_LABELS[value.action] ?? value.action}） — ${headline[value.outcome] ?? '失败'}`]

  if (value.currentAngle !== null || value.outcome === 'status') {
    const angleText = value.currentAngle === null ? '未知（无保持力）' : `${value.currentAngle}°${angleScene(value.currentAngle)}`
    lines.push(`当前位置：${angleText}`)
  }
  if (value.targetAngle !== null && value.outcome !== 'noop') {
    lines.push(`目标角度：${value.targetAngle}°`)
  }
  if (value.outcome === 'changed') {
    lines.push('观察点：约 0.3~0.6 秒内到位；舵机持续保持位置（需电池供电）。')
  }
  if (value.message !== '') lines.push(`固件回复：${value.message}`)

  if (value.nextActions.length > 0) {
    lines.push(value.ok ? '提示：' : '下一步：')
    for (const action of value.nextActions) lines.push(`- ${action}`)
  }
  return lines.join('\n')
}

/**
 * Create the `nmt_servo3` ToolDefinition.
 *
 * @param {object} config Resolved plugin configuration.
 * @returns {object} ToolDefinition for `ctx.tools.register()`.
 */
export function createServo3Tool(config) {
  const map = servo3Range()
  const rangeText =
    map === null
      ? '（标定配置无效，动作被禁止）'
      : `观察者视角顺时针角度 θ（0=复位/正前方），量程 ${map.minAngle}° ~ ${map.maxAngle}°`
  return {
    name: 'nmt_servo3',
    description:
      '控制 NMT 训练底板 03 口舵机，使气杆绕竖直轴从复位位做观察者视角的顺时针旋转，无需先自检。' +
      `当前标定（${rangeText}）。` +
      'action: status=只读当前位置；reset=复位（观察者视角复位角）；rotate=转到指定 θ（需要 angle，须在量程内）。' +
      '已在目标角度时返回 noop，不动作。' +
      '动作需要电池主开关打开（舵机由电池供电）；命令成功但气杆不动时检查舵机供电与 03 口插头。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: [...SERVO3_ACTIONS],
          description:
            'status=读当前位置（只读）；reset=复位（观察者视角复位角，正前方）；rotate=转到 angle 指定的观察者视角角度。',
        },
        angle: {
          type: 'number',
          ...(map === null ? {} : { minimum: map.minAngle, maximum: map.maxAngle }),
          description:
            `rotate 必填：观察者视角顺时针角度（整数度），0=正前方复位。` +
            (map === null ? '当前标定无效，动作被禁止。' : `须在量程 ${map.minAngle}° ~ ${map.maxAngle}° 内。`),
        },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: renderServo3(value) }]
      },
    },
    async execute(args, exec) {
      const action = args?.action
      if (!SERVO3_ACTIONS.includes(action)) {
        throw new Error(
          `dsh-driver: nmt_servo3 action ${JSON.stringify(action)} is invalid; expected one of ${SERVO3_ACTIONS.join(', ')}`,
        )
      }
      if (action === 'rotate' && args?.angle === undefined) {
        throw new Error('dsh-driver: nmt_servo3 rotate requires the `angle` parameter')
      }
      return runServo3Action(config, action, { angle: args?.angle }, exec?.signal)
    },
  }
}
