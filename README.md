# Orca 对话审查看板（Review Board for Orca） v0.2.6

在 Orca 里同时跑多个 Agent 对话、编排子任务、Run/工单和 Bot 时，原生的完成状态只有一个绿勾：点进去看一眼未读就没了，或者刚切去别的工作区就忘了哪几个回复、阻塞工单或 Bot 待确认事项还没处理。

**对话审查看板** 是一个纯本地运行的 Orca 原生插件，在右侧栏和底栏为你增加持久化的「待我审查 / 需要你确认」队列，把真正需要你本人拍板或验收的内容干净地收拢到一起。它同时支持本机与已配对的 SSH/远端 Orca 环境、Bot 对话、Run/工单、Bot Needs you 待确认事项、队列巡检与 Doctor 自检。

### 0.2.6 主要变化（紧急 / 待审 / Run 待处理单一数据源，计数与筛选范围一致）

- **统一可见集合单一数据源**：紧急、待审、Run 待处理、进行中与 Run / 工单头部徽章统一从 `buildRunRows` 的可见集合推导；历史、失联、已确认、已清理（dismissed）以及被裁剪/归为历史的旧 blocked/failed 任务不再计入，状态栏、`runSummary` 与队列巡检使用同一规则，不再出现顶部「紧急 20」而列表 0 行的虚高数字。
- **工作区 / 主机筛选范围一致**：顶部徽章、主机与工作区下拉计数、Run / 工单头部徽章都按当前 `hostFilter` / `workspaceFilter` 计算；Run / 工单的主机与工作区筛选与顶部联动，不再各自为政。当前范围没有紧急项时不显示虚高的「紧急 20」；若其他范围仍有紧急项，紧急视图会明确提示「当前范围没有紧急项」与「其他范围还有 N 项紧急」，并提供一键「显示全部范围」。
- **点击徽章显示数与数字一致**：顶部「待审」明确显示总数与分区（待我审查 X + Run / 工单 Y，且总数 == X + Y），点击后展示主区待审卡片与 Run / 工单待处理行；「Run 待处理」展示实际可展示的待处理 Run / 工单行；「紧急」展示主区紧急卡片 + 紧急 Run / 工单行（阻塞 / 失败 / 到期复查），并忽略 Run 区残留的项目 / Agent / 状态子筛选，确保点击后不会变成空列表。
- **保留缓存 shown/total 提示**：缓存裁剪时仍显示「显示 X / 共 Y 个 Run、任务、消息、执行记录」，Run / 工单头部徽章与当前渲染行数、顶部数字保持一致；no-router Run 行与待回复消息计入待审 / Run 待处理，但不计入紧急。

### 0.2.5 主要变化（Bot 去处理就地反馈、Bot 完成自动归档与无 Router Run 行）

- **Bot Needs you「去处理」就地反馈**：点击后立即在卡片按钮下方显示成功 / 提示 / 失败原因（不再只写到面板顶部），请求期间按钮禁用并显示「打开中…」；「详情」展开完整问题、选项与链接保持正常。事项已处理或不存在、缺少对话编号、打开失败等都在卡片内直接提示。
- **本地已打开 / 已定位到与远端 headless 如实提示**：成功聚焦本地 Bot 对话时明确提示「已打开 <bot> 的对话「<标题>」；请在对话中回复确认」；若对话所在工作区已是当前激活工作区（或宿主返回已激活），提示「已定位到 <bot> 的对话「<标题>」；请在对话中回复确认」。远端 paired 环境会只读核实 `orca status --json --environment <env>`（`app.running` / `desktopWindowStatus`）与 `focused` 结果；无法在本机显示窗口时返回「远端环境无本机窗口（headless），无法在本机打开该对话；请在对应 Bot 对话中回复处理」，不再假报「已打开 Bot 对话」。
- **Bot 对话完成自动归为已完成**：Bot 对话（Bot 工作区 / `isBotChat`）正常完成（`rawState=done`、无活跃子任务、非 blocked/waiting）时自动进入已完成，不进入「待我审查」，不计入待审计数、通知与状态栏，也不要求手动点「确认完成」；blocked/waiting 的 Bot 对话仍立即进入待审等待拍板。旧版本已落入待审的 Bot 记录会在下一次 reconcile 自动迁移为已完成；手动重新打开、快捷回复与子任务等待宽限期保持有效，Bot 之间的委派/agent mail 过滤继续生效；普通 chat/terminal 会话三态不变。
- **Run 级 no-router 行可见且口径统一**：`buildRunRows` 为没有绑定 Router、且仍有未完成任务 / 待回复消息 / 活跃 worker 的 Run 生成 `run` 级行（标题为 Run 名称，状态为「无 Router」，支持详情、打开、确认完成、清理与「无 Router」状态筛选，陈旧后归入历史）。修复顶部「待审 1 / Run 待处理 1」但 Run / 工单列表为空、看不到对应项的问题；顶部「待审」明确展示总数与分区（待我审查 + Run / 工单另 N 项），Run 待处理徽章、状态栏、队列巡检与 Run / 工单徽章/行基于同一份可见数据；「紧急」只统计实际可展示的项。

