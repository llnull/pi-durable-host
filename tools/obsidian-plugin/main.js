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
const DEFAULT_SETTINGS = { baseUrl: "http://127.0.0.1:7600", sessionMode: "vault", sessionName: "", notify: true, perNoteSessions: true, daemonRepo: "", daemonCommand: "node host.js serve" };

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

// ---------------------------------------------------------------------------
// 多会话（issue #231）：一个保管库可以有多个会话——保管库会话（派生名）、按笔记分的会话（「就当前笔记提问 / 处理选区」各归各的上下文）、
// 用户新建的会话。插件有自己的「当前会话」指针（settings.sessionMode / sessionName），仍然不读也不改 daemon 的当前会话。
// 归属靠 host 的 note 约定（obsidian · <保管库> · <说明>）认；没有 note 的老会话只认派生名
// ---------------------------------------------------------------------------

/** 路径 → slug：小写、非 [a-z0-9_.-] 折叠成 -，/ 也变 -；全空用 note。 */
function slugPath(path) {
	return String(path ?? "").normalize("NFKC").toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-") || "note";
}
/** 8 位十六进制哈希（djb2 xor）：截断的长路径靠它保唯一。 */
function hash8(str) {
	let h = 5381;
	for (const ch of String(str ?? "")) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
	return h.toString(16).padStart(8, "0");
}
/** 按笔记分会话的名字：obsidian-<保管库>--<路径 slug>；超 64 字符时保管库部分截到 40、路径部分截到 16，再带 8 位路径哈希。 */
function noteSessionName(vaultName, path) {
	const base = slugForVault(vaultName);
	const tail = slugPath(path);
	const name = base + "--" + tail;
	return name.length <= 64 ? name : (base.slice(0, 40) + "--" + tail.slice(0, 16) + "-" + hash8(path)).slice(0, 64);
}
/** 会话说明（host 的 note）：obsidian · <保管库> · <说明>。 */
function sessionNote(vaultName, desc) {
	return "obsidian · " + vaultName + (desc ? " · " + desc : "");
}
/** 从 note 里取说明（不是本插件的 note → null）。 */
function sessionNoteDesc(note) {
	const m = /^obsidian · [^·]+(?: · (.*))?$/.exec(String(note ?? ""));
	return m ? (m[1] ?? "") : null;
}
/** 本保管库的会话：note 以「obsidian · <保管库>」开头的，加上名字就是派生名的那个（老会话没有 note）；没 note 的只认派生名。保管库会话排最前。 */
function vaultSessions(sessions, vaultName) {
	const derived = slugForVault(vaultName);
	const prefix = sessionNote(vaultName, "");
	return (sessions ?? [])
		.filter((x) => x && typeof x.name === "string" && (x.name === derived || String(x.note ?? "").startsWith(prefix)))
		.sort((a, b) => (a.name === derived ? -1 : b.name === derived ? 1 : String(a.note ?? a.name).localeCompare(String(b.note ?? b.name))));
}
/** 新建会话的默认名：obsidian-<保管库>-<下一个没用过的序号>。 */
function nextSessionName(sessions, vaultName) {
	const base = slugForVault(vaultName);
	const taken = new Set((sessions ?? []).map((x) => x?.name));
	for (let n = 2; ; n++) if (!taken.has(base + "-" + n)) return base + "-" + n;
}
/** 插件此刻该用的会话（纯函数）：设置里选了自定义且名字合法 → 它；否则按保管库派生。 */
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
	const waiting = sessionApprovals({ session, pending, tasks }).filter((p) => p.state === "waiting").length;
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
// 面板的纯逻辑（帧应用 / 分组 / 尾部窗口 / 轮次折叠 / 工具卡片 / 走秒）——与 lib/ui.html 的 applyEvent / groupRuns /
// toolCardHtml / elapsedParts 同源：插件复用 host 的 SSE 帧协议，不另造协议（issue #178）
// ---------------------------------------------------------------------------

/** SSE 的事件名全集（服务端都是命名事件，EventSource 要逐个 addEventListener）。 */
const FRAME_EVENTS = ["session", "view", "entries", "docs", "live", "judge", "report", "screen", "approvals", "stream"];
const TAIL_LIMIT = 60; // 默认只渲染尾部这么多条（「显示更早」每次再加这么多）
const SSE_RETRY_EVERY = 12; // 轮询退路里每 12 次轮询（60s）重试一次 SSE：退路不是单行道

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

// ---------------------------------------------------------------------------
// 轮次折叠：会话长了以后整屏都是工具卡片，没法浏览。每轮默认只画一行头部（时间 · 提问 → 回答预览 · 统计），点开才画正文；
// 最新一轮自动展开（新出现的轮次也是），与 Web UI 的 run 展开 / 收起同义。状态归插件（面板关了再开还在），这里全是纯函数
// ---------------------------------------------------------------------------

/**
 * 尾部窗口按条目裁、轮次按整轮算：跨过窗口起点的轮次只带窗口内的条目（items），但 firstId 仍是整轮的首条——
 * 展开状态 / 自动展开 / 编号（no，按活跃段里的先后）都按它，否则一条长 run 超过窗口时最新一轮对不上号、永远不会自动展开。
 */
function tailGroups(entries, limit, groups = groupRuns(entries)) {
	const win = tailWindow(entries, limit);
	const from = entries.length - win.items.length; // 窗口起点在 entries 里的下标
	const out = [];
	let no = 0;
	let i = 0;
	for (const g of groups) {
		const start = i;
		i += g.entries.length;
		if (g.type === "run") no++;
		if (i <= from) continue; // 整轮都在窗口之前
		out.push({ ...g, items: g.entries.slice(Math.max(0, from - start)), ...(g.type === "run" ? { no } : {}) });
	}
	return { groups: out, items: win.items, hidden: win.hidden };
}

/** markdown 拍平成一行纯文本（与 lib/ui.html 的 stripMd 同规则）：代码块留个 [代码] 标记，行内代码 / 链接只留文字。 */
function stripMd(s) {
	return String(s ?? "")
		.replace(/```[\s\S]*?(?:```|$)/g, " [代码] ")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_~#>|]+/g, " ")
		.replace(/^\s*&gt;/gm, "")
		.replace(/\s+/g, " ")
		.trim();
}
/** 一行预览：拍平 markdown、压成一行、超长截断加省略号。 */
function runPreview(text, max = 120) {
	const flat = stripMd(text);
	return flat.length > max ? flat.slice(0, max) + "…" : flat;
}
/** 提问时间（头部用）：今天只显示时分，今年的带月日，更早的带年份；没有 / 非法时间戳 → 空串。秒级时间戳也认。 */
function fmtRunTime(ts, now = Date.now()) {
	const n = Number(ts);
	if (!Number.isFinite(n) || n <= 0) return "";
	const d = new Date(n < 1e11 ? n * 1000 : n);
	if (Number.isNaN(d.getTime())) return "";
	const p = (x) => String(x).padStart(2, "0");
	const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
	const today = new Date(now);
	if (d.toDateString() === today.toDateString()) return hm;
	const md = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
	return d.getFullYear() === today.getFullYear() ? `${md} ${hm}` : `${d.getFullYear()}-${md} ${hm}`;
}
/**
 * 轮次头部的模型：提问与最终回答的一行预览、统计（响应轮数 / 工具调用数）、转向标记、提问时间。
 * 没有最终回答时 answer = null（进行中 / 没落下回答由视图区分）；title = 悬停提示用的全文。
 */
function runHeadModel(g, { no = 0, isOpen = false, busy = false, flags = [], now = Date.now() } = {}) {
	const entries = g?.entries ?? [];
	const promptEntry = entries.find((e) => e.kind === "pi.user");
	let answer = null;
	let turns = 0;
	let tools = 0;
	for (const e of entries) {
		if (e.kind !== "pi.assistant") continue;
		turns++;
		for (const m of e.model ?? []) tools += asBlocks(m.content).filter((b) => b.type === "toolCall").length;
		if (isFinalAnswer(e)) answer = textBlocks(e.model?.[0]?.content);
	}
	const promptFull = stripMd(promptEntry ? textBlocks(promptEntry.model?.[0]?.content) : "");
	const answerFull = answer === null ? "" : stripMd(answer);
	return {
		firstId: g?.firstId ?? null,
		no,
		steer: Boolean(g?.steer),
		open: Boolean(isOpen),
		running: Boolean(busy),
		prompt: runPreview(promptFull, 200) || "（无用户输入）",
		answer: answer === null ? null : runPreview(answerFull, 80),
		turns,
		tools,
		flags: [...flags],
		time: fmtRunTime(promptEntry?.model?.[0]?.timestamp, now),
		title: [promptFull.slice(0, 400), answerFull ? "→ " + answerFull.slice(0, 400) : "", ...flags].filter(Boolean).join("\n"),
	};
}

/** 轮次展开状态：expanded = 展开的轮次首条 id；lastFirst = 最近一次自动展开的那一轮（只有新出现的轮次才再自动展开，用户收起的不反弹）；rev 每次变化 +1（对话区指纹用）。 */
function newFold() {
	return { expanded: new Set(), lastFirst: null, rev: 0 };
}
/** 点一轮的头部：展开 ↔ 收起。返回新状态，不改入参。 */
function toggleRunFold(fold, firstId) {
	const key = String(firstId);
	const expanded = new Set(fold?.expanded ?? []);
	if (expanded.has(key)) expanded.delete(key);
	else expanded.add(key);
	return { expanded, lastFirst: fold?.lastFirst ?? null, rev: (fold?.rev ?? 0) + 1 };
}
/** 把这些轮次全部展开 / 收起；不在 groups 里的（如归档区的轮次）不动。 */
function foldRuns(fold, groups, open) {
	const expanded = new Set(fold?.expanded ?? []);
	for (const g of groups ?? []) {
		if (g?.type !== "run") continue;
		if (open) expanded.add(String(g.firstId));
		else expanded.delete(String(g.firstId));
	}
	return { expanded, lastFirst: fold?.lastFirst ?? null, rev: (fold?.rev ?? 0) + 1 };
}
/**
 * 「全部展开 / 全部收起」一体按钮（面板头部与归档区共用）：有展开的就该收起，全收着才是「全部展开」——按「没全展开就显示全部展开」
 * 的话，部分展开时明明有开着的却还让你展开，想收起得点两次，和眼前对不上。没有轮次时不可用。
 * 文字按看得见的轮次算（groups）、动作按全部轮次算（调用方传同一组或全部）：点了必有肉眼可见的变化，不会「点了没反应」。
 */
function foldToggleState(fold, groups) {
	const runs = (groups ?? []).filter((g) => g?.type === "run");
	const open = runs.filter((g) => fold?.expanded?.has(String(g.firstId))).length;
	const collapse = open > 0;
	return { total: runs.length, open, collapse, label: collapse ? "全部收起" : "全部展开", disabled: !runs.length };
}
/** 最新一轮（或新出现的轮次）自动展开——与 Web UI 同义。没变时原样返回。 */
function autoExpandLastRun(fold, groups) {
	const last = [...(groups ?? [])].reverse().find((g) => g?.type === "run");
	const key = last ? String(last.firstId) : null;
	if (!key || fold?.lastFirst === key) return fold ?? newFold();
	const expanded = new Set(fold?.expanded ?? []);
	expanded.add(key);
	return { expanded, lastFirst: key, rev: (fold?.rev ?? 0) + 1 };
}

// ---------------------------------------------------------------------------
// 图片附件（issue #233）：粘贴 / 拖拽 / 选文件 / @ 选保管库图片 → 预览条 → 随 /api/ask 发送。限制与 host 的 askImages 一致
//（≤8 张、单图 base64 ≤10MB、png / jpeg / gif / webp），超限在入列时就拦下并说明，不让请求被 daemon 拒；入库前 host 还会按
// 会话当前模型缩放 / 转码 / 剔除（pi-durable images/fit），说明随响应 imageNotes 回来
// ---------------------------------------------------------------------------
const IMAGE_MIME_OK = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_EXT_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const IMAGE_MAX_COUNT = 8;
const IMAGE_MAX_B64 = 10 * 1024 * 1024;

/** 一个待发附件能否入列（count = 已有的数量）：{ ok } 或 { ok: false, reason }。 */
function imageAttachmentCheck({ mimeType, data, count = 0 }) {
	const mime = String(mimeType ?? "");
	if (!IMAGE_MIME_OK.has(mime)) return { ok: false, reason: `不支持的图片类型：${mime || "（缺失）"}（仅 png / jpeg / gif / webp）` };
	const b64 = String(data ?? "");
	if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return { ok: false, reason: "图片数据不是合法 base64" };
	if (b64.length > IMAGE_MAX_B64) return { ok: false, reason: "单图超过 10MB" };
	if (count >= IMAGE_MAX_COUNT) return { ok: false, reason: `单条最多 ${IMAGE_MAX_COUNT} 张图片` };
	return { ok: true };
}
/** 字节 → base64（不带 data: 前缀；分块拼接，避免 fromCharCode.apply 爆栈）。 */
function bytesToBase64(bytes) {
	let bin = "";
	for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}
/** 附件预览的大小标注：base64 长度 → KB / MB。 */
function fmtImageSize(b64Length) {
	const bytes = Math.round((Number(b64Length) || 0) * 0.75);
	return bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + "MB" : Math.max(1, Math.round(bytes / 1024)) + "KB";
}
/** 附件 → /api/ask 的 images 字段（host：{ mimeType, data, filename? }）。 */
function askImages(attachments) {
	return (attachments ?? []).map((a) => ({ mimeType: a.mimeType, data: a.data, ...(a.name ? { filename: a.name } : {}) }));
}
/** 当前会话的模型是否接受图片输入：目录里该模型的 input 含 image；目录里没有它（被删 / 还没取到）不拦。 */
function modelAcceptsImages(catalog, agent) {
	const o = currentModelOption(catalog, agent);
	return o ? o.input.includes("image") : true;
}
/** 对话里图片块的地址：帧瘦身后只有 mimeType / bytes，原图走 /api/entry-image（entry 不可变，immutable 长缓存）；token 走查询参数。 */
function entryImageUrl(baseUrl, token, entryId, block) {
	const q = ["id=" + encodeURIComponent(String(entryId)), "block=" + Number(block)];
	if (token) q.push("token=" + encodeURIComponent(token));
	return `${baseUrl}/api/entry-image?${q.join("&")}`;
}

// ---------------------------------------------------------------------------
// @ 文件浏览（issue #232）：输入 @（行首或空白后）弹候选，模糊匹配当前保管库的文件 / 文件夹；选中插入反引号相对路径
//（agent 自己 read / 列目录），图片则作为附件。交互与 / 命令面板同一套（↑↓ 选、Enter / Tab 插入、Esc 关）
// ---------------------------------------------------------------------------

