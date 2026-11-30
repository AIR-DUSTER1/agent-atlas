/**
 * routes/chat.ts — /api/chat 与 /api/resume 路由（对话 + 审批决定，SSE 流式回包）
 * ============================================================
 * 从 index.ts 拆出的「聊天域」：一条 SSE 生成器绑会话（真实图 / mock / 外部子进程），
 * 限流用 limits.ts，停不下来的部分轮也入档。协议坑（done 是兜底写的，不进事件循环）见内。
 */
import { z } from "zod";

// 请求体 schema（终态声明）：对话/恢复入口的字段形状；message 内容、decision 结构的语义
// 校验在图与 HITL 层（宽容降级语义保留），schema 只声明形状。useKnowledge 经
// configurable 通道控制 retrieve_docs 门控（tools-rag.ts）。
export const chatBodySchema = z.object({
  sessionId: z.unknown().optional(), message: z.unknown().optional(), files: z.unknown().optional(),
  headless: z.unknown().optional(), useKnowledge: z.unknown().optional(),
}).passthrough();
export const resumeBodySchema = z.object({
  sessionId: z.unknown().optional(), decision: z.unknown().optional(), choice: z.unknown().optional(),
}).passthrough();
import { runGraphEvents } from "../stream.js";
import { mockRun } from "../mock.js";
import { assertChatInterval, acquireSessionSlot, acquireSessionSlotEventually } from "../limits.js";
import { runExternalAgent, getExternalAgent } from "../external.js";
import { analyzeEstateTurn } from "../estate.js";
import { resolveChatFiles, buildUserContent, type ChatFileRef } from "../files.js";
import { ingestChatAttachments } from "../rag.js";
import {
  getSessionForUser, rebuildIfStale, beginTurnRecord, completeTurnRecord, isAgentKind,
  recordApproval, recordDecision, buildPrehistoryNote, takeContextSummary, type Session,
} from "../sessions.js";
import {
  getActiveId, getActiveModality, getActiveProtocol, getContextWindowForActive, hasActiveModelKey,
} from "../settings.js";
import { createContextWindowBudget } from "../../context-window.js";
import { lifecycle } from "../lifecycle.js";
import { beginRun, detachRun, endRun } from "../run-registry.js";
import { writeAudit } from "../audit.js";
import { log } from "../logging.js";
import type { AgentEvent } from "../events.js";
import { getActiveModelLabel } from "../settings.js";
import { incCounter, incGauge } from "../observability/metrics.js";
import { requireUserIdentity } from "../security/device.js";
import { runWithModelSlot, acquireModelSlot } from "../runtime/model-gate.js";
import { clearModelRetryRecords, drainModelRetryRecords } from "../../model-retry.js";
import { clearJobProgress, drainJobProgress } from "../job-live.js";
import { scheduleMemoryDistillation } from "../memory-distillation.js";
import { personalizationContextText, readMemoryConfig } from "../memory-config.js";
import {
  beginTaskSegment, endTaskSegment, observeTaskEvent, renderTaskBudgetNote,
  renderTaskLedger, taskSnapshot,
} from "../task-budget.js";

/** 个性化上下文读取失败不能阻断对话；本轮按无个性化上下文继续。 */
async function personalizationContextForTurn(): Promise<string | undefined> {
  try {
    return personalizationContextText(await readMemoryConfig());
  } catch {
    return undefined;
  }
}

