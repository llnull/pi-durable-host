// Obsidian 插件（tools/obsidian-plugin）的纯逻辑单测：main.js 是零构建的 CommonJS 单文件，
// require("obsidian") 失败时只导出纯逻辑（__internals），这里直接加载。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "tools", "obsidian-plugin");
const Plugin = require(path.join(DIR, "main.js"));
const I = Plugin.__internals;

test("main.js：可被 Node 加载；manifest 合法且与目录 / 插件 id 一致", () => {
	assert.equal(typeof Plugin, "function");
	assert.ok(I && typeof I.makeApi === "function", "纯逻辑经 __internals 导出");
	const manifest = JSON.parse(readFileSync(path.join(DIR, "manifest.json"), "utf8"));
	assert.equal(manifest.id, Plugin.PLUGIN_ID);
	assert.equal(manifest.id, "pi-durable-host");
	assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
	assert.equal(manifest.isDesktopOnly, true);
	for (const f of ["main.js", "manifest.json", "styles.css"]) assert.ok(readFileSync(path.join(DIR, f)).length > 0, f);
});

test("会话名：按保管库派生，满足 host 的命名规则；自定义模式只在名字合法时生效", () => {
	assert.equal(I.slugForVault("asim-rt"), "obsidian-asim-rt");
	assert.equal(I.slugForVault("md/note"), "obsidian-md-note");
	assert.equal(I.slugForVault("我的笔记 库"), "obsidian-vault", "全部是非法字符 → vault");
	assert.equal(I.slugForVault("A__B--C"), "obsidian-a__b-c", "连续的 - 折叠成一个");
	assert.ok(I.slugForVault("x".repeat(200)).length <= 64);
	for (const name of ["asim-rt", "我的笔记 库", "xts acc", ""]) assert.match(I.slugForVault(name), I.SESSION_NAME_RE);
	assert.equal(I.sessionNameFor("asim-rt", { sessionMode: "vault" }), "obsidian-asim-rt");
	assert.equal(I.sessionNameFor("asim-rt", { sessionMode: "custom", sessionName: "research" }), "research");
	assert.equal(I.sessionNameFor("asim-rt", { sessionMode: "custom", sessionName: "非法 名字" }), "obsidian-asim-rt", "自定义名不合法 → 回退按保管库派生");
	assert.equal(I.sessionNameFor("asim-rt", {}), "obsidian-asim-rt");
});

test("绑定步骤：不存在 → 创建（不切换）+ 设 cwd；存在但 cwd 未知 → 按会话读 cwd 再按需设置；cwd 已知且一致 → 无事；不含任何切换当前会话的步骤", () => {
	assert.deepEqual(I.bindSteps({ exists: false, cwd: undefined, vaultPath: "/v", name: "obsidian-v" }), [
		{ op: "create", name: "obsidian-v" },
		{ op: "setCwd", cwd: "/v" },
	]);
	assert.deepEqual(I.bindSteps({ exists: true, cwd: undefined, vaultPath: "/v", name: "obsidian-v" }), [
		{ op: "readCwd" },
		{ op: "setCwdIfChanged", cwd: "/v" },
	]);
	assert.deepEqual(I.bindSteps({ exists: true, cwd: "/elsewhere", vaultPath: "/v", name: "obsidian-v" }), [{ op: "setCwd", cwd: "/v" }]);
	assert.deepEqual(I.bindSteps({ exists: true, cwd: "/v", vaultPath: "/v", name: "obsidian-v" }), []);
	for (const steps of [I.bindSteps({ exists: true, cwd: "/v", vaultPath: "/v", name: "x" }), I.bindSteps({ exists: false, cwd: undefined, vaultPath: "/v", name: "x" })])
		assert.ok(!steps.some((s) => s.op === "switch"), "插件不切换 daemon 的当前会话（并行隔离）");
});

test("本保管库会话的状态：运行中看会话自己的视图；等待审批只算本会话的待批（待批 → 任务 → 会话）；未绑定 → exists=false", () => {
	const session = { name: "obsidian-v", conversationId: 77 };
	const tasks = { 10: { conversationId: 77 }, 11: { conversationId: 5 } };
	assert.deepEqual(I.sessionStatus({ session: null, state: null }), { exists: false, busy: false, waiting: 0 });
	assert.deepEqual(I.sessionStatus({ session, state: { docs: {} }, pending: [], tasks }), { exists: true, busy: false, waiting: 0 });
	assert.equal(I.sessionStatus({ session, state: { docs: { "pi.live": { run: { taskId: 3 } } } }, tasks }).busy, true);
	const pending = [
		{ taskId: 10, state: "waiting" }, // 本会话、仍挂起
		{ taskId: 11, state: "waiting" }, // 别的会话的待批：不算
		{ taskId: 10, state: "ended" }, // 本会话但调用已不在
		{ state: "waiting" }, // 旧版条目：无坐标，不归任何会话
	];
	assert.equal(I.sessionStatus({ session, state: null, pending, tasks }).waiting, 1);
	assert.equal(I.sessionStateUrl("obsidian-v"), "/api/state?session=obsidian-v&light=1");
});

test("API 客户端：JSON 请求 / 响应、token 走 x-token、非 2xx 抛带 daemon 说明的 ApiError", async () => {
	const calls = [];
	const requestUrl = async (req) => {
		calls.push(req);
		if (req.url.endsWith("/api/sessions")) return { status: 200, text: JSON.stringify({ proto: 2, current: "a", sessions: [] }) };
		if (req.url.endsWith("/api/sessions")) return { status: 500, text: "boom" };
		if (req.url.endsWith("/api/approve")) return { status: 400, text: JSON.stringify({ error: "command 不能为空" }) };
		return { status: 404, text: "" };
	};
	let token = "";
	const api = I.makeApi({ requestUrl, baseUrl: "http://127.0.0.1:7699", getToken: () => token });
	const info = await api.get("/api/sessions");
	assert.equal(info.proto, 2);
	assert.equal(calls[0].method, "GET");
	assert.equal(calls[0].headers["x-token"], undefined, "没有 token 就不带 x-token");
	token = "s3cret";
	await api.post("/api/sessions", { action: "new", name: "x" });
	assert.equal(calls[1].headers["x-token"], "s3cret");
	assert.equal(calls[1].body, JSON.stringify({ action: "new", name: "x" }));
	await assert.rejects(() => api.post("/api/approve", { command: "" }), (e) => e.name === "ApiError" && e.status === 400 && /command 不能为空/.test(e.message));
	await assert.rejects(() => api.get("/api/nope"), (e) => e.status === 404 && /HTTP 404/.test(e.message));
});

test("连接结论与状态栏文案；SSE 地址按会话订阅、token 走查询参数", () => {
	assert.deepEqual(I.classifyConnection({ proto: 2, current: "a", sessions: [] }), { ok: true, current: "a", sessions: [] });
	assert.equal(I.classifyConnection({ proto: 3 }).ok, false);
	assert.match(I.classifyConnection({ proto: 3 }).detail, /v3/);
	assert.equal(I.classifyConnection(undefined).ok, false);
	assert.equal(I.statusText({ connected: false }), "Pi：未连接");
	assert.equal(I.statusText({ connected: true, busy: true }), "Pi：运行中");
	assert.equal(I.statusText({ connected: true, busy: true, waiting: true }), "Pi：等待审批", "等待审批优先于运行中");
	assert.equal(I.statusText({ connected: true }), "Pi：空闲");
	assert.equal(I.eventsUrl("http://127.0.0.1:7600", "", ""), "http://127.0.0.1:7600/api/events");
	assert.equal(I.eventsUrl("http://127.0.0.1:7600", "a b&c", "obsidian-v"), "http://127.0.0.1:7600/api/events?session=obsidian-v&token=a%20b%26c");
	assert.equal(I.eventsUrl("http://127.0.0.1:7600", "", "我的 保管库"), "http://127.0.0.1:7600/api/events?session=%E6%88%91%E7%9A%84%20%E4%BF%9D%E7%AE%A1%E5%BA%93");
	assert.equal(I.normalizeBaseUrl(" http://127.0.0.1:7699/// "), "http://127.0.0.1:7699");
	assert.equal(I.normalizeBaseUrl(""), "http://127.0.0.1:7600");
});

