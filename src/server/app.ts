/**
 * ============================================================
 * app.ts — Hono 应用外壳（框架迁移 M1：行为不变）
 * ============================================================
 * 职责：把 index.ts 平移前的请求处理拆成「Hono 中间件栈 + legacy 分发」。
 *  - 横切层逐个包成 middleware（rawGate：门禁函数仍直接写原生 res，返回 false
 *    表示已应答，外壳以 x-hono-already-sent 标记让适配器不再写响应）；
 *  - 认证端点与 /metrics 提前挂载（顺序语义：它们豁免 verifyRequestAuth 门禁）；
 *  - M2 完成后全部路由已原生挂载；catch-all 只剩静态文件与 404 兜底。
 * 迁移纪律：M1 只换挂载点、不改任何门禁逻辑与响应形状；M2 起逐批把门禁与路由
 * 原生化（zValidator + Hono Response），每批以 server.test.ts 不改断言直绿为门。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import { HTTPException } from "hono/http-exception";
import type { HttpBindings } from "@hono/node-server";
import {
  assertFreshCredentials, assertPasswordChangeAllowed, handleAuthLogin, handleAuthLogout,
  handleAuthMe, handleAuthPassword, handleAuthRenew, handleAuthStatus, handleClearLocalLock,
  handleLocalLockStatus, handlePasswordLogin, handleSetLocalLock,
} from "./routes/auth.js";
import { verifyMetricsAuth, verifyRequestAuth } from "./middleware/auth.js";
import { authFailureLimiter, clientIp } from "./security/rate-limit.js";
import {
  adoptBearerIdentity, ensureDeviceIdentity, ensureDeviceSession, isAdminRequest,
  requireDeviceIdentity, userIdentityForRequest,
} from "./security/device.js";
import { applySecurityHeaders, checkSameOrigin, originRejectFields, respondForbidden, respondUnauthorized } from "./middleware/http-guard.js";
import { writeAudit } from "./audit.js";
import { log, newRequestId } from "./logging.js";
import { handleHealthz, handleReadyz } from "./health.js";
import { handleClientError, handleDiagnostics, handleMetrics, handleVersion } from "./routes/observability.js";
import { handleStats } from "./routes/stats.js";
import { isPostgresBackend } from "./persistence/postgres.js";
import { ensureProjectsLoaded } from "./projects.js";
import { ensureModelSettingsLoaded } from "./settings.js";
import { ensureSubagentSettingsLoaded } from "./subagent-settings.js";
import { ensureUserSessions, getSessionByThreadForUser } from "./sessions.js";
import { enterUserContext, localUserContext } from "./middleware/user-context.js";
import { incCounter, incGauge, metricPath, observeHistogram } from "./observability/metrics.js";
import { lifecycle } from "./lifecycle.js";
import { BodyTooLargeError, respondBadRequest } from "./middleware/http-body.js";
import { serveStatic } from "./static.js";
import {
  activateBodySchema, gatewayModelsBodySchema, modelBodySchema, providerBodySchema, reasoningBodySchema,
} from "./routes/config.js";
import {
  handleActivate, handleAddModel, handleAddProvider, handleDeleteModel, handleDeleteProvider,
  handleGetApiConfig, handleModels, handleSetReasoning, handleUpdateModel, handleUpdateProvider,
} from "./routes/config.js";
import { handleGetTracing, handleSaveTracing } from "./routes/tracing.js";
import { tracingBodySchema } from "./routes/tracing.js";
import {
  handleDeleteCommand, handleListCommands, handleSaveCommand, handleUpdateCommand,
} from "./routes/commands.js";
import { commandBodySchema } from "./routes/commands.js";
import {
  handleDeleteSkill, handleImportSkills, handleListSkills, handleSaveSkill, handleSetSkillEnabled,
} from "./routes/skills.js";
import { skillBodySchema, skillImportBodySchema } from "./routes/skills.js";
import {
  handleDeleteMcp, handleImportMcp, handleListMcp, handleSaveMcp, handleSetMcpEnabled,
  handleTestMcp, handleUpdateMcp,
} from "./routes/mcp.js";
import { mcpImportBodySchema, mcpServerBodySchema, mcpToggleBodySchema } from "./routes/mcp.js";
import { refreshMcpTools } from "./mcp-refresh.js";
import { handleCreateBackup, handleListBackups, handleRestoreBackup } from "./routes/backup.js";
import { restoreBodySchema } from "./routes/backup.js";
import {
  createUserBodySchema, createUserTokenBodySchema, guestPasswordBodySchema, handleCreateGuestPassword,
  handleCreateUser, handleCreateUserToken, handleDeleteUser, handleListUserTokens, handleListUsers, handleResetUserPassword,
  handleRevokeUserToken, handleUpdateUser, updateUserBodySchema,
} from "./routes/users.js";
import {
  handleCleanupSessions, handleCompactSession, handleDeleteSession, handleExportSession,
  handleSessionPermission, handleSessions, handleStopSession, handleTranscript,
} from "./routes/sessions.js";
import {
  createSessionBodySchema, permissionBodySchema, sessionOpBodySchema,
} from "./routes/sessions.js";
import { handleListPlugins, handleSetPluginEnabled } from "./routes/plugins.js";
import { pluginEnabledBodySchema } from "./routes/plugins.js";
import { handleGetRouting, handleSaveRouting, handleTestRouting } from "./routes/routing.js";
import { routingBodySchema, routingTestBodySchema } from "./routes/routing.js";
import {
  handleCreateSubagent, handleDeleteSubagent, handleListSubagents, handleUpdateSubagent,
} from "./routes/subagents.js";
import { subagentBodySchema } from "./routes/subagents.js";
import {
  handleAddProject, handleDeleteProject, handleListProjects, handlePickProjectDirectory,
  handleRefreshProject, handleSetActiveProject,
} from "./routes/projects.js";
import { activeProjectBodySchema, addProjectBodySchema } from "./routes/projects.js";
import { handleFsList, handleFsOpenRemote, handleFsRead, handleFsSearch, handleUpload } from "./routes/files.js";
import {
  fsListBodySchema, fsOpenRemoteBodySchema, fsReadBodySchema, fsSearchBodySchema, uploadBodySchema,
} from "./routes/files.js";
import {
  handleClearRag, handleDeleteRagDoc, handleGetRag, handleIngest, handleRagSearch,
  handleSaveRagConfig, handleTestRag,
} from "./routes/rag.js";
import {
  ragClearBodySchema, ragConfigBodySchema, ragIngestBodySchema, ragSearchBodySchema, ragTestBodySchema,
} from "./routes/rag.js";
import { handleEstateExport, handleGetBeikeInstall, handleGetEstate, handleSaveBeikeKey, handleStartBeikeInstall, handleStartBeikeLogin } from "./routes/estate.js";
import { beikeKeyBodySchema, beikeOpBodySchema } from "./routes/estate.js";
import { handleGetJob, handleJobBrowserNavigate, handleJobBrowserOperate, handleJobBrowserScreenshot, handleJobBrowserView, handleJobDiagnose, handleJobDoctor, handleJobLogin, handleSaveJob } from "./routes/job.js";
import { jobConfigBodySchema, jobNavigateBodySchema, jobOperateBodySchema, jobPlatformBodySchema } from "./routes/job.js";
import {
  handleBrowserClose, handleBrowserControl, handleBrowserEnsure, handleBrowserNavigate, handleBrowserOperate, handleBrowserScreenshot, handleBrowserState, handleBrowserStatus,
} from "./routes/browser-use.js";
import { browserCloseBodySchema, browserControlBodySchema, browserEnsureBodySchema, browserNavigateBodySchema, browserOperateBodySchema } from "./routes/browser-use.js";
import { chatBodySchema, handleChat, handleResume, resumeBodySchema } from "./routes/chat.js";
import { handleStaticMap } from "./map-static.js";
import {
  handleAddExternalAgent, handleDeleteExternalAgent, handleListExternalAgents, handleUpdateExternalAgent,
} from "./routes/external.js";
import { externalAgentBodySchema, externalAgentUpdateBodySchema } from "./routes/external.js";
import { parsedJsonOf } from "./middleware/http-body.js";
import { jsonBody } from "./validation.js";
import {
  handleGetMemoryConfig, handleMemoryStatus, handleReindexMemory, handleTestEmbeddingMemory,
  handleTestMemory, handleUpdateMemoryConfig,
} from "./routes/memory.js";
import { memoryConfigBodySchema, memoryReindexBodySchema } from "./routes/memory.js";
import {
  handleConfirmMemory, handleDeleteMemory, handleExportMemories, handleImportMemories,
  handleListMemories, handleListMemoryCandidates, handleRejectMemory,
} from "./routes/memories.js";
import { memoriesImportBodySchema } from "./routes/memories.js";
import { AUTH_ENABLED, EXPOSED_NOAUTH_ERR, LOOPBACK_HOST, PORT } from "./middleware/http-context.js";

// 「响应已直写」标记统一在 already-sent.ts（M2 的 validation.ts 也要用）。
import { alreadySent } from "./middleware/already-sent.js";
import { asServerResponse, CapturingResponse, SseResponseCapture } from "./middleware/response-capture.js";

type RawGate = (req: IncomingMessage, res: ServerResponse, pathname: string) => boolean | Promise<boolean>;

/**
 * 把「(req, res) => boolean | Promise<boolean>」形态的既有门禁包成 Hono middleware。
 * 返回 false = 门禁已写响应（4xx/503），链路短路；true = 继续 next()。
 */
