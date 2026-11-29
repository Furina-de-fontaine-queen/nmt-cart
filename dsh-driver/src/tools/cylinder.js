/**
 * `nmt_cylinder` — air cylinder / solenoid target-state control.
 *
 * The tool drives the rod through the firmware's `DEMO ...` commands on the
 * PCA9557 (`0x18`) P5 output, which switches the SOL2 solenoid valve:
 *
 * - `status`  read-only: state, P5 level, registers, write/no-op counters.
 * - `extend`  solenoid energized, indicator on, rod out and held.
 * - `retract` solenoid de-energized, spring return, rod home.
 * - `safe`    de-energize and release (same physical target as retract).
 * - `test`    firmware idempotency self-test (~15 s); ends in the safe state.
 *
 * A command states the *target state*, not a pulse: when the rod is already
 * there the firmware writes no register and reports `状态保持不变`, which maps
 * to `outcome: 'noop'` / `changed: false`.
 *
 * This tool is an execution tool: it does NOT run `nmt_selfcheck` first and does
 * not require one. The Agent can call `extend` / `retract` directly; the firmware
 * reply already tells us whether the state was already satisfied. The port is
 * opened lazily inside `execute()`, so plugin activation never touches hardware.
 *
 * `test` is the only slow action: it dwells 1.5 s after each moving step, so it
 * must use a longer idle window and a longer hard timeout than a normal command
 * (the project's Python demo uses `idle=2.5`, `total=40` for it).
 *
 * @module dsh-driver/tools/cylinder
 */

import { openSerial } from '../lib/serial.js'
import { buildCommand, parseResponse, parseStatus } from '../lib/protocol.js'

/** Actions the tool accepts. */
export const CYLINDER_ACTIONS = Object.freeze(['status', 'extend', 'retract', 'safe', 'test'])

/** Model-facing action labels. */
const ACTION_LABELS = Object.freeze({
  status: '读取状态',
  extend: '张开（电磁阀得电、指示灯亮、气杆伸出）',
  retract: '收缩（电磁阀断电、指示灯灭、弹簧复位回原位）',
  safe: '回安全位（断电释放，等价收缩）',
  test: '6 步幂等自检（约 15 秒，结束回收缩安全位）',
})

/** Bracket-state names printed by the firmware. */
const PHYSICAL_NOTE = Object.freeze({
  张开: '气杆应伸出并保持（电磁阀持续通电、指示灯亮）',
  收缩: '气杆应缩回原位（电磁阀断电、指示灯灭）',
})

/** One actionable hint per failure class. */
const HINTS = Object.freeze({
  offline:
    '打开电池主开关（底板由电池供电）；只插 USB 时气杆不会动。打开开关后直接重试本工具即可。',
  air: '确认气源已接好、调压阀已打开；没气时串口会报「已执行」但气杆不动。',
  timeout: '串口响应超时：检查 USB 连接，确认没有其它程序占用串口，然后重试。',
  parse: '固件回复无法解析：请联系维护者；此时不要继续连发动作命令。',
  testFail: '自检 FAIL：停止后续动作，请联系维护者。',
})

/**
 * @param {AbortSignal | undefined} signal Tool execution signal.
 * @returns {void}
 */
function assertNotAborted(signal) {
  signal?.throwIfAborted?.()
}

/**
 * Parse the counters printed by `===== 自检结果：PASS（6/6 步通过；…）=====`.
 *
 * @param {string} text Noise-free reply.
 * @returns {{ status: 'PASS' | 'FAIL', steps: string } | null}
 */
function parseSelfTest(text) {
  const line = text.split('\n').find((candidate) => candidate.includes('自检结果'))
  if (line === undefined) return null
  const status = /自检结果[：:]\s*PASS/.test(line) ? 'PASS' : 'FAIL'
  const steps = line.match(/(\d+)\s*\/\s*6\s*步通过/)
  return {
    status,
    steps: steps === null ? '?' : `${steps[1]}/6`,
  }
}

/**
 * Execute one cylinder action.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {string} action One of CYLINDER_ACTIONS.
 * @param {AbortSignal | undefined} [signal] Tool execution signal.
 * @returns {Promise<object>} Canonical result.
 */
