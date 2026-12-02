/**
 * views/browser-use.ts — Browser Use 右侧实时画面：轮询与状态机（M4 批次 4.4 起）
 * ============================================================
 * 面板渲染已迁往 Vue（browser-dock-vue.vue + stores/browser-dock.ts）；本文件
 * 保留全部「行为」职责：
 *  1. 1.2s 轮询认证 API（画面内容不落 localStorage）；
 *  2. 会话隔离判定（当前会话一变就收起，返回原会话再恢复）；
 *  3. 关闭按钮的服务端会话清理；
 *  4. 工具卡上的「重新打开」提示（由通用工具卡增强注册表调用）。
 * 渲染数据经 window 快照通道推给 Vue（bundle 与 1:1 副本是两个模块实例，
 * 各有独立 pinia；e2e 从 1:1 副本驱动时只有 window 两边都可见）。
 */
import { ApiError, api } from "../../core/api.js";
import { $ } from "../../core/dom.js";
import { state } from "../../core/state.js";
import { toast } from "../../ui/toast.js";
import type {
  BrowserControlMode, BrowserDockSnapshot, BrowserDockUserInput, BrowserInteractionAck,
  BrowserInteractionRequest,
} from "../../stores/browser/browser-dock.js";
import type { BrowserPageState, ToolPart } from "../../modules/types.js";

const POLL_INTERVAL_IDLE_MS = 1_200;
const POLL_INTERVAL_INTERACTIVE_MS = 500;
/** 手动打开浏览器的默认首页：之后由用户在地址栏自行跳转（服务端仍过 SSRF 防线）。 */
const MANUAL_BROWSER_HOME = "https://www.bing.com/";

/**
 * 聊天会话 UUID → 该会话的 Browser Use threadId。
 * 画面只展示当前聊天会话的绑定，后台会话的浏览器继续在服务端运行，
 * 但不允许因为另一个会话的工具事件突然抢占当前画面。
 */
const browserDockByChat = new Map<string, string>();
/** 发起过求职采集/登录的聊天会话；job 源同一时间只有一个服务端 live。 */
const jobDockByChat = new Set<string>();
/** 正在探测「这轮是否需要内嵌画面」的会话；进度事件连发时只发一次请求。 */
const jobNotifyProbeInFlight = new Set<string>();
let pollTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前可见画面的 Browser Use threadId；null 表示没有可见浏览器。 */
let dockSessionId: string | null = null;
/** 当前可见画面所属的聊天会话 UUID，用于跨会话防御。 */
let dockOwnerSessionId: string | null = null;
let lastUpdatedAt = 0;
/** 每次切换可见浏览器目标都递增；旧请求回来时不得覆盖新会话。 */
let dockGeneration = 0;
/** 按目标 key 防重入，不同会话/不同来源的轮询可以并行。 */
const inFlightPolls = new Set<string>();
/** 每个 Browser Use 会话的下一条 interaction sequence；只在服务端 ack 后推进。 */
const interactionSequences = new Map<string, number>();
/** 同会话人工交互严格串行，避免 down/move/up 或键盘文本乱序。 */
const interactionChains = new Map<string, Promise<unknown>>();
/** 上一次发布的快照：同会话的字段增量合并，字段未变就不推送。 */
let lastSnapshot: BrowserDockSnapshot | null = null;

// ---------------------------------------------------------------------------
// 求职采集实时画面（job 源）：采集/登录浏览器是无头的，右侧画面是用户唯一
// 能「看着采集」的窗口。job 模式与 Browser Use 会话模式互斥 —— 已在看
// Browser Use 时不抢占；采集结束时连续两次探到无活动才收起（防轮询间隙闪退）。
// ---------------------------------------------------------------------------
interface JobLiveView {
  phase: "login" | "collecting";
  platform: string;
  collected: number;
  message: string;
  url: string;
  startedAt: number;
  /** 帧序号：服务端只在画面内容真正变化时递增；不变就不换 img src，
   *  否则 <img> 每次轮询重载（先清空再等加载）会导致画面一直闪烁。 */
  frameId: number;
  /** 只有无头（Docker）模式需要内嵌画面；本地有可见浏览器窗口时为 false。 */
  embedded: boolean;
}
let jobMode = false;
let jobIdlePolls = 0;
let jobBoundSession: string | null = null;
let lastJobFrameId = -1;

