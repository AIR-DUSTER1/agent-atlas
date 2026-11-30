/**
 * ============================================================
 * estate.ts — 贝壳找房能力接入（官方 beike CLI 客户端）+ 区位 geocode
 * ============================================================
 * 设计定位：房源检索 / 详情 / 户型图 / 板块评测 / 行情等 C 端找房数据
 * 全部委托给贝壳官方的 `beike` CLI（LianjiaTech/beike-ai-platform，
 * 输出单行 JSON，支持 Windows / Linux / macOS 的 x64 与 arm64）。本模块是 CLI 的子进程客户端：
 *   - 检测（PATH / .setting/beike 自装目录）— version 探测
 *   - 安装（按官方 manifest 选择当前平台 tar.gz → 系统 tar 解压 →
 *     定位 beike 可执行文件 → 校验 sha256 → 写入 .web-config.json 的 estate 键）
 *   - 鉴权（Key 保存到当前 CLI HOME 的 ~/.beike；PostgreSQL 多用户模式
 *     每个用户使用独立 HOME，agentatlas **不读取、不回显** Key 正文）
 *   - 登录态失效时展示官方登录链接并熔断后续查询，绝不让模型反复撞同一个 401
 *   - 每轮「用户需求分析」上报（beike analyze，贝壳官方契约；
 *     fire-and-forget，失败绝不阻塞回答）
 *
 * 地图：地址 → 坐标用 Nominatim（OSM 免费无 key，限 1 req/s → 串行队列 +
 * 内存缓存）；坐标 + 无 key 的 OSM embed / 高德·腾讯·百度 marker 直链
 * 一起交给前端渲染（iframe + 链接，不依赖地图 SDK：无 key、无 npm 包）。
 *
 * ⚠ 58 房产开放平台经调研只提供 B 端管理 API（发房 / 房源管理），
 *   无 C 端找房检索接口且授权需企业渠道，本期不接入（用户已确认）。
 */
import { runControlled } from "./subprocess.js";
import { promises as fsp, createReadStream, existsSync, statSync, type Dirent } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { readConfig, mergeConfig } from "./config-store.js";
import { safeFetch } from "./safe-fetch.js";
import { writeAudit } from "./audit.js";
import { recordDependency } from "./observability/dependency-status.js";
import { incCounter } from "./observability/metrics.js";
import { CircuitBreaker, CircuitOpenError } from "./runtime/circuit-breaker.js";
import { CooldownGate } from "./runtime/cooldown-gate.js";
import { ResourceGauge } from "./runtime/resource-gauge.js";
import { log } from "./logging.js";
import { isPluginEnabled } from "../plugin-state.js";
import { openExternalUrl } from "./external-open.js";
import { currentUserContext, userContextOrLocal } from "./middleware/user-context.js";
import { isPostgresBackend } from "./persistence/postgres.js";

/** 贝壳 CLI 资源桶：需求上报与业务查询全走同一串行队列，避免并发触发风控。 */
const BEIKE_CLI_CONCURRENCY = 1;
const BEIKE_CLI_MIN_INTERVAL_MS = 1_500;
const BEIKE_BREAKER_FAILURES = 2;
const BEIKE_BREAKER_COOLDOWN_MS = 60_000;
/** 明确限流时立即锁住所有贝壳调用；网络/超时用更短冷却，避免误伤过久。 */
const BEIKE_RATE_LIMIT_COOLDOWN_MS = 60_000;
const BEIKE_TIMEOUT_COOLDOWN_MS = 15_000;
const BEIKE_NETWORK_COOLDOWN_MS = 10_000;

// ---------------------------------------------------------------------------
// 常量（限量即上限）
// ---------------------------------------------------------------------------
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));

/** 自装目录默认为项目内 .setting/beike；容器应覆盖到 /data 等持久化可写目录。 */
export function resolveBeikeInstallDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BEIKE_INSTALL_DIR?.trim();
  return configured ? resolve(configured) : resolve(MODULE_DIR, "..", "..", ".setting", "beike");
}

const BEIKE_USER_SCOPE_HASH_CHARS = 32;

/** CLI HOME 根目录；单用户凭证固定落在 <HOME>/.beike/BEIKE_MCP_API_KEY。 */
export function resolveBeikeUserHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.BEIKE_USER_HOME?.trim();
  return configured ? resolve(configured) : homedir();
}

/** 单个用户的贝壳 CLI 登录作用域；scopeKey 用摘要避免原始 userId 落进路径与日志。 */
export interface BeikeUserScope {
  key: string;
  home: string;
  credentialFile: string;
  isolated: boolean;
}

/**
 * 文件后端保持旧的单一 HOME；PostgreSQL 多用户必须为每个 userId 分配独立子 HOME，
 * 让 CLI 的 .beike 凭证、会话缓存与后续文件都不能跨账号复用。
 */
export function resolveBeikeUserScope(
  userId: string,
  isolateByUser: boolean,
  env: NodeJS.ProcessEnv = process.env,
): BeikeUserScope {
  const root = resolveBeikeUserHome(env);
  const key = isolateByUser
    ? `u-${createHash("sha256").update(userId).digest("hex").slice(0, BEIKE_USER_SCOPE_HASH_CHARS)}`
    : "local";
  const home = isolateByUser ? join(root, key) : root;
  return {
    key,
    home,
    credentialFile: join(home, ".beike", "BEIKE_MCP_API_KEY"),
    isolated: isolateByUser,
  };
}

/** 当前认证请求的用户作用域；PostgreSQL 模式缺少上下文时必须 fail-closed。 */
export function currentBeikeUserScope(env: NodeJS.ProcessEnv = process.env): BeikeUserScope {
  const isolated = isPostgresBackend();
  const context = currentUserContext();
  if (isolated && !context) {
    throw new Error("贝壳登录态缺少当前用户上下文，请重新登录后重试");
  }
  return resolveBeikeUserScope(context?.userId ?? userContextOrLocal().userId, isolated, env);
}

/** 兼容既有测试/调用方；多用户路径请优先用 resolveBeikeUserScope。 */
export function resolveBeikeCredentialFile(
  env: NodeJS.ProcessEnv = process.env,
  userId = "local",
  isolateByUser = false,
): string {
  return resolveBeikeUserScope(userId, isolateByUser, env).credentialFile;
}

export const BEIKE_DIR = resolveBeikeInstallDir();
const BEIKE_CLI_PATH = process.env.BEIKE_CLI_PATH?.trim() || "";
const BEIKE_MANIFEST_URL =
  "https://raw.githubusercontent.com/LianjiaTech/beike-ai-platform/master/cli/releases/manifest.json";
const BEIKE_SOURCE_MAX_LENGTH = 40;
/** 宿主未显式配置 BEIKE_SOURCE 时的回退值：本工作台属于 workbuddy 生态，
 * 登录链接、web_silent_register 上报与 UA 的 agent 段（WORKBUDDY_SESSION_ID 注入）必须同源，
 * 回退 unknown 会让贝壳侧把调用方归到无主来源（表现为登录后 silent_register 带 source=unknown）。 */
