/**
 * ============================================================
 * routes/users.ts — 用户管理（admin 管理面，用户体系改造 U2）
 * ============================================================
 * GET    /api/users                       用户列表（含令牌摘要）
 * POST   /api/users                       创建用户（用户名/显示名/角色/初始密码）
 * PATCH  /api/users/:id                   禁用/启用/改角色/改显示名
 * POST   /api/users/:id/reset-password    重置密码 → 一次性临时密码
 * DELETE /api/users/:id                   软删除（status=disabled + 吊销令牌/设备）
 * GET    /api/users/:id/tokens            访问令牌列表
 * POST   /api/users/:id/tokens            创建访问令牌（明文只出现一次）
 * DELETE /api/users/:id/tokens/:tokenId   吊销令牌
 *
 * 权限：全部走 app.ts 的 isAdminOnlyApi 门禁（admin only）。
 * 文件模式：一律 404（单用户无管理面，见用户体系计划 §5.1）。
 * 守卫：不能禁用/删除自己；最后一个 active admin 不可禁用/删除/降级。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { parsedJsonOf } from "../middleware/http-body.js";
import { writeAudit } from "../audit.js";
import { clientIp } from "../security/rate-limit.js";
import { createHash } from "node:crypto";
import {
  bumpCredentialEpoch, createGuestPassword, createManagedUser, createUserToken, isLastActiveAdmin, listUserTokens, listUsers,
  resetUserPassword, revokeUserToken, revokeUserTokens, setMustChangePassword,
  setUserRole, setUserStatus, softDeleteUser, validateUsername, type AccountRole,
} from "../persistence/accounts.js";
import { userIdentityForRequest } from "../security/device.js";
import { isPostgresBackend } from "../persistence/postgres.js";
import { z } from "zod";

/**
 * 用户管理路由的请求 schema：形状门控 + 中文错误（此前缺字段会漏出 zod 英文默认消息）。
 * 业务约束（用户名规则、密码策略、最后一个管理员保护）仍在服务层并被测试锁定；
 * 缺失字段放行给 handler 的宽容提取 + validateUsername 走中文契约。
 */
export const createUserBodySchema = z.object({
  username: z.string({ error: "username 必须是文本" }).optional(),
  displayName: z.string({ error: "displayName 必须是文本" }).optional(),
  role: z.enum(["admin", "member"], { error: "role 只支持 admin / member" }).optional(),
  password: z.string({ error: "password 必须是文本" }).optional(),
}).passthrough();

export const updateUserBodySchema = z.object({
  status: z.enum(["active", "disabled"], { error: "status 只支持 active / disabled" }).optional(),
  role: z.enum(["admin", "member"], { error: "role 只支持 admin / member" }).optional(),
  mustChangePassword: z.boolean({ error: "mustChangePassword 必须是布尔值" }).optional(),
}).passthrough();

export const guestPasswordBodySchema = z.object({
  expiresInDays: z.number({ error: "expiresInDays 必须是数字" })
    .positive({ error: "expiresInDays 必须是正数" })
    .max(3650, { error: "有效期不能超过 3650 天" })
    .optional(),
}).passthrough();
export const createUserTokenBodySchema = z.object({
  label: z.string({ error: "label 必须是文本" }).optional(),
  expiresInDays: z.number({ error: "expiresInDays 必须是数字" })
    .positive({ error: "expiresInDays 必须是正数" }).optional(),
}).passthrough();

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}

function ipTag(ip: string): string {
  return createHash("sha256").update(ip).digest("hex").slice(0, 16);
}

function fileModeRejected(res: ServerResponse): void {
  sendJson(res, 404, { error: "当前为单用户模式（文件后端），没有用户管理面" });
}

function adminActionAudit(req: IncomingMessage, event: string, detail: Record<string, unknown>): void {
  writeAudit(event, { ip: ipTag(clientIp(req)), ...detail });
}

/** 纯判定：是否在对当前管理员执行禁用/降级；便于单测覆盖边界。 */
export function isSelfAdminMutation(
  actorId: string | undefined,
  targetId: string,
  body: Record<string, unknown>,
): boolean {
  const disablesSelf = body.status === "disabled";
  const demotesSelf = body.role === "member";
  return Boolean(actorId && actorId === targetId && (disablesSelf || demotesSelf));
}

/** 防止管理员通过禁用或降级自己制造即时失去管理权的状态。 */
export function selfAdminMutationRejected(
  req: IncomingMessage,
  res: ServerResponse,
  targetId: string,
  body: Record<string, unknown>,
): boolean {
  if (!isSelfAdminMutation(userIdentityForRequest(req)?.userId, targetId, body)) return false;
  sendJson(res, 409, { error: "不能禁用或降级当前登录的管理员；请由另一个管理员操作" });
  return true;
}

export async function handleListUsers(res: ServerResponse): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  sendJson(res, 200, { users: await listUsers() });
}