function publish(partial: Partial<BrowserDockSnapshot> & { visible: boolean }): void {
  const base: BrowserDockSnapshot = {
    ownerSessionId: dockOwnerSessionId ?? "",
    sessionId: dockSessionId ?? "",
    visible: partial.visible,
    title: "等待网页",
    url: "about:blank",
    stateText: "未连接",
    stateTone: "",
    meta: "会话隔离 · 空闲 10 分钟自动关闭",
    screenshotSrc: "",
    interactive: false,
    controlMode: "agent",
    controlChangedAt: 0,
    controlSwitchVisible: false,
    emptyAction: false,
    emptyVisible: true,
    emptyTitle: "等待 Agent 打开网页",
    emptyDetail: "浏览器画面会在这里实时更新",
  };
  const carried = lastSnapshot
    && lastSnapshot.sessionId === (dockSessionId ?? "")
    && lastSnapshot.ownerSessionId === (dockOwnerSessionId ?? "")
    ? lastSnapshot
    : null;
  const next: BrowserDockSnapshot = {
    ...base,
    ...(carried ?? {}),
    ...partial,
    ownerSessionId: dockOwnerSessionId ?? "",
    sessionId: dockSessionId ?? "",
  };
  const changed = JSON.stringify(next) !== JSON.stringify(lastSnapshot);
  lastSnapshot = next;
  if (!changed) return;
  // 直接写 window：本模块在 1:1 过渡树上（e2e 从副本驱动），
  // 动态 import stores/browser-dock.js 会因裸包名 pinia 解析失败。
  // Vue 组件在 bundle 侧订阅同一份快照，window 是两边唯一共同通道。
  window.__agentatlasBrowserDock = next;
  for (const listener of window.__agentatlasBrowserDockListeners ?? []) listener();
}

function showDockShell(): void {
  $("main")?.classList.add("browser-open");
  publish({ visible: true });
}

function hideDockShell(): void {
  dockGeneration += 1;
  $("main")?.classList.remove("browser-open");
  stopPolling();
  jobMode = false;
  jobBoundSession = null;
  dockSessionId = null;
  dockOwnerSessionId = null;
  lastUpdatedAt = 0;
  publish({ visible: false, stateText: "未连接", stateTone: "" });
}

