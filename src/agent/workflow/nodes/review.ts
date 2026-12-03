/**
 * workflow/nodes/review.ts — 结果反思与修订闸门
 * ============================================================
 * 普通模式最多三次回炉；连续模式以任务完成为目标，并保留空转熔断和计划步态守卫。
 */
import { AIMessage } from "@langchain/core/messages";
import {
  finalizeWorkflowPlan,
  settleReviewPassedPlan,
  workflowPlanSummary,
} from "../../../workflow-plan.js";
import {
  MAX_CONTINUOUS_REVISIONS,
  MAX_FEEDBACK_TEXT,
  MAX_IDLE_REVIEW_ROUNDS,
  MAX_REVIEW_REVISIONS,
  MAX_USER_TEXT,
} from "../limits.js";
import { contentText, recentToolResults } from "../message-utils.js";
import { invokeModel } from "../model-adapter.js";
import { parseReviewResult } from "../parsing.js";
import { latestTurnToolBlocker, type ToolUserActionBlocker } from "../../turn-stop.js";
import type { WorkflowRuntime } from "../runtime.js";
import type { WorkflowStateType } from "../state.js";

/** 反思重试后可用的工具结果汇总文案：模型连续空回答时兜底给用户一个可读结果。 */
function synthesizeResultNotice(results: string): string {
  return `工具执行已完成，结果如下：\n${results}\n\n（模型本轮没有生成正文，系统已根据工具结果直接汇总。）`;
}

/**
 * 回答是否已经把「需要用户先处理」的阻塞讲清楚。
 * 只用来拦截「模型声称已完成但工具明明被登录/配置拦住」的幻觉：没有提到对应
 * 前置动作的回答仍走正常反思，不会被这条捷径放行。
 */
function answerExplainsBlocker(answer: string, blocker: ToolUserActionBlocker): boolean {
  switch (blocker.kind) {
    case "login":
      return /登录|鉴权|授权|扫码/.test(answer);
    case "wait":
      // 限流冷却：回答必须说明要等待，而不是换个参数马上重试。
      return /繁忙|限流|冷却|等待|稍后|秒/.test(answer);
    case "config":
      return /设置|目录|权限|不可写|配置|安装|升级/.test(answer);
    case "human-control":
      // 控制权在用户手中时，回答必须说明跳过原因、已完成结果和恢复方式。
      return /跳过|用户操作|AI 操作|控制权|继续|已完成|当前结果/.test(answer);
  }
}

/** 空白差异不影响「同一段结论」的判定。 */
function normalizeAnswerText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * 本轮里上一条「回答型」AI 消息的正文（跳过带 tool_calls 的工具轮前言）。
 * 只看本轮（最后一条 HumanMessage 之后）：跨回合重复回答是正常行为，不能误判。
 */
function previousAnswerThisTurn(messages: WorkflowStateType["messages"]): string {
  let turnStart = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.getType() === "human") {
      turnStart = index + 1;
      break;
    }
  }
  let skippedCurrent = false;
  for (let index = messages.length - 1; index >= turnStart; index -= 1) {
    const message = messages[index];
    if (!message || message.getType() !== "ai") continue;
    const ai = message as AIMessage;
    if ((ai.tool_calls?.length ?? 0) > 0) continue;
    const text = contentText(ai.content).trim();
    if (!text) continue;
    if (!skippedCurrent) {
      skippedCurrent = true;
      continue;
    }
    return text;
  }
  return "";
}

