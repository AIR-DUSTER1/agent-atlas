/**
 * routes/browser-use.ts — Browser Use 状态、画面与关闭接口
 * ============================================================
 * 浏览器截图只存在内存，并通过现有认证边界返回；所有响应 no-store，禁止缓存
 * 用户页面内容。会话 id 严格校验，路径参数由 index.ts 解码后传入。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  assertUserBrowserControl, closeBrowserSession, ensureBrowserSession, getBrowserPageState, getBrowserScreenshot,
  getBrowserUsePublicStatus, openBrowser, setBrowserControl, userActOnBrowser,
  type BrowserControlMode, type BrowserUserAction,
} from "../browser-use.js";
import { parsedJsonOf, BodyTooLargeError, respondBadRequest } from "../middleware/http-body.js";
import { z } from "zod";

// 门控 schema：url 消息与「请输入要访问的网址」契约逐字一致（空字符串放行给路由继续拦）。
export const browserNavigateBodySchema = z.object({
  url: z.string({ error: "请输入要访问的网址" }).optional(),
}).passthrough();
// close 不读请求体：空形状 schema 保留 2MB 与 JSON 有效性防线
export const browserCloseBodySchema = z.object({}).passthrough();
// 用户手动操作：动作枚举与坐标/文本形状在 schema 层先拦，语义范围由服务层校验。
export const browserOperateBodySchema = z.object({
  action: z.enum(["click", "type", "press", "scroll", "clear"], {
    error: "action 必须是 click / type / press / scroll / clear",
  }),
  x: z.number({ error: "x 必须是数字" }).optional(),
  y: z.number({ error: "y 必须是数字" }).optional(),
  text: z.string({ error: "text 必须是字符串" }).optional(),
  key: z.string({ error: "key 必须是字符串" }).optional(),
  deltaY: z.number({ error: "deltaY 必须是数字" }).optional(),
}).passthrough();
// 手动打开浏览器与导航同一形状（url 只在新建会话时需要），单独导出别名。
export const browserEnsureBodySchema = browserNavigateBodySchema;

/** 地址栏右侧控制权开关：agent = AI 操作；user = 用户操作。 */
export const browserControlBodySchema = z.object({
  mode: z.enum(["agent", "user"], { error: "mode 必须是 agent 或 user" }),
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(body));
}

export function handleBrowserStatus(res: ServerResponse): void {
  sendJson(res, 200, getBrowserUsePublicStatus());
}

export function handleBrowserState(res: ServerResponse, rawSessionId: string): void {
  try {
    const state = getBrowserPageState(rawSessionId);
    if (!state) { sendJson(res, 404, { error: "Browser Use 会话不存在或已关闭" }); return; }
    sendJson(res, 200, state);
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export function handleBrowserScreenshot(res: ServerResponse, rawSessionId: string): void {
  try {
    const screenshot = getBrowserScreenshot(rawSessionId);
    if (!screenshot) { sendJson(res, 404, { error: "Browser Use 画面尚未就绪" }); return; }
    res.writeHead(200, {
      "Content-Type": "image/png",
      "Content-Length": String(screenshot.length),
      "Cache-Control": "no-store, private",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(screenshot);
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleBrowserClose(
  res: ServerResponse,
  req: IncomingMessage,
  rawSessionId: string,
): Promise<void> {
  try {
    sendJson(res, 200, { ok: await closeBrowserSession(rawSessionId) });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * POST /api/browser/sessions/:id/navigate —— 用户在右侧画面地址栏手动导航。
 * 复用 browser_open 的同一条路径（openBrowser）：会话不存在则创建、URL 过统一
 * SSRF 防线（内网地址默认拒绝）、导航计入审计。
 */
export async function handleBrowserNavigate(
  res: ServerResponse,
  req: IncomingMessage,
  rawSessionId: string,
): Promise<void> {
  try {
    const body = parsedJsonOf<{ url?: unknown }>(req)!;
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) throw new Error("请输入要访问的网址");
    assertUserBrowserControl(rawSessionId);
    const result = await openBrowser(rawSessionId, url, false, "user");
    sendJson(res, 200, { ok: true, url: result.state.url, title: result.state.title });
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * POST /api/browser/sessions/:id/ensure —— 侧栏手动打开浏览器。
 * 已存在的会话只刷新画面，不导航；不存在才按给定 URL 新建。
 */
export async function handleBrowserEnsure(
  res: ServerResponse,
  req: IncomingMessage,
  rawSessionId: string,
): Promise<void> {
  try {
    const body = parsedJsonOf<{ url?: unknown }>(req)!;
    const url = typeof body.url === "string" ? body.url.trim() : "";
    const result = await ensureBrowserSession(rawSessionId, url);
    sendJson(res, 200, { ok: true, created: result.created, state: result.state });
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * POST /api/browser/sessions/:id/control —— 显式切换 AI / 用户控制权。
 * 切换是全量状态，不是短暂提示：AI 工具在 user 模式下最多等待 3 次后跳过。
 */
export async function handleBrowserControl(
  res: ServerResponse,
  req: IncomingMessage,
  rawSessionId: string,
): Promise<void> {
  try {
    const body = parsedJsonOf<{ mode?: unknown }>(req)!;
    const mode = body.mode as BrowserControlMode;
    const state = setBrowserControl(rawSessionId, mode);
    sendJson(res, 200, { ok: true, state });
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * POST /api/browser/sessions/:id/operate —— 用户在右侧画面手动操作浏览器。
 * 会话归属仍由 app.ts 的 guardBrowserSession 校验（设备/userId 隔离），
 * 输入内容不落日志、不写审计；动作经同一串行队列，排队执行。
 */
export async function handleBrowserOperate(
  res: ServerResponse,
  req: IncomingMessage,
  rawSessionId: string,
): Promise<void> {
  try {
    const body = parsedJsonOf<BrowserUserAction>(req)!;
    const result = await userActOnBrowser(rawSessionId, body);
    sendJson(res, 200, { ok: true, state: result.state });
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}