function rawGate(gate: RawGate): MiddlewareHandler {
  return async (c, next) => {
    const pathname = c.req.path;
    const ok = await gate(c.env.incoming, c.env.outgoing, pathname);
    if (!ok) return alreadySent();
    await next();
  };
}

/**
 * 控制面（插件/MCP/技能/备份/用户管理/诊断）只允许管理员操作；
 * 模型供应商改为每个用户独立配置，不再命中管理员门禁。
 *
 * 之前用 `startsWith("/api/xxx/")` 做前缀匹配，导致「挂载点不带尾斜杠」的
 * `PUT /api/routing`、`POST /api/subagents`、`POST /api/restore` 全部漏网
 * （审核报告 P0-1）。这里改成「方法 + 路径模板」精确表：`:id` 只匹配单段，
 * `:rest*` 匹配零或多段，避免前缀比较把 `/api/routing<anything>` 一并放进来。
 */
interface AdminApiRule {
  readonly methods: readonly string[];
  /** 以 `/` 分隔的模板；段值 `:id` 表示任意非空单段。 */
  readonly segments: readonly string[];
}

const ADMIN_API_RULES: readonly AdminApiRule[] = [
  // 用户体系：全部方法
  { methods: ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"], segments: ["api", "users"] },
  { methods: ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"], segments: ["api", "users", ":id"] },
  { methods: ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"], segments: ["api", "users", ":id", "reset-password"] },
  { methods: ["POST"], segments: ["api", "users", ":id", "guest-password"] },
  { methods: ["GET", "HEAD", "POST", "PATCH", "PUT", "DELETE"], segments: ["api", "users", ":id", "tokens"] },
  { methods: ["DELETE"], segments: ["api", "users", ":id", "tokens", ":tokenId"] },
  // 目录选择与远程根：控制面动作
  { methods: ["POST"], segments: ["api", "fs", "open-remote"] },
  { methods: ["POST"], segments: ["api", "projects", "pick-directory"] },
  // 插件 / 技能 / 命令 / MCP：全局共享配置（技能正文会注入所有用户）
  { methods: ["PATCH"], segments: ["api", "plugins", ":id"] },
  { methods: ["POST", "PATCH", "DELETE"], segments: ["api", "skills", ":rest*"] },
  { methods: ["POST", "PUT", "PATCH", "DELETE"], segments: ["api", "commands", ":rest*"] },
  { methods: ["POST", "PATCH", "PUT", "DELETE"], segments: ["api", "mcp", ":rest*"] },
  // 路由：进程级全局配置；子代理改为用户级配置，允许非管理员管理自己的目录。
  { methods: ["GET", "HEAD", "POST", "PUT"], segments: ["api", "routing"] },
  { methods: ["POST"], segments: ["api", "routing", "test"] },
  // 记忆 / RAG / 外部 Agent / 追踪 / 诊断：全局数据面
  { methods: ["GET", "HEAD", "PUT", "POST"], segments: ["api", "memory", "config"] },
  { methods: ["POST"], segments: ["api", "memory", "test"] },
  { methods: ["POST"], segments: ["api", "memory", "embedding", "test"] },
  { methods: ["POST"], segments: ["api", "memory", "reindex"] },
  { methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"], segments: ["api", "rag"] },
  { methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"], segments: ["api", "rag", ":rest*"] },
  { methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"], segments: ["api", "external-agents", ":rest*"] },
  { methods: ["GET", "HEAD", "PUT"], segments: ["api", "tracing"] },
  { methods: ["GET", "HEAD"], segments: ["api", "diagnostics", ":rest*"] },
  // 备份与恢复：整体覆盖实例状态
  { methods: ["GET", "HEAD", "POST"], segments: ["api", "backup"] },
  { methods: ["POST"], segments: ["api", "restore"] },
  // 求职 / 房产的凭证与安装：写服务器级数据
  { methods: ["POST"], segments: ["api", "estate", "install"] },
  { methods: ["POST"], segments: ["api", "estate", "login"] },
  { methods: ["POST"], segments: ["api", "estate", "key"] },
  { methods: ["PUT", "POST"], segments: ["api", "job"] },
  { methods: ["POST"], segments: ["api", "job", ":rest*"] },
];

/** 单段通配：`:id` 匹配任意非空段；末尾 `:rest*` 匹配零或多段。 */
function matchAdminRule(pathname: string, rule: AdminApiRule): boolean {
  const parts = pathname.split("/").filter(Boolean);
  for (let i = 0; i < rule.segments.length; i++) {
    const seg = rule.segments[i]!;
    if (seg === ":rest*") return true;
    if (i >= parts.length) return false;
    if (seg === ":id") continue;
    if (seg !== parts[i]) return false;
  }
  return parts.length === rule.segments.length;
}

/** 导出给守门测试：每条写路由都必须显式命中一张规则表。 */
export function isAdminOnlyApi(pathname: string, method: string | undefined): boolean {
  const m = (method ?? "GET").toUpperCase();
  return ADMIN_API_RULES.some((rule) => rule.methods.includes(m) && matchAdminRule(pathname, rule));
}

interface RequestLogState {
  requestId: string;
  startedAt: number;
  tracked: boolean;
  sessionId?: string;
  /** app.onError 写响应时记录的真实状态码；finally 记账用它（raw res 尚未 writeHead） */
  errorStatus?: number;
}

type AppEnv = { Bindings: HttpBindings; Variables: { requestLog: RequestLogState } };
type AppContext = Context<AppEnv>;

export function createApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /** 把仍使用原生 ServerResponse 的 handler 收束为 Hono Response。 */
  const captured = (fn: (c: AppContext) => Promise<void> | void) => async (c: AppContext): Promise<Response> => {
    const capture = new CapturingResponse();
    const original = c.env.outgoing;
    (c.env as { outgoing: import("node:http").ServerResponse }).outgoing = asServerResponse(capture);
    try {
      await fn(c);
      return capture.toResponse();
    } finally {
      (c.env as { outgoing: import("node:http").ServerResponse }).outgoing = original;
    }
  };

  /** SSE 适配：先识别错误响应，再交给 Hono streamSSE；不会把事件流缓冲成普通 JSON。 */
  const streamed = (fn: (c: AppContext, req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
    async (c: AppContext): Promise<Response> => {
      const capture = new SseResponseCapture();
      const response = asServerResponse(capture);
      const task = Promise.resolve()
        .then(() => fn(c, c.env.incoming, response))
        .catch((err: unknown) => {
          if (!capture.headersSent) {
            respondBadRequest(response, c.env.incoming, err);
          } else if (!capture.writableEnded) {
            response.end();
          }
        });
      await capture.ready;
      if (!capture.isSse) {
        await task;
        return capture.toResponse();
      }
      for (const [name, value] of capture.headers) c.header(name, value);
      return streamSSE(c, async (stream) => {
        stream.onAbort(() => capture.abort());
        for await (const chunk of capture.drain()) await stream.write(chunk);
        await task;
      });
    };

  // ── 1. 请求上下文：X-Request-Id、计时、错误映射、记账（最外层 try/catch/finally）──
  app.use("*", async (c, next) => {
    const req = c.env.incoming;
    const res = c.env.outgoing;
    const requestId = newRequestId();
    res.setHeader("X-Request-Id", requestId);
    const startedAt = Date.now();
    const pathname = c.req.path;
    const state: RequestLogState = { requestId, startedAt, tracked: false };
    c.set("requestLog", state);
    // 注意：Hono 的 compose 会把 handler / 门禁抛出的错误直接交给 app.onError，
    // 不会穿透中间件的 try/catch；错误映射全部在 onError（见下方），这里只做记账。
    await next();
    {
      // 在中间件链完全退出后记账（而不是 res 的 close）：SSE 被 shutdown abort 时，
      // close 可能早于 streamToClient 的 finally 落 journal，会让优雅退出提前 flush。
      const durationMs = Date.now() - startedAt;
      const status = state.errorStatus ?? res.statusCode;
      incCounter("agent_http_requests_total", {
        method: req.method ?? "UNKNOWN",
        status,
        path: metricPath(pathname),
      });
      observeHistogram("agent_http_request_duration_milliseconds", durationMs, {
        method: req.method ?? "UNKNOWN",
        status,
        path: metricPath(pathname),
      });
      if (state.tracked) {
        lifecycle.endRequest();
        incGauge("agent_http_inflight_requests", {}, -1);
        log(pathname.startsWith("/api/") ? "info" : "debug", "http_request", {
          requestId,
          method: req.method,
          path: pathname,
          status,
          durationMs,
          sessionId: state.sessionId,
        });
      }
    }
  });

  // ── 1b. 错误映射（app.onError）：与平移前 handler 的 catch 语义逐字一致 ──
  // 请求体超限 → 413；坏 JSON → 400；其余 → 500 JSON。响应直写原生 res。
  app.onError((err, c) => {
    const req = c.env.incoming;
    const res = c.env.outgoing;
    const state = c.get("requestLog");
    // 请求体超限：统一 413 + 断开连接（readBody 已 pause 数据流，不会有残留累积）
    if (err instanceof BodyTooLargeError) {
      respondBadRequest(res, req, err);
      state.errorStatus = res.statusCode;
      return alreadySent();
    }
    // 请求体不是合法 JSON（各路由直接 JSON.parse(readBody)）：客户端问题 → 400，
    // 不应落到 500（500 会误导「服务端故障」，也让压测把坏请求算成服务错误）
    if (err instanceof HTTPException && err.status >= 400 && err.status < 500) {
      const message = err.status === 400 || err.message.includes("Malformed JSON") ? "请求体不是合法的 JSON" : err.message;
      if (!res.headersSent) {
        res.writeHead(err.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: message }));
      } else res.end();
      state.errorStatus = res.statusCode;
      return alreadySent();
    }
    if (err instanceof SyntaxError) {
      if (!res.headersSent) respondBadRequest(res, req, new Error("请求体不是合法的 JSON"));
      else res.end();
      state.errorStatus = res.statusCode;
      return alreadySent();
    }
    const message = err instanceof Error ? err.message : String(err);
    log("error", "request_failed", { requestId: state.requestId, method: req.method, path: c.req.path, message });
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    }
    res.end(JSON.stringify({ error: message }));
    state.errorStatus = 500;
    return alreadySent();
  });

  // ── 2. 安全响应头 + API 禁缓存 ──
  app.use("*", async (c, next) => {
    const res = c.env.outgoing;
    // API 响应一律禁缓存（GET /api/config 等被浏览器缓存会造成状态不同步）
    if (c.req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    // Phase 1 安全响应头（nosniff / no-referrer / DENY 嵌入 / CSP），对所有路径生效
    applySecurityHeaders(res);
    await next();
  });

  // ── 3. 健康检查（免认证：部署探针无凭据可达；只回版本/布尔值，无路径与 Key）──
  // 平移前位于 lifecycle 门禁之前，且 beginRequest 不计数（tracked=false 只记指标）。
  app.get("/healthz", captured(async (c) => { await handleHealthz(c.env.outgoing); }));
  app.get("/readyz", captured(async (c) => { await handleReadyz(c.env.outgoing); }));

  // ── 4. 优雅退出门禁：不再接新业务（探针除外），明确 503 ──
  app.use("*", async (c, next) => {
    if (!lifecycle.beginRequest()) {
      const res = c.env.outgoing;
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8", Connection: "close" });
      res.end(JSON.stringify({ error: "服务正在关闭，请稍后重试" }));
      log("warn", "request_rejected", { requestId: c.get("requestLog").requestId, method: c.env.incoming.method, path: c.req.path });
      return alreadySent();
    }
    c.get("requestLog").tracked = true;
    incGauge("agent_http_inflight_requests");
    await next();
  });

  // ── 5. 同源检查（仅 /api/*；登录页也必须只允许从本站发起）──
  app.use("/api/*", async (c, next) => {
    const req = c.env.incoming;
    const originReject = checkSameOrigin(req);
    if (originReject) {
      // 期望源与实际 Origin 只进日志不回显：运维据此看出是哪一跳代理改了 Host / 漏传协议头
      log("warn", "origin_rejected", { requestId: c.get("requestLog").requestId, ...originRejectFields(req) });
      respondForbidden(req, c.env.outgoing, originReject);
      return alreadySent();
    }
    await next();
  });

  // ── 6. 设备身份：认证端点前解析身份，其余端点直接换静默会话 ──
  app.use("/api/*", rawGate((req, res, pathname) => {
    if (pathname.startsWith("/api/auth/")) ensureDeviceIdentity(req, res);
    else ensureDeviceSession(req, res);
    return true;
  }));

  // ── 7. 认证端点（豁免 verifyRequestAuth：登录/续期/注销/密码锁自身不能要求已登录）──
  const raw = (handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void) =>
    captured(async (c) => { await handler(c.env.incoming, c.env.outgoing); });
  app.get("/api/auth/session", raw(handleAuthStatus));
  app.post("/api/auth/session", raw(handleAuthLogin));
  app.post("/api/auth/session/renew", raw(handleAuthRenew));
  app.post("/api/auth/logout", raw(handleAuthLogout));
  // 用户名密码登录（U1）与自助改密；登录入口必须在凭据纪元门禁之前。
  app.post("/api/auth/login", raw(handlePasswordLogin));
  app.get("/api/auth/me", raw(handleAuthMe));
  app.post("/api/auth/password", raw(handleAuthPassword));
  // 本地访问密码锁（U3，仅文件模式）
  app.get("/api/auth/local-lock", raw(handleLocalLockStatus));
  app.post("/api/auth/local-lock", raw(handleSetLocalLock));
  app.delete("/api/auth/local-lock", raw(handleClearLocalLock));

  // ── 8. Prometheus 指标（不是 /api/*，但同样需要认证；静态页匿名无法读取）──
  app.get("/metrics", captured(async (c) => {
    const req = c.env.incoming;
    const res = c.env.outgoing;
    if (!verifyMetricsAuth(req)) {
      const decision = authFailureLimiter.recordFailure(clientIp(req));
      if (!decision.allowed) {
        res.writeHead(429, { "Content-Type": "application/json; charset=utf-8", "Retry-After": String(decision.retryAfterSeconds) });
        res.end(JSON.stringify({ error: `认证失败次数过多，请在 ${decision.retryAfterSeconds} 秒后重试` }));
      } else {
        respondUnauthorized(req, res);
      }
      return;
    }
    handleMetrics(res);
  }));

  // ── 9. 认证门禁：除认证端点、静态页与探针外，全部 /api/* 都需要有效会话 Cookie ──
  app.use("/api/*", async (c, next) => {
    const req = c.env.incoming;
    const res = c.env.outgoing;
    if (verifyRequestAuth(req)) { await next(); return; }
    const ip = clientIp(req);
    const decision = authFailureLimiter.recordFailure(ip);
    writeAudit("auth_rejected", { requestId: c.get("requestLog").requestId, method: req.method, path: c.req.path });
    if (!decision.allowed) {
      res.writeHead(429, {
        "Content-Type": "application/json; charset=utf-8",
        "Retry-After": String(decision.retryAfterSeconds),
      });
      res.end(JSON.stringify({ error: `认证失败次数过多，请在 ${decision.retryAfterSeconds} 秒后重试` }));
    } else {
      respondUnauthorized(req, res);
    }
    return alreadySent();
  });

  // ── 10. 旧 Bearer 兼容：脚本请求也必须获得稳定的设备归属 ──
  app.use("/api/*", rawGate((req, res) => {
    adoptBearerIdentity(req, res);
    return true;
  }));

  // ── 11. 凭据纪元门禁（U1）：改密后旧会话/旧设备静默会话 401，强制重登 ──
  app.use("/api/*", rawGate((req, res) => assertFreshCredentials(req, res)));

  // ── 12. 用户上下文：数据库 RLS、文件授权和记忆 scope 都从这里取用户 ──
  app.use("/api/*", rawGate(async (req, res, pathname) => {
    if (pathname.startsWith("/api/auth/")) return true;
    const identity = userIdentityForRequest(req);
    if (isPostgresBackend() && !identity) {
      respondUnauthorized(req, res);
      return false;
    }
    const context = identity
      ? { userId: identity.userId, deviceId: identity.deviceId, role: identity.role }
      : localUserContext();
    enterUserContext(context);
    // 先加载用户级模型/子代理配置，再恢复会话图，避免图用空运行时或管理员目录建出来。
    if (isPostgresBackend()) await ensureModelSettingsLoaded(context.userId, context.role);
    if (isPostgresBackend()) await ensureSubagentSettingsLoaded(context.userId, context.role);
    if (isPostgresBackend()) await ensureUserSessions(context.userId);
    if (isPostgresBackend()) await ensureProjectsLoaded(context.userId);
    return true;
  }));

  // ── 13. 首登强制改密（U1）：除 /api/auth/* 外全部 403 ──
  app.use("/api/*", rawGate((req, res, pathname) => assertPasswordChangeAllowed(req, res, pathname)));

  // ── 14. 管理员门禁（仅 pg 后端）──
  app.use("/api/*", rawGate((req, res, pathname) => {
    if (!isPostgresBackend() || !isAdminOnlyApi(pathname, req.method) || isAdminRequest(req)) return true;
    res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "该配置仅管理员可操作", code: "admin_required" }));
    return false;
  }));

  // ── 15. Phase 0 止血：非 loopback 且未认证 → 所有写请求拒绝（方法级防线）──
  app.use("*", rawGate((req, res) => {
    if (!(!LOOPBACK_HOST && !AUTH_ENABLED && req.method !== "GET" && req.method !== "HEAD")) return true;
    // authRequired=true：提示设置 AUTH_TOKEN 后携带 Bearer 即可放开
    respondForbidden(req, res, EXPOSED_NOAUTH_ERR, true);
    return false;
  }));

  // ── 15b. M2 批次 1（探针与运维）：原生挂载；dispatch.ts 对应分支已摘除 ──
  // 均无请求体：直接复用既有 handler（写原生 res）。认证/管理员门禁由上方中间件覆盖。
  // handleVersion / handleDiagnostics 只收 res：单独 lambda 标注参数序
  app.get("/api/version", captured(async (c) => { handleVersion(c.env.outgoing); }));
  app.get("/api/diagnostics", captured(async (c) => { await handleDiagnostics(c.env.outgoing); }));
  app.get("/api/stats", captured(async (c) => {
    // handleStats 的参数序是 (res, req)，与 raw() 的 (req, res) 相反，单独写清楚
    await handleStats(c.env.outgoing, c.env.incoming);
  }));
  app.post("/api/client-errors", captured(async (c) => {
    await handleClientError(c.env.incoming, c.env.outgoing, c.get("requestLog").requestId);
  }));

  // ── 15c. M2 批次 3（模型配置域）：原生挂载；dispatch.ts 对应分支已摘除 ──
  // 路由统一 jsonBody(schema)：官方 zValidator 包在 readBody 之后（validation.ts，保住
  // 2MB 上限与排水语义），schema 在各路由文件声明——形状层只声明字段，门控层的错误消息
  // 与路由自身 400 契约逐字一致；语义校验仍在服务层（中文契约被测试锁定，agent-wiki M2）。
  // 用户管理端点在 file 后端必须保持 404；不能先让 schema 解析把坏请求变成 400。
  const usersBackendGate: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (isPostgresBackend()) {
      await next();
      return;
    }
    return c.json({ error: "当前为单用户模式（文件后端），没有用户管理面" }, 404);
  };
  // config 域 handler 的参数序是 (res, req[, id, mid])，与 raw() 的 (req, res) 相反，全部用 lambda 显式写。
  const withBody = (fn: (c: AppContext) => Promise<void>) => captured(fn);
  app.get("/api/config", withBody(async (c) => { await handleGetApiConfig(c.env.outgoing); }));
  app.post("/api/config/providers", jsonBody(providerBodySchema), withBody(async (c) => { await handleAddProvider(c.env.outgoing, c.env.incoming); }));
  app.post("/api/config/providers/:id", jsonBody(providerBodySchema), withBody(async (c) => { await handleUpdateProvider(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.delete("/api/config/providers/:id", withBody(async (c) => { await handleDeleteProvider(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/config/providers/:id/models", jsonBody(modelBodySchema), withBody(async (c) => { await handleAddModel(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/config/providers/:id/models/:mid", jsonBody(modelBodySchema), withBody(async (c) => { await handleUpdateModel(c.env.outgoing, c.env.incoming, c.req.param("id") as string, c.req.param("mid") as string); }));
  app.delete("/api/config/providers/:id/models/:mid", withBody(async (c) => { await handleDeleteModel(c.env.outgoing, c.env.incoming, c.req.param("id") as string, c.req.param("mid") as string); }));
  app.post("/api/config/reasoning", jsonBody(reasoningBodySchema), withBody(async (c) => { await handleSetReasoning(c.env.outgoing, c.env.incoming); }));
  app.post("/api/config/activate", jsonBody(activateBodySchema), withBody(async (c) => { await handleActivate(c.env.outgoing, c.env.incoming); }));
  app.post("/api/models", jsonBody(gatewayModelsBodySchema), withBody(async (c) => { await handleModels(c.env.outgoing, c.env.incoming); }));
  app.get("/api/tracing", withBody(async (c) => { handleGetTracing(c.env.outgoing); }));
  app.put("/api/tracing", jsonBody(tracingBodySchema), withBody(async (c) => { await handleSaveTracing(c.env.outgoing, c.env.incoming); }));

  // ── 15d. M2 批次 4（记忆域）：原生挂载；dispatch.ts 对应分支已摘除 ──
  // 校验边界在 memory-slot / memory-config 服务层（同批 3 理由，路由层不重复 schema）。
  // 查询参数 profileId / history 与平移前 searchParams 语义一致（缺失 = 默认 general）。
  app.get("/api/memory/config", withBody(async (c) => { await handleGetMemoryConfig(c.env.outgoing); }));
  app.put("/api/memory/config", jsonBody(memoryConfigBodySchema), withBody(async (c) => { await handleUpdateMemoryConfig(c.env.outgoing, c.env.incoming); }));
  app.post("/api/memory/test", jsonBody(memoryConfigBodySchema), withBody(async (c) => { await handleTestMemory(c.env.outgoing, c.env.incoming); }));
  app.post("/api/memory/embedding/test", jsonBody(memoryConfigBodySchema), withBody(async (c) => { await handleTestEmbeddingMemory(c.env.outgoing, c.env.incoming); }));
  app.post("/api/memory/reindex", jsonBody(memoryReindexBodySchema), withBody(async (c) => { await handleReindexMemory(c.env.outgoing, c.env.incoming); }));
  app.get("/api/memory/status", withBody(async (c) => { await handleMemoryStatus(c.env.outgoing, c.req.query("profileId")); }));
  app.get("/api/memories", withBody(async (c) => { await handleListMemories(c.env.outgoing, c.req.query("profileId"), c.req.query("history") === "1"); }));
  app.get("/api/memories/candidates", withBody(async (c) => { await handleListMemoryCandidates(c.env.outgoing, c.req.query("profileId")); }));
  app.get("/api/memories/export", withBody(async (c) => { await handleExportMemories(c.env.outgoing, c.req.query("profileId"), c.req.query("history") === "1"); }));
  app.post("/api/memories/import", jsonBody(memoriesImportBodySchema), withBody(async (c) => { await handleImportMemories(c.env.outgoing, c.env.incoming); }));
  app.post("/api/memories/:id/confirm", withBody(async (c) => { await handleConfirmMemory(c.env.outgoing, c.req.param("id") as string, c.req.query("profileId")); }));
  app.post("/api/memories/:id/reject", withBody(async (c) => { await handleRejectMemory(c.env.outgoing, c.req.param("id") as string, c.req.query("profileId")); }));
  app.delete("/api/memories/:id", withBody(async (c) => { await handleDeleteMemory(c.env.outgoing, c.req.param("id") as string, c.req.query("profileId")); }));

  // ── 15e. M2 批次 5（内容管理：命令 / 技能 / MCP）：原生挂载；dispatch 分支已摘除 ──
  // 技能 id 允许 "/"（含子目录），Hono 用 :id{.+} 通配参数；静态段（/api/skills/import）
  // 必须先于通配参数注册。MCP 写路由在 handler 后仍接 refreshMcpTools(true)（平移前语义）。
  app.get("/api/commands", withBody(async (c) => { await handleListCommands(c.env.outgoing); }));
  app.post("/api/commands", jsonBody(commandBodySchema), withBody(async (c) => { await handleSaveCommand(c.env.outgoing, c.env.incoming); }));
  app.put("/api/commands/:id", jsonBody(commandBodySchema), withBody(async (c) => { await handleUpdateCommand(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.delete("/api/commands/:id", withBody(async (c) => { await handleDeleteCommand(c.env.outgoing, c.req.param("id") as string); }));
  app.get("/api/skills", withBody(async (c) => { await handleListSkills(c.env.outgoing); }));
  app.post("/api/skills", jsonBody(skillBodySchema), withBody(async (c) => { await handleSaveSkill(c.env.outgoing, c.env.incoming); }));
  app.post("/api/skills/import", jsonBody(skillImportBodySchema), withBody(async (c) => { await handleImportSkills(c.env.outgoing, c.env.incoming); }));
  app.patch("/api/skills/:id{.+}", jsonBody(skillBodySchema), withBody(async (c) => { await handleSetSkillEnabled(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.delete("/api/skills/:id{.+}", withBody(async (c) => { await handleDeleteSkill(c.env.outgoing, c.req.param("id") as string); }));
  app.get("/api/mcp", withBody(async (c) => { await handleListMcp(c.env.outgoing); }));
  app.post("/api/mcp", jsonBody(mcpServerBodySchema), withBody(async (c) => { await handleSaveMcp(c.env.outgoing, c.env.incoming); await refreshMcpTools(true); }));
  app.patch("/api/mcp", jsonBody(mcpToggleBodySchema), withBody(async (c) => { await handleSetMcpEnabled(c.env.outgoing, c.env.incoming); await refreshMcpTools(true); }));
  app.post("/api/mcp/import", jsonBody(mcpImportBodySchema), withBody(async (c) => { await handleImportMcp(c.env.outgoing, c.env.incoming); await refreshMcpTools(true); }));
  app.post("/api/mcp/:id/test", withBody(async (c) => { await handleTestMcp(c.env.outgoing, c.req.param("id") as string); }));
  app.patch("/api/mcp/:id", jsonBody(mcpServerBodySchema), withBody(async (c) => { await handleUpdateMcp(c.env.outgoing, c.env.incoming, c.req.param("id") as string); await refreshMcpTools(true); }));
  app.delete("/api/mcp/:id", withBody(async (c) => { await handleDeleteMcp(c.env.outgoing, c.req.param("id") as string); await refreshMcpTools(true); }));

  // ── 15f. M2 批次 6（会话管理）：原生挂载；dispatch 分支已摘除 ──
  // cleanup 静态段必须先于 :id 注册（/api/sessions/cleanup 不能被当成会话 id）。
  // GET/POST /api/sessions 共用一个 handler（内部按 method 分支），签名 (res, req)。
  app.get("/api/sessions", withBody(async (c) => { await handleSessions(c.env.outgoing, c.env.incoming); }));
  app.post("/api/sessions", jsonBody(createSessionBodySchema), withBody(async (c) => { await handleSessions(c.env.outgoing, c.env.incoming); }));
  app.post("/api/sessions/cleanup", jsonBody(sessionOpBodySchema), withBody(async (c) => { await handleCleanupSessions(c.env.outgoing, c.env.incoming); }));
  app.delete("/api/sessions/:id", withBody(async (c) => { await handleDeleteSession(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/sessions/:id/compact", jsonBody(sessionOpBodySchema), withBody(async (c) => { await handleCompactSession(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/sessions/:id/stop", jsonBody(sessionOpBodySchema), withBody(async (c) => { await handleStopSession(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/sessions/:id/permission", jsonBody(permissionBodySchema), withBody(async (c) => { await handleSessionPermission(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.get("/api/sessions/:id/transcript", withBody(async (c) => { await handleTranscript(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.get("/api/sessions/:id/export", withBody(async (c) => { await handleExportSession(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));

  // ── 15g. M2 批次 7a（插件 / 路由决策 / 子代理）：原生挂载；dispatch 分支已摘除 ──
  app.get("/api/plugins", withBody(async (c) => { handleListPlugins(c.env.outgoing); }));
  app.patch("/api/plugins/:id", jsonBody(pluginEnabledBodySchema), withBody(async (c) => { await handleSetPluginEnabled(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.get("/api/routing", withBody(async (c) => { handleGetRouting(c.env.outgoing); }));
  app.put("/api/routing", jsonBody(routingBodySchema), withBody(async (c) => { await handleSaveRouting(c.env.outgoing, c.env.incoming); }));
  app.post("/api/routing/test", jsonBody(routingTestBodySchema), withBody(async (c) => { await handleTestRouting(c.env.outgoing, c.env.incoming); }));
  app.get("/api/subagents", withBody(async (c) => { handleListSubagents(c.env.outgoing); }));
  app.post("/api/subagents", jsonBody(subagentBodySchema), withBody(async (c) => { await handleCreateSubagent(c.env.outgoing, c.env.incoming); }));
  app.patch("/api/subagents/:id", jsonBody(subagentBodySchema), withBody(async (c) => { await handleUpdateSubagent(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.delete("/api/subagents/:id", withBody(async (c) => { await handleDeleteSubagent(c.env.outgoing, c.req.param("id") as string); }));

  // ── 15h. M2 批次 7b（备份恢复 + 用户管理）：原生挂载；dispatch 分支已摘除 ──
  // users 系列 handler 参数序是 (req, res)，与 raw() 相反，全部 lambda 显式写。
  app.post("/api/backup", withBody(async (c) => { await handleCreateBackup(c.env.outgoing); }));
  app.get("/api/backup", withBody(async (c) => { await handleListBackups(c.env.outgoing); }));
  app.post("/api/restore", jsonBody(restoreBodySchema), withBody(async (c) => { await handleRestoreBackup(c.env.outgoing, c.env.incoming); }));
  app.get("/api/users", withBody(async (c) => { await handleListUsers(c.env.outgoing); }));
  app.post("/api/users", usersBackendGate, jsonBody(createUserBodySchema), withBody(async (c) => { await handleCreateUser(c.env.incoming, c.env.outgoing); }));
  app.patch("/api/users/:id", usersBackendGate, jsonBody(updateUserBodySchema), withBody(async (c) => { await handleUpdateUser(c.env.incoming, c.env.outgoing, c.req.param("id") as string); }));
  app.delete("/api/users/:id", withBody(async (c) => { await handleDeleteUser(c.env.incoming, c.env.outgoing, c.req.param("id") as string); }));
  app.post("/api/users/:id/reset-password", withBody(async (c) => { await handleResetUserPassword(c.env.incoming, c.env.outgoing, c.req.param("id") as string); }));
  app.post("/api/users/:id/guest-password", usersBackendGate, jsonBody(guestPasswordBodySchema), withBody(async (c) => { await handleCreateGuestPassword(c.env.incoming, c.env.outgoing, c.req.param("id") as string); }));
  app.get("/api/users/:id/tokens", withBody(async (c) => { await handleListUserTokens(c.env.outgoing, c.req.param("id") as string); }));
  app.post("/api/users/:id/tokens", usersBackendGate, jsonBody(createUserTokenBodySchema), withBody(async (c) => { await handleCreateUserToken(c.env.incoming, c.env.outgoing, c.req.param("id") as string); }));
  app.delete("/api/users/:id/tokens/:tokenId", withBody(async (c) => { await handleRevokeUserToken(c.env.incoming, c.env.outgoing, c.req.param("id") as string, c.req.param("tokenId") as string); }));

  // ── 15i. M2 批次 8（项目与文件）：原生挂载；dispatch 分支已摘除 ──
  // upload 用放宽的 12MB 上限（jsonBody(..., { maxBytes: 12_000_000 })），与平移前 readBody(req, 12MB) 一致。
  app.get("/api/projects", withBody(async (c) => { await handleListProjects(c.env.outgoing); }));
  app.post("/api/projects", jsonBody(addProjectBodySchema), withBody(async (c) => { await handleAddProject(c.env.outgoing, c.env.incoming); }));
  app.post("/api/projects/pick-directory", withBody(async (c) => { await handlePickProjectDirectory(c.env.outgoing, c.env.incoming); }));
  app.post("/api/projects/active", jsonBody(activeProjectBodySchema), withBody(async (c) => { await handleSetActiveProject(c.env.outgoing, c.env.incoming); }));
  app.delete("/api/projects/:id", withBody(async (c) => { await handleDeleteProject(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/projects/:id/refresh", withBody(async (c) => { await handleRefreshProject(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/fs/list", jsonBody(fsListBodySchema), withBody(async (c) => { await handleFsList(c.env.outgoing, c.env.incoming); }));
  app.post("/api/fs/search", jsonBody(fsSearchBodySchema), withBody(async (c) => { await handleFsSearch(c.env.outgoing, c.env.incoming); }));
  app.post("/api/fs/read", jsonBody(fsReadBodySchema), withBody(async (c) => { await handleFsRead(c.env.outgoing, c.env.incoming); }));
  app.post("/api/fs/open-remote", jsonBody(fsOpenRemoteBodySchema), withBody(async (c) => { await handleFsOpenRemote(c.env.outgoing, c.env.incoming); }));
  app.post("/api/files/upload", jsonBody(uploadBodySchema, { maxBytes: 12_000_000 }), withBody(async (c) => { await handleUpload(c.env.outgoing, c.env.incoming); }));

  // ── 15j. M2 批次 9a（RAG 外部知识库）：原生挂载；dispatch 分支已摘除 ──
  app.get("/api/rag", withBody(async (c) => { await handleGetRag(c.env.outgoing); }));
  app.post("/api/rag/config", jsonBody(ragConfigBodySchema), withBody(async (c) => { await handleSaveRagConfig(c.env.outgoing, c.env.incoming); }));
  app.post("/api/rag/test", jsonBody(ragTestBodySchema), withBody(async (c) => { await handleTestRag(c.env.outgoing, c.env.incoming); }));
  app.post("/api/rag/ingest", jsonBody(ragIngestBodySchema), withBody(async (c) => { await handleIngest(c.env.outgoing, c.env.incoming); }));
  app.post("/api/rag/search", jsonBody(ragSearchBodySchema), withBody(async (c) => { await handleRagSearch(c.env.outgoing, c.env.incoming); }));
  app.delete("/api/rag/docs/:id", withBody(async (c) => { await handleDeleteRagDoc(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.post("/api/rag/clear", jsonBody(ragClearBodySchema), withBody(async (c) => { await handleClearRag(c.env.outgoing, c.env.incoming); }));

  // ── 15k. M2 批次 9b（房产 / 求职 / Browser Use）：原生挂载；dispatch 分支已摘除 ──
  // browser 会话守卫逐字平移：Hono param 已做 URI 解码（旧链路 decodeURIComponent 等价），
  // 字符集与设备归属校验保留；失败直写原生 res。
  const guardBrowserSession = (c: AppContext): string | Response => {
    const sessionId = c.req.param("id") as string;
    const res = c.env.outgoing;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "浏览器会话 id 格式非法" }));
      return alreadySent();
    }
    const userId = requireDeviceIdentity(c.env.incoming, res);
    if (!userId) return alreadySent();
    if (!getSessionByThreadForUser(sessionId, userId)) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Browser Use 会话不存在或不属于当前设备" }));
      return alreadySent();
    }
    return sessionId;
  };
  const guarded = (fn: (c: AppContext, sessionId: string) => Promise<void>) => captured(async (c) => {
    const sessionId = guardBrowserSession(c);
    if (typeof sessionId !== "string") return;
    await fn(c, sessionId);
  });
  app.get("/api/estate", withBody(async (c) => { await handleGetEstate(c.env.outgoing); }));
  app.get("/api/estate/exports/:exportId", withBody(async (c) => { await handleEstateExport(c.env.outgoing, c.req.param("exportId") as string); }));
  app.get("/api/estate/install", withBody(async (c) => { handleGetBeikeInstall(c.env.outgoing); }));
  app.post("/api/estate/install", jsonBody(beikeOpBodySchema), withBody(async (c) => { handleStartBeikeInstall(c.env.outgoing); }));
  app.post("/api/estate/login", jsonBody(beikeOpBodySchema), withBody(async (c) => { await handleStartBeikeLogin(c.env.outgoing, c.env.incoming); }));
  app.post("/api/estate/key", jsonBody(beikeKeyBodySchema), withBody(async (c) => { await handleSaveBeikeKey(c.env.outgoing, c.env.incoming); }));
  app.get("/api/job", withBody(async (c) => { await handleGetJob(c.env.outgoing); }));
  app.put("/api/job", jsonBody(jobConfigBodySchema), withBody(async (c) => { await handleSaveJob(c.env.outgoing, c.env.incoming); }));
  app.post("/api/job/login", jsonBody(jobPlatformBodySchema), withBody(async (c) => { await handleJobLogin(c.env.outgoing, c.env.incoming); }));
  app.post("/api/job/doctor", jsonBody(jobPlatformBodySchema), withBody(async (c) => { await handleJobDoctor(c.env.outgoing, c.env.incoming); }));
  app.post("/api/job/diagnose", jsonBody(jobPlatformBodySchema), withBody(async (c) => { await handleJobDiagnose(c.env.outgoing, c.env.incoming); }));
  app.get("/api/job/browser/view", withBody(async (c) => { await handleJobBrowserView(c.env.outgoing); }));
  app.get("/api/job/browser/screenshot", withBody(async (c) => { await handleJobBrowserScreenshot(c.env.outgoing); }));
  app.get("/api/browser/status", withBody(async (c) => { handleBrowserStatus(c.env.outgoing); }));
  app.get("/api/browser/sessions/:id", guarded(async (c, sessionId) => { handleBrowserState(c.env.outgoing, sessionId); }));
  app.get("/api/browser/sessions/:id/screenshot", guarded(async (c, sessionId) => { handleBrowserScreenshot(c.env.outgoing, sessionId); }));
  app.post("/api/browser/sessions/:id", jsonBody(browserCloseBodySchema), guarded(async (c, sessionId) => { await handleBrowserClose(c.env.outgoing, c.env.incoming, sessionId); }));
  app.post("/api/browser/sessions/:id/navigate", jsonBody(browserNavigateBodySchema), guarded(async (c, sessionId) => { await handleBrowserNavigate(c.env.outgoing, c.env.incoming, sessionId); }));
  app.post("/api/browser/sessions/:id/ensure", jsonBody(browserEnsureBodySchema), guarded(async (c, sessionId) => { await handleBrowserEnsure(c.env.outgoing, c.env.incoming, sessionId); }));
  app.post("/api/browser/sessions/:id/control", jsonBody(browserControlBodySchema), guarded(async (c, sessionId) => { await handleBrowserControl(c.env.outgoing, c.env.incoming, sessionId); }));
  app.post("/api/browser/sessions/:id/operate", jsonBody(browserOperateBodySchema), guarded(async (c, sessionId) => { await handleBrowserOperate(c.env.outgoing, c.env.incoming, sessionId); }));
  app.post("/api/job/browser/navigate", jsonBody(jobNavigateBodySchema), withBody(async (c) => { await handleJobBrowserNavigate(c.env.outgoing, c.env.incoming); }));
  app.post("/api/job/browser/operate", jsonBody(jobOperateBodySchema), withBody(async (c) => { await handleJobBrowserOperate(c.env.outgoing, c.env.incoming); }));

  // ── 15m. 结论地图静态代理（批次 3 时留在 dispatch，随批次 10 一并收编）──
  app.get("/api/map/static", withBody(async (c) => {
    const url = new URL(c.env.incoming.url ?? "/", `http://localhost:${PORT}`);
    await handleStaticMap(c.env.outgoing, url);
  }));

  // ── 15n. 外部 Agent 注册域（M2 遗漏补挂）：原生挂载 ──
  app.get("/api/external-agents", withBody(async (c) => { await handleListExternalAgents(c.env.outgoing); }));
  app.post("/api/external-agents", jsonBody(externalAgentBodySchema), withBody(async (c) => { await handleAddExternalAgent(c.env.outgoing, c.env.incoming); }));
  app.post("/api/external-agents/:id", jsonBody(externalAgentUpdateBodySchema), withBody(async (c) => { await handleUpdateExternalAgent(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));
  app.delete("/api/external-agents/:id", jsonBody(externalAgentUpdateBodySchema), withBody(async (c) => { await handleDeleteExternalAgent(c.env.outgoing, c.env.incoming, c.req.param("id") as string); }));

  // ── 15l. M2 批次 10（SSE 核心）：Hono streamSSE 适配 ──
  app.post("/api/chat", jsonBody(chatBodySchema), streamed(async (c, req, res) => {
    const body = parsedJsonOf<{ sessionId?: string; message?: unknown; files?: unknown; headless?: unknown }>(req)!;
    c.get("requestLog").sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
    await handleChat(res, req, body.sessionId ?? "", body);
  }));
  app.post("/api/resume", jsonBody(resumeBodySchema), streamed(async (c, req, res) => {
    const body = parsedJsonOf<{ sessionId?: string; decision?: unknown; choice?: unknown }>(req)!;
    c.get("requestLog").sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
    await handleResume(res, req, body.sessionId ?? "", body);
  }));

  // ── 16. 兜底：GET 非 /api 走静态文件；未匹配的 /api 与其余路径 404 ──
  app.all("*", async (c) => {
    const req = c.env.incoming;
    const res = c.env.outgoing;
    const pathname = c.req.path;
    if (req.method === "GET" && !pathname.startsWith("/api/")) {
      if (await serveStatic(pathname, res)) return alreadySent();
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return alreadySent();
    }
    // 未被任何原生路由匹配的 /api 请求（与平移前 dispatch 的 404 形状一致）
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not Found" }));
    return alreadySent();
  });

  return app;
}

