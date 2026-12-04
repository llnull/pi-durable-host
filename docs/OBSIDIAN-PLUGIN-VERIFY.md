# Obsidian 插件：真实环境验证记录（issue #180）

一期（总览 #174：#175 / #176 / #177 / #185 / #187 / #178 / #179）合并后，在真实 Obsidian 里按 README 的步骤从零安装并逐条验证。
本文件记录环境、每条验收项的结果、`dev.mjs check` 的全量输出，以及验证过程中发现并修正的问题。

## 环境

- macOS；Obsidian 1.15.1（Electron 39.8.3 / Chrome 142），开发时以 `--remote-debugging-port=9229` 启动（只有开发回路 `dev.mjs`
  用 CDP；调试端口仅本机回环可达，正常重启即关闭。插件本身不依赖调试端口）
- 保管库 `asim-rt` → 会话 `obsidian-asim-rt`，`cwd` = 保管库路径
- daemon：**开发 daemon**（`node scripts/dev-daemon.mjs start`，`http://127.0.0.1:7699`；数据目录是线上在线备份的快照，不带
  `host.json` → `guard.mode = block`、无 judge）。线上 daemon（7600）全程未动
- 模型：快照里的会话配置（zai-coding-cn / glm-5.4）；验证会真的调模型

## 从零安装（按 README）

1. 卸干净：删除 `.obsidian/plugins/pi-durable-host/`，从 `community-plugins.json` 里移除 `pi-durable-host`；Obsidian 内
   `disablePlugin` + `loadManifests` → 插件未加载、清单未知
2. `node tools/obsidian-plugin/install.mjs <保管库> --port 7699` → 三个文件 + `data.json`（`{ "baseUrl": "http://127.0.0.1:7699" }`）
   + 加入已启用列表
3. Obsidian 重载（`loadManifests` + `enablePlugin`，等价于 Cmd/Ctrl+R 后的加载）→ 插件加载，地址取自 `data.json`，连接检测通过，
   状态栏「Pi：空闲」

另：对一个只有 `.obsidian/` 的空保管库安装 → 打印受限模式提示（此前没有 `community-plugins.json`）；重复安装 → 「此前已启用」，
不重复加入；不存在的路径 → 用法提示、退出码 2。这三条有单测（`test/obsidian-install.test.js`）。

## 总览 #174 验收项逐条

| 验收项 | 结果 | 证据（`dev.mjs check` 的断言） |
|---|---|---|
| 安装 → 面板连上 daemon | ✓ | 「插件已加载」「连接 daemon（协议匹配）」「连上按会话的流（SSE）」`{"mode":"sse","state":"open"}` |
| 保管库会话自动绑定（`cwd` = 保管库，**不改变 Web UI 的当前会话**） | ✓ | 「保管库会话已存在」「会话 cwd = 保管库路径」「绑定 / 刷新状态不改变 daemon 的当前会话 — research → research」「重复绑定幂等」 |
| 提问往返；工具运行可见（命令 / 时长 / 输出） | ✓ | 「工具卡片：运行中 → 完成，完成后带耗时 — ✅ 完成 · 4s」「运行中走秒 + 无输出 — 已运行 3s · 3s无输出」「命令摊开 + 输出尾巴」「流式文本区出现过」「助手最终回答已渲染（markdown）」「输入区回到空闲」 |
| 危险命令在 Obsidian 里批准后自动继续 | ✓ | 「危险命令被拦下 → 待批（state=waiting）」（`why: 递归删除（rm -r）`，judge block）「面板待批清单列出它（本会话）」「状态栏 / 徽标 = 等待审批」「通知：等待审批（带批准 / 拒绝）」「批准并继续：woke = delivered」「命令自动继续并完成（工具卡片 ✅）」「待批清单已清空」「批准后对应的常驻通知收起」 |
| 回答可插入笔记 | ✓ | 「把最后一条回答插入当前笔记（光标处）」（编辑器缓冲与保存后的文件都含回答） |
| 就当前笔记提问得到基于笔记内容的回答；只发路径 | ✓ | 「就当前笔记提问：agent 读了笔记并给出基于内容的回答 — README.md / 标题 asim-rt / 回答 asim-rt」「只发路径 + 问题，笔记正文不在请求里」「工具卡片里有 read」 |
| 隔离：插件的绑定 / 提问 / 审批不改变 daemon 当前会话；无跳转入口 | ✓ | 「daemon 当前会话仍未变」「两条命令已注册，没有「在 Web UI 中打开」」「面板显示 … 无 Web UI 入口」 |
| 通知：完成 / 等待审批 / 异常结束 | ✓（异常结束仅单测） | 「通知：回答完成（点击打开面板）」「通知：等待审批」；aborted / reset 不打扰由 `noticeDecision` 单测覆盖 |
| 处理选区 | ✓（可用性 + 文案） | 「处理选区：有选区时命令可用；无选区时不可用」；文案构造有单测。未做真实往返（见下） |

