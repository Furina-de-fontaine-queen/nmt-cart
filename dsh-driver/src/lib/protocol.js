/**
 * NMT board command vocabulary and reply interpretation.
 *
 * Command map (ASCII, newline-terminated; from the project's firmware demos):
 *
 *   cylinder : DEMO STATUS | DEMO EXTEND | DEMO RETRACT | DEMO SAFE | DEMO TEST
 *   SERVO2   : SV2 STATUS | SV2 RESET | SV2 CW | SV2 TEST | SV2 FLIP
 *   SERVO3   : SV3 STATUS | SV3 RESET | SV3 CW | SV3 TEST | SV3 FLIP
 *   raw PWM  : SET <ch> <deg> | READ <ch> | PWM <ch> <us> | OFF <ch>
 *
 * `nmt_servo2` and `nmt_servo3` deliberately use the *raw* `SET <ch> <deg>` /
 * `READ <ch>` commands instead of the `SV2 ...` / `SV3 ...` state machines:
 * - SERVO3: the firmware constants `SV3_RESET_DEG` / `SV3_ROT_DEG` (65°/155°)
 *   describe an older horn mounting and no longer match the physical reset
 *   (2026-11-27 calibration: 0° = 正前方 = servo code 30°).
 * - SERVO2: the NVS calibration 140°/60° describes an older horn mounting; the
 *   current physical reset/抬平 is servo code 180° (2026-11-27 calibration),
 *   so `SV2 RESET` would command a wrong angle.
 *
 * Reply markers (raw text is Chinese; normalize to a single outcome):
 *
 *   state changed      "已执行" (cylinder), "已切换到" (servos)
 *   idempotent no-op   "状态保持不变" (cylinder), "保持不动" (servos)
 *   self-test result   "自检结果：PASS" / "自检结果：FAIL"
 *   offline component  "不在线"
 *
 * The temporary `bt_gamepad` probe firmware also prints BLE scan lines such as
 * `[PAD] BLE 设备 ...` between protocol lines. `stripNoise()` removes them so
 * framing and parsing see only protocol text; the serial layer uses the same
 * function for its idle-window rule.
 *
 * @module dsh-driver/lib/protocol
 */

/** Tools that speak the command vocabulary. */
export const PROTOCOL_TOOLS = Object.freeze(['cylinder', 'servo2', 'servo3'])

/** One firmware command per tool action. */
const COMMANDS = Object.freeze({
  cylinder: Object.freeze({
    status: 'DEMO STATUS',
    extend: 'DEMO EXTEND',
    retract: 'DEMO RETRACT',
    safe: 'DEMO SAFE',
    test: 'DEMO TEST',
  }),
  servo2: Object.freeze({
    status: 'SV2 STATUS',
    reset: 'SV2 RESET',
    cw: 'SV2 CW',
    test: 'SV2 TEST',
    flip: 'SV2 FLIP',
  }),
  servo3: Object.freeze({
    status: 'SV3 STATUS',
    reset: 'SV3 RESET',
    cw: 'SV3 CW',
    test: 'SV3 TEST',
    flip: 'SV3 FLIP',
  }),
})

/**
 * Remove non-protocol noise lines (currently the BLE scan lines of the probe
 * firmware) from a raw reply. Blank lines are kept only when they carry text.
 *
 * @param {string} raw Decoded serial reply.
 * @returns {string} Reply with noise lines removed.
 */
export function stripNoise(raw) {
  const text = String(raw ?? '')
  const lines = text.split(/\r?\n/)
  // BLE probe firmware interleaves scan output with protocol replies. Filter by
  // content too, so a line split across serial chunks is still recognized.
  const noise = /^\s*\[PAD\]|BLE\s*设备|RSSI=-?\d+|HID=(?:yes|no)|app=0x[0-9a-f]+/i
  // Drop a trailing partial *noise* line so a BLE chunk boundary does not look
  // like a protocol line while the reply is still streaming. Protocol text is
  // kept even when the reply ends without a final newline.
  if (lines.length > 1 && !/[\r\n]$/.test(text) && noise.test(lines[lines.length - 1])) {
    lines.pop()
  }
  return lines
    .filter((line) => !noise.test(line))
    .join('\n')
    .trim()
}

/**
 * Build the firmware command string for one tool action.
 *
 * The returned string has no trailing newline; the serial transport appends it.
 *
 * @param {'cylinder' | 'servo2' | 'servo3'} tool
 * @param {string} action Action accepted by that tool.
 * @returns {string} Firmware command, without newline.
 */
export function buildCommand(tool, action) {
  const commands = COMMANDS[tool]
  if (commands === undefined) {
    throw new Error(
      `dsh-driver: unknown protocol tool ${JSON.stringify(tool)}; expected one of ${PROTOCOL_TOOLS.join(', ')}`,
    )
  }
  const command = commands[action]
  if (command === undefined) {
    throw new Error(
      `dsh-driver: unknown ${tool} action ${JSON.stringify(action)}; expected one of ${Object.keys(commands).join(', ')}`,
    )
  }
  return command
}