test("帧应用：首帧之前忽略；view 替换；entries 追加去重；live 只换 pi.live；docs 合并；session 等其余帧不改视图", () => {
	assert.equal(I.applyFrame(null, "entries", { entries: [] }), null);
	const v1 = I.applyFrame(null, "view", { conversation: { id: 7 }, docs: { a: 1 }, entries: [{ id: 1, kind: "pi.user" }] });
	assert.deepEqual(v1.docs, { a: 1 });
	const v2 = I.applyFrame(v1, "entries", { entries: [{ id: 1, kind: "pi.user" }, { id: 2, kind: "pi.assistant" }] });
	assert.deepEqual(v2.entries.map((e) => e.id), [1, 2], "与最后一条 id 相同的不重复");
	const v3 = I.applyFrame(v2, "live", { live: { run: { taskId: 3 } } });
	assert.deepEqual(v3.docs, { a: 1, "pi.live": { run: { taskId: 3 } } });
	const v4 = I.applyFrame(v3, "docs", { docs: { b: 2, "pi.live": { run: null } } });
	assert.deepEqual(v4.docs, { a: 1, b: 2, "pi.live": { run: null } });
	assert.equal(I.applyFrame(v4, "judge", {}), v4);
	assert.equal(I.applyFrame(v4, "session", { current: "x" }), v4, "session 帧不改视图（插件只看自己的会话）");
	assert.deepEqual(v1.entries, [{ id: 1, kind: "pi.user" }], "入参不被改");
});

test("run 分组（epoch / 转向）、尾部窗口、流式签名", () => {
	const u = (id, t) => ({ id, kind: "pi.user", model: [{ content: [{ type: "text", text: t }] }] });
	const a = (id, t) => ({ id, kind: "pi.assistant", model: [{ content: [{ type: "text", text: t }] }] });
	const tool = (id) => ({ id, kind: "pi.assistant", model: [{ content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }] }] });
	const res = (id) => ({ id, kind: "pi.tool-result", model: [{ toolCallId: "c1", toolName: "bash", isError: false, durationMs: 1200, content: [{ type: "text", text: "ok" }] }] });
	const groups = I.groupRuns([{ id: 9, head: "First entry…", kind: "pi.compaction" }, u(1, "hi"), tool(2), res(3), a(4, "done"), u(5, "more")]);
	assert.deepEqual(groups.map((g) => g.type), ["epoch", "run", "run"]);
	assert.equal(groups[1].entries.length, 4);
	assert.equal(groups[2].steer, false, "前一 run 有最终回答 → 普通提问");
	const steer = I.groupRuns([u(1, "hi"), tool(2), u(3, "actually")]);
	assert.equal(steer[1].steer, true, "前一 run 没有最终回答时的 user 条目是转向");
	assert.deepEqual(I.tailWindow([1, 2, 3, 4, 5], 3), { items: [3, 4, 5], hidden: 2 });
	assert.deepEqual(I.tailWindow([1, 2], 3), { items: [1, 2], hidden: 0 });
	assert.equal(I.liveSignature({ run: false }), "");
	const gen = (t) => I.liveSignature({ run: {}, generation: { attempt: 1, message: { content: [{ type: "text", text: t }] } } });
	assert.notEqual(gen("a"), gen("ab"));
	assert.equal(I.isFinalAnswer(a(1, "x")), true);
	assert.equal(I.isFinalAnswer(tool(1)), false);
});

test("工具卡片：状态 / 时长 / 命令摊开 / 输出尾巴 / 走秒，动态文本全部转义", () => {
	const now = Date.now();
	const ctx = { clock: { skew: 0, started: { c1: now - 65_000 } }, outputSeen: new Map(), now };
	const call = { type: "toolCall", id: "c1", name: "bash", arguments: { command: "echo <b>&'\"" } };
	const running = I.toolCardModel(call, null, { callId: "c1", name: "bash", status: "running", output: "" }, ctx);
	assert.equal(running.status, "running");
	assert.equal(running.elapsed[0], "已运行 1m05s");
	assert.ok(running.elapsed.includes("1m05s无输出"), running.elapsed.join("|"));
	const html = I.toolCardHtml(running);
	assert.ok(html.includes('class="tool-card running"') && html.includes("tc-elapsed") && html.includes("⏳ 已启动，尚无输出"));
	assert.ok(!html.includes("<b>"), "命令里的 HTML 被转义");
	assert.ok(html.includes("echo &lt;b&gt;&amp;&#39;&quot;"));
	const failed = I.toolCardModel(call, { id: 3, kind: "pi.tool-result", data: { diagnostics: [{ message: "exit 1 <x>" }] }, model: [{ isError: true, durationMs: 850, content: [{ type: "text", text: "y".repeat(2500) }] }] }, null, ctx);
	assert.equal(failed.status, "err");
	assert.equal(failed.durationMs, 850);
	assert.ok(failed.output.startsWith("…\n") && failed.output.length <= 2002);
	const h2 = I.toolCardHtml(failed);
	assert.ok(h2.includes("❌ 出错 · 850ms") && !h2.includes("tc-elapsed") && h2.includes("⚠ exit 1 &lt;x&gt;"));
	const write = I.toolCardModel({ id: "c9", name: "write", arguments: { path: "/v/a.md", content: "x" } }, null, null, ctx);
	assert.equal(write.path, "/v/a.md");
	assert.equal(write.status, "");
	assert.ok(I.toolCardHtml(write).includes("📄 /v/a.md"));
});

test("走秒钟：输出最近变长（approx 带 ≥）、bash 上限、skew；握手问题；按键决策与请求体", () => {
	const now = 1_000_000;
	const clock = { skew: 0, started: { c1: now - 4_000 } };
	const seen = new Map();
	I.trackOutputSeen(seen, [{ callId: "c1", output: "partial" }], now);
	assert.deepEqual(seen.get("c1"), { len: 7, at: now, approx: true }, "加载时已有输出：从现在起算");
	I.trackOutputSeen(seen, [{ callId: "c1", output: "partial!" }], now + 1500);
	assert.deepEqual(seen.get("c1"), { len: 8, at: now + 1500, approx: false });
	const p = I.elapsedParts({ callId: "c1", name: "bash", status: "running", output: "partial!" }, { timeout: 260 }, clock, seen, now + 1500 + 3100);
	assert.deepEqual(p, ["已运行 8s", "3s无输出", "上限 4m20s"], "输出变长后从那一刻起算，不带 ≥");
	assert.deepEqual(I.elapsedParts({ callId: "c1", name: "bash", status: "running", output: "partial" }, {}, clock, new Map([["c1", { len: 7, at: now, approx: true }]]), now + 3100), ["已运行 7s", "≥3s无输出"], "加载时已有输出：只能从现在起算，带 ≥");
	I.trackOutputSeen(seen, [], now + 2000);
	assert.equal(seen.size, 0, "不在槽里的清掉");
	assert.deepEqual(I.elapsedParts({ callId: "c1", name: "bash", status: "running", output: "" }, {}, clock, seen, now + 4000), ["已运行 8s", "8s无输出"]);
	assert.deepEqual(I.elapsedParts({ callId: "nope", name: "bash", status: "running", output: "" }, {}, clock, seen, now), [], "没有起点信息就不显示");
	const c2 = I.applyToolClock({ skew: 0, started: {} }, { now: now + 100, slots: { c2: now - 10 } }, now);
	assert.equal(c2.skew, 100);
	assert.equal(c2.started.c2, now - 10);
	assert.equal(I.fmtDur(850), "850ms");
	assert.equal(I.fmtDur(65_000), "1m05s");
	assert.equal(I.handshakeIssue({ proto: 2, session: "s" }, "s"), null);
	assert.match(I.handshakeIssue({ proto: 3 }, "s"), /v3/);
	assert.match(I.handshakeIssue({ proto: 2, session: "other" }, "s"), /other/);
	assert.match(I.handshakeIssue(null, "s"), /格式/);
	assert.equal(I.keyDecision({ key: "Enter", shiftKey: false, metaOrCtrl: false }), "send");
	assert.equal(I.keyDecision({ key: "Enter", shiftKey: true, metaOrCtrl: false }), "newline");
	assert.equal(I.keyDecision({ key: "Enter", shiftKey: false, metaOrCtrl: true }), "steer");
	assert.equal(I.keyDecision({ key: "a", shiftKey: false, metaOrCtrl: false }), "none");
	assert.deepEqual(I.askBody({ content: "x", decision: "send", busy: true, session: "s" }), { session: "s", content: "x", whenBusy: "followUp" });
	assert.deepEqual(I.askBody({ content: "x", decision: "steer", busy: true, session: "s" }), { session: "s", content: "x", whenBusy: "steer" });
	assert.equal(I.askBody({ content: "x", decision: "steer", busy: false, session: "s" }).whenBusy, "followUp", "不忙时转向等同发送");
	assert.equal(I.sessionStateUrl("s", false), "/api/state?session=s");
});