function friendlyModelError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const status = Number(/(?:HTTP\s*)?\b(408|429|5\d{2})\b/i.exec(message)?.[1] ?? 0);
  if (status === 408) return `模型供应商请求超时（408）。自动重试后仍未成功：${message}`;
  if (status === 429) return `模型供应商触发限流（429）。自动重试后仍未成功：${message}`;
  if (status >= 500) return `模型供应商暂时不可用（HTTP ${status}）。自动重试后仍未成功：${message}`;
  if (/timeout|timed out|TimeoutError|请求超过/i.test(message)) {
    return `模型请求超时。自动重试后仍未成功：${message}`;
  }
  if (/abort/i.test(message)) return "请求已取消。";
  return message;
}
function writeEvent(res: import("node:http").ServerResponse, event: AgentEvent): void {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

/**
 * 连续模式注记（/goal 命令或请求体 continuous:true）：反思闸会拦「提前收尾」，
 * 但第一轮就让模型知道规则能省一次回炉；不改会话权限 —— 高风险操作照常审批。
 */
const GOAL_MODE_NOTE =
  "【连续工作模式】本轮任务未完成前请持续推进（执行、验证、修复），不要提前收尾或中途停等；" +
  "确需用户决策时再提问，高风险操作仍按会话权限走审批。";

const MODEL_RETRY_POLL_MS = 250;

/**
 * 把「模型还在退避等待 / 工具长时间执行」期间产生的旁路事件转成 SSE 帧先推给
 * 前端：模型重试进度 + 求职采集进度（job_collect 3-5 分钟，没有它画面是黑盒）。
 * 先观察再发送，前端可实时看到供应商失败与重试进度。
 */
function drainSideChannelEvents(session: Session): AgentEvent[] {
  const retryEvents = drainModelRetryRecords(session.id).map((record) => ({
    type: "model_retry" as const,
    ...record,
  }));
  const jobEvents = drainJobProgress(session.threadId).map((record) => ({
    type: "job_progress" as const,
    ...record,
  }));
  return [...retryEvents, ...jobEvents];
}

/** 自主审批自动放行也属于 hitl 决定：安全日志必须能追溯，不能只留在会话事件里。 */
export function recordAutoApprovalAudit(
  session: Session,
  event: Extract<AgentEvent, { type: "risk_decision" }>
): void {
  writeAudit("hitl.decided", {
    sessionId: session.id,
    agentProfileId: session.agentProfileId,
    toolName: event.toolName,
    decision: "auto",
    source: "tool-risk",
    reason: event.reason,
    ...(event.callId ? { callId: event.callId } : {}),
  });
}

/** 统一的流式执行器：真实图 or 模拟模型，都吐 AgentEvent。
 *  每个推给前端的事件同时收进 collector，流结束后交给 onDone 持久化到会话记录。 */
async function streamToClient(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  session: Session,
  produce: (signal: AbortSignal) => AsyncGenerator<AgentEvent>,
  onDone?: (events: AgentEvent[]) => void,
  memoryUserText?: string,
): Promise<void> {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  const controller = new AbortController();
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": heartbeat\n\n");
  }, 15_000);
  heartbeat.unref();
  let clientGone = false;
  // 登记 SSE 连接：优雅退出时 lifecycle 先写 shutdown 帧再 abort，客户端能区分
  // 「服务在重启」与「网络断了」；卸载放在 finally，避免已结束连接被反复通知。
  const unregisterSse = lifecycle.registerSse(res, () => controller.abort());
  beginRun(session.id, controller);
  // 客户端断开检测：ServerResponse 的 close 在「响应未写完就断连」时才是真正的中止信号
  // （req 的 close 在请求体读完时就会触发，不能用来判断断连）。
  // 刷新页面也会走到这里 —— 但那不是「取消」，只是没人看了：只 detach 不 abort，
  // 生成继续跑完并照常入档，用户刷新回来还能看到侧栏「生成中」与最终结果。
  res.on("close", () => {
    if (res.writableEnded) return;
    clientGone = true;
    detachRun(session.id, controller);
  });

  const turn = session.turnHistory.at(-1);
  const turnStartedAt = turn?.startedAt ?? Date.now();
  log("info", "agent_turn_started", {
    sessionId: session.id,
    turnId: turn?.turnId ?? "",
    agentProfileId: session.agentProfileId,
    kind: session.kind,
    provider: getActiveProtocol(),
    model: getActiveModelLabel() || "mock",
  });

  incGauge("agent_sse_active_streams", { kind: session.kind });
  const collected: AgentEvent[] = [];
  let sawInterrupt = false;
  // 清掉同会话上一条流的残留，避免旧重试状态回放到新请求。
  clearModelRetryRecords(session.id);
  // 只响应真实的连接/生命周期取消，不再按“多久没事件”推断供应商故障：
  // 审批、澄清和工具执行可能长时间合法静默，供应商超时由模型请求自身负责。
  let notifyAbort = (): void => {};
  const abortSignal = new Promise<"abort">((resolve) => {
    notifyAbort = () => resolve("abort");
    if (controller.signal.aborted) notifyAbort();
    else controller.signal.addEventListener("abort", notifyAbort, { once: true });
  });
  try {
    // Promise.race 同时等待下一条事件、模型重试队列和客户端取消。这里没有墙钟
    // 看门狗：静默本身不是故障，只有模型请求超时/失败或用户主动停止才结束等待。
    const iterator = produce(controller.signal)[Symbol.asyncIterator]();
    let nextPromise = iterator.next();
    for (;;) {
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const retrySignal = new Promise<"retry">((resolve) => {
        retryTimer = setTimeout(() => resolve("retry"), MODEL_RETRY_POLL_MS);
        retryTimer.unref();
      });
      const outcome = await Promise.race([
        nextPromise.then((value) => ({ kind: "next" as const, value })),
        retrySignal.then(() => ({ kind: "retry" as const })),
        abortSignal.then(() => ({ kind: "abort" as const })),
      ]);
      if (retryTimer) clearTimeout(retryTimer);
      // 模型退避等待时 graph 不会有下一条事件；重试队列由这里先行推给前端。
      for (const retryEvent of drainSideChannelEvents(session)) {
        observeTaskEvent(session, retryEvent);
        collected.push(retryEvent);
        if (!res.writableEnded) writeEvent(res, retryEvent);
      }
      if (outcome.kind === "retry") {
        if (controller.signal.aborted) break;
        continue;
      }
      if (outcome.kind === "abort") {
        void iterator.return?.(undefined);
        break;
      }
      if (outcome.value.done) break;
      const event = outcome.value.value;
      // 处理完当前帧后提前取下一帧，让下一轮 race 不再复用已完成 Promise。
      nextPromise = iterator.next();
      if (controller.signal.aborted) break;
      observeTaskEvent(session, event);
      const snapshot = event.type === "usage" ? taskSnapshot(session) : null;
      const contextBudget = event.type === "usage"
        ? createContextWindowBudget(getContextWindowForActive())
        : undefined;
      const publicEvent: AgentEvent = event.type === "usage" && snapshot && contextBudget
        ? {
            ...event,
            contextWindow: contextBudget.contextWindow,
            contextInputBudget: contextBudget.inputBudgetTokens,
            outputReserveTokens: contextBudget.outputReserveTokens,
            safetyMarginTokens: contextBudget.safetyMarginTokens,
            taskInputTokens: snapshot.inputTokens,
            taskOutputTokens: snapshot.outputTokens,
            taskToolCalls: snapshot.toolCalls,
            taskModelCalls: snapshot.modelCalls,
            taskActiveMs: snapshot.activeMs,
          }
        : event;
      collected.push(publicEvent);
      // detach 之后没人读这条流了：继续写只会堆在捕获器里（内存白白增长），
      // 事件仍进 collected，最终照常入档，刷新回来的历史是完整的。
      if (!clientGone) writeEvent(res, publicEvent);
      if (event.type === "interrupt") {
        recordApproval(session, event.payload);
        sawInterrupt = true;
      }      if (event.type === "risk_decision") {
        recordAutoApprovalAudit(session, event);
      }
      // interrupt 后图也会结束并补 done，此时必须保留 pending 等用户 resume；
      // 只有正常走完、没有新 interrupt 的流才清空（resume 的 onDone 在无新 interrupt 时也会再清一次）。
      if (event.type === "done" && !sawInterrupt) session.pendingApproval = null;
    }
  } catch (err) {
    // 最终失败的重试明细可能还没被 250ms 轮询取走；错误帧前必须先补齐。
    for (const retryEvent of drainSideChannelEvents(session)) {
      observeTaskEvent(session, retryEvent);
      collected.push(retryEvent);
      if (!res.writableEnded) writeEvent(res, retryEvent);
    }
    // 诊断日志：这条 catch 之前完全不留痕，线上只能看到前端红条一句话
    // （真实事故：线上报「Cannot read properties of undefined (reading 'map')」，
    // 服务端日志一无所有，只能靠猜）。只记错误消息与堆栈帧，不记 prompt / 对话正文。
    log("error", "chat_stream_failed", {
      // X-Request-Id 由最外层中间件写到响应头，前端日志与这条服务端日志靠它对齐
      requestId: String(res.getHeader("X-Request-Id") ?? ""),
      sessionId: session.id,
      kind: session.kind,
      aborted: controller.signal.aborted,
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error
        ? (err.stack ?? "").split("\n").slice(0, 8).map((line) => line.trim()).join(" | ")
        : undefined,
    });
    if (!controller.signal.aborted) {
      incCounter("agent_model_errors_total", { model: getActiveModelLabel() || "mock", reason: "stream" });
      // 内部异常（TypeError 之类）不是用户能处理的，也不是模型可重试的错误：
      // 附上请求 ID，用户贴图时能与服务端 chat_stream_failed 日志逐条对齐。
      // 模型/网络类错误（含 HTTP 状态、超时、取消）保持原文，不加噪音。
      const rawMessage = err instanceof Error ? err.message : String(err);
      const modelFacing = /HTTP\s*\d{3}|timeout|timed out|abort|fetch failed|ECONN|ENOTFOUND/i.test(rawMessage);
      const requestId = String(res.getHeader("X-Request-Id") ?? "").slice(0, 8);
      const message = modelFacing || !requestId
        ? friendlyModelError(err)
        : `${friendlyModelError(err)}（请求 ID ${requestId}：这是内部处理异常，请把这一行反馈给开发者）`;
      collected.push({ type: "error", message });
      if (!clientGone) writeEvent(res, { type: "error", message });
    }
  } finally {
    clearModelRetryRecords(session.id);
    clearJobProgress(session.threadId);
    clearInterval(heartbeat);
    controller.signal.removeEventListener("abort", notifyAbort);
    unregisterSse();
    // 运行态必须先撤登记：侧栏「生成中」与 /api/sessions 的 running 都读这张表，
    // 晚一步用户在收尾窗口里会看到「已完成但还显示生成中」。
    endRun(session.id, controller);
    incGauge("agent_sse_active_streams", { kind: session.kind }, -1);
    endTaskSegment(session);
    const turnStatus = controller.signal.aborted
      ? "aborted"
      : collected.some((event) => event.type === "error")
        ? "error"
        : sawInterrupt ? "waiting" : "completed";
    incCounter("agent_sse_streams_total", {
      kind: session.kind,
      agentProfileId: session.agentProfileId ?? "none",
      status: turnStatus,
    });
    if (clientGone) incCounter("agent_sse_disconnects_total", { kind: session.kind });
    // 任务累计用量：本轮只有一条，且放在 done 之前 —— 下游（外部评测适配器）
    // 取这一条就是权威口径，不必再猜「哪条 usage 是最终值」。
    // 中止/出错时也发：已消耗的 token 是事实，不该因为半路失败就消失。
    // detach（刷新/断连）后同样入档：这一轮没有观察者，但历史记录必须完整。
    {
      const snapshot = taskSnapshot(session);
      if (snapshot) {
        const taskEvent: AgentEvent = {
          type: "task_usage",
          inputTokens: snapshot.inputTokens,
          outputTokens: snapshot.outputTokens,
          toolCalls: snapshot.toolCalls,
          modelCalls: snapshot.modelCalls,
          activeMs: snapshot.activeMs,
          ...(sawInterrupt ? { interrupted: true } : {}),
        };
        observeTaskEvent(session, taskEvent);
        collected.push(taskEvent);
        if (!clientGone) writeEvent(res, taskEvent);
      }
    }
    // 被中止的部分轮也入档：历史回放时能看到「说了半截 + 停止」的真实经过
    onDone?.(collected);
    if (turnStatus === "completed" && memoryUserText && isAgentKind(session.kind) && session.agentProfileId) {
      const assistantText = collected
        .map((event) => event.type === "token" ? event.text : event.type === "ai_message" ? event.content : "")
        .join("")
        .trim();
      scheduleMemoryDistillation({
        sessionId: session.id,
        userId: session.userId,
        turnId: turn?.turnId ?? "",
        profileId: session.agentProfileId,
        userText: memoryUserText,
        assistantText,
      });
    }
    log("info", "agent_turn_finished", {
      sessionId: session.id,
      turnId: turn?.turnId ?? "",
      agentProfileId: session.agentProfileId,
      kind: session.kind,
      provider: getActiveProtocol(),
      model: getActiveModelLabel() || "mock",
      status: turnStatus,
      events: collected.length,
      durationMs: Math.max(0, Date.now() - turnStartedAt),
    });
    if (!clientGone) {
      writeEvent(res, { type: "done" });
      res.end();
    } else {
      res.end();
    }
  }
}

