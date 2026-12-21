/**
 * http-guard.test.ts — 同源防护判定（checkSameOrigin）契约
 * ============================================================
 * 为什么单独成文件：这条防线此前没有任何测试。2026-12 线上经腾讯 EdgeOne 访问时，
 * 回源 HOST 把 Host 改写成源站地址，服务端用 Host 反推的「期望源」永远对不上，
 * 浏览器所有写请求被 403（创建对话失败）。这里锁住：
 *  - 浏览器自带的 `Sec-Fetch-Site: same-origin` 足以放行，Host 被改写也一样；
 *  - cross-site、same-site 对不上、旧浏览器 Origin 比对仍然拒绝——修可用性不等于放宽防线。
 */
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { test } from "node:test";
import { checkSameOrigin, originRejectFields } from "../../src/server/middleware/http-guard.js";

type Headers = Record<string, string>;

/** 判定只读 method 与 headers，不必起真实连接 */
function req(method: string, headers: Headers): IncomingMessage {
  return { method, headers } as unknown as IncomingMessage;
}

/** 线上实测形态：EdgeOne 回源 HOST 改写了 Host，浏览器页面仍在访问域名上 */
const CDN_CHAIN: Headers = {
  host: "origin-pool.example.net",
  "x-forwarded-proto": "https",
  origin: "https://agent-atlas.xkaipro.com",
  "sec-fetch-site": "same-origin",
};

test("CDN/反代改写 Host：同源页面的写请求凭 Sec-Fetch-Site: same-origin 放行", () => {
  assert.equal(checkSameOrigin(req("POST", CDN_CHAIN)), null);
  assert.equal(checkSameOrigin(req("DELETE", CDN_CHAIN)), null);
});

test("幂等方法不做同源检验（页面加载/静态资源/GET API）", () => {
  const crossSite = { ...CDN_CHAIN, "sec-fetch-site": "cross-site", origin: "https://evil.example" };
  assert.equal(checkSameOrigin(req("GET", crossSite)), null);
  assert.equal(checkSameOrigin(req("HEAD", crossSite)), null);
});

test("Sec-Fetch-Site: cross-site 一律拒绝，把 Origin 伪装成期望源也没用", () => {
  const denied = checkSameOrigin(req("POST", { ...CDN_CHAIN, origin: "https://origin-pool.example.net", "sec-fetch-site": "cross-site" }));
  assert.match(denied ?? "", /拒绝跨站请求/);
});

test("same-site（兄弟子域）发起且 Origin 对不上期望源仍拒绝", () => {
  const denied = checkSameOrigin(req("POST", {
    host: "agent.xkaipro.com",
    "x-forwarded-proto": "https",
    origin: "https://evil.xkaipro.com",
    "sec-fetch-site": "same-site",
  }));
  assert.match(denied ?? "", /拒绝跨源请求/);
});

test("Sec-Fetch-Site: none 不豁免 Origin 比对", () => {
  const denied = checkSameOrigin(req("POST", { host: "a.example.com", origin: "http://evil.example", "sec-fetch-site": "none" }));
  assert.match(denied ?? "", /拒绝跨源请求/);
});

test("旧浏览器（无 Sec-Fetch-Site）：Origin 必须等于反推的 proto://Host", () => {
  assert.equal(checkSameOrigin(req("POST", { host: "a.example.com", "x-forwarded-proto": "https", origin: "https://a.example.com" })), null);
  // 没有 X-Forwarded-Proto 按明文 http 反推
  assert.equal(checkSameOrigin(req("POST", { host: "a.example.com", origin: "http://a.example.com" })), null);
  assert.match(checkSameOrigin(req("POST", { host: "a.example.com", origin: "https://a.example.com" })) ?? "", /拒绝跨源请求/);
  assert.match(checkSameOrigin(req("POST", { host: "a.example.com", "x-forwarded-proto": "https", origin: "http://a.example.com" })) ?? "", /拒绝跨源请求/);
  // Host 被代理改写、又没有 Sec-Fetch-Site：旧浏览器只能靠代理透传 Host 解决
  assert.match(checkSameOrigin(req("POST", { host: "origin-pool.example.net", "x-forwarded-proto": "https", origin: "https://agent-atlas.xkaipro.com" })) ?? "", /拒绝跨源请求/);
});

test("X-Forwarded-Proto: quic（EdgeOne 在客户端走 HTTP/3 时的取值）按 https 反推", () => {
  assert.equal(checkSameOrigin(req("POST", { host: "a.example.com", "x-forwarded-proto": "quic", origin: "https://a.example.com" })), null);
  assert.match(checkSameOrigin(req("POST", { host: "a.example.com", "x-forwarded-proto": "quic", origin: "http://a.example.com" })) ?? "", /拒绝跨源请求/);
  // 多跳代理链：只要任一跳是加密传输，浏览器侧就是 https
  assert.equal(checkSameOrigin(req("POST", { host: "a.example.com", "x-forwarded-proto": "https, http", origin: "https://a.example.com" })), null);
});

test("非浏览器客户端：无 Origin 无 Sec-Fetch-Site 放行；Origin: null 不算跨源", () => {
  assert.equal(checkSameOrigin(req("POST", { host: "127.0.0.1:3000" })), null);
  assert.equal(checkSameOrigin(req("POST", { host: "127.0.0.1:3000", origin: "null" })), null);
  assert.equal(checkSameOrigin(req("POST", { host: "127.0.0.1:3000", origin: "" })), null);
});

test("Sec-Fetch-Site 取值去首尾空白且大小写无关", () => {
  assert.equal(checkSameOrigin(req("POST", { ...CDN_CHAIN, "sec-fetch-site": " Same-Origin " })), null);
  assert.match(checkSameOrigin(req("POST", { ...CDN_CHAIN, "sec-fetch-site": "CROSS-SITE" })) ?? "", /拒绝跨站请求/);
});

test("拒绝日志字段：原因码、实际 Origin 与按 Host 反推的期望源", () => {
  assert.deepEqual(
    originRejectFields(req("POST", {
      host: "origin-pool.example.net",
      "x-forwarded-proto": "https",
      origin: "https://agent-atlas.xkaipro.com",
      "sec-fetch-site": "same-site",
    })),
    {
      reason: "origin_mismatch",
      expectedOrigin: "https://origin-pool.example.net",
      origin: "https://agent-atlas.xkaipro.com",
      fetchSite: "same-site",
    },
  );
  assert.deepEqual(
    originRejectFields(req("POST", { host: "a.example.com", "sec-fetch-site": "cross-site" })),
    { reason: "cross_site", expectedOrigin: "http://a.example.com", fetchSite: "cross-site" },
  );
});
