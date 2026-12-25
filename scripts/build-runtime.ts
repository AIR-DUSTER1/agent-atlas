/**
 * scripts/build-runtime.ts — 服务端 TS 预编译为可直接运行的 JS（桌面安装包用）
 * ============================================================
 * 为什么需要：开发态与 Docker 镜像用 tsx 直跑 TS；安装包不能携带编译器与源码。
 * 步骤：
 *  1. tsc（tsconfig.runtime.json）把 src/ 编译到 runtime/，排除前端源码与前端产物；
 *  2. 搬运 tsc 不会复制的运行时资源（SQL 迁移脚本、job-selectors.json 等非 TS 文件）；
 *  3. 复制前端产物到 runtime/server/public/（static.ts 按「本文件旁的 public/」查找）；
 *  4. 自检关键入口并做一次真实启动探测，避免打出一个启动即崩的安装包。
 * 目录层级必须保持 runtime/server/… 与 src/server/… 同深：服务端多处按「回退两层到
 * 代码根」解析路径（见 src/state-paths.ts、src/versioning.ts），改层级前先全文搜索。
 * 用法：npm run build:runtime（需先 npm run build:client 产出前端）。
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { copyFile, cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import net from "node:net";

const execFileAsync = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TSC = join(ROOT, "node_modules", "typescript", "bin", "tsc");
const SRC_DIR = join(ROOT, "src");
const OUT_DIR = join(ROOT, "runtime");
const PUBLIC_SRC = join(SRC_DIR, "server", "public");
const PUBLIC_OUT = join(OUT_DIR, "server", "public");
/** 不编译也不逐文件搬运：client 是前端源码，public 是 Vite 产物（后面整体复制）。 */
const EXCLUDED_SOURCE_DIRS = new Set([join(SRC_DIR, "client"), PUBLIC_SRC]);
/** 缺任何一个都会让安装包启动即崩：入口、静态服务、状态路径、版本、SQL 迁移、前端入口。 */
const REQUIRED_OUTPUTS = [
  "server/index.js",
  "server/static.js",
  "server/persistence/sql/001_multitenant.sql",
  "server/job-selectors.json",
  "server/public/index.html",
  "server/public/build-info.json",
  "server/public/assets/app.js",
  "state-paths.js",
  "versioning.js",
];
/** 启动探测的最长等待；预编译后的服务正常几秒内就绪。 */
const BOOT_TIMEOUT_MS = 30_000;
/** 启动探测的自动化端口段（不得占用 3000 / 3123）。 */
const BOOT_PORT_BASE = 3456;
const BOOT_PORT_SPAN = 400;
/** 启动探测必须隔离的钩子：继承开发者 shell 里的值会把探测数据写到别处。 */
const BOOT_ENV_STRIP = new Set([
  "PORT", "HOST", "API_KEY", "PRODUCTION", "NODE_ENV", "STATE_BACKEND", "DATABASE_URL", "DATABASE_ADMIN_URL",
  "WEB_CONFIG_FILE", "SESSIONS_FILE", "CHECKPOINT_FILE", "MEMORIES_FILE", "MEMORY_STORE_DIR", "SKILLS_DIR",
  "AUDIT_FILE", "BACKUP_DIR", "JOB_DATA_DIR", "LOCAL_LOCK_FILE", "BOOTSTRAP_ADMIN_PASSWORD",
]);
/** 探测结束后状态根里必须出现的文件：证明状态确实跟着 AGENTATLAS_STATE_DIR 迁移。 */
const BOOT_EXPECTED_STATE = [".setting/sessions.ndjson", ".setting/checkpoints.ndjson", "workspace"];

async function runTsc(): Promise<void> {
  try {
    await execFileAsync(process.execPath, [TSC, "-p", "tsconfig.runtime.json"], { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 });
  } catch (err) {
    const detail = err as { stdout?: string; stderr?: string };
    if (detail.stdout) process.stdout.write(detail.stdout);
    if (detail.stderr) process.stderr.write(detail.stderr);
    throw new Error("服务端预编译失败（tsconfig.runtime.json）");
  }
}

async function walk(dir: string, onFile: (file: string) => void): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_SOURCE_DIRS.has(full)) continue;
      await walk(full, onFile);
    } else {
      onFile(full);
    }
  }
}

/** tsc 只输出 JS；SQL / JSON 等资源由 import.meta.url 定位，必须原样搬到对应层级。 */
async function copyRuntimeResources(): Promise<number> {
  let copied = 0;
  const targets: Array<[string, string]> = [];
  await walk(SRC_DIR, (file) => {
    const name = file.split(/[\\/]/).pop() ?? "";
    // 点文件是本地调试残留（如 .dev-server.mjs），TS 由 tsc 负责，sourcemap 不进包
    if (name.startsWith(".") || file.endsWith(".ts") || file.endsWith(".map")) return;
    targets.push([file, join(OUT_DIR, relative(SRC_DIR, file))]);
  });
  for (const [from, to] of targets) {
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
    copied += 1;
  }
  return copied;
}

