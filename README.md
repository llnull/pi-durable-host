**中文** | [English](README.en.md)

# Pi Durable Host

[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/tree/main/packages/durable)（实验性，API 随版本变动）的本地 host：把持久化 agent 会话跑在 SQLite（WAL）上，提供 **Web UI / CLI / REST API** 三种入口。进程崩溃可恢复，改代码后热重启零数据损失。

> 实现说明（目录结构、关键机制、设计原则）见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 快速开始

```bash
npm install                       # 安装 pi-durable / pi-ai / chord
node host.js serve                # 常驻 daemon（默认 http://127.0.0.1:7600）
node host.js ask "列出本目录结构"   # 或者直接 CLI 提问
```

浏览器打开 <http://localhost:7600/> 即得完整 UI。运行时数据都在 `data/`（已 gitignore）；
模型配置**直接复用本机 pi CLI 的** `~/.pi/agent/`，无需在 host 里再配一遍。

![Web UI 演示](docs/ui-demo.gif)

## 特性一览

- **持久会话**：SQLite（WAL）存储，崩溃后 `resume()` 接续未完成的 run（包括生成中的回答）
- **多会话**：命名会话 ↔ conversation 映射，UI/CLI 随时切换
- **模型**：完全复用 pi 配置（自定义中继 + 凭证），UI 内跨 provider 即时切换
- **图片输入**（pi-durable 1.2.0）：`read` 工具可直接读图片（jpg/png/gif/webp/bmp）作图片块进上下文，Photon 预处理（EXIF 纠向、缩放到模型限制，worker 线程懒加载）。Web UI 粘贴/拖拽的图片在**入库前**按会话当前模型的限制解码、缩放、转码（pi-durable 1.6 `images/fit`）：坏图直接剔除并说明，回复带 `imageNotes`；模型不支持图片输入时预览条与回复都会提示。工具产出的图片（MCP、codemode 的 `image()`）同样经 `fit-images` 扩展整理。`PI_DURABLE_IMAGES=0` 可关（关闭后原样透传）
- **codemode**：agent 可写 JS 脚本在 QuickJS 沙箱里批量调工具（嵌套调用），脚本崩溃后跨重启确定性回放。默认跟随 pi 的 `settings.json` `defaultTools`（本机 pi 开了 host 就开）；`PI_DURABLE_CODEMODE=0/1` 或 `data/host.json` 的 `features.codemode` 可覆盖（占 prompt 预算，不想用就关）
- **会话运行策略**（pi-durable 1.4 / 1.5）：每个会话可单独设思考档位、单次 run 的工具轮数上限、压缩策略（顶栏 ⚙），和模型切换一样即时生效、持久保存、随 fork 继承；默认跟随 pi / host 设置
- **分叉重试**：从任意提问分叉出新会话换说法重问，原会话不变
- **上下文调试**：查看任意条目处模型实际看到的 context
- **危险命令审批**：危险命令不执行而是**挂起等人工决定**（pi-durable 1.6 信号/闸门，跨重启存活）；Web UI / CLI 一键「批准并继续」，批准后 agent 自动接着跑，无需重试
- **judge 体检**：Jev-like 类型化判断接入控制面——每个 run 结束自动体检（工具错误/空回答/连败）+ 全量审计日志，异常 run 徽标提示可分叉重试
- **可观测**：实时任务图、工具耗时、用量（按模型分 tokens 与金额）、系统事件面板（pi-durable `onReport`：任务故障 / 被重启上限终止 / 迁移失败 / 扩展与监听器错误，此前完全不可见）
- **运维**：`VACUUM INTO` 在线备份、热重启、日志轮转、大响应 gzip

## 配置

### 模型后端（完全复用 pi 配置）

host 不维护自己的模型配置——直接读 pi CLI 的 `~/.pi/agent/`，各机器自行配置，同一份代码跨机器无需修改：

