// 跨域放行（Obsidian 插件用）。插件所在的渲染进程来源是 app://obsidian.md：Obsidian 自带的 requestUrl 走主进程
// 不受 CORS 限制，但 SSE 的 EventSource 与 fetch 是普通跨域语义，必须由服务端显式放行。
//
// 原则：只回显白名单里的来源、不开 `*`；不涉及 credentials（host 的鉴权是 x-token / ?token=，不依赖 cookie）。
// PI_DURABLE_CORS_ORIGINS 可追加来源（逗号分隔），供其它本地客户端使用。

/** Obsidian 桌面端渲染进程的来源。 */
export const OBSIDIAN_ORIGIN = "app://obsidian.md";

/** 白名单：默认只有 Obsidian，加上 env 里追加的来源。 */
export function corsOriginsFrom(extra = "") {
	return new Set([OBSIDIAN_ORIGIN, ...String(extra ?? "").split(",").map((s) => s.trim()).filter(Boolean)]);
}

/** 白名单来源 → 要下发的响应头；不在白名单返回 null（该请求照常处理，只是不带跨域头）。 */
export function corsHeadersFor(origin, origins) {
	if (typeof origin !== "string" || !origins.has(origin)) return null;
	return {
		"access-control-allow-origin": origin,
		"access-control-allow-headers": "authorization, content-type, x-token",
		"access-control-allow-methods": "GET, POST, OPTIONS",
		vary: "Origin",
	};
}