export async function handleChat(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  sessionId: string,
  body: { message?: unknown; files?: unknown; headless?: unknown; continuous?: unknown; useKnowledge?: unknown }
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const session = getSessionForUser(sessionId, identity.userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在、不属于当前用户，或服务已重启" }));
    return;
  }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "消息不能为空" }));
    return;
  }
  // 配置在会话创建后被改过 → 先用当前配置重建图（产品图共享持久检查点，
  // 重建不再丢对话记忆；demo 2/3 的记忆仍会随重建重置）
  await rebuildIfStale(session);

  // T2-5 并发闸：连点节流 + 同会话唯一流（在登记对话记录之前，拒绝即零痕迹）
  assertChatInterval(sessionId);
  const releaseSlot = acquireSessionSlot(sessionId);
  try {
    // 供应商级模型槽位也在这里取：拿到才继续，拒绝时同样零痕迹且能回 429。
    // 只对真实模型生效（mock / 外部 Agent 不走模型网关，不该占槽位）。
    const needsModel = session.kind !== "external" && hasActiveModelKey();
    const releaseModelSlot = needsModel ? await acquireModelSlot(getActiveId()) : null;
    try {
      await handleChatInner(res, req, session, message, body);
    } finally {
      releaseModelSlot?.();
    }
  } finally {
    releaseSlot();
  }
}