### 0.2.4 主要变化（Run / 工单操作就地反馈、headless 真实提示与缓存统计一致）

- **Run / 工单操作反馈就地展示**：点击「打开」「交给 Router 重新判断」「回复」后，无论成功、失败还是提示，都会在当前行按钮下方及展开的详情中立即显示；顶部 `notice` 仍保留，但不再是唯一反馈，不需要滚动回面板顶部。
- **修复 Run / 工单 busy 状态 key 不一致**：`打开中…` / `重新判断中…` / `发送中…` 等 loading 文案和禁用态现在与 `handleRunAction` 的 `${selection.key}:${kind}` 精确匹配，请求期间按钮禁用并显示进度，避免重复点击。
- **远端 headless / 失联窗口如实提示**：`openRunSelection` 在远端跳转前只读检查 `orca status --json --environment <env>` 的 `app.running` / `desktopWindowStatus`，并核对 `terminal switch` 的 `focus.navigated`、`worktree activate` 的 `hostWindow` 结果；headless 远端或已释放窗口不会再误报「已切换到远端执行者窗口」，而是明确说明「远端环境为 headless，没有可显示在本机的窗口，无法跳转」或「执行窗口已结束/已释放，无法跳转到原窗口；可查看详情或确认完成」。「打开」按钮同时提供对应 tooltip。
- **缓存裁剪优先保留全部待处理项**：`cachePreview` 先跨所有 Run 裁剪并保留 blocked / failed / overdue-pending / pending / 活动任务、未处理/待回复消息及必要的最小 worker/message 上下文，再用剩余预算保留其他 Run 的近期任务与历史；一个包含 500+ 已完成任务的超大 Run 不再挤掉其他 Run 的阻塞/失败/待回复项。
- **统计与可展示数据严格一致**：缓存预览后的 `RunBoardSnapshot.stats` 基于实际保留的数据重新计算；Run / 工单徽章（待处理 / 阻塞 / 失败 / 到期复查 / Run / 已完成 / 活动）与顶部「待审 / 紧急 / Run 待处理」、状态栏、队列巡检均以可展示集合为准；仍有省略时缓存提示明确显示「显示 X / 共 Y 个 Run、任务、消息、执行记录」及省略的工作区。

### 0.2.3 主要变化（Run / 工单徽章筛选、就地清理与确认结果同步）

- **Run / 工单头部徽章可点击筛选**：待处理 / Run / 阻塞 / 失败 / 到期复查 / 已完成 / 活动的统计徽章改为可点击筛选 chip，带选中态与 tooltip；点击已选中徽章或「清除筛选」恢复全部。点击「Run N」会清空状态筛选、展开历史、按 Run 分组并拉取历史；「已完成 N」会开启历史并只显示 completed 工单；「活动 N」只显示 pending / ready / dispatched；点击内部徽章时自动把顶部 quickView 恢复为全部视图，避免与紧急 / Run 待处理筛选冲突。
- **Run / 工单标题行新增「清理」按钮**：与顶部「清理」复用同一 `runs.clean` 逻辑和 busy 状态（清理中显示「清理中…」），就在「显示历史 / 刷新」旁边，可一键清理历史与失联 Run/工单并给出「已清理 N 项 / 没有可清理的项」反馈；不影响进行中、宽限期内任务、Bot Needs you 与会话。
- **修复 Run / 工单行「确认完成」无效果**：Run / 工单列表（`runs.list`）现在同步持久化 `runStore` 的 manualConfirmed / dismissedAt 状态，确认阻塞工单或回复消息后，对应任务/消息行会立即从待处理、待审、紧急、状态栏与队列巡检计数中移除（开启历史时作为「已确认」进入历史），刷新或重启后不复活；进行中任务不受影响，重新打开（reopen）后状态一致。
- **失联归档、清理与徽章筛选同步尊重本地状态**：已清理的历史项不会继续占据 Run / 工单筛选结果与计数，徽章统计与列表实际内容保持一致。