test("上下文与通知（issue #179）：提问 / 选区文案、最后回答、通知决策、本会话待批", () => {
	const note = I.askAboutNote({ path: "docs/a.md", question: "  这篇讲了什么？ " });
	assert.ok(note.includes("`docs/a.md`") && note.includes("read") && note.endsWith("这篇讲了什么？"), note);
	const sel = I.askAboutSelection({ path: "docs/a.md", selection: "第一行\r\n第二行\n\n", request: "翻译成英文" });
	assert.ok(sel.includes("`docs/a.md`") && sel.includes("```markdown\n第一行\n第二行\n```") && sel.endsWith("要求：翻译成英文"), sel);
	assert.ok(I.askAboutSelection({ path: "x.md", selection: "```js\nx\n```", request: "r" }).includes("````markdown"), "选区里有 ``` 时用更长的围栏");
	const a = (id, t) => ({ id, kind: "pi.assistant", model: [{ content: [{ type: "text", text: t }] }] });
	const tool = (id) => ({ id, kind: "pi.assistant", model: [{ content: [{ type: "toolCall", id: "c", name: "read", arguments: {} }] }] });
	assert.equal(I.lastAnswer({ entries: [a(1, "old"), tool(2), a(3, "new")] }), "new");
	assert.equal(I.lastAnswer({ entries: [a(1, "before"), { id: 2, head: "x", kind: "pi.compaction" }, tool(3)] }), null, "不越过上下文边界，边界后没有回答就是没有");
	assert.equal(I.lastAnswer({ entries: [a(1, "before"), { id: 2, head: "x", kind: "pi.compaction" }, a(3, "after")] }), "after");
	assert.equal(I.lastAnswer(null), null);
	assert.equal(I.answerPreview("a  b\n\nc"), "a b c");
	assert.equal(I.answerPreview("x".repeat(200)).length, 121);
	assert.equal(I.noticeDecision({ type: "finished", notify: true }), true);
	assert.equal(I.noticeDecision({ type: "finished", notify: false }), false, "通知关了一律不打扰");
	assert.equal(I.noticeDecision({ type: "waiting", notify: true }), true);
	assert.equal(I.noticeDecision({ type: "failed", reason: "aborted", notify: true }), false, "用户主动的中止不打扰");
	assert.equal(I.noticeDecision({ type: "failed", reason: "reset", notify: true }), false);
	assert.equal(I.noticeDecision({ type: "failed", reason: "empty-answer", notify: true }), true);
	assert.equal(I.noticeDecision({ type: "failed", reason: null, notify: true }), false);
	const session = { name: "s", conversationId: 77 };
	const pending = [{ command: "rm -rf a", taskId: 10, state: "waiting" }, { command: "rm -rf b", taskId: 11, state: "waiting" }, { command: "old", state: "legacy" }];
	const tasks = { 10: { conversationId: 77 }, 11: { conversationId: 5 } };
	assert.deepEqual(I.sessionApprovals({ session, pending, tasks }).map((p) => p.command), ["rm -rf a"], "只算本会话的待批");
	assert.deepEqual(I.sessionApprovals({ session: null, pending, tasks }), []);
	assert.equal(I.sessionStatus({ session, state: null, pending, tasks }).waiting, 1);
});

test("通知的转移决策：完成 / 异常结束 / 新待批各发一条；用户中止（aborted / reset）既不打扰也不算「回答完成」；通知关则全不发", () => {
	const base = { prevBusy: true, busy: false, failure: null, prevWaiting: 0, waiting: 0, answer: "答案", firstWaiting: undefined, notify: true };
	assert.deepEqual(I.transitionNotices(base).map((n) => n.type), ["finished"]);
	assert.match(I.transitionNotices(base)[0].text, /回答完成：答案/);
	assert.deepEqual(I.transitionNotices({ ...base, failure: "turn_limit" }).map((n) => [n.type, n.text]), [["failed", "⚠ 本轮以「turn_limit」结束"]]);
	assert.deepEqual(I.transitionNotices({ ...base, failure: "aborted" }), [], "用户主动的中止：不弹任何通知");
	assert.deepEqual(I.transitionNotices({ ...base, failure: "reset" }), []);
	assert.equal(I.transitionNotices({ ...base, answer: null })[0].text, "✅ 回答完成：（无文本回答）");
	assert.deepEqual(I.transitionNotices({ ...base, prevBusy: false, busy: false }), [], "没经历忙 → 闲不算完成（如面板刚打开）");
	const w = { command: "rm -rf x" };
	assert.deepEqual(I.transitionNotices({ ...base, prevBusy: false, busy: true, waiting: 1, firstWaiting: w }).map((n) => [n.kind, n.item]), [["approval", w]]);
	assert.deepEqual(I.transitionNotices({ ...base, prevBusy: false, busy: true, prevWaiting: 1, waiting: 1 }), [], "待批数没增加不重复通知");
	assert.deepEqual(I.transitionNotices({ ...base, notify: false, waiting: 1, firstWaiting: w }), []);
});

test("SessionStream：SSE 被拒绝（CLOSED）立即退回轮询；轮询期间每 60s 重试一次 SSE；重试成功回到流式；stop 后关闭", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const created = [];
	class FakeEventSource {
		constructor(url) {
			this.url = url;
			this.readyState = 0;
			created.push(this);
			setTimeout(() => {
				// 第 1 次：被拒绝（CLOSED）；第 2 次：握手成功
				if (created.length === 1) {
					this.readyState = 2;
					this.onerror?.();
				} else {
					this.readyState = 1;
					this.onopen?.();
				}
			}, 1);
		}
		addEventListener() {}
		close() {
			this.closed = true;
		}
	}
	const polls = [];
	const frames = [];
	const states = [];
	const stream = new I.SessionStream({
		EventSource: FakeEventSource,
		fetchJson: async (path) => {
			polls.push(path);
			return { view: { entries: [{ id: polls.length }] } };
		},
		baseUrl: "http://127.0.0.1:7600",
		token: "",
		session: "obsidian-v",
		onFrame: (name, data) => frames.push([name, data]),
		onState: (state, detail) => states.push([state, detail]),
	});
	stream.start();
	t.mock.timers.tick(10);
	assert.equal(stream.mode, "poll", "CLOSED → 立即退回轮询（不等第二次失败）");
	assert.match(states.at(-1)[1], /被拒绝/);
	assert.equal(created[0].url, "http://127.0.0.1:7600/api/events?session=obsidian-v");
	await new Promise((r) => setImmediate(r)); // 首次轮询完成、下一次定时器已排上
	for (let i = 0; i < 5; i++) {
		t.mock.timers.tick(5000);
		await new Promise((r) => setImmediate(r)); // 冲刷轮询链路里的 await
	}
	assert.equal(polls.length, 6, "首次立即轮询一次，之后每 5s 一次");
	assert.ok(polls.every((p) => p === "/api/state?session=obsidian-v"), "轮询拉全量视图");
	assert.equal(frames.filter(([n]) => n === "view").length, 6);
	for (let i = 0; i < 7; i++) {
		t.mock.timers.tick(5000);
		await new Promise((r) => setImmediate(r)); // 冲刷轮询链路里的 await
	}
	t.mock.timers.tick(10);
	assert.equal(created.length, 2, "第 12 次轮询后重建 EventSource");
	assert.equal(stream.mode, "sse");
	assert.equal(stream.opened, true);
	assert.ok(states.some(([s]) => s === "open"));
	const pollsBefore = polls.length;
	t.mock.timers.tick(60_000);
	assert.equal(polls.length, pollsBefore, "回到流式后不再轮询");
	stream.stop();
	assert.equal(created[1].closed, true);
});

