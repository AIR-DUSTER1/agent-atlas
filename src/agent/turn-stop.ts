/**
 * turn-stop.ts — 工具结果驱动的本轮终止契约
 * ============================================================
 * 某些工具一旦返回不可继续的系统状态（例如外部服务要求重新登录），继续回到模型
 * 只会重复调用同一能力。工具在 JSON 顶层返回 `stopAgent:true`，这里只检查当前
 * 最新 AI 工具调用的对应结果，避免历史标记误伤后续回合。
 */
import type { AIMessage, BaseMessage } from "@langchain/core/messages";

/** 工具声明的本轮停止原因；只保留可安全展示给用户的字段。 */
export interface ToolStopResult {
  stopAgent: true;
  error?: string;
  authRequired?: boolean;
  loginUrl?: string;
  action?: string;
}

/**
 * 会访问贝壳、可能因登录态失效返回 authRequired + stopAgent 的房产工具。
 * 早先白名单只登记 house_lookup / house_market，主查询 house_search 的登录失败
 * 不被识别 → 回答被反思反复回炉（真实事故：租房 Agent 把同一条登录说明重说三遍）。
 * 白名单只放本项目自己的工具，仍满足审核报告 P1-14 的边界：任意 ToolMessage
 * 文本恰好返回 JSON 不能切断本轮，只有这些工具显式声明 stopAgent 才生效。
 */
const ESTATE_STOP_TOOLS = [
  "house_search",
  "house_lookup",
  "house_market",
  "house_agents",
  "house_appoint",
  "house_contact",
] as const;

const STOP_TOOL_ALLOWLIST = new Set<string>([...ESTATE_STOP_TOOLS]);

function messageText(content: BaseMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
      return part.text;
    }
    return "";
  }).join("");
}

function parseToolStopResult(content: BaseMessage["content"]): ToolStopResult | null {
  const text = messageText(content).trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return null;
  try {
    const payload = JSON.parse(text) as Record<string, unknown>;
    if (payload.stopAgent !== true) return null;
    return {
      stopAgent: true,
      ...(typeof payload.error === "string" && payload.error.trim() ? { error: payload.error.trim() } : {}),
      ...(payload.authRequired === true ? { authRequired: true } : {}),
      ...(typeof payload.loginUrl === "string" && payload.loginUrl.trim() ? { loginUrl: payload.loginUrl.trim() } : {}),
      ...(typeof payload.action === "string" && payload.action.trim() ? { action: payload.action.trim() } : {}),
    };
  } catch {
    return null;
  }
}

/** 最新 AI 消息发起的任一工具返回 stopAgent:true 时，返回首个停止原因。 */
/** 导出给测试与其它模块复用：单个 ToolMessage 是否允许触发 stopAgent。 */
export function toolCanStopAgent(name: unknown): boolean {
  return typeof name === "string" && STOP_TOOL_ALLOWLIST.has(name);
}

/**
 * 需要用户先处理、模型无法靠换措辞补救的工具失败。
 * 与 stopAgent 的区别：这类失败仍允许模型给出解释性回答（例如求职采集登录预检
 * 中止时说明「去哪个入口登录、或先采个大概」），只是反思节点不得把它当
 * 「任务未完成」反复回炉。
 */
export interface ToolUserActionBlocker {
  kind: "login" | "config" | "wait" | "human-control";
  tool: string;
  reason?: string;
}

/**
 * 允许声明「需要用户处理 / 等待」的工具白名单。贝壳工具与求职采集同属外部站点，
 * 登录态失效、数据目录不可写、服务限流冷却都不是换措辞能解决的。
 */
const BLOCKER_TOOL_ALLOWLIST = new Set<string>([...ESTATE_STOP_TOOLS, "job_collect"]);

/** 控制权跳过是浏览器工具专用结果；只认最新一次浏览器工具，避免成功后仍误报。 */
export interface BrowserControlSkip {
  tool: string;
  reason: string;
}