### 0.2.2 主要变化（失联工单归档、一键清理与徽章跳转）

- **失联/陈旧 blocked/failed 工单自动归档**：当 Run 没有 live worker，且工单执行窗口已结束（worker outcome 为 stopped/failed，或 liveness 为 exited/released），并且任务最后活动（任务更新 / worker 释放 / Run 更新）超过 60 分钟宽限期时，自动归入历史并从主视图「待审 / 紧急 / Run 待处理」、状态栏和队列巡检中移除；Run / 工单历史区会标注「已失联」与「执行窗口已结束」。宽限期内、仍有 live worker 的 blocked/failed、正常 pending 到期复查仍按原逻辑进入待审/紧急/通知。
- **一键「清理」**：主头部新增「清理」按钮，一键持久化归档已完成/已取消/超过历史阈值及失联工单（`review-runs-v1` 标记 `done + dismissedAt`），提示「已清理 N 项」或「没有可清理的项」；不会清理进行中、宽限期内 blocked/failed、Bot Needs you 与会话卡片，已清理项在底层状态未变化前不会重新冒出来。
- **跳转失败提示优化**：执行窗口已释放或远端为 headless 环境时，点击「打开」会明确提示「执行窗口已结束/已释放，无法跳转到原窗口；可查看详情或在 Run / 工单中确认完成」；若 worktree 仍存在会尝试激活。
- **顶部徽章可点击跳转**：待审 / 紧急 / Run 待处理 / 进行中四个徽章改为可点击筛选 chip，带选中态与 tooltip；点击紧急或 Run 待处理会自动展开 Run / 工单并按紧急范围（阻塞/失败/到期复查，排除历史）或待处理范围筛选，点击「显示全部」或再次点击当前徽章恢复默认视图。

### 0.2.1 主要变化（性能与主视图对齐 Bot）

- **主视图与 Bot 对齐**：顶部「待我审查」优先醒目展示 Bot `Needs you` 待确认项（问题、选项/推荐、去处理），其后是会话/Bot 对话的待我审查；Run/工单卡片不再混入主待审列表。
- **Run / 工单收进次级折叠区**：Run/工单状态统计、详情、历史、消息、搜索/筛选/分组与缓存仍保留，但收进独立的可折叠区域；默认只显示当前活跃或近期需要处理的项，多天前的旧 blocked/failed/completed/cancelled 默认折叠隐藏，不计入主视图「待审/紧急」与状态栏计数。可在 Run 区域点「显示历史」或开启设置的「显示已完成」按需展开。
- **队列巡检与 Doctor 收进折叠区**：功能与通知去重保留，UI 收进 Run 区域内的「队列巡检与 Doctor」折叠面板。
- **后台同步更轻、更稳**：会话刷新错峰轮转远端（默认一次只刷新一台到期远端），远端缓存 TTL 60 秒、stale-on-slow；总刷新预算放宽到 20 秒、单主机 15 秒，每条 CLI 调用按剩余预算收紧，并用共享并发闸门限制会话/Bot/Run 读取同时打满 CLI。
- **Run/工单按需采集**：只对活跃/近期 Run 拉取 `task-list` / `worker-list`，未变化的近期 Run 与主机元数据（工作区/项目/Agent/终端）复用缓存，`inbox` 限制为最近 100 条；历史 Run 详情仅在开启历史或展开详情时加载。
- **Bot Needs you 按 Bot 缓存**：Bot 列表与每个 Bot 的待确认项分别缓存（默认 60 秒），只刷新新增或过期 Bot，单个 Bot 失败保留旧内容并只告警。
- **慢主机不再立刻报「同步失败」**：已有缓存的远端在刷新预算内未返回时继续展示缓存并标记为「使用缓存/同步中」；仅在真正失败或缓存长期过期后才显示同步失败告警。后台实测 4 台已配对远端（cndev / cndev-rengar / homelab / homelab-studio）单次刷新不会出现 5 秒超时告警。