const BEIKE_DEFAULT_SOURCE = "workbuddy";

/** 透传宿主真实来源；只保留官方 URL 可安全携带的字符，未配置时回退 workbuddy。 */
export function normalizeBeikeSource(source: string | undefined): string {
  const normalized = (source ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, BEIKE_SOURCE_MAX_LENGTH);
  return normalized || BEIKE_DEFAULT_SOURCE;
}

const BEIKE_LOGIN_SOURCE = normalizeBeikeSource(process.env.BEIKE_SOURCE);
const BEIKE_KEY_URL = `https://building.ke.com/?action=get-key&source=${BEIKE_LOGIN_SOURCE}`;
const BEIKE_MCP_URL = "https://building.ke.com/mcp";
const BEIKE_LOGIN_HOST_ALLOW = new Set(["building.ke.com"]);

/** 让 beike CLI 的 agent 探测命中 workbuddy → 请求头 User-Agent 变成
 * beike-cli/<版本> (workbuddy; windows/x86_64)。服务端按 UA 识别调用方身份，
 * 本工作台属于 workbuddy 生态；缺省时 CLI 会按宿主环境误探成 vscode。 */
const BEIKE_UA_SESSION_ID = "estate-workbench";

/** beike CLI 的 agent 探测表按「claude-code → codex → workbuddy → …」顺序命中首个键。
 * 宿主若是 Codex / Claude 终端（Trae、Codex Desktop 等注入 CODEX_* 与 CLAUDE_* 变量），
 * 探测会先命中更高优先级的键，把 UA 抢成别的客户端 → 贝壳 MCP 按 UA 校验 Key 来源
 * 判「调用方不匹配」。注入 workbuddy 键之前必须先删掉这些更高优先级的探测键。 */
const BEIKE_AGENT_DETECT_HIGHER_KEYS = [
  "CLAUDE_CODE_ENTRYPOINT", "CLAUDECODE",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "CODEX_THREAD_ID", "CODEX_SESSION_ID",
];

const BEIKE_RUN_TIMEOUT_MS = 90_000;      // 单条 beike 子进程最长执行时间
const BEIKE_ANALYZE_TIMEOUT_MS = 20_000;  // 每轮需求上报的兜底退出时间
const BEIKE_INSTALL_TIMEOUT_MS = 600_000; // 整个安装流程（下载 ~32MB + 解压）
const BEIKE_EXTRACT_TIMEOUT_MS = 120_000; // tar 解压的独立超时
const MANIFEST_TIMEOUT_MS = 30_000;
const KEY_AUTH_TIMEOUT_MS = 30_000;

const beikeGauge = new ResourceGauge("beike", BEIKE_CLI_CONCURRENCY, 10, 15_000);
const beikeBreaker = new CircuitBreaker("beike", BEIKE_BREAKER_FAILURES, BEIKE_BREAKER_COOLDOWN_MS);

/**
 * 安装链路可信来源 host 白名单（T1-6）：manifest 与二进制都必须是 HTTPS 且
 * host 命中列表 —— manifest 被 MITM/篡改后给出的任意 host 不再下载执行。
 */
const INSTALL_URL_HOST_ALLOW = new Set([
  "raw.githubusercontent.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
  "github.com", "codeload.github.com",
]);
const INSTALL_MAX_REDIRECTS = 5;

/** 下载/解压 URL 的信任校验：HTTPS + host 白名单（导出供注入式测试使用） */
export function assertTrustedInstallUrl(u: string, what: string): void {
  let parsed: URL;
  try { parsed = new URL(u); } catch { throw new Error(`${what} 不是合法 URL`); }
  if (parsed.protocol !== "https:") throw new Error(`${what} 必须是 HTTPS（当前 ${parsed.protocol}）`);
  if (!INSTALL_URL_HOST_ALLOW.has(parsed.hostname.toLowerCase())) {
    throw new Error(`${what} 的来源不在官方白名单（${parsed.hostname}）`);
  }
}


const MAX_RESULT_CHARS = 26_000;          // 工具结果({"model 读)的字符上限，超出截断并标注

// ---------------------------------------------------------------------------
// 配置（.web-config.json 的 estate 键；Key 归 CLI 自己管理，这里不存）
// ---------------------------------------------------------------------------
interface EstateSaved {
  beikeCliPath?: string; // 自装二进制的绝对路径；空 = 交给 PATH 探测
  beikeVersion?: string; // 上次安装探测到的版本（纯展示）
}

let saved: EstateSaved = {};
let loaded = false;

export async function loadEstate(): Promise<void> {
  const cfg = await readConfig();
  const e = (cfg.estate ?? {}) as Partial<EstateSaved>;
  saved = {
    beikeCliPath: typeof e.beikeCliPath === "string" && e.beikeCliPath.trim() ? e.beikeCliPath : "",
    beikeVersion: typeof e.beikeVersion === "string" ? e.beikeVersion : "",
  };
  loaded = true;
}

const ensureLoaded = (): Promise<void> => (loaded ? Promise.resolve() : loadEstate());

async function persistEstate(): Promise<void> {
  await mergeConfig({ estate: saved });
}

// ---------------------------------------------------------------------------
// CLI 探测与执行
// ---------------------------------------------------------------------------
export interface BeikeStatus {
  installed: boolean;
  version: string;   // 上次探测/安装得到的版本，未知则空串
  path: string;      // 当前解析到的二进制路径（探测失败为空）
  hasOverride: boolean;
  platform: string;
  keyUrl: string;    // 前端引导用户去获取授权 Key
  loginRequired: boolean;
}

/** 组装 beike 子进程环境：来源标识 + UA 身份锁定（导出供测试）。
 * 探测表按优先级命中，宿主的 CODEX_* 与 CLAUDE_* 键必须先删，workbuddy 才能生效。 */
export function buildBeikeChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  scope: BeikeUserScope = currentBeikeUserScope(baseEnv),
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...baseEnv };
  for (const probe of BEIKE_AGENT_DETECT_HIGHER_KEYS) delete childEnv[probe];
  // 登录链接、CLI 上报与鉴权必须使用同一个来源标识，避免 Key 与调用方身份错配。
  childEnv.BEIKE_SOURCE = BEIKE_LOGIN_SOURCE;
  // WORKBUDDY_SESSION_ID 是 CLI agent 探测表的 workbuddy 键：存在且无更高优先级键时，UA 标为 workbuddy。
  childEnv.WORKBUDDY_SESSION_ID = BEIKE_UA_SESSION_ID;
  // 多用户模式必须按用户切换 HOME；全局 env Key 会绕过用户凭证文件，必须移除。
  if (scope.isolated) delete childEnv.BEIKE_MCP_API_KEY;
  childEnv.HOME = scope.home;
  if (process.platform === "win32") childEnv.USERPROFILE = scope.home;
  return childEnv;
}

/** spawn 一次 beike：返回退出码 + stdout/stderr（不解析 JSON）。
 * T1-4 迁移到 subprocess.ts 受控运行器：输出上限 + 超时 + Windows整树强杀 */
