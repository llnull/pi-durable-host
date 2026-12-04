"use strict";
/*
 * Pi Durable Host — Obsidian 插件（薄客户端）。
 *
 * 定位：把当前保管库接到本机常驻的 host daemon。一个保管库对应 host 的一个会话（cwd = 保管库路径），
 * agent 用既有的 read / edit / bash 直接读写笔记；这里只负责提问、看过程、审批。
 *
 * 设计决定（与 docs/ARCHITECTURE.md 一致）：
 *   - 不含 agent 逻辑、不碰数据库、不复制模型配置：持久会话、工具、审批闸门、体检、可观测全部继承 host。
 *   - 与 Web UI 并行隔离：插件固定使用本保管库的会话，**不读也不改 daemon 的「当前会话」**，两边不互设跳转入口；
 *     host 提供按会话订阅的流与按会话参数的接口（issue #185）。两者只共享 daemon 本身：持久会话、工具、审批闸门、体检。
 *   - REST 走 Obsidian 的 requestUrl（主进程，不受 CORS 限制）；SSE 走 EventSource（daemon 已对
 *     app://obsidian.md 放行跨域）。
 *   - token 存 localStorage：data.json 在保管库里，可能被同步出去。
 *   - 零构建、单文件 CommonJS：纯逻辑以静态成员挂在导出的类上（__internals），node --test 直接加载测试；
 *     require("obsidian") 失败时只导出纯逻辑（测试环境）。
 */
let obsidian = null;
try {
	obsidian = require("obsidian");
} catch {
	/* 测试环境：只测纯逻辑 */
}

const PLUGIN_ID = "pi-durable-host";
const VIEW_TYPE = "pi-durable-host-panel";
const TOKEN_KEY = "pi-durable-host.token"; // localStorage
const SUPPORTED_PROTO = 2; // 与 lib/server.js 的 SERVER_PROTO 对应
const DEFAULT_SETTINGS = { baseUrl: "http://127.0.0.1:7600", sessionMode: "vault", sessionName: "", notify: true };

// ---------------------------------------------------------------------------
// 纯逻辑（全部经 __internals 导出，供 test/obsidian-plugin.test.js）
// ---------------------------------------------------------------------------

/** daemon 地址：去空白、去尾部斜杠；空则用默认。 */
function normalizeBaseUrl(raw) {
	const s = String(raw ?? "").trim();
	return s ? s.replace(/\/+$/, "") : DEFAULT_SETTINGS.baseUrl;
}

/** 与 host lib/sessions.js 的 assertSessionName 同规则。 */
const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** 保管库名 → 合法会话名：obsidian-<slug>；非 [a-z0-9_.-] 的字符折叠成单个 -，全空时用 vault。 */
function slugForVault(name) {
	const base = String(name ?? "")
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[^a-z0-9_.-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/-{2,}/g, "-");
	return ("obsidian-" + (base || "vault")).slice(0, 64);
}

/** 插件要用的会话名：自定义模式且名字合法 → 用它；否则按保管库派生。 */
function sessionNameFor(vaultName, settings) {
	if (settings?.sessionMode === "custom" && SESSION_NAME_RE.test(String(settings.sessionName ?? ""))) return String(settings.sessionName);
	return slugForVault(vaultName);
}

/**
 * 保管库↔会话绑定的步骤（纯函数）。插件与 Web UI 并行隔离：全程不读也不改 daemon 的「当前会话」——
 *   不存在 → 创建（switch:false）+ 设 cwd；存在但 cwd 未知 → 按会话读 cwd、再按需设置；cwd 已知且不一致 → 设置。
 * 调用方按顺序执行；readCwd 之后由调用方补上 cwd 再决定 setCwdIfChanged。
 */
function bindSteps({ exists, cwd, vaultPath, name }) {
	if (!exists) return [{ op: "create", name }, { op: "setCwd", cwd: vaultPath }];
	if (cwd === undefined) return [{ op: "readCwd" }, { op: "setCwdIfChanged", cwd: vaultPath }];
	return cwd !== vaultPath ? [{ op: "setCwd", cwd: vaultPath }] : [];
}

class ApiError extends Error {
	constructor(message, status) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}

/**
 * daemon 的 HTTP 客户端。requestUrl 注入（Obsidian 的 obsidian.requestUrl，或测试里的 fetch 适配），
 * 非 2xx 抛 ApiError（带 daemon 返回的 error 说明与状态码）。
 */
function makeApi({ requestUrl, baseUrl, getToken }) {
	async function call(method, path, body) {
		const headers = { "content-type": "application/json" };
		const token = getToken();
		if (token) headers["x-token"] = token;
		const res = await requestUrl({ url: baseUrl + path, method, headers, body: body === undefined ? undefined : JSON.stringify(body), throw: false });
		const text = typeof res?.text === "string" ? res.text : "";
		let json;
		try {
			json = text ? JSON.parse(text) : undefined;
		} catch {
			json = undefined;
		}
		if (!(res && res.status >= 200 && res.status < 300)) {
			throw new ApiError((json && json.error) || `HTTP ${res?.status ?? "?"}`, res?.status);
		}
		return json;
	}
	return { get: (path) => call("GET", path), post: (path, body = {}) => call("POST", path, body) };
}

/** 按会话读取的状态地址（issue #185）。light 只回元数据；全量带 view（SSE 连不上时轮询用）。 */
function sessionStateUrl(name, light = true) {
	return `/api/state?session=${encodeURIComponent(name)}${light ? "&light=1" : ""}`;
}

/**
 * 本保管库会话的状态（纯函数）：运行中 = 会话视图的 pi.live.run；「等待审批」只算**本会话**的待批——
 * 待批条目的 taskId → 任务图节点的 conversationId → 会话的 conversationId。别的会话（如 Web UI 正在用的）
 * 的待批与本插件无关。session 为 null（未绑定）时 exists=false。
 */
function sessionStatus({ session, state, pending = [], tasks = {} }) {
	if (!session) return { exists: false, busy: false, waiting: 0 };
	const busy = Boolean(state?.docs?.["pi.live"]?.run);
	const convId = String(session.conversationId);
	const waiting = pending.filter((p) => p.state === "waiting" && p.taskId !== undefined && String(tasks[String(p.taskId)]?.conversationId ?? "") === convId).length;
	return { exists: true, busy, waiting };
}

