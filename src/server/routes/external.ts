/**
 * routes/external.ts — 外部 Agent 接入路由（列表 / 接入 / 更新 / 删除）
 * ============================================================
 * 高危变更全部走 audit（external.* 在 external.ts 内落审计），本路由只管回包。
 */
import { parsedJsonOf, respondBadRequest } from "../middleware/http-body.js";
import { z } from "zod";

// 请求体 schema（终态声明）：形状与 addExternalAgent / updateExternalAgent 入参一致；
// 「url 不能为空」等语义校验在服务层。此前 handler 在 jsonBody 中间件已消费请求流后
// 再次 readBody —— 已结束的流上监听永不触发，POST 会挂死；现统一读路由层缓存。
export const externalAgentBodySchema = z.object({
  url: z.unknown().optional(), name: z.unknown().optional(), command: z.unknown().optional(),
  args: z.unknown().optional(), passCredentials: z.unknown().optional(),
}).passthrough();
export const externalAgentUpdateBodySchema = z.object({
  name: z.unknown().optional(), command: z.unknown().optional(),
  args: z.unknown().optional(), passCredentials: z.unknown().optional(),
}).passthrough();
import { listExternalAgents, addExternalAgent, updateExternalAgent, deleteExternalAgent } from "../external.js";

export async function handleListExternalAgents(res: import("node:http").ServerResponse): Promise<void> {
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ agents: listExternalAgents() }));
}

export async function handleAddExternalAgent(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf<{
    url?: string; name?: string; command?: string; args?: unknown; passCredentials?: unknown;
  }>(req)!
  try {
    const r = await addExternalAgent(body);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...r, agents: listExternalAgents() }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

export async function handleUpdateExternalAgent(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, id: string): Promise<void> {
  const body = parsedJsonOf<{
    name?: string; command?: string; args?: unknown; passCredentials?: unknown;
  }>(req)!
  try {
    const agent = await updateExternalAgent(id, body);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, agent }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

export async function handleDeleteExternalAgent(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, id: string): Promise<void> {
  try {
    await deleteExternalAgent(id);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, agents: listExternalAgents() }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}
