/**
 * ============================================================
 * server/routes/tracing.ts — LangSmith 追踪设置接口
 * ============================================================
 * GET  /api/tracing  返回脱敏后的追踪配置与有效性
 * PUT  /api/tracing  保存追踪配置（Key 不传=保持，空串=清除）
 *
 * 该接口只改观测配置，不启动网络请求，也不把 API Key 回传浏览器。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { parsedJsonOf } from "../middleware/http-body.js";
import { z } from "zod";

// 请求体 schema（终态声明）：形状与 parseTraceInput 读取字段一致；
// 「LangSmith API Key 必须是字符串」等语义校验在服务层并被测试锁定。
export const tracingBodySchema = z.object({
  backend: z.unknown().optional(), apiKey: z.unknown().optional(), project: z.unknown().optional(),
  endpoint: z.unknown().optional(), agentId: z.unknown().optional(), agentEnvironment: z.unknown().optional(),
}).passthrough();
import { saveTraceSettings, traceSettingsSnapshot } from "../trace-settings.js";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export function handleGetTracing(res: ServerResponse): void {
  sendJson(res, 200, traceSettingsSnapshot());
}

export async function handleSaveTracing(res: ServerResponse, req: IncomingMessage): Promise<void> {
  try {
    const body = parsedJsonOf<Record<string, unknown>>(req)!;
    sendJson(res, 200, await saveTraceSettings(body));
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}