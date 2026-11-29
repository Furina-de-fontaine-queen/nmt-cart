# dsh-driver-agent-preset

DeepSeek Harness（DSH）Agent 预设 bundle：声明 **`nmt-driver`** 预设（显示名 **NMT Driver**），为 NMT 抓取/驱动任务提供一个**专用 Agent**——只能使用 `dsh-driver` Host 插件注册的五个 `nmt_*` 工具，并把内置的 `nmt-driver` 操作手册正文注入系统提示；bash、文件读写、网页、技能加载、子代理等继承工具在该预设的会话里不可见、不可调用；宿主插件注册进 Agent 自身作用域、`restrict` 无法隐藏的工具（例如本机启用 Agent Teams 时的团队工具）则由 dispatch guard 在调用时拒绝。

> **当前状态：预设声明（`preset-nmt-driver`）、persona 与 boundary 插件已实现；bundle 已以本地目录方式安装进本机 `web` profile（`dsh-driver` 与 `dsh-driver-agent-preset` 均在 profile 的 bundle 列表中）。**
> 本 bundle **不注册任何工具**：`nmt_*` 工具与 `nmt-driver` 技能由 `dsh-driver` Host bundle 提供；本 bundle 只做组合与工具边界。

## 目的

NMT 训练车的任务只需要几类确定性动作：开机自检、气杆/夹爪、SERVO2/SERVO3、抓帧。把 Agent 的工具面收窄到这些 `nmt_*` 工具，可以：

- 避免误用通用工具（例如用 shell 直接操作串口、读写文件绕过安全规则、上网查资料代替观察）；
- 让模型注意力集中在“观察—推理—执行”的确定性流程与操作手册上；
- 让任务入口可复用：任何选择 `nmt-driver` 的新会话都继承同一套人设、手册与工具边界。

预设标识与组成：

| 字段 | 值 |
| --- | --- |
| 声明行 id（`cordis.patch.yml` 的 `insert` 项） | `preset-nmt-driver` |
| `config.id`（预设 id） | `nmt-driver` |
| `config.name`（显示名） | `NMT Driver` |
| `config.order` | `27` |
| 挂载插件 | `@deepseek-ai/dsh-persona` → persona；`dsh-driver-agent-preset/boundary` → boundary |
| 其他 tool 插件 | 无（刻意不挂载） |

选择方式：**新建会话时在预设选择器中选择 NMT Driver**。预设修改只影响之后创建的 Agent；已有会话保留创建时的预设 revision。

## 目录结构

```text
dsh-driver/agent-preset/
├── package.json                 # npm 包 dsh-driver-agent-preset；dsh.bundle.patch 指向本目录 patch；exports 暴露 ./boundary 等入口
├── cordis.patch.yml             # bundle patch：插入 preset-nmt-driver 行，声明 persona + boundary 两个子插件
├── icon.svg                     # 预设 bundle 图标（Plugin Manager / 设置页显示）
├── locale/{en,zh}.json          # Plugin Manager 中显示的 bundle 标题与说明
├── README.md
└── src/
    └── index.js                 # boundary 插件：工具 allowlist + dispatch guard + native 呈现 + 注入 SKILL.md 正文（无工具实现）
```

`src/index.js` 只导出 boundary 插件（`name = 'dsh-driver-agent-preset-boundary'`，`inject = ['tools', 'systemPrompt']`）；本 bundle 没有自己的工具代码。

## 预设组成：只有 persona 与 boundary

`cordis.patch.yml` 声明一个 `@deepseek-ai/dsh-agent-preset` 行，`config.plugins` 只包含两项，**不挂载任何其他 tool 插件**：

- **persona（`@deepseek-ai/dsh-persona`）**：`prefix` 给出 Agent 身份与硬性边界（只使用 `nmt_*` 工具、一次只发一个执行器动作、失败先回安全态并如实报告、用中文简洁回答）；`includeRuntimeContext: false` 关闭该会话的可选运行时上下文（工作目录、沙箱策略等）——这个 Agent 没有 shell/文件工具，这些信息只会分散注意力。`prefix` 文本刻意不含 `{{...}}` 模板变量，渲染时没有变量需要解析。
- **boundary（`dsh-driver-agent-preset/boundary`）**：安装工具 allowlist、注册 dispatch guard、固定 native 呈现模式并注入操作手册，见下一节。

