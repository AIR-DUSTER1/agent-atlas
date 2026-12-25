/**
 * scripts/desktop-smoke.ts — 桌面端真实启动验收（仅 Windows）
 * ============================================================
 * 用真实的 Electron / 安装包 exe 拉起应用，经 CDP（--remote-debugging-port）检查：
 * 界面渲染、preload 桥、IPC、版本一致、单实例、关闭后无孤儿进程、端口被占时自动顺延、
 * 主进程被强杀后服务子进程自退；安装包形态额外检查「状态落在用户数据目录」与
 * 「服务直接跑预编译 runtime」。运行期间会短暂弹出应用窗口，结束后自动关闭并清理。
 * 用法：
 *   npm run smoke:desktop                      # 开发态：electron desktop/build/main.js
 *   npm run smoke:desktop -- --packaged        # dist/desktop/win-unpacked/agentatlas.exe
 *   npm run smoke:desktop -- --exe <exe 路径>   # 任意已安装 / 已打包的 exe
 * 退出码：全部检查通过为 0。
 */
import { execFile, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACT_DIR = join(ROOT, "artifacts");
const DEV_EXE = join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const PACKAGED_EXE = join(ROOT, "dist", "desktop", "win-unpacked", "agentatlas.exe");
const requireFromRoot = createRequire(join(ROOT, "package.json"));
// playwright-core 已是运行时依赖（Browser Use），这里只借用它的 CDP 客户端，不新增依赖
const { chromium } = requireFromRoot("playwright-core") as typeof import("playwright-core");

const CDP_READY_TIMEOUT_MS = 90_000;
const GRACEFUL_EXIT_TIMEOUT_MS = 30_000;
const WATCHDOG_TIMEOUT_MS = 25_000;
const SECOND_INSTANCE_TIMEOUT_MS = 15_000;
/** 自动化端口段：不得占用 3000（Web）与 3123（桌面） */
const PORT_BASE = 3456;
const PORT_SPAN = 200;
const BAD_OUTPUT_MARKERS = ["Failed to load URL", "ERR_CONNECTION_REFUSED", "[server:err]"];
/** 列出桌面相关进程（开发态 electron.exe / 安装包 agentatlas.exe）：pid|父pid|命令行 */
const PS_LIST_PROCESS =
  "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('electron.exe', 'agentatlas.exe') } | " +
  "ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }";

interface ProcInfo { pid: number; ppid: number; cmd: string }
interface Check { name: string; ok: boolean; detail: string }
interface Target { label: string; exe: string; preArgs: string[]; packaged: boolean }
interface App {
  child: ReturnType<typeof spawn>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  isDone: () => boolean;
  profileDir: string;
  output: () => string;
}

const checks: Check[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name}${detail ? ` | ${detail}` : ""}`);
}
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function canListen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", () => done(false));
    probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => { probe.close(() => done(true)); });
  });
}

async function powershell(script: string): Promise<string> {
  const { stdout } = await execFileAsync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

async function listProcesses(): Promise<ProcInfo[]> {
  const out = await powershell(PS_LIST_PROCESS);
  return out
    .split(/\r?\n/)
    .filter((line) => /^\d+\|\d+\|/.test(line))
    .map((line) => {
      const [pid, ppid, ...rest] = line.split("|");
      return { pid: Number(pid), ppid: Number(ppid), cmd: rest.join("|") };
    });
}

async function waitNoLeftover(baseline: Set<number>, timeoutMs: number): Promise<ProcInfo[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const fresh = (await listProcesses()).filter((proc) => !baseline.has(proc.pid));
    if (fresh.length === 0 || Date.now() > deadline) return fresh;
    await sleep(500);
  }
}

/** 开发态沿用测试钩子把数据隔到临时目录；安装包形态不设钩子，验证的就是 AGENTATLAS_STATE_DIR 本身。 */
function buildEnv(dataDir: string, port: number, packaged: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  for (const key of Object.keys(env)) if (key.toLowerCase() === "desktop_port") delete env[key];
  const base: NodeJS.ProcessEnv = {
    ...env,
    DESKTOP_PORT: String(port),
    DESKTOP_DEVTOOLS: "0",
    API_KEY: "",
    LANGSMITH_TRACING: "false",
    LOG_LEVEL: "error",
    BEIKE_DISABLE_AUTO_INSTALL: "1",
  };
  if (packaged) return base;
  return {
    ...base,
    WEB_CONFIG_FILE: join(dataDir, "web-config.json"),
    SESSIONS_FILE: join(dataDir, "sessions.ndjson"),
    CHECKPOINT_FILE: join(dataDir, "checkpoints.ndjson"),
    MEMORIES_FILE: join(dataDir, "memories.json"),
    SKILLS_DIR: join(dataDir, "skills"),
    AUDIT_FILE: join(dataDir, "audit.ndjson"),
    BACKUP_DIR: join(dataDir, "backups"),
    JOB_DATA_DIR: join(dataDir, "job-data"),
  };
}

function launch(target: Target, options: { port: number; debugPort: number; dataDir: string; profileDir: string }): App {
  mkdirSync(options.dataDir, { recursive: true });
  writeFileSync(
    join(options.dataDir, "web-config.json"),
    JSON.stringify({
      version: 2,
      activeId: "smoke-provider",
      providers: [{ id: "smoke-provider", name: "Desktop smoke mock", baseURL: "http://127.0.0.1:9/v1", apiKey: "", protocol: "openai", model: "smoke-mock-model" }],
    }),
    "utf8",
  );
  // 故意不传 windowsHide：STARTUPINFO 里的 SW_HIDE 会把 GUI 进程的第一个窗口藏起来
  const child = spawn(
    target.exe,
    [...target.preArgs, `--remote-debugging-port=${options.debugPort}`, `--user-data-dir=${options.profileDir}`],
    { cwd: ROOT, env: buildEnv(options.dataDir, options.port, target.packaged), stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  let done = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveExit) =>
    child.once("exit", (code, signal) => {
      done = true;
      resolveExit({ code, signal });
    }),
  );
  return { child, exited, isDone: () => done, profileDir: options.profileDir, output: () => output };
}

async function killTree(app: App): Promise<void> {
  if (app.isDone()) return;
  try {
    await execFileAsync("taskkill", ["/pid", String(app.child.pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
  } catch { /* 已退出 */ }
  await Promise.race([app.exited, sleep(10_000)]);
}

async function waitForCdp(debugPort: number, app: App): Promise<void> {
  const deadline = Date.now() + CDP_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch { /* 尚未就绪 */ }
    await sleep(400);
  }
  throw new Error(`CDP 端口 ${debugPort} 未就绪。应用输出：\n${app.output()}`);
}

async function findAppPage(browser: any): Promise<any> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const context of browser.contexts()) {
      for (const page of context.pages()) {
        if (/^http:\/\/127\.0\.0\.1:\d+(\/|#|\?|$)/.test(page.url())) return page;
      }
    }
    await sleep(500);
  }
  const seen = browser.contexts().flatMap((context: any) => context.pages().map((page: any) => page.url())).join(", ");
  throw new Error(`CDP 里找不到应用页面（pages: ${seen}）`);
}

async function waitAppReady(page: any): Promise<void> {
  await page.waitForFunction(
    () => {
      const btn = document.getElementById("settings-btn");
      if (!btn) return false;
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    },
    null,
    { timeout: 60_000 },
  );
}

// 以字符串传入：tsx（esbuild keepNames）会往序列化的函数里注入 __name 辅助函数，页面里不存在会直接抛错
const PAGE_STATE_SCRIPT = `
(async () => {
  const bridge = window.desktop;
  const vis = (id) => {
    const el = document.getElementById(id);
    if (!el) return "missing";
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? "visible" : "hidden";
  };
  const meta = (name) => {
    const node = document.querySelector('meta[name="' + name + '"]');
    return node ? node.getAttribute("content") : null;
  };
  let overlayDark = null;
  let overlayLight = null;
  try {
    overlayDark = await bridge?.setOverlayTheme(true);
    overlayLight = await bridge?.setOverlayTheme(false);
  } catch (err) {
    overlayDark = "error:" + (err && err.message);
  }
  return {
    isElectron: bridge ? bridge.isElectron : undefined,
    pickDirectory: bridge ? typeof bridge.pickDirectory : "missing",
    overlayDark,
    overlayLight,
    sidebar: vis("sidebar"),
    settingsBtn: vis("settings-btn"),
    newChatBtn: vis("new-chat-btn"),
    bodyLength: document.body.innerText.length,
    errorText: /ERR_CONNECTION_REFUSED|ERR_CONNECTION_TIMED_OUT|ERR_FAILED|ERR_FILE_NOT_FOUND/.test(document.body.innerText),
    buildId: meta("agentatlas-build-id"),
    version: meta("agentatlas-version"),
    commit: meta("agentatlas-commit"),
  };
})()
`;

function isServerChild(proc: ProcInfo): boolean {
  return /runtime[\\/]server[\\/]index\.js/.test(proc.cmd) || /src[\\/]server[\\/]index\.ts/.test(proc.cmd);
}

/** 服务子进程由谁拉起：开发态 = tsx，安装包 = 预编译 runtime。 */
function serverLauncher(proc: ProcInfo): "tsx" | "runtime" {
  return /tsx[\\/]dist[\\/]cli\.mjs/.test(proc.cmd) ? "tsx" : "runtime";
}

function snapshotMtime(file: string): number | null {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

async function scenarioA(target: Target, runDir: string, port: number, debugPort: number, baseline: Set<number>, stamp: string): Promise<string | null> {
  console.log(`\n=== 场景 A：正常启动（${target.label}，端口 ${port}，CDP ${debugPort}）===`);
  const startedAt = Date.now();
  const profileDir = join(runDir, "profile-a");
  const app = launch(target, { port, debugPort, dataDir: join(runDir, "data-a"), profileDir });
  const expected = JSON.parse(readFileSync(join(ROOT, "src", "server", "public", "build-info.json"), "utf8"));
  let browser: any = null;
  let second: App | null = null;
  let shot: string | null = null;
  try {
    await waitForCdp(debugPort, app);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
    const page = await findAppPage(browser);
    const target1 = new URL(page.url());
    check("A1 窗口加载本机 Web 服务", `${target1.protocol}//${target1.host}${target1.pathname}` === `http://127.0.0.1:${port}/`, `${page.url()}（${Date.now() - startedAt}ms）`);
    await waitAppReady(page);
    await sleep(1500);
    const state = await page.evaluate(PAGE_STATE_SCRIPT);
    check("A2 应用界面已渲染", state.sidebar === "visible" && state.settingsBtn === "visible" && state.newChatBtn === "visible" && state.bodyLength > 50,
      `sidebar=${state.sidebar} settings=${state.settingsBtn} newChat=${state.newChatBtn} textLen=${state.bodyLength}`);
    check("A3 preload 桥可用（sandbox + contextIsolation + CJS preload）", state.isElectron === true && state.pickDirectory === "function", `isElectron=${state.isElectron} pickDirectory=${state.pickDirectory}`);
    check("A4 标题栏主题 IPC 往返", state.overlayDark === true && state.overlayLight === true, `dark=${state.overlayDark} light=${state.overlayLight}`);
    check("A5 没有 Chromium 错误页", state.errorText === false, `errorText=${state.errorText}`);
    check("A6 页面 build-info 与前端产物一致", state.buildId === expected.buildId && state.version === expected.version && state.commit === expected.commit, `page=${state.buildId}`);

    const fresh = (await listProcesses()).filter((proc) => !baseline.has(proc.pid));
    const server = fresh.find(isServerChild);
    const wantLauncher = target.packaged ? "runtime" : "tsx";
    check(`A7 服务子进程由主进程直接拉起（${wantLauncher}）`, !!server && server.ppid === app.child.pid && serverLauncher(server) === wantLauncher,
      server ? `pid ${server.pid} <- main ${server.ppid}（${serverLauncher(server)}）` : "未找到服务子进程");

    const res = await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(5000) });
    const apiText = await res.text();
    check("A8 /api/version 与 build-info 一致", res.status === 200 && apiText.includes(expected.buildId), `HTTP ${res.status} ${apiText}`);

    second = launch(target, { port: port + 2, debugPort: debugPort + 2, dataDir: join(runDir, "data-a2"), profileDir });
    const secondExit = await Promise.race([second.exited, sleep(SECOND_INSTANCE_TIMEOUT_MS).then(() => null)]);
    check("A9 同一数据目录重复启动时第二个实例自行退出（单实例）", secondExit !== null, secondExit ? `exit=${secondExit.code ?? secondExit.signal}` : "第二个实例仍在运行");
    await killTree(second);

    mkdirSync(ARTIFACT_DIR, { recursive: true });
    shot = join(ARTIFACT_DIR, `desktop-smoke-${target.label}-${stamp}.png`);
    await page.screenshot({ path: shot, timeout: 20_000 });
    console.log(`     截图：${shot}`);

    const closeResult = (await powershell(`(Get-Process -Id ${app.child.pid} -ErrorAction SilentlyContinue).CloseMainWindow()`)).trim();
    const exit = await Promise.race([app.exited, sleep(GRACEFUL_EXIT_TIMEOUT_MS).then(() => null)]);
    check("A10 关闭窗口后应用退出", closeResult === "True" && exit !== null, `CloseMainWindow=${closeResult} exit=${exit ? `${exit.code ?? exit.signal}` : "timeout"}`);
    const leftover = await waitNoLeftover(baseline, 15_000);
    check("A11 退出后没有残留进程", leftover.length === 0, leftover.length ? leftover.map((proc) => `${proc.pid}:${proc.cmd.slice(0, 80)}`).join(" || ") : "clean");
    check("A12 桌面端口已释放", await canListen(port), `port ${port}`);
    check("A13 userData 按 --user-data-dir 隔离", existsSync(profileDir) && readdirSync(profileDir).length > 0, profileDir);
    if (target.packaged) {
      const stateOk = existsSync(join(profileDir, ".setting", "sessions.ndjson")) && existsSync(join(profileDir, "workspace"));
      check("A14 安装包的会话与默认工作区落在用户数据目录（只读包内不写）", stateOk, join(profileDir, ".setting"));
    }
    const bad = BAD_OUTPUT_MARKERS.filter((marker) => app.output().includes(marker));
    check("A15 控制台没有加载失败或服务错误", bad.length === 0, bad.join("; "));
    console.log(`     应用输出：${app.output().trim().split(/\r?\n/).join(" ⏎ ").slice(0, 600)}`);
  } catch (err) {
    check("场景 A 执行过程无异常", false, String((err as Error)?.stack ?? err));
    console.log(app.output());
  } finally {
    if (second) await killTree(second);
    await killTree(app);
    await browser?.close().catch(() => {});
  }
  return shot;
}

