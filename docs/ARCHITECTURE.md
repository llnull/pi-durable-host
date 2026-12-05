# 架构（ARCHITECTURE）

面向贡献者/维护者的实现说明。使用方法见 [README](../README.md)。

## 设计原则

- **复用而非重造**：模型配置完全复用 pi CLI；fork/压缩/steer 语义全部走 pi-durable 库 API，host 只做注册与展示
- **不编造数据**：费率未知就不显示金额；重试/压缩状态如实呈现
- **账本与 context 分离**：审计用自定义 entry（`host.config`），只进 transcript 不进模型 context
- **可恢复优先**：一切状态入 SQLite，重启靠 resume 而非约定 UI 状态

## 目录结构与各文件职责

源码：

| 路径 | 职责 |
|---|---|
| `host.js` | CLI 入口（ask/history/context/wait/status/tasks/sessions/approve/backup/timing/restart/serve/config） |
| `lib/server.js` | 常驻 daemon：HTTP + SSE 增量推送 + REST API |
| `lib/ui.html` | Web UI（单文件，无构建步骤；单 script 块） |
| `tools/obsidian-plugin/` | Obsidian 插件（薄客户端，零构建单文件 CommonJS）+ 安装 / 开发回路脚本（`install.mjs` / `dev.mjs`） |
| `lib/models.js` | 模型层（复用 `~/.pi/agent` 配置；PI_DURABLE_PROVIDER → settings → models.json → auth.json 选型） |
| `lib/extensions.js` | 自建扩展：host-project-context（AGENTS.md 注入）/ host-guard（审批闸门 + 计时 wrap）/ host-vault-guard（Obsidian 保管库的 `.obsidian/` 保护）/ host-screen（工具结果护栏）/ host-team（subagent 工具） |
| `lib/sessions.js` | 命名会话 ↔ conversation 映射 |
| `lib/approvals.js` | 批准/待批清单（guard / CLI / daemon / UI 共用；tmp-file + rename 原子写） |
| `lib/reports.js` | 系统事件（pi-durable onReport）：内存环 + judge-log 留痕 + SSE 广播 |
| `lib/agent-policy.js` | 会话运行策略的校验与规整（思考档位按模型 thinkingLevelMap / 轮数上限 / 压缩策略） |
| `lib/images.js` | 用户图片入会话前的整理（pi-durable 1.6 images/fit：按模型限制缩放 / 转码，坏图剔除） |
| `lib/judge.js` | judge 子系统（issue #70）：三原语 noul/choice/score + provider 抽象（heuristic 内置 / system-one HTTP）+ 降级 + 审计 |
| `lib/backup.js` | VACUUM INTO 快照 |
| `lib/lock.js` | 单写者锁（PID 存活检查，崩溃遗留锁自动接管） |
| `lib/daemon.js` | serve.json 发现 + CLI→daemon HTTP 转发 |
| `lib/format.js` | CLI 输出格式化（本地直连与 daemon 转发输出一致） |
| `test/` | node:test 单测（guard 纯函数等；零新依赖） |
| `scripts/dev-daemon.mjs` | 隔离的开发 daemon（独立数据目录 + 端口；数据来自线上在线备份；日志 fd 直接作子进程 stdio） |
| `scripts/ui-smoke.mjs` | 真实 headless chromium（CDP）界面冒烟：页面异常 / 控制台错误 / 关键控件断言，可截图与执行 JS |
| `lib/cors.js` | 跨域放行白名单（Obsidian 插件的 `app://obsidian.md`；只回显来源、不开 `*`） |

运行时数据（`data/`，不入库）：

| 路径 | 说明 |
|---|---|
| `session.sqlite` | pi-durable 持久化存储（WAL） |
| `host.lock` | 单写者锁（记录 PID） |
| `serve.json` | daemon 运行信息（pid/port/host），CLI 据此转发 |
| `sessions.json` | 会话名 ↔ conversation 映射 |
| `approvals*.json` | 批准清单 / 待批清单（`-pending` 为 guard 拦截记录） |
| `tool-timing.log` / `serve.log` | 日志（1MB 轮转保 `.1`） |
| `backups/` | 备份快照（默认保留 20 份） |
| `restart.marker` | /api/restart 15s 防抖窗口标记 |
| `workspace/` | agent 工具的默认 cwd |