export function latestBrowserControlSkip(messages: readonly BaseMessage[]): BrowserControlSkip | null {
  let turnStart = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.getType() === "human") {
      turnStart = index + 1;
      break;
    }
  }
  for (let index = messages.length - 1; index >= turnStart; index -= 1) {
    const message = messages[index];
    if (!message || message.getType() !== "tool") continue;
    const name = (message as { name?: unknown }).name;
    if (typeof name !== "string" || !name.startsWith("browser_")) continue;
    const text = messageText(message.content).trim();
    if (!text.startsWith("{") || !text.endsWith("}")) return null;
    try {
      const payload = JSON.parse(text) as Record<string, unknown>;
      if (payload.browserSkipped !== true) return null;
      return {
        tool: name,
        reason: typeof payload.skipReason === "string" && payload.skipReason.trim()
          ? payload.skipReason.trim()
          : typeof payload.error === "string" && payload.error.trim()
            ? payload.error.trim()
            : "用户正在操作浏览器，AI 未获得控制权",
      };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * 本轮（最后一条 HumanMessage 之后）是否已有工具结果明确要求用户先处理。
 *
 * 真实事故：求职采集因智联招聘未登录中止、租房搜索因贝壳登录失效中止，结论已经
 * 写明登录步骤，反思节点仍判「没有数据、任务未完成」并回炉；temperature=0 的模型
 * 每轮原样重说同一段话，用户看到三条重复回答。登录拦截、配置不可写、服务冷却
 * 都属于「人没处理 / 时间没到之前模型无能为力」。
 */
export function latestTurnToolBlocker(messages: readonly BaseMessage[]): ToolUserActionBlocker | null {
  const browserSkip = latestBrowserControlSkip(messages);
  if (browserSkip) return { kind: "human-control", tool: browserSkip.tool, reason: browserSkip.reason };
  let turnStart = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.getType() === "human") {
      turnStart = index + 1;
      break;
    }
  }
  for (let index = turnStart; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.getType() !== "tool") continue;
    const name = (message as { name?: unknown }).name;
    if (typeof name !== "string" || !BLOCKER_TOOL_ALLOWLIST.has(name)) continue;
    const text = messageText(message.content).trim();
    if (!text.startsWith("{") || !text.endsWith("}")) continue;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (payload.authRequired === true || (Array.isArray(payload.needsLogin) && payload.needsLogin.length > 0)) {
      return { kind: "login", tool: name };
    }
    // 贝壳限流冷却：工具明确给出 retryAfterMs，任何重试都必须等时间过去。
    if (payload.cooldownActive === true || (typeof payload.retryAfterMs === "number" && payload.retryAfterMs > 0)) {
      return { kind: "wait", tool: name };
    }
    if (payload.retryable === false) {
      return { kind: "config", tool: name };
    }
  }
  return null;
}

export function latestToolStopResult(messages: readonly BaseMessage[]): ToolStopResult | null {
  let lastAiIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.getType() === "ai") {
      lastAiIndex = index;
      break;
    }
  }
  if (lastAiIndex < 0) return null;

  const lastAi = messages[lastAiIndex] as AIMessage;
  const callIds = new Set((lastAi.tool_calls ?? []).map((call) => call.id).filter(Boolean));
  for (let index = lastAiIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || message.getType() !== "tool") continue;
    const toolCallId = (message as { tool_call_id?: unknown }).tool_call_id;
    if (callIds.size > 0 && (typeof toolCallId !== "string" || !callIds.has(toolCallId))) continue;
    const toolName = (message as { name?: unknown }).name;
    if (typeof toolName !== "string" || !STOP_TOOL_ALLOWLIST.has(toolName)) continue;
    const stop = parseToolStopResult(message.content);
    if (stop) return stop;
  }
  return null;
}

/** 最新 AI 消息发起的任一工具返回 stopAgent:true 时结束本轮。 */
export function toolResultsStopTurn(messages: readonly BaseMessage[]): boolean {
  return latestToolStopResult(messages) !== null;
}