/** SSE 地址：按会话订阅（issue #185；与 Web UI 并行隔离）；EventSource 不能带自定义头，token 走查询参数（daemon 支持 ?token=）。 */
function eventsUrl(baseUrl, token, session) {
	const q = [];
	if (session) q.push("session=" + encodeURIComponent(session));
	if (token) q.push("token=" + encodeURIComponent(token));
	return baseUrl + "/api/events" + (q.length ? "?" + q.join("&") : "");
}

/** 连接检测的结论：协议不一致 / 不可达 / 正常。 */
function classifyConnection(sessionsPayload) {
	if (!sessionsPayload || typeof sessionsPayload !== "object") return { ok: false, reason: "bad-payload" };
	if (sessionsPayload.proto !== undefined && sessionsPayload.proto !== SUPPORTED_PROTO) {
		return { ok: false, reason: "proto", detail: `daemon 协议 v${sessionsPayload.proto}，插件支持 v${SUPPORTED_PROTO}` };
	}
	return { ok: true, current: sessionsPayload.current, sessions: sessionsPayload.sessions ?? [] };
}

/** 状态栏文案。 */
function statusText({ connected, busy, waiting }) {
	if (!connected) return "Pi：未连接";
	if (waiting) return "Pi：等待审批";
	if (busy) return "Pi：运行中";
	return "Pi：空闲";
}

// ---------------------------------------------------------------------------
// 面板的纯逻辑（帧应用 / 分组 / 尾部窗口 / 工具卡片 / 走秒）——与 lib/ui.html 的 applyEvent / groupRuns /
// toolCardHtml / elapsedParts 同源：插件复用 host 的 SSE 帧协议，不另造协议（issue #178）
// ---------------------------------------------------------------------------

/** SSE 的事件名全集（服务端都是命名事件，EventSource 要逐个 addEventListener）。 */
const FRAME_EVENTS = ["session", "view", "entries", "docs", "live", "judge", "report", "screen", "approvals", "stream"];
const TAIL_LIMIT = 60; // 默认只渲染尾部这么多条（「显示更早」每次再加这么多）

/**
 * 把一条 SSE 帧应用到视图上（纯函数：返回新视图，不改入参）。view 之外的帧（judge / report / …）不改视图，原样返回。
 * view = 替换；entries = 追加（与最后一条 id 相同的不重复）；live = 只换 pi.live；docs = 合并。首帧之前一律忽略。
 */
function applyFrame(view, name, data) {
	if (name === "view") return { ...(data ?? {}), entries: [...(data?.entries ?? [])] };
	if (!view) return view;
	if (name === "entries") {
		const out = [...(view.entries ?? [])];
		for (const e of data?.entries ?? []) if (!out.length || out[out.length - 1].id !== e.id) out.push(e);
		return { ...view, entries: out };
	}
	if (name === "live") return { ...view, docs: { ...(view.docs ?? {}), "pi.live": data?.live } };
	if (name === "docs") return { ...view, docs: { ...(view.docs ?? {}), ...(data?.docs ?? {}) } };
	return view;
}

/** 工具走秒的钟：skew = 服务端时钟 − 本地时钟；started: callId → 服务端时钟上的起点（随 view / live 帧的 toolStarted 下发）。 */
function applyToolClock(clock, ts, now = Date.now()) {
	if (!ts || typeof ts !== "object") return clock;
	if (Number.isFinite(ts.now)) clock.skew = ts.now - now;
	if (ts.slots && typeof ts.slots === "object") Object.assign(clock.started, ts.slots);
	return clock;
}
function fmtElapsed(ms) {
	const sec = Math.max(0, Math.floor(ms / 1000));
	if (sec < 60) return sec + "s";
	if (sec < 3600) return Math.floor(sec / 60) + "m" + String(sec % 60).padStart(2, "0") + "s";
	return Math.floor(sec / 3600) + "h" + String(Math.floor((sec % 3600) / 60)).padStart(2, "0") + "m";
}
const fmtDur = (ms) => (ms < 1000 ? Math.round(ms) + "ms" : fmtElapsed(ms));
/** 「已运行 2m13s · 1m40s无输出 · 上限 4m20s」：运行中 / 挂起中的工具才有；没有起点信息时返回空数组。 */
function elapsedParts(t, args, clock, outputSeen, now = Date.now()) {
	const started = clock.started[t.callId];
	if (started === undefined) return [];
	const el = Math.max(0, now + clock.skew - started);
	const parts = [`${t.status === "sleeping" || t.status === "waiting" ? "已挂起" : "已运行"} ${fmtElapsed(el)}`];
	if (t.status === "running") {
		const seen = outputSeen.get(t.callId);
		const silent = (t.output ?? "").length ? (seen ? now - seen.at : 0) : el;
		if (silent >= 3000) parts.push(`${seen?.approx ? "≥" : ""}${fmtElapsed(silent)}无输出`);
		if (t.name === "bash" && Number(args?.timeout) > 0) parts.push(`上限 ${fmtElapsed(Number(args.timeout) * 1000)}`);
	}
	return parts;
}
/** 记录输出最近一次变长的时间（走秒用）；面板加载时已有输出的只能从现在起算（approx → 显示 ≥）。不在槽里的清掉。 */
function trackOutputSeen(outputSeen, tools, now = Date.now()) {
	const liveIds = new Set();
	for (const t of tools ?? []) {
		liveIds.add(t.callId);
		const len = (t.output ?? "").length;
		const seen = outputSeen.get(t.callId);
		if (!seen) outputSeen.set(t.callId, { len, at: now, approx: len > 0 });
		else if (seen.len !== len) outputSeen.set(t.callId, { len, at: now, approx: false });
	}
	for (const key of [...outputSeen.keys()]) if (!liveIds.has(key)) outputSeen.delete(key);
}

// 消息 content 可能是块数组（assistant/user）或纯字符串（system）——统一归一化为块数组
function asBlocks(content) {
	if (Array.isArray(content)) return content;
	if (typeof content === "string" && content.trim()) return [{ type: "text", text: content }];
	return [];
}
function textBlocks(content) {
	return asBlocks(content)
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("")
		.trim();
}
function hasToolCall(entry) {
	return (entry.model ?? []).some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "toolCall"));
}
function isFinalAnswer(entry) {
	if (entry.kind !== "pi.assistant") return false;
	const m = entry.model?.[0];
	return Boolean(m && !hasToolCall(entry) && textBlocks(m.content));
}
/** run 分组：一轮 run = 一条 pi.user 带来的所有条目，直到下一条 pi.user 或上下文边界（head marker → epoch）。前一条目不是最终回答的 pi.user 是 steer（转向 / 追加）。 */
function groupRuns(entries) {
	const groups = [];
	let current = null;
	let lastFinal = true;
	for (const e of entries) {
		if (e.head != null) {
			current = null;
			groups.push({ type: "epoch", entry: e, firstId: e.id, entries: [e] });
			continue;
		}
		if (e.kind === "pi.user") {
			current = { type: "run", steer: !lastFinal, firstId: e.id, entries: [e] };
			groups.push(current);
			lastFinal = false;
			continue;
		}
		if (!current) {
			current = { type: "run", steer: false, firstId: e.id, entries: [e] };
			groups.push(current);
		} else current.entries.push(e);
		if (isFinalAnswer(e)) lastFinal = true;
	}
	return groups;
}

