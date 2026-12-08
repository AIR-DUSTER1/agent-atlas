/**
 * main-ui.test.ts — 主界面结构回归
 * ============================================================
 * 守：空会话有明确起步动作、顶栏有项目/会话面包屑、侧栏有日期分组、
 * 消息流有回到底部与未读提示；这些是“空白会话/不知道下一步”问题的回归门。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { readClientFiles, readClientSource } from "../helpers/client-source.js";
import { readClientIndexHtml } from "../helpers/client-html.js";

test("空会话提供三个快捷起步且不会自动发送", async () => {
  const html = await readClientIndexHtml();
  const main = await readClientFiles(["main.ts"]);
  assert.match(html, /id="empty-session"/);
  assert.equal((html.match(/data-empty-prompt=/g) ?? []).length, 3);
  assert.match(main, /\[data-empty-prompt\]/);
  assert.match(main, /inputEl\.value = button\.dataset\.emptyPrompt/);
  assert.doesNotMatch(main, /data-empty-prompt[\s\S]{0,500}send\(\)/);
});

test("顶栏面包屑与空状态切换已接线", async () => {
  // M4 4.5：会话头 / 欢迎页文案迁入 Vue（stores/topbar.ts 派生 + 组件渲染）
  const html = await readClientIndexHtml();
  const source = await readClientFiles(["views/navigation.ts", "stores/topbar.ts", "views/topbar-vue.vue"]);
  assert.match(html, /id="topbar-head-mount"/);
  assert.match(source, /id="breadcrumb-project"/);
  assert.match(source, /data-icon="ChevronRight"/);
  assert.match(source, /breadcrumb = state\.projects\.find\(\(project\) => project\.id === session\.projectId\)\?\.name \?\? "未归属项目"/);
  assert.match(source, /classList\.toggle\("hidden", transcript\(session\.id\)\.length > 0\)/);
});

test("新建会话会刷新上下文容量条，不残留上一会话用量", async () => {
  const navigation = await readClientFiles(["views/navigation.ts"]);
  const turn = await readClientFiles(["stream/turn.ts"]);
  assert.match(navigation, /renderPermChip\(session\);\s*\/\/[^\n]*容量条/);
  assert.match(navigation, /updateContextBar\(\);/);
  assert.match(turn, /showChatState\(created\)/);
  assert.doesNotMatch(turn, /showChatState\(state\.sessions\[0\]\)/);
});

test("执行流程窗体位于上下文条和输入控制上方", async () => {
  const html = await readClientIndexHtml();
  // M4 4.6：workflow-panel 与 context-bar 由 Vue 组件渲染（骨架只剩挂载点），
  // 顺序断言改为「挂载点顺序」（组件内元素仍按 workflow → context 排列）。
  const workflow = html.indexOf('id="workflow-plan-mount"');
  const context = html.indexOf('id="context-meter-mount"');
  const composer = html.indexOf('id="composer-bar"');
  const input = html.indexOf('id="input-box"');
  assert.ok(workflow >= 0 && context >= 0 && composer >= 0 && input >= 0);
  assert.ok(workflow < context && context < composer && composer < input);
});

test("侧栏按项目与今天/昨天/更早分组，并显示相对时间", async () => {
  // M4 4.5：日期分组与时间文案在 modules/session-tree.ts，渲染在 .vue
  const shared = await readClientFiles(["modules/session-tree.ts"]);
  const vue = await readClientFiles(["views/session-tree-vue.vue"]);
  assert.match(shared, /export function sessionDayGroup/);
  assert.match(vue, /class="session-time-head"/);
  assert.match(shared, /昨天 \$\{time\}/);
  assert.match(shared, /天前/);
});

test("多个会话可并行生成，切换会话不再被全局流状态拦截", async () => {
  const turn = await readClientFiles(["stream/turn.ts"]);
  const navigation = await readClientFiles(["views/navigation.ts"]);
  const vue = await readClientFiles(["views/session-tree-vue.vue"]);
  const store = await readClientFiles(["stores/sessions.ts"]);
  const events = await readClientFiles(["stream/events.ts"]);

  assert.match(turn, /state\.streams\[sid\]/);
  assert.match(turn, /syncComposerState\(sid\)/);
  // 停止必须同时通知服务端：断连只 detach 不取消，只 abort 本地流会让后台继续跑。
  assert.match(turn, /const local = state\.streams\[sid\]/);
  assert.match(turn, /local\.ctrl\.abort\(\)/);
  assert.match(turn, /\/api\/sessions\/\$\{sid\}\/stop/);
  assert.match(navigation, /export function selectSession\(sid: string\): void \{\s*closeComposerMenu\(\);/);
  assert.doesNotMatch(navigation, /当前正在生成回复，请先停止或等待完成/);
  // 侧栏「生成中」= 本地流 或 服务端 running（刷新后只剩后者）。
  assert.match(store, /Boolean\(state\.streams\[session\.id\]\) \|\| Boolean\(session\.running\)/);
  assert.match(vue, /class="s-running"/);
  assert.match(events, /const visible = sid === state\.currentId/);
});

test("后台跑完自动重放消息区：running 翻转触发 reloadSessionTranscript", async () => {
  // 真实事故：job_collect 采完 3-5 分钟，本浏览器的消息区还冻结在断开那一刻 ——
  // 工具条停在「运行中」、审批卡停在旧状态。轮询发现 running true→false 必须强制重放。
  const sessions = await readClientFiles(["views/sessions.ts"]);
  const navigation = await readClientFiles(["views/navigation.ts"]);
  assert.match(sessions, /prev && !next && !state\.streams\[session\.id\] && !state\.approvalResuming\[session\.id\]/);
  assert.match(sessions, /reloadSessionTranscript\(session\.id\)/);
  // 强制重放必须清本地缓存，否则 hydrateFromServer 走 hadLocal 分支不重建 DOM
  assert.match(navigation, /export async function reloadSessionTranscript/);
  assert.match(navigation, /transcript\(sid\)\.length = 0/);
  assert.match(navigation, /delete state\.usage\[sid\]/);
});

test("执行流程面板：回合结束后不再显示「执行中」假进度", async () => {
  // 真实事故：模型创建流程后从未调用 updates（planProgress 只在失败时收口），
  // 面板永远停在 01 运行中。store 必须结合会话运行态降级为「已结束 · 未完成」。
  const store = await readClientFiles(["stores/chat/workflow-plan.ts"]);
  const vue = await readClientFiles(["views/chat/workflow-plan-vue.vue"]);
  assert.match(store, /已结束 · 未完成/);
  assert.match(store, /displayStatus\(\): "running" \| "completed" \| "failed" \| "ended"/);
  assert.match(store, /notifyRunStateChange/);
  assert.match(vue, /status-\$\{store\.displayStatus\}/);
  assert.match(vue, /store\.displayStatus === "running"/, "回合结束后进行中步骤不再有活动态高亮");
  // 运行态变化要有触发点进 store（core state 非响应式，不触发 getter 就永远不重算）
  const turn = await readClientFiles(["stream/turn.ts"]);
  assert.match(turn, /notifyRunStateChange\(\)/);
});

test("求职采集实时画面：dock 支持 job 源且不抢占 Browser Use 会话", async () => {
  const dock = await readClientFiles(["views/browser/browser-use.ts"]);
  const events = await readClientFiles(["stream/events.ts"]);
  assert.match(dock, /export function notifyJobLiveProgress/);
  assert.match(dock, /if \(dockSessionId\) return;/, "已在看 Browser Use 时 job 源不得抢占");
  assert.match(dock, /refreshJobView/);
  assert.match(dock, /\/api\/job\/browser\/view/);
  assert.match(dock, /\/api\/job\/browser\/screenshot/);
  assert.match(dock, /jobIdlePolls >= 2/, "连续无活动才收起，防止阶段空窗闪退");
  assert.match(dock, /采集浏览器启动后（登录预检 → 逐平台采集）画面会在这里实时更新/);
  // 有帧之前必须保留空状态并说明在等什么：浏览器冷启动期间画布本来就是空的，
  // 若拿到 view 就隐藏空态，用户只会看到一块纯黑（真实反馈「画面打开但没有采集页面」）。
  assert.match(dock, /const hasFrame = view\.frameId > 0/);
  assert.match(dock, /emptyVisible: !hasFrame/);
  assert.match(dock, /正在启动采集浏览器/);
  // 防闪烁双闸：服务端只在内容变化时推进 frameId；前端只在 frameId 变化时换
  // img src（时间戳当 v 会让 img 每次轮询重载，画面必然一直闪 —— 真实事故）。
  assert.match(dock, /view\.frameId !== lastJobFrameId/);
  // frameId=0 时服务端还没有任何帧，连 src 都不能设（v=0 必然 404，实测）
  assert.match(dock, /frameChanged && hasFrame \? \{ screenshotSrc/);
  assert.match(dock, /lastJobFrameId = -1;/, "重开面板强制拉一帧新画面");
  // 换图时旧画面必须保持可见：新图先离屏预加载，成功后才原子替换，
  // 只有 src 清空才收起画面（否则每次换帧都有一帧空白 —— 真实闪烁/抽动根因）。
  // 右侧画面与设置页登录窗口共用同一个组合式函数，禁止各自手写一份（会漂移）。
  const dockVue = await readClientFiles(["views/browser/browser-dock-vue.vue"]);
  const preloaded = await readClientFiles(["modules/preloaded-image.ts"]);
  const jobPanel = await readClientFiles(["views/job/job-panel-vue.vue"]);
  assert.match(dockVue, /usePreloadedImage\(screenshotSrc\)/);
  assert.match(preloaded, /watch\(src, async \(next\) => \{[\s\S]*if \(!next\) \{[\s\S]*displayedSrc\.value = "";[\s\S]*ready\.value = false;/);
  assert.match(preloaded, /if \(!loaded\) \{[\s\S]*if \(!displayedSrc\.value\) ready\.value = false;/);
  assert.match(preloaded, /displayedSrc\.value = next;\s*ready\.value = true;/);
  assert.match(preloaded, /\}, \{ immediate: true \}\);/, "挂载时已有地址也必须预加载，否则首帧永远不出现");
  // 登录窗口抽动根因：<img :src> 直接绑 frameId 地址，换 src 先清空再加载
  assert.match(jobPanel, /usePreloadedImage\(loginShotTarget\)/);
  assert.doesNotMatch(jobPanel, /:src="loginShotTarget"/);
  assert.doesNotMatch(dockVue, /store\.apply\(window\.__agentatlasBrowserDock \?\? null\);\s*screenReady\.value = false/);
  // chat 流收到 job_progress 必须驱动画面打开
  assert.match(events, /case "job_progress":[\s\S]*notifyJobLiveProgress/);
  // 设置页登录也走同一画面（无头容器里扫码全靠它）
  const jobStore = await readClientFiles(["stores/job/job.ts"]);
  assert.match(jobStore, /notifyJobLiveProgress/);
});

test("地址栏可手动导航：点击编辑 + 双源端点 + 服务端 SSRF 防线", async () => {
  // 用户在右侧画面输入网址 → 导航被看的浏览器。服务端浏览器替用户访问内网
  // 地址是真实的 SSRF 读取向量（截图会回传给用户），URL 必须过统一防线。
  const dockVue = await readClientFiles(["views/browser/browser-dock-vue.vue"]);
  assert.match(dockVue, /browser-dock-url-input/);
  assert.match(dockVue, /__agentatlasBrowserDockCommands\?\.navigate\?\./, "Vue 只发命令意图，不发请求");
  // 默认态必须保留只读 span 文本契约（e2e 断言 #browser-dock-url 的 toHaveText）
  assert.match(dockVue, /id="browser-dock-url"\s+class="browser-dock-url browser-dock-url-editable"/);

  const dock = await readClientFiles(["views/browser/browser-use.ts"]);
  assert.match(dock, /\/api\/job\/browser\/navigate/);
  assert.match(dock, /\/api\/browser\/sessions\/\$\{encodeURIComponent\(dockSessionId\)\}\/navigate/);

  const jobBrowser = await readFile(new URL("../../src/server/job-browser.ts", import.meta.url), "utf8");
  assert.match(jobBrowser, /export async function navigateJobLivePage/);
  assert.match(jobBrowser, /assertAllowedHttpUrl\(rawUrl, false\)/, "job 导航 URL 必须过 SSRF 防线");
  assert.match(jobBrowser, /await goto\(page, url, 1_500\)/, "手动导航共享采集的风控节奏");

  const browserUseRoute = await readFile(new URL("../../src/server/routes/browser-use.ts", import.meta.url), "utf8");
  assert.match(browserUseRoute, /handleBrowserNavigate/);
  assert.match(browserUseRoute, /assertUserBrowserControl\(rawSessionId\)/, "手动导航必须先取得用户控制权");
  assert.match(browserUseRoute, /await openBrowser\(rawSessionId, url, false, "user"\)/, "复用 browser_open 同路径，并明确以用户身份导航");
});
test("消息流有回到底部按钮与未读累计", async () => {
  const source = await readClientSource();
  assert.match(source, /function distanceFromBottom/);
  assert.match(source, /NEAR_BOTTOM_PX = 120/);
  assert.match(source, /markNewMessage\(\)/);
  assert.match(source, /条新消息/);
  assert.match(source, /prefers-reduced-motion: reduce/);
});

test("知识库开关：RAG 插件启用才显示 chip，关闭时随轮门控 retrieve_docs", async () => {
  const html = await readClientIndexHtml();
  const chip = await readClientFiles(["views/chat/knowledge-chip.ts"]);
  const chipVue = await readClientFiles(["views/chat/composer-chip-vue.vue"]);
  const turn = await readClientFiles(["stream/turn.ts"]);
  // chip 本体是组件库 Button（与其它 chip 统一度量）；静态帧只留隐藏的挂载容器
  assert.match(html, /id="knowledge-chip-mount" class="hidden"/);
  assert.match(chipVue, /:id="chipId" class="cm-chip"/);
  assert.match(chip, /mountKnowledgeChip/);
  assert.match(chip, /arrow: false/, "知识库是开关不是菜单，无下拉箭头");
  assert.match(chip, /data\?\.enabled\?\.rag === true/, "RAG 插件未启用时 chip 不得出现");
  assert.match(chip, /state\.knowledgeEnabled = !state\.knowledgeEnabled/);
  assert.match(chip, /saveLocal\(\)/, "开关是持久偏好");
  // 关闭时必须显式传 false：服务端对缺省字段视为开启（兼容外部评测调用方）
  assert.match(turn, /\(state\.knowledgeEnabled \? \{\} : \{ useKnowledge: false \}\)/);
  // 服务端链路：body → configurable.use_knowledge → 工具门控
  const chat = await readFile(new URL("../../src/server/routes/chat.ts", import.meta.url), "utf8");
  assert.match(chat, /const useKnowledge = body\.useKnowledge !== false/);
  assert.match(chat, /useKnowledge,/);
  const stream = await readFile(new URL("../../src/server/stream.ts", import.meta.url), "utf8");
  assert.match(stream, /options\.useKnowledge === false \? \{ use_knowledge: false \} : \{\}/);
  const toolsRag = await readFile(new URL("../../src/tools-rag.ts", import.meta.url), "utf8");
  assert.match(toolsRag, /config\?\.configurable\?\.use_knowledge === false/);
  assert.match(toolsRag, /不要调用本工具重试/, "回执必须劝阻模型重试");
});

test("composer chip 度量统一：四枚 chip 全部组件库 Button 并压平为紧凑度量", async () => {
  // 真实事故：权限 chip 是 antdv Button（34px 高 / 13px 字 / 自带内阴影），原生 chip
  // 是 29px / 11.5px——同一行相邻高度字号都不同。现已全部统一为组件库 Button，
  // 并压平为 29px / 11.5px / 999px 圆角 / 无阴影（浏览器实测逐项一致）。
  const html = await readClientIndexHtml();
  const app = await readClientFiles(["main.ts", "views/chat/composer-chips.ts", "views/chat/composer-chip-vue.vue"]);
  const css = await readFile(new URL("../../src/client/styles/shared/composer.css", import.meta.url), "utf8");
  // 静态帧不得再有原生 chip 按钮（全部走挂载点）
  assert.doesNotMatch(html, /<button id="cm-(model|thinking|knowledge)"/);
  assert.match(html, /id="cm-model-mount"/);
  assert.match(html, /id="cm-thinking-mount"/);
  assert.match(html, /id="knowledge-chip-mount"/);
  // 挂载必须在 click 绑定之前同步完成（on() 找不到元素会静默跳过）
  assert.match(app, /mountComposerMenuChips/);
  assert.ok(
    app.indexOf("mountComposerMenuChips") < app.indexOf('on("cm-model"'),
    "composer chip 挂载必须先于 main.ts 的 click 绑定",
  );
  // 统一度量规则
  assert.match(css, /#composer-bar \.cm-chip\.ant-btn \{/);
  assert.match(css, /height: auto;/);
  assert.match(css, /font-size: 11\.5px;/);
  assert.match(css, /box-shadow: none;/);
});

test("没有项目时首屏和新建对话直接进入 Agent 选择页", async () => {
  const main = await readClientFiles(["main.ts"]);
  // M4 4.5：欢迎态文案由 stores/topbar.ts 派生，welcome-head-vue.vue 渲染
  const navigation = await readClientFiles(["views/navigation.ts", "stores/topbar.ts", "views/welcome-head-vue.vue"]);
  assert.match(main, /state\.projects\.length === 0/);
  assert.match(main, /showWelcomeState\("agent-picker"\)/);
  assert.match(navigation, /WelcomeMode = "default" \| "agent-picker"/);
  assert.match(navigation, /选择一个 Agent 开始新会话/);
  assert.match(navigation, /请选择 Agent 开始新会话/);
  // 选 Agent 的页面还没有会话，输入框发不出去：整个输入区隐藏，进入会话后再恢复
  assert.match(navigation, /\$\("composer"\)\?\.classList\.add\("hidden"\)/);
  assert.match(navigation, /\$\("composer"\)\?\.classList\.remove\("hidden"\)/);
  assert.match(navigation, /id="welcome-title"/);
  assert.match(navigation, /id="welcome-cards-label"/);
});

test("右侧画面会话键：GET/POST 会话都带 threadId，前端按 threadId 比对", async () => {
  // 真实事故：browser_open 成功、工具卡写「右侧已打开」，但画面始终不出现。
  // 根因：state.currentId 是会话 uuid，而 Browser Use 的会话键是 threadId（web-xxx）；
  // 老前端拿 uuid 直接比 threadId，永远不相等 → hideDockShell。
  const sessions = await readFile(new URL("../../src/server/routes/sessions.ts", import.meta.url), "utf8");
  // GET 列表与 POST 创建都必须回 threadId（前端 state.sessions 两条来源都要能比对上）
  const threadIdHits = (sessions.match(/threadId: s\.threadId|threadId: session\.threadId/g) ?? []).length;
  assert.ok(threadIdHits >= 2, "GET 列表与 POST 创建都要返回 threadId");
  const dock = await readClientFiles(["views/browser/browser-use.ts"]);
  // 两把键（会话 uuid / threadId）任一匹配即同一会话：只认 threadId 会让 mock 与
  // 旧数据下的右侧画面永远收起；只认 uuid 则真实链路永远不相等。
  assert.match(dock, /function sameSession\(/);
  assert.match(dock, /browserDockByChat/);
  assert.match(dock, /sameSession\(state\.currentId, owner\)/);
  assert.match(dock, /normalizeChatSessionId/);
  // 守卫要先判类型：String(undefined) === "undefined" 能通过 id 正则
  assert.match(dock, /typeof sessionId !== "string" \|\| !\/\^\[A-Za-z0-9_-\]\{1,128\}\$\//);
  const types = await readClientFiles(["modules/types-api.ts"]);
  assert.match(types, /threadId\?: string/);
});