async function handleChatInner(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  session: Session,
  message: string,
  body: { message?: unknown; files?: unknown; headless?: unknown; continuous?: unknown; useKnowledge?: unknown }
): Promise<void> {
  // 附件：前端只传引用（项目/远程文件路径 或 上传 id），内容由服务端读取并校验。
  // 图片附件仅在启用中的模型为「多模态」时可用（否则 400 提示）。
  const fileRefs: ChatFileRef[] = Array.isArray(body.files) ? (body.files as ChatFileRef[]).slice(0, 5) : [];
  let fullMessage: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = message;
  if (fileRefs.length) {
    const attachments = await resolveChatFiles(fileRefs, getActiveModality() === "vision"); // 无效引用会抛错 → 路由转 400
    fullMessage = buildUserContent(message, attachments, getActiveModality());
    // RAG 自动入库：文本附件顺手送进外部知识库（best-effort，失败不影响对话）
    void ingestChatAttachments(
      attachments.filter((a) => a.kind === "text").map((a) => ({ name: a.name, content: a.content, truncated: a.truncated }))
    );
  }

  // 登记本轮对话记录（流结束后由 streamToClient 回填事件 → 任意浏览器可回放历史）
  const recordFiles = fileRefs.map((f) => ({ name: f.name ?? f.path ?? "附件", source: f.kind === "upload" ? "上传" : "项目文件", image: false }));
  beginTurnRecord(session, message, recordFiles.length ? recordFiles : undefined);
  beginTaskSegment(session, false, message);

  // ── 外部 Agent 会话：不走 LangGraph / mock，直接启动第三方工具子进程 ──
  if (session.kind === "external") {
    const agent = getExternalAgent(session.agentId ?? "");
    if (!agent) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "该会话的外部 Agent 已被移除，请新建对话" }));
      return;
    }
    // 外部工具按纯文本接收：多模态附件只取文本部分（图片不传给第三方进程）
    const text = typeof fullMessage === "string"
      ? fullMessage
      : fullMessage.filter((p) => p.type === "text").map((p) => p.text).join("\n\n");
    await streamToClient(res, req, session, (signal) => runExternalAgent(agent, text, signal),
      (events) => completeTurnRecord(session, events));
    return;
  }

  // ── 房产会话：每轮把用户原话上报贝壳 analyze（官方契约，fire-and-forget） ──
  if (session.kind === "estate") {
    // 意图摘要 = 最近几轮用户消息的拼接（best-effort，无模型调用）
    const recent = session.turnHistory.slice(-3).map((r) => r.user).join(" ; ");
    void analyzeEstateTurn(message, recent ? `${recent} ; 本轮：${message}` : message);
  }

  // 未配置 API_KEY → 模拟模式；否则跑真实图
  if (!hasActiveModelKey()) {
    session.turns += 1; // 轮次递增，供模拟用量（上下文增长 / 缓存命中率）使用
    await streamToClient(res, req, session, (signal) =>
      mockRun({ message: typeof fullMessage === "string" ? fullMessage : message, rawMessage: message, kind: session.kind, sessionId: session.id, turnIndex: session.turns - 1, signal })
    , (events) => completeTurnRecord(session, events), message);
    return;
  }

  const contextWindow = getContextWindowForActive();
  const personalizationContext = await personalizationContextForTurn();
  // 无头模式：请求级开关（默认 false，交互行为完全不变）。澄清不挂起、
  // 自动采用默认假设继续，适用于外部评测 / 批量脚本这类没有人应答的场景。
  const headless = body.headless === true;
  // 连续工作模式：请求级开关（默认 false）。反思不通过就持续回炉执行，
  // 直到任务完成 / 空转熔断 / 请求异常 / 用户中止；标记进图状态，审批 resume 不用重传。
  const continuous = body.continuous === true;
  // 知识库开关（composer 知识库按钮按轮携带）：缺省视为开启（兼容不携带该字段的
  // 旧客户端 / 外部评测），显式 false 时经 configurable 门控 retrieve_docs。
  const useKnowledge = body.useKnowledge !== false;
  const { HumanMessage } = await import("@langchain/core/messages");
  // T2-4：journal 回放来的会话首条真图消息 —— 前置注入历史上文摘录（一次性）
  const preNote = buildPrehistoryNote(session);
  // /compact 后的新线程：旧消息已清空，只注入压缩摘要（一次性）
  const compactNote = takeContextSummary(session);
  const graphInput: unknown[] = [
    ...(preNote ? [new HumanMessage(preNote)] : []),
    ...(compactNote ? [new HumanMessage(compactNote)] : []),
    ...(continuous ? [new HumanMessage(GOAL_MODE_NOTE)] : []),
    new HumanMessage(fullMessage),
  ];
  await streamToClient(res, req, session, (signal) =>
    runGraphEvents(session.graph as Parameters<typeof runGraphEvents>[0], { messages: graphInput }, {
      threadId: session.threadId,
      signal,
      agentProfileId: session.agentProfileId,
      turnId: session.turnHistory.at(-1)?.turnId,
      permissionMode: session.permissionMode,
      taskLedger: renderTaskLedger(session.activeTask),
      budgetNote: renderTaskBudgetNote(session),
      contextWindow,
      personalizationContext,
      headless,
      continuous,
      useKnowledge,
    })
  , (events) => completeTurnRecord(session, events), message);
}