/** 尾部窗口：只渲染最后 limit 条；hidden = 被折起的前面条数（「显示更早」用）。 */
function tailWindow(entries, limit) {
	const n = Math.max(0, Number(limit) || 0);
	return n > 0 && entries.length > n ? { items: entries.slice(-n), hidden: entries.length - n } : { items: entries, hidden: 0 };
}

function esc(s) {
	return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
const TOOL_STATUS = { err: "❌ 出错", ok: "✅ 完成", running: "⏳ 运行中", sleeping: "⏸ 等待审批", "": "· 等待" };
/**
 * 工具卡片的模型：已落账看结果条目（isError / durationMs / 输出）；否则看运行中的槽（状态 / 实时输出 / 走秒）。
 * bash 的主参数就是命令本身，直接摊开；write / edit / read 的 path 直接显示。
 */
function toolCardModel(call, resultEntry, liveTool, ctx) {
	const result = resultEntry?.model?.[0];
	const status = resultEntry ? (result?.isError ? "err" : "ok") : liveTool ? (liveTool.status === "running" ? "running" : liveTool.status === "sleeping" || liveTool.status === "waiting" ? "sleeping" : "") : "";
	const args = call?.arguments ?? {};
	const live = !resultEntry && liveTool ? liveTool : null;
	const output = resultEntry ? textBlocks(result?.content) : (live?.output ?? "");
	return {
		callId: call?.id ?? liveTool?.callId ?? "",
		name: call?.name ?? liveTool?.name ?? liveTool?.details?.name ?? "?",
		status,
		label: TOOL_STATUS[status],
		durationMs: result?.durationMs,
		elapsed: live ? elapsedParts(live, args, ctx.clock, ctx.outputSeen, ctx.now) : [],
		args,
		command: call?.name === "bash" && typeof args.command === "string" ? args.command : null,
		path: typeof args.path === "string" && args.path.trim() ? args.path : null,
		output: output.length > 2000 ? "…\n" + output.slice(-2000) : output,
		started: Boolean(live),
		diagnostics: resultEntry?.data?.diagnostics ?? live?.diagnostics ?? [],
	};
}
/** 工具卡片 HTML（所有动态文本都转义）。运行中的卡片带 tc-elapsed（走秒只改写这个 span）。 */
function toolCardHtml(m) {
	const callId = esc(m.callId);
	let head = `<span class="tc-name">🛠 ${esc(m.name)}</span><span class="tc-status">${esc(m.label)}${m.durationMs != null ? ` · ${esc(fmtDur(m.durationMs))}` : ""}</span>`;
	if (m.started) head += `<span class="tc-elapsed" data-call="${callId}">${esc(m.elapsed.join(" · "))}</span>`;
	let body = "";
	if (m.command != null) body += `<pre class="code tc-cmd">${esc(m.command.length > 1200 ? m.command.slice(0, 1200) + "…" : m.command)}</pre>`;
	else {
		const args = JSON.stringify(m.args);
		body += `<details${m.status === "running" ? " open" : ""}><summary>参数</summary><pre class="code">${esc(args.length > 800 ? args.slice(0, 800) + "…" : args)}</pre></details>`;
	}
	if (m.path) body += `<div class="muted">📄 ${esc(m.path)}</div>`;
	if (m.output) body += `<pre class="code tc-out">${esc(m.output)}</pre>`;
	else if (m.started) body += `<div class="muted">⏳ 已启动，尚无输出…</div>`; // 空体卡片看起来像坏了
	for (const d of m.diagnostics ?? []) if (d?.message) body += `<div class="muted">⚠ ${esc(d.message)}</div>`;
	return `<div class="tool-card ${esc(m.status)}" data-call="${callId}"><details open><summary class="tc-head">${head}</summary><div class="tc-body">${body}</div></details></div>`;
}

/** 运行中帧的指纹：live 帧驱动末轮重绘的依据（流式期间 committed 条目数不变，看不出进度）。 */
function liveSignature(live) {
	if (!live?.run) return "";
	return [
		live.generation ? `${live.generation.attempt}:${(live.generation.message?.content ?? [])
			.map((b) => `${b.type}:${(b.text ?? b.thinking ?? "").length}:${b.type === "toolCall" ? 1 : 0}`)
			.join(",")}` : "",
		(live.tools ?? []).map((t) => `${t.callId}:${t.status}:${(t.output ?? "").length}`).join("|"),
		(live.compactions ?? []).length,
	].join(";");
}
/** 握手帧（session）的问题：协议不一致 / 流指向的会话不对；正常返回 null。 */
function handshakeIssue(payload, session) {
	if (!payload || typeof payload !== "object") return "握手帧格式不对";
	if (payload.proto !== undefined && payload.proto !== SUPPORTED_PROTO) return `daemon 协议 v${payload.proto}，插件支持 v${SUPPORTED_PROTO}`;
	if (payload.session !== undefined && payload.session !== session) return `流指向的会话 ${payload.session} ≠ ${session}`;
	return null;
}
/** 输入区的按键决策：Enter 发送（忙时自动排队）；Shift+Enter 换行；Cmd/Ctrl+Enter 转向（忙时插队，不忙时等同发送）。 */
function keyDecision({ key, shiftKey, metaOrCtrl }) {
	if (key !== "Enter") return "none";
	if (shiftKey) return "newline";
	return metaOrCtrl ? "steer" : "send";
}
/** /api/ask 的请求体：不忙时转向等同普通发送。 */
function askBody({ content, decision, busy, session }) {
	return { session, content, whenBusy: decision === "steer" && busy ? "steer" : "followUp" };
}

// ---------------------------------------------------------------------------
// 插件
// ---------------------------------------------------------------------------

class PiViewBase extends (obsidian ? obsidian.ItemView : class {}) {}

/**
 * 按会话的 SSE 连接（issue #185 / #178）：EventSource 自动重连；一次都没握手成功就连续失败 → 来源受限 / 中间层不发
 * SSE，退回每 5s 轮询 GET /api/state?session=X（全量 view 帧）。服务端主动结束流时发 stream{ended} 帧再关连接，
 * EventSource 会自行重连（会话被删的情况在重连时拿到 404，由轮询退路报错）。
 */
class SessionStream {
	constructor({ EventSource, fetchJson, baseUrl, token, session, onFrame, onState }) {
		Object.assign(this, { EventSource, fetchJson, baseUrl, token, session, onFrame, onState });
		this.es = null;
		this.pollTimer = null;
		this.opened = false;
		this.fails = 0;
		this.stopped = false;
		this.mode = "sse";
	}
	start() {
		this.stopped = false;
		try {
			this.es = new this.EventSource(eventsUrl(this.baseUrl, this.token, this.session));
		} catch (error) {
			this.fallback(`EventSource 不可用：${error?.message ?? error}`);
			return;
		}
		for (const name of FRAME_EVENTS) this.es.addEventListener(name, (ev) => this.dispatch(name, ev));
		this.es.onopen = () => {
			this.opened = true;
			this.fails = 0;
			this.onState("open");
		};
		this.es.onerror = () => {
			this.fails++;
			if (!this.opened && this.fails >= 2) this.fallback("SSE 连不上（来源受限或中间层不发流）");
			else this.onState("reconnecting"); // 握过手的断线：EventSource 自己重连
		};
	}
	dispatch(name, ev) {
		let data;
		try {
			data = JSON.parse(ev.data);
		} catch {
			return;
		}
		this.onFrame(name, data);
	}
	fallback(reason) {
		if (this.mode === "poll" || this.stopped) return;
		this.mode = "poll";
		this.closeEs();
		this.onState("poll", reason);
		const tick = async () => {
			if (this.stopped) return;
			try {
				const state = await this.fetchJson(sessionStateUrl(this.session, false));
				if (this.stopped) return;
				this.onFrame("view", state?.view);
				this.onState("poll-ok");
			} catch (error) {
				this.onState("poll-error", error?.message ?? String(error));
			}
			this.pollTimer = setTimeout(tick, 5000);
		};
		void tick();
	}
	closeEs() {
		try {
			this.es?.close();
		} catch {}
		this.es = null;
	}
	stop() {
		this.stopped = true;
		this.closeEs();
		clearTimeout(this.pollTimer);
	}
}

/** 面板：连接与绑定 + 对话尾部（SSE 驱动）+ 输入区。只看本保管库会话，与 Web UI 并行隔离。 */
class PiView extends PiViewBase {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.view = null; // 最近一帧起的会话视图（{ conversation, docs, entries }）
		this.clock = { skew: 0, started: {} }; // 工具走秒（见 applyToolClock）
		this.outputSeen = new Map(); // callId → { len, at, approx }
		this.judges = new Map(); // runFirstId → 体检记录
		this.limit = TAIL_LIMIT;
		this.runEls = new Map(); // firstId → { sig, el }：已完成轮次的 DOM 复用
		this.stream = null;
		this.streamKey = "";
		this.streamState = "idle";
		this.handshake = null;
	}
	getViewType() {
		return VIEW_TYPE;
	}
	getDisplayText() {
		return "Pi Durable Host";
	}
	getIcon() {
		return "bot";
	}
	get session() {
		return sessionNameFor(this.plugin.app.vault.getName(), this.plugin.settings);
	}
	async onOpen() {
		this.render();
		this.timer = window.setInterval(() => this.tick(), 1000); // 走秒：只改写时长 span
	}
	async onClose() {
		this.stream?.stop();
		window.clearInterval(this.timer);
		window.cancelAnimationFrame?.(this.raf);
	}

	// ---------- 骨架：头部（状态 / 会话 / 绑定）+ 对话区 + 输入区 ----------
	render() {
		const el = this.contentEl;
		el.empty();
		el.addClass("pdh");
		const head = el.createDiv({ cls: "pdh-head" });
		head.createSpan({ cls: "pdh-title", text: "Pi Durable Host" });
		this.badge = head.createSpan({ cls: "pdh-badge" });
		this.sub = head.createDiv({ cls: "pdh-sub" });
		this.bindBox = el.createDiv({ cls: "pdh-bind" });
		this.transcript = el.createDiv({ cls: "pdh-body pdh-transcript" });
		this.inputBox = el.createDiv({ cls: "pdh-input-box" });
		this.renderInput();
		this._paint = (conn) => this.paint(conn); // refreshStatus() 的回调
		// 首绘用插件已知的连接状态；还没检测过就现在检测
		const known = this.plugin.conn ?? { ok: false, reason: "unknown" };
		this.paint(known);
		if (known.reason === "unknown") void this.plugin.refreshStatus();
	}
	/** 头部重绘（refreshStatus 之后调用；也负责按需（重）连流）。 */
	paint(conn) {
		const name = this.session;
		const live = this.view?.docs?.["pi.live"] ?? {};
		const busy = Boolean(live.run);
		const waiting = Boolean(conn.waiting);
		this.badge.textContent = !conn.ok ? "未连接" : this.handshake ? "协议不匹配" : waiting ? "等待审批" : busy ? "运行中" : "空闲";
		this.badge.className = "pdh-badge " + (!conn.ok || this.handshake ? "off" : waiting || busy ? "busy" : "ok");
		this.sub.empty();
		this.sub.appendText(`daemon ${this.plugin.baseUrl} · 本保管库会话 ${name}${conn.ok && !conn.exists ? "（未绑定）" : ""}`);
		if (conn.ok && this.streamState !== "open" && this.streamState !== "poll-ok") {
			this.sub.createEl("br");
			this.sub.appendText(
				{
					idle: "尚未连接流",
					reconnecting: "流断开，重连中…",
					poll: `SSE 不可用，改为轮询（${conn.streamDetail ?? ""}）`,
					"poll-ok": "轮询中（每 5s）",
					"poll-error": `轮询失败：${conn.streamDetail ?? ""}`,
				}[this.streamState] ?? this.streamState,
			);
		}
		this.bindBox.empty();
		if (conn.ok && !conn.exists) {
			this.bindBox.createEl("button", { cls: "pdh-btn mod-cta", text: `绑定本保管库会话「${name}」` }).onclick = () => void this.plugin.bindVaultSession();
			this.bindBox.createDiv({ cls: "pdh-note", text: "绑定后 cwd = 保管库路径；只使用这个会话，与 Web UI 互不影响。" });
		} else if (this.handshake) {
			this.bindBox.createDiv({ cls: "pdh-note pdh-error", text: this.handshake });
		}
		this.updateInput(busy);
		// 流的键变了（地址 / token / 会话）或还没连：重连
		const key = `${this.plugin.baseUrl}|${this.plugin.getToken()}|${name}`;
		if (conn.ok && conn.exists && key !== this.streamKey) this.connect(key);
		else if (!conn.ok || !conn.exists) {
			this.stream?.stop();
			this.stream = null;
			this.streamKey = "";
		}
		this.schedule();
	}
	connect(key) {
		this.stream?.stop();
		this.streamKey = key;
		this.view = null;
		this.runEls.clear();
		this.handshake = null;
		this.setStreamState("idle");
		this.stream = new SessionStream({
			EventSource: globalThis.EventSource,
			fetchJson: (path) => this.plugin.api.get(path),
			baseUrl: this.plugin.baseUrl,
			token: this.plugin.getToken(),
			session: this.session,
			onFrame: (name, data) => this.onFrame(name, data),
			onState: (state, detail) => {
				this.streamDetail = detail ?? "";
				this.setStreamState(state);
			},
		});
		this.stream.start();
	}
	setStreamState(state) {
		this.streamState = state;
		if (this.plugin.conn?.ok) this.paint({ ...this.plugin.conn, streamDetail: this.streamDetail });
	}

	// ---------- 帧处理 ----------
	onFrame(name, data) {
		if (name === "session") {
			this.handshake = handshakeIssue(data, this.session);
			this.setStreamState(this.stream?.mode === "poll" ? this.streamState : "open");
			return;
		}
		if (name === "judge") {
			if (data?.runFirstId != null) this.judges.set(String(data.runFirstId), data);
			this.schedule();
			return;
		}
		if (name === "stream") {
			// 服务端结束了这条流（会话被删 / watch 结束）：连接随即关闭，EventSource 自动重连
			if (data?.state === "ended") this.setStreamState("reconnecting");
			return;
		}
		const before = this.view;
		this.view = applyFrame(this.view, name, data);
		if (name === "view" || name === "live") applyToolClock(this.clock, data?.toolStarted);
		if (name === "view" || name === "live") trackOutputSeen(this.outputSeen, this.view?.docs?.["pi.live"]?.tools);
		if (name === "view") this.runEls.clear(); // 结构性重置：旧 DOM 的 call / result 配对可能过时
		if (this.view !== before) this.schedule();
	}
	schedule() {
		if (this.raf) return;
		this.raf = window.requestAnimationFrame(() => {
			this.raf = null;
			this.renderTranscript();
		});
	}
	tick() {
		const live = this.view?.docs?.["pi.live"];
		if (!live?.run) return;
		const ctx = { clock: this.clock, outputSeen: this.outputSeen, now: Date.now() };
		const byCall = new Map((live.tools ?? []).map((t) => [t.callId, t]));
		for (const span of this.transcript?.querySelectorAll(".tc-elapsed[data-call]") ?? []) {
			const t = byCall.get(span.dataset.call);
			if (!t) continue;
			const text = elapsedParts(t, t.details?.arguments ?? {}, ctx.clock, ctx.outputSeen, ctx.now).join(" · ");
			if (text !== span.textContent) span.textContent = text;
		}
	}

	// ---------- 渲染：只渲染尾部 ----------
	renderTranscript() {
		const t = this.transcript;
		if (!t) return;
		const view = this.view;
		const stick = t.scrollTop + t.clientHeight >= t.scrollHeight - 80; // 用户在底部才跟着滚
		t.empty();
		if (!view) {
			t.createDiv({ cls: "pdh-note", text: this.plugin.conn?.exists ? "等待会话视图…" : "尚未绑定本保管库的会话。" });
			return;
		}
		const all = [...(this.older ?? []), ...(view.entries ?? [])];
		const win = tailWindow(all, this.limit);
		if (win.hidden > 0) {
			t.createEl("button", { cls: "pdh-btn pdh-older", text: `显示更早（还有 ${win.hidden} 条）` }).onclick = () => {
				this.limit += TAIL_LIMIT;
				this.renderTranscript();
			};
		}
		const live = view.docs?.["pi.live"] ?? {};
		const busy = Boolean(live.run);
		const resultIndex = new Map();
		const callIndex = new Map();
		for (const e of win.items) this.indexEntry(e, resultIndex, callIndex);
		const liveToolByCall = new Map((live.tools ?? []).map((x) => [x.callId, x]));
		const ctx = { clock: this.clock, outputSeen: this.outputSeen, now: Date.now() };
		const sig = liveSignature(live);
		const groups = groupRuns(win.items);
		if (!groups.length) t.createDiv({ cls: "pdh-note", text: "（暂无对话 · 在下方输入第一条指令）" });
		for (const g of groups) {
			const pending = g.entries.some((e) => hasToolCall(e) && (e.model ?? []).some((m) => asBlocks(m.content).some((b) => b.type === "toolCall" && !resultIndex.has(b.id))));
			const gsig = `${g.type}:${g.entries.length}:${g.entries.at(-1)?.id}:${pending ? sig : ""}:${this.judges.get(String(g.firstId))?.flags?.length ?? 0}`;
			const cached = this.runEls.get(g.firstId);
			if (cached && cached.sig === gsig) {
				t.appendChild(cached.el);
				continue;
			}
			const el = this.renderGroup(g, { resultIndex, callIndex, liveToolByCall, ctx, sig });
			this.runEls.set(g.firstId, { sig: gsig, el });
			t.appendChild(el);
		}
		if (busy) {
			t.appendChild(this.renderLive(live, { callIndex, liveToolByCall, ctx }));
		} else if (live.runFailure) {
			t.createDiv({ cls: "pdh-note pdh-run-end", text: `上一轮以「${live.runFailure.reason}」结束` });
		}
		if (stick) t.scrollTop = t.scrollHeight;
	}
	indexEntry(e, resultIndex, callIndex) {
		if (e.kind === "pi.tool-result") {
			const tr = e.model?.[0];
			if (tr?.toolCallId && !resultIndex.has(tr.toolCallId)) resultIndex.set(tr.toolCallId, e);
		} else if (e.kind === "pi.assistant") {
			for (const m of e.model ?? []) for (const b of asBlocks(m.content)) if (b.type === "toolCall" && b.id && !callIndex.has(b.id)) callIndex.set(b.id, b);
		}
	}
	/** 一个轮次（或分隔线）的 DOM。已完成的轮次不可变，按签名复用。 */
	renderGroup(g, ctx) {
		const el = document.createElement("div");
		if (g.type === "epoch") {
			el.className = "pdh-epoch";
			el.textContent = `— 上下文已${g.entry.kind === "pi.reset" ? "重置" : "压缩"} —`;
			return el;
		}
		el.className = "pdh-run" + (g.steer ? " steer" : "");
		const judge = this.judges.get(String(g.firstId));
		if (g.steer || judge?.flags?.length) {
			const meta = el.createDiv({ cls: "pdh-run-meta" });
			if (g.steer) meta.createSpan({ text: "↳ 转向 / 追加指令" });
			if (judge?.flags?.length) meta.createSpan({ cls: "pdh-run-flags", text: `⚠ 体检：${judge.flags.join("、")}` });
		}
		for (const e of g.entries) el.appendChild(this.renderEntry(e, g, ctx));
		return el;
	}
	renderEntry(e, g, ctx) {
		const el = document.createElement("div");
		const kind = e.kind;
		if (kind === "pi.user") {
			el.className = "msg user";
			el.createDiv({ cls: "bubble", text: textBlocks(e.model?.[0]?.content) || "（无文本）" });
			return el;
		}
		if (kind === "pi.assistant") {
			el.className = "msg agent";
			const bubble = el.createDiv({ cls: "bubble" });
			for (const m of e.model ?? []) {
				for (const b of asBlocks(m.content)) {
					if (b.type === "text" && b.text?.trim()) this.renderMarkdown(b.text, bubble.createDiv({ cls: "e-body md" }));
					else if (b.type === "thinking" && b.thinking?.trim()) this.renderThinking(b.thinking, bubble);
					else if (b.type === "toolCall") {
						const div = bubble.createDiv();
						div.innerHTML = toolCardHtml(toolCardModel(b, ctx.resultIndex.get(b.id), ctx.liveToolByCall.get(b.id), ctx.ctx));
					}
				}
			}
			if (!bubble.childElementCount) bubble.createSpan({ cls: "muted", text: "（无内容）" });
			return el;
		}
		if (kind === "pi.tool-result") {
			const tr = e.model?.[0];
			if (tr?.toolCallId && ctx.resultIndex.has(tr.toolCallId) && ctx.callIndex.has(tr.toolCallId)) return el; // 已并入工具卡片
			el.innerHTML = toolCardHtml(toolCardModel({ id: tr?.toolCallId, name: tr?.toolName, arguments: {} }, e, null, ctx.ctx));
			return el;
		}
		if (kind === "host.config") {
			const label = { model: "模型", cwd: "工作目录", instructions: "指令" }[e.data?.field] ?? e.data?.field ?? "配置";
			el.className = "audit-line";
			el.textContent = `⚙ ${label}：${fmtShort(e.data?.from)} → ${fmtShort(e.data?.to)}`;
			return el;
		}
		if (kind === "pi.system") {
			el.className = "syschip";
			const details = el.createEl("details");
			details.createEl("summary", { text: `⚙ 系统提示变更（${Object.keys(e.model?.[0]?.sections ?? {}).join(", ") || "—"}）` });
			details.createEl("pre", { cls: "code", text: JSON.stringify(e.model?.[0]?.sections ?? e.model?.[0] ?? {}, null, 1).slice(0, 2000) });
			return el;
		}
		el.className = "msg agent";
		el.createDiv({ cls: "bubble muted" }).createEl("pre", { cls: "code", text: `${kind}：${JSON.stringify(e.data ?? e.model ?? {}, null, 1).slice(0, 800)}` });
		return el;
	}
	/** 运行中的实时区：流式生成（generation）+ 还没落账的工具槽 + 压缩状态。 */
	renderLive(live, { callIndex, liveToolByCall, ctx }) {
		const el = document.createElement("div");
		el.className = "pdh-live";
		const content = live.generation?.message?.content;
		const genCalls = new Set();
		if (Array.isArray(content)) {
			const bubble = el.createDiv({ cls: "msg agent" }).createDiv({ cls: "bubble pdh-streaming" });
			for (const b of content) {
				if (b.type === "text" && b.text?.trim()) this.renderMarkdown(b.text, bubble.createDiv({ cls: "e-body md" }));
				else if (b.type === "thinking" && b.thinking?.trim()) this.renderThinking(b.thinking, bubble);
				else if (b.type === "toolCall") {
					genCalls.add(b.id);
					bubble.createDiv().innerHTML = toolCardHtml(toolCardModel(b, ctx.resultIndex?.get(b.id), liveToolByCall.get(b.id), ctx.ctx));
				}
			}
		}
		// 条目里也没有、生成里也没有的槽（已提交条目里的 toolCall 在原地渲染，带实时状态）
		for (const slot of live.tools ?? []) {
			if (callIndex.has(slot.callId) || genCalls.has(slot.callId)) continue;
			el.createDiv().innerHTML = toolCardHtml(toolCardModel({ id: slot.callId, name: slot.name ?? slot.details?.name, arguments: slot.details?.arguments ?? {} }, null, slot, ctx.ctx));
		}
		const notes = el.createDiv({ cls: "pdh-live-notes" });
		if (live.compactions?.length) notes.createDiv({ cls: "pdh-note", text: "⏳ 上下文压缩中…" });
		if (live.compactionFailure) notes.createDiv({ cls: "pdh-note pdh-error", text: `压缩失败：${live.compactionFailure.reason ?? live.compactionFailure.message ?? ""}` });
		return el;
	}
	renderMarkdown(md, into) {
		const app = this.plugin.app;
		try {
			const r = obsidian.MarkdownRenderer;
			if (typeof r.render === "function") void r.render(app, md, into, "", this);
			else if (typeof r.renderMarkdown === "function") void r.renderMarkdown(md, into, "", this);
			else into.textContent = md;
		} catch {
			into.textContent = md;
		}
	}
	renderThinking(text, bubble) {
		const details = bubble.createEl("details");
		details.createEl("summary", { text: "💭 思考过程" });
		details.createDiv({ cls: "e-body thinking quoted", text });
	}

	// ---------- 输入区 ----------
	renderInput() {
		const box = this.inputBox;
		box.empty();
		const ta = box.createEl("textarea", { cls: "pdh-input", attr: { rows: 3, placeholder: "输入指令…  Enter 发送 · Shift+Enter 换行 · Cmd/Ctrl+Enter 转向" } });
		this.textarea = ta;
		ta.addEventListener("keydown", (ev) => {
			const d = keyDecision({ key: ev.key, shiftKey: ev.shiftKey, metaOrCtrl: ev.metaKey || ev.ctrlKey });
			if (d === "none" || d === "newline") return;
			ev.preventDefault();
			void this.send(d);
		});
		const row = box.createDiv({ cls: "pdh-input-row" });
		this.sendBtn = row.createEl("button", { cls: "pdh-btn mod-cta", text: "发送" });
		this.sendBtn.onclick = () => void this.send("send");
		this.steerBtn = row.createEl("button", { cls: "pdh-btn", text: "转向" });
		this.steerBtn.onclick = () => void this.send("steer");
		this.abortBtn = row.createEl("button", { cls: "pdh-btn" });
		this.abortBtn.textContent = "中止";
		this.abortBtn.onclick = () => void this.abort();
		this.queueNote = row.createSpan({ cls: "pdh-note" });
	}
	updateInput(busy) {
		if (!this.sendBtn) return;
		this.steerBtn.disabled = !busy;
		this.abortBtn.disabled = !busy;
		this.sendBtn.textContent = busy ? "排队发送" : "发送";
	}
	async send(decision) {
		const content = (this.textarea?.value ?? "").trim();
		if (!content) return;
		if (!this.plugin.conn?.exists) await this.plugin.bindVaultSession();
		await this.plugin.saveActiveFile();
		const busy = Boolean(this.view?.docs?.["pi.live"]?.run);
		const body = askBody({ content, decision, busy, session: this.session });
		this.textarea.value = "";
		try {
			await this.plugin.api.post("/api/ask", body);
			if (this.queueNote) {
				this.queueNote.textContent = !busy ? "" : body.whenBusy === "steer" ? "已转向当前 run" : "已排队：当前 run 结束后执行";
				window.setTimeout(() => this.queueNote && (this.queueNote.textContent = ""), 4000);
			}
		} catch (error) {
			this.textarea.value = content;
			new (obsidian.Notice)(`发送失败：${error?.message ?? error}`, 5000);
		}
	}
	async abort() {
		try {
			await this.plugin.api.post("/api/abort", { session: this.session });
		} catch (error) {
			new (obsidian.Notice)(`中止失败：${error?.message ?? error}`, 5000);
		}
	}
}

