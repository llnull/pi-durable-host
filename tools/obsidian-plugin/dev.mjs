#!/usr/bin/env node
// Obsidian 插件的开发回路：不重启 Obsidian 就能装载新代码、在真实 Obsidian 里执行断言。
//
//   node tools/obsidian-plugin/dev.mjs install <保管库路径>     复制插件文件并启用（需 Obsidian 以调试端口运行，见下）
//   node tools/obsidian-plugin/dev.mjs reload [--vault <保管库路径>] [--cdp 9229]
//                                                               把仓库里的插件文件同步到保管库并热加载（disablePlugin + enablePlugin），立即用上新 main.js
//   node tools/obsidian-plugin/dev.mjs eval '<js>' [--cdp 9229]  在 Obsidian 主窗口里执行 JS 并打印结果
//   node tools/obsidian-plugin/dev.mjs shot <输出.png>              截 Obsidian 主窗口
//   node tools/obsidian-plugin/dev.mjs check [--base http://127.0.0.1:7699] [--cdp 9229]
//                                                               在真实 Obsidian 里跑断言（插件已加载、状态栏、命令、面板、连接、绑定）
//
// 前提：Obsidian 以调试端口启动（先完全退出，再）：
//   open -a Obsidian --args --remote-debugging-port=9229
// 调试端口只在本机回环可达；调试完正常重启 Obsidian 即关闭。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ID = "pi-durable-host";
const FILES = ["main.js", "manifest.json", "styles.css"];
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, def) => { const i = args.indexOf(name); return i === -1 ? def : args[i + 1]; };
const CDP = Number(opt("--cdp", "9229"));

/** 把插件文件装进保管库并加入已启用列表。返回 { dir, enabledNow }。不负责让 Obsidian 重新加载。 */
export function installInto(vaultPath) {
	const dir = path.join(vaultPath, ".obsidian", "plugins", ID);
	mkdirSync(dir, { recursive: true });
	for (const name of FILES) copyFileSync(path.join(HERE, name), path.join(dir, name));
	const listFile = path.join(vaultPath, ".obsidian", "community-plugins.json");
	let list = [];
	if (existsSync(listFile)) {
		try {
			const parsed = JSON.parse(readFileSync(listFile, "utf8"));
			if (Array.isArray(parsed)) list = parsed;
		} catch {
			list = [];
		}
	}
	let enabledNow = false;
	if (!list.includes(ID)) {
		list.push(ID);
		enabledNow = true;
	}
	writeFileSync(listFile, JSON.stringify(list) + "\n");
	return { dir, enabledNow, restrictedModePossible: !existsSync(listFile) };
}

async function connect() {
	const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
	const page = list.find((t) => t.type === "page" && /app:\/\/obsidian\.md\/index\.html/.test(t.url));
	if (!page) throw new Error(`CDP ${CDP} 上找不到 Obsidian 主页面——Obsidian 是否以 --remote-debugging-port=${CDP} 启动？`);
	const ws = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("CDP websocket 连接失败")); });
	let id = 0;
	const pending = new Map();
	ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
	const send = (method, params = {}) => new Promise((resolve) => { const i = ++id; pending.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })); });
	const evaluate = async (expression) => {
		const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
		return r.result?.result?.value;
	};
	return { evaluate, send, close: () => ws.close() };
}

const CHECKS = `(() => {
	const P = app.plugins.plugins["pi-durable-host"];
	const out = { loaded: Boolean(P), vault: app.vault.getName(), basePath: app.vault.adapter.basePath };
	if (!P) return out;
	out.statusItem = [...document.querySelectorAll(".status-bar-item-inner, .status-bar-item")].some((el) => /Pi：/.test(el.textContent));
	out.commands = ["open", "bind-session"].filter((c) => Boolean(app.commands.commands["pi-durable-host:" + c]));
	out.hasWebUiCommand = Boolean(app.commands.commands["pi-durable-host:open-web-ui"]);
	out.settings = { baseUrl: P.settings.baseUrl, sessionMode: P.settings.sessionMode };
	return out;
})()`;

