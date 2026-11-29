/**
 * Camera frame capture backend for the NMT training cart.
 *
 * Three capture paths exist, selected by `config.cameraBackend`:
 * - `'v4l2'` — a Linux V4L2 device node (`config.cameraDevice`, e.g.
 *   `/dev/video0`). Only usable when the kernel actually exposes the camera.
 * - `'windows'` — the camera is attached to the Windows host, while DSH runs
 *   inside WSL. Frames are grabbed through the Windows DirectShow filter graph
 *   by running a Windows `ffmpeg.exe` through WSL interop
 *   (`-f dshow -i video=<friendly name>`). This is the path used on this
 *   machine: `c922 Pro Stream Webcam`, USB `VID_046D&PID_085C`.
 * - `'http'` — an HTTP snapshot endpoint (`config.cameraSnapshotUrl`), for an
 *   ESP32-CAM / MJPEG server that is reachable over the network.
 *
 * `'auto'` resolves at call time: an existing `cameraDevice` wins, then WSL
 * selects the Windows path, then a configured snapshot URL.
 *
 * Frames are saved as JPEG under `config.frameDirectory` (empty = a
 * per-user temp directory) with a timestamped file name; the newest 40 frames
 * of the default directory are kept. The tool layer turns the saved file into
 * an attachment image block (and keeps the path as a `read_image` fallback).
 *
 * No dependency beyond Node built-ins: capture shells out to ffmpeg, which is
 * auto-discovered from config, `$DSH_FFMPEG_PATH`, `PATH`, or the ffmpeg.exe
 * bundled by the Windows `imageio-ffmpeg` Python package.
 *
 * @module dsh-driver/lib/camera
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'

/** Default number of timestamped frames kept in the default frame directory. */
const KEEP_FRAMES = 40

/** File-name prefix for frames saved in the default directory. */
const DEFAULT_FRAME_PREFIX = 'nmt-frame-'

/**
 * Failure of a camera capture operation, carrying model-actionable hints.
 */