test("模型与思考档位（issue #196）：目录 → 选项、当前模型定位、档位选项、换模型时的档位处理、标签", () => {
	const payload = {
		source: "zai via ~/.pi/agent/models.json",
		default: { provider: "zai", modelId: "glm-5.4" },
		providers: [
			{ id: "zai", name: "zai-coding-cn", models: [
				{ id: "glm-5.4", name: "GLM-5.4", reasoning: true, contextWindow: 1000000, thinkingLevels: ["low", "high", "max"] },
				{ id: "glm-4.6v", name: "GLM-4.6V", reasoning: true, contextWindow: 128000, thinkingLevels: ["off", "minimal", "low", "medium", "high"] },
				null,
			] },
			{ id: "other", name: "Other", models: [{ id: "plain", name: "Plain", reasoning: false }] },
		],
		models: [{ id: "ignored-flat-list" }],
	};
	const catalog = I.modelCatalogFrom(payload);
	assert.equal(catalog.source, "zai via ~/.pi/agent/models.json");
	assert.equal(I.modelCatalogFrom(null), null);
	assert.equal(I.modelCatalogFrom({ providers: [] }), null);
	assert.equal(I.modelCatalogFrom({ providers: [{ id: "x" }] }), null, "providers 没有 models 数组不算目录");
	const opts = I.modelOptions(catalog);
	assert.deepEqual(opts.map((o) => o.value), ["zai/glm-5.4", "zai/glm-4.6v", "other/plain"]);
	assert.equal(opts[0].label, "zai-coding-cn / GLM-5.4");
	assert.deepEqual(opts[2].thinkingLevels, [], "没有档位概念的模型");
	const agent = { model: { provider: "zai", modelId: "glm-5.4" }, thinkingLevel: "high" };
	assert.equal(I.currentModelOption(catalog, agent)?.value, "zai/glm-5.4");
	assert.equal(I.currentModelOption(catalog, { model: { provider: "gone", modelId: "x" } }), null);
	assert.deepEqual(I.thinkingOptions(catalog, agent), ["low", "high", "max"]);
	assert.deepEqual(I.thinkingOptions(catalog, { ...agent, thinkingLevel: "weird" }), ["weird", "low", "high", "max"], "当前档位不在列表里也列出来，能切走");
	// 换模型：当前档位被支持就保留；否则新模型的最高档；没有档位概念就清空
	assert.equal(I.thinkingAfterModelChange("high", opts[0]), "high");
	assert.equal(I.thinkingAfterModelChange("max", opts[1]), "high", "glm-4.6v 没有 max → 最高档 high");
	assert.equal(I.thinkingAfterModelChange(null, opts[1]), "high");
	assert.equal(I.thinkingAfterModelChange("high", opts[2]), null);
	assert.equal(I.thinkingAfterModelChange("high", null), null);
	assert.equal(I.agentModelLabel(agent), "glm-5.4 · high");
	assert.equal(I.agentModelLabel({ model: { modelId: "m" } }), "m");
	assert.equal(I.agentModelLabel(null), "—");
});

test("静态检查：`new (obsidian.X(args))` 这种写法会先不带 new 调用构造器（设置页一打开就崩，#177 起的 bug），不得出现", () => {
	const src = readFileSync(new URL("../tools/obsidian-plugin/main.js", import.meta.url), "utf8");
	const bad = [...src.matchAll(/new \((obsidian\.[A-Za-z]+)\(([^()]*)\)\)/g)].map((m) => m[0]);
	assert.deepEqual(bad, [], bad.join("\n"));
	// 正确形式：构造器表达式加括号、参数在外
	assert.ok(src.includes("new (obsidian.Setting)(containerEl)"));
	assert.ok(src.includes("new (obsidian.Notice)("));
});

test("归档区（issue #199）：边界 = 最新分隔线的 head（活跃段首条）；没有分隔线没有归档；会话 / 边界变了作废；分页前插去重；下一次 before", () => {
	const marker = { id: 60, head: 50, kind: "pi.compaction" };
	const view = { conversation: { id: 7 }, entries: [{ id: 50, kind: "pi.assistant" }, { id: 51, kind: "pi.user" }, marker, { id: 61, kind: "pi.user" }] };
	assert.equal(I.archiveBoundary(view), 50, "分隔线在视图中部：边界是它的 head，不是它自己的 id");
	assert.equal(I.archiveBoundary({ conversation: { id: 7 }, entries: [{ id: 1, kind: "pi.user" }] }), null, "没有分隔线就没有归档");
	assert.equal(I.archiveBoundary({ conversation: { id: 7 }, entries: [{ id: 5, head: 0, kind: "pi.compaction" }] }), null, "非法 head 忽略");
	assert.equal(I.archiveBoundary(null), null);
	assert.equal(I.archiveBoundary({ entries: [] }), null);
	const a0 = { conv: 7, before: 50, entries: [], hasMore: true, loading: false };
	assert.equal(I.archiveValid(a0, view), true);
	assert.equal(I.archiveValid(a0, { ...view, conversation: { id: 8 } }), false, "换会话作废");
	assert.equal(I.archiveValid(a0, { ...view, entries: [...view.entries, { id: 70, head: 61, kind: "pi.compaction" }] }), false, "出现新的分隔线（边界前移）作废");
	assert.equal(I.archiveValid(null, view), false);
	assert.equal(I.archiveNextBefore(a0), 50, "还没加载过：从边界开始");
	const page1 = { before: 50, items: [{ id: 48, kind: "pi.user" }, { id: 49, kind: "pi.assistant" }], hasMore: true };
	const a1 = I.mergeArchive({ ...a0, loading: true }, page1);
	assert.deepEqual(a1.entries.map((e) => e.id), [48, 49]);
	assert.equal(a1.hasMore, true);
	assert.equal(a1.loading, false);
	assert.equal(a0.entries.length, 0, "入参不改");
	assert.equal(I.archiveNextBefore(a1), 48, "下一次从已加载的首条开始");
	const a2 = I.mergeArchive(a1, { items: [{ id: 46, kind: "pi.user" }, { id: 47, kind: "pi.assistant" }, { id: 48, kind: "pi.user" }, null], hasMore: false });
	assert.deepEqual(a2.entries.map((e) => e.id), [46, 47, 48, 49], "前插 + 按 id 去重 + 丢坏条目");
	assert.equal(a2.hasMore, false);
	assert.deepEqual(I.mergeArchive(a0, { items: [], hasMore: false }).entries, [], "一页都没有：空归档、已是最早");
});

test("回答里的链接分类（issue #200）：internal-link 用 data-href（可含 #子路径）；external-link / http(s) 为外链；其余带 href 的为 other；非 <a> 为 null", () => {
	const a = (attrs) => ({ tagName: "A", className: attrs.class ?? "", dataset: attrs.dataset ?? {}, attributes: attrs.attrs ?? {}, getAttribute(name) { return this.attributes[name] ?? null; } });
	assert.deepEqual(I.classifyLink(a({ class: "internal-link", dataset: { href: "pdh-link-test#标题" }, attrs: { href: "pdh-link-test#标题" } })), { kind: "internal", target: "pdh-link-test#标题" });
	assert.deepEqual(I.classifyLink(a({ class: "internal-link", attrs: { href: "note.md" } })), { kind: "internal", target: "note.md" }, "没有 data-href 时退回 href");
	assert.deepEqual(I.classifyLink(a({ class: "external-link", attrs: { href: "https://example.com/x" } })), { kind: "external", target: "https://example.com/x" });
	assert.deepEqual(I.classifyLink(a({ attrs: { href: "http://a.b/c" } })), { kind: "external", target: "http://a.b/c" }, "裸 http 链接也按外链");
	assert.deepEqual(I.classifyLink(a({ attrs: { href: "/abs/path" } })), { kind: "other", target: "/abs/path" });
	assert.equal(I.classifyLink(a({})), null, "没有 href 不算链接");
	assert.equal(I.classifyLink({ tagName: "SPAN", className: "internal-link", dataset: { href: "x" } }), null, "只认 <a>");
	assert.equal(I.classifyLink(null), null);
	assert.equal(I.classifyLink("a"), null);
});