if (cmd === "install") {
	const vault = args[1];
	if (!vault || !existsSync(path.join(vault, ".obsidian"))) { console.error("用法：dev.mjs install <保管库路径>（目录里需有 .obsidian/）"); process.exit(2); }
	const r = installInto(vault);
	console.log(`已安装到 ${r.dir}${r.enabledNow ? "，并加入已启用列表" : "（此前已启用）"}${r.restrictedModePossible ? "；该保管库此前没有 community-plugins.json——若开着受限模式，请先在设置里关闭" : ""}`);
} else if (cmd === "reload") {
	// 同步仓库里的插件文件到 Obsidian 当前保管库的安装目录，再热加载（热加载只认保管库里那份，不会自己拷文件）
	const c = await connect();
	const vault = await c.evaluate(`(() => { const p = app.plugins.plugins["${ID}"]; return p ? require("path").join(app.vault.adapter.basePath, p.manifest.dir, "..", "..", "..") : null; })()`).catch(() => null);
	c.close();
	const vaultPath = opt("--vault", vault ?? (args.includes("--vault") ? undefined : null));
	if (!vaultPath || !existsSync(path.join(vaultPath, ".obsidian"))) { console.error("找不到已安装该插件的保管库——用 dev.mjs install <保管库路径> 先装一次，或 reload --vault <路径>"); process.exit(2); }
	const r = installInto(vaultPath);
	const c2 = await connect();
	const out = await c2.evaluate(`(async () => { const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); if (app.plugins.plugins["${ID}"]) await app.plugins.disablePlugin("${ID}"); await sleep(200); await app.plugins.loadManifests(); await app.plugins.enablePlugin("${ID}"); await sleep(800); return { loaded: Boolean(app.plugins.plugins["${ID}"]) }; })()`);
	c2.close();
	console.log(JSON.stringify({ synced: r.dir, ...out }));
} else if (cmd === "shot") {
	// 截 Obsidian 主窗口（用于核对界面）：node dev.mjs shot <输出.png>
	const c = await connect();
	const r = await c.send?.("Page.captureScreenshot", { format: "png" });
	c.close();
	if (!r) { console.error("截图失败"); process.exit(1); }
	writeFileSync(args[1], Buffer.from(r.result.data, "base64"));
	console.log("截图 → " + args[1]);
} else if (cmd === "eval") {
	const c = await connect();
	console.log(JSON.stringify(await c.evaluate(args[1]), null, 1));
	c.close();
} else if (cmd === "check") {
	const base = opt("--base", "http://127.0.0.1:7699");
	const c = await connect();
	const result = await c.evaluate(`(async () => {
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
		const checks = [];
		const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail });
		let info = ${CHECKS};
		check("插件已加载", info.loaded, info.vault);
		const P = app.plugins.plugins["pi-durable-host"];
		if (P) {
			check("状态栏条目", info.statusItem);
			check("两条命令已注册，没有「在 Web UI 中打开」（插件与 Web UI 并行隔离）", info.commands.length === 2 && !info.hasWebUiCommand, info.commands.join(","));
			// 指向开发 daemon（结束时还原）
			const originalBase = P.settings.baseUrl;
			P.settings.baseUrl = ${JSON.stringify(base)}; P.reconfigure();
			const conn = await P.refreshStatus();
			check("连接 daemon（协议匹配）", conn.ok, JSON.stringify(conn));
			await app.commands.executeCommandById("pi-durable-host:open");
			await sleep(400);
			const leaves = app.workspace.getLeavesOfType("pi-durable-host-panel");
			check("面板可打开", leaves.length === 1, "leaves=" + leaves.length);
			const text = leaves[0]?.view?.contentEl?.innerText ?? "";
			check("面板显示 daemon 地址与本保管库会话，无 Web UI 入口", /daemon /.test(text) && /本保管库会话/.test(text) && !/Web UI 中打开/.test(text), text.replace(/\\s+/g, " ").slice(0, 160));
			const before = await (await fetch(${JSON.stringify(base)} + "/api/sessions")).json();
			const bound = await P.bindVaultSession();
			const sessions = await (await fetch(${JSON.stringify(base)} + "/api/sessions")).json();
			const light = await (await fetch(${JSON.stringify(base)} + "/api/state?session=" + encodeURIComponent(bound.name) + "&light=1")).json();
			check("保管库会话已存在", sessions.sessions.some((s) => s.name === bound.name), bound.name);
			check("绑定 / 刷新状态不改变 daemon 的当前会话", sessions.current === before.current, before.current + " → " + sessions.current);
			check("会话 cwd = 保管库路径", light.docs?.["pi.agent"]?.cwd === app.vault.adapter.basePath, light.docs?.["pi.agent"]?.cwd);
			check("状态反映本保管库会话（exists）", P.conn?.exists === true && P.conn?.session === bound.name, JSON.stringify(P.conn));
			const again = await P.bindVaultSession();
			check("重复绑定幂等（不再创建 / 改 cwd）", again.name === bound.name);
			const status = P.statusItem?.textContent ?? "";
			check("状态栏文案", /Pi：(空闲|运行中|等待审批)/.test(status), status);
			// 面板往返（issue #178）：在本保管库会话里跑一轮含工具调用的 run（会真的调模型）
			const leaf = app.workspace.getLeavesOfType("pi-durable-host-panel")[0];
			const V = leaf?.view;
			check("面板连上按会话的流（SSE）", V?.stream?.mode === "sse" && V?.view?.conversation?.id != null, JSON.stringify({ mode: V?.stream?.mode, state: V?.streamState, conv: V?.view?.conversation?.id }));
			const marker = "pdh-panel-" + Date.now();
			V.textarea.value = "用 bash 工具执行 echo " + marker + " && sleep 4，然后把输出原样告诉我，不要做别的。";
			await V.send("send");
			let card = null, sawRunning = false, sawStreaming = false, sawElapsed = "";
			for (let i = 0; i < 400; i++) {
				await sleep(100);
				const cards = V.contentEl.querySelectorAll(".tool-card");
				if (cards.length) {
					card = cards[cards.length - 1];
					if (card.classList.contains("running")) { sawRunning = true; sawElapsed = card.querySelector(".tc-elapsed")?.textContent ?? ""; }
				}
				if (V.contentEl.querySelector(".pdh-streaming")) sawStreaming = true;
				const done = card && !V.view?.docs?.["pi.live"]?.run && (V.view?.entries ?? []).some((e) => e.kind === "pi.assistant" && JSON.stringify(e.model ?? []).includes(marker));
				if (done) break;
			}
			const tcStatus = card?.querySelector(".tc-status")?.textContent ?? "";
			check("工具卡片：运行中 → 完成，完成后带耗时", card && card.classList.contains("ok") && /✅ 完成 · \\d/.test(tcStatus), tcStatus || "no card");
			check("工具卡片：运行中走秒 + 无输出", sawRunning && /已运行 \\d+s · ≥?\\d+s无输出/.test(sawElapsed), sawElapsed);
			check("工具卡片：命令摊开 + 输出尾巴", /echo pdh-panel-/.test(card?.querySelector(".tc-cmd")?.textContent ?? "") && (card?.querySelector(".tc-out")?.textContent ?? "").includes(marker));
			check("流式文本区出现过", sawStreaming);
			check("助手最终回答已渲染（markdown）", [...V.contentEl.querySelectorAll(".msg.agent .e-body.md")].some((el) => el.textContent.includes(marker)));
			check("输入区回到空闲（中止 / 转向禁用）", V.abortBtn.disabled === true && V.steerBtn.disabled === true);
			check("daemon 当前会话仍未变", (await (await fetch(${JSON.stringify(base)} + "/api/sessions")).json()).current === before.current);
			for (const leaf of app.workspace.getLeavesOfType("pi-durable-host-panel")) leaf.detach();
			P.settings.baseUrl = originalBase; P.reconfigure();
		}
		return checks;
	})()`);
	c.close();
	let failed = 0;
	for (const k of result) { console.log(`${k.ok ? "✔" : "✖"} ${k.name}${k.detail ? " — " + k.detail : ""}`); if (!k.ok) failed++; }
	console.log(failed ? `✖ ${failed} 项失败` : "✔ Obsidian 内检查全部通过");
	process.exit(failed ? 1 : 0);
} else {
	console.error("用法：dev.mjs install <保管库路径> | reload | eval '<js>' | check [--base URL] [--cdp 端口]");
	process.exit(2);
}