## 关键机制

### 单写者与转发

pi-durable 存储无跨进程锁。`lib/lock.js` 用 `data/host.lock`（记录 PID）实现互斥：持有者存活时其他进程拒绝启动，
已死时自动接管。serve 是推荐的长持有者；`lib/daemon.js` 读 `data/serve.json` 发现 daemon，
CLI 命令（ask/history/context/wait/status/tasks/sessions/approve/backup/config/restart）检测到 daemon 即转发 HTTP，
避免第二个存储连接。

### 运行中工具的时长：视图里没有任何时间戳（工具槽只有 name / status / output / details），准确起点在任务记录的 `startedAt`。
daemon 在槽首次出现时先记 now 兜底，再限时（3s）从 `harness.getTask()` 取 `startedAt`，随 `view` / `live` 帧
（`toolStarted: { now, slots }`）和 `/api/state` 下发。静默执行的工具期间服务端不出任何帧，走秒在浏览器
（1s 定时器只改写时长 span，不重渲染；钟差 skew = 服务端时钟 − 本地时钟）。「多久没出新输出」由页面自己记输出
最近一次变长的时间（页面加载时已有输出的只能从加载起算，显示 ≥）。

跨域（lib/cors.js）：Web UI 与 daemon 同源，不需要 CORS；Obsidian 插件所在渲染进程的来源是 `app://obsidian.md`——它的
`requestUrl` 走主进程不受 CORS 限制，但 SSE 的 `EventSource` 与 `fetch` 是普通跨域语义，所以 daemon 对白名单来源回
`Access-Control-Allow-Origin: <origin>`（预检 204），在请求入口用 `setHeader` 一次下发、对 json / SSE / 文件所有响应路径生效。
只回显来源、不开 `*`；鉴权仍是 `x-token` / `?token=`，不涉及 credentials。

### SSE 增量协议（issue #27，PR #30）

`diffFrames(oldView, newView)` 把一次 view 变化拆成多帧：`live`（仅 pi.live doc，流式主体，可丢弃）、
`entries`（仅新增 entry）、`docs`（其余 doc 变化）、结构变化（reset/compaction/head）回退全量 `view`。
慢消费者背压：live 帧单 client 缓冲 >256KB 丢弃，其余帧必达。`GET /api/state?light=1` 只回元数据（1.2KB 级）。
>4KB 的响应按 `Accept-Encoding: gzip` 即时压缩。

### 会话视图流：插件与 Web UI 并行隔离（issue #185）

Obsidian 插件与 Web UI 是两个并行的界面，只共享 daemon 本身（同一份持久化、模型配置、审批闸门），互不牵连：插件固定用
自己的会话（保管库 ↔ 会话），**不读也不改 daemon 的「当前会话」**；Web UI 怎么切，插件不受影响；插件怎么提问、绑定，
Web UI 也不跳。两边不互设跳转入口。

daemon 里「对一个会话的观察」抽象成**流**：watch + transcript 补页 + diff 基线 + 这条流自己的 SSE 客户端 + run 完成
检测 / 压缩闸门状态。处理器只有一份（`attachFeed` / `handleViewValue`），主流与旁路流共用：

- **主流**（`mainFeed`）：跟随当前会话，Web UI 的客户端都在这里；另驱动 `/api/state` 快照、看门狗、启动一致性检查。
  它的状态就是原来的模块级变量（`watch` / `lastView` / `lastLiveRun` / `preCompactSnapshot` / `clients`），经
  getter/setter 适配成与旁路流同形——所以 run 体检、压缩闸门落在流的处理器里，任何被观察的会话都有，不只是当前会话。