// ===================== raw PCA9685 channel commands (servos) =====================
// These bypass the `SV2 ...` / `SV3 ...` state machines and address the PWM
// channel directly.

/** PCA9685 channel of SERVO2 (board port `02`). */
export const SERVO2_CHANNEL = 1

/** PCA9685 channel of SERVO3 (board port `03`). */
export const SERVO3_CHANNEL = 2

/**
 * Build the absolute-angle command for one servo channel.
 *
 * @param {number} channel PCA9685 channel (0–15).
 * @param {number} deg Servo code in degrees (0–180, integer).
 * @returns {string} `SET <ch> <deg>`, without newline.
 */
export function buildSetAngleCommand(channel, deg) {
  return `SET ${channel} ${Math.trunc(deg)}`
}

/**
 * Build the PWM register read-back command for one servo channel.
 *
 * @param {number} channel PCA9685 channel (0–15).
 * @returns {string} `READ <ch>`, without newline.
 */
export function buildReadChannelCommand(channel) {
  return `READ ${channel}`
}

/**
 * @typedef {object} ChannelRead
 * @property {string} text Noise-free reply.
 * @property {boolean} online False when the reply says the expander is offline.
 * @property {number | null} onTicks 12-bit ON tick, null when not parsed.
 * @property {number | null} offTicks 12-bit OFF tick, null when not parsed.
 * @property {string | null} message The single reply line explaining the result.
 */

/**
 * Interpret a `READ <ch>` reply, e.g. `通道 2 回读: ON=0 OFF=307 (ticks)`.
 *
 * @param {string} raw Decoded reply text.
 * @returns {ChannelRead}
 */
export function parseChannelRead(raw) {
  const text = stripNoise(raw)
  const offline = text.includes('不在线')
  const match = text.match(/ON=(\d+)\s*OFF=(\d+)/)
  const line =
    text.split('\n').find((candidate) => candidate.includes('回读') || candidate.includes('错误')) ??
    text.split('\n')[0] ??
    ''
  return {
    text,
    online: !offline && !text.includes('错误') && match !== null,
    onTicks: match === null ? null : Number(match[1]),
    offTicks: match === null ? null : Number(match[2]),
    message: line.trim() === '' ? null : line.trim(),
  }
}

/**
 * @typedef {object} SetAngleAck
 * @property {string} text Noise-free reply.
 * @property {boolean} online False when the reply says the expander is offline.
 * @property {number | null} channel Channel echoed by the firmware.
 * @property {number | null} deg Servo code echoed by the firmware.
 * @property {number | null} pulseUs Pulse width echoed by the firmware.
 * @property {boolean} mismatch True when the firmware reported `[回读不一致!]`.
 * @property {string | null} message The single reply line explaining the result.
 */

/**
 * Interpret a `SET <ch> <deg>` reply, e.g. `通道 2 -> 90° (脉宽 1500 us)`.
 *
 * @param {string} raw Decoded reply text.
 * @returns {SetAngleAck}
 */
export function parseSetAngleReply(raw) {
  const text = stripNoise(raw)
  const offline = text.includes('不在线')
  const match = text.match(/通道\s*(\d+)\s*->\s*(-?\d+)°\s*[（(]脉宽\s*(\d+)\s*us[）)]/)
  const line =
    text.split('\n').find((candidate) => candidate.includes('脉宽') || candidate.includes('错误')) ??
    text.split('\n')[0] ??
    ''
  return {
    text,
    online: !offline && !text.includes('错误') && match !== null,
    channel: match === null ? null : Number(match[1]),
    deg: match === null ? null : Number(match[2]),
    pulseUs: match === null ? null : Number(match[3]),
    mismatch: text.includes('回读不一致'),
    message: line.trim() === '' ? null : line.trim(),
  }
}

/**
 * @typedef {object} StatusReport
 * @property {'cylinder' | 'servo2' | 'servo3'} tool
 * @property {boolean} online Whether the component answered from its expander chip.
 * @property {string | null} state Firmware state text, e.g. "张开" or "状态2 顺时针90°（60°）".
 * @property {{ reset: number, cw: number } | null} angles Servo calibration angles when reported.
 * @property {string[]} offlineReasons Lines that explain why the component is offline.
 * @property {string} text Noise-free reply.
 */

/**
 * Interpret a STATUS reply for one tool.
 *
 * Device presence is decided from the reply text, not from the firmware's
 * cached `pcaOnline` flag: on this board the summary line can be stale when the
 * battery was switched on after the ESP32 booted, so `@ 0x40` in `SCAN` is the
 * trusted signal. Callers combine this with the SCAN result.
 *
 * @param {'cylinder' | 'servo2' | 'servo3'} tool
 * @param {string} raw Decoded reply text.
 * @returns {StatusReport}
 */
