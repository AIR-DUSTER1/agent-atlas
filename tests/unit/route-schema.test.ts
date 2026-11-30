/**
 * route-schema.test.ts — 路由请求 schema 终态守门（框架迁移 M2 收尾）
 * ============================================================
 * 守：
 * 1. app.ts 不再有空的 passthrough 分发（jsonRaw 退役），全部带体路由走
 *    jsonBody(schema) —— 官方 zValidator 包在 readBody 之后，2MB 上限与排水语义不丢；
 * 2. 每个读请求体的路由文件都显式声明并导出 schema（形状层声明，语义契约仍在服务层）；
 * 3. 门控 schema 的错误消息与路由自身 400 契约逐字一致（改文案必须同步改 schema）；
 * 4. external.ts 不再在 handler 内二次 readBody（jsonBody 消费流后再挂监听永不触发，
 *    POST /api/external-agents 会挂死——真实事故）。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const app = await readFile(new URL("../../src/server/app.ts", import.meta.url), "utf8");

test("app.ts 不再有 jsonRaw 空分发，全部带体路由经 jsonBody(schema)", async () => {
  assert.doesNotMatch(app, /jsonRaw/, "jsonRaw（空 passthrough）必须退役");
  assert.match(app, /jsonBody\(/);
  // 校验机制：官方 zValidator + readBody 2MB 防线（validation.ts）
  const validation = await readFile(new URL("../../src/server/validation.ts", import.meta.url), "utf8");
  assert.match(validation, /import \{ zValidator \} from "@hono\/zod-validator"/);
  assert.match(validation, /zValidator\("json", schema/);
  assert.match(validation, /readBody\(req, options\.maxBytes\)/, "体积上限经 readBody 保住（413/排水语义）");
  // 文件上传的 12MB 白名单走 maxBytes 选项
  assert.match(app, /jsonBody\(uploadBodySchema, \{ maxBytes: 12_000_000 \}\)/);
});

test("每个读请求体的路由文件都显式导出请求 schema", async () => {
  const declared: Record<string, RegExp> = {
    "config.ts": /export const (providerBodySchema|modelBodySchema)/,
    "commands.ts": /export const commandBodySchema/,
    "skills.ts": /export const skillBodySchema/,
    "mcp.ts": /export const mcpServerBodySchema/,
    "memory.ts": /export const memoryConfigBodySchema/,
    "memories.ts": /export const memoriesImportBodySchema/,
    "rag.ts": /export const ragConfigBodySchema/,
    "routing.ts": /export const routingBodySchema/,
    "tracing.ts": /export const tracingBodySchema/,
    "plugins.ts": /export const pluginEnabledBodySchema/,
    "subagents.ts": /export const subagentBodySchema/,
    "backup.ts": /export const restoreBodySchema/,
    "estate.ts": /export const beikeKeyBodySchema/,
    "job.ts": /export const jobConfigBodySchema/,
    "projects.ts": /export const addProjectBodySchema/,
    "files.ts": /export const uploadBodySchema/,
    "sessions.ts": /export const permissionBodySchema/,
    "browser-use.ts": /export const browserNavigateBodySchema/,
    "chat.ts": /export const chatBodySchema/,
    "external.ts": /export const externalAgentBodySchema/,
    "users.ts": /export const createUserBodySchema/,
  };
  for (const [file, re] of Object.entries(declared)) {
    const source = await readFile(new URL(`../../src/server/routes/${file}`, import.meta.url), "utf8");
    assert.match(source, re, `${file} 必须导出请求 schema`);
  }
  // app.ts 逐域引用这些 schema（显式清单，防漏挂）
  for (const name of [
    "providerBodySchema", "modelBodySchema", "reasoningBodySchema", "activateBodySchema",
    "gatewayModelsBodySchema", "tracingBodySchema", "commandBodySchema", "skillBodySchema",
    "skillImportBodySchema", "mcpServerBodySchema", "mcpToggleBodySchema", "memoryConfigBodySchema",
    "memoryReindexBodySchema", "memoriesImportBodySchema", "createSessionBodySchema",
    "permissionBodySchema", "sessionOpBodySchema", "pluginEnabledBodySchema", "routingBodySchema",
    "routingTestBodySchema", "subagentBodySchema", "restoreBodySchema", "addProjectBodySchema",
    "activeProjectBodySchema", "fsListBodySchema", "fsSearchBodySchema", "fsReadBodySchema",
    "fsOpenRemoteBodySchema", "uploadBodySchema", "ragClearBodySchema", "ragConfigBodySchema",
    "ragTestBodySchema", "ragIngestBodySchema", "ragSearchBodySchema", "beikeKeyBodySchema",
    "beikeOpBodySchema", "jobConfigBodySchema", "jobPlatformBodySchema", "jobNavigateBodySchema", "jobOperateBodySchema",
    "browserCloseBodySchema", "browserNavigateBodySchema", "browserEnsureBodySchema", "browserOperateBodySchema", "chatBodySchema", "resumeBodySchema",
    "externalAgentBodySchema", "externalAgentUpdateBodySchema",
  ]) {
    assert.match(app, new RegExp(`jsonBody\\(${name.replace(/\$/g, "\\$")}`), `app.ts 必须挂 ${name}`);
  }
});

test("门控 schema 的错误消息与路由自身 400 契约逐字一致", async () => {
  // 这些消息同时出现在 schema 与路由/测试中；改任何一侧必须同步另一侧
  const pairs: Array<[string, string, string]> = [
    ["backup.ts", "缺少备份名（name）", "restore 的 name 缺失提示"],
    ["estate.ts", "apiKey 不能为空：登录贝壳获取页面显示的完整凭证后粘贴", "贝壳 Key 缺失提示"],
    ["files.ts", "参数不完整（name / content）", "上传参数缺失提示"],
    ["job.ts", "请输入要访问的网址", "job 手动导航提示"],
    ["browser-use.ts", "请输入要访问的网址", "Browser Use 导航提示"],
    ["sessions.ts", "mode 必须是 ", "权限模式枚举提示（集成测试断言前缀）"],
    ["subagents.ts", "enabled 必须是布尔值", "子代理开关类型提示（路由与服务层同文案）"],
  ];
  for (const [file, message, label] of pairs) {
    const source = await readFile(new URL(`../../src/server/routes/${file}`, import.meta.url), "utf8");
    assert.ok(source.includes(message), `${file} 的 schema 必须声明 ${label}原文`);
  }
});

test("external.ts 不再二次 readBody（jsonBody 消费流后再挂监听会挂死）", async () => {
  const source = await readFile(new URL("../../src/server/routes/external.ts", import.meta.url), "utf8");
  assert.match(source, /parsedJsonOf</);
  assert.doesNotMatch(source, /await readBody\(req\)/, "handler 不得再碰已消费的请求流");
  assert.doesNotMatch(source, /import \{[^}]*readBody/, "readBody 导入必须移除");
});