test("/ 命令面板（issue #201）：参数拆分与模板展开（与 Web UI 同义）、光标处命令前缀、候选过滤、发送时解析", () => {
	assert.deepEqual(I.parseCommandArgs('a "b c" d\'e\''), ["a", "b c", "de"]);
	assert.deepEqual(I.parseCommandArgs("  x   y "), ["x", "y"]);
	assert.deepEqual(I.parseCommandArgs(""), []);
	assert.equal(I.substituteArgs("回复 $ARGUMENTS 的事", ["a", "b"]), "回复 a b 的事");
	assert.equal(I.substituteArgs("第一 $1 第二 $2 缺 $3", ["一"]), "第一 一 第二  缺 ");
	assert.equal(I.substituteArgs("全部 $@ 切片 ${@:2}", ["a", "b", "c"]), "全部 a b c 切片 b c");
	assert.equal(I.substituteArgs("默认 ${1:-x} 和 ${ARGUMENTS:-y}", []), "默认 x 和 y");
	assert.equal(I.substituteArgs("${@:2:1}", ["a", "b", "c"]), "b");
	assert.equal(I.substituteArgs("无占位 $ARGUMENTSX $10", ["a"]), "无占位 aX ", "与 Web UI 的正则逐字相同：$ARGUMENTS 后紧跟的字符不算占位符的一部分");
	assert.deepEqual(I.commandPrefix("/mo", 3), { start: 0, end: 3, token: "mo" });
	assert.equal(I.commandPrefix("hello /mo", 9), null, "命令只在行首识别（与 Web UI 同义）");
	assert.equal(I.commandPrefix("/model x", 9), null, "已有空格：不再匹配");
	assert.equal(I.commandPrefix("a/b", 3), null);
	assert.equal(I.commandPrefix("", 0), null);
	assert.equal(I.commandPrefix("/", 1)?.token, "", "刚敲入斜杠：空 token");
	assert.equal(I.commandPrefix("第一行\n/c", 6).start, 4, "多行：以光标所在行计");
	const cmds = [
		{ kind: "custom", name: "review", body: "审阅 $1", description: "审阅", source: "user" },
		{ kind: "host", name: "model", description: "切换模型" },
		{ kind: "host", name: "approve", description: "批准" },
		{ kind: "custom", name: "summarize", body: "总结 $ARGUMENTS", description: "总结" },
	];
	assert.deepEqual(I.commandCandidates("", cmds).map((c) => c.name), ["approve", "model", "review", "summarize"], "空 token 全列：host 在前");
	assert.deepEqual(I.commandCandidates("m", cmds).map((c) => c.name), ["model", "summarize"], "前缀或包含");
	assert.deepEqual(I.commandCandidates("zzz", cmds), []);
	assert.deepEqual(I.resolveCommand("/model", cmds), { kind: "host", name: "model", args: "", command: cmds[1] });
	assert.deepEqual(I.resolveCommand("/approve rm -rf x", cmds), { kind: "host", name: "approve", args: "rm -rf x", command: cmds[2] });
	const r = I.resolveCommand("/review 这篇笔记", cmds);
	assert.equal(r.kind, "custom");
	assert.equal(r.content, "审阅 这篇笔记");
	assert.equal(I.resolveCommand("/summarize", cmds).content, "总结");
	assert.equal(I.resolveCommand("/nope x", cmds).kind, "unknown");
	assert.equal(I.resolveCommand("普通 /model 文本", cmds).kind, "plain");
	assert.equal(I.resolveCommand("  普通提问\n", cmds).content, "  普通提问\n", "原文发送，不改写");
});

test("编辑笔记的 diff 与回滚（issue #203）：diff 拆行与 HTML（转义 / 截断）、可回滚目标、编辑前快照的挑选", () => {
	const rows = I.diffRows("--- a/x.md\n+++ b/x.md\n@@ -1,2 +1,2 @@\n line1\n-line2\n+LINE2\n\n line3");
	assert.deepEqual(rows.map((r) => r.kind + ":" + r.text), ["meta:--- a/x.md", "meta:+++ b/x.md", "meta:@@ -1,2 +1,2 @@", "ctx:line1", "del:line2", "add:LINE2", "ctx:line3"], "空行跳过，+ / - / 上下文 / 头分开");
	const html = I.diffHtml(rows);
	assert.ok(html.includes('class="dl add">+ LINE2<') && html.includes('class="dl del">- line2<') && html.includes('class="dl meta">@@ -1,2 +1,2 @@<'));
	assert.ok(!I.diffHtml(I.diffRows("a\n-b\n+c <x>")).includes("<x>"), "转义");
	const many = I.diffHtml(Array.from({ length: 450 }, (_, i) => ({ kind: "ctx", text: "l" + i })));
	assert.ok(many.includes("还有 50 行") && !many.includes("l449"));
	const result = { id: 9, kind: "pi.tool-result", model: [{ toolCallId: "c", toolName: "edit", isError: false, timestamp: 1796390000000, details: { diff: "-a\n+b" }, content: [] }] };
	assert.deepEqual(I.editTarget({ name: "edit", arguments: { path: "notes/a.md" } }, result), { path: "notes/a.md", beforeTs: 1796390000000, diff: "-a\n+b", diffRows: [{ kind: "del", text: "a" }, { kind: "add", text: "b" }] });
	assert.equal(I.editTarget({ name: "write", arguments: { path: "n.md" } }, result).diff, "-a\n+b");
	assert.equal(I.editTarget({ name: "edit", _entryTs: 1796389990000, arguments: { path: "n.md" } }, result).beforeTs, 1796389990000, "优先用发起调用的 assistant 条目时间：文件恢复可能在结果落账前就拍了改后版本");
	assert.equal(I.editTarget({ name: "edit", _entryTs: "bad", arguments: { path: "n.md" } }, result).beforeTs, 1796390000000, "_entryTs 不合法退回结果时间");
	assert.equal(I.editTarget({ name: "write", arguments: { path: "n.md" } }, { model: [{ isError: true }] }), null, "出错的结果不可回滚");
	assert.equal(I.editTarget({ name: "bash", arguments: { path: "n.md" } }, result), null);
	assert.equal(I.editTarget({ name: "edit", arguments: { path: "" } }, result), null, "没有 path");
	assert.equal(I.editTarget(null, result), null);
	const m = I.toolCardModel({ name: "edit", arguments: { path: "notes/a.md" } }, result, null, { clock: { skew: 0, started: {} }, outputSeen: new Map() });
	assert.ok(m.path === "notes/a.md" && I.toolCardHtml(m).includes('data-rollback="notes/a.md"') && I.toolCardHtml(m).includes("tc-diff"), "卡片带 diff 与回滚按钮");
	const snaps = [{ path: "n.md", ts: 100, data: "v1" }, { path: "n.md", ts: 300, data: "v3" }, { path: "n.md", ts: 200, data: "v2" }, { path: "other.md", ts: 250, data: "x" }];
	assert.equal(I.pickSnapshot(snaps, 250, "n.md")?.data, "v2", "编辑前最近的一份（限定 path）");
	assert.equal(I.pickSnapshot(snaps, 250)?.data, "x", "不限定 path 就是所有记录里最近的");
	assert.equal(I.pickSnapshot(snaps, 300, "n.md")?.data, "v3");
	assert.equal(I.pickSnapshot(snaps, 99, "n.md"), null, "编辑前没有快照");
	assert.equal(I.pickSnapshot(snaps, null, "n.md")?.data, "v3", "时间未知：最新一份");
	assert.equal(I.pickSnapshot([{ path: "n.md", ts: "x", data: "bad" }], null), null, "坏记录忽略");
	assert.equal(I.pickSnapshot([{ path: "n.md", ts: 10, data: "orig" }, { path: "n.md", ts: 20, data: "modified" }], 30, "n.md", { excludeContent: "modified" })?.data, "orig", "跳过与当前内容相同的快照（同名文件重建后旧快照可能就是改后的样子）");
	assert.equal(I.pickSnapshot([{ path: "n.md", ts: 10, data: "modified" }], 30, "n.md", { excludeContent: "modified" }), null, "全都一样就没得回滚");
	assert.equal(I.pickSnapshot([{ path: "n.md", ts: 10, data: "a" }], 30, "n.md", { excludeContent: null })?.data, "a", "不传当前内容就不排除");
});

