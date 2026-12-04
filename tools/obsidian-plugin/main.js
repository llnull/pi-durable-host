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

/** 按会话读取的轻量状态地址（issue #185）。 */
function sessionStateUrl(name) {
	return `/api/state?session=${encodeURIComponent(name)}&light=1`;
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
// 插件
// ---------------------------------------------------------------------------

class PiViewBase extends (obsidian ? obsidian.ItemView : class {}) {}
class PiView extends PiViewBase {
	constructor(leaf, plugin) {
		super(leaf);
		this.plugin = plugin;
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
	async onOpen() {
		this.render();
	}
	async onClose() {
		// nothing to clean up yet（对话面板在后续版本接入）
	}
	/** 面板 = 连接与绑定（骨架版）：状态徽标、本保管库会话、绑定按钮。没有 Web UI 入口——两者并行隔离。 */
	render(info) {
		const el = this.contentEl;
		el.empty();
		el.addClass("pdh");
		const p = this.plugin;
		const vault = p.app.vault.getName();
		const name = sessionNameFor(vault, p.settings);
		const head = el.createDiv({ cls: "pdh-head" });
		head.createSpan({ cls: "pdh-title", text: "Pi Durable Host" });
		const badge = head.createSpan({ cls: "pdh-badge" });
		const sub = head.createDiv({ cls: "pdh-sub" });
		const body = el.createDiv({ cls: "pdh-body" });
		const paint = (conn) => {
			badge.textContent = conn.ok ? (conn.waiting ? "等待审批" : conn.busy ? "运行中" : "空闲") : "未连接";
			badge.className = "pdh-badge " + (conn.ok ? (conn.waiting || conn.busy ? "busy" : "ok") : "off");
			sub.empty();
			sub.appendText(`daemon ${p.baseUrl}`);
			if (conn.ok) {
				sub.createEl("br");
				sub.appendText(`本保管库会话 ${name}${conn.exists ? "" : "（未绑定）"}`);
			}
			body.empty();
			if (!conn.ok) {
				const why = conn.reason === "proto" ? conn.detail : conn.reason === "unknown" ? "正在检测连接…" : `daemon 不可达：${conn.detail ?? ""}`;
				body.createDiv({ cls: "pdh-note" }).createEl("div", { cls: "pdh-error", text: why });
				body.createDiv({ cls: "pdh-note" }).appendText("在仓库目录运行 node host.js serve（默认 http://127.0.0.1:7600），或在插件设置里改地址。");
				return;
			}
			if (!conn.exists) {
				body.createEl("button", { cls: "pdh-btn mod-cta", text: `绑定本保管库会话「${name}」` }).onclick = () => void p.bindVaultSession();
			}
			body.createDiv({ cls: "pdh-note", text: `${conn.exists ? `已绑定（cwd = ${p.app.vault.adapter.basePath}）` : "绑定后 cwd = 保管库路径"}。本插件只使用会话 ${name}，与 Web UI 互不影响。对话面板见下一版。` });
		};
		this._paint = paint;
		// 首绘用插件已知的连接状态（此前面板未打开时 refreshStatus 已经检测过）；还没检测过就现在检测
		const known = info ?? p.conn ?? { ok: false, reason: "unknown" };
		paint(known);
		if (!known.ok && known.reason === "unknown") void p.refreshStatus();
	}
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
module.exports.__internals = { ApiError, SESSION_NAME_RE, bindSteps, classifyConnection, eventsUrl, makeApi, normalizeBaseUrl, sessionNameFor, sessionStateUrl, sessionStatus, slugForVault, statusText };
