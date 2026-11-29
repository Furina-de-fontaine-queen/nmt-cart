/**
 * Row configuration for dsh-driver.
 *
 * The plugin reads its row config from `cordis.patch.yml`. Every field is
 * optional; `resolveConfig()` merges user values over the defaults below,
 * validates types, and rejects unknown keys during `apply()`.
 *
 * @module dsh-driver/config
 */

/**
 * Default configuration, mirrored by the `config` block in cordis.patch.yml.
 * The object is frozen so tools cannot mutate the process-wide defaults.
 */
export const DEFAULT_CONFIG = Object.freeze({
  /** Serial device connected to the NMT training board. */
  serialPort: '/dev/ttyUSB0',
  /** Firmware baud rate; fixed at 115200 in the project's demos. */
  baudRate: 115200,
  /** Serial silence (ms) that ends one command's reply for normal actions. */
  commandIdleMs: 1200,
  /**
   * Hard timeout (ms) for normal commands. Self-test actions are longer and
   * have silent observation pauses inside the reply (DEMO TEST ~15 s with a
   * 1.5 s pause; SV2/SV3 TEST ~8 s with a 1.2 s pause), so the implementation
   * must widen idle/timeout per action (project scripts use idle 2.0–2.5 s and
   * total 40 s) instead of reusing these normal-command values.
   */
  commandTimeoutMs: 10000,
  /**
   * Camera capture backend. `'auto'` probes the host and picks the first
   * usable one: a Linux `/dev/video*` node (`v4l2`), otherwise the Windows
   * DirectShow path when running under WSL (`windows`), otherwise an HTTP
   * snapshot endpoint (`http`). Explicit values force one backend.
   */
  cameraBackend: 'auto',
  /**
   * Camera to open.
   * - WSL/Windows (`windows`): DirectShow friendly name, e.g.
   *   `c922 Pro Stream Webcam`; empty string means "first video device".
   * - Linux (`v4l2`): V4L2 device node, e.g. `/dev/video0`.
   */
  cameraName: 'c922 Pro Stream Webcam',
  /** V4L2 device node, used only when cameraBackend resolves to `'v4l2'`. */
  cameraDevice: '/dev/video0',
  /** HTTP snapshot endpoint, used only when cameraBackend is `'http'`. */
  cameraSnapshotUrl: '',
  /**
   * ffmpeg executable used for local capture. Empty string auto-discovers:
   * `$DSH_FFMPEG_PATH`, `ffmpeg` on PATH, or the ffmpeg.exe bundled by the
   * Windows `imageio-ffmpeg` Python package when running under WSL.
   */
  ffmpegPath: '',
  /** Requested capture size (`WIDTHxHEIGHT`); empty string defers to the driver default. */
  videoSize: '1280x720',
  /** Hard timeout (ms) for one capture process. */
  captureTimeoutMs: 15000,
  /** Capture output directory; empty string means the OS temp directory. */
  frameDirectory: '',
})

/** Keys accepted by the row config. */
const CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_CONFIG))

/** Camera backends the plugin knows how to drive. */
export const CAMERA_BACKENDS = Object.freeze(['auto', 'v4l2', 'windows', 'http'])

/**
 * @param {unknown} value Candidate value.
 * @returns {boolean} True for a plain, non-array object.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Merge the row config over DEFAULT_CONFIG and validate it.
 *
 * @param {object} [config] Raw row config.
 * @returns {typeof DEFAULT_CONFIG} Resolved, validated configuration.
 */
export function resolveConfig(config = {}) {
  if (!isPlainObject(config)) {
    throw new TypeError('dsh-driver: row config must be an object')
  }

  const unknown = Object.keys(config).filter((key) => !CONFIG_KEYS.includes(key))
  if (unknown.length > 0) {
    throw new TypeError(
      `dsh-driver: unknown config key(s) ${unknown.map((key) => JSON.stringify(key)).join(', ')}; ` +
        `expected only ${CONFIG_KEYS.join(', ')}`,
    )
  }

  const resolved = { ...DEFAULT_CONFIG, ...config }

  if (typeof resolved.serialPort !== 'string' || resolved.serialPort.trim() === '') {
    throw new TypeError('dsh-driver: serialPort must be a non-empty string, e.g. "/dev/ttyUSB0"')
  }
  if (!Number.isInteger(resolved.baudRate) || resolved.baudRate <= 0) {
    throw new TypeError('dsh-driver: baudRate must be a positive integer')
  }
  if (!Number.isInteger(resolved.commandIdleMs) || resolved.commandIdleMs < 100) {
    throw new TypeError('dsh-driver: commandIdleMs must be an integer >= 100')
  }
  if (!Number.isInteger(resolved.commandTimeoutMs) || resolved.commandTimeoutMs <= resolved.commandIdleMs) {
    throw new TypeError('dsh-driver: commandTimeoutMs must be an integer greater than commandIdleMs')
  }
  if (!CAMERA_BACKENDS.includes(resolved.cameraBackend)) {
    throw new TypeError(`dsh-driver: cameraBackend must be one of ${CAMERA_BACKENDS.join(', ')}`)
  }
  for (const key of [
    'cameraName',
    'cameraDevice',
    'cameraSnapshotUrl',
    'ffmpegPath',
    'videoSize',
    'frameDirectory',
  ]) {
    if (typeof resolved[key] !== 'string') {
      throw new TypeError(`dsh-driver: ${key} must be a string`)
    }
  }
  if (!Number.isInteger(resolved.captureTimeoutMs) || resolved.captureTimeoutMs < 2000) {
    throw new TypeError('dsh-driver: captureTimeoutMs must be an integer >= 2000')
  }
  if (resolved.videoSize.trim() !== '' && !/^\d{2,5}x\d{2,5}$/.test(resolved.videoSize.trim())) {
    throw new TypeError(
      'dsh-driver: videoSize must be empty or look like "1280x720" (width x height)',
    )
  }
  if (resolved.cameraBackend === 'v4l2' && resolved.cameraDevice.trim() === '') {
    throw new TypeError('dsh-driver: cameraDevice is required when cameraBackend is "v4l2"')
  }
  if (resolved.cameraBackend === 'http' && resolved.cameraSnapshotUrl.trim() === '') {
    throw new TypeError('dsh-driver: cameraSnapshotUrl is required when cameraBackend is "http"')
  }

  return Object.freeze(resolved)
}