/** 光标处的 @ 前缀：光标所在行、行首到光标是「空白或行首 + @ + 不含空白的 token」→ { start, end, token }；否则 null。 */
function mentionPrefix(text, caret) {
	const t = String(text ?? "");
	const c = Math.max(0, Math.min(Number(caret) || 0, t.length));
	const lineStart = t.lastIndexOf("\n", c - 1) + 1;
	const m = /(^|\s)@([^\s@]*)$/.exec(t.slice(lineStart, c));
	return m ? { start: lineStart + m.index + m[1].length, end: c, token: m[2] } : null; // start = @ 所在位置
}
/** 默认匹配器（测试 / 没有 Obsidian fuzzySearch 时）：名字子串 > 路径子串；都不含 → null。 */
function substringMatch(q, name, path) {
	const n = String(name ?? "").toLowerCase();
	const p = String(path ?? "").toLowerCase();
	if (n.includes(q)) return { score: 2 };
	return p.includes(q) ? { score: 1 } : null;
}
/** 保管库文件 → 候选的统一形状：{ path, name, mtime, isFolder, ext }；跳过 .obsidian / .trash 等隐藏目录。 */
function vaultFileModel(f) {
	const path = String(f?.path ?? "");
	if (!path || path.split("/").some((seg) => seg.startsWith("."))) return null;
	const isFolder = !String(f?.extension ?? "");
	return { path, name: String(f?.name ?? path), mtime: Number(f?.stat?.mtime ?? 0), isFolder, ext: isFolder ? "" : String(f.extension).toLowerCase() };
}
/** 候选：按 token 模糊匹配（matcher 注入），空 token 按最近修改排；最多 20 条。文件夹排同分文件之后（文件更常被引用）。 */
function fileCandidates(token, files, match = substringMatch, limit = 20) {
	const q = String(token ?? "").toLowerCase();
	const scored = [];
	for (const f of files ?? []) {
		if (!f?.path) continue;
		const r = q ? match(q, f.name, f.path) : { score: 0 };
		if (!r) continue;
		scored.push({ f, score: Number(r.score) || 0 });
	}
	const byMtime = (a, b) => (b.f.mtime ?? 0) - (a.f.mtime ?? 0);
	const byScore = (a, b) => b.score - a.score || Number(a.f.isFolder) - Number(b.f.isFolder) || a.f.path.localeCompare(b.f.path);
	return scored.sort(q ? byScore : byMtime).slice(0, limit).map((x) => x.f);
}
/** 选中候选：文件 / 文件夹 → 反引号相对路径；图片 → 附件（path 给预览条命名）。 */
function mentionPick(f) {
	const path = String(f?.path ?? "");
	const mime = IMAGE_EXT_MIME[f?.ext];
	if (f && !f.isFolder && mime) return { kind: "image", path, mimeType: mime };
	return { kind: "path", insert: `\`${path}${f?.isFolder ? "/" : ""}\`` };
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
		...(call?.name === "edit" || call?.name === "write" ? editTarget(call, resultEntry) : {}), // path / beforeTs / diff / diffRows（可回滚目标）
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
	if (m.diffRows?.length) body += diffHtml(m.diffRows); // edit：结果自带的 unified diff
	if (m.output) body += `<pre class="code tc-out">${esc(m.output)}</pre>`;
	else if (m.started) body += `<div class="muted">⏳ 已启动，尚无输出…</div>`; // 空体卡片看起来像坏了
	if (m.path && m.beforeTs !== undefined && m.status === "ok") body += `<div class="pdh-actions"><button class="pdh-btn" data-rollback="${esc(m.path)}" data-before="${m.beforeTs ?? ""}" title="用「文件恢复」里编辑前最近的一份快照覆盖回去">回滚到编辑前</button></div>`;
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
/** /api/ask 的请求体：不忙时转向等同普通发送；images = 附件（host 入库前按模型整理）。 */
function askBody({ content, decision, busy, session, images }) {
	return { session, content, whenBusy: decision === "steer" && busy ? "steer" : "followUp", ...(images?.length ? { images } : {}) };
}
// ---------------------------------------------------------------------------
// daemon 未运行时一键启动（issue #204）：在仓库路径下经登录 shell 执行启动命令（GUI 启动的 Obsidian PATH 往往很短，
// 登录 shell 才有用户的 node）；detached，不随 Obsidian 退出；托管环境（PI_DURABLE_HOSTED_BY）里拒绝，与 CLI 同规则
// ---------------------------------------------------------------------------

/** 启动计划：能不能启动（原因）、怎么启动（file / args / cwd）。 */
function startPlan({ hostedBy, repoPath, command, shell, platform = process.platform }) {
	if (hostedBy) return { ok: false, reason: "hosted", detail: `当前进程由 host daemon 托管（PI_DURABLE_HOSTED_BY=${hostedBy}），不能从托管环境里再起一个 daemon` };
	const repo = String(repoPath ?? "").trim();
	if (!repo) return { ok: false, reason: "no-repo", detail: "还没填 daemon 仓库路径（插件设置 → daemon）" };
	const cmd = String(command ?? "").trim();
	if (!cmd) return { ok: false, reason: "no-command", detail: "启动命令是空的（插件设置 → daemon）" };
	// 日志随数据目录走：命令里带 PI_DURABLE_DATA_DIR=… 就用它（含引号写法），否则 <仓库>/data。启动输出落文件而不用管道
	// （销毁管道会让 daemon 之后写 stderr 时 EPIPE 崩溃）
	const envDir = (/[\t ]PI_DURABLE_DATA_DIR=(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/.exec(` ${cmd} `)?.slice(1).find(Boolean)) ?? null;
	const logDir = (envDir ?? repo + "/data").replace(/[\\/]+$/, "") || "/";
	const logFile = `${logDir}/plugin-start.log`;
	const q = (x) => "'" + String(x).replace(/'/g, "'\\''") + "'";
	if (platform === "win32") return { ok: true, file: "cmd.exe", args: ["/c", `if not exist "${logDir}" mkdir "${logDir}" & (${cmd}) >> "${logFile}" 2>&1`], cwd: repo, logFile };
	return { ok: true, file: shell || "/bin/sh", args: ["-lc", `mkdir -p ${q(logDir)} && (${cmd}) >> ${q(logFile)} 2>&1`], cwd: repo, logFile }; // 子 shell 里跑（不能用 exec：exec 后不能带环境变量前缀）
}
/** 日志文件尾巴（启动失败时报错用）。 */
function logTail(text, max = 400) {
	const t = String(text ?? "").replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
	return t.length > max ? "…" + t.slice(-max) : t;
}
/** 启动输出 → 错误摘要：最后一个非空行（常见报错都在末尾），压一行、截断。 */
function startupErrorSummary(output, max = 160) {
	const lines = String(output ?? "").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	const last = lines.at(-1) ?? "";
	return last.length > max ? last.slice(0, max) + "…" : last;
}
/** 启动后的等待：每次探测的间隔与总上限。 */
const START_WAIT = { intervalMs: 1000, maxMs: 30_000 };
const START_LOG_FILE = "data/plugin-start.log";

// ---------------------------------------------------------------------------
// 编辑笔记的 diff 视图与回滚（issue #203）：pi 的 edit 工具结果自带 details.diff（带上下文的 unified diff），直接渲染；
// 回滚 = 用 Obsidian「文件恢复」核心插件的快照（IndexedDB <appId>-backup / backups / { path, ts, data }，只读访问）
// 里「编辑前最近的一份」覆盖回去（vault.modify，覆盖本身也进文件恢复，可再回退）。快照库 schema 无公开文档：运行时探测，对不上就降级
// ---------------------------------------------------------------------------

/** unified diff → 行（add / del / ctx / meta）；空行跳过。 */
function diffRows(text) {
	const out = [];
	for (const raw of String(text ?? "").replace(/\r\n/g, "\n").split("\n")) {
		if (!raw.trim()) continue;
		if (/^(\+\+\+ |--- |@@ )/.test(raw)) out.push({ kind: "meta", text: raw });
		else if (raw.startsWith("+")) out.push({ kind: "add", text: raw.slice(1) });
		else if (raw.startsWith("-")) out.push({ kind: "del", text: raw.slice(1) });
		else out.push({ kind: "ctx", text: raw.replace(/^[ \t]/, "") });
	}
	return out;
}
/** diff 行 → HTML（全转义；+ 绿 - 红，hunk / 文件头淡色）；最多渲染 400 行，超出截断提示。 */
function diffHtml(rows, max = 400) {
	const list = (rows ?? []).slice(0, max);
	const body = list.map((r) => `<div class="dl ${esc(r.kind)}">${esc(r.kind === "meta" ? r.text : (r.kind === "add" ? "+ " : r.kind === "del" ? "- " : "  ") + r.text)}</div>`).join("");
	const more = (rows ?? []).length > max ? `<div class="dl meta">… 还有 ${(rows.length || 0) - max} 行</div>` : "";
	return `<div class="tc-diff">${body}${more}</div>`;
}
/**
 * write / edit 的结果条目 → 可回滚目标：{ path, beforeTs }；不是这两类、出错、或没有 path → null。
 * beforeTs 优先取发起调用的那条 assistant 条目的时间戳（call._entryTs）：文件写入发生在它之后，而「文件恢复」可能在写入后、结果落账前
 * 就给改后的内容拍了快照——用结果条目的时间当边界会挑到改后版本。没有 _entryTs 时才退回结果条目的时间戳。
 */
function editTarget(call, resultEntry) {
	if (!call || !resultEntry) return null;
	const result = resultEntry.model?.[0];
	if (!result || result.isError) return null;
	if (call.name !== "write" && call.name !== "edit") return null;
	const path = typeof call.arguments?.path === "string" && call.arguments.path.trim() ? call.arguments.path : null;
	if (!path) return null;
	const callTs = Number(call._entryTs);
	const ts = Number.isFinite(callTs) && callTs > 0 ? callTs : Number(result.timestamp ?? resultEntry.model?.[0]?.timestamp);
	return { path, beforeTs: Number.isFinite(ts) && ts > 0 ? ts : null, diff: typeof result.details?.diff === "string" ? result.details.diff : null, diffRows: typeof result.details?.diff === "string" ? diffRows(result.details.diff) : [] };
}
/**
 * 快照里挑「编辑前最近的一份」：限定 path，ts ≤ beforeTs 的最大者；beforeTs 未知时挑最新一份。
 * 跳过与当前内容相同的快照（excludeContent）：回滚到一样的内容没有意义——同名文件被删后重建时，旧快照会留着，最新的一份可能就是「改后」的样子。
 */
function pickSnapshot(records, beforeTs, path = null, { excludeContent = null } = {}) {
	let best = null;
	for (const r of records ?? []) {
		if (!r || typeof r.path !== "string" || typeof r.data !== "string" || !Number.isFinite(Number(r.ts))) continue;
		if (path !== null && r.path !== path) continue;
		if (excludeContent !== null && r.data === excludeContent) continue;
		if (beforeTs != null && Number(r.ts) > beforeTs) continue;
		if (!best || Number(r.ts) > Number(best.ts)) best = r;
	}
	return best;
}

// ---------------------------------------------------------------------------
// 输入区 / 命令面板（issue #201）：host 命令 + pi prompts（GET /api/commands，同名去重），参数语义与 pi CLI / Web UI 同源
// （substituteArgs：$1 / $ARGUMENTS / $@ / ${1:-默认} / ${@:起:长}）。host 命令全部按会话参数走，不碰 daemon 的当前会话
// ---------------------------------------------------------------------------

/** shell 风格拆参数（引号成对、空白分隔）。 */
function parseCommandArgs(str) {
	const args = [];
	let cur = "";
	let q = null;
	for (const ch of String(str ?? "")) {
		if (q) {
			if (ch === q) q = null;
			else cur += ch;
		} else if (ch === '"' || ch === "'") q = ch;
		else if (/\s/.test(ch)) {
			if (cur) {
				args.push(cur);
				cur = "";
			}
		} else cur += ch;
	}
	if (cur) args.push(cur);
	return args;
}
/** 模板展开：与 lib/ui.html 的 substituteArgs 逐字相同。 */
function substituteArgs(content, args) {
	const all = args.join(" ");
	return String(content ?? "").replace(/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g, (_m, defT, defV, slStart, slLen, simple) => {
		if (defT) {
			const v = defT === "@" || defT === "ARGUMENTS" ? all : args[parseInt(defT, 10) - 1];
			return v || defV;
		}
		if (slStart) {
			let start = parseInt(slStart, 10) - 1;
			if (start < 0) start = 0;
			if (slLen) return args.slice(start, start + parseInt(slLen, 10)).join(" ");
			return args.slice(start).join(" ");
		}
		if (simple === "ARGUMENTS" || simple === "@") return all;
		return args[parseInt(simple, 10) - 1] ?? "";
	});
}
/** 光标处的命令前缀：光标所在行从行首到光标是 "/xxx"（不含空格）→ { start, end, token }；否则 null。 */
function commandPrefix(text, caret) {
	const t = String(text ?? "");
	const c = Math.max(0, Math.min(Number(caret) || 0, t.length));
	const lineStart = t.lastIndexOf("\n", c - 1) + 1;
	const m = /^\/([^\s/]*)$/.exec(t.slice(lineStart, c));
	return m ? { start: lineStart, end: c, token: m[1] } : null;
}
/** 面板候选：按 token 前缀 / 包含过滤（空 token 全列）；host 命令在前，其余按名排序。 */
function commandCandidates(token, commands) {
	const q = String(token ?? "").toLowerCase();
	return (commands ?? [])
		.filter((c) => c && typeof c.name === "string" && (!q || c.name.toLowerCase().startsWith(q) || c.name.toLowerCase().includes(q)))
		.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "host" ? -1 : 1));
}
/** 发送时解析："/name args" → host 命令 / 自定义模板展开；不认识的命令不发送；其余原文。 */
function resolveCommand(text, commands) {
	const raw = String(text ?? "");
	const m = /^\/([^\s/]+)(?:[\s\n]+([\s\S]*))?$/.exec(raw.trim());
	if (!m) return { kind: "plain", content: raw };
	const name = m[1];
	const args = (m[2] ?? "").trim();
	const command = (commands ?? []).find((c) => c.name === name);
	if (!command) return { kind: "unknown", name, content: raw };
	if (command.kind === "host") return { kind: "host", name, args, command };
	return { kind: "custom", name, args, command, content: substituteArgs(command.body, parseCommandArgs(args)).trim() };
}

// ---------------------------------------------------------------------------
// 回答里的链接（issue #200）：MarkdownRenderer 把 [[wikilink]] / [文字](笔记) 渲染成 a.internal-link（data-href = 目标，可含 #子路径），
// 外链成 a.external-link。只在助手的 markdown 里生效，不改变 agent 的输出、也不替它解析路径
// ---------------------------------------------------------------------------

/** 渲染后的 <a> 分类：internal（保管库内链接）/ external（http(s)）/ other（其余有 href 的）/ null（不是链接）。 */
function classifyLink(anchor) {
	if (!anchor || typeof anchor !== "object" || String(anchor.tagName ?? "").toUpperCase() !== "A") return null; // 只认 <a>
	const cls = String(anchor.className ?? "");
	const getAttr = (name) => (typeof anchor.getAttribute === "function" ? anchor.getAttribute(name) : anchor.attributes?.[name] ?? null);
	const dataHref = anchor.dataset?.href ?? null;
	if (/\binternal-link\b/.test(cls)) return { kind: "internal", target: String(dataHref ?? getAttr("href") ?? "") };
	const href = String(getAttr("href") ?? dataHref ?? "");
	if (/\bexternal-link\b/.test(cls) || /^https?:\/\//i.test(href)) return { kind: "external", target: href };
	if (String(anchor.tagName ?? "").toUpperCase() === "A" && href) return { kind: "other", target: href };
	return null;
}

// ---------------------------------------------------------------------------
// 归档区的纯逻辑（issue #199）：压缩 / 重置之前的对话，用 /api/entries?before= 分页回看（只读，不在模型上下文里）。
// 边界 = 视图首条（分隔线 / head marker）的 id；会话或边界变了归档作废；与 Web UI 的归档区同义
// ---------------------------------------------------------------------------

/**
 * 归档边界：视图里最新一道分隔线（head marker：压缩摘要 / 重置，entry.head = 活跃段首条的 id）的 head——与 lib/format.js
 * 的 activeEntries 同源（活跃段 = id ≥ head，视图已按它裁剪，所以也等于视图首条的 id）。没有分隔线 → 没有归档（历史就是活跃段）。
 */
function archiveBoundary(view) {
	const marker = (view?.entries ?? []).findLast((e) => e && e.head !== undefined);
	return Number.isInteger(marker?.head) && marker.head >= 1 ? marker.head : null;
}
/** 归档是否仍然有效：会话或边界变了就作废（重新开始）。 */
function archiveValid(archive, view) {
	return Boolean(archive) && archive.conv === (view?.conversation?.id ?? null) && archive.before === archiveBoundary(view);
}
/** 把一页（时间正序）并进归档：前插、按 id 去重；返回新对象，不改入参。 */
function mergeArchive(archive, page) {
	const items = (page?.items ?? []).filter((e) => e && Number.isInteger(e.id));
	const have = new Set((archive?.entries ?? []).map((e) => e.id));
	const fresh = items.filter((e) => !have.has(e.id));
	return { ...archive, entries: [...fresh, ...(archive?.entries ?? [])], hasMore: Boolean(page?.hasMore), loading: false };
}
/** 归档状态指纹（条数 / hasMore / loading）：区块缓存的签名。 */
function archiveSig(archive) {
	return archive ? `${archive.entries.length}:${archive.hasMore}:${archive.loading}` : "none";
}
/** 下一次分页的 before：已加载归档的首条 id，没有就是边界。 */
function archiveNextBefore(archive) {
	return archive?.entries?.length ? archive.entries[0].id : (archive?.before ?? null);
}

// ---------------------------------------------------------------------------
// 模型与思考档位的纯逻辑（issue #196）：目录来自 daemon 的 GET /api/models（复用本机 pi 配置），按 provider 分组；
// 每个模型自带 thinkingLevels（由 thinkingLevelMap 决定）。只改本保管库会话：POST /api/config { session, model, thinkingLevel }
// ---------------------------------------------------------------------------

/** /api/models 的响应 → 目录（只留用得到的字段；providers[].models 每项含 id / name / contextWindow / reasoning / thinkingLevels）。 */
function modelCatalogFrom(payload) {
	const providers = (payload?.providers ?? [])
		.filter((p) => p && Array.isArray(p.models))
		.map((p) => ({ id: String(p.id), name: String(p.name ?? p.id), models: p.models.filter((m) => m && m.id) }));
	return providers.length ? { providers, default: payload.default ?? null, source: payload.source ?? "" } : null;
}
/** 目录 → 扁平选项：value = "provider/modelId"。input = 模型接受的输入模态（图片输入是否可用）。 */
function modelOptions(catalog) {
	const out = [];
	for (const p of catalog?.providers ?? []) {
		for (const m of p.models ?? []) {
			out.push({
				provider: p.id,
				modelId: String(m.id),
				value: `${p.id}/${m.id}`,
				label: `${p.name} / ${m.name ?? m.id}`,
				thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels.filter((x) => typeof x === "string") : [],
				input: Array.isArray(m.input) ? m.input.map(String) : ["text"],
				reasoning: Boolean(m.reasoning),
				contextWindow: m.contextWindow ?? null,
			});
		}
	}
	return out;
}
/** 会话当前模型对应的选项；目录里没有（被删 / 换了来源）返回 null。 */
function currentModelOption(catalog, agent) {
	const value = `${agent?.model?.provider}/${agent?.model?.modelId}`;
	return modelOptions(catalog).find((o) => o.value === value) ?? null;
}
/** 思考档位的可选项：模型的 thinkingLevels；当前档位不在列表里（旧配置 / 目录变了）也列出来，至少能显示和切走。没有则空数组。 */
function thinkingOptions(catalog, agent) {
	const levels = [...(currentModelOption(catalog, agent)?.thinkingLevels ?? [])];
	if (agent?.thinkingLevel && !levels.includes(agent.thinkingLevel)) levels.unshift(agent.thinkingLevel);
	return levels;
}
/** 换模型时的档位：新模型支持当前档位就保留；否则用新模型的最高档；新模型没有档位概念就清空（null = 模型默认）。 */
function thinkingAfterModelChange(currentLevel, nextOption) {
	const levels = nextOption?.thinkingLevels ?? [];
	if (!levels.length) return null;
	return levels.includes(currentLevel) ? currentLevel : levels[levels.length - 1];
}
/** 「glm-5.4 · high」这样的标签。 */
function agentModelLabel(agent) {
	if (!agent?.model?.modelId) return "—";
	return agent.model.modelId + (agent.thinkingLevel ? ` · ${agent.thinkingLevel}` : "");
}

// ---------------------------------------------------------------------------
// 上下文与审批的纯逻辑（issue #179）
// ---------------------------------------------------------------------------

/** 「就当前笔记提问」的请求文案：只发相对路径 + 问题，agent 自己 read——不把整篇笔记塞进上下文。 */
function askAboutNote({ path, question }) {
	const q = String(question ?? "").trim();
	return `请先用 read 工具阅读笔记 \`${path}\`，然后回答下面的问题（只基于笔记内容，笔记里没有的就直说）：\n\n${q}`;
}
/** 「处理选区」的请求文案：选区文本 + 要求；path 只作为出处。选区里有 ``` 时用更长的围栏。 */
function askAboutSelection({ path, selection, request }) {
	const sel = String(selection ?? "").replace(/\r\n/g, "\n").trimEnd();
	const fence = sel.includes("```") ? "````" : "```";
	const lang = /(?<!\.)\.(md|markdown|mdx)$/i.test(String(path ?? "")) ? "markdown" : "";
	return `以下是笔记 \`${path}\` 里选中的一段：\n\n${fence}${lang}\n${sel}\n${fence}\n\n要求：${String(request ?? "").trim()}`;
}
/** 最后一条最终回答（markdown 原文）：从后往前找第一条「有正文、没有工具调用」的 assistant 条目，不越过上下文边界。没有则 null。 */
function lastAnswer(view) {
	const entries = view?.entries ?? [];
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.head != null) break;
		if (isFinalAnswer(e)) return textBlocks(e.model?.[0]?.content);
	}
	return null;
}
/** 回答预览（通知用）：压成一行、截断。 */
function answerPreview(text, max = 120) {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? flat.slice(0, max) + "…" : flat;
}
/** 通知决策：哪些事件打扰。finished = run 完成；waiting = 新出现的待批；failed = 非用户主动的结束（aborted / reset 不打扰）。notify 关则一律不打扰。 */
function noticeDecision({ type, reason, notify }) {
	if (!notify) return false;
	if (type === "waiting") return true;
	if (type === "failed") return Boolean(reason) && reason !== "aborted" && reason !== "reset";
	return type === "finished";
}
/**
 * 从上一次到这一次的状态转移要发哪些通知（纯函数）。finished 只在没有 failure 时发——用户主动的 aborted / reset 不打扰，
 * 也不能被当成「回答完成」；新出现的待批 → 带按钮的常驻通知。
 */