function stopPolling(): void {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

function startPolling(): void {
  stopPolling();
  const tick = async (): Promise<void> => {
    await refreshBrowserDock();
    if (!lastSnapshot?.visible) return;
    const delay = lastSnapshot.controlMode === "user" || lastSnapshot.interactionProtocol === 1
      ? POLL_INTERVAL_INTERACTIVE_MS
      : POLL_INTERVAL_IDLE_MS;
    pollTimer = setTimeout(() => { void tick(); }, delay);
  };
  void tick();
}

function applyPageState(page: BrowserPageState): void {
  const screenshotVersion = page.screenshotUpdatedAt ?? page.updatedAt;
  const shotChanged = screenshotVersion !== lastUpdatedAt;
  if (shotChanged) lastUpdatedAt = screenshotVersion;
  interactionSequences.set(
    page.sessionId,
    Math.max(interactionSequences.get(page.sessionId) ?? 0, page.lastSequence ?? 0),
  );
  const focusHint = page.activeElement?.editable
    ? page.activeElement.labelHint
      ? `可直接输入：${page.activeElement.labelHint}`
      : "可直接输入"
    : "";
  publish({
    visible: true,
    title: page.title || page.url || "未命名页面",
    url: page.url || "about:blank",
    // 底栏只在截图真正换帧时刷新时间戳；纯指针/键盘交互不改动这里，
    // 否则每次操作都会让底栏文字重排，和画面换帧叠在一起像整块在闪。
    ...(shotChanged
      ? { meta: `更新于 ${new Date(screenshotVersion).toLocaleTimeString()} · 会话隔离` }
      : {}),
    stateText: page.error
      ? "页面异常"
      : page.controlMode === "user"
        // 租约到期会在 user/idle 间切换，胶囊文案跟着跳会被读成闪烁；固定一种说法。
        ? "用户操作"
        : page.busy ? "AI 操作中" : "AI 控制",
    // 用户操作期间不再用 busy 色标：每轮交互都让胶囊变色会被读成“在闪”。
    stateTone: page.error ? "" : page.busy ? "busy" : "live",
    interactive: true,
    viewport: page.viewport,
    controlMode: page.controlMode,
    controlChangedAt: page.controlChangedAt,
    interactionProtocol: page.interactionProtocol ?? 0,
    interactionOwner: page.interactionOwner ?? (page.controlMode === "agent" ? "agent" : "idle"),
    safeCursor: page.safeCursor ?? "default",
    activeElement: page.activeElement ?? null,
    manualLeaseUntil: page.manualLeaseUntil ?? null,
    lastSequence: page.lastSequence ?? 0,
    controlSwitchVisible: true,
    emptyVisible: Boolean(page.error),
    ...(shotChanged
      ? { screenshotSrc: `/api/browser/sessions/${encodeURIComponent(page.sessionId)}/screenshot?v=${screenshotVersion}` }
      : {}),
    ...(page.error
      ? { emptyTitle: page.error, emptyDetail: "请让 Agent 重新打开或刷新页面" }
      : {}),
  });
}

function applyJobView(view: JobLiveView): void {
  const label = view.phase === "login" ? "平台登录" : "岗位采集";
  const title = view.platform && view.platform !== "预检" ? `${label} · ${view.platform}` : label;
  // 只有帧号前进了才换 src：img 元素换 src 会先清空再等加载，内容没变也换
  // 就是一直闪（真实事故）。帧没变时省略 screenshotSrc，publish 的 carried
  // 合并保住旧值，img 完全不动。
  const frameChanged = view.frameId !== lastJobFrameId;
  if (frameChanged) lastJobFrameId = view.frameId;
  // 有帧之前（浏览器冷启动 / 登录预检探针还没导航）画布是空的：
  // 此时必须保留空状态并说清在等什么，否则用户看到一块纯黑以为采集卡死
  // （真实反馈：右侧画面打开了但没有任何页面）。
  // frameId=0 表示服务端还没有任何帧，此时连 src 都不能设：请求
  // /api/job/browser/screenshot?v=0 必然 404（实测），img 报错后还会拖慢
  // 首次出图。等 frameId≥1 再挂 src。
  const hasFrame = view.frameId > 0;
  publish({
    visible: true,
    title,
    url: view.url || "about:blank",
    meta: `已采集 ${view.collected} 条 · ${new Date(view.startedAt).toLocaleTimeString()} 开始`,
    stateText: view.message,
    stateTone: "busy",
    // 求职登录/采集画面也开放手动操作：无头容器里用户只能通过这里填验证码、
    // 完成站点安全验证（登录页本身由设置弹窗内的登录窗口承载）。
    interactive: true,
    controlMode: "user",
    controlChangedAt: 0,
    controlSwitchVisible: false,
    ...(frameChanged && hasFrame ? { screenshotSrc: `/api/job/browser/screenshot?v=${view.frameId}` } : {}),
    emptyVisible: !hasFrame,
    ...(hasFrame
      ? {}
      : {
          emptyTitle: /启动/.test(view.message) ? "正在启动采集浏览器" : "等待首个画面",
          emptyDetail: "浏览器起来后会在这里实时显示采集页面；若长时间停在这里，请查看聊天区的提示",
        }),
  });
}

async function refreshJobView(): Promise<void> {
  const owner = jobBoundSession;
  const generation = dockGeneration;
  if (!jobMode || !owner || !sameSession(state.currentId, owner)) { hideDockShell(); return; }
  const key = `job:${owner}:${generation}`;
  if (inFlightPolls.has(key)) return;
  inFlightPolls.add(key);
  try {
    const data = await api<{ view: JobLiveView | null }>("/api/job/browser/view");
    // 请求飞行期间用户可能已切到别的会话并打开了另一份画面；旧响应必须丢弃。
    if (generation !== dockGeneration || !jobMode || jobBoundSession !== owner
      || !sameSession(state.currentId, owner)) return;
    if (!data.view) {
      // 连续两轮无活动才收起：采集两个阶段之间（预检 → 正式采集）短暂空窗不闪退。
      if (++jobIdlePolls >= 2) {
        jobDockByChat.delete(owner);
        hideDockShell();
      }
      return;
    }
    if (!data.view.embedded) {
      // 本地有头模式没有内嵌画面：直接收起，不展示空面板。
      jobDockByChat.delete(owner);
      hideDockShell();
      return;
    }
    jobIdlePolls = 0;
    showDockShell();
    applyJobView(data.view);
  } catch {
    if (generation !== dockGeneration || !jobMode) return;
    if (++jobIdlePolls >= 3) {
      jobDockByChat.delete(owner);
      hideDockShell();
    }
  } finally {
    inFlightPolls.delete(key);
  }
}

/** 统一把会话 UUID / threadId 归一为聊天会话 UUID；未知值保底原样返回。 */
function normalizeChatSessionId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw) return null;
  const byId = state.sessions.find((item) => item.id === raw);
  if (byId) return byId.id;
  const byThread = state.sessions.find((item) => item.threadId === raw);
  return byThread?.id ?? raw;
}

