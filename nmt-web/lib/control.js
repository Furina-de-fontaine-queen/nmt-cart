/**
 * NMT 训练车执行器控制层（Web 服务端）。
 *
 * 复用 dsh-driver 的串口传输与协议解析；角度标定与 dsh-driver 共用同一份
 * `config/servo-calibration.json`（观察者角度 ↔ 舵机代码的三点线性插值映射，
 * 经 dsh-driver/src/lib/servo-calibration.js 加载校验）。重新安装舵机 / 调零位 /
 * 缩行程时只改该 JSON（或让 Web 与 Harness 进程用 NMT_SERVO_CALIBRATION_PATH
 * 指向同一绝对路径），再重启 Web 服务即可；配置无效时本层禁止舵机动作。
 *
 * 与 dsh-driver 工具的差异：本层维护一个**常驻串口会话**（避免每次按键都
 * stty + open/close），并用一个 Promise 队列把所有命令串行化，保证多个 HTTP
 * 请求并发到达时不会交错写串口。会话出错后自动作废，下次调用时惰性重开。
 * 另外，由于 Web 端是执行器的唯一控制端，本层缓存舵机位置与气杆状态：
 * 一次步进/切换只需一条写命令（dsh 工具每次调用都重新 READ），后台
 * /api/state 轮询负责周期校正缓存，读失败或无 PWM 输出时缓存自动作废。
 *
 * @module nmt-web/lib/control
 */

import { openSerial } from '../../dsh-driver/src/lib/serial.js'
import {
  buildCommand,
  buildReadChannelCommand,
  buildSetAngleCommand,
  parseChannelRead,
  parseResponse,
  parseSetAngleReply,
  parseStatus,
} from '../../dsh-driver/src/lib/protocol.js'
import {
  calibrationSummary,
  degToPulseUs,
  getServoCalibration,
  pulseUsToTicks,
  ticksToServoDeg,
} from '../../dsh-driver/src/lib/servo-calibration.js'

/**
 * 舵机 READ/SET 回包只有一行（几十字节，几 ms 内到齐），150 ms 空闲窗口
 * 足够收束；默认 1200 ms 是 dsh 工具面向所有命令的保守值，对 Web 按键
 * 延迟影响太大。
 */
const SERVO_IDLE_MS = 150
/** 气杆 DEMO 命令回包为寥寥数行，500 ms 空闲窗口足够（默认 1200 ms 偏保守）。 */
const CYLINDER_IDLE_MS = 500

/**
 * 组合动作步骤间的机械稳定等待（毫秒）。固件在写入 PWM 后立即回复，
 * 但舵盘/气杆物理到位需要时间；上一步未到位就发下一步会走空动作。
 */
const MACRO_SETTLE_MS = Object.freeze({ servo: 800, cylinder: 500 })

/**
 * 等待 ms 毫秒（组合动作步骤间用）。
 *
 * @param {number} ms 毫秒数。
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

/**
 * Web 端舵机注册表：换算全部委托给共用的标定映射（dsh-driver
 * src/lib/servo-calibration.js），本层只登记展示与路由所需的元数据。
 *
 * 量程语义：minAngle/maxAngle 来自标定配置的 min/max 点（softwareDeg），
 * resetAngle 来自 reset 点；舵机反装（servoDeg 随 softwareDeg 递减）也能表达。
 */
const SERVO_CHANNELS = Object.freeze({ servo2: 1, servo3: 2 })

const SERVOS = Object.freeze({
  servo2: Object.freeze({
    label: 'SERVO2（夹爪俯仰）',
    channel: SERVO_CHANNELS.servo2,
    directionWord: (angle) =>
      angle > 0 ? `向上 ${angle}°` : angle < 0 ? `向下 ${-angle}°` : '复位（抬平）',
  }),
  servo3: Object.freeze({
    label: 'SERVO3（气杆水平旋转）',
    channel: SERVO_CHANNELS.servo3,
    directionWord: (angle, geo) => {
      if (angle === geo.resetAngle) return '复位（正前方）'
      if (angle === geo.maxAngle) return '正后方'
      return `顺时针 ${angle}°`
    },
  }),
})