- **旁路流**（`sideFeeds`）：`GET /api/events?session=X` 且 X 不是当前会话时为它建一条。不变量：**同一会话任一时刻只有
  一条流**——X 成为当前会话时旁路流并入主流（客户端改挂主流，随主流的 `session` / `view` 帧继续），当前会话切走时
  订阅了别的会话的客户端（`res.piSession`）迁到（新建的）旁路流并重发握手。看门狗对旁路流同样做哑火重建 + 补漏体检；
  最后一个客户端断开后延时 30s 回收（插件重连很常见）；watch 结束（会话被删等）给客户端发 `stream` 帧（`ended`）并结束
  响应，`EventSource` 自动重连。`/api/status` 的 `streams` 列出主流客户端数与各旁路流的客户端数。
- 按会话参数的接口：`GET /api/state?session=X`（一次性挂-读-停，`readView`）、`POST /api/config { session }`、
  `/api/abort` / `/api/compact` / `/api/reset { session }`、`GET /api/judge/checkups?session=`；体检记录按会话归属，
  `judge` 帧只发给该会话的流。Web UI 的体检面板只装当前会话的记录、切会话时整份重装——插件的会话产生的体检不会混进
  Web UI 的健康统计。

### Obsidian 插件（tools/obsidian-plugin，issue #174–#180）

薄客户端：不含 agent 逻辑、不碰数据库、不复制模型配置，只负责提问、看过程、审批。与 Web UI **并行隔离**——固定使用本保管库
的会话，不读也不改 daemon 的「当前会话」，两边不互设跳转入口（见上文「会话视图流」）。

- **状态归插件、视图只负责画**（`PiDurableHostPlugin` 持有 `view` / `clock` / `outputSeen` / `judges` / `approvals` / `stream`，
  `PiView` 只渲染）：通知要在面板没开时也能触发。流按会话订阅（`GET /api/events?session=X`）；被拒绝（非 200 / 来源未放行，
  EventSource `CLOSED`、浏览器不会重试）立即退回每 5s 轮询 `/api/state?session=`，连不上两次也退回，握过手后被拒则 5s 后重建；
  退路不是单行道：轮询期间每 60s 重试一次 SSE（daemon 升级 / 来源放行后自动回到流式）；
  轮询模式下发送成功即记为忙（比轮询间隔短的 run 也要有完成通知）。待批清单没有帧，按 5s（忙 / 有待批）/ 15s（空闲）轮询。
  通知按钮走正式 API `new Notice(DocumentFragment)`（`addButton` / `messageEl` 是 Unofficial）
- **帧协议与 Web UI 同源**：`applyFrame` / `groupRuns` / `toolCardModel` / `toolCardHtml` / `elapsedParts` 与 `lib/ui.html` 的
  `applyEvent` / `groupRuns` / `toolCardHtml` / `elapsedParts` 逐条对应，不另造协议；工具走秒的起点来自帧里的 `toolStarted`
  （skew + slots），走秒在本地。已完成轮次按签名复用 DOM，流式期间只重绘末轮
- **审批按会话归属**：待批条目 `taskId` → 任务图节点 `conversationId` → 会话 `conversationId`（`sessionApprovals`），别的会话的
  待批不显示、不计入状态栏；「批准并继续」= `POST /api/approve`（唤醒挂起的调用，`woke: delivered`），「拒绝」= `/api/approvals/dismiss`
- **上下文传路径不传全文**：「就当前笔记提问」只发相对路径 + 问题（agent 自己 `read`），「处理选区」才发选区文本
- **归档回看**（issue #199）：边界 = 视图里最新一道分隔线的 `head`（与 `lib/format.js` 的 activeEntries 同源；分隔线条目本身
  可能在视图中部、落在尾部窗口之外，所以入口固定置顶一行），归档区置顶；`/api/entries?before=` 按会话分页，会话 / 边界变了归档作废（`archiveValid`）；
  清空前记录滚动位置与高度，补内容后把阅读位置顶回去