/**
 * 两把会话键是否指向同一个会话。
 *
 * 服务端在不同链路里用两把键：会话 id（uuid，聊天/侧栏用）与 threadId（web-xxx，
 * Browser Use / job-live 用）。工具返回的 sessionId 通常是 threadId，但 mock 与
 * 旧数据可能给会话 id —— 只认其中一把会让右侧画面永远收起
 * （真实事故：browser_open 成功、工具卡写「右侧已打开」，画面却始终不出现）。
 * 两把键任一相等即判定为同一会话。
 */
function sameSession(sessionId: string | null | undefined, key: string | null | undefined): boolean {
  if (!sessionId || !key) return false;
  if (sessionId === key) return true;
  const session = state.sessions.find((item) => item.id === sessionId);
  return Boolean(session?.threadId && session.threadId === key);
}

async function refreshBrowserDock(): Promise<void> {
  if (jobMode) return refreshJobView();
  const owner = dockOwnerSessionId;
  const sessionId = dockSessionId;
  const generation = dockGeneration;
  if (!owner || !sessionId || !sameSession(state.currentId, owner)) { hideDockShell(); return; }
  const key = `browser:${owner}:${sessionId}:${generation}`;
  if (inFlightPolls.has(key)) return;
  inFlightPolls.add(key);
  try {
    const page = await api<BrowserPageState>(`/api/browser/sessions/${encodeURIComponent(sessionId)}`);
    if (generation !== dockGeneration || dockOwnerSessionId !== owner || dockSessionId !== sessionId
      || !sameSession(state.currentId, owner)) return;
    showDockShell();
    applyPageState(page);
  } catch (err) {
    if (generation !== dockGeneration || dockOwnerSessionId !== owner || dockSessionId !== sessionId) return;
    // 404 表示服务端浏览器已关闭/过期：清掉绑定，避免历史工具卡反复尝试；
    // 网络短暂失败只收起当前画面，保留绑定供下一次切回恢复。
    if (err instanceof ApiError && err.status === 404) browserDockByChat.delete(owner);
    publish({
      visible: true,
      stateText: "已关闭",
      stateTone: "",
      meta: err instanceof Error ? err.message : String(err),
      screenshotSrc: "",
    });
    hideDockShell();
  } finally {
    inFlightPolls.delete(key);
  }
}