/**
 * 读某个舵机的量程；标定无效/缺失时返回 null。
 *
 * @param {'servo2' | 'servo3'} key 舵机键。
 * @returns {{ minAngle: number, maxAngle: number, resetAngle: number, map: object } | null}
 */
function servoGeo(key) {
  const cal = getServoCalibration()
  const map = cal[key]
  if (!cal.ok || map === null) return null
  return { minAngle: map.minAngle, maxAngle: map.maxAngle, resetAngle: map.resetAngle, map }
}

/** 气杆动作命令（与 dsh-driver 工具同一词表）。 */
const CYLINDER_ACTIONS = Object.freeze(['toggle', 'extend', 'retract', 'safe', 'status'])

/**
 * 标定无效或舵机键未知时的统一失败结果（禁止动作，并报出具体字段）。
 *
 * @param {string} key 舵机键。
 * @returns {object}
 */
function invalidServoResult(key) {
  const cal = getServoCalibration()
  const label = SERVOS[key]?.label ?? String(key)
  return {
    kind: 'servo',
    servo: key,
    label,
    ok: false,
    outcome: 'failed',
    changed: null,
    message:
      SERVOS[key] === undefined
        ? `未知舵机 ${JSON.stringify(key)}`
        : `舵机标定配置无效，已禁止动作：${cal.errors.join('；') || `${key} 标定缺失`}`,
  }
}

/**
 * 限制 angle 到 [min, max]。
 *
 * @param {number} value 输入值。
 * @param {number} min 下限。
 * @param {number} max 上限。
 * @returns {number}
 */
function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

/**
 * NMT 底板控制器：常驻串口 + 命令串行队列 + 高层动作。
 */
export class BoardController {
  /**
   * @param {object} config dsh-driver resolveConfig() 的产物。
   */
  constructor(config) {
    this.config = config
    /** @type {import('../../dsh-driver/src/lib/serial.js')} 的会话实例或 null */
    this.session = null
    /** 命令串行队列尾。 */
    this.queue = Promise.resolve()
    /**
     * 舵机位置缓存：{ servo2: null | {angle, servoDeg, ticks}, servo3: ... }。
     * Web 端是舵机的唯一控制端，因此写入成功后位置是已知的；后台
     * /api/state 轮询会周期性回读校正（断电/掉线时缓存作废）。
     */
    this.servoCache = { servo2: null, servo3: null }
    /** 气杆状态缓存：'张开' | '收缩' | null（未知）。 */
    this.cylinderCache = null
  }