async function scenarioB(target: Target, runDir: string, port: number, debugPort: number, baseline: Set<number>): Promise<void> {
  console.log(`\n=== 场景 B：首选端口被占用（${target.label}，端口 ${port}，CDP ${debugPort}）===`);
  const blocker = net.createServer();
  await new Promise<void>((done, reject) => {
    blocker.once("error", reject);
    blocker.listen({ port, host: "127.0.0.1", exclusive: true }, () => done());
  });
  const app = launch(target, { port, debugPort, dataDir: join(runDir, "data-b"), profileDir: join(runDir, "profile-b") });
  let browser: any = null;
  try {
    await waitForCdp(debugPort, app);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
    const page = await findAppPage(browser);
    const actualPort = Number(new URL(page.url()).port);
    check("B1 首选端口被占时自动顺延到下一个可用端口", actualPort === port + 1, `首选 ${port} -> 实际 ${actualPort}`);
    check("B2 控制台提示端口顺延", new RegExp(`${port}\\D+${port + 1}`).test(app.output()), "已输出顺延提示");
    await waitAppReady(page);
    const state = await page.evaluate(PAGE_STATE_SCRIPT);
    check("B3 顺延端口上界面正常渲染", state.settingsBtn === "visible" && state.errorText === false, `settings=${state.settingsBtn} errorText=${state.errorText}`);

    const server = (await listProcesses()).find(isServerChild);
    check("B4 服务子进程在运行", !!server, server ? `pid ${server.pid} <- main ${server.ppid}` : "未找到");
    if (!server) return;

    const killAt = Date.now();
    await execFileAsync("taskkill", ["/pid", String(app.child.pid), "/F"], { windowsHide: true, timeout: 10_000 });
    const exit = await Promise.race([app.exited, sleep(10_000).then(() => null)]);
    check("B5 只结束 Electron 主进程（不杀进程树）", exit !== null, `exit=${exit ? `${exit.code ?? exit.signal}` : "timeout"}`);
    let gone = false;
    let waited = 0;
    while (Date.now() - killAt < WATCHDOG_TIMEOUT_MS) {
      if (!(await listProcesses()).some((proc) => proc.pid === server.pid)) {
        gone = true;
        waited = Date.now() - killAt;
        break;
      }
      await sleep(500);
    }
    check("B6 主进程消失后服务子进程自行退出（父进程看门狗）", gone, gone ? `主进程结束后 ${waited}ms 退出` : `pid ${server.pid} 在 ${WATCHDOG_TIMEOUT_MS}ms 后仍存活`);
    const leftover = await waitNoLeftover(baseline, 10_000);
    check("B7 没有残留进程", leftover.length === 0, leftover.length ? leftover.map((proc) => `${proc.pid}:${proc.cmd.slice(0, 80)}`).join(" || ") : "clean");
    check("B8 顺延端口已释放", await canListen(port + 1), `port ${port + 1}`);
  } catch (err) {
    check("场景 B 执行过程无异常", false, String((err as Error)?.stack ?? err));
    console.log(app.output());
  } finally {
    await killTree(app);
    await browser?.close().catch(() => {});
    await new Promise<void>((done) => blocker.close(() => done()));
  }
}

