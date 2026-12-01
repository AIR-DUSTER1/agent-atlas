/**
 * browser-dock.test.ts — Browser Use 右侧画面 Vue 组件（M4 批次 4.4）
 * 覆盖：隐藏/可见切换（#browser-dock.hidden）、标题/URL/状态胶囊文案与色调、
 * 截图地址与 ready 类、空态文案、关闭按钮只发命令面意图、快照重复推送幂等。
 * 数据全部经 window 快照通道注入（bundle 与 1:1 副本是两个 pinia 实例）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia, type Pinia } from "pinia";
import BrowserDockVue from "../../src/client/views/browser/browser-dock-vue.vue";
import type { BrowserDockSnapshot } from "../../src/client/stores/browser/browser-dock.js";
import { state } from "../../src/client/core/state.js";
import { remoteCaretPlacement } from "../../src/client/modules/remote-caret.js";

let pinia: Pinia;

/**
 * 可控 Image 替身：组件用离屏 Image 预加载新截图，测试需要决定「何时加载完成」，
 * 才能断言换图期间旧画面不消失。
 */
const pendingImages: Array<{ src: string; onload: (() => void) | null; onerror: (() => void) | null }> = [];

function installImageStub(): void {
  pendingImages.length = 0;
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { pendingImages.push(this); }
    src = "";
  });
}

function flushLastImage(success = true): void {
  const image = pendingImages[pendingImages.length - 1];
  if (!image) throw new Error("没有待处理的预加载图片");
  if (success) image.onload?.();
  else image.onerror?.();
}

function snapshot(overrides: Partial<BrowserDockSnapshot> = {}): BrowserDockSnapshot {
  return {
    ownerSessionId: "chat-1",
    sessionId: "sess-1",
    visible: true,
    title: "示例页面",
    url: "https://example.com/",
    stateText: "实时连接",
    stateTone: "live",
    meta: "更新于 10:00:00 · 会话隔离",
    screenshotSrc: "/api/browser/sessions/sess-1/screenshot?v=1",
    interactive: true,
    controlMode: "user",
    controlChangedAt: 1,
    interactionProtocol: 0,
    interactionOwner: "idle",
    safeCursor: "default",
    activeElement: null,
    manualLeaseUntil: null,
    lastSequence: 0,
    controlSwitchVisible: true,
    emptyVisible: false,
    emptyTitle: "等待 Agent 打开网页",
    emptyDetail: "浏览器画面会在这里实时更新",
    ...overrides,
  };
}

