#!/usr/bin/env node
// Pi Durable host — durable conversations on SQLite, served by one daemon.
//
// Commands (all transparently forward to a running daemon over HTTP —
// see lib/daemon.js — so the CLI works while `serve` owns the lock):
//
//   node host.js ask <prompt> [--fresh] [--session s]  Submit a prompt, wait, print the answer.
//   node host.js history [n] [--session s]             Print the last n transcript entries.
//   node host.js wait [seconds]                        Wait for runs a previous process left unfinished.
//   node host.js status                                Conversation state: busy, inbox, agent, usage, tasks.
//   node host.js tasks                                 Print the live task graph.
//   node host.js sessions                              List named sessions (one durable conversation each).
//   node host.js approve -- <command> | --list | --revoke <n>
//                                                      Manage the bash-command approval allowlist (host-guard).
//   node host.js backup [file]                         VACUUM INTO a consistent snapshot (data/backups/).
//   node host.js timing [n]                            tool-timing.log summary (per tool count/avg/p95).
//   node host.js restart                               Hot-restart the daemon: successor takes over, runs resume.
//   node host.js serve [port] [--host h] [--takeover]  Long-lived daemon: web UI + SSE + HTTP API.
//   node host.js config                                Reset the stored agent cwd/model to this directory's values.
//
// Every command that touches the storage holds a single-writer lock
// (data/host.lock): pi-durable storage has no cross-process locking. Run
// `serve` to keep one long-lived owner and attach everything else to it over
// HTTP. --takeover (used by POST /api/restart) waits for the old holder to exit.
// PI_DURABLE_DATA_DIR overrides the data directory (default <repo>/data).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, ToolResultEntry, createRegistry, defineExtension, Harness, hook, ROOT_CONVERSATION_ID, ToolTask } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock, releaseLock } from "./lib/lock.js";
import { buildDataset } from "./lib/dataset.js";
import { ApprovalDecision, DEFAULT_APPROVAL_TIMEOUT_MS, buildGuard, buildProjectContext, buildScreen, buildVaultGuard, SubagentExtension } from "./lib/extensions.js";
import { createJudge } from "./lib/judge.js";
import { createReportLog } from "./lib/reports.js";
import { openModelLayer, piToolEnabled } from "./lib/models.js";
import { thinkingLevelsOf } from "./lib/agent-policy.js";
import { makeFitter } from "./lib/images.js";
import { startServer } from "./lib/server.js";
import { detectDaemon, daemonApi } from "./lib/daemon.js";
import { collectStatus, printHistory, printStatus, readTaskGraph, readView, textOf } from "./lib/format.js";
import { approveCommand, clearPending, findPending, isApproved, pendingFileOf, readApprovals, readPending, revokeApprovalAt } from "./lib/approvals.js";
import { backupStorageFile, rotateLog } from "./lib/backup.js";
import { DEFAULT_SESSION, assertSessionName, readSessions, sessionsFile, sessionConversationId, writeSessions } from "./lib/sessions.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST_PATH = fileURLToPath(import.meta.url);
const DATA_DIR = process.env.PI_DURABLE_DATA_DIR ? path.resolve(process.env.PI_DURABLE_DATA_DIR) : path.join(HERE, "data");
const DATA_FILE = path.join(DATA_DIR, "session.sqlite");
const LOCK_FILE = path.join(DATA_DIR, "host.lock");
const APPROVALS_FILE = path.join(DATA_DIR, "approvals.json");
const TIMING_LOG = path.join(DATA_DIR, "tool-timing.log");
const JUDGE_LOG = path.join(DATA_DIR, "judge-log.jsonl");

/**
 * 宿主级持久配置 data/host.json（可选）：judge 等。
 * 环境变量优先于文件（一次性覆盖用），文件优先于默认——这样 /api/restart（继承旧 env）
 * 也能切 judge 配置，不依赖外部 shell 环境重建。文件不存在/坏 JSON → 空对象，不阻塞启动。
 */
function readHostConfig() {
	try { return JSON.parse(readFileSync(path.join(DATA_DIR, "host.json"), "utf8")); }
	catch { return {}; }
}
const HOST_CONFIG = readHostConfig();
const envOr = (key, fileKey) => process.env[key] ?? (HOST_CONFIG.judge?.[fileKey] ?? undefined);
// 通用版（任意段）：guard 等非 judge 配置用这个——早期 envOr 写死 judge 段导致 guard.mode 读不到（issue #100）
const cfgOr = (envKey, section, fileKey) => process.env[envKey] ?? HOST_CONFIG[section]?.[fileKey] ?? undefined;

// Judge 子系统（issue #70）：模块级单例，buildRegistry（guard）与 serve（忙时路由/run 体检）共用。
const JUDGE = createJudge({
	url: envOr("PI_DURABLE_JUDGE_URL", "url"),
	key: envOr("PI_DURABLE_JUDGE_KEY", "key"),
	model: envOr("PI_DURABLE_JUDGE_MODEL", "model") ?? "jev-latest",
	// 纯 ckpt 网关 3s 足够；接了 LLM 回退的混合网关需要 20s+（慢域只在 run 结算异步触发，不阻塞输入）
	timeoutMs: (() => { const n = Number(envOr("PI_DURABLE_JUDGE_TIMEOUT", "timeout") ?? 0); return Number.isFinite(n) && n > 0 ? n : undefined; })(),
	log: JUDGE_LOG,
});
// 系统事件（pi-durable 1.4+ onReport）：抛错的钩子/监听器、故障或被重启上限终止的任务、迁移失败、最终让 Session
// 失败的存储错误——此前这些在 host 里完全不可见。内存环供 /api/reports 与 SSE，judge-log.jsonl 全量留痕。
const REPORTS = createReportLog({ logFile: JUDGE_LOG });
const SERVE_LOG = path.join(DATA_DIR, "serve.log");
const WORKSPACE = path.join(HERE, "workspace");

