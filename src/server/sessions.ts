/**
 * ============================================================
 * sessions.ts — Web 会话存储（内存索引 + journal 持久化）
 * ============================================================
 * 会话分两种：
 *   - kind: "agent"  通用 Agent（默认，正常产品逻辑：工具 + 审批 + 多轮记忆）
 *   - kind: "demo"   内置示例（学习示例 1-4，图结构刻意保持教学形态）
 *
 * 每个会话一张图实例，产品图（agent / estate）共享文件版持久检查点
 * （src/checkpoint.ts）：thread_id 绑定 session id，服务重启后多轮上下文
 * 完整延续；demo 2/3 教学上仍用每图自建的 MemorySaver（进程内记忆）。
 * 会话壳/轮次历史的持久化仍走 journal（session-store.ts），
 * 两层各司其职：journal 管「发生过什么」，checkpoint 管「模型还记得什么」。
 */
import { randomUUID } from "node:crypto";
import { createBasicGraph } from "../agent/basic.js";
import { createMemoryGraph } from "../agent/memory.js";
import { createHitlGraph } from "../agent/hitl.js";
import { createMultiAgentGraph } from "../agent/multi.js";
import { createAgentGraph } from "../agent/general.js";
import { createEstateGraph } from "../agent/estate.js";
import { createJobGraph } from "../agent/job.js";
import { profileIdForKind, type AgentProfileId } from "../agent/profile.js";
import { resolveModelRuntime } from "../model-runtime.js";
import { isPermissionMode, type PermissionMode } from "../agent/permission.js";
import { ensureCheckpointsLoaded, getCheckpointSaver } from "../checkpoint.js";
import { getExternalAgent } from "./external.js";
import {
  journalSession, journalDelete, journalApproval, journalDecided, journalTurn, journalPermission,
  journalCompact, journalContextInjected,
  replaySessions, replaySessionsForUser, journalSnapshot, maybeCompactJournal, type SessionRecord,
} from "./session-store.js";
import type { AgentEvent, InterruptPayload } from "./events.js";
import { canonicalizeTurnEvents, describeTurnStorage, type TurnStorageSummary } from "./turn-record.js";
import type { TaskRunState } from "./task-budget.js";
import { isPostgresBackend } from "./persistence/postgres.js";
import { LOCAL_DEVICE_ID } from "./security/device.js";

export interface DemoMeta {
  id: 1 | 2 | 3 | 4;
  name: string;
  desc: string;
  example: string;
}

/** 内置示例（学习示例）：作为新建对话时的可选预设 */
export const DEMOS: DemoMeta[] = [
  { id: 1, name: "基础 ReAct", desc: "示例 · State / Node / 边 / 工具调用循环", example: "北京现在天气怎么样？顺便帮我算一下 (12+7)*3 等于多少？" },
  { id: 2, name: "对话记忆", desc: "示例 · Checkpointer + thread_id 多轮记忆", example: "我叫小明，请记住我" },
  { id: 3, name: "人工审批", desc: "示例 · interrupt() 暂停 + 人工批准/拒绝", example: "给 boss@example.com 发一封邮件，主题是项目进度" },
  { id: 4, name: "多 Agent", desc: "示例 · Supervisor 主管 + 员工子图协作", example: "帮我查一下北京的天气，然后写一首关于它的四行诗" },
];

export function isDemo(v: unknown): v is 1 | 2 | 3 | 4 {
  return v === 1 || v === 2 || v === 3 || v === 4;
}

export type SessionKind = "agent" | "estate" | "job" | "demo" | "external";

/**
 * 这些 kind 的会话由 workflow 图驱动：有 checkpointer（多轮记忆）、受权限模式约束、
 * 压缩后需要清理旧线程、重启后需要注入历史。
 *
 * 新增 Agent 类型必须改这里，而不是在各调用点各写一份 `kind === "agent" || "estate"` ——
 * 加求职 Agent 时正因为四处各写一份，漏掉了权限 chip、压缩清理与历史注入三处。
 */
const AGENT_KINDS: readonly SessionKind[] = ["agent", "estate", "job"];

export function isAgentKind(kind: SessionKind | null | undefined): boolean {
  return kind != null && AGENT_KINDS.includes(kind);
}

