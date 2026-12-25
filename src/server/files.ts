/**
 * ============================================================
 * files.ts — 文件上下文：项目文件夹 / 远程文件夹 / 本地上传
 * ============================================================
 * 三种给 Agent 附加文件的来源：
 *   1. 项目文件夹    —— 服务端仓库根目录（默认授权），可浏览/选择
 *   2. 远程文件夹    —— Web 是 B/S 架构，服务器即「远程」：
 *                      用户输入服务器上的绝对路径，显式授权后可浏览。
 *                      ⚠ 这会把该目录暴露给网页端，仅适合本地/可信环境
 *   3. 本地上传      —— 云端部署时服务器没有用户的本机文件，
 *                      浏览器选文本文件上传到内存暂存区（重启即失）
 *
 * 安全设计：
 *   - 浏览/读取只允许「已授权根」之内：resolve 后做前缀校验（win32 忽略大小写）；
 *   - 列目录跳过 node_modules / .git / dist；
 *   - 上传仅支持文本（检测 \0），有字符数上限，暂存区有容量上限（LRU 淘汰）；
 *   - 发送时服务端读取文件内容并拼进用户消息（单文件超长截断），
 *     前端只传「引用」，不传内容 —— 保证附件内容始终经过授权校验。
 */
import { promises as fsp } from "node:fs";
import { join, resolve, basename, dirname, sep, relative, extname } from "node:path";
import { workspaceRoot } from "../state-paths.js";
import { randomUUID } from "node:crypto";
import { userContextOrLocal } from "./middleware/user-context.js";

// 默认工作区根（项目文件夹）：开发态为仓库根；状态根被重定向后（安装包）是
// <状态根>/workspace，避免把只读的应用目录当项目。层数与重定向由 state-paths 解析。
const PROJECT_ROOT = workspaceRoot();
export { PROJECT_ROOT };
export const SKIPPED_DIRS = new Set(["node_modules", ".git", "dist", ".setting", ".playwright-mcp"]);

/**
 * 确保默认工作区存在：安装包的 <状态根>/workspace 在用户数据目录，首次启动才创建；
 * 开发态是仓库根，调用即空操作。创建失败说明状态根不可写，交给启动流程直接报错。
 */
export async function ensureDefaultWorkspace(): Promise<void> {
  await fsp.mkdir(PROJECT_ROOT, { recursive: true });
}
const MAX_LIST_ENTRIES = 2000;
const MAX_READ_CHARS = 300_000;    // /api/fs/read 单文件上限
const MAX_UPLOAD_CHARS = 400_000;  // 上传单文件上限（字符）
const MAX_UPLOAD_FILES = 40;       // 暂存区文件数（LRU）
const MAX_ATTACH_FILES = 5;        // 单条消息最多附加文件数
const MAX_ATTACH_CHARS = 100_000;  // 发送时单文件截断阈值
const MAX_SEARCH_RESULTS = 20;     // @ 文件搜索最多展示条数
const MAX_SEARCH_CANDIDATES = 200; // 先收集候选再按相关度排序
const MAX_SEARCH_SCAN = 5000;      // 扫描条目上限，避免大仓库阻塞事件循环
const MAX_SEARCH_DEPTH = 12;       // 递归深度上限，防异常目录结构

/** @ 文件搜索只列可直接作为文本附件读取的常见扩展名 */
const SEARCH_TEXT_EXTS = new Set([
  ".md", ".txt", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css", ".html",
  ".yml", ".yaml", ".toml", ".ini", ".conf", ".properties", ".sql", ".xml",
  ".py", ".go", ".rs", ".java", ".kt", ".c", ".h", ".cpp", ".cs", ".php", ".rb",
  ".sh", ".bat", ".ps1", ".vue", ".svelte", ".graphql", ".gql",
]);

const SEARCH_SKIPPED_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "composer.lock", "cargo.lock", "poetry.lock",
]);

/** 点文件 / 密钥 / 证书不进 @ 搜索；与 RAG 入库的跳过规则保持一致 */
function isSearchableFile(name: string): boolean {
  if (name.startsWith(".")) return false;
  if (SEARCH_SKIPPED_FILES.has(name.toLowerCase())) return false;
  if (/(?:^|[._-])(key|pem|p12|pfx|crt|cer)$/i.test(name)) return false;
  const ext = extname(name).toLowerCase();
  if (ext) return SEARCH_TEXT_EXTS.has(ext);
  return /^(dockerfile|makefile|license|readme)$/i.test(name);
}

/** 每个用户独立维护可浏览根，禁止一个用户看到另一个用户的目录授权。 */
const authorizedRoots = new Map<string, Map<string, string>>();