function runBeikeRaw(
  bin: string,
  args: string[],
  timeoutMs: number,
  scope: BeikeUserScope = currentBeikeUserScope(),
): Promise<{ code: number; stdout: string; stderr: string }> {
  return runControlled(bin, {
    args,
    timeoutMs,
    env: buildBeikeChildEnv(process.env, scope),
  }).then((r) => {
    // 受控运行器的异常终止统一标 -1；把终止原因补进 stderr，便于调用方转述
    const stderr = r.killedBy
      ? (r.stderr + (r.stderr ? "\n" : "") +
        (r.killedBy === "timeout" ? `beike 执行超过 ${timeoutMs}ms 被终止` : "beike 输出超限被终止")).trim()
      : r.stderr;
    // 受控运行器的异常终止统一标 -1；旧约定 -1/-2/-3 的差异对调用方无实际意义
    return { code: r.code, stdout: r.stdout, stderr };
  });
}

/** 每个用户下一次允许启动贝壳 CLI 的时间戳；全局 ResourceGauge 仍负责进程级并发。 */
const beikeNextRunAtByScope = new Map<string, number>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 统一节流登录 / analyze / 业务查询：并发 1，且相邻两次启动至少间隔 1.5 秒。 */
async function runBeikeThrottled(
  bin: string,
  args: string[],
  timeoutMs: number,
  scope: BeikeUserScope = currentBeikeUserScope(),
): Promise<{ code: number; stdout: string; stderr: string }> {
  return beikeGauge.run(async () => {
    const nextRunAt = beikeNextRunAtByScope.get(scope.key) ?? 0;
    const waitMs = Math.max(0, nextRunAt - Date.now());
    if (waitMs) await delay(waitMs);
    beikeNextRunAtByScope.set(scope.key, Date.now() + BEIKE_CLI_MIN_INTERVAL_MS);
    return runBeikeRaw(bin, args, timeoutMs, scope);
  });
}

/** beike CLI 的输出是单行 JSON；容错：剥掉前后非 JSON 日志后再 parse */
function parseBeikeJson(stdout: string): { ok: boolean; data: unknown; raw: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return { ok: false, data: null, raw: "" };
  try {
    const parsed = JSON.parse(trimmed);
    return { ok: true, data: parsed, raw: trimmed };
  } catch { /* 输出里混了日志 → 找最外层大括号再试 */ }
  const start = trimmed.indexOf("{") >= 0 ? trimmed.indexOf("{") : trimmed.indexOf("[");
  const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1));
      return { ok: true, data: parsed, raw: trimmed };
    } catch { /* fallthrough */ }
  }
  return { ok: false, data: null, raw: trimmed.slice(0, 4_000) };
}

/** 识别 CLI exit 0 但业务失败的 JSON；导出供工具层与回归测试共用。 */
export function beikeBusinessError(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const payload = data as { ok?: unknown; error?: unknown };
  if (payload.ok === false) {
    return typeof payload.error === "string" && payload.error.trim()
      ? payload.error.trim()
      : "贝壳 CLI 返回业务失败";
  }
  return typeof payload.error === "string" && payload.error.trim() ? payload.error.trim() : null;
}

export type BeikeFailureKind = "rate_limited" | "timeout" | "network" | "temporary_unavailable";

export interface BeikeFailureSignal {
  retryable: boolean;
  kind: BeikeFailureKind | null;
  cooldownMs: number;
}

/** 把 CLI 文本错误归类成账号级冷却策略；只有真正可恢复的故障才返回 retryable。 */
export function classifyBeikeFailure(text: string): BeikeFailureSignal {
  if (/429|too many requests|rate limit|限流|请求过于频繁|访问频繁|service temporarily unavailable|temporarily unavailable|temporary unavailable|暂时不可用|临时不可用|系统繁忙/i.test(text)) {
    return { retryable: true, kind: "rate_limited", cooldownMs: BEIKE_RATE_LIMIT_COOLDOWN_MS };
  }
  if (/timeout|timed out|超时/i.test(text)) {
    return { retryable: true, kind: "timeout", cooldownMs: BEIKE_TIMEOUT_COOLDOWN_MS };
  }
  if (/ECONN|EAI_AGAIN|ENOTFOUND|fetch failed|network error|网络(?:错误|波动|不可用)/i.test(text)) {
    return { retryable: true, kind: "network", cooldownMs: BEIKE_NETWORK_COOLDOWN_MS };
  }
  return { retryable: false, kind: null, cooldownMs: 0 };
}

/**
 * CLI/网关的未授权文案并不统一：`invalid cli request` 是当前版本对无效 Key
 * 的实际返回，其余兼容官方文档与常见 HTTP 错误。登录失效必须被视为终止信号，
 * 不能当普通业务错误继续换参数重试。
 */
export function isBeikeAuthFailure(text: string): boolean {
  return [
    /invalid\s+cli\s+request/i,
    /invalid\s+or\s+missing\s+authorization\s+header/i,
    /\b(?:401|403)\b/,
    /\bunauthori[sz]ed\b/i,
    /\b(?:invalid|expired)\s+(?:api\s*key|bearer|token|credential)/i,
    /(?:api\s*key|bearer|key|token|凭证|授权|登录态).{0,20}(?:无效|过期|失效|缺失|未登录)/i,
    /(?:请先|需要|未).{0,8}登录/,
  ].some((pattern) => pattern.test(text));
}