test("一键启动 daemon（issue #204）：启动计划（托管环境拒绝 / 未填仓库 / 命令为空 / 登录 shell）、输出摘要", () => {
	assert.deepEqual(I.startPlan({ hostedBy: "123", repoPath: "/r", command: "node host.js serve" }), { ok: false, reason: "hosted", detail: "当前进程由 host daemon 托管（PI_DURABLE_HOSTED_BY=123），不能从托管环境里再起一个 daemon" });
	assert.equal(I.startPlan({ repoPath: "  ", command: "x" }).reason, "no-repo");
	assert.equal(I.startPlan({ repoPath: "/r", command: "" }).reason, "no-command");
	const p = I.startPlan({ repoPath: " /r/ ", command: "PI_DURABLE_DATA_DIR=/tmp/d node host.js serve 7699", shell: "/bin/zsh", platform: "darwin" });
	assert.equal(p.ok, true);
	assert.equal(p.file, "/bin/zsh");
	assert.equal(p.cwd, "/r/");
	assert.equal(p.logFile, "/tmp/d/plugin-start.log", "命令里带 PI_DURABLE_DATA_DIR：日志随数据目录走");
	assert.deepEqual(p.args, ["-lc", "mkdir -p '/tmp/d' && (PI_DURABLE_DATA_DIR=/tmp/d node host.js serve 7699) >> '/tmp/d/plugin-start.log' 2>&1"], "子 shell 里跑（不能用 exec：exec 后不能带环境变量前缀）；输出重定向到文件而不是管道");
	const plain = I.startPlan({ repoPath: "/r", command: "node host.js serve", platform: "darwin" });
	assert.equal(plain.logFile, "/r/data/plugin-start.log", "没带环境变量：仓库 data/");
	assert.equal(plain.args[1], "mkdir -p '/r/data' && (node host.js serve) >> '/r/data/plugin-start.log' 2>&1");
	assert.equal(I.startPlan({ repoPath: "/r", command: 'PI_DURABLE_DATA_DIR="/q/dir with space/" node host.js serve', platform: "darwin" }).logFile, "/q/dir with space/plugin-start.log", "引号写法也认");
	const w = I.startPlan({ repoPath: "C:/r", command: "node host.js serve", platform: "win32" });
	assert.ok(w.file === "cmd.exe" && w.args[0] === "/c" && w.args[1].includes('>> "C:/r/data/plugin-start.log" 2>&1') && w.logFile === "C:/r/data/plugin-start.log", JSON.stringify(w.args));
	assert.equal(I.logTail("a\n" + "x".repeat(500)).length, 401, "日志尾巴截断");
	assert.equal(I.logTail("\u001b[31mred\u001b[0m\n"), "red", "去颜色、去尾部空白");
	assert.equal(I.logTail(""), "");
	assert.equal(I.startPlan({ repoPath: "/r", command: "x", platform: "linux" }).file, "/bin/sh", "没有 SHELL 时用 /bin/sh");
	const w0 = I.startPlan({ repoPath: "/r", command: "x", platform: "win32" });
	assert.equal(w0.file, "cmd.exe");
	assert.equal(w0.args[0], "/c");
	assert.ok(w0.args[1].includes("(x) >>") && w0.args[1].includes('mkdir "/r/data"'), w0.args[1]);
	assert.equal(I.startupErrorSummary("a\n[serve] 已监听\nError: lock held by pid 42\n\n"), "Error: lock held by pid 42");
	assert.equal(I.startupErrorSummary("\u001b[31mred\u001b[0m line\n").includes("\u001b"), false, "去掉 ANSI 颜色");
	assert.equal(I.startupErrorSummary("x".repeat(200)).length, 161);
	assert.equal(I.startupErrorSummary(""), "");
	assert.equal(I.START_WAIT.maxMs >= 10_000, true);
});

test("轮次折叠：尾部窗口按条目裁、轮次按整轮算（跨窗口的轮次 firstId / 编号不变）；头部模型（预览 / 统计 / 时间）；展开状态（点头部 / 全部 / 最新一轮自动展开且用户收起的不反弹）", () => {
	const u = (id, t, ts) => ({ id, kind: "pi.user", model: [{ content: [{ type: "text", text: t }], timestamp: ts }] });
	const a = (id, t) => ({ id, kind: "pi.assistant", model: [{ content: [{ type: "text", text: t }] }] });
	const tool = (id, cid) => ({ id, kind: "pi.assistant", model: [{ content: [{ type: "toolCall", id: cid, name: "bash", arguments: {} }] }] });
	const res = (id, cid) => ({ id, kind: "pi.tool-result", model: [{ toolCallId: cid, toolName: "bash", isError: false, content: [] }] });
	// 尾部窗口：条目裁到窗口，轮次仍是整轮（firstId / 编号按活跃段里的先后）
	const entries = [u(1, "q1"), a(2, "a1"), u(3, "q2"), tool(4, "c1"), res(5, "c1"), u(6, "q3"), a(7, "a3")];
	const tg = I.tailGroups(entries, 10);
	assert.deepEqual(tg.groups.map((g) => [g.type, g.firstId, g.items.length, g.no]), [["run", 1, 2, 1], ["run", 3, 3, 2], ["run", 6, 2, 3]]);
	assert.equal(tg.hidden, 0);
	const cut = I.tailGroups(entries, 3); // 窗口 = [5, 6, 7]：第 2 轮被裁掉前半，firstId 仍是 3（否则它对不上展开状态）
	assert.deepEqual(cut.items.map((e) => e.id), [5, 6, 7]);
	assert.equal(cut.hidden, 4);
	assert.deepEqual(cut.groups.map((g) => [g.firstId, g.items.map((e) => e.id), g.no]), [[3, [5], 2], [6, [6, 7], 3]]);
	assert.deepEqual(I.tailGroups(entries, 1).groups.map((g) => [g.firstId, g.items.length]), [[6, 1]], "窗口里只有最后一条：仍属于第 3 轮");
	assert.deepEqual(I.tailGroups([], 60), { groups: [], items: [], hidden: 0 });
	const withEpoch = I.tailGroups([{ id: 60, head: 50, kind: "pi.compaction" }, u(61, "q"), a(62, "x")], 60);
	assert.deepEqual(withEpoch.groups.map((g) => [g.type, g.firstId, g.no]), [["epoch", 60, undefined], ["run", 61, 1]]);
	// 头部模型：markdown 拍平成一行预览、最终回答预览、统计、转向、提问时间（今天 / 今年 / 更早）
	const now = new Date(2026, 11, 5, 13, 30).getTime();
	const today = new Date(2026, 11, 5, 9, 5).getTime();
	const m = I.runHeadModel({ type: "run", firstId: 6, steer: false, entries: [u(6, "## 把 **这篇** `note.md` 总结\n\n```js\ncode\n```", today), a(7, "1. 第一点\n2. 第二点")] }, { no: 3, isOpen: true, now });
	assert.equal(m.prompt, "把 这篇 note.md 总结 [代码]", "代码块留标记、行内代码 / 强调只留文字、空白压成一行");
	assert.equal(m.answer, "1. 第一点 2. 第二点");
	assert.equal(m.turns, 1);
	assert.equal(m.tools, 0);
	assert.equal(m.time, "09:05");
	assert.equal(m.open, true);
	assert.equal(m.running, false);
	assert.ok(m.title.startsWith("把 这篇 note.md 总结 [代码]\n→ 1. 第一点 2. 第二点"), m.title);
	const m2 = I.runHeadModel({ type: "run", firstId: 1, steer: true, entries: [u(1, "q", new Date(2026, 0, 2, 8, 7).getTime()), tool(2, "c1"), tool(3, "c2"), res(4, "c1"), res(5, "c2"), a(6, "done")] }, { flags: ["too-many-tools"] });
	assert.deepEqual([m2.prompt, m2.answer, m2.turns, m2.tools, m2.steer, m2.time, m2.flags, m2.running], ["q", "done", 3, 2, true, "01-02 08:07", ["too-many-tools"], false]);
	assert.ok(m2.title.endsWith("\ntoo-many-tools"), "体检标记进悬停提示");
	const long = "很长".repeat(100);
	assert.equal(I.runHeadModel({ entries: [u(1, "很长".repeat(101)), a(2, long)] }).prompt.length, 201, "预览截断加省略号");
	assert.equal(I.runHeadModel({ entries: [u(1, long), a(2, long)] }).prompt.length, 200, "正好 200 字不截断（CSS 负责省略）");
	assert.equal(I.runHeadModel({ entries: [u(1, "q")] }).answer, null, "没有最终回答");
	assert.equal(I.runHeadModel({ entries: [u(1, "q"), tool(2, "c1")] }, { busy: true }).running, true);
	assert.equal(I.runHeadModel({ type: "run", firstId: 5, entries: [a(5, "x")] }).prompt, "（无用户输入）", "窗口裁掉了提问 / 本来就没有用户输入");
	assert.equal(I.runHeadModel({ type: "run", firstId: 5, entries: [a(5, "x", 1796446402)] }).time, "", "没有时间戳");
	assert.equal(I.fmtRunTime(new Date(2025, 11, 31, 23, 59).getTime(), now), "2025-12-31 23:59", "更早的年份带年份");
	assert.equal(I.fmtRunTime(1796446402, now), I.fmtRunTime(1796446402000, now), "秒级时间戳也认：与毫秒写法结果相同");
	assert.notEqual(I.fmtRunTime(1796446402, now), "");
	assert.equal(I.fmtRunTime("x", now), "");
	assert.equal(I.fmtRunTime(0, now), "");
	assert.equal(I.stripMd(null), "");
	assert.equal(I.runPreview("a".repeat(130), 10), "a".repeat(10) + "…");
	// 展开状态：最新一轮自动展开；点头部切换；全部展开 / 收起只动给的轮次；用户收起的最新一轮不反弹；新的一轮出现才再自动展开
	let fold = I.newFold();
	assert.deepEqual(fold, { expanded: new Set(), lastFirst: null, rev: 0 });
	fold = I.autoExpandLastRun(fold, tg.groups);
	assert.deepEqual(fold, { expanded: new Set(["6"]), lastFirst: "6", rev: 1 }, "最新一轮自动展开");
	assert.equal(I.autoExpandLastRun(fold, tg.groups), fold, "没变时原样返回");
	assert.deepEqual(I.autoExpandLastRun(null, []), I.newFold(), "没有轮次 / 没有状态也不出错");
	fold = I.toggleRunFold(fold, 1);
	assert.deepEqual([...fold.expanded], ["6", "1"]);
	assert.equal(fold.rev, 2);
	fold = I.toggleRunFold(fold, "6");
	assert.deepEqual([...fold.expanded], ["1"], "点头部收起最新一轮");
	assert.equal(I.autoExpandLastRun(fold, tg.groups), fold, "仍是最新一轮：不反弹（用户收起的）");
	// 一体按钮：有展开的就显示「全部收起」，全收着才是「全部展开」——按「没全展开就显示全部展开」的话，部分展开时明明有开着的却让你展开，
	// 想收起得点两次，和眼前对不上（用户报告的真实问题）
	const tog = (f, g) => I.foldToggleState(f, g);
	assert.deepEqual(tog(fold, tg.groups), { total: 3, open: 1, collapse: true, label: "全部收起", disabled: false }, "部分展开（只有最新一轮开着）→ 收起");
	fold = I.foldRuns(fold, tg.groups, true);
	assert.equal(tog(fold, tg.groups).label, "全部收起", "全部展开 → 收起");
	assert.deepEqual([...fold.expanded].sort(), ["1", "3", "6"]);
	fold = I.foldRuns(fold, [tg.groups[1]], false);
	assert.deepEqual([...fold.expanded].sort(), ["1", "6"], "只收起给的轮次");
	assert.equal(tog(fold, tg.groups).label, "全部收起");
	assert.deepEqual(tog(I.newFold(), tg.groups), { total: 3, open: 0, collapse: false, label: "全部展开", disabled: false }, "全收着 → 展开");
	assert.deepEqual(tog(I.newFold(), []), { total: 0, open: 0, collapse: false, label: "全部展开", disabled: true }, "没有轮次：不可用");
	assert.equal(tog(null, tg.groups).disabled, false, "没有状态也不出错");
	// 文字按看得见的轮次算（插件里传尾部窗口内的轮次）：只有藏着的轮次展开着、看得见的全收着 → 仍是「全部展开」，点了必有可见变化
	assert.equal(tog(I.foldRuns(I.newFold(), [{ type: "run", firstId: 8, entries: [] }], true), tg.groups).label, "全部展开", "只有藏着的展开着 → 按看得见的算：展开");
	assert.equal(tog(I.foldRuns(I.newFold(), [{ type: "run", firstId: 8, entries: [] }], true), tg.groups).open, 0);
	const groups4 = [...tg.groups, { type: "run", firstId: 8, entries: [u(8, "q4")] }];
	const fold2 = I.autoExpandLastRun(fold, groups4);
	assert.deepEqual([...fold2.expanded].sort(), ["1", "6", "8"], "新的一轮出现 → 自动展开它，之前的不动");
	assert.equal(fold2.lastFirst, "8");
	assert.deepEqual([...fold.expanded].sort(), ["1", "6"], "入参不改");
	// 归档区的轮次与当前视图的轮次共用一份状态：各自的「全部收起」互不影响
	const arch = [{ type: "run", firstId: 50, entries: [] }, { type: "epoch", entry: { id: 60 }, firstId: 60, entries: [] }, { type: "run", firstId: 61, entries: [] }];
	fold = I.foldRuns(fold, arch, true);
	assert.deepEqual([...fold.expanded].sort(), ["1", "50", "6", "61"], "epoch 不算轮次");
	assert.equal(tog(fold, arch).open, 2);
	assert.equal(tog(fold, arch).label, "全部收起");
	fold = I.foldRuns(fold, tg.groups, false);
	assert.deepEqual([...fold.expanded].sort(), ["50", "61"], "收起当前视图的轮次不动归档区");
	assert.deepEqual([tog(fold, arch).total, tog(fold, arch).open, tog(fold, arch).label], [2, 2, "全部收起"], "归档区按自己的轮次算");
});

