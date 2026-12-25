/**
 * desktop-package.test.ts — 桌面安装包的静态契约
 * ============================================================
 * 安装包是「编译产物 + 生产依赖」的白名单集合，一次写宽就会把源码、密钥或本机数据
 * 发给用户。CI 是 Linux、不产出 Windows 安装包，所以这里把能静态判断的约束全部守住：
 * 依赖分类、身份一致、白名单范围、安装/卸载行为、预编译层级、忽略规则与图标资源。
 * 真实打包与启动验收在本机 Windows 上执行：npm run pack:desktop && npm run smoke:desktop -- --packaged。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DESKTOP_APP_ID, DESKTOP_PRODUCT_NAME } from "../../desktop/app-identity.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

async function text(relative: string): Promise<string> {
  return readFile(join(ROOT, relative), "utf8");
}

async function isFile(relative: string): Promise<boolean> {
  return (await stat(join(ROOT, relative)).catch(() => null))?.isFile() ?? false;
}

test("electron-builder 只作为开发依赖存在，不进生产镜像；包入口指向桌面壳", async () => {
  const pkg = JSON.parse(await text("package.json")) as {
    main?: string;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(pkg.main, "desktop/build/main.js");
  assert.ok(pkg.devDependencies?.["electron-builder"]);
  assert.ok(!pkg.dependencies?.["electron-builder"]);
  assert.ok(!pkg.dependencies?.electron);
});

test("安装包配置：身份一致、白名单只含编译产物、用户级安装且卸载保留数据", async () => {
  const { default: config } = (await import("../../electron-builder.config.js")) as { default: Record<string, any> };
  assert.equal(config.appId, DESKTOP_APP_ID);
  assert.equal(config.productName, DESKTOP_PRODUCT_NAME);
  assert.equal(config.asar, true);
  assert.deepEqual(config.electronLanguages, ["zh-CN", "en-US"]);
  assert.equal(config.npmRebuild, false);
  assert.deepEqual(
    (config.files as string[]).filter((pattern) => !pattern.startsWith("!")).sort(),
    ["desktop/build/**", "package.json", "runtime/**"],
  );
  assert.deepEqual(config.win.target, [{ target: "nsis", arch: ["x64"] }]);
  assert.ok(await isFile(config.win.icon), `缺少图标 ${config.win.icon}`);
  assert.equal(config.nsis.oneClick, false);
  assert.equal(config.nsis.perMachine, false);
  assert.equal(config.nsis.deleteAppDataOnUninstall, false);
});

test("运行时 build-info 按「本文件旁的 server/public」定位，源码树与安装包的 runtime 树通用", async () => {
    const versioning = await import("../../src/versioning.js");
    assert.equal(
      versioning.resolveBuildInfoFile(versioning.PROJECT_ROOT),
      join(ROOT, "src", "server", "public", "build-info.json"),
    );
    const fixtureRoot = join(ROOT, "tmp-versioning-fixture");
    assert.equal(versioning.resolveBuildInfoFile(fixtureRoot), join(fixtureRoot, "src", "server", "public", "build-info.json"));
  });

test("预编译配置排除前端源码与产物，输出层级与服务端的路径约定一致", async () => {
  const tsconfig = JSON.parse(await text("tsconfig.runtime.json")) as {
    compilerOptions?: Record<string, unknown>;
    exclude?: string[];
  };
  assert.equal(tsconfig.compilerOptions?.outDir, "runtime");
  assert.equal(tsconfig.compilerOptions?.rootDir, "src");
  assert.equal(tsconfig.compilerOptions?.sourceMap, false);
  for (const excluded of ["src/client", "src/server/public"]) assert.ok(tsconfig.exclude?.includes(excluded));
});

test("预编译产物与安装包输出既不进 Git，也不进 Docker 构建上下文", async () => {
  const gitignore = await text(".gitignore");
  assert.match(gitignore, /^\/runtime\/$/m);
  assert.match(gitignore, /^dist\/$/m);
  assert.match(await text(".dockerignore"), /^runtime$/m);
});

test("图标资源有效：ICO 头部正确且含 16 与 256 帧，大图是 PNG", async () => {
  const ico = await readFile(join(ROOT, "desktop/packaging/icon.ico"));
  assert.equal(ico.readUInt32LE(0), 0x00010000, "ICO 保留位与类型");
  const count = ico.readUInt16LE(4);
  const sizes = Array.from({ length: count }, (_, index) => ico.readUInt8(6 + index * 16) || 256);
  assert.ok(sizes.includes(16));
  assert.ok(sizes.includes(256));
  const png = await readFile(join(ROOT, "desktop/packaging/icon.png"));
  assert.equal(png.subarray(1, 4).toString("ascii"), "PNG");
});