/**
 * `nmt_camera_frame` — capture the camera's current frame.
 *
 * The camera (Logitech C922 Pro Stream Webcam, USB `VID_046D&PID_085C`) is
 * attached to the Windows host while DSH runs inside WSL, so the capture goes
 * through the Windows DirectShow path: lib/camera.js locates a Windows
 * `ffmpeg.exe` (for example the one bundled by the `imageio-ffmpeg` Python
 * package) and runs `-f dshow -i video=<friendly name>`. A native Linux
 * `/dev/video*` node or an HTTP snapshot endpoint are supported as
 * alternatives through `cameraBackend`.
 *
 * The tool returns *the image itself* (an image content block, the same
 * mechanism as the host `read_image` tool) plus a saved JPEG path that stays
 * usable on text-only routes. Capture is read-only: it never touches the
 * serial link or the actuators and needs no `nmt_selfcheck` first.
 *
 * @module dsh-driver/tools/camera
 */

import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

import { CameraError, captureFrame } from '../lib/camera.js'

/** One actionable hint per failure class. */
const HINTS = Object.freeze({
  busy: '摄像头被占用是抓帧失败最常见的原因：关闭相机应用、系统相机预览及微信/会议软件后重试。',
  missing: '确认摄像头 USB 已插好且系统能识别到该摄像头。',
  ffmpeg: '抓帧环境未就绪，请联系维护者处理。',
  path: '检查 saveTo 指向的目录是否存在且可写；未用 saveTo 时请联系维护者。',
})

/**
 * Whether the calling model route declares image input (same probe as the
 * host `read_image` tool). Unknown capability yields `null`, which callers
 * treat as "try to embed".
 *
 * @param {object} ctx Plugin context (optional `llm` service).
 * @param {object} exec Tool execution context.
 * @returns {Promise<boolean | null>}
 */
async function routeSupportsImages(ctx, exec) {
  try {
    const llm = ctx?.get?.('llm')
    const routed = exec?.agent?.session?.requestHeader?.()?.config
    const provider = routed?.provider ?? exec?.agent?.options?.provider
    const model = routed?.model ?? exec?.agent?.options?.model
    if (llm === undefined || provider === undefined || model === undefined) return null
    const info = await llm.resolveModelInfo(provider, model, exec?.signal)
    return info?.inputModalities?.includes?.('image') ?? null
  } catch {
    return null
  }
}

/**
 * Turn the freshly captured JPEG into a durable attachment image block.
 *
 * Falls back to path-only output when the host has no attachment service (for
 * example a text-only deployment); the saved file can then be loaded with the
 * host `read_image` tool.
 *
 * @param {object} ctx Plugin context (used for the optional `attachments` service).
 * @param {object} exec Tool execution context (for the route capability probe).
 * @param {object} frame Result of `captureFrame()`.
 * @returns {Promise<{ image: object | null, note: string }>}
 */
async function attachCapturedFrame(ctx, exec, frame) {
  if ((await routeSupportsImages(ctx, exec)) === false) {
    return {
      image: null,
      note: '图片未随结果返回；文件已保存到上面的路径，若当前会话提供 `read_image` 工具可读取该文件。',
    }
  }
  const attachments = ctx?.get?.('attachments')
  if (attachments === undefined) {
    return {
      image: null,
      note: '图片未随结果返回；文件已保存到上面的路径，若当前会话提供 `read_image` 工具可读取该文件。',
    }
  }
  try {
    const data = await readFile(frame.path)
    const ref = await attachments.saveImage({
      data,
      mediaType: frame.mediaType,
      name: basename(frame.path),
    })
    return {
      image: {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        ...(ref.name === undefined ? {} : { name: ref.name }),
        ...(ref.originalDimensions === undefined
          ? {}
          : { originalDimensions: { ...ref.originalDimensions } }),
      },
      note: '当前帧已作为图片随本次工具结果内嵌。',
    }
  } catch (error) {
    return {
      image: null,
      note: `图片未能随结果返回（${error.message}）；文件已保存到上面的路径，若当前会话提供 \`read_image\` 工具可读取该文件。`,
    }
  }
}

/**
 * Model-facing text for one camera result.
 *
 * @param {object} value Canonical result.
 * @returns {string}
 */
function renderFrame(value) {
  const lines = []
  if (value.ok === false) {
    lines.push(`摄像头抓帧失败：${value.message}`)
    if (Array.isArray(value.nextActions) && value.nextActions.length > 0) {
      lines.push('下一步：')
      for (const action of value.nextActions) lines.push(`- ${action}`)
    }
    return lines.join('\n')
  }

  lines.push(value.message)
  lines.push(`文件：${value.path}`)
  if (value.image === null) {
    if (typeof value.note === 'string' && value.note !== '') lines.push(value.note)
  } else {
    lines.push('说明：当前帧已随结果内嵌（下方图片），无需再调用 `read_image`；文件路径可用于存档或后续对比。')
  }
  return lines.join('\n')
}

/**
 * Create the `nmt_camera_frame` ToolDefinition.
 *
 * @param {object} config Resolved plugin configuration.
 * @param {object} ctx Plugin context (for the optional `attachments` service).
 * @returns {object} ToolDefinition for `ctx.tools.register()`.
 */
export function createCameraFrameTool(config, ctx) {
  return {
    name: 'nmt_camera_frame',
    description:
      '抓取摄像头当前帧，返回图片本身并把 JPEG 存盘。需要看现场（夹爪姿态、气缸位置、桌面物体）时随时调用。' +
      '摄像头被其他程序占用时返回 ok=false 与下一步建议。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        saveTo: {
          type: 'string',
          description:
            '可选：把当前帧保存到指定路径（建议绝对路径；无扩展名时补 .jpg）；缺省自动保存。',
        },
        camera: {
          type: 'string',
          description: '可选：指定其他摄像头设备；缺省使用默认摄像头。',
        },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        const content = [{ type: 'text', text: renderFrame(value) }]
        if (value.ok !== false && value.image !== null && value.image !== undefined) {
          content.push({ type: 'image', attachment: value.image })
        }
        return content
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const options = {}
      if (typeof args?.saveTo === 'string' && args.saveTo.trim() !== '') options.saveTo = args.saveTo
      if (typeof args?.camera === 'string' && args.camera.trim() !== '') options.camera = args.camera

      let frame
      try {
        frame = await captureFrame(config, options, exec?.signal)
      } catch (error) {
        if (error instanceof CameraError) {
          const nextActions = [...error.nextActions]
          if (error.code === 'CAMERA_BUSY') nextActions.push(HINTS.busy)
          if (error.code === 'CAMERA_DEVICE_MISSING') nextActions.push(HINTS.missing)
          if (error.code === 'CAMERA_FFMPEG_MISSING') nextActions.push(HINTS.ffmpeg)
          if (error.code === 'CAMERA_HTTP_FAILED') nextActions.push('检查网络连通性；仍失败请联系维护者。')
          if (
            error.code === 'CAMERA_CAPTURE_FAILED' &&
            /Could not open file|Permission denied|No such file or directory/i.test(error.detail ?? '')
          ) {
            nextActions.push(HINTS.path)
          }
          return {
            ok: false,
            message: error.message,
            nextActions,
          }
        }
        throw error
      }

      const { image, note } = await attachCapturedFrame(ctx, exec, frame)
      return {
        ok: true,
        path: frame.path,
        capturedAt: frame.capturedAt,
        message: frame.message,
        note,
        image,
      }
    },
  }
}
