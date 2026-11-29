# 工具契约

本文件描述插件对外暴露的模型工具：`nmt_selfcheck`、`nmt_cylinder`、`nmt_servo2`、`nmt_servo3`、`nmt_camera_frame`。

## 1. 通用约定

- 所有执行器动作都是**目标状态语义**，幂等：已在目标状态时返回 `outcome=noop`，不产生动作。noop 是正常结果，**不是失败**，不要重复发送。
- `outcome` 取值：
  - `changed`：实际发生了状态切换。
  - `noop`：本来就在目标状态。
  - `status`：`status` 动作只读成功。
  - `test-pass` / `test-fail`：`test` 动作的自检结论（仅 `nmt_cylinder`）。
  - `failed`：通信失败、设备不在线或回复不可解析。
- 动作完成后执行器**保持**当前状态（电磁阀持续通电 / 舵机持续保持）；工具不会自动回安全位，除非动作本身是 `safe` / `reset` / `test` 的结束步骤。
- 动作到位时间：舵机约 0.3~0.6 秒，气杆约 1 秒内，自检约 15 秒。工具返回后仍应等待稳定再做下一步。
- 一次只发一个动作；执行器工具失败时先看返回的 `message` 与 `nextActions`，按提示处理或报告用户，不要盲目重试。

## 2. `nmt_selfcheck`（只读）

一次性开机自检。**每个总任务开始时调用一次，PASS 后本任务内不再调用。** 只发送只读命令，不会让任何执行器动作。

- 参数：无。
- 检查项（仅作提示，不影响 PASS/FAIL）：串口设备、板载固件、扩展总线与驱动芯片、气杆、SERVO2、SERVO3、摄像头、固件版本。
- 返回：`{ ok, status: 'PASS'|'FAIL', summary, checkedAt, checks[], components[], nextActions[] }`。
  - `checks[]`：`{ id, label, blocking, status: 'pass'|'fail'|'warn'|'skip', detail, hint }`。
  - `components[]`：`{ id, name, online, state }` 当前状态快照。
- 判读：**PASS 只要求串口能打开且固件有响应**；其余检查项仅作提示。FAIL = 串口打不开或固件无响应，此时**不要继续发动作命令**，按 `nextActions` 处理。
- 摄像头行仅建议性：设备缺失只 WARN，永远不影响 PASS/FAIL。
- 示例：新任务第一句"执行指令 1" → 先 `nmt_selfcheck()`，PASS 后按 `operating-strategy.md` 执行。

## 3. `nmt_cylinder`

控制气杆。**执行工具：调用后直接发命令，不需要先自检。**

| action | 物理结果 |
|---|---|
| `status` | 只读当前状态 |
| `extend` | 气杆伸出并保持（电磁阀得电、指示灯亮） |
| `retract` | 断电、弹簧复位、气杆缩回 |
| `safe` | 断电安全位，等价 `retract` |
| `test` | 固件自检，约 15 秒，结束自动回安全位 |

- 参数：只有 `action`，必填。
- 返回：`{ ok, action, outcome, changed, state, message, selfTest?, nextActions }`。
  - `state`：气杆当前状态（`张开` / `收缩`），未知时为 `null`。
  - `selfTest`：仅 `test` 动作有值，`{ status: 'PASS'|'FAIL', steps }`。
  - `message`：固件回包中的关键行。
- 示例：用户说"把气杆伸出来" → 直接 `nmt_cylinder(extend)`（无需先自检）→ 观察约 1 秒内是否伸出 → 需要确认时 `status`；结束后建议 `safe`。

## 4. `nmt_servo2`

控制夹爪俯仰（板端口 `02`）。工具使用**观察者视角俯仰角 θ**：`0°`=复位/抬平（夹爪向正前方抬起），负值=向下（下压）。**执行工具：调用后直接动作，不需要先自检。**

