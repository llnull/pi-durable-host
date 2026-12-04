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

test("绑定步骤：不存在 → 创建 + 设 cwd；存在非当前 → 切换后读 cwd 再按需设置；已当前且 cwd 一致 → 无事", () => {
	assert.deepEqual(I.bindSteps({ exists: false, current: "research", cwd: undefined, vaultPath: "/v", name: "obsidian-v" }), [
		{ op: "create", name: "obsidian-v" },
		{ op: "setCwd", cwd: "/v" },
	]);
	assert.deepEqual(I.bindSteps({ exists: true, current: "research", cwd: undefined, vaultPath: "/v", name: "obsidian-v" }), [
		{ op: "switch", name: "obsidian-v" },
		{ op: "readCwd" },
		{ op: "setCwdIfChanged", cwd: "/v" },
	]);
	assert.deepEqual(I.bindSteps({ exists: true, current: "obsidian-v", cwd: "/elsewhere", vaultPath: "/v", name: "obsidian-v" }), [{ op: "setCwd", cwd: "/v" }]);
	assert.deepEqual(I.bindSteps({ exists: true, current: "obsidian-v", cwd: "/v", vaultPath: "/v", name: "obsidian-v" }), []);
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

test("连接结论与状态栏文案；SSE 地址带 token 查询参数", () => {
	assert.deepEqual(I.classifyConnection({ proto: 2, current: "a", sessions: [] }), { ok: true, current: "a", sessions: [] });
	assert.equal(I.classifyConnection({ proto: 3 }).ok, false);
	assert.match(I.classifyConnection({ proto: 3 }).detail, /v3/);
	assert.equal(I.classifyConnection(undefined).ok, false);
	assert.equal(I.statusText({ connected: false }), "Pi：未连接");
	assert.equal(I.statusText({ connected: true, busy: true }), "Pi：运行中");
	assert.equal(I.statusText({ connected: true, busy: true, waiting: true }), "Pi：等待审批", "等待审批优先于运行中");
	assert.equal(I.statusText({ connected: true }), "Pi：空闲");
	assert.equal(I.eventsUrl("http://127.0.0.1:7600", ""), "http://127.0.0.1:7600/api/events");
	assert.equal(I.eventsUrl("http://127.0.0.1:7600", "a b&c"), "http://127.0.0.1:7600/api/events?token=a%20b%26c");
	assert.equal(I.normalizeBaseUrl(" http://127.0.0.1:7699/// "), "http://127.0.0.1:7699");
	assert.equal(I.normalizeBaseUrl(""), "http://127.0.0.1:7600");
});
