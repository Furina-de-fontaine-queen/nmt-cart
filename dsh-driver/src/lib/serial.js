/**
 * Serial transport shared by every NMT actuator tool.
 *
 * The firmware speaks newline-terminated ASCII and does not emit a fixed reply
 * terminator, so a reply is framed by an idle window: after the last *meaningful*
 * line, wait `commandIdleMs` of serial silence. BLE-scan noise lines (the
 * `[PAD] ...` lines printed by the temporary `bt_gamepad` probe firmware) are
 * ignored for framing, otherwise continuous BLE output would hold the read open
 * until the hard timeout.
 *
 * The port is configured with `stty` (Linux/WSL) instead of a native Node
 * binding, so the bundle stays dependency-free. DSH Host runs on the same WSL
 * machine as the board, so `/dev/ttyUSB0` is visible to the Host process even
 * though the sandboxed shell cannot see it.
 *
 * Activation of the plugin must not open the port: `openSerial()` is called
 * lazily inside a tool's `execute()`.
 *
 * @module dsh-driver/lib/serial
 */

import { execFileSync } from 'node:child_process'
import { closeSync, constants, existsSync, openSync, readSync, writeSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

import { stripNoise } from './protocol.js'

/** Read chunk size for one poll. */
const READ_CHUNK = 4096
/** Poll interval while no serial data is available. */
const POLL_MS = 20
/** Cap on the raw reply kept in memory (BLE probe firmware can be chatty). */
const MAX_RAW_BYTES = 256 * 1024
/** Give up early when a command produced no bytes at all. */
const SILENT_FLOOR_MS = 3000

/**
 * @typedef {object} SerialConfig
 * @property {string} serialPort
 * @property {number} baudRate
 * @property {number} commandIdleMs
 * @property {number} commandTimeoutMs
 */

/**
 * @typedef {object} CommandOutcome
 * @property {string} raw Raw decoded reply, including ignored noise lines.
 * @property {string} text Reply with non-protocol noise lines removed.
 * @property {boolean} timedOut True when the hard timeout ended the read.
 * @property {boolean} empty True when the firmware sent no byte at all.
 * @property {number} durationMs Wall time spent sending + reading.
 */

/**
 * @typedef {object} SerialSession
 * @property {(command: string, options?: { idleMs?: number, timeoutMs?: number }) => Promise<CommandOutcome>} send
 * @property {() => Promise<void>} close
 */

/**
 * @param {string} message Human-readable failure.
 * @param {string} code Stable error code for tool results.
 * @returns {Error}
 */
function serialError(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

/**
 * Configure the tty for raw 8N1 at the configured baud rate.
 *
 * `-hupcl` keeps the ESP32 from being reset when the port closes.
 *
 * @param {string} port Device path.
 * @param {number} baudRate Baud rate.
 * @returns {void}
 */
function configurePort(port, baudRate) {
  try {
    execFileSync(
      'stty',
      ['-F', port, 'raw', String(baudRate), 'cs8', '-cstopb', '-parenb', '-echo', '-hupcl', 'clocal', '-crtscts'],
      { stdio: ['ignore', 'ignore', 'pipe'], timeout: 5000 },
    )
  } catch (error) {
    const detail = typeof error.stderr === 'string' ? error.stderr.trim() : error.message
    throw serialError(
      `无法配置串口 ${port}（stty 失败）：${detail || '未知错误'}`,
      'SERIAL_CONFIGURE_FAILED',
    )
  }
}

/**
 * Discard bytes already buffered on the port before sending a command.
 *
 * @param {number} fd Open file descriptor.
 * @returns {void}
 */
function drainInput(fd) {
  const buffer = Buffer.alloc(READ_CHUNK)
  const deadline = Date.now() + 200
  while (Date.now() < deadline) {
    try {
      const read = readSync(fd, buffer, 0, buffer.length, null)
      if (read === 0) return
    } catch (error) {
      if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') return
      throw error
    }
  }
}

/**
 * Write a whole buffer to the fd, tolerating EAGAIN on a non-blocking tty.
 *
 * @param {number} fd Open file descriptor.
 * @param {Buffer} buffer Bytes to write.
 * @returns {Promise<void>}
 */
async function writeAll(fd, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    try {
      offset += writeSync(fd, buffer, offset, buffer.length - offset)
    } catch (error) {
      if (error.code !== 'EAGAIN' && error.code !== 'EWOULDBLOCK') throw error
      await delay(POLL_MS)
    }
  }
}

/**
 * Open (or reuse) the serial session for the plugin scope.
 *
 * @param {SerialConfig} config Resolved plugin configuration.
 * @returns {Promise<SerialSession>}
 */
export async function openSerial(config) {
  const { serialPort, baudRate, commandIdleMs, commandTimeoutMs } = config

  if (!existsSync(serialPort)) {
    throw serialError(
      `串口 ${serialPort} 不存在：USB 未连接，或 WSL 还没有 attach 串口设备` +
        '（usbipd attach --wsl --busid <id>）。',
      'SERIAL_PORT_MISSING',
    )
  }

  configurePort(serialPort, baudRate)

  let fd
  try {
    fd = openSync(
      serialPort,
      constants.O_RDWR | constants.O_NOCTTY | constants.O_NONBLOCK,
    )
  } catch (error) {
    throw serialError(
      `无法打开串口 ${serialPort}：${error.message}（检查设备是否被其它程序占用，且当前用户是否在 dialout 组）`,
      'SERIAL_OPEN_FAILED',
    )
  }

  let closed = false

  return {
    async send(command, options = {}) {
      if (closed) throw serialError('串口会话已关闭', 'SERIAL_CLOSED')
      const idleMs = options.idleMs ?? commandIdleMs
      const timeoutMs = options.timeoutMs ?? commandTimeoutMs
      const silentDeadlineMs = Math.min(timeoutMs, Math.max(SILENT_FLOOR_MS, idleMs * 2))

      drainInput(fd)
      await writeAll(fd, Buffer.from(`${command}\n`, 'utf8'))

      const startedAt = Date.now()
      let rawBuffer = Buffer.alloc(0)
      let meaningful = ''
      let lastMeaningfulAt = startedAt
      let timedOut = false

      for (;;) {
        const now = Date.now()
        if (rawBuffer.length > 0 && now - lastMeaningfulAt >= idleMs) break
        if (rawBuffer.length === 0 && now - startedAt >= silentDeadlineMs) break
        if (now - startedAt >= timeoutMs) {
          timedOut = true
          break
        }

        const chunk = Buffer.alloc(READ_CHUNK)
        let read
        try {
          read = readSync(fd, chunk, 0, chunk.length, null)
        } catch (error) {
          if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') {
            await delay(POLL_MS)
            continue
          }
          throw serialError(`读取串口失败：${error.message}`, 'SERIAL_READ_FAILED')
        }
        if (read === 0) {
          await delay(POLL_MS)
          continue
        }

        rawBuffer = Buffer.concat([rawBuffer, chunk.subarray(0, read)])
        if (rawBuffer.length > MAX_RAW_BYTES) {
          rawBuffer = rawBuffer.subarray(rawBuffer.length - MAX_RAW_BYTES)
        }

        const text = rawBuffer.toString('utf8')
        const nextMeaningful = stripNoise(text)
        if (nextMeaningful !== meaningful) {
          meaningful = nextMeaningful
          lastMeaningfulAt = Date.now()
        }
      }

      const raw = rawBuffer.toString('utf8')
      return {
        raw,
        text: stripNoise(raw),
        timedOut,
        empty: raw.length === 0,
        durationMs: Date.now() - startedAt,
      }
    },

    async close() {
      if (closed) return
      closed = true
      try {
        closeSync(fd)
      } catch {
        // The device may already be gone (USB unplugged); closing is best-effort.
      }
    },
  }
}
