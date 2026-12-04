// 保管库保护（lib/extensions.js 的 host-vault-guard）：cwd 是 Obsidian 保管库时，write / edit / bash 不得改动 .obsidian/。
// 用临时目录 + 假的钩子运行时（只需 agent().cwd）驱动 beforeTool。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bashTouchesVaultConfig, buildVaultGuard, isVaultConfigPath, isVaultRoot } from "../lib/extensions.js";

/** 临时保管库：.obsidian/{app.json, plugins/pi/main.js} + notes/a.md。 */
function vault(t) {
	const root = mkdtempSync(path.join(tmpdir(), "vault-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(path.join(root, ".obsidian", "plugins", "pi"), { recursive: true });
	mkdirSync(path.join(root, "notes"));
	writeFileSync(path.join(root, ".obsidian", "app.json"), "{}");
	writeFileSync(path.join(root, ".obsidian", "plugins", "pi", "main.js"), "");
	writeFileSync(path.join(root, "notes", "a.md"), "hello");
	return root;
}

test("isVaultRoot：根下有 .obsidian/ 才算保管库", (t) => {
	const root = vault(t);
	assert.equal(isVaultRoot(root), true);
	assert.equal(isVaultRoot(path.join(root, "notes")), false, "子目录不是保管库根");
	assert.equal(isVaultRoot(undefined), false);
	assert.equal(isVaultRoot(""), false);
});

test("isVaultConfigPath：相对路径、..、绝对路径、尚不存在的目标、指向 .obsidian 的符号链接都识别；别处与非保管库放行", (t) => {
	const root = vault(t);
	assert.equal(isVaultConfigPath(root, ".obsidian/app.json"), true);
	assert.equal(isVaultConfigPath(root, ".obsidian/plugins/pi/main.js"), true);
	assert.equal(isVaultConfigPath(root, ".obsidian"), true);
	assert.equal(isVaultConfigPath(root, "notes/../.obsidian/app.json"), true);
	assert.equal(isVaultConfigPath(root, path.join(root, ".obsidian", "x", "y.json")), true, "绝对路径");
	assert.equal(isVaultConfigPath(root, ".obsidian/not-yet.json"), true, "目标不存在（新建）");
	symlinkSync(path.join(root, ".obsidian"), path.join(root, "notes", "cfg-link"));
	assert.equal(isVaultConfigPath(root, "notes/cfg-link/app.json"), true, "符号链接进 .obsidian");
	assert.equal(isVaultConfigPath(root, "notes/a.md"), false);
	assert.equal(isVaultConfigPath(root, "notes/.obsidian.md"), false, "只是名字以 .obsidian 开头的文件");
	assert.equal(isVaultConfigPath(root, path.join(root, "notes", "b.md")), false);
	assert.equal(isVaultConfigPath(path.join(root, "notes"), ".obsidian/app.json"), false, "cwd 不是保管库根 → 不介入");
	assert.equal(isVaultConfigPath(root, ""), false);
	assert.equal(isVaultConfigPath(root, undefined), false);
});

test("bashTouchesVaultConfig：写 / 删 / 改 .obsidian 拦；读操作与无关命令放行", () => {
	for (const c of ["echo x > .obsidian/app.json", "printf hi >> .obsidian/x", "rm -rf .obsidian/plugins", "mv a.md .obsidian/", "cp notes/a.md .obsidian", "tee .obsidian/app.json", "sed -i s/a/b/ .obsidian/app.json", "chmod -R 777 .obsidian", "touch .obsidian/new", "mkdir -p .obsidian/plugins/x", "find .obsidian -name x -delete"]) {
		assert.equal(bashTouchesVaultConfig(c), true, `应拦：${c}`);
	}
	for (const c of ["cat .obsidian/app.json", "ls .obsidian", "grep -r foo .obsidian/ | head", "echo Obsidian.app", "echo keep > notes/.obsidian.md", "mkdir -p vault/.obsidian/plugins", "git status"]) {
		assert.equal(bashTouchesVaultConfig(c), false, `应放行：${c}`);
	}
	assert.equal(bashTouchesVaultConfig(undefined), false);
});

test("beforeTool：保管库里 write / edit 落在 .obsidian/ 被拦并说明原因；笔记放行；read 不介入；非保管库完全不介入", async (t) => {
	const root = vault(t);
	const gate = buildVaultGuard().hooks.find((h) => h.handlers?.beforeTool).handlers.beforeTool;
	const runtimeFor = (cwd) => ({ agent: async () => ({ cwd }) });
	const ctx = {};
	const block = await gate({ name: "write", arguments: { path: ".obsidian/app.json", content: "{}" } }, runtimeFor(root), ctx);
	assert.match(block.block, /host-vault-guard: 已拒绝write \.obsidian\/app\.json/);
	assert.match(block.block, /不要换个写法绕过/);
	assert.match((await gate({ name: "edit", arguments: { path: ".obsidian/plugins/pi/main.js", edits: [] } }, runtimeFor(root), ctx)).block, /已拒绝edit/);
	assert.match((await gate({ name: "bash", arguments: { command: "echo x > .obsidian/app.json" } }, runtimeFor(root), ctx)).block, /已拒绝这条 bash 命令/);
	assert.equal(await gate({ name: "write", arguments: { path: "notes/b.md", content: "hi" } }, runtimeFor(root), ctx), undefined, "笔记放行");
	assert.equal(await gate({ name: "bash", arguments: { command: "cat .obsidian/app.json" } }, runtimeFor(root), ctx), undefined, "读操作放行");
	assert.equal(await gate({ name: "read", arguments: { path: ".obsidian/app.json" } }, runtimeFor(root), ctx), undefined, "read 不介入");
	assert.equal(await gate({ name: "write", arguments: { path: ".obsidian/app.json" } }, runtimeFor(path.join(root, "notes")), ctx), undefined, "非保管库");
	assert.equal(await gate({ name: "other", arguments: {} }, runtimeFor(root), ctx), undefined);
});