// ---------------------------------------------------------------------------
// 路径授权
// ---------------------------------------------------------------------------
function samePrefix(child: string, root: string): boolean {
  const norm = (s: string) => (process.platform === "win32" ? s.toLowerCase() : s);
  const c = norm(child);
  const r = norm(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

function userRoots(userId: string, role: "admin" | "member"): Map<string, string> {
  let roots = authorizedRoots.get(userId);
  if (!roots) {
    roots = new Map<string, string>();
    authorizedRoots.set(userId, roots);
  }
  // 管理员空授权根自动获得仓库根；member 必须由用户显式添加项目/远程文件夹，
  // 不得在 roots 为空时把整个服务器仓库塞进去（审核报告 P0-2）。
  if (role === "admin" && !roots.size) roots.set(PROJECT_ROOT, "项目根");
  return roots;
}
function currentUserRoots(): Map<string, string> {
  const context = userContextOrLocal();
  return userRoots(context.userId, context.role);
}

function assertAuthorized(absPath: string): void {
  for (const root of currentUserRoots().keys()) {
    if (samePrefix(absPath, root)) return;
  }
  throw new Error("路径未授权：只能浏览当前用户已添加的项目根或远程文件夹");
}
export { assertAuthorized };

export function listRoots(): Array<{ path: string; name: string }> {
  return [...currentUserRoots().entries()].map(([path, name]) => ({ path, name }));
}

/** 注册一个可浏览根（项目管理/云端文件夹用）；返回是否为新授权 */
export function authorizeRoot(path: string, name: string): boolean {
  const p = resolve(path);
  const roots = currentUserRoots();
  if (roots.has(p)) return false;
  roots.set(p, name);
  return true;
}

/** 撤销一个可浏览根（删除项目时） */
export function unauthorizeRoot(path: string): void {
  currentUserRoots().delete(resolve(path));
}

/** 授权一个服务器上的文件夹作为可浏览根（「远程文件夹」功能） */
export async function openRemoteRoot(rawPath: string): Promise<{ path: string; name: string }> {
  const p = resolve(rawPath.trim());
  if (!p) throw new Error("路径不能为空");
  const st = await fsp.stat(p).catch(() => { throw new Error("路径不存在"); });
  if (!st.isDirectory()) throw new Error("该路径不是文件夹");
  const roots = currentUserRoots();
  if (!roots.has(p)) {
    if (roots.size >= 12) throw new Error("已授权文件夹数量达上限（12 个）");
    roots.set(p, basename(p) || p);
  }
  return { path: p, name: basename(p) || p };
}

// ---------------------------------------------------------------------------
// 目录浏览
// ---------------------------------------------------------------------------
export interface FsEntry { name: string; type: "dir" | "file"; size: number }

export async function listDir(rawPath?: string): Promise<{
  path: string;
  name: string;
  parent: string | null;
  roots: Array<{ path: string; name: string }>;
  entries: FsEntry[];
}> {
  const target = resolve(rawPath?.trim() || PROJECT_ROOT);
  assertAuthorized(target);
  const st = await fsp.stat(target).catch(() => { throw new Error("路径不存在"); });
  if (!st.isDirectory()) throw new Error("该路径不是文件夹");

  const dirents = await fsp.readdir(target, { withFileTypes: true })
    .catch((e: Error) => { throw new Error("无法读取目录：" + e.message); });

  const entries: FsEntry[] = [];
  for (const d of dirents) {
    if (d.isDirectory() && SKIPPED_DIRS.has(d.name)) continue;
    let size = 0;
    if (d.isFile()) {
      size = await fsp.stat(join(target, d.name)).then((s) => s.size).catch(() => 0);
    }
    entries.push({ name: d.name, type: d.isDirectory() ? "dir" : "file", size });
    if (entries.length >= MAX_LIST_ENTRIES) break;
  }
  entries.sort((a, b) => (a.type !== b.type ? (a.type === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));

  const rootOf = [...currentUserRoots().keys()].find((r) => samePrefix(target, r));
  const parent = rootOf && target !== rootOf ? dirname(target) : null;
  return {
    path: target,
    name: basename(target) || target,
    parent,
    roots: listRoots(),
    entries,
  };
}

export interface FileSearchHit {
  path: string;
  name: string;
  rel: string;
  rootName: string;
  size: number;
}

/**
 * 在已授权根内搜索文本文件（@ 提及用）。
 * 只返回 20 条；空查询返回根目录下最先扫到的 20 个文件，供刚输入 @ 时直接选择。
 * 安全边界与 listDir 一致：不越过 authorizedRoots，跳过 SKIPPED_DIRS / 点目录 / 密钥文件。
 */
export async function searchFiles(queryRaw: string): Promise<{
  files: FileSearchHit[];
  scanned: number;
  truncated: boolean;
}> {
  const query = queryRaw.trim().toLowerCase();
  const candidates: Array<FileSearchHit & { score: number }> = [];
  const seen = new Set<string>();
  let scanned = 0;
  let truncated = false;

  const normPath = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

  async function walk(root: string, rootName: string, dir: string, depth: number): Promise<void> {
    if (truncated || depth > MAX_SEARCH_DEPTH) {
      if (depth > MAX_SEARCH_DEPTH) truncated = true;
      return;
    }
    let dirents;
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      if (scanned >= MAX_SEARCH_SCAN || candidates.length >= MAX_SEARCH_CANDIDATES) {
        truncated = true;
        return;
      }
      scanned += 1;
      if (d.isDirectory()) {
        if (SKIPPED_DIRS.has(d.name) || d.name.startsWith(".")) continue;
        await walk(root, rootName, join(dir, d.name), depth + 1);
        continue;
      }
      if (!d.isFile() || !isSearchableFile(d.name)) continue;

      const full = join(dir, d.name);
      const key = normPath(full);
      if (seen.has(key)) continue;
      seen.add(key);

      const rel = relative(root, full).split(sep).join("/");
      if (query && !`${d.name}\n${rel}`.toLowerCase().includes(query)) continue;

      const nameLower = d.name.toLowerCase();
      const score = !query ? 0
        : nameLower === query ? 0
        : nameLower.startsWith(query) ? 1
        : nameLower.includes(query) ? 2
        : 3;
      const size = await fsp.stat(full).then((s) => s.size).catch(() => 0);
      candidates.push({ path: full, name: d.name, rel, rootName, size, score });

      if (!query && candidates.length >= MAX_SEARCH_RESULTS) return;
    }
  }

  for (const [root, rootName] of currentUserRoots()) {
    await walk(root, rootName, root, 0);
    if (truncated || (!query && candidates.length >= MAX_SEARCH_RESULTS)) break;
  }

  candidates.sort((a, b) =>
    a.score - b.score ||
    a.rel.length - b.rel.length ||
    a.rel.localeCompare(b.rel)
  );
  return {
    files: candidates.slice(0, MAX_SEARCH_RESULTS).map(({ score: _score, ...file }) => file),
    scanned,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// 文件读取（发送前由服务端执行，前端只传引用）
// ---------------------------------------------------------------------------
export interface FileContent {
  name: string;
  content: string;
  truncated: boolean;
  size: number;
  binary: boolean;
}

export async function readFileAuthorized(rawPath: string): Promise<FileContent> {
  const p = resolve(rawPath.trim());
  assertAuthorized(p);
  const st = await fsp.stat(p).catch(() => { throw new Error("文件不存在"); });
  if (st.isDirectory()) throw new Error("这是一个文件夹，请选择文件");
  const buf = await fsp.readFile(p);
  if (buf.subarray(0, 8000).includes(0)) {
    return { name: basename(p), content: "", truncated: false, size: st.size, binary: true };
  }
  const content = buf.toString("utf8");
  const truncated = content.length > MAX_READ_CHARS;
  return {
    name: basename(p),
    content: truncated ? content.slice(0, MAX_READ_CHARS) : content,
    truncated,
    size: st.size,
    binary: false,
  };
}

// ---------------------------------------------------------------------------
// 本地上传（云端部署场景：服务器没有用户的本机文件）
// 支持文本文件（读内容）与图片（dataURL，多模态模型可用）
// ---------------------------------------------------------------------------
export interface StoredUpload {
  name: string;
  kind: "text" | "image";
  /** text = 文件文本；image = dataURL（data:image/...;base64,…） */
  content: string;
  size: number;
  at: number;
  userId: string;
}

const uploads = new Map<string, StoredUpload>();

const MAX_UPLOAD_IMAGE_CHARS = 6_000_000; // 图片 dataURL 上限（约 4.5MB 原图）

/** 保存上传：image=true 时 content 为 dataURL（多模态模型可消费） */
export function storeUpload(name: string, content: string, image = false): { id: string; name: string; size: number; kind: "text" | "image" } {
  const kind: "text" | "image" = image ? "image" : "text";
  if (kind === "image") {
    if (!/^data:image\/(png|jpe?g|webp|gif|bmp);base64,/.test(content)) {
      throw new Error("图片上传内容必须是 dataURL（data:image/...;base64,…）");
    }
    if (content.length > MAX_UPLOAD_IMAGE_CHARS) {
      throw new Error(`图片过大（超过约 4.5MB）`);
    }
  } else {
    if (content.includes("\0")) throw new Error("不支持二进制文件，请上传文本文件（.md/.ts/.json/…）或图片");
    if (!content.length) throw new Error("文件内容为空");
    if (content.length > MAX_UPLOAD_CHARS) {
      throw new Error(`文件过大（超过 ${Math.round(MAX_UPLOAD_CHARS / 1000)}k 字符）`);
    }
  }
  const id = randomUUID();
  const userId = userContextOrLocal().userId;
  uploads.set(id, { name, kind, content, size: content.length, at: Date.now(), userId });
  const owned = [...uploads.entries()].filter(([, item]) => item.userId === userId);
  while (owned.length > MAX_UPLOAD_FILES) {
    const oldest = owned.shift();
    if (!oldest) break;
    uploads.delete(oldest[0]);
  }
  return { id, name, size: content.length, kind };
}

export function getUpload(id: string): StoredUpload | undefined {
  const item = uploads.get(id);
  return item?.userId === userContextOrLocal().userId ? item : undefined;
}

// ---------------------------------------------------------------------------
// 发送组装：把附件内容拼进用户消息（供 4 个 Demo 的图与 mock 共用）
// ---------------------------------------------------------------------------
export interface ChatFileRef { kind?: string; path?: string; uploadId?: string; name?: string }
export interface ResolvedFile { name: string; kind: "text" | "image"; content: string; truncated: boolean }

function truncateForChat(name: string, content: string, kind: "text" | "image" = "text"): ResolvedFile {
  if (content.length <= MAX_ATTACH_CHARS) return { name, content, truncated: false, kind };
  return {
    name,
    content: content.slice(0, MAX_ATTACH_CHARS) + `\n\n…（文件过长已截断，原始 ${content.length} 字符）`,
    truncated: true,
    kind,
  };
}

/**
 * 解析聊天里的文件引用 → 实际内容；任何无效引用抛错（路由层转 400）。
 * allowImages=false（纯文本模型）时图片引用会抛错，由前端提示改用多模态模型。
 */
export async function resolveChatFiles(refs: ChatFileRef[], allowImages: boolean): Promise<ResolvedFile[]> {
  const out: ResolvedFile[] = [];
  for (const ref of refs.slice(0, MAX_ATTACH_FILES)) {
    if (ref && ref.kind === "upload" && ref.uploadId) {
      const up = getUpload(ref.uploadId);
      if (!up) throw new Error(`上传的文件「${ref.name || ref.uploadId}」已过期（服务重启会清空，请重新上传）`);
      if (up.kind === "image") {
        if (!allowImages) {
          throw new Error(`「${up.name}」是图片，当前启用的模型不支持多模态 —— 请在 ⚙ 设置里把该模型的「多模态」勾上，或改用文本附件`);
        }
        out.push({ name: up.name, kind: "image", content: up.content, truncated: false });
      } else {
        out.push(truncateForChat(up.name, up.content, "text"));
      }
    } else if (ref && ref.kind === "fs" && ref.path) {
      const f = await readFileAuthorized(ref.path);
      if (f.binary) throw new Error(`「${ref.name || f.name}」是二进制文件，暂不支持附加`);
      out.push(truncateForChat(ref.name || f.name, f.content, "text"));
    } else {
      throw new Error("无效的文件引用");
    }
  }
  return out;
}

/** 附件拼进消息后的文本部分（多模态时配合 image parts 一起发送） */
export function assembleMessageWithFiles(message: string, files: ResolvedFile[]): string {
  const textFiles = files.filter((f) => f.kind === "text");
  const imageNames = files.filter((f) => f.kind === "image").map((f) => f.name);
  const header: string[] = [];
  if (textFiles.length) {
    const blocks = textFiles.map((f, i) =>
      `--- 附件 ${i + 1}: ${f.name}${f.truncated ? "（超长已截断）" : ""} ---\n${f.content}\n--- 附件 ${i + 1} 结束 ---`
    );
    header.push(`【用户附加了以下 ${textFiles.length} 个文件，回答时请参考其内容】\n${blocks.join("\n\n")}`);
  }
  if (imageNames.length) {
    header.push(`【用户附加了 ${imageNames.length} 张图片：${imageNames.join("、")}（见消息中的图片输入）】`);
  }
  if (!header.length) return message;
  return `${header.join("\n\n")}\n\n【用户消息】${message}`;
}

/**
 * 组装 HumanMessage 的内容：
 *  - 纯文本附件 / 纯文本模型 → 字符串；
 *  - 有图片且模型多模态 → 内容块数组（text + image_url dataURL，OpenAI 兼容格式）。
 */
export function buildUserContent(
  message: string,
  files: ResolvedFile[],
  modality: "text" | "vision"
): string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> {
  const text = assembleMessageWithFiles(message, files);
  const images = files.filter((f) => f.kind === "image");
  if (modality !== "vision" || !images.length) return text;
  return [
    { type: "text", text },
    ...images.map((f) => ({ type: "image_url" as const, image_url: { url: f.content } })),
  ];
}