beforeEach(() => {
  document.body.innerHTML = "";
  pinia = createPinia();
  setActivePinia(pinia);
  window.__agentatlasBrowserDock = null;
  window.__agentatlasBrowserDockListeners = new Set();
  window.__agentatlasBrowserDockCommands = {};
  state.currentId = "chat-1";
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mountPanel(): void {
  mount(BrowserDockVue, { attachTo: document.body, global: { plugins: [pinia] } });
}

/** onMounted 里的 store.apply 触发的是异步重渲染，断言前必须等一拍。 */
async function mountAndSettle(): Promise<void> {
  mountPanel();
  await flushPromises();
}

describe("Browser Use 画面", () => {
  it("无快照时默认隐藏", () => {
    mountPanel();
    expect(document.getElementById("browser-dock")?.classList.contains("hidden")).toBe(true);
    expect(document.getElementById("browser-dock-title")?.textContent).toBe("等待网页");
    expect(document.getElementById("browser-dock-url")?.textContent).toBe("about:blank");
  });

  it("挂载时读取已有快照（组件晚于轮询启动挂载）", async () => {
    window.__agentatlasBrowserDock = snapshot();
    await mountAndSettle();
    expect(document.getElementById("browser-dock")?.classList.contains("hidden")).toBe(false);
    expect(document.getElementById("browser-dock-title")?.textContent).toBe("示例页面");
    expect(document.getElementById("browser-dock-url")?.textContent).toBe("https://example.com/");
    expect(document.getElementById("browser-dock-state")?.textContent).toBe("实时连接");
    expect(document.getElementById("browser-dock-state")?.className).toContain("live");
  });

  it("快照 owner 与当前会话不一致时强制隐藏，切回 owner 后恢复", async () => {
    window.__agentatlasBrowserDock = snapshot({ ownerSessionId: "chat-2" });
    await mountAndSettle();
    expect(document.getElementById("browser-dock")?.classList.contains("hidden")).toBe(true);

    state.currentId = "chat-2";
    await flushPromises();
    expect(document.getElementById("browser-dock")?.classList.contains("hidden")).toBe(false);
  });

  it("快照推送后即时更新文案与截图地址", async () => {
    installImageStub();
    mountPanel();
    window.__agentatlasBrowserDock = snapshot({ title: "新页面", url: "https://example.com/next", stateTone: "busy", stateText: "AI 操作中" });
    for (const listener of window.__agentatlasBrowserDockListeners ?? []) listener();
    await flushPromises();
    expect(document.getElementById("browser-dock-title")?.textContent).toBe("新页面");
    expect(document.getElementById("browser-dock-url")?.textContent).toBe("https://example.com/next");
    expect(document.getElementById("browser-dock-state")?.textContent).toBe("AI 操作中");
    expect(document.getElementById("browser-dock-state")?.className).toContain("busy");
    expect(pendingImages.at(-1)?.src).toContain("/screenshot?v=1");
    flushLastImage();
    await flushPromises();
    expect(document.getElementById("browser-dock-screen")?.getAttribute("src")).toContain("/screenshot?v=1");
  });

  it("换截图时旧画面保持可见，新图预加载完成后才原子切换", async () => {
    installImageStub();
    window.__agentatlasBrowserDock = snapshot();
    await mountAndSettle();
    flushLastImage();
    await flushPromises();
    const screen = document.getElementById("browser-dock-screen") as HTMLImageElement;
    expect(screen.classList.contains("ready")).toBe(true);
    expect(screen.getAttribute("src")).toContain("/screenshot?v=1");

    window.__agentatlasBrowserDock = snapshot({ screenshotSrc: "/api/browser/sessions/sess-1/screenshot?v=2" });
    for (const listener of window.__agentatlasBrowserDockListeners ?? []) listener();
    await flushPromises();
    // 预加载尚未完成：旧图必须仍然可见，ready 不得被清掉
    expect(screen.classList.contains("ready")).toBe(true);
    expect(screen.getAttribute("src")).toContain("/screenshot?v=1");
    expect(pendingImages.at(-1)?.src).toContain("/screenshot?v=2");

    flushLastImage();
    await flushPromises();
    expect(screen.classList.contains("ready")).toBe(true);
    expect(screen.getAttribute("src")).toContain("/screenshot?v=2");
  });

  it("新截图拉取失败时保留旧画面，不清空也不隐藏", async () => {
    installImageStub();
    window.__agentatlasBrowserDock = snapshot();
    await mountAndSettle();
    flushLastImage();
    await flushPromises();
    const screen = document.getElementById("browser-dock-screen") as HTMLImageElement;
    expect(screen.classList.contains("ready")).toBe(true);

    window.__agentatlasBrowserDock = snapshot({ screenshotSrc: "/api/browser/sessions/sess-1/screenshot?v=broken" });
    for (const listener of window.__agentatlasBrowserDockListeners ?? []) listener();
    await flushPromises();
    flushLastImage(false);
    await flushPromises();
    expect(screen.classList.contains("ready")).toBe(true);
    expect(screen.getAttribute("src")).toContain("/screenshot?v=1");
  });

  it("截图地址被清空时收起画面并撤销 ready", async () => {
    installImageStub();
    window.__agentatlasBrowserDock = snapshot();
    await mountAndSettle();
    flushLastImage();
    await flushPromises();
    const screen = document.getElementById("browser-dock-screen") as HTMLImageElement;
    expect(screen.classList.contains("ready")).toBe(true);

    window.__agentatlasBrowserDock = snapshot({ screenshotSrc: "" });
    for (const listener of window.__agentatlasBrowserDockListeners ?? []) listener();
    await flushPromises();
    expect(screen.classList.contains("ready")).toBe(false);
    expect(screen.getAttribute("src")).toBeNull();
  });

  it("visible=false 时收起并带 hidden 类", async () => {
    window.__agentatlasBrowserDock = snapshot();
    mountPanel();
    window.__agentatlasBrowserDock = snapshot({ visible: false });
    for (const listener of window.__agentatlasBrowserDockListeners ?? []) listener();
    await flushPromises();
    expect(document.getElementById("browser-dock")?.classList.contains("hidden")).toBe(true);
  });

  it("页面异常时空态可见并显示错误原因", async () => {
    window.__agentatlasBrowserDock = snapshot({
      stateText: "页面异常",
      stateTone: "",
      emptyVisible: true,
      emptyTitle: "浏览器已被关闭",
      emptyDetail: "请让 Agent 重新打开或刷新页面",
    });
    await mountAndSettle();
    const empty = document.getElementById("browser-dock-empty") as HTMLElement;
    expect(empty.style.visibility).toBe("visible");
    expect(empty.querySelector("strong")?.textContent).toBe("浏览器已被关闭");
    expect(empty.querySelector("span")?.textContent).toBe("请让 Agent 重新打开或刷新页面");
  });

  it("关闭按钮只调用命令面，不直接发请求", () => {
    const close = vi.fn();
    window.__agentatlasBrowserDockCommands = { close };
    window.__agentatlasBrowserDock = snapshot();
    mountPanel();
    document.getElementById("browser-dock-close")!.dispatchEvent(new Event("click", { bubbles: true }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("截图离屏预加载成功后才加 ready 类（CSS 靠它显示画面）", async () => {
    installImageStub();
    window.__agentatlasBrowserDock = snapshot();
    mountPanel();
    await flushPromises();
    const screen = document.getElementById("browser-dock-screen")!;
    // 预加载尚未完成：不能提前显示（否则就是先空白再出图）
    expect(screen.classList.contains("ready")).toBe(false);
    flushLastImage();
    await flushPromises();
    expect(screen.classList.contains("ready")).toBe(true);
    expect(screen.getAttribute("src")).toContain("/screenshot?v=1");
  });

  it("地址栏点击进入编辑，回车只发导航命令意图", async () => {
    const navigate = vi.fn();
    window.__agentatlasBrowserDockCommands = { navigate };
    window.__agentatlasBrowserDock = snapshot();
    mountPanel();
    const urlSpan = document.getElementById("browser-dock-url") as HTMLElement;
    expect(urlSpan.classList.contains("browser-dock-url-editable")).toBe(true);

    urlSpan.dispatchEvent(new Event("click", { bubbles: true }));
    await flushPromises();
    const input = document.querySelector<HTMLInputElement>(".browser-dock-url-input")!;
    expect(input).toBeTruthy();
    expect(input.value).toBe("https://example.com/");

    input.value = "https://example.org/target";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await flushPromises();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith("https://example.org/target");
    // 提交后回到只读 span（显示旧地址，直到下一帧快照带来新地址）
    expect(document.getElementById("browser-dock-url")).toBeTruthy();
    expect(document.querySelector(".browser-dock-url-input")).toBeNull();
  });

  it("编辑中按 Esc 或失焦取消，不发导航", async () => {
    const navigate = vi.fn();
    window.__agentatlasBrowserDockCommands = { navigate };
    window.__agentatlasBrowserDock = snapshot();
    mountPanel();
    (document.getElementById("browser-dock-url") as HTMLElement).dispatchEvent(new Event("click", { bubbles: true }));
    await flushPromises();
    const input = document.querySelector<HTMLInputElement>(".browser-dock-url-input")!;
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(document.querySelector(".browser-dock-url-input")).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it("手动操作栏：输入文字、回车与清空只发命令意图，成功后清空输入框", async () => {
    const operate = vi.fn().mockResolvedValue(true);
    window.__agentatlasBrowserDockCommands = { operate };
    window.__agentatlasBrowserDock = snapshot();
    await mountAndSettle();

    const input = document.getElementById("browser-dock-type") as HTMLInputElement;
    expect(input.disabled).toBe(false);
    input.value = "13800000000";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    // v-model 更新是异步的：按钮的 :disabled 依赖 typeText，必须先等一拍再点，
    // 否则点到的是仍处于 disabled 状态的按钮（原生按钮不派发 click）。
    await flushPromises();
    document.getElementById("browser-dock-type-send")!.dispatchEvent(new Event("click", { bubbles: true }));
    await flushPromises();
    expect(operate).toHaveBeenCalledWith({ action: "type", text: "13800000000" });
    expect(input.value).toBe("");

    document.getElementById("browser-dock-key-enter")!.dispatchEvent(new Event("click", { bubbles: true }));
    expect(operate).toHaveBeenCalledWith({ action: "press", key: "Enter" });
    document.getElementById("browser-dock-clear")!.dispatchEvent(new Event("click", { bubbles: true }));
    expect(operate).toHaveBeenCalledWith({ action: "clear" });
  });

  it("agent 控制时手动操作禁用；切换开关发出控制权命令", async () => {
    const setControl = vi.fn().mockResolvedValue(true);
    window.__agentatlasBrowserDockCommands = { setControl };
    window.__agentatlasBrowserDock = snapshot({ controlMode: "agent" });
    await mountAndSettle();
    expect((document.getElementById("browser-dock-type") as HTMLInputElement).disabled).toBe(true);
    const control = document.getElementById("browser-dock-control-switch") as HTMLElement;
    expect(control).toBeTruthy();
    control.click();
    await flushPromises();
    expect(setControl).toHaveBeenCalledWith("user");
  });

  it("快照未声明 interactive 时手动操作栏禁用", async () => {
    window.__agentatlasBrowserDock = snapshot({
      interactive: false,
      sessionId: "",
      screenshotSrc: "",
      title: "岗位采集",
    });
    await mountAndSettle();
    expect((document.getElementById("browser-dock-type") as HTMLInputElement).disabled).toBe(true);
  });

  it("批量协议：pointerdown/up 合并为规范事件并携带 settled 截图意图", async () => {
    const interact = vi.fn().mockResolvedValue({
      ok: true,
      ackSequence: 1,
      duplicate: false,
      interaction: { owner: "user", manualLeaseUntil: Date.now() + 5_000, safeCursor: "text", capturePending: false },
    });
    window.__agentatlasBrowserDockCommands = { interact };
    window.__agentatlasBrowserDock = snapshot({
      interactionProtocol: 1,
      interactionOwner: "user",
      safeCursor: "text",
    });
    await mountAndSettle();
    const screen = document.getElementById("browser-dock-screen") as HTMLImageElement;
    Object.defineProperty(screen, "naturalWidth", { configurable: true, value: 1_280 });
    Object.defineProperty(screen, "naturalHeight", { configurable: true, value: 800 });
    screen.getBoundingClientRect = () => ({
      x: 0, y: 0, top: 0, left: 0, right: 1_280, bottom: 800,
      width: 1_280, height: 800, toJSON: () => ({}),
    });
    screen.setPointerCapture = vi.fn();
    screen.releasePointerCapture = vi.fn();
    screen.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, clientX: 128, clientY: 80, button: 0, buttons: 1, pointerId: 9,
    }));
    screen.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, clientX: 128, clientY: 80, button: 0, buttons: 0, pointerId: 9,
    }));
    await flushPromises();
    expect(interact).toHaveBeenCalledTimes(2);
    expect(interact.mock.calls[0][0]).toMatchObject({
      capture: "none",
      events: [{ type: "pointer", event: "down", x: 128, y: 80, button: "left", pointerId: 9 }],
    });
    expect(interact.mock.calls[1][0]).toMatchObject({
      capture: "settled",
      events: [{ type: "pointer", event: "up", x: 128, y: 80, button: "left", pointerId: 9 }],
    });
    expect(screen.style.cursor).toBe("text");
  });

  it("批量协议：直接键盘输入按短窗口合并，输入法只在 compositionend 提交一次", async () => {
    vi.useFakeTimers();
    const interact = vi.fn().mockResolvedValue({
      ok: true,
      ackSequence: 1,
      duplicate: false,
      interaction: { owner: "user", manualLeaseUntil: Date.now() + 5_000, safeCursor: "text", capturePending: false },
    });
    window.__agentatlasBrowserDockCommands = { interact };
    window.__agentatlasBrowserDock = snapshot({ interactionProtocol: 1 });
    await mountAndSettle();
    const input = document.getElementById("browser-dock-ime") as HTMLTextAreaElement;
    input.focus();
    input.value = "abc";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(interact).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await flushPromises();
    expect(interact).toHaveBeenCalledWith({
      sessionId: "sess-1",
      events: [{ type: "text", text: "abc", source: "typing" }],
      capture: "settled",
    });

    interact.mockClear();
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.value = "ni";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(interact).not.toHaveBeenCalled();
    const compositionEnd = new CompositionEvent("compositionend", { bubbles: true });
    Object.defineProperty(compositionEnd, "data", { value: "你" });
    input.dispatchEvent(compositionEnd);
    await flushPromises();
    expect(interact).toHaveBeenCalledWith({
      sessionId: "sess-1",
      events: [{ type: "text", text: "你", source: "composition" }],
      capture: "settled",
    });
  });

  it("空态声明 emptyAction 时显示「打开浏览器」并只发 open 命令", async () => {
    const open = vi.fn();
    window.__agentatlasBrowserDockCommands = { open };
    window.__agentatlasBrowserDock = snapshot({
      interactive: false,
      emptyVisible: true,
      emptyAction: true,
      emptyTitle: "打开一个浏览器",
      emptyDetail: "在右侧画面里手动访问网页、登录",
    });
    await mountAndSettle();
    const button = document.getElementById("browser-dock-open");
    expect(button).toBeTruthy();
    button!.dispatchEvent(new Event("click", { bubbles: true }));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("caret 坐标换算：视口内返回百分比，越界/异常返回 null", () => {
    expect(remoteCaretPlacement({ x: 640, y: 400, height: 20 })).toEqual({
      leftPercent: 50,
      topPercent: 50,
      heightPercent: 2.5,
    });
    // 2px 容差内视为贴边合法（getBoundingClientRect 亚像素误差），超出才拒绝
    expect(remoteCaretPlacement({ x: 1282, y: 10, height: 20 })).not.toBeNull();
    expect(remoteCaretPlacement({ x: 1283, y: 10, height: 20 })).toBeNull();
    expect(remoteCaretPlacement({ x: 10, y: 795, height: 20 })).toBeNull();
    expect(remoteCaretPlacement({ x: Number.NaN, y: 10, height: 20 })).toBeNull();
    expect(remoteCaretPlacement({ x: 10, y: 10, height: 0 })).toBeNull();
    expect(remoteCaretPlacement(null)).toBeNull();
  });

  it("远端聚焦可编辑元素时在截图上渲染输入光标竖线", async () => {
    installImageStub();
    window.__agentatlasBrowserDock = snapshot({
      interactionProtocol: 1,
      viewport: { width: 1280, height: 800 },
      activeElement: {
        tag: "input", role: "", type: "text", labelHint: "搜索", editable: true, hasSelection: false,
        caret: { x: 320, y: 200, height: 20 },
      },
    });
    await mountAndSettle();
    flushLastImage();
    await flushPromises();
    // happy-dom 不做布局：手动给出图片渲染矩形，模拟截图在画布里居中后的实际位置。
    const screen = document.getElementById("browser-dock-screen") as HTMLImageElement;
    const wrap = screen.parentElement as HTMLElement;
    Object.defineProperty(screen, "naturalWidth", { value: 1280, configurable: true });
    screen.getBoundingClientRect = () => ({ left: 112, top: 50, width: 640, height: 400, right: 752, bottom: 450, x: 112, y: 50, toJSON: () => ({}) });
    wrap.getBoundingClientRect = () => ({ left: 100, top: 40, width: 660, height: 420, right: 760, bottom: 460, x: 100, y: 40, toJSON: () => ({}) });
    window.dispatchEvent(new Event("resize"));
    await flushPromises();
    const caret = document.getElementById("browser-dock-caret");
    expect(caret).toBeTruthy();
    // 320/1280 = 25% → 12 + 640×0.25 = 172；200/800 = 25% → 10 + 400×0.25 = 110
    expect(caret!.style.left).toBe("172px");
    expect(caret!.style.top).toBe("110px");
    expect(caret!.style.height).toBe("10px");
  });

  it("远端未聚焦可编辑元素时不渲染输入光标", async () => {
    installImageStub();
    window.__agentatlasBrowserDock = snapshot({
      interactionProtocol: 1,
      activeElement: { tag: "input", role: "", type: "text", labelHint: "搜索", editable: false, hasSelection: false, caret: null },
    });
    await mountAndSettle();
    flushLastImage();
    await flushPromises();
    expect(document.getElementById("browser-dock-caret")).toBeNull();
  });
});
