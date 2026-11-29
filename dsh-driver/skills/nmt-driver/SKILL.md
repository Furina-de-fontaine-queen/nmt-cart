---
name: nmt-driver
description: 当需要驱动 NMT 训练底板的气缸、SERVO2/SERVO3 舵机，或抓帧验证执行器状态时，通过确定性目标状态转移完成任务。只使用本插件暴露的 nmt_* 工具。
whenToUse: 用户要求操作气杆、夹爪俯仰、气杆偏航、拍照查看现场、执行自检或跑组合指令 1/2 时使用。
---

# NMT 训练底板执行器驱动

## Agent 任务目标（确定性）

本插件的 Agent 任务目标是固定的：操控夹爪抓取红蓝双色立方体，并使其**红色面最终朝向地面**。所有用户请求最终都归并为这一确定性目标，Agent 只负责通过观察-推理-执行完成它。

### 任务流程（不可更改的终态）

> 本任务中 `nmt_cylinder` 的动作映射为：`retract` = 夹爪**夹紧**；`extend` = 夹爪**张开/松开**；`safe` 与 `retract` 是同一物理目标，也等于夹紧，因此**不能用来松开**。

1. **张开、下抬、复位并拍照**
   - 调用 `nmt_cylinder(extend)` 张开夹爪。
   - 调用 `nmt_servo2(rotate, angle=-80)` 将夹爪下抬到下限。
   - 调用 `nmt_servo3(reset)` 复位。
   - 调用 `nmt_camera_frame()` 观察桌面立方体，重点确认**红蓝双色面**（split 面）的位置。

2. **对齐并夹紧**
   - 根据照片确定 SERVO3 需要旋转的角度 `X`，使夹爪能夹住 split 面及其对面；**禁止夹住纯色面**。
   - 若 `X` 超出 SERVO2 下抬时的可用范围（约 30~105°；下压位只能小幅顺时针旋转，负角不可用），必须先把 `nmt_servo2(reset)` 抬平、旋转、再下抬。
   - 调用 `nmt_servo3(rotate, angle=X)` 旋转到对齐角度。
   - 调用 `nmt_cylinder(retract)` 夹紧方块。

3. **复位、抬平并拍照判底面**
   - 调用 `nmt_servo3(reset)` 让气杆连带着方块回到默认朝向。
   - 调用 `nmt_servo2(reset)` 将夹爪抬平。
   - 调用 `nmt_camera_frame()` 观察立方体**朝地面的面**颜色。

4. **条件翻转**
   - 若朝地面的面为**红色**：任务完成，保持当前姿态。
   - 若朝地面的面为**蓝色**：调用 `nmt_servo3(rotate, angle=180)` 将气杆顺时针翻转 180°，使红色面朝向地面。（气杆到达正后方，回读角度≈180°。）
   - 若朝地面的面为**红蓝双色面**：说明第二步的角度有误，任务失败，进入失败安全态。

5. **失败安全态**
   - 任意步骤失败后，统一进入安全态：
     - `nmt_cylinder(extend)` 松开夹爪；
     - `nmt_servo2(rotate, angle=-80)` 下抬至下限；
     - `nmt_servo3(reset)` 复位。

### 其他可归并的目标

- **单执行器状态转移**：气杆到 `张开` / `收缩` / `安全位` / `test`；`SERVO2` 到指定俯仰角或复位；`SERVO3` 到指定偏航角或复位。
- **组合演示**：执行**组合指令 1** / **组合指令 2**，终态为气杆张开、`SERVO2` 复位、`SERVO3` 复位。
- **开机自检**：每个总任务开始时调用一次 `nmt_selfcheck`。

Agent 不得在以上目标之外发明动作，也不得改变核心任务的终态。

## 工具作用与使用方式

### `nmt_selfcheck`

- **作用**：一次性开机自检，只读，不动作任何执行器。检查串口、固件响应，并顺带报告气杆、SERVO2、SERVO3、摄像头等部件状态。
- **参数**：无。
- **语义**：每个总任务开始时只需一次；返回 `PASS` 后本任务内不再调用。
- **典型调用**：`nmt_selfcheck()`


### `nmt_cylinder`

