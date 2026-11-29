#!/usr/bin/env bash
#
# NMT 训练小车 Web 控制台 —— 一键启动脚本
#
# 把自己踩过的坑一次性处理掉：
#   1. WSL 默认看不到插在 Windows 上的 USB 串口，要先 `usbipd attach`；
#      而且 usbipd 的 BUSID 会变（例如 2-8 → 2-9），attach 也只在本次
#      WSL 生命周期内有效 —— 脚本会自动查当前 BUSID 并重新挂载。
#   2. attach 之后 /dev/ttyUSB0 要等内核枚举完才出现 —— 脚本会等。
#   3. 默认摄像头名写死成 C922，换了/拔了摄像头就会 503 ——
#      脚本会枚举当前设备，默认摄像头不在线时自动换成可用的那个。
#   4. 顺手检查端口占用、node 是否存在，避免「启动了但没起来」。
#
# 用法：./start.sh            （在任意目录执行都行）
#       ./start.sh --help     看全部选项和环境变量
#
# 退出：Ctrl+C 停止服务（USB 保持挂载，不影响下次启动）。
#
# 注意：本脚本要在**自己的终端**里跑（不要在 DSH 的受限沙箱里跑），
#       否则进程看不到 /dev/ttyUSB0 —— 那是沙箱的 /dev 覆盖导致的。

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
cd -- "$SCRIPT_DIR"

NODE_BIN="${NODE_BIN:-node}"
WEB_PORT="${NMT_WEB_PORT:-3081}"
SERIAL_PORT="${NMT_SERIAL_PORT:-/dev/ttyUSB0}"
USB_ID="${NMT_USB_ID:-10c4:ea60}"     # CP210x USB-UART 的 VID:PID
WAIT_SECONDS="${NMT_WAIT_SECONDS:-15}"
DO_ATTACH=1
DO_CAMERA=1

info() { printf '%s\n' "$*"; }
warn() { printf '⚠️  %s\n' "$*" >&2; }
die() { printf '❌ %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
用法: ./start.sh [选项]

选项:
  --no-attach       跳过 usbipd 挂载（串口已经就绪时用）
  --no-camera       跳过摄像头枚举与自动选择
  --port <端口>     Web 端口，默认 3081
  --serial <设备>   串口设备节点，默认 /dev/ttyUSB0
  -h, --help        显示本帮助

环境变量:
  NMT_USB_ID         usbipd 列表里要匹配的 VID:PID，默认 10c4:ea60（CP210x）
  USBIPD_PATH        usbipd.exe 路径，默认自动查找
  NMT_WAIT_SECONDS   等待 /dev/ttyUSB* 出现的秒数，默认 15
  NMT_CAMERA_NAME    手动指定摄像头（留空则默认 C922，不在线时自动换）
  NODE_BIN           指定 node 可执行文件，默认 node
  NMT_WEB_PORT       同 --port
  NMT_SERIAL_PORT    同 --serial

其余 NMT_* 配置（摄像头后端、分辨率、快照地址等）会原样透传给 server.js，
详见 README.md。
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --no-attach) DO_ATTACH=0 ;;
    --no-camera) DO_CAMERA=0 ;;
    --port) WEB_PORT="${2:?--port 后面要给端口号}"; shift ;;
    --serial) SERIAL_PORT="${2:?--serial 后面要给设备节点}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（用 -h 看用法）" ;;
  esac
  shift
done

export NMT_WEB_PORT="$WEB_PORT"
export NMT_SERIAL_PORT="$SERIAL_PORT"

# ---------------------------------------------------------------- 基础检查

info "== NMT Web 控制台启动检查 =="

command -v "$NODE_BIN" >/dev/null 2>&1 \
  || die "找不到 node，请先安装 Node.js 18+（或用 NODE_BIN=... 指定路径）。"

if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -q ":${WEB_PORT} "; then
  die "端口 ${WEB_PORT} 已被占用。先关掉占用的进程（ss -ltnp | grep ${WEB_PORT}），再重跑本脚本。"
fi

# ---------------------------------------------------------------- USB 串口

# 在 WSL 之外的原生 Linux 上，/mnt/c 不存在，也就不需要 usbipd。
if [ ! -d /mnt/c ]; then
  info "🌐 非 WSL 环境，跳过 usbipd 挂载（直接使用 ${SERIAL_PORT}）。"
  DO_ATTACH=0
fi