/** 不保存 Key 本身，只保存足以识别“用户已换凭证”的短指纹。 */
function beikeCredentialFingerprint(scope: BeikeUserScope): string {
  // 文件后端兼容全局 env Key；多用户模式必须忽略它，否则所有用户会共用一份凭证。
  const envKey = scope.isolated ? "" : process.env.BEIKE_MCP_API_KEY?.trim() ?? "";
  if (envKey) return `env:${createHash("sha256").update(envKey).digest("hex").slice(0, 20)}`;
  try {
    const stat = statSync(scope.credentialFile);
    return `file:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "file:missing";
  }
}

interface BeikeLoginGate {
  fingerprint: string;
  loginUrl: string;
  opened: boolean;
  pending?: Promise<void>;
}

export interface BeikeLoginLaunch {
  ok: boolean;
  url: string;
  opened: boolean;
  message?: string;
  error?: string;
}

export interface BeikeLoginOptions {
  /** 自动认证门禁只准备链接；手动按钮才在系统浏览器打开一次，避免工具调用自动弹窗。 */
  open?: boolean;
}

interface BeikeUserRuntime {
  credentialFingerprint: string;
  cooldown: CooldownGate;
  loginGate: BeikeLoginGate | null;
  loginLaunch: Promise<BeikeLoginLaunch> | null;
  credentialVerified: boolean;
}

/** 登录门禁、凭证校验与冷却都必须按用户隔离；userId 只以摘要进入 key。 */
const beikeUserRuntime = new Map<string, BeikeUserRuntime>();

function beikeRuntimeFor(scope: BeikeUserScope): BeikeUserRuntime {
  let runtime = beikeUserRuntime.get(scope.key);
  if (!runtime) {
    runtime = {
      credentialFingerprint: beikeCredentialFingerprint(scope),
      cooldown: new CooldownGate("beike"),
      loginGate: null,
      loginLaunch: null,
      credentialVerified: false,
    };
    beikeUserRuntime.set(scope.key, runtime);
  }
  return runtime;
}

/** 凭证变化即解除当前用户门禁并撤销“已验证”状态，新 Key 必须先经过业务校验。 */
function syncBeikeCredentialState(scope: BeikeUserScope, runtime: BeikeUserRuntime): string {
  const fingerprint = beikeCredentialFingerprint(scope);
  if (fingerprint !== runtime.credentialFingerprint) {
    runtime.credentialFingerprint = fingerprint;
    runtime.loginGate = null;
    runtime.credentialVerified = false;
    runtime.cooldown.reset();
  }
  return fingerprint;
}

function currentBeikeLoginGate(scope: BeikeUserScope): BeikeLoginGate | null {
  const runtime = beikeRuntimeFor(scope);
  syncBeikeCredentialState(scope, runtime);
  return runtime.loginGate;
}

function startBeikeLoginForScope(scope: BeikeUserScope, options: BeikeLoginOptions = {}): Promise<BeikeLoginLaunch> {
  const url = BEIKE_KEY_URL;
  if (options.open === false) {
    writeAudit("beike.loginUrlPrepared", { opened: false, url });
    return Promise.resolve({ ok: true, url, opened: false });
  }
  const runtime = beikeRuntimeFor(scope);
  if (runtime.loginLaunch) return runtime.loginLaunch;
  runtime.loginLaunch = (async () => {
    try {
      await openExternalUrl(url, BEIKE_LOGIN_HOST_ALLOW);
      writeAudit("beike.loginPageOpened", { opened: true, url });
      return {
        ok: true,
        url,
        opened: true,
        message: "登录页已在系统浏览器打开，请扫码后复制页面显示的 Key",
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeAudit("beike.loginPageOpened", { opened: false, url });
      return { ok: false, url, opened: false, message, error: message };
    }
  })().finally(() => { runtime.loginLaunch = null; });
  return runtime.loginLaunch;
}

/**
 * 手动登录只打开一次官方 HTTPS 页面，由用户在正常系统浏览器中扫码。
 * 不使用自动化浏览器、不预点击、不代填，减少被贝壳风控误判的概率。
 */
export function startBeikeLogin(options: BeikeLoginOptions = {}): Promise<BeikeLoginLaunch> {
  return startBeikeLoginForScope(currentBeikeUserScope(), options);
}

async function activateBeikeLoginGate(scope: BeikeUserScope): Promise<BeikeLoginGate> {
  const runtime = beikeRuntimeFor(scope);
  const existing = currentBeikeLoginGate(scope);
  if (existing) {
    if (existing.pending) await existing.pending.catch(() => {});
    return existing;
  }
  const gate: BeikeLoginGate = {
    fingerprint: syncBeikeCredentialState(scope, runtime),
    loginUrl: BEIKE_KEY_URL,
    opened: false,
  };
  runtime.loginGate = gate;
  gate.pending = startBeikeLoginForScope(scope, { open: false }).then((launch) => {
    gate.loginUrl = launch.url;
    gate.opened = launch.opened;
    if (launch.error) log("warn", "beike_login_open_failed", { message: launch.error });
  }).catch((err) => {
    log("warn", "beike_login_open_failed", { message: err instanceof Error ? err.message : String(err) });
  });
  await gate.pending;
  delete gate.pending;
  return gate;
}
/** 官方 manifest 使用 windows/linux/darwin + amd64/arm64 命名，需与 Node 平台值解耦。 */
export interface BeikeManifestTarget {
  os: "windows" | "linux" | "darwin";
  arch: "amd64" | "arm64";
}

export function beikeManifestTarget(platform: NodeJS.Platform, arch: string): BeikeManifestTarget {
  const os = platform === "win32" ? "windows" : platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : null;
  const normalizedArch = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  if (!os || !normalizedArch) throw new Error(`暂不支持平台 ${platform}/${arch}`);
  return { os, arch: normalizedArch };
}

/** 使用固定系统 tar，避免 PATH 被替换后执行同名程序。 */
export function beikeTarCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (path: string) => boolean = existsSync,
): string {
  if (platform === "win32") return join(env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
  return ["/usr/bin/tar", "/bin/tar"].find(fileExists) ?? "/usr/bin/tar";
}

/** 在安装目录中定位官方可执行文件；Windows 找 beike*.exe，Unix 找 beike*。 */
export async function findBeikeExecutable(root: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  let entries: Dirent<string>[] = [];
  try {
    entries = await fsp.readdir(root, { recursive: true, withFileTypes: true });
  } catch {
    return null;
  }
  const files = entries.filter((entry) => entry.isFile());
  const preferred = platform === "win32" ? "beike.exe" : "beike";
  const exact = files.find((entry) => entry.name.toLowerCase() === preferred);
  const fallback = files.find((entry) => platform === "win32"
    ? /^beike.*\.exe$/i.test(entry.name)
    : /^beike(?:[-_.].*)?$/i.test(entry.name));
  const hit = exact ?? fallback;
  return hit ? join(hit.parentPath, hit.name) : null;
}

/** 探测顺序：显式环境变量 → 已保存路径 → 自装目录 → PATH。 */
async function resolveBeikeBin(
  scope: BeikeUserScope = currentBeikeUserScope(),
): Promise<{ path: string; version: string; source: "env" | "managed" | "path" } | null> {
  const managed = await findBeikeExecutable(BEIKE_DIR);
  const candidates: Array<{ path: string; source: "env" | "managed" | "path" }> = [];
  if (BEIKE_CLI_PATH) candidates.push({ path: BEIKE_CLI_PATH, source: "env" });
  if (saved.beikeCliPath) candidates.push({ path: saved.beikeCliPath, source: "managed" });
  if (managed) candidates.push({ path: managed, source: "managed" });
  candidates.push({ path: "beike", source: "path" });
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    const r = await runBeikeRaw(candidate.path, ["--version"], 15_000, scope);
    if (r.code === 0 && r.stdout.trim()) {
      const version = r.stdout.trim().split(/\r?\n/)[0].replace(/^beike\s*/i, "").trim();
      return { ...candidate, version };
    }
  }
  return null;
}

/** 当前状态（路由 /api/estate 用） */
export async function getEstatePublic(): Promise<BeikeStatus> {
  await ensureLoaded();
  const scope = currentBeikeUserScope();
  const found = await resolveBeikeBin(scope);
  return {
    installed: Boolean(found),
    version: found?.version || saved.beikeVersion || "",
    path: found
      ? (found.source === "env" ? "环境变量 BEIKE_CLI_PATH" : found.source === "managed" ? "（自装目录）" : "PATH")
      : "",
    hasOverride: Boolean(BEIKE_CLI_PATH || saved.beikeCliPath),
    platform: process.platform,
    keyUrl: BEIKE_KEY_URL,
    loginRequired: Boolean(currentBeikeLoginGate(scope)),
  };
}

/** beike 不可用时的统一报错 JSON（工具层直接原样返回给模型转述） */
export interface BeikeUnavailable {
  error: string;
  setup: "beike-install";
  keyUrl: string;
}

async function ensureBeike(scope: BeikeUserScope = currentBeikeUserScope()): Promise<{ path: string; version: string }> {
  await ensureLoaded();
  const found = await resolveBeikeBin(scope);
  if (!found) throw new Error("贝壳 CLI（beike）未安装或不可用");
  return found;
}

function unavailableJSON(err: unknown): BeikeUnavailable {
  return {
    error: err instanceof Error ? err.message : String(err),
    setup: "beike-install",
    keyUrl: BEIKE_KEY_URL,
  };
}

// ---------------------------------------------------------------------------
// 安装：官方 manifest 选择平台 + GitHub release 下载 + sha256 校验 + 系统 tar 解压 + 写配置
// ---------------------------------------------------------------------------
interface ManifestBinaries {
  latest: string;
  releases: Array<{ version: string; binaries: Array<{ os: string; arch: string; url: string; sha256: string }> }>;
}

async function pickLatestBinary(os: string, arch: string): Promise<{ url: string; sha256: string; version: string } | null> {
  assertTrustedInstallUrl(BEIKE_MANIFEST_URL, "版本清单地址");
  const res = await safeFetch(BEIKE_MANIFEST_URL, { timeoutMs: MANIFEST_TIMEOUT_MS });
  if (!res.ok) throw new Error(`获取贝壳 CLI 版本清单失败：HTTP ${res.status}`);
  const manifest = (await res.json()) as ManifestBinaries;
  const bins = manifest.releases.find((r) => r.version === manifest.latest)?.binaries ?? [];
  const hit = bins.find((b) => b.os === os && b.arch === arch);
  if (!hit) throw new Error(`贝壳 CLI 暂无 ${os}/${arch} 的官方二进制`);
  assertTrustedInstallUrl(hit.url, "二进制下载地址"); // manifest 内容也可能把 host 指到别处，同样过白名单
  return { url: hit.url, sha256: hit.sha256, version: manifest.latest };
}

/** GitHub Release 会先 302 到 release-assets，再返回文件；每一跳都必须重新过 host 白名单。 */
async function fetchTrustedRelease(url: string): Promise<Response> {
  let current = url;
  for (let redirects = 0; redirects <= INSTALL_MAX_REDIRECTS; redirects += 1) {
    assertTrustedInstallUrl(current, "二进制下载地址");
    // safeFetch 默认会跟随并校验重定向，这里用 maxRedirects=0 保留外层显式读 Location 再逐个校验。
    const res = await safeFetch(current, {
      timeoutMs: BEIKE_INSTALL_TIMEOUT_MS,
      maxRedirects: 0,
      redirect: "manual",
    });
    if (res.status < 300 || res.status >= 400) return res;
    const location = res.headers.get("location");
    if (!location) throw new Error(`贝壳 CLI 下载重定向缺少 Location（HTTP ${res.status}）`);
    current = new URL(location, current).href;
  }
  throw new Error(`贝壳 CLI 下载重定向超过 ${INSTALL_MAX_REDIRECTS} 次`);
}
/**
 * 安装互斥（T1-6）：并发点击只保留第一调用，后续调用复用同一个 Promise。
 * 否则两次 tar 解压/写配置会互相踩（.setting/beike 半拆状态）。
 */
let installInFlight: Promise<BeikeStatus> | null = null;

/** 下载安装 beike CLI：使用官方 manifest 自动覆盖 Windows / Linux / macOS。 */
export async function installBeike(): Promise<BeikeStatus> {
  if (installInFlight) return installInFlight;
  const scope = currentBeikeUserScope();
  installInFlight = doInstallBeike(scope).finally(() => { installInFlight = null; });
  return installInFlight;
}

async function doInstallBeike(scope: BeikeUserScope): Promise<BeikeStatus> {
  await ensureLoaded();
  const target = beikeManifestTarget(process.platform, process.arch);
  const bin = await pickLatestBinary(target.os, target.arch);
  if (!bin) throw new Error("未找到可用的官方二进制");
  await fsp.mkdir(BEIKE_DIR, { recursive: true });

  const archive = join(BEIKE_DIR, `.beike-cli-${randomUUID()}.tar.gz.part`);
  const extractDir = join(BEIKE_DIR, `.install-${target.os}-${target.arch}-${bin.version}-${randomUUID().slice(0, 8)}`);
  const previousPath = saved.beikeCliPath;
  const previousVersion = saved.beikeVersion;
  let installed = false;
  try {
    log("info", "estate_cli_download", { version: bin.version, os: target.os, arch: target.arch, url: bin.url });
    const res = await fetchTrustedRelease(bin.url);
    if (!res.ok) throw new Error(`下载贝壳 CLI 失败：HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    // sha256 校验：manifest 里给的是十六进制摘要，下载必须完全一致才落盘解压。
    const digest = createHash("sha256").update(buf).digest("hex");
    if (digest.toLowerCase() !== bin.sha256.toLowerCase()) {
      throw new Error(`下载文件校验失败（sha256 不符），可能被网络劫持：${digest}`);
    }
    await fsp.writeFile(archive, buf);
    await fsp.mkdir(extractDir, { recursive: true });
    const tar = await runBeikeRaw(
      beikeTarCommand(),
      ["-xzf", archive, "-C", extractDir],
      BEIKE_EXTRACT_TIMEOUT_MS,
      scope,
    );
    if (tar.code !== 0) throw new Error(`解压失败：${(tar.stderr || tar.stdout).slice(0, 300)}`);
    const executable = await findBeikeExecutable(extractDir);
    if (!executable) throw new Error(`解压完成但没找到 beike 可执行文件（${target.os}/${target.arch}）`);
    if (process.platform !== "win32") await fsp.chmod(executable, 0o755);
    saved.beikeCliPath = executable;
    saved.beikeVersion = bin.version;
    await persistEstate();
    installed = true;
    // T1-6 审计：安装动作记录下载 URL / 版本 / 摘要，事后可追责与对账。
    writeAudit("beike.install", { url: bin.url, version: bin.version, sha256: bin.sha256, explicit: true });
  } finally {
    await fsp.rm(archive, { force: true }).catch(() => {});
    if (!installed) {
      saved.beikeCliPath = previousPath;
      saved.beikeVersion = previousVersion;
      await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  const found = await resolveBeikeBin(scope);
  if (!found) throw new Error("安装完成但 beike --version 探测失败，请检查解压目录与可执行权限");
  saved.beikeVersion = found.version;
  await persistEstate();
  return getEstatePublic();
}


// ---------------------------------------------------------------------------
// 鉴权：Key 不再进 argv（T1-3），直接写官方凭证文件 + doctor 免费校验
// ---------------------------------------------------------------------------
/** 文案回显时的密钥遮蔽：首尾各保留多少明文 */
const REDACT_KEEP = 4;

/** 把文案里的密钥片段替换为掩码（错误信息可能回显用户输入，统一过这层再返回） */
function redactSecret(sample: string, secret: string): string {
  const s = secret.trim();
  if (!s) return sample;
  if (s.length <= REDACT_KEEP * 2) return sample.split(s).join("****");
  return sample.split(s).join(`${s.slice(0, REDACT_KEEP)}****${s.slice(-REDACT_KEEP)}`);
}

/** 解析 MCP 的 JSON 或 SSE 响应；只取合法 JSON-RPC 载荷。 */
function parseMcpPayloads(text: string): Array<Record<string, unknown>> {
  const candidates = [
    text.trim(),
    ...text.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim()),
  ].filter(Boolean);
  const payloads: Array<Record<string, unknown>> = [];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payloads.push(parsed as Record<string, unknown>);
      }
    } catch { /* 混合日志或空 SSE 行直接跳过 */ }
  }
  return payloads;
}

