/**
 * routes/sessions.ts — 会话列表 / 新建 / 删除 / 对话记录回放路由
 * ============================================================
 * 新建会话语义：{ kind: "agent" }（默认）/ { kind: "demo", demo: 1-4 }
 * / { kind: "external", agentId } / { kind: "estate" } / { kind: "job" }；兼容旧 { demo: N }。
 */
import { parsedJsonOf, respondBadRequest } from "../middleware/http-body.js";
import { z } from "zod";

// 门控 schema：mode 消息与路由 400 契约逐字一致（集成测试断言 /mode 必须是/）。
export const permissionBodySchema = z.object({
  mode: z.enum(PERMISSION_MODES as [PermissionMode, ...PermissionMode[]], {
    error: "mode 必须是 " + PERMISSION_MODES.join(" / ") + " 之一",
  }),
}).passthrough();
// cleanup / compact / stop 不读请求体：空形状 schema 保留 2MB 与 JSON 有效性防线
export const sessionOpBodySchema = z.object({}).passthrough();
// 请求体 schema（终态声明）：会话创建的 kind 分支与宽容兼容语义在路由层，schema 只声明形状。
export const createSessionBodySchema = z.object({
  kind: z.unknown().optional(), demo: z.unknown().optional(), projectId: z.unknown().optional(),
  title: z.unknown().optional(), agentId: z.unknown().optional(),
}).passthrough();
import { createSession, deleteSession, getSessionForUser, isDemo, listSessions, getTurnHistory, updatePermissionMode, type Session, type TurnRecord } from "../sessions.js";
import { requireUserIdentity } from "../security/device.js";
import { closeBrowserSession } from "../browser-use.js";
import { getActiveProjectId } from "../projects.js";
import { compactSession } from "../compaction.js";
import { isPermissionMode, PERMISSION_MODES, type PermissionMode } from "../../agent/permission.js";
import { writeAudit } from "../audit.js";
import { isSessionRunning, stopRun } from "../run-registry.js";

export async function handleSessions(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const userId = identity.userId;
  if (req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(listSessions(userId).map((s) => ({
      id: s.id, kind: s.kind, agentProfileId: s.agentProfileId, demo: s.demo, agentId: s.agentId, projectId: s.projectId, title: s.title, createdAt: s.createdAt,
      // threadId 是 Browser Use / job-live 的会话键（web-xxx），与 id 不同：
      // 前端右侧画面要拿它跟工具返回的 sessionId 对齐，缺了就只能永远收起面板
      // （真实事故：browser_open 成功、工具卡写「右侧已打开」，但画面不出现）。
      threadId: s.threadId,
      permissionMode: s.permissionMode,
      pendingApproval: Boolean(s.pendingApproval),
      // 生成状态只能由服务端给：页面刷新后前端 state.streams 全丢，
      // 只按本地内存判断会让「后台仍在生成的会话」看起来像空闲。
      running: isSessionRunning(s.id),
    }))));
    return;
  }
  if (req.method === "POST") {
    const body = parsedJsonOf<{ kind?: unknown; demo?: unknown; projectId?: unknown; title?: string; agentId?: unknown }>(req)!;
    // 新逻辑：{ kind: "agent" }（默认）/ { kind: "demo", demo: 1-4 } / { kind: "external", agentId }
    //         / { kind: "estate" }（房产 Agent，贝壳工具集）
    //         / { kind: "job" }（求职岗位 Agent，内置采集工具集）
    // 兼容旧调用：只传 { demo: N } 视为示例会话
    const kind = body.kind === "demo" || body.kind === "external" || body.kind === "estate"
      || body.kind === "job" || (!body.kind && isDemo(body.demo))
      ? (body.kind as "demo" | "external" | "estate" | "job")
      : "agent";
    const demo = isDemo(body.demo) ? body.demo : null;
    if (kind === "demo" && !demo) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "示例会话需要 demo: 1-4" }));
      return;
    }
    const projectId = typeof body.projectId === "string" && body.projectId ? body.projectId : getActiveProjectId();
    try {
      const session = createSession(
        kind, demo, projectId, body.title,
        typeof body.agentId === "string" ? body.agentId : null,
        userId,
        identity.deviceId,
      );
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ id: session.id, kind: session.kind, agentProfileId: session.agentProfileId, demo: session.demo, agentId: session.agentId, projectId: session.projectId, title: session.title, createdAt: session.createdAt, threadId: session.threadId }));
    } catch (err) {
      respondBadRequest(res, req, err);
    }
    return;
  }
}