function transitionNotices({ prevBusy, busy, failure, prevWaiting, waiting, answer, firstWaiting, notify }) {
	const out = [];
	if (prevBusy && !busy) {
		if (failure) {
			if (noticeDecision({ type: "failed", reason: failure, notify })) out.push({ kind: "panel", type: "failed", text: `⚠ 本轮以「${failure}」结束` });
		} else if (noticeDecision({ type: "finished", notify })) {
			out.push({ kind: "panel", type: "finished", text: `✅ 回答完成：${answer ? answerPreview(answer) : "（无文本回答）"}` });
		}
	}
	if (waiting > prevWaiting && noticeDecision({ type: "waiting", notify })) out.push({ kind: "approval", type: "waiting", text: `⏸ 等待审批：${firstWaiting?.command ?? ""}`, item: firstWaiting });
	return out;
}
/**
 * 本会话的待批：待批条目的 taskId → 任务图节点的 conversationId → 会话的 conversationId。
 * 别的会话（如 Web UI 正在用的）的待批与本插件无关——插件与 Web UI 并行隔离。
 */
function sessionApprovals({ session, pending = [], tasks = {} }) {
	if (!session) return [];
	const convId = String(session.conversationId);
	return pending.filter((p) => p && p.taskId !== undefined && String(tasks[String(p.taskId)]?.conversationId ?? "") === convId);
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
			// readyState 2 = CLOSED：服务端给了非 200 / content-type 不对，或 CORS 被拒——浏览器判定失败、不会重试，只能我们自己决定
			if (this.es.readyState === 2) {
				if (this.opened) {
					// 握过手后被拒（如会话被删后重连拿到 404）：会话可能再被建出来，5s 后重建 EventSource
					this.opened = false;
					setTimeout(() => { if (!this.stopped && this.mode === "sse") this.restart(); }, 5000);
					this.onState("reconnecting");
				} else this.fallback("SSE 被拒绝（非 200、content-type 不对或来源未放行）");
				return;
			}
			if (!this.opened && this.fails >= 2) this.fallback("SSE 连不上（来源受限或中间层不发流）");
			else this.onState("reconnecting"); // 握过手的断线：EventSource 自己重连
		};
	}
	/** 重建 EventSource（同一个地址）：会话被删后重建、或服务端换了地址的情况。 */
	restart() {
		this.closeEs();
		this.start();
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
		this.polls = 0;
		this.closeEs();
		this.onState("poll", reason);
		const tick = async () => {
			if (this.stopped) return;
			// daemon 升级 / 来源放行后要能回到流式：定时重试 SSE；再被拒就再退回轮询
			if (++this.polls % SSE_RETRY_EVERY === 0) {
				this.mode = "sse";
				this.opened = false;
				this.fails = 0;
				this.onState("reconnecting", "重试 SSE");
				this.start();
				return;
			}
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

/** 提问 / 处理选区的小对话框（issue #179）：多行输入，Cmd/Ctrl+Enter 或按钮发送。 */
class PromptModal extends (obsidian ? obsidian.Modal : class {}) {
	constructor(app, { title, placeholder = "", initial = "", submitText = "发送", onSubmit }) {
		super(app);
		Object.assign(this, { title, placeholder, initial, submitText, onSubmit });
	}
	onOpen() {
		const { contentEl } = this;
		contentEl.addClass("pdh-prompt");
		contentEl.createEl("h4", { text: this.title });
		this.input = contentEl.createEl("textarea", { cls: "pdh-input", attr: { rows: 5, placeholder: this.placeholder } });
		this.input.value = this.initial;
		const row = contentEl.createDiv({ cls: "pdh-input-row" });
		row.createEl("button", { cls: "pdh-btn mod-cta", text: this.submitText }).onclick = () => void this.submit();
		row.createEl("button", { cls: "pdh-btn", text: "取消" }).onclick = () => this.close();
		this.input.addEventListener("keydown", (ev) => {
			if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
				ev.preventDefault();
				void this.submit();
			}
		});
		window.setTimeout(() => {
			this.input.focus();
			this.input.setSelectionRange(this.input.value.length, this.input.value.length);
		}, 50);
	}
	async submit() {
		const value = this.input.value.trim();
		if (!value) return;
		this.close();
		await this.onSubmit(value);
	}
}

/** 确认框（issue #203）：一句话说明 + 确认 / 取消；确认走 onSubmit。 */
class ConfirmModal extends (obsidian ? obsidian.Modal : class {}) {
	constructor(app, { title, text, submitText = "确定", onSubmit }) {
		super(app);
		Object.assign(this, { title, text, submitText, onSubmit });
	}
	onOpen() {
		const { contentEl } = this;
		contentEl.addClass("pdh-prompt");
		contentEl.createEl("h4", { text: this.title });
		contentEl.createDiv({ cls: "pdh-note", text: this.text });
		const row = contentEl.createDiv({ cls: "pdh-input-row" });
		row.createEl("button", { cls: "pdh-btn mod-cta", text: this.submitText }).onclick = () => void this.submit();
		row.createEl("button", { cls: "pdh-btn", text: "取消" }).onclick = () => this.close();
	}
	async submit() {
		this.close();
		await this.onSubmit();
	}
}

/** 看大图（issue #233）：点图片 / 空白处关闭。 */
class ImageModal extends (obsidian ? obsidian.Modal : class {}) {
	constructor(app, src) {
		super(app);
		this.src = src;
	}
	onOpen() {
		this.contentEl.addClass("pdh-lightbox");
		const img = this.contentEl.createEl("img", { attr: { src: this.src, alt: "图片" } });
		this.modalEl.onclick = () => this.close();
		img.onclick = (ev) => { ev.stopPropagation(); this.close(); };
	}
}

/** 面板：连接与绑定 + 待批清单 + 对话尾部（SSE 驱动）+ 输入区。只看本保管库会话，与 Web UI 并行隔离。状态归插件（PiDurableHostPlugin），这里只负责画。 */
class PiView extends PiViewBase {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
		this.limit = TAIL_LIMIT;
		this.runEls = new Map(); // firstId → { sig, el }：已完成轮次的 DOM 复用
		this.simpleEls = new Map(); // 简单区块缓存：key → { sig, el }
		this.lastRenderSig = null; // 对话区指纹：没变就不动 DOM（选区保住）
		this.forceRender = false;
		this.runToggleSig = null; // 头部「全部展开 / 收起」按钮的指纹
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
	get p() {
		return this.plugin;
	}
	async onOpen() {
		this.render();
		this.timer = window.setInterval(() => this.tick(), 1000); // 走秒：只改写时长 span
	}
	async onClose() {
		window.clearInterval(this.timer);
		window.cancelAnimationFrame?.(this.raf);
	}

	// ---------- 骨架：头部（状态 / 会话 / 绑定）+ 待批 + 对话区 + 输入区 ----------
	render() {
		const el = this.contentEl;
		el.empty();
		el.addClass("pdh");
		const head = el.createDiv({ cls: "pdh-head" });
		head.createSpan({ cls: "pdh-title", text: "Pi Durable Host" });
		this.badge = head.createSpan({ cls: "pdh-badge" });
		// 轮次折叠的总结入口（每轮头部也能单独点）：有展开的 →「全部收起」，全收着 →「全部展开」（见 foldToggleState）
		// 会话下拉（issue #231）：只列本保管库的会话（保管库会话 / 按笔记分的 / 新建的），切换不改 daemon 的当前会话
		this.sessionSelect = head.createEl("select", { cls: "dropdown pdh-session-select", attr: { title: "切换本保管库的会话（不改变 Web UI 的当前会话）" } });
		this.sessionSelect.onchange = () => void this.onSessionSelect();
		this.runToggle = head.createEl("button", { cls: "pdh-btn pdh-run-toggle", text: "全部展开", attr: { type: "button" } });
		this.runToggle.onclick = () => this.p.setRunsOpen(foldToggleState(this.p.fold, this.visibleRuns()).collapse ? false : true); // 动作按全部轮次
		this.sub = head.createDiv({ cls: "pdh-sub" });
		this.bindBox = el.createDiv({ cls: "pdh-bind" });
		this.approvalsBox = el.createDiv({ cls: "pdh-approvals" });
		this.transcript = el.createDiv({ cls: "pdh-body pdh-transcript" });
		this.transcript.addEventListener("click", (ev) => this.onTranscriptClick(ev)); // 回答里的链接（issue #200）
		this.inputBox = el.createDiv({ cls: "pdh-input-box" });
		this.renderInput();
		this._paint = (conn) => this.paint(conn);
		this.paint(this.p.conn ?? { ok: false, reason: "unknown" });
	}
	/** 头部 / 待批 / 输入区重绘（插件 refreshStatus 与流状态变化时调用）。 */
	paint(conn) {
		const p = this.p;
		const live = p.view?.docs?.["pi.live"] ?? {};
		const busy = Boolean(live.run);
		const waiting = Boolean(conn?.waiting);
		this.badge.textContent = !conn?.ok ? "未连接" : p.handshake ? "协议不匹配" : waiting ? "等待审批" : busy ? "运行中" : conn?.exists ? "空闲" : "未绑定";
		this.badge.className = "pdh-badge " + (!conn?.ok || p.handshake || !conn?.exists ? "off" : waiting || busy ? "busy" : "ok");
		this.paintSessions();
		this.sub.empty();
		const cur = (p.sessions ?? []).find((x) => x.name === p.sessionName);
		this.sub.appendText(`daemon ${p.baseUrl} · 本保管库会话 ${p.sessionName}${cur && sessionNoteDesc(cur.note) ? ` · 笔记 ${sessionNoteDesc(cur.note)}` : ""}`); // 按笔记分会话时标明是哪篇（issue #231）
		const agent = p.view?.docs?.["pi.agent"];
		if (agent?.model) this.sub.appendText(` · 模型 ${agentModelLabel(agent)}`);
		if (conn?.ok && conn.exists && p.streamState !== "open" && p.streamState !== "poll-ok") {
			this.sub.createEl("br");
			this.sub.appendText(
				{
					idle: "尚未连接流",
					reconnecting: "流断开，重连中…",
					poll: `SSE 不可用，改为轮询（${p.streamDetail}）`,
					"poll-ok": "轮询中（每 5s）",
					"poll-error": `轮询失败：${p.streamDetail}`,
				}[p.streamState] ?? p.streamState,
			);
		}
		this.bindBox.empty();
		if (conn && !conn.ok && conn.reason === "unreachable") {
			this.bindBox.createDiv({ cls: "pdh-note pdh-error", text: `daemon 不可达：${conn.detail ?? ""}` });
			if (p.settings.daemonRepo) {
				this.bindBox.createEl("button", { cls: "pdh-btn mod-cta", text: "启动 daemon" }).onclick = () => void p.startDaemon();
				this.bindBox.createDiv({ cls: "pdh-note", text: `在 ${p.settings.daemonRepo} 下执行：${p.settings.daemonCommand}` });
			} else {
				this.bindBox.createEl("button", { cls: "pdh-btn", text: "填写 daemon 仓库路径以一键启动" }).onclick = () => p.openSettings();
			}
		}
		if (conn?.ok && !conn.exists) {
			this.bindBox.createEl("button", { cls: "pdh-btn mod-cta", text: `绑定本保管库会话「${p.sessionName}」` }).onclick = () => void p.bindVaultSession();
			this.bindBox.createDiv({ cls: "pdh-note", text: "绑定后 cwd = 保管库路径；只使用这个会话，与 Web UI 互不影响。" });
		} else if (p.handshake) {
			this.bindBox.createDiv({ cls: "pdh-note pdh-error", text: p.handshake });
		}
		this.renderApprovals();
		this.updateInput(busy);
		this.renderAttachments(); // 模型换了（支持图片与否）预览条的提示要跟着变
		this.schedule();
	}
	/** 对话区里的链接点击（委托）：保管库内链接 → openLinkText（Cmd/Ctrl+点击新标签页）；外链 → 系统浏览器；其余带 href 的按外链处理。 */
	onTranscriptClick(ev) {
		const img = ev.target?.closest?.("img.pdh-img");
		if (img) {
			new (ImageModal)(this.app, img.src).open(); // 点击放大（issue #233）
			return;
		}
		const rollback = ev.target?.closest?.("[data-rollback]");
		if (rollback) {
			void this.p.rollbackEdit(rollback.dataset.rollback, rollback.dataset.before ? Number(rollback.dataset.before) : null);
			return;
		}
		const anchor = ev.target?.closest?.("a");
		const link = classifyLink(anchor);
		if (!link) return;
		ev.preventDefault();
		ev.stopPropagation();
		if (link.kind === "internal") this.p.openLink(link.target, { newLeaf: ev.metaKey || ev.ctrlKey });
		else window.open(link.target, "_blank");
	}

	/** 插件帧处理之后：view 帧是结构性重置，缓存的轮次 DOM 作废；其余只需重排一次。 */
	onPluginFrame(name) {
		if (name === "view") {
			this.runEls.clear();
			this.forceRender = true; // 结构性重置：视图整体换了一份
		}
		this.schedule();
	}

	// ---------- 待批清单（issue #179）：只列本会话的待批命令；批准并继续 = /api/approve（唤醒挂起的调用），拒绝 = /api/approvals/dismiss ----------
	renderApprovals() {
		const box = this.approvalsBox;
		if (!box) return;
		box.empty();
		const items = this.p.approvals ?? [];
		if (!items.length) {
			box.style.display = "none";
			return;
		}
		box.style.display = "";
		box.createDiv({ cls: "pdh-approvals-head", text: `待批命令（本会话 ${items.length} 条）` });
		for (const item of items) {
			const waiting = item.state === "waiting";
			const row = box.createDiv({ cls: "pdh-approval" + (waiting ? " waiting" : "") });
			const top = row.createDiv({ cls: "pdh-approval-top" });
			top.createSpan({ cls: "pdh-approval-state", text: { waiting: "⏸ 等待审批", ended: "· 调用已结束", unknown: "· 状态未知", legacy: "· 旧版条目" }[item.state] ?? item.state });
			if (item.why) top.createSpan({ cls: "pdh-approval-why", text: String(item.why) });
			row.createEl("pre", { cls: "code pdh-approval-cmd", text: String(item.command ?? "") });
			const btns = row.createDiv({ cls: "pdh-approval-btns" });
			btns.createEl("button", { cls: "pdh-btn mod-cta", text: waiting ? "批准并继续" : "批准（加入清单）" }).onclick = () => void this.p.approve(item.command);
			btns.createEl("button", { cls: "pdh-btn", text: "拒绝" }).onclick = () => void this.p.dismiss(item.command);
		}
	}

	// ---------- 渲染：只渲染尾部 ----------
	schedule() {
		if (this.raf) return;
		this.raf = window.requestAnimationFrame(() => {
			this.raf = null;
			this.renderTranscript();
		});
	}
	tick() {
		const live = this.p.view?.docs?.["pi.live"];
		if (!live?.run) return;
		const byCall = new Map((live.tools ?? []).map((t) => [t.callId, t]));
		for (const span of this.transcript?.querySelectorAll(".tc-elapsed[data-call]") ?? []) {
			const t = byCall.get(span.dataset.call);
			if (!t) continue;
			const text = elapsedParts(t, t.details?.arguments ?? {}, this.p.clock, this.p.outputSeen, Date.now()).join(" · ");
			if (text !== span.textContent) span.textContent = text;
		}
	}
	/**
	 * 整个对话区的指纹：没变就不动 DOM——选区、滚动位置都保住（流式期间每秒多帧、空闲时每 5–15s 轮询，以前每次都 empty() 重建，
	 * 用户根本选不住文字）。
	 */
	renderSignature(view) {
		const live = view?.docs?.["pi.live"] ?? {};
		const entries = view?.entries ?? [];
		const archive = archiveValid(this.p.archive, view) ? this.p.archive : null;
		return [
			this.p.conn?.exists ? 1 : 0,
			view?.conversation?.id ?? "",
			entries.length,
			entries.at(-1)?.id ?? "",
			liveSignature(live),
			live.runFailure?.reason ?? "",
			this.limit,
			archive ? archiveSig(archive) : "none",
			archiveBoundary(view) ?? "",
			this.p.judges.size,
			this.p.fold.rev, // 轮次展开 / 收起
		].join("|");
	}
	/** 简单区块（归档入口 / 归档区 / 「显示更早」/ 结束原因）按 key + 签名缓存；签名变了才重建。 */
	cacheSimple(key, sig, build) {
		const rec = this.simpleEls.get(key);
		if (rec && rec.sig === sig && rec.el.isConnected) return rec.el;
		const el = build();
		el.dataset.key = key;
		this.simpleEls.set(key, { sig, el });
		return el;
	}
	/** 原地对齐：想要的节点序列 vs 当前子节点。同一节点同一位置就不动（选区保住）；不再要的移除；新节点或位置变了的插入到位。 */
	reconcile(t, desired) {
		const wanted = new Set(desired);
		for (const c of [...t.children]) if (!wanted.has(c)) c.remove();
		for (let i = 0; i < desired.length; i++) {
			const node = desired[i];
			const cur = t.children[i] ?? null;
			if (cur === node) continue;
			t.insertBefore(node, cur);
		}
	}
	renderTranscript() {
		const t = this.transcript;
		if (!t) return;
		const p = this.p;
		const view = p.view;
		const all = view?.entries ?? [];
		const allGroups = groupRuns(all); // 活跃段里的全部轮次：自动展开 / 按钮的动作都按它算
		const { groups, items, hidden } = tailGroups(all, this.limit, allGroups); // 条目按尾部窗口裁，轮次按整轮算
		p.fold = autoExpandLastRun(p.fold, allGroups); // 最新一轮（或新出现的轮次）自动展开；变了 rev 才变，下面的指纹才会变
		this.paintRunToggle(groups); // 按钮的文字按看得见的轮次算
		const sig = this.renderSignature(view);
		if (sig === this.lastRenderSig && !this.forceRender) return; // 没变：不动 DOM
		this.lastRenderSig = sig;
		this.forceRender = false;
		const stick = t.scrollTop + t.clientHeight >= t.scrollHeight - 80; // 用户在底部才跟着滚
		const anchor = stick ? null : this.anchorAt(t); // 否则记住视口顶部处的区块：重排后放回原处（顶部补内容 / 上方折叠展开都不跳）
		const desired = [];
		if (!view) {
			desired.push(this.cacheSimple("empty", p.conn?.exists ? "wait" : "unbound", () => document.createElement("div")));
			desired[0].className = "pdh-note";
			desired[0].textContent = p.conn?.exists ? "等待会话视图…" : "尚未绑定本保管库的会话。";
			this.reconcile(t, desired);
			return;
		}
		const archive = archiveValid(p.archive, view) ? p.archive : null; // 会话 / 边界变了 → null
		if (archiveBoundary(view) !== null && !(archive && archive.entries.length)) {
			// 入口固定置顶：分隔线本身可能在尾部窗口之外（压缩保留近段、之后又跑了多轮）
			const entrySig = archive ? `loading:${archive.loading}` : "none";
			desired.push(this.cacheSimple("archive-entry", entrySig, () => {
				const row = document.createElement("div");
				row.className = "pdh-epoch pdh-epoch-top";
				row.createSpan({ text: "— 上下文已压缩 · 之前的对话 " });
				if (archive?.loading) row.createSpan({ cls: "pdh-note", text: "加载中… " });
				else row.createEl("button", { cls: "pdh-btn pdh-older", text: "查看此前的对话", title: "加载分隔线之前的对话（只读回看，不在模型上下文里）" }).onclick = () => void p.loadOlder();
				row.createSpan({ text: " —" });
				return row;
			}));
		}
		const aGroups = archive ? groupRuns(archive.entries) : [];
		const aRuns = aGroups.filter((g) => g.type === "run");
		const aOpen = aRuns.filter((g) => p.fold.expanded.has(String(g.firstId))).length; // 归档区默认全收起：几百条只留一排头部
		if (archive && (archive.entries.length || !archive.hasMore)) {
			desired.push(this.cacheSimple("archive-box", `${archiveSig(archive)}:${aOpen}`, () => {
				const box = document.createElement("div");
				box.addClass("pdh-archive");
				if (archive.entries.length) {
					const headRow = box.createDiv({ cls: "pdh-archive-head" });
					headRow.createSpan({ text: `📚 此前的对话 · 已加载 ${archive.entries.length} 条（在模型上下文之外，仅供回看）` });
					if (aRuns.length) headRow.appendChild(this.makeArchiveToggle(headRow, aGroups));
					// 条目独立渲染，工具调用与结果在本批内配对
					const aIndex = new Map();
					const aCalls = new Map();
					for (const e of archive.entries) this.indexEntry(e, aIndex, aCalls);
					const actx = { resultIndex: aIndex, callIndex: aCalls, liveToolByCall: new Map(), ctx: { clock: p.clock, outputSeen: p.outputSeen, now: Date.now() } };
					const list = box.createDiv({ cls: "pdh-archive-list" });
					for (const g of aGroups) list.appendChild(this.renderGroup(g, { ...actx, open: g.type !== "run" || p.fold.expanded.has(String(g.firstId)) }));
				}
				const foot = box.createDiv({ cls: "pdh-archive-foot" });
				if (archive.loading) foot.textContent = "加载中…";
				else if (archive.hasMore) foot.createEl("button", { cls: "pdh-btn pdh-older", text: "加载更早" }).onclick = () => void p.loadOlder();
				else foot.textContent = archive.entries.length ? "── 已是最早的对话 ──" : "── 没有更早的对话 ──";
				return box;
			}));
		}
		if (hidden > 0) {
			desired.push(this.cacheSimple("older-btn", String(hidden), () => {
				const b = document.createElement("button");
				b.className = "pdh-btn pdh-older";
				b.textContent = `显示更早（还有 ${hidden} 条）`;
				b.onclick = () => {
					this.limit += TAIL_LIMIT;
					this.forceRender = true;
					this.renderTranscript();
				};
				return b;
			}));
		}
		const live = view.docs?.["pi.live"] ?? {};
		const busy = Boolean(live.run);
		const resultIndex = new Map();
		const callIndex = new Map();
		for (const e of items) this.indexEntry(e, resultIndex, callIndex);
		const liveToolByCall = new Map((live.tools ?? []).map((x) => [x.callId, x]));
		const ctx = { clock: this.p.clock, outputSeen: this.p.outputSeen, now: Date.now() };
		const lsig = liveSignature(live);
		if (!groups.length) desired.push(this.cacheSimple("no-entries", "1", () => document.createElement("div")));
		if (!groups.length) {
			desired.at(-1).className = "pdh-note";
			desired.at(-1).textContent = "（暂无对话 · 在下方输入第一条指令）";
		}
		const lastRun = [...groups].reverse().find((g) => g.type === "run") ?? null;
		for (const g of groups) {
			const running = g === lastRun && busy; // 实时区挂在最新一轮里
			const open = g.type !== "run" || p.fold.expanded.has(String(g.firstId));
			const pending = g.items.some((e) => hasToolCall(e) && (e.model ?? []).some((m) => asBlocks(m.content).some((b) => b.type === "toolCall" && !resultIndex.has(b.id))));
			const judge = this.p.judges.get(String(g.firstId));
			const gsig = `${g.type}:${g.items.length}:${g.items.at(-1)?.id}:${pending ? lsig : ""}:${judge?.flags?.length ?? 0}:${open ? 1 : 0}:${g.no}`;
			const cached = this.runEls.get(g.firstId);
			let el;
			if (cached && cached.sig === gsig && cached.el.isConnected) {
				el = cached.el; // 原节点原位置（reconcile 保证）：选区保住
				if (cached.running !== running) el.querySelector(":scope > .pdh-run-head")?.replaceWith(this.makeRunHead(g, { open, running, judge })); // 头部的「进行中」只换头部，正文不动
			} else {
				el = this.renderGroup(g, { resultIndex, callIndex, liveToolByCall, ctx, sig: lsig, judge, open, running });
			}
			this.runEls.set(g.firstId, { sig: gsig, el, running });
			if (running && open) {
				// 实时区（流式生成 + 未落账的工具槽）每帧重画：只换它自己，不动这一轮已落账的条目
				const liveEl = this.renderLive(live, { callIndex, liveToolByCall, ctx });
				const old = el.querySelector(":scope > .pdh-live");
				if (old) old.replaceWith(liveEl);
				else el.appendChild(liveEl);
			} else el.querySelector(":scope > .pdh-live")?.remove(); // run 结束 / 收起：实时区不在轮次之外留着
			desired.push(el);
		}
		if (busy && !lastRun) desired.push(this.renderLive(live, { callIndex, liveToolByCall, ctx })); // 视图还没有条目时实时区单独画
		if (!busy && live.runFailure) {
			desired.push(this.cacheSimple("run-end", live.runFailure.reason, () => document.createElement("div")));
			desired.at(-1).className = "pdh-note pdh-run-end";
			desired.at(-1).textContent = `上一轮以「${live.runFailure.reason}」结束`;
		}
		this.reconcile(t, desired);
		if (stick) t.scrollTop = t.scrollHeight;
		else if (anchor) this.restoreAnchor(t, anchor);
	}
	/** 会话下拉：列表变了（新会话 / 切换）才重建选项；当前会话选中。最后一项「＋ 新建会话…」。 */
	paintSessions() {
		const sel = this.sessionSelect;
		if (!sel) return;
		const p = this.p;
		const vault = p.app.vault.getName();
		const list = vaultSessions(p.sessions ?? [], vault);
		const sig = list.map((x) => x.name + "|" + (x.note ?? "")).join("\n") + "\n=" + p.sessionName;
		if (sig === this.sessionSig) return;
		this.sessionSig = sig;
		sel.empty();
		for (const x of list) {
			const o = sel.createEl("option", { value: x.name, text: x.name === slugForVault(vault) ? "保管库会话" : sessionNoteDesc(x.note) || x.name });
			o.title = x.name;
			if (x.name === p.sessionName) o.selected = true;
		}
		sel.createEl("option", { value: "__new__", text: "＋ 新建会话…" });
	}
	onSessionSelect() {
		const v = this.sessionSelect?.value;
		const p = this.p;
		if (v === "__new__") {
			this.sessionSelect.value = p.sessionName;
			new PromptModal(this.app, { title: "新建会话", placeholder: "会话说明（可留空）…", submitText: "创建并切换", onSubmit: (desc) => p.createSession(desc).then(() => p.repaint()) }).open();
			return;
		}
		if (v && v !== p.sessionName) void p.switchSession(v).then(() => p.repaint());
	}
	/** 头部「全部展开 / 全部收起」：文字按尾部窗口里看得见的轮次算（lastGroups），动作按活跃段的全部轮次算——点了必有可见变化。 */
	paintRunToggle(visible) {
		const btn = this.runToggle;
		if (!btn) return;
		const st = foldToggleState(this.p.fold, visible);
		const total = this.p.view ? groupRuns(this.p.view.entries ?? []) : [];
		const sig = `${st.total}:${st.open}:${total.length}`;
		if (sig === this.runToggleSig) return;
		this.runToggleSig = sig;
		btn.textContent = st.label;
		btn.disabled = st.disabled;
		btn.title = !st.total
			? "还没有对话轮次"
			: st.collapse
				? `收起全部轮次（已展开 ${st.open} 轮，每轮只留一行头部）`
				: `展开全部 ${total.length} 轮（含「显示更早」里藏着的）`;
	}
	visibleRuns() {
		return tailGroups(this.p.view?.entries ?? [], this.limit).groups;
	}
	/** 归档区头部的一体按钮：按归档自己的轮次算，文字与动作同一组。 */
	makeArchiveToggle(container, aGroups) {
		const st = foldToggleState(this.p.fold, aGroups);
		const b = container.createEl("button", { cls: "pdh-btn", text: st.label, attr: { type: "button" } });
		b.title = st.collapse ? `收起归档的全部 ${st.total} 轮（已展开 ${st.open} 轮）` : `展开归档的全部 ${st.total} 轮`;
		b.onclick = () => this.p.setRunsOpen(!st.collapse, aGroups);
		return b;
	}
	/**
	 * 阅读位置的锚：视口顶部处第一个完整可见的子区块（没有就取跨过视口顶的那一个）及其离视口顶的距离。
	 * 重排后 restoreAnchor 把它放回原处——顶部补归档内容、上方的轮次折叠 / 展开都不跳；底部追加（流式）也不拉拽正在上翻的读者。
	 */
	anchorAt(t) {
		const top = t.getBoundingClientRect().top;
		let straddle = null;
		for (const c of t.children) {
			const r = c.getBoundingClientRect();
			if (r.bottom <= top) continue; // 整个在视口上方
			const rec = { el: c, key: c.dataset.key ?? c.dataset.first ?? "", offset: r.top - top };
			if (r.top >= top - 1) return rec;
			if (!straddle) straddle = rec;
		}
		return straddle;
	}
	restoreAnchor(t, a) {
		const el = a.el.isConnected ? a.el : a.key ? [...t.children].find((c) => (c.dataset.key ?? c.dataset.first ?? "") === a.key) : null;
		if (!el) return;
		t.scrollTop += el.getBoundingClientRect().top - t.getBoundingClientRect().top - a.offset;
	}
	indexEntry(e, resultIndex, callIndex) {
		if (e.kind === "pi.tool-result") {
			const tr = e.model?.[0];
			if (tr?.toolCallId && !resultIndex.has(tr.toolCallId)) resultIndex.set(tr.toolCallId, e);
		} else if (e.kind === "pi.assistant") {
			for (const m of e.model ?? []) for (const b of asBlocks(m.content)) if (b.type === "toolCall" && b.id && !callIndex.has(b.id)) callIndex.set(b.id, b);
		}
	}
	/**
	 * 一个轮次（或分隔线）的 DOM。轮次 = 一张卡片：头部一行（▸ 时间 · 提问 → 回答预览 · 统计；点了展开 / 收起）+ 展开时的正文。
	 * 已完成的轮次不可变，按签名复用。头部按整轮算，正文只带尾部窗口里的条目。
	 */
	renderGroup(g, ctx) {
		const el = document.createElement("div");
		el.dataset.first = String(g.firstId);
		if (g.type === "epoch") {
			el.className = "pdh-epoch";
			el.textContent = `— 上下文已${g.entry.kind === "pi.reset" ? "重置" : "压缩"} —`;
			return el;
		}
		el.className = "pdh-run " + (ctx.open ? "open" : "closed") + (g.steer ? " steer" : "");
		el.appendChild(this.makeRunHead(g, ctx));
		if (!ctx.open) return el;
		const body = el.createDiv({ cls: "pdh-run-body" });
		for (const e of g.items ?? g.entries) body.appendChild(this.renderEntry(e, ctx));
		return el;
	}
	/** 轮次头部按钮（点了展开 / 收起）：可单独替换——运行状态变化时只换它，正文不动。 */
	makeRunHead(g, ctx) {
		const head = document.createElement("button");
		head.className = "pdh-run-head";
		head.type = "button";
		head.setAttribute("aria-expanded", ctx.open ? "true" : "false");
		this.paintRunHead(head, runHeadModel(g, { no: g.no, isOpen: ctx.open, busy: ctx.running, flags: ctx.judge?.flags }));
		head.onclick = () => this.p.toggleRun(g.firstId); // 同步重画（renderRuns），不等 rAF
		return head;
	}
	/** 轮次头部：第一行 序号 · 时间 · 提问预览（粗）· 转向 / 体检标记；第二行 回答预览（或进行中 / 没有回答）+ 统计。全文在 title 里。 */
	paintRunHead(head, m) {
		head.createSpan({ cls: "pdh-run-caret", text: m.open ? "▾" : "▸" });
		const main = head.createSpan({ cls: "pdh-run-main" });
		const line1 = main.createSpan({ cls: "pdh-run-line pdh-run-top" }); // 弹性行：提问负责省略，序号 · 时间 / 标记固定可见
		const when = [m.no ? `#${m.no}` : "", m.time].filter(Boolean).join(" · ");
		if (when) line1.createSpan({ cls: "pdh-run-when", text: when });
		line1.createSpan({ cls: "pdh-run-prompt", text: m.prompt });
		if (m.steer) line1.createSpan({ cls: "pdh-run-tag", text: "↳ 转向 / 追加" });
		if (m.flags.length) line1.createSpan({ cls: "pdh-run-tag warn", text: `⚠ 体检：${m.flags.join("、")}` });
		const line2 = main.createSpan({ cls: "pdh-run-line pdh-run-sub" });
		line2.createSpan({ cls: "pdh-run-ans", text: m.answer !== null ? `→ ${m.answer}` : m.running ? "⏳ 进行中…" : m.turns ? "（这一轮没有落下最终回答）" : "" });
		const stats = [m.turns ? `${m.turns} 轮响应` : "", m.tools ? `${m.tools} 次工具` : ""].filter(Boolean).join(" · ");
		if (stats) line2.createSpan({ cls: "pdh-run-stats", text: stats });
		head.title = m.title;
	}
	renderEntry(e, ctx) {
		const el = document.createElement("div");
		const kind = e.kind;
		if (kind === "pi.user") {
			el.className = "msg user";
			const bubble = el.createDiv({ cls: "bubble" });
			const text = textBlocks(e.model?.[0]?.content);
			if (text) bubble.createSpan({ text });
			// 图片附件（issue #233）：帧瘦身后无 data → /api/entry-image 懒加载；拿得到原始 base64（自包含场景）直接 data URL
			asBlocks(e.model?.[0]?.content).forEach((b, idx) => {
				if (b.type !== "image") return;
				bubble.createEl("img", { cls: "pdh-img", attr: { src: b.data ? `data:${b.mimeType};base64,${b.data}` : entryImageUrl(this.p.baseUrl, this.p.getToken(), e.id, idx), alt: "图片", loading: "lazy", title: b.bytes ? fmtImageSize(Math.round(Number(b.bytes) / 0.75)) : "点击放大" } });
			});
			if (!bubble.childElementCount) bubble.createSpan({ text: "（无文本）" });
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
						// 带上发起调用的 assistant 条目时间：回滚挑「编辑前」快照的边界（见 editTarget）
						bubble.createDiv().innerHTML = toolCardHtml(toolCardModel({ ...b, _entryTs: m?.timestamp }, ctx.resultIndex.get(b.id), ctx.liveToolByCall.get(b.id), ctx.ctx));
					}
				}
			}
			if (!bubble.childElementCount) bubble.createSpan({ cls: "muted", text: "（无内容）" });
			// 回答气泡不再放「复制 / 插入」按钮（2026-12-05 评审去掉）：面板文字可直接选中拷贝；插入用命令「把最后一条回答插入当前笔记」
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
					bubble.createDiv().innerHTML = toolCardHtml(toolCardModel(b, undefined, liveToolByCall.get(b.id), ctx.ctx));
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
		const app = this.p.app;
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
		this.attachStrip = box.createDiv({ cls: "pdh-attach-strip" }); // 图片附件预览条（issue #233），空时隐藏
		const ta = box.createEl("textarea", { cls: "pdh-input", attr: { rows: 3, placeholder: "输入指令…  Enter 发送 · Shift+Enter 换行 · Cmd/Ctrl+Enter 转向 · / 命令 · @ 文件 · 可粘贴 / 拖入图片" } });
		this.textarea = ta;
		ta.addEventListener("keydown", (ev) => this.onInputKeydown(ev));
		ta.addEventListener("input", () => this.updateCommandPalette());
		ta.addEventListener("click", () => this.updateCommandPalette());
		ta.addEventListener("blur", () => window.setTimeout(() => this.closeCommandPalette(), 150));
		// 图片：粘贴剪贴板里的图片文件；拖拽到输入区（不让 Obsidian 把文件打开）
		ta.addEventListener("paste", (ev) => {
			const files = [...(ev.clipboardData?.items ?? [])].filter((it) => it.kind === "file" && IMAGE_MIME_OK.has(it.type)).map((it) => it.getAsFile()).filter(Boolean);
			if (files.length) { ev.preventDefault(); void this.addImageFiles(files); }
		});
		for (const name of ["dragenter", "dragover"]) box.addEventListener(name, (ev) => { ev.preventDefault(); ev.stopPropagation(); box.addClass("drag"); });
		box.addEventListener("dragleave", (ev) => { if (!box.contains(ev.relatedTarget)) box.removeClass("drag"); });
		box.addEventListener("drop", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			box.removeClass("drag");
			const files = [...(ev.dataTransfer?.files ?? [])];
			if (files.length) void this.addImageFiles(files);
		});
		const row = box.createDiv({ cls: "pdh-input-row" });
		this.sendBtn = row.createEl("button", { cls: "pdh-btn mod-cta", text: "发送" });
		this.sendBtn.onclick = () => void this.send("send");
		this.steerBtn = row.createEl("button", { cls: "pdh-btn", text: "转向" });
		this.steerBtn.onclick = () => void this.send("steer");
		this.abortBtn = row.createEl("button", { cls: "pdh-btn", text: "中止" });
		this.abortBtn.onclick = () => void this.abort();
		this.pathBtn = row.createEl("button", { cls: "pdh-btn", text: "📎 插入当前笔记路径", title: "只插入相对路径；agent 自己读笔记。引用其他文件用 @" });
		this.pathBtn.onclick = () => this.insertPath();
		this.attachBtn = row.createEl("button", { cls: "pdh-btn", text: "🖼 图片", title: "附加图片（png / jpeg / gif / webp，单条最多 8 张）；也可直接粘贴或拖入输入框" });
		this.fileInput = row.createEl("input", { attr: { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", multiple: true }, cls: "pdh-file-input" });
		this.attachBtn.onclick = () => this.fileInput.click();
		this.fileInput.onchange = async () => { await this.addImageFiles([...this.fileInput.files]); this.fileInput.value = ""; };
		this.queueNote = row.createSpan({ cls: "pdh-note" });
		this.renderAttachments(true);
	}
	// ---------- 图片附件（issue #233）：入列前按 host 的限制拦下并说明；归插件，面板关了再开还在 ----------
	async addImageFiles(files) {
		for (const f of files) {
			const bytes = new Uint8Array(await f.arrayBuffer());
			this.addAttachment({ mimeType: f.type, data: bytesToBase64(bytes), name: f.name || null });
		}
	}
	/** @ 候选里选中的保管库图片（issue #232）。 */
	async attachVaultImage(file) {
		const buf = await this.p.app.vault.readBinary(file);
		this.addAttachment({ mimeType: IMAGE_EXT_MIME[String(file.extension).toLowerCase()], data: bytesToBase64(new Uint8Array(buf)), name: file.name });
	}
	addAttachment({ mimeType, data, name }) {
		const r = imageAttachmentCheck({ mimeType, data, count: this.p.attachments.length });
		if (!r.ok) { new (obsidian.Notice)(`${name ? name + "：" : ""}${r.reason}`, 5000); return false; }
		this.p.attachments.push({ mimeType, data, name });
		this.renderAttachments();
		return true;
	}
	/** 预览条：缩略图 + 大小 + 删除；当前模型不支持图片输入时直说（host 仍会入库并在回复里附说明）。 */
	renderAttachments(force = false) {
		const strip = this.attachStrip;
		if (!strip) return;
		const list = this.p.attachments;
		const ok = modelAcceptsImages(this.p.catalog, this.p.view?.docs?.["pi.agent"]);
		const sig = `${list.length}:${list.map((a) => a.name + a.data.length).join("|")}:${ok}`;
		if (!force && sig === this.attachSig) return;
		this.attachSig = sig;
		strip.hidden = !list.length;
		strip.empty();
		list.forEach((a, i) => {
			const cell = strip.createSpan({ cls: "pdh-att" });
			cell.createEl("img", { attr: { src: `data:${a.mimeType};base64,${a.data}`, alt: a.name ?? "图片", title: a.name ?? "图片" } });
			cell.createSpan({ cls: "pdh-att-size", text: fmtImageSize(a.data.length) });
			cell.createEl("button", { cls: "pdh-att-x", text: "×", attr: { type: "button", title: "移除" } }).onclick = () => { this.p.attachments.splice(i, 1); this.renderAttachments(); };
		});
		if (list.length && !ok) strip.createSpan({ cls: "pdh-att-warn", text: "⚠ 当前模型不支持图片输入：图会留在会话记录里，但不进模型上下文" });
	}
	updateInput(busy) {
		if (!this.sendBtn) return;
		this.steerBtn.disabled = !busy;
		this.abortBtn.disabled = !busy;
		this.sendBtn.textContent = busy ? "排队发送" : "发送";
	}
	/** 把当前笔记的相对路径插到输入光标处（issue #179）。 */
	insertPath() {
		const file = this.p.activeFile();
		if (!file) {
			new (obsidian.Notice)("没有当前笔记");
			return;
		}
		const ta = this.textarea;
		const start = ta.selectionStart ?? ta.value.length;
		const end = ta.selectionEnd ?? ta.value.length;
		const insert = "`" + file.path + "`";
		ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
		ta.focus();
		ta.selectionStart = ta.selectionEnd = start + insert.length;
	}
	// ---------- / 命令面板（issue #201）与 @ 文件候选（issue #232）：当前行是 "/xxx"（无空格）或 "@xxx" 时弹候选；↑↓ 选、Enter/Tab 插入、Esc 关 ----------
	onInputKeydown(ev) {
		if (this.palette) {
			if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
				ev.preventDefault();
				this.movePalette(ev.key === "ArrowDown" ? 1 : -1);
				return;
			}
			if (ev.key === "Enter" || ev.key === "Tab") {
				ev.preventDefault();
				this.choosePalette();
				return;
			}
			if (ev.key === "Escape") {
				ev.preventDefault();
				this.closeCommandPalette();
				return;
			}
		}
		const d = keyDecision({ key: ev.key, shiftKey: ev.shiftKey, metaOrCtrl: ev.metaKey || ev.ctrlKey });
		if (d === "none" || d === "newline") return;
		ev.preventDefault();
		void this.send(d);
	}
	async updateCommandPalette() {
		const ta = this.textarea;
		if (!ta) return;
		const caret = ta.selectionStart ?? ta.value.length;
		const pre = commandPrefix(ta.value, caret);
		if (pre) {
			await this.p.loadCustomCommands();
			this.openCommandPaletteItems(pre, commandCandidates(pre.token, this.p.allCommands()), "command");
			return;
		}
		const men = mentionPrefix(ta.value, caret);
		if (men) { this.openCommandPaletteItems(men, this.mentionItems(men.token), "mention"); return; }
		this.closeCommandPalette();
	}
	/** 保管库文件（跳过隐藏目录）与匹配器：有 Obsidian 的 fuzzySearch 就用（路径模糊匹配，文件夹名也能打），没有退回子串。 */
	vaultFiles() {
		return (this.p.app.vault.getAllLoadedFiles?.() ?? []).map((f) => Object.assign(vaultFileModel(f) ?? {}, { raw: f })).filter((f) => f.path);
	}
	matcher() {
		if (typeof obsidian.prepareQuery === "function" && typeof obsidian.fuzzySearch === "function") return (q, _name, path) => { const r = obsidian.fuzzySearch(obsidian.prepareQuery(q), path); return r ? { score: r.score } : null; };
		return substringMatch;
	}
	mentionItems(token) {
		return fileCandidates(token, this.vaultFiles(), this.matcher()).map((f) => ({
			kind: "file",
			file: f,
			name: f.isFolder ? f.name + "/" : f.name,
			description: f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "（保管库根目录）",
			source: f.isFolder ? "文件夹" : IMAGE_EXT_MIME[f.ext] ? "图片" : f.ext || "",
		}));
	}
	/** 把输入区填成 text 并弹出面板（/help 用）。 */
	openCommandPalette(text) {
		const ta = this.textarea;
		if (!ta) return;
		if (text !== undefined) {
			ta.value = text;
			ta.focus();
			ta.selectionStart = ta.selectionEnd = text.length;
		}
		void this.updateCommandPalette();
	}
	openCommandPaletteItems(pre, items, mode = "command") {
		let box = this.paletteBox;
		if (!box) {
			box = this.inputBox.createDiv({ cls: "pdh-palette" });
			this.paletteBox = box;
		}
		this.palette = { pre, items, mode, active: Math.max(0, items.findIndex((c) => c.name.startsWith(mode === "command" ? "/" + pre.token : pre.token))) };
		box.empty();
		if (!items.length) {
			box.createDiv({ cls: "pdh-palette-item muted", text: mode === "command" ? (pre.token ? `没有匹配「${pre.token}」的命令` : "没有命令（自定义命令放在 ~/.pi/agent/prompts/*.md）") : (pre.token ? `没有匹配「${pre.token}」的文件` : "保管库里没有文件") });
		}
		for (const c of items) {
			const row = box.createDiv({ cls: "pdh-palette-item" });
			const label = mode === "command" ? `/${c.name}${c.arg ? ` ${c.arg}` : c.argumentHint ? ` ${c.argumentHint}` : ""}` : c.name;
			row.createSpan({ cls: "pdh-palette-name", text: label });
			row.createSpan({ cls: "pdh-palette-desc", text: c.description ?? "" });
			if (c.source) row.createSpan({ cls: "pdh-palette-src", text: c.source });
			row.addEventListener("mousedown", (ev) => {
				ev.preventDefault();
				this.palette.active = items.indexOf(c);
				this.choosePalette();
			});
		}
		this.paintPalette();
	}
	movePalette(delta) {
		if (!this.palette?.items.length) return;
		const n = this.palette.items.length;
		this.palette.active = (this.palette.active + delta + n) % n;
		this.paintPalette();
	}
	paintPalette() {
		if (!this.paletteBox || !this.palette) return;
		[...this.paletteBox.children].forEach((el, i) => el.toggleClass?.("active", i === this.palette.active));
	}
	choosePalette() {
		const pal = this.palette;
		const ta = this.textarea;
		const c = pal?.items[pal.active];
		if (!c || !ta) {
			this.closeCommandPalette();
			return;
		}
		const start = pal.pre.start;
		const end = pal.pre.end;
		let insert = `/${c.name} `;
		if (pal.mode === "mention") {
			// 文件 / 文件夹 → 反引号相对路径（agent 自己 read / 列目录）；图片 → 作为附件，@token 原样去掉
			const pick = mentionPick(c.file);
			if (pick.kind === "image") {
				void this.attachVaultImage(c.file.raw);
				insert = "";
			} else insert = pick.insert + " ";
		}
		ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
		ta.focus();
		ta.selectionStart = ta.selectionEnd = start + insert.length;
		this.closeCommandPalette();
	}
	closeCommandPalette() {
		this.palette = null;
		this.paletteBox?.remove();
		this.paletteBox = null;
	}
	async send(decision) {
		const raw = (this.textarea?.value ?? "").trim();
		const images = askImages(this.p.attachments); // 图片附件随提问一起发（issue #233）
		if (!raw && !images.length) return;
		// 命令（issue #201）：host 命令就地执行；自定义命令按模板展开后发送；不认识的命令不发送
		const resolved = resolveCommand(raw, this.p.allCommands());
		if (resolved.kind === "unknown") {
			new (obsidian.Notice)(`未知命令 /${resolved.name}（输入 / 查看可用命令）`, 4000);
			return;
		}
		if (resolved.kind === "host") {
			this.textarea.value = "";
			try {
				const said = await this.p.execHostCommand(resolved.command, resolved.args);
				if (said) new (obsidian.Notice)(said, 3000);
			} catch (error) {
				new (obsidian.Notice)(`/${resolved.name} 失败：${error?.message ?? error}`, 6000);
			}
			return;
		}
		const content = resolved.kind === "custom" ? resolved.content : raw;
		if (!content && !images.length) {
			new (obsidian.Notice)("命令展开后是空的", 3000);
			return;
		}
		const busy = Boolean(this.p.view?.docs?.["pi.live"]?.run);
		const body = askBody({ content, decision, busy, session: this.p.sessionName, images });
		this.textarea.value = "";
		try {
			const r = await this.p.ask(content, { whenBusy: body.whenBusy, images });
			if (r?.imageNotes?.length) new (obsidian.Notice)(`图片已整理：${r.imageNotes.join("；")}`, 6000); // 入库前的缩放 / 转码 / 剔除说明
			if (images.length) {
				this.p.attachments = [];
				this.renderAttachments();
			}
			if (this.queueNote) {
				this.queueNote.textContent = !busy ? "" : body.whenBusy === "steer" ? "已转向当前 run" : "已排队：当前 run 结束后执行";
				window.setTimeout(() => this.queueNote && (this.queueNote.textContent = ""), 4000);
			}
		} catch (error) {
			this.textarea.value = raw; // 失败退回原始输入（命令不展开）
			new (obsidian.Notice)(`发送失败：${error?.message ?? error}`, 5000);
		}
	}
	async abort() {
		try {
			await this.p.api.post("/api/abort", { session: this.p.sessionName });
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

/**
 * 插件本体。会话视图、流、体检记录、待批清单、通知都归这里（issue #179）：通知要在面板没开时也触发，视图只负责画。
 * 全程不读也不改 daemon 的「当前会话」——与 Web UI 并行隔离（issue #185 / #187）。
 */
class PiDurableHostPlugin extends PiPluginBase {
	async onload() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, (await this.loadData()) ?? {});
		this.baseUrl = normalizeBaseUrl(this.settings.baseUrl);
		this.api = makeApi({ requestUrl: obsidian.requestUrl, baseUrl: this.baseUrl, getToken: () => this.getToken() });
		this.conn = { ok: false, reason: "unknown" };
		// 会话视图与流（issue #178 / #179）
		this.view = null; // 最近一帧起的会话视图（{ conversation, docs, entries }）
		this.clock = { skew: 0, started: {} }; // 工具走秒（见 applyToolClock）
		this.outputSeen = new Map(); // callId → { len, at, approx }
		this.judges = new Map(); // runFirstId → 体检记录
		this.approvals = []; // 本会话的待批（sessionApprovals）
		this.tasks = {}; // 任务图（待批 → 任务 → 会话 的归属用）
		this.catalog = null; // 模型目录（GET /api/models，refreshStatus 时刷新）
		this.archive = null; // 归档区（issue #199）：{ conv, before, entries, hasMore, loading }
		this.fold = newFold(); // 轮次折叠：展开的轮次 / 最近自动展开的那一轮（面板关了再开还在；换会话重置）
		this.sessions = []; // daemon 的会话列表（refreshStatus 刷新；面板会话下拉用，issue #231）
		this.attachments = []; // 待发的图片附件（issue #233）：{ mimeType, data, name }，归插件（面板关了再开还在）
		this.customCommands = []; // pi prompts（GET /api/commands），打开面板时刷新
		this.handshake = null;
		this.prev = { busy: false, failure: null, waiting: 0 }; // 通知的转移检测基线
		this.notices = []; // 最近的通知（dev.mjs check 用）
		this.approvalNotices = new Map(); // command → Notice：待批消失（在面板 / 别处批准或拒绝）时收起
		this.stream = null;
		this.streamKey = "";
		this.streamState = "idle";
		this.streamDetail = "";
		this.lastPoll = 0;

		this.registerView(VIEW_TYPE, (leaf) => new PiView(leaf, this));
		this.addRibbonIcon("bot", "Pi Durable Host", () => void this.openPanel());
		this.statusItem = this.addStatusBarItem();
		this.setStatus({ connected: false });
		this.statusItem.onClick?.(() => void this.openPanel()); // 状态栏条目：Obsidian 1.5+ 支持 onClick

		this.addCommand({ id: "open", name: "打开 Pi 面板", callback: () => void this.openPanel() });
		this.addCommand({ id: "bind-session", name: "绑定本保管库的会话", callback: () => void this.bindVaultSession() });
		// 上下文（issue #179）：只发相对路径 + 问题，agent 自己 read
		this.addCommand({
			id: "ask-note",
			name: "就当前笔记提问…",
			checkCallback: (checking) => {
				const file = this.activeFile();
				if (!file) return false;
				if (!checking) this.promptNote(file);
				return true;
			},
		});
		this.addCommand({
			id: "ask-selection",
			name: "处理选区…",
			checkCallback: (checking) => {
				const file = this.activeFile();
				const selection = this.activeSelection();
				if (!file || !selection) return false;
				if (!checking) this.promptSelection(file, selection);
				return true;
			},
		});
		this.addCommand({
			id: "insert-last-answer",
			name: "把最后一条回答插入当前笔记",
			checkCallback: (checking) => {
				if (!this.app.workspace.activeEditor?.editor) return false;
				if (!checking) void this.insertLastAnswer();
				return true;
			},
		});

		this.addSettingTab(new PiSettingTab(this.app, this));
		this.app.workspace.onLayoutReady(() => {
			void this.refreshStatus();
			this.pollTimer = window.setInterval(() => void this.poll(), 5000); // 待批清单没有帧，只能轮询
		});
	}

	onunload() {
		// 流随插件停；daemon 不受影响
		this.stream?.stop();
		window.clearInterval(this.pollTimer);
	}

	get sessionName() {
		return sessionNameFor(this.app.vault.getName(), this.settings);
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

	activeFile() {
		return this.app.workspace.getActiveFile?.() ?? null;
	}
	activeSelection() {
		const editor = this.app.workspace.activeEditor?.editor;
		const sel = editor?.getSelection?.() ?? "";
		return sel.trim() ? sel : null;
	}

	/**
	 * 加载「此前的对话」一页（issue #199）：压缩 / 重置之前的条目，按会话参数读、只读回看。会话或边界变了就从头开始；
	 * 请求期间边界又变了就丢弃这一页。返回归档状态。
	 */
	async loadOlder() {
		const view = this.view;
		const boundary = archiveBoundary(view);
		if (!boundary) return null;
		if (!archiveValid(this.archive, view)) this.archive = { conv: view.conversation?.id ?? null, before: boundary, entries: [], hasMore: true, loading: false };
		if (!this.archive.hasMore || this.archive.loading) return this.archive;
		this.archive = { ...this.archive, loading: true };
		this.repaint();
		try {
			const r = await this.api.get(`/api/entries?before=${archiveNextBefore(this.archive)}&limit=50&session=${encodeURIComponent(this.sessionName)}`);
			if (!archiveValid(this.archive, view)) return this.archive; // 期间边界变了：丢弃
			this.archive = mergeArchive(this.archive, r);
		} catch (error) {
			this.archive = { ...this.archive, loading: false };
			new (obsidian.Notice)(`加载更早的对话失败：${error?.message ?? error}`, 6000);
		}
		this.repaint();
		return this.archive;
	}

	/** 本保管库会话的 agent 配置（模型 / 思考档位 / cwd…）：流在就有最新的；没在按会话读一次。 */
	async agent() {
		const fromView = this.view?.docs?.["pi.agent"];
		if (fromView?.model) return fromView;
		return (await this.api.get(sessionStateUrl(this.sessionName)).catch(() => null))?.docs?.["pi.agent"] ?? null;
	}
	/** 切换本保管库会话的模型（issue #196）：档位按新模型调整（当前档位不支持就切到新模型的最高档）。只改这个会话。 */
	async applyModel(option, { thinkingLevel } = {}) {
		if (!option) throw new ApiError("没有可选的模型", 0);
		const current = await this.agent();
		const level = thinkingLevel !== undefined ? thinkingLevel : thinkingAfterModelChange(current?.thinkingLevel ?? null, option);
		const r = await this.api.post("/api/config", {
			session: this.sessionName,
			model: { provider: option.provider, modelId: option.modelId },
			...(level ? { thinkingLevel: level } : {}),
		});
		await this.refreshStatus();
		return { agent: r?.agent ?? null, thinkingLevel: level };
	}
	/** 切换本保管库会话的思考档位（null = 模型默认）。 */
	async applyThinking(level) {
		const r = await this.api.post("/api/config", { session: this.sessionName, ...(level ? { thinkingLevel: level } : { thinkingLevel: null }) });
		await this.refreshStatus();
		return r?.agent ?? null;
	}

	/** 发送前保存当前文件（issue #178：agent 读的是磁盘上的笔记；Obsidian 平时自动保存，这里补一刀）。 */
	async saveActiveFile() {
		const file = this.activeFile();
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

	// ---------- 状态（状态栏 / 面板徽标 / 待批清单）----------
	/** 轮询节流：运行中或有待批时每 5s，空闲时 15s。 */
	poll() {
		const busy = Boolean(this.view?.docs?.["pi.live"]?.run);
		const gap = busy || this.approvals.length ? 5000 : 15000;
		if (Date.now() - this.lastPoll < gap) return Promise.resolve(this.conn);
		return this.refreshStatus();
	}
	/**
	 * 连接检测 + 本保管库会话的状态。不读 daemon 的「当前会话」：运行中取会话自己的视图，等待审批只算本会话的待批
	 * （待批 → 任务图 → 会话，见 sessionApprovals）。流在时视图以流为准，没在才按会话读一次。
	 */
	async refreshStatus() {
		this.lastPoll = Date.now();
		const name = this.sessionName;
		try {
			const info = classifyConnection(await this.api.get("/api/sessions"));
			this.sessions = info.ok ? info.sessions : []; // 面板会话下拉（issue #231）
			if (!info.ok) {
				this.conn = info;
				this.setStatus({ connected: false });
			} else {
				const session = info.sessions.find((s) => s.name === name) ?? null;
				let st = { exists: false, busy: false, waiting: 0 };
				if (session) {
					const [approvals, graph, state, models] = await Promise.all([
						this.api.get("/api/approvals").catch(() => ({ pending: [] })),
						this.api.get("/api/tasks").catch(() => ({ graph: { tasks: {} } })),
						this.view ? Promise.resolve(null) : this.api.get(sessionStateUrl(name, false)).catch(() => null),
						this.api.get("/api/models").catch(() => null),
					]);
					const catalog = modelCatalogFrom(models);
					if (catalog) this.catalog = catalog; // 拿不到目录时保留上一次的（设置里还能看）
					if (state?.view && !this.stream) this.view = state.view; // 没有流时用整份视图
					this.tasks = graph?.graph?.tasks ?? {};
					const pending = approvals.pending ?? [];
					this.approvals = sessionApprovals({ session, pending, tasks: this.tasks });
					st = sessionStatus({ session, state: this.view ? { docs: this.view.docs } : state, pending, tasks: this.tasks });
				} else {
					this.approvals = [];
					this.tasks = {};
				}
				this.conn = { ok: true, session: name, exists: st.exists, busy: st.busy, waiting: st.waiting > 0, waitingCount: st.waiting };
				this.setStatus({ connected: true, busy: st.busy, waiting: st.waiting > 0 });
			}
		} catch (error) {
			this.conn = { ok: false, reason: "unreachable", detail: error?.message ?? String(error) };
			this.setStatus({ connected: false });
		}
		this.ensureStream();
		this.detectTransitions(); // 新出现的待批 → 通知
		this.repaint();
		return this.conn;
	}
	repaint() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view?._paint?.(this.conn);
	}

	// ---------- 轮次折叠：点轮次头部 / 面板头部「全部展开 · 收起」/ 归档区的轮次 ----------
	/** 展开或收起一轮（firstId = 轮次首条 id）。改完同步重画：点击要立即响应，不等 rAF（窗口被遮挡时它不跑）。 */
	toggleRun(firstId) {
		this.fold = toggleRunFold(this.fold, firstId);
		this.renderRuns();
	}
	/** 把这些轮次（默认当前视图里的全部轮次）全部展开 / 收起。 */
	setRunsOpen(open, groups = groupRuns(this.view?.entries ?? [])) {
		this.fold = foldRuns(this.fold, groups, open);
		this.renderRuns();
	}
	renderRuns() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view?.renderTranscript?.();
	}

	// ---------- 流（issue #185 / #178）：归插件所有 ----------
	/** 流的键 = 地址 | token | 会话；键变了或还没连 → 连；不可达 / 未绑定 → 停。 */
	ensureStream() {
		const key = `${this.baseUrl}|${this.getToken()}|${this.sessionName}`;
		if (this.conn?.ok && this.conn.exists && key !== this.streamKey) this.connect(key);
		else if (!this.conn?.ok || !this.conn.exists) {
			this.stream?.stop();
			this.stream = null;
			this.streamKey = "";
		}
	}
	connect(key) {
		this.stream?.stop();
		this.streamKey = key;
		this.view = null;
		this.handshake = null;
		this.fold = newFold(); // 换了会话 / 地址：展开状态从头来（最新一轮仍会自动展开）
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view?.onPluginFrame?.("view"); // 结构性重置
		this.stream = new SessionStream({
			EventSource: globalThis.EventSource,
			fetchJson: (path) => this.api.get(path),
			baseUrl: this.baseUrl,
			token: this.getToken(),
			session: this.sessionName,
			onFrame: (name, data) => this.onFrame(name, data),
			onState: (state, detail) => {
				// poll-ok / poll-error 不带原因时保留退回轮询的原因（面板上要说明为什么在轮询）
				if (detail !== undefined || !["poll-ok", "poll-error"].includes(state)) this.streamDetail = detail ?? "";
				this.streamState = state;
				this.repaint();
			},
		});
		this.streamState = "idle";
		this.stream.start();
	}
	onFrame(name, data) {
		if (name === "session") {
			this.handshake = handshakeIssue(data, this.sessionName);
			if (this.stream?.mode === "sse") {
				this.streamState = "open";
				this.repaint();
			}
			return;
		}
		if (name === "judge") {
			if (data?.runFirstId != null) this.judges.set(String(data.runFirstId), data);
			this.repaint();
			return;
		}
		if (name === "stream") {
			// 服务端结束了这条流（会话被删 / watch 结束）：连接随即关闭，EventSource 自动重连
			if (data?.state === "ended") {
				this.streamState = "reconnecting";
				this.repaint();
			}
			return;
		}
		const before = this.view;
		this.view = applyFrame(this.view, name, data);
		if (name === "view" || name === "live") applyToolClock(this.clock, data?.toolStarted);
		if (name === "view" || name === "live") trackOutputSeen(this.outputSeen, this.view?.docs?.["pi.live"]?.tools);
		if (this.view === before) return;
		if (name === "live" || name === "docs" || (name === "view" && this.stream?.mode === "poll")) this.syncBusy(); // 轮询模式只有 view 帧
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view?.onPluginFrame?.(name);
	}
	/** 视图里的 pi.live.run 变化 → 状态栏 / conn.busy，并做通知的转移检测。 */
	syncBusy() {
		const busy = Boolean(this.view?.docs?.["pi.live"]?.run);
		if (this.conn?.ok && this.conn.exists && this.conn.busy !== busy) {
			this.conn = { ...this.conn, busy };
			this.setStatus({ connected: true, busy, waiting: this.conn.waiting });
			this.repaint(); // 面板徽标 / 输入区（中止、转向是否可点）随 live 帧立即更新，不等下一次轮询
		}
		this.detectTransitions();
	}
	/** 哪些事件打扰（transitionNotices）：run 完成（回答预览 +「打开面板」）、新出现的待批（带批准 / 拒绝）、非用户主动的结束。 */
	detectTransitions() {
		const live = this.view?.docs?.["pi.live"] ?? {};
		const waitingItems = this.approvals.filter((p) => p.state === "waiting");
		const decisions = transitionNotices({
			prevBusy: this.prev.busy,
			busy: Boolean(live.run),
			failure: live.runFailure?.reason ?? null,
			prevWaiting: this.prev.waiting,
			waiting: waitingItems.length,
			answer: lastAnswer(this.view),
			firstWaiting: waitingItems[0],
			notify: this.settings.notify !== false,
		});
		for (const d of decisions) this.notify(d.text, d.kind, d.item);
		this.prev = { busy: Boolean(live.run), failure: live.runFailure?.reason ?? null, waiting: waitingItems.length };
		this.syncApprovalNotices();
	}
	/** 待批清单里已经没有的命令，它的常驻通知收起——可能是在面板 / Web UI / CLI 批准或拒绝的。 */
	syncApprovalNotices() {
		const live = new Set(this.approvals.filter((p) => p.state === "waiting").map((p) => p.command));
		for (const [command, notice] of [...this.approvalNotices]) {
			if (live.has(command)) continue;
			try {
				notice.hide();
			} catch {}
			this.approvalNotices.delete(command);
		}
	}
	/**
	 * 弹通知。只走正式 API：`new Notice(message: string | DocumentFragment, duration)`——文字和按钮放进 DocumentFragment 交给构造函数
	 * （运行时确认过按片段挂载、按钮可点）。不用 `addButton` / `messageEl`：它们在 Obsidian Typings 里标为 Unofficial。
	 */
	notify(text, kind, item) {
		if (!obsidian.Notice) return null;
		const frag = document.createDocumentFragment();
		frag.createSpan({ cls: "pdh-notice-text", text });
		const button = (label, onClick) => {
			const b = document.createElement("button");
			b.className = "notice-cta pdh-notice-btn"; // notice-cta：Obsidian 自己的通知按钮样式
			b.textContent = label;
			b.onclick = (ev) => {
				ev.stopPropagation();
				onClick();
			};
			frag.appendChild(b);
		};
		if (kind === "panel") button("打开面板", () => void this.openPanel());
		if (kind === "approval" && item) {
			button("批准并继续", () => void this.approve(item.command));
			button("拒绝", () => void this.dismiss(item.command));
		}
		const n = new obsidian.Notice(frag, kind === "approval" ? 0 : 8000);
		this.notices.push({ text, kind, at: Date.now() });
		if (this.notices.length > 20) this.notices.shift();
		if (kind === "approval" && item) this.approvalNotices.set(item.command, n);
		return n;
	}

	// ---------- 审批（issue #179）：批准并继续 = /api/approve（唤醒挂起的调用）；拒绝 = /api/approvals/dismiss ----------
	async approve(command) {
		const r = await this.api.post("/api/approve", { command });
		await this.refreshStatus();
		return r;
	}
	async dismiss(command) {
		const r = await this.api.post("/api/approvals/dismiss", { command });
		await this.refreshStatus();
		return r;
	}

	// ---------- 提问（issue #178 / #179）----------
	/** 发到本保管库会话：未绑定先绑定；发送前保存当前文件；忙时 followUp 排队 / steer 转向。 */
	async ask(content, { whenBusy = "followUp", images = [] } = {}) {
		if (!this.conn?.exists) await this.bindVaultSession();
		await this.saveActiveFile();
		const r = await this.api.post("/api/ask", askBody({ content, decision: "send", busy: whenBusy === "steer", session: this.sessionName, images }));
		// 发送即视为「忙」：轮询退路里比轮询间隔还短的 run，下一帧看到空闲才算一次完成（否则没有完成通知）；SSE 模式下由 live 帧覆盖
		if (r?.accepted !== false) this.prev.busy = true;
		return r;
	}
	promptNote(file) {
		new PromptModal(this.app, {
			title: `就「${file.path}」提问`,
			placeholder: "问题…（只发路径 + 问题，agent 自己读笔记）",
			onSubmit: (question) => this.askAbout(file, askAboutNote({ path: file.path, question })),
		}).open();
	}
	promptSelection(file, selection) {
		new PromptModal(this.app, {
			title: `处理「${file.path}」的选区`,
			placeholder: "要求…（选区文本会一起发）",
			onSubmit: (request) => this.askAbout(file, askAboutSelection({ path: file.path, selection, request })),
		}).open();
	}
	/**
	 * 就笔记提问（issue #231）：默认发到该笔记自己的会话（首次按需创建，note 标明笔记路径），发完把插件的当前会话切过去——
	 * 之后在面板里继续追问仍是这个笔记的上下文；换一篇笔记提问就换一个会话。设置里关掉「按笔记分会话」则都用当前会话。
	 */
	async askAbout(file, content) {
		const vault = this.app.vault.getName();
		const target = this.settings.perNoteSessions === false ? this.sessionName : noteSessionName(vault, file.path);
		if (target !== this.sessionName) await this.switchSession(target, { note: sessionNote(vault, file.path) });
		await this.ask(content);
		await this.openPanel();
	}
	/** 切换插件的当前会话：不存在就先建（note 标明归属）；设置持久化，流 / 视图 / 待批 / 状态栏随之切换。daemon 的当前会话不动。 */
	async switchSession(name, { note } = {}) {
		const vault = this.app.vault.getName();
		if (!(this.sessions ?? []).some((x) => x.name === name)) await this.bindSession(name, note ?? sessionNote(vault, name));
		const derived = name === slugForVault(vault);
		this.settings.sessionMode = derived ? "vault" : "custom";
		this.settings.sessionName = derived ? "" : name;
		await this.saveSettings();
		this.reconfigure();
		await this.refreshStatus();
		return name;
	}
	/** 新建会话（说明可省略；名字 = obsidian-<保管库>-<下一个序号>），切过去。 */
	async createSession(desc = "") {
		return this.switchSession(nextSessionName(this.sessions, this.app.vault.getName()), { note: sessionNote(this.app.vault.getName(), desc || "自定义") });
	}
	/** 最后一条最终回答：流在就有最新的视图；面板没开过则按会话读一次。 */
	async getLastAnswer() {
		const v = this.view ?? (await this.api.get(sessionStateUrl(this.sessionName, false)).catch(() => null))?.view ?? null;
		return lastAnswer(v);
	}
	async insertLastAnswer() {
		const text = await this.getLastAnswer();
		if (!text) {
			new (obsidian.Notice)("还没有可插入的回答");
			return false;
		}
		return this.insertAtCursor(text);
	}
	/** host 命令（issue #201）：全部按会话参数走（cwd / instructions / approve），不碰 daemon 的当前会话。 */
	hostCommands() {
		const P = this;
		return [
			{ kind: "host", name: "model", description: "切换模型 / 思考档位（打开插件设置）", exec: async () => { this.openSettings(); return "已打开设置"; } },
			{ kind: "host", name: "cwd", arg: "<path>", description: "修改本保管库会话的工作目录", exec: async (a) => { if (!a) throw new ApiError("用法：/cwd <path>", 0); await P.api.post("/api/config", { session: P.sessionName, cwd: a }); return `cwd → ${a}`; } },
			{ kind: "host", name: "instructions", arg: "<text>", description: "设置本保管库会话的指令", exec: async (a) => { if (!a) throw new ApiError("用法：/instructions <text>", 0); await P.api.post("/api/config", { session: P.sessionName, instructions: a }); return "instructions 已更新"; } },
			{ kind: "host", name: "approve", arg: "[command]", description: "批准待审批命令（不带参数 = 批准本会话全部待批）", exec: async (a) => {
				if (a) { await P.approve(a); return `已批准：${a}`; }
				const items = P.approvals.filter((p) => p.state === "waiting");
				for (const it of items) await P.approve(it.command);
				return items.length ? `已批准 ${items.length} 项` : "没有待审批项";
			} },
			{ kind: "host", name: "help", description: "再次打开命令面板", exec: async () => { P.commandHelp(); return ""; } },
		];
	}
	allCommands() {
		return [...this.hostCommands(), ...this.customCommands.map((c) => ({ ...c, kind: "custom" }))];
	}
	async loadCustomCommands() {
		try {
			this.customCommands = (await this.api.get("/api/commands"))?.commands ?? [];
		} catch {
			this.customCommands = []; // 旧 daemon 无此端点：只影响自定义命令
		}
		return this.customCommands;
	}
	openSettings() {
		const setting = this.app.setting;
		setting.open();
		setting.openTabById(PLUGIN_ID);
	}
	/** /help：把输入区填成 "/" 并弹出面板（视图在时）。 */
	commandHelp() {
		for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view?.openCommandPalette?.("/");
	}
	/** 执行 host 命令；结果文字给通知，异常抛出。 */
	async execHostCommand(command, args) {
		return command.exec(String(args ?? "").trim());
	}

	/**
	 * 读「文件恢复」里某个路径的快照（issue #203）。只读访问它的 IndexedDB：库名 <appId>-backup、store backups、记录 { path, ts, data }——
	 * schema 无公开文档，对不上就返回 null（调用方降级提示），绝不出错。
	 */
	async fileRecoverySnapshots(path) {
		try {
			const appId = this.app.appId;
			if (!appId || typeof indexedDB === "undefined") return null;
			const db = await new Promise((resolve, reject) => {
				const r = indexedDB.open(`${appId}-backup`);
				r.onsuccess = () => resolve(r.result);
				r.onerror = () => reject(r.error);
			});
			try {
				if (!db.objectStoreNames.contains("backups")) return null;
				const records = await new Promise((resolve, reject) => {
					const req = db.transaction("backups", "readonly").objectStore("backups").getAll();
					req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
					req.onerror = () => reject(req.error);
				});
				return records.filter((r) => r && r.path === path && typeof r.data === "string");
			} finally {
				db.close();
			}
		} catch {
			return null;
		}
	}
	/** 回滚到编辑前（issue #203）：取编辑前最近的一份快照 → 确认 → vault.modify（覆盖本身也进文件恢复）。返回是否完成。 */
	async rollbackEdit(path, beforeTs) {
		const records = await this.fileRecoverySnapshots(path);
		if (!records) {
			new (obsidian.Notice)(`读不到「文件恢复」的快照库（需要开启核心插件「文件恢复」；若 Obsidian 升级改了存储格式，这里要跟着改）`, 8000);
			return false;
		}
		let current = null;
		try {
			current = await this.app.vault.read(this.app.vault.getAbstractFileByPath(path));
		} catch {}
		const snap = pickSnapshot(records, beforeTs ?? null, path, { excludeContent: current });
		if (!snap) {
			new (obsidian.Notice)(`「文件恢复」里没有 ${path} 在编辑前的快照`, 6000);
			return false;
		}
		const when = new Date(snap.ts).toLocaleString();
		return new Promise((resolve) => {
			new ConfirmModal(this.app, {
				title: "回滚到编辑前",
				text: `用「文件恢复」在 ${when} 的快照覆盖 ${path}？当前内容会先进「文件恢复」，还能再回退。`,
				submitText: "覆盖回去",
				onSubmit: async () => {
					try {
						const file = this.app.vault.getAbstractFileByPath(path);
						if (file) await this.app.vault.modify(file, snap.data);
						else await this.app.vault.create(path, snap.data);
						new (obsidian.Notice)(`已回滚 ${path}（${when} 的快照）`, 4000);
						resolve(true);
					} catch (error) {
						new (obsidian.Notice)(`回滚失败：${error?.message ?? error}`, 6000);
						resolve(false);
					}
				},
			}).open();
		});
	}

	/**
	 * 一键启动 daemon（issue #204）：在仓库路径下经登录 shell 执行启动命令，detached 不随 Obsidian 退出；轮询到可达为止；
	 * 进程早退就把输出尾巴报出来；托管环境里拒绝（与 CLI 的 restart 同规则）。
	 */
	async startDaemon() {
		const plan = startPlan({ hostedBy: process.env.PI_DURABLE_HOSTED_BY, repoPath: this.settings.daemonRepo, command: this.settings.daemonCommand, shell: process.env.SHELL || null });
		if (!plan.ok) {
			new (obsidian.Notice)(plan.detail, 6000);
			return plan;
		}
		let child;
		try {
			child = require("child_process").spawn(plan.file, plan.args, { cwd: plan.cwd, detached: true, stdio: "ignore" }); // 输出已重定向到日志文件；不持管道
		} catch (error) {
			new (obsidian.Notice)(`启动失败：${error?.message ?? error}`, 8000);
			return { ok: false, reason: "spawn", detail: error?.message ?? String(error) };
		}
		child.unref?.(); // 不随 Obsidian 退出
		let ended = null;
		child.on("error", (error) => (ended = { error: error?.message ?? String(error) }));
		child.on("exit", (code, signal) => (ended = { code, signal }));
		const readLog = () => {
			try {
				return logTail(require("fs").readFileSync(plan.logFile, "utf8"));
			} catch {
				return "";
			}
		};
		const t0 = Date.now();
		while (Date.now() - t0 < START_WAIT.maxMs) {
			await new Promise((r) => setTimeout(r, START_WAIT.intervalMs));
			if (ended) {
				const tail = readLog();
				new (obsidian.Notice)(`daemon 启动失败（${ended.error ?? `退出码 ${ended.code}${ended.signal ? " / " + ended.signal : ""}`}）${tail ? "：" + startupErrorSummary(tail) : ""}\n日志：${plan.logFile}`, 10_000);
				return { ok: false, reason: "exited", detail: startupErrorSummary(tail), ended };
			}
			const info = classifyConnection(await this.api.get("/api/sessions").catch(() => null));
			if (info.ok) {
				await this.refreshStatus();
				new (obsidian.Notice)(`daemon 已启动并连接（pid ${child.pid}）`, 4000);
				return { ok: true, pid: child.pid, logFile: plan.logFile };
			}
		}
		new (obsidian.Notice)(`daemon 已拉起（pid ${child.pid}）但 ${Math.round(START_WAIT.maxMs / 1000)}s 内没有响应；日志：${plan.logFile}`, 8000);
		return { ok: false, reason: "timeout", pid: child.pid, detail: startupErrorSummary(readLog()), logFile: plan.logFile };
	}

	/** 打开保管库内链接（issue #200）：目标可含 #子路径；newLeaf = 新标签页打开（Cmd/Ctrl+点击）。返回是否成功。 */
	openLink(target, { newLeaf = false } = {}) {
		try {
			this.app.workspace.openLinkText(String(target ?? ""), "", newLeaf);
			return true;
		} catch {
			return false;
		}
	}

	/** 插到当前笔记的光标处（issue #179）。 */
	insertAtCursor(text) {
		const editor = this.app.workspace.activeEditor?.editor;
		if (!editor) {
			new (obsidian.Notice)("没有打开的笔记");
			return false;
		}
		editor.replaceSelection(text + "\n");
		return true;
	}

	/**
	 * 保管库↔会话绑定：不存在则创建（不切换当前会话）、cwd 与保管库不一致则按会话设置。
	 * 全程不改变 daemon 的「当前会话」——插件与 Web UI 并行隔离（issue #185 / #187）。
	 */
	async bindVaultSession() {
		return this.bindSession(this.sessionName);
	}
	/** 绑定指定会话（issue #231）：不存在则创建——不切换 daemon 的当前会话，note 标明归属；cwd 与保管库不一致则按会话设置。 */
	async bindSession(name, note = "") {
		const vaultPath = this.app.vault.adapter.basePath;
		const info = classifyConnection(await this.api.get("/api/sessions"));
		if (!info.ok) throw new ApiError(info.detail ?? "daemon 不可达", 0);
		const exists = info.sessions.some((s) => s.name === name);
		const readCwd = async () => (await this.api.get(sessionStateUrl(name)).catch(() => null))?.docs?.["pi.agent"]?.cwd;
		let cwd = exists ? await readCwd() : undefined;
		for (const step of bindSteps({ exists, cwd, vaultPath, name })) {
			if (step.op === "create") await this.api.post("/api/sessions", { action: "new", name, switch: false, ...(note ? { note } : {}) });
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
		new (obsidian.Setting)(containerEl).setName("daemon 地址").setDesc("常驻 daemon（node host.js serve）的地址，默认 http://127.0.0.1:7600").addText((text) =>
			text.setValue(this.plugin.settings.baseUrl).onChange(async (v) => {
				this.plugin.settings.baseUrl = v;
				await this.plugin.saveSettings();
				this.plugin.reconfigure();
			}),
		);
		new (obsidian.Setting)(containerEl).setName("访问令牌").setDesc("daemon 设置了 PI_DURABLE_TOKEN 时填写。存在本机浏览器存储（localStorage），不写进保管库。").addText((text) => {
			text.inputEl.type = "password";
			text.setValue(this.plugin.getToken()).onChange((v) => {
				this.plugin.setToken(v.trim());
				this.plugin.reconfigure();
			});
		});
		new (obsidian.Setting)(containerEl).setName("会话").setDesc("默认每个保管库一个会话（obsidian-<保管库名>，cwd = 保管库路径）；也可指定已有的会话名").addDropdown((drop) =>
			drop.addOption("vault", "按保管库派生").addOption("custom", "自定义").setValue(this.plugin.settings.sessionMode).onChange(async (v) => {
				this.plugin.settings.sessionMode = v;
				await this.plugin.saveSettings();
				this.display();
			}),
		);
		if (this.plugin.settings.sessionMode === "custom") {
			new (obsidian.Setting)(containerEl).setName("会话名").setDesc("字母 / 数字开头，可含 _ . -，最长 64").addText((text) =>
				text.setValue(this.plugin.settings.sessionName).onChange(async (v) => {
					this.plugin.settings.sessionName = v.trim();
					await this.plugin.saveSettings();
				}),
			);
		}
		new (obsidian.Setting)(containerEl).setName("按笔记分会话").setDesc("「就当前笔记提问」「处理选区」发到该笔记自己的会话（首次自动创建，cwd = 保管库，note 标明笔记路径），发完面板切到这个会话；关掉则都用当前会话。面板头部的下拉也能切换 / 新建").addToggle((toggle) =>
			toggle.setValue(this.plugin.settings.perNoteSessions !== false).onChange(async (v) => {
				this.plugin.settings.perNoteSessions = v;
				await this.plugin.saveSettings();
			}),
		);
		// 模型（issue #196）：只改本保管库会话；目录来自 daemon（复用本机 pi 配置）
		containerEl.createEl("h3", { text: "模型（本保管库会话）" });
		if (!this.plugin.conn?.exists) {
			containerEl.createDiv({ cls: "pdh-note", text: `尚未绑定本保管库会话 ${this.plugin.sessionName}——绑定后才能配置它的模型。` });
		} else if (!this.plugin.catalog) {
			containerEl.createDiv({ cls: "pdh-note", text: "拿不到模型目录（daemon 不可达或协议不匹配）。" });
			new (obsidian.Setting)(containerEl).setName("模型目录").addButton((button) => button.setButtonText("重新加载").onClick(async () => { await this.plugin.refreshStatus(); this.display(); }));
		} else {
			const plugin = this.plugin;
			const catalog = plugin.catalog;
			const modelBox = containerEl.createDiv(); // 先占位，agent() 异步回来后再往里填，保持设置项顺序
			void plugin.agent().then((agent) => {
				const current = currentModelOption(catalog, agent);
				const options = modelOptions(catalog);
				new (obsidian.Setting)(modelBox)
					.setName("模型")
					.setDesc(`目录来自 daemon：${catalog.source || "本机 pi 配置"}。当前：${agent?.model?.modelId ?? "—"}${current?.contextWindow ? ` · 上下文 ${Math.round(current.contextWindow / 1000)}k` : ""}${current?.reasoning ? " · 推理" : ""}。只改本保管库会话，不影响 Web UI 和其他会话`)
					.addDropdown((drop) => {
						for (const o of options) drop.addOption(o.value, o.label);
						const value = current?.value ?? (agent?.model ? `${agent.model.provider}/${agent.model.modelId}` : options[0]?.value ?? "");
						if (!options.some((o) => o.value === value) && value) drop.addOption(value, `${value}（目录里没有）`);
						drop.setValue(value).onChange(async (v) => {
							const opt = options.find((o) => o.value === v);
							try {
								const r = await plugin.applyModel(opt);
								new (obsidian.Notice)(`模型 → ${opt?.modelId ?? v}${r.thinkingLevel ? `，思考档位 → ${r.thinkingLevel}` : ""}`, 4000);
							} catch (error) {
								new (obsidian.Notice)(`切换模型失败：${error?.message ?? error}`, 6000);
							}
							this.display();
						});
					});
				new (obsidian.Setting)(modelBox)
					.setName("思考档位")
					.setDesc("推理深度与费用；可选档位由模型的 thinkingLevelMap 决定。「模型默认」= 不显式指定")
					.addDropdown((drop) => {
						const levels = thinkingOptions(catalog, agent);
						drop.addOption("", "模型默认");
						for (const l of levels) drop.addOption(l, l);
						drop.setValue(agent?.thinkingLevel ?? "").onChange(async (v) => {
							try {
								await plugin.applyThinking(v || null);
								new (obsidian.Notice)(`思考档位 → ${v || "模型默认"}`, 3000);
							} catch (error) {
								new (obsidian.Notice)(`切换档位失败：${error?.message ?? error}`, 6000);
							}
							this.display();
						});
					});
			});
		}
		new (obsidian.Setting)(containerEl).setName("run 结束后通知").setDesc("回答完成、等待审批、异常结束时弹出 Obsidian 通知").addToggle((toggle) =>
			toggle.setValue(this.plugin.settings.notify).onChange(async (v) => {
				this.plugin.settings.notify = v;
				await this.plugin.saveSettings();
			}),
		);
		containerEl.createEl("h3", { text: "daemon 未运行时一键启动" });
		new (obsidian.Setting)(containerEl).setName("daemon 仓库路径").setDesc("pi-durable-host 仓库的绝对路径（里面有 host.js）。启动命令在这个目录下执行").addText((text) =>
			text.setValue(this.plugin.settings.daemonRepo ?? "").setPlaceholder("/path/to/pi-durable-host").onChange(async (v) => {
				this.plugin.settings.daemonRepo = v.trim();
				await this.plugin.saveSettings();
			}),
		);
		new (obsidian.Setting)(containerEl).setName("启动命令").setDesc("经登录 shell 执行（所以有你的 PATH，能找到 node）；可带环境变量，例如 PI_DURABLE_DATA_DIR=… node host.js serve 7699。daemon 不可达时面板里有「启动 daemon」按钮").addText((text) =>
			text.setValue(this.plugin.settings.daemonCommand ?? "node host.js serve").onChange(async (v) => {
				this.plugin.settings.daemonCommand = v.trim();
				await this.plugin.saveSettings();
			}),
		);
		new (obsidian.Setting)(containerEl).setName("连接").setDesc("检查 daemon 是否可达、协议是否匹配").addButton((button) =>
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
	agentModelLabel,
	ApiError,
	archiveBoundary,
	archiveNextBefore,
	archiveValid,
	classifyLink,
	commandCandidates,
	diffHtml,
	diffRows,
	editTarget,
	pickSnapshot,
	commandPrefix,
	currentModelOption,
	modelCatalogFrom,
	modelOptions,
	SESSION_NAME_RE,
	TAIL_LIMIT,
	answerPreview,
	applyFrame,
	askAboutNote,
	askAboutSelection,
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
	lastAnswer,
	liveSignature,
	autoExpandLastRun,
	fmtRunTime,
	foldToggleState,
	foldRuns,
	newFold,
	runHeadModel,
	runPreview,
	askImages,
	bytesToBase64,
	entryImageUrl,
	fileCandidates,
	fmtImageSize,
	imageAttachmentCheck,
	IMAGE_EXT_MIME,
	IMAGE_MAX_B64,
	IMAGE_MAX_COUNT,
	IMAGE_MIME_OK,
	mentionPick,
	mentionPrefix,
	modelAcceptsImages,
	substringMatch,
	vaultFileModel,
	hash8,
	nextSessionName,
	noteSessionName,
	sessionNote,
	sessionNoteDesc,
	slugPath,
	vaultSessions,
	stripMd,
	tailGroups,
	toggleRunFold,
	thinkingAfterModelChange,
	thinkingOptions,
	makeApi,
	mergeArchive,
	parseCommandArgs,
	noticeDecision,
	resolveCommand,
	substituteArgs,
	transitionNotices,
	normalizeBaseUrl,
	sessionApprovals,
	sessionNameFor,
	sessionStateUrl,
	sessionStatus,
	SSE_RETRY_EVERY,
	START_WAIT,
	logTail,
	startupErrorSummary,
	startPlan,
	SessionStream,
	slugForVault,
	statusText,
	tailWindow,
	textBlocks,
	toolCardHtml,
	toolCardModel,
	trackOutputSeen,
};