- **一键启动 daemon**（issue #204）：`startPlan` 把「仓库路径 + 启动命令」变成登录 shell 命令（子 shell 里跑、输出重定向到数据目录的
  `plugin-start.log`（命令里带 `PI_DURABLE_DATA_DIR=…` 就用它，否则 `<仓库>/data`），不能持管道——销毁管道会让 daemon 之后写 stderr 时 EPIPE 崩溃；不能用 `exec`——其后不能带环境变量前缀），
  detached + unref；轮询到可达为止，早退就读日志尾巴报错；`PI_DURABLE_HOSTED_BY` 下拒绝
- **编辑的 diff 与回滚**（issue #203）：pi 的 `edit` 结果自带 `details.diff`，卡片直接渲染（`diffRows` / `diffHtml`）；`editTarget` 给出
  可回滚目标（path + 结果时间戳）；回滚 = 只读访问「文件恢复」的 IndexedDB（`<appId>-backup` / `backups` / `{ path, ts, data }`，运行时探测），
  `pickSnapshot` 取编辑前最近的一份，确认后 `vault.modify`。不用 git：git 只能回到上一次提交，不是「编辑前」
- **`/` 命令面板**（issue #201）：当前行是 `/xxx`（无空格）时弹候选；host 命令（全部按会话参数走）+ `GET /api/commands`（pi prompts，
  同名去重）；发送时 `resolveCommand`：host 命令就地执行、自定义命令按 `substituteArgs`（与 Web UI 逐字相同）展开后发送、未知不发送
- **对话区渲染**：整区指纹（会话 / 条目数 / 最新 id / 流式指纹 / 归档状态 / 窗口大小…）没变就不动 DOM；变了就原地 reconcilation——同一节点
  同一位置不动、只替换变化的（流式期间每秒多帧、空闲每 5–15s 轮询，以前每帧 empty() 重建会把选区弄没）。Obsidian 全局
  user-select: none，面板的对话 / 待批 / 说明要自己开 text
- **回答里的链接**（issue #200）：对话区上委托点击；`classifyLink` 识别 Obsidian 渲染出的 `a.internal-link`（data-href，可含 #子路径）/
  `a.external-link` / 裸 http(s)；内链走 `workspace.openLinkText`（Cmd/Ctrl+点击新标签页），外链走系统浏览器
- **模型 / 思考档位在设置里切换**（issue #196）：目录 `GET /api/models`（providers[].models，每项带 thinkingLevels），当前值取会话视图的
  `pi.agent`；`POST /api/config { session, model, thinkingLevel }` 一次请求、服务端按新模型校验档位；换模型时档位不被支持就切到最高档
  （`thinkingAfterModelChange`，纯函数）
- **零构建、单文件 CommonJS**：纯逻辑经 `__internals` 导出供 `node --test`；`require("obsidian")` 失败时只导出纯逻辑。token 存
  localStorage（`data.json` 在保管库里，可能被同步）
- **开发回路**：`install.mjs`（不需要 CDP）、`dev.mjs`（经 CDP 热加载 + 在真实 Obsidian 里跑断言：`check` 覆盖加载 / 状态栏 /
  命令 / 面板 / 绑定不改当前会话 / 工具往返 / 审批 / 上下文命令）；验证记录见 `docs/OBSIDIAN-PLUGIN-VERIFY.md`

### 工具卡片 diff 与回答里的链接（issue #210）

`edit` 结果自带 `details.diff`：`diffRows` / `diffHtml` 着色渲染（与插件逐字同义）。`inlineMd` 先把 `[[Name]]` / `[[Name#标题|别名]]`（无扩展名按 .md）和
相对路径 `[文字](path.md)` 换成 `/files/…` 链接并用占位符保护，再走原有的 `linkifyFiles` / 外链规则，最后还原——避免二次包裹。

### UI 增量渲染（PR #31）

`runEls` 按 run 首条 entry id 缓存 DOM，`sig`（轮次号/条目数/展开态等指纹）变化才重建该 run；
`expanded`（localStorage）记录展开的 run；流式期间 rAF 合帧。历史 run 不重解析 markdown。

### 重启与三保险（issue #25 / #28）