工具来源在 Host 层：`dsh-driver` Host bundle 的 `apply()` 调用 `ctx.tools.register()` 注册五个 `nmt_*` 工具，并注册内置 `nmt-driver` 技能；本预设只是收窄“这个 Agent 能看到哪些工具”。

## boundary 插件（`src/index.js`）

boundary 在预设的 standing scope 上做四件事（manual、restrict、presentAs、guard）。

### 1. 把 SKILL.md 正文注入系统提示

预设故意不挂载 `skill` 工具，所以内置 `nmt-driver` 技能的正文原本永远到不了模型。boundary 在激活时用 `loadBundledSkill()` 读取 `dsh-driver/skills/nmt-driver/SKILL.md`，去掉 frontmatter、维护者 HTML 注释（`<!-- ... -->`）与末尾不可读的 `## 详细资料` 索引段后注册为系统提示词段落：

- 段落名 `nmt-driver:manual`，`order: 300`（persona 之后、内置策略段之前）；
- `interpolate: false`：正文按字面注入，不解析提示词变量；
- 末尾追加一段尾注，说明本预设没有 `skill` 或文件读取工具，`references/` 下的资料无法读取，以上正文就是完整操作规程。

SKILL.md 缺失、不可读或 frontmatter 非法时，`loadBundledSkill()` 会抛错，预设挂载直接失败——这是打包错误，不应静默生成一个没有操作手册的 Agent。

### 2. 用 `ctx.tools.restrict` 安装工具 allowlist

Agent 会继承 Host 层的全局工具（bash、文件、网页、skill、todo、inspection、plugin management……）。boundary 在预设的 standing scope 上安装只含 `nmt_*` 的 allow 掩码：

```js
const known = new Set(ctx.tools.schemas().map((schema) => schema.name))
const allow = NMT_TOOL_NAMES.filter((toolName) => known.has(toolName))
ctx.tools.restrict({ allow })
```

- allow 列表来自 `dsh-driver/src/tool-names.js` 的 `NMT_TOOL_NAMES`，并按当前全局工具面过滤：只保留真实存在的 `nmt_*` 工具。
- 工具的展示、查找与派发读同一个解析视图，所以被遮住的工具不只是“不显示”，而是**无法调用**。
- 掩码只作用于本 scope **继承**的工具，不影响 scope 自己注册的工具。**所有继承工具都必须经过这层 allowlist**；Agent 自身作用域注册的工具（例如 Agent Teams 的团队工具）不在掩码范围内，由第 4 节的 dispatch guard 在调用时兜底拒绝。
- **安全初值**：如果 boundary 激活时 `nmt_*` 工具还不存在（`dsh-driver` Host 行尚未激活、启动竞态，或 host bundle 被禁用），allow 为 `[]`——预设 Agent 看不到任何继承工具。不会出现“启动早期短暂看到 bash”的窗口。
- **跟随工具变化**：boundary 在 `tools/change` 事件上重建掩码；每次先安装新掩码再释放旧掩码，可见集合只会收缩、不会在切换瞬间变大；签名未变时不重复写。
- **自动清理**：`restrict()` 的 disposer 是 Cordis effect，随预设 revision 销毁或 HMR 替换自动释放，不需要手动清理。

### 3. 固定 native 工具呈现模式（PTC 兜底）

boundary 还调用 `ctx.tools.presentAs('native')`，把选择本预设的 Agent 固定为原生工具呈现（每个可见工具一个 JSON Schema）：

- 如果部署把 `tools` 行配置成 `ptc`，DSH 会在限制过滤**之后**追加保留的 `run_code` 传输工具；`run_code` 按设计不能被 `restrict()` 隐藏，于是 Agent 会多出一个非插件工具，破坏“只使用插件工具”的边界。
- `presentAs` 是“最近作用域优先”的声明，预设 scope 的 `native` 覆盖部署默认值，且只影响本预设下的 Agent；原生模式下每个 `nmt_*` 工具直接以 schema 呈现，不经过 `run_code`。
- 当前 `web` profile 的 `tools` 行是原生模式；这一行是防止部署环境变量 `DSH_TOOLS_MODE=ptc` 之类配置破坏边界。

