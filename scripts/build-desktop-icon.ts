/**
 * scripts/build-desktop-icon.ts — 生成桌面安装包图标（icon.ico / icon.png）
 * ============================================================
 * 图标沿用应用内 logo：135° 蓝紫渐变圆角方块 + 白色闪电（lucide Zap 的轮廓，与顶栏一致）。
 * 本仓库没有 ImageMagick / Inkscape，这里用自带的 Electron（Chromium）离屏渲染矢量图，
 * 再手工拼 ICO（PNG 帧），不为一张图标引入新的构建依赖。
 * 用法：npm run icon:desktop。产物 desktop/packaging/icon.ico 与 icon.png 已入库，
 * 只有 logo 变化时才需要重跑。
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON_EXE = join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const OUT_DIR = join(ROOT, "desktop", "packaging");
/** Windows 图标帧；256×256 是 electron-builder 与资源管理器大图标视图的硬要求。 */
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
/** 另出一张大图：README、后续商店或 macOS 图标都从它出发。 */
const PNG_SIZE = 512;
/** 离屏窗口边长：只要装得下最大帧即可，规避系统对窗口最小尺寸的限制。 */
const RENDER_CANVAS = 1024;
/** 渲染超时：正常 1-2 秒内完成。 */
const RENDER_TIMEOUT_MS = 60_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** lucide v1.61 的 Zap 轮廓（ISC），与界面顶栏的闪电是同一个图形。 */
const BOLT_PATH =
  "M15.914 4a1.5 1.5 0 00-2.474-1.561l-9 9A1.5 1.5 0 005.5 14h4.002a.5.5 0 01.471.666L8.086 20a1.5 1.5 0 002.475 1.56l9-9A1.5 1.5 0 0018.5 10h-3.997a.5.5 0 01-.472-.667z";
/** 取色与 styles/base/tokens.css 的 --accent / --accent-2 一致；圆角比例同 .logo-mark（9/34）。 */
const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
  '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
  '<stop offset="0" stop-color="#5b8cff"/><stop offset="1" stop-color="#8b5cf6"/>' +
  "</linearGradient></defs>" +
  '<rect width="100" height="100" rx="26.5" fill="url(#g)"/>' +
  '<g transform="translate(18 18) scale(2.667)"><path d="' + BOLT_PATH + '" fill="#ffffff"/></g>' +
  "</svg>";

/** 在 Electron 主进程里执行：离屏窗口按像素尺寸逐帧渲染并落 PNG。 */
const OFFSCREEN_MAIN = `
import { app, BrowserWindow } from "electron";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
// Chromium 开关也会出现在 argv 里，所以约定：最后一个参数固定是 JSON 配置
const spec = JSON.parse(process.argv[process.argv.length - 1]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function render() {
  const win = new BrowserWindow({
    show: false, width: spec.canvas, height: spec.canvas, useContentSize: true,
    frame: false, transparent: true, resizable: false,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, backgroundThrottling: false },
  });
  await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(spec.html));
  for (const size of spec.sizes) {
    await win.webContents.executeJavaScript(
      "new Promise((resolve) => { const img = document.getElementById('icon'); img.width = " + size + "; img.height = " + size + ";" +
      "requestAnimationFrame(() => requestAnimationFrame(resolve)); })",
    );
    await sleep(120);
    const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
    const painted = image.getSize();
    if (painted.width !== size || painted.height !== size) {
      throw new Error("icon frame " + size + " rendered as " + painted.width + "x" + painted.height);
    }
    writeFileSync(join(spec.outDir, size + ".png"), image.toPNG());
  }
  win.destroy();
}
// ESM 入口不能在顶层 await app.whenReady()：Electron 要等入口模块求值完才发 ready，会互相等待。
app
  .whenReady()
  .then(render)
  .then(
    () => app.quit(),
    (err) => {
      process.stderr.write(String((err && err.stack) || err) + "\
");
      app.exit(1);
    },
  );
`;

function renderHtml(): string {
  const svgUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(ICON_SVG);
  return (
    '<!doctype html><html><head><meta charset="utf-8"><style>' +
    "html,body{margin:0;background:transparent;overflow:hidden}img{display:block}" +
    '</style></head><body><img id="icon" alt="" src="' + svgUrl + '"></body></html>'
  );
}

/** ICO 容器：6 字节文件头 + 每帧 16 字节目录 + 各帧 PNG 数据（Vista 起支持 PNG 帧）。 */
function buildIco(frames: Array<{ size: number; png: Buffer }>): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const directory = Buffer.alloc(16 * frames.length);
  let offset = header.length + directory.length;
  frames.forEach(({ size, png }, index) => {
    const entry = index * 16;
    directory.writeUInt8(size >= 256 ? 0 : size, entry);
    directory.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(png.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, directory, ...frames.map((frame) => frame.png)]);
}

async function main(): Promise<void> {
  const workDir = await mkdtemp(join(ROOT, "artifacts", "icon-"));
  try {
    const mainFile = join(workDir, "offscreen.mjs");
    await writeFile(mainFile, OFFSCREEN_MAIN, "utf8");
    const sizes = [...ICO_SIZES, PNG_SIZE];
    const child = spawn(
      ELECTRON_EXE,
      // 强制缩放比为 1：否则高分屏下截到的是放大后的物理像素
      ["--force-device-scale-factor=1", mainFile, JSON.stringify({ outDir: workDir, canvas: RENDER_CANVAS, html: renderHtml(), sizes })],
      { cwd: workDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    const timer = setTimeout(() => child.kill(), RENDER_TIMEOUT_MS);
    const exit = await new Promise<{ code: number | null }>((resolve) => child.once("exit", (code) => resolve({ code })));
    clearTimeout(timer);
    if (exit.code !== 0) throw new Error(`图标渲染失败（exit=${exit.code}）：\n${output.slice(-2000)}`);

    const frames: Array<{ size: number; png: Buffer }> = [];
    for (const size of sizes) {
      const png = await readFile(join(workDir, `${size}.png`));
      if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error(`${size}px 渲染结果不是 PNG`);
      frames.push({ size, png });
    }
    await mkdir(OUT_DIR, { recursive: true });
    const big = frames.find((frame) => frame.size === PNG_SIZE);
    if (!big) throw new Error("缺少大图帧");
    await writeFile(join(OUT_DIR, "icon.png"), big.png);
    const ico = buildIco(frames.filter((frame) => ICO_SIZES.includes(frame.size)));
    await writeFile(join(OUT_DIR, "icon.ico"), ico);
    console.log(`✓ 桌面图标已生成 → desktop/packaging/icon.ico（${ICO_SIZES.length} 帧，${ico.length} bytes）与 icon.png（${PNG_SIZE}px）`);
  } finally {
    // 成功失败都清掉临时渲染目录，避免 artifacts/ 里越积越多
    if (workDir.startsWith(join(ROOT, "artifacts", "icon-"))) {
      await rm(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}
main().catch((err) => {
  console.error(`✗ ${(err as Error).message}`);
  process.exit(1);
});