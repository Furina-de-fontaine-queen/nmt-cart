# NMT Training Cart（MAEG2050）

NMT 训练小车的完整软件栈：从底层 ESP32 固件、Node.js Web 控制台，到 DeepSeek Harness（DSH）Host 插件与 Agent 技能，为 CUHK New Member Training Board V1.1 提供气杆、SERVO2 舵机、SERVO3 舵机与摄像头的统一控制能力。

## 项目简介

本仓库包含小车控制的三层组件，共享同一套舵机标定（`dsh-driver/config/servo-calibration.json`，观察者角度 ↔ 舵机代码三点线性插值）：

- **固件层**：ESP32 Arduino 固件，经串口 115200 接收文本命令，驱动 PCA9685 舵机驱动板与 PCA9557 扩展芯片（SOL2 电磁阀），内置幂等状态命令与自检。
- **Web 控制台**：零运行时依赖的 Node.js 单页控制台，浏览器中方向键控制两个舵机、气杆切换、一键组合动作与摄像头实时画面。
- **Harness 插件**：DSH Host 插件，注册 `nmt_selfcheck` / `nmt_cylinder` / `nmt_servo2` / `nmt_servo3` / `nmt_camera_frame` 五个工具，并附带 `nmt-driver` Agent 技能，让 Agent 自主完成小车操作任务。

所有执行器命令均为幂等目标状态命令：已在目标状态时固件与上层均不重写寄存器。

## 项目结构

```text
├── firmware/          # ESP32 Arduino 固件
│   ├── servo_test/    # 舵机 + 电磁阀测试固件（PCA9685 @0x40 / PCA9557 @0x18）
│   ├── bt_gamepad/    # 蓝牙手柄控制固件
│   └── backup/        # 底板原厂固件备份与恢复脚本（.bin 转储不入库）
├── nmt-web/           # Web 控制台（零依赖 Node.js 服务器 + 单页控制台）
│   ├── server.js      # HTTP 服务器：动作 API + 摄像头 MJPEG 流
│   ├── lib/           # 串口会话、命令队列、摄像头流枢纽
│   └── public/        # 前端单页
└── dsh-driver/        # DSH Host 插件：五个 nmt_* 工具 + nmt-driver 技能
    ├── src/           # 插件入口、串口/协议/抓帧库、工具实现
    ├── config/        # 舵机标定 JSON（与 nmt-web 共用）
    ├── agent-preset/  # nmt-driver Agent 预设 bundle（可选）
    └── skills/        # nmt-driver 操作手册
```

## 插件 / 环境安装

### 硬件与系统环境

- ESP32 底板烧录 `firmware/` 下固件（Arduino IDE 或 `arduino-cli`）
- 串口 `/dev/ttyUSB0` @ 115200；WSL 环境需先 `usbipd attach` 挂载 USB
- 执行器动作需打开电池主开关；气杆需气源 0.15~0.7 MPa
- Node.js 18+
- 摄像头若在 Windows 侧，需安装 `imageio-ffmpeg`（经 WSL 互操作调用 `ffmpeg.exe`）：

```powershell
powershell.exe -NoProfile -Command "python -m pip install imageio-ffmpeg"
```

### DSH Host 插件

```sh
dsh plugin --profile web add <repo>/dsh-driver
dsh plugin --profile web add <repo>/dsh-driver/agent-preset   # 可选：Agent 预设
```

安装后重启 DSH / 重载插件，在 Plugin Manager 的 `list_plugins` 中确认 `dsh-driver` 状态。串口、摄像头、分辨率等配置见 `dsh-driver/cordis.patch.yml` 与 `nmt-web/README.md` 的环境变量表。

## 快速使用

**Web 控制台**（推荐入口，一键脚本自动处理 WSL 借 USB 与摄像头选择）：

```bash
cd nmt-web
./start.sh
# 打开 http://localhost:3081
```

**DSH 插件**：在 DSH 会话中由 Agent 调用 `nmt_selfcheck` 完成开机自检（只读、任务开始时调用一次），随后按需调用 `nmt_cylinder`、`nmt_servo2`、`nmt_servo3` 与 `nmt_camera_frame`。若安装了 `agent-preset`，在新建会话中选择 **NMT Driver** 预设即可。

> 注意：串口与摄像头均为独占资源，**不要同时运行 Web 控制台与 DSH 的 `nmt_*` 工具**。

各组件的详细命令词表、API 路由与配置说明见各自目录下的 README。
