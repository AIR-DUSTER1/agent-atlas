/**
 * browser-interaction.ts — 批量交互执行器、安全光标与焦点读取
 * ============================================================
 * 每个 BrowserSession 持有一个执行器，跨 batch 保存按下按钮/按键状态，保证
 * pointerdown → pointermove → pointerup 分多个请求时仍是一条连续的鼠标手势。
 * 页面操作全部走 Playwright；本模块不处理 HTTP、认证、队列和审计。
 */
import type { Page } from "playwright-core";
import {
  BROWSER_INTERACTION_VIEWPORT, type BrowserFocusState, type BrowserInteractionBatch,
  type BrowserPointerButton, type BrowserSafeCursor, normalizeBrowserCursor,
} from "./browser-input.js";

const MAX_WHEEL_DELTA = 2_000;

function pointerButton(value: BrowserPointerButton | undefined): BrowserPointerButton {
  return value ?? "left";
}

/** 跨 batch 保留的物理输入状态；释放失败也必须清理本地集合，避免永久卡键。 */
export class BrowserInteractionExecutor {
  private readonly pressedButtons = new Set<BrowserPointerButton>();
  private readonly pressedKeys = new Set<string>();

  async execute(page: Page, batch: BrowserInteractionBatch): Promise<BrowserSafeCursor> {
    let lastCoordinate: { x: number; y: number } | null = null;
    let failed: unknown;
    try {
      for (const event of batch.events) {
        switch (event.type) {
          case "pointer": {
            if (event.event === "cancel") {
              await this.release(page);
              break;
            }
            await page.mouse.move(event.x, event.y);
            lastCoordinate = { x: event.x, y: event.y };
            if (event.event === "down") {
              const button = pointerButton(event.button);
              await page.mouse.down({ button, clickCount: event.clickCount ?? 1 });
              this.pressedButtons.add(button);
            } else if (event.event === "up") {
              const button = pointerButton(event.button);
              await page.mouse.up({ button, clickCount: event.clickCount ?? 1 });
              this.pressedButtons.delete(button);
            }
            break;
          }
          case "wheel": {
            if (event.x !== undefined && event.y !== undefined) {
              await page.mouse.move(event.x, event.y);
              lastCoordinate = { x: event.x, y: event.y };
            }
            const deltaX = Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, Math.round(event.deltaX)));
            const deltaY = Math.max(-MAX_WHEEL_DELTA, Math.min(MAX_WHEEL_DELTA, Math.round(event.deltaY)));
            await page.mouse.wheel(deltaX, deltaY);
            break;
          }
          case "key": {
            if (event.action === "down") {
              await page.keyboard.down(event.key);
              this.pressedKeys.add(event.key);
            } else if (event.action === "up") {
              await page.keyboard.up(event.key);
              this.pressedKeys.delete(event.key);
            } else {
              await page.keyboard.press(event.key);
            }
            break;
          }
          case "text":
            if (event.source === "composition") await page.keyboard.insertText(event.text);
            else await page.keyboard.type(event.text);
            break;
          case "cancel":
            await this.release(page);
            break;
        }
      }
      return lastCoordinate
        ? readBrowserCursor(page, lastCoordinate.x, lastCoordinate.y)
        : "default";
    } catch (err) {
      failed = err;
      await this.release(page);
      throw err;
    } finally {
      // 不在这里统一释放：手势可能跨 batch。只有 cancel/异常才 release。
      if (failed) this.pressedButtons.clear();
    }
  }

  /** pointercancel、失焦、切换控制权和会话关闭统一调用；逐个释放并吞掉二次异常。 */
  async release(page: Page): Promise<void> {
    for (const key of [...this.pressedKeys].reverse()) {
      await page.keyboard.up(key).catch(() => {});
    }
    this.pressedKeys.clear();
    for (const button of [...this.pressedButtons].reverse()) {
      await page.mouse.up({ button }).catch(() => {});
    }
    this.pressedButtons.clear();
  }
}

/** 读取目标元素 computed cursor 并做白名单归一化；不会把 url(...) 带回客户端。 */
export async function readBrowserCursor(page: Page, x: number, y: number): Promise<BrowserSafeCursor> {
  if (x < 0 || y < 0 || x >= BROWSER_INTERACTION_VIEWPORT.width || y >= BROWSER_INTERACTION_VIEWPORT.height) {
    return "default";
  }
  const raw = await page.evaluate(({ px, py }) => {
    const target = document.elementFromPoint(px, py);
    return target ? getComputedStyle(target).cursor : "default";
  }, { px: x, py: y }).catch(() => "default");
  return normalizeBrowserCursor(raw);
}

/**
 * 只返回可安全描述焦点的字段。
 * 禁止读取 input.value、密码值、选中文本正文、完整 DOM 或 Cookie。
 */
export async function readBrowserFocusState(page: Page): Promise<BrowserFocusState | null> {
  return page.evaluate(() => {
    const active = document.activeElement;
    if (!active || !(active instanceof HTMLElement) || active === document.body || active === document.documentElement) {
      return null;
    }
    const input = active as HTMLInputElement;
    const tag = active.tagName.toLowerCase();
    const type = tag === "input" ? input.type : "";
    const editable = tag === "textarea" || tag === "select"
      || (tag === "input" && !["button", "submit", "reset", "checkbox", "radio", "file", "image"].includes(type))
      || active.isContentEditable;
    const selection = window.getSelection();
    const labelHint = (
      active.getAttribute("aria-label")
      || active.getAttribute("placeholder")
      || active.getAttribute("name")
      || active.getAttribute("title")
      || ""
    ).replace(/\s+/g, " ").trim().slice(0, 80);
    return {
      tag,
      role: active.getAttribute("role") || "",
      type,
      labelHint,
      editable,
      hasSelection: Boolean(selection && !selection.isCollapsed && selection.toString().length > 0),
    };
  }).catch(() => null);
}