find_usbipd() {
  if [ -n "${USBIPD_PATH:-}" ]; then
    printf '%s\n' "$USBIPD_PATH"
    return 0
  fi
  local candidate
  for candidate in \
    "/mnt/c/Program Files/usbipd-win/usbipd.exe" \
    "/mnt/c/Program Files/usbipd-win/usbipd"; do
    if [ -f "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  command -v usbipd.exe 2>/dev/null && return 0
  return 1
}

attach_serial() {
  local usbipd line busid

  if ! usbipd="$(find_usbipd)"; then
    warn "找不到 usbipd.exe（Windows 上没装 usbipd-win？）——跳过挂载，继续启动。"
    return 0
  fi

  # usbipd list 每行：BUSID  VID:PID  设备名  STATE
  line="$("$usbipd" list 2>/dev/null | grep -F -- "$USB_ID" | head -n 1 || true)"
  if [ -z "$line" ]; then
    warn "usbipd 列表里找不到 ${USB_ID} 设备。请检查："
    warn "  ① 板子的 USB 线插好了吗（Windows 设备管理器里能看到 CP210x 吗）"
    warn "  ② 首次使用需要在**管理员 PowerShell** 里执行一次： usbipd bind --busid <BUSID>"
    warn "  ③ 板子没接就会用不了串口，页面仍可打开但舵机/气缸操作会失败。"
    return 0
  fi

  busid="$(awk '{print $1}' <<<"$line")"

  if grep -q 'Attached' <<<"$line"; then
    info "🔌 USB 已挂载到 WSL（BUSID ${busid}），跳过 attach。"
    return 0
  fi

  if grep -q 'Not shared' <<<"$line"; then
    warn "设备 ${busid} 处于 Not shared 状态。请在**管理员 PowerShell** 里执行一次："
    warn "    usbipd bind --busid ${busid}"
    warn "（bind 会持久化，只需做一次；之后本脚本就能自动挂载了。）"
    return 0
  fi

  info "🔌 正在把串口设备挂载到 WSL：usbipd attach --wsl --busid ${busid} ..."
  if ! "$usbipd" attach --wsl --busid "$busid"; then
    warn "usbipd attach 失败。手动执行一次看完整报错："
    warn "    \"$usbipd\" attach --wsl --busid $busid"
    return 0
  fi
}

wait_serial() {
  local i
  for ((i = 0; i < WAIT_SECONDS; i++)); do
    if [ -c "$SERIAL_PORT" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

if [ "$DO_ATTACH" = 1 ] && [ ! -c "$SERIAL_PORT" ]; then
  attach_serial
fi

if [ -c "$SERIAL_PORT" ]; then
  info "🔌 串口就绪：${SERIAL_PORT}"
elif wait_serial; then
  info "🔌 串口就绪：${SERIAL_PORT}"
else
  # 设备可能被枚举成 ttyUSB1 之类的名字，自动兜底。
  alt="$(ls /dev/ttyUSB* 2>/dev/null | head -n 1 || true)"
  if [ -n "$alt" ]; then
    SERIAL_PORT="$alt"
    export NMT_SERIAL_PORT="$alt"
    info "🔌 串口就绪：${alt}（设备号与默认值不同，已自动替换）"
  else
    warn "没找到串口设备（${SERIAL_PORT} 不存在）。页面能打开，但舵机/气缸操作会失败。"
    warn "按上面的提示检查 USB 线和 usbipd 后再重跑本脚本。"
  fi
fi

# ---------------------------------------------------------------- 摄像头

if [ "$DO_CAMERA" = 1 ]; then
  info "📷 检查摄像头 ..."
  cam_err="$(mktemp)"
  devices="$("$NODE_BIN" "$SCRIPT_DIR/scripts/camera-devices.mjs" 2>"$cam_err" || true)"
  if [ -s "$cam_err" ]; then
    sed 's/^/    /' "$cam_err" >&2
  fi
  rm -f "$cam_err"

  if [ -z "$devices" ]; then
    warn "没枚举到任何摄像头，页面画面会空白（插好摄像头后重跑本脚本即可修复）。"
  else
    info "📷 当前可用摄像头："
    while IFS= read -r device; do
      [ -n "$device" ] && printf '    %s\n' "$device"
    done <<<"$devices"

    desired="${NMT_CAMERA_NAME:-c922 Pro Stream Webcam}"
    if [ -n "${NMT_CAMERA_NAME:-}" ]; then
      if grep -Fxq -- "$NMT_CAMERA_NAME" <<<"$devices"; then
        info "📷 使用环境变量指定的摄像头：${NMT_CAMERA_NAME}"
      else
        warn "指定的摄像头 \"${NMT_CAMERA_NAME}\" 当前不在线，画面可能打不开。"
      fi
    elif grep -Fxq -- "$desired" <<<"$devices"; then
      info "📷 使用默认摄像头：${desired}"
    else
      pick="$(grep -vi 'nvidia broadcast' <<<"$devices" | head -n 1 || true)"
      if [ -n "$pick" ]; then
        export NMT_CAMERA_NAME="$pick"
        warn "默认摄像头 \"${desired}\" 不在线，自动改用 \"${pick}\"。"
        warn "想固定某个摄像头可以这样启动：NMT_CAMERA_NAME=\"${pick}\" ./start.sh"
      else
        warn "只有虚拟摄像头（如 NVIDIA Broadcast），没有实体摄像头，画面可能空白。"
      fi
    fi
  fi
fi

# ---------------------------------------------------------------- 启动服务

info ""
info "🚀 启动 Web 控制台： http://localhost:${WEB_PORT}"
info "   Ctrl+C 停止服务。"
info ""

exec "$NODE_BIN" server.js
