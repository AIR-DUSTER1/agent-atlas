/**
 * routes/rag.ts — 外部知识库（RAG）路由：配置 / 测试 / 入库 / 检索 / 删文档 / 清空
 * ============================================================
 * 真实的向量存储与 embedding 由外部服务完成（契约见 src/server/rag.ts）；
 * getRagPublic 是 async 导出函数，**必须 await** 再 stringify（§5.5 老 JSON 坑）。
 */
import { parsedJsonOf, respondBadRequest, BodyTooLargeError } from "../middleware/http-body.js";
import { z } from "zod";

// 请求体 schema（终态声明）：形状与 rag.ts 服务入参一致；连接/路径授权等语义校验在服务层。
export const ragConfigBodySchema = z.object({
  baseURL: z.unknown().optional(), apiKey: z.unknown().optional(),
  collection: z.unknown().optional(), topK: z.unknown().optional(),
}).passthrough();
export const ragTestBodySchema = z.object({
  baseURL: z.unknown().optional(), apiKey: z.unknown().optional(),
}).passthrough();
export const ragIngestBodySchema = z.object({
  path: z.unknown().optional(), name: z.unknown().optional(), content: z.unknown().optional(),
}).passthrough();
export const ragSearchBodySchema = z.object({
  query: z.unknown().optional(), topK: z.unknown().optional(),
}).passthrough();
// clear 不读请求体：空形状 schema 保留 2MB 与 JSON 有效性防线
export const ragClearBodySchema = z.object({}).passthrough();
import { getRagPublic, saveRagConfig, testRagConnection, searchRag, ingestFolder, ingestText, deleteRagDoc, clearRag } from "../rag.js";

export async function handleGetRag(res: import("node:http").ServerResponse): Promise<void> {
  const rag = await getRagPublic();
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(rag));
}

export async function handleSaveRagConfig(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf<{ baseURL?: string; apiKey?: unknown; collection?: unknown; topK?: unknown }>(req)!;
  try {
    const rag = await saveRagConfig({ ...body, baseURL: body.baseURL ?? "" });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, rag }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

export async function handleTestRag(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf<{ baseURL?: string; apiKey?: unknown }>(req)!;
  try {
    const r = await testRagConnection({
      baseURL: typeof body.baseURL === "string" && body.baseURL.trim() ? body.baseURL : undefined,
      apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
    });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(r));
  } catch (err) {
    if (err instanceof BodyTooLargeError) respondBadRequest(res, req, err);
    else {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  }
}

export async function handleIngest(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf<{ path?: string; name?: string; content?: string }>(req)!;
  try {
    let summary: unknown;
    if (typeof body.path === "string" && body.path.trim()) {
      summary = await ingestFolder(body.path); // 文件夹扫描批量入库（授权路径内）
    } else if (typeof body.content === "string" && typeof body.name === "string") {
      await ingestText(body.name, body.content, "手动粘贴");
      summary = { ingested: 1 };
    } else {
      throw new Error("需要 path（文件夹扫描入库）或 name + content（文本入库）");
    }
    const rag = await getRagPublic();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, summary, rag }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

export async function handleRagSearch(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf<{ query?: string; topK?: number }>(req)!;
  try {
    const r = await searchRag(body.query ?? "", body.topK);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...r }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

export async function handleDeleteRagDoc(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, id: string): Promise<void> {
  try {
    const rag = await deleteRagDoc(id);
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, rag }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

export async function handleClearRag(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  try {
    const rag = await clearRag();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, rag }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}
