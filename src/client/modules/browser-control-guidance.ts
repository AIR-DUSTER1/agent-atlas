/**
 * browser-control-guidance.ts — 浏览器控制权跳过结果的用户可见收口
 * ============================================================
 * 职责：解析 Browser Use 工具返回的 browserSkipped 结果，在最终结论之后补一条
 * 结构化“已完成 / 已跳过 / 原因 / 恢复方式”，避免模型只把控制权冲突写进思考过程。
 * 只读工具结果，不请求网络、不读取页面正文；不记录用户输入内容。
 */
import type { AssistantPart, TextPart } from "./types.js";

interface BrowserSkipPayload {
  browserSkipped?: unknown;
  action?: unknown;
  error?: unknown;
  skipReason?: unknown;
  browserControl?: {
    mode?: unknown;
    waited?: unknown;
    maxWaits?: unknown;
  };
  currentPage?: {
    title?: unknown;
    url?: unknown;
  };
}

export interface BrowserControlSkip {
  tool: string;
  action: string;
  reason: string;
  waited: number;
  maxWaits: number;
  pageTitle: string;
  pageUrl: string;
}

const NOTICE_HEAD = "**执行摘要：浏览器任务已跳过**";

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parse(content: string): BrowserSkipPayload | null {
  try {
    const value = JSON.parse(content) as unknown;
    return value && typeof value === "object" ? value as BrowserSkipPayload : null;
  } catch {
    return null;
  }
}

/** 从单个工具结果解析控制权跳过；普通 Browser Use 失败不会误报。 */
export function browserControlSkipFromTool(toolName: string, content: string): BrowserControlSkip | null {
  if (!toolName.startsWith("browser_")) return null;
  const payload = parse(content);
  if (!payload || payload.browserSkipped !== true) return null;
  const control = payload.browserControl;
  return {
    tool: toolName,
    action: text(payload.action) || "browser",
    reason: text(payload.skipReason) || text(payload.error) || "用户正在操作浏览器，AI 未获得控制权",
    waited: typeof control?.waited === "number" ? control.waited : 3,
    maxWaits: typeof control?.maxWaits === "number" ? control.maxWaits : 3,
    pageTitle: text(payload.currentPage?.title),
    pageUrl: text(payload.currentPage?.url),
  };
}

/** 取本轮最后一个控制权跳过结果；同一轮多个工具调用只提示一次。 */
export function latestBrowserControlSkip(parts: readonly AssistantPart[]): BrowserControlSkip | null {
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part?.p !== "tool" || !part.result) continue;
    const skip = browserControlSkipFromTool(part.name, part.result.content);
    if (skip) return skip;
  }
  return null;
}

function completedWork(parts: readonly AssistantPart[]): string {
  const names = new Set<string>();
  for (const part of parts) {
    if (part.p !== "tool" || !part.result || part.result.isError || part.name.startsWith("browser_")) continue;
    if (part.name) names.add(part.name);
  }
  if (!names.size) return "本轮没有其他可独立完成的工具结果，当前对话状态已保留";
  return `本轮已完成的其他工具步骤：${[...names].slice(0, 6).join("、")}；具体结果见上方结论`;
}

/** 生成固定、可复制的执行摘要。 */
export function browserControlSkipNotice(skip: BrowserControlSkip, parts: readonly AssistantPart[]): string {
  const page = skip.pageTitle || skip.pageUrl;
  const pageLine = page ? `当前页面：${page}` : "当前页面仍保留在右侧 Browser Use 中";
  return [
    NOTICE_HEAD,
    "",
    `- 跳过原因：${skip.reason}。`,
    `- 当前结果：${completedWork(parts)}。`,
    `- 未执行动作：${skip.action}；${pageLine}。`,
    `- 恢复方式：把右侧「浏览器控制」切换为「AI 操作」，然后回复“继续”。`,
  ].join("\n");
}

/** 历史回放和流式完成共用：缺摘要时在 parts 末尾补一条，已有的不重复插入。 */
export function ensureBrowserControlSkipPart(parts: AssistantPart[]): TextPart | null {
  if (parts.some((part) => part.p === "text" && part.text.startsWith(NOTICE_HEAD))) return null;
  const skip = latestBrowserControlSkip(parts);
  if (!skip) return null;
  const part: TextPart = {
    p: "text",
    text: browserControlSkipNotice(skip, parts),
    streaming: false,
  };
  parts.push(part);
  return part;
}