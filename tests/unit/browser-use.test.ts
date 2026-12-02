/**
 * browser-use.test.ts — Browser Use 安全边界与接线回归
 * ============================================================
 * 不启动真实 Chrome：本文件守 URL 防线、会话 id、插件 fail-closed、工具审批与
 * 右侧画面接线。真实浏览器闭环由本地 smoke 验证，避免 CI 强依赖 GUI/Chrome。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, test } from "node:test";
import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { MemorySaver } from "@langchain/langgraph";
import { browserOpenTool, browserTools } from "../../src/tools-browser.js";
import {
  normalizeBrowserSessionId, userActOnBrowser, ensureBrowserSession, setBrowserControl,
  waitForAgentBrowserControl,
} from "../../src/server/browser-use.js";
import { browserControlBodySchema, browserOperateBodySchema } from "../../src/server/routes/browser-use.js";
import { assertBrowserKey } from "../../src/server/browser-input.js";
import { operateJobLivePage } from "../../src/server/job-browser.js";
import { browserDisplayName, browserLaunchArgs, findBrowserExecutable, resetBrowserRuntimeForTests } from "../../src/server/browser-runtime.js";
import { assertAllowedHttpUrl, assertAllowedWebSocketUrl, isPrivateHost } from "../../src/url-guard.js";
import { generalProfileWithPlugins } from "../../src/agent/general.js";
import { resetPluginStateForTests, setPluginEnabledState } from "../../src/plugin-state.js";
import { buildDelegationCatalog } from "../../src/delegation-catalog.js";
import { createWorkflowGraph, type WorkflowChatModel } from "../../src/agent/workflow.js";
import { readClientIndexHtml } from "../helpers/client-html.js";
import { browserControlSkipFromTool, browserControlSkipNotice } from "../../src/client/modules/browser-control-guidance.js";

beforeEach(() => {
  resetPluginStateForTests();
  resetBrowserRuntimeForTests();
});
afterEach(() => {
  resetPluginStateForTests();
  resetBrowserRuntimeForTests();
});

test("浏览器运行时仅在显式容器模式关闭沙箱并禁用 GPU", () => {
  const previous = process.env.BROWSER_USE_CONTAINER;
  try {
    delete process.env.BROWSER_USE_CONTAINER;
    const hostArgs = browserLaunchArgs(["--disable-blink-features=AutomationControlled"]);
    assert.ok(hostArgs.includes("--disable-dev-shm-usage"));
    assert.ok(hostArgs.includes("--disable-blink-features=AutomationControlled"));
    assert.ok(!hostArgs.includes("--no-sandbox"));
    assert.ok(!hostArgs.includes("--disable-gpu"));
    process.env.BROWSER_USE_CONTAINER = "1";
    const containerArgs = browserLaunchArgs();
    assert.ok(containerArgs.includes("--no-sandbox"));
    assert.ok(containerArgs.includes("--disable-gpu"));
  } finally {
    if (previous === undefined) delete process.env.BROWSER_USE_CONTAINER;
    else process.env.BROWSER_USE_CONTAINER = previous;
  }
});

test("浏览器路径环境变量优先且 headless shell 名称可识别", () => {
  const previous = process.env.BROWSER_USE_EXECUTABLE_PATH;
  try {
    process.env.BROWSER_USE_EXECUTABLE_PATH = process.execPath;
    resetBrowserRuntimeForTests();
    assert.equal(findBrowserExecutable(), process.execPath);
    assert.equal(browserDisplayName("/opt/playwright/chrome-headless-shell"), "Chrome Headless Shell");
  } finally {
    if (previous === undefined) delete process.env.BROWSER_USE_EXECUTABLE_PATH;
    else process.env.BROWSER_USE_EXECUTABLE_PATH = previous;
    resetBrowserRuntimeForTests();
  }
});

test("Browser Use 会话 id 严格限制字符集与长度", () => {
  assert.equal(normalizeBrowserSessionId("session_01-ab"), "session_01-ab");
  assert.throws(() => normalizeBrowserSessionId("../../etc/passwd"), /非法/);
  assert.throws(() => normalizeBrowserSessionId("a".repeat(129)), /非法/);
  assert.throws(() => normalizeBrowserSessionId(""), /非法/);
});

test("Browser Use 与 browser_fetch 共用 SSRF 防线", () => {
  assert.equal(isPrivateHost("127.0.0.1"), true);
  assert.equal(isPrivateHost("192.168.1.2"), true);
  assert.equal(isPrivateHost("intranet"), true);
  assert.equal(isPrivateHost("example.com"), false);
  assert.equal(assertAllowedHttpUrl("https://example.com/docs", false).hostname, "example.com");
  assert.throws(() => assertAllowedHttpUrl("http://127.0.0.1:3000", false), /内网/);
  assert.equal(assertAllowedHttpUrl("http://127.0.0.1:3000", true).port, "3000");
  assert.throws(() => assertAllowedHttpUrl("file:///etc/passwd", true), /协议/);
  assert.equal(assertAllowedWebSocketUrl("wss://example.com/socket", false).hostname, "example.com");
  assert.throws(() => assertAllowedWebSocketUrl("ws://example.com/socket", false), /wss/);
  assert.throws(() => assertAllowedWebSocketUrl("wss://127.0.0.1/socket", false), /内网/);
  assert.equal(assertAllowedWebSocketUrl("ws://127.0.0.1/socket", true).hostname, "127.0.0.1");
});

test("Browser Use 插件停用时工具 fail-closed，启用后只审批 browser_act", async () => {
  assert.equal(browserTools.length, 5);
  const disabled = JSON.parse(String(await browserOpenTool.invoke(
    { url: "https://example.com" },
    { configurable: { thread_id: "session-a" } },
  ))) as { error?: string };
  assert.match(disabled.error ?? "", /插件已停用/);

  setPluginEnabledState({ browser: true });
  const profile = generalProfileWithPlugins();
  assert.ok(profile.tools.some((item) => item.name === "browser_open"));
  assert.ok("browser_act" in profile.approvalDescriptions);
  assert.ok("browser_open" in profile.approvalDescriptions, "browser_open 必须登记审批");
  assert.ok("browser_fetch" in profile.approvalDescriptions, "browser_fetch 必须登记审批");
  for (const name of ["browser_snapshot", "browser_navigate", "browser_scroll"]) {
    assert.equal(name in profile.approvalDescriptions, false);
  }
});

test("Browser Use 没有 thread_id 时不会误用全局会话", async () => {
  setPluginEnabledState({ browser: true });
  const result = JSON.parse(String(await browserOpenTool.invoke({ url: "https://example.com" }))) as { error?: string };
  assert.match(result.error ?? "", /会话上下文/);
});

test("Browser Use 不进入子代理工具目录，交互始终留在主会话", () => {
  const catalog = buildDelegationCatalog({
    parentTools: browserTools,
    parentApprovals: {},
    includeEstateTools: false,
  });
  assert.deepEqual(catalog.map((entry) => entry.tool.name), []);
});

test("browser_act 在人工审批前不会触碰浏览器", async () => {
  setPluginEnabledState({ browser: true });
  const analysis = JSON.stringify({ understood: true, brief: "点击页面", question: "", options: [] });
  const review = JSON.stringify({ passes: true, reason: "完成", feedback: "" });
  const agent: WorkflowChatModel = {
    invoke: async () => new AIMessage({
      content: "",
      tool_calls: [{ name: "browser_act", args: { action: "click", ref: "e1" }, id: "browser-approval" }],
    }),
  };
  const fixed = (content: string): WorkflowChatModel => ({ invoke: async () => new AIMessage(content) });
  const graph = createWorkflowGraph(generalProfileWithPlugins(), {
    agent,
    analyst: fixed(analysis),
    reviewer: fixed(review),
  }, { checkpointer: new MemorySaver() });
  const result = await graph.invoke(
    { messages: [new HumanMessage("点击页面按钮")] },
    { configurable: { thread_id: "browser-approval-test", permission_mode: "approve" } },
  ) as unknown as { __interrupt__?: Array<{ value?: { toolName?: string } }> };
  assert.equal(result.__interrupt__?.[0]?.value?.toolName, "browser_act");
});

test("右侧 Browser Use 面板、样式与工具卡增强已接线", async () => {
  const html = await readClientIndexHtml();
  const main = await readFile("src/client/main.ts", "utf8");
  const view = await readFile("src/client/views/browser/browser-use.ts", "utf8");
  const events = await readFile("src/client/stream/events.ts", "utf8");
  // M4 4.4：面板 body 迁入 Vue 组件，静态帧只留 #browser-dock-mount
  const dockVue = await readFile("src/client/views/browser/browser-dock-vue.vue", "utf8");
  const serverIndex = await readFile("src/server/app.ts", "utf8");
  assert.match(html, /id="browser-dock-mount"/);
  // styles 已按页面分到子目录（styles/browser/browser-use.css）
  assert.match(html, /href="\/styles\/browser\/browser-use\.css"/);
  assert.match(dockVue, /id="browser-dock"/);
  assert.match(dockVue, /id="browser-dock-screen"/);
  assert.match(dockVue, /id="browser-dock-close"[^>]*aria-label="关闭 Browser Use 浏览器"/);
  assert.match(dockVue, /id="browser-dock-state"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(main, /renderBrowserInToolCard/);
  // 右上角浏览器侧边栏：打开后未开浏览器时显示「打开浏览器」选择，而不是在左上角放按钮。
  assert.match(html, /id="browser-sidebar-btn"[^>]*aria-label="打开浏览器侧边栏"/);
  assert.doesNotMatch(html, /manual-browser-btn/);
  assert.match(view, /toggleBrowserSidebar/);
  assert.match(view, /showBrowserChooser/);
  assert.match(view, /emptyAction/);
  assert.match(dockVue, /id="browser-dock-open"/);
  // 手动打开走 ensure：已存在的会话只刷新画面，不重复导航；也避免先探测 404。
  assert.match(view, /\/ensure/);
  assert.match(serverIndex, /jsonBody\(browserEnsureBodySchema\)/);
  assert.match(main, /bindBrowserDock\(\)/);
  // 会话隔离比对必须同时认两把键：state.currentId 是会话 uuid，工具返回的 sessionId
  // 通常是 threadId（web-xxx），但 mock/旧数据可能给会话 id —— 只认一把会让画面永远收起。
  assert.match(view, /function sameSession\(/);
  assert.match(view, /sameSession\(state\.currentId, owner\)/);
  // 每个聊天会话单独保存 Browser Use threadId；后台事件只记录绑定，不抢当前画面。
  assert.match(view, /browserDockByChat/);
  assert.match(view, /ownerSessionId/);
  assert.match(dockVue, /snapshot\.value\?\.ownerSessionId/);
  assert.match(events, /notifyJobLiveProgress\(sid \|\| state\.currentId\)/);
  assert.match(serverIndex, /\/api\/browser\/status/);
  assert.match(serverIndex, /guardBrowserSession/);
});

test("内置浏览器不挂死：启动有超时 + 缺参给中文提示", async () => {
  // 真实事故形态：chromium.launch 不传 timeout 时挂起，getBrowser 的 launching
  // 单例 promise 永不结束 → 后续所有 Browser Use 调用都等同一个死 promise。
  // 与求职采集同一套双保险：playwright 自带 timeout + 外层 Promise.race。
  const source = await readFile(new URL("../../src/server/browser-use.ts", import.meta.url), "utf8");
  assert.match(source, /BROWSER_LAUNCH_TIMEOUT_MS = 45_000/);
  assert.match(source, /timeout: BROWSER_LAUNCH_TIMEOUT_MS/);
  assert.match(source, /Promise\.race\(/);
  assert.match(source, /浏览器启动超时/);
  // 工具参数来自模型：input 缺失必须是中文可行动提示，不能是 TypeError
  assert.match(source, /input: \{[^}]*\} = \{\}/, "actOnBrowser 的 input 必须有默认值");
  assert.match(source, /操作参数缺失/);
});

test("用户手动操作 schema：只收已知动作，坐标/文本类型严格", () => {
  assert.equal(browserOperateBodySchema.safeParse({ action: "click", x: 10, y: 20 }).success, true);
  assert.equal(browserOperateBodySchema.safeParse({ action: "type", text: "13800000000" }).success, true);
  assert.equal(browserOperateBodySchema.safeParse({ action: "press", key: "Enter" }).success, true);
  assert.equal(browserOperateBodySchema.safeParse({ action: "scroll", deltaY: 400 }).success, true);
  assert.equal(browserOperateBodySchema.safeParse({ action: "clear" }).success, true);
  assert.equal(browserOperateBodySchema.safeParse({ action: "drag", x: 1, y: 2 }).success, false);
  assert.equal(browserOperateBodySchema.safeParse({ action: "click", x: "10", y: 20 }).success, false);
});

test("浏览器控制权 schema：只允许 agent/user，等待器对不存在的会话直接放行", async () => {
  assert.equal(browserControlBodySchema.safeParse({ mode: "agent" }).success, true);
  assert.equal(browserControlBodySchema.safeParse({ mode: "user" }).success, true);
  assert.equal(browserControlBodySchema.safeParse({ mode: "manual" }).success, false);
  assert.throws(() => setBrowserControl("missing-session", "user"), /尚未打开/);
  const readiness = await waitForAgentBrowserControl("missing-session");
  assert.deepEqual(readiness, { allowed: true, waited: 0, maxWaits: 3 });
});

test("控制权跳过：工具结果可转成含原因和当前结果的用户摘要", () => {
  const raw = JSON.stringify({
    ok: false,
    action: "snapshot",
    browserSkipped: true,
    skipReason: "用户正在操作浏览器，AI 已等待 3 次仍未获得控制权",
    browserControl: { mode: "user", waited: 3, maxWaits: 3 },
    currentPage: { title: "登录页", url: "https://example.com/login" },
  });
  const skip = browserControlSkipFromTool("browser_snapshot", raw);
  assert.ok(skip);
  assert.equal(skip.waited, 3);
  const notice = browserControlSkipNotice(skip, []);
  assert.match(notice, /浏览器任务已跳过/);
  assert.match(notice, /等待 3 次/);
  assert.match(notice, /当前结果/);
  assert.match(notice, /切换为「AI 操作」/);
});

test("用户手动操作未打开会话时给中文提示，不启动浏览器", async () => {
  await assert.rejects(
    () => userActOnBrowser("missing-session", { action: "clear" }),
    /Browser Use 尚未打开|请先调用 browser_open/,
  );
});

test("手动打开浏览器的 ensure：无会话时要求合法 URL，不误建空页面", async () => {
  await assert.rejects(
    () => ensureBrowserSession("missing-session", ""),
    /URL 格式不合法/,
  );
});

test("右侧画面支持用户手动操作：点击/输入/按键/滚动接线", async () => {
  const dockVue = await readFile("src/client/views/browser/browser-dock-vue.vue", "utf8");
  const view = await readFile("src/client/views/browser/browser-use.ts", "utf8");
  const app = await readFile("src/server/app.ts", "utf8");
  const css = await readFile("src/client/styles/browser/browser-use.css", "utf8");
  // 画面点击按坐标换算后提交；滚轮用 prevent 避免带动聊天区
  assert.match(dockVue, /@click="onScreenClick"/);
  assert.match(dockVue, /@wheel\.prevent="onScreenWheel"/);
  assert.match(dockVue, /id="browser-dock-type"/);
  assert.match(dockVue, /id="browser-dock-type-send"/);
  assert.match(dockVue, /id="browser-dock-key-enter"/);
  assert.match(dockVue, /id="browser-dock-clear"/);
  // 命令面：输入内容只经 operate 上报，不在客户端留日志
  assert.match(view, /operate: operateDock/);
  assert.match(view, /\/operate/);
  assert.match(app, /jsonBody\(browserOperateBodySchema\)/);
  assert.match(app, /jsonBody\(browserControlBodySchema\)/);
  assert.match(dockVue, /browser-dock-control-switch/);
  assert.match(view, /setControl: setDockControl/);
  assert.match(view, /controlMode/);
  assert.match(css, /browser-dock-control/);
  assert.match(dockVue, /useLiveBrowserPointer/);
  assert.match(dockVue, /useLiveBrowserKeyboard/);
  assert.match(dockVue, /id="browser-dock-ime"/);
  assert.match(view, /interact: interactDock/);
  assert.match(view, /action: "interaction"/);
  assert.match(app, /browserOperateBodySchema/);
});

test("按键白名单：支持修饰键组合与常用键，拒绝未知键名", () => {
  assert.equal(assertBrowserKey("Enter"), "Enter");
  assert.equal(assertBrowserKey("Tab"), "Tab");
  assert.equal(assertBrowserKey("Control+L"), "Control+L");
  assert.throws(() => assertBrowserKey("BadKey"), /key 格式非法/);
  assert.throws(() => assertBrowserKey(""), /key 格式非法/);
});

test("Docker 登录：求职登录窗口内嵌实时画面与手动操作接线", async () => {
  // 真实故障：容器无显示服务器，登录浏览器是无头的；右侧 dock 又被求职弹窗
  // （z-index 140）盖住，用户点击登录后看不到任何窗口，也无法填短信验证码。
  const [panel, browser, routes, app] = await Promise.all([
    readFile("src/client/views/job/job-panel-vue.vue", "utf8"),
    readFile("src/server/job-browser.ts", "utf8"),
    readFile("src/server/routes/job.ts", "utf8"),
    readFile("src/server/app.ts", "utf8"),
  ]);
  assert.match(panel, /id="job-login-live"/);
  assert.match(panel, /\/api\/job\/browser\/screenshot/);
  assert.match(panel, /class="job-login-type"/);
  assert.match(panel, /\/api\/job\/browser\/operate/);
  assert.match(panel, /useLiveBrowserInput/);
  assert.match(browser, /operateJobLivePage/);
  assert.match(browser, /JOB_BROWSER_VIEWPORT/);
  assert.match(routes, /handleJobBrowserOperate/);
  assert.match(routes, /jobOperateBodySchema/);
  assert.match(app, /jsonBody\(jobOperateBodySchema\)/);
  // 本地有可见浏览器窗口时不显示内嵌面板（只在无头 / Docker 模式出现）：
  // 设置页登录窗口、右侧 job 画面、登录动作的即时唤起三处必须同源门控。
  assert.match(panel, /store\.job\?\.embeddedView === true/);
  assert.match(panel, /v-if="loginLiveVisible"/);
  const [dock, jobStore] = await Promise.all([
    readFile("src/client/views/browser/browser-use.ts", "utf8"),
    readFile("src/client/stores/job/job.ts", "utf8"),
  ]);
  assert.match(dock, /!data\.view\.embedded/);
  assert.match(jobStore, /if \(this\.job\?\.embeddedView\)/);
  // 没有 live 页面时给中文提示，而不是 TypeError
  await assert.rejects(() => operateJobLivePage({ action: "clear" }), /没有正在进行的登录或采集/);
});
