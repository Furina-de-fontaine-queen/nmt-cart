# dsh-driver

DeepSeek Harness（DSH）Host 插件：为 NMT 训练车提供气缸、SERVO2、SERVO3 控制与摄像头抓帧工具，并附带 `nmt-driver` 技能（任务目标、工具用法与操作策略）。

## 功能

| 工具 | 动作 | 说明 |
| --- | --- | --- |
| `nmt_selfcheck` | 无参数 | 一次性开机自检：串口 + 固件有响应即 PASS，附带报告 I2C、扩展芯片、执行器、摄像头状态。只发只读命令，任务开始时调用一次 |
| `nmt_cylinder` | `status` `extend` `retract` `safe` `test` | 气缸 / 电磁阀目标状态控制（张开 = 得电伸出，收缩 = 断电弹簧复位） |
| `nmt_servo2` | `status` `reset` `rotate` | 02 口 SERVO2：夹爪俯仰角控制（0° = 复位/抬平，负值 = 下压） |
| `nmt_servo3` | `status` `reset` `rotate` | 03 口 SERVO3：气杆观察者视角顺时针绝对角度控制（0° = 正前方） |
| `nmt_camera_frame` | 可选 `saveTo`、`camera` | 抓取摄像头当前帧：结果内嵌图片并存盘 JPEG；只读，无需自检 |

所有执行器命令都是幂等目标状态命令：已在目标状态时不重写寄存器，返回 `changed: false`。执行类工具无需先自检。

## 安装

```sh
# Host 插件：提供 nmt_* 工具与 nmt-driver 技能
dsh plugin --profile web add <repo>/dsh-driver

# 可选：Agent 预设 bundle（见下文）
dsh plugin --profile web add <repo>/dsh-driver/agent-preset
```

也可在 Web UI 的 Plugin Manager 中按同样顺序安装本地目录。安装后在 Plugin Manager 的 `list_plugins` 中确认 `dsh-driver` 行状态；改动代码后需重启 DSH / 重载插件。

## 配置

配置写在 `cordis.patch.yml` 的 `dsh-driver` 行，所有字段可选：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `serialPort` | `/dev/ttyUSB0` | 底板串口（WSL 需先 `usbipd attach`） |
| `baudRate` | `115200` | 固件波特率 |
| `commandIdleMs` | `1200` | 普通命令响应的串口空闲窗口 |
| `commandTimeoutMs` | `10000` | 普通命令硬超时（自检类动作会自动放宽） |
| `cameraBackend` | `auto` | 摄像头后端：`auto` / `v4l2` / `windows` / `http` |
| `cameraName` | `c922 Pro Stream Webcam` | WSL/Windows 的 DirectShow 设备名；空 = 首个设备 |
| `cameraDevice` | `/dev/video0` | Linux V4L2 设备节点 |
| `cameraSnapshotUrl` | `''` | HTTP 快照地址（`http` 后端用） |
| `ffmpegPath` | `''` | ffmpeg 路径；空 = 自动发现 |
| `videoSize` | `1280x720` | 抓帧分辨率；空 = 驱动默认 |
| `captureTimeoutMs` | `15000` | 单次抓帧硬超时 |
| `frameDirectory` | `''` | 抓帧输出目录；空 = 系统临时目录（保留最近 40 帧） |

摄像头说明：本机 C922 接在 Windows 上，DSH 运行在 WSL，因此默认经 WSL 互操作调用 Windows `ffmpeg.exe`（DirectShow）抓帧，需要 Windows 侧安装 `imageio-ffmpeg`：

```powershell
powershell.exe -NoProfile -Command "python -m pip install imageio-ffmpeg"
```

摄像头同一时刻只能被一个程序占用（相机应用、会议软件、设置预览页都会冲突）。

## 舵机标定

观察者角度 ↔ 舵机代码的映射统一由 [`config/servo-calibration.json`](config/servo-calibration.json) 提供（min / reset / max 三点，相邻点线性插值），nmt-web 与 Harness 插件共用同一模块。重新安装舵机、调零位、缩行程时只改该 JSON（或用 `NMT_SERVO_CALIBRATION_PATH` 指向同一文件），重启 / 重载即生效；配置无效时两端都禁止舵机动作。当前量程与映射随每次工具返回的 `calibration` 字段给出。

## Agent 预设（nmt-driver）

`agent-preset/` 是独立的 bundle（包名 `dsh-driver-agent-preset`），声明 `nmt-driver` Agent 预设（显示名 **NMT Driver**）：

- 把 Agent 可用工具限制为本包的五个 `nmt_*`（allow 掩码 + dispatch guard 双重强制）；
- 注入 `skills/nmt-driver/SKILL.md` 正文作为操作手册；
- 固定为原生工具呈现模式。

预设本身不注册工具；不安装它时，本包行为不变（所有 Agent 均可见 `nmt_*` 与技能）。安装后在新建会话的预设选择器中选择 **NMT Driver**。详见 [`agent-preset/README.md`](agent-preset/README.md)。

## 目录结构

```text
├── package.json                 # npm 包清单；dsh.bundle.patch 使其可安装为 bundle
├── cordis.patch.yml             # bundle patch：插入 dsh-driver 行及配置默认值
├── src/
│   ├── index.js                 # 插件入口：注册工具与内置技能
│   ├── config.js                # 配置默认值与 resolveConfig()
│   ├── lib/                     # 串口传输、命令协议、抓帧后端、舵机标定
│   ├── tools/                   # 五个 nmt_* 工具实现
│   └── skills/                  # 内置技能加载与注册
├── agent-preset/                # 独立 bundle：nmt-driver Agent 预设
└── skills/nmt-driver/           # SKILL.md 操作手册与 references/ 参考资料
```

## 开发

无运行时依赖；串口经系统 `stty` 配置，Node 内置 `fs` 非阻塞读写。

```sh
# 语法检查
node --check src/index.js src/config.js src/lib/*.js src/tools/*.js src/skills/*.js

# 直接测试各工具（不经 Harness；动作类命令会驱动硬件）
node --input-type=module -e "
import { resolveConfig } from './src/config.js'
import { runSelfCheck } from './src/tools/selfcheck.js'
console.log(JSON.stringify(await runSelfCheck(resolveConfig({})), null, 2))
"
```


