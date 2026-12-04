// Long-lived host daemon: one process owns the storage, and every client —
// human, script, or the host.js CLI itself — attaches to it over HTTP.
//
//   GET  /                     web UI (lib/ui.html)
//   GET  /api/events[?session=X] SSE: session + view snapshot, then every commit（不带 session = 当前会话 / Web UI；
//                                                         带 session = 只看该会话的旁路流，不改变当前会话，issue #185）
//   GET  /api/state[?session=X] current view + conversation id（session 参数同理）
//   GET  /api/history?limit=   transcript items (chronological)
//   GET  /api/status           aggregated status (what `host.js status` prints)
//   GET  /api/tasks            live task graph
//   GET  /api/usage            session usage totals
//   GET  /api/models           model catalog + source
//   GET  /api/sessions         named sessions
//   GET  /api/approvals        approved allowlist + pending blocked commands
//   GET  /api/submission?id=   one submission's durable status
//   GET  /api/entry?id=        one transcript entry (answer text)
//   GET  /files/<path>         工作区静态文件（浏览器新窗口打开 agent 生成的产物）
//   GET  /api/files            列出 agent 工作区（当前会话 agent.cwd）下的文件
//   GET  /api/jev/gateway      jevlike 网关运行态（探测/代际/日志尾/ckpt 清单，issue #113）
//   GET  /api/commands         pi 自定义命令模板（~/.pi/agent/prompts 与 <cwd>/.pi/prompts 的 *.md）
//   POST /api/fork             { entryId, name? }  从历史条目分叉新会话（Conversation.fork）并切换
//   POST /api/ask              { content, whenBusy?, wait?, requestId?, session? }
//   POST /api/abort            { session? } abort a run (default: current conversation)
//   POST /api/compact          { instructions? }
//   POST /api/reset            { note? }
//   POST /api/config           { cwd? / instructions? / model?, session? }
//   POST /api/approve          { command }        approve + clear pending
//   POST /api/approve/revoke   { index }
//   POST /api/approvals/dismiss { command }       drop a pending entry
//   POST /api/sessions         { action: new|switch|delete, name, note? }
//   POST /api/backup           { file? } → VACUUM INTO data/backups/
//   POST /api/restart          spawn a successor daemon, then stop gracefully
//
// The daemon answers without waiting by default; UIs follow progress on SSE.
// Answers are read back from the transcript (the generation task commits the
// pi.assistant entry itself), so there is nothing for the daemon to double-write.
import http from "node:http";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AssistantEntry, ConversationTranscript, ToolResultEntry, UserEntry } from "@earendil-works/pi-durable";
import { backupStorageFile } from "./backup.js";
import { ensureJudgeSidecar, readGatewayStatus } from "./sidecar.js";
import { readSamples, recommend, TUNING_KEYS } from "./jev-timing.js";
import { diskGuard, rotateCap } from "./diskguard.js";
import { validateProposal, promotedName, shouldRun } from "./selftrain.js";
import { decide as gateDecide } from "../tools/jevlike/gate-decide.js";
import { textOf, collectStatus, fillActiveView, readView } from "./format.js";
import { summarizeReports } from "./reports.js";
import { corsHeadersFor, corsOriginsFrom } from "./cors.js";
import { normalizePolicy } from "./agent-policy.js";
import { fitUserImages } from "./images.js";
import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import { SETTLEMENT_QUESTIONS, GATE_QUESTIONS } from "./judge.js";
import { ApprovalDecision, HostConfigEntry } from "./extensions.js";
import {
	approveCommand,
	pendingFileOf,
	readApprovals,
	readPending,
	findPending,
	clearApprovals,
	revokeApprovalAt,
	clearPending,
} from "./approvals.js";
import { DEFAULT_SESSION, assertSessionName, readSessions, sessionsFile, sessionConversationId, writeSessions } from "./sessions.js";
import { clearServeInfo, writeServeInfo } from "./daemon.js";

const UI_PATH = fileURLToPath(new URL("./ui.html", import.meta.url));
/** SSE/UI 协议版本：session 事件携带，页面不一致时自动重载（issue #33）。 */
const SERVER_PROTO = 2;

const MIME = {
	".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
	".log": "text/plain; charset=utf-8", ".csv": "text/csv; charset=utf-8",
	".xml": "application/xml", ".svg": "image/svg+xml",
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
	".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon",
	".pdf": "application/pdf", ".mp4": "video/mp4", ".webm": "video/webm",
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".wasm": "application/wasm",
};

function json(req, res, status, value) {
	const body = Buffer.from(JSON.stringify(value));
	// Large payloads gzip on the fly (#27 P2): /api/state snapshots are ~1MB raw.
	if (body.length > 4096 && String(req.headers["accept-encoding"] ?? "").includes("gzip")) {
		const gz = gzipSync(body);
		res.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"content-encoding": "gzip",
			"content-length": gz.length,
		});
		res.end(gz);
		return;
	}
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(body);
}

const IMAGE_MIME_EXT = { "image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp" };

/**
 * /api/ask 图片附件校验（issue #138）：白名单 + base64 合法性 + 限额。
 * 返回规整后的 [{ mimeType, data }]；非图片/超限直接抛，宁可拒绝也不静默丢弃。
 */
function askImages(raw) {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) throw new Error("images 必须是数组");
	if (raw.length > 8) throw new Error("单条最多 8 张图片");
	return raw.map((im) => {
		const mimeType = String(im?.mimeType ?? "");
		const data = typeof im?.data === "string" ? im.data : "";
		if (!IMAGE_MIME_EXT[mimeType]) throw new Error(`不支持的图片类型：${mimeType || "（缺失）"}（仅 png/jpeg/gif/webp）`);
		if (!data || !/^[A-Za-z0-9+/=]+$/.test(data)) throw new Error("图片 data 不是合法 base64");
		if (data.length > 14 * 1024 * 1024) throw new Error("单图超过 10MB（base64 后）");
		return { mimeType, data };
	});
}

function readBody(req, limit = 1024 * 1024) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (chunk) => {
			size += chunk.length;
			if (size > limit) {
				reject(new Error("请求体过大"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (chunks.length === 0) return resolve({});
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
			} catch {
				reject(new Error("请求体不是合法 JSON"));
			}
		});
		req.on("error", reject);
	});
}

function sumUsage(usage) {
	let input = 0, output = 0, cacheRead = 0;
	for (const u of Object.values(usage?.models ?? {})) {
		input += u.input ?? 0;
		output += u.output ?? 0;
		cacheRead += u.cacheRead ?? 0;
	}
	return { input, output, cacheRead };
}

/**
 * 自训定时器装配（issue #130）。独立成函数：装配期任何错误（如日志目录创建失败）
 * 在调用点被捕获降级，绝不沿启动路径向上抛——listen 之后的抛错会留下
 * 「进程活着但会话已关」的僵尸 daemon（host.js catch 里 harness.close 关掉会话，
 * HTTP server 却仍在监听，所有请求答 Session is closed）。
 */
function startSelftrainTimer(retrainCfg, dataDir) {
	const intervalMs = Math.max(1, Number(retrainCfg.intervalHours ?? 24)) * 3600_000;
	const selftrainLog = path.join(dataDir, "jevlike", "selftrain.log");
	mkdirSync(path.dirname(selftrainLog), { recursive: true });
	let retrainBusy = false;
	const runSelftrain = () => {
		if (retrainBusy) return;
		// cron 语义：每 interval 最多一次——daemon 频繁重启不跟着每次重训
		if (!shouldRun(path.join(dataDir, "jevlike", "selftrain", "runs"), intervalMs)) return;
		retrainBusy = true;
		try { rotateCap(selftrainLog, 1024 * 1024); } catch { }
		const script = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "tools", "jevlike", "selftrain.js");
		const sargs = [script, "--data-dir", dataDir];
		if (retrainCfg.weight) sargs.push("--weight", String(retrainCfg.weight));
		if (retrainCfg.epochs) sargs.push("--epochs", String(retrainCfg.epochs));
		const child = spawn(process.execPath, sargs, { stdio: ["ignore", openSync(selftrainLog, "a"), openSync(selftrainLog, "a")], env: process.env });
		child.unref?.();
		child.on("exit", (code) => {
			retrainBusy = false;
			if (code !== 0) console.error(`[selftrain] 退出码 ${code}，详见 ${selftrainLog}`);
		});
		setTimeout(() => { retrainBusy = false; }, 30 * 60_000).unref?.(); // 兽死超时保护
	};
	setTimeout(runSelftrain, 60_000).unref?.(); // 启动后 1min 首跑，之后按间隔
	const retrainTimer = setInterval(runSelftrain, intervalMs);
	retrainTimer.unref?.();
}

