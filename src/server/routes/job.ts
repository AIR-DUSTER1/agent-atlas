/**
 * routes/job.ts — 求职岗位 Agent（内置浏览器执行）路由
 * ============================================================
 * GET    /api/job            环境状态（技能目录 / python / 依赖 / 最近清单）
 * PUT    /api/job            保存技能目录 / python / 数据目录
 * POST   /api/job/login      打开内置浏览器完成平台扫码（长请求，最长 5 分钟）
 * POST   /api/job/doctor     内置执行器自检
 * POST   /api/job/diagnose   站点结构诊断；apply=true 时固化真实验证过的候选
 * GET    /api/job/browser/view        采集/登录实时状态（供右侧画面轮询）
 * GET    /api/job/browser/screenshot  采集页面截图（JPEG，1.2s 轮询）
 *
 * 设计立场：
 *  - 登录是**交互步骤**，必须停下来等用户扫码，所以不封装成 Agent 工具，
 *    只在这里暴露给设置页按钮；超时视为「二维码可能过期」，提示重试。
 *  - 所有错误转中文 400，前端直接展示。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { parsedJsonOf, respondBadRequest, BodyTooLargeError } from "../middleware/http-body.js";
import { z } from "zod";

// 请求体 schema（终态声明）：platform 未知平台的错误消息含实际值（插值），schema 拦不了
// 同文案，保持宽容降级由路由层报错；dataDir 语义校验在服务层。
export const jobConfigBodySchema = z.object({ dataDir: z.unknown().optional() }).passthrough();
export const jobPlatformBodySchema = z.object({ platform: z.unknown().optional() }).passthrough();
// 门控 schema：url 消息与「请输入要访问的网址」契约逐字一致（空字符串放行给路由继续拦）。
export const jobNavigateBodySchema = z.object({
  url: z.string({ error: "请输入要访问的网址" }).optional(),
}).passthrough();
// 登录/采集画面的手动操作与 Browser Use 同一套动作契约，直接复用 schema 定义；
// 单独导出别名，保持「每个读体路由文件都声明 schema」的守门口径。
export { browserOperateBodySchema as jobOperateBodySchema } from "./browser-use.js";
import { diagnoseJobs, doctorJob, getJobPublic, saveJobConfig, startLogin, JOB_PLATFORMS, type JobPlatform } from "../job.js";
import { navigateJobLivePage, operateJobLivePage } from "../job-browser.js";
import type { BrowserUserAction } from "../browser-input.js";
import { getJobLiveScreenshot, pollJobLiveView } from "../job-live.js";
import { bumpConfigVersion } from "../sessions.js";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export async function handleGetJob(res: ServerResponse): Promise<void> {
  try {
    sendJson(res, 200, await getJobPublic());
  } catch (err) {
    // 探测失败也要给前端一个可渲染的降级状态，而不是 500 让卡片空着
    sendJson(res, 200, {
      installed: false,
      hasOverride: false,
      browserOK: false,
      browserName: "",
      browserError: err instanceof Error ? err.message : String(err),
      dataDir: "",
      lastRunJobs: 0,
      lastRunAt: "",
      profilePresent: false,
      platform: process.platform,
    });
  }
}

export async function handleSaveJob(res: ServerResponse, req: IncomingMessage): Promise<void> {
  try {
    const body = parsedJsonOf<Record<string, unknown>>(req)!;
    const status = await saveJobConfig(body);
    // 配置变了：已有会话下一条消息要重建图（工具集随插件开关走，路径变化也影响探测）
    bumpConfigVersion();
    sendJson(res, 200, status);
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleJobLogin(res: ServerResponse, req: IncomingMessage): Promise<void> {
  try {
    const body = parsedJsonOf<{ platform?: unknown }>(req)!;
    const platform = typeof body.platform === "string" ? body.platform.trim() : "";
    if (!JOB_PLATFORMS.includes(platform as JobPlatform)) {
      throw new Error(`未知平台「${platform}」：可选 ${JOB_PLATFORMS.join(" / ")}`);
    }
    // 这条请求会一直挂到扫码完成或 5 分钟超时 —— 前端要显示「等待扫码中」
    const outcome = await startLogin(platform as JobPlatform);
    sendJson(res, 200, { ok: outcome.ok, summary: outcome.summary, output: outcome.output });
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleJobDoctor(res: ServerResponse, req: IncomingMessage): Promise<void> {
  try {
    sendJson(res, 200, await doctorJob());
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

// ---------------------------------------------------------------------------
// 采集实时画面（与 Browser Use 右侧画面同模式：前端 1.2s 只读轮询）
// ---------------------------------------------------------------------------

/** GET /api/job/browser/view —— 采集/登录是否进行中 + 当前平台/条数/动作/帧号。 */
export async function handleJobBrowserView(res: ServerResponse): Promise<void> {
  const view = await pollJobLiveView();
  sendJson(res, 200, { view });
}