function resolveTarget(argv: string[]): Target {
  const exeIndex = argv.indexOf("--exe");
  if (exeIndex >= 0) {
    const exe = argv[exeIndex + 1];
    if (!exe || !existsSync(exe)) throw new Error(`--exe 指向的文件不存在：${exe ?? "(空)"}`);
    return { label: "installed", exe: resolve(exe), preArgs: [], packaged: true };
  }
  if (argv.includes("--packaged")) {
    if (!existsSync(PACKAGED_EXE)) throw new Error(`找不到 ${PACKAGED_EXE}，请先运行 npm run pack:desktop`);
    return { label: "packaged", exe: PACKAGED_EXE, preArgs: [], packaged: true };
  }
  if (!existsSync(DEV_EXE)) throw new Error(`找不到 ${DEV_EXE}，请先运行 npm install`);
  return { label: "dev", exe: DEV_EXE, preArgs: ["desktop/build/main.js"], packaged: false };
}

async function main(): Promise<void> {
  if (process.platform !== "win32") throw new Error("桌面端验收依赖 Windows 进程与窗口接口，只能在 Windows 上运行");
  const target = resolveTarget(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const runDir = mkdtempSync(join(ARTIFACT_DIR, "desktop-smoke-run-"));
  // 仓库里的真实会话与配置不因验收而变化
  const guarded = [join(ROOT, ".setting", "sessions.ndjson"), join(ROOT, ".web-config.json")];
  const before = guarded.map(snapshotMtime);
  const baseline = new Set((await listProcesses()).map((proc) => proc.pid));
  if (baseline.size > 0) console.log(`提示：验收前已有 ${baseline.size} 个桌面相关进程在运行：${[...baseline].join(", ")}`);
  let port = PORT_BASE + Math.floor(Math.random() * PORT_SPAN);
  for (let attempt = 0; attempt < 25; attempt += 1) {
    let free = true;
    for (const candidate of [port, port + 1, port + 2, port + 200, port + 201, port + 202]) free = free && (await canListen(candidate));
    if (free) break;
    port = PORT_BASE + ((port - PORT_BASE + 7) % PORT_SPAN);
  }
  console.log(`目标：${target.label} → ${target.exe}\n临时目录：${runDir}`);
  try {
    await scenarioA(target, runDir, port, port + 200, baseline, stamp);
    await scenarioB(target, runDir, port + 1, port + 201, baseline);
    const unchanged = guarded.every((file, index) => snapshotMtime(file) === before[index]);
    check("验收过程没有改动仓库内的真实会话与配置", unchanged, guarded.join(", "));
  } finally {
    await waitNoLeftover(baseline, 20_000);
    await sleep(1500);
    const target2 = resolve(runDir);
    if (target2.startsWith(join(ARTIFACT_DIR, "desktop-smoke-run-")) && existsSync(target2)) {
      try {
        rmSync(target2, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (err) {
        console.log(`临时目录清理失败（可手动删除）：${target2} → ${(err as Error).message}`);
      }
    }
  }
  const failed = checks.filter((item) => !item.ok);
  console.log(`\n=== 汇总：${checks.length - failed.length}/${checks.length} 项通过，${failed.length} 项失败 ===`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(`✗ ${(err as Error).message}`);
  process.exit(2);
});