export class CameraError extends Error {
  /**
   * @param {string} message Human-readable failure summary.
   * @param {object} [options] Extra context.
   * @param {string} [options.code] Stable machine-readable code.
   * @param {string[]} [options.nextActions] What the model/user should try next.
   * @param {string | null} [options.detail] Raw tool output excerpt, if useful.
   * @param {Error} [options.cause] Original error.
   */
  constructor(message, { code = 'CAMERA_ERROR', nextActions = [], detail = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'CameraError'
    /** @type {string} */
    this.code = code
    /** @type {string[]} */
    this.nextActions = nextActions
    /** @type {string | null} */
    this.detail = detail
  }
}

/**
 * @param {AbortSignal | undefined} signal Tool execution signal.
 * @returns {void}
 */
function throwIfAborted(signal) {
  signal?.throwIfAborted?.()
}

/** Cached WSL detection result. */
let cachedIsWsl

/**
 * Whether this process runs inside WSL (Windows camera reachable via interop).
 *
 * @returns {boolean}
 */
export function isWsl() {
  if (cachedIsWsl !== undefined) return cachedIsWsl
  try {
    cachedIsWsl = readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft')
  } catch {
    cachedIsWsl = false
  }
  return cachedIsWsl
}

/**
 * Convert a WSL POSIX path (`/mnt/d/...`) to a Windows path (`D:\...`).
 *
 * @param {string} filePath POSIX path.
 * @returns {string} A path the Windows ffmpeg.exe can open.
 */
export function toWindowsPath(filePath) {
  const match = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(filePath)
  if (match === null) return filePath
  return `${match[1].toUpperCase()}:\\${match[2].replaceAll('/', '\\')}`
}

/**
 * Convert a Windows path (`D:\...`) to its WSL mount path (`/mnt/d/...`).
 *
 * @param {string} filePath Windows path.
 * @returns {string} POSIX path.
 */
export function fromWindowsPath(filePath) {
  const match = /^([a-zA-Z]):\\(.*)$/.exec(filePath)
  if (match === null) return filePath
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`
}

/**
 * Run one short helper process and collect its output.
 *
 * @param {string} file Executable.
 * @param {string[]} args Arguments.
 * @param {number} timeoutMs Hard timeout.
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, error: Error | null }>}
 */
function runCommand(file, args, timeoutMs) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        resolvePromise({
          ok: error === null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error,
        })
      },
    )
  })
}

/**
 * @param {string} filePath Candidate executable path.
 * @returns {boolean} True when it is an existing regular file.
 */
function isExecutableFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

/**
 * List Windows `.exe` candidates bundled with `imageio-ffmpeg` inside the
 * default WSL mount of the C: drive.
 *
 * @returns {Promise<string[]>} POSIX paths of matching ffmpeg executables.
 */
async function findBundledWindowsFfmpeg() {
  const found = []
  let users = []
  try {
    users = await readdir('/mnt/c/Users')
  } catch {
    return found
  }
  const packageRoots = [
    'miniconda3/lib/site-packages',
    'anaconda3/lib/site-packages',
    'miniforge3/lib/site-packages',
    'AppData/Roaming/Python/Python313/site-packages',
    'AppData/Roaming/Python/Python312/site-packages',
    'AppData/Local/Programs/Python/Python313/Lib/site-packages',
    'AppData/Local/Programs/Python/Python312/Lib/site-packages',
  ]
  for (const user of users) {
    if (user === 'Public' || user === 'Default' || user === 'Default User' || user === 'All Users') {
      continue
    }
    for (const root of packageRoots) {
      const binaryDir = `/mnt/c/Users/${user}/${root}/imageio_ffmpeg/binaries`
      let entries = []
      try {
        entries = await readdir(binaryDir)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (/^ffmpeg-win-.*\.exe$/i.test(entry)) {
          const candidate = join(binaryDir, entry)
          if (isExecutableFile(candidate)) found.push(candidate)
        }
      }
    }
  }
  return found
}

/**
 * Ask a Windows Python interpreter where `imageio_ffmpeg` keeps ffmpeg.exe.
 *
 * @returns {Promise<string[]>} POSIX paths to candidate ffmpeg executables.
 */
async function findWindowsFfmpegViaPython() {
  const candidates = []
  const interpreters = []
  for (const lookup of ['python.exe', 'py.exe']) {
    // eslint-disable-next-line no-await-in-loop -- one cheap lookup per name
    const where = await runCommand('where.exe', [lookup], 5000)
    if (where.ok) {
      for (const line of where.stdout.split(/\r?\n/)) {
        if (line.trim() !== '') interpreters.push(fromWindowsPath(line.trim()))
      }
    }
  }
  for (const interpreter of interpreters.slice(0, 6)) {
    const args =
      basename(interpreter).toLowerCase() === 'py.exe'
        ? ['-3', '-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())']
        : ['-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())']
    // eslint-disable-next-line no-await-in-loop -- stop at the first working interpreter
    const probe = await runCommand(interpreter, args, 15000)
    if (!probe.ok) continue
    const line = probe.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? ''
    if (line === '') continue
    const candidate = fromWindowsPath(line)
    if (isExecutableFile(candidate)) candidates.push(candidate)
  }
  return candidates
}

/** Cached Windows %TEMP% directory in WSL form. */
let cachedWindowsTemp

/**
 * Resolve the Windows temp directory so a Windows ffmpeg.exe has a writable
 * output path even when the plugin's frame directory is a Linux-only path
 * such as `/tmp/...` (Windows processes cannot write there).
 *
 * @returns {Promise<string>} WSL path of `%TEMP%`.
 */
async function windowsTempDirectory() {
  if (cachedWindowsTemp !== undefined) return cachedWindowsTemp
  const probe = await runCommand('cmd.exe', ['/c', 'echo', '%TEMP%'], 8000)
  const raw = probe.ok ? probe.stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? '' : ''
  const converted = raw === '' ? '' : fromWindowsPath(raw)
  cachedWindowsTemp = converted !== '' && existsSync(converted)
    ? converted
    : '/mnt/c/Users/Public/Downloads'
  return cachedWindowsTemp
}

/** Cached ffmpeg path per configured override and preferred platform. */
const ffmpegCache = new Map()

/**
 * Resolve the ffmpeg executable used for local capture.
 *
 * Search order: `config.ffmpegPath`, `$DSH_FFMPEG_PATH`, then the platform
 * that matches the capture backend (Windows `ffmpeg.exe` first for `windows`,
 * a native binary first otherwise), then the other platform as a fallback.
 *
 * @param {{ ffmpegPath: string }} config Resolved plugin configuration.
 * @param {'windows' | 'native'} [preferred] Preferred executable flavour.
 * @returns {Promise<string | null>} Absolute path, or null when none was found.
 */
export async function findFfmpeg(config, preferred = isWsl() ? 'windows' : 'native') {
  const cacheKey = `${config.ffmpegPath === '' ? '<auto>' : config.ffmpegPath}|${preferred}`
  if (ffmpegCache.has(cacheKey)) return ffmpegCache.get(cacheKey)

  /** @type {string[]} */
  const candidates = []
  const configured = config.ffmpegPath.trim()
  if (configured !== '') candidates.push(configured)
  const fromEnv = (process.env.DSH_FFMPEG_PATH ?? '').trim()
  if (fromEnv !== '') candidates.push(fromEnv)
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      ffmpegCache.set(cacheKey, candidate)
      return candidate
    }
  }

  const native = async () => {
    const fromPath = await runCommand('which', ['ffmpeg'], 5000)
    if (!fromPath.ok) return null
    const candidate = fromPath.stdout.trim().split(/\r?\n/)[0] ?? ''
    return candidate !== '' && isExecutableFile(candidate) ? candidate : null
  }
  const windows = async () => {
    if (!isWsl()) return null
    const whereFfmpeg = await runCommand('where.exe', ['ffmpeg.exe'], 5000)
    if (whereFfmpeg.ok) {
      for (const line of whereFfmpeg.stdout.split(/\r?\n/)) {
        const candidate = fromWindowsPath(line.trim())
        if (candidate !== '' && isExecutableFile(candidate)) return candidate
      }
    }
    const bundled = await findBundledWindowsFfmpeg()
    if (bundled.length > 0) return bundled[0]
    const viaPython = await findWindowsFfmpegViaPython()
    return viaPython[0] ?? null
  }

  const order = preferred === 'windows' ? [windows, native] : [native, windows]
  for (const probe of order) {
    // eslint-disable-next-line no-await-in-loop -- ordered fallback probes
    const found = await probe()
    if (found !== null) {
      ffmpegCache.set(cacheKey, found)
      return found
    }
  }

  ffmpegCache.set(cacheKey, null)
  return null
}

/**
 * @param {object} config Resolved plugin configuration.
 * @returns {'v4l2' | 'windows' | 'http'} Explicit backend, or the auto choice.
 */
export function resolveCameraBackend(config) {
  const configured = config.cameraBackend
  if (configured === 'v4l2') {
    if (!existsSync(config.cameraDevice)) {
      throw new CameraError('摄像头设备不存在或未连接', {
        code: 'CAMERA_DEVICE_MISSING',
        nextActions: ['确认摄像头 USB 已连接后重试；仍失败请联系维护者。'],
      })
    }
    return 'v4l2'
  }
  if (configured === 'windows') {
    if (!isWsl()) {
      throw new CameraError('当前环境的抓帧配置不可用', {
        code: 'CAMERA_BACKEND_UNSUPPORTED',
        nextActions: ['请联系维护者调整摄像头配置。'],
      })
    }
    return 'windows'
  }
  if (configured === 'http') return 'http'

  // 'auto'
  if (existsSync(config.cameraDevice)) return 'v4l2'
  if (isWsl()) return 'windows'
  if (config.cameraSnapshotUrl.trim() !== '') return 'http'
  throw new CameraError('没有检测到可用的摄像头', {
    code: 'CAMERA_BACKEND_MISSING',
    nextActions: ['确认摄像头 USB 已插好；仍失败请联系维护者配置摄像头。'],
  })
}

/**
 * Parse JPEG intrinsic dimensions from the SOF segment.
 *
 * @param {Buffer} data Encoded JPEG bytes.
 * @returns {{ width: number, height: number } | null}
 */
export function jpegDimensions(data) {
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1
      continue
    }
    const marker = data[offset + 1]
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd9) return null
    const length = data.readUInt16BE(offset + 2)
    if (length < 2) return null
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      if (offset + 9 > data.length) return null
      return { height: data.readUInt16BE(offset + 5), width: data.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

/**
 * Parse PNG intrinsic dimensions from the IHDR chunk.
 *
 * @param {Buffer} data Encoded PNG bytes.
 * @returns {{ width: number, height: number } | null}
 */
export function pngDimensions(data) {
  if (data.length < 24) return null
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  if (!signature.every((byte, index) => data[index] === byte)) return null
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

/**
 * Identify a supported image media type from the bytes.
 *
 * @param {Buffer} data File bytes.
 * @returns {'image/jpeg' | 'image/png' | null}
 */
export function sniffMediaType(data) {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (pngDimensions(data) !== null) return 'image/png'
  return null
}

/**
 * @param {Buffer} data Image bytes.
 * @param {string} mediaType Detected media type.
 * @returns {{ width: number, height: number } | null}
 */
function imageDimensions(data, mediaType) {
  if (mediaType === 'image/jpeg') return jpegDimensions(data)
  if (mediaType === 'image/png') return pngDimensions(data)
  return null
}

/**
 * Run the ffmpeg capture process, enforcing the timeout and abort signal.
 *
 * @param {string} ffmpegPath Executable.
 * @param {string[]} args Arguments.
 * @param {number} timeoutMs Hard timeout.
 * @param {AbortSignal | undefined} signal Tool execution signal.
 * @returns {Promise<{ code: number | null, timedOut: boolean, stderr: string }>}
 */
function runFfmpeg(ffmpegPath, args, timeoutMs, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    /** @type {import('node:child_process').ChildProcess} */
    let child
    try {
      child = spawn(ffmpegPath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      rejectPromise(
        new CameraError('无法启动抓帧程序', {
          code: 'CAMERA_FFMPEG_SPAWN_FAILED',
          nextActions: ['请联系维护者检查摄像头抓帧配置。'],
          cause: error,
        }),
      )
      return
    }

    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 16000) stderr = stderr.slice(-16000)
    })

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      child.kill('SIGKILL')
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }

    child.on('error', (error) => {
      cleanup()
      rejectPromise(
        new CameraError('抓帧程序运行失败', {
          code: 'CAMERA_FFMPEG_FAILED',
          detail: stderr.trim() === '' ? null : stderr.trim(),
          cause: error,
        }),
      )
    })
    child.on('close', (code) => {
      cleanup()
      resolvePromise({ code, timedOut, stderr })
    })
  })
}

/**
 * List Windows DirectShow video devices via ffmpeg.
 *
 * @param {string} ffmpegPath Windows ffmpeg.exe.
 * @returns {Promise<string[]>} Friendly names, in enumeration order.
 */
async function listDshowVideoDevices(ffmpegPath) {
  const probe = await runCommand(
    ffmpegPath,
    ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
    20000,
  )
  /** @type {string[]} */
  const names = []
  for (const line of probe.stderr.split(/\r?\n/)) {
    const match = /"([^"]+)"\s+\(video\)\s*$/.exec(line.trim())
    if (match !== null) names.push(match[1])
  }
  return names
}

/**
 * Build the ffmpeg capture arguments for one backend.
 *
 * @param {'v4l2' | 'windows'} backend Capture backend.
 * @param {string} device Device node or DirectShow friendly name.
 * @param {string} videoSize Requested `WIDTHxHEIGHT`, or empty string.
 * @param {string} outputPath POSIX path of the JPEG to write.
 * @returns {string[]}
 */
function captureArguments(backend, device, videoSize, outputPath) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin']
  const sizeArgs = videoSize.trim() === '' ? [] : ['-video_size', videoSize.trim()]
  if (backend === 'windows') {
    return [
      ...args,
      '-f',
      'dshow',
      '-rtbufsize',
      '64M',
      ...sizeArgs,
      '-i',
      `video=${device}`,
      '-frames:v',
      '1',
      '-q:v',
      '2',
      '-y',
      toWindowsPath(outputPath),
    ]
  }
  return [
    ...args,
    '-f',
    'v4l2',
    ...sizeArgs,
    '-i',
    device,
    '-frames:v',
    '1',
    '-q:v',
    '2',
    '-y',
    outputPath,
  ]
}

/**
 * Default output directory: `frameDirectory`, or a stable per-user temp dir.
 *
 * @param {{ frameDirectory: string }} config Resolved plugin configuration.
 * @returns {string}
 */
export function defaultFrameDirectory(config) {
  const configured = config.frameDirectory.trim()
  return configured === '' ? join(tmpdir(), 'dsh-driver-frames') : resolve(configured)
}

/**
 * Choose the output file path for one capture.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {{ saveTo?: string }} options Tool options.
 * @returns {{ path: string, custom: boolean }}
 */
function outputPathFor(config, options) {
  const saveTo = (options.saveTo ?? '').trim()
  if (saveTo !== '') {
    const target = isAbsolute(saveTo) ? saveTo : resolve(process.cwd(), saveTo)
    return { path: extname(target) === '' ? `${target}.jpg` : target, custom: true }
  }
  const directory = defaultFrameDirectory(config)
  const stamp = new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')
  return { path: join(directory, `${DEFAULT_FRAME_PREFIX}${stamp}.jpg`), custom: false }
}

/**
 * Delete old frames in the default directory, keeping the newest `keep`.
 *
 * @param {string} directory Frame directory.
 * @param {number} [keep] Frames to keep.
 * @returns {Promise<void>}
 */
async function pruneFrames(directory, keep = KEEP_FRAMES) {
  try {
    const entries = (await readdir(directory)).filter((name) =>
      /^nmt-frame-.*\.(jpe?g|png)$/i.test(name),
    )
    if (entries.length <= keep) return
    const stamped = await Promise.all(
      entries.map(async (name) => {
        const info = await stat(join(directory, name))
        return { name, mtimeMs: info.mtimeMs }
      }),
    )
    stamped.sort((left, right) => right.mtimeMs - left.mtimeMs)
    await Promise.all(
      stamped.slice(keep).map((entry) => unlink(join(directory, entry.name)).catch(() => {})),
    )
  } catch {
    // Pruning is best-effort housekeeping; never fail a capture because of it.
  }
}

/**
 * Fetch one snapshot over HTTP and save it as a JPEG/PNG file.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {{ path: string, custom: boolean }} target Output target.
 * @param {AbortSignal | undefined} signal Tool execution signal.
 * @returns {Promise<{ mediaType: 'image/jpeg' | 'image/png', data: Buffer }>}
 */
async function captureHttp(config, target, signal) {
  const url = config.cameraSnapshotUrl.trim()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), config.captureTimeoutMs)
  timer.unref?.()
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, { signal: controller.signal })
    if (!response.ok) {
      throw new CameraError(`摄像头快照服务返回错误（HTTP ${response.status}）`, {
        code: 'CAMERA_HTTP_STATUS',
        nextActions: ['请联系维护者检查摄像头服务。'],
      })
    }
    const data = Buffer.from(await response.arrayBuffer())
    const mediaType = sniffMediaType(data)
    if (mediaType === null) {
      throw new CameraError('摄像头快照返回的内容不是有效图片', {
        code: 'CAMERA_HTTP_FORMAT',
        nextActions: ['请联系维护者检查摄像头服务配置。'],
        detail: data.subarray(0, 200).toString('utf8'),
      })
    }
    if (mediaType === 'image/png' && extname(target.path).toLowerCase() !== '.png') {
      // Keep the extension faithful to the bytes; attachments name from path.
      target.path = `${target.path.replace(/\.jpe?g$/i, '')}.png`
    }
    await mkdir(dirname(target.path), { recursive: true })
    await writeFile(target.path, data)
    return { mediaType, data }
  } catch (error) {
    if (error instanceof CameraError) throw error
    const message = controller.signal.aborted ? '摄像头快照请求超时或被取消' : '摄像头快照请求失败'
    throw new CameraError(message, {
      code: 'CAMERA_HTTP_FAILED',
      nextActions: ['检查网络连通性；仍失败请联系维护者。'],
      cause: error,
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

/**
 * Capture the camera's current frame and save it to disk.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {{ saveTo?: string, camera?: string }} [options] Per-call overrides.
 * @param {AbortSignal} [signal] Tool execution signal.
 * @returns {Promise<{
 *   path: string, mediaType: 'image/jpeg' | 'image/png', bytes: number,
 *   width: number | null, height: number | null, capturedAt: string,
 *   backend: 'v4l2' | 'windows' | 'http', device: string,
 *   videoSize: string, durationMs: number, message: string,
 * }>}
 */
export async function captureFrame(config, options = {}, signal) {
  throwIfAborted(signal)
  const startedAt = Date.now()
  const capturedAt = new Date().toISOString()
  const backend = resolveCameraBackend(config)
  const target = outputPathFor(config, options)

  /** @type {Buffer} */
  let data
  /** @type {string} */
  let device
  let mediaType

  if (backend === 'http') {
    device = config.cameraSnapshotUrl.trim()
    const fetched = await captureHttp(config, target, signal)
    data = fetched.data
    mediaType = fetched.mediaType
    await pruneFrames(defaultFrameDirectory(config))
  } else {
    const ffmpegPath = await findFfmpeg(config, backend === 'windows' ? 'windows' : 'native')
    if (ffmpegPath === null) {
      throw new CameraError('摄像头抓帧组件缺失，无法抓帧', {
        code: 'CAMERA_FFMPEG_MISSING',
        nextActions: ['请联系维护者安装摄像头抓帧组件。'],
      })
    }

    const requestedCamera = (options.camera ?? '').trim()
    if (backend === 'windows') {
      if (requestedCamera !== '') {
        device = requestedCamera
      } else if (config.cameraName.trim() !== '') {
        device = config.cameraName.trim()
      } else {
        const devices = await listDshowVideoDevices(ffmpegPath)
        if (devices.length === 0) {
          throw new CameraError('没有检测到任何摄像头设备', {
            code: 'CAMERA_DEVICE_MISSING',
            nextActions: ['确认摄像头 USB 已插好；仍检测不到请联系维护者。'],
          })
        }
        device = devices[0]
      }
    } else {
      device = requestedCamera !== '' ? requestedCamera : config.cameraDevice
      if (!existsSync(device)) {
        throw new CameraError('指定的摄像头设备不存在', {
          code: 'CAMERA_DEVICE_MISSING',
          nextActions: ['确认摄像头 USB 已连接；设备名不确定时请联系维护者。'],
        })
      }
    }

    const windowsFfmpeg = ffmpegPath.toLowerCase().endsWith('.exe')
    const capturePath = windowsFfmpeg
      ? join(await windowsTempDirectory(), `nmt-capture-${process.pid}-${Date.now()}.jpg`)
      : target.path
    await mkdir(dirname(target.path), { recursive: true })
    let result = await runFfmpeg(
      ffmpegPath,
      captureArguments(backend, device, config.videoSize, capturePath),
      config.captureTimeoutMs,
      signal,
    )
    const firstFailure = result
    const sizeRejected =
      result.code !== 0 &&
      !result.timedOut &&
      /video_size|Could not set|could not set|pixel format|Invalid argument|invalid argument/i.test(
        result.stderr,
      )
    if (sizeRejected && config.videoSize.trim() !== '') {
      // Some cameras reject the requested frame size; retry once at native size.
      result = await runFfmpeg(
        ffmpegPath,
        captureArguments(backend, device, '', capturePath),
        config.captureTimeoutMs,
        signal,
      )
    }
    throwIfAborted(signal)
    if (result.code !== 0) {
      const busy = /already in use|Could not run graph|device is being used|0x8007001F|0x800700AA/i.test(
        result.stderr,
      )
      const notFound = /Could not find video device|No such device|Invalid argument/i.test(result.stderr)
      const candidates =
        backend === 'windows' && (busy || notFound)
          ? await listDshowVideoDevices(ffmpegPath)
          : []
      const nextActions = []
      if (busy) {
        nextActions.push(
          '摄像头正被其他程序占用：关闭相机应用、系统相机预览及微信/会议软件后重试。',
        )
      }
      if (notFound && candidates.length > 0) {
        nextActions.push(`当前可用的摄像头设备：${candidates.map((name) => `"${name}"`).join('、')}。可用 camera 参数选择正确的设备名。`)
      }
      if (result.timedOut || firstFailure.timedOut) {
        nextActions.push('抓帧超时：确认摄像头工作正常；仍超时请联系维护者。')
      }
      if (nextActions.length === 0) {
        nextActions.push('请重试一次；仍失败请联系维护者。')
      }
      if (capturePath !== target.path) await unlink(capturePath).catch(() => {})
      throw new CameraError(
        busy
          ? `摄像头被占用，无法抓帧（${device}）`
          : result.timedOut
            ? `抓帧超时（${device}）`
            : `抓帧失败（${device}）`,
        {
          code: busy ? 'CAMERA_BUSY' : 'CAMERA_CAPTURE_FAILED',
          detail: result.stderr.trim() === '' ? null : result.stderr.trim(),
          nextActions,
        },
      )
    }

    const readBack = await readFile(capturePath).catch(() => null)
    if (readBack === null || readBack.length === 0) {
      throw new CameraError('抓帧成功但没有生成图片文件', {
        code: 'CAMERA_CAPTURE_FAILED',
        detail: result.stderr.trim() === '' ? null : result.stderr.trim(),
        nextActions: ['检查 saveTo 指向的目录是否可写；未用 saveTo 时请联系维护者。'],
      })
    }
    data = readBack
    if (capturePath !== target.path) {
      await writeFile(target.path, readBack)
      await unlink(capturePath).catch(() => {})
    }
    const detected = sniffMediaType(readBack)
    if (detected === null) {
      throw new CameraError('抓到的内容不是有效的图片', {
        code: 'CAMERA_CAPTURE_FAILED',
        nextActions: ['请重试一次；仍失败请联系维护者。'],
        detail: result.stderr.trim() === '' ? null : result.stderr.trim(),
      })
    }
    mediaType = detected
    if (!target.custom) await pruneFrames(defaultFrameDirectory(config))
  }

  const dimensions = imageDimensions(data, mediaType)
  const width = dimensions?.width ?? null
  const height = dimensions?.height ?? null
  const durationMs = Date.now() - startedAt
  const deviceLabel = backend === 'http' ? device : device
  const message = `已抓取摄像头当前帧（${width ?? '?'}x${height ?? '?'} px）。`

  return {
    path: target.path,
    mediaType,
    bytes: data.length,
    width,
    height,
    capturedAt,
    backend,
    device: deviceLabel,
    videoSize: config.videoSize,
    durationMs,
    message,
  }
}