/** 工具调用了 Browser Use：绑定发起会话；只有当前会话才渲染画面。 */
export function openBrowserDock(sessionId: string, ownerSessionId: string | null = state.currentId): void {
  // 必须先判类型再跑正则：String(undefined) === "undefined" 恰好全是小写字母，
  // 正则放行后 dockSessionId 变成 undefined，后续轮询/导航会拼出
  // /api/browser/sessions/undefined/...（实测出现的真实坏请求）。
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return;
  const owner = normalizeChatSessionId(ownerSessionId);
  if (!owner) return;
  browserDockByChat.set(owner, sessionId);
  if (!sameSession(state.currentId, owner)) return;
  dockGeneration += 1;
  jobMode = false; // Browser Use 会话优先：采集画面让位，不能两个源打架
  jobBoundSession = null;
  dockOwnerSessionId = owner;
  dockSessionId = sessionId;
  lastUpdatedAt = 0;
  publish({
    visible: true,
    title: "正在连接浏览器",
    url: "about:blank",
    stateText: "连接中",
    stateTone: "busy",
    screenshotSrc: "",
    controlMode: "agent",
    controlChangedAt: 0,
    controlSwitchVisible: true,
    emptyVisible: true,
    emptyTitle: "等待 Agent 打开网页",
    emptyDetail: "浏览器画面会在这里实时更新",
  });
  $("main")?.classList.add("browser-open");
  void refreshBrowserDock();
  startPolling();
}

/**
 * 求职采集 / 平台登录有活动：把画面绑定到发起会话；后台会话只记录绑定，不抢占当前画面。
 * 调用方：chat 流的 job_progress 事件、设置页登录按钮。
 */
export function notifyJobLiveProgress(ownerSessionId: string | null = state.currentId): void {
  const owner = normalizeChatSessionId(ownerSessionId);
  if (!owner) return;
  if (jobDockByChat.has(owner)) {
    if (jobMode && sameSession(jobBoundSession, owner)) jobIdlePolls = 0;
    return;
  }
  if (dockSessionId) return;
  if (jobMode && sameSession(jobBoundSession, owner)) { jobIdlePolls = 0; return; }
  if (jobNotifyProbeInFlight.has(owner)) return;
  jobNotifyProbeInFlight.add(owner);
  // 先问服务端这一轮是否需要内嵌画面：本地有可见浏览器窗口时不要登记绑定、
  // 也不要弹一个空面板；后台会话只在确认 embedded 后才记录，切回时才不会闪。
  void (async () => {
    try {
      const data = await api<{ view: JobLiveView | null }>("/api/job/browser/view");
      if (!data.view?.embedded) return;
      jobDockByChat.add(owner);
      if (!sameSession(state.currentId, owner) || dockSessionId) return;
      openJobBrowserDock(owner);
    } catch {
      // 登录/采集尚未登记 live 时忽略；后续进度事件会再触发一次。
    } finally {
      jobNotifyProbeInFlight.delete(owner);
    }
  })();
}

/** 打开 job 源画面并开始轮询；只允许显示绑定到当前聊天会话的画面。 */
export function openJobBrowserDock(ownerSessionId: string | null = state.currentId): void {
  const owner = normalizeChatSessionId(ownerSessionId);
  if (!owner) return;
  jobDockByChat.add(owner);
  if (!sameSession(state.currentId, owner)) return;
  dockGeneration += 1;
  jobMode = true;
  jobIdlePolls = 0;
  jobBoundSession = owner;
  dockOwnerSessionId = owner;
  dockSessionId = null;
  lastJobFrameId = -1; // 重开强制拉一帧新画面（期间可能已错过多次变化）
  publish({
    visible: true,
    title: "岗位采集",
    url: "about:blank",
    stateText: "连接采集画面",
    stateTone: "busy",
    screenshotSrc: "",
    controlMode: "user",
    controlChangedAt: 0,
    controlSwitchVisible: false,
    emptyVisible: true,
    emptyTitle: "等待采集画面",
    emptyDetail: "采集浏览器启动后（登录预检 → 逐平台采集）画面会在这里实时更新",
  });
  $("main")?.classList.add("browser-open");
  void refreshBrowserDock();
  startPolling();
}

