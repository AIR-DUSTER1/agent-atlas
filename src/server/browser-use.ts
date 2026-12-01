/**
 * browser-use.ts — Browser Use 会话管理
 * ============================================================
 * 每个聊天线程拥有独立的无头 Chrome/Edge BrowserContext；AI 通过结构化元素引用
 * 操作页面，前端读取最近一次 PNG 画面。进程不落用户数据目录，空闲 10 分钟回收。
 *
 * 安全边界：仅 http/https；默认拒绝私网；所有文档与子资源请求逐跳走 URL guard；
 * 浏览器上下文隔离、禁止下载与持久化，截图只保存在内存并通过认证 API 返回。
 */
import { basename } from "node:path";
import type { Browser, BrowserContext, Locator, Page } from "playwright-core";
import { assertAllowedHttpUrl, assertAllowedWebSocketUrl } from "../url-guard.js";
import { writeAudit } from "./audit.js";
import {
  browserDisplayName,
  browserLaunchArgs,
  findBrowserExecutable,
  resetBrowserRuntimeForTests,
} from "./browser-runtime.js";
import { log } from "./logging.js";
import { incCounter, observeHistogram } from "./observability/metrics.js";
import {
  applyBrowserUserAction, assertBrowserKey, BROWSER_INTERACTION_MAX_BATCHES_PER_SECOND,
  BROWSER_INTERACTION_MAX_PENDING, BROWSER_INTERACTION_PROTOCOL, BROWSER_INTERACTION_VIEWPORT,
  BROWSER_MANUAL_LEASE_MS, BrowserInteractionError, decideBrowserSequence, validateBrowserInteractionBatch,
  type BrowserFocusState, type BrowserInteractionBatch, type BrowserSafeCursor, type BrowserUserAction,
} from "./browser-input.js";
import {
  BrowserInteractionExecutor, readBrowserCursor, readBrowserFocusState,
} from "./browser-interaction.js";

export type {
  BrowserFocusState, BrowserInteractionBatch, BrowserInteractionEvent, BrowserSafeCursor,
  BrowserUserAction, BrowserUserActionName,
} from "./browser-input.js";

const MAX_SESSIONS = 3;
const IDLE_TTL_MS = 10 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;
const NAVIGATION_TIMEOUT_MS = 25_000;
const ACTION_TIMEOUT_MS = 12_000;
const SCREENSHOT_TIMEOUT_MS = 12_000;
/** 浏览器进程启动上限；挂起时以明确错误结束，不让单例 launching 变永久死锁。 */
const BROWSER_LAUNCH_TIMEOUT_MS = 45_000;
const POST_ACTION_SETTLE_MS = 450;
const TEXT_LIMIT = 6_000;
const ELEMENT_LIMIT = 80;
const ELEMENT_VALUE_LIMIT = 160;
const VIEWPORT = BROWSER_INTERACTION_VIEWPORT;
/** AI 与人工控制权切换：开关显示的是控制权，不是“页面是否可操作”。 */
export type BrowserControlMode = "agent" | "user";
/** 用户未把控制权交给 AI 时，AI 单次工具调用最多等待三次。 */
export const BROWSER_CONTROL_MAX_WAITS = 3;
/** 控制权等待间隔；等待期间不截图、不修改页面焦点。 */
export const BROWSER_CONTROL_WAIT_MS = 1_500;

export interface BrowserUsePublicStatus {
  available: boolean;
  interactionProtocol: typeof BROWSER_INTERACTION_PROTOCOL;
  browserName: string;
  executableName: string;
  activeSessions: number;
  maxSessions: number;
  platform: NodeJS.Platform;
  error?: string;
}

export interface BrowserPageState {
  sessionId: string;
  active: true;
  busy: boolean;
  url: string;
  title: string;
  updatedAt: number;
  /** 仅截图实际更新时变化；交互 capture=none 不能触发前端反复重载旧图。 */
  screenshotUpdatedAt: number;
  viewport: { width: number; height: number };
  /** agent = AI 拥有操作权；user = 用户拥有操作权，AI 必须等待。 */
  controlMode: BrowserControlMode;
  controlChangedAt: number;
  /** 批量交互协议版本；0/缺失表示客户端应回退到旧 operate 动作。 */
  interactionProtocol: typeof BROWSER_INTERACTION_PROTOCOL;
  interactionOwner: "agent" | "user" | "idle";
  safeCursor: BrowserSafeCursor;
  activeElement: BrowserFocusState | null;
  manualLeaseUntil: number | null;
  lastSequence: number;
  error?: string;
}

