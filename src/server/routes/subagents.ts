/**
 * routes/subagents.ts — 子代理配置 CRUD 接口
 * ============================================================
 * GET    /api/subagents            列表 + 模型可用状态
 * POST   /api/subagents            新增运行时子代理
 * PATCH  /api/subagents/:id        编辑 / 启停
 * DELETE /api/subagents/:id        删除
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { parsedJsonOf } from "../middleware/http-body.js";
import { z } from "zod";

// 请求体 schema（终态声明）：形状与 createSubagent / updateSubagent 入参一致；
// 「名称」「用途说明」等语义校验在服务层；enabled 类型错误由路由与服务层双重拦截（同一文案）。
export const subagentBodySchema = z.object({
  name: z.unknown().optional(), description: z.unknown().optional(), enabled: z.unknown().optional(),
  model: z.unknown().optional(), routing: z.unknown().optional(),
}).passthrough();
import {
  createSubagent,
  deleteSubagent,
  getSubagentSettings,
  updateSubagent,
} from "../subagent-settings.js";
import { bumpConfigVersion } from "../sessions.js";
import { currentUserContext } from "../middleware/user-context.js";
import { isPostgresBackend } from "../persistence/postgres.js";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export function handleListSubagents(res: ServerResponse): void {
  const userId = isPostgresBackend() ? currentUserContext()?.userId : undefined;
  sendJson(res, 200, getSubagentSettings(userId));
}

/** 子代理目录属于当前用户；只重建该用户的会话图。 */
function bumpCurrentUserConfigVersion(): void {
  bumpConfigVersion(isPostgresBackend() ? currentUserContext()?.userId : undefined);
}

export async function handleCreateSubagent(
  res: ServerResponse,
  req: IncomingMessage,
): Promise<void> {
  try {
    const body = parsedJsonOf(req)! as Record<string, unknown>;
    const snapshot = await createSubagent(body);
    bumpCurrentUserConfigVersion();
    sendJson(res, 200, snapshot);
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleUpdateSubagent(
  res: ServerResponse,
  req: IncomingMessage,
  id: string,
): Promise<void> {
  try {
    const body = parsedJsonOf(req)! as Record<string, unknown>;
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      throw new Error("enabled 必须是布尔值");
    }
    const snapshot = await updateSubagent(id, body);
    bumpCurrentUserConfigVersion();
    sendJson(res, 200, snapshot);
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleDeleteSubagent(
  res: ServerResponse,
  id: string,
): Promise<void> {
  try {
    const snapshot = await deleteSubagent(id);
    bumpCurrentUserConfigVersion();
    sendJson(res, 200, snapshot);
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}