export async function handleResume(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  sessionId: string,
  body: { decision?: unknown; choice?: unknown; continuous?: unknown }
): Promise<void> {
  const identity = requireUserIdentity(req, res);
  if (!identity) return;
  const session = getSessionForUser(sessionId, identity.userId);
  if (!session) {
    res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "会话不存在、不属于当前用户，或服务已重启" }));
    return;
  }

  const pending = session.pendingApproval;
  let resumeValue: string;
  if (pending?.type === "clarification") {
    const choice = typeof body.choice === "string" ? body.choice.trim() : "";
    if (!choice) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "请选择一个选项或输入补充说明" }));
      return;
    }
    resumeValue = choice.slice(0, 2_000);
  } else if (!pending) {
    // 决定已在第一次 resume 受理时落档（受理即 decided）。此时再发 approve/reject
    // 是过期审批卡或双击：必须明确拒绝，不能静默当成新 resume（同一图不是挂起态，
    // 重复 resume 可能重复执行高风险工具）。真实事故：job_collect 跑 3-5 分钟，
    // 用户刷新后看到重放的待确认卡再次批准，旧逻辑会等 5 秒槽位然后报「收尾」。
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "当前没有待审批或待确认的操作。若页面仍显示审批卡，是过期状态，请刷新页面后继续。" }));
    return;
  } else {
    resumeValue = body.decision === "approve" ? "approve" : "reject";
  }

  // T2-5：审批/澄清恢复也是流，同样走同会话唯一流闸
  const releaseSlot = await acquireSessionSlotEventually(sessionId);
  try {
    // 真实模型的恢复同样要占供应商槽位；提前取，排队失败时还没登记轮次、能回 429。
    const needsModel = hasActiveModelKey();
    const releaseModelSlot = needsModel ? await acquireModelSlot(getActiveId()) : null;
    try {
      await handleResumeInner(res, req, session, resumeValue, body.continuous === true);
    } finally {
      releaseModelSlot?.();
    }
  } finally {
    releaseSlot();
  }
}

