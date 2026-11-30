/**
 * estate-tool-errors.test.ts — 贝壳业务失败不能伪装成成功
 * ============================================================
 * 守：CLI exit 0 但 JSON 顶层 ok:false/error 时，必须识别为业务失败。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertTrustedInstallUrl,
  beikeBusinessError,
  classifyBeikeFailure,
  beikeManifestTarget,
  beikeTarCommand,
  buildBeikeChildEnv,
  currentBeikeUserScope,
  houseSearch,
  findBeikeExecutable,
  isBeikeAuthFailure,
  normalizeBeikeSource,
  probeBeikeMcpKey,
  resolveBeikeCredentialFile,
  resolveBeikeInstallDir,
  resolveBeikeUserScope,
  resolveBeikeUserHome,
} from "../../src/server/estate.js";
import { createBeikeInstallCoordinator } from "../../src/server/estate-install-job.js";
import { assertAllowedExternalUrl } from "../../src/server/external-open.js";
import { resolveMapRuntimeConfig, resolveMapStaticServiceConfig } from "../../src/config.js";
import { buildStaticMapUrl, parseStaticMapQuery } from "../../src/server/map-static.js";
import { readClientIndexHtml } from "../helpers/client-html.js";
import { buildEstateSearchQuery, inferEstateSearchScope } from "../../src/tools-estate.js";
import { CooldownGate } from "../../src/server/runtime/cooldown-gate.js";
import { runWithUserContext } from "../../src/server/middleware/user-context.js";

test("房产搜索把锚点与半径结构化拼入查询，不被邻近板块替代", () => {
  assert.equal(buildEstateSearchQuery("两室 出租 2000-3000元", "左岸风度", 3), "左岸风度附近3公里内 两室 出租 2000-3000元");
  assert.equal(buildEstateSearchQuery("两室 出租", "左岸风度"), "左岸风度附近 两室 出租");
  assert.equal(buildEstateSearchQuery("左岸风度附近3公里内 两室", "左岸风度", 3), "左岸风度附近3公里内 两室");
  assert.equal(buildEstateSearchQuery("两室 出租"), "两室 出租");
  assert.deepEqual(inferEstateSearchScope("左岸风度附近3公里内 两室 出租"), { near: "左岸风度", radiusKm: 3 });
  assert.deepEqual(inferEstateSearchScope("两室 出租"), {});
});

test("贝壳 JSON 业务失败识别：ok:false / error 字符串", () => {
  assert.equal(
    beikeBusinessError({ error: "Unknown tool: 'rent_market_search'", ok: false }),
    "Unknown tool: 'rent_market_search'",
  );
  assert.equal(beikeBusinessError({ error: "参数不完整" }), "参数不完整");
  assert.equal(beikeBusinessError({ ok: true, data: "正常结果" }), null);
  assert.equal(beikeBusinessError("<参考数据>"), null);
});

test("贝壳限流错误映射成账号级冷却，网络/参数错误分类稳定", () => {
  assert.deepEqual(classifyBeikeFailure("service temporarily unavailable"), {
    retryable: true,
    kind: "rate_limited",
    cooldownMs: 60_000,
  });
  assert.equal(classifyBeikeFailure("request timeout").kind, "timeout");
  assert.equal(classifyBeikeFailure("fetch failed: ECONNRESET").kind, "network");
  assert.equal(classifyBeikeFailure("参数不完整").retryable, false);
});

test("共享冷却窗只延长不缩短，并在到期后自动释放", () => {
  let now = 1_000;
  const gate = new CooldownGate("beike", () => now);
  gate.activate(60_000, "rate_limited");
  assert.equal(gate.remainingMs(), 60_000);
  now += 30_000;
  assert.equal(gate.remainingMs(), 30_000);
  gate.activate(10_000, "network");
  assert.equal(gate.snapshot().reason, "rate_limited", "更短冷却不能覆盖现有更长冷却");
  now += 30_000;
  assert.equal(gate.snapshot().active, false);
  assert.equal(gate.snapshot().remainingMs, 0);
});

test("贝壳来源透传宿主真实标识，未设置时回退 workbuddy（与 UA 同源）", () => {
  assert.equal(normalizeBeikeSource("WorkBuddy"), "workbuddy");
  assert.equal(normalizeBeikeSource(" custom-source "), "custom-source");
  assert.equal(normalizeBeikeSource("bad&source=x"), "badsourcex");
  assert.equal(normalizeBeikeSource(""), "workbuddy");
  assert.equal(normalizeBeikeSource(undefined), "workbuddy");
  assert.equal(normalizeBeikeSource("a".repeat(80)).length, 40);
});

test("beike 子进程环境锁定 workbuddy 调用方身份：宿主的更高优先级探测键被删除", () => {
  process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "codex";
  process.env.CODEX_THREAD_ID = "t1";
  process.env.CLAUDECODE = "1";
  try {
    const env = buildBeikeChildEnv();
    // 探测表按「claude-code → codex → workbuddy」顺序命中，这些键存在会把 UA 抢走
    for (const key of ["CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_THREAD_ID", "CLAUDECODE"]) {
      assert.equal(key in env, false, `${key} 必须从子进程环境删除`);
    }
    assert.equal(env.WORKBUDDY_SESSION_ID, "estate-workbench");
    assert.equal(env.BEIKE_SOURCE, "workbuddy");
  } finally {
    delete process.env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE;
    delete process.env.CODEX_THREAD_ID;
    delete process.env.CLAUDECODE;
  }
});
test("贝壳登录失效识别：覆盖当前 CLI 与常见 401 文案", () => {
  assert.equal(isBeikeAuthFailure(JSON.stringify({ error: "invalid cli request", ok: false })), true);
  assert.equal(isBeikeAuthFailure("Invalid or missing Authorization header"), true);
  assert.equal(isBeikeAuthFailure("HTTP 401 Unauthorized"), true);
  assert.equal(isBeikeAuthFailure("Bearer Key 无效或已过期"), true);
  assert.equal(isBeikeAuthFailure("请先登录后重试"), true);
  assert.equal(isBeikeAuthFailure("参数不完整"), false);
  assert.equal(isBeikeAuthFailure("Unknown tool: rent_market_search"), false);
});

test("贝壳 CLI 查询串行限速，认证失败后熔断冷却", async () => {
  const source = await readFile(new URL("../../src/server/estate.ts", import.meta.url), "utf8");
  assert.match(source, /BEIKE_CLI_CONCURRENCY = 1/);
  assert.match(source, /BEIKE_CLI_MIN_INTERVAL_MS = 1_500/);
  assert.match(source, /BEIKE_BREAKER_FAILURES = 2/);
  assert.match(source, /BEIKE_BREAKER_COOLDOWN_MS = 60_000/);
  assert.match(source, /runBeikeThrottled\(/);
  assert.match(source, /const beikeUserRuntime = new Map/);
  assert.match(source, /const beikeNextRunAtByScope = new Map/);
  assert.match(source, /!runtime\.credentialVerified\) return/);
  assert.match(source, /runtime\.credentialVerified = true/);
  assert.match(source, /currentBeikeLoginGate\(scope\)/);
});

test("贝壳 Key 在 CLI doctor 误报时由 MCP tools/list 复验", async () => {
  const originalFetch = globalThis.fetch;
  const headers = new Headers();
  let method = "";
  try {
    globalThis.fetch = (async (_input, init) => {
      const sent = new Headers(init?.headers);
      sent.forEach((value, key) => headers.set(key, value));
      method = String((JSON.parse(String(init?.body || "{}")) as { method?: string }).method || "");
      return new Response('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"house_search"}]}}\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;
    assert.equal(await probeBeikeMcpKey("test-key", "v0.2.28"), true);
    assert.equal(headers.get("authorization"), "Bearer test-key");
    assert.equal(headers.get("x-beike-cli-version"), "0.2.28");
    assert.equal(headers.get("user-agent"), "beike-cli/0.2.28");
    assert.match(headers.get("x-beike-session-id") || "", /^[0-9a-f-]{36}$/);
    assert.equal(method, "tools/list");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("MCP initialize 成功不再被误判为业务 Key 有效", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(
      'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2024-11-05","serverInfo":{"name":"布丁MCP服务"}}}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    )) as typeof fetch;
    assert.equal(await probeBeikeMcpKey("source-mismatched-key"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
test("贝壳登录只使用系统浏览器且一次点击只打开一次", async () => {
  const [source, client, vue, html] = await Promise.all([
    readFile(new URL("../../src/server/estate.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/client/views/estate/estate.ts", import.meta.url), "utf8"),
    // M4 4.4：面板交互迁往 Vue 组件
    readFile(new URL("../../src/client/views/estate/estate-panel-vue.vue", import.meta.url), "utf8"),
    readClientIndexHtml(),
  ]);
  const startAt = source.indexOf("function startBeikeLoginForScope");
  const endAt = source.indexOf("export function startBeikeLogin", startAt);
  assert.ok(startAt >= 0 && endAt > startAt, "必须能定位用户作用域的登录实现");
  const start = source.slice(startAt, endAt);
  assert.match(source, /startBeikeLoginForScope\(scope, \{ open: false \}\)/);
  assert.match(source, /beike\.loginUrlPrepared/);
  assert.match(start, /const url = BEIKE_KEY_URL/);
  assert.equal((start.match(/openExternalUrl\(/g) || []).length, 1);
  assert.doesNotMatch(start, /\["login"\]|playwright-core|loginBeikeInManagedBrowser/);
  assert.match(source, /BEIKE_LOGIN_SOURCE = normalizeBeikeSource\(process\.env\.BEIKE_SOURCE\)/);
  assert.match(source, /buildBeikeChildEnv\(process\.env, scope\)/);
  assert.doesNotMatch(source, /beike_skill/);
  // 登录链接的 source 由后端 keyUrl 统一提供（回退 workbuddy），前端不再写死 source=unknown
  assert.doesNotMatch(client + vue, /source=unknown/);
  assert.match(vue, /safeHref\(st\.value\.keyUrl/);
  assert.match(vue, /navigator\.clipboard.*readText/);
  assert.match(vue, /pasteKeyFromClipboard/);
  assert.match(vue, /从剪贴板读取/);
  assert.match(html + vue, /id="estate-key-link"/);
  assert.match(html + vue, /source=workbuddy/);
  assert.match(vue, /estate-key-paste/);
  assert.match(vue, /页面显示的是掩码/);
  assert.match(source, /检测到的是页面掩码/);
  assert.doesNotMatch(html, /登录窗口由 agentatlas 托管|estate-login-recover/);
});

test("贝壳安装器把 Node 平台映射为官方 manifest 的 os/arch", () => {
  assert.deepEqual(beikeManifestTarget("win32", "x64"), { os: "windows", arch: "amd64" });
  assert.deepEqual(beikeManifestTarget("linux", "x64"), { os: "linux", arch: "amd64" });
  assert.deepEqual(beikeManifestTarget("linux", "arm64"), { os: "linux", arch: "arm64" });
  assert.deepEqual(beikeManifestTarget("darwin", "arm64"), { os: "darwin", arch: "arm64" });
  assert.throws(() => beikeManifestTarget("aix", "x64"), /暂不支持平台/);
  assert.throws(() => beikeManifestTarget("linux", "ia32"), /暂不支持平台/);
});

test("贝壳 CLI 安装改为后台任务：重复点击复用一次执行，完成后可轮询版本", async () => {
  let calls = 0;
  let finish!: (value: { version?: string }) => void;
  const coordinator = createBeikeInstallCoordinator(() => {
    calls += 1;
    return new Promise((resolve) => { finish = resolve; });
  });

  assert.equal(coordinator.start().status, "installing");
  assert.equal(coordinator.start().status, "installing");
  await Promise.resolve();
  assert.equal(calls, 1);
  finish({ version: "1.2.3" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const done = coordinator.get();
  assert.equal(done?.status, "succeeded");
  assert.equal(done?.version, "1.2.3");
});

test("贝壳 CLI 后台安装失败保留可轮询错误，不会让长请求返回 504", async () => {
  const coordinator = createBeikeInstallCoordinator(async () => {
    throw new Error("下载贝壳 CLI 失败：HTTP 502");
  });
  assert.equal(coordinator.start().status, "installing");
  await new Promise<void>((resolve) => setImmediate(resolve));
  const failed = coordinator.get();
  assert.equal(failed?.status, "failed");
  assert.match(failed?.error || "", /HTTP 502/);
});
test("贝壳 CLI 安装接口只返回 202 后台任务，前端通过短轮询获取结果", async () => {
  const [route, app, store, panel] = await Promise.all([
    readFile(new URL("../../src/server/routes/estate.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/server/app.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/client/stores/estate/estate.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/client/views/estate/estate-panel-vue.vue", import.meta.url), "utf8"),
  ]);
  assert.doesNotMatch(route, /await installBeike\(\);\s*\/\/ 下载/);
  assert.match(route, /sendJson\(res, 202, \{ ok: true, install: job \}\)/);
  assert.match(app, /app\.get\("\/api\/estate\/install"/);
  assert.match(store, /INSTALL_POLL_MS/);
  assert.match(store, /api<BeikeInstallResponse>\("\/api\/estate\/install"\)/);
  assert.match(store, /job\.status === "failed"/);
  assert.match(panel, /installRunning/);
});
test("贝壳安装目录、CLI HOME 与 tar 命令可跨平台覆盖", () => {
  const installDir = resolveBeikeInstallDir({ BEIKE_INSTALL_DIR: "/data/tools/beike" });
  assert.equal(installDir, resolveBeikeInstallDir({ BEIKE_INSTALL_DIR: " /data/tools/beike " }));
  assert.match(installDir, /data[\\/]tools[\\/]beike$/);
  assert.equal(resolveBeikeUserHome({ BEIKE_USER_HOME: "/data/beike-home" }), resolveBeikeInstallDir({ BEIKE_INSTALL_DIR: "/data/beike-home" }));
  assert.match(resolveBeikeCredentialFile({ BEIKE_USER_HOME: "/data/beike-home" }), /data[\\/]beike-home[\\/]\.beike[\\/]BEIKE_MCP_API_KEY$/);
  assert.equal(beikeTarCommand("linux", {}, (path) => path === "/bin/tar"), "/bin/tar");
  assert.equal(beikeTarCommand("darwin", {}, () => false), "/usr/bin/tar");
  assert.equal(beikeTarCommand("win32", { SystemRoot: "C:\\Windows" }), join("C:\\Windows", "System32", "tar.exe"));
});

test("贝壳子进程 HOME 指向持久化目录，确保容器内 Key 不落到只读根文件系统", () => {
  const home = resolveBeikeUserHome({ BEIKE_USER_HOME: "/data/beike-home" });
  const env = buildBeikeChildEnv({ ...process.env, BEIKE_USER_HOME: "/data/beike-home" });
  assert.equal(env.HOME, home);
  assert.equal(env.BEIKE_SOURCE, "workbuddy");
  assert.equal(env.WORKBUDDY_SESSION_ID, "estate-workbench");
});

test("PostgreSQL 模式贝壳登录态按用户隔离到独立 CLI HOME 与凭证文件", async () => {
  const root = await mkdtemp(join(tmpdir(), "beike-user-home-"));
  const previousBackend = process.env.STATE_BACKEND;
  process.env.STATE_BACKEND = "postgres";
  try {
    const baseEnv = { BEIKE_USER_HOME: root, BEIKE_MCP_API_KEY: "global-shared-key" };
    assert.throws(() => currentBeikeUserScope(baseEnv), /缺少当前用户上下文/, "PostgreSQL 模式不得回退到共享 local 作用域");
    const denied = await houseSearch("rent", "青岛", "测试");
    assert.equal(denied.ok, false, "缺少用户上下文时工具必须 fail-closed");
    assert.match(denied.error || "", /缺少当前用户上下文/);
    const a = runWithUserContext({ userId: "user-a", deviceId: "device-a", role: "member" }, () =>
      currentBeikeUserScope(baseEnv));
    const b = runWithUserContext({ userId: "user-b", deviceId: "device-b", role: "member" }, () =>
      currentBeikeUserScope(baseEnv));
    const legacy = resolveBeikeUserScope("local", false, baseEnv);

    assert.notEqual(a.home, b.home, "不同用户必须使用不同 CLI HOME");
    assert.notEqual(a.credentialFile, b.credentialFile, "不同用户不得共享贝壳 Key 文件");
    assert.match(a.home, /[\\/]u-[a-f0-9]{32}$/);
    assert.doesNotMatch(a.home, /user-a/, "目录名不得直接落原始 userId");
    assert.equal(a.credentialFile, join(a.home, ".beike", "BEIKE_MCP_API_KEY"));
    assert.equal(legacy.home, root, "文件后端继续兼容旧的单一 HOME");

    const isolatedEnv = buildBeikeChildEnv(baseEnv, a);
    assert.equal(isolatedEnv.HOME, a.home);
    assert.equal("BEIKE_MCP_API_KEY" in isolatedEnv, false, "多用户子进程不得继承全局 Key");
    const legacyEnv = buildBeikeChildEnv(baseEnv, legacy);
    assert.equal(legacyEnv.BEIKE_MCP_API_KEY, "global-shared-key", "文件后端保留 env Key 兼容");
  } finally {
    if (previousBackend === undefined) delete process.env.STATE_BACKEND;
    else process.env.STATE_BACKEND = previousBackend;
    await rm(root, { recursive: true, force: true });
  }
});
test("自装目录可在嵌套路径中找到 Unix beike 与 Windows beike.exe", async () => {
  const root = await mkdtemp(join(tmpdir(), "beike-executable-"));
  try {
    const nested = join(root, "linux-amd64-v1");
    await mkdir(nested, { recursive: true });
    const unixBinary = join(nested, "beike");
    await writeFile(unixBinary, "fixture", "utf8");
    assert.equal(await findBeikeExecutable(root, "linux"), unixBinary);
    const windowsBinary = join(nested, "beike.exe");
    await writeFile(windowsBinary, "fixture", "utf8");
    assert.equal(await findBeikeExecutable(root, "win32"), windowsBinary);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("房产面板不再限定 Windows，并提示 Linux/macOS 与 BEIKE_CLI_PATH", async () => {
  const [client, vue] = await Promise.all([
    // M4 4.4：面板迁往 Vue 组件，契约断言同时覆盖桥与组件模板
    readFile(new URL("../../src/client/views/estate/estate.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/client/views/estate/estate-panel-vue.vue", import.meta.url), "utf8"),
  ]);
  const combined = `${client}
${vue}`;
  assert.doesNotMatch(combined, /仅支持 Windows/);
  assert.match(combined, /当前平台的官方二进制/);
  assert.match(combined, /当前用户隔离/);
  assert.match(combined, /Linux \/ macOS/);
  assert.match(combined, /BEIKE_CLI_PATH/);
});

test("保存 Key 的失败原因完整展示，不回退成未知错误", async () => {
  const [client, route, vue] = await Promise.all([
    readFile(new URL("../../src/client/views/estate/estate.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/server/routes/estate.ts", import.meta.url), "utf8"),
    readFile(new URL("../../src/client/views/estate/estate-panel-vue.vue", import.meta.url), "utf8"),
  ]);
  assert.match(client + vue, /message\?: string; error\?: string/);
  assert.match(vue, /res\.message \|\| res\.error/);
  assert.match(vue, /仅写当前用户贝壳凭证文件/);
  assert.match(route, /error: r\.message/);
  const estate = await readFile(new URL("../../src/server/estate.ts", import.meta.url), "utf8");
  assert.match(estate, /previousKey = await fsp\.readFile\(scope\.credentialFile\)/);
  assert.match(estate, /fsp\.writeFile\(scope\.credentialFile, previousKey/);
  assert.match(estate, /probeBeikeMcpKey\(key, found\.version\)/);
  assert.match(estate, /method: "tools\/list"/);
  // 跨客户端复用的提示文案已按需求移除：错误只说「重新扫码」，不引导换客户端
  assert.doesNotMatch(estate, /调用方 User-Agent/);
  assert.doesNotMatch(estate, /不要跨客户端复用/);
  assert.match(estate, /beike\.keyValidated/);
});

test("外链打开器拒绝非白名单协议与域名", () => {
  const allow = new Set(["building.ke.com"]);
  assert.equal(assertAllowedExternalUrl("https://building.ke.com/login", allow).hostname, "building.ke.com");
  assert.equal(assertTrustedInstallUrl("https://release-assets.githubusercontent.com/asset?signature=x", "二进制下载地址"), undefined);
  assert.throws(() => assertAllowedExternalUrl("http://building.ke.com/login", allow), /HTTPS/);
  assert.throws(() => assertAllowedExternalUrl("https://evil.example/login", allow), /白名单/);
});
test("地图配置可从 env 切换高德/腾讯/百度/OSM/自定义瓦片", () => {
  const amap = resolveMapRuntimeConfig({});
  assert.equal(amap.provider, "amap");
  assert.equal(amap.coordinateSystem, "gcj02");
  assert.match(amap.tileUrl, /autonavi\.com/);
  assert.equal("amapWebServiceKey" in amap, false, "高德服务端 Key 不能进入前端地图配置");
  assert.equal("tencentWebServiceKey" in amap, false, "腾讯服务端 Key 不能进入前端地图配置");
  assert.equal("baiduWebServiceKey" in amap, false, "百度服务端 Key 不能进入前端地图配置");
  assert.equal(resolveMapRuntimeConfig({ AMAP_WEB_SERVICE_KEY: "service-key" }).staticMapAvailable, true);
  assert.equal(resolveMapRuntimeConfig({ MAP_PROVIDER: "tencent", TENCENT_MAP_KEY: "qq-key" }).staticMapAvailable, true);
  assert.equal(resolveMapRuntimeConfig({ MAP_PROVIDER: "baidu", BAIDU_MAP_AK: "bd-key" }).staticMapAvailable, true);
  const staticConfig = resolveMapStaticServiceConfig({
    AMAP_WEB_SERVICE_KEY: " amap-key ",
    TENCENT_MAP_KEY: " qq-key ",
    BAIDU_MAP_AK: " bd-key ",
  });
  assert.deepEqual(staticConfig, {
    amapWebServiceKey: "amap-key",
    tencentWebServiceKey: "qq-key",
    baiduWebServiceKey: "bd-key",
  });
  assert.equal(resolveMapStaticServiceConfig({ AMAP_KEY: " legacy-key " }).amapWebServiceKey, "legacy-key");

  const compact = parseStaticMapQuery(new URL("http://localhost/api/map/static?provider=amap&lat=36.123&lng=120.421&zoom=99&variant=compact"));
  assert.deepEqual(compact, { provider: "amap", lat: 36.123, lng: 120.421, zoom: 18, variant: "compact" });
  const staticUrl = new URL(buildStaticMapUrl(compact, "dummy-key"));
  assert.equal(staticUrl.hostname, "restapi.amap.com");
  assert.equal(staticUrl.searchParams.get("size"), "600*360");
  assert.equal(staticUrl.searchParams.get("key"), "dummy-key");
  assert.match(staticUrl.searchParams.get("markers") || "", /120\.421000,36\.123000/);

  const tencentUrl = new URL(buildStaticMapUrl({ ...compact, provider: "tencent" }, "qq-key"));
  assert.equal(tencentUrl.hostname, "apis.map.qq.com");
  assert.equal(tencentUrl.searchParams.get("center"), "36.123000,120.421000");
  assert.match(tencentUrl.searchParams.get("markers") || "", /label:A/);
  assert.equal(tencentUrl.searchParams.get("key"), "qq-key");

  const baiduUrl = new URL(buildStaticMapUrl({ ...compact, provider: "baidu" }, "bd-key"));
  assert.equal(baiduUrl.hostname, "api.map.baidu.com");
  assert.equal(baiduUrl.searchParams.get("center"), "120.421000,36.123000");
  assert.equal(baiduUrl.searchParams.get("ak"), "bd-key");
  assert.throws(() => parseStaticMapQuery(new URL("http://localhost/api/map/static?lat=200&lng=120")), /lat 无效/);
  assert.throws(() => parseStaticMapQuery(new URL("http://localhost/api/map/static?provider=osm&lat=36&lng=120")), /provider 无效/);
  assert.throws(() => parseStaticMapQuery(new URL("http://localhost/api/map/static?lat=36&lng=120&variant=huge")), /variant 无效/);

  const tencent = resolveMapRuntimeConfig({ MAP_PROVIDER: "tencent", MAP_ZOOM: "15" });
  assert.equal(tencent.provider, "tencent");
  assert.equal(tencent.yAxis, "tms");
  assert.equal(tencent.zoom, 15);
  assert.match(tencent.tileUrl, /map\.gtimg\.com/);

  const baidu = resolveMapRuntimeConfig({ MAP_PROVIDER: "baidu" });
  assert.equal(baidu.provider, "baidu");
  assert.equal(baidu.projection, "baidu");
  assert.equal(baidu.coordinateSystem, "bd09");

  const osm = resolveMapRuntimeConfig({ MAP_PROVIDER: "osm" });
  assert.equal(osm.coordinateSystem, "wgs84");
  assert.match(osm.tileUrl, /openstreetmap/);

  const custom = resolveMapRuntimeConfig({ MAP_PROVIDER: "custom", MAP_TILE_URL: "https://tiles.example.test/{z}/{x}/{y}.png", MAP_LABEL: "内部地图" });
  assert.equal(custom.provider, "custom");
  assert.equal(custom.label, "内部地图");
  assert.equal(custom.tileUrl, "https://tiles.example.test/{z}/{x}/{y}.png");

  const fallback = resolveMapRuntimeConfig({ MAP_PROVIDER: "custom" });
  assert.equal(fallback.provider, "amap", "自定义未给瓦片模板时回退默认高德");
});
