#!/usr/bin/env node
// 插件与 Web UI 并行隔离的端到端冒烟（issue #185；零 npm 依赖）：对着一个 daemon 建一个探针会话，开两条 SSE
// （一条不带 session = Web UI；一条 ?session=X = Obsidian 插件），在 X 里真跑几轮 run，断言：
//   ① 帧只出现在对应的流上、体检记录归属 X 且只送到插件的流、daemon 的当前会话全程不变；
//   ② Web UI 切到 X：旁路流并入主流、连接不断、体检不重复；切回去：插件客户端迁回旁路流；
//   ③ 按会话参数的 state / config / abort / compact / reset 生效且不改当前会话；
//   ④ 插件断开后旁路流延时回收（默认跑；--no-reclaim 跳过这 30s）。
//
//   node scripts/isolation-smoke.mjs                       # 默认 http://127.0.0.1:7699（开发 daemon）
//   node scripts/isolation-smoke.mjs --base http://127.0.0.1:7600 --session iso-x --no-reclaim
//
// 会真的调用模型（探针会话里三轮短 run）、新建 / 删除探针会话、临时切换当前会话（结束后切回原会话）——
// 所以默认指向开发 daemon；要对着线上跑请显式 --base，并确认 Web UI 没人在看（它会被切两次会话）。
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";

const args = process.argv.slice(2);
const opt = (name, def) => {
	const i = args.indexOf(name);
	return i === -1 ? def : args[i + 1];
};
const BASE = opt("--base", "http://127.0.0.1:7699").replace(/\/$/, "");
const X = opt("--session", "iso-smoke");
const SCRATCH = opt("--scratch", `${tmpdir()}/pdh-iso-smoke`);
const RECLAIM = !args.includes("--no-reclaim");