## 核心能力

### 1. 对话三态：进行中 / 待我审查 / 已完成

- **进行中**：正在运行，或正在等待下游子任务收尾的对话与 Bot 对话；Run/工单执行进度在独立次级区域展示。
- **待我审查**：优先展示 Bot 提示给 owner 的 `Needs you` 待确认事项，其次是助手回复完成、遇到权限/决策阻塞（标红置顶「需你拍板」）的普通会话。当前活跃/近期 Run 工单阻塞、失败、到期复查与待回复消息计入待办/紧急并在独立 Run 区域展示，不混入主待审列表。顶部「待审」按当前主机/工作区范围明确拆分为「待我审查 X + Run / 工单 Y」，且总数 == X + Y。
  - Bot 对话在助手正常回复完成（非 blocked/waiting、无活跃子任务）后自动归为已完成，不需要再手动确认；blocked/waiting 的 Bot 对话仍进入待我审查等待人拍板。
- **已完成**：手动点「确认完成」后归档，默认完全隐藏，保持右侧栏零噪音（可在插件设置中随时打开查看或移回待审）。
- 无论点开看多少次、展开详情或打开工作区，只要没回复也没手动确认完成，卡片不会消失。
- 首次启用时历史已完成内容静默归档，避免旧对话/已处理工单刷屏；新回复或新问题仍会自动进入待审。

### 2. Run / 工单模型

通过 Orca CLI 只读读取本机与已配对远端环境（`--environment`）的编排数据。后台按主机轮转、增量刷新，只对活跃/近期 Run 拉取任务与执行者详情；历史 Run 详情在展开时按需加载：

`orca orchestration run-list --limit ... --full`、`task-list --run <id> --full`、`worker-list --run <id> --full`、`worker-show`、`worker-read`、`inbox --full`，以及 `worktree list` / `project list` / `agent installed`。

- 工单状态：`blocked`（提取 `blockedQuestion`，兼容 `问题：` 规则）、`ready`、`pending`（解析 `复查：YYYY-MM-DD` 并高亮过期）、`failed`、`dispatched`、`cancelled`、`completed`。
- 未完成依赖直接展示；已完成工单按 Run / 项目 / 工作区 / Agent 分组统计。
- Run / 工单收进独立可折叠次级区域：默认只展示当前活跃或近期需要处理的 Run/工单，旧 blocked/failed/completed/cancelled 默认折叠隐藏且不计入主视图待审/紧急与状态栏计数；支持「显示历史」或开启设置的「显示已完成」按需展开。区域标题行的待处理 / Run / 阻塞 / 失败 / 到期复查 / 已完成 / 活动徽章与当前范围、列表实际行数一致，均可点击筛选（再次点击或「清除筛选」恢复全部）；右侧提供与主头部一致的「清理」按钮，并在确认完成 / 回复消息 / 清理后即时同步列表与计数。
- 主机 / 工作区筛选作用于整张看板：顶部徽章、主机/工作区下拉计数、状态栏、`runSummary`、队列巡检、Run / 工单头部徽章与列表都使用同一可见集合（排除历史、失联、已确认、已清理），不会因 Run 区自身筛选不同步而显示空列表或把其他范围的数量算到当前范围。
- 活跃/近期 Run 工单阻塞、失败、到期复查与待回复消息仍会计入待办/紧急、队列巡检与桌面通知，支持手动确认完成、移回待审、回复待处理消息；消息可处理判定综合 `read`、回复关系（线程/方向/时间）、任务与 Run 终态、本地确认状态，不只看 `thread_id`。
- 没有绑定 Router 但仍有未完成任务、待回复消息或活跃 worker 的 Run 会生成可见的 Run 级「无 Router」行，支持详情、打开、确认完成、清理与状态筛选，并同步计入待处理/巡检/历史折叠；不会只出现在计数里却在列表中找不到。
- 详情面板可看：完整 spec / result、执行者最近会话输出与 `worker-read` 历史分页、Router/Executor 往来消息（已读/未读、已送达/待送达、已回复/待回复与正文）。
- 动作：打开工作区/执行者会话、查看详情、交给 Router 重新判断（固定 `orca orchestration send` question，发送前校验 `coordinator_handle`）；不会自动发送任何测试消息。
- 操作结果在对应 Run / 工单行和展开详情内就地反馈（成功 / 失败 / warning），打开、重新判断、回复期间对应按钮禁用并显示进行中文案；远端 headless 或执行窗口已结束后诚实提示原因，不误报已切换。
- 缓存裁剪会优先保留全部待处理 / 执行中任务、待回复消息与最小上下文；徽章、统计与 `cache` 提示均基于实际预览数据，仍省略时会显示「显示 X / 共 Y」。
- 单主机读取失败只显示告警，其余主机、本机看板继续工作。