/** 一轮对话的服务端记录：用户消息 + 该轮全部 AgentEvent（供任意浏览器回放历史） */
export interface TurnRecord {
  /** 稳定轮次 id：结构化日志、journal 与回放共用，不进入模型上下文。 */
  turnId: string;
  /** 该轮执行的 Agent profile；demo / external 为 null（不参与 Agent 能力隔离） */
  agentProfileId: AgentProfileId | null;
  /** 用户消息文本（审批/澄清恢复轮为「（批准/拒绝 xx）」「（需求澄清：…）」标记） */
  user: string;
  /**
   * 审批 / 澄清恢复事件。UI 必须并入同一用户轮的助手块，
   * 否则一次完整对话会出现多个头像和多套用量摘要。
   */
  continuation?: boolean;
  /** 随消息附加的文件元信息（与前端 user block 的 files 对应） */
  files?: Array<{ name: string; source: string; image: boolean }>;
  /** 该轮 SSE 推给前端的全部事件（含 usage/error/interrupt，不含 done） */
  events: AgentEvent[];
  /** journal 投影的归并/裁剪说明；仅在确有压缩时写入，不进入模型上下文。 */
  storage?: TurnStorageSummary;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
}

const MAX_TURN_RECORDS = 100;   // 每会话最多保留轮数

export interface Session {
  id: string;
  kind: SessionKind;
  /** 会话创建时确定的 Agent 能力 profile；demo / external 没有可执行 profile */
  agentProfileId: AgentProfileId | null;
  demo: 1 | 2 | 3 | 4 | null;
  /** kind === "external"：接入的第三方 Agent id（external.ts 注册表） */
  agentId: string | null;
  /** 所属用户（PostgreSQL 模式）；文件模式等于设备身份。 */
  userId: string;
  /** 浏览器设备隔离键；API 只能访问本用户设备的会话。 */
  deviceId: string;
  /** 归属的项目文件夹（"default" = 未归属会话的内部兜底标识） */
  projectId: string;
  title: string;
  createdAt: number;
  /** 本会话的图实例（通用 Agent / Demo 2/3 的 checkpointer 记忆存于实例内） */
  graph: unknown;
  /** thread_id 与 session 绑定，同一会话多轮共享记忆 */
  threadId: string;
  /** Demo 3 / 需求澄清：是否正处于 interrupt 等待用户回复 */
  pendingApproval: InterruptPayload | null;
  /** 建图时的配置版本号 —— 配置变更后首次使用时按需重建图（见 rebuildIfStale） */
  configVersion: number;
  /** 已完成的对话轮数（供 mock 模式模拟用量递增 / 缓存命中率） */
  turns: number;
  /** 服务端对话记录（每轮用户消息 + 全部事件），任意浏览器都能回放历史 */
  turnHistory: TurnRecord[];
  /** T2-4：journal 回放来的会话，首次发消息时把历史轮注入为上文（随后置 false） */
  resumeUninjected: boolean;
  /** T2-3：重启后带 pendingApproval 的会话 —— 图 interrupt 状态无法恢复，resume 将给出明确引导 */
  resumeUnavailable: boolean;
  /** 上下文压缩摘要：下一轮真图调用时注入，替代被清空的旧线程记忆 */
  contextSummary: string | null;
  /** 摘要是否已注入当前线程（注入后不再重复占预算） */
  contextSummaryInjected: boolean;
  /** 最近一次压缩覆盖到的轮次；自动压缩据此避免同一轮重复摘要。 */
  lastCompactTurnId: string | null;
  /** 会话级权限模式：只读 / 审批（默认）/ 自主 / 自动 —— 工具执行闸门（permission.ts） */
  permissionMode: PermissionMode;
  /** 当前逻辑任务的跨审批预算与工具台账；只驻留内存，不写 checkpoint。 */
  activeTask: TaskRunState | null;
  /** 最近一次渲染好的任务台账；注入模型 system 注记，帮助跨审批继续。 */
  taskLedger: string;
}

const sessions = new Map<string, Session>();

/** 全局配置版本号 + 每用户增量；模型配置切换只让该用户的会话重建。 */
let configVersionCounter = 1;
const userConfigVersionDeltas = new Map<string, number>();
export function bumpConfigVersion(userId?: string): void {
  if (userId) {
    userConfigVersionDeltas.set(userId, (userConfigVersionDeltas.get(userId) ?? 0) + 1);
    return;
  }
  configVersionCounter += 1;
}
export function currentConfigVersion(userId?: string): number {
  return configVersionCounter + (userId ? userConfigVersionDeltas.get(userId) ?? 0 : 0);
}

