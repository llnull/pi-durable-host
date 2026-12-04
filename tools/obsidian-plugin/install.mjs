#!/usr/bin/env node
// 把 Obsidian 插件装进一个保管库（不需要 CDP，也不需要 Obsidian 在跑；零 npm 依赖）。
//
//   node tools/obsidian-plugin/install.mjs <保管库路径> [--base http://127.0.0.1:7600] [--port 7600]
//
// 做的事：复制 main.js / manifest.json / styles.css 到 .obsidian/plugins/pi-durable-host/，把插件加入
// community-plugins.json 的已启用列表；--base / --port 给了就把 daemon 地址写进插件的 data.json（合并已有设置）。
// token 不在这里——插件把 token 存 localStorage，不写进保管库（data.json 可能被同步出去）。
// 不负责让 Obsidian 重新加载：装完在 Obsidian 里重载（Cmd/Ctrl+R）即可；开发时用 dev.mjs reload 经 CDP 热加载。
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ID = "pi-durable-host";
const FILES = ["main.js", "manifest.json", "styles.css"];

/**
 * 把插件文件装进保管库并加入已启用列表；options.baseUrl 给了就写进 data.json（合并已有设置，只改 baseUrl）。
 * 返回 { dir, enabledNow, restrictedModePossible, dataFile }。不负责让 Obsidian 重新加载。
 */
export function installInto(vaultPath, { baseUrl } = {}) {
	const dir = path.join(vaultPath, ".obsidian", "plugins", PLUGIN_ID);
	mkdirSync(dir, { recursive: true });
	for (const name of FILES) copyFileSync(path.join(HERE, name), path.join(dir, name));
	const listFile = path.join(vaultPath, ".obsidian", "community-plugins.json");
	const hadList = existsSync(listFile); // 要在写入之前判断：此前没有这个文件 = 保管库可能开着受限模式
	let list = [];
	if (hadList) {
		try {
			const parsed = JSON.parse(readFileSync(listFile, "utf8"));
			if (Array.isArray(parsed)) list = parsed;
		} catch {
			list = [];
		}
	}
	let enabledNow = false;
	if (!list.includes(PLUGIN_ID)) {
		list.push(PLUGIN_ID);
		enabledNow = true;
	}
	writeFileSync(listFile, JSON.stringify(list) + "\n");
	let dataFile = null;
	if (baseUrl) {
		dataFile = path.join(dir, "data.json");
		let data = {};
		if (existsSync(dataFile)) {
			try {
				const parsed = JSON.parse(readFileSync(dataFile, "utf8"));
				if (parsed && typeof parsed === "object") data = parsed;
			} catch {
				data = {};
			}
		}
		data.baseUrl = baseUrl;
		writeFileSync(dataFile, JSON.stringify(data, null, "\t") + "\n");
	}
	return { dir, enabledNow, restrictedModePossible: !hadList, dataFile };
}

function main(argv) {
	const opt = (name, def) => {
		const i = argv.indexOf(name);
		return i === -1 ? def : argv[i + 1];
	};
	const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && argv[i - 1].startsWith("--")));
	const vault = positional[0];
	if (!vault || !existsSync(path.join(vault, ".obsidian"))) {
		console.error("用法：node tools/obsidian-plugin/install.mjs <保管库路径> [--base http://127.0.0.1:7600] [--port 7600]（目录里需有 .obsidian/）");
		process.exit(2);
	}
	const base = opt("--base", null) ?? (opt("--port", null) ? `http://127.0.0.1:${opt("--port", null)}` : null);
	const r = installInto(vault, { baseUrl: base });
	console.log(`已安装到 ${r.dir}（${r.enabledNow ? "并加入已启用列表" : "此前已启用"}）`);
	console.log(base ? `daemon 地址 ${base} 已写入 data.json（之后可在插件设置里改）` : "daemon 地址未指定：插件默认 http://127.0.0.1:7600，可在插件设置里改");
	if (r.restrictedModePossible) console.log("提示：该保管库此前没有 community-plugins.json——若开着受限模式（设置 → 第三方插件），请先关闭，否则插件不会加载");
	console.log("下一步：在 Obsidian 里重载（Cmd/Ctrl+R 或重启）→ 状态栏出现「Pi：…」；命令面板搜「Pi」。daemon 设了 PI_DURABLE_TOKEN 的话，在插件设置里填访问令牌。");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
