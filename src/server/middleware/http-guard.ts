/**
 * ============================================================
 * http-guard.ts — CSRF / Origin 防护 + 基础安全响应头（Phase 1 T1-2）
 * ============================================================
 * 职责：mutating 请求（非 GET/HEAD）必须通过「同源」检验：浏览器自动附带
 * Origin / Sec-Fetch-Site，伪造不了；恶意网页跨站 POST（哪怕 text/plain
 * 简单请求）在第二道就 403。非浏览器客户端（curl / 脚本）不带 Origin，
 * 由 auth.ts 的 Bearer 托底 —— 两层合起来：跨站变更不可行。
 *
 * 设计立场：
 *  - 不引入 CSRF token：同源校验 + Bearer 已覆盖该面（计划规则 4 的
 *    「same-origin 或 bearer」满足其或分支），避免给零依赖前端再加一套令牌流转；
 *  - 浏览器是否同源以它自己带的 Sec-Fetch-Site 为准，不用 Host 反推外部地址：
 *    CDN / 反代多跳时 Host 常被改写成源站地址（腾讯 EdgeOne「回源 HOST」线上实测），
 *    反推出的期望源永远对不上，正常用户的写请求会被整体 403；Host 比对只留给
 *    不带该头的旧浏览器和非浏览器客户端；
 *  - 安全响应头一次性 setHeader（writeHead 会合并继承），对 HTML 也有 CSP；
 *  - 地图由同源静态图或原生瓦片渲染，不创建 iframe，也不需要放行外部脚本；
 *  - index.html 的首屏主题脚本与 import map 是静态内联脚本，使用精确 SHA-256 hash
 *    script-src 不再放行任意 inline script，敏感操作仍有认证/同源防线。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { UNAUTHORIZED_MSG } from "./auth.js";
import { CSP_SCRIPT_HASHES } from "../csp-hashes.js";

/** GET/HEAD 属幂等只读，不做同源检验（页面加载/静态资源/GET API） */
function isIdempotent(method: string | undefined): boolean {
  return method === "GET" || method === "HEAD";
}

/** 浏览器自动附带的 Fetch Metadata 头：页面脚本读不到也改不了（Forbidden header name） */
const FETCH_SITE_HEADER = "sec-fetch-site";

/**
 * 等价于加密传输的回源协议：浏览器侧对应的 Origin 协议都是 https。
 * quic 是腾讯 EdgeOne 的取值（客户端走 HTTP/3 时回源记 quic 而不是 https，
 * 见其「默认 HTTP 回源请求头」文档）；只认 https 会把 HTTP/3 浏览器当成明文 http。
 */
const SECURE_TRANSPORT_PROTO = /https|quic/i;

const CROSS_SITE_REJECT_MSG = "拒绝跨站请求：该操作必须从 agentatlas 页面自身发起";
const ORIGIN_MISMATCH_REJECT_MSG =
  "拒绝跨源请求：Origin 与服务地址不一致（如从其它网页/代理发起；经 CDN 或反向代理访问时，代理需透传 Host 并携带 X-Forwarded-Proto）";

/** 计算请求「应当来自」的合法 Origin：以 Host 头重建（服务端只关心自己对外地址） */
function expectedOrigin(req: IncomingMessage): string {
  const host = req.headers.host ?? "";
  const forwardedProto = req.headers["x-forwarded-proto"];
  // 链上任一跳是加密传输（反代部署时 HTTPS 终止在前；EdgeOne 的 HTTP/3 回源记 quic）就按 https，
  // 否则按明文 HTTP 反推
  const proto = typeof forwardedProto === "string" && SECURE_TRANSPORT_PROTO.test(forwardedProto) ? "https" : "http";
  return `${proto}://${host}`;
}

/** 读 Sec-Fetch-Site（去首尾空白、大小写归一）；非浏览器客户端与明文 HTTP 页面没有这个头 → null */
function fetchSiteOf(req: IncomingMessage): string | null {
  const value = req.headers[FETCH_SITE_HEADER];
  if (typeof value !== "string") return null;
  return value.trim().toLowerCase() || null;
}

/**
 * 同源防护判定：返回 null = 放行；返回 string = 拒绝原因（面向用户中文）。
 * 规则（依次判断）：
 *  1. 幂等方法放行；
 *  2. `Sec-Fetch-Site: cross-site` → 拒（无 Origin 的跨站表单也有这个头，ie 旧版除外）；
 *  3. `Sec-Fetch-Site: same-origin` → 放行：浏览器网络层断言「发起方与请求 URL 同源」，
 *     页面伪造不了，比服务端用 Host 反推可靠（CDN/反代会改写 Host）；
 *  4. 带 Origin 且 ≠ 期望源 → 拒：兜住不带 Fetch Metadata 的旧浏览器，以及 same-site
 *     （兄弟子域）发起又对不上的请求（篡改同源请求的伪 Origin 关不掉 Sec-Fetch-Site）；
 *  5. 无 Sec-Fetch-Site 且无 Origin → 非浏览器客户端（curl/脚本/工具），放行，
 *     交给 Bearer 认证层区分合法与非法（纯本地学习模式下由 Phase 0 读性边界兜底）。
 */