export async function runCylinderAction(config, action, signal) {
  const command = buildCommand('cylinder', action)
  /** @type {any} */
  const result = {
    ok: false,
    action,
    outcome: 'failed',
    changed: null,
    state: null,
    message: '',
    selfTest: null,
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

  try {
    // `test` dwells ~1.5 s between steps and runs ~15 s in total; every other
    // action replies in well under a second.
    const isSelfTest = action === 'test'
    const reply = await session.send(command, {
      idleMs: isSelfTest ? Math.max(config.commandIdleMs, 2500) : config.commandIdleMs,
      timeoutMs: isSelfTest ? Math.max(config.commandTimeoutMs, 45000) : config.commandTimeoutMs,
    })

    if (reply.empty) {
      result.message = reply.timedOut ? '固件无响应：串口上没有收到任何字节' : '固件无响应：没有收到任何字节'
      addHint(HINTS.timeout)
      addHint(HINTS.offline)
      return finish()
    }

    // `status` is a read-only report, not an action outcome: interpret it with
    // parseStatus() so an online rod is never mistaken for an unparsable reply.
    if (action === 'status') {
      const status = parseStatus('cylinder', reply.raw)
      if (status.online) {
        result.ok = true
        result.outcome = 'status'
        result.state = status.state
        result.message = status.state === null ? '已读取状态' : `状态：${status.state}`
      } else {
        result.message =
          status.offlineReasons[0] ??
          (reply.timedOut ? '状态回复超时，只收到部分内容' : '状态回复无法解析')
        addHint(result.message.includes('不在线') ? HINTS.offline : HINTS.parse)
      }
      return finish()
    }

    const parsed = parseResponse('cylinder', reply.raw)
    result.outcome = parsed.outcome
    result.changed = parsed.changed
    result.state = parsed.state
    result.message = parsed.message
    result.ok = parsed.ok

    if (action === 'test') result.selfTest = parseSelfTest(parsed.text)

    if (parsed.offline) {
      addHint(HINTS.offline)
    } else if (parsed.outcome === 'test-fail') {
      addHint(HINTS.testFail)
    } else if (parsed.outcome === 'failed') {
      addHint(reply.timedOut ? HINTS.timeout : HINTS.parse)
    } else if (parsed.outcome === 'changed') {
      addHint(HINTS.air)
    }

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
 * Model-facing text for one cylinder result.
 *
 * @param {object} value Canonical result.
 * @returns {string}
 */
function renderCylinder(value) {
  const headline = {
    status: '已读取状态',
    changed: '已执行（状态已改变）',
    noop: '状态已满足（未动作）',
    'test-pass': '自检 PASS',
    'test-fail': '自检 FAIL',
    failed: '失败',
  }
  const lines = [`气杆 ${value.action}（${ACTION_LABELS[value.action] ?? value.action}） — ${headline[value.outcome] ?? '失败'}`]

  if (value.state !== null) {
    const note = PHYSICAL_NOTE[value.state]
    lines.push(`当前状态：${value.state}${note === undefined ? '' : ` —— ${note}`}`)
  } else if (value.outcome === 'changed' || value.outcome === 'noop') {
    lines.push('当前状态：未知（固件回复中没有状态名）')
  }

  if (value.selfTest !== null) {
    const { status, steps } = value.selfTest
    lines.push(`自检结果：${status}（${steps} 步通过）`)
  }

  if (value.outcome === 'changed') {
    lines.push('观察点：约 1 秒内到位；若命令成功但气杆不动，检查气源。')
  }
  if (value.message !== '') lines.push(`固件回复：${value.message}`)

  if (value.nextActions.length > 0) {
    lines.push(value.ok ? '提示：' : '下一步：')
    for (const action of value.nextActions) lines.push(`- ${action}`)
  }
  return lines.join('\n')
}

/**
 * Create the `nmt_cylinder` ToolDefinition.
 *
 * @param {object} config Resolved plugin configuration.
 * @returns {object} ToolDefinition for `ctx.tools.register()`.
 */
export function createCylinderTool(config) {
  return {
    name: 'nmt_cylinder',
    description:
      '直接控制 NMT 训练底板的气杆，无需先自检。' +
      'action: status=只读当前状态；extend=张开（气杆伸出并保持）；retract=收缩（气杆退回原位）；' +
      'safe=回安全位（等价 retract）；test=固件自检（约 15 秒，结束自动回安全位）。' +
      '命令表达目标状态而非脉冲：状态已满足时返回 noop，不动作。' +
      'extend 会保持电磁阀持续通电，演示结束请用 safe 回安全位；' +
      '动作需要电池主开关打开且气源已接好（无气时串口会报已执行但气杆不动）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: [...CYLINDER_ACTIONS],
          description:
            'status=读状态（只读）；extend=张开；retract=收缩；safe=断电回安全位；test=幂等自检。',
        },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: renderCylinder(value) }]
      },
    },
    async execute(args, exec) {
      const action = args?.action
      if (!CYLINDER_ACTIONS.includes(action)) {
        throw new Error(
          `dsh-driver: nmt_cylinder action ${JSON.stringify(action)} is invalid; expected one of ${CYLINDER_ACTIONS.join(', ')}`,
        )
      }
      return runCylinderAction(config, action, exec?.signal)
    },
  }
}
