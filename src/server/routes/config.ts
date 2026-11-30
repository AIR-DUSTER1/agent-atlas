/**
 * routes/config.ts — 供应商 / 模型 / 思考等级 / 网关探测路由
 * ============================================================
 * POST 语义统一「先 await 业务，再 writeHead」（失败才能正常回 4xx）；
 * 供应商/模型变更引起 activeChanged 时 bumpConfigVersion，让已建会话用新配置重建图。
 */
import { parsedJsonOf, respondBadRequest } from "../middleware/http-body.js";
import { z } from "zod";

// 请求体 schema（终态声明）：字段名与 settings-crud 各入参一致；「供应商名称不能为空」等
// 语义校验在服务层并被测试锁定，路由层只声明形状、不重复校验（agent-wiki M2 记录）。
export const providerBodySchema = z.object({
  name: z.unknown().optional(), baseURL: z.unknown().optional(), apiKey: z.unknown().optional(),
  protocol: z.unknown().optional(), models: z.unknown().optional(), model: z.unknown().optional(),
  modality: z.unknown().optional(), contextWindow: z.unknown().optional(),
}).passthrough();
export const modelBodySchema = z.object({
  name: z.unknown().optional(), label: z.unknown().optional(), modality: z.unknown().optional(),
  contextWindow: z.unknown().optional(), reasoning: z.unknown().optional(), dialect: z.unknown().optional(),
  level: z.unknown().optional(), custom: z.unknown().optional(), makeActive: z.unknown().optional(),
}).passthrough();
export const reasoningBodySchema = z.object({
  providerId: z.unknown().optional(), modelId: z.unknown().optional(),
  dialect: z.unknown().optional(), level: z.unknown().optional(), custom: z.unknown().optional(),
}).passthrough();
export const activateBodySchema = z.object({
  id: z.unknown().optional(), providerId: z.unknown().optional(), modelId: z.unknown().optional(),
}).passthrough();
export const gatewayModelsBodySchema = z.object({
  baseURL: z.unknown().optional(), apiKey: z.unknown().optional(),
  providerId: z.unknown().optional(), protocol: z.unknown().optional(),
}).passthrough();
import { config } from "../../config.js";
import {
  listProviders, getActiveId, getActiveModelId, addProvider, updateProvider, deleteProvider,
  activate, addModel, updateModel, deleteModel, setReasoning, listDialects, getReasoningState,
  fetchGatewayModelList, getContextWindowForActive, getActiveModelLabel, getActiveProviderStatus,
  hasActiveModelKey, refreshModelInfo, DEFAULT_CONTEXT_WINDOW,
} from "../settings.js";
import { bumpConfigVersion } from "../sessions.js";
import { currentUserContext } from "../middleware/user-context.js";
import { isPostgresBackend } from "../persistence/postgres.js";
import { DEMOS } from "../sessions.js";
import { writeAudit } from "../audit.js";
import { createContextWindowBudget } from "../../context-window.js";

/** 配置变更审计：只记 id/动作，不落 Key、baseURL 或模型清单全文 */
function auditConfig(action: string, detail: Record<string, unknown> = {}): void {
  writeAudit(`config.${action}`, detail);
}

/** 模型配置属于当前用户；只让该用户的会话图重建，不干扰其他用户。 */
function bumpCurrentUserConfigVersion(): void {
  // 文件后端只有一份全局供应商，任何设备切换都必须让共享配置版本前进。
  bumpConfigVersion(isPostgresBackend() ? currentUserContext()?.userId : undefined);
}

/** GET /api/config —— 模型/模式元信息（前端顶栏与设置页的状态源） */
export async function handleGetApiConfig(res: import("node:http").ServerResponse): Promise<void> {
  const active = getActiveProviderStatus();
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({
    mock: !active.hasKey,
    // 没有启用供应商时不要回传 .env 的模型默认值，避免前端伪造“默认供应商”。
    model: getActiveModelLabel(),
    baseURL: getActiveId() ? active.baseURL : "",
    protocol: active.protocol,
    hasKey: active.hasKey,
    keyMasked: active.keyMasked,
    providers: listProviders(),
    activeProviderId: getActiveId(),
    activeModelId: getActiveModelId(),
    // 当前启用模型的思考等级（方言 + 档位 + 该方言的全部档位），前端顶栏/设置页据此渲染
    reasoning: getReasoningState(),
    dialects: listDialects(),
    contextWindow: getContextWindowForActive() ?? DEFAULT_CONTEXT_WINDOW,
    contextBudget: createContextWindowBudget(getContextWindowForActive()),
    map: config.map,
    demos: DEMOS,
  }));
}

