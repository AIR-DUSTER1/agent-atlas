/**
 * workflow/nodes/analyze.ts — 需求理解节点
 * ============================================================
 * 只负责把最新请求转成需求 brief、澄清问题或可选执行流程，不执行工具。
 */
import { createWorkflowPlanFromDraft } from "../../../workflow-plan.js";
import { HumanMessage } from "@langchain/core/messages";
import { invokeModel } from "../model-adapter.js";
import { MAX_BRIEF_TEXT, MAX_USER_TEXT, MAX_QUESTIONS } from "../limits.js";
import { contentText, lastHumanText, recentContext } from "../message-utils.js";
import { parseRequirementAnalysis } from "../parsing.js";
import type { AgentProfile } from "../../profile.js";
import type { ClarificationQuestion } from "../types.js";
import type { WorkflowStateType } from "../state.js";
import type { WorkflowRuntime } from "../runtime.js";

/**
 * profile 声明的执行前提（如检索城市）里，用户还没给出的那些。
 *
 * 只扫用户自己的消息：助手追问里通常带着城市名选项，混进来会把「还没提供」误判成
 * 「已提供」。取最近 6 条人工消息，足够覆盖同一会话里的上下文补充，又不会因为很久
 * 以前提过而漏问当前这一轮。
 */
function missingClarifySlots(profile: AgentProfile, messages: WorkflowStateType["messages"]): ClarificationQuestion[] {
  const slots = profile.clarifySlots;
  if (!slots?.length) return [];
  const humanText = messages
    .filter((message) => message instanceof HumanMessage)
    .slice(-6)
    .map((message) => contentText(message.content))
    .join("\n")
    .toLowerCase();
  const missing: ClarificationQuestion[] = [];
  for (const slot of slots) {
    if (slot.detect.some((word) => humanText.includes(word.toLowerCase()))) continue;
    missing.push({
      id: slot.id,
      question: slot.question,
      options: slot.options.map((option) => ({ ...option })),
      allowCustom: true,
    });
  }
  return missing;
}

type AnalyzeNodeConfig = {
  signal?: AbortSignal;
  configurable?: { continuous?: boolean };
};

export function createAnalyzeNode(runtime: WorkflowRuntime) {
  return async function analyzeNode(state: WorkflowStateType, nodeConfig?: AnalyzeNodeConfig) {
    const userText = lastHumanText(state.messages).slice(0, MAX_USER_TEXT);
    const history = state.clarificationHistory
      ? `上一轮澄清（仅在相关时参考）：${state.clarificationHistory}`
      : "";
    const fallback = {
      requirementBrief: [userText, history].filter(Boolean).join("\n").slice(0, MAX_BRIEF_TEXT),
      workflowPlan: null,
      clarification: null,
      reviewFeedback: "",
      reviewAttempts: 0,
      // 连续模式标记只由本轮请求决定，不跨回合残留；空转计数同理归零
      continuousMode: nodeConfig?.configurable?.continuous === true,
      idleReviewRounds: 0,
      lastReviewMessageCount: 0,
    };
    if (!userText.trim()) return fallback;

    try {
      const response = await invokeModel(runtime.analystModel, [
        { role: "system", content: runtime.analyzePrompt },
        {
          role: "user",
          content:
            `上一轮澄清（仅在相关时参考）：\n${state.clarificationHistory || "（无）"}\n\n` +
            `最近对话：\n${recentContext(state.messages) || "（无）"}\n\n当前请求：\n${userText}`,
        },
      ], nodeConfig?.signal, runtime.options.sessionId);
      runtime.observeModel("analyze", response);
      const analysis = parseRequirementAnalysis(contentText(response.content));
      const brief = (analysis.brief || userText).slice(0, MAX_BRIEF_TEXT);
      // 代码硬兜底：profile 声明的执行前提（如检索城市）缺失时，无论模型怎么判，
      // 都必须转澄清卡。模型对「其余条件齐全、只缺一个前提」的请求反复判
      // understood=true 再在正文追问，用户拿不到卡片只能手打（真实事故）。
      const missingSlotQuestions = missingClarifySlots(runtime.profile, state.messages);
      if (process.env.SLOT_DEBUG === "1") {
        process.stderr.write("[slot-debug] profile=" + runtime.profile.id +
          " slots=" + (runtime.profile.clarifySlots?.length ?? 0) +
          " understood=" + analysis.understood +
          " questions=" + analysis.questions.length +
          " missing=" + missingSlotQuestions.length + "\n");
      }
      if (analysis.understood && missingSlotQuestions.length) {
        return {
          ...fallback,
          requirementBrief: brief,
          workflowPlan: null,
          clarification: {
            type: "clarification" as const,
            // 模型自己给出的问题（若有）排在兜底槽位前面，避免重复追问已知条件
            questions: [...analysis.questions, ...missingSlotQuestions].slice(0, MAX_QUESTIONS),
          },
        };
      }
      if (analysis.understood) {
        return {
          ...fallback,
          requirementBrief: brief,
          workflowPlan: analysis.plan ? createWorkflowPlanFromDraft(analysis.plan) : null,
        };
      }
      return {
        ...fallback,
        requirementBrief: brief,
        clarification: {
          type: "clarification" as const,
          questions: analysis.questions,
        },
      };
    } catch (err) {
      // 静默 catch 曾让「分析模型挂掉」变成完全不可见（无日志、无卡片），
      // 用户只看到助手正文里的一句追问。这里至少把原因写进 stderr，
      // 并且在 profile 声明了执行前提时仍然弹兜底澄清卡。
      if (process.env.SLOT_DEBUG === "1") {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
        process.stderr.write("[analyze-failed] " + detail.split("\n").slice(0, 6).join(" | ") + "\n");
      }
      const missingOnFailure = missingClarifySlots(runtime.profile, state.messages);
      if (missingOnFailure.length) {
        return {
          ...fallback,
          clarification: { type: "clarification" as const, questions: missingOnFailure },
        };
      }
      return fallback;
    }
  };
}