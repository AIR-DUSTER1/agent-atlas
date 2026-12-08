/**
 * modules/reasoning-display.ts — 思考等级快捷菜单的展示规则
 * ============================================================
 * 后端方言只提供供应商原生有效档位；快捷菜单隐藏不发送参数的「供应商默认」，
 * 并去掉「思考·」「强度·」等重复前缀。
 */
import type { ReasoningLevel } from "./types-api.js";

export function isQuickReasoningLevelHidden(level: ReasoningLevel): boolean {
  return level.id === "default";
}

export function visibleQuickReasoningLevels(
  levels: readonly ReasoningLevel[] | undefined,
): ReasoningLevel[] {
  return (levels ?? []).filter((level) => !isQuickReasoningLevelHidden(level));
}

export function simplifyReasoningLabel(label: string): string {
  return label
    .replace(/^思考[·:：]\s*/, "")
    .replace(/^强度[·:：]\s*/, "")
    .replace(/^开启思考（默认强度）$/, "默认强度")
    .trim();
}

/**
 * 档位说明的展示行：去掉末尾括号里的真实请求参数（如 reasoning_effort=high）。
 * 菜单第二行只留普通用户能看懂的「适合什么、多快」，完整参数放在悬浮提示里。
 */
export function reasoningDescLine(level: ReasoningLevel | undefined): string {
  const desc = (level?.desc ?? "").trim();
  return desc.replace(/（[^（）]*=[^（）]*）\s*$/, "").trim();
}

export function quickReasoningDisplayLabel(
  level: ReasoningLevel | undefined,
  fallback = "默认",
): string {
  if (!level || level.id === "default") return fallback;
  return simplifyReasoningLabel(level.label) || fallback;
}
