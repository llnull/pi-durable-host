import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { installInto, PLUGIN_ID } from "../tools/obsidian-plugin/install.mjs";

test("install.mjs：复制三个文件、加入已启用列表一次、--base 写 data.json（合并已有设置）、首次无 community-plugins.json 时提示受限模式", () => {
	const vault = path.join(tmpdir(), `pdh-install-test-${Date.now()}`);
	mkdirSync(path.join(vault, ".obsidian"), { recursive: true });
	try {
		const first = installInto(vault, { baseUrl: "http://127.0.0.1:7699" });
		assert.equal(PLUGIN_ID, "pi-durable-host");
		assert.ok(first.dir.endsWith(path.join(".obsidian", "plugins", "pi-durable-host")));
		for (const name of ["main.js", "manifest.json", "styles.css"]) {
			assert.ok(existsSync(path.join(first.dir, name)), name);
			assert.equal(readFileSync(path.join(first.dir, name), "utf8"), readFileSync(new URL(`../tools/obsidian-plugin/${name}`, import.meta.url), "utf8"), `${name} 与仓库一致`);
		}
		assert.equal(first.enabledNow, true);
		assert.equal(first.restrictedModePossible, true, "此前没有 community-plugins.json → 提示可能开着受限模式");
		assert.deepEqual(JSON.parse(readFileSync(path.join(vault, ".obsidian", "community-plugins.json"), "utf8")), ["pi-durable-host"]);
		assert.deepEqual(JSON.parse(readFileSync(first.dataFile, "utf8")), { baseUrl: "http://127.0.0.1:7699" });
		// 已有设置（比如 notify）要保留，只改 baseUrl；重复安装不重复加入列表、不再提示受限模式
		writeFileSync(first.dataFile, JSON.stringify({ baseUrl: "x", notify: false, sessionMode: "custom", sessionName: "notes" }));
		const second = installInto(vault, { baseUrl: "http://127.0.0.1:7600" });
		assert.equal(second.enabledNow, false);
		assert.equal(second.restrictedModePossible, false);
		assert.deepEqual(JSON.parse(readFileSync(second.dataFile, "utf8")), { baseUrl: "http://127.0.0.1:7600", notify: false, sessionMode: "custom", sessionName: "notes" });
		assert.deepEqual(JSON.parse(readFileSync(path.join(vault, ".obsidian", "community-plugins.json"), "utf8")), ["pi-durable-host"]);
		// 不给 baseUrl 就不碰 data.json
		const third = installInto(vault);
		assert.equal(third.dataFile, null);
		assert.equal(JSON.parse(readFileSync(path.join(third.dir, "data.json"), "utf8")).baseUrl, "http://127.0.0.1:7600");
		// data.json 坏了也不炸：当成空设置重写
		writeFileSync(path.join(third.dir, "data.json"), "{not json");
		installInto(vault, { baseUrl: "http://127.0.0.1:7700" });
		assert.deepEqual(JSON.parse(readFileSync(path.join(third.dir, "data.json"), "utf8")), { baseUrl: "http://127.0.0.1:7700" });
	} finally {
		rmSync(vault, { recursive: true, force: true });
	}
});