export function parseStatus(tool, raw) {
  const text = stripNoise(raw)
  const lines = text.split('\n')
  const offline = text.includes('不在线')
  const headerOk =
    tool === 'cylinder'
      ? text.includes('气杆状态')
      : tool === 'servo2'
        ? text.includes('SERVO2 状态')
        : text.includes('SERVO3 状态')

  const stateMatch = text.match(/状态[：:]\s*(.+)/)
  const state = stateMatch === null ? null : stateMatch[1].trim()

  let angles = null
  const angleMatch =
    text.match(/复位\s*(-?\d+)°\s*→\s*旋转[位后]\s*(-?\d+)°/) ??
    text.match(/复位\s*(-?\d+)°\s*→\s*(-?\d+)°/)
  if (angleMatch !== null) {
    angles = { reset: Number(angleMatch[1]), cw: Number(angleMatch[2]) }
  }

  const offlineReasons = offline
    ? lines.filter((line) => line.includes('不在线') || line.includes('请打开电池主开关'))
    : []

  return {
    tool,
    online: text.length > 0 && headerOk && !offline,
    state,
    angles,
    offlineReasons,
    text,
  }
}

/**
 * @typedef {object} ActionOutcome
 * @property {boolean} ok True for `changed`, `noop` and a passing self-test.
 * @property {'changed' | 'noop' | 'test-pass' | 'test-fail' | 'failed'} outcome
 *   Normalized result. A failed self-test is kept separate from a transport or
 *   parse failure so the caller can quote the firmware FAIL lines.
 * @property {boolean | null} changed True when the output register was written,
 *   false for an idempotent no-op, null for a self-test or a failure.
 * @property {string | null} state State named by the reply, e.g. `张开`.
 * @property {string} message The single firmware line that explains the outcome.
 * @property {boolean} offline True when the expander chip reported "不在线".
 * @property {string} text Noise-free reply.
 */

/**
 * Interpret one raw action reply.
 *
 * Classification order matters: a self-test reply also contains per-step
 * `状态保持不变` / `已执行` lines, so its conclusion is checked first.
 *
 * @param {'cylinder' | 'servo2' | 'servo3'} tool
 * @param {string} raw Decoded reply text.
 * @returns {ActionOutcome}
 */
export function parseResponse(tool, raw) {
  const text = stripNoise(raw)
  const empty = text === ''
  const offline = text.includes('不在线')

  /**
   * @param {RegExp} pattern Line pattern.
   * @returns {string | null} First matching line, trimmed.
   */
  const firstLine = (pattern) => {
    const line = text.split('\n').find((candidate) => pattern.test(candidate))
    return line === undefined ? null : line.trim()
  }

  const selfTestLine = firstLine(/自检结果[：:]/)
  const selfTest =
    selfTestLine === null
      ? null
      : /自检结果[：:]\s*PASS/.test(selfTestLine)
        ? 'test-pass'
        : 'test-fail'

  // `=> 已是[张开]，状态保持不变` (cylinder) / `保持不动` (servos) = idempotent no-op.
  const noopLine = firstLine(/=>\s*已是|保持不动/)
  const changedLine = firstLine(/=>\s*已执行|=>\s*已切换到|写 0x01/)
  const bracket = text.match(/[[【]([^\]】\n]{1,40})[\]】]/)

  let outcome
  let message
  if (empty) {
    outcome = 'failed'
    message = '串口无回复（固件未响应）'
  } else if (offline) {
    outcome = 'failed'
    message = firstLine(/不在线/) ?? '扩展芯片不在线'
  } else if (selfTest !== null) {
    outcome = selfTest
    message = selfTestLine
  } else if (noopLine !== null) {
    outcome = 'noop'
    message = noopLine
  } else if (changedLine !== null) {
    outcome = 'changed'
    message = firstLine(/=>\s*已执行|=>\s*已切换到/) ?? changedLine
  } else {
    outcome = 'failed'
    message = firstLine(/错误|FAIL|失败/) ?? text.split('\n')[0].trim()
  }

  let state
  if (outcome === 'changed' || outcome === 'noop') {
    // The bracket names the target state: `已是[张开]` / `已执行[张开]`.
    state = bracket === null ? parseStatus(tool, text).state : bracket[1].trim()
  } else if (outcome === 'test-pass' || outcome === 'test-fail') {
    // The firmware ends a self-test in the retracted safe state.
    const safe = text.match(/回到\s*[[【]([^\]】\n]{1,40})[\]】]/)
    state = safe === null ? null : safe[1].trim()
  } else {
    state = parseStatus(tool, text).state
  }

  return {
    ok: outcome === 'changed' || outcome === 'noop' || outcome === 'test-pass',
    outcome,
    changed: outcome === 'changed' ? true : outcome === 'noop' ? false : null,
    state,
    message,
    offline,
    text,
  }
}