热重启 = 派生 detached 后继（`serve --takeover`，最长等锁 60s）→ 优雅关闭 → 后继 `resume()`。
已知坑：daemon 停止时运行中的工具调用被 `killProcessTree` 按进程组 SIGKILL（nohup 只免 SIGHUP 不换进程组；
macOS 无 setsid），从工具里 nohup 的后台脚本会被一起杀——跨 daemon 存活的工作需独立会话 detached spawn，
或走 `/api/restart`（后继由 daemon 自身派生，不在工具进程树里）。
三保险：① 工具子进程携带 `PI_DURABLE_HOSTED_BY`/`PI_DURABLE_CONV` 标记，hosted 环境内 CLI `restart` 一律拒绝
（重放会再杀后继 daemon 形成循环）、`ask` 默认拒绝（followUp 环等死锁），仅 `--session` 旁路会话放行；
② `/api/restart` 15s 防抖窗口（`restart.marker`，跨世代生效、过期自愈）。

### Session 失败自灭与 pi.live 新信号（pi-durable 1.2.0）

任何 Storage 错误永久关闭 Session（此后一切调用/等待 reject `SessionFailed`，不重试；`StorageRejected` 已移除）。
daemon 在 SIGINT/SIGTERM 处理器旁注册 `harness.closed` 观察（Harness extends Session）：`reason === "failed"` 即
记日志、清 `serve.json`、非零码退出。不能走 stop()：它会 exit(0)，且 zombie 态下看门狗的 `catch {}`
会把 viewState 的持续 reject 吞掉，SSE 哑火但进程活着。优雅停止路径 resolve `{ reason: "closed" }` 不进此分支。
同批接入的 live 信号：`pi.live.compactionFailure`（压缩失败保留到下次成功出摘要，UI 实时区渲染，
此前这个失败无声）、`pi.live.nestedTools`（codemode 嵌套调用的运行态与 summary）。SSE 的 live 帧本就
携带整个 pi.live doc，新字段零协议改动自动到达。bash 非零退出从 throw 改为携带 exit_code 的错误结果
（guard 计时 wrap 的 finally 不受影响，screen 对 isError 结果本就跳过）。

### 特性开关（featureOn，issue #132）

`features.images`（默认开）/ `features.codemode`（默认关）：env（`PI_DURABLE_IMAGES` / `PI_DURABLE_CODEMODE`）
优先于 host.json features 段。两者都动态 import：Photon wasm 与 quickjs wasm 只在启用时加载。
images 初始化失败降级为原样透传（图片仍按模型限制返回），codemode 启用失败仅告警不阻塞启动——
与 judge 降级同一条原则：新特性永远不成为可用性单点。

### 审批闸门（host-guard，pi-durable 1.6 signals）

`guard.mode = "block"` 下，危险命令不再被直接拦截成错误结果，而是 `beforeTool` 钩子返回 `{ sleep: { signals, until } }`：
调用挂起（不占调用、跨重启存活），等人工决定。机制：

- 信号 `ApprovalDecision = defineSignal({ name: "host-guard.approval", schema: { allow, by?, note? } })`；
  key = 命令原文的 sha256 摘要（一条命令一个问题）；截止时间经 `api.memo` 记在任务上（一个问题一个 deadline，唤醒不滚动）。
- 每次唤醒（信号送达 / 重开 Harness / 注册表变化）钩子**从头重跑**：命令已在批准清单 → 顶部判放行；否则读信号：
  同意 → 放行；拒绝 / 超时 → `{ block }` 并说明；没有决定（外部唤醒）→ 再次挂起。钩子的副作用因此必须幂等
  （`addPending` 重复登记保留首次拦截时间）。
- 待批条目 `data/approvals-pending.json` 携带 `taskId` / `key`：daemon 的 `/api/approve`、`/api/approvals/dismiss` 用
  `harness.signal()` 投递决定；无 daemon 的前台 `ask` 由 `watchLocalApprovals` 轮询批准清单代投。
  待批条目由**批准方**清——命令进清单后钩子在顶部就返回，走不到它自己的清理分支。