/** GET /api/job/browser/screenshot —— 当前缓存帧（JPEG）；尚无任何帧时 404。 */
export function handleJobBrowserScreenshot(res: ServerResponse): void {
  const frame = getJobLiveScreenshot();
  if (!frame) {
    sendJson(res, 404, { error: "采集画面尚未就绪（没有正在进行的采集或登录）" });
    return;
  }
  res.writeHead(200, {
    "Content-Type": "image/jpeg",
    "Cache-Control": "no-store",
    "Content-Length": String(frame.length),
  });
  res.end(frame);
}

/** POST /api/job/browser/navigate —— 用户在地址栏手动导航（SSRF 防线 + 风控节奏）。 */
export async function handleJobBrowserNavigate(res: ServerResponse, req: IncomingMessage): Promise<void> {
  try {
    const body = parsedJsonOf<{ url?: unknown }>(req)!;
    const url = typeof body.url === "string" ? body.url.trim() : "";
    if (!url) throw new Error("请输入要访问的网址");
    const finalUrl = await navigateJobLivePage(url);
    sendJson(res, 200, { ok: true, url: finalUrl });
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

/**
 * POST /api/job/browser/operate —— 用户在登录/采集画面里手动操作。
 * Docker 无显示服务器时登录浏览器是无头的，这里是用户填手机号、短信验证码、
 * 完成安全验证的唯一入口；动作直连 live page，不排进采集队列。
 * 输入内容可能是账号/密码/验证码，不写日志、不写审计。
 */
export async function handleJobBrowserOperate(res: ServerResponse, req: IncomingMessage): Promise<void> {
  try {
    const body = parsedJsonOf<BrowserUserAction>(req)!;
    await operateJobLivePage(body);
    sendJson(res, 200, { ok: true });
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleJobDiagnose(res: ServerResponse, req: IncomingMessage): Promise<void> {
  try {
    const raw = parsedJsonOf<Record<string, unknown>>(req)!;
    const platforms = Array.isArray(raw.platforms)
      ? raw.platforms.filter((item): item is JobPlatform => typeof item === "string" && JOB_PLATFORMS.includes(item as JobPlatform))
      : undefined;
    if (Array.isArray(raw.platforms) && raw.platforms.length && !platforms?.length) {
      throw new Error(`没有可诊断的平台；可选：${JOB_PLATFORMS.join(" / ")}`);
    }
    const outcome = await diagnoseJobs({
      keywords: Array.isArray(raw.keywords) ? raw.keywords.map(String) : undefined,
      city: typeof raw.city === "string" ? raw.city : undefined,
      platforms,
      apply: raw.apply === true,
      detail: typeof raw.detail === "number" ? raw.detail : undefined,
      simulate: typeof raw.simulate === "string" && JOB_PLATFORMS.includes(raw.simulate as JobPlatform) ? raw.simulate as JobPlatform : undefined,
    });
    sendJson(res, 200, outcome);
  } catch (err) {
    if (err instanceof BodyTooLargeError) { respondBadRequest(res, req, err); return; }
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}
