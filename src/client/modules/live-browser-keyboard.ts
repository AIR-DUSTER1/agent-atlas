/**
 * live-browser-keyboard.ts — 远端页面直接键盘与 IME 状态机
 * ============================================================
 * 画面获得焦点后由隐藏 textarea 接收物理键盘：普通文本按短窗口合并，
 * composition 只在 compositionend 后一次性提交。输入失败时保留未提交文本。
 */
import { ref, type Ref } from "vue";
import type {
  BrowserInteractionAck, BrowserInteractionEvent, BrowserInteractionRequest,
} from "../stores/browser/browser-dock.js";

const TEXT_FLUSH_MS = 80;
const TEXT_CHUNK_SIZE = 2_000;
const ESCAPE_ARM_MS = 1_200;
const SPECIAL_KEYS = new Set([
  "Enter", "Tab", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "Escape",
]);
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock"]);

type Interact = (request: BrowserInteractionRequest) => Promise<BrowserInteractionAck | null>;

function remoteKey(event: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const key = event.key === " " ? "Space" : event.key;
  const isSpecial = SPECIAL_KEYS.has(key);
  const commandModifier = event.ctrlKey || event.altKey || event.metaKey;
  // 普通可打印字符交给隐藏 textarea 的 input 事件按短窗口合并；
  // 只有特殊键或带 Ctrl/Alt/Meta 的命令组合直接走 key press。
  if (!isSpecial && !(commandModifier && /^[A-Za-z0-9]$/.test(key))) return null;
  const modifiers = [
    event.ctrlKey ? "Control" : "",
    event.altKey ? "Alt" : "",
    event.shiftKey ? "Shift" : "",
    event.metaKey ? "Meta" : "",
  ].filter(Boolean);
  return [...modifiers, key].join("+");
}

function sendTextChunks(
  interact: Interact,
  text: string,
  source: "typing" | "composition",
): Promise<BrowserInteractionAck | null> {
  const events: BrowserInteractionEvent[] = [];
  for (let offset = 0; offset < text.length; offset += TEXT_CHUNK_SIZE) {
    events.push({ type: "text", text: text.slice(offset, offset + TEXT_CHUNK_SIZE), source });
  }
  return interact({ events, capture: "settled" });
}

export function useLiveBrowserKeyboard(
  interact: Interact,
  enabled: Ref<boolean>,
  input: Ref<HTMLTextAreaElement | null>,
) {
  const composing = ref(false);
  const inputError = ref("");
  let pendingText = "";
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressNextInput = false;
  let suppressInputTimer: ReturnType<typeof setTimeout> | null = null;
  let escapeArmedUntil = 0;

  function clearFlushTimer(): void {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
  }

  async function flush(): Promise<void> {
    clearFlushTimer();
    const text = pendingText;
    if (!text || !enabled.value) return;
    pendingText = "";
    const ack = await sendTextChunks(interact, text, "typing");
    if (!ack) {
      // 网络/服务端失败时把原文本放回队首；用户继续输入不会被丢掉。
      pendingText = text + pendingText;
      inputError.value = "页面输入未就绪，请点击输入框后重试";
      return;
    }
    inputError.value = "";
  }

  function scheduleFlush(): void {
    clearFlushTimer();
    flushTimer = setTimeout(() => { void flush(); }, TEXT_FLUSH_MS);
  }

  function focus(): void {
    if (!enabled.value) return;
    input.value?.focus({ preventScroll: true });
  }

  function blur(): void {
    input.value?.blur();
  }

  function onCompositionStart(): void {
    if (!enabled.value) return;
    composing.value = true;
    clearFlushTimer();
  }

  function onCompositionEnd(event: CompositionEvent): void {
    if (!enabled.value) return;
    composing.value = false;
    suppressNextInput = true;
    if (suppressInputTimer) clearTimeout(suppressInputTimer);
    // 部分浏览器在 compositionend 后不补 input 事件；短超时兜底，避免吞掉下一次输入。
    suppressInputTimer = setTimeout(() => { suppressNextInput = false; }, 30);
    const element = input.value;
    const text = event.data || element?.value || "";
    if (element) element.value = "";
    if (text) {
      void sendTextChunks(interact, text, "composition").then((ack) => {
        inputError.value = ack ? "" : "中文输入未提交，请点击页面输入框后重试";
      });
    }
  }

  function onInput(event: Event): void {
    if (!enabled.value) return;
    const element = event.target as HTMLTextAreaElement;
    if (composing.value) return;
    if (suppressNextInput) {
      suppressNextInput = false;
      if (suppressInputTimer) clearTimeout(suppressInputTimer);
      suppressInputTimer = null;
      element.value = "";
      return;
    }
    const text = element.value;
    element.value = "";
    if (!text) return;
    pendingText += text;
    scheduleFlush();
  }

  function onKeyDown(event: KeyboardEvent): void {
    if (!enabled.value || event.isComposing || composing.value) return;
    event.stopPropagation();

    if (event.key === "Escape") {
      event.preventDefault();
      const now = Date.now();
      if (now > escapeArmedUntil) {
        escapeArmedUntil = now + ESCAPE_ARM_MS;
        void interact({ events: [{ type: "cancel", reason: "escape" }], capture: "none" });
      } else {
        escapeArmedUntil = 0;
        void interact({ events: [{ type: "key", action: "press", key: "Escape" }], capture: "settled" });
      }
      return;
    }

    const key = remoteKey(event);
    if (!key) return;
    event.preventDefault();
    void interact({ events: [{ type: "key", action: "press", key }], capture: "settled" })
      .then((ack) => { inputError.value = ack ? "" : "页面按键未提交，请点击画面后重试"; });
  }

  function onBlur(): void {
    void flush();
    if (enabled.value) {
      void interact({ events: [{ type: "cancel", reason: "blur" }], capture: "none" });
    }
  }

  function release(): void {
    pendingText = "";
    clearFlushTimer();
    composing.value = false;
    void interact({ events: [{ type: "cancel", reason: "release" }], capture: "none" });
    blur();
  }

  return {
    composing,
    inputError,
    focus,
    blur,
    release,
    onCompositionStart,
    onCompositionEnd,
    onInput,
    onKeyDown,
    onBlur,
  };
}