export async function handleDeleteSession(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  id: string,
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const userId = identity.userId;
  const session = getSessionForUser(id, userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在或不属于当前用户" }));
    return;
  }
  await closeBrowserSession(session.threadId).catch(() => {});
  // 删除正在生成的会话：先中止后台运行，否则它跑完后会往已删除的会话里写 journal。
  stopRun(id);
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: deleteSession(id) }));
}

/** POST /api/sessions/:id/stop —— 显式停止该会话正在进行的生成。
 *  刷新页面不再等于取消，所以「停止」必须是独立且可寻址的动作：
 *  前端断连后仍能靠它中止后台运行，而不是等 detach 兜底超时。 */
export async function handleStopSession(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  id: string,
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const session = getSessionForUser(id, identity.userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在或不属于当前用户" }));
    return;
  }
  const stopped = stopRun(id);
  // 停止是「改世界」之外但审计价值高的动作：只记会话与结果，不落对话正文。
  writeAudit("sessions.stop", { sessionId: id, stopped });
  res.writeHead(stopped ? 200 : 409, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(stopped
    ? { ok: true, stopped: true }
    : { error: "该会话当前没有正在进行的生成", stopped: false }));
}

/** POST /api/sessions/:id/compact —— 压缩当前会话上下文（模型摘要 + 重建线程） */
export async function handleCompactSession(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, id: string): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const userId = identity.userId;
  const session = getSessionForUser(id, userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在或不属于当前用户" }));
    return;
  }
  try {
    const data = await compactSession(session);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...data }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** GET /api/sessions/:id/transcript —— 历史轮次回放（本地浏览器无该会话缓存时前端拉取重放） */
export async function handleTranscript(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  id: string,
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const userId = identity.userId;
  const session = getSessionForUser(id, userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在或不属于当前用户" }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({
    records: getTurnHistory(session),
    pendingApproval: Boolean(session.pendingApproval),
    // 刷新后前端 local stream 已丢：回放历史的同时告诉它这一轮还在后台跑，
    // 否则界面会显示「已完成」而服务端仍在生成。
    running: isSessionRunning(session.id),
  }));
}

/** POST /api/sessions/:id/permission —— 切换会话权限模式（只读 / 审批 / 自主 / 自动）
 *  安全边界动作：audit 记会话与模式，不落用户输入之外的敏感内容。 */
export async function handleSessionPermission(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  id: string
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const userId = identity.userId;
  const session = getSessionForUser(id, userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在或不属于当前用户" }));
    return;
  }
  const body = parsedJsonOf<{ mode?: unknown }>(req)!;
  if (!isPermissionMode(body.mode)) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: `mode 必须是 ${PERMISSION_MODES.join(" / ")} 之一` }));
    return;
  }
  updatePermissionMode(session, body.mode);
  writeAudit("permission.changed", { sessionId: session.id, mode: body.mode });
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: true, permissionMode: session.permissionMode }));
}

// ---------------------------------------------------------------------------
// F3 归档：导出 Markdown / 批量清理
// ---------------------------------------------------------------------------

const EXPORT_TOOL_RESULT_CHARS = 300; // 导出里单条工具结果的字符上限
const EXPORT_FILENAME_MAX = 40;       // 导出文件名里标题的最大长度

