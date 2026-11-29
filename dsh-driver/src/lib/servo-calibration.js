/**
 * 舵机标定的唯一权威来源（2026-11-27 标定方案）。
 *
 * nmt-web 与 dsh-driver（Harness 插件）共用本模块换算观察者视角角度
 * （softwareDeg）与串口 `SET` 下发的舵机角度码（servoDeg）。重新安装舵机、
 * 调整零位或缩行程时，只改 `config/servo-calibration.json`（或让两个进程
 * 通过环境变量 `NMT_SERVO_CALIBRATION_PATH` 指向同一个绝对路径），再重启
 * Web 服务、重载 Harness 插件即可；不需要改任何代码。
 *
 * 换算规则：相邻标定点之间线性插值，再按固件要求取整；状态显示用同一组
 * 标定点反算。复位点可以与端点重合，也可以位于行程中间；servoDeg 可随
 * softwareDeg 递增或递减（可表达舵机反装），但映射必须单调。
 *
 * 配置无效时（缺字段、复位点/端点顺序错、映射非单调、servoDeg 越界）：
 * `loadServoCalibration()` 返回 `ok: false` 并列出具体字段错误，此时两端
 * 都禁止舵机动作。
 *
 * @module dsh-driver/lib/servo-calibration
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 底板 PWM 几何常量（PCA9685 50 Hz，500–2500 µs = 0–180°）。
 * 这是电路/固件常量，不属于标定，两端必须与固件保持一致。
 */
export const PWM = Object.freeze({
  minUs: 500,
  maxUs: 2500,
  pwmPeriodUs: 20000,
  tickCount: 4096,
})

/** 与固件一致的舵机代码 → 脉宽换算（截断）。 */
export function degToPulseUs(deg) {
  const clamped = Math.min(180, Math.max(0, deg))
  return PWM.minUs + Math.trunc(((PWM.maxUs - PWM.minUs) * clamped) / 180)
}

/** 与固件 usToTicks() 一致的脉宽 → 12-bit tick 换算（截断）。 */
export function pulseUsToTicks(us) {
  return Math.floor((us * PWM.tickCount) / PWM.pwmPeriodUs)
}

/**
 * PCA9685 OFF 寄存器 tick → 舵机代码（四舍五入到整度）。
 * 寄存器 0 或全关位表示该通道无 PWM 输出，返回 null。
 *
 * @param {number | null} ticks OFF 寄存器值。
 * @returns {number | null} 舵机代码，无输出时为 null。
 */
export function ticksToServoDeg(ticks) {
  if (ticks === null || ticks === 0 || ticks >= PWM.tickCount) return null
  const us = (ticks * PWM.pwmPeriodUs) / PWM.tickCount
  return Math.round(((us - PWM.minUs) * 180) / (PWM.maxUs - PWM.minUs))
}

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** 仓库内默认配置路径（dsh-driver/config/servo-calibration.json）。 */
export const DEFAULT_CALIBRATION_PATH = join(MODULE_DIR, '..', '..', 'config', 'servo-calibration.json')

/** 标定 JSON 中每个舵机必须提供的三个点。 */
const POINT_KEYS = Object.freeze(['min', 'reset', 'max'])

/**
 * @param {unknown} value Candidate value.
 * @returns {boolean} True for a plain, non-array object.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * @param {unknown} value Candidate value.
 * @returns {value is number} True for a finite number.
 */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * @param {string} path 配置文件路径。
 * @returns {string} 文件内容的短哈希（配置版本标识）。
 */
function hashFile(path) {
  try {
    return createHash('sha1').update(readFileSync(path)).digest('hex').slice(0, 8)
  } catch {
    return 'unavailable'
  }
}

/**
 * 校验并构建单个舵机的标定映射。
 *
 * @param {string} name 舵机键（'servo2' | 'servo3'），用于报错定位。
 * @param {unknown} raw 配置中该舵机的原始值。
 * @returns {{ ok: boolean, errors: string[], points: Array<{softwareDeg: number, servoDeg: number}>, minAngle: number, maxAngle: number, resetAngle: number, toServoDeg: (angle: number) => number, toSoftwareDeg: (servoDeg: number) => number } | null}
 *   无效时返回 null（errors 由调用方收集）；有效时返回完整映射。
 */