function fmtShort(v) {
	if (v === undefined || v === "") return "（未设置）";
	const s = typeof v === "string" ? v : JSON.stringify(v);
	return s.length > 60 ? s.slice(0, 60) + "…" : s;
}

class PiPluginBase extends (obsidian ? obsidian.Plugin : class {}) {}
class PiDurableHostPlugin extends PiPluginBase {
	async onload() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) ?? {});
		this.baseUrl = normalizeBaseUrl(this.settings.baseUrl);
		this.api = makeApi({ requestUrl: obsidian.requestUrl, baseUrl: this.baseUrl, getToken: () => this.getToken() });
		this.conn = { ok: false, reason: "unknown" };

		this.registerView(VIEW_TYPE, (leaf) => new PiView(leaf, this));
		this.addRibbonIcon("bot", "Pi Durable Host", () => void this.openPanel());
		this.statusItem = this.addStatusBarItem();
		this.setStatus({ connected: false });
		this.statusItem.onClick?.(() => void this.openPanel()); // 状态栏条目：Obsidian 1.5+ 支持 onClick

		this.addCommand({ id: "open", name: "打开 Pi 面板", callback: () => void this.openPanel() });
		this.addCommand({ id: "bind-session", name: "绑定本保管库的会话", callback: () => void this.bindVaultSession() });

		this.addSettingTab(new PiSettingTab(this.app, this));
		this.app.workspace.onLayoutReady(() => void this.refreshStatus());
	}

	onunload() {
		// 不做任何网络操作：卸载 / 重载时 daemon 不受影响
	}

	getToken() {
		return (typeof localStorage !== "undefined" && localStorage.getItem(TOKEN_KEY)) || "";
	}
	setToken(token) {
		if (typeof localStorage === "undefined") return;
		if (token) localStorage.setItem(TOKEN_KEY, token);
		else localStorage.removeItem(TOKEN_KEY);
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/** 打开（或聚焦）右侧栏的面板。 */
	async openPanel() {
		const { workspace } = this.app;
		const existing = workspace.getLeavesOfType(VIEW_TYPE);
		if (existing.length) {
			workspace.revealLeaf(existing[0]);
			return;
		}
		const leaf = workspace.getRightLeaf?.(false) ?? workspace.getLeaf(true);
		await leaf.setViewState({ type: VIEW_TYPE, active: true });
		workspace.revealLeaf(leaf);
	}

	/** 发送前保存当前文件（issue #178：agent 读的是磁盘上的笔记；Obsidian 平时自动保存，这里补一刀）。 */
	async saveActiveFile() {
		const file = this.app.workspace.getActiveFile?.();
		if (!file) return;
		try {
			await this.app.commands.executeCommandById("editor:save-file");
		} catch {}
	}

	/** 重新应用设置（设置面板改了地址 / token 后调用）。 */
	reconfigure() {
		this.baseUrl = normalizeBaseUrl(this.settings.baseUrl);
		this.api = makeApi({ requestUrl: obsidian.requestUrl, baseUrl: this.baseUrl, getToken: () => this.getToken() });
		void this.refreshStatus();
	}

	setStatus({ connected, busy = false, waiting = false }) {
		if (!this.statusItem) return;
		this.statusItem.setText(statusText({ connected, busy, waiting }));
	}

	/**
	 * 连接检测 + 本保管库会话的状态（状态栏 / 面板徽标；对话面板接入后由按会话的 SSE 驱动）。
	 * 不读 daemon 的「当前会话」：运行中取会话自己的视图，等待审批只算本会话的待批（见 sessionStatus）。
	 */
	async refreshStatus() {
		const name = sessionNameFor(this.app.vault.getName(), this.settings);
		try {
			const info = classifyConnection(await this.api.get("/api/sessions"));
			if (!info.ok) {
				this.conn = info;
				this.setStatus({ connected: false });
			} else {
				const session = info.sessions.find((s) => s.name === name) ?? null;
				let st = { exists: false, busy: false, waiting: 0 };
				if (session) {
					// 三个请求并行：会话视图（运行中）、待批清单 + 任务图（只算本会话的待批）
					const [state, approvals, graph] = await Promise.all([
						this.api.get(sessionStateUrl(name)).catch(() => null),
						this.api.get("/api/approvals").catch(() => ({ pending: [] })),
						this.api.get("/api/tasks").catch(() => ({ graph: { tasks: {} } })),
					]);
					st = sessionStatus({ session, state, pending: approvals.pending ?? [], tasks: graph?.graph?.tasks ?? {} });
				}
				this.conn = { ok: true, session: name, exists: st.exists, busy: st.busy, waiting: st.waiting > 0, waitingCount: st.waiting };
				this.setStatus({ connected: true, busy: st.busy, waiting: st.waiting > 0 });
			}
		} catch (error) {
			this.conn = { ok: false, reason: "unreachable", detail: error?.message ?? String(error) };
			this.setStatus({ connected: false });
		}
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view?._paint?.(this.conn);
		return this.conn;
	}

	/**
	 * 保管库↔会话绑定：不存在则创建（不切换当前会话）、cwd 与保管库不一致则按会话设置。
	 * 全程不改变 daemon 的「当前会话」——插件与 Web UI 并行隔离（issue #185 / #187）。
	 */
	async bindVaultSession() {
		const vaultPath = this.app.vault.adapter.basePath;
		const name = sessionNameFor(this.app.vault.getName(), this.settings);
		const info = classifyConnection(await this.api.get("/api/sessions"));
		if (!info.ok) throw new ApiError(info.detail ?? "daemon 不可达", 0);
		const exists = info.sessions.some((s) => s.name === name);
		const readCwd = async () => (await this.api.get(sessionStateUrl(name)).catch(() => null))?.docs?.["pi.agent"]?.cwd;
		let cwd = exists ? await readCwd() : undefined;
		for (const step of bindSteps({ exists, cwd, vaultPath, name })) {
			if (step.op === "create") await this.api.post("/api/sessions", { action: "new", name, switch: false });
			else if (step.op === "readCwd") cwd = await readCwd();
			else if (step.op === "setCwd" || step.op === "setCwdIfChanged") {
				if (step.op === "setCwd" || cwd !== step.cwd) await this.api.post("/api/config", { session: name, cwd: step.cwd });
			}
		}
		await this.refreshStatus();
		return { name, cwd: vaultPath };
	}
}