export function createReviewNode(runtime: WorkflowRuntime) {
  return async function reviewNode(state: WorkflowStateType, nodeConfig?: { signal?: AbortSignal }) {
    const last = state.messages.at(-1);
    const lastAi = last?.getType() === "ai" ? (last as AIMessage) : undefined;
    const answer = contentText(lastAi?.content).slice(0, MAX_USER_TEXT);
    const attempts = state.reviewAttempts;
    // 空转检测：两次反思之间没有任何新工具消息 = 助手在纯文本打转。
    // 首次反思以整回合为基准（lastReviewMessageCount 为 0 → 取全部消息）。
    const sinceLastReview = state.lastReviewMessageCount > 0
      ? state.messages.slice(state.lastReviewMessageCount)
      : state.messages;
    const hadToolWork = sinceLastReview.some((message) => message.getType() === "tool");
    const bookkeeping = {
      idleReviewRounds: hadToolWork ? 0 : state.idleReviewRounds + 1,
      lastReviewMessageCount: state.messages.length,
    };
    const continuous = state.continuousMode;
    const plan = state.workflowPlan;
    const planSummary = workflowPlanSummary(plan);
    const unfinishedPlanSteps = plan?.steps.filter(
      (step) => step.status !== "completed" && step.status !== "skipped",
    ) ?? [];
    // 回炉上限：普通模式 3 次防死循环；连续模式放宽到保险丝级，靠空转熔断与异常兜底
    const cap = continuous ? MAX_CONTINUOUS_REVISIONS : MAX_REVIEW_REVISIONS;
    const finishPlan = (status: "completed" | "failed", target = plan) => finalizeWorkflowPlan(target, status);
    // 工具已明确要求用户先处理（未登录 / 贝壳鉴权失效 / 数据目录不可写），
    // 且回答已把该前置动作讲清楚：本轮没有模型能继续推进的事，反思必须收口。
    // 真实事故：求职采集因智联未登录中止，结论已给出登录步骤，反思仍判
    // 「没采集到岗位」不通过，同一段回答被重复三遍。这里连反思模型都不再调用，
    // 计划步骤一并收口为 failed（被登录拦截不是完成），避免流程面板停在假进行中。
    const blocker = latestTurnToolBlocker(state.messages);
    if (blocker && answerExplainsBlocker(answer, blocker)) {
      return {
        reviewFeedback: "",
        reviewAttempts: attempts + 1,
        ...bookkeeping,
        ...(plan ? { workflowPlan: finishPlan("failed") } : {}),
      };
    }
    // 同一条结论已经被原样重说过一次：再回炉也不可能得到新内容（真实事故：
    // 房产推荐结论因流程步骤未封口被连续回炉，用户看到三遍相同答案）。
    // 只认本轮、只认不带 tool_calls 的回答，避免误伤工具轮前后言或跨回合重复。
    const previousAnswer = previousAnswerThisTurn(state.messages);
    if (previousAnswer && normalizeAnswerText(previousAnswer) === normalizeAnswerText(answer)) {
      return {
        reviewFeedback: "",
        reviewAttempts: attempts + 1,
        ...bookkeeping,
        ...(plan ? { workflowPlan: finishPlan(unfinishedPlanSteps.length ? "failed" : "completed") } : {}),
      };
    }
    // 模型已调用工具但最终给空回答：反思原本可能直接放行，UI 只显示「本轮没有生成
    // 可显示的回答」。这里在反思前先兜底——先让模型补一句结论；达到上限仍空时
    // 直接从最近工具结果合成可读正文，保证普通/API 调用方都能拿到最终回答。
    const toolResults = recentToolResults(state.messages).trim();
    if (!answer.trim()) {
      const synthesized = toolResults ? synthesizeResultNotice(toolResults) : "";
      if (attempts < cap) {
        return {
          reviewFeedback: synthesized
            ? "你上一轮已经调用工具并拿到结果，但还没有给出最终回答。请基于最近工具结果用中文给用户完整结论，不要留空。"
            : "你还没有给出最终回答，请直接回答用户的问题，不要留空。",
          reviewAttempts: attempts + 1,
          ...bookkeeping,
        };
      }
      const fallbackText = synthesized || "抱歉，本轮模型没有生成有效回答，请重新描述需求或稍后再试。";
      return {
        messages: [new AIMessage(fallbackText)],
        reviewFeedback: "",
        reviewAttempts: attempts + 1,
        ...bookkeeping,
        ...(plan ? { workflowPlan: finishPlan(unfinishedPlanSteps.length ? "failed" : "completed") } : {}),
      };
    }
    try {
      const response = await invokeModel(runtime.reviewerModel, [
        { role: "system", content: continuous ? runtime.continuousReviewPrompt : runtime.reviewPrompt },
        {
          role: "user",
          content:
            `用户本轮需求/理解：\n${state.requirementBrief || "（无）"}\n\n` +
            `上一轮澄清（仅在相关时参考）：\n${state.clarificationHistory || "（无）"}\n\n` +
            `执行流程：\n${planSummary}\n\n` +
            `最近工具结果：\n${recentToolResults(state.messages) || "（无）"}\n\n` +
            `助手最新回答：\n${answer || "（空回答）"}`,
        },
      ], nodeConfig?.signal, runtime.options.sessionId);
      runtime.observeModel("review", response);
      const review = parseReviewResult(contentText(response.content));
      // 模型常忘记把最后一个 in_progress 步骤标 completed。反思已确认结果满足需求时，
      // 若只差这一个 active 步骤封口，由编排层补 bookkeeping，避免同一答案被反复回炉。
      const settledPlan = review.passes ? settleReviewPassedPlan(plan) : plan;
      const unsettledPlanSteps = settledPlan?.steps.filter(
        (step) => step.status !== "completed" && step.status !== "skipped",
      ) ?? [];
      // 只有 pending / in_progress 代表「还有没做的事」；failed / skipped 是流程契约
      // 允许的终态（数据缺失等），由回答说明原因即可收尾，不能反过来堵死反思——
      // 真实事故：一条步骤标 failed 后反思永远判不完成，同一结论被重复三遍。
      const blockingPlanSteps = settledPlan?.steps.filter(
        (step) => step.status === "pending" || step.status === "in_progress",
      ) ?? [];
      if (review.passes && blockingPlanSteps.length && attempts < cap) {
        const names = blockingPlanSteps.slice(0, 6).map((step) => step.title).join("、");
        return {
          reviewFeedback: `执行流程仍有未完成步骤（pending / in_progress）：${names}。请继续执行，并用 update_workflow_plan 同步证据；无法完成的步骤标记 failed 或 skipped 并说明原因。`,
          reviewAttempts: attempts + 1,
          ...bookkeeping,
        };
      }
      if (review.passes || attempts >= cap) {
        return {
          reviewFeedback: "",
          reviewAttempts: attempts + 1,
          ...bookkeeping,
          ...(settledPlan ? { workflowPlan: finishPlan(unsettledPlanSteps.length ? "failed" : "completed", settledPlan) } : {}),
        };
      }
      // 连续模式空转熔断：反思连续多轮不通过且期间没有任何工具动作，
      // 继续回炉只是烧钱；把控制权交还用户比第 N 次换措辞重说更有价值。
      if (continuous && bookkeeping.idleReviewRounds >= MAX_IDLE_REVIEW_ROUNDS) {
        return {
          reviewFeedback: "",
          reviewAttempts: attempts + 1,
          ...bookkeeping,
          ...(plan ? { workflowPlan: finishPlan("failed") } : {}),
        };
      }
      const feedback = (review.feedback || review.reason || "回答没有完全满足需求，请检查遗漏并补齐。")
        .slice(0, MAX_FEEDBACK_TEXT);
      return { reviewFeedback: feedback, reviewAttempts: attempts + 1, ...bookkeeping };
    } catch {
      return {
        reviewFeedback: "",
        reviewAttempts: attempts + 1,
        ...bookkeeping,
        ...(plan ? { workflowPlan: finishPlan(unfinishedPlanSteps.length ? "failed" : "completed") } : {}),
      };
    }
  };
}
