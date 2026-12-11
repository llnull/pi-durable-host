#!/usr/bin/env node
// Obsidian 插件的开发回路：不重启 Obsidian 就能装载新代码、在真实 Obsidian 里执行断言。
//
//   node tools/obsidian-plugin/dev.mjs install <保管库路径>     复制插件文件并启用（同 install.mjs；不需要调试端口）
//   node tools/obsidian-plugin/dev.mjs reload [--vault <保管库路径>] [--cdp 9229]
//                                                               把仓库里的插件文件同步到保管库并热加载（disablePlugin + enablePlugin），立即用上新 main.js
//   node tools/obsidian-plugin/dev.mjs eval '<js>' [--cdp 9229]  在 Obsidian 主窗口里执行 JS 并打印结果
//   node tools/obsidian-plugin/dev.mjs shot <输出.png>              截 Obsidian 主窗口
//   node tools/obsidian-plugin/dev.mjs check [--base http://127.0.0.1:7699] [--cdp 9229]
//                                                               在真实 Obsidian 里跑 104 项断言：加载、状态栏、命令、面板、连接、绑定、一次工具往返、审批（点通知按钮）、
//                                                               就笔记提问、处理选区、插入回答、异常结束 / 中止的通知、SSE 被拒时的轮询退路、设置页与模型切换、回答里的链接、/ 命令面板（临时放一个 pi prompt）、agent 改笔记的 diff 与回滚（临时笔记）、归档分页回看（用重置造分隔线）、一键启动（会停掉再用插件拉起开发 daemon）（脚本在 7698 起 SSE 阻断代理）；
//                                                               轮次折叠穿插在前半段：一体按钮（有展开的就显示「全部收起」）/ 点一次全收起 / 「全部展开」连藏着的轮次一起 / 点头部只动一轮且阅读位置不跳 / 新一轮自动展开、收起的不反弹 / 实时区挂在最新一轮里，归档区同样按轮次折叠
//                                                               图片输入（粘贴 → 预览条 → 发送 → 图片块渲染）与 @ 文件浏览穿插在后半段；多会话：就笔记提问落到笔记会话并切过去 / 下拉只列本保管库会话 / 切回 / 新建会话，处理选区同样，之后切回保管库会话
//                                                               （多窗口时加 --window <保管库名>；保管库里挂着大目录且没在 Obsidian 里排除时，写盘会让渲染进程全量重扫卡几分钟——对着仓库自带的 workspace 保管库跑最稳）
//                                                               （会调模型、临时切两次会话——对着开发 daemon 跑：node scripts/dev-daemon.mjs start）
//
// 前提：Obsidian 以调试端口启动（先完全退出，再）：
//   open -a Obsidian --args --remote-debugging-port=9229
// 调试端口只在本机回环可达；调试完正常重启 Obsidian 即关闭。
import { existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { installInto } from "./install.mjs";

const ID = "pi-durable-host"; // 与 install.mjs 的 PLUGIN_ID 一致
const args = process.argv.slice(2);
const cmd = args[0];
const opt = (name, def) => { const i = args.indexOf(name); return i === -1 ? def : args[i + 1]; };
const CDP = Number(opt("--cdp", "9229"));
// --window <保管库名> / --page <目标 id>：多窗口时指定要连的窗口（见 connect；reload 的 --vault 是保管库路径，别混）

// 安装逻辑在 install.mjs（installInto）：这里复用，不重复实现

/**
 * SSE 阻断代理（check 用）：REST 原样转发到 target，/api/events 回 404（带 CORS 头）——在真实 Obsidian 里触发插件的轮询退路。
 * 返回关闭函数。
 */
function startSseBlocker(target, port) {
	const t = new URL(target);
	const server = http.createServer((req, res) => {
		const origin = req.headers.origin;
		if ((req.url ?? "").startsWith("/api/events")) {
			res.writeHead(404, { "content-type": "application/json", ...(origin ? { "access-control-allow-origin": origin } : {}) });
			res.end(JSON.stringify({ error: "SSE blocked by dev.mjs sse-blocker" }));
			return;
		}
		const preq = http.request({ hostname: t.hostname, port: t.port || 80, path: req.url, method: req.method, headers: req.headers }, (pres) => {
			const headers = { ...pres.headers };
			delete headers.connection;
			delete headers["transfer-encoding"];
			res.writeHead(pres.statusCode ?? 502, headers);
			pres.pipe(res);
		});
		preq.on("error", () => { res.writeHead(502); res.end(); });
		req.pipe(preq);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve(() => new Promise((r) => server.close(() => r()))));
	});
}