## `dev.mjs check` 全量输出（2026-12-04，37 项）

命令：`node tools/obsidian-plugin/dev.mjs check --base http://127.0.0.1:7699`（对着开发 daemon；会调模型：三轮 run + 一次审批 + 压缩）。

```
✔ 插件已加载 — asim-rt
✔ 状态栏条目
✔ 两条命令已注册，没有「在 Web UI 中打开」（插件与 Web UI 并行隔离） — open,bind-session
✔ 连接 daemon（协议匹配） — {"ok":true,"session":"obsidian-asim-rt","exists":true,"busy":false,"waiting":false,"waitingCount":0}
✔ 面板可打开 — leaves=1
✔ 面板显示 daemon 地址与本保管库会话，无 Web UI 入口 — Pi Durable Host 空闲 daemon http://127.0.0.1:7699 · 本保管库会话 obsidian-asim-rt 显示更早（还有 50 条） 请先用 read 工具阅读笔记 `pdh-insert-test.md`，然后回答下面的问题（只基于笔记内容，笔记里没有的就直说）： 这篇笔记的
✔ 保管库会话已存在 — obsidian-asim-rt
✔ 绑定 / 刷新状态不改变 daemon 的当前会话 — research → research
✔ 会话 cwd = 保管库路径 — /Users/llnull/Workspace/vibe-ws/asim-rt
✔ 状态反映本保管库会话（exists） — {"ok":true,"session":"obsidian-asim-rt","exists":true,"busy":false,"waiting":false,"waitingCount":0}
✔ 重复绑定幂等（不再创建 / 改 cwd）
✔ 状态栏文案 — Pi：空闲
✔ 连上按会话的流（SSE） — {"mode":"sse","state":"open","conv":61557}
✔ 工具卡片：运行中 → 完成，完成后带耗时 — ✅ 完成 · 4s
✔ 工具卡片：运行中走秒 + 无输出 — 已运行 3s · 3s无输出
✔ 工具卡片：命令摊开 + 输出尾巴
✔ 流式文本区出现过
✔ 助手最终回答已渲染（markdown）
✔ 输入区回到空闲（中止 / 转向禁用）
✔ daemon 当前会话仍未变
✔ 命令：就当前笔记提问 / 处理选区 / 插入最后回答 已注册
✔ 就当前笔记提问：agent 读了笔记并给出基于内容的回答 — {"note":"README.md","title":"asim-rt","answer":"asim-rt"}
✔ 就当前笔记提问：只发路径 + 问题，笔记正文不在请求里
✔ 工具卡片里有 read（agent 自己读笔记）
✔ 危险命令被拦下 → 待批（state=waiting） — {"command":"rm -rf /tmp/pdh-approve-1796362125281","why":"递归删除（rm -r）","blockedAt":"2026-12-04T05:28:48.093Z","judge":{"why":"递归删除（rm -r）","severity":"block"},"
✔ 面板待批清单列出它（本会话）
✔ 状态栏 / 徽标 = 等待审批 — Pi：等待审批 / 等待审批
✔ 通知：等待审批（带批准 / 拒绝） — [{"text":"✅ 回答完成：输出： ``` pdh-panel-1796362074216 ```","kind":"panel","at":1796362090193},{"text":"✅ 回答完成：asim-rt","kind":"panel","at":1796362124733},{"text":"⏸ 等待审批：rm -rf /tmp/pdh-approve-17963621252
✔ 批准并继续：woke = delivered（挂起的调用被唤醒） — "delivered"
✔ 命令自动继续并完成（工具卡片 ✅） — ✅ 完成 · 141ms
✔ 待批清单已清空
✔ 批准后对应的常驻通知收起 — tracked=0
✔ 通知：回答完成（点击打开面板） — [{"text":"⏸ 等待审批：rm -rf /tmp/pdh-approve-1796362125281","kind":"approval","at":1796362128204},{"text":"✅ 回答完成：done","kind":"panel","at":1796362130316}]
✔ 把最后一条回答插入当前笔记（光标处） — {"buffer":"done\n# tmp\n","content":"done\n# tmp\n"}
✔ 处理选区：有选区时命令可用；无选区时不可用
✔ 输入区「插入当前笔记路径」按钮
✔ Obsidian 内检查全部通过
```