| 文件 | 作用 |
|---|---|
| `~/.pi/agent/models.json` | 自定义 provider（中继/自建端点）：`baseUrl` + `api` + 模型目录；`apiKey` 支持 `$VAR` 环境引用（密钥不落盘） |
| `~/.pi/agent/auth.json` | pi `/login` 存储的 api-key 凭证 |
| `~/.pi/agent/models-store.json` | pi 维护的模型目录缓存（`pi update --models`） |
| `~/.pi/agent/settings.json` | `defaultProvider` / `defaultModel`；`defaultThinkingLevel`（新会话的默认思考档位）；`defaultTools`（含 `codemode` / `+codemode` 时 host 默认开启 codemode 工具） |

选型顺序：`PI_DURABLE_PROVIDER=<id>` 显式指定 → `settings.json` 的 `defaultProvider` → `models.json` 自定义 provider → `auth.json` 凭证 provider。
`PI_DURABLE_MODEL` 覆盖默认模型；`PI_DURABLE_KEY_<PROVIDER_ID>` 覆盖凭证（优先于 auth.json）；`PI_DURABLE_PI_DIR` 覆盖 pi agent 目录。

自定义中继示例（`~/.pi/agent/models.json`）：

```json
{
  "providers": {
    "my-relay": {
      "baseUrl": "http://your-relay-host:3000/api",
      "apiKey": "$MY_RELAY_TOKEN",
      "api": "anthropic-messages",
      "models": [
        { "id": "your-model", "name": "Your Model", "reasoning": true,
          "input": ["text"], "contextWindow": 200000, "maxTokens": 65536 }
      ]
    }
  }
}
```

> 中继不公布价格时模型目录 `cost` 为 0，UI 用量面板显示 tokens 但不显示金额——不编造数据。

### 环境变量

| 变量 | 说明 |
|---|---|
| `PI_DURABLE_TOKEN` | daemon API 鉴权令牌（绑定非回环地址时**强烈建议**；UI / `/api/*` / `/files/*` 全受保护） |
| `PI_DURABLE_HOST` | serve 默认监听地址（默认 `127.0.0.1`） |
| `PI_DURABLE_DATA_DIR` | 数据目录（默认 `<repo>/data`；测试/多实例用） |
| `PI_DURABLE_PROVIDER` / `PI_DURABLE_MODEL` / `PI_DURABLE_KEY_*` / `PI_DURABLE_PI_DIR` | 见上 |
| `PI_DURABLE_JUDGE_URL` / `PI_DURABLE_JUDGE_KEY` / `PI_DURABLE_JUDGE_MODEL` | Jev/system-one 兼容判断端点（不设则用内置 heuristic 规则判断）；端点失败自动降级，安全功能永不禁用 |
| `PI_DURABLE_JUDGE_ROUTING` | 设为 `auto` 启用忙时 judge 自动路由（未显式指定 whenBusy 时分类纠偏/排队） |
| `PI_DURABLE_IMAGES` | `read` 图片支持（默认开）；设 `0` 关闭 Photon 预处理，图片仍按模型限制原样透传 |
| `PI_DURABLE_CODEMODE` | codemode 工具（默认关）；设 `1` 启用（也可在 `data/host.json` 的 `features.codemode` 开） |
| `PI_DURABLE_BASH_TIMEOUT` | bash 工具默认超时秒数（默认 `300`，`0` 关闭；也可在 `data/host.json` 的 `bash.timeout` 设）。模型未传 timeout 时注入，显式传更大值时封顶——防死循环命令无限挂死 run 与热重启（issue #147） |
| `PI_DURABLE_CORS_ORIGINS` | 追加允许跨域的来源（逗号分隔）。默认只放行 Obsidian 桌面端渲染进程的 `app://obsidian.md`（插件的 SSE / fetch 需要）；只回显白名单来源、不开 `*` |
| `PI_DURABLE_VAULT_GUARD` | 保管库保护（默认开）：会话 cwd 是 Obsidian 保管库时，`write` / `edit` 不得落在 `.obsidian/` 下，bash 里明显的写 / 删 / 改也拦。设 `0` 关闭 |
| `PI_DURABLE_APPROVAL_TIMEOUT` | 危险命令等待审批的上限秒数（默认 `86400`；也可在 `data/host.json` 的 `guard.approvalTimeoutSec` 设）。超时即拦截并提示重新发起 |

