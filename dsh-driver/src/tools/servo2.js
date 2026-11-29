/**
 * `nmt_servo2` — SERVO2 pitch control of the gripper in the observer's frame.
 *
 * The gripper at the front of the rod (气杆的夹爪) is driven by the servo on
 * board port `02` (PCA9685 ch1, 50 Hz, 500–2500 µs = 0–180°). This tool exposes
 * a *signed observer pitch angle* with the reset pose at 0:
 *
 *   observer  θ = 0  = 复位 / 夹爪抬平（正前方）
 *   observer  θ < 0  = 向下（负 = down，下限 = 下压极限）
 *   observer  θ > 0  = 向上（本机量程上限就是复位 0°）
 *
 * 标定不再硬编码在本文件：观察者角度 ↔ 舵机代码的三点映射（min / reset /
 * max，相邻点线性插值）统一由 `config/servo-calibration.json` 提供，经
 * `src/lib/servo-calibration.js` 加载校验，nmt-web 与 Harness 插件共用同一
 * 份配置与同一个换算模块。重新安装舵机 / 调零位 / 缩行程时只改 JSON，再
 * 重载插件即可；当前量程与配置版本见每次工具返回的 `calibration` 字段。
 *
 * 本机当前标定（2026-11-27 重新安装舵机后实测）：
 *   θ = 0°（复位/抬平）→ 舵机代码 180°（2500 µs / 512 ticks）
 *   θ = −80°（下压极限）→ 舵机代码 100°（1611 µs / 329 ticks）
 *   1:1，方向与旧标定相反（舵机代码增大 = 夹爪向上）。
 *
 * The tool talks to the firmware's *raw* channel commands instead of the
 * `SV2 ...` state machine: the firmware's NVS-calibrated reset/cw angles
 * (140°/60°) were calibrated for an earlier mounting, so `SV2 RESET` would
 * command a stale angle. `SET 1 <deg>` is exact, general and needs no reflash.
 *
 * Idempotency is implemented host-side (the firmware's `SET` always rewrites
 * the PWM register): the tool first reads the channel register and only sends
 * `SET` when the target tick differs from the current one.
 *
 * Like `nmt_cylinder`, this is an execution tool: no `nmt_selfcheck` is needed
 * before a move; the port is opened lazily inside `execute()`.
 *
 * @module dsh-driver/tools/servo2
 */