export async function startServer({ harness, root, port, host, token, modelLayer, hostPath, dataDir, serveLogFile, defaultAgent, judge, screen, reports, imageFit, routingAuto, sidecarUrl, sidecar, retrain }) {
	const ui = readFileSync(UI_PATH, "utf8");
	// UI 内容版本（issue #91）：serve 启动时算一次哈希，注入页面 + 随 session 事件广播；
	// 页面比对 window.UI_VER 不一致即 reload——UI 变更但协议不变也能自愈（proto 握手的盲区）。
	const UI_VER = createHash("sha256").update(ui).digest("hex").slice(0, 12);
	const approvalsFile = path.join(dataDir, "approvals.json");
	const pendingFile = pendingFileOf(approvalsFile);
	const sessFile = sessionsFile(dataDir);
	const backupsDir = path.join(dataDir, "backups");
	const dataFile = path.join(dataDir, "session.sqlite");
	const judgeLogFile = path.join(dataDir, "judge-log.jsonl");
	// 忙时自动路由开关：host.js 传入（host.json 可配，env PI_DURABLE_JUDGE_ROUTING=auto 优先）。
	const judgeRoutingAuto = routingAuto ?? process.env.PI_DURABLE_JUDGE_ROUTING === "auto";
	// 旁路流（按会话订阅的 SSE，issue #185）最后一个客户端断开后的回收延时：插件重连很常见，立刻停会反复重建
	const SIDE_FEED_IDLE_MS = 30_000;
	// 跨域放行（Obsidian 插件，见 lib/cors.js）：默认只放行 app://obsidian.md，PI_DURABLE_CORS_ORIGINS 可追加
	const corsOrigins = corsOriginsFrom(process.env.PI_DURABLE_CORS_ORIGINS);

	// ---------- 工作区文件服务（/files/<path> 与 /api/files） ----------
	async function workspaceRoot() {
		try {
			const agent = await (await current()).agent(context);
			if (agent?.cwd) return path.resolve(agent.cwd);
		} catch {}
		return path.resolve(path.join(dataDir, "..", "workspace"));
	}

	async function serveWorkspaceFile(url, res) {
		const rel = decodeURIComponent(url.pathname.slice("/files/".length));
		const base = await workspaceRoot();
		const full = path.resolve(base, rel);
		if (full !== base && !full.startsWith(base + path.sep)) {
			json(req, res, 403, { error: "禁止访问工作区之外的路径" });
			return;
		}
		let st;
		try { st = statSync(full); } catch { json(req, res, 404, { error: `文件不存在：${rel}` }); return; }
		if (st.isDirectory()) { json(req, res, 400, { error: "这是目录，请用 /api/files 查看列表" }); return; }
		const type = MIME[path.extname(full).toLowerCase()] ?? "application/octet-stream";
		res.writeHead(200, { "content-type": type, "content-length": st.size, "cache-control": "no-cache" });
		createReadStream(full).pipe(res);
	}

	// ---------- named sessions ----------
	let store = readSessions(sessFile);
	let currentName = store.current;
	const conversations = new Map(); // conversationId → Conversation (cached)

	async function conversationFor(name) {
		if (name === DEFAULT_SESSION) return root;
		const id = sessionConversationId(store, name);
		if (conversations.has(id)) return conversations.get(id);
		const conv = await harness.conversation(id, context);
		if (!conv) throw new Error(`会话 ${name} 指向的 conversation ${id} 不存在（可能已被删除）`);
		conversations.set(id, conv);
		return conv;
	}

	/** The conversation every session-less endpoint (UI, SSE) talks to. */
	async function current() {
		return conversationFor(currentName);
	}

	function sessionsPayload() {
		return {
			proto: SERVER_PROTO, // SSE/UI 协议版本：页面不一致时自动重载（issue #33）
			ui: UI_VER, // UI 内容哈希：UI 变更但协议不变时旧页面也重载（issue #91）
			current: currentName,
			sessions: Object.entries(store.sessions)
				.sort(([a], [b]) => (a === DEFAULT_SESSION ? -1 : b === DEFAULT_SESSION ? 1 : a.localeCompare(b)))
				.map(([name, entry]) => ({ name, conversationId: entry.conversationId, createdAt: entry.createdAt, note: entry.note ?? "" })),
		};
	}

	// ---------- live view (one watch per current conversation) ----------
	// SSE protocol v2 (#27): a full `view` snapshot goes out on connect and on
	// structural changes only; commits otherwise arrive as small incremental
	// frames — `entries` (appended entries), `live` (pi.live doc, droppable for
	// lagging clients) and `docs` (other doc changes). Re-sending the whole
	// transcript per frame was ~750KB × 10/s during streaming.
	const clients = new Set();
	let watch = null;
	let lastView = null;
	let lastLiveRun = null; // run 完成检测：上一次 watch 到的 pi.live.run（issue #70 体检）
	const recentCheckups = []; // 内存最近 50 条，用于连败检测

	/**
	 * Run 体检（issue #70）：run 完成时对最后一轮做统计判断。
	 * 结果落 data/judge-log.jsonl（type:"checkup"）+ SSE 广播 + /api/judge/checkups。
	 * judge.score 给健康分（heuristic：工具错误率；Jev：语义检查），统计 flags 永远本地算。
	 */
	async function checkupRun(value, feed = mainFeed) {
		const sessionName = feed.name(); // 体检归属的会话：主流 = 当前会话，旁路流 = 插件订阅的会话
		try {
			const failure = value?.docs?.["pi.live"]?.runFailure ?? null; // pi-durable 1.5：run 没给出回答就结束的原因
			// 用户主动的中止 / 重置不是需要诊断的失败：不体检（否则每条都挂 empty-answer，还会污染连败计数）
			if (failure && (failure.reason === "aborted" || failure.reason === "reset")) {
				console.error(`[judge] run 以 ${failure.reason} 结束（用户主动），不体检 session=${sessionName}`);
				return;
			}
			console.error(`[judge] checkup 触发 session=${sessionName}${failure ? `（runFailure=${failure.reason}）` : ""}`);
			const entries = value?.entries ?? [];
			const lastUserIdx = entries.map((e) => e.kind).lastIndexOf("pi.user");
			if (lastUserIdx < 0) return; // 无用户输入（如纯压缩任务）不体检
			const runEntries = entries.slice(lastUserIdx + 1);
			const toolResults = runEntries.filter((e) => e.kind === "pi.tool-result");
			const errors = toolResults.filter((e) => e.model?.[0]?.isError);
			const assistants = runEntries.filter((e) => e.kind === "pi.assistant");
			const finalAnswer = [...assistants].reverse().find((e) => {
				const blocks = Array.isArray(e.model?.[0]?.content) ? e.model[0].content : [];
				return !blocks.some((b) => b.type === "toolCall"); // 块级检查：JSON 子串会把回答文字里的 toolCall 一词误判
			});
			const answerText = finalAnswer ? textOf(finalAnswer.model?.[0]) : "";
			const flags = [];
			if (failure) flags.push(`run-failure:${failure.reason}`); // 没回答就结束的原因进体检（模型错误 / 无模型 / 被中断 / 轮数上限…）
			if (!answerText.trim()) flags.push("empty-answer");
			if (errors.length) flags.push(`tool-errors:${errors.length}`);
			const toolStats = { calls: toolResults.length, errors: errors.length };
			const lastUserText = textOf(entries[lastUserIdx].model?.[0]); // pi.user 条目与 assistant 同形：model[0].content
			let health = null;
			let settlement = null;
			if (judge?.provider === "system-one") {
				// 结算单（issue #78）：一次调用 fan-out 多个原子问题（speculative fan-out 模式）
				const state = [
					`用户请求：${lastUserText.slice(0, 1500)}`,
					answerText ? `最终回答：${answerText.slice(0, 2500)}` : "最终回答：（无）",
					toolResults.slice(-12).map((e, i) => {
						const err = e.model?.[0]?.isError ? "[isError]" : "";
						return `工具${i + 1}${err}：${textOf(e.model?.[0]).slice(0, 400)}`;
					}).join("\n"),
				].filter(Boolean).join("\n\n");
				const s = await judge.batch(SETTLEMENT_QUESTIONS, state);
				settlement = { answers: s, provider: judge.provider };
				// flags 增强（阈值是 host 代码的权重，判断是模型）
				if (s.answered?.p != null && s.answered.p <= 0.4) flags.push("off-target");
				if (s.silentFail?.p != null && s.silentFail.p >= 0.6) flags.push("silent-fail");
				if (s.confusion?.p != null && s.confusion.p >= 0.6) flags.push("confusion");
				if (s.drift?.p != null && s.drift.p >= 0.6) flags.push("drift");
				if (s.needsHuman?.choice && s.needsHuman.choice !== "no") flags.push(`needs-human:${s.needsHuman.choice}`);
				if (s.forkWorthy?.choice === "yes") flags.push("fork-worthy");
				if (s.health?.score != null) health = s.health;
				// 智能分叉建议（issue #79）：值得重试时，对最近 20 个用户条目边界做一次 choice
				// （官方 line-by-line search 模式：state=transcript 摘录，criteria=候选位置，一次调用）
				if (s.forkWorthy?.choice === "yes") {
					const cands = [];
					for (let i = 0; i < entries.length && cands.length < 20; i++) {
						if (entries[i].kind === "pi.user" && i !== lastUserIdx) cands.push(entries[i]); // 排除本轮首条（重试同点无意义）
					}
					if (cands.length >= 2) {
						const excerpt = (e) => textOf(e.model?.[0]).slice(0, 120) || "(无文本)";
						const criteria = Object.fromEntries(cands.map((e) => [String(e.id), excerpt(e)]));
						const cState = [
							`当前失败轮的用户请求：${lastUserText.slice(0, 800)}`,
							`最终回答：${(answerText || "（无）").slice(0, 1200)}`,
							`工具错误 ${toolStats.errors}/${toolStats.calls}`,
							`历史用户条目（候选分叉点）：\n` + cands.map((e) => `#${e.id} ${excerpt(e)}`).join("\n"),
						].join("\n\n");
						const c = await judge.batch({ pick: { type: "choice", instructions: "从哪个历史位置分叉重试最可能解决当前问题？criteria 是候选条目（id: 内容摘录）。", criteria } }, cState);
						if (c.pick?.choice != null) settlement.forkSuggestion = { entryId: Number(c.pick.choice), confidence: c.pick.confidence ?? null, probabilities: c.pick.probabilities ?? null, candidates: cands.length };
					}
				}
			} else if (judge) {
				health = await judge.score("run 体检：这次 run 的工具执行健康吗？", ["不健康", "健康"], { toolStats });
			}
			if (health && health.score < 0.5) flags.push(`health:${health.score.toFixed(2)}`);
			const streak = recentCheckups.filter((c) => c.flags.length).length;
			if (flags.length && streak >= 2) flags.push("repeat-failure");
			const record = {
				at: new Date().toISOString(), type: "checkup", session: sessionName,
				runFirstId: entries[lastUserIdx].id, entries: runEntries.length,
				tools: toolStats.calls, toolErrors: toolStats.errors,
				health: health?.score ?? null, healthProvider: health?.provider ?? null,
				flags,
				...(failure ? { runFailure: { reason: failure.reason, detail: failure.detail !== undefined ? String(failure.detail).slice(0, 300) : null } } : {}),
				...(settlement ? { settlement } : {}),
			};
			recentCheckups.unshift(record);
			if (recentCheckups.length > 50) recentCheckups.pop();
			try { appendFileSync(judgeLogFile, JSON.stringify(record) + "\n"); } catch {}
			feed.broadcast("judge", record);
		} catch (e) {
			console.error("[judge] checkup 失败:", e?.message ?? e); // 旁路可观测：不让静默吞错误导排查
		}
	}

	/**
	 * image 块瘦身（issue #136 P1）：SSE 帧（view/entries）里的 { type:"image", data:<base64>, … }
	 * 换成 { type:"image", mimeType, bytes } 引用，UI 经 /api/entry-image 懒加载。否则重连/看门狗
	 * 全量重同步每次重发每张图 ~4.5MB base64。只在帧构造边界替换：lastView diff 基线保持原始值
	 * 不受影响；帧 schema 不变（仍是 content 数组里的 image 块），旧 UI 收到引用块渲染为空（本来也渲染不了）。
	 */
	function slimEntryForFrame(e) {
		if (!Array.isArray(e?.model)) return e;
		let changed = false;
		const model = e.model.map((m) => {
			if (!Array.isArray(m?.content) || !m.content.some((b) => b?.type === "image" && typeof b.data === "string")) return m;
			changed = true;
			return { ...m, content: m.content.map((b) => (b?.type === "image" && typeof b.data === "string"
				? { type: "image", mimeType: b.mimeType, bytes: Buffer.byteLength(b.data, "base64") } // 精确字节（含 padding 扣除，issue #141）
				: b)) };
		});
		return changed ? { ...e, model } : e;
	}
	/**
	 * 工具槽的开始时间（UI 的「已运行 Ns」）。视图里没有任何时间戳；任务记录里有 startedAt（Harness 时钟，默认即 Date.now）。
	 * 槽首次出现先记 now 兜底，再从任务记录取准确的 startedAt——页面刷新、daemon 重启之后已运行时长仍然正确。
	 * 静默执行的工具（如 sleep 240）期间服务端不出任何帧，走秒只能靠浏览器，所以要把起点随帧带给它。
	 */
	const toolStarted = new Map(); // callId → startedAt（ms）
	const toolStartedFor = (view) => ({ now: Date.now(), slots: Object.fromEntries((view?.docs?.["pi.live"]?.tools ?? []).filter((t) => toolStarted.has(t.callId)).map((t) => [t.callId, toolStarted.get(t.callId)])) });
	function trackToolStarts(view) {
		const slots = view?.docs?.["pi.live"]?.tools ?? [];
		const liveIds = new Set(slots.map((t) => t.callId));
		for (const key of [...toolStarted.keys()]) if (!liveIds.has(key)) toolStarted.delete(key); // 槽消失 = 结果已落账，卡片改显示 durationMs
		for (const t of slots) {
			if (t.status === "done" || toolStarted.has(t.callId)) continue;
			toolStarted.set(t.callId, Date.now());
			if (t.taskId === undefined) continue;
			// 取准确起点：限时、不阻塞出帧（Session 线被占时拿不到就一直用兜底值）
			void withLineTimeout(harness.getTask(t.taskId, context), 3000, null).then((record) => {
				if (record?.startedAt !== undefined && toolStarted.has(t.callId)) toolStarted.set(t.callId, record.startedAt);
			}).catch(() => {});
		}
	}
	/** view 帧统一起点：entries 里 image 块瘦身后再广播；带上工具槽起点（浏览器据此走秒） */
	const viewFrame = (v) => ({ ...v, entries: (v.entries ?? []).map(slimEntryForFrame), toolStarted: toolStartedFor(v) });

	/** Diff two conversation views into incremental frames (or one full view). */
	function diffFrames(oldView, newView) {
		if (!oldView) return [{ event: "view", data: viewFrame(newView) }];
		const oldEntries = oldView.entries ?? [];
		const newEntries = newView.entries ?? [];
		let structural = (newView.conversation?.id ?? null) !== (oldView.conversation?.id ?? null);
		if (!structural) {
			if (newEntries.length >= oldEntries.length) {
				for (let i = 0; i < oldEntries.length; i++) {
					if (newEntries[i].id !== oldEntries[i].id) {
						structural = true; // history rewritten (reset/compaction head)
						break;
					}
				}
			} else structural = true;
		}
		if (structural) return [{ event: "view", data: viewFrame(newView) }];
		const frames = [];
		if (newEntries.length > oldEntries.length) {
				frames.push({
					event: "entries",
					data: { after: oldEntries[oldEntries.length - 1]?.id ?? null, entries: newEntries.slice(oldEntries.length).map(slimEntryForFrame) },
				});
			}
		const oldDocs = oldView.docs ?? {};
		const newDocs = newView.docs ?? {};
		if (newDocs["pi.live"] !== oldDocs["pi.live"]) {
				frames.push({ event: "live", data: { live: newDocs["pi.live"] ?? null, toolStarted: toolStartedFor(newView) }, droppable: true });
			}
		const docsChanged = {};
		for (const key of Object.keys(newDocs)) {
			if (key !== "pi.live" && newDocs[key] !== oldDocs[key]) docsChanged[key] = newDocs[key];
		}
		if (Object.keys(docsChanged).length > 0) frames.push({ event: "docs", data: { docs: docsChanged } });
		return frames;
	}

	/**
	 * Resume 一致性检查（issue #70 落点 5，补完）：启动时扫描最后 epoch 之后的尾部，
	 * 找未配对的 toolCall（assistant 块 id 无对应 pi.tool-result）——中断恢复最常见的静默损伤。
	 * 纯本地扫描零成本；judge 在位时附一次语义完整度 score。记 type:"checkup"（复用体检链路与 UI），
	 * flags: resume-orphan:N / resume-score:x。
	 */
	function scanOrphans(entries) {
		const lastEpoch = entries.map((e) => e.kind).lastIndexOf("pi.compaction");
		const reset = entries.map((e) => e.kind).lastIndexOf("pi.reset");
		const from = Math.max(lastEpoch, reset) + 1; // epoch 前的悬空是压缩正常产物，不扫
		const answered = new Set();
		for (const e of entries.slice(from)) {
			if (e.kind === "pi.tool-result") answered.add(e.model?.[0]?.toolCallId);
		}
		const orphans = [];
		for (const e of entries.slice(from)) {
			if (e.kind !== "pi.assistant") continue;
			const blocks = Array.isArray(e.model?.[0]?.content) ? e.model[0].content : [];
			for (const b of blocks) {
				if (b.type === "toolCall" && b.id && !answered.has(b.id)) orphans.push({ id: b.id, name: b.name, entryId: e.id });
			}
		}
		return orphans;
	}
	async function resumeCheck() {
		try {
			const list = lastView?.entries ?? [];
			const orphans = scanOrphans(list);
			const flags = orphans.length ? [`resume-orphan:${orphans.length}`] : [];
			let health = null;
			if (judge?.provider === "system-one" && list.length) {
				const tail = list.slice(-14).map((e) => `${e.kind}：${textOf(e.model?.[0]).slice(0, 200)}`).join("\n");
				const s = await judge.batch({ integrity: { type: "score", instructions: "崩溃恢复后这段 transcript 尾部完整吗（无静默截断/未完成工具）？", criteria: ["受损", "完整"] } }, tail);
				health = s.integrity?.score ?? null;
				if (health != null && health < 0.5) flags.push(`resume-score:${health.toFixed(2)}`);
			}
			const record = {
				at: new Date().toISOString(), type: "checkup", session: currentName,
					runFirstId: list.length ? list[list.length - 1].id : 0, entries: list.length,
				tools: 0, toolErrors: 0, health, healthProvider: health != null ? judge.provider : null,
				flags, resume: true, ...(orphans.length ? { orphans: orphans.slice(0, 5) } : {}),
			};
			recentCheckups.unshift(record);
			if (recentCheckups.length > 50) recentCheckups.pop();
			try { appendFileSync(judgeLogFile, JSON.stringify(record) + "\n"); } catch {}
			broadcast("judge", record);
			console.error(`[judge] resume 一致性：${orphans.length} 未配对 toolCall${health != null ? `，完整度 ${health}` : ""}${flags.length ? "，" + flags.join(",") : ""}`);
		} catch (e) {
			console.error("[judge] resume 一致性检查失败:", e?.message ?? e);
		}
	}

	/**
	 * Compact 质量闸门（issue #70 落点 4，补完）：压缩开始时快照尾部约束（用户请求原文），
	 * pi.compaction epoch 落账后对账——摘是否保留了关键约束。judge 在位时语义判定
	 * （preserved/silent-drop/distortion），否则 heuristic 弱版（关键词覆盖：≥30% 快照词命中）。
	 * 记 type:"checkup" + flags: compact-loss / compact-distortion，复用体检 UI；未配对信息留在 judge-log。
	 */
	let preCompactSnapshot = null; // { texts: string[] } 压缩开始时末尾用户条目
	function gateCompact(feed, oldEntries, newEntries) {
		// pi-durable 1.5 起 marker 原位追加、视图按活跃段裁剪：新旧视图的 epoch 计数可能相等（各含自己的 marker），
		// 按计数判「新压缩」会漏——改为按 id 找旧视图里没有的 marker
		// 只看 pi.compaction：用户主动「重置」（pi.reset）没有摘要可对账，按 id 检测后若不排除会每次重置都误报 compact-loss
		const oldIds = new Set(oldEntries.map((e) => e.id));
		const epoch = newEntries.find((e) => e.kind === "pi.compaction" && !oldIds.has(e.id));
		if (epoch) {
			const summary = textOf(epoch?.model?.[0]).slice(0, 4000);
			const snapshot = feed.preCompactSnapshot; // 异步：快照若被清空则只能 heuristic
			void (async () => {
				try {
					const flags = [];
					let preserved = null;
					if (judge?.provider === "system-one" && snapshot?.texts?.length) {
							const state = [`压缩前尾部用户请求：\n${snapshot.texts.join("\n")}`, `压缩摘要：\n${summary}`].join("\n\n");
							const s = await judge.batch({
								preserved: { type: "noul", instructions: "摘要保留了压缩前用户请求里的关键约束与目标吗？" },
								silentDrop: { type: "noul", instructions: "存在被静默丢弃的重要信息（用户明确要求过的事）？" },
							}, state);
							preserved = s.preserved?.p ?? null;
							if (preserved != null && preserved <= 0.5) flags.push("compact-loss");
							if (s.silentDrop?.p != null && s.silentDrop.p >= 0.6) flags.push("compact-distortion");
						} else if (snapshot?.texts?.length) {
							// heuristic 弱版：关键实词覆盖率（中英 ≥3 字符词）
							const words = new Set(snapshot.texts.join(" ").toLowerCase().match(/[\u4e00-\u9fa5]{2,}|[a-z]{3,}/g) ?? []);
							const hay = summary.toLowerCase();
							const hit = [...words].filter((w) => hay.includes(w)).length;
							preserved = words.size ? hit / words.size : null;
							if (preserved != null && preserved < 0.3) flags.push("compact-loss");
						}
						const record = {
							at: new Date().toISOString(), type: "checkup", session: feed.name(),
							runFirstId: epoch?.id ?? 0, entries: 0, tools: 0, toolErrors: 0,
							health: preserved, healthProvider: preserved != null ? (judge?.provider === "system-one" && snapshot?.texts?.length ? judge.provider : "heuristic-keywords") : null,
							flags, compactGate: true, ...(snapshot?.texts?.length ? { constraints: snapshot.texts.length } : {}),
						};
						recentCheckups.unshift(record);
						if (recentCheckups.length > 50) recentCheckups.pop();
						try { appendFileSync(judgeLogFile, JSON.stringify(record) + "\n"); } catch {}
						feed.broadcast("judge", record);
						console.error(`[judge] compact 闸门：约束保留${preserved != null ? " " + preserved.toFixed(2) : "（无快照）"}${flags.length ? "，" + flags.join(",") : ""}`);
					} catch (e) {
						console.error("[judge] compact 闸门失败:", e?.message ?? e);
					}
				})();
				feed.preCompactSnapshot = null;
		}
	}

	// pi-durable 1.5：view.entries 只是窗口（首值最新 50 条，超 100 条裁回 50），不再是整本活跃 transcript。
	// ConversationTranscript 在窗口之上维护本会话已加载的 transcript（items：entry / gap / earlier）；每次回调
	// merge 一次并按需补页，SSE 协议与 /api/state 形状不变（仍是全量活跃段 entries 数组）。补到哪为止、怎么裁
	// 活跃段见 lib/format.js 的 fillActiveView / activeEntries（与 CLI status 同源；呈现范围与 1.3.0 视图逐条一致）。
	// ---------- 会话视图流（issue #185：插件与 Web UI 并行隔离）----------
	// 一条「流」= 对一个会话的观察：watch + transcript 补页 + diff 基线 + 这条流自己的 SSE 客户端 + run 完成检测 / 压缩闸门状态。
	//   主流（mainFeed）：跟随 daemon 的「当前会话」，Web UI 的客户端都在这里；另驱动状态缓存、看门狗、启动一致性检查。
	//     它的状态就是上面的模块级变量（watch / lastView / lastLiveRun / preCompactSnapshot / clients），经 getter/setter
	//     适配成与旁路流同形的对象——处理器（handleViewValue）只写一份。
	//   旁路流（sideFeeds）：Obsidian 插件按会话名订阅（GET /api/events?session=X），X 不是当前会话时为它建一条——
	//     插件不读也不改 daemon 的「当前会话」。不变量：同一会话任一时刻只有一条流——X 成为当前会话时旁路流并入主流
	//     （客户端改挂主流），当前会话切走时订阅了别的会话的客户端迁到（新建的）旁路流。
	//   run 体检、压缩闸门在流的处理器里：任何被观察的会话都有，不只是当前会话；体检记录按会话归属，judge 帧只发给该流。
	const sideFeeds = new Map(); // 会话名 → 旁路流
	const mainFeed = {
		name: () => currentName,
		get watch() { return watch; },
		set watch(v) { watch = v; },
		get lastView() { return lastView; },
		set lastView(v) { lastView = v; },
		get lastLiveRun() { return lastLiveRun; },
		set lastLiveRun(v) { lastLiveRun = v; },
		get preCompactSnapshot() { return preCompactSnapshot; },
		set preCompactSnapshot(v) { preCompactSnapshot = v; },
		settling: false,
		clients,
		broadcast: (event, data, droppable) => broadcast(event, data, droppable),
	};

	// pi-durable 1.5：view.entries 只是窗口（首值最新 50 条，超 100 条裁回 50），不再是整本活跃 transcript。
	// ConversationTranscript 在窗口之上维护该会话已加载的 transcript（items：entry / gap / earlier）；每次回调
	// merge 一次并按需补页，SSE 协议与 /api/state 形状不变（仍是全量活跃段 entries 数组）。补到哪为止、怎么裁
	// 活跃段见 lib/format.js 的 fillActiveView / activeEntries（与 CLI status 同源；呈现范围与 1.3.0 视图逐条一致）。
	/**
	 * 给一条流挂上 watch。transcript 绑定该会话 + 该 watch（闭包私有，不共享）：回调是 async 的，切会话 / 重建期间
	 * 旧 watch 迟到的帧若拿别的会话的 transcript 去 merge，两个会话的条目会串台。
	 */
	async function attachFeed(feed, conv) {
		const w = await conv.watch(context);
		feed.watch = w;
		const own = new ConversationTranscript((query, limit, ctx) => conv.entries(query, limit, undefined, ctx), { pageSize: 500 });
		const settle = async (view) => {
			feed.settling = true;
			try {
				return await fillActiveView(own, view, context);
			} finally {
				feed.settling = false;
			}
		};
		feed.lastView = await settle(w.value); // diffs start from what connect-time snapshots carry
		w.start(async (call) => {
			// 回调链路异常（diff 竞态、未来新增逻辑的 bug 等）绝不能杀死 watch 循环——
			// 否则 SSE 哑火 + run 完成检测失效 + 体检永不触发，且无任何报错（issue #95）。处理器内部已分步 try，这里是最后一道。
			try {
				await handleViewValue(feed, call, w, settle);
			} catch (e) {
				console.error("[watch] 回调异常（已隔离，watch 继续）:", e?.stack ?? e);
			}
		});
	}
	/** 流的处理器：补页 → 出帧 → run 完成检测 / 压缩闸门 → 推进 diff 基线。主流与旁路流共用。 */
	async function handleViewValue(feed, call, w, settle) {
		if (call.kind !== "value" || feed.watch !== w) return; // 1.5：监听器收到 tagged WatchCall（Durable 的失败直接结束 watch，不送 failed 帧）；已被替换的 watch 丢弃
		let value;
		try {
			value = await settle(call.value);
		} catch (e) {
			// 补页失败（会话关闭等）：本帧跳过、保住 diff 基线；持续失败由看门狗重建
			console.error("[watch] transcript 补页失败（本帧跳过）:", e?.stack ?? e);
			return;
		}
		if (feed.watch !== w) return; // 补页期间 watch 已被替换：这一帧属于旧基线，丢弃
		trackToolStarts(value); // 先记起点再出帧：live / view 帧要带上它
		try {
			for (const frame of diffFrames(feed.lastView, value)) feed.broadcast(frame.event, frame.data, frame.droppable);
			const newRun = value.docs?.["pi.live"]?.run ?? null;
			const finished = feed.lastLiveRun && !newRun;
			feed.lastLiveRun = newRun;
			// compact 闸门（#70 落点 4）：压缩运行中快照尾部；epoch 落账时对账
			if (value.docs?.["pi.live"]?.compactions?.length && !feed.preCompactSnapshot) {
				feed.preCompactSnapshot = { texts: (feed.lastView?.entries ?? []).filter((e) => e.kind === "pi.user").slice(-8).map((e) => textOf(e.model?.[0]).slice(0, 300)).filter(Boolean) };
			}
			gateCompact(feed, feed.lastView?.entries ?? [], value.entries ?? []);
			if (finished) {
				checkupRun(value, feed); // run 完成 → 体检（显式传新值：async 函数同步段读不到尚未赋值的 diff 基线）
				// run 刚结束、线空阀，异步刷新全会话用量缓存（/api/usage 展示用，失败静默）
				void harness.usage(context).then((u) => { lastUsageTotal = u; }).catch(() => {});
			}
			feed.lastView = value;
		} catch (e) {
			console.error("[watch] 回调异常（已隔离，watch 继续）:", e?.stack ?? e);
			try { feed.lastView = value; } catch {} // 尽量保住 diff 基线
		}
	}
	/**
	 * 主流：跟随当前会话。旧 watch 不阻塞等待——不 stop 的 watch 活到 Session 结束（1.5 起观察者不随句柄丢弃），
	 * 但旧 watch 若正是卡死的那个，stop 可能迟迟不返回，不能让它拖住重建。迟到的旧帧由 feed.watch !== w 守卫丢弃。
	 */
	async function startWatch() {
		const conv = await current();
		const oldWatch = watch;
		if (oldWatch) void Promise.resolve(oldWatch.stop()).catch(() => {});
		await attachFeed(mainFeed, conv);
	}
	/** 旁路流的 watch 结束（会话被删 / Session 关闭 / 我们 stop）：只对「仍是该流当前 watch」的那条生效，通知客户端重连。 */
	function onSideFeedEnd(name, feed, w) {
		feed.watch.closed.then((end) => {
			if (feed.watch !== w) return; // 已被重建 / 并入主流：迟到的 closed 不作数
			sideFeeds.delete(name);
			for (const res of feed.clients) {
				try {
					res.write(`event: stream\ndata: ${JSON.stringify({ state: "ended", reason: end?.kind ?? "stopped" })}\n\n`);
					res.end();
				} catch {}
			}
			feed.clients.clear();
		});
	}
	/** 旁路流：按会话名取或建。会话不存在 / conversation 已丢会抛（调用方决定怎么回）。 */
	async function sideFeedFor(name) {
		let feed = sideFeeds.get(name);
		if (feed) return feed;
		const conv = await conversationFor(name);
		feed = {
			name: () => name,
			watch: null,
			lastView: null,
			lastLiveRun: null,
			preCompactSnapshot: null,
			settling: false,
			clients: new Set(),
			broadcast: (event, data, droppable = false) => broadcastTo(feed.clients, event, data, droppable),
		};
		await attachFeed(feed, conv);
		sideFeeds.set(name, feed);
		onSideFeedEnd(name, feed, feed.watch);
		return feed;
	}
	/** 旁路流最后一个客户端断开：延时回收（插件重连很常见，立刻停会反复重建）。 */
	function sideFeedClientLeft(name, feed) {
		setTimeout(() => {
			if (sideFeeds.get(name) === feed && feed.clients.size === 0) {
				sideFeeds.delete(name);
				void Promise.resolve(feed.watch.stop()).catch(() => {});
			}
		}, SIDE_FEED_IDLE_MS).unref?.();
	}
	/** 把一个响应挂到某条流：先写握手（session 帧 + 当前视图帧），再入客户端集合。res.feed 记当前所在的流——close 时按它摘除（迁流后不能再用建连时捕获的旧流） */
	function attachSseClient(res, feed, sessionFrame) {
		res.feed = feed;
		res.write(`event: session\ndata: ${JSON.stringify(sessionFrame)}\n\n`);
		res.write(`event: view\ndata: ${JSON.stringify(viewFrame(feed.lastView ?? feed.watch.value))}\n\n`); // image 块瘦身（issue #136）；1.5：lastView 为补齐后的完整活跃段
		feed.clients.add(res);
	}
	/** 所有 SSE 客户端（主流 + 旁路流）：心跳用。 */
	function allSseClients() {
		return [...clients, ...[...sideFeeds.values()].flatMap((f) => [...f.clients])];
	}
	/**
	 * 任务图 watch（会话级，与当前 conversation 无关）：可观测端点（/api/tasks、/api/status、/api/usage）
	 * 改走缓存。直读 harness.taskGraph()/usage() 排在 Session 变更线上，run 进行期间线被长占时请求
	 * 会无限挂起（实测 30s+ 无响应）——UI 任务图面板因此显示空白、状态栏僵死。watch 是包内官方旁路：
	 * 提交出版物驱动更新，不占线，读缓存永不阻塞。watch 终止（close/failed）时清缓存，端点退回限时直读。
	 */
	let tasksWatch = null;
	let lastTaskGraph = null;
	let lastUsageTotal = null; // 最近一次成功直读的全会话用量（跨 conversation 汇总，缓存展示）
	function taskGraphCache() {
		return lastTaskGraph ?? tasksWatch?.value ?? null;
	}
	let tasksWatchStarting = null; // 在途重建（/api/tasks 限时兜底可能超时返回，不能因此叠出第二个 watch）
	function startTasksWatch() {
		if (tasksWatchStarting) return tasksWatchStarting;
			tasksWatchStarting = (async () => {
			try {
				const w = await harness.watchTaskGraph(context);
				tasksWatch = w;
				lastTaskGraph = w.value;
				w.start(async (call) => {
					if (call.kind === "value") lastTaskGraph = call.value; // 1.5：tagged WatchCall
				});
				w.closed.then(
					() => { if (tasksWatch === w) { tasksWatch = null; lastTaskGraph = null; } },
					() => { if (tasksWatch === w) { tasksWatch = null; lastTaskGraph = null; } },
				);
			} catch (e) {
				console.error("[serve] 任务图 watch 启动失败（可观测端点退化为限时直读）:", e?.message ?? e);
				tasksWatch = null;
			}
		})().finally(() => { tasksWatchStarting = null; });
		return tasksWatchStarting;
	}
	/** 限时直读兜底：watch 不可用时给 Session 线一个有限窗口，超时返回 fallback 而不是挂死。 */
	function withLineTimeout(promise, ms, fallback) {
		let timer;
		const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
		return Promise.resolve(promise).finally(() => clearTimeout(timer)).then(
			(v) => (v === undefined ? fallback : v),
			() => fallback,
		);
	}
	if (screen?.sink) screen.sink.broadcast = broadcast; // host 侧 onFlag 回调经此发 SSE（issue #78）
	if (reports?.sink) reports.sink.broadcast = broadcast; // 系统事件（onReport）即时推送

	/**
	 * watch 看门狗（issue #95）：resume 启动后包内 watch 通知链可能哑火（回调不再被调用，
	 * 无异常无报错）。每 10s 对账：最新条目 id 落后即重建 watch + 全量重同步，
	 * 并补触发因哑火而遗漏的 run 完成体检。自愈不依赖包层修复。
	 */
	let watchdogBusy = false;
	/**
	 * 流是否哑火：直读最新 1 条 entry 的 id（entries 的 items 新→旧）与流的 diff 基线对账。
	 * 不比条数：view.entries 是滑动窗口 + 活跃段裁剪，条数本来就会变；「最新条目 id」才是哑火的直接证据。
	 * 落后先等 1.5s 复查：存储落账 → watch 发布之间隔着一个 macrotask，刚落的条目可能只是还没送到。
	 */
	async function feedIsStale(feed, conv) {
		const page = await conv.entries({}, 1, undefined, context);
		const freshLast = page.items[0]?.id ?? null;
		const freshConv = feed.watch?.value?.conversation?.id ?? null;
		const staleLast = () => (feed.lastView?.entries ?? []).at(-1)?.id ?? null;
		const staleConv = () => feed.lastView?.conversation?.id ?? null;
		if (freshLast === staleLast() && freshConv === staleConv()) return false;
		await new Promise((resolve) => setTimeout(resolve, 1500));
		return freshLast !== staleLast() || freshConv !== staleConv();
	}
	setInterval(async () => {
		if (watchdogBusy || !watch || mainFeed.settling) return;
		watchdogBusy = true;
		try {
			if (await feedIsStale(mainFeed, await current())) {
				console.error("[watchdog] 主流疑似哑火，重建 watch");
				const missedFinish = lastLiveRun && !watch.value?.docs?.["pi.live"]?.run;
				await startWatch();
				bcastView(lastView); // 全量重同步（结构帧不可丢）
				if (missedFinish) checkupRun(lastView); // 补漏：哑火期间完成的 run
			}
			for (const [name, feed] of [...sideFeeds]) {
				if (feed.settling || sideFeeds.get(name) !== feed) continue;
				if (!(await feedIsStale(feed, await conversationFor(name)))) continue;
				console.error(`[watchdog] 旁路流疑似哑火（session=${name}），重建 watch`);
				const missedFinish = feed.lastLiveRun && !feed.watch?.value?.docs?.["pi.live"]?.run;
				const old = feed.watch;
				sideFeeds.delete(name); // 旧 watch 的 closed 回调据此不作数（见 onSideFeedEnd 的守卫）
				await attachFeed(feed, await conversationFor(name));
				sideFeeds.set(name, feed);
				onSideFeedEnd(name, feed, feed.watch);
				void Promise.resolve(old.stop()).catch(() => {});
				feed.broadcast("view", viewFrame(feed.lastView)); // 全量重同步
				if (missedFinish) checkupRun(feed.lastView, feed); // 补漏
			}
		} catch {}
		watchdogBusy = false;
	}, 10_000);


	function broadcastTo(targets, event, data, droppable = false) {
		const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
		for (const res of targets) {
			try {
				// Backpressure: a slow consumer skips lossy frames (live partials)
				// instead of buffering unboundedly; entries/docs/view always go through.
				if (droppable && res.writableLength > 262_144) continue;
				res.write(frame);
			} catch {}
		}
	}
	function broadcast(event, data, droppable = false) {
		broadcastTo(clients, event, data, droppable); // 主流（Web UI + 看着当前会话的插件客户端）
	}
	await startWatch();
	void startTasksWatch(); // 任务图 watch（会话级）：可观测端点走缓存，避免 run 期间排队在 Session 线上挂起
	void resumeCheck(); // 启动即扫（issue #70 落点 5）：纯本地扫描零成本，不阻塞启动
	const heartbeat = setInterval(() => {
		for (const res of allSseClients()) {
			try {
				res.write(": ping\n\n");
			} catch {}
		}
	}, 15_000);

	function authorized(req, url) {
		if (!token) return true;
		return req.headers["x-token"] === token || url.searchParams.get("token") === token;
	}

	async function settledAnswer(conv, submission) {
		const settled = await submission.wait(context);
		if (settled.status !== "done" || settled.type !== "input") {
			return { id: submission.id, status: settled.status, reason: settled.reason };
		}
		// The answer entry is already in the transcript; read it typed.
		const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
		return { id: submission.id, status: "done", answer: textOf(entry?.model?.[0]) };
	}

	/** The same numbers `host.js status` prints, assembled from one view. */
	async function statusPayload() {
		// 优先从 watch 缓存组装（run 进行中 Session 线可能长时间被占，直读 viewState/taskGraph/usage 会挂起，
		// 表现为 /api/status 卡死无响应——UI 状态栏/任务图随之空白）。缓存缺失（启动初期）才走直读。
		if (lastView) return statusFromCache(lastView);
		return collectStatus({ harness, conv: await current(), modelSource: modelLayer.source, context });
	}

	/** 从 watch 缓存组装 /api/status 载荷：形状与 collectStatus 对齐（format.js），数据全部离线可得。 */
	function statusFromCache(view) {
		const live = view.docs?.["pi.live"] ?? {};
		const usageDoc = view.docs?.["pi.usage"] ?? {};
		let input = 0, output = 0, cacheRead = 0;
		for (const u of Object.values(usageDoc.models ?? {})) {
			input += u.input ?? 0;
			output += u.output ?? 0;
			cacheRead += u.cacheRead ?? 0;
		}
		const nodes = Object.values(taskGraphCache()?.tasks ?? {});
		return {
			conversationId: view.conversation?.id,
			modelSource: modelLayer.source,
			busy: Boolean(live.run),
			run: live.run ? { taskId: live.run.taskId, inputs: live.run.inputs } : undefined,
			generation: live.generation,
			tools: live.tools ?? [],
			compactions: live.compactions ?? [],
			inbox: (view.docs?.["pi.inbox"]?.items ?? []).map((item) => ({
				mode: item.mode,
				content: item.content?.content ?? JSON.stringify(item.entry ?? ""),
			})),
			entries: (view.entries ?? []).length,
			agent: view.docs?.["pi.agent"] ?? {},
			usage: { input, output, cacheRead },
			...(reports ? { reports: summarizeReports(reports) } : {}),
			streams: { clients: clients.size, side: Object.fromEntries([...sideFeeds].map(([n, f]) => [n, f.clients.size])) }, // SSE：主流客户端数 + 各旁路流（按会话订阅）客户端数
			tasks: nodes.map((node) => ({
				id: node.id,
				kind: node.kind,
				status: node.state?.status ?? "unknown",
				background: node.background,
				owner: node.owner,
			})),
		};
	}

	/** 投递结果的日志后缀：delivered = 调用已被唤醒；none = 旧版条目无挂起调用；其余 = 调用已不在等待。 */
	const wokeNote = (woke) => (woke === "delivered" ? "（已唤醒等待中的调用）" : woke === "none" ? "" : `（信号 ${woke}：该调用已不在等待）`);
	/**
	 * 向一条待批命令对应的挂起调用投递审批决定（pi-durable 1.6 signals）。返回 harness.signal 的结果：
	 * delivered（已唤醒）/ closed / not_found / duplicate / invalid；条目没有坐标（旧版拦截留下的）时为 "none"。
	 * 值早于挂起到也没关系：信号会留着，调用一挂起就立即被唤醒。
	 */
	async function signalPending(entry, value) {
		if (!entry || entry.taskId === undefined || !entry.key) return "none";
		return harness.signal(entry.taskId, ApprovalDecision, entry.key, value, context);
	}

	async function backupStorage(target) {
		return backupStorageFile(dataFile, target);
	}

	async function switchSession(name) {
		if (!store.sessions[name]) throw new Error(`会话不存在：${name}`);
		// 隔离规则（见「会话视图流」）：同一会话任一时刻只有一条流。
		// ① 主流里订阅了别的会话的插件客户端（res.piSession）：切走后要迁到旁路流
		const leaving = [...clients].filter((res) => res.piSession && res.piSession !== name);
		// ② 目标会话已有旁路流（插件在用）：并入主流——先把它的客户端摘出来、从表里删掉再停 watch，
		//    这样它的 closed 回调不会给客户端发「流结束」；客户端在下面随主流的 session / view 帧继续
		let merged = null;
		const existing = sideFeeds.get(name);
		if (existing) {
			sideFeeds.delete(name);
			merged = [...existing.clients];
			existing.clients.clear();
		}
		const oldWatch = watch;
		currentName = name;
		store.current = name;
		writeSessions(sessFile, store);
		watch = null;
		await startWatch();
		try {
			await oldWatch?.stop();
		} catch {}
		try {
			await existing?.watch.stop();
		} catch {}
		for (const res of merged ?? []) {
			clients.add(res);
			res.feed = mainFeed;
			res.piSession = name;
		}
		broadcast("session", sessionsPayload());
		bcastView(lastView); // 1.5：watch.value 只是窗口，lastView 才是补齐后的完整活跃段
		for (const res of leaving) {
			clients.delete(res);
			try {
				const feed = await sideFeedFor(res.piSession);
				attachSseClient(res, feed, { ...sessionsPayload(), session: res.piSession }); // 重发握手：客户端据此重置视图
			} catch {
				try { res.end(); } catch {}
			}
		}
	}
	/** view 广播统一起点：entries 里 image 块瘦身后再发 */
	const bcastView = (v) => broadcast("view", viewFrame(v));

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
		// 白名单来源的跨域响应（预检直接 204）。setHeader 对之后所有响应路径（json / SSE / 文件）生效。
		const cors = corsHeadersFor(req.headers.origin, corsOrigins);
		if (cors) {
			for (const [name, value] of Object.entries(cors)) res.setHeader(name, value);
			if (req.method === "OPTIONS") {
				res.writeHead(204);
				res.end();
				return;
			}
		}
		try {
			if (url.pathname === "/" && req.method === "GET") {
				// no-cache：daemon 升级后刷新必拿最新 UI（issue #33）；注入 UI_VER 供会话握手（issue #91）
				res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
				res.end(ui.replace("</body>", `<script>window.UI_VER="${UI_VER}"</script></body>`));
				return;
			}
			if (url.pathname.startsWith("/files/") && req.method === "GET") {
				if (!authorized(req, url)) {
					json(req, res, 401, { error: "未授权：缺少或错误的 token" });
					return;
				}
				try { await serveWorkspaceFile(url, res); }
				catch (err) { json(req, res, 400, { error: err?.message ?? String(err) }); }
				return;
			}
			if (!url.pathname.startsWith("/api/")) {
				json(req, res, 404, { error: "not found" });
				return;
			}
			if (!authorized(req, url)) {
				json(req, res, 401, { error: "未授权：缺少或错误的 token" });
				return;
			}
			switch (`${req.method} ${url.pathname}`) {
				case "GET /api/events": {
					// ?session=X：按会话订阅（Obsidian 插件，issue #185）。X 是当前会话 → 挂主流；否则挂 / 建旁路流。
					// 不带参数 = Web UI：跟随当前会话。握手帧对插件客户端额外带 session 字段。
					const want = url.searchParams.get("session");
					if (want !== null && !store.sessions[want]) {
						json(req, res, 404, { error: `会话不存在：${want}` });
						return;
					}
					let feed = mainFeed;
					if (want !== null && want !== currentName) {
						try {
							feed = await sideFeedFor(want);
						} catch (err) {
							json(req, res, 404, { error: err?.message ?? String(err) });
							return;
						}
					}
					res.writeHead(200, {
						"content-type": "text/event-stream",
						"cache-control": "no-cache",
						connection: "keep-alive",
					});
					attachSseClient(res, feed, want === null ? sessionsPayload() : { ...sessionsPayload(), session: want });
					res.piSession = want; // 插件客户端记下它订阅的会话：当前会话切走时要迁到旁路流（Web UI 客户端为 null）
					req.on("close", () => {
						const f = res.feed;
						f?.clients.delete(res);
						if (f && f !== mainFeed) sideFeedClientLeft(want, f);
					});
					return;
				}
				case "GET /api/state": {
					const want = url.searchParams.get("session");
					if (want !== null && want !== currentName) {
						// 按会话读取（Obsidian 插件，issue #185）：一次性挂-读-停（lib/format.js readView），不改变当前会话。
						// 一律读完整活跃段：条数要是完整活跃段的条数（非 full 只读最新 1 条，entryCount 没有意义）
						const conv = await conversationFor(want);
						const light = url.searchParams.get("light") === "1";
						const view = await readView(conv, context, { full: true });
						if (light) {
							json(req, res, 200, { conversationId: conv.id, session: want, light: true, conversation: view.conversation, docs: view.docs, entryCount: (view.entries ?? []).length, toolStarted: toolStartedFor(view) });
							return;
						}
						json(req, res, 200, { conversationId: conv.id, session: want, view: viewFrame(view) });
						return;
					}
					if (url.searchParams.get("light") === "1") {
						// Docs + counts without the transcript (#27): cheap for scripts/CLI.
						const view = lastView ?? watch.value ?? {};
						json(req, res, 200, {
							conversationId: (await current()).id,
							session: currentName,
							light: true,
							conversation: view.conversation,
							docs: view.docs,
							entryCount: (view.entries ?? []).length,
							toolStarted: toolStartedFor(view), // 运行中工具的起点（与全量 / SSE 帧同源）
						});
						return;
					}
					// 非 light 分支同套瘦身（issue #140）：SSE 帧瘦身只落在帧边界，这里原样返回会让
				// /api/state 全量背完整 image base64（restart 探针只读条目数，白背载荷）；light 分支无 entries 不受影响。
				json(req, res, 200, { conversationId: (await current()).id, session: currentName, view: viewFrame(lastView ?? watch.value) });
					return;
				}
				case "POST /api/wait-idle": {
					// 一致性等待：resolve 当 ordinary scope 无活跃非后台任务（含传递闭包子任务）。
					// 供外部自动化（备份/脚本）使用；daemon 自身重启靠 resume，不依赖此端点。
					const body = await readBody(req);
					const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 30_000), 0), 300_000);
					const name = body.session ?? currentName;
					const conv = await conversationFor(name);
					let timer;
					const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
					const idle = await Promise.race([conv.waitForIdle(context).then(() => true), timeout]);
					clearTimeout(timer);
					json(req, res, 200, { ok: true, idle, session: name });
					return;
				}
				case "GET /api/context": {
					// 调试视图：at 处的派生上下文（fork(at) 会看到的起点，不建会话）
					const entryId = Number(url.searchParams.get("entryId"));
					if (!Number.isFinite(entryId)) throw new Error("entryId 必须是数值");
					const name = url.searchParams.get("session") ?? currentName;
					const conv = await conversationFor(name);
					const cv = await conv.context(context, { at: entryId });
					json(req, res, 200, {
						entryId,
						conversationId: conv.id,
						entries: cv.entries.map((e) => ({ id: e.id, kind: e.kind })),
						messages: cv.messages.map((m) => ({
							role: m.role,
							// 摘要：文本块拼接，工具调用/结果只报名字与体量，不倾倒全文；
							// content 可能是纯字符串（无块结构的消息）
							preview: (typeof m.content === "string"
								? [{ type: "text", text: m.content }]
								: m.content ?? []
							).map((b) => {
								if (typeof b === "string") return { type: "text", text: b.slice(0, 2000) };
								if (b.type === "text") return { type: "text", text: String(b.text).slice(0, 2000) };
								if (b.type === "thinking") return { type: "thinking", text: String(b.thinking).slice(0, 500) };
								if (b.type === "toolCall") return { type: "toolCall", name: b.name, argsLength: JSON.stringify(b.arguments ?? {}).length };
								if (b.type === "toolResult") return { type: "toolResult", isError: b.isError, length: JSON.stringify(b.output ?? b.content ?? "", (k, v) => (typeof v === "string" && v.length > 4096 ? `…${v.length}B` : v)).length }; // replacer 截断超长串：image base64 不整体序列化（issue #136）
								return { type: b.type };
							}),
						})),
					});
					return;
				}
				case "GET /api/entries": {
					// 压缩 / 重置之前的对话回看：pi-durable 1.5 起视图历史完整保留在库里，活跃段之前的条目按 id 倒序分页取回。
					// 返回按时间正序的条目（image 块同 /api/state 的瘦身引用）与 hasMore。
					const before = Number(url.searchParams.get("before"));
					if (!Number.isInteger(before) || before < 1) throw new Error("before 必须是条目 id（数值）");
					const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 1), 200);
					const name = url.searchParams.get("session") ?? currentName;
					const conv = await conversationFor(name);
					const page = await conv.entries({ maxEntryId: before - 1, order: "descending" }, limit, undefined, context);
					json(req, res, 200, { before, items: [...page.items].reverse().map(slimEntryForFrame), hasMore: page.next !== undefined });
					return;
				}
				case "GET /api/history": {
					const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 1), 500);
					const name = url.searchParams.get("session") ?? currentName;
					const conv = await conversationFor(name);
					const transcript = await conv.entries({}, limit, undefined, context);
					const items = [...transcript.items].reverse().map((entry) => {
						if (ToolResultEntry.is(entry)) {
							const result = entry.model?.[0];
							return { id: entry.id, kind: entry.kind, toolName: result?.toolName ?? "", text: textOf(result) };
						}
						const message = entry.model?.[0] ?? entry.data;
						return { id: entry.id, kind: entry.kind, text: textOf(message) || JSON.stringify(entry.data ?? "") };
					});
					json(req, res, 200, { session: name, conversationId: conv.id, items });
					return;
				}
				case "GET /api/judge/log": {
					// judge 审计日志尾览（issue #70）：控制面判断可回溯
					const limit = Math.min(Math.max(Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50, 1), 500);
					const { readFileSync: rf, existsSync: ex } = await import("node:fs");
					const lines = ex(judgeLogFile) ? rf(judgeLogFile, "utf8").trim().split("\n").filter(Boolean) : [];
					const items = lines.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return { unparseable: true }; } }).reverse();
					json(req, res, 200, { items, total: lines.length });
					return;
				}
				case "GET /api/judge/checkups": {
					// ?session= 只看该会话的体检（issue #185：插件与 Web UI 各看各的会话）；不带 = 全部
					const want = url.searchParams.get("session");
					const items = want === null ? recentCheckups : recentCheckups.filter((c) => c.session === want);
					json(req, res, 200, { items: items.slice(0, 50) });
					return;
				}
				case "GET /api/judge/screen": {
					json(req, res, 200, { items: (screen?.recent ?? []).slice(0, 50), mode: screen?.mode ?? "off" });
					return;
				}
				case "GET /api/jev/gateway": {
					// jevlike 网关运行态（issue #113，UI 侧栏）：探测在位 + 代际记录 + 日志尾 + ckpt 清单
					// +#124：换代耗时自适应建议（样本不足时 recs 为空，UI 只显样本计数）
					const status = await readGatewayStatus({ url: sidecarUrl, sidecar, dataDir, probeTimeoutMs: sidecar?.probeTimeoutMs ?? 900 });
					if (sidecar?.command && sidecarUrl) {
						status.tuning = recommend(readSamples(dataDir), sidecar);
					}
					// 晋升提案（issue #130）：未应用的提案随面板展示，人批后标记 applied
					try {
						const p = JSON.parse(readFileSync(path.join(dataDir, "jevlike", "promotion.json"), "utf8"));
						if (p && !p.applied) status.promotion = { at: p.at, candidate: p.candidate, weight: p.weight, report: p.report, decision: p.decision };
					} catch { }
					json(req, res, 200, status);
					return;
				}
				case "POST /api/jev/tuning/apply": {
					// 人批写回（issue #124）：服务端重算建议，不信任客户端值；合并进 host.json judge.sidecar
					const body = await readBody(req);
					const key = String(body.key ?? "");
					if (!sidecar?.command || !sidecarUrl) { json(req, res, 400, { error: "sidecar 未配置" }); return; }
					if (!TUNING_KEYS.includes(key)) { json(req, res, 400, { error: `未知参数 ${key}` }); return; }
					const { recs } = recommend(readSamples(dataDir), sidecar);
					const rec = recs.find((r) => r.key === key);
					if (!rec) { json(req, res, 409, { error: "该参数当前无有效建议（样本可能已过期或不支持变更）" }); return; }
					const hostFile = path.join(dataDir, "host.json");
					let cfg = {};
					try { cfg = JSON.parse(readFileSync(hostFile, "utf8")); } catch { }
					cfg.judge = { ...cfg.judge, sidecar: { ...sidecar, [key]: rec.proposed } };
					const tmp = hostFile + ".tmp";
					try {
						writeFileSync(tmp, JSON.stringify(cfg, null, "\t") + "\n");
						renameSync(tmp, hostFile);
					} catch (err) {
						json(req, res, 500, { error: `写入 host.json 失败：${err.message}` });
						return;
					}
					console.error(`[jev-tuning] ${key} ${rec.current}→${rec.proposed} 已人批写入 host.json（下次重启生效）`);
					json(req, res, 200, { ok: true, key, current: rec.current, proposed: rec.proposed, note: "下次 daemon 重启后换代生效" });
					return;
				}
				case "POST /api/jev/promotion/apply": {
					// 人批换代（issue #130）：服务端重算门判定（不信任提案文件）→ 候选拷贝为不可变
					// 晋升名 → host.json 三前缀改指 → 下次重启换代。回滚 = 改回旧 ckpt 路径。
					if (!sidecar?.command || !sidecarUrl) { json(req, res, 400, { error: "sidecar 未配置" }); return; }
					const jevDir = path.join(dataDir, "jevlike");
					let proposal = null;
					try { proposal = JSON.parse(readFileSync(path.join(jevDir, "promotion.json"), "utf8")); } catch { }
					const check = validateProposal(proposal, { decide: gateDecide, jevDir });
					if (!check.ok) { json(req, res, 409, { error: check.error }); return; }
					const finalName = promotedName();
					const finalPath = path.join(jevDir, finalName);
					try {
						copyFileSync(proposal.candidate, finalPath);
					} catch (err) {
						json(req, res, 500, { error: `候选拷贝失败：${err.message}` });
						return;
					}
					const hostFile = path.join(dataDir, "host.json");
					let cfg2 = {};
					try { cfg2 = JSON.parse(readFileSync(hostFile, "utf8")); } catch { }
					const sc = { ...cfg2.judge?.sidecar };
					sc.args = (sc.args ?? []).map((a) => /^(command|content|output):=/.test(String(a)) ? String(a).replace(/=[^=]*$/, `=${finalPath}`) : a);
					cfg2.judge = { ...cfg2.judge, sidecar: sc };
					const tmp2 = hostFile + ".tmp";
					try {
						writeFileSync(tmp2, JSON.stringify(cfg2, null, "\t") + "\n");
						renameSync(tmp2, hostFile);
					} catch (err) {
						json(req, res, 500, { error: `写入 host.json 失败：${err.message}` });
						return;
					}
					proposal.applied = true;
					proposal.appliedAt = new Date().toISOString();
					proposal.promotedAs = finalPath;
					writeFileSync(path.join(jevDir, "promotion.json"), JSON.stringify(proposal, null, 1) + "\n");
					console.error(`[jev-promotion] 已人批换代候选 ${path.basename(proposal.candidate)} → ${finalName}（下次重启换代生效）`);
					json(req, res, 200, { ok: true, promotedAs: finalName, note: "下次 daemon 重启后换代生效" });
					return;
				}
				case "POST /api/judge/gate": {
					// 自动化闸门（issue #79）：wait-idle 后对 transcript 尾部 fan-out 合格性问题。
					// 供 CI/外部自动化在部署/收尾动作前调用：{ok, idle, ready, confidence, score, flags}
					const body = await readBody(req);
					const timeoutMs = Math.min(Math.max(Number(body.timeoutMs ?? 30_000), 0), 300_000);
					const name = body.session ?? currentName;
					const conv = await conversationFor(name);
					let timer;
					const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
					const idle = await Promise.race([conv.waitForIdle(context).then(() => true), timeout]);
					clearTimeout(timer);
					if (!idle || !judge || judge.provider !== "system-one") {
						// 不空闲或无语义 judge：保守返回未就绪（idle=false 时绝不说 ready）
						json(req, res, 200, { ok: true, idle, ready: false, reason: !idle ? "not-idle" : "no-semantic-judge" });
						return;
					}
					// pi-durable 1.5：viewState() 已移除；直接翻最新 14 条（items 新→旧，取反成时间序）
					const page = await conv.entries({}, 14, undefined, context);
					const tail = [...page.items].reverse();
					const tailText = tail.map((e) => {
						const t = textOf(e.model?.[0]).slice(0, 350);
						const err = e.model?.[0]?.isError ? "[isError]" : "";
						return `${e.kind}${err}：${t}`;
					}).join("\n").slice(0, 8000);
					const s = await judge.batch(GATE_QUESTIONS, `会话：${name}\n最近条目：\n${tailText}`);
					const flags = [];
					if (s.errors?.p != null && s.errors.p >= 0.6) flags.push("unresolved-errors");
					if (s.clean?.p != null && s.clean.p <= 0.4) flags.push("incomplete-work");
					if (s.ready?.score != null && s.ready.score < 0.5) flags.push(`readiness:${s.ready.score.toFixed(2)}`);
					const ready = !flags.length;
					const record = { at: new Date().toISOString(), type: "gate", session: name, ready, flags, answers: s, provider: judge.provider };
					try { appendFileSync(judgeLogFile, JSON.stringify(record) + "\n"); } catch {}
					(name === currentName ? mainFeed : sideFeeds.get(name))?.broadcast("judge", record); // 只发给该会话的流（issue #185）
					json(req, res, 200, { ok: true, idle: true, ready, confidence: s.ready?.confidence ?? null, score: s.ready?.score ?? null, flags, answers: s });
					return;
				}
				case "GET /api/reports": {
					// 系统事件（pi-durable onReport）：本次 daemon 启动以来的最近 100 条；全量在 data/judge-log.jsonl（type:"report"）
					json(req, res, 200, { ...summarizeReports(reports), items: reports?.snapshot() ?? [] });
					return;
				}
				case "GET /api/status": {
					json(req, res, 200, await statusPayload());
					return;
				}
				case "GET /api/submission": {
					const id = url.searchParams.get("id");
					if (!id) throw new Error("缺少 id");
					const sub = await harness.submission(id, context);
					if (!sub) throw new Error(`submission 不存在：${id}`);
					const record = await sub.status(context);
					json(req, res, 200, {
						submission: {
							id,
							conversationId: record.conversationId,
							status: record.status,
							...(record.answer ? { answer: record.answer } : {}),
							...(record.reason ? { reason: record.reason } : {}),
						},
					});
					return;
				}
				case "GET /api/entry": {
					const id = url.searchParams.get("id");
					if (!id) throw new Error("缺少 id");
					const entry = await root.commit((tx) => tx.entry(AssistantEntry, id), context);
					if (!entry) throw new Error(`entry 不存在：${id}`);
					json(req, res, 200, { kind: entry.kind, text: textOf(entry?.model?.[0]) });
					return;
				}
				case "GET /api/entry-image": {
					// image 块懒加载（issue #136/#138）：SSE 帧瘦身后的引用块从这里取原图。
					// image 块出现在 pi.tool-result（read）与 pi.user（用户附件）两种 entry，按 kind 取；
					// entry append-only 不可变 → immutable 长缓存；响应体是二进制，不走 json()
					const id = url.searchParams.get("id");
					const block = Number(url.searchParams.get("block") ?? -1);
					if (!id || !Number.isInteger(block) || block < 0) throw new Error("缺少 id 或 block 非法");
					const entry = await root.commit(async (tx) => {
						const found = await tx.entry(ToolResultEntry, id);
						if (found) return found;
						return tx.entry(UserEntry, id);
					}, context);
					const b = entry?.model?.[0]?.content?.[block];
					if (!b || b.type !== "image" || typeof b.data !== "string") throw new Error(`图片块不存在：${id}#${block}`);
					const buf = Buffer.from(b.data, "base64");
					res.writeHead(200, {
						"content-type": b.mimeType ?? "application/octet-stream",
						"content-length": buf.length,
						"cache-control": "public, max-age=31536000, immutable",
					});
					res.end(buf);
					return;
				}
				case "GET /api/tasks": {
					// watch 缓存优先（见 startTasksWatch 注释）：run 期间 Session 线被占时直读会无限挂起，
				// 任务图面板表现为永久空白。缓存不可用时限时直读（3s），再不行返回空图 + stale 标记。
					const cached = taskGraphCache();
					if (cached) { json(req, res, 200, { graph: cached }); return; }
					// pi-durable 1.5：Harness.taskGraph() 已移除。缓存缺失 = 会话级 watch 已终止 → 重建它（单一实例，
					// 不随请求累积观察者）再读缓存；限时防 Session 线被占时挂死
					await withLineTimeout(startTasksWatch(), 3000, null);
					const rebuilt = taskGraphCache();
					if (rebuilt) { json(req, res, 200, { graph: rebuilt }); return; }
					json(req, res, 200, { graph: { tasks: {} }, stale: true });
					return;
				}
				case "GET /api/usage": {
					// 同 /api/tasks：优先展示最近一次成功读取的全会话汇总（run 完成后异步刷新），
					// 缓存缺失时限时直读，避免 UI 用量面板在 run 期间挂死。
					if (lastUsageTotal) { json(req, res, 200, { usage: lastUsageTotal }); return; }
					const usage = await withLineTimeout(harness.usage(context), 3000, null);
					if (usage) { lastUsageTotal = usage; json(req, res, 200, { usage }); return; }
					json(req, res, 200, { usage: lastView?.docs?.["pi.usage"] ?? { models: {} }, stale: true });
					return;
				}
				case "GET /api/models": {
					json(req, res, 200, {
						source: modelLayer.source,
						default: modelLayer.model,
						models: modelLayer.catalog,
						providers: modelLayer.providers ?? [],
						thinkingLevel: modelLayer.thinkingLevel, // pi settings.json 的 defaultThinkingLevel（未配置则缺省）
						compaction: DEFAULT_COMPACTION_POLICY, // harness 级默认（会话可覆盖）
					});
					return;
				}
				case "GET /api/sessions": {
					json(req, res, 200, sessionsPayload());
					return;
				}
				case "GET /api/approvals": {
					// 每条待批带上调用状态：waiting = 工具调用仍挂起等这个决定（批准即续跑）；
					// ended = 调用已不在（被中止 / 超时 / 已处理），批准只会进清单；legacy = 旧版拦截留下的条目（无挂起调用）
					const graph = taskGraphCache();
					const pending = readPending(pendingFile).map((item) => {
						let state = "legacy";
						if (item.taskId !== undefined) {
							if (!graph) state = "unknown"; // 任务图缓存尚未就位
							else state = graph.tasks?.[String(item.taskId)]?.state?.status === "sleeping" ? "waiting" : "ended";
						}
						return { ...item, state };
					});
					json(req, res, 200, { approved: readApprovals(approvalsFile), pending });
					return;
				}
				case "GET /api/files": {
					const base = await workspaceRoot();
					const files = [];
					const walk = (dir, depth) => {
						if (depth > 4 || files.length >= 500) return;
						let names;
						try { names = readdirSync(dir, { withFileTypes: true }); } catch { return; }
						for (const d of names) {
							if (d.name.startsWith(".") || d.name === "node_modules") continue;
							const p = path.join(dir, d.name);
							if (d.isDirectory()) walk(p, depth + 1);
							else {
								try {
									const s = statSync(p);
									files.push({ path: path.relative(base, p), size: s.size, mtime: s.mtimeMs });
								} catch {}
							}
						}
					};
					walk(base, 0);
					files.sort((a, b) => b.mtime - a.mtime);
					json(req, res, 200, { base, files: files.slice(0, 500) });
					return;
				}
				case "GET /api/commands": {
					// pi 的自定义命令模板：与 pi CLI 同源（全局 ~/.pi/agent/prompts + 项目 <cwd>/.pi/prompts），
					// 同名去重（先到先得）；展开在 UI 端按 pi 的 substituteArgs 语义进行。
					const piDir = process.env.PI_DURABLE_PI_DIR ?? path.join(homedir(), ".pi", "agent");
					const promptDirs = [
						[path.join(piDir, "prompts"), "user"],
						[path.join(await workspaceRoot(), ".pi", "prompts"), "project"],
					];
					const commands = [];
					const seenCmds = new Set();
					for (const [dir, source] of promptDirs) {
						let names;
						try { names = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
						for (const d of names) {
							if (!d.isFile() || !d.name.endsWith(".md")) continue;
							const name = d.name.replace(/\.md$/, "");
							if (seenCmds.has(name)) continue;
							try {
								const raw = readFileSync(path.join(dir, d.name), "utf-8");
								const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
								const front = fm ? fm[1] : "";
								const body = fm ? raw.slice(fm[0].length) : raw;
								const desc = (front.match(/^description:[ \t]*(.+)$/m)?.[1] ?? body.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 60);
								commands.push({
									name,
									description: desc,
									argumentHint: front.match(/^argument-hint:[ \t]*(.+)$/m)?.[1]?.trim(),
									body,
									source,
								});
								seenCmds.add(name);
							} catch {}
						}
					}
					json(req, res, 200, { commands });
					return;
				}
				case "POST /api/fork": {
					// 分叉交绠 pi-durable：conv.fork 复制 fork 点的上下文与 agent 文档（AgentDoc rewindable），
					// provider 身份全新；host 只负责把新 conversation 注册为具名会话并切换。
					const body = await readBody(req);
					const entryId = Number(body.entryId);
					if (!Number.isFinite(entryId)) throw new Error("entryId 必须是数值（GET /api/history 或 view entries 里的 id）");
					const source = await (await current());
					const forked = await source.fork(entryId, { ownership: { kind: "ownerless" } }, context);
					conversations.set(forked.id, forked);
					let name = String(body.name ?? "").trim();
					if (!name) {
						let n = 1;
						while (store.sessions[`fork-${n}`]) n++;
						name = `fork-${n}`;
					}
					assertSessionName(name);
					if (store.sessions[name]) throw new Error(`会话已存在：${name}`);
					store.sessions[name] = { conversationId: forked.id, createdAt: new Date().toISOString(), note: body.note ? String(body.note) : `fork 自 ${currentName}@${String(entryId)}` };
					writeSessions(sessFile, store);
					await switchSession(name);
					json(req, res, 200, { ok: true, session: name, conversationId: forked.id, ...sessionsPayload() });
					return;
				}
				case "POST /api/ask": {
					// 图片附件（issue #138）：单图 base64 ≤10MB、单条 ≤8 张；readBody 上限 24MB（默认 1MB 必拦图片载荷）
					const body = await readBody(req, 24 * 1024 * 1024);
					const content = String(body.content ?? "").trim();
					const images = askImages(body.images); // 校验 + 规整；非法直接抛
					if (!content && !images.length) throw new Error("content 不能为空");
					const whenBusy = ["followUp", "steer", "reject"].includes(body.whenBusy) ? body.whenBusy : undefined;
					// 忙时自动路由（issue #70，opt-in PI_DURABLE_JUDGE_ROUTING=auto）：
					// 未显式指定且会话忙时，让 judge 分类纠偏/排队。永不自动 reject。
					let effBusy = whenBusy;
					if (!whenBusy && judgeRoutingAuto && judge) {
						const convBusy = Boolean(lastView?.docs?.["pi.live"]?.run) && String(body.session ?? currentName) === currentName;
						if (convBusy) {
							// 路由判断是建议性的，绝不能挂住发送路径：judge 网关慢/判死换血期间
							// （timeout 25s）否则每次忙时发送都要等满超时，UI 表现为「发不出去、要刷新页面」。
							// 小预算内答不上来就保守降级 followUp；迟到的判断仅进审计日志。
							const v = await Promise.race([
								judge.choice("忙时路由：这条消息是纠偏还是新指令？", ["followUp", "steer"], { content }),
								new Promise((r) => setTimeout(() => r(null), 4000)),
							]);
							if (v?.choice === "steer" && (v.probabilities?.steer ?? 0) >= 0.6) effBusy = "steer";
						}
					}
					const conv = await conversationFor(String(body.session ?? currentName));
					// 图片走 pi-durable 原生 UserInput（string | (Text|Image)[]）。pi-durable 1.6 images/fit：入库前按会话当前
					// 模型的限制解码 / 缩放 / 转码（坏图直接剔除并说明）——此前原样 base64 落库，体积不受控、可能超模型限制
					// （issue #138）。无视觉模型时 pi-ai 在请求侧降级占位符，entry 仍保留图片：切到视觉模型后零改动可达。
					let prepared = null;
					if (images.length) {
						const now = await conv.agent(context);
						const model = now.model ? modelLayer.models.getModel(now.model.provider, now.model.modelId) : undefined;
						prepared = await fitUserImages({ text: content, images, model, fit: imageFit });
						if (prepared.notes.length) console.error(`[images] ${prepared.images}/${images.length} 张入会话：${prepared.notes.join("；")}`);
					}
					const userInput = prepared ? prepared.content : content;
					const request = { type: "input", content: userInput, ...(effBusy ? { whenBusy: effBusy } : {}) };
					if (body.requestId) request.requestId = String(body.requestId); // exactly-once for retries
					const submission = await conv.submit(request, context);
					const imageNotes = prepared?.notes.length ? { imageNotes: prepared.notes } : {};
					if (body.wait) {
						json(req, res, 200, { ...(await settledAnswer(conv, submission)), ...imageNotes });
					} else {
						json(req, res, 200, { id: submission.id, accepted: true, ...imageNotes });
					}
					return;
				}
				case "POST /api/abort": {
					const body = await readBody(req).catch(() => ({}));
					await (await (body.session ? conversationFor(String(body.session)) : current())).abort(context); // { session } 中止指定会话，不改变当前会话（issue #185）
					json(req, res, 200, { ok: true });
					return;
				}
				case "POST /api/compact": {
					const body = await readBody(req);
					const conv = body.session ? await conversationFor(String(body.session)) : await current();
					const taskId = await conv.compact(body.instructions ? String(body.instructions) : undefined, context);
					json(req, res, 200, { taskId: String(taskId) });
					return;
				}
				case "POST /api/reset": {
					const body = await readBody(req);
					const conv = body.session ? await conversationFor(String(body.session)) : await current();
					await conv.reset(body.note ? String(body.note) : undefined, context);
					json(req, res, 200, { ok: true });
					return;
				}
				case "POST /api/config": {
					const body = await readBody(req);
					const change = {};
					if (body.cwd) change.cwd = String(body.cwd);
					if (body.instructions) change.instructions = String(body.instructions);
					if (body.model) {
						const pid = String(body.model.provider ?? modelLayer.model.provider);
						const provider = (modelLayer.providers ?? []).find((p) => p.id === pid);
						const wanted = provider?.models.find((m) => m.id === String(body.model.modelId ?? body.model.id ?? ""));
						if (!wanted) throw new Error(`未知模型：${JSON.stringify(body.model)}（GET /api/models 查看目录）`);
						change.model = { provider: pid, modelId: wanted.id };
					}
					const conv = body.session ? await conversationFor(String(body.session)) : await current(); // { session } 改指定会话，不改变当前会话（issue #185）
					const before = await conv.agent(context);
					// 会话运行策略（pi-durable 1.4 / 1.5）：思考档位 / 单次 run 工具轮数上限 / 压缩策略。
					// 档位按"切换后的模型"校验（同时提交模型与档位时两者要配套）。
					const target = change.model ?? before.model;
					Object.assign(change, normalizePolicy(body, { model: target ? modelLayer.models.getModel(target.provider, target.modelId) : undefined }));
					if (Object.keys(change).length === 0) throw new Error("没有可应用的字段（cwd / instructions / model / thinkingLevel / maxTurns / compaction）");
					await conv.configure(change, context);
					// 审计入账：自定义 kind 不进模型 context，只在 transcript 可见（issue #43）
					try {
						await conv.commit(async (tx) => {
							for (const field of ["model", "cwd", "instructions", "thinkingLevel", "maxTurns", "compaction"]) {
								if (change[field] === undefined) continue;
								const from = field === "model" ? (before.model ? `${before.model.provider}/${before.model.modelId}` : undefined) : before[field];
								const to = field === "model" ? `${change[field].provider}/${change[field].modelId}` : change[field];
								await tx.appendEntry(HostConfigEntry, conv.id, { data: { field, from, to } });
							}
						}, context);
					} catch (error) {
						console.error("[audit] 配置变更入账失败：", error instanceof Error ? error.message : error);
					}
					json(req, res, 200, { ok: true, agent: await (await current()).agent(context) });
					return;
				}
				case "POST /api/approve": {
					const body = await readBody(req);
					const command = String(body.command ?? "").trim();
					if (!command) throw new Error("command 不能为空");
					// 先读条目再写清单（条目里的 taskId / key 是唤醒挂起调用的坐标）
					const entry = findPending(pendingFile, command);
					const { added } = approveCommand(approvalsFile, command);
					const woke = await signalPending(entry, { allow: true, by: "ui" });
					// 待批条目由批准方清：命令一旦在清单里，闸门在钩子顶部就判放行、走不到它自己的清理分支
					clearPending(pendingFile, command);
					console.error(`[guard] 批准：${command.slice(0, 120)}${wokeNote(woke)}`);
					json(req, res, 200, { ok: true, added, woke, approved: readApprovals(approvalsFile), pending: readPending(pendingFile) });
					return;
				}
				case "POST /api/approve/revoke": {
					const body = await readBody(req);
					const removed = revokeApprovalAt(approvalsFile, Number.parseInt(body.index, 10));
					if (!removed) throw new Error(`index 越界（1-${readApprovals(approvalsFile).length}）`);
					json(req, res, 200, { ok: true, revoked: removed.command });
					return;
				}
				case "POST /api/approvals/dismiss": {
					const body = await readBody(req);
					const command = String(body.command ?? "");
					const entry = findPending(pendingFile, command);
					const woke = await signalPending(entry, { allow: false, by: "ui", note: "用户忽略了这次审批" });
					clearPending(pendingFile, command);
					console.error(`[guard] 拒绝：${command.slice(0, 120)}${wokeNote(woke)}`);
					json(req, res, 200, { ok: true, woke, pending: readPending(pendingFile) });
					return;
				}
				case "POST /api/approvals/clear": {
					// 已批准清单清空（issue #106）：不归档——transcript/judge-log 已有完整留痕
					const result = clearApprovals(approvalsFile);
					console.error(`[approvals] 清空已批准清单：${result.archived} 条（transcript/judge-log 已留痕，不归档）`);
					json(req, res, 200, { ok: true, ...result, approved: readApprovals(approvalsFile) });
					return;
				}
				case "POST /api/sessions": {
					const body = await readBody(req);
					const action = String(body.action ?? "");
					const name = String(body.name ?? "");
					if (action === "new") {
						assertSessionName(name);
						if (store.sessions[name]) throw new Error(`会话已存在：${name}`);
						const created = await harness.createConversation(
							{ ownership: { kind: "ownerless" }, agent: defaultAgent },
							context,
						);
						conversations.set(created.id, created);
						store.sessions[name] = { conversationId: created.id, createdAt: new Date().toISOString(), note: body.note ? String(body.note) : "" };
						writeSessions(sessFile, store);
						if (body.switch !== false) await switchSession(name);
						json(req, res, 200, { ok: true, ...sessionsPayload() });
						return;
					}
					if (action === "switch") {
						await switchSession(name);
						json(req, res, 200, { ok: true, ...sessionsPayload() });
						return;
					}
					if (action === "delete") {
						if (name === DEFAULT_SESSION) throw new Error("default 会话（root conversation）不可删除");
						if (!store.sessions[name]) throw new Error(`会话不存在：${name}`);
						delete store.sessions[name];
						if (currentName === name) {
							currentName = DEFAULT_SESSION;
							store.current = DEFAULT_SESSION;
						}
						writeSessions(sessFile, store);
						await switchSession(currentName); // re-watch + broadcast
						json(req, res, 200, { ok: true, ...sessionsPayload() });
						return;
					}
					throw new Error("action 必须是 new / switch / delete");
				}
				case "POST /api/backup": {
					const body = await readBody(req);
					json(req, res, 200, { ok: true, file: await backupStorage(body.file ? String(body.file) : undefined) });
					return;
				}
				case "POST /api/restart": {
					await readBody(req).catch(() => ({}));
					if (!hostPath) throw new Error("本 daemon 未提供 hostPath，无法重启");
					// Debounce across daemon generations (issue #25): a replayed tool call
					// or a double-click may re-POST within seconds. The marker file survives
					// the restart; the window expires so a stale marker never blocks.
					const marker = path.join(dataDir, "restart.marker");
					if (existsSync(marker)) {
						const age = Date.now() - statSync(marker).mtimeMs;
						if (age < 15_000) {
							throw new Error(`刚刚已触发过重启（${Math.round(age / 1000)}s 前），${Math.ceil((15_000 - age) / 1000)}s 后可再试`);
						}
					}
					writeFileSync(marker, `${new Date().toISOString()} pid=${process.pid}\n`);
					json(req, res, 200, { ok: true, restarting: true });
					res.once("finish", () => {
						setTimeout(() => {
							// Successor starts first and waits up to 60s for the lock
							// (acquireLock waitMs), so there is no takeover gap.
							const logFd = openSync(serveLogFile, "a");
							try {
								const child = spawn(process.execPath, [hostPath, "serve", String(port), "--host", host, "--takeover"], {
									detached: true,
									stdio: ["ignore", logFd, logFd],
									env: process.env,
								});
								child.unref();
							} catch (err) {
								console.error("[serve] 重启失败：无法派生后继进程:", err?.message ?? err);
								return; // stay alive; the old daemon keeps serving
							}
							setTimeout(() => void stop(), 250); // graceful: close storage, release lock, exit
						}, 100);
					});
					return;
				}
				default:
					json(req, res, 404, { error: `未知接口：${req.method} ${url.pathname}` });
			}
		} catch (err) {
			json(req, res, 400, { error: err?.message ?? String(err) });
		}
	});

	const infoFile = path.join(dataDir, "serve.json");
	// stop 先于 listen 就位：信号处理与 POST /api/restart 的收尾路径在任何时刻引用它都不落 TDZ
	// （启动中途 await 期间收到 restart，曾以 `Cannot access 'stop' before initialization` 裸崩）。
	let stopping = false;
	/** 当前会话是否真有调用在执行（顶层或嵌套工具槽 running）。拿不到视图时按原策略（当作有）。 */
	function hasRunningInvocation() {
		try {
			const lv = (lastView ?? watch.value)?.docs?.["pi.live"] ?? {};
			return [...(lv.tools ?? []), ...(lv.nestedTools ?? [])].some((t) => t.status === "running");
		} catch {
			return true;
		}
	}
	const stop = async () => {
		if (stopping) return;
		stopping = true;
		clearInterval(heartbeat);
		clearServeInfo(infoFile);
		for (const [name, feed] of [...sideFeeds]) {
			// 旁路流随 daemon 一起停：先从表里摘掉，closed 回调就不会给插件客户端发「流结束」后还端着连接
			sideFeeds.delete(name);
			try {
				await feed.watch.stop();
			} catch {}
		}
		try {
			await watch?.stop();
		} catch {}
		server.close();
		// 先中止在途 run（abort 信号会 killProcessTree 其工具子进程）：Storage.close 要等所有在途调用
		// 结算，一条死循环命令就能让优雅停止永不完成 → 后继拿不到锁 → /api/restart 失效（issue #147）。run 是持久的，
		// 后继进程会 resume/重放被中断的调用，先中止不丢工作。
		// 例外（pi-durable 1.6）：没有调用真正在执行时不中止。尤其是审批闸门挂起的调用——它不占进程，close 不会等它，
		// 却会被 abort 直接判死（"Tool bash was aborted"），等了半天审批的命令在热重启时悄悄作废。生成中的请求被
		// close 打断后，重开时会重发（1.5：A close still resends）；挂起的闸门重开后自己醒来继续等。
		if (hasRunningInvocation()) {
			try {
				await (await current()).abort(context);
			} catch {}
		}
		// 中止后 close 通常即刻完成；仍留兑底时限，超时强制退出，把锁留给后继。
		try {
			await Promise.race([
				harness.close(context),
				new Promise((_, fail) => setTimeout(() => fail(new Error("close 超时（10s）")), 10_000)),
			]);
		} catch (err) {
			console.error("[serve] 优雅关闭未按时完成，强制退出：", err?.message ?? err);
		}
		process.exit(0);
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);

	// pi-durable 1.2.0 新语义：任何 Storage 错误永久关闭 Session（SessionFailed），此后一切
	// 调用/等待/watch 全部 reject 且不重试。daemon 不能带着死 session 继续服务（僵尸态：
	// HTTP 在听、永远答错——看门狗的 catch {} 还会把症状吞掉）。显式观察 harness.closed：
	// 失败即清 serve.json 并以非零码退出，由人/supervisor 拉起后继；优雅停止路径 resolve
	// { kind: "closed" }（pi-durable 1.5 起 SessionEnd 是 tagged union，此前是 { reason }），不进此分支。
	// Harness extends Session，closed 直接可用。
	harness.closed.then(
		(end) => {
			// 判断必须跟 kind：沿用旧的 end.reason 会永远为假——Session 失败后 daemon 变回「进程活着但永远答错」的僵尸，这条保险丝静默失效
			if (end?.kind !== "failed" || stopping) return;
			stopping = true;
			console.error(`[serve] Session 失败，daemon 退出（pid ${process.pid}）：${end.error?.stack ?? end.error}`);
			console.error("[serve] 请检查存储（磁盘水位/文件完整性）后重启：node host.js serve");
			clearInterval(heartbeat);
			try { clearServeInfo(infoFile); } catch {}
			server.close();
			process.exit(1);
		},
		(err) => console.error("[serve] harness.closed 观察异常：", err),
	);

	await new Promise((resolve) => server.listen(port, host, resolve));
	writeServeInfo(infoFile, { pid: process.pid, port, host, hasToken: Boolean(token) });
	const shown = `http://${host === "0.0.0.0" || host === "::" ? "<本机所有地址>" : host === "127.0.0.1" ? "localhost" : host}:${port}`;
	console.error(`[serve] 已监听 ${shown}${token ? "（需要 token）" : "（仅本机访问）"} · 会话：${currentName} · pid ${process.pid}`);
	console.error("[serve] Ctrl+C 停止；存储在进程存活期间由本进程独占。POST /api/restart 可热重启（run 会由后继进程 resume）。");

	// jevlike 网关 sidecar（issue #110）：无 systemd 环境（WSL2）由 daemon 托管网关生命周期。
	// 启动时探测：健康且配置一致 → 复用（重启无间隙）；不健康/换代 → 重拉。运行中每 60s 自愈。
	if (sidecar?.command && sidecarUrl) {
		// 初始拉起失败不阻断启动：60s 自愈定时器会重试。listen 之后装配路径抛错 = 僵尸 daemon。
		try {
			await ensureJudgeSidecar({ url: sidecarUrl, sidecar, dataDir });
		} catch (err) {
			console.error(`[sidecar] 初始拉起失败，60s 后自愈重试:`, err?.message ?? err);
		}
		let sidecarBusy = false;
		const sidecarTimer = setInterval(() => {
			if (sidecarBusy) return;
			sidecarBusy = true;
			ensureJudgeSidecar({ url: sidecarUrl, sidecar, dataDir, quiet: true })
				.catch(() => { })
				.finally(() => { sidecarBusy = false; });
		}, 60_000);
		sidecarTimer.unref?.();

		// 磁盘水位守卫（issue #127）：启动扫 + 6h 定时——封口 append-only 日志 + 剩余空间水位告警。
		// alarm 级大声报（写盘失败比丢日志严重），但绝不自动删产品数据。
		const runDiskGuard = () => {
			try {
				const g = diskGuard(dataDir);
				if (g.rotated.length) console.error(`[disk] 超限日志已轮转：${g.rotated.join(", ")}`);
				if (g.level === "alarm") console.error(`[disk] ⚠ 文件系统剩余空间告急（${(g.freeBytes / 1024 ** 3).toFixed(1)}GB）——host 日志已全部封口，请检查宿主盘其他占用`);
				else if (g.level === "warn") console.error(`[disk] 文件系统剩余空间偏低（${(g.freeBytes / 1024 ** 3).toFixed(1)}GB），留意`);
			} catch { }
		};
		runDiskGuard();
		const diskTimer = setInterval(runDiskGuard, 6 * 3600_000);
		diskTimer.unref?.();

		// 自训定时器（issue #130，默认关）：host.json judge.retrain {enabled, intervalHours, weight, epochs}
		// spawn tools/jevlike/selftrain.js——训练在子进程（venv python），失败不伤 daemon；
		// 日志封口 1MB（磁盘红线）。过门产物是提案，晋升仍需人批（apply 端点）。
		const retrainCfg = retrain;
		if (retrainCfg?.enabled) {
			try {
				startSelftrainTimer(retrainCfg, dataDir);
			} catch (err) {
				console.error(`[selftrain] 定时器装配失败（自训停用，不影响 daemon）:`, err?.message ?? err);
			}
		}
	}

	return { server, stop };
}