export function buildGraph(
  kind: SessionKind,
  demo: 1 | 2 | 3 | 4 | null,
  sessionId?: string,
  userId = LOCAL_DEVICE_ID,
): unknown {
  // 建图时冻结当前「供应商 × 模型」快照：主图和 inherit 子代理必须使用同一模型，
  // 不能被另一个并发会话随后的切换悄悄改掉。
  if (kind === "agent") return createAgentGraph(sessionId, resolveModelRuntime({ mode: "inherit" }, userId) ?? undefined, userId);
  // 房产 Agent：贝壳工具集 + 同一形态（ReAct + 记忆 + 审批），见 agent/estate.ts
  if (kind === "estate") return createEstateGraph(sessionId, resolveModelRuntime({ mode: "inherit" }, userId) ?? undefined, userId);
  // 求职岗位 Agent：内置求职工具集 + 同一形态（ReAct + 审批 + 反思）
  if (kind === "job") return createJobGraph(sessionId, resolveModelRuntime({ mode: "inherit" }, userId) ?? undefined, userId);
  switch (demo) {
    case 1: return createBasicGraph(sessionId);
    case 2: return createMemoryGraph(sessionId);
    case 3: return createHitlGraph(sessionId);
    case 4: return createMultiAgentGraph(sessionId);
    default: return createAgentGraph(sessionId, undefined, userId);
  }
}

/**
 * 配置变更后该会话首次使用时：用当前配置重建图。
 * 产品图（agent / estate）共享持久检查点 —— 重建只换「模型接线」，
 * 对话记忆保留在原线程上（改配置不再失忆）；
 * 唯一例外：重建时若挂着未决审批，interrupt 残留的线程状态不可与新输入
 * 续用，删掉持久线程（等价旧行为：重建即失忆），并清空审批标记。
 * demo 2/3 重建后自建 MemorySaver 空态（教学形态，记忆随重建重置）。
 */
export async function rebuildIfStale(session: Session): Promise<boolean> {
  if (session.kind === "external") return false; // 外部会话无图，不需要重建
  const targetVersion = currentConfigVersion(session.userId);
  if (session.configVersion === targetVersion) return false;
  if (session.pendingApproval) {
    void getCheckpointSaver(session.userId).deleteThread(session.threadId); // fire-and-forget：内存态在 promise 体内同步先删
  }
  session.graph = buildGraph(session.kind, session.demo, session.threadId, session.userId);
  session.configVersion = targetVersion;
  session.pendingApproval = null; // 旧图上的 interrupt 状态随重建失效
  if (session.contextSummary) session.contextSummaryInjected = false;
  return true;
}

export function createSession(
  kind: SessionKind,
  demo: 1 | 2 | 3 | 4 | null,
  projectId: string | undefined,
  title?: string,
  agentId?: string | null,
  userId: string = LOCAL_DEVICE_ID,
  deviceId: string = userId,
): Session {
  // 外部 Agent 会话不建 LangGraph：每条消息直接启动第三方工具的子进程（external.ts）
  const external = kind === "external" ? getExternalAgent(agentId ?? "") : undefined;
  if (kind === "external" && !external) throw new Error("外部 Agent 不存在或已被移除");
  const defaultTitle = external ? external.name
    : kind === "demo" ? `${DEMOS.find((d) => d.id === demo)?.name ?? "示例"} 示例`
    : kind === "estate" ? "房产找房"
    : kind === "job" ? "求职岗位"
    : "新对话";
  const sessionId = randomUUID();
  const threadId = `web-${randomUUID()}`;
  const session: Session = {
    id: sessionId,
    kind,
    agentProfileId: profileIdForKind(kind),
    demo: kind === "demo" ? demo : null,
    agentId: external?.id ?? null,
    userId,
    deviceId,
    projectId: projectId || "default",
    title: title?.trim() || defaultTitle,
    createdAt: Date.now(),
    graph: kind === "external" ? null : buildGraph(kind, demo, threadId, userId),
    threadId,
    pendingApproval: null,
    configVersion: currentConfigVersion(userId),
    turns: 0,
    turnHistory: [],
    resumeUninjected: false,
    resumeUnavailable: false,
    contextSummary: null,
    contextSummaryInjected: false,
    lastCompactTurnId: null,
    permissionMode: "approve",
    activeTask: null,
    taskLedger: "",
  };
  sessions.set(session.id, session);
  // T2-2：创建即落 journal —— 白名单挑字段（Session 内含编译图/内存结构，严禁整只序列化）
  journalSession({
    id: session.id, kind: session.kind,
    demo: session.demo, agentId: session.agentId, userId: session.userId, deviceId: session.deviceId,
    projectId: session.projectId, title: session.title, createdAt: session.createdAt, threadId: session.threadId,
    permissionMode: session.permissionMode,
  });
  return session;
}

