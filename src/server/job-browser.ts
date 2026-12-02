/**
 * job-browser.ts — 求职 Agent 的内置采集与登录执行器
 * ============================================================
 * 直接驱动系统 Chrome/Edge，内置四平台搜索、列表解析、详情补全与持久登录态；
 * 不再查找外部 skill、Python 或脚本目录。所有浏览器操作串行并加入站点间冷却。
 */
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { JOB_BROWSER_HEADLESS, browserDisplayName, browserLaunchArgs, findBrowserExecutable } from "./browser-runtime.js";
import { parseNativeCard, parseZhilianRecords, readZhilianVueRecords } from "./job-cards.js";
import { inferCardCandidates, normalizeSelector, readCandidateCards, readCardsFromSelector, type RawJobCard } from "./job-dom.js";
import { loadJobSelectorRuntime, type JobSelectorRuntime } from "./job-selectors.js";
import {
  JOB_CITY_CODES, JOB_PLATFORM_LABELS, applyCollectionFilters, detectOutsourcing,
  parseWorkHours, parseWorkRest, scoreJob,
  type CollectionFilterOutcome, type JobPlatform, type JobRecord, type JobSearchProfile,
} from "./job-model.js";
import { checkJobListHealth } from "./job-health.js";
import { attachJobLivePage, beginJobLive, endJobLive, getJobLivePage, updateJobLive } from "./job-live.js";
import { applyBrowserUserAction, type BrowserUserAction } from "./browser-input.js";
import { assertAllowedHttpUrl } from "../url-guard.js";
import { cleanJd } from "./job-jdtext.js";
import { userContextOrLocal } from "./middleware/user-context.js";
import { isPostgresBackend } from "./persistence/postgres.js";

const PROFILE_DIR_NAME = ".profile";
const NAV_TIMEOUT_MS = 30_000;
const MIN_NAV_GAP_MS = 2_000;
const NAV_JITTER_MS = 1_500;
const COOL_EVERY_NAV = 8;
const COOL_DELAY_MS = 7_000;
const PLATFORM_GAP_MS = 4_000;
const DETAIL_TEXT_LIMIT = 20_000;
const LOGIN_TIMEOUT_MS = 4 * 60_000 + 30_000;
/** 求职浏览器视口；无头模式的截图与点击坐标按这个尺寸换算，改动需同步前端。 */
const JOB_BROWSER_VIEWPORT = { width: 1400, height: 900 } as const;
const USER_ACTION_SETTLE_MS = 450;
/** 保留旧导出名，判定逻辑统一在 browser-runtime（前端内嵌画面开关同源）。 */
export const JOB_HEADLESS = JOB_BROWSER_HEADLESS;

let operationQueue: Promise<unknown> = Promise.resolve();
let lastNavigationAt = 0;
let navigationCount = 0;

class PlatformBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlatformBlockedError";
  }
}

/**
 * 必须登录才有可用数据的平台：未登录时 BOSS 薪资全部为空、智联薪资显示 `**-**`，
 * 采出来的分数和排序都不可信，所以预检不通过就不该开跑。
 */
const REQUIRED_LOGIN: readonly JobPlatform[] = ["boss", "zhilian"];

/** 各平台未登录时会缺什么——预检报告里用来说明「为什么值得先登录」。 */const LOGIN_VALUE_HINT: Record<JobPlatform, string> = {
  boss: "未登录时薪资全部为空，部分岗位不出现",
  zhilian: "未登录时薪资显示为 **-**，字段大量缺失",
  liepin: "未登录时字段不全，且易触发短信验证",
  job51: "未登录也有大部分字段，登录后更完整",
};

/**
 * 各站点「必须登录才能访问」的探针页：(探针 URL, 未登录时会被踢去的特征)。
 *
 * 这是唯一可靠的登录判据。cookie 可能是过期残留——服务端已失效但浏览器仍存着，
 * 只看 cookie 会把未登录误判成已登录（上游 2026-11-20 实测记录）。
 */
const LOGIN_PROBE: Record<JobPlatform, { url: string; kickMarker: string }> = {
  boss: { url: "https://www.zhipin.com/web/geek/recommend", kickMarker: "/web/user" },
  zhilian: { url: "https://i.zhaopin.com/resume/", kickMarker: "passport.zhaopin.com" },
  job51: { url: "https://i.51job.com/resume/resume_list.php", kickMarker: "/in/missing" },
  liepin: { url: "https://c.liepin.com/", kickMarker: "loginBackUrl" },
};

/** 各站点主域：用来确认探针后仍停在该站，而不是被重定向到别处。 */
const SITE_HOST: Record<JobPlatform, string> = {
  boss: "zhipin.com",
  zhilian: "zhaopin.com",
  job51: "51job.com",
  liepin: "liepin.com",
};

/** 单个平台的登录探针超时与等待时间。 */
const LOGIN_PROBE_TIMEOUT_MS = 20_000;
const LOGIN_PROBE_SETTLE_MS = 2_500;
/**
 * 浏览器启动超时：launchPersistentContext 不传 timeout 会无限等。
 * 真实事故：容器内 Chrome 冷启动卡住 → 预检永远进不去、实时画面没有页面可截、
 * job_collect 永不返回，用户只看到「登录预检中」+ 空白画面，最后反代超时断流。
 * 宁可 45 秒后明确报「启动超时」，也不要挂死整条会话。
 */