- `GET /api/approvals` 用任务图缓存给每条待批标状态：`waiting`（调用仍挂起）/ `ended`（被中止、超时或已处理）/
  `legacy`（升级前拦截留下的条目）。UI 据此决定按钮文案（批准并继续 / 加入批准清单）。
- 优雅停止的例外：原策略先中止当前 run 再关存储（防死循环命令卡住关停，issue #147）；但没有调用真正在执行
  （仅挂起 / 仅生成中）时不中止——否则等了半天审批的命令会在热重启时被判死。

### 保管库保护（host-vault-guard）

会话 cwd 是 Obsidian 保管库（`isVaultRoot`：根下有 `.obsidian/`）时介入：`write` / `edit` 的目标经 `realish`（跟随符号链接；
目标尚不存在时逐级向上取最近存在的祖先再拼回尾部）解析后落在 `.obsidian/` 下即拦截；`bash` 用「写类动词 + .obsidian 路径段」
的启发式（`cat` / `ls` 等读操作放行）。cwd 取自 `runtime.agent(context)`（钩子里拿会话 agent 的既定途径）；`runtime.agent()` 抛错时
钩子抛错 = 调用被拦截（失败即关闭，与审批闸门同理）。不是保管库的目录零介入。启发式不可能穷尽——边界是审批闸门 + 保管库
`AGENTS.md` 的约定（由 host-project-context 自动注入）。

### 系统事件（onReport）

`HarnessOptions.onReport` 收到的是"不影响调用方成功的失败"：抛错的钩子/监听器、故障的任务（`task_faulted）、被重启上限
终止的任务（`task_interrupted`，带 `restarts`）、迁移失败、过时的任务，以及最终让 Session 失败的存储错误。`lib/reports.js`
把它们压成一行记录（`formatReport`，纯函数），进内存环（`/api/reports`、SSE `report` 事件、UI 面板）并追加到
`data/judge-log.jsonl`（`type:"report"`，含堆栈）。记录自身失败只上报 onError，绝不向 Harness 抛。

一条需要记住的上游实现事实：**`beforeTool` 钩子抛错 = 拦截该调用**（结果 "Tool call blocked: <错误消息>"，不产生
`extension_error`）；只有经通用钩子链跑的钩子（`afterTool` / `afterRun` 等）抛错才上报并继续。对审批闸门来说这是
失败即关闭——钩子里的 `readSignal` / `memo` 若异常，危险命令不会被执行。

run 体检与 `pi.live.runFailure`（1.5）：run 没给出回答就结束时，原因并入体检 flags（`run-failure:<reason>`，附 detail）；
用户主动的中止 / 重置不体检（否则每条都是 empty-answer 噪音，还会污染连败计数）。

### 会话运行策略（pi.agent 文档）

pi-durable 1.4 / 1.5 让每个会话的 agent 文档（`pi.agent`，AgentState）多出三类可持久化、随 fork 继承、即时生效的字段：
`thinkingLevel`、`maxTurns`（单次 run 的工具轮数上限，到达即以 `turn_limit` 结束）、`compaction`（会话级压缩策略，
字段缺省者回落 harness 设置）。`/api/config` 经 `lib/agent-policy.js` 校验后 `configure()`：思考档位必须是 7 个合法值之一
**且模型支持**（`thinkingLevelMap` 里映射为 null 的档位不可用，GLM-5.x 只有 low / high / max），`null` 清除。

默认值与 pi 同源：新会话的思考档位取 `settings.json` 的 `defaultThinkingLevel`（模型不支持则退到 high / 第一个可用档位）；
codemode 默认开关取 `defaultTools`（裸名替换、`+name` 追加、`-name` 移除）。UI 顶栏 ⚙ 弹层只提交改动的字段。

### 图片入库前的整理（images/fit）

`/api/ask` 的图片附件此前原样 base64 落库。pi-durable 1.6 的 `fitImages(content, imageLimits(model), processor)`
在提交前把每张图按**会话当前模型**的限制（`inputLimits.images.resize`，缺省 2000×2000 / 4.5MB）真正解码、缩放、转码：
provider 会拒绝的坏图不进 transcript（否则此后的每次请求都会失败），并给模型留下"改了什么"的说明（同一份说明经
`imageNotes` 回给 UI）。`lib/images.js` 的 `fitUserImages` 是纯逻辑（处理器以参数注入，可单测）：模型不支持图片输入时
只补提醒（entry 仍保留图片，切到视觉模型后可达——issue #138 的既定取舍）；图片全部被剔除且用户没打字则拒绝提交。
Photon 处理器由 `buildRegistry` 填入，同时装上 `createFitImagesExtension`（afterTool）兜住其余来源的工具图片。

### 视图窗口、活跃段与归档回看

pi-durable 1.5 起 `ConversationView.entries` 只是窗口（最新 50 条），完整历史仍在库里。daemon 用 `ConversationTranscript`
补页（`lib/format.js` 的 `fillActiveView`），并按最新 head marker 的 `head` 裁出**活跃段**——与 1.3.0 视图的呈现范围逐条
一致（真实数据核对过）。SSE 协议、UI、`/api/state` 的形状因此都不用变。

活跃段之前的条目（已压缩 / 重置的对话）经 `GET /api/entries?before=<活跃段首条 id>` 分页回看（`conv.entries` 倒序取回、
正序返回）；UI 把它们放在 `#transcript` 的第一个子节点（无 `data-key`，不参与 run 级结构对账），条目用同一套
`entryHtml` 独立渲染。边界 = 活跃段首条：会话切换或出现新的分隔线时归档清空重来。在顶部补内容时按高度差校正
`scrollTop`，正在阅读的位置不跳走。这是直读类端点，Session 线被长 run 占用时可能变慢，UI 侧带 30s 超时。

