/**
 * NMT 训练小车 Web 控制台服务器。
 *
 * 零依赖（只用 Node 内置模块），复用 dsh-driver 的配置 / 串口 / 协议 / 摄像头库：
 *
 *   GET  /                        单页面控制台（public/index.html）
 *   GET  /api/state               三个执行器的当前状态（舵机角度、气杆状态）
 *   POST /api/servo2/step         { direction: 'up'|'down', step?: 度 }   夹爪俯仰步进
 *   POST /api/servo3/step         { direction: 'cw'|'ccw', step?: 度 }    水平旋转步进
 *   POST /api/servo2/reset        回复位位（观察者视角 0°）
 *   POST /api/servo3/reset        回复位位（0° 正前方）
 *   POST /api/servo2/rotate       { angle }  绝对角度（−80~0，0=复位/抬平）
 *   POST /api/servo3/rotate       { angle }  绝对角度（0~180，0=复位/正前方）
 *   POST /api/cylinder            { action: 'toggle'|'extend'|'retract'|'safe'|'status' }
 *   POST /api/action/face-red     一键组合动作「面向红色」（7 步，失败即中止）
 *   POST /api/action/face-blue    一键组合动作「面向蓝色」（6 步，失败即中止）
 *   POST /api/action/face-red-blue 一键组合动作「面向红蓝双色面」（9 步，失败即中止）
 *   GET  /api/camera/stream       MJPEG 实时流（常驻 ffmpeg，多客户端共享）
 *   GET  /api/camera/snapshot.jpg 单帧 JPEG（流在跑时直接复用流的最新帧）
 *   GET  /api/camera/status       流枢纽状态（前端据此在流/快照模式间切换）
 *
 * 所有串口命令经 BoardController 的队列串行化；串口会话常驻、出错自动重开。
 *
 * 配置：默认与 dsh-driver 相同（/dev/ttyUSB0 @115200、C922 DirectShow），可用
 * 环境变量覆盖：NMT_SERIAL_PORT / NMT_CAMERA_NAME / NMT_CAMERA_BACKEND /
 * NMT_CAMERA_DEVICE / NMT_CAMERA_SNAPSHOT_URL / NMT_FFMPEG_PATH / NMT_VIDEO_SIZE /
 * NMT_WEB_PORT（默认 3081）。
 *
 * @module nmt-web/server
 */

import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveConfig } from '../dsh-driver/src/config.js'
import { captureFrame } from '../dsh-driver/src/lib/camera.js'
import { calibrationSummary } from '../dsh-driver/src/lib/servo-calibration.js'
import { BoardController } from './lib/control.js'
import { MjpegHub } from './lib/camera-stream.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PUBLIC_DIR = join(__dirname, 'public')

/** 从环境变量组装 dsh-driver 配置覆盖项。 */
function loadConfig() {
  const env = process.env
  const overrides = {}
  if (env.NMT_SERIAL_PORT) overrides.serialPort = env.NMT_SERIAL_PORT
  if (env.NMT_CAMERA_BACKEND) overrides.cameraBackend = env.NMT_CAMERA_BACKEND
  if (env.NMT_CAMERA_NAME) overrides.cameraName = env.NMT_CAMERA_NAME
  if (env.NMT_CAMERA_DEVICE) overrides.cameraDevice = env.NMT_CAMERA_DEVICE
  if (env.NMT_CAMERA_SNAPSHOT_URL) overrides.cameraSnapshotUrl = env.NMT_CAMERA_SNAPSHOT_URL
  if (env.NMT_FFMPEG_PATH) overrides.ffmpegPath = env.NMT_FFMPEG_PATH
  if (env.NMT_VIDEO_SIZE) overrides.videoSize = env.NMT_VIDEO_SIZE
  return resolveConfig(overrides)
}

const config = loadConfig()
const board = new BoardController(config)
const cameraHub = new MjpegHub(config)
const port = Number(process.env.NMT_WEB_PORT ?? 3081)

/**
 * 写 JSON 响应。
 *
 * @param {import('node:http').ServerResponse} res 响应。
 * @param {number} status HTTP 状态码。
 * @param {object} body 响应体。
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

/**
 * 读取并解析 JSON 请求体（上限 64 KB）。
 *
 * @param {import('node:http').IncomingMessage} req 请求。
 * @returns {Promise<object>}
 */
function readBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        rejectPromise(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolvePromise({})
        return
      }
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        rejectPromise(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', rejectPromise)
  })
}

/**
 * 单帧快照：流在跑时直接给流的最新帧；否则现场抓一帧。
 *
 * @param {import('node:http').ServerResponse} res 响应。
 */