const BROWSER_LAUNCH_TIMEOUT_MS = 45_000;

export interface JobLoginStatus {
  /** 逐平台登录态；探针失败（超时/网络错误）按未登录处理，宁可让用户确认一次。 */
  platforms: Record<string, boolean>;
  /** 必须登录却未登录的平台。 */
  needsLogin: JobPlatform[];
  /** 逐平台的可读说明。 */
  details: string[];
}

/**
 * 逐平台探测登录态（访问需登录页面，看是否被踢回登录页）。
 *
 * 只应在采集开始前调用：每个平台都会导航一次，属于额外请求，不要放进循环里。
 * 探针异常不抛错——网络抖动时按「未登录」处理，由调用方决定是否中止。
 */
export async function checkJobLoginStatus(
  dataDir: string,
  platforms: readonly JobPlatform[],
): Promise<JobLoginStatus> {
  if (!platforms.length) return { platforms: {}, needsLogin: [], details: [] };
  return withPersistentBrowser(dataDir, JOB_HEADLESS, async (context) => {
    const page = context.pages()[0] ?? await context.newPage();
    attachJobLivePage(page); // 预检探针也进实时画面：用户能看到「在检查哪个平台」
    const result: Record<string, boolean> = {};
    const details: string[] = [];
    for (const platform of platforms) {
      const probe = LOGIN_PROBE[platform];
      let loggedIn = false;
      // 状态文字必须逐平台推进：预检要跑 1-2 分钟（4 平台 × 探针 20s + 间隔），
      // 只写死「登录预检中」时用户以为卡死（真实反馈）。
      updateJobLive({
        platform: JOB_PLATFORM_LABELS[platform],
        message: `登录预检：检查 ${JOB_PLATFORM_LABELS[platform]}`,
      });
      try {
        // 这里**不能**再 enqueue：withPersistentBrowser 已经在外层占住了串行队列，
        // 内部再排队会等一个永远不结束的 promise —— 外层等内层、内层等外层，
        // 登录预检永久停在第一个平台（真实事故：状态一直「登录预检：检查 BOSS直聘」，
        // 画面停在 about:blank，采集永不返回）。队列保证已由外层 enqueue 提供。
        await page.goto(probe.url, { waitUntil: "domcontentloaded", timeout: LOGIN_PROBE_TIMEOUT_MS });
        await page.waitForTimeout(LOGIN_PROBE_SETTLE_MS);
        const current = (page.url() ?? "").toLowerCase();
        // 先判风控：探针撞上安全验证页（BOSS _security_check、EdgeOne 安全验证等）
        // 时，登录态根本没被检查——既不能算已登录，也不能按「未登录」教模型去
        // 反复重试（真实事故：登录成功后预检仍报 needsLogin，模型连环重试采集，
        // 每次导航都在加深风控怀疑）。此时按「blocked」单独返回，让调用方提示
        // 用户先过验证，而不是重试登录。
        const verifyHit = await pageBlockedReason(page);
        if (verifyHit) {
          result[platform] = false;
          details.push(`${JOB_PLATFORM_LABELS[platform]}被安全验证拦截（${verifyHit}）：请在「登录窗口/右侧画面」完成验证后重试，不是登录态失效`);
          await sleep(PLATFORM_GAP_MS);
          continue;
        }
        if (!current || !current.includes(SITE_HOST[platform])) {
          loggedIn = false;
        } else {
          // 被踢到 probe.kickMarker 说明未登录；停在站内其它页面说明登录有效
          loggedIn = !current.includes(probe.kickMarker.toLowerCase());
        }
      } catch {
        loggedIn = false;
      }
      result[platform] = loggedIn;
      if (!loggedIn) {
        details.push(`${JOB_PLATFORM_LABELS[platform]}未登录：${LOGIN_VALUE_HINT[platform]}`);
      }
      await sleep(PLATFORM_GAP_MS);
    }
    const needsLogin = platforms.filter(
      (platform) => REQUIRED_LOGIN.includes(platform) && result[platform] !== true,
    );
    return { platforms: result, needsLogin: [...needsLogin], details };
  });
}

/** 诊断和采集共用的列表页地址；平台顺序不影响调用方。 */
export function jobSearchUrl(platform: JobPlatform, city: JobSearchProfile["city"], keyword: string, pageNo = 1): string {
  if (platform === "boss") {
    return `https://www.zhipin.com/web/geek/jobs?query=${encodeURIComponent(keyword)}&city=${JOB_CITY_CODES.boss[city]}&page=${pageNo}`;
  }
  if (platform === "zhilian") {
    return `https://www.zhaopin.com/sou/jl${JOB_CITY_CODES.zhilian[city]}/p${pageNo}?kw=${encodeURIComponent(keyword)}`;
  }
  if (platform === "job51") {
    return `https://we.51job.com/pc/search?jobArea=${JOB_CITY_CODES.job51[city]}&keyword=${encodeURIComponent(keyword)}&searchType=2&pageNum=${pageNo}`;
  }
  return `https://www.liepin.com/zhaopin/?key=${encodeURIComponent(keyword)}&dq=${JOB_CITY_CODES.liepin[city]}&currentPage=${pageNo - 1}`;
}

function enqueue<T>(action: () => Promise<T>): Promise<T> {
  const run = operationQueue.then(action, action);
  operationQueue = run.then(() => undefined, () => undefined);
  return run;
}