| action | 参数 | 结果 |
|---|---|---|
| `status` | 无 | 只读当前位置 |
| `reset` | 无 | 回到复位/抬平 0° |
| `rotate` | `angle` 必填，整数，须在量程内 | 转到观察者视角俯仰角 `angle` |

- 当前量程 **−80° ~ 0°**（0=复位/抬平，−80=下压极限），以工具描述与返回为准；超限的请求会被拒绝、不动作，并返回原因。
- 已在目标角度时返回 `outcome=noop`，不动作。
- 返回：`{ ok, action, outcome, changed, requestedAngle, currentAngle, targetAngle, message, nextActions }`。`currentAngle` 为观察者视角整数度，位置未知（舵机无保持力）时为 `null`。
- 示例：
  - "夹爪下压一点" → `nmt_servo2(rotate, angle=-20)`。
  - "下压到底 / 准备抓取" → `nmt_servo2(rotate, angle=-80)`。
  - "复位 / 抬平" → `nmt_servo2(reset)`。
  - "现在角度" → `nmt_servo2(status)`，用 `currentAngle` 回答。

## 5. `nmt_servo3`

控制气杆绕竖直轴旋转（板端口 `03`）。工具使用**观察者视角顺时针角度**：`0°`=复位/正前方，`90°`=侧面，`180°`=正后方；逆时针无行程。**执行工具：调用后直接动作，不需要先自检。**

| action | 参数 | 结果 |
|---|---|---|
| `status` | 无 | 只读当前位置 |
| `reset` | 无 | 回到复位位 0°（正前方） |
| `rotate` | `angle` 必填，整数 0~180 | 转到观察者视角顺时针 `angle` |

- 当前量程 **0° ~ 180°**，以工具描述与返回为准；负角或 >180° 会被拒绝、不动作。
- 已在目标角度时返回 `outcome=noop`。
- 返回：`{ ok, action, outcome, changed, requestedAngle, currentAngle, targetAngle, message, nextActions }`。
- 示例：
  - "把气杆转到 90°" → `nmt_servo3(rotate, angle=90)`。
  - "翻转 180°" → `nmt_servo3(rotate, angle=180)`。
  - "回正前方" → `nmt_servo3(reset)`。
  - "现在朝哪" → `nmt_servo3(status)`，用 `currentAngle` 回答。

## 6. `nmt_camera_frame`

抓取摄像头当前帧。**只读工具**：不影响执行器，不需要自检，可随时调用；同一时刻只允许一个程序占用摄像头。

- 参数（均可选）：
  - `saveTo`：指定保存路径（建议绝对路径）；无扩展名时自动补 `.jpg`。缺省自动保存到临时目录。
- 成功返回：`{ ok: true, path, capturedAt, message, note, image }`。图片作为 image 内容块**随工具结果内嵌**，直接可见；`path` 为存盘文件路径，可用于存档或后续对比。
- 失败返回：`{ ok: false, message, nextActions }`，按 `nextActions` 处理。最常见原因是摄像头被其他程序（相机应用、系统相机预览、微信/会议软件）占用，关闭占用程序后重试即可；抓帧失败**不是执行器故障**。
- 示例：
  - "看看现在夹爪在哪" → 直接 `nmt_camera_frame()`。
  - 留档对比 → `nmt_camera_frame(saveTo="/tmp/nmt/before.jpg")`，动作后再抓一张。

## 7. 失败时的统一处理

1. 先看工具返回的 `message` 与 `nextActions`，按其中可执行的提示处理（打开电池主开关、接气源、插 USB、关闭占用摄像头的程序等）。
2. 处理不了或仍失败：报告用户并联系维护者，**不要**自行构造底层命令或修改配置。
3. 动作中途失败：停止后续动作，回安全态（`nmt_cylinder(safe)` + `nmt_servo2(reset)` + `nmt_servo3(reset)`，抓取任务中"松开"用 `extend`）后再报告。
