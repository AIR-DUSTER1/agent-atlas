/**
 * remote-cursor.ts — 远端页面 cursor 的前端安全映射
 * ============================================================
 * 服务端已经做一次白名单归一化；前端再做一次，防止旧服务端或代理返回未知值。
 * 这里只返回标准 CSS cursor 名称，由操作系统渲染真实 Windows 光标。
 */
const SAFE_CURSORS = new Set([
  "default", "pointer", "text", "vertical-text", "crosshair", "move", "not-allowed",
  "wait", "progress", "help", "grab", "grabbing", "zoom-in", "zoom-out",
  "n-resize", "e-resize", "s-resize", "w-resize", "ne-resize", "nw-resize", "se-resize", "sw-resize",
  "col-resize", "row-resize", "all-scroll", "cell", "context-menu", "alias", "copy",
] as const);

export function safeBrowserCursor(raw: unknown): string {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "auto") return "default";
  return SAFE_CURSORS.has(value as never) ? value : "default";
}