let failed = 0;
const ok = (cond, msg) => {
	console.log(`  ${cond ? "✓" : "✗"} ${msg}`);
	if (!cond) failed++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) {
	const res = await fetch(BASE + path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
	const text = await res.text();
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		data = text;
	}
	return { status: res.status, data };
}
/** 最小 SSE 客户端：fetch 流式读，按空行切帧 */
async function sse(path) {
	const ctl = new AbortController();
	const res = await fetch(BASE + path, { headers: { accept: "text/event-stream" }, signal: ctl.signal });
	if (!res.ok) return { status: res.status, frames: [], abortCtl: ctl };
	const reader = res.body.getReader();
	const dec = new TextDecoder();
	const client = { status: res.status, frames: [], closed: false, buf: "", abortCtl: ctl };
	(async () => {
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				client.buf += dec.decode(value, { stream: true });
				let i;
				while ((i = client.buf.indexOf("\n\n")) >= 0) {
					const raw = client.buf.slice(0, i);
					client.buf = client.buf.slice(i + 2);
					const ev = {};
					for (const line of raw.split("\n")) {
						if (line.startsWith("event: ")) ev.event = line.slice(7);
						else if (line.startsWith("data: ")) ev.data = JSON.parse(line.slice(6));
					}
					if (ev.event) client.frames.push({ event: ev.event, data: ev.data, at: Date.now() });
				}
			}
		} catch {}
		client.closed = true;
	})();
	return client;
}
async function waitFor(pred, ms, label) {
	const t0 = Date.now();
	while (Date.now() - t0 < ms) {
		const v = pred();
		if (v) return v;
		await sleep(150);
	}
	throw new Error(`超时：${label}`);
}
const current = async () => (await api("/api/sessions")).data.current;
const since = (c, i0) => c.frames.slice(i0);
const entriesWith = (c, i0, text) => since(c, i0).filter((f) => f.event === "entries" && (f.data.entries ?? []).some((e) => JSON.stringify(e.model ?? e).includes(text)));
const judgeFor = (c, i0, runFirstId) => since(c, i0).filter((f) => f.event === "judge" && f.data.type === "checkup" && String(f.data.runFirstId) === String(runFirstId));
const userEntryId = (c, i0, text) => entriesWith(c, i0, text).flatMap((f) => f.data.entries).find((e) => e.kind === "pi.user").id;
async function runInX(label) {
	const marker = `iso-marker-${label}-${Date.now()}`;
	const r = await api("/api/ask", { session: X, content: `不要调用任何工具，只回复一行：${marker}`, wait: true });
	if (r.status !== 200) throw new Error(`ask ${label}: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
	return marker;
}
const streams = async () => (await api("/api/status")).data.streams;

console.log(`== 插件与 Web UI 并行隔离冒烟 · ${BASE} · 探针会话 ${X} ==`);
mkdirSync(SCRATCH, { recursive: true });
console.log("== 0. 准备 ==");
const Y = await current();
if (Y === X) {
	console.error(`✗ 探针会话 ${X} 不能是当前会话`);
	process.exit(1);
}
ok(true, `当前会话 ${Y}`);
await api("/api/sessions", { action: "delete", name: X });
let r = await api("/api/sessions", { action: "new", name: X, switch: false });
ok(r.status === 200 && (await current()) === Y, `新建探针会话（switch:false）后当前会话仍是 ${Y}`);
r = await api("/api/config", { session: X, cwd: SCRATCH });
ok(r.status === 200 && (await current()) === Y, `POST /api/config { session } 改 ${X} 的 cwd，当前会话不变`);
r = await api("/api/events?session=no-such-session");
ok(r.status === 404, `GET /api/events?session=<不存在> → ${r.status}`);

let A = null;
let B = null;
try {
	console.log("== 1. 隔离：Web UI 停在 Y，插件订阅 X ==");
	A = await sse("/api/events");
	B = await sse(`/api/events?session=${X}`);
	await waitFor(() => A.frames.some((f) => f.event === "view") && B.frames.some((f) => f.event === "view"), 10_000, "握手");
	const aS = A.frames.find((f) => f.event === "session").data;
	const bS = B.frames.find((f) => f.event === "session").data;
	const bV = B.frames.find((f) => f.event === "view").data;
	const xId = (await api(`/api/state?session=${X}&light=1`)).data;
	ok(aS.current === Y && aS.session === undefined, "Web UI 握手：跟随当前会话，不带 session 字段");
	ok(bS.current === Y && bS.session === X, `插件握手：session=${bS.session}，daemon 当前会话仍是 ${bS.current}`);
	ok(xId.session === X && bV.conversation?.id === xId.conversationId, `插件首帧视图就是 ${X} 的会话`);
	let st = await streams();
	ok(st?.side?.[X] === 1 && st.clients === 1, `/api/status streams：${JSON.stringify(st)}`);

	let a0 = A.frames.length;
	let b0 = B.frames.length;
	const m1 = await runInX("one");
	await waitFor(() => entriesWith(B, b0, m1).length > 0, 10_000, "插件收到 X 的 entries");
	const runFirst1 = userEntryId(B, b0, m1);
	const j1 = await waitFor(() => judgeFor(B, b0, runFirst1)[0], 30_000, "X 的体检帧到达插件");
	await sleep(800);
	ok(entriesWith(A, a0, m1).length === 0, "Web UI 的流上没有 X 这次 run 的任何 entries 帧");
	ok(j1.data.session === X && judgeFor(B, b0, runFirst1).length === 1, `体检记录归属 ${X}，插件流上恰好 1 条`);
	ok(since(A, a0).filter((f) => f.event === "judge").length === 0, "Web UI 的流上没有 judge 帧");
	ok(since(B, b0).some((f) => f.event === "live"), "插件流上有 live 帧");
	ok((await current()) === Y, `daemon 当前会话仍是 ${Y}`);
	r = await api(`/api/judge/checkups?session=${Y}`);
	ok(!r.data.items.some((c) => c.session === X), `/api/judge/checkups?session=${Y} 里没有 ${X} 的记录`);
	const xs = (await api(`/api/state?session=${X}&light=1`)).data;
	ok(xs.session === X && xs.entryCount >= 3, `GET /api/state?session=${X}&light=1：entries=${xs.entryCount}（完整活跃段）`);
	ok((await api("/api/state?light=1")).data.session === Y, `GET /api/state 仍是 ${Y}`);

	console.log("== 2. Web UI 切到 X：旁路流并入主流 ==");
	await api("/api/sessions", { action: "switch", name: X });
	a0 = A.frames.length;
	b0 = B.frames.length;
	await waitFor(() => since(A, a0).some((f) => f.event === "session" && f.data.current === X), 10_000, "Web UI 收到 session 帧");
	ok(!B.closed, "插件的连接没有断");
	st = await streams();
	ok(st?.side?.[X] === undefined && st.clients === 2, `并入后旁路流消失、两个客户端都在主流：${JSON.stringify(st)}`);
	const m2 = await runInX("two");
	await waitFor(() => entriesWith(A, a0, m2).length > 0 && entriesWith(B, b0, m2).length > 0, 10_000, "两边都收到 X 的 entries");
	const runFirst2 = userEntryId(B, b0, m2);
	await waitFor(() => judgeFor(B, b0, runFirst2)[0], 30_000, "体检帧");
	await sleep(1500);
	ok(judgeFor(B, b0, runFirst2).length === 1 && judgeFor(A, a0, runFirst2).length === 1, "这次 run 的体检：插件流 1 条、Web UI 流 1 条（不重复）");
	r = await api(`/api/judge/checkups?session=${X}`);
	ok(r.data.items.filter((c) => String(c.runFirstId) === String(runFirst2)).length === 1, "落盘的体检记录也只有 1 条");

	console.log(`== 3. Web UI 切回 ${Y}：插件客户端迁回旁路流 ==`);
	await api("/api/sessions", { action: "switch", name: Y });
	a0 = A.frames.length;
	b0 = B.frames.length;
	await waitFor(() => since(A, a0).some((f) => f.event === "session" && f.data.current === Y), 10_000, "Web UI 收到 session 帧");
	await waitFor(() => since(B, b0).some((f) => f.event === "session" && f.data.session === X), 10_000, "插件收到重发的握手");
	ok(!B.closed, "插件的连接仍未断");
	st = await streams();
	ok(st?.side?.[X] === 1 && st.clients === 1, `迁回后：${JSON.stringify(st)}`);
	const m3 = await runInX("three");
	await waitFor(() => entriesWith(B, b0, m3).length > 0, 10_000, "插件收到 X 的 entries");
	const runFirst3 = userEntryId(B, b0, m3);
	await waitFor(() => judgeFor(B, b0, runFirst3)[0], 30_000, "体检帧");
	await sleep(800);
	ok(entriesWith(A, a0, m3).length === 0 && since(A, a0).filter((f) => f.event === "judge").length === 0, "Web UI 的流又看不到 X 的帧了");
	ok(judgeFor(B, b0, runFirst3).length === 1, "插件流上体检恰好 1 条");

	console.log("== 4. 按会话参数的接口 ==");
	const yBefore = (await api("/api/state?light=1")).data.docs;
	const markerA = `iso-marker-abort-${Date.now()}`;
	r = await api("/api/ask", { session: X, content: `不要调用任何工具，慢慢写一篇 800 字的短文，开头是：${markerA}` });
	ok(r.status === 200, "在 X 起一个 run");
	await sleep(1500);
	r = await api("/api/abort", { session: X });
	ok(r.status === 200, `POST /api/abort { session } → ${r.status}`);
	ok((await api("/api/wait-idle", { session: X, timeoutMs: 20_000 })).data.idle === true, "X 已空闲");
	const xa = (await api(`/api/state?session=${X}&light=1`)).data;
	ok(xa.docs?.["pi.live"]?.runFailure?.reason === "aborted", `X 的 run 以 aborted 结束`);
	const ya = (await api("/api/state?light=1")).data;
	ok(JSON.stringify(ya.docs) === JSON.stringify(yBefore) && !ya.docs?.["pi.live"]?.run, `${Y} 的 docs 前后一致、没有被中止`);
	r = await api("/api/compact", { session: X, instructions: "iso 冒烟压缩" });
	ok(r.status === 200 && r.data.taskId, `POST /api/compact { session } → task ${r.data?.taskId}`);
	ok((await api("/api/wait-idle", { session: X, timeoutMs: 60_000 })).data.idle === true, "X 压缩后空闲");
	r = await api("/api/reset", { session: X, note: "iso 冒烟重置" });
	ok(r.status === 200, `POST /api/reset { session } → ${r.status}`);
	ok((await current()) === Y, `当前会话仍是 ${Y}`);
	await sleep(1000);
	ok(since(A, a0).filter((f) => f.event === "judge" && f.data.session === X).length === 0, `切回 ${Y} 之后 Web UI 流上的 judge 帧都不属于 ${X}`);

	if (RECLAIM) {
		console.log("== 5. 插件断开 → 旁路流延时回收（30s） ==");
		B.abortCtl.abort();
		await sleep(32_000);
		st = await streams();
		ok(st?.side?.[X] === undefined && st.clients === 1, `旁路流已回收：${JSON.stringify(st)}`);
	}
} finally {
	console.log("== 清理 ==");
	try { A?.abortCtl?.abort(); } catch {}
	try { B?.abortCtl?.abort(); } catch {}
	if ((await current()) === X) await api("/api/sessions", { action: "switch", name: Y });
	r = await api("/api/sessions", { action: "delete", name: X });
	ok(r.status === 200 && (await current()) === Y, `删除探针会话，当前会话仍是 ${Y}`);
}
console.log(failed ? `\n✗ ${failed} 项失败` : "\n✓ 隔离冒烟通过");
process.exit(failed ? 1 : 0);
