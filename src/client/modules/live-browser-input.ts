/**
 * live-browser-input.ts — 实时浏览器画面的手动输入（共享组合式函数）
 * ============================================================
 * Browser Use 右侧画面与求职登录窗口共用：
 *  - 截图显示尺寸 → 服务端视口坐标（object-fit: contain 下 img 元素保持图片比例）
 *  - 滚轮节流与方向归一
 *  - 文本输入（失败保留内容，便于用户点击输入框后重试）
 * 只做 UI 侧换算与节流；网络请求与错误文案由调用方注入。
 */
import { ref, type Ref } from "vue";
import type { BrowserDockUserInput } from "../stores/browser/browser-dock.js";

/** 把鼠标事件换成服务端视口坐标；点在图片外或尺寸未就绪时返回 null。 */
export function liveImagePoint(event: MouseEvent, img: HTMLImageElement): { x: number; y: number } | null {
  const rect = img.getBoundingClientRect();
  const width = img.naturalWidth || rect.width;
  const height = img.naturalHeight || rect.height;
  if (rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return null;
  const x = Math.round(((event.clientX - rect.left) / rect.width) * width);
  const y = Math.round(((event.clientY - rect.top) / rect.height) * height);
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  return { x, y };
}

/** 滚轮增量归一：至少 120、至多 1200，方向跟随 deltaY。 */
export function liveWheelDelta(event: WheelEvent): number {
  const magnitude = Math.max(120, Math.min(1_200, Math.abs(event.deltaY) * 2 || 400));
  return event.deltaY < 0 ? -magnitude : magnitude;
}

export function useLiveBrowserInput(
  operate: (input: BrowserDockUserInput) => Promise<boolean>,
  enabled: Ref<boolean>,
) {
  const text = ref("");
  let lastWheelAt = 0;

  function send(input: BrowserDockUserInput): Promise<boolean> {
    return enabled.value ? operate(input) : Promise.resolve(false);
  }

  function clickScreen(event: MouseEvent): void {
    if (!enabled.value) return;
    const img = event.currentTarget as HTMLImageElement | null;
    if (!img) return;
    const point = liveImagePoint(event, img);
    if (point) void send({ action: "click", ...point });
  }

  function wheelScreen(event: WheelEvent): void {
    if (!enabled.value) return;
    // 节流：一次滚动只发一个动作；服务端还要等稳定后截图，堆请求只会更慢。
    const now = Date.now();
    if (now - lastWheelAt < 180) return;
    lastWheelAt = now;
    void send({ action: "scroll", deltaY: liveWheelDelta(event) });
  }

  async function submitText(): Promise<void> {
    const value = text.value;
    if (!value) return;
    // 失败时保留输入：可能是页面输入框尚未聚焦，用户点一下输入框即可重试。
    if (await send({ action: "type", text: value })) text.value = "";
  }

  function pressKey(key: "Enter" | "Tab"): void {
    void send({ action: "press", key });
  }

  function clearField(): void {
    void send({ action: "clear" });
  }

  return { text, clickScreen, wheelScreen, submitText, pressKey, clearField };
}