// 工具结果护栏（issue #78）：flag（默认）| block | off。heuristic provider 下自动不安装。
const SCREEN_MODE = /^(block|off)$/i.test(envOr("PI_DURABLE_JUDGE_SCREEN", "screen") ?? "")
	? envOr("PI_DURABLE_JUDGE_SCREEN", "screen").toLowerCase()
	: "flag";
const SCREEN_RING = []; // 最近 50 条护栏命中（host 侧持有，server 只读）
const SCREEN_SINK = {}; // server 启动后注入 broadcast，host 侧 onFlag 经此发 SSE
const SCREEN = SCREEN_MODE === "off" ? null : { mode: SCREEN_MODE, recent: SCREEN_RING, sink: SCREEN_SINK };

let IMAGE_PROCESSOR; // Photon 图片处理器（images 特性开启时由 buildRegistry 填入）
const MODEL_LAYER = openModelLayer();
const MODEL = MODEL_LAYER.model;

const DEFAULT_AGENT = {
	model: MODEL,
	// 思考档位：pi settings.json 的 defaultThinkingLevel 优先（模型不支持时退到 high / 第一个可用档位）
	thinkingLevel: pickThinkingLevel(MODEL_LAYER.models.getModel(MODEL.provider, MODEL.modelId), MODEL_LAYER.thinkingLevel),
	cwd: WORKSPACE,
	instructions:
		"You are the Pi Durable host agent on this machine. Be concise. Work only inside the current working directory.",
};

/**
 * 特性开关（pi-durable 1.3.0 升级引入，issue #132）：
 *   images  —— read 工具图片支持（Photon 预处理，worker 线程懒加载、30s 空闲自退）。默认开。
 *   codemode —— codemode 工具（QuickJS 沙箱 + 崩溃回放）。默认关：占 prompt 预算，opt-in。
 * env（PI_DURABLE_IMAGES / PI_DURABLE_CODEMODE）优先于 host.json features 段，与 cfgOr 同序。
 * 值：1/true/on 开，0/false/off 关，未设取默认。
 */
/**
 * 新会话的默认思考档位：想要的（pi 默认）→ high → 模型支持的第一个档位。
 * pi-durable 只校验档位是 7 个合法值之一，模型不支持的档位由 provider 侧处理；这里直接选一个一定可用的。
 */
function pickThinkingLevel(model, wanted) {
	const supported = thinkingLevelsOf(model);
	return [wanted, "high"].find((level) => level && supported.includes(level)) ?? supported[0];
}

function featureOn(envKey, fileKey, def) {
	const v = process.env[envKey] ?? HOST_CONFIG.features?.[fileKey];
	if (v === undefined || v === null || v === "") return def;
	return !(v === false || v === "0" || v === "false" || v === "off");
}

// bash 工具默认超时（秒）。模型不传 timeout 时 env.exec 会无限等待——一条死循环命令就能挂死
// run，进而挂死 daemon 的优雅停止/热重启（2026-10-31 实测，issue #147）。默认 300；0 = 关闭。
// env PI_DURABLE_BASH_TIMEOUT 优先于 host.json bash.timeout。
const bashTimeoutRaw = Number(cfgOr("PI_DURABLE_BASH_TIMEOUT", "bash", "timeout") ?? 300);
const BASH_TIMEOUT = Number.isFinite(bashTimeoutRaw) && bashTimeoutRaw >= 0 ? bashTimeoutRaw : 300;

// 审批闸门的等待上限（秒）：危险命令挂起等人工决定，超过即拦截并提示重新发起，不让 run 无限期挂着。
// 默认一天；env PI_DURABLE_APPROVAL_TIMEOUT 优先于 host.json guard.approvalTimeoutSec（测试时可调短）。
const approvalTimeoutRaw = Number(cfgOr("PI_DURABLE_APPROVAL_TIMEOUT", "guard", "approvalTimeoutSec"));
const APPROVAL_TIMEOUT_MS = Number.isFinite(approvalTimeoutRaw) && approvalTimeoutRaw > 0 ? approvalTimeoutRaw * 1000 : DEFAULT_APPROVAL_TIMEOUT_MS;

