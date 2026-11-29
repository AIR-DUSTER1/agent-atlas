/**
 * profile.ts — Agent 能力边界与工具装配契约
 * ============================================================
 * profile 只描述「这个 Agent 允许什么」：身份、提示词、工具 allowlist、审批文案。
 * 不执行 IO、不建图；general / estate 各自导出 profile，workflow 只消费 profile。
 *
 * 关键约束：工具执行必须使用 profile 自己的 tools 建 local map，
 * 禁止再引入全局 toolsByName，否则隔离退化成 prompt 约束。
 */
import type { StructuredToolInterface } from "@langchain/core/tools";

export type AgentProfileId = "general" | "estate" | "job";

export type ApprovalDescriptions = Record<string, (args: Record<string, unknown>) => string>;

/** 工具瞬时失败策略：只允许显式登记的只读工具自动重试。 */
export interface AgentToolRetryPolicy {
  /** 总尝试次数（含首次），执行层硬限制为 3。 */
  maxAttempts: number;
  /** 可安全自动重试的工具名；写操作、预约、对外联系不得列入。 */
  toolNames: readonly string[];
}

export interface AgentContextPolicy {
  /** 历史消息数量的极端防线；正常裁剪由模型窗口 token 预算决定。 */
  maxRecentMessages: number;
  /** 单条 ToolMessage 进入模型上下文前的字符上限。 */
  maxToolResultChars: number;
  /** @deprecated 旧字符预算字段；窗口裁剪只认 token 预算。 */
  maxContextChars: number;
}

export interface AgentProfile {
  id: AgentProfileId;
  displayName: string;
  systemPrompt: string;
  /** 当前 profile 允许模型调用的全部工具；执行节点只认这一份。 */
  tools: StructuredToolInterface[];
  /** 需要人工审批的工具名 → 审批卡片文案。未登记的工具直接执行。 */
  approvalDescriptions: ApprovalDescriptions;
  /** 可选：追加到需求分析 / 结果反思提示词的领域规则。 */
  analystGuidance?: string;
  reviewerGuidance?: string;
  /** 可选：仅对明确安全的只读工具启用瞬时故障自动重试。 */
  toolRetryPolicy?: AgentToolRetryPolicy;
  /** 可选：消息与工具结果预算；未配置时使用 workflow 的安全默认值。 */
  contextPolicy?: Partial<AgentContextPolicy>;
  /**
   * 可选：执行前必须由用户明确给到的槽位（如检索城市）。
   *
   * 为什么需要：需求分析由模型判定，遇到「其余条件都齐全、只缺一个执行前提」时
   * 模型常判 understood=true 再在回答正文里追问 —— 澄清卡不出现，用户只能手打，
   * 任务看起来卡住（真实事故：租房给了户型/预算/配套但没给城市）。
   * 提示词已写「必须澄清」，但 reasoning 型网关实测两次都不遵守，所以在分析节点
   * 之后用确定性检测兜底：用户消息里没出现该槽位的任何候选词就直接生成澄清卡。
   */
  clarifySlots?: readonly ProfileClarifySlot[];
}

/** 执行前必须确认的槽位（目前只用于城市这类强前提）。 */
export interface ProfileClarifySlot {
  /** 槽位标识，用于测试与日志（如 "city"）。 */
  id: string;
  /** 澄清卡题面。 */
  question: string;
  /** 用户消息里出现任意一个词即视为已提供；同义写法都列上。 */
  detect: readonly string[];
  /** 选项：至少两个，前端允许用户自定义输入补充。 */
  options: readonly { id: string; label: string; description?: string }[];
}

/** 会话 kind 到 profile 的派生规则；demo / external 没有可执行 profile。 */
export function profileIdForKind(kind: "agent" | "estate" | "job" | "demo" | "external"): AgentProfileId | null {
  if (kind === "agent") return "general";
  if (kind === "estate") return "estate";
  if (kind === "job") return "job";
  return null;
}

export function isAgentProfileId(value: unknown): value is AgentProfileId {
  return value === "general" || value === "estate" || value === "job";
}

/** 每个图实例自建的工具表；同名工具在装配期直接失败，避免静默覆盖。 */
export function createToolMap(tools: StructuredToolInterface[]): Map<string, StructuredToolInterface> {
  const map = new Map<string, StructuredToolInterface>();
  for (const item of tools) {
    if (map.has(item.name)) throw new Error(`Agent 工具名重复：${item.name}`);
    map.set(item.name, item);
  }
  return map;
}
