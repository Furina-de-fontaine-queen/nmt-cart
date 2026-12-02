# nmt-web — NMT 训练小车 Web 控制台

在浏览器中控制 NMT 训练小车：两个舵机各一组方向键、气杆一个切换键、两个一键组合动作，并实时显示摄像头画面。

零运行时依赖（仅 Node.js 内置模块），硬件驱动能力直接复用 [`dsh-driver`](../dsh-driver/)。

## 功能

- SERVO2 / SERVO3 步进旋转（步距 5° / 15° / 30° / 90°）、复位、绝对角度转动
- 气杆一键张开 / 收缩切换
- 一键组合动作：🔴 面向红色、🔵 面向蓝色、🔴🔵 面向红蓝双色面
- 摄像头 MJPEG 实时画面（流不可用时自动降级为快照轮询）
- 键盘快捷键与按住连发

## 文件结构

```text
nmt-web/
├── package.json            # type: module，无依赖
├── start.sh                # 一键启动：usbipd 挂载串口 + 摄像头自检/自动选择 + 启动服务
├── server.js               # HTTP 服务器：静态页 + 动作 API + 摄像头路由
├── scripts/
│   └── camera-devices.mjs  # 枚举当前可用摄像头（供 start.sh 自动选择）
├── lib/
│   ├── control.js          # 常驻串口会话 + 命令串行队列 + 高层动作（步进/复位/切换/组合动作）
│   └── camera-stream.js    # 常驻 ffmpeg 的 MJPEG 枢纽（多客户端共享、自动重启）
└── public/
    └── index.html          # 单页面控制台（样式与逻辑内联）
```

### 硬件驱动层（dsh-driver）

本项目不直接实现串口协议，而是 `import` `../dsh-driver/src/` 下的库；舵机标定（观察者角度 ↔ 舵机代码）与 Harness 插件共用同一份 `config/servo-calibration.json` 和同一个换算模块 `src/lib/servo-calibration.js`，硬件知识只有一份：

```text
dsh-driver/src/
├── config.js               # 默认配置：串口、摄像头后端、分辨率等（可用环境变量覆盖）
├── lib/
│   ├── serial.js           # 串口传输：打开端口、发送命令、按空闲窗口截取回包、过滤 BLE 噪声
│   ├── protocol.js         # 命令词表与回包解析：DEMO 气杆命令、SET/READ 原始舵机命令、回执判定
│   └── camera.js           # 摄像头抓帧：v4l2 / Windows DirectShow(ffmpeg) / HTTP 快照三种后端
└── tools/
    ├── servo2.js           # SERVO2 俯仰：观察者视角角度与行程限制（标定走共用模块）
    ├── servo3.js           # SERVO3 水平旋转：标定关系与行程限制
    └── cylinder.js         # 气杆：经固件 DEMO 命令驱动 PCA9557 P5 / SOL2 电磁阀
```

核心标定（web 端与 dsh-driver 共用同一套，2026-11-27 重新安装舵机后按实测修正）：

- SERVO2（俯仰）：观察者视角俯仰角 θ（0° = 复位/抬平，机械上端）；范围 −80°（下压极限）~ 0°
- SERVO3（水平）：观察者视角顺时针 θ；参数范围 0~180°，0° = 复位 / 正前方，180° = 正后方，无逆时针行程

> 标定以 `config/servo-calibration.json` 为准（min/reset/max 三点线性插值，与 Harness 插件共用同一模块）。
> 若日后再次拆卸舵盘，只需修改该 JSON 并重启 Web 服务（分开部署时用 `NMT_SERVO_CALIBRATION_PATH`
> 让两端指向同一文件），再核对量程即可。

## 快速开始

环境要求：

- Node.js 18+，串口 `/dev/ttyUSB0` @ 115200（WSL 需先 `usbipd attach`）
- 执行器动作需要**电池主开关打开**；气杆需要气源 0.15~0.7 MPa
- 摄像头接在 Windows 上，经 WSL 互操作调用 Windows `ffmpeg.exe`（DirectShow）；摄像头同一时刻只能被一个程序占用

启动（推荐用一键脚本，会自动处理 WSL 借 USB、等待设备节点、摄像头改名）：

```bash
cd nmt-web
./start.sh
# 打开 http://localhost:3081
```

`start.sh` 做的事：

1. 检查 `node`、端口是否被占用；
2. 用 `usbipd list` **现查当前 BUSID**（会变，例如 2-8 → 2-9），必要时 `usbipd attach --wsl`；
3. 等待 `/dev/ttyUSB0` 出现（最多 15 秒），若枚举成 `ttyUSB1` 等名字会自动替换；
4. 枚举摄像头：默认 `C922` 不在线时自动换成当前可用的实体摄像头，并提示如何固定；
5. `exec node server.js` 启动服务，Ctrl+C 停止。

常用选项：`--no-attach`（串口已就绪时跳过挂载）、`--no-camera`（跳过摄像头检查）、`--port 3082`、`--serial /dev/ttyUSB1`；`-h` 看全部。

不想用脚本时仍可直接 `node server.js`（需自己保证串口已 attach、摄像头名正确）。

## 控制说明

