/**
 * scripts/pack-desktop.ts — 生成 Windows 安装包（NSIS x64）
 * ============================================================
 * 串联：前端构建 → 桌面壳构建 → 服务端预编译（含启动自检）→ electron-builder → 包内容审计。
 * 产物：dist/desktop/agentatlas-Setup-<版本>-x64.exe 与 dist/desktop/win-unpacked/（免安装目录）。
 * 约束：
 *  - 版本唯一来源是 package.json，构建前复用 versioning 的发布规范检查；
 *  - 国内网络默认走 npmmirror 取 Electron 与打包工具（已显式设置的环境变量优先）；
 *  - 安装包只允许携带编译产物，产出后读 app.asar 清单逐项核对，发现源码/密钥直接失败；
 *  - 不签名、不发布（--publish never）；tag、推送与生产部署不属于本脚本职责。
 * 用法：npm run pack:desktop
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectVersioningIssues } from "../src/versioning.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;
const TSX_CLI = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const BUILDER_CLI = join(ROOT, "node_modules", "electron-builder", "cli.js");
const BUILDER_CONFIG = "electron-builder.config.ts";
const OUTPUT_DIR = join(ROOT, "dist", "desktop");
const APP_ASAR = join(OUTPUT_DIR, "win-unpacked", "resources", "app.asar");
/** 国内网络默认镜像；环境变量已显式设置时尊重外部配置。 */
const DEFAULT_MIRRORS: Record<string, string> = {
  ELECTRON_MIRROR: "https://npmmirror.com/mirrors/electron/",
  ELECTRON_BUILDER_BINARIES_MIRROR: "https://npmmirror.com/mirrors/electron-builder-binaries/",
};
/** 顶层目录/文件：出现即说明白名单写宽了。 */
const FORBIDDEN_TOP_LEVEL =
  /^(\.env(\..*)?|\.web-config\.json(\..*)?|\.setting\/|\.agents|\.plans\/|\.github\/|artifacts\/|tests\/|scripts\/|docs\/|src\/|desktop\/(?!build\/)|package-lock\.json|tsconfig.*\.json|electron-builder\.config)/;
/** 开发态工具：镜像与安装包共用 dependencies，但安装包不需要编译器与构建链。 */
const FORBIDDEN_NODE_MODULES = /^node_modules\/(tsx|esbuild|@esbuild|typescript|electron|electron-builder|app-builder-lib|dmg-builder)\//;
/** 缺任何一个安装包都起不来：入口、preload、状态路径、预编译服务与前端产物。 */
const REQUIRED_ASAR_FILES = [
  "package.json",
  "desktop/build/main.js",
  "desktop/build/startup.js",
  "desktop/build/preload.cjs",
  "runtime/server/index.js",
  "runtime/state-paths.js",
  "runtime/server/public/index.html",
  "runtime/server/public/build-info.json",
];
/** 审计问题最多打印的条数，避免刷屏。 */
const MAX_REPORTED_PROBLEMS = 40;

function asarViolation(path: string): string | null {
  if (FORBIDDEN_TOP_LEVEL.test(path)) return "开发文件、密钥或本机数据";
  if (FORBIDDEN_NODE_MODULES.test(path)) return "开发态工具";
  // 第三方包自带的 .d.ts / .map 管不了，只约束我们自己的产物
  if (!path.startsWith("node_modules/") && /\.(ts|map|vue)$/.test(path)) return "源码或 sourcemap";
  return null;
}

interface AsarNode {
  files?: Record<string, AsarNode>;
  size?: string;
  offset?: string;
  unpacked?: boolean;
}

/** 极简 asar 读取：8 字节 pickle 头 + JSON 清单 + 文件数据；只为列清单与读 package.json。 */
async function openAsar(file: string) {
  const archive = await readFile(file);
  if (archive.length < 16 || archive.readUInt32LE(0) !== 4) throw new Error(`app.asar 头部非法：${file}`);
  const headerSize = archive.readUInt32LE(4);
  const jsonLength = archive.readUInt32LE(12);
  const header = JSON.parse(archive.subarray(16, 16 + jsonLength).toString("utf8")) as AsarNode;
  const dataOffset = 8 + headerSize;
  const entries = new Map<string, { size: number; offset: number; unpacked: boolean }>();
  const walk = (node: AsarNode, prefix: string): void => {
    for (const [name, child] of Object.entries(node.files ?? {})) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (child.files) walk(child, rel);
      else entries.set(rel, { size: Number(child.size), offset: Number(child.offset), unpacked: Boolean(child.unpacked) });
    }
  };
  walk(header, "");
  return {
    list: [...entries.keys()],
    read: (path: string): Buffer | null => {
      const entry = entries.get(path);
      if (!entry || entry.unpacked) return null;
      return archive.subarray(dataOffset + entry.offset, dataOffset + entry.offset + entry.size);
    },
  };
}