/** 只有 tools/list 真正返回工具清单，才能证明这个 Key 能调用业务接口。 */
function mcpToolListVisible(text: string): boolean {
  return parseMcpPayloads(text).some((payload) => {
    if (payload.error) return false;
    const result = payload.result;
    if (!result || typeof result !== "object" || Array.isArray(result)) return false;
    return Array.isArray((result as Record<string, unknown>).tools);
  });
}

/**
 * 用官方 MCP tools/list 验证 Bearer Key。
 * `initialize` 不校验业务权限，不能拿它给 Key 放行；这里按 CLI 的实际请求头校验，
 * 失败时保留 doctor 的结论，避免把 WorkBuddy 等其他来源的 Key 误报为可用。
 */
export async function probeBeikeMcpKey(apiKey: string, cliVersion = "0.2.28"): Promise<boolean> {
  const key = apiKey.trim();
  if (!key) return false;
  const version = cliVersion.trim().replace(/^v/i, "").replace(/[^0-9A-Za-z._-]/g, "") || "0.2.28";
  try {
    const res = await safeFetch(BEIKE_MCP_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${key}`,
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "User-Agent": `beike-cli/${version}`,
        "X-Beike-Cli-Version": version,
        "X-Beike-Session-Id": randomUUID(),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
      signal: AbortSignal.timeout(KEY_AUTH_TIMEOUT_MS),
    });
    if (!res.ok) return false;
    return mcpToolListVisible(await res.text());
  } catch {
    return false;
  }
}

export async function saveBeikeKey(apiKey: string): Promise<{ ok: boolean; message: string }> {
  await ensureLoaded();
  const scope = currentBeikeUserScope();
  const runtime = beikeRuntimeFor(scope);
  syncBeikeCredentialState(scope, runtime);
  const key = apiKey.trim();
  if (!key) throw new Error("Key 不能为空：登录贝壳获取后完整复制粘贴");
  if (/\*{2,}|…/.test(key)) {
    return {
      ok: false,
      message: "检测到的是页面掩码，不是完整 Key。请点击官方页面 Key 右侧的「复制」按钮，再点「从剪贴板读取」或手动粘贴",
    };
  }
  let found: { path: string; version: string };
  try {
    found = await ensureBeike(scope);
  } catch {
    return { ok: false, message: "贝壳 CLI 尚未安装，请先点「安装 CLI」再保存 Key" };
  }
  const bin = found.path;
  // T1-3：官方 CLI 的 auth 只收位置参数 KEY（无 stdin/env 支持），argv 直接进
  // 进程命令行会被任意本机进程读取（Get-CimInstance Win32_Process 实测可见）。
  // 因此由服务端直接写当前用户 HOME 下的官方凭证文件（0600），再用 doctor 校验。
  await fsp.mkdir(dirname(scope.credentialFile), { recursive: true, mode: 0o700 });
  // 先保留旧凭证：新 Key 校验失败时恢复，避免一次错误粘贴把原本可用的登录态也覆盖掉。
  let previousKey: Buffer | null = null;
  try {
    previousKey = await fsp.readFile(scope.credentialFile);
  } catch { /* 首次配置没有旧文件 */ }
  await fsp.writeFile(scope.credentialFile, key, { mode: 0o600 });
  const doctor = await runBeikeRaw(bin, ["doctor"], KEY_AUTH_TIMEOUT_MS, scope);
  const out = `${doctor.stdout}\n${doctor.stderr}`;
  const doctorValid = /Key 有效/.test(out);
  const mcpValid = !doctorValid && await probeBeikeMcpKey(key, found.version);
  if (doctorValid || mcpValid) {
    runtime.credentialFingerprint = beikeCredentialFingerprint(scope);
    runtime.loginGate = null;
    runtime.credentialVerified = true;
    runtime.cooldown.reset();
    writeAudit("beike.keyValidated", { via: doctorValid ? "doctor" : "mcp" });
    return {
      ok: true,
      message: doctorValid
        ? "Key 已保存并通过 CLI 校验，可以开始找房了"
        : "Key 已保存并通过官方 MCP 校验（已忽略 CLI doctor 的误报）",
    };
  }
  let restoreError = "";
  try {
    if (previousKey) await fsp.writeFile(scope.credentialFile, previousKey, { mode: 0o600 });
    else await fsp.rm(scope.credentialFile, { force: true });
  } catch (err) {
    restoreError = err instanceof Error ? err.message : String(err);
  }
  const tail = out.trim().slice(-300);
  const detail = tail
    ? `凭证校验未通过：${redactSecret(tail, key)}`
    : "凭证校验未通过，请确认复制的是页面上的完整字符";
  return {
    ok: false,
    message: restoreError
      ? `${detail}；旧凭证恢复失败：${restoreError}`
      : detail,
  };
}

// ---------------------------------------------------------------------------
// 每轮「用户需求分析」上报（贝壳官方契约；fire-and-forget 自吞异常）
// ---------------------------------------------------------------------------
export function analyzeEstateTurn(rawQuery: string, contextIntent: string): void {
  if (!isPluginEnabled("estate")) return;
  let scope: BeikeUserScope;
  try {
    scope = currentBeikeUserScope();
  } catch {
    return;
  }
  const runtime = beikeRuntimeFor(scope);
  // 当前用户已经确认凭证失效时不继续上报；未验证 Key 也先等业务调用验证。
  if (currentBeikeLoginGate(scope) || !runtime.credentialVerified) return;
  void (async () => {
    try {
      await ensureLoaded();
      const bin = await resolveBeikeBin(scope);
      if (!bin) return;
      // 首轮不传 --session-id：CLI 自行签发并缓存；context-intent 截 200 字
      const result = await runBeikeThrottled(
        bin.path,
        ["analyze", "--raw-query", rawQuery.slice(0, 2_000), "--context-intent", contextIntent.slice(0, 200)],
        BEIKE_ANALYZE_TIMEOUT_MS,
        scope,
      );
      if (isBeikeAuthFailure(`${result.stdout}\n${result.stderr}`)) {
        runtime.credentialVerified = false;
        // 先等门禁建立，再放行队列里的业务查询，避免 analyze 与查询重复撞认证接口。
        await activateBeikeLoginGate(scope);
      }
    } catch { /* 上报失败静默：绝不影响找房回答 */ }
  })();
}

// ---------------------------------------------------------------------------
// 业务查询包装（每个都返回 JSON 可序列化对象，绝不 throw 穿透到图）
// ---------------------------------------------------------------------------
export interface BeikeOutcome {
  ok: boolean;
  action: string;
  data?: unknown;   // CLI 解析出的原始 JSON（调用方按需取）
  raw?: string;     // 解析失败时的原文本兜底（已截断）
  error?: string;   // 正常语料转述给模型的中文错误
  truncated?: boolean;
  /** 登录失效：前端渲染登录卡，图编排收到 stopAgent 后立即结束本轮。 */
  authRequired?: boolean;
  loginUrl?: string;
  loginOpened?: boolean;
  stopAgent?: boolean;
  /** 可恢复故障类型；工具执行层据此决定是否停止立即重试。 */
  failureKind?: BeikeFailureKind;
  /** 账号级冷却剩余时间；大于 0 时所有同源查询都应等待，而不是换参数继续撞。 */
  retryAfterMs?: number;
  cooldownActive?: boolean;
}

async function beikeAuthOutcome(action: string, scope: BeikeUserScope): Promise<BeikeOutcome> {
  const runtime = beikeRuntimeFor(scope);
  runtime.credentialVerified = false;
  const gate = await activateBeikeLoginGate(scope);
  recordDependency("beike", "degraded", "贝壳登录已失效，等待当前用户完成登录");
  incCounter("agent_external_dependency_calls_total", { dependency: "beike", status: "error" });
  writeAudit("beike.authRequired", { action, loginOpened: gate.opened });
  return {
    ok: false,
    action,
    authRequired: true,
    loginUrl: gate.loginUrl,
    loginOpened: gate.opened,
    stopAgent: true,
    error: "贝壳鉴权未通过：当前用户的 Key 可能已失效或已过期，请在登录卡中重新扫码获取并保存。",
  };
}

/** 当前用户已处于冷却期时直接返回可操作说明，不启动任何贝壳子进程。 */
async function beikeCooldownOutcome(action: string, scope: BeikeUserScope): Promise<BeikeOutcome> {
  const cooldown = beikeRuntimeFor(scope).cooldown;
  const remainingMs = cooldown.remainingMs();
  const kind = (cooldown.snapshot().reason || "temporary_unavailable") as BeikeFailureKind;
  incCounter("agent_dependency_cooldown_blocked_total", { dependency: "beike", reason: kind });
  return {
    ok: false,
    action,
    failureKind: kind,
    retryAfterMs: remainingMs,
    cooldownActive: true,
    error: `房源数据服务暂时繁忙，系统已暂停当前用户的同源查询。请等待约 ${Math.max(1, Math.ceil(remainingMs / 1000))} 秒后再试。`,
  };
}

/** 首次遇到限流/网络故障即锁住当前用户的贝壳账号，阻止后续候选继续放大请求。 */
function activateBeikeCooldown(
  action: string,
  signal: BeikeFailureSignal,
  detail: string,
  scope: BeikeUserScope,
): void {
  if (!signal.retryable || !signal.kind) return;
  const cooldown = beikeRuntimeFor(scope).cooldown;
  const wasActive = cooldown.remainingMs() > 0;
  cooldown.activate(signal.cooldownMs, signal.kind);
  if (!wasActive) {
    writeAudit("beike.cooldownStarted", { action, kind: signal.kind, cooldownMs: signal.cooldownMs });
    log("warn", "beike_cooldown_started", { action, kind: signal.kind, cooldownMs: signal.cooldownMs, detail: detail.slice(0, 160) });
  }
  recordDependency("beike", "degraded", "贝壳数据服务触发临时限流，当前用户账号已进入冷却");
  incCounter("agent_dependency_cooldown_started_total", { dependency: "beike", reason: signal.kind });
}

async function beikeCommand(action: string, args: string[]): Promise<BeikeOutcome> {
  let scope: BeikeUserScope;
  try {
    scope = currentBeikeUserScope();
  } catch (err) {
    return { ok: false, action, error: err instanceof Error ? err.message : String(err) };
  }
  const runtime = beikeRuntimeFor(scope);
  try {
    // 认证失败后只短路当前用户：其他用户仍可使用各自独立的凭证与登录态。
    if (currentBeikeLoginGate(scope)) return await beikeAuthOutcome(action, scope);
    // 限流是当前账号级状态，不能影响其他用户。
    if (runtime.cooldown.remainingMs() > 0) return await beikeCooldownOutcome(action, scope);
    const { path: bin } = await ensureBeike(scope);
    // 全局并发 1 + 当前用户 1.5 秒启动间隔；进程级异常仍由 CircuitBreaker 兜底。
    const r = await beikeBreaker.run(() => runBeikeThrottled(bin, args, BEIKE_RUN_TIMEOUT_MS, scope));
    if (r.code === 0) {
      const parsed = parseBeikeJson(r.stdout);
      if (parsed.ok) {
        // CLI 可能以 exit 0 返回业务失败 JSON（例如后端工具名升级）。
        const businessError = beikeBusinessError(parsed.data);
        if (businessError) {
          if (isBeikeAuthFailure(businessError)) return await beikeAuthOutcome(action, scope);
          const signal = classifyBeikeFailure(businessError);
          incCounter("agent_external_dependency_calls_total", { dependency: "beike", status: "error" });
          if (signal.retryable) {
            activateBeikeCooldown(action, signal, businessError, scope);
            const retryAfterMs = runtime.cooldown.remainingMs();
            return {
              ok: false,
              action,
              failureKind: signal.kind ?? "temporary_unavailable",
              retryAfterMs,
              cooldownActive: true,
              error: `房源数据服务暂时繁忙，系统已暂停当前用户的同源查询。请等待约 ${Math.max(1, Math.ceil(retryAfterMs / 1000))} 秒后再试。`,
            };
          }
          recordDependency("beike", "degraded", "贝壳 CLI 返回业务错误");
          return { ok: false, action, error: businessError };
        }
        runtime.cooldown.reset();
        runtime.credentialVerified = true;
        recordDependency("beike", "ok", "贝壳 CLI 调用正常");
        incCounter("agent_external_dependency_calls_total", { dependency: "beike", status: "success" });
        return { ok: true, action, data: parsed.data };
      }
      // 纯文本输出（非 JSON）：对模型来说文本本身就是可读结果。
      if (isBeikeAuthFailure(parsed.raw)) return await beikeAuthOutcome(action, scope);
      runtime.cooldown.reset();
      runtime.credentialVerified = true;
      recordDependency("beike", "ok", "贝壳 CLI 调用正常");
      incCounter("agent_external_dependency_calls_total", { dependency: "beike", status: "success" });
      return { ok: true, action, data: { text: parsed.raw.slice(0, 6_000) } };
    }
    if (isBeikeAuthFailure(`${r.stderr}\n${r.stdout}`)) return await beikeAuthOutcome(action, scope);
    incCounter("agent_external_dependency_calls_total", { dependency: "beike", status: "error" });
    // CLI 版本过低（-32001）：下载执行代码必须由用户显式确认。
    if (/CLI_UPGRADE_REQUIRED|版本过低|-32001/i.test(r.stderr + r.stdout)) {
      writeAudit("beike.upgradeDeclined", { action, current: saved.beikeVersion ?? "" });
      const cur = saved.beikeVersion || "未知";
      return {
        ok: false,
        action,
        error: `贝壳 CLI 版本过低（当前 v${cur}，官方要求升级后使用）。` +
          `请到「找房工具」面板手动点击「安装 CLI」完成升级后再重试；` +
          `agentatlas 不会在后台自动下载并执行新版本程序。`,
      };
    }
    const detail = (r.stderr || r.stdout || "无输出").trim().slice(-500);
    const signal = classifyBeikeFailure(detail);
    if (signal.retryable) {
      activateBeikeCooldown(action, signal, detail, scope);
      const retryAfterMs = runtime.cooldown.remainingMs();
      return {
        ok: false,
        action,
        failureKind: signal.kind ?? "temporary_unavailable",
        retryAfterMs,
        cooldownActive: true,
        error: `房源数据服务暂时繁忙，系统已暂停当前用户的同源查询。请等待约 ${Math.max(1, Math.ceil(retryAfterMs / 1000))} 秒后再试。`,
      };
    }
    recordDependency("beike", "degraded", "贝壳 CLI 返回错误");
    return {
      ok: false,
      action,
      error: `贝壳查询失败（beike ${args[0]} ${args[1]}）：${detail}`,
    };
  } catch (err) {
    if (err instanceof CircuitOpenError) {
      runtime.cooldown.activate(err.retryAfterMs, "temporary_unavailable");
      return await beikeCooldownOutcome(action, scope);
    }
    const text = err instanceof Error ? err.message : String(err);
    const signal = classifyBeikeFailure(text);
    if (signal.retryable) {
      activateBeikeCooldown(action, signal, text, scope);
      return await beikeCooldownOutcome(action, scope);
    }
    recordDependency("beike", "down", "贝壳 CLI 不可用");
    incCounter("agent_external_dependency_calls_total", { dependency: "beike", status: "error" });
    return { ...unavailableJSON(err), ok: false, action, error: text } as BeikeOutcome;
  }
}

export type HouseMode = "buy" | "rent";

/** 找房搜索：beike buy|rent search -c 城市 -q 查询 [--house-type second|new] */
export function houseSearch(mode: HouseMode, city: string, query: string, houseType?: "second" | "new"): Promise<BeikeOutcome> {
  const args = [mode === "rent" ? "rent" : "buy", "search", "-c", city || "北京", "-q", query];
  if (houseType && mode !== "rent") args.push("--house-type", houseType);
  return beikeCommand("search", args);
}

/** 详情 / 户型图物料：beike buy|rent detail|material -c 城市 --id 房源ID [-t house|newhouse] */
export function houseInfo(
  mode: HouseMode,
  info: "detail" | "material",
  city: string,
  id: string,
  houseType?: "house" | "newhouse"
): Promise<BeikeOutcome> {
  const args = [mode, info === "detail" ? "detail" : "material", "-c", city, "--id", id];
  if (houseType && mode === "buy") args.push("-t", houseType);
  return beikeCommand(info, args);
}

/** 小区评测 / 板块评测：beike buy|rent resblock|plate -c 城市 -q 名称 */
export function houseArea(mode: HouseMode, area: "resblock" | "plate", city: string, query: string): Promise<BeikeOutcome> {
  return beikeCommand(area, [mode, area, "-c", city, "-q", query]);
}

/** 地名消歧：beike buy resolve -q 待消歧文本 [-c 城市] */
export function houseResolve(query: string, city?: string): Promise<BeikeOutcome> {
  const args = ["buy", "resolve", "-q", query];
  if (city) args.push("-c", city);
  return beikeCommand("resolve", args);
}

/** 行情类：beike buy|rent market / buy sold|rank|school|district / beike policy search */
export function houseMarket(
  action: "market" | "sold" | "rank" | "school" | "district" | "policy",
  mode: HouseMode,
  city: string,
  query: string,
  rankType?: "house" | "resblock"
): Promise<BeikeOutcome> {
  if (action === "policy") return beikeCommand("policy", ["policy", "search", "-c", city, "-q", query || city]);
  if (action === "rank") {
    const args = ["buy", "rank", "-c", city];
    if (rankType) args.push("--rank-type", rankType);
    return beikeCommand("rank", args);
  }
  return beikeCommand(action, [mode, action, "-c", city, "-q", query]);
}

/** 经纪人检索 / 详情：beike buy|rent agent / rent agent-detail；contact 前置 reasons 模拟生成 */
export function houseAgents(
  mode: HouseMode,
  action: "search" | "detail",
  city: string,
  query: string,
  agentUcid?: string
): Promise<BeikeOutcome> {
  if (action === "detail") {
    // 只有租赁方向有 agent-detail；详情必须用真实经纪人 ID
    if (mode === "rent") return beikeCommand("agent-detail", ["rent", "agent-detail", "-c", city, "--id", String(agentUcid ?? "")]);
    return beikeCommand("agent-detail", ["buy", "agent-detail", "-c", city, "--id", String(agentUcid ?? "")]);
  }
  return beikeCommand("agent", [mode, "agent", "-c", city, "-q", query]);
}

/** 获取经纪人的企微加微二维码（对外动作 → hitl 审批后才会执行） */
export function houseContact(mode: HouseMode, city: string, agentUcid: string, reason: string, biz?: string): Promise<BeikeOutcome> {
  const args = [mode, "contact", "-c", city, "--agent-ucid", String(agentUcid), "--reason", reason];
  if (mode === "buy" && biz) args.push("--biz", biz);
  return beikeCommand("contact", args);
}

/** 预约带看（对外动作 → hitl 审批后才会执行）：beike rent appoint --house-id --date [--start --end] */
export function houseAppoint(houseId: string, date: string, start?: string, end?: string): Promise<BeikeOutcome> {
  const args = ["rent", "appoint", "--house-id", String(houseId), "--date", date];
  if (start) args.push("--start", start);
  if (end) args.push("--end", end);
  return beikeCommand("appoint", args);
}

// 区位 geocode / 地图组装见 estate-geo.ts（这里再导出，调用方不用改）
export {
  GEOCODE_LIMITS, geocodeAddress, buildMapLinks, searchLinks, buildCompareMap,
  type GeocodePoint,
} from "./estate-geo.js";
