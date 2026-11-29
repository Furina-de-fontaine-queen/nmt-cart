/**
 * 摄像头 MJPEG 实时流枢纽（Web 服务端）。
 *
 * dsh-driver 的 `captureFrame()` 每次抓帧都要新起一次 ffmpeg（单帧约 1.5 s），
 * 只适合"看一眼现场"，不适合"实时展示"。本模块维护一个**常驻 ffmpeg 进程**，
 * 让摄像头以 MJPEG（`multipart/x-mixed-replace`）持续输出，多个浏览器客户端
 * 共享同一路流：
 *
 * - 第一个客户端连接时启动 ffmpeg，最后一个断开时停止（摄像头是独占资源）。
 * - 服务端按 boundary 解析出完整 JPEG 帧，缓存最新一帧（新客户端立刻有画面，
 *   快照接口也直接复用它，避免与流抢摄像头）。
 * - ffmpeg 退出后在还有客户端时自动重试（最多 MAX_RESTARTS 次），连续失败则
 *   进入 error 状态，由前端轮询 /api/camera/status 后降级到快照模式。
 *
 * 后端选择与 dsh-driver 完全一致：WSL 下走 Windows DirectShow（ffmpeg.exe
 * 经 WSL 互操作运行，stdout 管道可穿透互操作），原生 Linux 走 v4l2。
 * http（网络快照）后端没有"流"的概念，走 /api/camera/snapshot.jpg 轮询。
 *
 * @module nmt-web/lib/camera-stream
 */

import { spawn } from 'node:child_process'

import { CameraError, findFfmpeg, isWsl, resolveCameraBackend } from '../../dsh-driver/src/lib/camera.js'

/** MJPEG 边界标记（同时传给 ffmpeg 的 -boundary_tag）。 */
const BOUNDARY = 'nmtstream'
/** ffmpeg 异常退出后的自动重启次数上限。 */
const MAX_RESTARTS = 3
/** 重启间隔（ms）。 */
const RESTART_DELAY_MS = 1000
/** 抓流看门狗：超过该时间没有新帧视为卡死，杀掉进程触发重启。 */
const STALL_TIMEOUT_MS = 15000

/**
 * MJPEG 流枢纽。
 */
export class MjpegHub {
  /**
   * @param {object} config dsh-driver resolveConfig() 的产物。
   */
  constructor(config) {
    this.config = config
    /** @type {Set<import('node:http').ServerResponse>} */
    this.clients = new Set()
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null
    /** 边界解析缓冲。 */
    this.buffer = Buffer.alloc(0)
    /** @type {Buffer | null} 最新一帧完整 JPEG。 */
    this.latestJpeg = null
    /** @type {Buffer | null} 最新一帧的完整 MJPEG part（含边界头，直接写给新客户端）。 */
    this.latestPart = null
    /** 'idle' | 'starting' | 'streaming' | 'error' */
    this.state = 'idle'
    /** @type {string | null} 最近一次错误的说明。 */
    this.lastError = null
    this.restartCount = 0
    this.lastFrameAt = 0
    /** @type {'v4l2' | 'windows' | null} */
    this.backend = null
    /** @type {NodeJS.Timeout | null} */
    this.watchdog = null
    /** 流启动失败时缓存的错误，供 addClient 直接回复。 */
    this.startError = null
  }

  /**
   * 枢纽状态（/api/camera/status）。
   *
   * @returns {object}
   */
  status() {
    return {
      ok: this.state !== 'error',
      state: this.state,
      clients: this.clients.size,
      backend: this.backend,
      hasFrame: this.latestJpeg !== null,
      lastFrameAt: this.lastFrameAt === 0 ? null : new Date(this.lastFrameAt).toISOString(),
      restartCount: this.restartCount,
      lastError: this.lastError,
      startError: this.startError === null ? null : { code: this.startError.code, message: this.startError.message, nextActions: this.startError.nextActions },
    }
  }

  /**
   * 把最新一帧封装成一个 MJPEG part。
   *
   * @param {Buffer} jpeg 完整 JPEG 字节。
   * @returns {Buffer}
   */
  static _buildPart(jpeg) {
    return Buffer.concat([
      Buffer.from(`--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`, 'utf8'),
      jpeg,
      Buffer.from('\r\n', 'utf8'),
    ])
  }