sidecar 调参（`data/host.json` 的 `judge.sidecar` 段）：`probeTimeoutMs`（探活超时，默认 700）、`missesBeforeRestart`（进程活着但探活连续未过多少个周期才判死换血，默认 3——偶发慢不等于死亡，立即换血会掐死在途 judge 请求，issue #146）、`killWaitMs` / `escalateWaitMs`（换血时停旧等待与 SIGKILL 升级）。

依赖：Node >= 22.19（`node:sqlite` 的 ExperimentalWarning 可忽略）。

## Web UI（http://localhost:7600/）

- **顶栏**：会话下拉（切换/新建/删除）、模型下拉（即改即生效）、备份、热重启、任务图/文件/压缩/重置入口
- **对话流**：按 run 分组；工具调用卡片 call/result 配对渲染；markdown/表格/代码块；流式生成实时显示。压缩 / 重置之前的对话不再看不到：分隔线上「查看此前的对话」分页加载，置顶为只读归档区（标明不在模型上下文里），加载时保持阅读位置
- **分叉（⑂）**：悬停任意一条用户提问 → 气泡旁 **⑂** 按钮 → 确认后从该条目分叉出新会话并切换
  （`Conversation.fork`：上下文与 agent 配置复制到该处、provider 身份全新）。新会话里换个说法重问即「从此重试」，
  原会话不变。触屏设备按钮常显
- **上下文调试（⚿）**：悬停 run 头部 → **⚿** 按钮 → 弹层显示该提问处模型实际看到的 context
  （`Conversation.context(at)`，与 `fork(at)` 起点同源）。调试 steer 之后、压缩边界、上下文漂移
- **composer**：`/` 命令面板（host 命令 + `~/.pi/agent/prompts/*.md` 自定义命令，参数语义与 pi CLI 同源）；
  `@` 文件补全；↑ 召回上一条；草稿自动保存；忙时「排队/转向」选择
- **工具调用的 diff**：`edit` 的结果自带 unified diff，卡片里 +/- 着色显示（与 Obsidian 插件同一套规则）
- **回答里的链接**：`[[内部链接]]`（无扩展名按 .md）与相对路径链接点开工作区文件（新窗口）；外链与裸路径规则不变
- **运行中的工具**：命令直接显示（bash 不再折叠在「参数」里）、已运行时长走秒、多久没出新输出、超时上限——静默执行的命令（如 `sleep 240; …`）也一眼看得出在等什么；页面中途打开或 daemon 重启后时长依然准确（起点取任务记录的 `startedAt`）
- **侧栏**：实时运行、排队 inbox、审批面板（待批一键批准/撤销）、用量（按模型分行 + 费率可得时显示金额）、
  任务图、工作区文件。每个面板**点标题折叠/展开**（localStorage 记忆；折叠的审批/排队面板显示计数徽标）
- **专注模式**：收起侧栏、收窄为阅读列宽
- SSE 断线自动重连（daemon 热重启后视图无缝恢复）

## Obsidian 插件（桌面端，薄客户端）

把一个保管库接到本机常驻的 host daemon：在 Obsidian 里提问、看 agent 干活（工具卡片 / 走秒 / 流式）、批准危险命令、把回答插回笔记。
插件**不含 agent 逻辑、不碰数据库、不复制模型配置**——持久会话、工具、审批闸门、体检、可观测全部继承 host。

- **与 Web UI 并行隔离**：一个保管库对应 host 的一组会话——保管库会话（默认 `obsidian-<保管库名>`，`cwd` = 保管库路径）、按笔记分的会话、
  新建的会话，插件有自己的「当前会话」指针（面板头部下拉切换 / 新建）。插件只使用这些会话，
  **不读也不改 daemon 的「当前会话」**：Web UI 怎么切会话不影响插件，插件提问 / 绑定也不会让 Web UI 跳会话。两边不互设跳转入口，
  只共享 daemon 本身（持久化、模型配置、审批闸门）；各会话的运行态与体检记录各归各