export interface BrowserInteractionView {
  owner: "agent" | "user" | "idle";
  manualLeaseUntil: number | null;
  safeCursor: BrowserSafeCursor;
  capturePending: boolean;
}

export interface BrowserInteractionResult {
  ok: true;
  ackSequence: number;
  duplicate: boolean;
  state: BrowserPageState;
  interaction: BrowserInteractionView;
}

export interface BrowserSnapshotElement {
  ref: string;
  tag: string;
  role: string;
  label: string;
  type: string;
  value: string;
  placeholder: string;
  href: string;
  disabled: boolean;
  checked?: boolean;
  options?: Array<{ value: string; label: string; selected: boolean }>;
}

export interface BrowserSnapshot {
  text: string;
  elements: BrowserSnapshotElement[];
  truncated: boolean;
}

export interface BrowserToolResult {
  sessionId: string;
  state: BrowserPageState;
  snapshot: BrowserSnapshot;
}

interface BrowserSession {
  id: string;
  context: BrowserContext;
  page: Page;
  allowLocalhost: boolean;
  screenshot: Buffer | null;
  state: BrowserPageState;
  lastAccessAt: number;
  queue: Promise<unknown>;
  controlMode: BrowserControlMode;
  controlChangedAt: number;
  interactionExecutor: BrowserInteractionExecutor;
  lastSequence: number;
  manualLeaseUntil: number;
  safeCursor: BrowserSafeCursor;
  activeElement: BrowserFocusState | null;
  capturePending: boolean;
  pendingInteractions: number;
  recentInteractionStarts: number[];
}

let sharedBrowser: Browser | null = null;
let launching: Promise<Browser> | null = null;
let sweepTimer: ReturnType<typeof setInterval> | null = null;
const sessions = new Map<string, BrowserSession>();

export function getBrowserUsePublicStatus(): BrowserUsePublicStatus {
  const executable = findBrowserExecutable();
  return {
    available: Boolean(executable),
    interactionProtocol: BROWSER_INTERACTION_PROTOCOL,
    browserName: executable ? browserDisplayName(executable) : "",
    executableName: executable ? basename(executable) : "",
    activeSessions: sessions.size,
    maxSessions: MAX_SESSIONS,
    platform: process.platform,
    ...(executable ? {} : {
      error: "未找到 Chrome / Edge / Chromium。请安装浏览器，或设置 BROWSER_USE_EXECUTABLE_PATH。",
    }),
  };
}

/** 会话 id 来自聊天 thread_id；严格限制字符集，既防路径注入也便于前端路由编码。 */
export function normalizeBrowserSessionId(raw: unknown): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw)) {
    throw new Error("Browser Use 会话 id 非法：只能包含字母、数字、下划线和连字符");
  }
  return raw;
}

async function getBrowser(): Promise<Browser> {
  if (sharedBrowser?.isConnected()) return sharedBrowser;
  if (launching) return launching;
  const executablePath = findBrowserExecutable();
  if (!executablePath) throw new Error(getBrowserUsePublicStatus().error || "未找到可用浏览器");
  launching = (async () => {
    const { chromium } = await import("playwright-core");
    // 启动超时必须自己兜：launching 是单例 promise，一旦它永远不结束，
    // 后续所有 Browser Use 调用都会等同一个死 promise（整个能力直到重启才恢复）。
    // 与求职采集同一套防线：playwright 自带 timeout + 外层 Promise.race 双保险。
    let timer: NodeJS.Timeout | undefined;
    const browser = await Promise.race([
      chromium.launch({
        executablePath,
        headless: true,
        args: browserLaunchArgs(),
        timeout: BROWSER_LAUNCH_TIMEOUT_MS,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`浏览器启动超时：${BROWSER_LAUNCH_TIMEOUT_MS / 1000} 秒内没有完成（容器资源不足或浏览器进程被拦截）`)),
          BROWSER_LAUNCH_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    browser.on("disconnected", () => {
      if (sharedBrowser === browser) sharedBrowser = null;
      for (const item of sessions.values()) {
        item.state.error = "浏览器进程已退出，请重新打开页面";
        item.manualLeaseUntil = 0;
        item.capturePending = false;
      }
    });
    sharedBrowser = browser;
    return browser;
  })();
  try {
    return await launching;
  } finally {
    launching = null;
  }
}

function latestPage(session: BrowserSession): Page {
  const pages = session.context.pages().filter((page) => !page.isClosed());
  if (pages.length > 0) session.page = pages[pages.length - 1]!;
  return session.page;
}

function setupPage(session: BrowserSession, page: Page): void {
  page.setDefaultTimeout(ACTION_TIMEOUT_MS);
  page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
  page.on("dialog", (dialog) => { void dialog.dismiss().catch(() => {}); });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) {
      session.state.url = page.url();
      session.lastAccessAt = Date.now();
    }
  });
}