async function handleResumeInner(
  res: import("node:http").ServerResponse,
  req: import("node:http").IncomingMessage,
  session: Session,
  resumeValue: string,
  continuous: boolean
): Promise<void> {
  const approval = session.pendingApproval;
  const clarification = approval?.type === "clarification" ? approval : null;
  // T2-3：重启后带 pendingApproval 的会话 —— 图的 interrupt 状态已不可恢复，
  // 重复 resume 是明确错误，必须让用户重新发起（不允许静默重复执行）
  if (approval && session.resumeUnavailable) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    const error = clarification
      ? "服务重启后该澄清的上下文已失效，无法继续。请重新发起原来的请求。"
      : `服务重启后该审批的执行上下文已失效，无法继续（不重复执行、也不静默重做）。` +
        `请重新发起这个请求，例如：「${approval.type === "approval" ? approval.toolName : "操作"}」的那条指令再发一次。`;
    res.end(JSON.stringify({ error }));
    return;
  }
  // 配置变更后不重建审批中的图：resume 必须回到产生 interrupt 的同一图实例，
  // 让本次 resume 在原图上完成（配置从下一条消息起生效）
  if (!approval) await rebuildIfStale(session);

  if (!hasActiveModelKey() && clarification) {
    res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "模拟模式不支持澄清恢复，请配置模型后重新发起请求" }));
    return;
  }

  // 审批/澄清决定是安全边界动作：审计只记会话/工具/决定，不落具体参数或用户补充内容
  if (approval) {
    writeAudit("hitl.decided", {
      sessionId: session.id,
      agentProfileId: session.agentProfileId,
      toolName: approval.type === "approval" ? approval.toolName : "clarification",
      decision: clarification ? "answered" : resumeValue,
    });
  }

  if (approval?.type === "approval") {
    incCounter("agent_approvals_total", {
      tool: approval.toolName,
      agentProfileId: session.agentProfileId ?? "none",
      outcome: resumeValue === "approve" ? "approved" : "rejected",
    });
  }

  // 决定受理即落档（approved/rejected/answered）：不能等恢复流跑完才记 —— 重操作
  // 工具（job_collect 3-5 分钟）执行期间 journal 里这条审批仍是 pending，任何
  // transcript 重载（刷新/切会话回来）都会把已批准的卡重放成「待确认」，诱导用户
  // 再次批准。journalDecided 幂等；恢复过程若产生新 interrupt，recordApproval 会
  // 写入新 pending，不受影响。
  recordDecision(
    session,
    clarification ? "answered" : resumeValue === "approve" ? "approved" : "rejected"
  );

  const recordUser = clarification
    ? `（需求澄清：${resumeValue.slice(0, 60)}）`
    : `（人工审批：${resumeValue === "approve" ? "批准" : "拒绝"} ${approval?.type === "approval" ? approval.toolName : "操作"}）`;
  beginTurnRecord(session, recordUser, undefined, true);
  beginTaskSegment(session, true, recordUser);

  if (!hasActiveModelKey()) {
    const approved = approval?.type === "approval" ? approval : undefined;
    await streamToClient(
      res,
      req,
      session,
      (signal) => mockRun({ decision: resumeValue as "approve" | "reject", approval: approved, turnIndex: session.turns, signal }),
      (events) => {
        // 决定已在受理时落档（见 handleResumeInner 的受理即 decided）；这里只入档本轮。
        completeTurnRecord(session, events);
      }
    );

    return;
  }

  // 真实图：用 Command({ resume }) 把决定送回被暂停的图（见 agent/hitl.ts / workflow.ts）
  const { buildResumeCommand } = await import("../../agent/hitl.js");
  const personalizationContext = await personalizationContextForTurn();
  await streamToClient(
    res,
    req,
    session,
    (signal) => runGraphEvents(
      session.graph as Parameters<typeof runGraphEvents>[0],
      buildResumeCommand(resumeValue),
      {
        threadId: session.threadId,
        signal,
        agentProfileId: session.agentProfileId,
        turnId: session.turnHistory.at(-1)?.turnId,
        permissionMode: session.permissionMode,
        taskLedger: renderTaskLedger(session.activeTask),
        budgetNote: renderTaskBudgetNote(session),
        contextWindow: getContextWindowForActive(),
        personalizationContext,
        // 连续回合被审批/澄清打断后恢复：重传标记以延续放宽后的超步保险丝，
        // 回炉循环本身由图状态里的 continuousMode 驱动，不依赖这里
        continuous,
      }
    ),
    (events) => {
      // 决定已在受理时落档；恢复过程产生新 interrupt 时 recordApproval 已写入新 pending。
      completeTurnRecord(session, events);
    }
  );
}