function buildServoMap(name, raw, errors) {
  if (!isPlainObject(raw)) {
    errors.push(`${name}: 必须是对象（含 min / reset / max 三个标定点）`)
    return null
  }

  /** @type {Record<string, {softwareDeg: number, servoDeg: number}>} */
  const points = {}
  for (const key of POINT_KEYS) {
    const point = raw[key]
    if (!isPlainObject(point)) {
      errors.push(`${name}.${key}: 必须是对象（{ "softwareDeg": 数, "servoDeg": 数 }）`)
      continue
    }
    if (!isFiniteNumber(point.softwareDeg)) {
      errors.push(`${name}.${key}.softwareDeg: 必须是有限数值`)
      continue
    }
    if (!isFiniteNumber(point.servoDeg)) {
      errors.push(`${name}.${key}.servoDeg: 必须是有限数值`)
      continue
    }
    if (point.servoDeg < 0 || point.servoDeg > 180) {
      errors.push(`${name}.${key}.servoDeg: ${point.servoDeg} 超出固件量程 0~180`)
      continue
    }
    points[key] = { softwareDeg: point.softwareDeg, servoDeg: point.servoDeg }
  }
  if (Object.keys(points).length !== POINT_KEYS.length) return null

  const { min, reset, max } = points
  if (!(min.softwareDeg <= reset.softwareDeg && reset.softwareDeg <= max.softwareDeg)) {
    errors.push(
      `${name}: 标定点顺序错误，要求 min.softwareDeg ≤ reset.softwareDeg ≤ max.softwareDeg` +
        `（实际 ${min.softwareDeg} / ${reset.softwareDeg} / ${max.softwareDeg}）`,
    )
    return null
  }

  // 按 softwareDeg 排序并去掉完全重合的点（复位点与端点重合是合法配置）。
  const sorted = [min, reset, max]
    .slice()
    .sort((a, b) => a.softwareDeg - b.softwareDeg)
    .filter(
      (point, index, list) =>
        index === 0 ||
        point.softwareDeg !== list[index - 1].softwareDeg ||
        point.servoDeg !== list[index - 1].servoDeg,
    )

  // 映射必须单调：softwareDeg 递增时 servoDeg 严格递增或严格递减（同向或
  // 反向均可表达，但不能出现平台/折返，否则插值与反算不唯一）。
  for (let index = 1; index < sorted.length; index += 1) {
    const prev = sorted[index - 1]
    const curr = sorted[index]
    if (curr.softwareDeg === prev.softwareDeg) {
      errors.push(
        `${name}: softwareDeg=${curr.softwareDeg} 处各点 servoDeg 不一致` +
          `（${prev.servoDeg} vs ${curr.servoDeg}），无法插值`,
      )
      return null
    }
    if (curr.servoDeg === prev.servoDeg) {
      errors.push(
        `${name}: softwareDeg ${prev.softwareDeg}~${curr.softwareDeg} 区间 servoDeg 恒为 ${curr.servoDeg}，` +
          '映射非严格单调，无法反算',
      )
      return null
    }
  }
  const increasing = sorted[sorted.length - 1].servoDeg > sorted[0].servoDeg

  /**
   * 软件角度 → 舵机角度码：相邻标定点线性插值后取整，并按固件量程夹取。
   *
   * @param {number} angle 观察者视角角度。
   * @returns {number} 舵机角度码（0~180 整数）。
   */
  const toServoDeg = (angle) => {
    if (!Number.isFinite(angle)) throw new TypeError(`${name}: 角度必须是数值`)
    if (angle < min.softwareDeg || angle > max.softwareDeg) {
      throw new RangeError(
        `${name}: 角度 ${angle}° 超出量程 ${min.softwareDeg}° ~ ${max.softwareDeg}°`,
      )
    }
    let servoDeg
    if (angle <= sorted[0].softwareDeg) {
      servoDeg = sorted[0].servoDeg
    } else if (angle >= sorted[sorted.length - 1].softwareDeg) {
      servoDeg = sorted[sorted.length - 1].servoDeg
    } else {
      let index = 0
      while (index < sorted.length - 2 && angle > sorted[index + 1].softwareDeg) index += 1
      const a = sorted[index]
      const b = sorted[index + 1]
      servoDeg = a.servoDeg + ((angle - a.softwareDeg) * (b.servoDeg - a.servoDeg)) / (b.softwareDeg - a.softwareDeg)
    }
    return Math.min(180, Math.max(0, Math.round(servoDeg)))
  }

  /**
   * 舵机角度码 → 软件角度：同一组标定点反算（线性插值的逆）。
   *
   * @param {number} servoDeg 舵机角度码（0~180）。
   * @returns {number} 观察者视角角度（取整到 0.1°）。
   */
  const toSoftwareDeg = (servoDeg) => {
    if (!Number.isFinite(servoDeg)) return null
    const clamped = Math.min(
      increasing ? sorted[sorted.length - 1].servoDeg : sorted[0].servoDeg,
      Math.max(increasing ? sorted[0].servoDeg : sorted[sorted.length - 1].servoDeg, servoDeg),
    )
    const first = sorted[0].servoDeg
    const last = sorted[sorted.length - 1].servoDeg
    if (increasing ? clamped <= first : clamped >= first) {
      return Math.round(sorted[0].softwareDeg * 10) / 10
    }
    if (increasing ? clamped >= last : clamped <= last) {
      return Math.round(sorted[sorted.length - 1].softwareDeg * 10) / 10
    }
    for (let index = 0; index < sorted.length - 1; index += 1) {
      const a = sorted[index]
      const b = sorted[index + 1]
      const inSegment = increasing
        ? clamped >= a.servoDeg && clamped <= b.servoDeg
        : clamped <= a.servoDeg && clamped >= b.servoDeg
      if (inSegment) {
        const ratio = (clamped - a.servoDeg) / (b.servoDeg - a.servoDeg)
        return Math.round((a.softwareDeg + ratio * (b.softwareDeg - a.softwareDeg)) * 10) / 10
      }
    }
    return null
  }

  return {
    ok: true,
    errors: [],
    points: sorted,
    minAngle: min.softwareDeg,
    maxAngle: max.softwareDeg,
    resetAngle: reset.softwareDeg,
    increasing,
    toServoDeg,
    toSoftwareDeg,
  }
}