async function handleSnapshot(res) {
  if (cameraHub.latestJpeg !== null && cameraHub.child !== null) {
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': cameraHub.latestJpeg.length,
      'Cache-Control': 'no-store',
    })
    res.end(cameraHub.latestJpeg)
    return
  }
  try {
    const frame = await captureFrame(config)
    const data = await readFile(frame.path)
    res.writeHead(200, {
      'Content-Type': frame.mediaType,
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      'X-Captured-At': frame.capturedAt,
      'X-Frame-Path': frame.path,
    })
    res.end(data)
  } catch (error) {
    sendJson(res, 503, {
      ok: false,
      code: error.code ?? 'CAMERA_ERROR',
      message: error.message,
      nextActions: error.nextActions ?? [],
      detail: error.detail ?? null,
    })
  }
}

/** POST 动作路由表：value 是把请求体映射为控制层调用的函数。 */
const ACTION_ROUTES = {
  '/api/servo2/step': (body) => board.servoStep('servo2', body.direction, body.step),
  '/api/servo3/step': (body) => board.servoStep('servo3', body.direction, body.step),
  '/api/servo2/reset': () => board.servoRotate('servo2', 0),
  '/api/servo3/reset': () => board.servoRotate('servo3', 0),
  '/api/servo2/rotate': (body) => board.servoRotate('servo2', body.angle),
  '/api/servo3/rotate': (body) => board.servoRotate('servo3', body.angle),
  '/api/cylinder': (body) => board.cylinder(body.action ?? 'toggle'),
  '/api/action/face-red': () => board.faceRed(),
  '/api/action/face-blue': () => board.faceBlue(),
  '/api/action/face-red-blue': () => board.faceRedBlue(),
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  const path = url.pathname

  try {
    if (path.startsWith('/api/')) {
      console.log(`[nmt-web] ${new Date().toISOString()} ${req.method} ${path} from ${req.socket.remoteAddress}`)
    }
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = await readFile(join(PUBLIC_DIR, 'index.html'))
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      res.end(html)
      return
    }

    if (req.method === 'GET' && path === '/api/ping') {
      console.log(`[nmt-web] 前端版本上报: ${url.searchParams.get('v') ?? '(无)'}`)
      sendJson(res, 200, { ok: true })
      return
    }

    if (req.method === 'GET' && path === '/api/state') {
      sendJson(res, 200, await board.fullStatus())
      return
    }

    if (req.method === 'GET' && path === '/api/calibration') {
      // 舵机标定摘要（量程/版本）：前端据此动态显示输入限位；改配置后重启
      // 服务即可，与 Harness 工具输出中的 calibration 字段同源。
      sendJson(res, 200, calibrationSummary())
      return
    }

    if (req.method === 'POST' && ACTION_ROUTES[path] !== undefined) {
      const body = await readBody(req)
      const result = await ACTION_ROUTES[path](body)
      sendJson(res, result.ok ? 200 : 200, result) // 业务失败也回 200，由 ok 字段表达
      return
    }

    if (req.method === 'GET' && path === '/api/camera/stream') {
      await cameraHub.addClient(req, res)
      return
    }

    if (req.method === 'GET' && path === '/api/camera/snapshot.jpg') {
      await handleSnapshot(res)
      return
    }

    if (req.method === 'GET' && path === '/api/camera/status') {
      sendJson(res, 200, cameraHub.status())
      return
    }

    sendJson(res, 404, { ok: false, message: `未知路由 ${req.method} ${path}` })
  } catch (error) {
    sendJson(res, 500, { ok: false, message: `服务器内部错误：${error.message}` })
  }
})

server.listen(port, () => {
  console.log(`[nmt-web] 控制台已启动: http://localhost:${port}`)
  console.log(`[nmt-web] 串口: ${config.serialPort} @ ${config.baudRate}（惰性打开）`)
  console.log(
    `[nmt-web] 摄像头: backend=${config.cameraBackend}` +
      ` device=${config.cameraBackend === 'v4l2' ? config.cameraDevice : config.cameraName || '(首个设备)'}` +
      ` size=${config.videoSize || '(默认)'}`,
  )
  const cal = calibrationSummary()
  if (cal.ok) {
    console.log(
      `[nmt-web] 舵机标定: version=${cal.version} 路径=${cal.path} ` +
        `SERVO2 ${cal.servo2.minAngle}~${cal.servo2.maxAngle}° SERVO3 ${cal.servo3.minAngle}~${cal.servo3.maxAngle}°`,
    )
  } else {
    console.error(`[nmt-web] 舵机标定无效，舵机动作已被禁止：${cal.errors.join('；')}`)
  }
})

/** 退出时关闭串口与 ffmpeg，避免占用硬件。 */
async function shutdown() {
  cameraHub.dispose()
  await board.close()
  server.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