/** 审计里只保留 origin + path，查询串和 fragment 可能携带登录票据。 */
function safeUrlForAudit(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`.slice(0, 300);
  } catch {
    return raw.slice(0, 300);
  }
}

async function installNetworkGuard(session: BrowserSession, context: BrowserContext): Promise<void> {
  await context.route("**/*", async (route) => {
    const requestUrl = route.request().url();
    if (requestUrl.startsWith("data:") || requestUrl.startsWith("blob:")) {
      if (route.request().isNavigationRequest()) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.continue();
      return;
    }
    if (!/^https?:/i.test(requestUrl)) {
      if (route.request().isNavigationRequest()) {
        writeAudit("browser.requestBlocked", { sessionId: session.id, reason: "protocol", url: safeUrlForAudit(requestUrl) });
      }
      await route.abort("blockedbyclient");
      return;
    }
    try {
      assertAllowedHttpUrl(requestUrl, session.allowLocalhost);
      await route.continue();
    } catch {
      if (route.request().isNavigationRequest()) {
        writeAudit("browser.requestBlocked", { sessionId: session.id, reason: "private-or-invalid", url: safeUrlForAudit(requestUrl) });
      }
      await route.abort("blockedbyclient");
    }
  });
  // fetch 路由不覆盖 WebSocket；否则页面可通过 ws:// 访问内网或云元数据。
  await context.routeWebSocket(/.*/, (socket) => {
    try {
      assertAllowedWebSocketUrl(socket.url(), session.allowLocalhost);
      socket.connectToServer();
    } catch {
      void socket.close({ code: 1008, reason: "Blocked by Browser Use network guard" });
    }
  });
}

function refreshInteractionState(session: BrowserSession, now = Date.now()): void {
  const leaseActive = session.manualLeaseUntil > now;
  session.state.interactionProtocol = BROWSER_INTERACTION_PROTOCOL;
  session.state.controlMode = session.controlMode;
  session.state.controlChangedAt = session.controlChangedAt;
  session.state.interactionOwner = session.controlMode === "agent"
    ? "agent"
    : leaseActive ? "user" : "idle";
  session.state.manualLeaseUntil = leaseActive ? session.manualLeaseUntil : null;
  session.state.safeCursor = session.safeCursor;
  session.state.activeElement = session.activeElement ? { ...session.activeElement } : null;
  session.state.lastSequence = session.lastSequence;
}

function interactionView(session: BrowserSession): BrowserInteractionView {
  refreshInteractionState(session);
  return {
    owner: session.state.interactionOwner,
    manualLeaseUntil: session.state.manualLeaseUntil,
    safeCursor: session.state.safeCursor,
    capturePending: session.capturePending,
  };
}

function enqueue<T>(session: BrowserSession, action: () => Promise<T>): Promise<T> {
  // 在入队时立刻续命，避免旧请求排队期间被空闲回收器误关。
  session.lastAccessAt = Date.now();
  const run = session.queue.then(async () => {
    session.lastAccessAt = Date.now();
    refreshInteractionState(session);
    session.state.busy = true;
    session.state.error = undefined;
    try {
      return await action();
    } catch (err) {
      // 用户接管不是页面故障：控制权错误交给工具层转成 browserSkipped，
      // 不能让下一次轮询把整个画面标成“页面异常”。
      if (!(err instanceof BrowserControlUnavailableError)) {
        session.state.error = err instanceof Error ? err.message : String(err);
      }
      throw err;
    } finally {
      session.state.busy = false;
      session.lastAccessAt = Date.now();
      session.state.updatedAt = Date.now();
      refreshInteractionState(session);
    }
  });
  session.queue = run.then(() => undefined, () => undefined);
  return run;
}

async function captureState(session: BrowserSession): Promise<void> {
  const page = latestPage(session);
  await page.waitForLoadState("domcontentloaded", { timeout: 4_000 }).catch(() => {});
  session.state.url = page.url();
  session.state.title = await page.title().catch(() => "");
  session.screenshot = await page.screenshot({
    type: "png",
    animations: "disabled",
    timeout: SCREENSHOT_TIMEOUT_MS,
  });
  session.state.updatedAt = Date.now();
  session.state.screenshotUpdatedAt = session.state.updatedAt;
}

async function readSnapshot(page: Page): Promise<BrowserSnapshot> {
  const rawText = await page.evaluate((limit) => (document.body?.innerText || "").slice(0, limit + 1), TEXT_LIMIT)
    .catch(() => "");
  const text = rawText.replace(/[\t ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const elements = await page.evaluate(({ limit, valueLimit }) => {
    const nodes: HTMLElement[] = [];
    for (const node of document.querySelectorAll<HTMLElement>(
      "a,button,input,textarea,select,[role='button'],[role='link'],[role='checkbox'],[role='radio'],[contenteditable='true']",
    )) {
      if (nodes.length >= limit) break;
      nodes.push(node);
    }
    return nodes.map((el, index) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      if (!visible) return null;
      const ref = `e${index + 1}`;
      el.setAttribute("data-agentatlas-ref", ref);
      const input = el as HTMLInputElement;
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, valueLimit);
      const rawValue = "value" in input ? String(input.value || "") : "";
      const safeValue = input.type === "password" || input.type === "file"
        ? (rawValue ? "••••" : "")
        : rawValue.slice(0, valueLimit);
      return {
        ref,
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || "",
        label: el.getAttribute("aria-label") || text,
        type: el.getAttribute("type") || "",
        value: safeValue,
        placeholder: el.getAttribute("placeholder") || "",
        href: el instanceof HTMLAnchorElement ? (() => {
          try {
            const target = new URL(el.href);
            target.search = "";
            target.hash = "";
            return target.href.slice(0, 300);
          } catch {
            return "";
          }
        })() : "",
        disabled: Boolean((el as HTMLButtonElement).disabled),
        ...(el instanceof HTMLInputElement && ["checkbox", "radio"].includes(el.type) ? { checked: el.checked } : {}),
        ...(el instanceof HTMLSelectElement ? {
          options: Array.from(el.options).slice(0, 30).map((option) => ({
            value: option.value.slice(0, valueLimit),
            label: option.text.replace(/\s+/g, " ").trim().slice(0, valueLimit),
            selected: option.selected,
          })),
        } : {}),
      };
    }).filter(Boolean);
  }, { limit: ELEMENT_LIMIT, valueLimit: ELEMENT_VALUE_LIMIT }).catch(() => []);
  const normalizedText = text.slice(0, TEXT_LIMIT);
  return {
    text: normalizedText,
    elements: elements.slice(0, ELEMENT_LIMIT) as BrowserSnapshotElement[],
    truncated: rawText.length > TEXT_LIMIT,
  };
}

async function captureAndSnapshot(session: BrowserSession): Promise<BrowserToolResult> {
  await captureState(session);
  const snapshot = await readSnapshot(latestPage(session));
  return { sessionId: session.id, state: { ...session.state }, snapshot };
}

export async function openBrowser(
  rawSessionId: unknown,
  rawUrl: string,
  allowLocalhost = false,
  actor: "agent" | "user" = "agent",
): Promise<BrowserToolResult> {
  const sessionId = normalizeBrowserSessionId(rawSessionId);
  const url = assertAllowedHttpUrl(rawUrl, allowLocalhost);
  let session = sessions.get(sessionId);
  if (!session) {
    if (sessions.size >= MAX_SESSIONS) {
      throw new Error(`Browser Use 同时最多 ${MAX_SESSIONS} 个会话，请先关闭其他会话的浏览器`);
    }
    const browser = await getBrowser();
    let context: BrowserContext | null = null;
    let page: Page;
    try {
      context = await browser.newContext({
        viewport: VIEWPORT,
        locale: "zh-CN",
        acceptDownloads: false,
        serviceWorkers: "block",
      });
      page = await context.newPage();
    } catch (err) {
      if (context) await context.close().catch(() => {});
      if (sessions.size === 0) await closeSharedBrowser();
      throw err;
    }
    session = {
      id: sessionId,
      context,
      page,
      allowLocalhost,
      screenshot: null,
      lastAccessAt: Date.now(),
      queue: Promise.resolve(),
      controlMode: "agent",
      controlChangedAt: Date.now(),
      interactionExecutor: new BrowserInteractionExecutor(),
      lastSequence: 0,
      manualLeaseUntil: 0,
      safeCursor: "default",
      activeElement: null,
      capturePending: false,
      pendingInteractions: 0,
      recentInteractionStarts: [],
      state: {
        sessionId,
        active: true,
        busy: false,
        url: "about:blank",
        title: "",
        updatedAt: Date.now(),
        screenshotUpdatedAt: 0,
        viewport: { ...VIEWPORT },
        controlMode: "agent",
        controlChangedAt: Date.now(),
        interactionProtocol: BROWSER_INTERACTION_PROTOCOL,
        interactionOwner: "agent",
        safeCursor: "default",
        activeElement: null,
        manualLeaseUntil: null,
        lastSequence: 0,
      },
    };
    sessions.set(sessionId, session);
    setupPage(session, page);
    await installNetworkGuard(session, context);
    context.on("page", (next) => {
      if (next === page || next.isClosed()) return;
      session!.page = next;
      // 新页面不继承旧页面的按下键/按钮与焦点；sequence 仍保持会话级单调。
      session!.interactionExecutor = new BrowserInteractionExecutor();
      session!.safeCursor = "default";
      session!.activeElement = null;
      session!.manualLeaseUntil = 0;
      setupPage(session!, next);
    });
    startSweeper();
  }
  session.allowLocalhost ||= allowLocalhost;
  return enqueue(session, async () => {
    if (actor === "agent") assertAgentControl(session!);
    await latestPage(session!).goto(url.href, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    await new Promise((resolve) => setTimeout(resolve, POST_ACTION_SETTLE_MS));
    const result = await captureAndSnapshot(session!);
    writeAudit("browser.opened", { sessionId, url: safeUrlForAudit(url.href) });
    return result;
  });
}

function requireSession(rawSessionId: unknown): BrowserSession {
  const sessionId = normalizeBrowserSessionId(rawSessionId);
  const session = sessions.get(sessionId);
  if (!session) throw new Error("Browser Use 尚未打开：请先调用 browser_open");
  return session;
}

export async function snapshotBrowser(rawSessionId: unknown): Promise<BrowserToolResult> {
  const session = requireSession(rawSessionId);
  return enqueue(session, () => {
    assertAgentControl(session);
    return captureAndSnapshot(session);
  });
}

/**
 * 手动打开浏览器：会话已存在就只刷新画面（绝不把用户当前页面导航走），
 * 不存在才用给定 URL 新建。避免客户端先 GET 探测再决定导航 —— 探测必然 404，
 * 浏览器控制台每次手动打开都留一条红字（真实体验问题）。
 */
export async function ensureBrowserSession(
  rawSessionId: unknown,
  rawUrl: string,
): Promise<BrowserToolResult & { created: boolean }> {
  const sessionId = normalizeBrowserSessionId(rawSessionId);
  const existing = sessions.get(sessionId);
  if (existing) {
    // 手动打开侧栏只刷新画面，不改变页面，也不受 AI 控制权等待影响。
    const result = await enqueue(existing, () => captureAndSnapshot(existing));
    return { ...result, created: false };
  }
  const result = await openBrowser(sessionId, rawUrl, false, "user");
  return { ...result, created: true };
}

export async function navigateBrowser(
  rawSessionId: unknown,
  action: "back" | "forward",
): Promise<BrowserToolResult> {
  const session = requireSession(rawSessionId);
  return enqueue(session, async () => {
    assertAgentControl(session);
    const page = latestPage(session);
    if (action === "back") {
      if (!await page.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS })) {
        throw new Error("当前浏览器没有可后退的历史页面");
      }
    } else if (action === "forward") {
      if (!await page.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS })) {
        throw new Error("当前浏览器没有可前进的历史页面");
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POST_ACTION_SETTLE_MS));
    return captureAndSnapshot(session);
  });
}

function elementLocator(session: BrowserSession, ref: string): Locator {
  if (!/^e\d+$/.test(ref)) throw new Error("元素引用格式非法：请先 browser_snapshot，再使用返回的 e1/e2… 引用");
  const locator = latestPage(session).locator(`[data-agentatlas-ref="${ref}"]`);
  return locator;
}

export async function actOnBrowser(
  rawSessionId: unknown,
  action: "click" | "type" | "press" | "select",
  input: { ref?: string; text?: string; key?: string; value?: string; submit?: boolean } = {},
): Promise<BrowserToolResult> {
  const session = requireSession(rawSessionId);
  // 工具参数来自模型，缺参时不能让它变成 TypeError（真实事故形态：
  // 直接读 input.ref / input.key 会在 input 为 undefined 时抛
  // "Cannot read properties of undefined"）。这里统一给中文可行动提示。
  if (!input || typeof input !== "object") {
    throw new Error("操作参数缺失：click/type/select 需要 { ref }，press 需要 { key }，请先 browser_snapshot 获取元素引用");
  }
  return enqueue(session, async () => {
    assertAgentControl(session);
    const page = latestPage(session);
    if (action === "press") {
      await page.keyboard.press(assertBrowserKey(input.key));
    } else {
      const ref = String(input.ref || "").trim();
      const locator = elementLocator(session, ref);
      if (await locator.count() !== 1) throw new Error(`元素引用 ${ref || "（空）"} 已失效，请先 browser_snapshot`);
      if (!(await locator.isVisible().catch(() => false))) throw new Error(`元素 ${ref} 当前不可见，请重新 browser_snapshot`);
      if (action === "click") {
        await locator.click({ timeout: ACTION_TIMEOUT_MS });
      } else if (action === "type") {
        await locator.fill(String(input.text || ""), { timeout: ACTION_TIMEOUT_MS });
        if (input.submit) await locator.press("Enter", { timeout: ACTION_TIMEOUT_MS });
      } else {
        await locator.selectOption(String(input.value || ""), { timeout: ACTION_TIMEOUT_MS });
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POST_ACTION_SETTLE_MS));
    return captureAndSnapshot(session);
  });
}

export async function scrollBrowser(
  rawSessionId: unknown,
  direction: "up" | "down",
  amount = 600,
): Promise<BrowserToolResult> {
  const session = requireSession(rawSessionId);
  const delta = Math.max(100, Math.min(2_000, Math.round(amount))) * (direction === "up" ? -1 : 1);
  return enqueue(session, async () => {
    assertAgentControl(session);
    await latestPage(session).mouse.wheel(0, delta);
    await new Promise((resolve) => setTimeout(resolve, POST_ACTION_SETTLE_MS));
    return captureAndSnapshot(session);
  });
}

/** 用户在右侧画面里手动操作浏览器：点击、输入、按键、滚动、清空聚焦输入框。 */
/**
 * 用户手动操作与 AI 动作走同一条 enqueue 串行队列，避免两路输入同时抢焦点。
 * 隐私边界：输入文本可能是账号/密码/验证码，审计只记录动作名，绝不记录内容。
 */
export async function userActOnBrowser(
  rawSessionId: unknown,
  input: BrowserUserAction,
): Promise<BrowserToolResult> {
  const session = requireSession(rawSessionId);
  assertUserBrowserControl(rawSessionId);
  return enqueue(session, async () => {
    // 排队期间用户可能已把控制权交回 AI，执行前必须再看一次。
    assertUserBrowserControl(rawSessionId);
    await applyBrowserUserAction(latestPage(session), input, VIEWPORT);
    await new Promise((resolve) => setTimeout(resolve, POST_ACTION_SETTLE_MS));
    writeAudit("browser.userAction", { sessionId: session.id, action: input.action });
    return captureAndSnapshot(session);
  });
}

/**
 * Browser Use 新批量交互入口。
 * - sequence 在当前会话内单调递增；同 sequence 幂等返回，不回放旧动作；
 * - 每会话最多 2 个待处理 batch、30 batch/s，超过给前端可重试错误；
 * - 用户控制权在入队前与执行前各校验一次，防止排队期间切回 AI 后误执行；
 * - capture=settled 才更新截图，pointermove 等高频事件不会触发截图风暴。
 */
export async function interactWithBrowser(
  rawSessionId: unknown,
  rawBatch: unknown,
): Promise<BrowserInteractionResult> {
  const session = requireSession(rawSessionId);
  const batch: BrowserInteractionBatch = validateBrowserInteractionBatch(rawBatch);
  assertUserBrowserControl(rawSessionId);

  if (session.pendingInteractions >= BROWSER_INTERACTION_MAX_PENDING) {
    throw new BrowserInteractionError(
      "interaction_queue_busy",
      "浏览器输入队列已满，请稍后再试；当前页面和已输入内容不会丢失",
      429,
      true,
    );
  }
  const now = Date.now();
  session.recentInteractionStarts = session.recentInteractionStarts.filter((at) => now - at < 1_000);
  if (session.recentInteractionStarts.length >= BROWSER_INTERACTION_MAX_BATCHES_PER_SECOND) {
    throw new BrowserInteractionError(
      "input_rate_limited",
      "浏览器输入过于频繁，请稍候再继续；已发送的操作不会被重复执行",
      429,
      true,
    );
  }
  session.recentInteractionStarts.push(now);
  session.pendingInteractions += 1;
  const acceptedAt = Date.now();
  let metricResult = "success";

  try {
    return await enqueue(session, async () => {
      observeHistogram("browser_interaction_queue_wait_milliseconds", Date.now() - acceptedAt);
      // 排队期间用户可能把控制权切回 AI；不能把旧的人工 batch 继续投给页面。
      assertUserBrowserControl(rawSessionId);

      const sequenceDecision = decideBrowserSequence(session.lastSequence, batch.sequence);
      if (sequenceDecision === "conflict") {
        throw new BrowserInteractionError(
          "interaction_sequence_conflict",
          "浏览器输入序号已过期，请按最新画面重新操作",
          409,
          true,
        );
      }
      if (sequenceDecision === "duplicate") {
        metricResult = "duplicate";
        refreshInteractionState(session);
        return {
          ok: true as const,
          ackSequence: session.lastSequence,
          duplicate: true,
          state: {
            ...session.state,
            activeElement: session.state.activeElement ? { ...session.state.activeElement } : null,
          },
          interaction: interactionView(session),
        };
      }

      const hasCoordinateEvent = batch.events.some(
        (event) => event.type === "pointer" || (event.type === "wheel" && event.x !== undefined && event.y !== undefined),
      );
      const cursor = await session.interactionExecutor.execute(latestPage(session), batch);
      if (hasCoordinateEvent) session.safeCursor = cursor;
      session.lastSequence = batch.sequence;
      session.manualLeaseUntil = Date.now() + BROWSER_MANUAL_LEASE_MS;
      session.activeElement = await readBrowserFocusState(latestPage(session));

      if (batch.capture === "settled") {
        incCounter("browser_interaction_screenshot_total", { trigger: "settled" });
        session.capturePending = true;
        await new Promise((resolve) => setTimeout(resolve, 120));
        await captureState(session).catch((err) => {
          // 文本可能已成功写入页面；截图失败不能诱导前端重放输入，只标记画面待恢复。
          session.state.error = err instanceof Error ? err.message : String(err);
        });
        session.capturePending = false;
      }

      // 只记录批次规模和截图意图，绝不记录文本、按键正文或页面内容。
      writeAudit("browser.userInteraction", {
        sessionId: session.id,
        eventCount: batch.events.length,
        capture: batch.capture ?? "none",
      });
      refreshInteractionState(session);
      return {
        ok: true as const,
        ackSequence: session.lastSequence,
        duplicate: false,
        state: {
          ...session.state,
          activeElement: session.state.activeElement ? { ...session.state.activeElement } : null,
        },
        interaction: interactionView(session),
      };
    });
  } catch (err) {
    metricResult = err instanceof BrowserInteractionError ? err.code : "input_failed";
    throw err;
  } finally {
    session.pendingInteractions = Math.max(0, session.pendingInteractions - 1);
    session.lastAccessAt = Date.now();
    incCounter("browser_interaction_batches_total", { result: metricResult });
    observeHistogram("browser_interaction_batch_duration_milliseconds", Date.now() - acceptedAt);
  }
}

export function getBrowserPageState(rawSessionId: unknown): BrowserPageState | null {
  const sessionId = normalizeBrowserSessionId(rawSessionId);
  const session = sessions.get(sessionId);
  if (!session) return null;
  refreshInteractionState(session);
  return {
    ...session.state,
    activeElement: session.state.activeElement ? { ...session.state.activeElement } : null,
  };
}

/** 人工操作必须先取得用户控制权；否则 UI 开关与真实执行会脱节。 */
export function assertUserBrowserControl(rawSessionId: unknown): void {
  const session = requireSession(rawSessionId);
  if (session.controlMode !== "user") {
    throw new BrowserInteractionError(
      "human_control_active",
      "浏览器当前由 AI 控制，请先将右上角「浏览器控制」切换为「用户操作」",
      409,
      true,
    );
  }
}

/**
 * 用户显式切换控制权。该动作不等页面队列：如果 AI 动作正在执行，允许其完成
 * 当前动作，但后续浏览器工具会立即看到 user 模式并停止抢焦点。
 */
export function setBrowserControl(rawSessionId: unknown, mode: BrowserControlMode): BrowserPageState {
  const session = requireSession(rawSessionId);
  if (mode !== "agent" && mode !== "user") {
    throw new Error("浏览器控制权只能是 agent 或 user");
  }
  if (session.controlMode !== mode) {
    const previous = session.controlMode;
    session.controlMode = mode;
    session.controlChangedAt = Date.now();
    session.manualLeaseUntil = 0;
    session.capturePending = false;
    session.lastAccessAt = session.controlChangedAt;
    writeAudit("browser.controlChanged", { sessionId: session.id, mode });
    // 从用户模式切回 AI 时补齐 pointer/key release；切到用户时也清掉旧手势，
    // 避免上一次 AI/手动操作留下按住的修饰键。释放异步执行，不阻塞开关响应。
    if (previous === "user" || mode === "user") {
      void enqueue(session, () => session.interactionExecutor.release(latestPage(session))).catch(() => {});
    }
  }
  refreshInteractionState(session);
  return {
    ...session.state,
    activeElement: session.state.activeElement ? { ...session.state.activeElement } : null,
  };
}

export interface BrowserAgentControlWaitResult {
  allowed: boolean;
  waited: number;
  maxWaits: number;
  reason?: "user_control" | "aborted";
  state?: BrowserPageState;
}

/** 页面队列真正执行时才发现用户已接管：不能继续抢焦点，交给工具层转跳过。 */
export class BrowserControlUnavailableError extends Error {
  constructor(readonly state: BrowserPageState) {
    super("用户已接管浏览器，AI 未执行本次操作");
    this.name = "BrowserControlUnavailableError";
  }
}

function assertAgentControl(session: BrowserSession): void {
  if (session.controlMode === "user") {
    throw new BrowserControlUnavailableError({ ...session.state, controlMode: "user" });
  }
}

function waitForControl(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * AI 浏览器工具的统一控制权等待器：
 *  - 没有会话（首次 browser_open）直接放行；
 *  - 控制权在 agent 时直接放行；
 *  - 控制权在 user 时最多等待三次，期间不操作页面；
 *  - 等待结束后仍为 user 则返回 allowed=false，由工具转成可读跳过结果。
 */
export async function waitForAgentBrowserControl(
  rawSessionId: unknown,
  signal?: AbortSignal,
): Promise<BrowserAgentControlWaitResult> {
  let waited = 0;
  let state = getBrowserPageState(rawSessionId);
  while (state?.controlMode === "user" && waited < BROWSER_CONTROL_MAX_WAITS) {
    if (signal?.aborted) {
      return { allowed: false, waited, maxWaits: BROWSER_CONTROL_MAX_WAITS, reason: "aborted", state };
    }
    waited += 1;
    await waitForControl(BROWSER_CONTROL_WAIT_MS, signal);
    state = getBrowserPageState(rawSessionId);
  }
  if (state?.controlMode === "user") {
    return {
      allowed: false,
      waited: BROWSER_CONTROL_MAX_WAITS,
      maxWaits: BROWSER_CONTROL_MAX_WAITS,
      reason: signal?.aborted ? "aborted" : "user_control",
      state,
    };
  }
  return { allowed: true, waited, maxWaits: BROWSER_CONTROL_MAX_WAITS, ...(state ? { state } : {}) };
}

export function getBrowserScreenshot(rawSessionId: unknown): Buffer | null {
  const session = sessions.get(normalizeBrowserSessionId(rawSessionId));
  return session?.screenshot ?? null;
}

export async function closeBrowserSession(rawSessionId: unknown): Promise<boolean> {
  const sessionId = normalizeBrowserSessionId(rawSessionId);
  const session = sessions.get(sessionId);
  if (!session) return false;
  session.manualLeaseUntil = 0;
  session.capturePending = false;
  sessions.delete(sessionId);
  await session.context.close().catch(() => {});
  writeAudit("browser.closed", { sessionId });
  if (sessions.size === 0) {
    await closeSharedBrowser();
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
  }
  return true;
}

async function closeSharedBrowser(): Promise<void> {
  const browser = sharedBrowser;
  sharedBrowser = null;
  if (!browser) return;
  await browser.close().catch(() => {});
}

export async function closeAllBrowserSessions(): Promise<void> {
  const entries = [...sessions.entries()];
  sessions.clear();
  await Promise.allSettled(entries.map(([, session]) => session.context.close().catch(() => {})));
  await closeSharedBrowser();
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}

function startSweeper(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const cutoff = Date.now() - IDLE_TTL_MS;
    for (const [id, session] of sessions) {
      if (!session.state.busy && session.pendingInteractions === 0 && session.lastAccessAt < cutoff) {
        session.manualLeaseUntil = 0;
        session.capturePending = false;
        sessions.delete(id);
        void session.context.close().catch(() => {});
        writeAudit("browser.idleClosed", { sessionId: id });
      }
    }
    if (sessions.size === 0) {
      if (sharedBrowser) void closeSharedBrowser();
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

// 导出内部清理状态供单测隔离使用；生产路径只用 closeAllBrowserSessions。
export async function resetBrowserUseForTests(): Promise<void> {
  await closeAllBrowserSessions();
  resetBrowserRuntimeForTests();
}
