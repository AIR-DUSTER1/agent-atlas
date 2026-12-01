/**
 * remote-caret.ts — 远端输入光标在截图上的定位
 * ============================================================
 * 服务端只给光标相对远端视口的 CSS 像素（x / y / height）。前端截图经过
 * object-fit: contain 等比缩放，所以这里换算成「相对图片左上角的百分比」，
 * 由叠加层用 left/top/height 百分比定位——窗口 resize 时无需重新计算。
 *
 * 红线：坐标必须是有限非负数，且落在视口范围内；任何异常值都返回 null 不画线，
 * 宁可少一个光标也不能让竖线漂到页面上误导用户。
 */
import type { BrowserCaretSnapshot } from "../stores/browser/browser-dock.js";

/** 远端固定视口；与服务端 BROWSER_INTERACTION_VIEWPORT 保持一致。 */
export const REMOTE_VIEWPORT = { width: 1_280, height: 800 } as const;

/** 允许超出视口的像素容差：光标在最右/最下边缘时 getBoundingClientRect 会有亚像素误差。 */
const VIEWPORT_EDGE_TOLERANCE_PX = 2;

export interface RemoteCaretPlacement {
  /** 竖线左边缘，相对图片宽度百分比。 */
  leftPercent: number;
  /** 竖线顶部，相对图片高度百分比。 */
  topPercent: number;
  /** 竖线高度，相对图片高度百分比。 */
  heightPercent: number;
}

function finitePositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * 把服务端 caret 坐标换算成叠加层百分比定位。
 * @param caret     服务端返回的视口坐标；null / 字段异常 → 返回 null。
 * @param viewport  页面声明的远端视口；缺失时用固定常量兜底。
 */
export function remoteCaretPlacement(
  caret: BrowserCaretSnapshot | null | undefined,
  viewport: { width: number; height: number } = REMOTE_VIEWPORT,
): RemoteCaretPlacement | null {
  if (!caret) return null;
  const { x, y, height } = caret;
  if (!finitePositive(x) && x !== 0) return null;
  if (typeof y !== "number" || !Number.isFinite(y) || y < 0) return null;
  if (!finitePositive(height)) return null;
  const width = finitePositive(viewport.width) ? viewport.width : REMOTE_VIEWPORT.width;
  const viewportHeight = finitePositive(viewport.height) ? viewport.height : REMOTE_VIEWPORT.height;
  const tolerance = VIEWPORT_EDGE_TOLERANCE_PX;
  if (x < -tolerance || x > width + tolerance) return null;
  if (y < -tolerance || y + height > viewportHeight + tolerance) return null;
  return {
    leftPercent: (Math.max(0, x) / width) * 100,
    topPercent: (Math.max(0, y) / viewportHeight) * 100,
    heightPercent: (height / viewportHeight) * 100,
  };
}
