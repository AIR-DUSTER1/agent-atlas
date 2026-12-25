/**
 * paths.ts — 桌面端运行布局（开发态 / 安装包）
 * ============================================================
 * 桌面壳 = 原生窗口 + 托管的 Web 服务。两种发行形态只在「服务怎么起、状态放哪」不同：
 *  - 开发态：仓库根即代码根，服务经 tsx 直跑 TS；状态落在仓库根（.setting/、.web-config.json）。
 *  - 安装包：代码在 app.asar（只读），服务直接跑预编译的 runtime/server/index.js；
 *    状态整体迁到 userData（AGENTATLAS_STATE_DIR，见 src/state-paths.ts），工作目录也在
 *    那里，dotenv 读取 <userData>/.env。
 * 纯函数、不依赖 Electron，便于单测；main.ts 只负责把结果接到 spawn。
 */
import { join } from "node:path";

export interface DesktopLayoutInput {
  isPackaged: boolean;
  /** app.getAppPath()：安装包内是 app.asar 根 */
  appPath: string;
  /** 编译产物目录 desktop/build；开发态据此回推出仓库根 */
  moduleDir: string;
  /** app.getPath("userData") */
  userData: string;
}

export interface DesktopLayout {
  /** 服务子进程的启动参数（接在 process.execPath 之后） */
  serverArgs: string[];
  /** 服务子进程工作目录：dotenv 从这里读取 .env */
  cwd: string;
  /** 需要额外注入服务子进程的环境变量 */
  env: Record<string, string>;
}

export function resolveDesktopLayout(input: DesktopLayoutInput): DesktopLayout {
  if (input.isPackaged) {
    return {
      serverArgs: [join(input.appPath, "runtime", "server", "index.js")],
      cwd: input.userData,
      env: { AGENTATLAS_STATE_DIR: input.userData },
    };
  }
  const repoRoot = join(input.moduleDir, "..", "..");
  return {
    serverArgs: [join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs"), "src/server/index.ts"],
    cwd: repoRoot,
    env: {},
  };
}