| 控件 | 行为 | 说明 |
| --- | --- | --- |
| SERVO2 ▲ / ▼ | 观察者视角俯仰步进 | −80°（下压极限）~ 0°（复位/抬平） |
| SERVO3 ◀ / ▶ | 观察者视角水平步进 | 参数 0~180°，0° = 复位 / 正前方；180° = 正后方，整段 180° |
| 复位键 | 转到 0° | 幂等：已是目标位置时不重写 PWM |
| 气杆切换键 | 张开 / 收缩互换 | 状态已满足时固件不动作 |
| 🔴 面向红色 | 6 步组合动作（见下），任一步失败即中止 | 约 5 秒 |
| 🔵 面向蓝色 | 同上的第 1~6 步 + 第 7 步转 SERVO3（夹爪到正后方） | 约 6 秒 |
| 🔴🔵 面向红蓝双色面 | 9 步组合动作（见下），任一步失败即中止 | 约 6~7 秒 |

「面向红色」组合动作（严格按序执行）：

1. SERVO3 复位（0° 正前方）
2. SERVO2 复位（0° 抬平）
3. 气杆张开
4. SERVO2 下压到行程端点（当前 −65°）
5. 气杆收缩
6. SERVO2 复位（0° 抬平）

> 动作到第 6 步结束，**不转 SERVO3**，夹爪留在正前方。

「面向蓝色」组合动作（严格按序执行）：第 1~6 步与「面向红色」完全相同，第 7 步再转 SERVO3：

7. SERVO3 顺时针转到 180°（气杆到正后方）

「面向红蓝双色面」组合动作（严格按序执行）：

1. SERVO3 复位（0° 正前方）
2. SERVO2 复位（0° 抬平）
3. 气杆张开
4. SERVO2 下压到行程端点（当前 −65°）
5. SERVO3 顺时针转到标定中点（当前 90°，侧向/双色面）
6. 气杆收缩
7. SERVO3 复位（0° 正前方）
8. 气杆张开
9. SERVO2 复位（0° 抬平）

> 第 8、9 步连发（中间不等待），机构上同时完成松开与抬平。第 7 步在 SERVO2
> 下压状态下转回正前方，可能擦碰周围结构，真机验证时需留意；侧向角取标定
> 中点而非写死 90°，重新标定后动作会随量程变化。

键盘快捷键：`W/S` 或 `↑/↓` = SERVO2 上抬/下压，`A/D` 或 `←/→` = SERVO3 逆时针/顺时针，`空格` = 气杆切换；按住方向键连续步进。

## HTTP API

| 路由 | 说明 |
| --- | --- |
| `GET /api/state` | 三个执行器当前状态（角度 / 开关状态） |
| `POST /api/servo2/step` | `{ direction: 'up'\|'down', step?: 度 }` |
| `POST /api/servo3/step` | `{ direction: 'cw'\|'ccw', step?: 度 }` |
| `POST /api/servo2/reset` · `POST /api/servo3/reset` | 回复位位 |
| `POST /api/servo2/rotate` · `POST /api/servo3/rotate` | `{ angle }` 绝对角度 |
| `POST /api/cylinder` | `{ action: 'toggle'\|'extend'\|'retract'\|'safe'\|'status' }` |
| `POST /api/action/face-red` | 「面向红色」组合动作；返回每步结果，失败即中止 |
| `POST /api/action/face-blue` | 「面向蓝色」组合动作，失败即中止 |
| `POST /api/action/face-red-blue` | 「面向红蓝双色面」组合动作，失败即中止 |
| `GET /api/camera/stream` | MJPEG 实时流（`multipart/x-mixed-replace`） |
| `GET /api/camera/snapshot.jpg` | 单帧 JPEG |
| `GET /api/camera/status` | 摄像头流状态 |

业务失败一律返回 HTTP 200 + `{ ok: false, message, ... }`；仅服务器内部错误 / 未知路由返回 5xx / 404。

## 配置

默认值来自 `dsh-driver/src/config.js`，可用环境变量覆盖：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `NMT_WEB_PORT` | `3081` | Web 服务端口 |
| `NMT_SERIAL_PORT` | `/dev/ttyUSB0` | 串口设备 |
| `NMT_CAMERA_BACKEND` | `auto` | `auto` / `v4l2` / `windows` / `http` |
| `NMT_CAMERA_NAME` | `c922 Pro Stream Webcam` | Windows DirectShow 友好名 |
| `NMT_CAMERA_DEVICE` | `/dev/video0` | v4l2 设备节点 |
| `NMT_CAMERA_SNAPSHOT_URL` | 空 | HTTP 快照地址（仅 `http` 后端） |
| `NMT_FFMPEG_PATH` | 自动发现 | ffmpeg 可执行文件 |
| `NMT_VIDEO_SIZE` | `1280x720` | 抓帧 / 流分辨率 |

## 注意事项

- **不要与 DSH 的 `nmt_*` 工具同时使用**：串口和摄像头都是独占资源。
- 本服务是唯一执行器控制端：服务端缓存舵机位置与气杆状态，后台轮询周期回读校正；板子断电重启后缓存作废，需先按「复位」重建位置基准。