- **作用**：控制气杆。在本抓取任务中，**`retract` = 夹爪夹紧**，**`extend` = 夹爪张开/松开**；`safe` 与 `retract` 是同一物理目标（夹紧），不能用来松开；`test` 为固件自检（约 15 秒，结束自动回安全位）。
- **参数**：`action` ∈ {`status`, `extend`, `retract`, `safe`, `test`}。
- **语义**：目标状态已满足时返回 `outcome=noop`，不动作；noop 是正常结果，不是失败。
- **典型调用**：
  - `nmt_cylinder(extend)` — 张开夹爪。
  - `nmt_cylinder(retract)` — 夹紧方块。
  - `nmt_cylinder(status)` — 读取气杆当前状态。


### `nmt_servo2`

- **作用**：控制夹爪俯仰。观察者视角俯仰角 θ：`0°`=复位/抬平（夹爪向正前方抬起），负值=向下（下压）。
- **参数**：`action` ∈ {`status`, `reset`, `rotate`}；`rotate` 时 `angle` 为整数，须在量程内（当前 `−80° ~ 0°`，0=复位/抬平，−80=下压极限；量程以工具描述与返回为准）。
- **语义**：已在目标角度时返回 `outcome=noop`，不动作。
- **典型调用**：
  - `nmt_servo2(rotate, angle=-80)` — 下抬到下限，准备抓取。
  - `nmt_servo2(reset)` — 抬平到 0°，用于观察方块底面。
  - `nmt_servo2(status)` — 读取当前俯仰角。


### `nmt_servo3`

- **作用**：控制气杆/夹爪绕竖直轴顺时针旋转。`0°`=正前方复位，`90°`=侧面，`180°`=正后方；逆时针无行程。
- **参数**：`action` ∈ {`status`, `reset`, `rotate`}；`rotate` 时 `angle` 为整数，须在量程内（当前 `0° ~ 180°`）。
- **物理约束**：当 SERVO2 处于下抬位（如 `−80°`）时，气杆/夹爪会被周围结构阻挡，SERVO3 实际只能小幅顺时针转（约 `30°~105°`）；**大角度旋转必须在 SERVO2 复位（抬平）状态下进行**。
- **语义**：已在目标角度时返回 `outcome=noop`。
- **典型调用**：
  - `nmt_servo3(rotate, angle=90)` — 旋转到侧面，用于对齐 split 面。
  - `nmt_servo3(rotate, angle=180)` — 顺时针翻转 180°，使红色面朝向地面。
  - `nmt_servo3(reset)` — 回到正前方 0°。

### `nmt_camera_frame`

- **作用**：抓取摄像头当前帧，只读，不影响执行器，无需自检。图片随工具结果内嵌展示，无需再调用宿主 `read_image`。
- **参数**：可选 `saveTo`（保存路径，无扩展名自动补 `.jpg`）；一般不需要其他参数。
- **语义**：可任意多次调用，每次抓当前最新帧。
- **典型调用**：
  - `nmt_camera_frame()` — 夹持前确认 split 面位置；抬平后判断底面颜色；任务结束时确认最终状态。
  - `nmt_camera_frame(saveTo="/tmp/nmt/before.jpg")` — 留档对比。
- **使用约束**：
  - 只在**关键决策点**调用：夹持前确认 split 面、抬平后判断底面颜色、任务完成时最终确认。
  - 中间动作（下压、夹紧、旋转、抬平）的验收靠工具返回的 `outcome`/`currentAngle` 和 Agent 对物体运动的心智模型，**不用摄像头作为其他动作的验收方式**。


## 观察-推理-执行循环

完成任意确定性目标都遵循同一循环：

1. **观察**：若初始状态未知，先对目标执行器调用 `status`；需要视觉证据时调用 `nmt_camera_frame`。
2. **推理**：对比当前状态与目标状态，选择唯一需要的下一个动作。
3. **执行**：调用对应工具；一次只发一个动作，等待到位并稳定（舵机约 0.3~0.6 秒，气杆约 1 秒）。
4. **验证**：再次 `status` 或 `nmt_camera_frame` 确认；若未达标，按失败处理，不要连续重发。

## 目标场景决策表

### 气杆 `nmt_cylinder`

| 当前已知状态 | 目标 | 调用 | 结果预期 |
|---|---|---|---|
| 未知 | 张开/松开 | `nmt_cylinder(status)` → `nmt_cylinder(extend)` | 先确认，再张开 |
| 未知 | 夹紧/收缩 | `nmt_cylinder(status)` → `nmt_cylinder(retract)` | 先确认，再夹紧 |
| 已张开 | 张开/松开 | `nmt_cylinder(extend)` | `outcome=noop` |
| 已张开 | 夹紧/收缩 | `nmt_cylinder(retract)` | `outcome=changed` |
| 已收缩 | 张开/松开 | `nmt_cylinder(extend)` | `outcome=changed` |
| 已收缩 | 夹紧/收缩 | `nmt_cylinder(retract)` 或 `status` | `outcome=noop` |