async function buildRegistry() {
	const registry = createRegistry();
	// pi-durable 1.2.0：read 可将图片作为图片块返回。无 processor 时按模型限制原样透传；
	// 配 Photon 则 EXIF 纠向 + 缩放到模型限制内。初始化失败降级为透传，不阻塞启动。
	let images;
	if (featureOn("PI_DURABLE_IMAGES", "images", true)) {
		try {
			const { createNodePhotonImages } = await import("@earendil-works/pi-durable/images/node");
			images = await createNodePhotonImages();
			IMAGE_PROCESSOR = images; // /api/ask 的用户图片入库前也按模型限制整理（lib/images.js）
		} catch (e) {
			console.error("[features] 图片处理器初始化失败，图片按模型限制原样透传：", e?.message ?? e);
		}
	}
	registry.install(createCodingTools(images ? { images } : {}));
	if (images) {
		// pi-durable 1.6 fit-images 扩展：模型拿到的每个工具结果里的图片（MCP、codemode 的 image() 等）入库前都按当前
		// 模型限制整理——read 自己已经做了，这里是兜住其余来源。装在最前面：后装的扩展看到的是已整理的图。
		const { createFitImagesExtension } = await import("@earendil-works/pi-durable/images/fit");
		registry.install(createFitImagesExtension(images));
	}
	registry.install(buildProjectContext()); // injects workspace AGENTS.md when present
	// 保管库保护（issue #176）：会话 cwd 是 Obsidian 保管库时，write / edit / bash 不得改动 .obsidian/。默认开，PI_DURABLE_VAULT_GUARD=0 关。
	if (!/^(0|false|off)$/i.test(String(process.env.PI_DURABLE_VAULT_GUARD ?? ""))) registry.install(buildVaultGuard());
	registry.install(buildGuard({ approvalsFile: APPROVALS_FILE, timingLog: TIMING_LOG, judge: JUDGE, mode: cfgOr("PI_DURABLE_GUARD", "guard", "mode") ?? "block", bashTimeout: BASH_TIMEOUT, approvalTimeoutMs: APPROVAL_TIMEOUT_MS }));
	if (SCREEN) {
		const hostScreen = buildScreen({
			judge: JUDGE, mode: SCREEN_MODE,
			onFlag: (rec) => {
				SCREEN_RING.unshift(rec);
				if (SCREEN_RING.length > 50) SCREEN_RING.pop();
				SCREEN_SINK.broadcast?.("screen", rec);
			},
		});
		if (hostScreen) registry.install(hostScreen); // heuristic provider 下 buildScreen 返回 null
	}
	// pi-durable 1.2.0 codemode（默认关，动态 import：quickjs wasm 只在启用时加载）：
	// 模型写的 JS 脚本在 QuickJS 沙箱里调本会话工具（nested calls），脚本崩溃后确定性回放。
	// 默认跟随 pi：settings.json 的 defaultTools 含 codemode（或 +codemode）即启用——本机 pi CLI 开了，host 就不该落后
	if (featureOn("PI_DURABLE_CODEMODE", "codemode", piToolEnabled(MODEL_LAYER.defaultTools, "codemode") ?? false)) {
		try {
			const { createCodemodeExtension } = await import("@earendil-works/pi-durable/codemode");
			const { CodemodeSandbox } = await import("@earendil-works/pi-codemode");
			registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox() }));
			console.error("[features] codemode 工具已启用（QuickJS 沙箱；脚本可调 tools.*，跨重启回放）");
		} catch (e) {
			console.error("[features] codemode 启用失败（不阻塞启动）：", e?.message ?? e);
		}
	}
	// 演练开关（PI_DURABLE_FAULT=hook）：装一个 afterTool 必抛错的扩展。上游对通用钩子链里抛错的钩子只上报
	// extension_error、调用结果照常写入（注意 beforeTool 不同：它抛错 = 拦截该调用，闸门因此是失败即关闭的），
	// 所以这个演练扩展唯一的副作用就是每次工具调用产生一条系统事件——用来随时演练
	// onReport → /api/reports → SSE → UI 面板/提示 这条链路是否通（默认关闭）。
	if (process.env.PI_DURABLE_FAULT === "hook") {
		registry.install(defineExtension({
			name: "host-fault-drill",
			hooks: [hook(ToolTask, { afterTool: async () => { throw new Error("演练：host-fault-drill 故意抛错（PI_DURABLE_FAULT=hook）"); } })],
		}));
		console.error("[features] 已装入演练扩展 host-fault-drill（PI_DURABLE_FAULT=hook）：每次工具调用产生一条 extension_error 系统事件");
	}
	registry.install(SubagentExtension); // provides the `subagent` tool
	return registry;
}

async function openHarness({ takeover = false } = {}) {
	mkdirSync(DATA_DIR, { recursive: true });
	mkdirSync(WORKSPACE, { recursive: true });
	await acquireLock(LOCK_FILE, { waitMs: takeover ? 60_000 : 0 });
	const storage = await openNodeSqliteStorage(DATA_FILE);
	const harness = await Harness.open(
		storage,
		{
			models: MODEL_LAYER.models,
			registry: await buildRegistry(),
			onReport: REPORTS.onReport,
			env: (target) =>
				new NodeExecutionEnv({
					cwd: target.cwd ?? WORKSPACE,
					// Tool children carry the host's identity: `restart` refuses to run
					// inside the daemon it would kill (interrupted calls get replayed,
					// and a replayed restart re-kills the successor — issue #25), and
					// `ask` refuses to wait on the conversation it is blocking (#28).
					shellEnv: {
						PI_DURABLE_HOSTED_BY: String(process.pid),
						PI_DURABLE_CONV: String(target.conversationId),
						PI_DURABLE_DATA_DIR: DATA_DIR,
					},
				}),
			settings: {
				stream: { timeoutMs: 120_000 },
				retry: { maxRetries: 3 },
				// Automatic compaction: a background summary starts well before the
				// ceiling; generation only blocks when the next request would not fit.
				// env 覆盖（测试/小窗口部署用，不设即默认）：PI_DURABLE_COMPACT_{RESERVE,KEEP_RECENT,BACKGROUND}。仅 env，不进 host.json（非运行时配置）。
				compaction: {
					enabled: true,
					reserveTokens: Number(process.env.PI_DURABLE_COMPACT_RESERVE ?? 16384),
					keepRecentTokens: Number(process.env.PI_DURABLE_COMPACT_KEEP_RECENT ?? 20000),
					backgroundTokens: Number(process.env.PI_DURABLE_COMPACT_BACKGROUND ?? 32768),
				},
				progress: { partialIntervalMs: 100, outputIntervalMs: 100 },
				toolExecution: "parallel",
				contextRetentionMs: 600_000,
			},
		},
		BACKGROUND_CONTEXT,
	);
	harness.resume(); // continue runs a previous process left unfinished
	return harness;
}

async function getRoot(harness) {
	const root = await harness.root(BACKGROUND_CONTEXT, { agent: DEFAULT_AGENT });
	await healAgentModel(root, "root 会话");
	return root;
}

/**
 * 会话里持久化的 agent 模型若在当前模型层解析不到（provider 被移除/改名、模型下线），
 * 回落为本机默认模型。pi-durable 对已存在的会话不会重放 DEFAULT_AGENT，重启后旧配置
 * 会原样生效，run 会以 no_model 失败（表现为“连不上”），所以打开会话时显式校正。
 */
async function healAgentModel(conv, label) {
	const { model } = await conv.agent(BACKGROUND_CONTEXT);
	if (model && MODEL_LAYER.models.getModel(model.provider, model.modelId)) return;
	const from = model ? `${model.provider}/${model.modelId}` : "（未配置）";
	await conv.configure({ model: MODEL }, BACKGROUND_CONTEXT);
	console.error(`[model] ${label} 的模型 ${from} 已不在当前模型层，回落 ${MODEL.provider}/${MODEL.modelId}（${MODEL_LAYER.source}）`);
}