async function run(label: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  console.log(`\n▶ ${label}`);
  const exitCode = await new Promise<number | null>((resolve) => {
    const child = spawn(NODE, args, { cwd: ROOT, env, stdio: "inherit", windowsHide: true });
    child.once("error", () => resolve(null));
    child.once("exit", (code) => resolve(code ?? 0));
  });
  if (exitCode !== 0) throw new Error(`${label}失败（exit=${exitCode ?? "signal"}）`);
}

/** 包内容审计：白名单之外的东西一律不许进安装包。返回包内文件数。 */
async function auditAsar(expectedVersion: string): Promise<number> {
  if (!(await stat(APP_ASAR).catch(() => null))) throw new Error(`找不到 ${APP_ASAR}`);
  const asar = await openAsar(APP_ASAR);
  const problems: string[] = [];
  for (const file of asar.list) {
    const reason = asarViolation(file);
    if (reason) problems.push(`${file}（${reason}）`);
  }
  for (const required of REQUIRED_ASAR_FILES) {
    if (!asar.list.includes(required)) problems.push(`缺少运行必需文件 ${required}`);
  }
  const raw = asar.read("package.json");
  const pkg = raw ? (JSON.parse(raw.toString("utf8")) as Record<string, unknown>) : null;
  if (!pkg) problems.push("读不到 package.json");
  else {
    if (pkg.main !== "desktop/build/main.js") problems.push(`package.json.main 不是 desktop/build/main.js：${String(pkg.main)}`);
    if (pkg.type !== "module") problems.push("package.json 缺少 type: module，主进程 ESM 无法加载");
    if (pkg.version !== expectedVersion) problems.push(`package.json.version 不是 ${expectedVersion}：${String(pkg.version)}`);
    if (pkg.scripts) problems.push("package.json 仍带 scripts");
  }
  if (problems.length) {
    throw new Error(`安装包内容审计失败（${problems.length} 项）：\n- ${problems.slice(0, MAX_REPORTED_PROBLEMS).join("\n- ")}`);
  }
  return asar.list.length;
}

async function main(): Promise<void> {
  for (const tool of [TSX_CLI, BUILDER_CLI]) {
    if (!(await stat(tool).catch(() => null))) throw new Error(`缺少打包工具 ${tool}，请先运行 npm install`);
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(DEFAULT_MIRRORS)) {
    if (!env[key]) env[key] = value;
  }
  await run("前端构建（build:client）", [TSX_CLI, "scripts/build-web.ts"], env);
  await run("桌面壳构建（build:desktop）", [TSX_CLI, "scripts/build-desktop.ts"], env);
  await run("服务端预编译 + 启动自检（build:runtime）", [TSX_CLI, "scripts/build-runtime.ts"], env);
  const issues = await collectVersioningIssues(ROOT);
  if (issues.length) throw new Error(`版本一致性检查未通过：\n- ${issues.join("\n- ")}`);
  await run("electron-builder（NSIS x64，不发布）", [BUILDER_CLI, "--config", BUILDER_CONFIG, "--win", "--x64", "--publish", "never"], env);

  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8")) as { version: string };
  const fileCount = await auditAsar(pkg.version);
  const installers = (await readdir(OUTPUT_DIR)).filter((name) => name.endsWith(".exe"));
  if (installers.length === 0) throw new Error(`dist/desktop 下没有安装包：${OUTPUT_DIR}`);
  console.log(`\n✓ 安装包生成完成（app.asar 内 ${fileCount} 个文件，内容审计通过）`);
  for (const name of installers) {
    const file = join(OUTPUT_DIR, name);
    const body = await readFile(file);
    const sizeMb = body.length / 1024 / 1024;
    console.log(`  ${name}  ${sizeMb.toFixed(1)} MB  sha256=${createHash("sha256").update(body).digest("hex")}`);
  }
  console.log(`  免安装目录：${join(OUTPUT_DIR, "win-unpacked")}`);
  console.log("  验收：npm run smoke:desktop -- --packaged");
}

main().catch((err) => {
  console.error(`\n✗ ${(err as Error).message}`);
  process.exit(1);
});