- **面板**：对话尾部（默认 60 条，可「显示更早」）、markdown 渲染、工具卡片（命令 / 路径 / 状态 / 走秒 / 多久没输出 / 输出尾巴）、
  流式回答、待批清单（批准并继续 / 拒绝）。输入区：Enter 发送（忙时排队）、Shift+Enter 换行、Cmd/Ctrl+Enter 转向、「中止」
- **`@` 文件浏览与图片输入**：输入 `@` 模糊选文件 / 文件夹，插入反引号相对路径（agent 自己 `read`），选中图片则作为附件；图片也可 🖼 按钮 / 粘贴 / 拖拽
  （≤8 张、单图 ≤10MB、png / jpeg / gif / webp），预览条随提问一起发，入库前按会话当前模型缩放 / 转码 / 剔除；对话里图片块点开可放大
- **多会话，按文件任务隔离**：设置「按笔记分会话」（默认开）时，「就当前笔记提问」「处理选区」发到该笔记自己的会话（首次自动创建，
  note 标明笔记路径），发完面板切过去，之后在面板里追问仍是这个笔记的上下文；面板头部下拉能来回切 / 新建会话
- **轮次折叠**：每轮一张卡片，默认只画一行头部（序号 · 时间 · 提问 → 回答预览 · 统计，全文在悬停提示里），点开才看正文；最新一轮自动展开
  （新出现的轮次也是，自己收起的不反弹）；面板头部一体按钮「全部展开 / 全部收起」：有展开的就显示「全部收起」，全收着才是「全部展开」，
  点一下必有可见变化（「全部展开」连「显示更早」里藏着的轮次一起展开）；归档区同样按轮次折叠——会话再长也是一页可扫的索引。
  上方轮次折叠 / 展开时正在看的位置不跳（与 Web UI 的轮次展开 / 收起同一套规则）
- **上下文命令**：「Pi：就当前笔记提问…」（只发相对路径 + 问题，agent 自己读笔记）、「Pi：处理选区…」、
  「Pi：把最后一条回答插入当前笔记」；输入区「📎 插入当前笔记路径」。面板里的文字可直接选中拷贝（Obsidian 全局禁止选中，面板自己放开）
- **通知**：run 完成（回答预览 +「打开面板」按钮）、等待审批（通知里直接「批准并继续 / 拒绝」）、异常结束（用户主动的中止不打扰）
- **审批只看本会话**：待批条目按所属任务 → 会话归属，别的会话（比如 Web UI 正在用的）的待批不会出现在这里
- **归档回看**：压缩 / 重置之前的对话，置顶一行「查看此前的对话」分页加载（`/api/entries?before=`），显示为只读归档区（标明不在模型上下文里），
  顶部补内容时保持阅读位置
- **daemon 未运行时一键启动**：设置里填 daemon 仓库路径（启动命令默认 `node host.js serve`，经登录 shell 执行——所以有你的 PATH，可带环境变量
  如 `PI_DURABLE_DATA_DIR=…`）；daemon 不可达时面板里出现「启动 daemon」；输出落数据目录的 `plugin-start.log`（命令里带 `PI_DURABLE_DATA_DIR=…` 就用它，否则 `<仓库>/data`），进程不随 Obsidian 退出；
  由 host 托管的进程里拒绝启动（与 CLI 同规则）
- **agent 改笔记：可见、可回退**：`edit` 的工具卡片直接显示 +/- diff（工具结果自带，不算第二遍）；成功的 write / edit 卡片上有「回滚到编辑前」——
  用 Obsidian「文件恢复」里编辑前最近的一份快照覆盖回去（只读它的快照库；需开启核心插件「文件恢复」；覆盖本身也进文件恢复，可再回退）
- **输入区 `/` 命令面板**：host 命令（`/model` `/cwd` `/instructions` `/approve` `/help`，全部只作用于本保管库会话）+ pi prompts
  （`~/.pi/agent/prompts/*.md` 与项目 `.pi/prompts`，参数语义与 pi CLI 同源：`$1` `$ARGUMENTS` `${1:-默认}`）；↑↓ 选、Enter/Tab 插入、Esc 关；
  不认识的命令不发送