/**
 * 加载并校验舵机标定配置。
 *
 * @param {string} [explicitPath] 显式配置路径；缺省用
 *   `NMT_SERVO_CALIBRATION_PATH` 环境变量，再缺省用仓库内默认 JSON。
 * @returns {{ ok: boolean, path: string, version: string, loadedAt: string,
 *   servo2: object | null, servo3: object | null, errors: string[] }}
 *   `ok=false` 时 `errors` 列出具体字段，两个舵机映射可能为 null。
 */
export function loadServoCalibration(explicitPath) {
  const path = explicitPath ?? process.env.NMT_SERVO_CALIBRATION_PATH ?? DEFAULT_CALIBRATION_PATH
  /** @type {string[]} */
  const errors = []

  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      path,
      version: hashFile(path),
      loadedAt: new Date().toISOString(),
      servo2: null,
      servo3: null,
      errors: [`无法读取/解析标定配置 ${path}：${error.message}`],
    }
  }

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      path,
      version: hashFile(path),
      loadedAt: new Date().toISOString(),
      servo2: null,
      servo3: null,
      errors: [`标定配置 ${path} 必须是 JSON 对象`],
    }
  }

  const servo2 = buildServoMap('servo2', raw.servo2, errors)
  const servo3 = buildServoMap('servo3', raw.servo3, errors)

  return {
    ok: errors.length === 0,
    path,
    version: hashFile(path),
    loadedAt: new Date().toISOString(),
    servo2,
    servo3,
    errors,
  }
}

/** @type {ReturnType<typeof loadServoCalibration> | null} */
let cached = null

/**
 * 进程内单例标定（第一版为显式重载语义：进程启动时加载一次；
 * 改配置后重启 Web 服务 / 重载 Harness 插件生效）。
 *
 * @returns {ReturnType<typeof loadServoCalibration>}
 */
export function getServoCalibration() {
  if (cached === null) cached = loadServoCalibration()
  return cached
}

/**
 * 丢弃缓存并重新加载标定（显式重载入口；正常流程不需要调用）。
 *
 * @returns {ReturnType<typeof loadServoCalibration>}
 */
export function reloadServoCalibration() {
  cached = loadServoCalibration()
  return cached
}

/**
 * 标定摘要（Web 状态接口 / Harness 工具输出共用，便于确认两端读到同一份
 * 配置：比较 version 与量程即可）。
 *
 * @returns {{ ok: boolean, path: string, version: string, loadedAt: string, errors: string[],
 *   servo2: { minAngle: number, maxAngle: number, resetAngle: number, points: Array<{softwareDeg: number, servoDeg: number}> } | null,
 *   servo3: { minAngle: number, maxAngle: number, resetAngle: number, points: Array<{softwareDeg: number, servoDeg: number}> } | null }}
 */
export function calibrationSummary() {
  const cal = getServoCalibration()
  const pick = (map) =>
    map === null
      ? null
      : {
          minAngle: map.minAngle,
          maxAngle: map.maxAngle,
          resetAngle: map.resetAngle,
          points: map.points,
        }
  return {
    ok: cal.ok,
    path: cal.path,
    version: cal.version,
    loadedAt: cal.loadedAt,
    errors: cal.errors,
    servo2: pick(cal.servo2),
    servo3: pick(cal.servo3),
  }
}
