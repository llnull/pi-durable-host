#!/usr/bin/env node
// 隔离的开发 daemon：独立数据目录 + 独立端口，跑的是当前工作树的代码。用于验证改动而不碰线上 daemon
// （线上库有单写者锁，且不该拿真实数据做实验）。
//
//   node scripts/dev-daemon.mjs start [--port 7699] [--data <dir>] [--fresh] [--env KEY=VALUE ...]
//   node scripts/dev-daemon.mjs stop | restart | log [n] | status
//
// 数据目录（默认 /tmp/pdh-dev-data）里的 session.sqlite 来自线上 daemon 的在线备份（VACUUM INTO，经
// POST /api/backup，一致且不暂停 run）：目录里没有库、或带 --fresh 时重新拍快照；否则复用。
// sessions.json / approvals*.json 跟随线上；host.json 故意不带——开发 daemon 用默认的 guard=block、无 judge，
// 正好适合验证审批闸门等「需要干净默认值」的路径。--env 追加环境变量（如 --env PI_DURABLE_FAULT=hook）。
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const args = process.argv.slice(2);
const cmd = args[0] ?? "start";
const opt = (name, def) => { const i = args.indexOf(name); return i === -1 ? def : args[i + 1]; };
const PORT = Number(opt("--port", "7699"));
const DATA = path.resolve(opt("--data", "/tmp/pdh-dev-data"));
const LOG = path.join(DATA, "serve.log");
const LIVE = opt("--live", "http://127.0.0.1:7600");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (p) => { try { process.kill(p, 0); return true; } catch { return false; } };
const pid = () => { try { return JSON.parse(readFileSync(path.join(DATA, "serve.json"), "utf8")).pid; } catch { return undefined; } };

async function stop() {
	const p = pid();
	if (p && alive(p)) {
		try { process.kill(p, "SIGTERM"); } catch {}
		for (let i = 0; i < 40 && alive(p); i++) await sleep(250);
		try { process.kill(p, "SIGKILL"); } catch {} // 优雅停止 10s 内没完成（见 lib/server.js stop）：强杀，别让开发机挂着
	}
	rmSync(path.join(DATA, "host.lock"), { force: true });
	rmSync(path.join(DATA, "serve.json"), { force: true });
}

async function snapshot() {
	const target = path.join(DATA, "session.sqlite");
	if (!args.includes("--fresh") && existsSync(target)) return "复用已有快照";
	const tmp = path.join(DATA, `snapshot-${Date.now()}.sqlite`);
	const res = await fetch(`${LIVE}/api/backup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file: tmp }) });
	if (!res.ok) throw new Error(`线上 daemon 不可达或不允许备份（HTTP ${res.status}）——数据目录里已有快照时去掉 --fresh 即可复用`);
	copyFileSync(tmp, target);
	rmSync(tmp, { force: true });
	return `新快照 ${(readFileSync(target).length / 1048576).toFixed(1)}MB`;
}

async function start() {
	await stop();
	mkdirSync(DATA, { recursive: true });
	const how = await snapshot();
	if (how !== "复用已有快照") {
		// 只在拍新快照时复制映射 / 审批清单：每次 start 都覆盖会把开发期间建的会话映射冲掉（映射回线上的会话）
		for (const name of ["sessions.json", "approvals.json", "approvals-pending.json"]) {
			const from = path.join(ROOT, "data", name);
			if (existsSync(from)) copyFileSync(from, path.join(DATA, name));
		}
	}
	const env = { ...process.env, PI_DURABLE_DATA_DIR: DATA };
	for (const kv of args.filter((a, i) => args[i - 1] === "--env")) { const i = kv.indexOf("="); env[kv.slice(0, i)] = kv.slice(i + 1); }
	// 子进程脱离本进程（detached + unref），日志文件描述符直接作为它的 stdout / stderr：
	// 不能用管道转发——管道会让本进程退不出去，本进程一死管道即断，daemon 下一次写日志就 EPIPE 崩溃。
	const fd = openSync(LOG, "a");
	const child = spawn(process.execPath, ["--no-warnings", "host.js", "serve", String(PORT), "--host", "127.0.0.1"], { cwd: ROOT, env, detached: true, stdio: ["ignore", fd, fd] });
	child.unref();
	for (let i = 0; i < 80 && !pid(); i++) await sleep(250);
	if (!pid()) throw new Error(`daemon 未在 20s 内就绪，见 ${LOG}`);
	console.log(`dev daemon pid ${pid()} · http://127.0.0.1:${PORT} · data=${DATA} · ${how}`);
}

if (cmd === "start" || cmd === "restart") await start();
else if (cmd === "stop") { await stop(); console.log("stopped"); }
else if (cmd === "log") { try { console.log(readFileSync(LOG, "utf8").trim().split("\n").slice(-Number(args[1] ?? 20)).join("\n")); } catch { console.log("(no log)"); } }
else if (cmd === "status") { const p = pid(); console.log(p && alive(p) ? `running pid ${p} · http://127.0.0.1:${PORT} · data=${DATA}` : "not running"); }
else { console.error("usage: dev-daemon.mjs start [--port P] [--data DIR] [--fresh] [--env K=V] | stop | restart | log [n] | status"); process.exit(2); }