// ---------------------------------------------------------------------------
// 服务端对话记录：开始一轮 / 流结束后回填事件 / 读取
// ---------------------------------------------------------------------------

/** 流开始前调用：登记本轮的用户消息（files 与前端 user block 的 files 同形） */
export function beginTurnRecord(
  session: Session,
  user: string,
  files?: Array<{ name: string; source: string; image: boolean }>,
  continuation = false
): TurnRecord {
  const record: TurnRecord = {
    turnId: randomUUID(),
    agentProfileId: session.agentProfileId,
    user,
    ...(continuation ? { continuation: true } : {}),
    files,
    events: [],
    startedAt: Date.now(),
  };
  session.turnHistory.push(record);
  if (session.turnHistory.length > MAX_TURN_RECORDS) {
    session.turnHistory.splice(0, session.turnHistory.length - MAX_TURN_RECORDS);
  }
  return record;
}

/** 流结束后调用：把该轮实际推送的事件挂到最后一条记录上（含被中止的部分轮） */
export function completeTurnRecord(session: Session, events: AgentEvent[]): void {
  const record = session.turnHistory.at(-1);
  if (!record) return;
  const canonical = canonicalizeTurnEvents(events);
  record.events = canonical.events;
  const storage = describeTurnStorage(canonical.storage);
  if (storage) record.storage = storage;
  record.finishedAt = Date.now();
  record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
  // T2-2：完整轮次落 journal（含被中止的部分轮；失败自吞，不影响回答流）
  journalTurn(
    session.id,
    session.kind,
    record.turnId,
    record.startedAt,
    record.durationMs,
    record.user,
    record.files,
    record.events,
    record.continuation,
    record.storage
  );
  void maybeCompactJournal(); // 后台探 journal 大小，超阈值自动 compact
}

export function getTurnHistory(session: Session): TurnRecord[] {
  return session.turnHistory;
}

/** 项目删除后，把其会话迁移到未归属（内部 default） */
export function moveSessions(fromProjectId: string, toProjectId: string, userId?: string): number {
  let moved = 0;
  for (const s of sessions.values()) {
    if (s.projectId === fromProjectId && (!userId || s.userId === userId)) {
      s.projectId = toProjectId;
      moved += 1;
    }
  }
  return moved;
}

export function getSession(id: string): Session | undefined {
  return sessions.get(id);
}

/** 业务 API 的唯一入口：会话 id 必须与真实 userId 同时匹配才返回。 */
export function getSessionForUser(id: string, userId: string): Session | undefined {
  const session = sessions.get(id);
  return session?.userId === userId ? session : undefined;
}

/** 兼容旧调用（文件模式设备身份即用户）；新代码统一用 getSessionForUser。 */
export function getSessionForDevice(id: string, deviceId: string): Session | undefined {
  const session = sessions.get(id);
  return session && (session.userId === deviceId || session.deviceId === deviceId) ? session : undefined;
}

/** Browser Use 使用 threadId 作为会话键，必须沿 threadId 再做一次用户归属校验。 */
export function getSessionByThreadForUser(threadId: string, userId: string): Session | undefined {
  for (const session of sessions.values()) {
    if (session.threadId === threadId && session.userId === userId) return session;
  }
  return undefined;
}

/** 兼容旧调用（文件模式设备身份即用户）；新代码统一用 getSessionByThreadForUser。 */
export function getSessionByThreadForDevice(threadId: string, deviceId: string): Session | undefined {
  for (const session of sessions.values()) {
    if (session.threadId === threadId && (session.userId === deviceId || session.deviceId === deviceId)) return session;
  }
  return undefined;
}

export function listSessions(userId?: string): Session[] {
  return [...sessions.values()]
    .filter((session) => !userId || session.userId === userId)
    .sort((a, b) => b.createdAt - a.createdAt);
}

/** 切换会话权限模式：只改字段 + 落 journal，下一轮消息即生效（无需重建图）。
 *  值合法性由路由层校验（isPermissionMode），这里只做赋值。 */
export function updatePermissionMode(session: Session, mode: PermissionMode): void {
  session.permissionMode = mode;
  journalPermission(session.id, mode);
}