import { openSerial } from '../lib/serial.js'
import {
  SERVO2_CHANNEL,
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
 * 当前标定下 SERVO2 的角度量程；配置无效时为 null（调用方禁止动作）。
 *
 * @returns {{ minAngle: number, maxAngle: number, resetAngle: number } | null}
 */
function servo2Range() {
  return getServoCalibration().servo2
}

/**
 * 本机/board 常量（不含标定；标定见 config/servo-calibration.json，
 * 角度量程请以 `getServoCalibration()` 为准）。
 */
export const SERVO2_GEOMETRY = Object.freeze({
  channel: SERVO2_CHANNEL,
  /** Board port silkscreen label. */
  port: '02',
  minUs: PWM.minUs,
  maxUs: PWM.maxUs,
  pwmPeriodUs: PWM.pwmPeriodUs,
  tickCount: PWM.tickCount,
})

/** Actions the tool accepts. */
export const SERVO2_ACTIONS = Object.freeze(['status', 'reset', 'rotate'])

/** Model-facing action labels. */
const ACTION_LABELS = Object.freeze({
  status: '读取当前位置',
  reset: '回到复位位（观察者视角 0°，夹爪抬平）',
  rotate: '旋转到指定观察者视角俯仰角（0=抬平，负=下压）',
})

/** One actionable hint per failure class. */
const HINTS = Object.freeze({
  offline:
    '打开电池主开关（舵机由电池供电）；只插 USB 时舵机不会动。打开开关后直接重试本工具即可。',
  supply: '若命令显示成功但夹爪不动：检查舵机供电与 02 口插头；仍不行请重新执行一次 rotate/reset。',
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
 * Observer pitch angle → servo code（按当前标定线性插值后取整）。
 * 量程校验由调用方负责；标定无效时抛错（调用方已提前拦截）。
 *
 * @param {number} angle Observer angle, 0 = 复位/抬平, negative = 下压.
 * @returns {number} Servo code in degrees.
 */
export function observerAngleToServoDeg(angle) {
  return getServoCalibration().servo2.toServoDeg(angle)
}

/**
 * Servo code → observer pitch angle; null when the code is out of range.
 *
 * @param {number} deg Servo code in degrees.
 * @returns {number | null} Observer angle in degrees.
 */
export function servoDegToObserverAngle(deg) {
  const softwareDeg = getServoCalibration().servo2.toSoftwareDeg(deg)
  return softwareDeg === null ? null : Math.round(softwareDeg)
}

/**
 * 12-bit tick → observer angle, or null when the channel has no PWM output
 * (register 0 or the full-off bit). Rounded to whole degrees: the tick
 * quantization is ~0.09°, well below the servo's mechanical accuracy.
 *
 * @param {number} ticks OFF register value.
 * @returns {number | null} Observer angle in degrees, or null.
 */
export function ticksToObserverAngle(ticks) {
  const deg = ticksToServoDeg(ticks)
  return deg === null ? null : servoDegToObserverAngle(deg)
}

/**
 * Target tick for an observer pitch angle.
 *
 * @param {number} angle Observer angle.
 * @returns {number}
 */
export function observerAngleToTicks(angle) {
  return pulseUsToTicks(degToPulseUs(observerAngleToServoDeg(angle)))
}

/**
 * Execute one SERVO2 action.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {'status' | 'reset' | 'rotate'} action One of SERVO2_ACTIONS.
 * @param {object} [options]
 * @param {number} [options.angle] Signed observer angle for `rotate`.
 * @param {AbortSignal | undefined} [signal] Tool execution signal.
 * @returns {Promise<object>} Canonical result.
 */
export async function runServo2Action(config, action, options = {}, signal) {
  const cal = getServoCalibration()
  const map = cal.servo2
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

  /**
   * @param {number} angle Observer angle.
   * @returns {void}
   */
  const planTarget = (angle) => {
    result.targetAngle = angle
    plan = {
      command: buildSetAngleCommand(SERVO2_GEOMETRY.channel, map.toServoDeg(angle)),
      targetTicks: observerAngleToTicks(angle),
    }
  }

  // ---- Validate the requested angle before touching the hardware. ----
  if (action === 'rotate') {
    const requested = Number(options.angle)
    if (!Number.isFinite(requested)) {
      result.message = `rotate 需要 angle 参数（观察者视角俯仰角，0=复位/抬平、负=下压，${map.minAngle}°~${map.maxAngle}°）`
      addHint(`俯仰角必须落在 ${map.minAngle}° ~ ${map.maxAngle}° 之间。`)
      return finish()
    }
    if (requested > map.maxAngle) {
      result.message = `角度超量程：请求 ${requested}°，向上最多 ${map.maxAngle}°（复位/抬平上限）`
      addHint('再往上超过机械上限，夹爪不会再动。')
      return finish()
    }
    if (requested < map.minAngle) {
      result.message = `角度超量程：请求 ${requested}°，向下最多 ${map.minAngle}°（下压极限）`
      addHint('已到机械下压极限，夹爪不会再向下动。')
      return finish()
    }
    result.requestedAngle = Math.round(requested)
    planTarget(result.requestedAngle)
  } else if (action === 'reset') {
    planTarget(map.resetAngle)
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
    const reply = await session.send(buildReadChannelCommand(SERVO2_GEOMETRY.channel), {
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
          : `当前位置 ${formatAngle(result.currentAngle)}（观察者视角俯仰）`
      if (result.currentAngle === null) addHint(HINTS.supply)
      return finish()
    }

    // ---- 2. Idempotency: skip the write when the position already matches. ----
    if (read.offTicks === plan.targetTicks) {
      result.ok = true
      result.outcome = 'noop'
      result.changed = false
      result.message = `已在 ${formatAngle(result.targetAngle)}（观察者视角），未重复动作`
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
    result.message = ack.message ?? `已转到 ${formatAngle(result.targetAngle)}`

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
 * Format a signed observer pitch angle with its direction word.
 *
 * @param {number | null} angle Observer angle.
 * @returns {string}
 */
function formatAngle(angle) {
  if (angle === null) return '未知'
  if (angle === 0) return '0°'
  return angle > 0 ? `+${angle}°` : `${angle}°`
}

/**
 * Human-readable pose hint for notable angles.
 *
 * @param {number | null} deg Observer pitch angle.
 * @returns {string} Hint appended to the rendered state line.
 */
function angleScene(deg) {
  if (deg === null) return ''
  const rounded = Math.round(deg)
  const map = servo2Range()
  if (map === null) return ''
  const scenes = {
    [map.resetAngle]: '复位（夹爪抬平）',
    [map.minAngle]: '下压极限',
  }
  if (scenes[rounded] !== undefined) return ` —— ${scenes[rounded]}`
  return rounded < 0 ? ` —— 向下 ${-rounded}°` : ` —— 向上 ${rounded}°`
}

/**
 * Model-facing text for one SERVO2 result.
 *
 * @param {object} value Canonical result.
 * @returns {string}
 */
function renderServo2(value) {
  const headline = {
    status: '已读取位置',
    changed: '已执行（舵机已转动）',
    noop: '已在目标角度（未重复动作）',
    failed: '失败',
  }
  const lines = [`SERVO2 ${value.action}（${ACTION_LABELS[value.action] ?? value.action}） — ${headline[value.outcome] ?? '失败'}`]

  if (value.currentAngle !== null || value.outcome === 'status') {
    const angleText = value.currentAngle === null ? '未知（无保持力）' : `${formatAngle(value.currentAngle)}${angleScene(value.currentAngle)}`
    lines.push(`当前位置：${angleText}`)
  }
  if (value.targetAngle !== null && value.outcome !== 'noop') {
    lines.push(`目标角度：${formatAngle(value.targetAngle)}`)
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
 * Create the `nmt_servo2` ToolDefinition.
 *
 * @param {object} config Resolved plugin configuration.
 * @returns {object} ToolDefinition for `ctx.tools.register()`.
 */
export function createServo2Tool(config) {
  const map = servo2Range()
  const rangeText =
    map === null
      ? '（标定配置无效，动作被禁止）'
      : `观察者视角俯仰角 θ（0=复位/抬平，负=下压），量程 ${map.minAngle}° ~ ${map.maxAngle}°`
  return {
    name: 'nmt_servo2',
    description:
      '控制 NMT 训练底板 02 口舵机，使气杆夹爪在竖直平面内做观察者视角的俯仰旋转，无需先自检。' +
      `当前标定（${rangeText}）。` +
      'action: status=只读当前位置；reset=复位（θ=复位角）；rotate=转到指定 θ（需要 angle，整数，须在量程内）。' +
      '已在目标角度时返回 noop，不动作。' +
      '动作需要电池主开关打开（舵机由电池供电）；命令成功但夹爪不动时检查舵机供电与 02 口插头。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: [...SERVO2_ACTIONS],
          description:
            'status=读当前位置（只读）；reset=复位（观察者视角复位角，夹爪抬平）；rotate=转到 angle 指定的观察者视角俯仰角。',
        },
        angle: {
          type: 'number',
          ...(map === null ? {} : { minimum: map.minAngle, maximum: map.maxAngle }),
          description:
            `rotate 必填：观察者视角俯仰角（整数度）。0=复位/抬平，负=下压；` +
            (map === null ? '当前标定无效，动作被禁止。' : `须在量程 ${map.minAngle}° ~ ${map.maxAngle}° 内。`),
        },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: renderServo2(value) }]
      },
    },
    async execute(args, exec) {
      const action = args?.action
      if (!SERVO2_ACTIONS.includes(action)) {
        throw new Error(
          `dsh-driver: nmt_servo2 action ${JSON.stringify(action)} is invalid; expected one of ${SERVO2_ACTIONS.join(', ')}`,
        )
      }
      if (action === 'rotate' && args?.angle === undefined) {
        throw new Error('dsh-driver: nmt_servo2 rotate requires the `angle` parameter')
      }
      return runServo2Action(config, action, { angle: args?.angle }, exec?.signal)
    },
  }
}