### 4. 用 `ctx.tools.guard` 兜底拒绝非插件工具

`restrict()` 只过滤**继承**的工具，无法隐藏宿主插件注册进 Agent **自身作用域**的工具（本机 profile 的 Agent Teams 插件就会给每个顶层会话注册 9 个团队工具）。因此 boundary 还注册一个不可绕过的 dispatch guard：

```js
ctx.tools.guard((exec) =>
  NMT_TOOL_NAMES.includes(exec.name) ? undefined : `... 只有 nmt_* 可调用`,
)
```

- guard 是单调的：一旦拒绝，最近的 scope 也不能改回允许；guardReason 会沿 Agent 的 scope 链检查到预设 scope。
- 效果：无论工具来自继承层还是 Agent 自身作用域，只要不是 `nmt_*`，调用一律被拒绝（工具结果返回明确原因）。
- 代价：在启用了 Agent Teams 的部署里，团队工具仍可能出现在工具列表中（`restrict` 无法把它从 schema 里去掉），但不可运行；persona 会明确告诉模型忽略这些工具与团队身份。若希望列表里也完全不出现，可在 profile 里停用实验性 Agent Teams bundle（本项目开发机正在使用 Teams，故没有这样做）。

## 安装

**前提：同一 profile 已安装 `dsh-driver` Host bundle**（它提供 `nmt_*` 工具与内置技能）。本 bundle 通过相对路径复用 Host 包的 `src/tool-names.js` 与 `src/skills/bundled-skill.js`，因此安装时必须保持仓库里的相对位置（`dsh-driver/agent-preset/`）；只把 `agent-preset` 目录单独拷走无法工作。

新 profile / 新机器的安装顺序：

```sh
# 1) 先装 Host bundle（提供 nmt_* 工具与 nmt-driver 技能）
dsh plugin --profile web add <repo>/dsh-driver

# 2) 再装预设 bundle（声明 preset-nmt-driver）
dsh plugin --profile web add <repo>/dsh-driver/agent-preset
```

也可以在 Web UI 的 Plugin Manager 中用同样的顺序安装这两个本地目录。

安装后，profile 的 bundle 列表（`~/.dsh/profiles/<name>/package.json` 的 `dsh.profile.bundles`）里应出现 `dsh-driver` 与 `dsh-driver-agent-preset`。本仓库开发机的 `web` profile 已经安装这两个 bundle；上面的命令用于新 profile 或其他机器。

移除预设 bundle（Host 插件不受影响）：

```sh
dsh plugin --profile web remove dsh-driver-agent-preset
```

移除后 `nmt_*` 工具与技能仍然可用（所有 Agent 照旧能看到它们），但选择过 `nmt-driver` 的会话在 DSH 重启后无法恢复该预设（定义已不存在）。

## 使用

1. 新建会话；
2. 在预设选择器中选择 **NMT Driver**（预设 id `nmt-driver`）；
3. 会话内模型只能调用五个 `nmt_*` 工具（启用 Agent Teams 时工具列表还可能多出团队工具，但它们会被 dispatch guard 拒绝）。典型流程：任务开始时调用一次 `nmt_selfcheck`，然后按注入的操作手册执行确定性动作（观察 → 推理 → 执行 → 验证）。

预设选择是会话级的：已有会话保留创建时的预设 revision，改动预设后请新建会话验证。

## 验证

1. **安装态**：Plugin Manager / 插件列表看到 bundle `dsh-driver-agent-preset` 已启用，其声明的 `preset-nmt-driver` 行在位。可选命令行确认（`--dump-config` 会打印组合后的 profile 树）：

   ```sh
   dsh --profile web --dump-config | grep -A6 'preset-nmt-driver'
   ```

   应看到 `preset-nmt-driver` 行及其 `persona`、`boundary` 子项。