/** POST /api/config/providers —— 新增供应商 */
export async function handleAddProvider(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf(req)!;
  try {
    const { provider, activeChanged } = await addProvider(body);
    if (activeChanged) {
      bumpCurrentUserConfigVersion();
      void refreshModelInfo().catch(() => {});
    }
    auditConfig("provider.added", { providerId: provider.id, activeChanged });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, provider, activeChanged, mock: !hasActiveModelKey() }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** POST /api/config/providers/:id/models —— 给供应商添加模型 */
export async function handleAddModel(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, providerId: string): Promise<void> {
  const body = parsedJsonOf(req)!;
  try {
    const r = await addModel(providerId, body);
    if (r.activeChanged) {
      bumpCurrentUserConfigVersion();
      void refreshModelInfo().catch(() => {});
    }
    auditConfig("model.added", { providerId, modelId: r.model.id, created: r.created, activeChanged: r.activeChanged });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...r }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** POST /api/config/providers/:id/models/:mid —— 更新单个模型 */
export async function handleUpdateModel(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, providerId: string, modelId: string): Promise<void> {
  const body = parsedJsonOf(req)!;
  try {
    const r = await updateModel(providerId, modelId, body);
    if (r.activeChanged) {
      bumpCurrentUserConfigVersion();
      void refreshModelInfo().catch(() => {});
    }
    auditConfig("model.updated", { providerId, modelId, activeChanged: r.activeChanged });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...r }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** DELETE /api/config/providers/:id/models/:mid —— 删除单个模型 */
export async function handleDeleteModel(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, providerId: string, modelId: string): Promise<void> {
  try {
    const r = await deleteModel(providerId, modelId);
    if (r.activeChanged) {
      bumpCurrentUserConfigVersion();
      void refreshModelInfo().catch(() => {});
    }
    auditConfig("model.deleted", { providerId, modelId, activeChanged: r.activeChanged });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...r }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** POST /api/config/reasoning —— 只改思考等级 */
export async function handleSetReasoning(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf(req)!;
  try {
    const r = await setReasoning(body);
    if (r.activeChanged) bumpCurrentUserConfigVersion();
    auditConfig("reasoning.updated", { providerId: r.providerId, modelId: r.modelId, label: r.reasoningLabel });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...r, reasoning: getReasoningState() }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** POST /api/config/providers/:id —— 更新供应商 */
export async function handleUpdateProvider(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, providerId: string): Promise<void> {
  const body = parsedJsonOf(req)!;
  try {
    const { activeChanged } = await updateProvider(providerId, body);
    if (activeChanged) {
      bumpCurrentUserConfigVersion();
      void refreshModelInfo().catch(() => {});
    }
    auditConfig("provider.updated", { providerId, activeChanged });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, activeChanged, mock: !hasActiveModelKey(), model: getActiveModelLabel(), baseURL: getActiveProviderStatus().baseURL }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** DELETE /api/config/providers/:id —— 删除供应商 */
export async function handleDeleteProvider(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage, providerId: string): Promise<void> {
  try {
    const { activeChanged } = await deleteProvider(providerId);
    if (activeChanged) {
      bumpCurrentUserConfigVersion();
      void refreshModelInfo().catch(() => {});
    }
    auditConfig("provider.deleted", { providerId, activeChanged });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, activeChanged, mock: !hasActiveModelKey() }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** POST /api/config/activate —— 切换「供应商 × 模型」 */
export async function handleActivate(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf<{ id?: string; providerId?: string; modelId?: string }>(req)!;
  try {
    const r = await activate(body.providerId ?? body.id ?? "", body.modelId);
    if (r.activeChanged) {
      bumpCurrentUserConfigVersion();
      void refreshModelInfo().catch(() => {});
    }
    auditConfig("provider.activated", { providerId: body.providerId ?? body.id ?? "", modelId: body.modelId ?? null, activeChanged: r.activeChanged });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, ...r, mock: !hasActiveModelKey(), baseURL: getActiveProviderStatus().baseURL, reasoning: getReasoningState() }));
  } catch (err) {
    respondBadRequest(res, req, err);
  }
}

/** POST /api/models —— 拉取网关模型列表（兼「测试连接」，失败也 200 便于前端弹错误气泡） */
export async function handleModels(res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage): Promise<void> {
  const body = parsedJsonOf<{
    baseURL?: unknown; apiKey?: unknown; providerId?: unknown; protocol?: unknown;
  }>(req)!;
  try {
    const models = await fetchGatewayModelList({
      baseURL: typeof body.baseURL === "string" && body.baseURL.trim() ? body.baseURL : undefined,
      apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
      providerId: typeof body.providerId === "string" ? body.providerId : undefined,
      protocol: body.protocol,
    });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, models, contextWindow: getContextWindowForActive() ?? null }));
  } catch (err) {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
  }
}
