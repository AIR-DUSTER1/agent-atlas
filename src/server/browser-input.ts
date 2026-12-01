/**
 * browser-input.ts — Browser Use 手动输入契约与安全归一化
 * ============================================================
 * 旧 click/type/press/scroll/clear 动作继续服务求职登录窗口；新的批量 interaction
 * 协议负责 Browser Use 右侧画面。本模块只定义类型、限制和纯校验，不直接操作页面，
 * 避免把 HTTP、队列和 Playwright 执行职责混在一起。
 *
 * 红线：文本可能是账号、密码或验证码；本模块不记录、不回显、不审计正文。
 */
import type { Page } from "playwright-core";

export type BrowserUserActionName = "click" | "type" | "press" | "scroll" | "clear";

export interface BrowserUserAction {
  action: BrowserUserActionName;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  deltaY?: number;
}

/** 用户手动输入单次上限：登录账号/验证码足够，避免把大段文本当输入风暴。 */
export const BROWSER_USER_INPUT_TEXT_LIMIT = 2_000;
/** 新批量协议版本；旧 operate 动作继续并行兼容。 */
export const BROWSER_INTERACTION_PROTOCOL = 1 as const;
/** 远端固定视口是坐标契约的唯一基准，前端 DPR 不参与换算。 */
export const BROWSER_INTERACTION_VIEWPORT = { width: 1_280, height: 800 } as const;
/** 单批最多 64 个事件，避免一次请求长时间占用会话队列。 */
export const BROWSER_INTERACTION_MAX_EVENTS = 64;
/** 请求体硬上限；路由还会在解析后复核，防止代理漏掉 Content-Length。 */
export const BROWSER_INTERACTION_MAX_BODY_BYTES = 16 * 1024;
/** 每会话每秒最多 30 批；指针移动必须在客户端合并。 */
export const BROWSER_INTERACTION_MAX_BATCHES_PER_SECOND = 30;
/** 每会话最多 2 个待处理批次，超过直接要求前端稍后重试。 */
export const BROWSER_INTERACTION_MAX_PENDING = 2;
/** 人工操作租约：只用于状态展示和焦点恢复，不覆盖显式 agent/user 控制权。 */
export const BROWSER_MANUAL_LEASE_MS = 5_000;

export type BrowserPointerButton = "left" | "middle" | "right";
export type BrowserPointerEventName = "move" | "down" | "up" | "cancel";

export type BrowserInteractionEvent =
  | {
    type: "pointer";
    event: BrowserPointerEventName;
    x: number;
    y: number;
    buttons: number;
    pointerId: number;
    button?: BrowserPointerButton;
    clickCount?: number;
  }
  | { type: "wheel"; x?: number; y?: number; deltaX: number; deltaY: number }
  | { type: "key"; action: "down" | "up" | "press"; key: string }
  | { type: "text"; text: string; source: "typing" | "composition" }
  | { type: "cancel"; reason?: string };

export interface BrowserInteractionBatch {
  action: "interaction";
  sequence: number;
  capture?: "none" | "settled";
  events: BrowserInteractionEvent[];
}

/**
 * 远端输入光标（caret）相对视口的像素位置；headless 截图不绘制系统 caret，
 * 前端用这组坐标在截图上叠加一根竖线，让用户看得见“文字会打到哪里”。
 */
export interface BrowserCaretRect {
  x: number;
  y: number;
  height: number;
}

export interface BrowserFocusState {
  tag: string;
  role: string;
  type: string;
  labelHint: string;
  editable: boolean;
  hasSelection: boolean;
  /** 只在可编辑元素聚焦且有插入点时返回；密码框同样返回坐标（不含任何内容）。 */
  caret: BrowserCaretRect | null;
}

export type BrowserSafeCursor =
  | "default"
  | "pointer"
  | "text"
  | "vertical-text"
  | "crosshair"
  | "move"
  | "not-allowed"
  | "wait"
  | "progress"
  | "help"
  | "grab"
  | "grabbing"
  | "zoom-in"
  | "zoom-out"
  | "n-resize"
  | "e-resize"
  | "s-resize"
  | "w-resize"
  | "ne-resize"
  | "nw-resize"
  | "se-resize"
  | "sw-resize"
  | "col-resize"
  | "row-resize"
  | "all-scroll"
  | "cell"
  | "context-menu"
  | "alias"
  | "copy";

/** 服务端与客户端都使用同一白名单；未知值和 url(...) 一律降级为默认箭头。 */
const SAFE_CURSOR_NAMES = new Set<BrowserSafeCursor>([
  "default", "pointer", "text", "vertical-text", "crosshair", "move", "not-allowed",
  "wait", "progress", "help", "grab", "grabbing", "zoom-in", "zoom-out",
  "n-resize", "e-resize", "s-resize", "w-resize", "ne-resize", "nw-resize", "se-resize", "sw-resize",
  "col-resize", "row-resize", "all-scroll", "cell", "context-menu", "alias", "copy",
]);