## 文档与实际行为一致性

- README（中 / 英）列出的 5 条命令 = `app.commands` 里注册的 5 条（`open` / `bind-session` / `ask-note` / `ask-selection` / `insert-last-answer`，
  check 断言「命令…已注册」）；两个提问命令用 `checkCallback`，没有当前笔记 / 选区时不可用（check 断言）
- 按键语义（Enter 发送 / Shift+Enter 换行 / Cmd/Ctrl+Enter 转向）、三类通知、审批接口（`POST /api/approve`、`POST /api/approvals/dismiss`）、
  按会话参数的 state / config / abort 与 `main.js` 一致（单测：`keyDecision` / `askBody` / `noticeDecision` / `sessionApprovals`）
- 安装步骤按 README 原样执行成功（见上）

## 验证过程中发现并修正的问题（真实记录）

- 检查脚本用 `app.workspace.getLeaf(false)` 打开笔记时，拿到的是**当前活动叶子**——刚打开的面板叶子：`openFile` 顶替了面板视图，
  随后 `detach()` 又把它删掉，之后所有 DOM 断言都落在已脱离的旧视图上（插件层的状态栏 / 通知 / 审批其实都对）。改为
  `getLeaf("tab")`，并在每段 DOM 断言前重新获取面板视图
- 审批通知是常驻的（设计如此），但在面板 / 别处批准后旧通知没有收起，会叠着好几条 → 待批消失时自动收起（`syncApprovalNotices`，
  check 断言「批准后对应的常驻通知收起」）
- `installInto` 的受限模式提示是在写入 `community-plugins.json` **之后**才判断文件是否存在，永远不提示 → 改为写入前判断
  （`install.mjs` 单测覆盖）
- `vault.read` 读的是尚未落盘的内容：插入回答的断言改为先看编辑器缓冲、再触发保存后读文件
- host 侧（#185）：`/api/abort { session }` 少了 `await`；SSE 的 close 处理器捕获了建连时的旧流对象，迁流后断开就不会回收

## 未覆盖 / 已知限制

- 「处理选区」只验证了命令可用性与请求文案构造，没做真实往返（与「就当前笔记提问」是同一条提问链路）
- 「显示更早」只展开本地已加载的尾部窗口；更早的归档（`/api/entries?before=`）二期再接
- 通知里的按钮依赖 `Notice.messageEl`，不是公开 API 的稳定部分；Obsidian 升级若变动只需改 `notify()`
- 只在 macOS + Obsidian 1.15.1 上验证过；SSE 的轮询退路（非 `app://` 来源 / 中间层不发流）只做了代码路径，没有真实触发环境