/** Resolve a session name (default = root conversation) to a Conversation. */
async function conversationFor(harness, root, name) {
	if (name === DEFAULT_SESSION) return root;
	const id = sessionConversationId(readSessions(sessionsFile(DATA_DIR)), name);
	const conv = await harness.conversation(id, BACKGROUND_CONTEXT);
	if (!conv) throw new Error(`会话 ${name} 指向的 conversation ${id} 不存在`);
	await healAgentModel(conv, `会话 ${name}`);
	return conv;
}

function sessionFlag(args) {
	const index = args.indexOf("--session");
	if (index === -1) return { session: undefined, rest: args };
	const value = args[index + 1];
	if (!value) throw new Error("--session 需要一个会话名（node host.js sessions 查看）");
	assertSessionName(value);
	return { session: value, rest: args.filter((_, i) => i !== index && i !== index + 1) };
}

/** Split args of the shape `ask <prompt> [--fresh] [--session s]`. */
function askArgs(args) {
	const { session, rest } = sessionFlag(args);
	const fresh = rest.includes("--fresh");
	const prompt = rest.filter((a) => a !== "--fresh").join(" ");
	return { session, fresh, prompt };
}

// ---------------------------------------------------------------------------
// daemon forwarding
// ---------------------------------------------------------------------------

/** The running daemon to forward to, or undefined. Exits with a hint on serve. */
function requireDaemonOrThrow(command) {
	const daemon = detectDaemon(DATA_DIR);
	if (daemon) console.error(`[forward] daemon pid ${daemon.pid} 正在运行，${command} 转发到 ${daemon.baseUrl}`);
	return daemon;
}

/**
 * Refuse `ask` from inside the daemon's tool environment when its target could
 * never settle: a followUp queues and waits for the conversation to settle, but
 * that conversation is blocked on this very tool call — a circular wait (#28).
 * Allowed: an explicit --session whose conversation is neither this tool's own
 * nor the daemon's current session (a true bystander).
 */
function hostedAskGuard(session) {
	const hostedBy = process.env.PI_DURABLE_HOSTED_BY;
	if (!hostedBy) return undefined;
	const refusal = (name, why) =>
		`[ask] 拒绝：本命令正运行在 daemon（pid ${hostedBy}）的工具环境内，目标会话 ${name} ${why}。` +
		`ask 会作为 followUp 排队并等待该会话 settle，而该会话正被本工具调用占用 → 环等死锁（issue #28）。` +
		`请改用 --session <其它会话>，或由人通过 Web UI / 外部终端提交。`;
	const myConv = process.env.PI_DURABLE_CONV;
	if (!myConv) return refusal("（未知）", "无法判定（旧版 daemon 未注入会话标记，保守拒绝）");
	const store = readSessions(sessionsFile(DATA_DIR));
	const currentConv = String(store.sessions[store.current]?.conversationId ?? "");
	const targetName = session ?? store.current;
	const targetConv = String(store.sessions[targetName]?.conversationId ?? "");
	if (!session) return refusal(targetName, "是隐式目标（当前会话）");
	if (targetConv === myConv) return refusal(targetName, "就是本工具调用所在的会话");
	if (targetConv === currentConv) return refusal(targetName, "是 daemon 当前会话（可能是本任务的祖先）");
	return undefined;
}

async function forwardAsk(args) {
	const { session, fresh, prompt } = askArgs(args);
	if (!prompt) {
		console.error("usage: node host.js ask <prompt> [--fresh] [--session s]");
		process.exitCode = 2;
		return;
	}
	const guard = hostedAskGuard(session);
	if (guard) {
		console.error(guard);
		process.exitCode = 1;
		return;
	}
	const daemon = requireDaemonOrThrow("ask");
	// Idempotent by content: a retried ask (same prompt, no --fresh) rejoins the
	// original submission instead of asking the model twice.
	const requestId = fresh ? undefined : `ask:${createHash("sha256").update(prompt).digest("hex").slice(0, 24)}`;
	const { id } = await daemonApi(daemon, "POST", "/api/ask", { content: prompt, ...(session ? { session } : {}), ...(requestId ? { requestId } : {}) });
	console.error(`[submitted ${id} · waiting]`);
	for (;;) {
		await new Promise((r) => setTimeout(r, 1000));
		const { submission } = await daemonApi(daemon, "GET", `/api/submission?id=${encodeURIComponent(id)}`);
		if (submission.status === "queued" || submission.status === "placed") continue;
		if (submission.status === "done" && submission.answer) {
			const entry = await daemonApi(daemon, "GET", `/api/entry?id=${encodeURIComponent(submission.answer)}`);
			console.log(entry.text || "(no text)");
		} else {
			console.error(`unanswered: ${submission.reason ?? submission.status}`);
			process.exitCode = 1;
		}
		return;
	}
}

// ---------------------------------------------------------------------------
// local commands (no daemon running)
// ---------------------------------------------------------------------------

async function cmdAsk(args) {
	const { session, fresh, prompt } = askArgs(args);
	if (!prompt) {
		console.error("usage: node host.js ask <prompt> [--fresh] [--session s]");
		process.exitCode = 2;
		return;
	}
	const guard = hostedAskGuard(session);
	if (guard) {
		console.error(guard);
		process.exitCode = 1;
		return;
	}
	const requestId = fresh ? undefined : `ask:${createHash("sha256").update(prompt).digest("hex").slice(0, 24)}`;
	const context = BACKGROUND_CONTEXT;
	const harness = await openHarness();
	try {
		const root = await getRoot(harness);
		const conv = await conversationFor(harness, root, session ?? DEFAULT_SESSION);
		const submission = await conv.submit(
			requestId ? { type: "input", content: prompt, requestId } : { type: "input", content: prompt },
			context,
		);
		const prior = await submission.status(context);
		const reused = Boolean(requestId) && prior.status !== "queued";
		console.error(
			`[submitted ${submission.id}${reused ? " · 已存在的提交，直接复用（--fresh 可强制新提交）" : " · waiting for the run to settle"}]`,
		);
		const stopWake = watchLocalApprovals(harness); // 本地直连没有 daemon 代投审批信号：这里代投
		let settled;
		try {
			settled = await submission.wait(context);
		} finally {
			stopWake();
		}
		if (settled.status === "done" && settled.type === "input") {
			const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
			console.log(textOf(entry?.model?.[0]));
		} else {
			console.error(`unanswered: ${settled.status === "unanswered" ? settled.reason : settled.status}`);
			process.exitCode = 1;
		}
	} finally {
		await harness.close(context);
	}
}