  /**
   * 把一个任务挂到串行队列尾部；队列永远 resolve，不会让后续任务被前一次
   * 失败卡住。
   *
   * @template T
   * @param {() => Promise<T>} task 任务函数。
   * @returns {Promise<T>}
   */
  enqueue(task) {
    const run = this.queue.then(() => task())
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 惰性打开（或复用）串口会话。
   *
   * @returns {Promise<object>} SerialSession。
   */
  async _getSession() {
    if (this.session === null) {
      this.session = await openSerial(this.config)
    }
    return this.session
  }

  /** 作废当前会话（出错后调用），下次使用时重新打开。 */
  async _invalidateSession() {
    const session = this.session
    this.session = null
    if (session !== null) {
      await session.close().catch(() => {})
    }
  }

  /**
   * 发送一条固件命令；传输层异常时先作废会话再抛出。
   *
   * @param {string} command 固件命令（无换行）。
   * @param {{ idleMs?: number, timeoutMs?: number }} [options] 读取窗口。
   * @returns {Promise<object>} CommandOutcome。
   */
  async _send(command, options = {}) {
    const session = await this._getSession()
    try {
      return await session.send(command, options)
    } catch (error) {
      await this._invalidateSession()
      throw error
    }
  }

  /**
   * 读取一个舵机通道的当前位置（只读）。
   *
   * @param {'servo2' | 'servo3'} key 舵机键。
   * @returns {Promise<object>} { ok, online, offline, ticks, servoDeg, angle, message }。
   */
  async _readServo(key) {
    const base = SERVOS[key]
    const geo = base === undefined ? null : servoGeo(key)
    if (base === undefined || geo === null) return invalidServoResult(key)
    const reply = await this._send(buildReadChannelCommand(base.channel), {
      idleMs: SERVO_IDLE_MS,
      timeoutMs: this.config.commandTimeoutMs,
    })
    const read = parseChannelRead(reply.raw)
    if (!read.online) {
      return {
        ok: false,
        online: false,
        offline: read.text.includes('不在线'),
        ticks: null,
        servoDeg: null,
        angle: null,
        message:
          read.message ??
          (reply.empty
            ? reply.timedOut
              ? `固件无响应：${this.config.serialPort} 上没有收到任何字节`
              : '固件无响应：没有收到任何字节'
            : '状态回复无法解析'),
      }
    }
    const servoDeg = ticksToServoDeg(read.offTicks)
    return {
      ok: true,
      online: true,
      offline: false,
      ticks: read.offTicks,
      servoDeg,
      angle: servoDeg === null ? null : Math.round(geo.map.toSoftwareDeg(servoDeg)),
      message: read.message,
    }
  }

  /**
   * 把一个舵机转到指定观察者视角角度（写入，幂等；成功后在固件回读的
   * 基础上直接更新位置缓存，不再额外 READ 校验）。
   * 调用方必须已持有队列（本函数不自行 enqueue）。
   *
   * @param {'servo2' | 'servo3'} key 舵机键。
   * @param {number} targetAngle 目标观察者视角角度（已按量程取整/裁剪）。
   * @param {object} current 当前已知位置（{angle, servoDeg, ticks}，来自缓存或 _readServo()）。
   * @returns {Promise<object>} 动作结果。
   */
  async _servoWrite(key, targetAngle, current) {
    const base = SERVOS[key]
    const geo = servoGeo(key)
    const servoDeg = geo.map.toServoDeg(targetAngle)
    const pulseUs = degToPulseUs(servoDeg)
    const targetTicks = pulseUsToTicks(pulseUs)

    const baseResult = {
      kind: 'servo',
      servo: key,
      label: base.label,
      targetAngle,
      targetServoDeg: servoDeg,
      targetTicks,
      pulseUs,
      currentAngle: current.angle,
      currentServoDeg: current.servoDeg,
      currentTicks: current.ticks,
    }

    // 幂等：寄存器已是目标值时不重写 PWM。
    if (current.ticks === targetTicks) {
      this.servoCache[key] = { angle: targetAngle, servoDeg, ticks: targetTicks }
      return {
        ...baseResult,
        ok: true,
        outcome: 'noop',
        changed: false,
        message: `已在 ${targetAngle}°（${base.directionWord(targetAngle, geo)}），未重写 PWM`,
      }
    }

    const setReply = await this._send(buildSetAngleCommand(base.channel, servoDeg), {
      idleMs: SERVO_IDLE_MS,
      timeoutMs: this.config.commandTimeoutMs,
    })
    const ack = parseSetAngleReply(setReply.raw)
    if (!ack.online) {
      return {
        ...baseResult,
        ok: false,
        outcome: 'failed',
        changed: null,
        offline: ack.text.includes('不在线'),
        message:
          ack.message ?? (setReply.timedOut ? '写入回复超时，只收到部分内容' : '写入回复无法解析'),
      }
    }
    if (ack.mismatch) {
      return {
        ...baseResult,
        ok: false,
        outcome: 'failed',
        changed: null,
        message: `写入后回读不一致：${ack.message ?? ''}`,
      }
    }

    // SET 回包本身已含固件回读（ack.mismatch 校验），不再额外 READ 校验一次；
    // Web 端是唯一控制端，写入成功即可按目标值更新位置缓存。
    const position = { angle: targetAngle, servoDeg, ticks: targetTicks }
    this.servoCache[key] = position
    baseResult.currentAngle = position.angle
    baseResult.currentServoDeg = position.servoDeg
    baseResult.currentTicks = position.ticks

    return {
      ...baseResult,
      ok: true,
      outcome: 'changed',
      changed: true,
      message: ack.message ?? `已转到 ${targetAngle}°（${base.directionWord(targetAngle, geo)}）`,
    }
  }

  /**
   * 舵机步进：按方向转一个步距（Web 端两个方向键的语义）。
   *
   * @param {'servo2' | 'servo3'} key 舵机键。
   * @param {'up' | 'down' | 'cw' | 'ccw'} direction 方向：
   *   servo2 用 up/down（上抬/下压），servo3 用 cw/ccw（顺时针/逆时针）。
   * @param {number} [step] 步距（度，1~90，默认 15）。
   * @returns {Promise<object>} 动作结果。
   */
  async servoStep(key, direction, step = 15) {
    const base = SERVOS[key]
    const geo = base === undefined ? null : servoGeo(key)
    if (base === undefined || geo === null) return invalidServoResult(key)
    const sign =
      key === 'servo2'
        ? direction === 'up'
          ? 1
          : direction === 'down'
            ? -1
            : null
        : direction === 'cw'
          ? 1
          : direction === 'ccw'
            ? -1
            : null
    if (sign === null) {
      return { ok: false, outcome: 'failed', message: `方向 ${JSON.stringify(direction)} 对 ${key} 无效` }
    }
    const delta = clamp(Math.round(Number(step) || 15), 1, 90) * sign

    return this.enqueue(async () => {
      // 优先用缓存位置（Web 端是唯一控制端，一次按键只剩一条 SET 命令）；
      // 缓存缺失时才 READ 一次建立基准。后台 /api/state 轮询会周期性校正缓存。
      let current = this.servoCache[key]
      if (current === null) {
        const read = await this._readServo(key)
        if (!read.ok) {
          return { kind: 'servo', servo: key, label: base.label, ...read, outcome: 'failed' }
        }
        if (read.angle === null) {
          return {
            kind: 'servo',
            servo: key,
            label: base.label,
            ok: false,
            outcome: 'failed',
            currentAngle: null,
            currentTicks: read.ticks,
            message: '该通道当前无 PWM 输出，位置未知：请先按「复位」建立基准位置。',
          }
        }
        current = { angle: read.angle, servoDeg: read.servoDeg, ticks: read.ticks }
        this.servoCache[key] = current
      }
      const target = clamp(Math.round(current.angle) + delta, geo.minAngle, geo.maxAngle)
      if (target === Math.round(current.angle)) {
        return {
          kind: 'servo',
          servo: key,
          label: base.label,
          ok: true,
          outcome: 'noop',
          changed: false,
          currentAngle: current.angle,
          currentServoDeg: current.servoDeg,
          currentTicks: current.ticks,
          targetAngle: target,
          message:
            sign > 0
              ? `已到上限 ${geo.maxAngle}°（${base.directionWord(geo.maxAngle, geo)}），未动作`
              : `已到下限 ${geo.minAngle}°（${base.directionWord(geo.minAngle, geo)}），未动作`,
        }
      }
      const result = await this._servoWrite(key, target, current)
      result.action = 'step'
      result.direction = direction
      result.delta = delta
      return result
    })
  }

  /**
   * 舵机转到绝对观察者视角角度（复位即 rotate 到 0°）。
   *
   * @param {'servo2' | 'servo3'} key 舵机键。
   * @param {number} angle 目标观察者视角角度。
   * @returns {Promise<object>} 动作结果。
   */
  async servoRotate(key, angle) {
    const base = SERVOS[key]
    const geo = base === undefined ? null : servoGeo(key)
    if (base === undefined || geo === null) return invalidServoResult(key)
    const requested = Number(angle)
    if (!Number.isFinite(requested)) {
      return { ok: false, outcome: 'failed', message: 'rotate 需要数值型 angle 参数' }
    }
    if (requested < geo.minAngle || requested > geo.maxAngle) {
      return {
        ok: false,
        outcome: 'failed',
        message: `角度超量程：${key} 只接受 ${geo.minAngle}° ~ ${geo.maxAngle}°（请求 ${requested}°）`,
      }
    }
    const target = Math.round(requested)
    return this.enqueue(async () => {
      // 与 servoStep 相同：优先用缓存，缺失才 READ。绝对角度动作不依赖
      // 当前角度，仅幂等判断需要 ticks。
      let current = this.servoCache[key]
      if (current === null) {
        const read = await this._readServo(key)
        if (!read.ok) {
          return { kind: 'servo', servo: key, label: geo.label, ...read, outcome: 'failed' }
        }
        current = { angle: read.angle, servoDeg: read.servoDeg, ticks: read.ticks }
        if (read.angle !== null) this.servoCache[key] = current
      }
      const result = await this._servoWrite(key, target, current)
      result.action = target === geo.resetAngle ? 'reset' : 'rotate'
      return result
    })
  }

  /**
   * 只读一个舵机的当前位置（走队列，避免与动作命令交错）。
   * 回读结果同步进位置缓存：这是缓存的周期校正来源（/api/state 轮询调用）。
   *
   * @param {'servo2' | 'servo3'} key 舵机键。
   * @returns {Promise<object>}
   */
  async servoStatus(key) {
    const base = SERVOS[key]
    if (base === undefined || servoGeo(key) === null) return invalidServoResult(key)
    return this.enqueue(async () => {
      const read = await this._readServo(key)
      if (read.ok && read.angle !== null) {
        this.servoCache[key] = { angle: read.angle, servoDeg: read.servoDeg, ticks: read.ticks }
      } else {
        // 无 PWM 输出（断电复位/未初始化）或读失败：缓存不再可信，作废。
        this.servoCache[key] = null
      }
      return { kind: 'servo', servo: key, label: base.label, ...read }
    })
  }

  /**
   * 气杆命令：toggle（按当前状态切换）或直接 extend/retract/safe/status。
   * 状态有缓存时 toggle 直接动作（跳过 STATUS 读取，一次按键一条命令）；
   * 缓存缺失或显式 status 时才读固件状态。
   *
   * @param {'toggle' | 'extend' | 'retract' | 'safe' | 'status'} action 动作。
   * @returns {Promise<object>} 动作结果。
   */
  async cylinder(action) {
    if (!CYLINDER_ACTIONS.includes(action)) {
      return { ok: false, outcome: 'failed', message: `未知气杆动作 ${JSON.stringify(action)}` }
    }
    return this.enqueue(async () => {
      let state = this.cylinderCache
      if (action === 'status' || state === null) {
        const statusReply = await this._send(buildCommand('cylinder', 'status'), {
          idleMs: CYLINDER_IDLE_MS,
          timeoutMs: this.config.commandTimeoutMs,
        })
        const status = parseStatus('cylinder', statusReply.raw)
        if (!status.online) {
          this.cylinderCache = null
          return {
            kind: 'cylinder',
            action,
            ok: false,
            outcome: 'failed',
            state: null,
            offline: status.text.includes('不在线'),
            message:
              status.offlineReasons[0] ??
              (statusReply.timedOut ? '状态回复超时，只收到部分内容' : '状态回复无法解析'),
          }
        }
        state = status.state
        this.cylinderCache = state
        if (action === 'status') {
          return {
            kind: 'cylinder',
            action,
            ok: true,
            outcome: 'status',
            state: status.state,
            message: status.state === null ? '已读取状态' : `状态：${status.state}`,
          }
        }
      }

      const targetAction =
        action === 'toggle' ? (state === '张开' ? 'retract' : 'extend') : action
      const reply = await this._send(buildCommand('cylinder', targetAction), {
        idleMs: CYLINDER_IDLE_MS,
        timeoutMs: this.config.commandTimeoutMs,
      })
      if (reply.empty) {
        await this._invalidateSession()
        this.cylinderCache = null
        return {
          kind: 'cylinder',
          action,
          command: buildCommand('cylinder', targetAction),
          ok: false,
          outcome: 'failed',
          state,
          message: `固件无响应：${this.config.serialPort} 上没有收到任何字节`,
        }
      }
      const parsed = parseResponse('cylinder', reply.raw)
      if (parsed.ok) {
        // 固件回包给出明确状态就用它；否则按目标动作推断。
        this.cylinderCache =
          parsed.state ?? (targetAction === 'extend' ? '张开' : '收缩')
      } else if (parsed.offline) {
        this.cylinderCache = null
      }
      return {
        kind: 'cylinder',
        action,
        command: buildCommand('cylinder', targetAction),
        ok: parsed.ok,
        outcome: parsed.outcome,
        changed: parsed.changed,
        state: parsed.state ?? state,
        offline: parsed.offline,
        message: parsed.message,
      }
    })
  }

  /**
   * 组合动作「面向红色」：正前方下压抓取，抬平后收手，夹爪留在正前方。
   *
   * 步骤（严格按序，任一步失败立即中止，不再执行后续步骤）：
   *   1. SERVO3 复位（0° 正前方）、SERVO2 复位（0° 抬平）、气杆张开
   *   2. SERVO2 下压到行程端点（标定 min 点）
   *   3. 气杆收缩
   *   4. SERVO2 复位（0° 抬平）——动作到此结束，不转 SERVO3
   *
   * @returns {Promise<object>} 宏执行结果（见 _executePlan）。
   */
  async faceRed() {
    const plan = this._facePlan()
    if (!Array.isArray(plan)) return plan
    plan[plan.length - 1].settleMs = 0 // 最后一步无需再等稳定
    return this._executePlan('face-red', '面向红色', plan)
  }

  /**
   * 组合动作「面向蓝色」：与「面向红色」相同的抓取动作，最后再把夹爪
   * 转到小车的另一侧（正后方）。
   *
   * 步骤（严格按序，任一步失败立即中止，不再执行后续步骤）：
   *   1. SERVO3 复位（0° 正前方）、SERVO2 复位（0° 抬平）、气杆张开
   *   2. SERVO2 下压到行程端点（标定 min 点）
   *   3. 气杆收缩
   *   4. SERVO2 复位（0° 抬平）、SERVO3 顺时针转到 180°（正后方）
   *
   * @returns {Promise<object>} 宏执行结果（见 _executePlan）。
   */
  async faceBlue() {
    const plan = this._facePlan()
    if (!Array.isArray(plan)) return plan
    const geo3 = servoGeo('servo3')
    plan.push({
      label: `SERVO3 顺时针转到 ${geo3.maxAngle}°（行程端点/正后方）`,
      run: () => this.servoRotate('servo3', geo3.maxAngle),
      settleMs: 0,
    })
    return this._executePlan('face-blue', '面向蓝色', plan)
  }

  /**
   * 组合动作「面向红蓝双色面」：在侧向夹住双色面，回正后抬平并松开。
   *
   * 步骤（严格按序，任一步失败立即中止）：
   *   1. SERVO3 复位（0° 正前方）、SERVO2 复位（0° 抬平）、气杆张开
   *   2. SERVO2 下压到标定下限、SERVO3 顺时针转到标定中点（侧向）
   *   3. 气杆收缩
   *   4. SERVO3 复位（0° 正前方）
   *   5. 气杆张开 + SERVO2 复位（0° 抬平）（两条命令连发，机构上同时进行）
   *
   * 注意：第 4 步在 SERVO2 下压状态下把 SERVO3 从侧向转回正前方，可能
   * 擦碰周围结构；当前按需求保留，真机使用时需留意。
   *
   * @returns {Promise<object>} 宏执行结果（见 _executePlan）。
   */
  async faceRedBlue() {
    const plan = this._redBluePlan()
    if (!Array.isArray(plan)) return plan
    return this._executePlan('face-red-blue', '面向红蓝双色面', plan)
  }

  /**
   * 「面向红蓝双色面」的步骤计划：在 SERVO2 下压位转到 SERVO3 行程中点
   * （侧向/双色面）夹取，再回正、抬平并松开。
   *
   * 侧向角由标定推导：SERVO3 从复位位（正前方）顺时针走完整个行程即到
   * 正后方，双色面位于行程中点（当前 0°~180° 标定 → 90°）；重新标定后
   * 动作语义自动跟随，不写死角度。
   *
   * @returns {Array<{ label: string, run: () => Promise<object>, settleMs: number }>}
   */
  _redBluePlan() {
    const plan = this._grabPlan()
    if (!Array.isArray(plan)) return plan
    // _grabPlan() 已确认两个舵机标定有效，这里必有映射。
    const geo3 = servoGeo('servo3')
    const sideAngle = Math.round(geo3.resetAngle + (geo3.maxAngle - geo3.resetAngle) / 2)
    plan.push(
      {
        label: `SERVO3 顺时针转到标定中点 ${sideAngle}°（侧向/双色面）`,
        run: () => this.servoRotate('servo3', sideAngle),
        settleMs: MACRO_SETTLE_MS.servo,
      },
      { label: '气杆收缩', run: () => this.cylinder('retract'), settleMs: MACRO_SETTLE_MS.cylinder },
      { label: 'SERVO3 复位（0° 正前方）', run: () => this.servoRotate('servo3', 0), settleMs: MACRO_SETTLE_MS.servo },
      // 最后两步连发（settle=0）：先松开气杆、再把 SERVO2 抬平，机构上同时进行。
      { label: '气杆张开', run: () => this.cylinder('extend'), settleMs: 0 },
      { label: 'SERVO2 复位（0° 抬平）', run: () => this.servoRotate('servo2', 0), settleMs: 0 },
    )
    return plan
  }

  /**
   * 「面向红色 / 面向蓝色 / 面向红蓝双色面」共用的前 4 步：
   * SERVO3 / SERVO2 复位 → 气杆张开 → SERVO2 下压到行程端点。
   *
   * 动作语义 = 「走到行程端点」：下压目标取 SERVO2 量程下限（标定 min 点），
   * 不要求某个写死的机械姿态；整套动作开始前先校验标定与目标可达性。
   *
   * @returns {Array<{ label: string, run: () => Promise<object>, settleMs: number }>}
   */
  _grabPlan() {
    const geo2 = servoGeo('servo2')
    const geo3 = servoGeo('servo3')
    if (geo2 === null || geo3 === null) {
      return {
        kind: 'macro',
        action: 'face-plan',
        ok: false,
        steps: [],
        failedStep: null,
        message: `舵机标定配置无效，组合动作已禁止：${getServoCalibration().errors.join('；')}`,
      }
    }
    const downTarget = geo2.minAngle
    return [
      { label: 'SERVO3 复位（0° 正前方）', run: () => this.servoRotate('servo3', 0), settleMs: MACRO_SETTLE_MS.servo },
      { label: 'SERVO2 复位（0° 抬平）', run: () => this.servoRotate('servo2', 0), settleMs: MACRO_SETTLE_MS.servo },
      { label: '气杆张开', run: () => this.cylinder('extend'), settleMs: MACRO_SETTLE_MS.cylinder },
      {
        label: `SERVO2 下压到行程端点 ${downTarget}°`,
        run: () => this.servoRotate('servo2', downTarget),
        settleMs: MACRO_SETTLE_MS.servo,
      },
    ]
  }

  /**
   * 「面向红色 / 面向蓝色」共用的抓取动作序列：
   * _grabPlan() 的 4 步 + 气杆收缩 + SERVO2 复位。
   * 「面向红色」到此为止；「面向蓝色」在此基础上再追加一步 SERVO3 转向。
   *
   * @returns {Array<{ label: string, run: () => Promise<object>, settleMs: number }>}
   */
  _facePlan() {
    const plan = this._grabPlan()
    if (!Array.isArray(plan)) return plan
    plan.push(
      { label: '气杆收缩', run: () => this.cylinder('retract'), settleMs: MACRO_SETTLE_MS.cylinder },
      { label: 'SERVO2 复位（0° 抬平）', run: () => this.servoRotate('servo2', 0), settleMs: MACRO_SETTLE_MS.servo },
    )
    return plan
  }

  /**
   * 顺序执行一个组合动作计划：每步之间留有机械稳定等待
   * （舵机 800 ms / 气杆 500 ms，由 settleMs 指定），任一步失败立即中止。
   *
   * @param {string} action 宏标识（如 'face-red'）。
   * @param {string} displayName 显示名（如 '面向红色'）。
   * @param {Array<{ label: string, run: () => Promise<object>, settleMs: number }>} plan 步骤计划。
   * @returns {Promise<object>} { kind:'macro', action, ok,
   *   steps: [{ step, label, ok, outcome, message }], failedStep, message }。
   */
  async _executePlan(action, displayName, plan) {
    const steps = []
    let failedStep = null
    for (let index = 0; index < plan.length; index += 1) {
      const { label, run, settleMs } = plan[index]
      const step = { step: index + 1, label, ok: false, outcome: 'failed', message: '' }
      try {
        const result = await run()
        step.ok = result.ok === true
        step.outcome = result.outcome ?? (step.ok ? 'changed' : 'failed')
        step.message = result.message ?? ''
      } catch (error) {
        step.message = `串口通信失败：${error.message}`
      }
      steps.push(step)
      if (!step.ok) {
        failedStep = step.step
        break
      }
      if (settleMs > 0) await sleep(settleMs)
    }

    const ok = failedStep === null
    return {
      kind: 'macro',
      action,
      ok,
      steps,
      failedStep,
      message: ok
        ? `「${displayName}」全部 ${steps.length} 步执行完成`
        : `「${displayName}」在第 ${failedStep} 步中止：${steps[steps.length - 1]?.message ?? '未知错误'}`,
    }
  }

  /**
   * 汇总三个执行器的状态（/api/state 用；任何一项失败都不抛出）。
   *
   * @returns {Promise<{ ok: boolean, servo2: object, servo3: object, cylinder: object }>}
   */
  async fullStatus() {
    const safe = async (fn, fallback) => {
      try {
        return await fn()
      } catch (error) {
        return { ok: false, outcome: 'failed', message: `串口通信失败：${error.message}`, ...fallback }
      }
    }
    // 顺序执行（内部已入队，天然串行）。
    const servo2 = await safe(() => this.servoStatus('servo2'), { servo: 'servo2', angle: null })
    const servo3 = await safe(() => this.servoStatus('servo3'), { servo: 'servo3', angle: null })
    const cylinder = await safe(() => this.cylinder('status'), { state: null })
    // 附带当前标定摘要：前端据此显示量程/版本，与 Harness 工具输出对照确认
    // 两端读到同一份配置。
    return {
      ok: servo2.ok || servo3.ok || cylinder.ok,
      servo2,
      servo3,
      cylinder,
      calibration: calibrationSummary(),
    }
  }

  /** 关闭常驻串口（服务器退出时调用）。 */
  async close() {
    await this._invalidateSession()
  }
}
