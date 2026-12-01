/**
 * ============================================================
 * browser-smoke.ts — 生产镜像内置浏览器验收
 * ============================================================
 * 使用与运行时完全相同的可执行文件和启动参数，验证多 BrowserContext 隔离、
 * 持久化上下文、真实渲染与截图。只访问内存页面，不读取用户数据或外网。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { browserLaunchArgs, findBrowserExecutable } from "../src/server/browser-runtime.js";
import {
  BrowserInteractionExecutor, readBrowserCursor, readBrowserFocusState,
} from "../src/server/browser-interaction.js";
import type { BrowserInteractionBatch } from "../src/server/browser-input.js";

async function main(): Promise<void> {
  const executablePath = findBrowserExecutable();
  if (!executablePath) {
    throw new Error("未找到浏览器：请检查 BROWSER_USE_EXECUTABLE_PATH 或镜像浏览器层");
  }
  const launchOptions = {
    executablePath,
    headless: true,
    args: browserLaunchArgs(),
  } as const;
  const browser = await chromium.launch(launchOptions);
  let profileDir = "";
  try {
    const contextA = await browser.newContext({ viewport: { width: 960, height: 540 } });
    const contextB = await browser.newContext({ viewport: { width: 960, height: 540 } });
    await contextA.addCookies([{ name: "smoke", value: "a", url: "https://agentatlas.invalid/" }]);
    const isolatedCookies = await contextB.cookies("https://agentatlas.invalid/");
    if (isolatedCookies.length !== 0) throw new Error("BrowserContext Cookie 未隔离");

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    await pageA.setContent(
      "<!doctype html><html><head><title>agentatlas-browser-smoke</title>" +
      "<style>body{font-family:sans-serif}input{position:absolute;left:20px;top:80px;width:300px;height:40px;font-size:20px}" +
      "a{position:absolute;left:20px;top:140px}#selectable{position:absolute;left:20px;top:190px;font-size:24px}" +
      ".tall{height:1600px}</style></head><body><h1 id=\"result\">浏览器可用</h1>" +
      "<input id=\"text\" aria-label=\"冒烟输入框\"><a id=\"link\" href=\"#\">链接</a>" +
      "<p id=\"selectable\">可拖拽选择的文本内容</p><div class=\"tall\"></div></body></html>",
    );
    await pageB.setContent(
      "<!doctype html><title>context-b</title><p id=\"result\">B</p>" +
      "<input id=\"text\" aria-label=\"B 输入框\">",
    );
    const title = await pageA.title();
    const text = await pageA.locator("#result").textContent();
    const executor = new BrowserInteractionExecutor();
    const batch = (sequence: number, events: BrowserInteractionBatch["events"], capture: "none" | "settled" = "none"): BrowserInteractionBatch => ({
      action: "interaction", sequence, capture, events,
    });
    await executor.execute(pageA, batch(1, [
      { type: "pointer", event: "move", x: 60, y: 100, buttons: 0, pointerId: 1 },
      { type: "pointer", event: "down", x: 60, y: 100, button: "left", buttons: 1, pointerId: 1 },
      { type: "pointer", event: "up", x: 60, y: 100, button: "left", buttons: 0, pointerId: 1 },
    ]));
    const inputCursor = await readBrowserCursor(pageA, 60, 100);
    const linkCursor = await readBrowserCursor(pageA, 30, 145);
    await executor.execute(pageA, batch(2, [
      { type: "text", text: "浏览器 smoke", source: "composition" },
    ], "settled"));
    const inputValue = await pageA.locator("#text").inputValue();
    await pageB.locator("#text").fill("B-context");
    const pageBValue = await pageB.locator("#text").inputValue();
    if (pageBValue !== "B-context" || await pageA.locator("#text").inputValue() !== "浏览器 smoke") {
      throw new Error("A/B BrowserContext 输入状态发生串扰");
    }
    const focus = await readBrowserFocusState(pageA);
    const inputBox = await pageA.locator("#text").boundingBox();
    // caret 坐标是前端叠加输入竖线的唯一依据：已输入「浏览器 smoke」后竖线必须落在
    // 输入框内、位于文字之后；单行 input 的文本由浏览器在内容盒内垂直居中，竖线
    // 纵向也必须居中（±2px），否则圆角搜索框 / 高输入框上会贴到上边框。
    // 必须在滚动前校验：输入框滚出视口后 caret 会按契约返回 null。
    const caret = focus?.caret;
    const caretCentered = Boolean(
      caret
      && inputBox
      // 单行 input 的真实总高包含 border/padding（content-box 时 ≠ CSS height:40），
      // 所以用渲染矩形中心做基准，不要硬编码 80+20。
      && Math.abs((caret.y + caret.height / 2) - (inputBox.y + inputBox.height / 2)) <= 2,
    );
    const caretInInput = Boolean(
      caret
      && inputBox
      && caret.x > inputBox.x + 8
      && caret.x <= inputBox.x + inputBox.width - 2
      && caret.y >= inputBox.y
      && caret.y + caret.height <= inputBox.y + inputBox.height
      && caret.height >= 12
      && caret.height <= inputBox.height
      && caretCentered,
    );
    const selectionBox = await pageA.locator("#selectable").boundingBox();
    if (!selectionBox) throw new Error("拖选验收元素不可见");
    const selectStartX = Math.round(selectionBox.x + 2);
    const selectEndX = Math.round(selectionBox.x + selectionBox.width - 10);
    const selectY = Math.round(selectionBox.y + selectionBox.height / 2);
    await executor.execute(pageA, batch(3, [
      { type: "pointer", event: "move", x: selectStartX, y: selectY, buttons: 0, pointerId: 2 },
      { type: "pointer", event: "down", x: selectStartX, y: selectY, button: "left", buttons: 1, pointerId: 2 },
    ]));
    const dragPoints = [0.25, 0.5, 0.75, 1].map((ratio) => Math.round(selectStartX + (selectEndX - selectStartX) * ratio));
    for (const [index, x] of dragPoints.entries()) {
      await pageA.waitForTimeout(30);
      await executor.execute(pageA, batch(4 + index, [
        { type: "pointer", event: "move", x, y: selectY, buttons: 1, pointerId: 2 },
      ]));
    }
    await executor.execute(pageA, batch(8, [
      { type: "pointer", event: "up", x: selectEndX, y: selectY, button: "left", buttons: 0, pointerId: 2 },
    ]));
    await pageA.waitForTimeout(150);
    const selection = await pageA.evaluate(() => window.getSelection()?.toString() ?? "");
    await executor.execute(pageA, batch(9, [
      { type: "wheel", x: 400, y: 300, deltaX: 0, deltaY: 600 },
    ], "settled"));
    await pageA.waitForTimeout(300);
    const scrollY = await pageA.evaluate(() => window.scrollY || document.documentElement.scrollTop);
    const screenshot = await pageA.screenshot({ type: "png" });
    if (
      title !== "agentatlas-browser-smoke"
      || text !== "浏览器可用"
      || inputCursor !== "text"
      || linkCursor !== "pointer"
      || inputValue !== "浏览器 smoke"
      || focus?.labelHint !== "冒烟输入框"
      || !caretInInput
      || !selection
      || scrollY <= 0
      || screenshot.length < 1_000
    ) {
      throw new Error(
        "浏览器交互结果异常：" + JSON.stringify({
          title, text, inputCursor, linkCursor, inputValue, focus, inputBox, caretInInput, caretCentered, selection, scrollY, png: screenshot.length,
        }),
      );
    }
    await contextA.close();
    await contextB.close();

    profileDir = await mkdtemp(join(tmpdir(), "agentatlas-browser-profile-"));
    const persistent = await chromium.launchPersistentContext(profileDir, {
      ...launchOptions,
      locale: "zh-CN",
      viewport: { width: 960, height: 540 },
    });
    try {
      const page = persistent.pages()[0] ?? await persistent.newPage();
      await page.setContent("<!doctype html><title>persistent-smoke</title><p id=\"result\">持久化上下文</p>");
      const persistentText = await page.locator("#result").textContent();
      const persistentScreenshot = await page.screenshot({ type: "png" });
      if (persistentText !== "持久化上下文" || persistentScreenshot.length < 1_000) {
        throw new Error(`持久化浏览器上下文异常：text=${persistentText} png=${persistentScreenshot.length}B`);
      }
    } finally {
      await persistent.close().catch(() => {});
    }

    console.log(JSON.stringify({
      ok: true,
      executablePath,
      browserVersion: browser.version(),
      browserContexts: 2,
      persistentContext: true,
      screenshotBytes: screenshot.length,
    }));
  } finally {
    await browser.close().catch(() => {});
    if (profileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(`浏览器 smoke 失败：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
