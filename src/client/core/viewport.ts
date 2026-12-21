/**
 * ============================================================
 * core/viewport.ts — 可见视口高度同步（--app-height）
 * ============================================================
 * 职责：实时把浏览器「当前真正可见」的高度（visualViewport.height，缺省
 * innerHeight）写到 html 的 --app-height，供 CSS 约束 #app 与依赖视口高度
 * 的浮层。
 *
 * 为什么不能只用 100vh：移动端浏览器的 100vh 是「大视口」（浏览器底部工具栏
 * 隐藏时的高度）。工具栏一展开，100vh 就比可见区高出一截，而 body 是
 * overflow: hidden，#app 底部的输入区（模型 / 思考等级 chip + 输入框）直接
 * 被浏览器工具栏盖住，手机 Web 端看不到也点不到。软键盘弹出同理——布局视口
 * 不变，只有 visualViewport 变矮。100dvh 能跟着工具栏走，但不跟随软键盘，
 * 旧浏览器也不认，所以运行时同步一份 px 值兜底。
 *
 * 设计立场：
 *  - 纯函数 resolveAppHeight 与安装器分离，单测不依赖真实窗口；
 *  - 捏合缩放（scale ≠ 1）时 visualViewport 变的是放大后的可见区，不是可用
 *    布局高度：忽略本次更新，保持原高度，避免缩放时整页来回跳；
 *  - 监听不节流：这里只写一个 CSS 变量，重排成本远低于 rAF 防抖引入的手感延迟。
 */

/** 捏合缩放判定容差：浏览器浮点 scale 在未缩放时也可能略偏离 1 */
const PINCH_SCALE_TOLERANCE = 0.01;

/** 同步到 CSS 的自定义属性名（reset.css / composer.css 消费） */
const APP_HEIGHT_VAR = "--app-height";

export interface ViewportMetrics {
  visualHeight?: number;
  innerHeight?: number;
  scale?: number;
}

/**
 * 计算应写入 --app-height 的像素高度；返回 null 表示本次不应更新。
 * 规则：捏合缩放中忽略；优先 visualViewport.height，缺省回退 innerHeight；
 * 非正数 / 非有限值不写（避免把 0 写进去导致整页塌陷）。
 */
export function resolveAppHeight(metrics: ViewportMetrics): number | null {
  const { visualHeight, innerHeight, scale } = metrics;
  if (typeof scale === "number" && Number.isFinite(scale) && Math.abs(scale - 1) > PINCH_SCALE_TOLERANCE) {
    return null;
  }
  const height = typeof visualHeight === "number" && Number.isFinite(visualHeight) && visualHeight > 0
    ? visualHeight
    : innerHeight;
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return null;
  return Math.round(height);
}

/**
 * 安装可见视口高度同步：立即写一次，并监听窗口尺寸、横竖屏切换与
 * visualViewport 变化（工具栏显隐、软键盘弹出/收起都会触发后者）。
 * 返回卸载函数（测试用）。
 */
export function installViewportHeightSync(): () => void {
  const root = document.documentElement;
  const apply = (): void => {
    const viewport = window.visualViewport;
    const height = resolveAppHeight({
      visualHeight: viewport?.height,
      innerHeight: window.innerHeight,
      scale: viewport?.scale,
    });
    if (height !== null) root.style.setProperty(APP_HEIGHT_VAR, `${height}px`);
  };
  apply();
  window.addEventListener("resize", apply, { passive: true });
  window.addEventListener("orientationchange", apply, { passive: true });
  window.visualViewport?.addEventListener("resize", apply, { passive: true });
  return () => {
    window.removeEventListener("resize", apply);
    window.removeEventListener("orientationchange", apply);
    window.visualViewport?.removeEventListener("resize", apply);
  };
}
