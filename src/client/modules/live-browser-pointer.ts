/**
 * live-browser-pointer.ts — Browser Use 画面的鼠标状态机
 * ============================================================
 * 负责 pointer capture、拖拽、双击、滚轮和帧内 move 合并。它只产出协议事件，
 * 不直接发 HTTP；sequence、重试和错误提示由 views/browser-use.ts 统一处理。
 */
import { ref, type Ref } from "vue";
import type {
  BrowserInteractionAck, BrowserInteractionEvent, BrowserInteractionRequest,
} from "../stores/browser/browser-dock.js";
import { liveImagePoint, liveWheelDelta } from "./live-browser-input.js";

const MOVE_THROTTLE_MS = 40;
const DRAG_MOVE_LIMIT = 24;
const DOUBLE_CLICK_MS = 420;
const DOUBLE_CLICK_DISTANCE = 5;

type Interact = (request: BrowserInteractionRequest) => Promise<BrowserInteractionAck | null>;

interface HeldPointer {
  pointerId: number;
  button: "left" | "middle" | "right";
  clickCount: number;
  target: HTMLImageElement;
  lastPoint: { x: number; y: number };
}

function pointerButton(button: number): "left" | "middle" | "right" {
  if (button === 1) return "middle";
  if (button === 2) return "right";
  return "left";
}

function buttonMask(button: "left" | "middle" | "right"): number {
  if (button === "middle") return 4;
  if (button === "right") return 2;
  return 1;
}

export function useLiveBrowserPointer(
  interact: Interact,
  enabled: Ref<boolean>,
  onActivate?: () => void,
) {
  const dragging = ref(false);
  const pendingMoves: BrowserInteractionEvent[] = [];
  let frameTimer: ReturnType<typeof setTimeout> | null = null;
  let held: HeldPointer | null = null;
  let lastMoveSentAt = 0;
  let lastWheelSentAt = 0;
  let lastClick = { at: 0, x: -1, y: -1, count: 1 };

  function send(events: BrowserInteractionEvent[], capture: "none" | "settled"): void {
    if (!enabled.value || events.length === 0) return;
    void interact({ events, capture });
  }

  function scheduleMoves(): void {
    if (frameTimer) return;
    frameTimer = setTimeout(() => {
      frameTimer = null;
      if (pendingMoves.length === 0) return;
      if (!held && pendingMoves.length > 1) {
        pendingMoves.splice(0, pendingMoves.length - 1);
      }
      const events = pendingMoves.splice(0, pendingMoves.length);
      send(events, "none");
    }, MOVE_THROTTLE_MS);
  }

  function queueMove(event: PointerEvent): void {
    const img = event.currentTarget as HTMLImageElement | null;
    if (!enabled.value || !img) return;
    const point = liveImagePoint(event, img);
    if (!point) return;
    if (held) held.lastPoint = point;
    const now = Date.now();
    if (!held && now - lastMoveSentAt < MOVE_THROTTLE_MS) return;
    lastMoveSentAt = now;
    pendingMoves.push({
      type: "pointer",
      event: "move",
      ...point,
      buttons: event.buttons,
      pointerId: event.pointerId,
    });
    if (pendingMoves.length > DRAG_MOVE_LIMIT) pendingMoves.shift();
    scheduleMoves();
  }

  function onPointerDown(event: PointerEvent): void {
    const img = event.currentTarget as HTMLImageElement | null;
    if (!enabled.value || !img) return;
    const point = liveImagePoint(event, img);
    if (!point) return;
    event.preventDefault();
    const button = pointerButton(event.button);
    const now = Date.now();
    const nearLast = Math.abs(point.x - lastClick.x) <= DOUBLE_CLICK_DISTANCE
      && Math.abs(point.y - lastClick.y) <= DOUBLE_CLICK_DISTANCE;
    const clickCount = button === "left" && nearLast && now - lastClick.at <= DOUBLE_CLICK_MS
      ? Math.min(2, lastClick.count + 1)
      : 1;
    held = { pointerId: event.pointerId, button, clickCount, target: img, lastPoint: point };
    dragging.value = true;
    try {
      img.setPointerCapture(event.pointerId);
    } catch {
      // 某些嵌入式浏览器不实现 pointer capture；窗口级 up/cancel 仍能释放按键。
    }
    onActivate?.();
    const events = pendingMoves.splice(0, pendingMoves.length);
    events.push({
      type: "pointer",
      event: "down",
      ...point,
      button,
      buttons: buttonMask(button),
      pointerId: event.pointerId,
      clickCount,
    });
    send(events, "none");
  }

  function onPointerMove(event: PointerEvent): void {
    queueMove(event);
  }

  function onPointerUp(event: PointerEvent): void {
    if (!enabled.value || !held || event.pointerId !== held.pointerId) return;
    const point = liveImagePoint(event, held.target);
    if (!point) {
      cancel("坐标越界");
      return;
    }
    event.preventDefault();
    const current = held;
    held = null;
    dragging.value = false;
    try {
      current.target.releasePointerCapture(event.pointerId);
    } catch {
      // pointer capture 未建立或被浏览器自动释放。
    }
    const events = pendingMoves.splice(0, pendingMoves.length);
    events.push({
      type: "pointer",
      event: "up",
      ...point,
      button: current.button,
      buttons: 0,
      pointerId: event.pointerId,
      clickCount: current.clickCount,
    });
    if (current.button === "left") {
      lastClick = current.clickCount >= 2
        ? { at: 0, x: -1, y: -1, count: 1 }
        : { at: Date.now(), x: point.x, y: point.y, count: current.clickCount };
    }
    send(events, "settled");
  }

  function cancel(reason: string): void {
    pendingMoves.length = 0;
    if (frameTimer) {
      clearTimeout(frameTimer);
      frameTimer = null;
    }
    if (!held) return;
    const current = held;
    held = null;
    dragging.value = false;
    try {
      current.target.releasePointerCapture(current.pointerId);
    } catch {
      // 已自动释放。
    }
    send([{
      type: "pointer",
      event: "cancel",
      ...current.lastPoint,
      buttons: 0,
      pointerId: current.pointerId,
      button: current.button,
      clickCount: current.clickCount,
    }, {
      type: "cancel",
      reason,
    }], "none");
  }

  function onPointerCancel(event: PointerEvent): void {
    if (held && event.pointerId === held.pointerId) cancel("pointercancel");
  }

  function onWheel(event: WheelEvent): void {
    if (!enabled.value) return;
    const now = Date.now();
    if (now - lastWheelSentAt < 60) return;
    lastWheelSentAt = now;
    const img = event.currentTarget as HTMLImageElement | null;
    if (!img) return;
    const point = liveImagePoint(event, img);
    const deltaY = liveWheelDelta(event);
    const deltaX = Math.max(-2_000, Math.min(2_000, Math.round(event.deltaX || 0)));
    send([{
      type: "wheel",
      ...(point ?? {}),
      deltaX,
      deltaY,
    }], "settled");
  }

  return {
    dragging,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onWheel,
    release: () => cancel("release"),
  };
}
