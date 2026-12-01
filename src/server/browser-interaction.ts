/**
 * browser-interaction.ts — 批量交互执行器、安全光标与焦点读取
 * ============================================================
 * 每个 BrowserSession 持有一个执行器，跨 batch 保存按下按钮/按键状态，保证
 * pointerdown → pointermove → pointerup 分多个请求时仍是一条连续的鼠标手势。
 * 页面操作全部走 Playwright；本模块不处理 HTTP、认证、队列和审计。
 */
import type { Page } from "playwright-core";
import {
  BROWSER_INTERACTION_VIEWPORT, type BrowserCaretRect, type BrowserFocusState,
  type BrowserInteractionBatch, type BrowserPointerButton, type BrowserSafeCursor, normalizeBrowserCursor,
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
 * 禁止读取密码值、选中文本正文、完整 DOM 或 Cookie。
 *
 * caret 坐标测量（在远端页面内执行）：
 * - contenteditable：直接取 Selection 的 Range rect；
 * - input/textarea：headless 合成层不绘制系统 caret，用「镜像 div」法——复制影响
 *   排版的样式，把 selectionStart 之前的文本放进同宽容器里量出插入点位置。
 *   镜像节点测量完立刻移除；文本只在页面内本地使用，不回传。
 *
 * 实现约束：evaluate 回调会被整体 toString() 发到浏览器执行，tsx(esbuild keepNames)
 * 会给回调内任何嵌套函数注入 `__name(...)` 调用，而浏览器端没有该辅助函数。
 * 所以这里不能声明嵌套函数（function / 箭头函数都会触发），只能写成线性代码。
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
    const textEditable = tag === "textarea"
      || (tag === "input" && !["button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color", "hidden"].includes(type));
    const editable = textEditable || tag === "select" || active.isContentEditable;
    const selection = window.getSelection();
    const labelHint = (
      active.getAttribute("aria-label")
      || active.getAttribute("placeholder")
      || active.getAttribute("name")
      || active.getAttribute("title")
      || ""
    ).replace(/\s+/g, " ").trim().slice(0, 80);

    let caret: BrowserCaretRect | null = null;
    if (editable && textEditable && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) {
      // ---- input / textarea：镜像 div 测量 selectionStart 处的插入点 ----
      const start = active.selectionStart;
      if (start !== null) {
        const rect = active.getBoundingClientRect();
        const style = getComputedStyle(active);
        const isTextarea = active instanceof HTMLTextAreaElement;
        const mirror = document.createElement("div");
        mirror.setAttribute("aria-hidden", "true");
        mirror.setAttribute("data-agentatlas-caret-mirror", "1");
        const copyKeys = [
          "box-sizing", "width", "padding-top", "padding-right", "padding-bottom", "padding-left",
          "border-top-width", "border-right-width", "border-bottom-width", "border-left-width",
          "font-family", "font-size", "font-weight", "font-style", "letter-spacing", "line-height",
          "text-transform", "word-spacing", "text-indent", "white-space", "word-wrap", "word-break",
          "overflow-wrap", "tab-size", "direction",
        ];
        for (const key of copyKeys) mirror.style.setProperty(key, style.getPropertyValue(key));
        mirror.style.position = "fixed";
        mirror.style.left = "-99999px";
        mirror.style.top = "0";
        mirror.style.visibility = "hidden";
        mirror.style.height = "auto";
        if (isTextarea) {
          // textarea 的换行位置依赖内容盒宽度：镜像必须复刻同一宽度与 padding，
          // 行数才能和真实控件一致；高度交给 auto 让它自然撑开。
          mirror.style.whiteSpace = "pre-wrap";
          mirror.style.overflowWrap = "break-word";
        } else {
          // 单行 input：文本在内容盒内垂直居中，镜像只需量出「selectionStart 之前
          // 的文本宽度」与「行框高度」，纵向位置改由下面按内容盒居中推算。
          mirror.style.whiteSpace = "pre";
          mirror.style.overflow = "hidden";
        }
        mirror.appendChild(document.createTextNode((active.value ?? "").slice(0, start)));
        const marker = document.createElement("span");
        marker.textContent = "\u200b";
        mirror.appendChild(marker);
        document.body.appendChild(mirror);
        try {
          const markerRect = marker.getBoundingClientRect();
          const mirrorRect = mirror.getBoundingClientRect();
          const lineHeight = parseFloat(style.lineHeight);
          const fallbackHeight = Number.isFinite(lineHeight) ? lineHeight : (parseFloat(style.fontSize) || 16) * 1.2;
          let measuredX: number;
          let measuredY: number;
          let measuredHeight: number;
          // 真实控件的边框 / 内边距（像素），用于把镜像坐标映射回控件内容盒。
          const borderTop = parseFloat(style.borderTopWidth) || 0;
          const borderLeft = parseFloat(style.borderLeftWidth) || 0;
          const paddingTop = parseFloat(style.paddingTop) || 0;
          const paddingBottom = parseFloat(style.paddingBottom) || 0;
          const collapsed = markerRect.width === 0 && markerRect.height === 0;
          if (collapsed) {
            measuredX = rect.left + borderLeft + (parseFloat(style.paddingLeft) || 0);
            measuredHeight = fallbackHeight;
          } else {
            measuredX = markerRect.left - mirrorRect.left + rect.left - active.scrollLeft;
            measuredHeight = markerRect.height || fallbackHeight;
          }
          if (isTextarea) {
            measuredY = collapsed
              ? rect.top + borderTop + paddingTop
              : markerRect.top - mirrorRect.top + rect.top - active.scrollTop;
          } else {
            // 单行 input 的文本由浏览器在内容盒内垂直居中，镜像 div 不会复现这个
            // 居中（它的高度是 auto），所以纵向必须按内容盒 + 行高推算，否则
            // 圆角搜索框 / 高输入框上的竖线会贴到上边框。
            const contentHeight = rect.height - borderTop - paddingTop - paddingBottom - (parseFloat(style.borderBottomWidth) || 0);
            const lineBoxHeight = Math.min(measuredHeight, contentHeight);
            measuredY = rect.top + borderTop + paddingTop + Math.max(0, (contentHeight - lineBoxHeight) / 2) - active.scrollTop;
          }
          // 光标落在元素可视区域外（内部滚动到看不见的位置）时不画，避免竖线漂在页面上。
          const pad = 2;
          if (measuredX >= rect.left - pad && measuredX <= rect.right + pad
            && measuredY >= rect.top - pad && measuredY <= rect.bottom + pad) {
            caret = { x: measuredX, y: measuredY, height: measuredHeight };
          }
        } finally {
          mirror.remove();
        }
      }
    } else if (editable && !textEditable) {
      // ---- contenteditable：取折叠 Selection 的 Range rect ----
      if (selection && selection.rangeCount > 0 && active.contains(selection.anchorNode)) {
        const range = selection.getRangeAt(0).cloneRange();
        range.collapse(false);
        let rects: DOMRectList | undefined;
        const node = range.endContainer;
        if (node.nodeType === Node.TEXT_NODE) {
          const probe = document.createRange();
          probe.setStart(node, range.endOffset > 0 ? range.endOffset - 1 : 0);
          probe.setEnd(node, range.endOffset);
          rects = probe.getClientRects();
        }
        if (!rects || rects.length === 0) rects = range.getClientRects();
        if (rects && rects.length > 0) {
          const last = rects[rects.length - 1]!;
          caret = { x: last.right, y: last.top, height: last.height };
        } else {
          const rect = range.getBoundingClientRect();
          if (rect.width !== 0 || rect.height !== 0) caret = { x: rect.right, y: rect.top, height: rect.height };
        }
      }
    }

    return {
      tag,
      role: active.getAttribute("role") || "",
      type,
      labelHint,
      editable,
      hasSelection: Boolean(selection && !selection.isCollapsed && selection.toString().length > 0),
      caret,
    };
  }).catch(() => null);
}
