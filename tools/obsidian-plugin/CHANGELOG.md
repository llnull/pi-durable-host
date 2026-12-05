# Obsidian 插件 CHANGELOG

版本号在 `manifest.json`（仓库不用标签）。对 host 的要求：**当前 `main` 的 daemon**——插件用到的按会话接口（`GET /api/events?session=`、
`GET /api/state|entries?session=`、`POST /api/config|abort|compact|reset { session }`，issue #185）与 `GET /api/commands` 都是 2026-12 之后才有的；
daemon 是旧版本时插件会退回轮询，绑定时的 cwd 还会落到「当前会话」上（真实事故，见 `docs/OBSIDIAN-PLUGIN-VERIFY.md`）。

## 0.2.1（2026-12-05）

- 回滚到编辑前：快照边界改用发起 edit 的 assistant 条目时间（「文件恢复」可能在写入后、结果落账前拍了改后版本）（#217，PR #219）
- 面板文字可选中拷贝：Obsidian 全局 user-select:none，面板自己开 text；对话区按指纹跳过无变化的渲染、原地 reconcilation（选区不丢）（#220）
- 去掉回答气泡的「复制 / 插入到当前笔记」按钮（插入仍有命令）（#220）
- run 结束当帧面板徽标 / 输入区立即更新；回滚挑快照跳过与当前内容相同的（#220）

## 0.2.0（2026-12-04）—— 二期（#198）+ Web UI 对齐（#210）

- 「显示更早」接到归档：压缩 / 重置之前的对话分页回看（`/api/entries?before=`），只读归档区置顶，补内容时保持阅读位置（#199，PR #205 / #206）
- 回答里的 `[[内部链接]]` 可点击打开（Cmd/Ctrl+点击新标签页），外链交给系统浏览器（#200，PR #206）
- 输入区 `/` 命令面板：host 命令（`/model` `/cwd` `/instructions` `/approve` `/help`，只作用于本保管库会话）+ pi prompts，参数展开与 Web UI 同义（#201，PR #207）
- agent 改笔记：`edit` 卡片显示 +/- diff（结果自带），「回滚到编辑前」用「文件恢复」快照（#203，PR #208）
- daemon 未运行时一键启动：设置里填仓库路径与启动命令，经登录 shell 拉起、输出落文件、不随 Obsidian 退出、托管环境拒绝（#204，PR #209）
- 不做：从某条消息 fork 重试（#202）——pi-durable 没有回退 / 删除对话的能力，fork 会留下不可见的旧对话
- Web UI 同步补齐 diff 渲染与链接点击（#210，PR #211）

## 0.1.0（2026-12-04）—— 一期（#174）含评审补充项

- 放行 Obsidian 来源的跨域；隔离开发 daemon 脚本（#175，PR #182）
- host：保管库保护 `host-vault-guard`，cwd 是保管库时不碰 `.obsidian/`（#176，PR #183）
- 插件骨架：设置、连接检测、保管库↔会话绑定、状态栏 / 功能区、命令、开发回路（#177，PR #184）
- 评审修正——插件与 Web UI 并行隔离：host 提供按会话的 SSE 旁路流与按会话参数的接口，体检挂在每条流上（#185，PR #186）；插件去掉「在 Web UI 中打开」、
  绑定不再切换 daemon 的当前会话（#187，PR #188）
- 面板：按会话的 SSE、尾部渲染（markdown / 工具卡片 / 走秒 / 流式）、输入区（发送 / 排队 / 转向 / 中止）（#178，PR #189）
- 上下文与审批：就当前笔记提问、处理选区、插入回答、通知、面板内待批清单（批准并继续 / 拒绝）（#179，PR #190）
- 交付：`install.mjs`、README 中 / 英、ARCHITECTURE、真实 Obsidian 验证记录（#180，PR #191）
- 评审收口：处理选区往返、SSE 轮询退路实测、通知按钮改正式 API `new Notice(DocumentFragment)`、修「中止误报回答完成」（#192，PR #193）；
  轮询退路每 60s 重试 SSE（#194，PR #195）
- 设置里切换模型 / 思考档位（只改本保管库会话）；修 #177 起设置页打开即崩（#196，PR #197）