export function checkSameOrigin(req: IncomingMessage): string | null {
  if (isIdempotent(req.method)) return null;
  const fetchSite = fetchSiteOf(req);
  if (fetchSite === "cross-site") return CROSS_SITE_REJECT_MSG;
  if (fetchSite === "same-origin") return null;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin && origin !== "null" && origin !== expectedOrigin(req)) {
    return ORIGIN_MISMATCH_REJECT_MSG;
  }
  return null;
}

/**
 * 同源拒绝的日志字段：原因码、实际 Origin、服务端按 Host 反推的期望源。
 * 只进日志不进响应——期望源可能是内网地址或 CDN 源站真实地址，回显等于泄露拓扑。
 * 排查口径：期望源不是用户访问的地址 = 某一跳代理改写了 Host 或漏传 X-Forwarded-Proto。
 */
export function originRejectFields(req: IncomingMessage): Record<string, unknown> {
  const origin = req.headers.origin;
  const fetchSite = req.headers[FETCH_SITE_HEADER];
  const fields: Record<string, unknown> = {
    reason: fetchSiteOf(req) === "cross-site" ? "cross_site" : "origin_mismatch",
    expectedOrigin: expectedOrigin(req),
  };
  if (typeof origin === "string") fields.origin = origin;
  if (typeof fetchSite === "string") fields.fetchSite = fetchSite;
  return fields;
}

/** 安全响应头的「值集合」集中在常量，便于 README/wiki 对照与 Electron 调整 */
export const SECURITY_HEADERS: Record<string, string> = {
  // 防响应被嗅探改道执行（借 XSS 面）
  "X-Content-Type-Options": "nosniff",
  // 页面跳转外站不带引用（避免内部地址/会话 id 泄露）
  "Referrer-Policy": "no-referrer",
  // 禁止被嵌入他人页面的 iframe（点击劫持）
  "X-Frame-Options": "DENY",
  // 内容来源白名单：脚本仅同源 + 两个静态内联脚本的精确 hash；地图不开放 frame-src
  "Content-Security-Policy":
    `default-src 'self'; script-src 'self' ${CSP_SCRIPT_HASHES.map((hash) => `'${hash}'`).join(" ")}; ` +
    `style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; ` +
    `base-uri 'self'; form-action 'none'`,
};

/** 一次性把安全头挂到响应上（后续 writeHead 字段会与之合并，不冲突即继承） */
export function applySecurityHeaders(res: ServerResponse): void {
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(key, value);
}

/** 判断请求是否携带 body（GET 无体时绝不能触发 destroy —— 会在响应 flush 前造成 RST） */
function requestHasBody(req: IncomingMessage): boolean {
  const te = req.headers["transfer-encoding"];
  const cl = Number(req.headers["content-length"] ?? 0);
  return (typeof te === "string" && te.toLowerCase().includes("chunked")) ||
    (Number.isFinite(cl) && cl > 0);
}

/**
 * 丢弃式读掉未处理的请求体：认证/同源层常在 readBody 之前拒绝，
 * 若客户端还有 body 未发完，带着 unread-data 关闭 socket 会触发 RST，
 * 可能把已经写出的 401/403 一起冲掉（同 413 排水同理）。
 * 关键时序：挂在 res 的 flush 完成之后才启动排水——若空跑（GET 无体）直接
 * destroy 会在响应冲出去之前把连接 reset（实测 GET 带 401 直接 ECONNRESET）。
 */
const RESPONSE_BODY_DRAIN_CAP = 8_000_000; // 追加排水上限（攻击性客户端兜底）

export function shedRequestBodyAfterResponse(req: IncomingMessage, res: ServerResponse): void {
  if (!requestHasBody(req)) return; // 无 body：Connection: close 即可干净收尾，不需要排水
  res.on("finish", () => {
    let drained = 0;
    req.on("data", (c: Buffer) => {
      drained += c.length;
      if (drained > RESPONSE_BODY_DRAIN_CAP) req.socket?.destroy();
    });
    req.on("end", () => req.socket?.destroy());
    req.on("error", () => req.socket?.destroy());
    req.resume();
  });
}

/** 401 统一响应：先挂排水再写头；文案不泄露校验细节 */
export function respondUnauthorized(req: IncomingMessage, res: ServerResponse): void {
  shedRequestBodyAfterResponse(req, res);
  res.writeHead(401, {
    "Content-Type": "application/json; charset=utf-8",
    Connection: "close",
  });
  res.end(JSON.stringify({ error: UNAUTHORIZED_MSG, authRequired: true }));
}

/** 403 拒绝响应（同源/开放无认证共享）：说明哪一环没对上 */
export function respondForbidden(
  req: IncomingMessage,
  res: ServerResponse,
  reason: string,
  authRequired = false,
): void {
  shedRequestBodyAfterResponse(req, res);
  res.writeHead(403, {
    "Content-Type": "application/json; charset=utf-8",
    Connection: "close",
  });
  res.end(JSON.stringify({ error: reason, authRequired }));
}