export function deleteSession(id: string): boolean {
  const session = sessions.get(id);
  const gone = sessions.delete(id);
  if (gone) {
    journalDelete(id); // T2-2：删除也落 journal（重启后同样消失）
    // 产品图的持久检查点一并清理，否则 checkpoints.ndjson 里的死线程只增不减；
    // demo / external 线程从没写过日志，deleteThread 是无害空操作。
    if (session) void getCheckpointSaver(session.userId).deleteThread(session.threadId);
  }
  return gone;
}

/** 高风险工具进入人工审批 / 需求澄清进入等待（pending）：streamToClient 的 interrupt 分支调用 */
export function recordApproval(session: Session, payload: InterruptPayload): void {
  session.pendingApproval = payload;
  journalApproval(session.id, payload.type === "approval" ? payload.toolName : "clarification", payload);
}

/** 用户已做出决定（approve/reject/answered）：resume 完成回调里调用，一次性转移。
 *  坑：正常完成的 done 事件会先把内存 pendingApproval 清空，onDone 回调才执行
 *  —— 所以这里不能判断内存状态，journal 幂等（already decided 的 pending 会被回放层忽略）。
 *  若恢复过程中产生新 interrupt，streamToClient 会保留新 pending，onDone 不应再清空。 */
export function recordDecision(session: Session, status: "approved" | "rejected" | "answered"): void {
  journalDecided(session.id, status);

  session.pendingApproval = null;
}

// ---------------------------------------------------------------------------
// T2-2/T2-4：启动回放 —— journal → 内存会话（图新建成 MemorySaver 空态，
// 多轮记忆用「注入历史上文」续命；interrupt 状态不可恢复则明确标记）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// T2-4：重启后历史注入（降级路径）—— 产品图有持久检查点时不再走这里
// （restoreSessions 已按 hasCheckpoint 关掉 resumeUninjected）；仍命中的是
// demo 2/3、旧数据或纯 mock 轮次：第一轮真图调用时把最近几轮对话拼成
// 一条「上文摘录」注入。一次性：注入后 resumeUninjected 置 false。
// ---------------------------------------------------------------------------
const PREHISTORY_MAX_TURNS = 12;   // 最多注入最近 12 轮
const PREHISTORY_USER_MAX = 2_000; // 单轮用户话上限（字符）
const PREHISTORY_AI_MAX = 4_000;   // 单轮助手话上限（字符）

/** 这些 kind 的图带 checkpointer（多轮记忆），值得注入历史；其它（demo1/4 无记忆图）不必 */
function hasSessionMemory(kind: Session["kind"], demo: Session["demo"]): boolean {
  return isAgentKind(kind) || kind === "external" || demo === 2 || demo === 3;
}

/** 取「上一轮文件发生前」的上文摘录；返回 null 表示无需注入。
 *  副作用：无论是否注入，调用一次后 resumeUninjected 置 false（只试一次）。 */
export function buildPrehistoryNote(session: Session): string | null {
  if (!session.resumeUninjected || !session.turnHistory.length) return null;
  session.resumeUninjected = false; // 无论注入成功与否只试一次（避免反复占上下文）
  if (!hasSessionMemory(session.kind, session.demo)) return null;
  const pasted: string[] = [];
  for (const t of session.turnHistory.slice(-PREHISTORY_MAX_TURNS)) {
    const ai = t.events.filter((e) => e.type === "token").map((e) => (e as { text: string }).text).join("");
    if (!ai.trim()) continue; // 纯工具/审批轮（无生成文本）不进摘录
    pasted.push(`用户: ${t.user.slice(0, PREHISTORY_USER_MAX)}`);
    pasted.push(`助手: ${ai.slice(0, PREHISTORY_AI_MAX)}`);
  }
  if (!pasted.length) return null;
  return `【以下是你此前（服务重启前）与用户的对话摘录，用于延续上下文；一切以用户新消息为准】\n\n${pasted.join("\n")}`;
}

/** 取出待注入的压缩摘要（一次性）。注入后线程记忆从摘要继续生长。 */
export function takeContextSummary(session: Session): string | null {
  if (!session.contextSummary || session.contextSummaryInjected) return null;
  session.contextSummaryInjected = true;
  journalContextInjected(session.id);
  return `【上下文压缩摘要（此前对话已被压缩，以下内容用于延续上下文）】\n\n${session.contextSummary}`;
}