> 抓取任务中的映射：`retract` = 夹紧，`extend` = 松开；通用场景下 `extend` = 气杆伸出，`retract`/`safe` = 气杆收缩回安全位。

### SERVO2 `nmt_servo2`（夹爪俯仰）

| 当前已知状态 | 目标 | 调用 |
|---|---|---|
| 未知 | 任意角度/复位 | `nmt_servo2(status)` → 再执行目标动作 |
| 角度 A | 角度 B（量程内） | `nmt_servo2(rotate, angle=B)` |
| 角度 A | 复位（0°） | `nmt_servo2(reset)` |
| 已在目标角度 | 目标角度 | 直接调用对应动作，`outcome=noop` |

### SERVO3 `nmt_servo3`（气杆偏航）

| 当前已知状态 | 目标 | 调用 | 注意 |
|---|---|---|---|
| 未知 | 任意角度/复位 | `nmt_servo3(status)` → 再执行目标动作 | |
| 角度 A | 角度 B（0~180） | `nmt_servo3(rotate, angle=B)` | 逆时针不可用 |
| 角度 A | 复位（0°） | `nmt_servo3(reset)` | |
| 已在目标角度 | 目标角度 | 直接调用对应动作，`outcome=noop` | |
| 下抬位（SERVO2 ≈−80°） | 大角度旋转 | 先 `nmt_servo2(reset)` 抬平 → 再旋转 → 需要时重新下抬 | 下抬时 SERVO3 只有约 30~105° 可用 |

### 摄像头 `nmt_camera_frame`

| 场景 | 是否调用 | 用途 |
|---|---|---|
| 抓取任务夹持前 | 是 | 确认 split 面位置，计算 SERVO3 角度 |
| 抓取任务抬平后 | 是 | 判断方块朝地面的面颜色 |
| 抓取任务完成时 | 是 | 确认最终状态（红色面朝地） |
| 某个动作是否到位 | 否 | 用该动作的 `outcome`/`currentAngle` 验收 |
| 单纯"想看看" | 否 | 避免占用摄像头，依靠心智模型推断 |

### 核心抓取任务一次性决策

| 抬平后底面颜色 | 判定 | 下一步 |
|---|---|---|
| 红色 | 任务成功 | 保持当前姿态，可拍照确认 |
| 蓝色 | 需要翻转 | `nmt_servo3(rotate, angle=180)`，再拍照确认 |
| 红蓝双色 | 第二步角度错误 | 进入失败安全态 |

## 约束

- **仅使用本插件暴露的工具**：`nmt_selfcheck`、`nmt_cylinder`、`nmt_servo2`、`nmt_servo3`、`nmt_camera_frame`。
- **不越权排错**：不自行构造任何底层命令，不修改任何配置或标定；工具失败时按返回的 `nextActions` 处理，处理不了就报告用户联系维护者。
- **不并发动作**：同一时刻只发一个执行器命令，不快速连发冲突命令。
- **自检不是动作前置条件**：`nmt_cylinder`、`nmt_servo2`、`nmt_servo3`、`nmt_camera_frame` 均可直接调用；`nmt_selfcheck` 仅在总任务开始时调用一次。

## 安全规则（概要）

- 任务开始前确认电池主开关 ON、气源已接好、USB 串口已连接。
- 核心抓取任务失败后统一回安全态：
  - `nmt_cylinder(extend)` 松开夹爪；
  - `nmt_servo2(rotate, angle=-80)` 下抬至下限；
  - `nmt_servo3(reset)` 复位。
- 注意：`nmt_cylinder(safe)` 在本任务中等价于 `retract`，即夹紧，**不能当作松开动作**。
- 未知状态先 `status`，状态不一致不回安全态前不继续下一步。

## 详细资料

按需读取 `references/` 下的文件：

- `references/tool-contracts.md` — 每个工具的参数、返回字段与示例。
- `references/operating-strategy.md` — 单动作与组合指令 1/2 配方、验收标准、摄像头使用时机。
- `references/troubleshooting.md` — 常见故障与处理。
