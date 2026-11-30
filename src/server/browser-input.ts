/**
 * browser-input.ts — 用户手动操作浏览器的共享动作层
 * ============================================================
 * Browser Use 右侧画面与求职登录窗口共用同一套动作语义：
 * 坐标点击、向聚焦元素输入文本、按键、清空输入框、滚动。
 * 本模块只负责「把动作作用到 Playwright 页面」并做参数校验；排队、审计、
 * 截图等编排由调用方处理（Browser Use 走会话串行队列，求职登录必须直连页面，
 * 因为登录流程本身占着采集队列）。
 *
 * 红线：输入文本可能是账号/密码/短信验证码，本模块与调用方都不得记录文本。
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
/** 滚动单次上限：防止一次滚轮事件把页面甩到底。 */
const MAX_SCROLL_DELTA = 2_000;
/** 键盘按键白名单：先允许修饰键前缀（Control+L / Shift+Enter），再允许基础键。 */
const KEY_PATTERN = /^(?:(?:Shift|Control|Alt|Meta)\+)*(?:[A-Za-z0-9]|Arrow(?:Up|Down|Left|Right)|Enter|Escape|Tab|Backspace|Delete|Home|End|PageUp|PageDown|Space|F(?:[1-9]|1[0-2]))$/;

/** 按键白名单校验；actOnBrowser 的模型工具也复用同一口径。 */
export function assertBrowserKey(raw: unknown): string {
  const key = String(raw ?? "").trim();
  if (!KEY_PATTERN.test(key)) throw new Error("key 格式非法：示例 Enter、Tab、Control+L");
  return key;
}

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
      const deltaY = Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, Math.round(raw)));
      await page.mouse.wheel(0, deltaY);
      return;
    }
    default:
      throw new Error("不支持的操作：仅支持 click / type / press / scroll / clear");
  }
}