/**
 * 本地直连模式（没有 daemon，`ask` 前台等待）下的审批唤醒：危险命令的调用挂起等待信号，而信号只能由持有
 * Harness 的进程投递——也就是这个 `ask` 进程。每 2s 扫一次待批清单，发现命令已进批准清单
 * （用户在另一个终端跑了 `node host.js approve -- <cmd>`）即投递「同意」；调用已不在的条目顺手清掉。
 * daemon 模式不需要：/api/approve 自己投递。
 */
function watchLocalApprovals(harness) {
	const pending = pendingFileOf(APPROVALS_FILE);
	const timer = setInterval(() => {
		let items = [];
		try { items = readPending(pending); } catch { return; }
		for (const item of items) {
			if (item.taskId === undefined || !item.key) continue;
			if (!isApproved(APPROVALS_FILE, item.command)) continue;
			harness.signal(item.taskId, ApprovalDecision, item.key, { allow: true, by: "cli" }, BACKGROUND_CONTEXT).then(
				(woke) => {
					if (woke === "delivered") console.error(`[guard] ${item.command.slice(0, 80)} 已批准，唤醒等待中的调用`);
					clearPending(pending, item.command); // 条目由批准方清（闸门在清单命中时直接放行，不会走到自己的清理分支）
				},
				() => {},
			);
		}
	}, 2000);
	return () => clearInterval(timer);
}

async function cmdContext(args) {
	const { session, rest } = sessionFlag(args);
	const entryId = Number.parseInt(rest[0] ?? "", 10);
	if (!Number.isFinite(entryId)) throw new Error("用法：node host.js context <entryId> [--session s]（entryId 见 history）");
	const daemon = requireDaemonOrThrow("context");
	if (daemon) {
		const data = await daemonApi(daemon, "GET", `/api/context?entryId=${entryId}${session ? `&session=${encodeURIComponent(session)}` : ""}`);
		console.log(`context @ entry ${data.entryId}（conversation ${data.conversationId}）：${data.messages.length} 条消息，覆盖 ${data.entries.length} 个条目`);
		for (const m of data.messages) {
			const head = m.preview.map((b) => {
				if (b.type === "text") return b.text.slice(0, 120).replace(/\s+/g, " ");
				if (b.type === "thinking") return `⟪thinking ${b.text.length}B⟫`;
				if (b.type === "toolCall") return `⚙${b.name}(${b.argsLength}B)`;
				if (b.type === "toolResult") return `⏎${b.isError ? "err" : "ok"} ${b.length}B`;
				return b.type;
			}).join(" | ");
			console.log(`  [${m.role}] ${head}`);
		}
		return;
	}
	// 非 daemon 路径不单独实现——直接提示走 daemon 或 UI
	throw new Error("context 调试视图需要 daemon（node host.js serve）；UI 的 ⚿ 按钮亦可");
}

async function cmdHistory(args) {
	const { session, rest } = sessionFlag(args);
	const limit = Number.parseInt(rest[0] ?? "50", 10) || 50;
	const daemon = requireDaemonOrThrow("history");
	if (daemon) {
		const data = await daemonApi(daemon, "GET", `/api/history?limit=${limit}${session ? `&session=${encodeURIComponent(session)}` : ""}`);
		printHistory(data.items);
		return;
	}
	const context = BACKGROUND_CONTEXT;
	const harness = await openHarness();
	try {
		const root = await getRoot(harness);
		const conv = await conversationFor(harness, root, session ?? DEFAULT_SESSION);
		const transcript = await conv.entries({}, limit, undefined, context);
		const items = [...transcript.items].reverse().map((entry) => {
			if (ToolResultEntry.is(entry)) {
				const result = entry.model?.[0];
				return { kind: entry.kind, toolName: result?.toolName ?? "", text: textOf(result) };
			}
			const message = entry.model?.[0] ?? entry.data;
			return { kind: entry.kind, text: textOf(message) || JSON.stringify(entry.data ?? "") };
		});
		printHistory(items);
	} finally {
		await harness.close(context);
	}
}

async function cmdStatus(args) {
	const { session } = sessionFlag(args);
	const daemon = requireDaemonOrThrow("status");
	if (daemon) {
		printStatus(await daemonApi(daemon, "GET", "/api/status"));
		return;
	}
	const context = BACKGROUND_CONTEXT;
	const harness = await openHarness();
	try {
		const root = await getRoot(harness);
		const conv = await conversationFor(harness, root, session ?? DEFAULT_SESSION);
		printStatus(await collectStatus({ harness, conv, modelSource: MODEL_LAYER.source, context, reports: REPORTS }));
	} finally {
		await harness.close(context);
	}
}

async function cmdTasks() {
	const daemon = requireDaemonOrThrow("tasks");
	if (daemon) {
		const { graph } = await daemonApi(daemon, "GET", "/api/tasks");
		printTaskGraph(graph);
		return;
	}
	const context = BACKGROUND_CONTEXT;
	const harness = await openHarness();
	try {
		// pi-durable 1.5：Harness.taskGraph() 已移除，改经 watchTaskGraph 挂-读-停（lib/format.js）
		printTaskGraph(await readTaskGraph(harness, context));
	} finally {
		await harness.close(context);
	}
}