2. **预设可见**：新建会话时预设选择器中出现 **NMT Driver**。
3. **工具边界**：在新会话里让 Agent 报工具清单，应包含 `nmt_selfcheck`、`nmt_cylinder`、`nmt_servo2`、`nmt_servo3`、`nmt_camera_frame`（若 profile 启用了 Agent Teams，列表里还可能多出团队工具）。故意要求它执行 `bash` 命令、列目录或搜索网页，模型应说明这些继承工具不存在；要求它调用 `spawn_teammate` 等 Agent 自身作用域工具时，应收到 guard 的拒绝错误。
4. **工具可用**：只读验证可请 Agent 调用一次 `nmt_camera_frame` 抓帧；涉及硬件时再按手册调用 `nmt_selfcheck` 与执行器工具。
5. **安全默认（可选）**：在 profile 中禁用 `dsh-driver` 后再新建一个 NMT Driver 会话，Agent 没有任何可调用的工具（boundary 的 allow 为空；若启用 Agent Teams，团队工具仍可能列出但被 guard 拒绝）——安全但无用。

## 限制与设计说明

- **无通用工具**：预设不挂载 bash/文件/网页/skill/todo/子代理等任何 tool 插件；Host 层即便注册了这些工具，也被 boundary 的 allowlist 遮住。Agent 不能自己构造串口命令，也不能读写文件或上网查资料。
- **references/ 不可读**：boundary 只注入 `SKILL.md` 正文（加尾注），并主动去掉末尾的 `## 详细资料` 索引段；`references/*.md` 在这个预设中无法读取。维护时若把关键规程只放进 `references/`，预设 Agent 看不到。
- **依赖 Host bundle**：`nmt_*` 工具由 `dsh-driver` 提供。
  - `dsh-driver` 目录还在磁盘上、只是 bundle 被禁用或移除时：boundary 仍能读到 SKILL.md，预设可以创建，但工具面为空（Agent 没有任何可调用的工具；Agent 自身作用域工具仍会被 guard 拒绝）；
  - `dsh-driver` 目录整体缺失时：boundary 的 `import` 失败，预设挂载直接失败，不会降级成“无手册但工具可用”。
- **仓库相对位置**：boundary 用相对路径复用 Host 包的 `tool-names.js` 与 `bundled-skill.js`；`agent-preset/` 不能脱离 `dsh-driver/` 目录单独安装或拷贝。
- **不复制 Host 工具定义**：本 bundle 不注册工具、不改 Host 配置；`nmt_*` 的行为与串口/摄像头配置都在 Host 插件里（见 [`../README.md`](../README.md)）。
- **手册一致性**：同一份 `SKILL.md` 既被 Host 插件注册为技能（给普通 Agent 用），又被 boundary 注入本预设的系统提示；修改它会同时影响两者。
- **不要在 Web 预设编辑器里删 `boundary` 行**：该行同时负载工具掩码、dispatch guard 与手册注入；删除后新建的 NMT Driver 会话会变成“健康但没有任何边界”的预设（只有编辑者主动改才会发生）。
- **guard 按名字判断**：理论上一个把工具注册进 Agent 自身作用域、且名字恰好是 `nmt_*` 的插件可以绕过名字检查；当前没有插件这样做。若未来出现这类插件，需要把 guard 升级为按定义身份判断。
- **安装方式**：DSH 的本地目录安装使用 `link:`，bundle 不会自动安装另一个包；因此必须先装 `dsh-driver` 并保持上面说的相对位置。
- **手册读取时机**：SKILL.md 在预设激活时读取一次；修改 SKILL.md 后需重启/重载 DSH 才会生效——已有会话保留旧 revision，新建会话才读到新正文。
- **PTC 模式**：boundary 用 `presentAs('native')` 防止部署级 `ptc` 模式把 `run_code` 带进本预设；如果未来 DSH 改变 `run_code` 的呈现规则，需要重新核对这条边界。
- **Agent 自身作用域工具**：`restrict()` 无法隐藏宿主插件注册进 Agent 自身作用域的工具（本机 Agent Teams 的 9 个团队工具即属此类）。这些工具可能出现在目录中，但 dispatch guard 保证它们不可执行；persona 也明确要求模型忽略团队工具与身份。要做到目录级不可见，只能停用对应的实验性 bundle。
- **fail-open 防护**：如果 allow 掩码无法安装（工具注册表异常），且空 allow 掩码也装不上，boundary 会让预设挂载失败（roster 里显示 broken 诊断），而不是静默放开全部工具；挂载成功后的更新失败会保留旧掩码并写警告。