- **回答里的链接**：`[[内部链接]]` / 笔记链接点击即打开（Cmd/Ctrl+点击新标签页，`#子路径` 可用），外链交给系统浏览器；不改变 agent 的输出
- **设置里切换模型 / 思考档位**：目录来自 daemon（复用本机 pi 配置，按 provider 分组），只改本保管库会话，不影响 Web UI 和其他会话；
  换模型时当前档位不被支持就切到新模型的最高档。面板头部显示当前模型与档位

### 安装

```bash
node tools/obsidian-plugin/install.mjs <保管库路径>                 # 复制插件文件 + 加入已启用列表
node tools/obsidian-plugin/install.mjs <保管库路径> --port 7699    # daemon 不在 7600 时：同时写入 daemon 地址
```

然后在 Obsidian 里重载（Cmd/Ctrl+R）。状态栏出现「Pi：…」，命令面板搜「Pi」。daemon 设了 `PI_DURABLE_TOKEN` 的话，在插件设置里
填访问令牌（存 localStorage，不写进保管库——`data.json` 可能被同步出去）。若保管库开着受限模式（设置 → 第三方插件），先关闭；
安装脚本会在保管库此前没有 `community-plugins.json` 时提示。首次使用时插件会为保管库创建会话（不改变 daemon 的当前会话），
也可用命令「Pi：绑定本保管库的会话」。零构建、单文件 CommonJS（`main.js`），仅桌面端。版本与变更见
`tools/obsidian-plugin/CHANGELOG.md`（当前 0.2.1）。

### 设计决定与限制

- **上下文传路径不传全文**：「就当前笔记提问」只发相对路径 + 问题，由 agent 用 `read` 读；「处理选区」才把选区文本发出去
- **`.obsidian/` 保护**：会话 cwd 是保管库时，host 的 `host-vault-guard` 禁止 agent 的 `write` / `edit` 落在 `.obsidian/` 下，
  bash 里明显的写 / 删 `.obsidian/` 也会被拦（`PI_DURABLE_VAULT_GUARD`，默认开）
- **建议 `guard.mode = block`**（host.json）：危险命令挂起等待，在 Obsidian 的通知 / 面板里批准后自动继续；`flag` 模式只记不拦，
  插件的审批界面就没有用武之地
- **需要开启「文件恢复」**（Obsidian 核心插件）：agent 直接改笔记，「回滚到编辑前」读的就是它的快照；没开就没有可回退的快照
  （快照库的存储格式没有公开文档，插件在运行时探测，对不上会明确提示而不是出错）
- SSE 需要 daemon 放行 `app://obsidian.md` 来源（默认已放行）；连不上时插件退回轮询（每 5s），之后每 60s 重试 SSE。daemon 要是 1.6 之前的版本（没有按会话的接口），
  绑定时的 cwd 会落到「当前会话」上——先把 daemon 升到当前代码再用插件。开发回路与真实 Obsidian 验证记录见
  `docs/OBSIDIAN-PLUGIN-VERIFY.md`；`node tools/obsidian-plugin/dev.mjs check --base http://127.0.0.1:7699` 在真实 Obsidian 里跑整套断言

## CLI

daemon 运行时自动转发到 daemon（单写者锁不冲突）；未运行时本地直连存储：

```bash
node host.js serve [端口=7600] [--host h] [--takeover]  # 常驻 daemon（推荐姿势）
node host.js ask "..." [--fresh] [--session s]   # 提交并等 run 结束；同内容幂等复用，--fresh 强制新提交
node host.js history [n] [--session s]           # 最近 n 条 transcript
node host.js context <entryId> [--session s]     # 该条目处的模型上下文摘要（与 UI ⚿ 同源）
node host.js wait [秒]                           # 等未完成 run 走完；开机/部署后先跑一次
node host.js status                              # busy / 生成重试 / 工具 / 压缩 / inbox / agent / 用量 / 活任务
node host.js tasks                               # 实时任务图（所有权、等待关系、后台标记）
node host.js sessions [new|switch|delete <name>] # 命名会话管理
node host.js approve -- <命令> [--list|--revoke n] # 批准危险命令（实时生效）
node host.js backup [文件]                       # VACUUM INTO 一致性快照
node host.js timing [n]                          # 工具耗时汇总（n/avg/p50/p95/max）
node host.js restart                             # 热重启（后继进程 resume 所有 run）
node host.js config                              # 重置存储的 cwd/model 为本目录当前值
```