function printTaskGraph(graph) {
	const nodes = Object.values(graph?.tasks ?? {});
	if (nodes.length === 0) {
		console.log("(no live tasks)");
		return;
	}
	for (const node of nodes) {
		const st = node.state ?? {};
		const state = st.status === "waiting" ? `waiting on ${(st.on ?? []).join(", ")} (${st.policy ?? "allSettled"})` : `${st.status ?? "unknown"}${st.phase ? ` · ${st.phase}` : ""}`;
		console.log(`#${node.id} ${node.kind} ${state}${node.background ? " [background]" : ""}${node.abortRequested ? " [abort requested]" : ""}`);
		console.log(`   owner: ${node.owner ? `task #${node.owner}` : `conversation ${node.conversationId}`}${node.conversations.length ? ` · owns conversations: ${node.conversations.join(", ")}` : ""}`);
	}
}

async function cmdWait(timeoutMs = 600000) {
	const daemon = requireDaemonOrThrow("wait");
	if (daemon) {
		// The daemon already resumed every unfinished run when it opened the storage.
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const status = await daemonApi(daemon, "GET", "/api/status");
			if (!status.busy) {
				console.log("(no run in progress)");
				return;
			}
			if (Date.now() > deadline) {
				console.error(`[仍在运行（run task ${status.run?.taskId}），超时退出]`);
				process.exitCode = 1;
				return;
			}
			await new Promise((r) => setTimeout(r, 2000));
		}
	}
	const context = BACKGROUND_CONTEXT;
	const harness = await openHarness();
	try {
		const root = await getRoot(harness);
		const store = readSessions(sessionsFile(DATA_DIR));
		const inputs = [];
		for (const [name, entry] of Object.entries(store.sessions)) {
			const conv = name === DEFAULT_SESSION ? root : await harness.conversation(entry.conversationId, context);
			if (!conv) continue;
			// pi-durable 1.5：viewState() 已移除；这里只要 docs，最小窗口的 readView 即可
			const view = await readView(conv, context);
			for (const id of view.docs?.["pi.live"]?.run?.inputs ?? []) inputs.push({ name, id: String(id) });
		}
		if (inputs.length === 0) {
			console.log("(no run in progress)");
			return;
		}
		console.error(`[run in progress; input(s): ${inputs.map((i) => `${i.name}:${i.id}`).join(", ")}; waiting up to ${Math.round(timeoutMs / 1000)}s]`);
		const results = await Promise.all(
			inputs.map(async ({ name, id }) => {
				const sub = await harness.submission(id, context);
				if (!sub) return `submission ${name}:${id}: not found`;
				const settled = await sub.wait(context);
				return `submission ${name}:${id}: ${settled.status}${settled.status === "unanswered" && settled.reason ? ` (${settled.reason})` : ""}`;
			}),
		);
		for (const line of results) console.log(line);
	} finally {
		await harness.close(context);
	}
}

async function cmdConfig() {
	const daemon = requireDaemonOrThrow("config");
	if (daemon) {
		await daemonApi(daemon, "POST", "/api/config", { cwd: WORKSPACE, model: MODEL });
	}
	const context = BACKGROUND_CONTEXT;
	const harness = daemon ? undefined : await openHarness();
	if (harness) {
		try {
			const root = await getRoot(harness);
			await root.configure({ cwd: WORKSPACE, model: MODEL }, context);
		} finally {
			await harness.close(context);
		}
	}
	console.log("cwd:", WORKSPACE);
	console.log("model:", `${MODEL.provider}/${MODEL.modelId}`);
	console.log("model source:", MODEL_LAYER.source);
}

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

async function cmdSessions(args) {
	const sub = args[0];
	const name = args[1];
	const daemon = requireDaemonOrThrow("sessions");
	const context = BACKGROUND_CONTEXT;
	try {
		if (!sub) {
			const payload = daemon
				? await daemonApi(daemon, "GET", "/api/sessions")
				: (() => {
					const store = readSessions(sessionsFile(DATA_DIR));
					return {
						current: store.current,
						sessions: Object.entries(store.sessions).map(([n, e]) => ({ name: n, conversationId: e.conversationId, createdAt: e.createdAt, note: e.note ?? "" })),
					};
				})();
			for (const s of payload.sessions) {
				console.log(`${s.name === payload.current ? "*" : " "} ${s.name.padEnd(20)} conv ${s.conversationId}${s.note ? ` · ${s.note}` : ""}`);
			}
			console.log(`(当前: ${payload.current}；node host.js sessions new|switch|delete <name> 管理)`);
			return;
		}
		if (daemon) {
			await daemonApi(daemon, "POST", "/api/sessions", { action: sub, name });
			console.log("ok");
			return;
		}
		assertSessionName(name);
		const file = sessionsFile(DATA_DIR);
		const store = readSessions(file);
		if (sub === "new") {
			if (store.sessions[name]) throw new Error(`会话已存在：${name}`);
			const harness = await openHarness();
			try {
				const created = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: DEFAULT_AGENT }, context);
				store.sessions[name] = { conversationId: created.id, createdAt: new Date().toISOString() };
				store.current = name;
				writeSessions(file, store);
				console.log(`created ${name} → conversation ${created.id}（已设为当前）`);
			} finally {
				await harness.close(context);
			}
			return;
		}
		if (sub === "switch") {
			if (!store.sessions[name]) throw new Error(`会话不存在：${name}`);
			store.current = name;
			writeSessions(file, store);
			console.log(`current → ${name}`);
			return;
		}
		if (sub === "delete") {
			if (name === DEFAULT_SESSION) throw new Error("default 会话不可删除");
			if (!store.sessions[name]) throw new Error(`会话不存在：${name}`);
			delete store.sessions[name];
			if (store.current === name) store.current = DEFAULT_SESSION;
			writeSessions(file, store);
			console.log(`deleted ${name}（conversation 数据保留在存储中）`);
			return;
		}
		throw new Error("用法：node host.js sessions [new|switch|delete] <name>");
	} catch (err) {
		console.error(err.message);
		process.exitCode = 1;
	}
}

// ---------------------------------------------------------------------------
// approvals / backup / timing / restart
// ---------------------------------------------------------------------------