export async function handleCreateUser(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  // 请求由路由层 jsonBody(schema) 校验并缓存：坏 JSON / 字段类型错误统一 400
  const body = parsedJsonOf<Record<string, unknown>>(req)!;
  const username = typeof body.username === "string" ? body.username.trim() : "";
  const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const role: AccountRole = body.role === "admin" ? "admin" : "member";
  const usernameError = validateUsername(username);
  if (usernameError) { sendJson(res, 400, { error: usernameError }); return; }
  if (!displayName) { sendJson(res, 400, { error: "缺少显示名；显示名用于界面展示" }); return; }
  if (!password) { sendJson(res, 400, { error: "缺少初始密码；用户首登时会被要求修改" }); return; }
  try {
    const user = await createManagedUser({ username, displayName, role, password });
    adminActionAudit(req, "user_created", { userId: user.userId, role: user.role });
    sendJson(res, 200, { user });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    sendJson(res, message.includes("重复") || message.includes("duplicate") ? 409 : 400, { error: message });
  }
}

export async function handleUpdateUser(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  // 请求由路由层 jsonBody(schema) 校验并缓存：坏 JSON / 字段类型错误统一 400
  const body = parsedJsonOf<Record<string, unknown>>(req)!;
  const targetId = id;
  if (selfAdminMutationRejected(req, res, targetId, body)) return;
  const wantsDisable = body.status === "disabled";
  const wantsDemote = body.role === "member";
  if ((wantsDisable || (body.role !== undefined && wantsDemote)) && await isLastActiveAdmin(targetId)) {
    sendJson(res, 409, { error: "这是最后一个可用的管理员，不能禁用或降级；请先创建另一个管理员" });
    return;
  }
  try {
    if (body.status !== undefined) {
      if (body.status !== "active" && body.status !== "disabled") {
        sendJson(res, 400, { error: "status 只能是 active 或 disabled" });
        return;
      }
      await setUserStatus(targetId, body.status);
      adminActionAudit(req, body.status === "disabled" ? "user_disabled" : "user_enabled", { userId: targetId });
    }
    if (body.role !== undefined) {
      if (body.role !== "admin" && body.role !== "member") {
        sendJson(res, 400, { error: "role 只能是 admin 或 member" });
        return;
      }
      await setUserRole(targetId, body.role);
      adminActionAudit(req, "user_role_changed", { userId: targetId, role: body.role });
    }
    if (body.mustChangePassword !== undefined) {
      if (typeof body.mustChangePassword !== "boolean") {
        sendJson(res, 400, { error: "mustChangePassword 必须是布尔值" });
        return;
      }
      await setMustChangePassword(targetId, body.mustChangePassword);
    }
    sendJson(res, 200, { ok: true });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleCreateGuestPassword(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  const body = parsedJsonOf<Record<string, unknown>>(req)!;
  const days = typeof body.expiresInDays === "number" && Number.isFinite(body.expiresInDays) && body.expiresInDays > 0
    ? body.expiresInDays
    : 7;
  try {
    const result = await createGuestPassword(id, days);
    adminActionAudit(req, "user_guest_password_created", { userId: id, expiresAt: result.expiresAt.toISOString() });
    sendJson(res, 200, { tempPassword: result.tempPassword, expiresAt: result.expiresAt.toISOString(), mustChangePassword: true });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleResetUserPassword(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  // 允许重置最后一个管理员的密码（丢了密码必须有人能救回来）；禁用/删除才有守卫。
  try {
    const tempPassword = await resetUserPassword(id);
    // 重置密码 = 凭据变更：必须推进 credential_epoch 并吊销访问令牌，否则旧会话/
    // 设备 Cookie 仍有效（审核报告已核实）。会话由 assertFreshCredentials 按 epoch 拦截。
    await bumpCredentialEpoch(id);
    await revokeUserTokens(id);
    adminActionAudit(req, "user_password_reset", { userId: id });
    sendJson(res, 200, { tempPassword, mustChangePassword: true });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleDeleteUser(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  if (userIdentityForRequest(req)?.userId === id) {
    sendJson(res, 409, { error: "不能删除当前登录的用户；请由另一个管理员操作" });
    return;
  }
  if (await isLastActiveAdmin(id)) {
    sendJson(res, 409, { error: "这是最后一个可用的管理员，不能删除；请先创建另一个管理员" });
    return;
  }
  try {
    await softDeleteUser(id);
    adminActionAudit(req, "user_deleted", { userId: id });
    sendJson(res, 200, { ok: true, dataRetained: true });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleListUserTokens(res: ServerResponse, id: string): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  sendJson(res, 200, { tokens: await listUserTokens(id) });
}

export async function handleCreateUserToken(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  // 请求由路由层 jsonBody(schema) 校验并缓存：坏 JSON / 字段类型错误统一 400
  const body = parsedJsonOf<Record<string, unknown>>(req)!;
  const label = typeof body.label === "string" ? body.label : "";
  let expiresAt: Date | null = null;
  if (typeof body.expiresInDays === "number" && Number.isFinite(body.expiresInDays) && body.expiresInDays > 0) {
    expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000);
  }
  try {
    const token = await createUserToken(id, label, expiresAt);
    adminActionAudit(req, "user_token_created", { userId: id });
    sendJson(res, 200, { token, note: "访问令牌只显示一次；请通过安全渠道交给用户。" });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}

export async function handleRevokeUserToken(req: IncomingMessage, res: ServerResponse, id: string, tokenId: string): Promise<void> {
  if (!isPostgresBackend()) { fileModeRejected(res); return; }
  try {
    await revokeUserToken(id, tokenId);
    adminActionAudit(req, "user_token_revoked", { userId: id, tokenId });
    sendJson(res, 200, { ok: true });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
}
