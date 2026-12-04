// 跨域放行（lib/cors.js）：只回显白名单来源、不开 *；env 追加来源的解析。
import test from "node:test";
import assert from "node:assert/strict";
import { OBSIDIAN_ORIGIN, corsHeadersFor, corsOriginsFrom } from "../lib/cors.js";

test("默认白名单只有 Obsidian 渲染进程来源；env 追加的来源（逗号分隔、去空白、忽略空项）并入", () => {
	assert.equal(OBSIDIAN_ORIGIN, "app://obsidian.md");
	assert.deepEqual([...corsOriginsFrom()], ["app://obsidian.md"]);
	assert.deepEqual([...corsOriginsFrom("http://localhost:5173, app://other.md ,,")], ["app://obsidian.md", "http://localhost:5173", "app://other.md"]);
});

test("白名单来源：回显该来源（不是 *），带上允许的头 / 方法与 Vary；其余来源没有跨域头", () => {
	const origins = corsOriginsFrom("http://localhost:5173");
	const h = corsHeadersFor("app://obsidian.md", origins);
	assert.equal(h["access-control-allow-origin"], "app://obsidian.md");
	assert.equal(h["access-control-allow-methods"], "GET, POST, OPTIONS");
	assert.match(h["access-control-allow-headers"], /authorization/);
	assert.match(h["access-control-allow-headers"], /x-token/);
	assert.equal(h.vary, "Origin");
	assert.equal(corsHeadersFor("http://evil.example", origins), null);
	assert.equal(corsHeadersFor(undefined, origins), null);
	assert.equal(corsHeadersFor(["app://obsidian.md"], origins), null, "非字符串（重复头）不匹配");
	assert.equal("access-control-allow-credentials" in h, false, "鉴权走 x-token / ?token=，不开 credentials");
});