async function cmdApprove(args) {
	const daemon = requireDaemonOrThrow("approve");
	if (daemon) {
		if (args[0] === "--list") {
			const { approved, pending } = await daemonApi(daemon, "GET", "/api/approvals");
			printApprovals(approved, pending);
			return;
		}
		if (args[0] === "--revoke") {
			const index = Number.parseInt(args[1], 10);
			const { revoked } = await daemonApi(daemon, "POST", "/api/approve/revoke", { index });
			console.log("revoked:", revoked);
			return;
		}
		const command = args.join(" ").trim();
		if (!command) throw new Error("usage: node host.js approve -- <command>");
		const r = await daemonApi(daemon, "POST", "/api/approve", { command });
		console.log("approved:", command, r.woke === "delivered" ? "（已唤醒等待中的调用，agent 自动继续执行）" : "");
		return;
	}
	if (args[0] === "--list") {
		printApprovals(readApprovals(APPROVALS_FILE), readPending(pendingFileOf(APPROVALS_FILE)));
		return;
	}
	if (args[0] === "--revoke") {
		const index = Number.parseInt(args[1], 10);
		const removed = revokeApprovalAt(APPROVALS_FILE, index);
		if (!removed) {
			console.error(`usage: node host.js approve --revoke <1-${Math.max(readApprovals(APPROVALS_FILE).length, 1)}>`);
			process.exitCode = 2;
			return;
		}
		console.log("revoked:", removed.command);
		return;
	}
	const command = args.join(" ").trim();
	if (!command) {
		console.error("usage: node host.js approve -- <command> | node host.js approve --list | node host.js approve --revoke <n>");
		process.exitCode = 2;
		return;
	}
	const entry = findPending(pendingFileOf(APPROVALS_FILE), command);
	approveCommand(APPROVALS_FILE, command);
	// 有挂起调用的条目留给前台 ask 进程（watchLocalApprovals）唤醒后清；其余没人清，这里清
	if (entry && entry.taskId === undefined) clearPending(pendingFileOf(APPROVALS_FILE), command);
	console.log("approved:", command, entry?.taskId !== undefined ? "（等待中的调用会在 2s 内被唤醒；需有前台 ask 在跑）" : "");
}

function printApprovals(approved, pending) {
	if (approved.length === 0 && pending.length === 0) {
		console.log("(approval allowlist is empty)");
		return;
	}
	if (approved.length) {
		console.log("已批准（guard 放行）：");
		for (const [index, item] of approved.entries()) console.log(`${index + 1}. ${item.command}${item.addedAt ? `  (added ${item.addedAt})` : ""}`);
	}
	if (pending.length) {
		console.log("待批（guard 已拦截，等待用户决定）：");
		pending.forEach((item) => console.log(`  ! ${item.command}  (${item.why ?? "?"} · ${item.blockedAt ?? ""})`));
	}
}

async function cmdBackup(file) {
	const daemon = requireDaemonOrThrow("backup");
	if (daemon) {
		const { file: out } = await daemonApi(daemon, "POST", "/api/backup", file ? { file } : {});
		console.log("backup:", out);
		return;
	}
	// No daemon → no other process touches the file; VACUUM INTO takes a
	// consistent snapshot on its own connection.
	console.log("backup:", await backupStorageFile(DATA_FILE, file));
}

async function cmdDataset() {
	// 真实分布标注集（issue #128 Phase 1）：transcript 真实结果 → guard 标签 → data/jevlike/real-guard.jsonl
	const { file, written, stats, judgeLogAnswers } = buildDataset({ dataDir: DATA_DIR });
	console.log(`扫描 ${stats.entries} 条目 / ${stats.bashCalls} 条 bash 调用：`);
	console.log(`  拦截（destructive=1）: ${stats.blocked}`);
	console.log(`  只读成功（safe=0）:   ${stats.readonlyOk}`);
	console.log(`  无标签跳过: ${stats.skipped} · 重复去重: ${stats.dup}`);
	console.log(`judge-log 应答量级（参考，非标签）: ${judgeLogAnswers}`);
	console.log(`写出 ${written} 条 → ${file}`);
	if (stats.blocked === 0) console.log("（无拦截样本：guard 还没在真实会话里拦过东西，或拦截在轮转前的会话里）");
}

async function cmdTiming(limit = 10) {
	if (!existsSync(TIMING_LOG)) {
		console.log(`(no ${TIMING_LOG} — tool timing appears after serve runs tools)`);
		return;
	}
	const lines = readFileSync(TIMING_LOG, "utf8").trim().split("\n").filter(Boolean);
	const byTool = new Map();
	for (const line of lines) {
		const [date, tool, ms] = line.split("\t");
		const value = Number.parseInt(ms, 10);
		if (!tool || !Number.isInteger(value)) continue;
		if (!byTool.has(tool)) byTool.set(tool, []);
		byTool.get(tool).push(value);
	}
	if (byTool.size === 0) {
		console.log("(timing log is empty)");
		return;
	}
	console.log(`工具耗时汇总（${lines.length} 次调用，取自 ${TIMING_LOG}）：`);
	const p = (arr, q) => arr[Math.min(arr.length - 1, Math.floor((arr.length - 1) * q))];
	for (const [tool, times] of [...byTool.entries()].sort((a, b) => b[1].length - a[1].length)) {
		const sorted = [...times].sort((a, b) => a - b);
		const total = sorted.reduce((a, b) => a + b, 0);
		console.log(
			`  ${tool.padEnd(8)} n=${String(sorted.length).padStart(4)}  avg=${Math.round(total / sorted.length)}ms  p50=${p(sorted, 0.5)}ms  p95=${p(sorted, 0.95)}ms  max=${sorted[sorted.length - 1]}ms`,
		);
	}
	console.log(`最近 ${Math.min(limit, lines.length)} 条：`);
	for (const line of lines.slice(-limit)) console.log(`  ${line}`);
}