/** 在工具卡里补一条轻量状态，原始 JSON 仍按通用工具卡规则保留。 */
export function renderBrowserInToolCard(part: ToolPart, card: HTMLElement, ownerSessionId: string | null = state.currentId): void {
  if (!part.name?.startsWith("browser_") || !part.result) return;
  interface BrowserToolPayload {
    sessionId?: unknown;
    browserUse?: { sessionId?: unknown; title?: unknown; url?: unknown };
  }
  let data: BrowserToolPayload;
  try { data = JSON.parse(part.result.content) as BrowserToolPayload; } catch { return; }
  const sessionId = typeof data.browserUse?.sessionId === "string"
    ? data.browserUse.sessionId
    : typeof data.sessionId === "string" ? data.sessionId : "";
  if (!sessionId) return;
  openBrowserDock(sessionId, ownerSessionId);
  const body = card.querySelector(".tool-body");
  if (!body || body.querySelector(".browser-use-card-note")) return;
  const note = document.createElement("button");
  note.type = "button";
  note.className = "browser-use-card-note";
  note.title = "重新打开右侧浏览器画面";
  note.addEventListener("click", () => openBrowserDock(sessionId, ownerSessionId));
  const strong = document.createElement("strong");
  strong.textContent = "右侧 Browser Use 已打开";
  const detail = document.createElement("span");
  const title = typeof data.browserUse?.title === "string" ? data.browserUse.title : "";
  const url = typeof data.browserUse?.url === "string" ? data.browserUse.url : "";
  detail.textContent = ` · ${title || url || "等待页面画面"}`;
  note.append(strong, detail);
  body.appendChild(note);
}