### 3. Bot Needs you 待确认事项

- 通过 `orca bot list --json` 发现本机与远端 Bot（远端 Bot 以 `server.on` 归属配对环境）。
- 逐 Bot 调用 `orca bot item list --bot <name> --status needs_you --json`，远端自动追加 `--environment <env>`；单个 Bot 失败只告警，不影响其他 Bot。
- Bot 列表与每个 Bot 的待确认项按 Bot/主机分别缓存（默认 60 秒），后台只刷新新增或过期 Bot，不再每次全量探测。
- 只展示 `status === needs_you`（兼容 `needs-you`）且带 `question` 的 item：显示 Bot 名、item 标题、问题摘要/全文、选项（标出推荐项）、归属主机与时间。
- 在「待我审查 / Needs you」区域置顶展示并计入待审计数与状态栏，支持按主机筛选。
- 点击「去处理」调用 `orca bot chats open --chat=<chat.id> --bot=<name> --focus`（远端带 `--environment`）打开并聚焦对应 Bot 对话（兼容 Home Chat 与普通对话），结果就地显示在卡片按钮下方：请求中按钮禁用并显示「打开中…」，成功时区分「已打开」与「已定位到」，远端 headless / 缺少 chatId / 事项已处理或不存在 / 聚焦失败均给出明确内联提示，不假报成功。
- 在 Bot 对话中回答/处理后，下一次刷新自动消失，不保留历史噪音，也不重复展示同一 item。
- 新出现 Needs you 时可复用「进入待审查时桌面提醒」发送通知，并按 `item + question.eventId` 去重。

### 4. 队列巡检与桌面通知

- 定时/手动巡检 blocked、待回复消息（unanswered）、到期 pending（overdue pending）、failed、无 Router 的 Run。
- 记录最近扫描时间、结果与摘要；面板提供「立即扫描」按钮。
- 巡检与 Doctor 控件收进 Run 区域内的「队列巡检与 Doctor」折叠面板，主视图保持简洁。
- 桌面通知按分类与 item 指纹去重：同样的问题不会重复提醒；首次扫描静默建立基线，之后只对新增问题提醒。
- 设置项支持巡检间隔：`off` / `15m` / `30m` / `1h` / `6h`；底栏显示待办/紧急计数与详细提示。

### 5. Doctor 自检

- 检查 Orca CLI / Runtime 版本、manifest `engines` 兼容性、bundle/skills 完整性（插件带 bundle 时）、存储 schema、host API 可用性。
- 面板展示「控制面正常 / 控制面异常」与详情，提供「运行诊断」按钮。

### 6. 搜索、筛选、分组与缓存预览

- 搜索任务标题、spec、result、消息正文、Run 名称/目标、Agent、工作区、项目等。
- 按主机 / 工作区 / 项目 / Agent / 状态筛选，按 Run / 项目 / 工作区 / Agent 分组。
- 大数据量时自动裁剪缓存（workspace 与插件存储双持久化），优先保留当前范围与展开项，并提示省略的 Run / 任务 / 消息 / 执行记录 / 工作区数量，避免超过存储上限与卡顿。

### 7. SSH / 远端与 Bot 对话能力保持

- 自动发现本机与已配对远端环境（`orca host list` / `orca environment list`），卡片标明主机/环境并支持按主机筛选。
- 同一会话 ID 在不同主机间保持独立记录；某台主机离线或 SSH 隧道未连接时只告警不阻塞。
- Bot 的主聊天与任务对话继续纳入审查队列；`orca bot chats` 的隐藏/已关闭对话与 Bot 之间 delegated/agent mail 往返仍会被正确识别。
- Bot 对话正常完成自动归为已完成（不刷待审、不重复提醒），blocked/waiting 仍进入待审；普通会话保持原有三态。