export function getJobBrowserInfo(): { available: boolean; name: string; executable: string; error: string } {
  const executable = findBrowserExecutable();
  return {
    available: Boolean(executable),
    name: executable ? browserDisplayName(executable) : "",
    executable: executable ?? "",
    error: executable ? "" : "未找到 Chrome / Edge / Chromium；可设置 BROWSER_USE_EXECUTABLE_PATH",
  };
}

/**
 * 浏览器登录态目录。
 * 文件后端保持旧的 .profile 路径；PostgreSQL 多用户模式必须按 userId 分目录，
 * 否则用户 A 扫码登录后，用户 B 会直接复用同一份 Cookie。
 * 目录名使用 SHA-256 摘要而不是原始 userId，避免路径注入并减少身份信息落盘。
 */
export function jobBrowserProfileDir(
  dataDir: string,
  userId: string,
  isolateByUser: boolean,
): string {
  const root = join(dataDir, PROFILE_DIR_NAME);
  if (!isolateByUser) return root;
  const digest = createHash("sha256").update(userId).digest("hex").slice(0, 32);
  return join(root, `u-${digest}`);
}

export function currentJobBrowserProfileDir(dataDir: string): string {
  return jobBrowserProfileDir(dataDir, userContextOrLocal().userId, isPostgresBackend());
}