class PiSettingTabBase extends (obsidian ? obsidian.PluginSettingTab : class {}) {}
class PiSettingTab extends PiSettingTabBase {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}
	display() {
		const { containerEl } = this;
		containerEl.empty();
		new (obsidian.Setting(containerEl)).setName("daemon 地址").setDesc("常驻 daemon（node host.js serve）的地址，默认 http://127.0.0.1:7600").addText((text) =>
			text.setValue(this.plugin.settings.baseUrl).onChange(async (v) => {
				this.plugin.settings.baseUrl = v;
				await this.plugin.saveSettings();
				this.plugin.reconfigure();
			}),
		);
		new (obsidian.Setting(containerEl)).setName("访问令牌").setDesc("daemon 设置了 PI_DURABLE_TOKEN 时填写。存在本机浏览器存储（localStorage），不写进保管库。").addText((text) => {
			text.inputEl.type = "password";
			text.setValue(this.plugin.getToken()).onChange((v) => {
				this.plugin.setToken(v.trim());
				this.plugin.reconfigure();
			});
		});
		new (obsidian.Setting(containerEl)).setName("会话").setDesc("默认每个保管库一个会话（obsidian-<保管库名>，cwd = 保管库路径）；也可指定已有的会话名").addDropdown((drop) =>
			drop.addOption("vault", "按保管库派生").addOption("custom", "自定义").setValue(this.plugin.settings.sessionMode).onChange(async (v) => {
				this.plugin.settings.sessionMode = v;
				await this.plugin.saveSettings();
				this.display();
			}),
		);
		if (this.plugin.settings.sessionMode === "custom") {
			new (obsidian.Setting(containerEl)).setName("会话名").setDesc("字母 / 数字开头，可含 _ . -，最长 64").addText((text) =>
				text.setValue(this.plugin.settings.sessionName).onChange(async (v) => {
					this.plugin.settings.sessionName = v.trim();
					await this.plugin.saveSettings();
				}),
			);
		}
		new (obsidian.Setting(containerEl)).setName("run 结束后通知").setDesc("回答完成、等待审批、异常结束时弹出 Obsidian 通知").addToggle((toggle) =>
			toggle.setValue(this.plugin.settings.notify).onChange(async (v) => {
				this.plugin.settings.notify = v;
				await this.plugin.saveSettings();
			}),
		);
		new (obsidian.Setting(containerEl)).setName("连接").setDesc("检查 daemon 是否可达、协议是否匹配").addButton((button) =>
			button.setButtonText("检测").onClick(async () => {
				const c = await this.plugin.refreshStatus();
				new (obsidian.Notice)(c.ok ? `已连接：本保管库会话 ${c.session}${c.exists ? "" : "（未绑定）"}` : `未连接：${c.detail ?? c.reason}`, 4000);
			}),
		);
	}
}

module.exports = PiDurableHostPlugin;
module.exports.PLUGIN_ID = PLUGIN_ID;
module.exports.VIEW_TYPE = VIEW_TYPE;
module.exports.SUPPORTED_PROTO = SUPPORTED_PROTO;
module.exports.DEFAULT_SETTINGS = DEFAULT_SETTINGS;
/** 纯逻辑：测试与工具脚本用。 */
module.exports.__internals = {
	ApiError,
	SESSION_NAME_RE,
	TAIL_LIMIT,
	applyFrame,
	applyToolClock,
	askBody,
	asBlocks,
	bindSteps,
	classifyConnection,
	elapsedParts,
	eventsUrl,
	fmtDur,
	fmtElapsed,
	groupRuns,
	handshakeIssue,
	isFinalAnswer,
	keyDecision,
	liveSignature,
	makeApi,
	normalizeBaseUrl,
	sessionNameFor,
	sessionStateUrl,
	sessionStatus,
	slugForVault,
	statusText,
	tailWindow,
	textBlocks,
	toolCardHtml,
	toolCardModel,
	trackOutputSeen,
};
