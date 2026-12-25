/**
 * desktop-paths.test.ts — 桌面端运行布局（开发态 / 安装包）
 * ============================================================
 * 同一份桌面壳有两种发行形态：开发态经 tsx 跑仓库源码、状态留在仓库根；安装包的
 * 代码在只读的 app.asar，必须直接跑预编译 runtime 并把状态迁到 userData。
 * 这里锁定两种布局的差异，并防止 main.ts 重新把启动入口硬编码回主进程。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDesktopLayout } from "../../desktop/paths.js";
import { DESKTOP_APP_ID, DESKTOP_PRODUCT_NAME } from "../../desktop/app-identity.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const REPO_ROOT = resolve(ROOT);
const USER_DATA = join("C:", "Users", "u", "AppData", "Roaming", "agentatlas");

test("开发态：服务经仓库内 tsx 跑源码，工作目录与状态都留在仓库根", () => {
  const layout = resolveDesktopLayout({
    isPackaged: false,
    appPath: join(REPO_ROOT, "desktop", "build"),
    moduleDir: join(REPO_ROOT, "desktop", "build"),
    userData: USER_DATA,
  });
  assert.deepEqual(layout.serverArgs, [join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs"), "src/server/index.ts"]);
  assert.equal(resolve(layout.cwd), REPO_ROOT);
  assert.deepEqual(layout.env, {});
});

test("安装包：服务直接跑 app.asar 里的预编译 runtime，状态迁到 userData", () => {
  const asar = join("C:", "Users", "u", "AppData", "Local", "Programs", "agentatlas", "resources", "app.asar");
  const layout = resolveDesktopLayout({ isPackaged: true, appPath: asar, moduleDir: join(asar, "desktop", "build"), userData: USER_DATA });
  assert.deepEqual(layout.serverArgs, [join(asar, "runtime", "server", "index.js")]);
  assert.equal(layout.cwd, USER_DATA);
  assert.deepEqual(layout.env, { AGENTATLAS_STATE_DIR: USER_DATA });
  assert.ok(!layout.cwd.includes("app.asar"), "工作目录不能落在只读的 app.asar 里");
});

test("主进程只经 resolveDesktopLayout 取启动参数，不在主进程硬编码入口", async () => {
  const source = await readFile(join(REPO_ROOT, "desktop", "main.ts"), "utf8");
  assert.match(source, /const LAYOUT = resolveDesktopLayout\(\{/);
  assert.match(source, /spawn\(process\.execPath, LAYOUT\.serverArgs, \{/);
  assert.match(source, /cwd: LAYOUT\.cwd/);
  assert.match(source, /\.\.\.process\.env,\s*\.\.\.LAYOUT\.env,/);
  assert.doesNotMatch(source, /spawn\(process\.execPath, \[\s*(tsxCli|path\.join)/);
  assert.match(source, /app\.setAppUserModelId\(DESKTOP_APP_ID\)/);
});

test("桌面应用身份唯一且与产品名一致", () => {
  assert.equal(DESKTOP_PRODUCT_NAME, "agentatlas");
  assert.equal(DESKTOP_APP_ID, "com.agentatlas.desktop");
});