## HTTP API

鉴权：设置 `PI_DURABLE_TOKEN` 后所有端点需 `Authorization: Bearer <token>`（SSE 用 `?token=`）。

| 端点 | 说明 |
|---|---|
| `POST /api/ask` | `{ content, whenBusy?: "followUp"\|"steer"\|"reject", wait?, requestId?, session?, images?: [{ mimeType, data, filename? }] }`；忙时排队/转向都走这里；带图时回复附 `imageNotes`（入库前缩放 / 剔除 / 模型不支持图片的说明） |
| `POST /api/abort` | `{ session? }` 中止运行（默认当前会话；后台任务不受影响） |
| `POST /api/compact` | `{ instructions?, session? }` 提交压缩任务 |
| `POST /api/reset` | `{ note?, session? }` 重置上下文 |
| `POST /api/config` | `{ cwd? / instructions? / model? / thinkingLevel? / maxTurns? / compaction?, session? }`（`null` 清除回默认；变更自动写入 `host.config` 审计条目；默认当前会话） |
| `POST /api/sessions` | `{ action: new\|switch\|delete, name }` |
| `POST /api/fork` | `{ entryId, name? }` 从历史条目分叉新会话并切换 |
| `POST /api/wait-idle` | `{ timeoutMs?, session? }` 等会话空闲（外部自动化动作前的一致性保证）；超时 `{ idle: false }` |
| `POST /api/approve` / `/api/approve/revoke` / `/api/approvals/dismiss` | 审批管理（批准/忽略会唤醒挂起等待的调用，响应带 `woke`：`delivered` = 已唤醒） |
| `POST /api/backup` / `POST /api/restart` | 在线备份 / 热重启 |
| `GET /api/state[?light=1][&session=X]` | 全量快照（light 仅元数据，1.2KB 级；全量的 image 块与 SSE 帧同为瘦身引用，原图走 `GET /api/entry-image`）；`GET /api/events[?session=X]` SSE 增量推送——不带 `session` 跟随当前会话（Web UI），带 `session` 只看该会话、不读也不改「当前会话」（Obsidian 插件与 Web UI 并行隔离，#185） |
| `GET /api/history` / `/api/entry?id=` / `/api/submission?id=` | transcript 与提交记录 |
| `GET /api/context?entryId=n` | 该条目处的模型上下文（消息摘要，防倾倒） |
| `GET /api/entries?before=n&limit=50` | 活跃段之前的更早条目（`id < before`，时间正序，image 块为瘦身引用）；`hasMore` 表示还有更早 |
| `GET /api/judge/log` / `GET /api/judge/checkups[?session=X]` | judge 判断审计尾览 / run 体检记录（按会话过滤） |
| `GET /api/status` / `/api/tasks` / `/api/usage` / `/api/models` / `/api/sessions` / `/api/approvals` / `/api/files` / `/api/commands` / `/api/reports` | 状态类只读端点（`/api/reports`：本次启动以来的系统事件，全量在 `data/judge-log.jsonl` 的 `type:"report"`） |
| `GET /files/<path>` | 工作区静态文件（路径穿越防护） |

## 核心语义

### 命名会话

每个会话名对应一个独立持久 conversation（`data/sessions.json`）；`default` 即 root conversation（id 1），
历史数据无缝兼容。daemon 的 Web UI 与不带 `session` 的 API / SSE 跟随「当前会话」，切换即时生效；带 `session` 参数的接口
（`/api/state` / `config` / `abort` / `compact` / `reset`、`GET /api/events?session=`）只看、只改指定会话，不碰当前会话——
Obsidian 插件就靠这个与 Web UI 并行隔离（#185）。`ask --session <name>` 可直接对非当前会话提问（delete 只解除映射，conversation 数据保留）。

### 忙时输入（whenBusy）

会话生成中收到新消息时（pi-durable 内建语义，host 未加配置项）：