/** 单轮转 Markdown：用户原话 + 助手回答（token/ai_message 拼接）+ 工具调用摘要 */
function turnToMarkdown(record: TurnRecord): string {
  const lines: string[] = [];
  const time = new Date(record.startedAt).toLocaleString("zh-CN");
  lines.push(`### 🧑 用户 · ${time}`);
  lines.push("");
  lines.push(record.user || "（空消息）");
  lines.push("");
  // 工具调用摘要：按事件顺序配对（tool_call → 运行中，tool_result 填结果）
  const toolNames = new Map<string, string>();
  for (const ev of record.events) {
    if (ev.type === "tool_call" && ev.name) toolNames.set(ev.id, ev.name);
    if (ev.type === "tool_result") {
      const name = toolNames.get(ev.id) ?? "工具";
      const brief = String(ev.content ?? "").slice(0, EXPORT_TOOL_RESULT_CHARS);
      lines.push(`> 🔧 \`${name}\`：${brief}${String(ev.content ?? "").length > EXPORT_TOOL_RESULT_CHARS ? "…" : ""}`);
    }
  }
  const ai = record.events
    .filter((ev) => ev.type === "token")
    .map((ev) => (ev as { text: string }).text)
    .join("");
  const fallback = record.events
    .filter((ev) => ev.type === "ai_message")
    .map((ev) => (ev as { content: string }).content)
    .join("\n\n");
  const answer = (ai || fallback).trim();
  if (answer) {
    lines.push("");
    lines.push("### 🤖 助手");
    lines.push("");
    lines.push(answer);
  }
  return lines.join("\n");
}

/** GET /api/sessions/:id/export —— 导出为 Markdown 附件（任何编辑器可读） */
export async function handleExportSession(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  id: string,
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const userId = identity.userId;
  const session = getSessionForUser(id, userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在或不属于当前用户" }));
    return;
  }
  const records = getTurnHistory(session);
  const created = new Date(session.createdAt).toLocaleString("zh-CN");
  const header = [
    `# ${session.title}`,
    "",
    `- 类型：${session.kind}${session.demo ? `（示例 ${session.demo}）` : ""}`,
    `- 创建时间：${created}`,
    `- 对话轮数：${records.length}`,
    `- 权限模式：${session.permissionMode}`,
    "",
    "---",
    "",
  ].join("\n");
  const body = records.map(turnToMarkdown).join("\n\n---\n\n") || "_（该会话还没有对话记录）_";
  const markdown = header + body + "\n";

  // 文件名：中文走 RFC 5987（filename*=UTF-8''…），ASCII 兜底
  const safeTitle = session.title.replace(/[\\/:*?"<>|\r\n]/g, " ").trim().slice(0, EXPORT_FILENAME_MAX) || "会话";
  const asciiName = `session-${session.id.slice(0, 8)}.md`;
  res.writeHead(200, {
    "Content-Type": "text/markdown; charset=utf-8",
    "Content-Disposition": `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(`${safeTitle}.md`)}`,
  });
  res.end(markdown);
}

const CLEANUP_MIN_DAYS = 1;
const CLEANUP_MAX_DAYS = 365;

/** POST /api/sessions/cleanup {daysBefore} —— 批量清理创建超过 N 天的会话。
 *  删除走 deleteSession（journal 落 delete 行 + 持久检查点线程同步清理）；
 *  audit 记条数与天数，不记会话内容。 */
export async function handleCleanupSessions(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const userId = identity.userId;
  const body = parsedJsonOf<{ daysBefore?: unknown }>(req)!;
  const days = typeof body.daysBefore === "number" ? Math.floor(body.daysBefore) : NaN;
  if (!Number.isFinite(days) || days < CLEANUP_MIN_DAYS || days > CLEANUP_MAX_DAYS) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: `daysBefore 必须是 ${CLEANUP_MIN_DAYS}-${CLEANUP_MAX_DAYS} 之间的整数（天）` }));
    return;
  }
  const cutoff = Date.now() - days * 86_400_000;
  const victims: Session[] = listSessions(userId).filter((s) => s.createdAt < cutoff);
  for (const s of victims) {
    deleteSession(s.id);
    await closeBrowserSession(s.threadId).catch(() => {});
  }
  writeAudit("sessions.cleanup", { daysBefore: days, removed: victims.length });
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: true, removed: victims.length, daysBefore: days }));
}
