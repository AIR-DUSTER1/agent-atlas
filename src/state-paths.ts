/**
 * state-paths.ts — 运行时状态与默认工作区的路径入口
 * ============================================================
 * 会话日志、检查点、记忆、技能、审计、备份等可写状态默认落在仓库根：
 * <仓库根>/.setting/ 与 <仓库根>/.web-config.json。安装包的代码目录
 * （app.asar / Program Files）只读，桌面端主进程用 AGENTATLAS_STATE_DIR 把它们
 * 整体迁到用户数据目录，布局与开发态保持一致。
 * 红线：运行时代码不得再手写 ".setting" 路径，新增状态文件必须经过这里
 * （tests/unit/state-paths.test.ts 守门），否则安装包会写进只读目录而失败。
 * 本文件被 src 顶层与领域层复用，不得 import server / client。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 代码根：开发态为仓库根，安装包内为 app.asar 根。 */
export const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 状态目录下集中存放运行数据的子目录名；只有本文件可以拼这个字面量。 */
const SETTING_DIR_NAME = ".setting";

/**
 * 状态根：默认仓库根；设置 AGENTATLAS_STATE_DIR 后整体迁移（安装包、隔离测试）。
 * 该变量由父进程在启动时注入，运行中修改不生效。
 */
export function stateRoot(): string {
  const configured = process.env.AGENTATLAS_STATE_DIR?.trim();
  return configured ? resolve(configured) : CODE_ROOT;
}

/** 状态根下的顶层文件（如 .web-config.json）。 */
export function stateFile(name: string): string {
  return join(stateRoot(), name);
}

/** 状态根下的 .setting 子路径（会话、检查点、记忆、技能、审计等）。 */
export function settingFile(...segments: string[]): string {
  return settingFileUnder(stateRoot(), ...segments);
}

/** 任意根目录下的 .setting 子路径；供按显式部署根巡检的运维脚本使用。 */
export function settingFileUnder(root: string, ...segments: string[]): string {
  return join(root, SETTING_DIR_NAME, ...segments);
}

/**
 * 默认工作区（文件浏览、读写与终端的根）：开发态是仓库根；
 * 状态根被重定向时跟随到 <状态根>/workspace，避免安装包把只读的应用目录当项目。
 */
export function workspaceRoot(): string {
  return process.env.AGENTATLAS_STATE_DIR?.trim() ? join(stateRoot(), "workspace") : CODE_ROOT;
}
