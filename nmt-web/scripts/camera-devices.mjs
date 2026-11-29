#!/usr/bin/env node
/**
 * 列出当前可用的摄像头设备，供 start.sh 做「默认摄像头不在线时自动换一个」。
 *
 * 用法：node nmt-web/scripts/camera-devices.mjs
 *
 *   stdout  每行一个设备：Windows 是 DirectShow 友好名，Linux 是 /dev/videoN
 *   stderr  诊断信息（枚举失败时打印 ffmpeg 的最后几行，方便排查为什么没有画面）
 *
 * 这里不重复实现摄像头逻辑，只复用 dsh-driver 已有的 ffmpeg 发现逻辑
 * （WSL 下 Windows ffmpeg.exe 的自动查找：PATH / 内置 / imageio_ffmpeg）。
 */

import { execFile } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { promisify } from 'node:util'

import { resolveConfig } from '../../dsh-driver/src/config.js'
import { findFfmpeg, resolveCameraBackend } from '../../dsh-driver/src/lib/camera.js'

const execFileAsync = promisify(execFile)

/**
 * 运行一条命令并拿到它的输出（不关心退出码）。
 *
 * ffmpeg 的 `-list_devices` 永远以非零码退出，设备名都打在 stderr 里，
 * 所以这里把 stdout/stderr 一起返回，失败时也返回已捕获的内容。
 *
 * @param {string} command 可执行文件。
 * @param {string[]} args 参数。
 * @returns {Promise<string>} 合并后的输出。
 */
async function runCaptured(command, args) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: 20000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    })
    return `${stdout}\n${stderr}`
  } catch (error) {
    return `${error.stdout ?? ''}\n${error.stderr ?? ''}`
  }
}

/**
 * 枚举 Windows DirectShow 视频设备。
 *
 * @param {object} config 已解析的 dsh-driver 配置。
 * @returns {Promise<string[]>} 设备友好名列表。
 */
async function listWindowsDevices(config) {
  const ffmpeg = await findFfmpeg(config, 'windows')
  if (ffmpeg === null) {
    console.error('找不到 Windows 版 ffmpeg.exe，无法枚举摄像头（可用 NMT_FFMPEG_PATH 指定路径）。')
    return []
  }
  const output = await runCaptured(ffmpeg, [
    '-hide_banner',
    '-list_devices',
    'true',
    '-f',
    'dshow',
    '-i',
    'dummy',
  ])
  /** @type {string[]} */
  const names = []
  for (const line of output.split(/\r?\n/)) {
    const match = /"([^"]+)"\s+\(video\)\s*$/.exec(line.trim())
    if (match !== null) names.push(match[1])
  }
  if (names.length === 0) {
    const tail = output.trim().split(/\r?\n/).slice(-5).join('\n')
    console.error(tail === '' ? 'ffmpeg 没有枚举到任何视频设备。' : `ffmpeg 输出：\n${tail}`)
  }
  return names
}

/**
 * 枚举 Linux 原生摄像头（/dev/video*）。
 *
 * @returns {Promise<string[]>} 设备节点列表。
 */
async function listLinuxDevices() {
  try {
    const entries = await readdir('/dev')
    return entries
      .filter((name) => /^video\d+$/.test(name))
      .sort()
      .map((name) => `/dev/${name}`)
  } catch {
    return []
  }
}

const config = resolveConfig({})
const backend = resolveCameraBackend(config)
const devices =
  backend === 'windows' ? await listWindowsDevices(config) : await listLinuxDevices()

for (const device of devices) console.log(device)