async function cmdRestart() {
	// Refuse inside the daemon's own tool environment: killing the daemon
	// interrupts this call, pi-durable replays it at the next boundary, and the
	// replayed restart kills the successor too (a restart loop — issue #25).
	const hostedBy = process.env.PI_DURABLE_HOSTED_BY;
	if (hostedBy) {
		console.error(
			`[restart] 拒绝：本命令正运行在 daemon（pid ${hostedBy}）的工具环境内。` +
				`工具调用被打断后会被 pi-durable 重放，重放的 restart 会再次杀死 daemon，形成重启循环。` +
				`请改用 Web UI 的「重启」按钮，或在 daemon 之外的终端运行：node host.js restart`,
		);
		process.exitCode = 1;
		return;
	}
	const daemon = requireDaemonOrThrow("restart");
	if (!daemon) {
		console.error("restart 需要 daemon 正在运行（node host.js serve）");
		process.exitCode = 1;
		return;
	}
	await daemonApi(daemon, "POST", "/api/restart");
	console.error("[restart] 已请求热重启；等待新 daemon 接管…");
	const deadline = Date.now() + 60_000;
	let lastErr = "";
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 1000));
		try {
			const probe = detectDaemon(DATA_DIR);
			if (probe) {
				const state = await daemonApi(probe, "GET", "/api/state");
				console.error(`[restart] 新 daemon 已就绪（pid ${probe.pid}，会话 ${state.session}，条目 ${(state.view?.entries ?? []).length}）`);
				console.log("ok");
				return;
			}
		} catch (err) {
			lastErr = err?.message ?? String(err);
		}
	}
	console.error(`[restart] 等待超时${lastErr ? `（${lastErr}）` : ""}；检查 ${SERVE_LOG}`);
	process.exitCode = 1;
}

async function cmdServe(args) {
	let port = 7600;
	let host = process.env.PI_DURABLE_HOST ?? "127.0.0.1";
	let takeover = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (/^\d+$/.test(arg)) port = Number.parseInt(arg, 10);
		else if (arg === "--host") host = args[++i] ?? host;
		else if (arg === "--port") port = Number.parseInt(args[++i], 10) || port;
		else if (arg === "--takeover") takeover = true;
	}
	const token = process.env.PI_DURABLE_TOKEN;
	if ((host === "0.0.0.0" || host === "::") && !token) {
		console.error("[serve] 警告：绑定到所有地址且未设置 PI_DURABLE_TOKEN，任何能访问该端口的人都可以驱动本机 agent。");
	}
	// Log hygiene (#27 P2): cap both append-only logs at 1MB per generation.
	rotateLog(SERVE_LOG);
	rotateLog(TIMING_LOG);
	const context = BACKGROUND_CONTEXT;
	const harness = await openHarness({ takeover });
	try {
		const root = await getRoot(harness);
		const view = await readView(root, context); // pi-durable 1.5：viewState() 已移除（见 lib/format.js）
		const inputs = (view.docs?.["pi.live"]?.run?.inputs ?? []).map(String);
		if (inputs.length > 0) console.error(`[serve] 检测到未完成的 run（inputs: ${inputs.join(", ")}），resume() 已接管。`);
		// 具名会话由服务端按需打开，不会走 getRoot/conversationFor；启动时统一校正残留的旧模型配置。
		for (const [name, entry] of Object.entries(readSessions(sessionsFile(DATA_DIR)).sessions)) {
			if (name === DEFAULT_SESSION) continue;
			try {
				const conv = await harness.conversation(entry.conversationId, context);
				if (conv) await healAgentModel(conv, `会话 ${name}`);
			} catch (error) {
				console.error(`[model] 会话 ${name} 校正失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}
		await startServer({
			harness,
			root,
			port,
			host,
			token,
			modelLayer: MODEL_LAYER,
			hostPath: HOST_PATH,
			dataDir: DATA_DIR,
			serveLogFile: SERVE_LOG,
			defaultAgent: DEFAULT_AGENT,
			judge: JUDGE,
			screen: SCREEN,
			reports: REPORTS,
			imageFit: makeFitter(IMAGE_PROCESSOR),
			routingAuto: envOr("PI_DURABLE_JUDGE_ROUTING", "routing") === "auto",
			// jevlike 网关 sidecar（issue #110）：judge.url 指向本地网关时，由 daemon 托管其进程生命周期。
			sidecarUrl: envOr("PI_DURABLE_JUDGE_URL", "url"),
			sidecar: HOST_CONFIG.judge?.sidecar,
			retrain: HOST_CONFIG.judge?.retrain,
		});
	} catch (err) {
		console.error("[serve] 启动失败:", err.message);
		process.exitCode = 1;
		try {
			await harness.close(context);
		} catch {}
	}
}

const [command, ...rest] = process.argv.slice(2);
const commands = {
	ask: () => cmdAsk(rest),
	history: () => cmdHistory(rest),
	context: () => cmdContext(rest),
	wait: () => cmdWait(Number(rest[0] ?? 600) * 1000),
	config: () => cmdConfig(),
	status: () => cmdStatus(rest),
	tasks: () => cmdTasks(),
	sessions: () => cmdSessions(rest),
	approve: () => cmdApprove(rest[0] === "--" ? rest.slice(1) : rest),
	backup: () => cmdBackup(rest.find((a) => !a.startsWith("-"))),
	timing: () => cmdTiming(Number(rest[0] ?? 10) || 10),
	dataset: () => cmdDataset(),
	restart: () => cmdRestart(),
	serve: () => cmdServe(rest),
};
if (!command || !commands[command]) {
	console.error(
		"usage: node host.js ask <prompt> [--fresh] [--session s] | history [n] | wait [s] | status | tasks |\n" +
			"       sessions [new|switch|delete <name>] | approve -- <cmd> | approve --list | approve --revoke <n> |\n" +
			"       context <entryId> [--session s] | backup [file] | timing [n] | restart | serve [port] [--host h] [--takeover] | config",
	);
	process.exitCode = 2;
} else {
	// serve keeps the process (and the lock) alive until a signal; everything else
	// releases the lock when its command finishes. The exit handler is the safety net.
	process.on("exit", () => releaseLock(LOCK_FILE));
	try {
		const daemon = command === "serve" || command === "timing" ? undefined : detectDaemon(DATA_DIR);
		if (daemon && command === "serve") {
			throw new Error(`daemon 已在运行（pid ${daemon.pid}，${daemon.baseUrl}）。要用新代码先 node host.js restart。`);
		}
		if (daemon && command === "ask") await forwardAsk(rest);
		else await commands[command]();
		if (command !== "serve") releaseLock(LOCK_FILE);
	} catch (err) {
		console.error(`[host] ${command} 失败:`, err.message ?? err);
		process.exitCode = 1;
	}
}