export async function withPersistentBrowser<T>(
  dataDir: string,
  headless: boolean,
  action: (context: BrowserContext) => Promise<T>,
): Promise<T> {
  return enqueue(async () => {
    const executable = findBrowserExecutable();
    if (!executable) throw new Error(getJobBrowserInfo().error);
    const dir = currentJobBrowserProfileDir(dataDir);
    await fsp.mkdir(dir, { recursive: true });
    const { chromium } = await import("playwright-core");
    // 外层超时必须自己兜：playwright 的 launch timeout 覆盖不到「等 profile 锁」
    // 这类挂起（实测：残留进程占着 SingletonLock 时 launch 会一直等，45s 的
    // launch timeout 不触发，整条采集就永久「启动采集浏览器中」）。
    // 这里用 Promise.race 保证无论卡在哪个内部步骤，都能以明确错误结束。
    let timer: NodeJS.Timeout | undefined;
    const context = await Promise.race([
      chromium.launchPersistentContext(dir, {
        executablePath: executable,
        headless,
        locale: "zh-CN",
        // 无头容器用固定视口保证截图与点击坐标一致；桌面可见窗口用原生窗口尺寸，
        // 不能把 1400×900 的模拟视口套进用户最大化后的窗口（页面内缩 + 右侧留白，
        // 也是窗口反复「内缩-恢复」的视觉来源）。
        viewport: headless ? JOB_BROWSER_VIEWPORT : null,
        acceptDownloads: false,
        args: browserLaunchArgs(["--disable-blink-features=AutomationControlled"]),
        timeout: BROWSER_LAUNCH_TIMEOUT_MS,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`浏览器启动超时：${BROWSER_LAUNCH_TIMEOUT_MS / 1000} 秒内没有完成（profile 目录可能被残留进程占用，或容器资源不足）`)),
          BROWSER_LAUNCH_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    // EdgeOne（智联）等风控不只看 UA，还探测 navigator.webdriver 与 window.chrome
    // 等运行时痕迹 —— 仅靠 --disable-blink-features=AutomationControlled 在无头
    // 模式下不够（真实事故：验证框点了永远转圈）。启动后对后续所有页面注入
    // 一次性抹平脚本；不注入任何网络/采集行为，只改指纹可见性。
    await context.addInitScript(`
      Object.defineProperty(Navigator.prototype, "webdriver", { get: () => undefined, configurable: true });
      if (!window.chrome) Object.defineProperty(window, "chrome", { value: { runtime: {} }, configurable: true });
      Object.defineProperty(Navigator.prototype, "languages", { get: () => ["zh-CN", "zh", "en"], configurable: true });
      Object.defineProperty(Navigator.prototype, "plugins", { get: () => [1, 2, 3, 4, 5], configurable: true });
    `).catch(() => {});
    try {
      return await action(context);
    } finally {
      await context.close().catch(() => {});
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function humanPause(): Promise<void> {
  const now = Date.now();
  const gap = MIN_NAV_GAP_MS + Math.floor(Math.random() * NAV_JITTER_MS);
  const wait = Math.max(0, lastNavigationAt + gap - now);
  if (wait) await sleep(wait);
  navigationCount += 1;
  if (navigationCount % COOL_EVERY_NAV === 0) await sleep(COOL_DELAY_MS);
  lastNavigationAt = Date.now();
}

export async function goto(page: Page, url: string, settleMs = 2_000): Promise<void> {
  await humanPause();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
  if (settleMs) await page.waitForTimeout(settleMs);
}

/**
 * 用户在右侧画面地址栏手动导航（与采集/登录共用同一页面）。
 * 直连 page 而不走 enqueue：整个采集批次都占着队列，排队会等到采集结束才生效，
 * 失去「手动导航」的意义。共享 humanPause 风控节奏；采集中的平台批次被这次导航
 * 打断只会变成该平台的警告（可接受降级）。URL 过统一 SSRF 防线 —— 服务端浏览
 * 器替用户访问内网地址是真实的 SSRF 读取向量。
 */
export async function navigateJobLivePage(rawUrl: string): Promise<string> {
  const url = assertAllowedHttpUrl(rawUrl, false).href;
  const page = getJobLivePage();
  if (!page) throw new Error("当前没有正在进行的采集或登录，没有可导航的页面");
  await goto(page, url, 1_500);
  return url;
}

/**
 * 用户在求职登录/采集画面里手动操作（短信验证码、扫码确认、站点安全验证）。
 * 与 navigateJobLivePage 一样直连 page、不进全局采集队列：登录流程本身占着队列，
 * 排队会让所有输入等到登录超时之后才生效，等于登录窗口不可用（Docker 部署的真实故障）。
 */
export async function operateJobLivePage(input: BrowserUserAction): Promise<void> {
  const page = getJobLivePage();
  if (!page) throw new Error("当前没有正在进行的登录或采集，无法操作浏览器");
  // 无头模式固定视口；有头窗口尺寸由用户决定，坐标校验必须用真实视口，
  // 否则本地把窗口放大/缩小后所有点击都会被判「超出画面范围」。
  const viewport = page.viewportSize()
    ?? await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  await applyBrowserUserAction(page, input, viewport);
  updateJobLive({ message: "正在接收手动操作" });
  await sleep(USER_ACTION_SETTLE_MS);
}

function blockedReason(url: string): string {
  const value = url.toLowerCase();
  if (value.includes("_security_check")) return "BOSS 安全校验";
  if (value.includes("safe.liepin.com") || value.includes("verifysms")) return "猎聘短信验证";
  if (value.includes("captcha") || value.includes("verify")) return "站点验证码";
  return "";
}

export async function pageBlockedReason(page: Page): Promise<string> {
  const fromUrl = blockedReason(page.url());
  if (fromUrl) return fromUrl;
  const title = await page.title().catch(() => "");
  if (/security verification|安全验证|验证连接安全性/i.test(title)) return "站点安全验证";
  // BOSS 虚拟列表会周期性重渲染；等待过久会让随后读到的卡片引用失效。
  const body = await page.locator("body").innerText({ timeout: 300 }).catch(() => "");
  if (/正在验证连接安全性|请勾选下方复选框|安全验证|访问验证/i.test(body.slice(0, 1_000))) return "站点安全验证";
  return "";
}

/** 人机验证等待窗口：出现验证页后等用户在右侧画面手动点击，通过后自动续采。 */
const HUMAN_VERIFY_WAIT_MS = 120_000;
const HUMAN_VERIFY_POLL_MS = 3_000;

export async function waitForHumanVerification(page: Page, platform: JobPlatform): Promise<boolean> {
  const label = JOB_PLATFORM_LABELS[platform];
  const deadline = Date.now() + HUMAN_VERIFY_WAIT_MS;
  updateJobLive({ message: `${label}人机验证：请在右侧画面点击“确认您是真人”，通过后自动续采（2 分钟内有效）` });
  while (Date.now() < deadline) {
    await page.waitForTimeout(HUMAN_VERIFY_POLL_MS);
    if (!(await pageBlockedReason(page))) {
      updateJobLive({ message: `${label}验证已通过，继续采集` });
      await page.waitForTimeout(1_500);
      return true;
    }
  }
  updateJobLive({ message: `${label}等待人机验证超时` });
  return false;
}

/** 采集/详情统一入口：被拦时先进等待窗口，验证通过返回 true 续采，超时抛 PlatformBlockedError。 */
export async function assertCollectionPassable(page: Page, platform: JobPlatform, label: string): Promise<boolean> {
  const blocked = await pageBlockedReason(page);
  if (!blocked) return true;
  const passed = await waitForHumanVerification(page, platform);
  if (passed) return true;
  throw new PlatformBlockedError(`${label}：${blocked}（等待人工验证超时）`);
}

export interface NativePageRead {
  jobs: JobRecord[];
  cardCount: number;
  selector: string;
}

export interface NativeCandidateCheck {
  selector: string;
  cardCount: number;
  parsed: number;
  titleRate: number;
  linkRate: number;
  salaryRate: number;
  verified: boolean;
  sample: string;
  jobs: JobRecord[];
}

function parseRawCards(platform: JobPlatform, cards: readonly RawJobCard[], direction: string): JobRecord[] {
  return cards.map((card) => parseNativeCard(platform, card, direction)).filter((job): job is JobRecord => Boolean(job));
}

/** 读单页岗位；不在此处做自愈，诊断与采集共用这一份解析口径。 */
export async function inspectNativeJobPage(
  page: Page,
  runtime: JobSelectorRuntime,
  platform: JobPlatform,
  direction: string,
  overrideSelector = "",
): Promise<NativePageRead> {
  const read = await readCandidateCards(page, runtime, platform, overrideSelector);
  let jobs = parseRawCards(platform, read.cards, direction);
  if (platform === "zhilian") {
    const records = await readZhilianVueRecords(page, runtime.candidates(platform, "vue_host")).catch(() => []);
    const fromVue = parseZhilianRecords(records, direction);
    if (fromVue.length) jobs = fromVue;
  }
  if (platform === "boss" && jobs.length && jobs.filter((job) => job.salary).length < jobs.length * 0.6) {
    // BOSS 虚拟列表会重渲染；整批/大面积读空薪资时，重新取元素再解析一次。
    const fresh = await readCandidateCards(page, runtime, platform, overrideSelector || read.selector);
    const rescued = parseRawCards(platform, fresh.cards, direction);
    if (rescued.length && !jobs.some((job) => job.salary)) jobs = rescued;
    else {
      const byKey = new Map(rescued.map((job) => [`${job.title}|${job.company}`, job]));
      jobs = jobs.map((job) => ({ ...job, salary: job.salary || byKey.get(`${job.title}|${job.company}`)?.salary || "" }));
    }
  }
  return { jobs, cardCount: read.cards.length, selector: read.selector };
}

/** 推断并验证卡片候选；只有卡片数、标题和链接达到门槛才标记 verified。 */
export async function inferNativeCardCandidates(
  page: Page,
  runtime: JobSelectorRuntime,
  platform: JobPlatform,
  direction: string,
): Promise<NativeCandidateCheck[]> {
  const inferred = await inferCardCandidates(page, { requireLinks: platform !== "zhilian" });
  const output: NativeCandidateCheck[] = [];
  for (const candidate of inferred) {
    const cards = await readCardsFromSelector(page, candidate.selector, runtime, platform).catch(() => []);
    const jobs = parseRawCards(platform, cards, direction);
    const parsed = jobs.length;
    const titleRate = parsed ? jobs.filter((job) => Boolean(job.title)).length / parsed : 0;
    const linkRate = parsed ? jobs.filter((job) => Boolean(job.applyUrl)).length / parsed : 0;
    const salaryRate = parsed ? jobs.filter((job) => Boolean(job.salary)).length / parsed : 0;
    output.push({
      selector: candidate.selector,
      cardCount: cards.length,
      parsed,
      titleRate: Math.round(titleRate * 1000) / 1000,
      linkRate: Math.round(linkRate * 1000) / 1000,
      salaryRate: Math.round(salaryRate * 1000) / 1000,
      verified: cards.length >= 3 && titleRate >= 0.6 && (platform === "zhilian" || linkRate >= 0.6),
      sample: candidate.sample,
      jobs,
    });
  }
  return output.sort((left, right) => Number(right.verified) - Number(left.verified) || right.titleRate - left.titleRate || right.parsed - left.parsed);
}

async function recoverPageJobs(
  page: Page,
  runtime: JobSelectorRuntime,
  platform: JobPlatform,
  direction: string,
): Promise<{ read: NativePageRead; selector: string } | null> {
  const candidates = await inferNativeCardCandidates(page, runtime, platform, direction).catch(() => []);
  const best = candidates.find((candidate) => candidate.verified);
  if (!best?.jobs.length) return null;
  if (normalizeSelector(best.selector) === normalizeSelector(runtime.primary(platform, "card"))) return null;
  runtime.overrideInMemory(platform, "card", [best.selector]);
  const read = await inspectNativeJobPage(page, runtime, platform, direction, best.selector);
  return { read, selector: best.selector };
}

async function pageLooksEmpty(page: Page): Promise<boolean> {
  const text = await page.locator("body").innerText({ timeout: 300 }).catch(() => "");
  return /暂无(?:相关|匹配)?(?:职位|岗位)|没有找到(?:相关|匹配)?(?:职位|岗位)|未找到(?:相关|匹配)?(?:职位|岗位)|换个关键词|搜索结果为空/i.test(text.slice(0, 2_000));
}

type PlatformBatch = { jobs: JobRecord[]; warnings: string[] };

async function readPageForCollection(
  page: Page,
  runtime: JobSelectorRuntime,
  platform: JobPlatform,
  direction: string,
): Promise<{ read: NativePageRead; recovered: string; noResults: boolean }> {
  let read = await inspectNativeJobPage(page, runtime, platform, direction);
  const health = checkJobListHealth(platform, read.jobs, read.cardCount, { linkless: platform === "zhilian" });
  if (health.verdict === "OK") return { read, recovered: "", noResults: false };
  if (!read.jobs.length && !read.cardCount && await pageLooksEmpty(page)) {
    return { read, recovered: "", noResults: true };
  }
  const recovered = await recoverPageJobs(page, runtime, platform, direction);
  if (recovered) read = recovered.read;
  return { read, recovered: recovered?.selector ?? "", noResults: false };
}

function recoveryWarning(platform: JobPlatform, selector: string, count: number): string {
  return `${JOB_PLATFORM_LABELS[platform]}检测到结构变化，已用临时选择器 ${selector} 救回 ${count} 条；请运行「诊断并修复」固化`;
}

async function collectBoss(page: Page, runtime: JobSelectorRuntime, profile: JobSearchProfile, pages: number): Promise<PlatformBatch> {
  const city = JOB_CITY_CODES.boss[profile.city];
  const found: JobRecord[] = [];
  const warnings: string[] = [];
  for (const keyword of profile.keywords) {
    for (let pageNo = 1; pageNo <= pages; pageNo += 1) {
      const url = `https://www.zhipin.com/web/geek/jobs?query=${encodeURIComponent(keyword)}&city=${city}&page=${pageNo}`;
      await goto(page, url, 2_500);
      if (!(await assertCollectionPassable(page, "boss", "BOSS直聘"))) return { jobs: found, warnings };
      const read = await readPageForCollection(page, runtime, "boss", keyword);
      if (read.recovered && !warnings.some((item) => item.includes("临时选择器"))) {
        warnings.push(recoveryWarning("boss", read.recovered, read.read.jobs.length));
      }
      if (read.noResults) {
        warnings.push("BOSS直聘返回 0 条（页面显示无匹配岗位）");
        break;
      }
      if (!read.read.jobs.length) {
        if (!found.length) throw new PlatformBlockedError("BOSS直聘未登录、列表为空或结构未识别，请先登录并运行结构诊断");
        break;
      }
      found.push(...read.read.jobs);
      if (read.read.cardCount < 3) break;
    }
  }
  return { jobs: found, warnings };
}

async function collectZhilian(page: Page, runtime: JobSelectorRuntime, profile: JobSearchProfile, pages: number): Promise<PlatformBatch> {
  const jl = JOB_CITY_CODES.zhilian[profile.city];
  const found: JobRecord[] = [];
  const warnings: string[] = [];
  for (const keyword of profile.keywords) {
    for (let pageNo = 1; pageNo <= pages; pageNo += 1) {
      await goto(page, `https://www.zhaopin.com/sou/jl${jl}/p${pageNo}?kw=${encodeURIComponent(keyword)}`, 2_500);
      await assertCollectionPassable(page, "zhilian", "智联招聘");
      const read = await readPageForCollection(page, runtime, "zhilian", keyword);
      if (read.recovered && !warnings.some((item) => item.includes("临时选择器"))) {
        warnings.push(recoveryWarning("zhilian", read.recovered, read.read.jobs.length));
      }
      if (read.noResults) {
        warnings.push("智联招聘返回 0 条（页面显示无匹配岗位）");
        break;
      }
      if (!read.read.jobs.length) break;
      found.push(...read.read.jobs);
      if (read.read.jobs.length < 3) break;
    }
  }
  return { jobs: found, warnings };
}

async function collect51Job(page: Page, runtime: JobSelectorRuntime, profile: JobSearchProfile, pages: number): Promise<PlatformBatch> {
  const city = JOB_CITY_CODES.job51[profile.city];
  const found: JobRecord[] = [];
  const warnings: string[] = [];
  for (const keyword of profile.keywords) {
    for (let pageNo = 1; pageNo <= pages; pageNo += 1) {
      await goto(page, `https://we.51job.com/pc/search?jobArea=${city}&keyword=${encodeURIComponent(keyword)}&searchType=2&pageNum=${pageNo}`, 2_500);
      await assertCollectionPassable(page, "job51", "前程无忧");
      const read = await readPageForCollection(page, runtime, "job51", keyword);
      if (read.recovered && !warnings.some((item) => item.includes("临时选择器"))) {
        warnings.push(recoveryWarning("job51", read.recovered, read.read.jobs.length));
      }
      if (read.noResults) {
        warnings.push("前程无忧返回 0 条（页面显示无匹配岗位）");
        break;
      }
      if (!read.read.jobs.length) break;
      found.push(...read.read.jobs);
      if (read.read.jobs.length < 3) break;
    }
  }
  return { jobs: found, warnings };
}

async function collectLiepin(page: Page, runtime: JobSelectorRuntime, profile: JobSearchProfile, pages: number): Promise<PlatformBatch> {
  const dq = JOB_CITY_CODES.liepin[profile.city];
  const found: JobRecord[] = [];
  const warnings: string[] = [];
  for (const keyword of profile.keywords) {
    for (let pageNo = 0; pageNo < pages; pageNo += 1) {
      await goto(page, `https://www.liepin.com/zhaopin/?key=${encodeURIComponent(keyword)}&dq=${dq}&currentPage=${pageNo}`, 2_500);
      await assertCollectionPassable(page, "liepin", "猎聘");
      const read = await readPageForCollection(page, runtime, "liepin", keyword);
      if (read.recovered && !warnings.some((item) => item.includes("临时选择器"))) {
        warnings.push(recoveryWarning("liepin", read.recovered, read.read.jobs.length));
      }
      if (read.noResults) {
        warnings.push("猎聘返回 0 条（页面显示无匹配岗位）");
        break;
      }
      if (!read.read.jobs.length) break;
      found.push(...read.read.jobs);
      if (read.read.cardCount < 3) break;
    }
  }
  return { jobs: found, warnings };
}

function dedupeJobs(jobs: JobRecord[]): JobRecord[] {
  const seen = new Set<string>();
  const output: JobRecord[] = [];
  for (const job of jobs) {
    const key = job.applyUrl || `${job.platform}|${job.title}|${job.company}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(job);
  }
  return output;
}

export interface CollectNativeOptions {
  /** 跳过采集前的登录预检（用户明确接受残缺数据时才用）。 */
  skipLoginCheck?: boolean;
}

export interface CollectNativeResult {
  jobs: JobRecord[];
  warnings: string[];
  login: JobLoginStatus | null;
  filter: CollectionFilterOutcome;
}

export async function collectNativeJobs(
  dataDir: string,
  profile: JobSearchProfile,
  platforms: readonly JobPlatform[],
  pages: number,
  options: CollectNativeOptions = {},
): Promise<CollectNativeResult> {
  // 实时画面从这里开始登记：无头容器里用户只能靠右侧画面/进度知道采集进行到哪。
  // finally 收口保证异常路径也不会留下悬挂的 live 状态。
  // 初始文案先写「启动采集浏览器」：浏览器冷启动在容器里可能要十几秒，
  // 这段时间还没有页面可截，写「登录预检中」会让用户以为预检卡住。
  beginJobLive("collecting", "预检", "启动采集浏览器中");
  let endMessage = "采集结束";
  try {
    // 登录预检单独开一次浏览器会话：采集本身要复用同一登录态，但预检的探针会
    // 把页面导航到「需登录页」，混在采集循环里会污染当前页状态。
    const login = options.skipLoginCheck ? null : await checkJobLoginStatus(dataDir, platforms);
    if (login?.needsLogin.length) {
      // 必需平台未登录：直接中止，不浪费 3-5 分钟去采一批薪资全空的数据
      endMessage = `已中止：${login.needsLogin.map((platform) => JOB_PLATFORM_LABELS[platform]).join("、")}未登录`;
      return {
        jobs: [],
        warnings: [
          ...login.details,
          "未登录时采出来的薪资与排序不可信，已中止。请到「设置 → 插件 → 求职岗位」登录后再采集；确需强采可传 skipLoginCheck。",
        ],
        login,
        filter: { kept: [], droppedIrrelevant: 0, droppedCity: 0, jdCleaned: 0 },
      };
    }
    const result = await withPersistentBrowser(dataDir, JOB_HEADLESS, async (context) => {
      const page = context.pages()[0] ?? await context.newPage();
      attachJobLivePage(page);
      const runtime = await loadJobSelectorRuntime(dataDir);
      const jobs: JobRecord[] = [];
      const warnings: string[] = runtime.warning ? [runtime.warning] : [];
      if (login?.details.length) warnings.push(...login.details);
      for (const platform of platforms) {
        updateJobLive({ platform: JOB_PLATFORM_LABELS[platform], collected: jobs.length, message: "正在采集" });
        try {
          const batch = platform === "boss" ? await collectBoss(page, runtime, profile, pages)
            : platform === "zhilian" ? await collectZhilian(page, runtime, profile, pages)
              : platform === "job51" ? await collect51Job(page, runtime, profile, pages)
                : await collectLiepin(page, runtime, profile, pages);
          jobs.push(...batch.jobs);
          warnings.push(...batch.warnings);
          if (!batch.jobs.length && !batch.warnings.length) warnings.push(`${JOB_PLATFORM_LABELS[platform]}返回 0 条`);
        } catch (err) {
          warnings.push(err instanceof Error ? err.message : String(err));
        }
        updateJobLive({ collected: jobs.length, message: `${JOB_PLATFORM_LABELS[platform]}已采完，休息片刻` });
        await sleep(PLATFORM_GAP_MS);
      }
      // 先过滤（相关性/城市/方向）再打分：避免给注定丢弃的岗位白算分。
      // 过滤同时会清洗 JD，保证快照与 Excel 里不含页面 UI 文案。
      updateJobLive({ message: "过滤与打分中" });
      const filter = applyCollectionFilters(dedupeJobs(jobs), profile);
      if (filter.droppedIrrelevant || filter.droppedCity) {
        warnings.push(
          `过滤掉 ${filter.droppedIrrelevant + filter.droppedCity} 条不相关岗位` +
          `（关键词 ${filter.droppedIrrelevant} / 城市 ${filter.droppedCity}）`,
        );
      }
      const scored = filter.kept.map((job) => {
        const outsourcing = detectOutsourcing(job.title, job.company, job.jdText, job.companyIndustry);
        return scoreJob({ ...job, ...outsourcing }, profile);
      });
      return { jobs: scored, warnings, login, filter };
    });
    endMessage = `采集完成：共 ${result.jobs.length} 条`;
    return result;
  } catch (err) {
    endMessage = `采集异常：${err instanceof Error ? err.message : String(err)}`;
    throw err;
  } finally {
    endJobLive(endMessage);
  }
}

const LOGIN_URLS: Record<JobPlatform, string> = {
  boss: "https://www.zhipin.com/web/user/?ka=header-login",
  zhilian: "https://passport.zhaopin.com/login",
  job51: "https://login.51job.com/login.php",
  liepin: "https://www.liepin.com/user/login/",
};

async function loginDomHit(context: BrowserContext, platform: JobPlatform, runtime: JobSelectorRuntime): Promise<boolean> {
  const pages = context.pages();
  for (const page of pages) {
    const url = page.url().toLowerCase();
    if (/login|passport|signin/.test(url)) continue;
    for (const selector of runtime.candidates(platform, "logged_in")) {
      const normalized = selector.startsWith("css:") ? selector.slice(4) : selector.startsWith("//") ? `xpath=${selector}` : selector;
      if (await page.locator(normalized).count().catch(() => 0)) return true;
    }
  }
  return false;
}

export async function loginNativeJob(platform: JobPlatform, dataDir: string): Promise<{ ok: boolean; output: string }> {
  // headless 跟随 JOB_HEADLESS 自动判定：桌面端保持可见窗口；NAS 容器没有显示
  // 服务，写死 false 会直接起不来（真实事故）—— 无头 + 右侧实时画面让用户照样
  // 能看到二维码扫码登录。
  beginJobLive("login", JOB_PLATFORM_LABELS[platform], "等待扫码登录");
  try {
    return await withPersistentBrowser(dataDir, JOB_HEADLESS, async (context) => {
      const page = context.pages()[0] ?? await context.newPage();
      attachJobLivePage(page);
      const runtime = await loadJobSelectorRuntime(dataDir);
      page.setDefaultTimeout(15_000);
      const before = (await context.cookies()).length;
      await page.goto(LOGIN_URLS[platform], { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      await page.bringToFront().catch(() => {});
      const deadline = Date.now() + LOGIN_TIMEOUT_MS;
      // cookie 数量只作旁证：BOSS 登录页本身就会下发埋点/预置 cookie，首跳后
      // 数量即增长，单看数量会把「还没登录」误判成成功（真实事故）——必须等
      // 登录态 DOM 命中，或 URL 已真正离开登录域且停留过一拍才认。
      let offLoginSince = 0;
      while (Date.now() < deadline) {
        await page.waitForTimeout(2_000);
        updateJobLive({ message: "等待扫码/登录中" });
        if (await loginDomHit(context, platform, runtime)) {
          return { ok: true, output: `${JOB_PLATFORM_LABELS[platform]}登录成功，登录态已保存到本地浏览器资料。` };
        }
        const pageUrl = page.url();
        const offLogin = !/login|passport|signin|verify|captcha|zhipin\.com\/web\/user/i.test(pageUrl);
        const cookies = await context.cookies();
        if (offLogin && cookies.length > before && pageUrl.startsWith("http")) {
          if (!offLoginSince) offLoginSince = Date.now();
          if (Date.now() - offLoginSince >= 4_000) {
            return { ok: true, output: `${JOB_PLATFORM_LABELS[platform]}登录 cookie 已保存。` };
          }
        } else {
          offLoginSince = 0;
        }
      }
      return { ok: false, output: `${JOB_PLATFORM_LABELS[platform]}登录等待超时，请重新点击登录按钮。` };
    });
  } finally {
    endJobLive(`登录流程结束`);
  }
}

function extractSection(text: string): string {
  const normalized = text.replace(/\r/g, "").replace(/[ \t]+/g, " ").trim();
  const start = normalized.search(/职位描述|岗位职责|工作内容|职位详情/);
  if (start < 0) return normalized.slice(0, 4_000);
  const tail = normalized.slice(start);
  const end = tail.search(/公司介绍|公司信息|企业介绍|工商信息|工作地址|职位地址/);
  return (end > 0 ? tail.slice(0, end) : tail).slice(0, 6_000);
}

/** 打开一条岗位详情并回填；诊断与 job_enrich 共用同一套字段口径。 */
export async function enrichJobInPage(page: Page, job: JobRecord, runtime: JobSelectorRuntime): Promise<boolean> {
  if (!job.applyUrl) return false;
  await goto(page, job.applyUrl, 2_000);
  const platform = JOB_PLATFORM_LABELS[job.platform as JobPlatform] ? (job.platform as JobPlatform) : null;
  if (!platform) return false;
  await assertCollectionPassable(page, platform, job.platform);
  const text = (await page.locator("body").innerText({ timeout: 8_000 })).slice(0, DETAIL_TEXT_LIMIT);
  let jdText = "";
  if (job.platform === "猎聘") {
    const selector = normalizeSelector(runtime.primary("liepin", "jd_box"));
    jdText = selector ? await page.locator(selector).first().innerText({ timeout: 1_500 }).catch(() => "") : "";
  }
  job.jdText = cleanJd(jdText.trim() || extractSection(text));
  job.address ||= text.match(/(?:工作地址|上班地址|职位地址|地图完整地址)[：:]?\s*([^\n]{5,100})/)?.[1]?.trim() ?? "";
  job.hrActive ||= text.match(/(刚刚活跃|今日活跃|本周活跃|\d+\s*(?:分钟|小时|天)前活跃|\d+\s*(?:分钟|小时|天)前在线|一周前在线)/)?.[1] ?? "";
  job.hrName ||= text.match(/([\u4e00-\u9fa5]{1,3})(先生|女士)/)?.[0] ?? "";
  job.published ||= text.match(/(?:发布于|更新于)\s*(\d+\s*(?:分钟|小时|天|周|个月)前|今天|今日|昨天)/)?.[1] ?? "";
  job.companySize ||= text.match(/(少于50人|50-150人|150-500人|500-1000人|1000-5000人|5000-10000人|10000人以上|\d+-\d+人)/)?.[1] ?? "";
  job.companyIndustry ||= text.match(/(?:企业行业|行业)[：:]\s*([^\n|]{2,30})/)?.[1]?.trim() ?? "";
  job.welfare ||= text.match(/(?:福利待遇|福利)[：:]?\s*([^\n]{2,160})/)?.[1]?.trim() ?? "";
  const blob = `${job.welfare} ${job.jdText} ${text.slice(0, 4_000)}`;
  job.workRest ||= parseWorkRest(blob);
  job.workHours ||= parseWorkHours(blob);
  Object.assign(job, detectOutsourcing(job.title, job.company, job.jdText, job.companyIndustry));
  return true;
}

export async function enrichNativeJobs(
  dataDir: string,
  jobs: JobRecord[],
  limit: number,
): Promise<{ jobs: JobRecord[]; updated: number; warnings: string[] }> {
  return withPersistentBrowser(dataDir, JOB_HEADLESS, async (context) => {
    const page = context.pages()[0] ?? await context.newPage();
    const runtime = await loadJobSelectorRuntime(dataDir);
    const targets = jobs.filter((job) => job.applyUrl).slice(0, limit);
    const warnings: string[] = [];
    let updated = 0;
    for (const job of targets) {
      try {
        if (await enrichJobInPage(page, job, runtime)) updated += 1;
      } catch (err) {
        warnings.push(`${job.title}：${err instanceof Error ? err.message : String(err)}`);
        if (err instanceof PlatformBlockedError) break;
      }
    }
    return { jobs, updated, warnings };
  });
}