test("dev.mjs 的 check 脚本（在 Obsidian 里执行的模板）代入占位符后语法合法：模板里的反引号 / 括号错误在这里就能发现，不用跑一遍真实 Obsidian", () => {
	const src = readFileSync(path.join(DIR, "dev.mjs"), "utf8");
	const between = (startMark, endMark) => {
		const s = src.indexOf(startMark);
		assert.ok(s >= 0, "找不到 " + startMark);
		const e = src.indexOf(endMark, s + startMark.length);
		assert.ok(e > s, "找不到 " + endMark);
		return src.slice(s + startMark.length, e);
	};
	const checks = between("const CHECKS = `", "})()`;") + "})()";
	const body = between("const result = await c.evaluate(`", "})()`);") + "})()"; // between 不含结束标记：闭合的 IIFE 补回来
	const code = new Function("base", "PROXY", "REPO", "CHECKS", "return `" + body + "`")("http://127.0.0.1:7699", "http://127.0.0.1:7698", "/repo", checks);
	assert.doesNotThrow(() => new Function(code)); // 只解析，不执行
	assert.ok(code.includes("pdh-run") && code.includes("全部展开"), "检查里含轮次折叠的断言");
});

test("图片附件与 @ 文件（issue #232 / #233）：附件规整（类型 / base64 / 大小 / 数量）、请求体、模型是否支持图片、图片块地址；@ 前缀识别、候选过滤排序、选中结果", () => {
	const png = "iVBORw0KGgo=";
	assert.equal(I.imageAttachmentCheck({ mimeType: "image/png", data: png }).ok, true);
	assert.match(I.imageAttachmentCheck({ mimeType: "image/bmp", data: png }).reason, /不支持/);
	assert.match(I.imageAttachmentCheck({ mimeType: "image/png", data: "不是base64" }).reason, /base64/);
	assert.match(I.imageAttachmentCheck({ mimeType: "image/png", data: png, count: 8 }).reason, /最多 8 张/);
	assert.equal(I.imageAttachmentCheck({ mimeType: "image/png", data: png, count: 7 }).ok, true);
	assert.equal(I.imageAttachmentCheck({ mimeType: "image/jpeg", data: "A".repeat(I.IMAGE_MAX_B64 + 1) }).ok, false, "超过 10MB");
	assert.deepEqual(I.askImages([{ mimeType: "image/png", data: png, name: "a.png" }, { mimeType: "image/jpeg", data: png }]), [{ mimeType: "image/png", data: png, filename: "a.png" }, { mimeType: "image/jpeg", data: png }]);
	assert.equal(I.bytesToBase64(new Uint8Array([1, 2, 3])), "AQID");
	assert.equal(I.bytesToBase64(new Uint8Array(0x9000).fill(65)).length, (0x9000 / 3) * 4, "分块拼接不爆栈");
	assert.equal(I.fmtImageSize(4096), "3KB");
	assert.equal(I.fmtImageSize(Math.round((1.5 * 1024 * 1024) / 0.75)), "1.5MB");
	const img = { mimeType: "image/png", data: png };
	assert.deepEqual(I.askBody({ content: "", decision: "send", busy: false, session: "s", images: [img] }), { session: "s", content: "", whenBusy: "followUp", images: [img] }, "只有图没有字也发（host 用占位）");
	assert.equal("images" in I.askBody({ content: "x", decision: "send", busy: false, session: "s", images: [] }), false, "没有附件不带 images 字段");
	const cat = I.modelCatalogFrom({ providers: [{ id: "z", name: "Z", models: [{ id: "v", input: ["text", "image"] }, { id: "t", input: ["text"] }, { id: "u" }] }] });
	assert.equal(I.modelAcceptsImages(cat, { model: { provider: "z", modelId: "v" } }), true);
	assert.equal(I.modelAcceptsImages(cat, { model: { provider: "z", modelId: "t" } }), false);
	assert.equal(I.modelAcceptsImages(cat, { model: { provider: "z", modelId: "u" } }), false, "目录里没写 input 按不支持");
	assert.equal(I.modelAcceptsImages(cat, { model: { provider: "z", modelId: "gone" } }), true, "目录里没有这个模型：不拦");
	assert.equal(I.modelAcceptsImages(null, null), true);
	assert.equal(I.entryImageUrl("http://h", "tok", 12, 0), "http://h/api/entry-image?id=12&block=0&token=tok");
	assert.equal(I.entryImageUrl("http://h", "", 12, 3), "http://h/api/entry-image?id=12&block=3");
	// @ 前缀：行首或空白后；已有空格不再匹配；多行按光标所在行
	assert.deepEqual(I.mentionPrefix("@read", 5), { start: 0, end: 5, token: "read" });
	assert.deepEqual(I.mentionPrefix("看 @docs/a", 9), { start: 2, end: 9, token: "docs/a" });
	assert.equal(I.mentionPrefix("a@b", 3), null, "@ 前面不是空白 / 行首");
	assert.equal(I.mentionPrefix("@ a", 3), null, "@ 后已有空格：不再匹配");
	assert.deepEqual(I.mentionPrefix("x@y @z", 6), { start: 4, end: 6, token: "z" }, "start 是 @ 的位置，不是前面的空白");
	assert.equal(I.mentionPrefix("@", 1)?.token, "", "刚敲入 @");
	assert.equal(I.mentionPrefix("邮件 a@b.com", 11), null);
	assert.equal(I.mentionPrefix("第一行\n@d", 6)?.start, 4, "多行按光标所在行");
	assert.equal(I.mentionPrefix("", 0), null);
	// 候选：空 token 按最近修改；名字子串 > 路径子串；同分文件夹排后
	const files = [
		{ path: "README.md", name: "README.md", mtime: 10, isFolder: false, ext: "md" },
		{ path: "docs/README.md", name: "README.md", mtime: 5, isFolder: false, ext: "md" },
		{ path: "docs/design/x.md", name: "x.md", mtime: 7, isFolder: false, ext: "md" },
		{ path: "assets/a.png", name: "a.png", mtime: 20, isFolder: false, ext: "png" },
		{ path: "docs", name: "docs", mtime: 0, isFolder: true, ext: "" },
	];
	assert.deepEqual(I.fileCandidates("", files).map((f) => f.path), ["assets/a.png", "README.md", "docs/design/x.md", "docs/README.md", "docs"]);
	assert.deepEqual(I.fileCandidates("read", files).map((f) => f.path), ["docs/README.md", "README.md"], "名字子串优先，同分按路径（localeCompare，不分大小写）");
	assert.deepEqual(I.fileCandidates("design", files).map((f) => f.path), ["docs/design/x.md"], "路径子串");
	assert.deepEqual(I.fileCandidates("zzz", files), []);
	assert.equal(I.fileCandidates("", files, I.substringMatch, 2).length, 2);
	assert.deepEqual(I.fileCandidates("plan", [{ path: "plan", name: "plan", isFolder: true, ext: "" }, { path: "notes/plan.md", name: "plan.md", isFolder: false, ext: "md" }]).map((f) => f.path), ["notes/plan.md", "plan"], "同分文件夹排后");
	assert.deepEqual(I.fileCandidates("a", [{ path: "a/x.md", name: "x.md", isFolder: false, ext: "md" }], (q, name, path) => (path.includes(q) ? { score: 5 } : null)), [{ path: "a/x.md", name: "x.md", isFolder: false, ext: "md" }], "匹配器可注入（Obsidian fuzzySearch）");
	assert.equal(I.vaultFileModel({ path: ".obsidian/x.json", name: "x.json", extension: "json" }), null, "隐藏目录跳过");
	assert.equal(I.vaultFileModel({ path: "a/.trash/b.md", name: "b.md", extension: "md" }), null);
	assert.deepEqual(I.vaultFileModel({ path: "a/b.md", name: "b.md", extension: "md", stat: { mtime: 3 } }), { path: "a/b.md", name: "b.md", mtime: 3, isFolder: false, ext: "md" });
	assert.equal(I.vaultFileModel({ path: "a", name: "a", children: [] }).isFolder, true, "文件夹没有 extension");
	assert.equal(I.vaultFileModel(null), null);
	// 选中：文件 / 文件夹 → 反引号相对路径；图片 → 附件
	assert.deepEqual(I.mentionPick(files[0]), { kind: "path", insert: "`README.md`" });
	assert.deepEqual(I.mentionPick(files[4]), { kind: "path", insert: "`docs/`" }, "文件夹以 / 结尾");
	assert.deepEqual(I.mentionPick(files[3]), { kind: "image", path: "assets/a.png", mimeType: "image/png" });
	assert.equal(I.mentionPick({ path: "x.JPG", ext: "jpg" }).mimeType, "image/jpeg");
	assert.equal(I.mentionPick({ path: "x.md", ext: "md" }).kind, "path");
});