/** 关闭命令入口：Vue 的关闭按钮只触发命令，服务端清理仍在这里。 */
function closeDockSession(): void {
  const sessionId = dockSessionId;
  const owner = dockOwnerSessionId;
  const wasJob = jobMode;
  if (owner) {
    browserDockByChat.delete(owner);
    jobDockByChat.delete(owner);
  }
  if (sessionId) {
    interactionSequences.delete(sessionId);
    interactionChains.delete(sessionId);
  }
  hideDockShell();
  // job 源没有服务端会话要清理：采集还在后台继续，画面只是观察窗口。
  if (wasJob || !sessionId) return;
  void api(`/api/browser/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  }).catch(() => {});
}

/**
 * 地址栏手动导航：job 源走采集画面导航端点（共享采集浏览器的风控节奏），
 * Browser Use 会话走会话导航端点（openBrowser 同路径：URL 过服务端 SSRF 防线，
 * 会话已关闭时会重新创建并打开）。
 */
async function navigateDock(rawUrl: string): Promise<void> {
  const url = rawUrl.trim();
  if (!url) return;
  if (jobMode) {
    await api("/api/job/browser/navigate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    return;
  }
  // 侧边栏还没打开浏览器时，地址栏直接输入网址也能拉起会话（ensure 不存在才新建）。
  if (!dockSessionId) {
    const owner = normalizeChatSessionId(state.currentId);
    const chat = owner ? state.sessions.find((item) => item.id === owner) : undefined;
    const threadId = chat?.threadId;
    if (!owner || !threadId) {
      toast("请先新建对话，再打开浏览器");
      return;
    }
    await api(`/api/browser/sessions/${encodeURIComponent(threadId)}/ensure`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    openBrowserDock(threadId, owner);
    return;
  }
  await api(`/api/browser/sessions/${encodeURIComponent(dockSessionId)}/navigate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
}

/**
 * 用户在右侧画面手动操作（点击/输入/按键/滚动/清空）。
 * - Browser Use 会话：走会话 operate 端点（认证 + 设备隔离 + 串行队列）；
 * - 求职登录/采集画面：走 job 端点（无头容器里这是填短信验证码、过安全验证的唯一入口）。
 * 输入内容可能是账号密码/验证码，这里不打印、不落任何日志。
 */
async function operateDock(input: BrowserDockUserInput): Promise<boolean> {
  try {
    if (!jobMode && lastSnapshot?.controlMode !== "user") {
      toast("浏览器当前由 AI 控制，请先把右侧开关切换为「用户操作」", "error");
      return false;
    }
    if (jobMode) {
      await api("/api/job/browser/operate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      void refreshJobView();
      return true;
    }
    if (!dockSessionId) return false;
    await api(`/api/browser/sessions/${encodeURIComponent(dockSessionId)}/operate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    // 立即拉一次新画面；轮询在 1.2s 后本来也会到，这里让用户操作即时可见。
    void refreshBrowserDock();
    return true;
  } catch {
    return false;
  }
}

interface BrowserInteractionApiResult extends BrowserInteractionAck {
  state: BrowserPageState;
}

/**
 * Browser Use 新批量交互通道。
 * sequence 只在服务端 ack 后推进；网络结果未知时下一次重试会复用同一序号，
 * 服务端以幂等 ack 消除“已执行但响应丢失”造成的重复输入。
 */
async function interactDock(request: BrowserInteractionRequest): Promise<BrowserInteractionAck | null> {
  if (jobMode || !dockSessionId || request.sessionId !== dockSessionId || lastSnapshot?.controlMode !== "user") return null;
  const sessionId = request.sessionId;
  const previous = interactionChains.get(sessionId) ?? Promise.resolve();
  const run = previous.then(async (): Promise<BrowserInteractionAck | null> => {
    if (dockSessionId !== sessionId || lastSnapshot?.controlMode !== "user") return null;
    let sequence = (interactionSequences.get(sessionId) ?? 0) + 1;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const result = await api<BrowserInteractionApiResult>(
          `/api/browser/sessions/${encodeURIComponent(sessionId)}/operate`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "interaction",
              sequence,
              capture: request.capture ?? "none",
              events: request.events,
            }),
          },
        );
        interactionSequences.set(sessionId, result.ackSequence);
        applyPageState(result.state);
        return result;
      } catch (err) {
        lastError = err;
        // 409 表示服务端序号领先或本批过期：同步最新 state 后换下一个序号重试。
        if (err instanceof ApiError && err.status === 409) {
          await refreshBrowserDock();
          sequence = (interactionSequences.get(sessionId) ?? 0) + 1;
          continue;
        }
        // 400 是确定性参数错误，不重试；429/网络波动重试同一序号即可拿到幂等 ack。
        if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) break;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1)));
      }
    }
    // 输入正文不进入错误文案或 toast；只显示服务端给的动作级原因。
    const message = lastError instanceof ApiError ? lastError.message : "浏览器输入暂时失败，请重试";
    toast(`浏览器操作失败：${message}`, "error");
    void refreshBrowserDock();
    return null;
  });
  interactionChains.set(sessionId, run.then(() => undefined, () => undefined));
  return run;
}

/**
 * 右上角浏览器侧边栏的「打开浏览器」：不经过 Agent，直接为当前会话打开 Browser Use 画面。
 * - 已有绑定：只恢复画面，绝不把用户正在看的页面导航走；
 * - 服务端 ensure：会话存在只刷新画面，不存在才建并打开默认首页；
 * - 地址栏之后可继续手动跳转（仍走 SSRF 防线）。
 */
async function setDockControl(mode: BrowserControlMode): Promise<boolean> {
  if (jobMode || !dockSessionId) return false;
  try {
    await api("/api/browser/sessions/" + encodeURIComponent(dockSessionId) + "/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    });
    await refreshBrowserDock();
    return true;
  } catch (err) {
    toast("切换浏览器控制权失败：" + (err instanceof Error ? err.message : String(err)), "error");
    return false;
  }
}

async function openManualBrowser(): Promise<void> {
  const owner = normalizeChatSessionId(state.currentId);
  if (!owner) {
    toast("请先新建对话，再打开浏览器");
    return;
  }
  const chat = state.sessions.find((item) => item.id === owner);
  const threadId = chat?.threadId;
  if (!threadId) {
    toast("当前会话还没有 threadId，请先发送一条消息再打开浏览器", "error");
    return;
  }
  const bound = browserDockByChat.get(owner);
  if (bound) {
    openBrowserDock(bound, owner);
    return;
  }
  try {
    await api(`/api/browser/sessions/${encodeURIComponent(threadId)}/ensure`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: MANUAL_BROWSER_HOME }),
    });
  } catch (err) {
    toast(`打开浏览器失败：${err instanceof Error ? err.message : String(err)}`, "error");
    return;
  }
  openBrowserDock(threadId, owner);
}

/**
 * 右上角按钮点开侧边栏但还没有浏览器时显示的「选择打开浏览器」空态。
 * 这不是错误页：画面区说明可以手动打开或等 Agent 接管，并给一个打开按钮。
 */
function showBrowserChooser(): void {
  dockGeneration += 1;
  jobMode = false;
  jobBoundSession = null;
  dockSessionId = null;
  dockOwnerSessionId = normalizeChatSessionId(state.currentId);
  lastUpdatedAt = 0;
  stopPolling();
  publish({
    visible: true,
    title: "浏览器",
    url: "about:blank",
    stateText: "未打开",
    stateTone: "",
    meta: "侧边栏 · 可手动操作，也可由 Agent 接管",
    screenshotSrc: "",
    interactive: false,
    controlMode: "agent",
    controlChangedAt: 0,
    controlSwitchVisible: false,
    emptyVisible: true,
    emptyTitle: "打开一个浏览器",
    emptyDetail: "在右侧画面里手动访问网页、登录，或等 Agent 调用 Browser Use",
    emptyAction: true,
  });
  $("main")?.classList.add("browser-open");
}

/** 右上角「浏览器侧边栏」：已展开则收起，否则恢复当前会话画面或显示打开选择。 */
function toggleBrowserSidebar(): void {
  if (lastSnapshot?.visible) {
    hideDockShell();
    return;
  }
  const owner = normalizeChatSessionId(state.currentId);
  const bound = owner ? browserDockByChat.get(owner) : undefined;
  if (owner && bound) {
    openBrowserDock(bound, owner);
    return;
  }
  showBrowserChooser();
}

export function bindBrowserDock(): void {
  window.__agentatlasBrowserDockCommands = {
    close: closeDockSession,
    navigate: (url: string) => { void navigateDock(url).catch(() => {}); },
    operate: operateDock,
    interact: interactDock,
    setControl: setDockControl,
    open: () => { void openManualBrowser(); },
  };
  $("browser-sidebar-btn")?.addEventListener("click", () => toggleBrowserSidebar());
  // 面板挂载一次（幂等）：启动即挂上空态，首次 openBrowserDock 直接可见。
  void import("./browser-dock-vue.js")
    .then((m) => m.mountBrowserDockVue())
    .catch(() => {});

  document.addEventListener("agentatlas:session-selected", (event) => {
    const rawSessionId = (event as CustomEvent<{ sessionId?: unknown }>).detail?.sessionId;
    const sessionId = typeof rawSessionId === "string" ? normalizeChatSessionId(rawSessionId) : null;
    if (!sessionId) { hideDockShell(); return; }
    const browserSessionId = browserDockByChat.get(sessionId);
    if (browserSessionId) { openBrowserDock(browserSessionId, sessionId); return; }
    if (jobDockByChat.has(sessionId)) { openJobBrowserDock(sessionId); return; }
    hideDockShell();
  });
}