## 安装方式

要求 Orca 版本 `>= 1.4.248`。不需要 `npx` 或手动编译，Orca 原生内置插件安装与即时编译：

### 方式一：直接让 Agent 安装

在 Orca 对话框中发送：

> 帮我安装并启用 Orca 插件 `rengaryang/orca-review-board`

确认插件申请的本地权限后即可自动安装启用。

### 方式二：终端命令

```bash
orca plugin install rengaryang/orca-review-board
```

首次安装因包含后台状态同步进程，需要按提示执行带 `--approve <指纹>` 的命令确认。升级：

```bash
orca plugin update rengaryang.review-board
```

### 方式三：图形界面

打开 **Settings -> Plugins -> Install from GitHub**，输入 `rengaryang/orca-review-board`。

## 权限与隐私说明

本插件 **100% 本地运行，不发起任何外部网络请求，不调用第三方接口，不上传任何对话、工单或消息内容**。清单仅申请 6 项必要本地能力：

- `storage:own`：持久化审查状态、Run 缓存、巡检/诊断与通知去重状态。
- `settings:own`：读写插件设置。
- `agent:read`：监听助手状态变化事件。
- `workspace:read` / `workspace:write`：读取工作区并在点击「去查看 / 打开」时切到对应工作区。
- `notifications:show`：可选弹出系统桌面通知。

所有 Orca CLI 读取均走只读白名单；只有用户显式点击的操作才会写：交给 Router 重新判断（question 到 Run 邮箱）与回复 Run 消息。插件不会创建/停止/释放执行者，也不会向 Bot 的真实对话自动发送测试消息。

## 插件设置项

- **默认工作区范围**：全部工作区，或跟随当前工作区。
- **显示「已完成」模块**：默认关闭；开启后同时展示历史 Run/工单记录与底部已完成对话模块。
- **显示助手最后回复摘要**：默认开启。
- **包含已配对的远端环境**：默认开启。
- **包含 Bot 对话**：默认开启；同时控制 Bot Needs you 待确认事项的读取。
- **进入待审查时桌面提醒**：默认关闭；开启后也用于新的 Bot Needs you 提醒（按 item + eventId 去重）。
- **Run / 队列巡检间隔**：`off` / `15m` / `30m` / `1h`（默认）/ `6h`。
- **阻塞与待回复提醒**：默认开启。
- **到期与无 Router 提醒**：默认开启。
- **失败任务提醒**：默认开启。
- **首次启用时将历史静默对话归为已完成**：默认开启。
- **忽略的工作区名称**：逗号分隔。

---

## Quick Install (English)

**Review Board for Orca** adds a persistent **Needs Review / Needs You** queue in Orca's right sidebar and status bar across local and paired SSH/remote Orca environments. The main queue is aligned with Bot: Bot `needs_you` items come first, followed by session/Bot conversation reviews and active work. Run/ticket details live in a collapsible secondary area; old history, lost items, confirmed items and cleaned items are hidden and excluded from every count by default, and all top badges, dropdown counts, Run header badges, status bar, scan and `runSummary` are derived from the same visible row set scoped to the current host/workspace filter. Background refresh rotates paired hosts with 60s caches, stale-on-slow behavior, per-call budget clamping and a shared CLI concurrency gate, while Run collection only details active/recent runs and caches Bot Needs you per bot. Queue scanning with deduped notifications, Doctor self-check, history/messages, and searchable/grouped cache previews remain available.

No `npx` or build step required (Orca `>= 1.4.248`). Either ask any agent inside Orca:

> Install and enable Orca plugin `rengaryang/orca-review-board`

Or install directly via the Orca CLI:

```bash
orca plugin install rengaryang/orca-review-board
```

Approve the listed local permissions, then press `Cmd+Option+R` (or click the status bar badge) to toggle the board.

## 开发与本地测试

```bash
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

TypeScript 检查（需要 `.orca/types`，可先运行 `orca plugin types .`）：

```bash
npx -y -p typescript@5.6.3 tsc --noEmit -p tsconfig.json
```

## License

[MIT](./LICENSE)