### 审计条目（host.config）

`defineEntry("host.config")` 创建自定义 entry kind：无 `model` 字段 → `contribute()` 零贡献，
天然不进模型 context；只进 transcript 账本（回放可见、随 fork 复制、随 reset 剪裁）。
事务注意：`conv.commit` 回调内必须 `await` 全部 Tx 操作，`void tx.appendEntry(...)` 会报
"settled before its pending Tx operations"。

### judge 子系统（issue #70）

Jev-like（System One）类型化判断接入控制面：state 进、类型化决策出。与主对话模型的分工：
agent run 是数据面（autoregressive 生成、工具循环），judge 是控制面（高频、廉价、类型化判断），
两者完全解耦——判断不进 conversation context，fork/CTX 语义不受污染。

- **provider 双层**：`system-one` HTTP 端点（PI_DURABLE_JUDGE_URL，Jev/jevlike 兼容形状）失败
  自动降级 `heuristic`（内置规则），再不行返回 null——调用方走保守路径，安全功能永不禁用；
- **heuristic 如实定位**：规则判断、无概率语义；规则外返回 null 不装懂（对照：LLM 判断的
  概率输出天然可信度未知，规则判断的边界是显式的）；
- **挂载点**：guard（放行也审计 + 异步旁路独立判断）、忙时自动路由（opt-in）、run 体检
  （watch diff 检测 pi.live.run 消失；注意 async 函数同步段读不到当帧 lastView，需显式传值，
  这是 PR #75 修过的竞态）；
- **审计**：data/judge-log.jsonl 全量（含降级事件），GET /api/judge/log 尾览；
- **置信路由原则**：高置信自动 / 低置信转人工 / 破坏性操作永远人工——阈值缩放随风险，
  不随 judge 自信程度（校准未验证前尤其如此）。

### 性能实测基线（277 entries 会话）

| 指标 | 优化前 | 优化后 |
|---|---|---|
| 生成期 SSE 帧 | 753KB/帧 | ~40B–1.4KB（-99.8%） |
| /api/state | 745KB | light 1.2KB；gzip 1.05MB→281KB（-26.6%） |
| UI 重渲染 | 每 120ms 全量 markdown 重解析 | run 级增量，历史 run 零解析 |
