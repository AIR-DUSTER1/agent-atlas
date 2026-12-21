/**
 * viewport.test.ts — 移动端可见视口高度同步契约
 * ============================================================
 * 线上事故（2026-12-21）：手机浏览器底部工具栏展开时，100vh 是「大视口」高度，
 * #app 比可见区高出一截，body overflow:hidden 把输入区（模型/思考等级 chip
 * 与输入框）整个盖在浏览器工具栏下面。修复是运行时把 visible viewport 写进
 * --app-height（见 core/viewport.ts），这里锁住纯函数判定与样式/入口接线。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { resolveAppHeight } from "../../src/client/core/viewport.js";

const CLIENT = join(fileURLToPath(new URL("../../src/client/", import.meta.url)));

test("可见高度优先取 visualViewport.height，缺省回退 innerHeight", () => {
  assert.equal(resolveAppHeight({ visualHeight: 716.4, innerHeight: 850 }), 716);
  assert.equal(resolveAppHeight({ innerHeight: 850 }), 850);
  assert.equal(resolveAppHeight({ visualHeight: 0, innerHeight: 850 }), 850, "visualViewport 为 0 时回退 innerHeight");
  assert.equal(resolveAppHeight({ visualHeight: Number.NaN, innerHeight: 640.6 }), 641);
});

test("捏合缩放中不更新高度，避免整页来回跳", () => {
  assert.equal(resolveAppHeight({ visualHeight: 400, innerHeight: 850, scale: 2 }), null);
  assert.equal(resolveAppHeight({ visualHeight: 820, innerHeight: 850, scale: 0.8 }), null);
  // 浮点误差范围内的 scale=1 仍正常更新
  assert.equal(resolveAppHeight({ visualHeight: 716, innerHeight: 850, scale: 1.001 }), 716);
});

test("非正数与非有限值不写入，避免整页塌陷", () => {
  assert.equal(resolveAppHeight({}), null);
  assert.equal(resolveAppHeight({ visualHeight: -5, innerHeight: -1 }), null);
  assert.equal(resolveAppHeight({ visualHeight: Number.POSITIVE_INFINITY }), null);
});

test("样式与入口接线：#app 高度跟随 --app-height，输入区菜单受可见高度约束", async () => {
  const [reset, composer, main] = await Promise.all([
    readFile(join(CLIENT, "styles", "base", "reset.css"), "utf8"),
    readFile(join(CLIENT, "styles", "shared", "composer.css"), "utf8"),
    readFile(join(CLIENT, "main.ts"), "utf8"),
  ]);
  assert.match(reset, /:root\s*\{\s*--app-height:\s*100vh;\s*\}/, "reset.css 需定义 --app-height 默认值");
  assert.match(reset, /#app\s*\{[^}]*height:\s*var\(--app-height,\s*100vh\)/s, "#app 高度必须跟随可见视口变量");
  assert.match(composer, /\.cm-menu\s*\{[^}]*max-height:\s*min\(56vh,\s*calc\(var\(--app-height,\s*100vh\)\s*\*\s*0\.6\)\)/s);
  assert.match(composer, /#cm-thinking-menu\s*\{[^}]*max-height:[^;]*var\(--app-height,\s*100vh\)/s);
  assert.match(composer, /\.composer-menu\s*\{[^}]*max-height:[^;]*var\(--app-height,\s*100vh\)/s);
  assert.match(main, /async function init\(\): Promise<void> \{\s*\n\s*document\.documentElement\.dataset\.appReady = "loading";\s*\n[\s\S]{0,200}installViewportHeightSync\(\);/, "init 必须在首屏布局前安装可见视口同步");
});