export async function restoreSessions(userId?: string): Promise<number> {
  // F0：先回放持久检查点 —— 产品图的图实例虽是新建的，但共享检查点里
  // 已有各 thread 的完整多轮状态，重启后第三轮依然记得前两轮。
  if (isPostgresBackend() && !userId) return 0;
  const saver = await ensureCheckpointsLoaded(userId);
  if (isPostgresBackend()) {
    if (!userId) return 0;
    await replaySessionsForUser(userId);
  } else {
    await replaySessions();
  }
  const records = journalSnapshot().filter((rec) => {
    if (!userId) return true;
    return (rec.userId ?? rec.deviceId ?? LOCAL_DEVICE_ID) === userId;
  });
  let restored = 0;
  for (const rec of records) {
    if (sessions.has(rec.id)) continue;
    const kind = rec.kind;
    // 外部 Agent 没有可执行图；journal 在回放阶段已拒绝未知 kind。
    const hasGraph = kind !== "external";
    const pend = rec.pendingApproval;
    const threadId = rec.threadId || `web-${randomUUID()}`;
    const recordUserId = rec.userId ?? rec.deviceId ?? LOCAL_DEVICE_ID;
    const graph = hasGraph ? buildGraph(kind, rec.demo, threadId, recordUserId) : null;
    // 有持久检查点的产品会话：完整线程记忆已随检查点恢复，不再注入
    // journal 摘录（避免同一历史进两遍上下文）；无检查点的（旧数据 / demo /
    // 纯 mock 轮次）维持摘录注入路径不变。
    const hasCheckpoint = saver.hasThread(threadId);
    const session: Session = {
      id: rec.id,
      kind,
      // kind 是唯一权威；旧 journal 的 profile 字段只做兼容展示，不参与身份判定。
      agentProfileId: profileIdForKind(kind),
      demo: rec.demo,
      agentId: rec.agentId,
      userId: recordUserId,
      deviceId: rec.deviceId ?? recordUserId,
      projectId: rec.projectId,
      title: rec.title || "已恢复的对话",
      createdAt: rec.createdAt,
      graph,
      threadId,
      pendingApproval: pend && pend.status === "pending" ? (pend.payload as InterruptPayload) : null,
      configVersion: currentConfigVersion(recordUserId),
      turns: rec.turns,
      turnHistory: rec.turnHistory.map((t) => ({
        turnId: t.turnId ?? randomUUID(),
        agentProfileId: profileIdForKind(kind),
        user: t.user,
        continuation: t.continuation === true,
        files: t.files,
        events: t.events as AgentEvent[],
        ...(t.storage && typeof t.storage === "object" ? { storage: t.storage as TurnStorageSummary } : {}),
        startedAt: t.startedAt ?? rec.createdAt,
        finishedAt: t.finishedAt,
        durationMs: t.durationMs,
      })),
      // T2-3：pendingApproval 跨重启仍不放开 resume —— 检查点层虽已具备
      // 中断恢复的数据，上层维持「明确拒绝重复执行」策略（后续再评估放开）。
      resumeUnavailable: Boolean(pend && pend.status === "pending"),
      // T2-4：带历史轮且无持久检查点的会话，下一轮真图调用时注入上文
      resumeUninjected: rec.turns > 0 && !hasCheckpoint,
      contextSummary: rec.contextSummary ?? null,
      contextSummaryInjected: rec.contextSummaryInjected === true,
      lastCompactTurnId: rec.lastCompactTurnId ?? null,
      permissionMode: rec.permissionMode ?? "approve",
      activeTask: null,
      taskLedger: "",
    };
    sessions.set(session.id, session);
    restored += 1;
  }
  return restored;
}

const restoredUsers = new Set<string>();
const userRestorePromises = new Map<string, Promise<number>>();

/**
 * PostgreSQL 模式按用户懒加载会话事件。
 * 路由在认证后调用；同一用户的并发首请求共享一次回放，避免重复构建图。
 */
export async function ensureUserSessions(userId: string): Promise<number> {
  if (!isPostgresBackend()) return 0;
  if (restoredUsers.has(userId)) return 0;
  const pending = userRestorePromises.get(userId);
  if (pending) return pending;
  const task = restoreSessions(userId)
    .then((count) => {
      restoredUsers.add(userId);
      return count;
    })
    .finally(() => userRestorePromises.delete(userId));
  userRestorePromises.set(userId, task);
  return task;
}

/** 测试专用：清空内存会话与 owner 懒加载状态。 */
export function resetSessionsForTests(): void {
  sessions.clear();
  restoredUsers.clear();
  userRestorePromises.clear();
}
/** （内部信息导出）当前恢复的会话数 —— 启动日志用 */
export function countSessions(): number {
  return sessions.size;
}
