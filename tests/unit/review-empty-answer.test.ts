import assert from "node:assert/strict";
import { test } from "node:test";
import { AIMessage, ToolMessage, HumanMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import { createReviewNode } from "../../src/agent/workflow/nodes/review.js";
import { CONTINUOUS_REVIEW_PROMPT, REVIEW_PROMPT } from "../../src/agent/workflow/prompts.js";
import type { WorkflowRuntime } from "../../src/agent/workflow/runtime.js";
import type { WorkflowStateType } from "../../src/agent/workflow/state.js";

function reviewRuntime(reviewer: WorkflowRuntime["reviewerModel"]): WorkflowRuntime {
  return {
    reviewerModel: reviewer,
    reviewPrompt: REVIEW_PROMPT,
    continuousReviewPrompt: CONTINUOUS_REVIEW_PROMPT,
    options: {},
    observeModel: () => undefined,
  } as unknown as WorkflowRuntime;
}

function reviewState(overrides: Partial<WorkflowStateType>): WorkflowStateType {
  return {
    messages: [],
    requirementBrief: "帮我算 128 和 512 的和乘以 3，再看看现在几点",
    clarificationHistory: "",
    reviewFeedback: "",
    reviewAttempts: 0,
    continuousMode: false,
    idleReviewRounds: 0,
    lastReviewMessageCount: 0,
    workflowPlan: null,
    ...overrides,
  } as unknown as WorkflowStateType;
}

test("反思：工具已返回结果但助手最终空回答时，先回炉补结论，上限后直接合成可读结果", async () => {
  const toolResults = [
    new ToolMessage({ content: "计算结果：(128+512)*3 = 1920", tool_call_id: "c1", name: "calculator", status: "success" }),
    new ToolMessage({ content: "当前时间：2026/12/03 10:30:00", tool_call_id: "c2", name: "get_current_time", status: "success" }),
  ];
  let reviewerCalls = 0;
  const reviewer = {
    invoke: async () => {
      reviewerCalls += 1;
      return new AIMessage(JSON.stringify({ passes: true, reason: "结果已返回", feedback: "" }));
    },
  };
  const node = createReviewNode(reviewRuntime(reviewer));

  // 第一轮：空回答但已有工具结果 → 必须先回炉，不能让反思直接放行
  const first = await node(reviewState({
    messages: [new HumanMessage("帮我算一下"), ...toolResults, new AIMessage("")],
    reviewAttempts: 0,
  }) as never, {});
  assert.match(String(first.reviewFeedback ?? ""), /给出最终回答|不要留空/);
  assert.equal((first as { messages?: unknown }).messages, undefined, "未达上限时不直接合成正文");

  // 达上限：直接合成工具结果正文，保证普通/API 调用方都能拿到最终回答
  const exhausted = await node(reviewState({
    messages: [new HumanMessage("帮我算一下"), ...toolResults, new AIMessage("")],
    reviewAttempts: 3,
  }) as never, {});
  const synthesized = (exhausted as { messages?: BaseMessage[] }).messages ?? [];
  assert.ok(synthesized.length >= 1);
  const last = synthesized.at(-1);
  assert.equal(last?.getType(), "ai");
  assert.match(String(last?.content), /计算结果/);
  assert.match(String(last?.content), /当前时间/);
  assert.equal((exhausted as { reviewFeedback?: string }).reviewFeedback, "");
  assert.equal(reviewerCalls, 0, "已到上限直接用工具结果合成，不再调用反思模型");
});

test("反思：无工具结果且助手空回答达到上限时，给出可读失败提示而不是静默结束", async () => {
  const node = createReviewNode(reviewRuntime({ invoke: async () => new AIMessage("") }));
  const result = await node(reviewState({
    messages: [new HumanMessage("讲个笑话"), new AIMessage("")],
    reviewAttempts: 3,
  }) as never, {});
  const synthesized = (result as { messages?: BaseMessage[] }).messages ?? [];
  const last = synthesized.at(-1);
  assert.equal(last?.getType(), "ai");
  assert.match(String(last?.content), /没有生成有效回答/);
});
