/**
 * ============================================================
 * routes/commands.ts — 用户自定义命令的 HTTP 接口
 * ============================================================
 * GET    /api/commands        列出全部命令（前端斜杠菜单与设置页共用）
 * POST   /api/commands        新增（重名拒绝）
 * PUT    /api/commands/:name  按原命令名编辑（允许改名）
 * DELETE /api/commands/:name  删除
 * 校验与持久化都在 server/commands.ts；这里只做 HTTP 形状与中文错误。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { parsedJsonOf } from "../middleware/http-body.js";
import { z } from "zod";

// 请求体 schema（终态声明）：形状与服务层 validate 的读取字段一致；「命令名不能为空」等
// 语义校验在服务层并被测试锁定，路由层不重复校验。
export const commandBodySchema = z.object({
  name: z.unknown().optional(), template: z.unknown().optional(), description: z.unknown().optional(),
}).passthrough();
import { createCommand, deleteCommand, listCommands, updateCommand } from "../commands.js";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export async function handleListCommands(res: ServerResponse): Promise<void> {
  sendJson(res, 200, { commands: await listCommands() });
}

export async function handleSaveCommand(res: ServerResponse, req: IncomingMessage): Promise<void> {
  // 解析上移到路由层 jsonRaw（M2 批次 5）：坏 JSON → onError 400，语义不变
  const payload = parsedJsonOf(req)!;
  try {
    const command = await createCommand(payload);
    sendJson(res, 200, { command, created: true, commands: await listCommands() });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleUpdateCommand(
  res: ServerResponse,
  req: IncomingMessage,
  originalName: string,
): Promise<void> {
  const payload = parsedJsonOf(req)!;
  try {
    const oldName = decodeURIComponent(originalName);
    const command = await updateCommand(oldName, payload);
    if (!command) {
      sendJson(res, 404, { error: `命令「${oldName}」不存在，可能已被删除` });
      return;
    }
    sendJson(res, 200, { command, commands: await listCommands() });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleDeleteCommand(res: ServerResponse, name: string): Promise<void> {
  try {
    const result = await deleteCommand(decodeURIComponent(name));
    if (!result.removed) {
      sendJson(res, 404, { error: `命令「${decodeURIComponent(name)}」不存在` });
      return;
    }
    sendJson(res, 200, { removed: true, commands: result.commands });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}