/** 产物自检：不得残留源码与 sourcemap，关键入口必须齐全。 */
async function auditOutput(): Promise<void> {
  const problems: string[] = [];
  await walk(OUT_DIR, (file) => {
    if (file.endsWith(".ts") || file.endsWith(".map")) problems.push(`残留源码或 sourcemap：${relative(ROOT, file)}`);
  });
  for (const rel of REQUIRED_OUTPUTS) {
    const statResult = await stat(join(OUT_DIR, rel)).catch(() => null);
    if (!statResult?.isFile()) problems.push(`缺少运行必需文件：runtime/${rel}`);
  }
  if (problems.length) throw new Error(`runtime/ 产物自检失败：\n- ${problems.join("\n- ")}`);
}

/** 在自动化端口段里找一个空闲端口；随机起点偶尔撞上占用，最多换 10 次起点。 */
function findFreePort(): Promise<number> {
  const tryPort = (port: number): Promise<number> =>
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
        probe.close(() => resolve(port));
      });
    });
  return (async () => {
    let port = BOOT_PORT_BASE + Math.floor(Math.random() * BOOT_PORT_SPAN);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        return await tryPort(port);
      } catch {
        port = BOOT_PORT_BASE + ((port - BOOT_PORT_BASE + 17) % BOOT_PORT_SPAN);
      }
    }
    throw new Error(`端口 ${BOOT_PORT_BASE}-${BOOT_PORT_BASE + BOOT_PORT_SPAN} 内找不到空闲端口`);
  })();
}

async function stopTree(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    await execFileAsync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }).catch(() => {});
  } else {
    child.kill();
  }
  await new Promise<void>((done) => {
    const timer = setTimeout(done, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      done();
    });
  });
}

/** 用系统 Node 真实启动预编译产物：端口就绪、版本一致、状态落在重定向后的状态根。 */
async function bootCheck(): Promise<void> {
  const stateDir = join(ROOT, "artifacts", `runtime-boot-${process.pid}-${Date.now()}`);
  await mkdir(stateDir, { recursive: true });
  const port = await findFreePort();
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !BOOT_ENV_STRIP.has(key.toUpperCase())) env[key] = value;
  }
  Object.assign(env, {
    PORT: String(port),
    HOST: "127.0.0.1",
    API_KEY: "",
    LANGSMITH_TRACING: "false",
    LOG_LEVEL: "error",
    BEIKE_DISABLE_AUTO_INSTALL: "1",
    AGENTATLAS_STATE_DIR: stateDir,
  });
  const child = spawn(process.execPath, [join(OUT_DIR, "server", "index.js")], {
    cwd: stateDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  let exited = false;
  child.once("exit", () => { exited = true; });
  try {
    const deadline = Date.now() + BOOT_TIMEOUT_MS;
    let ready = false;
    while (Date.now() < deadline && !ready) {
      if (exited) throw new Error(`预编译服务启动即退出：\n${output.slice(-2000)}`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/config`, { signal: AbortSignal.timeout(2000) });
        ready = res.ok;
      } catch { /* 尚未就绪 */ }
      if (!ready) await new Promise((done) => setTimeout(done, 300));
    }
    if (!ready) throw new Error(`预编译服务在 ${BOOT_TIMEOUT_MS / 1000}s 内未就绪：\n${output.slice(-2000)}`);
    const expected = JSON.parse(await readFile(join(PUBLIC_OUT, "build-info.json"), "utf8")) as { buildId?: string; version?: string };
    const version = await (await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(5000) })).json() as { buildId?: string; version?: string };
    if (version.buildId !== expected.buildId || version.version !== expected.version) {
      throw new Error(`预编译服务的版本与前端产物不一致：api=${version.version}/${version.buildId} 前端=${expected.version}/${expected.buildId}`);
    }
    const html = await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(5000) })).text();
    if (!html.includes(expected.buildId ?? "")) throw new Error("预编译服务的首页没有注入 build-info");
  } finally {
    await stopTree(child);
  }
  for (const rel of BOOT_EXPECTED_STATE) {
    if (!(await stat(join(stateDir, rel)).catch(() => null))) {
      throw new Error(`状态没有落在重定向后的状态根：缺少 ${join(stateDir, rel)}`);
    }
  }
  const resolved = join(ROOT, "artifacts", "");
  if (stateDir.startsWith(resolved) && stateDir.includes("runtime-boot-")) {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function main(): Promise<void> {
  if (!(await stat(join(PUBLIC_SRC, "build-info.json")).catch(() => null))) {
    throw new Error("前端产物缺失：先运行 npm run build:client");
  }
  await rm(OUT_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  await mkdir(OUT_DIR, { recursive: true });
  await runTsc();
  const copied = await copyRuntimeResources();
  await cp(PUBLIC_SRC, PUBLIC_OUT, { recursive: true });
  await auditOutput();
  await bootCheck();
  console.log(`✓ 服务端预编译完成 → runtime/（资源 ${copied} 个，启动探测通过）`);
}

main().catch((err) => {
  console.error(`✗ ${(err as Error).message}`);
  process.exit(1);
});