/** 多窗口 / 多保管库：--window <保管库名> 或 --page <目标 id> 指定要连的窗口；都不给就取第一个。 */
async function connect() {
	const list = (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).filter((t) => t.type === "page" && /app:\/\/obsidian\.md\/index\.html/.test(t.url));
	if (!list.length) throw new Error(`CDP ${CDP} 上找不到 Obsidian 主页面——Obsidian 是否以 --remote-debugging-port=${CDP} 启动？`);
	const wantPage = opt("--page", null);
	const wantVault = opt("--window", null);
	let page = wantPage ? list.find((t) => t.id === wantPage) : null;
	if (!page && wantVault) {
		// 逐个窗口问保管库名
		for (const t of list) {
			const probe = await connectTo(t).catch(() => null);
			if (!probe) continue;
			const name = await probe.evaluate("app.vault.getName()").catch(() => null);
			probe.close();
			if (name === wantVault) { page = t; break; }
		}
		if (!page) throw new Error(`CDP ${CDP} 上没有保管库「${wantVault}」的窗口（开着：${list.length} 个）`);
	}
	if (!page) page = list[0];
	return connectTo(page);
}
async function connectTo(page) {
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
	// 多窗口时 Modal / Notice 挂在焦点窗口的文档上：把目标窗口提到前台，检查里的 DOM 断言才落在同一个文档
	await new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method: "Page.bringToFront", params: {} })); setTimeout(r, 300); });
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
	const proxyPort = Number(opt("--proxy-port", "7698"));
	const closeProxy = await startSseBlocker(base, proxyPort);
	const PROXY = "http://127.0.0.1:" + proxyPort;
	const REPO = path.resolve(new URL("../../", import.meta.url).pathname); // 仓库根（一键启动的检查用）
	const c = await connect();
	const result = await c.evaluate(`(async () => {
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
		const checks = [];
		const t0 = Date.now();
		let last = t0;
		const DEADLINE = t0 + 12 * 60_000; // 整体截止：超了就不再等，把已做的结果交回去（外层超时会丢掉全部输出）
		const overtime = () => Date.now() > DEADLINE;
		const check = (name, ok, detail) => { const now = Date.now(); checks.push({ name, ok: Boolean(ok), detail: detail ? String(detail) + " «" + ((now - last) / 1000).toFixed(1) + "s»" : "«" + ((now - last) / 1000).toFixed(1) + "s»", ms: now - last }); last = now; (window.__pdhCheckLog = window.__pdhCheckLog || []).push((ok ? "✔ " : "✖ ") + name + " " + new Date().toISOString().slice(11, 19)); };
		let info = ${CHECKS};
		check("插件已加载", info.loaded, info.vault);
		const P = app.plugins.plugins["pi-durable-host"];
		if (P) {
			const hadPanel = app.workspace.getLeavesOfType("pi-durable-host-panel").length > 0; // 用户开着的面板：跑完要原样留着
			// 多窗口：Obsidian 把 Modal / Notice 挂到焦点窗口的文档；查找时连焦点窗口的文档一起找
			const qAll = (sel) => { const docs = [document]; if (window.activeWindow && window.activeWindow.document !== document) docs.push(window.activeWindow.document); return docs.flatMap((d) => [...d.querySelectorAll(sel)]); };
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
			// 面板视图要现取：打开笔记等操作可能顶替 / 移动叶子（getLeaf(false) 拿的是当前活动叶子）
			const panel = async () => { let l = app.workspace.getLeavesOfType("pi-durable-host-panel")[0]; if (!l || !l.view?.bindBox) { for (const x of app.workspace.getLeavesOfType("pi-durable-host-panel")) x.detach(); await app.commands.executeCommandById("pi-durable-host:open"); await sleep(600); l = app.workspace.getLeavesOfType("pi-durable-host-panel")[0]; } l?.view?.renderTranscript?.(); return l?.view; }; // 视图不完整（没 bindBox）就重开 // 取到就同步渲染一次：窗口被遮挡时 rAF 不跑
			let V = await panel();
			check("连上按会话的流（SSE）", P.stream?.mode === "sse" && P.view?.conversation?.id != null, JSON.stringify({ mode: P.stream?.mode, state: P.streamState, conv: P.view?.conversation?.id }));
			const marker = "pdh-panel-" + Date.now();
			V.textarea.value = "用 bash 工具执行这条命令（原样，不要拆开）：echo " + marker + " && sleep 8，然后把输出原样告诉我，不要做别的。";
			await V.send("send");
			let card = null, sawRunning = false, sawStreaming = false, sawElapsed = "";
			for (let i = 0; i < 400 && !overtime(); i++) {
				await sleep(100);
				V.renderTranscript(); // 同步渲染再观察：窗口被遮挡时 Chromium 会暂停 rAF，不能靠它调度
				const cards = V.contentEl.querySelectorAll(".tool-card");
				if (cards.length) {
					card = cards[cards.length - 1];
					if (card.classList.contains("running")) {
						sawRunning = true;
						const t = card.querySelector(".tc-elapsed")?.textContent ?? "";
						if (/无输出/.test(t)) sawElapsed = t; // 以出现过「无输出」的那一帧为准（≥3s 才显示）
						else if (!sawElapsed) sawElapsed = t;
					}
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
			// 轮次折叠：每轮一张卡片，默认只画一行头部（序号 · 时间 · 提问 → 回答预览 · 统计），最新一轮自动展开（实时区挂在它里面）；
			// 点头部展开 / 收起；头部一体按钮：有展开的就显示「全部收起」、全收着才是「全部展开」（按「没全展开就显示全部展开」的话，部分展开时
			// 明明有开着的却让你展开，想收起得点两次——用户报告的问题），文字按看得见的轮次算、动作按全部轮次算（点了必有可见变化）；
			// 视口里正在看的轮次不因上方折叠 / 展开而跳走
			{
				const runs = () => [...V.transcript.querySelectorAll(":scope > .pdh-run")];
				const lastRun = () => runs().at(-1);
				const head = (r) => r.querySelector(":scope > .pdh-run-head");
				const body = (r) => r.querySelector(":scope > .pdh-run-body");
				const isOpen = (r) => Boolean(r) && r.classList.contains("open") && head(r).getAttribute("aria-expanded") === "true";
				const btn = V.runToggle;
				const visibleOpen = () => runs().filter((r) => r.classList.contains("open")).length;
				check("轮次折叠：最新一轮自动展开（正文挂在这一轮里），头部是按钮、带序号 · 时间 · 提问预览 → 回答预览 · 统计", runs().length >= 2 && isOpen(lastRun()) && Boolean(body(lastRun())) && [...body(lastRun()).querySelectorAll(".msg.agent .e-body.md")].some((el) => el.textContent.includes(marker)) && runs().every((r) => head(r)?.tagName === "BUTTON" && /^#[0-9]+( · .+)?$/.test(head(r).querySelector(".pdh-run-when")?.textContent ?? "") && head(r).querySelector(".pdh-run-prompt")?.textContent.length > 0) /* 残缺轮次（没有用户条目）只有序号没有时间 */ && /轮响应 · [0-9]+ 次工具/.test(head(lastRun()).querySelector(".pdh-run-stats")?.textContent ?? "") && /^→ /.test(head(lastRun()).querySelector(".pdh-run-ans")?.textContent ?? ""), JSON.stringify(runs().map((r) => head(r).innerText.replace(/\s+/g, " ").slice(0, 70))));
				// 归一：只剩最新一轮开着（上一轮检查可能留下别的开着的）
				if (visibleOpen() > 1) { btn.click(); await sleep(80); }
				if (visibleOpen() === 0) { head(lastRun()).click(); await sleep(80); }
				check("头部一体按钮：有展开的就显示「全部收起」（只有最新一轮开着时也是），不再是「全部展开」", visibleOpen() === 1 && btn.textContent === "全部收起" && btn.disabled === false, JSON.stringify({ btn: btn.textContent, open: visibleOpen() }));
				btn.click(); await sleep(80);
				check("点一次「全部收起」就全收起（不用点两次）：每轮只剩头部、正文不画，按钮变「全部展开」", visibleOpen() === 0 && btn.textContent === "全部展开" && runs().length >= 2 && runs().every((r) => r.classList.contains("closed") && !body(r) && !r.querySelector(".pdh-live")), JSON.stringify({ btn: btn.textContent, open: visibleOpen(), runs: runs().length }));
				btn.click(); await sleep(80);
				check("点「全部展开」：每轮都画出正文（提问气泡 + 历史回答），按钮变「全部收起」", btn.textContent === "全部收起" && runs().every((r) => isOpen(r) && body(r)) && V.transcript.querySelectorAll(".pdh-run-body > .msg.user").length >= runs().length - 1 && V.transcript.querySelectorAll(".msg.agent .e-body.md").length >= 2, JSON.stringify({ btn: btn.textContent, runs: runs().length, users: V.transcript.querySelectorAll(".pdh-run-body > .msg.user").length, md: V.transcript.querySelectorAll(".msg.agent .e-body.md").length }));
				// 「全部展开」连「显示更早」里藏着的轮次一起展开（动作按全部轮次算）：点开「显示更早」后新露出的轮次也都是展开的，按钮不会翻回「全部展开」
				const olderBtn = V.transcript.querySelector('[data-key="older-btn"]');
				const runsBefore = runs().length;
				if (olderBtn) { olderBtn.click(); await sleep(80); }
				check("「全部展开」连「显示更早」里藏着的轮次一起展开：点开后新露出的轮次也都展开着，按钮仍是「全部收起」", btn.textContent === "全部收起" && (!olderBtn || (runs().length > runsBefore && runs().every((r) => isOpen(r) && body(r)))), JSON.stringify({ older: Boolean(olderBtn), runsBefore, runsAfter: runs().length, btn: btn.textContent }));
				// 阅读位置：滚到中间，收起 / 展开视口上方的那一轮，视口里的轮次不动
				const t = V.transcript;
				t.scrollTop = Math.round((t.scrollHeight - t.clientHeight) / 2);
				const tTop = t.getBoundingClientRect().top;
				if (t.scrollHeight > t.clientHeight + 2) { t.scrollTop = t.scrollHeight; await sleep(50); } // 可滚就先滚到底，让上方有轮次
				const above = runs().filter((r) => r.getBoundingClientRect().bottom <= t.getBoundingClientRect().top);
				if (!above.length) {
					// 视口上方没有轮次（内容不足一屏）：没有滚动位置可保持，只验证收起 / 展开只动这一轮
					const r0 = runs()[0];
					head(r0).click(); await sleep(80);
					const c0 = runs()[0];
					const ok0 = c0.classList.contains("closed") && !body(c0) && runs().slice(1).every((r) => isOpen(r)) && btn.textContent === "全部收起";
					head(c0).click(); await sleep(80);
					check("点轮次头部收起 / 展开只动这一轮（视口上方没有轮次：阅读位置部分跳过）", ok0 && isOpen(runs()[0]) && Boolean(body(runs()[0])) && btn.textContent === "全部收起", JSON.stringify({ runs: runs().length, ok0 }));
				} else {
				const tTop0 = t.getBoundingClientRect().top;
					const anchorEl = [...t.children].find((c) => c.getBoundingClientRect().top >= tTop0 - 1) ?? [...t.children].find((c) => c.getBoundingClientRect().bottom > tTop0) ?? null; // 第一个完整可见的区块，没有就取跨过视口顶的那一个（与实现 anchorAt 同规则）
				const a0 = anchorEl?.getBoundingClientRect().top ?? null;
				const target = above.at(-1);
					head(target).click(); await sleep(80); // 收起（这一轮的 DOM 会重建，之后按 firstId 重新找）
				const closedNow = runs().find((r) => r.dataset.first === target.dataset.first);
				const a1 = anchorEl.isConnected ? anchorEl.getBoundingClientRect().top : null;
				const othersOpen = runs().filter((r) => r !== closedNow).every((r) => isOpen(r));
				const btnAfterClose = btn.textContent; // 其余都开着 → 仍是「全部收起」
					head(closedNow).click(); await sleep(80); // 再展开
				const reopened = runs().find((r) => r.dataset.first === target.dataset.first);
				const btnAfterReopen = btn.textContent;
				const a2 = anchorEl.isConnected ? anchorEl.getBoundingClientRect().top : null;
				check("点轮次头部收起 / 展开只动这一轮；其余开着时按钮一直是「全部收起」；视口里的轮次不跳（阅读位置保持）", Boolean(anchorEl) && closedNow.classList.contains("closed") && !body(closedNow) && othersOpen && btnAfterClose === "全部收起" && isOpen(reopened) && Boolean(body(reopened)) && btnAfterReopen === "全部收起" && Math.abs(a1 - a0) <= 2 && Math.abs(a2 - a0) <= 2, JSON.stringify({ above: above.length, a0, a1, a2, first: target.dataset.first, closed: closedNow.classList.contains("closed"), noBody: !body(closedNow), othersOpen, btnAfterClose, reopened: isOpen(reopened) && Boolean(body(reopened)), btnAfterReopen }));
				}
				// 用户报的场景：只有最新一轮开着 → 按钮显示「全部收起」→ 点一次全收起
				btn.click(); await sleep(80);
				head(lastRun()).click(); await sleep(80);
				const oneOpen = btn.textContent === "全部收起" && visibleOpen() === 1 && runs().slice(0, -1).every((r) => r.classList.contains("closed") && !body(r)) && isOpen(lastRun());
				btn.click(); await sleep(80);
				check("只有最新一轮开着 → 按钮显示「全部收起」→ 点一次全收起（用户报的「得点多次才对上」）", oneOpen && visibleOpen() === 0 && btn.textContent === "全部展开", JSON.stringify({ oneOpen, btn: btn.textContent, open: visibleOpen() }));
				head(lastRun()).click(); await sleep(80); // 后面的检查要用到最新一轮的正文
			}
			// 文字可选中 / 拷贝：Obsidian 全局 user-select:none，面板要自己开 text；选区在轮询刷新与 live 帧之后保持（原地 reconcilation）
			{
				const bubble = [...V.transcript.querySelectorAll(".msg.agent .e-body.md")].find((el) => el.textContent.trim().length > 12);
				const sel = window.getSelection();
				const range = document.createRange();
				range.selectNodeContents(bubble);
				sel.removeAllRanges();
				sel.addRange(range);
				const pickedLen = sel.toString().length;
				const kidsBefore = [...V.transcript.children];
				await P.refreshStatus();
				await sleep(300);
				const afterPoll = sel.toString().length;
				P.onFrame("live", { live: { run: { taskId: 999 }, tools: [] } });
				await sleep(300);
				const afterLive = sel.toString().length;
				P.onFrame("live", { live: {} });
				await sleep(300);
				const kept = kidsBefore.filter((n) => [...V.transcript.children].includes(n)).length;
				sel.removeAllRanges();
				check("面板文字可选中（user-select: text），选区在刷新 / live 帧后保持", getComputedStyle(bubble).userSelect === "text" && pickedLen > 0 && afterPoll === pickedLen && afterLive === pickedLen && kept === kidsBefore.length, JSON.stringify({ userSelect: getComputedStyle(bubble).userSelect, pickedLen, afterPoll, afterLive, kept: kept + "/" + kidsBefore.length, bubbleConnected: bubble.isConnected, ranges: sel.rangeCount, active: (document.activeElement?.className || document.activeElement?.tagName || "") + "" }));
			}
			check("输入区回到空闲（中止 / 转向禁用）", V.abortBtn.disabled === true && V.steerBtn.disabled === true);
			check("daemon 当前会话仍未变", (await (await fetch(${JSON.stringify(base)} + "/api/sessions")).json()).current === before.current);
			for (const leaf of app.workspace.getLeavesOfType("pi-durable-host-panel")) leaf.detach();
			// 上下文与审批（issue #179）
			check("命令：就当前笔记提问 / 处理选区 / 插入最后回答 已注册", ["ask-note", "ask-selection", "insert-last-answer"].every((c) => Boolean(app.commands.commands["pi-durable-host:" + c])));
			const I = P.constructor.__internals;
			const stale0 = app.vault.getAbstractFileByPath("pdh-insert-test.md");
			if (stale0) await app.vault.delete(stale0).catch(() => {});
			const note = app.vault.getMarkdownFiles().filter((f) => !f.path.startsWith(".") && (f.parent?.path ?? "/") === "/" && f.stat.size > 200).sort((x, y) => x.stat.size - y.stat.size)[0];
			const noteText = note ? await app.vault.cachedRead(note) : "";
			const title = ((noteText.split("\\n").find((l) => /^#\\s+/.test(l)) ?? noteText.split("\\n").find((l) => l.trim()) ?? "").replace(/^#+\\s*/, "").trim());
			let answer = "";
			if (note && title) {
				const nl = app.workspace.getLeaf("tab");
				await nl.openFile(note);
				await sleep(300);
				// 先收起最新一轮（状态归插件，面板没开着也生效）：新出现的轮次要自动展开，而用户收起过的旧轮次保持收起
				[...V.transcript.querySelectorAll(":scope > .pdh-run")].at(-1)?.querySelector(":scope > .pdh-run-head")?.click();
				await P.askAbout(note, I.askAboutNote({ path: note.path, question: "这篇笔记的一级标题是什么？只回复标题文字，不要加 # 号。" })); // 走真实路径（命令 → 对话框 → askAbout：按笔记分会话，issue #231）
				const usersBefore = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user").length;
				let sawRun = false;
				const askedAt = Date.now();
				for (let i = 0; i < 400 && !overtime(); i++) {
					await sleep(200);
					// 只认这一轮的新条目：视图里旧回答早就含标题，拿全视图匹配会在这轮还没开始时就误判完成
					if (P.view?.docs?.["pi.live"]?.run) sawRun = true;
					const users = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user").length;
					if (users > usersBefore && !P.view?.docs?.["pi.live"]?.run && (sawRun || Date.now() - askedAt > 3000)) break;
				}
				answer = (await P.getLastAnswer()) ?? "";
				nl.detach();
				V = await panel();
			}
			check("就当前笔记提问：agent 读了笔记并给出基于内容的回答", Boolean(note) && answer.includes(title.slice(0, 12)), JSON.stringify({ note: note?.path, title: title.slice(0, 30), answer: answer.slice(0, 80) }));
			const askEntry = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user").at(-1);
			check("就当前笔记提问：只发路径 + 问题，笔记正文不在请求里", Boolean(note) && noteText.length > 80 && !JSON.stringify(askEntry?.model ?? []).includes(noteText.slice(20, 80)));
			V.renderTranscript();
			check("工具卡片里有 read（agent 自己读笔记）", [...V.contentEl.querySelectorAll(".tc-name")].some((el) => /read/.test(el.textContent)));
			// 轮次折叠：新出现的轮次自动展开、用户收起过的保持收起；运行中实时区挂在最新一轮里；用户收起最新一轮后刷新 / live 帧不把它弹回去
			{
				const runs = () => [...V.transcript.querySelectorAll(":scope > .pdh-run")];
				const last = () => runs().at(-1);
				const head = (r) => r.querySelector(":scope > .pdh-run-head");
				check("新出现的轮次自动展开（用户收起过的保持收起）", runs().length >= 3 && last().classList.contains("open") && Boolean(last().querySelector(":scope > .pdh-run-body .tc-name")) && runs().slice(0, -1).every((r) => r.classList.contains("closed")), JSON.stringify({ runs: runs().length, open: runs().filter((r) => r.classList.contains("open")).length }));
				head(last()).click(); await sleep(80);
				await P.refreshStatus(); await sleep(150); V.renderTranscript();
				check("用户收起的最新一轮：刷新之后仍然收起（不反弹）", runs().at(-1).classList.contains("closed") && runs().every((r) => r.classList.contains("closed")), JSON.stringify({ fold: P.fold.lastFirst, last: runs().at(-1).dataset.first }));
				head(runs().at(-1)).click(); await sleep(80); // 展开回去：后面的检查要用到最新一轮的正文
			}
			// 多会话（issue #231）：「就当前笔记提问」默认发到该笔记自己的会话并切过去（note 标明笔记路径；daemon 当前会话不动）；
			// 面板会话下拉只列本保管库的会话；切回保管库会话；「新建会话」= obsidian-<保管库>-<序号>
			{
				const vaultName = app.vault.getName();
				const noteSession = I.noteSessionName(vaultName, note?.path ?? "x.md");
				const all = await (await fetch(${JSON.stringify(base)} + "/api/sessions")).json();
				const mine = I.vaultSessions(all.sessions, vaultName);
				const options = [...(V.sessionSelect?.options ?? [])].map((o) => o.value);
				check("就当前笔记提问 → 发到该笔记自己的会话并切过去（note 标明笔记路径，头部显示；daemon 当前会话不动）", Boolean(note) && P.sessionName === noteSession && all.sessions.some((s) => s.name === noteSession && (s.note ?? "") === I.sessionNote(vaultName, note.path)) && all.current === before.current && V.sessionSelect?.value === noteSession && new RegExp("本保管库会话 " + noteSession + " · 笔记 " + note.path.replace(/[.]/g, "\\.")).test(V.sub.textContent), JSON.stringify({ session: P.sessionName, noteSession, select: V.sessionSelect?.value, sub: V.sub.textContent.slice(0, 90) }));
				check("面板会话下拉只列本保管库的会话（保管库会话在前）+「新建会话」", options.length === mine.length + 1 && options.slice(0, -1).join(",") === mine.map((s) => s.name).join(",") && options[0] === bound.name && options.at(-1) === "__new__" && !options.includes("default") && !options.includes("research"), options.join(","));
				await P.switchSession(bound.name);
				for (let i = 0; i < 40 && !(P.view?.entries?.length && P.sessionName === bound.name); i++) await sleep(250);
				V = await panel();
				check("切回保管库会话：设置持久化（sessionMode=vault）、流重连、对话区回到保管库会话、下拉跟随", P.sessionName === bound.name && P.settings.sessionMode === "vault" && P.streamKey.includes(bound.name) && P.view?.conversation?.id === all.sessions.find((s) => s.name === bound.name)?.conversationId && V.sessionSelect.value === bound.name, JSON.stringify({ session: P.sessionName, mode: P.settings.sessionMode, conv: P.view?.conversation?.id }));
				const created = await P.createSession("");
				const afterNew = (await (await fetch(${JSON.stringify(base)} + "/api/sessions")).json());
				check("新建会话：obsidian-<保管库>-<下一个序号>，note 标明归属，自动切过去", created === I.nextSessionName(all.sessions, vaultName) && P.sessionName === created && afterNew.sessions.some((s) => s.name === created && s.note === I.sessionNote(vaultName, "自定义")) && afterNew.current === before.current && V.sessionSelect.value === created, JSON.stringify({ created, session: P.sessionName }));
				await P.switchSession(bound.name);
				await fetch(${JSON.stringify(base)} + "/api/sessions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "delete", name: created }) }); // 清掉检查建的会话（只解绑映射）
				V = await panel();
			}
			// 审批：危险命令 → 待批（本会话）→ 面板清单 + 通知 → 批准并继续 → 唤醒 → run 完成
			const cmd = "rm -rf /tmp/pdh-approve-" + Date.now();
			// 清掉此前中断的运行留下的同名待批（按前缀），本轮只按精确命令匹配
			for (const p of ((await (await fetch(${JSON.stringify(base)} + "/api/approvals")).json()).pending ?? []).filter((p) => String(p.command).includes("pdh-approve-"))) await fetch(${JSON.stringify(base)} + "/api/approvals/dismiss", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command: p.command }) });
			V.textarea.value = "用 bash 工具原样执行下面这一条命令（目录不存在也没关系），不要加任何别的参数或重定向，然后只回复 done：" + cmd;
			await V.send("send");
			let pendingItem = null;
			let sawLiveInRun = false;
			for (let i = 0; i < 400 && !overtime(); i++) {
				await sleep(200);
				const ap = await (await fetch(${JSON.stringify(base)} + "/api/approvals")).json();
				pendingItem = (ap.pending ?? []).find((p) => String(p.command) === cmd);
				V.renderTranscript(); // 窗口被遮挡时 rAF 不跑：同步渲染一帧再看
				if (V.transcript.querySelector(".pdh-run.open > .pdh-live")) sawLiveInRun = true; // 实时区挂在最新一轮里（折叠时一起收起）
				if (pendingItem && pendingItem.state === "waiting") break;
			}
			check("危险命令被拦下 → 待批（state=waiting）", pendingItem?.state === "waiting", JSON.stringify(pendingItem ?? null).slice(0, 160));
			check("运行中：实时区（未落账的工具槽 / 流式）挂在最新一轮里面，不在轮次之外", sawLiveInRun && !V.transcript.querySelector(":scope > .pdh-live"), "saw=" + sawLiveInRun);
			await P.refreshStatus();
			check("面板待批清单列出它（本会话）", [...V.approvalsBox.querySelectorAll(".pdh-approval-cmd")].some((el) => el.textContent === cmd));
			check("状态栏 / 徽标 = 等待审批", /等待审批/.test(P.statusItem?.textContent ?? "") && /等待审批/.test(V.badge.textContent), P.statusItem?.textContent + " / " + V.badge.textContent);
			check("通知：等待审批（带批准 / 拒绝）", P.notices.some((n) => n.kind === "approval" && n.text.includes(cmd)), JSON.stringify(P.notices.slice(-3)).slice(0, 200));
			// 审批走真实用户路径：点通知里的「批准并继续」按钮（正式 API：DocumentFragment 交给 Notice 构造函数）
			// 先记下 Notice.hide 的调用次数：hide() 靠定时器淡出移除，窗口被遮挡时定时器被节流、元素会留在 DOM 里，不能拿 DOM 消失当证据
			const noticeProto = P.notify("probe", "panel").constructor.prototype;
			if (!noticeProto.__origHide) { noticeProto.__origHide = noticeProto.hide; noticeProto.__hideCount = 0; noticeProto.hide = function (...a) { noticeProto.__hideCount++; return noticeProto.__origHide.apply(this, a); }; }
			const hideCountBefore = noticeProto.__hideCount;
			const noticeEl = [...qAll(".notice")].find((n) => (n.textContent ?? "").includes(cmd));
			const noticeBtns = noticeEl ? [...noticeEl.querySelectorAll("button")].map((b) => b.textContent).join("/") : "";
			check("等待审批的通知里有「批准并继续 / 拒绝」按钮", noticeBtns === "批准并继续/拒绝", noticeBtns || "no notice");
			noticeEl?.querySelector("button")?.click();
			await sleep(1500);
			const approvedList = ((await (await fetch(${JSON.stringify(base)} + "/api/approvals")).json()).approved ?? []).map((a) => a.command);
			check("批准进入已批准清单", pendingItem ? approvedList.includes(pendingItem.command) : false, JSON.stringify(approvedList.slice(-2)));
			for (let i = 0; i < 400 && !overtime(); i++) {
				await sleep(200);
				if (!P.view?.docs?.["pi.live"]?.run) break;
			}
			V.renderTranscript();
			const acard = [...V.contentEl.querySelectorAll(".tool-card")].reverse().find((el) => el.textContent.includes(cmd));
			check("命令自动继续并完成（工具卡片 ✅）", acard && acard.classList.contains("ok"), acard?.querySelector(".tc-status")?.textContent ?? "no card");
			const left = ((await (await fetch(${JSON.stringify(base)} + "/api/approvals")).json()).pending ?? []).filter((p) => String(p.command) === cmd).length;
			check("待批清单已清空", left === 0 && (V.approvalsBox.style.display === "none" || !V.approvalsBox.textContent.includes(cmd)));
			await sleep(800);
			check("批准后对应的常驻通知收起（hide() 已调用、插件不再跟踪）", !P.approvalNotices.has(cmd) && noticeProto.__hideCount > hideCountBefore, "tracked=" + P.approvalNotices.size + " hide+" + (noticeProto.__hideCount - hideCountBefore));
			check("通知：回答完成（点击打开面板）", P.notices.some((n) => n.kind === "panel" && /回答完成/.test(n.text)), JSON.stringify(P.notices.slice(-2)).slice(0, 160));
			// 异常结束通知：把会话的 maxTurns 压到 1，让需要两轮工具的 run 被上限终止（runFailure.reason = turn_limit）→ 通知打扰；之后恢复 maxTurns
			const post = (path, body) => fetch(${JSON.stringify(base)} + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
			await post("/api/config", { session: bound.name, maxTurns: 1 });
			await P.ask("先用 bash 执行 echo step-1，看到结果后再用 bash 执行 echo step-2，最后把两步的输出告诉我。");
			let failReason = null;
			for (let i = 0; i < 450 && !overtime(); i++) {
				await sleep(200);
				if (!P.view?.docs?.["pi.live"]?.run) { failReason = P.view?.docs?.["pi.live"]?.runFailure?.reason ?? null; break; }
			}
			await P.refreshStatus();
			check("异常结束：轮数上限终止 run（turn_limit）→ 通知打扰", failReason === "turn_limit" && P.notices.some((n) => n.kind === "panel" && n.text.includes("turn_limit")), JSON.stringify({ failReason, last: P.notices.at(-1) }));
			const noticesBefore = P.notices.length;
			await P.ask("不要调用任何工具，慢慢写一篇 3000 字的长文，题目随意。");
			await sleep(2000);
			await post("/api/abort", { session: bound.name });
			let abortReason = null;
			for (let i = 0; i < 200 && !overtime(); i++) {
				await sleep(200);
				if (!P.view?.docs?.["pi.live"]?.run) { abortReason = P.view?.docs?.["pi.live"]?.runFailure?.reason ?? null; break; }
			}
			await P.refreshStatus();
			check("用户主动中止（aborted）：不弹任何通知，也不算「回答完成」", abortReason === "aborted" && P.notices.length === noticesBefore, JSON.stringify({ abortReason, added: P.notices.slice(noticesBefore) }));
			await post("/api/config", { session: bound.name, maxTurns: null });
			await sleep(500);
			V = await panel();

			// 处理选区：真实往返——命令 → 对话框 → 发送 → 回答
			const selNote = note ?? app.vault.getMarkdownFiles().find((f) => !f.path.startsWith("."));
			const sl = app.workspace.getLeaf("tab");
			await sl.openFile(selNote);
			app.workspace.setActiveLeaf(sl, { focus: true }); // 设置弹窗等操作后活动叶子可能不是它
			for (let i = 0; i < 40 && app.workspace.activeEditor?.file?.path !== selNote.path; i++) await sleep(100); // 等编辑器就位（上一段可能刚删掉被打开的笔记）
			const sed = app.workspace.activeEditor?.editor;
			if (!sed) throw new Error("activeEditor 未就位：" + selNote.path);
			sed.setSelection({ line: 0, ch: 0 }, { line: 2, ch: 0 });
			const selText = sed.getSelection().trim();
			const selCmd = app.commands.commands["pi-durable-host:ask-selection"];
			const selAvailable = selCmd?.checkCallback(true) === true;
			sed.setCursor(0, 0);
			const selUnavailable = selCmd?.checkCallback(true) === false; // 没有选区时不可用
			sed.setSelection({ line: 0, ch: 0 }, { line: 2, ch: 0 });
			app.commands.executeCommandById("pi-durable-host:ask-selection");
			await sleep(500);
			const modal = qAll(".modal-container .pdh-prompt")[0] ?? null;
			check("处理选区：有选区时命令可用、无选区时不可用，命令打开对话框", selAvailable && selUnavailable && Boolean(modal), JSON.stringify({ selAvailable, selUnavailable, modal: Boolean(modal), sel: selText.slice(0, 40) }));
			let sawRun = false;
			if (modal) {
				modal.querySelector("textarea").value = "这段文字是用什么语言写的？只回复语言名称。";
				modal.querySelectorAll("button")[0].click(); // 发送
				for (let i = 0; i < 400 && !overtime(); i++) {
					await sleep(200);
					if (P.view?.docs?.["pi.live"]?.run) sawRun = true;
					const lastUser = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user").at(-1);
					if (sawRun && !P.view?.docs?.["pi.live"]?.run && JSON.stringify(lastUser?.model ?? "").includes("里选中的一段")) break;
				}
			}
			const selAsk = JSON.stringify((P.view?.entries ?? []).filter((e) => e.kind === "pi.user").at(-1)?.model ?? "");
			const selAnswer = (await P.getLastAnswer()) ?? "";
			check("处理选区：请求 = 选区文本 + 要求（带出处路径），得到回答", sawRun && selAsk.includes(selText.slice(0, 20)) && selAsk.includes("要求：这段文字是用什么语言写的") && selAsk.includes(selNote.path) && selAnswer.length > 0, JSON.stringify({ ask: selAsk.slice(0, 80), answer: selAnswer.slice(0, 60) }));
			sl.detach();
			V = await panel();
			// 插入最后回答：临时笔记
			const stale = app.vault.getAbstractFileByPath("pdh-insert-test.md");
			if (stale) await app.vault.delete(stale).catch(() => {});
			const tmp = await app.vault.create("pdh-insert-test.md", "# tmp\\n");
			const leaf2 = app.workspace.getLeaf("tab");
			await leaf2.openFile(tmp);
			await sleep(300);
			const lastAns = (await P.getLastAnswer()) ?? "";
			const inserted = await P.insertLastAnswer();
			await sleep(200);
			const buffer = app.workspace.activeEditor?.editor?.getValue?.() ?? ""; // 编辑器缓冲即时可见；落盘有延迟
			try { app.commands.executeCommandById("editor:save-file"); } catch {}
			await sleep(800);
			const content = await app.vault.read(tmp);
			check("处理选区也发到该笔记自己的会话并切过去", Boolean(selNote) && P.sessionName === I.noteSessionName(app.vault.getName(), selNote.path), P.sessionName);
			check("把最后一条回答插入当前笔记（光标处）", inserted === true && buffer.includes(lastAns.slice(0, 20)) && content.includes(lastAns.slice(0, 20)), JSON.stringify({ buffer: buffer.slice(0, 60), content: content.slice(0, 60) }));
				leaf2.detach();
				V = await panel();
				await app.vault.delete(tmp);
			check("输入区「插入当前笔记路径」按钮", typeof V.pathBtn?.onclick === "function");
			await P.switchSession(bound.name); // 后面的 SSE 退路 / 模型切换 / 归档都对着保管库会话
			for (let i = 0; i < 40 && !(P.view?.entries?.length && P.sessionName === bound.name); i++) await sleep(250);
			V = await panel();
			check("切回保管库会话（后续检查都在它上面）", P.sessionName === bound.name && P.streamKey.includes(bound.name), P.sessionName);
			// SSE 轮询退路：经阻断代理（/api/events → 404，REST 原样转发）重配插件，确认退到轮询并完成一次往返，再恢复
			P.settings.baseUrl = ${JSON.stringify(PROXY)}; P.reconfigure();
			await sleep(1500);
			await P.refreshStatus();
			V = await panel();
			check("SSE 被拒绝 → 退回轮询", P.stream?.mode === "poll" && /被拒绝/.test(P.streamDetail), JSON.stringify({ mode: P.stream?.mode, state: P.streamState, detail: P.streamDetail }));
			let pollMark = "";
			let pollDone = false;
			let pollTries = "";
			for (let attempt = 1; attempt <= 3 && !pollDone; attempt++) {
				pollMark = "poll-ok-" + attempt + "-" + Date.now();
				const failureBefore = JSON.stringify(P.view?.docs?.["pi.live"]?.runFailure ?? null); // 上一轮（如中止测试）留下的 runFailure 会留到下一轮开始
				await P.ask("不要调用任何工具，只回复一行：" + pollMark);
				for (let i = 0; i < 200 && !overtime(); i++) {
					await sleep(500);
					const failureNow = JSON.stringify(P.view?.docs?.["pi.live"]?.runFailure ?? null);
					if (!P.view?.docs?.["pi.live"]?.run && failureNow !== failureBefore && failureNow !== "null") { pollTries += attempt + ":" + P.view?.docs?.["pi.live"]?.runFailure?.reason + " "; break; } // 本轮新出现的失败（模型侧瞬时错误）：重试
					if (P.streamState === "poll-ok" && !P.view?.docs?.["pi.live"]?.run && (await P.getLastAnswer())?.includes(pollMark)) { pollDone = true; break; }
				}
			}
			await sleep(400);
			V.renderTranscript();
			check("轮询模式：往返完成，视图经轮询更新，面板渲染回答", pollDone && [...V.contentEl.querySelectorAll(".msg.agent .e-body.md")].some((el) => el.textContent.includes(pollMark)), P.streamState + " tries=" + pollTries);
			await P.refreshStatus();
			check("轮询模式：状态栏回到空闲，「回答完成」通知（带「打开面板」按钮）到达", /空闲/.test(P.statusItem?.textContent ?? "") && P.notices.some((n) => n.kind === "panel" && n.text.includes(pollMark)) && [...qAll(".notice")].some((n) => (n.textContent ?? "").includes(pollMark) && [...n.querySelectorAll("button")].some((b) => b.textContent === "打开面板")), JSON.stringify({ status: P.statusItem?.textContent, notices: P.notices.slice(-1) }));
			P.settings.baseUrl = ${JSON.stringify(base)}; P.reconfigure();
			for (let i = 0; i < 40; i++) { await sleep(250); if (P.stream?.mode === "sse" && P.streamState === "open") break; }
			check("恢复地址后回到 SSE", P.stream?.mode === "sse" && P.streamState === "open", JSON.stringify({ mode: P.stream?.mode, state: P.streamState }));
			// 模型切换（issue #196）：设置页有「模型」「思考档位」；切到目录里另一个模型 → 只改本保管库会话（档位按需调整）→ 切回；面板显示当前模型
			const agentOf = async () => (await (await fetch(${JSON.stringify(base)} + "/api/state?session=" + encodeURIComponent(bound.name) + "&light=1")).json()).docs?.["pi.agent"];
			const researchAgentBefore = (await (await fetch(${JSON.stringify(base)} + "/api/state?light=1")).json()).docs?.["pi.agent"];
			const agentBefore = await agentOf();
			await P.refreshStatus();
			const tab = app.setting.pluginTabs.find((t) => t.id === "pi-durable-host");
			app.setting.open();
			app.setting.openTabById("pi-durable-host");
			await sleep(700);
			const names = [...tab.containerEl.querySelectorAll(".setting-item-name")].map((el) => el.textContent);
			// Obsidian 的每个 DropdownComponent 渲染两个 select（原生 + 外观）：按设置项名称定位选项最多的那个
			const realSelect = (name) => [...tab.containerEl.querySelectorAll(".setting-item")].filter((el) => el.querySelector(".setting-item-name")?.textContent === name).flatMap((el) => [...el.querySelectorAll("select")]).sort((a, b) => b.options.length - a.options.length)[0];
			const modelSel = realSelect("模型");
			const thinkSel = realSelect("思考档位");
			const modelValue = modelSel?.value ?? "";
			check("设置页有「模型」「思考档位」下拉，当前模型已选中", names.includes("模型") && names.includes("思考档位") && modelValue === agentBefore.model.provider + "/" + agentBefore.model.modelId && (modelSel?.querySelectorAll("option")?.length ?? 0) > 1, JSON.stringify({ names, modelValue, options: modelSel?.querySelectorAll("option")?.length }));
			check("思考档位下拉列出当前档位", [...(thinkSel?.querySelectorAll("option") ?? [])].some((o) => o.value === agentBefore.thinkingLevel), agentBefore.thinkingLevel);
			app.setting.close();
			const opts = I.modelOptions(P.catalog);
			const other = opts.find((o) => o.value !== modelValue);
			let switched = null;
			if (other) {
				const r = await P.applyModel(other);
				switched = await agentOf();
				check("切换模型只改本保管库会话：模型变化、档位按新模型调整", switched.model.provider === other.provider && switched.model.modelId === other.modelId && switched.thinkingLevel === r.thinkingLevel && (r.thinkingLevel === null || other.thinkingLevels.includes(r.thinkingLevel)), JSON.stringify({ switched, thinkingLevel: r.thinkingLevel }));
				const researchAgentAfter = (await (await fetch(${JSON.stringify(base)} + "/api/state?light=1")).json()).docs?.["pi.agent"];
				check("daemon 当前会话（research）的模型不受影响", researchAgentAfter.model.provider === researchAgentBefore.model.provider && researchAgentAfter.model.modelId === researchAgentBefore.model.modelId && researchAgentAfter.thinkingLevel === researchAgentBefore.thinkingLevel, JSON.stringify(researchAgentAfter.model));
				const back = opts.find((o) => o.value === modelValue);
				await P.applyModel(back, { thinkingLevel: agentBefore.thinkingLevel });
				const restored = await agentOf();
				check("切回原模型与档位", restored.model.provider === agentBefore.model.provider && restored.model.modelId === agentBefore.model.modelId && restored.thinkingLevel === agentBefore.thinkingLevel, JSON.stringify(restored));
			} else check("目录里有可切换的模型", false, JSON.stringify(opts.map((o) => o.value)));
			V = await panel();
			check("面板头部显示当前模型与档位", V.sub.textContent.includes(I.agentModelLabel(await agentOf())), V.sub.textContent);
			// 回答里的链接（issue #200）：让回答包含 [[pdh-link-test]] 与一个外链 → 点击内部链接打开笔记；Cmd/Ctrl+点击新标签页；外链走 window.open
			const staleL = app.vault.getAbstractFileByPath("pdh-link-test.md");
			if (staleL) await app.vault.delete(staleL);
			const linkNote = await app.vault.create("pdh-link-test.md", "# 标题\\n\\n链接目标笔记\\n");
			const linkMark = "link-ok-" + Date.now();
			await P.ask("只回复下面两行，不要加别的：\\n[[pdh-link-test]]\\n[外部](https://example.com/" + linkMark + ")");
			let sawLink = false;
			for (let i = 0; i < 300 && !overtime(); i++) {
				await sleep(200);
				if (!P.view?.docs?.["pi.live"]?.run && /pdh-link-test/.test((await P.getLastAnswer()) ?? "")) { sawLink = true; break; }
			}
			V = await panel();
			V.renderTranscript();
			const findInt = () => [...V.transcript.querySelectorAll(".msg.agent .e-body.md a.internal-link")].reverse().find((a) => (a.dataset?.href ?? a.getAttribute("href") ?? "").includes("pdh-link-test"));
			const findExt = () => [...V.transcript.querySelectorAll(".msg.agent .e-body.md a.external-link")].reverse().find((a) => (a.getAttribute("href") ?? "").includes(linkMark));
			const intLink = findInt();
			const extLink = findExt();
			check("回答里的 [[内部链接]] 与外链按 Obsidian 规则渲染成链接", sawLink && Boolean(intLink) && Boolean(extLink), JSON.stringify({ sawLink, int: intLink?.dataset?.href, ext: extLink?.getAttribute?.("href") }));
			intLink?.click();
			await sleep(700);
			const opened = app.workspace.getActiveFile()?.path;
			check("点击内部链接打开对应笔记", opened === "pdh-link-test.md", String(opened));
			V.renderTranscript();
			findInt()?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
			await sleep(700);
			const linkLeaves = app.workspace.getLeavesOfType("markdown").filter((l) => l.view?.file?.path === "pdh-link-test.md").length;
			check("Cmd/Ctrl+点击在新标签页打开", linkLeaves >= 2, "leaves=" + linkLeaves);
			let openedExt = "";
			const origOpen = window.open;
			window.open = (u) => { openedExt = String(u); return null; };
			findExt()?.click();
			window.open = origOpen;
			check("点击外链交给系统浏览器（window.open）", openedExt.includes(linkMark), openedExt);
			for (const l of app.workspace.getLeavesOfType("markdown")) if (l.view?.file?.path === "pdh-link-test.md") l.detach();
			await app.vault.delete(linkNote);
			V = await panel();
			// / 命令面板（issue #201）：临时放一个 pi prompt → "/" 弹面板 → 过滤 → Enter 插入 → 带参数发送的是展开后的模板 → 未知命令不发送 → /cwd 缺参提示 → /help
			const fsx = require("fs");
			const osx = require("os");
			const pathx = require("path");
			const promptsDir = pathx.join(process.env.PI_DURABLE_PI_DIR ?? pathx.join(osx.homedir(), ".pi", "agent"), "prompts");
			const hadDir = fsx.existsSync(promptsDir);
			if (!hadDir) fsx.mkdirSync(promptsDir, { recursive: true });
			const promptFile = pathx.join(promptsDir, "pdh-smoke-cmd.md");
			fsx.writeFileSync(promptFile, "---\\ndescription: 冒烟用临时命令\\n---\\n请只回复这一行：收到 $ARGUMENTS\\n");
			V = await panel();
			const ta = V.textarea;
			const type = async (text) => { ta.value = text; ta.selectionStart = ta.selectionEnd = text.length; ta.dispatchEvent(new Event("input", { bubbles: true })); await sleep(400); };
			const key = async (k) => ta.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
			await type("/");
			let cmdNames = (V.palette?.items ?? []).map((c) => "/" + c.name);
			check("输入 / 弹出命令面板：host 命令 + pi prompt", V.palette && cmdNames.includes("/model") && cmdNames.includes("/approve") && cmdNames.includes("/pdh-smoke-cmd") && Boolean(V.paletteBox?.querySelector(".pdh-palette-item.active")), JSON.stringify(cmdNames));
			await type("/pdh");
			cmdNames = (V.palette?.items ?? []).map((c) => "/" + c.name);
			check("前缀过滤到自定义命令", V.palette && cmdNames.length === 1 && cmdNames[0] === "/pdh-smoke-cmd", JSON.stringify(cmdNames));
			await key("Enter");
			check("Enter 插入命令名", ta.value === "/pdh-smoke-cmd ", JSON.stringify(ta.value));
			await type("/pdh-smoke-cmd hello world");
			check("带参数后不再弹面板（已有空格）", !V.palette);
			const usersBefore = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user").length;
			await V.send("send");
			let cmdDone = false;
			for (let i = 0; i < 300 && !overtime(); i++) {
				await sleep(200);
				const users = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user");
				if (users.length > usersBefore && !P.view?.docs?.["pi.live"]?.run && /收到 hello world/.test((await P.getLastAnswer()) ?? "")) { cmdDone = true; break; }
			}
			const sentText = JSON.stringify((P.view?.entries ?? []).filter((e) => e.kind === "pi.user").at(-1)?.model ?? "");
			check("自定义命令按模板展开后发送，模型按展开内容回答", cmdDone && sentText.includes("请只回复这一行：收到 hello world") && !sentText.includes("/pdh-smoke-cmd"), sentText.slice(0, 100));
			await type("/nope x");
			await V.send("send");
			await sleep(800);
			const usersAfterUnknown = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user").length;
			check("未知命令不发送，给出提示", usersAfterUnknown === usersBefore + 1 && P.notices.length >= 0 && [...qAll(".notice")].some((n) => (n.textContent ?? "").includes("未知命令 /nope")), "users +" + (usersAfterUnknown - usersBefore - 1));
			await type("/cwd");
			await V.send("send");
			await sleep(500);
			check("host 命令 /cwd 缺参 → 用法提示，不发请求", [...qAll(".notice")].some((n) => (n.textContent ?? "").includes("用法：/cwd")), "");
			await type("x");
			await V.send("send"); // 先清掉输入
			await sleep(300);
			await P.commandHelp();
			await sleep(500);
			check("/help：输入区回到 / 并弹出面板", V.textarea.value === "/" && Boolean(V.palette), JSON.stringify({ value: V.textarea.value, items: (V.palette?.items ?? []).length }));
			V.textarea.value = "";
			V.closeCommandPalette();
			fsx.rmSync(promptFile, { force: true });
			if (!hadDir) fsx.rmSync(promptsDir, { recursive: true, force: true });
			V = await panel();
			// 图片输入（issue #233）：画一张红块 png → 粘贴事件 → 预览条 → 不支持的类型入列时拦下 → 连同文字发送 → 附件清空、用户条目带 image 块 → 面板渲染出图片
			// @ 文件浏览（issue #232）：输入 @ 弹候选（最近修改在前）→ 过滤 → Enter 插入反引号路径 → 选保管库图片入附件、@ 去掉
			{
				const ta = V.textarea;
				const pngFile = await new Promise((res) => { const c = document.createElement("canvas"); c.width = c.height = 8; const g = c.getContext("2d"); g.fillStyle = "#ff0000"; g.fillRect(0, 0, 8, 8); c.toBlob((b) => res(new File([b], "red.png", { type: "image/png" })), "image/png"); });
				const dt = new DataTransfer(); dt.items.add(pngFile);
				ta.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
				for (let i = 0; i < 30 && P.attachments.length < 1; i++) await sleep(100);
				const strip = V.attachStrip;
				check("粘贴图片 → 预览条（缩略图 + 大小 + 删除按钮）", P.attachments.length === 1 && P.attachments[0].name === "red.png" && strip.hidden === false && Boolean(strip.querySelector("img")) && /B$/.test(strip.querySelector(".pdh-att-size")?.textContent ?? "") && Boolean(strip.querySelector(".pdh-att-x")), JSON.stringify({ n: P.attachments.length, hidden: strip.hidden, warn: strip.querySelector(".pdh-att-warn")?.textContent ?? "" }));
				await V.addImageFiles([new File([new Uint8Array([1, 2, 3])], "x.bmp", { type: "image/bmp" })]);
				check("不支持的图片类型在入列时就拦下并提示（不让 daemon 拒）", P.attachments.length === 1 && [...qAll(".notice")].some((n) => (n.textContent ?? "").includes("不支持的图片类型")), "attachments=" + P.attachments.length);
				ta.value = "这张图是什么颜色？只回复颜色的名字。";
				const usersBeforeImg = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user").length;
				await V.send("send");
				let imgEntry = null;
				for (let i = 0; i < 300 && !overtime(); i++) {
					await sleep(200);
					const u = (P.view?.entries ?? []).filter((e) => e.kind === "pi.user");
					if (u.length > usersBeforeImg && !P.view?.docs?.["pi.live"]?.run) { imgEntry = u.at(-1); break; }
				}
				V.renderTranscript();
				const imgEl = imgEntry ? V.transcript.querySelector('.msg.user img.pdh-img[src*="id=' + imgEntry.id + '"]') : null;
				const imgOk = await new Promise((res) => { if (!imgEl) return res(false); const probe = new Image(); probe.onload = () => res(probe.naturalWidth === 8); probe.onerror = () => res(false); probe.src = imgEl.src; });
				check("随提问发送：附件清空、用户条目带 image 块、面板经 /api/entry-image 渲染出图片（8×8 能加载）", P.attachments.length === 0 && strip.hidden === true && Boolean(imgEntry) && (imgEntry?.model?.[0]?.content ?? []).some((b) => b.type === "image") && Boolean(imgEl) && imgOk, JSON.stringify({ entry: imgEntry?.id, blocks: (imgEntry?.model?.[0]?.content ?? []).map((b) => b.type), src: imgEl?.src.slice(-60) ?? "", imgOk }));
				check("输入区有「🖼 图片」按钮与隐藏的文件选择框", typeof V.attachBtn?.onclick === "function" && V.fileInput?.accept?.includes("image/png"));
				// @ 文件浏览
				const type = async (text) => { ta.value = text; ta.selectionStart = ta.selectionEnd = text.length; ta.dispatchEvent(new Event("input", { bubbles: true })); await sleep(400); };
				await type("@");
				const names0 = (V.palette?.items ?? []).map((c) => c.name);
				check("输入 @ 弹出文件候选（最多 20 条，文件夹以 / 结尾）", V.palette?.mode === "mention" && names0.length > 0 && names0.length <= 20 && names0.every((n) => typeof n === "string"), JSON.stringify(names0.slice(0, 6)));
				const target = note ?? app.vault.getMarkdownFiles()[0];
				await type("@" + target.name.slice(0, 4));
				const names1 = (V.palette?.items ?? []).map((c) => c.name);
				check("@ 后按 token 过滤：目标笔记在候选里", names1.includes(target.name), JSON.stringify(names1.slice(0, 6)));
				V.palette.active = Math.max(0, names1.indexOf(target.name));
				ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
				check("Enter 插入反引号相对路径（agent 自己 read），候选关闭", ta.value === "\`" + target.path + "\` " && !V.palette, JSON.stringify(ta.value));
				await type("@zzz-no-such");
				check("@ 没有匹配时给出提示", V.palette?.mode === "mention" && (V.palette?.items ?? []).length === 0 && /没有匹配/.test(V.paletteBox?.textContent ?? ""));
				// @ 选保管库图片 → 进附件（临时放一张图进保管库）
				const staleImg = app.vault.getAbstractFileByPath("pdh-image-test.png"); if (staleImg) await app.vault.delete(staleImg).catch(() => {});
				const tmpImg = await app.vault.createBinary("pdh-image-test.png", await pngFile.arrayBuffer());
				await type("@pdh-image-te");
				V.palette.active = 0;
				ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
				for (let i = 0; i < 30 && P.attachments.length < 1; i++) await sleep(100);
				check("@ 选保管库图片 → 读成附件（预览条），@token 去掉、不插文字", P.attachments.length === 1 && P.attachments[0].name === "pdh-image-test.png" && !ta.value.includes("@") && strip.hidden === false, JSON.stringify({ n: P.attachments.length, text: ta.value }));
				P.attachments = []; V.renderAttachments(true); ta.value = "";
				await app.vault.delete(tmpImg);
			}
			// diff 与回滚（issue #203）：临时笔记 → 等「文件恢复」拍快照 → agent 用 edit 改它 → 卡片渲染 diff + 「回滚到编辑前」→ 确认 → 内容恢复
			const staleR = app.vault.getAbstractFileByPath("pdh-rollback-test.md");
			if (staleR) await app.vault.delete(staleR);
			const rbName = "pdh-rollback-test-" + Date.now() + ".md"; // 每轮唯一：同名文件上一轮的旧快照会留在「文件恢复」里干扰挑选
			const rbCreatedAt = Date.now();
			const rbNote = await app.vault.create(rbName, "# 回滚测试\\n\\n第一行。\\n第二行：原始内容。\\n");
			await sleep(300);
			await app.vault.modify(rbNote, "# 回滚测试\\n\\n第一行。\\n第二行：原始内容。\\n"); // modify 事件是「文件恢复」的主触发器；只靠 create 不一定拍
			let snaps = null;
			for (let i = 0; i < 120 && !overtime(); i++) {
				await sleep(500);
				snaps = await P.fileRecoverySnapshots(rbName);
				if (snaps?.some((s) => s.ts >= rbCreatedAt && s.data.includes("原始内容"))) break; // 要本轮新建之后拍的那份：同名文件上一轮的旧快照会留着
			}
			const freshSnap = snaps?.some((s) => s.ts >= rbCreatedAt && s.data.includes("原始内容")) === true;
			check("能读到「文件恢复」的快照（只读它的 IndexedDB；本轮新建后的那份）", freshSnap, JSON.stringify({ n: snaps?.length ?? null, fresh: snaps?.filter((s) => s.ts >= rbCreatedAt).length ?? 0 }));
			const beforeText = await app.vault.read(rbNote);
			const entsBefore = (P.view?.entries ?? []).length;
			await P.ask("用 edit 工具把笔记 " + rbName + " 里的「第二行：原始内容。」改成「第二行：被 agent 改过。」，只做这一处修改，然后回复 done。");
			let rbDone = false;
			for (let i = 0; i < 300 && !overtime(); i++) {
				await sleep(200);
				// 文件落盘 ≠ 结果条目已到视图：要等本轮的 tool-result 也进了视图，卡片才有 diff 与「回滚到编辑前」
				if (!P.view?.docs?.["pi.live"]?.run && /被 agent 改过/.test(await app.vault.read(rbNote)) && (P.view?.entries ?? []).slice(entsBefore).some((e) => e.kind === "pi.tool-result")) { rbDone = true; break; }
			}
			V = await panel();
			V.renderTranscript();
			const rbBtn = [...V.transcript.querySelectorAll("[data-rollback]")].reverse().find((b) => b.dataset.rollback === rbName);
			const rbCard = rbBtn?.closest(".tool-card");
			check("agent 用 edit 改了笔记；卡片渲染 diff（+/-）与「回滚到编辑前」", rbDone && Boolean(rbBtn) && /dl add/.test(rbCard?.innerHTML ?? "") && /dl del/.test(rbCard?.innerHTML ?? ""), JSON.stringify({ rbDone, diff: Boolean(rbCard?.querySelector(".tc-diff")) }));
			rbBtn?.click();
			await sleep(600);
			const rbModalText = qAll(".modal-container .pdh-prompt")[0]?.textContent ?? "";
			const confirmBtn = [...qAll(".modal-container .pdh-prompt button")].find((b) => b.textContent === "覆盖回去");
			check("回滚前弹确认框（写明快照时间与文件）", Boolean(confirmBtn) && /用「文件恢复」在/.test(rbModalText), rbModalText.slice(0, 90));
			confirmBtn?.click();
			for (let i = 0; i < 40; i++) {
				await sleep(250);
				if ((await app.vault.read(rbNote)) === beforeText) break;
			}
			const afterText = await app.vault.read(rbNote);
			check("确认后内容恢复为编辑前（快照）", afterText === beforeText, JSON.stringify({ after: afterText.slice(0, 40) }));
			V = await panel();
			await app.vault.delete(rbNote);
			// 归档区（issue #199）：先压缩一次造出分隔线 → 「查看此前的对话」→ 分页加载到最早 → 归档区渲染 → 顶部补内容不跳滚动位置
			const post2 = (path, body) => fetch(${JSON.stringify(base)} + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
			// 归档区默认全收起只对「没展开过」的轮次成立：重置后归档的就是刚才的活跃段，先把活跃段全收起再加载
			P.setRunsOpen(false); V.renderTranscript();
			let boundary = I.archiveBoundary(P.view);
			if (boundary === null) await post2("/api/reset", { session: bound.name, note: "二期归档检查：重置以造出分隔线" }); // 已有分隔线就不动；压缩在短上下文上是空操作，重置一定落分隔线
			for (let i = 0; i < 300 && !overtime(); i++) {
				if (boundary !== null) break;
				await sleep(500);
				await P.refreshStatus();
				boundary = I.archiveBoundary(P.view); // 分隔线落账才算压缩完成（compactions 先空后有不靠谱）
				if (boundary !== null && !P.view?.docs?.["pi.live"]?.run) break;
			}
			V = await panel();
			V.renderTranscript();
			check("分隔线落账（重置）→ 入口「查看此前的对话」或已加载的归档区", boundary !== null && /查看此前的对话|此前的对话 · 已加载/.test(V.transcript.textContent), JSON.stringify({ boundary, first: P.view?.entries?.[0]?.kind, loaded: P.archive?.entries?.length ?? 0 }));
			let pages = 0;
			while (P.archive?.hasMore !== false && pages < 40 && !overtime()) { // 开发会话的历史会越跑越长
				await P.loadOlder();
				pages++;
			}
			const arch = P.archive;
			check("归档分页加载到最早：条目 id 全部小于边界", arch && arch.hasMore === false && arch.entries.length > 0 && arch.entries.every((e) => e.id < boundary), JSON.stringify({ pages, count: arch?.entries?.length, hasMore: arch?.hasMore }));
			V.renderTranscript();
			const archBox = V.transcript.querySelector(".pdh-archive");
			const aRuns = () => [...V.transcript.querySelectorAll(".pdh-archive-list > .pdh-run")];
			const aGroups = I.groupRuns(arch.entries).filter((g) => g.type === "run");
			const archBtn = () => V.transcript.querySelector(".pdh-archive-head .pdh-run-toggle, .pdh-archive-head .pdh-btn");
			const aOpenCount = () => aRuns().filter((r) => r.classList.contains("open")).length;
			check("面板归档区：头部标明只读、脚注「已是最早」；按轮次折叠，默认全收起（几百条只留一排头部），按钮「全部展开」", archBox && /此前的对话 · 已加载/.test(archBox.querySelector(".pdh-archive-head")?.textContent ?? "") && /已是最早/.test(archBox.querySelector(".pdh-archive-foot")?.textContent ?? "") && aRuns().length === aGroups.length && aRuns().length > 0 && aOpenCount() === 0 && aRuns().every((r) => !r.querySelector(":scope > .pdh-run-body")) && archBtn()?.textContent === "全部展开", JSON.stringify({ runs: aRuns().length, entries: arch.entries.length, btn: archBtn()?.textContent }));
			aRuns()[0].querySelector(":scope > .pdh-run-head").click(); await sleep(100);
			check("归档轮次点开画出它的条目（工具结果并入卡片，其余仍收起）；有开着的 → 按钮「全部收起」", aRuns()[0].classList.contains("open") && aRuns()[0].querySelectorAll(":scope > .pdh-run-body > *").length === aGroups[0].entries.length && aRuns().slice(1).every((r) => r.classList.contains("closed")) && archBtn()?.textContent === "全部收起", JSON.stringify({ got: aRuns()[0].querySelectorAll(":scope > .pdh-run-body > *").length, want: aGroups[0].entries.length, btn: archBtn()?.textContent }));
			archBtn().click(); await sleep(200);
			check("归档「全部收起」：点一次全收起，按钮变「全部展开」", aOpenCount() === 0 && aRuns().every((r) => !r.querySelector(":scope > .pdh-run-body")) && archBtn()?.textContent === "全部展开", archBtn()?.textContent);
			archBtn().click(); await sleep(400);
			check("归档「全部展开」：每轮都有正文，按钮变「全部收起」", aRuns().every((r) => r.classList.contains("open") && r.querySelector(":scope > .pdh-run-body")) && archBtn()?.textContent === "全部收起" && V.transcript.querySelectorAll(".pdh-archive .msg.user").length >= aGroups.length - 1, JSON.stringify({ runs: aRuns().length, users: V.transcript.querySelectorAll(".pdh-archive .msg.user").length }));
			archBtn().click(); await sleep(200);
			check("归档再点「全部收起」：全收起", aOpenCount() === 0 && archBtn()?.textContent === "全部展开", archBtn()?.textContent);
			P.archive = null;
			V.renderTranscript();
			V.transcript.scrollTop = Math.max(0, Math.round((V.transcript.scrollHeight - V.transcript.clientHeight) / 2));
			const top0 = V.transcript.scrollTop;
			const sh0 = V.transcript.scrollHeight;
			await P.loadOlder();
			V.renderTranscript();
			const grew = V.transcript.scrollHeight - sh0;
			check("顶部补归档内容时保持阅读位置（用户不在底部）", grew > 0 && Math.abs(V.transcript.scrollTop - top0 - grew) <= 2, JSON.stringify({ top0, top1: V.transcript.scrollTop, grew }));
			// 一键启动（issue #204）：停掉开发 daemon → 面板显示「启动 daemon」→ 用开发 daemon 的命令启动 → 连上 → 恢复设置
			const cp = require("child_process");
			const run = (cmd, args, opts) => new Promise((res) => { let out = ""; const c = cp.spawn(cmd, args, { ...opts }); c.stdout?.on("data", (d) => (out += d)); c.stderr?.on("data", (d) => (out += d)); c.on("error", (e) => res({ error: e.message })); c.on("exit", (code) => res({ code, out: out.trim().slice(-120) })); });
			const repo = ${JSON.stringify(REPO)};
			const savedRepo = P.settings.daemonRepo;
			const savedCmd = P.settings.daemonCommand;
			P.settings.daemonRepo = repo; // 先设好仓库与命令，再停 daemon——面板才知道能一键启动
			P.settings.daemonCommand = "PI_DURABLE_DATA_DIR=/tmp/pdh-dev-data node host.js serve 7699 --host 127.0.0.1";
			const stopped = await run("/bin/zsh", ["-lc", "node scripts/dev-daemon.mjs stop"], { cwd: repo });
			await sleep(1500);
			await P.refreshStatus();
			V = await panel();
			check("daemon 停掉后：面板显示「启动 daemon」按钮与要执行的命令", P.conn?.reason === "unreachable" && V.bindBox.textContent.includes("启动 daemon") && V.bindBox.textContent.includes("host.js serve 7699"), JSON.stringify({ conn: P.conn, stop: stopped }).slice(0, 200));
			const started = await P.startDaemon();
			check("一键启动：daemon 拉起并连上", started.ok === true && P.conn?.ok === true, JSON.stringify(started));
			for (let i = 0; i < 40; i++) { await sleep(250); if (P.stream?.mode === "sse" && P.streamState === "open") break; } // 等流握手
			V = await panel();
			check("连上后面板不再显示启动按钮，流也回来了", !V.bindBox.textContent.includes("启动 daemon") && P.stream && (P.streamState === "open" || P.streamState === "poll-ok" || P.streamState === "reconnecting"), JSON.stringify({ stream: P.stream ? P.stream.mode + "/" + P.streamState : "none" }));
			check("未填仓库路径 / 托管环境 → 拒绝启动（纯函数）", I.startPlan({ repoPath: "", command: "x" }).reason === "no-repo" && I.startPlan({ hostedBy: "1", repoPath: "/r", command: "x" }).reason === "hosted");
			P.settings.daemonRepo = savedRepo;
			P.settings.daemonCommand = savedCmd;
			P.settings.baseUrl = originalBase; P.reconfigure();
			// 恢复面板原状：用户开着就开着（检查中途可能重开过），没开就关掉检查打开的
			if (hadPanel) { if (!app.workspace.getLeavesOfType("pi-durable-host-panel").length) await app.commands.executeCommandById("pi-durable-host:open"); }
			else for (const leaf of app.workspace.getLeavesOfType("pi-durable-host-panel")) leaf.detach();
		}
		return checks;
	})()`);
	c.close();
	await closeProxy();
	let failed = 0;
	for (const k of result) { console.log(`${k.ok ? "✔" : "✖"} ${k.name}${k.detail ? " — " + k.detail : ""}`); if (!k.ok) failed++; }
	console.log(failed ? `✖ ${failed} 项失败` : "✔ Obsidian 内检查全部通过");
	process.exit(failed ? 1 : 0);
} else {
	console.error("用法：dev.mjs install <保管库路径> | reload | eval '<js>' | check [--base URL] [--cdp 端口]");
	process.exit(2);
}