test("多会话（issue #231）：按笔记分会话名（路径 slug、64 字符内、截断带哈希保唯一）、note 约定与归属过滤、新建会话名", () => {
	assert.equal(I.noteSessionName("asim-rt", "backends/rvcore-lpu/README.md"), "obsidian-asim-rt--backends-rvcore-lpu-readme.md");
	assert.equal(I.noteSessionName("asim-rt", "我的 笔记 #1.md"), "obsidian-asim-rt--1.md", "会话名只能 ASCII：中文被折叠掉，完整路径在 note 里（下拉显示 note）");
	assert.equal(I.noteSessionName("asim-rt", "///"), "obsidian-asim-rt--note", "路径全是分隔符 → note");
	for (const p of ["a.md", "x".repeat(300) + "/y.md", "中文/" + "很".repeat(100) + ".md", "a/b/c.md"]) assert.match(I.noteSessionName("asim-rt", p), I.SESSION_NAME_RE, p);
	assert.ok(I.noteSessionName("asim-rt", "x".repeat(300) + "/y.md").length <= 64);
	const longA = I.noteSessionName("asim-rt", "x".repeat(200) + "/a.md");
	const longB = I.noteSessionName("asim-rt", "x".repeat(200) + "/b.md");
	assert.notEqual(longA, longB, "截断后靠路径哈希区分");
	assert.ok(longA.endsWith("-" + I.hash8("x".repeat(200) + "/a.md")));
	assert.equal(I.hash8(""), "00001505", "空串 = 初值 5381 = 0x1505");
	assert.equal(I.slugPath("A/B c.MD"), "a-b-c.md");
	assert.equal(I.slugPath(""), "note");
	assert.equal(I.sessionNote("asim-rt", "README.md"), "obsidian · asim-rt · README.md");
	assert.equal(I.sessionNote("asim-rt", ""), "obsidian · asim-rt");
	assert.equal(I.sessionNoteDesc("obsidian · asim-rt · README.md"), "README.md");
	assert.equal(I.sessionNoteDesc("obsidian · asim-rt"), "");
	assert.equal(I.sessionNoteDesc("root conversation"), null, "不是本插件的 note");
	assert.equal(I.sessionNoteDesc(""), null);
	const sessions = [
		{ name: "default", note: "root conversation" },
		{ name: "research", note: "" },
		{ name: "obsidian-workspace", note: "obsidian · workspace" },
		{ name: "obsidian-workspace--sanwen-md", note: "obsidian · workspace · sanwen.md", createdAt: "2026-12-11T02:00:00Z" },
		{ name: "obsidian-asim-rt", note: "" }, // 老的保管库会话：没有 note，靠派生名认
		{ name: "obsidian-asim-rt--readme-md", note: "obsidian · asim-rt · README.md" },
		{ name: "obsidian-asim-rt-2", note: "obsidian · asim-rt · 自定义" },
		{ name: "obsidian-asim-rt-x", note: "别的插件建的" }, // 没 note 且不是派生名：不认
	];
	assert.deepEqual(I.vaultSessions(sessions, "asim-rt").map((x) => x.name), ["obsidian-asim-rt", "obsidian-asim-rt--readme-md", "obsidian-asim-rt-2"], "保管库会话在前，其余按 note 排；没 note 的只认派生名");
	assert.deepEqual(I.vaultSessions(sessions, "workspace").map((x) => x.name), ["obsidian-workspace", "obsidian-workspace--sanwen-md"]);
	assert.deepEqual(I.vaultSessions([], "asim-rt"), []);
	assert.deepEqual(I.vaultSessions(null, "asim-rt"), []);
	assert.equal(I.nextSessionName(sessions, "asim-rt"), "obsidian-asim-rt-3", "跳过已用的序号（-2 被「自定义」占了）");
	assert.equal(I.nextSessionName([], "asim-rt"), "obsidian-asim-rt-2");
	assert.match(I.nextSessionName([], "我的 保管库"), I.SESSION_NAME_RE);
});