/** 远端 cursor 字符串只保留标准关键字；任何 url(...) 都不返回前端。 */
export function normalizeBrowserCursor(raw: unknown): BrowserSafeCursor {
  const source = String(raw ?? "").trim().toLowerCase();
  if (!source) return "default";
  const withoutUrls = source.replace(/url\((?:[^()]|\([^)]*\))*\)/gi, " ");
  const parts = withoutUrls.split(",").map((part) => part.trim()).filter(Boolean);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const candidate = parts[index]!.replace(/^['"]|['"]$/g, "");
    if (candidate === "auto") return "default";
    if (SAFE_CURSOR_NAMES.has(candidate as BrowserSafeCursor)) return candidate as BrowserSafeCursor;
  }
  return "default";
}

/** 键盘按键白名单：先允许修饰键前缀（Control+L / Shift+Enter），再允许基础键。 */
const KEY_PATTERN = /^(?:(?:Shift|Control|Alt|Meta)\+)*(?:[A-Za-z0-9]|Arrow(?:Up|Down|Left|Right)|Enter|Escape|Tab|Backspace|Delete|Home|End|PageUp|PageDown|Space|F(?:[1-9]|1[0-2]))$/;

/** 按键白名单校验；legacy actOnBrowser 与新批量协议共用同一口径。 */
export function assertBrowserKey(raw: unknown): string {
  const key = String(raw ?? "").trim();
  if (!KEY_PATTERN.test(key)) throw new Error("key 格式非法：示例 Enter、Tab、Control+L");
  return key;
}

export type BrowserInteractionErrorCode =
  | "invalid_interaction"
  | "human_control_active"
  | "interaction_sequence_conflict"
  | "input_rate_limited"
  | "interaction_queue_busy"
  | "page_not_ready"
  | "input_failed";

/** 路由层据此返回稳定错误码和 HTTP 状态，不把 Playwright 堆栈透给用户。 */
export class BrowserInteractionError extends Error {
  constructor(
    readonly code: BrowserInteractionErrorCode,
    message: string,
    readonly status: 400 | 409 | 429 | 503,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "BrowserInteractionError";
  }
}

function finiteCoordinate(raw: unknown, axis: "x" | "y"): number {
  const value = Number(raw);
  const max = axis === "x" ? BROWSER_INTERACTION_VIEWPORT.width : BROWSER_INTERACTION_VIEWPORT.height;
  if (!Number.isFinite(value) || value < 0 || value >= max) {
    throw new BrowserInteractionError(
      "invalid_interaction",
      `${axis} 坐标必须在 0 到 ${max - 1} 之间，请重新点击画面`,
      400,
    );
  }
  return Math.round(value);
}

function integerInRange(raw: unknown, name: string, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new BrowserInteractionError("invalid_interaction", `${name} 必须是 ${min}–${max} 的整数`, 400);
  }
  return value;
}

function assertInteractionEvent(event: unknown): asserts event is BrowserInteractionEvent {
  if (!event || typeof event !== "object" || !("type" in event)) {
    throw new BrowserInteractionError("invalid_interaction", "交互事件缺失或形状非法", 400);
  }
  const item = event as Record<string, unknown>;
  switch (item.type) {
    case "pointer": {
      finiteCoordinate(item.x, "x");
      finiteCoordinate(item.y, "y");
      integerInRange(item.pointerId, "pointerId", 0, 2_147_483_647);
      integerInRange(item.buttons, "buttons", 0, 31);
      if (!["move", "down", "up", "cancel"].includes(String(item.event))) {
        throw new BrowserInteractionError("invalid_interaction", "pointer.event 只能是 move/down/up/cancel", 400);
      }
      if (item.event !== "move" && item.event !== "cancel" && !["left", "middle", "right"].includes(String(item.button))) {
        throw new BrowserInteractionError("invalid_interaction", "pointer.button 只能是 left/middle/right", 400);
      }
      if (item.clickCount !== undefined) integerInRange(item.clickCount, "clickCount", 1, 3);
      return;
    }
    case "wheel": {
      if (item.x !== undefined) finiteCoordinate(item.x, "x");
      if (item.y !== undefined) finiteCoordinate(item.y, "y");
      const deltaX = Number(item.deltaX ?? 0);
      const deltaY = Number(item.deltaY ?? 0);
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || (deltaX === 0 && deltaY === 0)) {
        throw new BrowserInteractionError("invalid_interaction", "滚轮 deltaX/deltaY 至少有一个非零有限数字", 400);
      }
      return;
    }
    case "key": {
      assertBrowserKey(item.key);
      if (!["down", "up", "press"].includes(String(item.action))) {
        throw new BrowserInteractionError("invalid_interaction", "key.action 只能是 down/up/press", 400);
      }
      return;
    }
    case "text": {
      const text = String(item.text ?? "");
      if (!text) throw new BrowserInteractionError("invalid_interaction", "文本事件不能为空", 400);
      if (text.length > BROWSER_USER_INPUT_TEXT_LIMIT) {
        throw new BrowserInteractionError(
          "invalid_interaction",
          `单次文本最多 ${BROWSER_USER_INPUT_TEXT_LIMIT} 字，请分段输入`,
          400,
        );
      }
      if (item.source !== "typing" && item.source !== "composition") {
        throw new BrowserInteractionError("invalid_interaction", "text.source 只能是 typing/composition", 400);
      }
      return;
    }
    case "cancel":
      return;
    default:
      throw new BrowserInteractionError("invalid_interaction", "不支持的交互事件类型", 400);
  }
}