| whenBusy | 行为 | 典型用途 |
|---|---|---|
| `followUp`（默认） | **排队**：生成结束后依次执行 | 连续下达多条独立指令 |
| `steer` | **转向**：插入当前运行的下一轮 | 纠偏（"别用 rm，用 mv"）、补充约束 |
| `reject` | 忙时直接拒绝（HTTP 409） | 自动化要求互斥 |

排队与转向都进 transcript 的 `pi.inbox`（侧栏可见）；转向消息还出现在当前 run 分组内（标「转向」）。

### 危险命令审批（host-guard）

bash 命令命中危险模式（`sudo`、`rm -r/-f`、`mkfs`、`dd of=/dev/*`、fork 炸弹、强制推送、磁盘抹除等）时**不会执行**：
这次工具调用挂起等待你的决定（pi-durable 1.6 的信号/闸门——不占进程、跨重启存活），命令进 `data/approvals-pending.json`
待批清单。**批准后调用自动继续执行**，不需要让 agent 重试；拒绝则 agent 收到明确的拦截说明（并被要求不要换个写法绕过）。

批准途径：

- Web UI：侧栏「实时运行」与「审批」面板都直接给出「批准并继续 / 拒绝」按钮；顶栏状态变为「等待审批」，标签页标题带 ⏸ 标记
- CLI：`node host.js approve -- <命令>`（`--list` / `--revoke n`）——daemon 运行时经它唤醒调用；没有 daemon 的前台 `ask`
  由该进程自己轮询批准清单并唤醒
- 允许前缀通配：批准 `git push origin*` 放行所有以它开头的命令

等待有上限（默认一天；`PI_DURABLE_APPROVAL_TIMEOUT` 秒或 `data/host.json` 的 `guard.approvalTimeoutSec`）：超时即拦截并提示
重新发起，run 不会无限期挂着。挂起期间热重启不丢（优雅停止只在真有调用在执行时才中止 run，后继进程接着等）；
点「中止」会连带取消挂起的调用（审批面板标为「调用已结束」，此时批准只进清单）。`guard.mode`：`block`（默认，闸门）/
`flag`（只审计不拦截）/ `off`。撤销对运行中的 daemon 实时生效（guard 每次调用重读文件）。

#### 保管库保护（host-vault-guard）

会话的工作目录是一个 Obsidian 保管库（根下有 `.obsidian/`）时，agent 的 `write` / `edit` 不得落在 `.obsidian/` 下
（工作区布局、插件及其数据、外观都在那里），bash 里明显的写 / 删 / 改（重定向、`rm` / `mv` / `cp` / `tee` / `sed -i` / `find -delete` …）也会被拦；
读操作（`cat` / `ls` / `grep`）不管。不是保管库的目录完全不介入。bash 的启发式不可能穷尽——真正的边界仍是审批闸门
（`guard.mode = block`）加保管库 `AGENTS.md` 里的约定。

### judge 体检（Jev-like 判断）

host 控制面集成了 System One（Jev-like，2026-09，分析报告见仓库 `workspace/2026-09-jev-system-one-analysis.html`）风格的三原语类型化判断：Noul（真伪概率）/ Choice（选项+分布）/ Score（rubric 定级）。原则：原子问题代码组合、置信路由（高置信自动/低置信转人工）、破坏性操作永远人工、判断不进对话上下文（不污染 fork/CTX 语义）。

- **run 体检**：每次 run 结束自动统计工具错误/空回答/连败，judge 打健康分；异常 run 在对话流显示 ⚠ 徽标（悬停看详情，引导用 ⑂ 分叉重试），侧栏「体检」面板可回溯
- **guard 叠加**：放行的命令也审计（`data/judge-log.jsonl`）；配真 Jev 端点后补语义判断
- **忙时自动路由**（opt-in）：`PI_DURABLE_JUDGE_ROUTING=auto` 时未显式指定 whenBusy → judge 分类纠偏/排队，永不自动拒绝
- **provider**：默认内置 heuristic 规则判断（无概率语义，规则外如实返回 null）；设 `PI_DURABLE_JUDGE_URL` 指向 Jev/jevlike 兼容端点即换语义判断，失败自动降级