  /**
   * 处理一个 MJPEG 流客户端连接。
   *
   * @param {import('node:http').IncomingMessage} req 请求。
   * @param {import('node:http').ServerResponse} res 响应。
   * @returns {Promise<void>}
   */
  async addClient(req, res) {
    // 先确保流可用；启动失败直接回 JSON 错误，前端据此降级。
    if (this.child === null && this.state !== 'starting') {
      try {
        await this._startStream()
      } catch (error) {
        const cameraError =
          error instanceof CameraError
            ? error
            : new CameraError(`启动摄像头流失败：${error.message}`, { cause: error })
        this.startError = cameraError
        this.state = 'error'
        this.lastError = cameraError.message
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: false,
            code: cameraError.code,
            message: cameraError.message,
            nextActions: cameraError.nextActions,
          }),
        )
        return
      }
    }

    res.writeHead(200, {
      'Content-Type': `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
    })
    // 新客户端立刻补发最新一帧，避免黑屏等下一帧。
    if (this.latestPart !== null) res.write(this.latestPart)
    this.clients.add(res)

    const drop = () => {
      this.clients.delete(res)
      if (this.clients.size === 0) this._stopStream()
    }
    req.on('close', drop)
    res.on('error', drop)
  }

  /**
   * 构建 ffmpeg 流式抓图参数（输出 mpjpeg 到 stdout）。
   *
   * @param {'v4l2' | 'windows'} backend 后端。
   * @param {string} device 设备节点或 DirectShow 友好名。
   * @returns {string[]}
   */
  _streamArgs(backend, device) {
    const sizeArgs = this.config.videoSize.trim() === '' ? [] : ['-video_size', this.config.videoSize.trim()]
    const input =
      backend === 'windows'
        ? ['-f', 'dshow', '-rtbufsize', '64M', ...sizeArgs, '-i', `video=${device}`]
        : ['-f', 'v4l2', ...sizeArgs, '-i', device]
    return [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      ...input,
      '-r',
      '15',
      '-q:v',
      '5',
      '-f',
      'mpjpeg',
      '-boundary_tag',
      BOUNDARY,
      'pipe:1',
    ]
  }

  /**
   * 启动常驻 ffmpeg 进程（第一个客户端接入时调用）。
   *
   * @returns {Promise<void>}
   */
  async _startStream() {
    const backend = resolveCameraBackend(this.config)
    if (backend === 'http') {
      throw new CameraError('HTTP 快照后端不支持 MJPEG 实时流，请使用快照轮询模式', {
        code: 'CAMERA_BACKEND_UNSUPPORTED',
        nextActions: ['前端会在收到本错误后自动降级为定时刷新 /api/camera/snapshot.jpg。'],
      })
    }
    const ffmpegPath = await findFfmpeg(this.config, backend === 'windows' ? 'windows' : 'native')
    if (ffmpegPath === null) {
      throw new CameraError('找不到 ffmpeg，无法启动摄像头流', {
        code: 'CAMERA_FFMPEG_MISSING',
        nextActions: isWsl()
          ? [
              '在 Windows 上安装捆绑版 ffmpeg：powershell.exe -NoProfile -Command "python -m pip install imageio-ffmpeg"。',
              '或安装 ffmpeg.exe 后在配置里指定 ffmpegPath。',
            ]
          : ['安装 ffmpeg：sudo apt install ffmpeg，或在配置里指定 ffmpegPath。'],
      })
    }
    const device = backend === 'windows' ? this.config.cameraName.trim() : this.config.cameraDevice
    if (device === '') {
      throw new CameraError('未配置摄像头设备名（cameraName 为空）', {
        code: 'CAMERA_DEVICE_MISSING',
        nextActions: ['在环境变量 NMT_CAMERA_NAME 或配置里给出 DirectShow 友好名，例如 "c922 Pro Stream Webcam"。'],
      })
    }

    this.state = 'starting'
    this.backend = backend
    this.buffer = Buffer.alloc(0)
    this.lastError = null

    const child = spawn(ffmpegPath, this._streamArgs(backend, device), {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child

    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > 8000) stderr = stderr.slice(-8000)
    })
    child.stdout?.on('data', (chunk) => this._onData(chunk))
    child.on('error', (error) => {
      this.lastError = `ffmpeg 运行失败：${error.message}`
    })
    child.on('close', (code) => {
      this.child = null
      this._clearWatchdog()
      if (this.clients.size === 0) {
        this.state = 'idle'
        return
      }
      if (this.restartCount < MAX_RESTARTS) {
        this.restartCount += 1
        this.lastError = `ffmpeg 退出（code ${code}），${RESTART_DELAY_MS} ms 后第 ${this.restartCount} 次重启：${stderr.trim().split('\n').at(-1) ?? ''}`
        setTimeout(() => {
          if (this.clients.size > 0 && this.child === null) {
            this._startStream().catch((error) => {
              this.state = 'error'
              this.lastError = error.message
            })
          }
        }, RESTART_DELAY_MS)
      } else {
        this.state = 'error'
        this.lastError = `ffmpeg 连续 ${MAX_RESTARTS} 次退出，停止重启：${stderr.trim().split('\n').at(-1) ?? ''}`
      }
    })

    this._armWatchdog()
  }

  /**
   * 解析 ffmpeg stdout 里的 MJPEG part，广播完整帧。
   *
   * 格式：`\r\n--<boundary>\r\nContent-Type: image/jpeg\r\nContent-Length: N\r\n\r\n<jpeg>`
   *
   * @param {Buffer} chunk stdout 数据块。
   * @returns {void}
   */
  _onData(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    const marker = Buffer.from(`--${BOUNDARY}`, 'utf8')
    const headerEnd = Buffer.from('\r\n\r\n', 'utf8')

    for (;;) {
      const first = this.buffer.indexOf(marker)
      if (first === -1) {
        // 保留可能的标记前缀，丢弃其它字节。
        this.buffer = this.buffer.subarray(Math.max(0, this.buffer.length - marker.length))
        return
      }
      const second = this.buffer.indexOf(marker, first + marker.length)
      if (second === -1) {
        // 帧还没收完；丢弃第一个标记之前的噪声。
        if (first > 0) this.buffer = this.buffer.subarray(first)
        return
      }
      const part = this.buffer.subarray(first, second)
      this.buffer = this.buffer.subarray(second)

      const hdrEnd = part.indexOf(headerEnd)
      if (hdrEnd === -1) continue
      let jpeg = part.subarray(hdrEnd + headerEnd.length)
      // 去掉 part 尾部的 CRLF。
      while (jpeg.length > 0 && (jpeg[jpeg.length - 1] === 0x0a || jpeg[jpeg.length - 1] === 0x0d)) {
        jpeg = jpeg.subarray(0, jpeg.length - 1)
      }
      // 只接受真正的 JPEG（SOI = FF D8）。
      if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) continue

      this.latestJpeg = Buffer.from(jpeg)
      this.latestPart = MjpegHub._buildPart(this.latestJpeg)
      this.lastFrameAt = Date.now()
      this.restartCount = 0
      this.state = 'streaming'
      for (const client of this.clients) {
        client.write(this.latestPart)
      }
    }
  }

  /** 启动/重置卡死看门狗。 */
  _armWatchdog() {
    this._clearWatchdog()
    this.watchdog = setInterval(() => {
      if (this.child === null) return
      const reference = this.lastFrameAt === 0 ? Date.now() - STALL_TIMEOUT_MS + 1 : this.lastFrameAt
      // 启动宽限：进程刚起来还没出帧时也按 lastFrameAt=0 处理，给满一个周期。
      if (this.lastFrameAt !== 0 && Date.now() - reference > STALL_TIMEOUT_MS) {
        this.lastError = `超过 ${STALL_TIMEOUT_MS} ms 没有新帧，重启 ffmpeg`
        this.child.kill('SIGKILL')
      }
    }, 5000)
    this.watchdog.unref?.()
  }

  /** 清除看门狗。 */
  _clearWatchdog() {
    if (this.watchdog !== null) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
  }

  /** 停止流（最后一个客户端断开时调用）。 */
  _stopStream() {
    this._clearWatchdog()
    if (this.child !== null) {
      this.child.kill('SIGKILL')
      this.child = null
    }
    this.buffer = Buffer.alloc(0)
    if (this.state !== 'error') this.state = 'idle'
  }

  /** 服务器退出时清理。 */
  dispose() {
    this.clients.clear()
    this._stopStream()
  }
}