export type BrowserSequenceDecision = "execute" | "duplicate" | "conflict";

/** 会话内 sequence 状态机：同号幂等、小于已 ack 为冲突、更大才执行。 */
export function decideBrowserSequence(lastSequence: number, nextSequence: number): BrowserSequenceDecision {
  if (nextSequence === lastSequence) return "duplicate";
  if (nextSequence < lastSequence) return "conflict";
  return "execute";
}

/** 服务层再校验一次，防止绕过 HTTP schema 的内部调用把坏数据送进 Playwright。 */
export function validateBrowserInteractionBatch(raw: unknown): BrowserInteractionBatch {
  if (!raw || typeof raw !== "object") {
    throw new BrowserInteractionError("invalid_interaction", "批量交互请求缺失", 400);
  }
  const batch = raw as Record<string, unknown>;
  if (batch.action !== "interaction") {
    throw new BrowserInteractionError("invalid_interaction", "action 必须是 interaction", 400);
  }
  const sequence = Number(batch.sequence);
  if (!Number.isInteger(sequence) || sequence <= 0) {
    throw new BrowserInteractionError("invalid_interaction", "sequence 必须是正整数", 400);
  }
  if (batch.capture !== undefined && batch.capture !== "none" && batch.capture !== "settled") {
    throw new BrowserInteractionError("invalid_interaction", "capture 只能是 none 或 settled", 400);
  }
  if (!Array.isArray(batch.events) || batch.events.length < 1 || batch.events.length > BROWSER_INTERACTION_MAX_EVENTS) {
    throw new BrowserInteractionError(
      "invalid_interaction",
      `events 必须包含 1–${BROWSER_INTERACTION_MAX_EVENTS} 个事件`,
      400,
    );
  }
  for (const event of batch.events) assertInteractionEvent(event);
  return {
    action: "interaction",
    sequence,
    capture: (batch.capture as "none" | "settled" | undefined) ?? "none",
    events: batch.events as BrowserInteractionEvent[],
  };
}

/** 旧的单动作仍由求职登录窗口使用；Browser Use 新前端优先走批量协议。 */
export async function applyBrowserUserAction(
  page: Page,
  input: BrowserUserAction,
  viewport: { width: number; height: number },
): Promise<void> {
  if (!input || typeof input !== "object") {
    throw new Error("操作参数缺失：请提供 action=click / type / press / scroll / clear");
  }
  switch (input.action) {
    case "click": {
      const x = Number(input.x);
      const y = Number(input.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error("点击坐标缺失：请先在画面上点击目标位置");
      }
      if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) {
        throw new Error(`点击坐标超出画面范围（${viewport.width}×${viewport.height}），请重新点击`);
      }
      await page.mouse.click(x, y);
      return;
    }
    case "type": {
      const text = String(input.text ?? "");
      if (!text) throw new Error("输入内容不能为空");
      if (text.length > BROWSER_USER_INPUT_TEXT_LIMIT) {
        throw new Error(`单次输入最多 ${BROWSER_USER_INPUT_TEXT_LIMIT} 字`);
      }
      await page.keyboard.type(text);
      return;
    }
    case "press":
      await page.keyboard.press(assertBrowserKey(input.key));
      return;
    case "clear":
      // 聚焦输入框全选后删除：密码/验证码输错时不用刷新整页（页面表单状态会丢）。
      await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await page.keyboard.press("Backspace");
      return;
    case "scroll": {
      const raw = Number(input.deltaY);
      if (!Number.isFinite(raw) || raw === 0) throw new Error("滚动距离不能为 0");
      const deltaY = Math.max(-2_000, Math.min(2_000, Math.round(raw)));
      await page.mouse.wheel(0, deltaY);
      return;
    }
    default:
      throw new Error("不支持的操作：仅支持 click / type / press / scroll / clear");
  }
}