### 单写者模型（重要）

pi-durable 存储无跨进程锁：**一个存储同一时刻只能被一个进程打开**。host 用 `data/host.lock` 互斥：
持有者存活时其他进程拒绝启动，已死时自动接管。**推荐姿势：跑一个 `serve` 常驻进程作为唯一持有者**，
其余一切（人、脚本、UI、CLI）走它的 HTTP 接口——serve 运行期间 CLI 命令自动转发，不再被锁拒绝。

## 运维

### 备份

`node host.js backup` / `POST /api/backup`：在线一致性快照，**不暂停任何 run**。默认存 `data/backups/`，保留最新 20 份。

### 热重启

`node host.js restart` / `POST /api/restart`：后继进程接管，未完成 run 自动 `resume()`。Web UI 的 SSE 自动重连。
典型用途：改完 host 代码后零数据损失升级。实现细节与踩坑记录见 [ARCHITECTURE](docs/ARCHITECTURE.md)。

### Session 失败自灭（pi-durable 1.2.0 语义）

任何存储错误（磁盘满、IO 故障、库损坏）会永久关闭 Session（此后一切调用/等待 reject `SessionFailed`，不重试）。
daemon 显式观察 `harness.closed`：失败即记日志、清 `serve.json`、**非零码退出**——不留「进程活着但永远答错」的僵尸，
由人/supervisor 拉起后继。UI 侧栏实时区同时呈现 `pi.live.compactionFailure`（压缩失败保留到下次成功出摘要为止，
此前这个失败是无声的）；bash 非零退出不再抛异常，而是携带 `exit_code` 的错误结果（模型可直接看到退出码）。

### 系统事件与演练

侧栏「系统事件」面板列出 pi-durable `onReport 上报的异常（任务故障、被重启上限终止、迁移失败、扩展/监听器错误、存储失败），
错误级会弹提示；`node host.js status` 也会给出条数与最近一条。正常情况下这里是空的——它有内容就值得看一眼。

要验证这条链路本身是否通，可以用演练开关启动 daemon：`PI_DURABLE_FAULT=hook node host.js serve`——它装入一个
`afterTool` 必抛错的扩展，每次工具调用产生一条「扩展错误」事件（调用结果不受影响），面板 / 提示 / 审计日志应同时出现。

### 工具耗时

`node host.js timing [n]`：`data/tool-timing.log` 汇总（每工具 n/avg/p50/p95/max）+ 最近 n 条。

## 已知限制

- pi-durable 是实验性库，API 随版本变动（本仓库锁定依赖版本）
- 仓库放 Windows 盘挂进 WSL（drvfs）时 SQLite WAL 性能低于 ext4；重负载建议 `PI_DURABLE_DATA_DIR` 指向 ext4
- 单写者锁意味着同一数据目录不能同时跑两个 daemon（多实例用不同 `PI_DURABLE_DATA_DIR`）

## 开发与验证（不碰线上）

`scripts/dev-daemon.mjs` 用独立的数据目录和端口（默认 7699）跑当前工作树：`node scripts/dev-daemon.mjs start --fresh`
从线上 daemon 在线备份拍一份快照（不带 `host.json`：guard=block、无 judge，适合验证审批闸门这类需要干净默认值的路径），
`stop / restart / status / log` 同理。`node scripts/ui-smoke.mjs --url http://127.0.0.1:7699/` 用真实 headless chromium
做界面冒烟。`node scripts/isolation-smoke.mjs` 验证插件与 Web UI 的并行隔离（#185）：建探针会话、开 Web UI / 插件两条
SSE、在探针会话里真跑几轮 run，断言帧只出现在对应的流上、切会话时并入 / 迁回不断线、体检不重复、按会话参数的接口
不改当前会话、断开后旁路流回收——会调模型、临时切两次当前会话，所以默认也指向开发 daemon。

## 部署节奏（改代码后）

```bash
node host.js restart      # 热重启：后继进程接管，未完成 run 自动 resume
node host.js status       # 确认新 daemon 状态
```
