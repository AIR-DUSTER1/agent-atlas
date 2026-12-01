import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Command, MemorySaver } from "@langchain/langgraph";
import { HumanMessage, AIMessage, ToolMessage } from "@langchain/core/messages";
import type { BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import {
  createWorkflowGraph,
  parseRequirementAnalysis,
  parseReviewResult,
  type WorkflowChatModel,
} from "../../src/agent/workflow.js";
import type { AgentProfile } from "../../src/agent/profile.js";
import { generalProfile } from "../../src/agent/general.js";
import { estateProfile } from "../../src/agent/estate.js";
import { calculator } from "../../src/tools.js";
import { AGENT_RECURSION_LIMIT } from "../../src/config.js";
import { latestBrowserControlSkip, latestTurnToolBlocker } from "../../src/agent/turn-stop.js";
import { createReviewNode } from "../../src/agent/workflow/nodes/review.js";
import { CONTINUOUS_REVIEW_PROMPT, REVIEW_PROMPT } from "../../src/agent/workflow/prompts.js";
import type { WorkflowRuntime } from "../../src/agent/workflow/runtime.js";
import type { WorkflowStateType } from "../../src/agent/workflow/state.js";

const testProfile: AgentProfile = {
  id: "general",
  displayName: "测试 Agent",
  systemPrompt: "测试系统提示",
  tools: [],
  approvalDescriptions: {},
};

/** 带真实工具的 profile：连续模式的「每轮有工具动作」路径需要一个能真执行的工具。 */
const toolProfile: AgentProfile = {
  ...testProfile,
  tools: [calculator],
};

/** 模拟“登录失效”一类不可继续状态：工具返回 stopAgent，图必须给出收尾后结束。 */
const stoppingTool = tool(
  async () => JSON.stringify({ error: "需要登录", authRequired: true, loginUrl: "https://building.ke.com/?action=get-key&source=agentatlas", stopAgent: true }),
  {
    name: "house_lookup",
    description: "测试用停止工具",
    schema: z.object({ houseId: z.string() }),
  },
);

const stoppingToolProfile: AgentProfile = { ...testProfile, tools: [stoppingTool] };

/**
 * 模拟求职采集登录预检中止：返回 needsLogin，但不带 stopAgent —— 模型仍需要
 * 用自己的话讲清「去哪个入口登录」。守反思节点不得把这种阻塞当成任务失败回炉。
 */
const jobLoginBlockedTool = tool(
  async () => JSON.stringify({
    ok: false,
    summary: "已中止采集：智联招聘未登录。请到「设置 → 插件 → 求职岗位」登录后再采集。",
    needsLogin: ["智联招聘"],
  }),
  {
    name: "job_collect",
    description: "测试用求职采集工具",
    schema: z.object({ houseId: z.string().optional() }),
  },
);

const jobLoginBlockedProfile: AgentProfile = { ...testProfile, id: "job", tools: [jobLoginBlockedTool] };

/** 模拟贝壳登录失效：主查询 house_search 返回 authRequired + stopAgent（此前不在白名单）。 */
const estateLoginStoppedTool = tool(
  async () => JSON.stringify({
    error: "贝壳鉴权未通过：当前用户的 Key 可能已失效或已过期，请在登录卡中重新扫码获取并保存。",
    authRequired: true,
    loginUrl: "https://building.ke.com/?action=get-key&source=agentatlas",
    loginOpened: true,
    stopAgent: true,
  }),
  {
    name: "house_search",
    description: "测试用贝壳搜索工具",
    schema: z.object({ houseId: z.string().optional() }),
  },
);

const estateLoginStoppedProfile: AgentProfile = { ...testProfile, id: "estate", tools: [estateLoginStoppedTool] };

/** 模拟贝壳服务限流冷却：没有 stopAgent，但明确要求等待 retryAfterMs 后再试。 */
const estateCooldownTool = tool(
  async () => JSON.stringify({
    ok: false,
    error: "房源数据服务暂时繁忙，系统已暂停当前用户的同源查询。请等待约 60 秒后再试。",
    failureKind: "temporary_unavailable",
    retryAfterMs: 60_000,
    cooldownActive: true,
  }),
  {
    name: "house_search",
    description: "测试用贝壳冷却工具",
    schema: z.object({ houseId: z.string().optional() }),
  },
);

const estateCooldownProfile: AgentProfile = { ...testProfile, id: "estate", tools: [estateCooldownTool] };

/**
 * 可脚本化的工具调用假模型：响应为 "TOOL" 时发一次 calculator 调用（直接执行，
 * 不触发审批也不触碰风险评估模型），否则按原文输出。用来模拟「连续回炉期间
 * 每轮都有工具动作」——这正是空转熔断保持清零的前提。
 */
class ScriptedToolCallModel extends BaseChatModel {
  private script: string[];
  private toolName: string;

  constructor(responses: string[], toolName = "house_lookup") {
    super({});
    this.script = [...responses];
    this.toolName = toolName;
  }

  _llmType(): string {
    return "scripted-tool-call-fake";
  }

  async _generate(_messages: BaseMessage[]): Promise<ChatResult> {
    const next = this.script.shift() ?? "答（脚本耗尽）";
    const message: AIMessage = next === "TOOL"
      ? new AIMessage({
          content: "",
          tool_calls: [{ name: this.toolName, args: { houseId: "test-1" }, id: `call_${this.script.length}`, type: "tool_call" }],
        })
      : new AIMessage(next);
    return { generations: [{ text: "", message }] };
  }
}

test("需求分析：fenced JSON + 两个选项 → 进入澄清", () => {
  const result = parseRequirementAnalysis([
    "```json",
    JSON.stringify({
      understood: false,
      brief: "用户想找房但没说城市",
      questions: [{
        id: "q1",
        question: "你想在哪个城市找房？",
        options: [
          { id: "A", label: "北京", description: "优先看北京房源" },
          { id: "B", label: "上海", description: "优先看上海房源" },
        ],
      }],
    }),
    "```",
  ].join("\n"));
  assert.equal(result.understood, false);
  assert.equal(result.questions.length, 1);
  assert.equal(result.questions[0]?.question, "你想在哪个城市找房？");
  assert.deepEqual(result.questions[0]?.options.map((item) => item.id), ["A", "B"]);
  assert.equal(result.questions[0]?.options[0]?.description, "优先看北京房源");
});

test("需求分析：旧单问载荷（顶层 question + options）自动提升成一道题", () => {
  const result = parseRequirementAnalysis(JSON.stringify({
    understood: false,
    brief: "缺少城市",
    question: "你想在哪个城市找房？",
    options: [{ id: "A", label: "北京" }, { id: "B", label: "上海" }],
    allowCustom: true,
  }));
  assert.equal(result.understood, false);
  assert.equal(result.questions.length, 1);
  assert.equal(result.questions[0]?.allowCustom, true);
});

test("需求分析：多题一次问完，逐题保留选项", () => {
  const result = parseRequirementAnalysis(JSON.stringify({
    understood: false,
    brief: "求职信息缺口四项",
    questions: [
      { id: "q1", question: "找什么方向？", options: [{ id: "A", label: "前端" }, { id: "B", label: "后端" }] },
      { id: "q2", question: "在哪个城市？", options: [{ id: "A", label: "青岛" }, { id: "B", label: "济南" }] },
      { id: "q3", question: "期望月薪？", options: [{ id: "A", label: "15-20K" }, { id: "B", label: "20-30K" }] },
    ],
  }));
  assert.equal(result.questions.length, 3);
  assert.deepEqual(result.questions.map((item) => item.id), ["q1", "q2", "q3"]);
  // 选项 id 只在本道题内唯一：两道题都用 A/B 是合法的
  assert.deepEqual(result.questions.map((item) => item.options.map((option) => option.id)), [["A", "B"], ["A", "B"], ["A", "B"]]);
});

test("需求分析：缺选项的题被丢弃，其余题保留；一道都不成立则继续执行", () => {
  const partial = parseRequirementAnalysis(JSON.stringify({
    understood: false,
    questions: [
      { id: "q1", question: "只有一个选项", options: [{ id: "A", label: "唯一" }] },
      { id: "q2", question: "这题合法", options: [{ id: "A", label: "甲" }, { id: "B", label: "乙" }] },
    ],
  }));
  assert.equal(partial.understood, false);
  assert.deepEqual(partial.questions.map((item) => item.id), ["q2"]);

  const none = parseRequirementAnalysis(JSON.stringify({
    understood: false,
    questions: [{ id: "q1", question: "只有一个选项", options: [{ id: "A", label: "唯一" }] }],
  }));
  assert.equal(none.understood, true);
  assert.deepEqual(none.questions, []);
});

test("需求分析：超过 4 题时截断到 4 题", () => {
  const questions = Array.from({ length: 6 }, (_, index) => ({
    id: `q${index + 1}`,
    question: `问题 ${index + 1}`,
    options: [{ id: "A", label: "甲" }, { id: "B", label: "乙" }],
  }));
  const result = parseRequirementAnalysis(JSON.stringify({ understood: false, questions }));
  assert.equal(result.questions.length, 4);
});

test("需求分析：缺少选项或 JSON 损坏时宁可继续执行", () => {
  const missingOptions = parseRequirementAnalysis(JSON.stringify({
    understood: false,
    brief: "信息不足",
    question: "选哪个？",
    options: [{ id: "A", label: "只有一个" }],
  }));
  assert.equal(missingOptions.understood, true);

  const broken = parseRequirementAnalysis("模型开始胡说，没有 JSON");
  assert.equal(broken.understood, true);
  assert.deepEqual(broken.questions, []);
});

test("需求分析：字段等价写法与选项 id 兜底", () => {
  const result = parseRequirementAnalysis(JSON.stringify({
    needsClarification: true,
    brief: "需要确认范围",
    questions: [{
      text: "这次要改哪些文件？",
      options: [
        { label: "只改前端" },
        { label: "只改后端" },
      ],
    }],
  }));
  assert.equal(result.understood, false);
  assert.equal(result.questions.length, 1);
  assert.deepEqual(result.questions[0]?.options.map((item) => item.id), ["A", "B"]);
  // 缺 id 时按顺序补 q1
  assert.equal(result.questions[0]?.id, "q1");
});

test("结果反思：明确失败才回炉，坏输出默认通过", () => {
  const failed = parseReviewResult(JSON.stringify({
    passes: false,
    reason: "遗漏了预算约束",
    feedback: "补上预算范围再回答",
  }));
  assert.equal(failed.passes, false);
  assert.equal(failed.feedback, "补上预算范围再回答");

  assert.equal(parseReviewResult("not json").passes, true);
  assert.equal(parseReviewResult(JSON.stringify({ passes: true })).passes, true);
});

test("通用与房产 profile 注入不同的分析 / 反思领域规则", () => {
  assert.match(generalProfile.analystGuidance ?? "", /只分析/);
  assert.match(generalProfile.reviewerGuidance ?? "", /未验证/);
  assert.match(estateProfile.analystGuidance ?? "", /租房/);
  assert.match(estateProfile.analystGuidance ?? "", /houseId/);
  assert.match(estateProfile.reviewerGuidance ?? "", /宏观均价/);
  assert.match(estateProfile.reviewerGuidance ?? "", /预约或加微/);
  assert.match(estateProfile.reviewerGuidance ?? "", /location\/images/);
  assert.match(estateProfile.reviewerGuidance ?? "", /分间面积/);
  // 找房调研的图文交付不能是可选项：模型必须优先产出地图与户型图工具结果。
  assert.match(estateProfile.systemPrompt, /区位是找房调研的默认交付/);
  assert.match(estateProfile.systemPrompt, /必须调用 house_map/);
  assert.match(estateProfile.systemPrompt, /户型图与 VR 同样是默认交付/);
  assert.match(estateProfile.systemPrompt, /house_lookup\(action=material\)/);
  assert.match(estateProfile.systemPrompt, /location\.lat\/lng/);
  assert.match(estateProfile.systemPrompt, /最终结论/);
  assert.match(estateProfile.systemPrompt, /near.*radiusKm/);
  assert.match(estateProfile.systemPrompt, /有效候选少于 3 条/);
  assert.match(estateProfile.systemPrompt, /houseType 区分 second\/new/);
  assert.match(estateProfile.systemPrompt, /一次最多展示 12 套/);
  assert.match(estateProfile.systemPrompt, /house_export/);
  assert.match(estateProfile.reviewerGuidance ?? "", /rent_code/);
  assert.doesNotMatch(estateProfile.reviewerGuidance ?? "", /入口未返回/);
  assert.match(estateProfile.analystGuidance ?? "", /houseType/);
  assert.equal(estateProfile.contextPolicy?.maxToolResultChars, 20_000);
});

test("工作流：需求不清时 interrupt，选择后继续 ReAct 并完成反思", async () => {
  const fake = new FakeListChatModel({
    responses: [
      JSON.stringify({
        understood: false,
        brief: "用户想找房但城市未定",
        question: "先看哪个城市？",
        options: [
          { id: "A", label: "北京", description: "北京房源" },
          { id: "B", label: "上海", description: "上海房源" },
        ],
      }),
      "已按你的选择完成找房建议。",
      JSON.stringify({ passes: true, reason: "回答满足需求", feedback: "" }),
    ],
  });
  const models = {
    agent: fake as unknown as WorkflowChatModel,
    analyst: fake as unknown as WorkflowChatModel,
    reviewer: fake as unknown as WorkflowChatModel,
  };
  const graph = createWorkflowGraph(testProfile, models, { checkpointer: new MemorySaver() });
  const threadId = `workflow-${randomUUID()}`;
  const config = { configurable: { thread_id: threadId } };

  const paused = await graph.invoke(
    { messages: [new HumanMessage("帮我找房")] },
    config
  ) as unknown as { __interrupt__?: Array<{ value: { type: string; questions: Array<{ options: unknown[] }> } }> };
  assert.equal(paused.__interrupt__?.[0]?.value.type, "clarification");
  // 模型回的还是旧单问形状，图出口统一成 questions 数组（一道题）
  assert.equal(paused.__interrupt__?.[0]?.value.questions.length, 1);
  assert.equal(paused.__interrupt__?.[0]?.value.questions[0]?.options.length, 2);

  const finished = await graph.invoke(new Command({ resume: "A" }), config) as unknown as {
    messages: Array<{ content: unknown }>;
    requirementBrief?: string;
    clarificationHistory?: string;
  };
  assert.ok(finished.messages.some((message) => message.content === "已按你的选择完成找房建议。"));
  assert.match(finished.requirementBrief ?? "", /北京/);
  assert.match(finished.clarificationHistory ?? "", /北京/);
  assert.ok(finished.messages.every((message) => !String(message.content).includes("understood")));
});

test("工作流：反思不通过时带反馈回炉一次，然后结束", async () => {
  const fake = new FakeListChatModel({
    responses: [
      JSON.stringify({ understood: true, brief: "用户要一个简短自我介绍", question: "", options: [] }),
      "我是 Agent。",
      JSON.stringify({ passes: false, reason: "缺少能力说明", feedback: "补充你能做什么" }),
      "我是 Agent，可以查天气、算数和读文件。",
      JSON.stringify({ passes: true, reason: "已补齐", feedback: "" }),
    ],
  });
  const graph = createWorkflowGraph(testProfile, {
    agent: fake as unknown as WorkflowChatModel,
    analyst: fake as unknown as WorkflowChatModel,
    reviewer: fake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const threadId = `workflow-${randomUUID()}`;
  const result = await graph.invoke(
    { messages: [new HumanMessage("介绍一下你自己")] },
    { configurable: { thread_id: threadId } }
  ) as unknown as { messages: Array<{ content: unknown }>; reviewAttempts?: number };

  const answers = result.messages.map((message) => message.content);
  assert.ok(answers.includes("我是 Agent。"));
  assert.ok(answers.includes("我是 Agent，可以查天气、算数和读文件。"));
  assert.ok(answers.every((content) => !String(content).includes("补充你能做什么")));
  assert.equal(result.reviewAttempts, 2);
});

test("工作流：反思连续不通过时最多回炉三次，第四次失败强制结束", async () => {
  // 消费序列：analyze → (答1, 拒) → (答2, 拒) → (答3, 拒) → (答4, 拒·达上限)
  const fake = new FakeListChatModel({
    responses: [
      JSON.stringify({ understood: true, brief: "用户要求覆盖四个要点", question: "", options: [] }),
      "答1", JSON.stringify({ passes: false, reason: "缺要点", feedback: "补要点" }),
      "答2", JSON.stringify({ passes: false, reason: "缺要点", feedback: "补要点" }),
      "答3", JSON.stringify({ passes: false, reason: "缺要点", feedback: "补要点" }),
      "答4", JSON.stringify({ passes: false, reason: "缺要点", feedback: "补要点" }),
    ],
  });
  const graph = createWorkflowGraph(testProfile, {
    agent: fake as unknown as WorkflowChatModel,
    analyst: fake as unknown as WorkflowChatModel,
    reviewer: fake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const threadId = `workflow-${randomUUID()}`;
  const result = await graph.invoke(
    { messages: [new HumanMessage("请覆盖四个要点")] },
    { configurable: { thread_id: threadId } }
  ) as unknown as { messages: Array<{ content: unknown }>; reviewAttempts?: number };

  const answers = result.messages.map((message) => message.content);
  assert.ok(answers.includes("答4"));
  assert.equal(result.reviewAttempts, 4);
});

test("无头模式：澄清不挂起，自动采用首个选项并记入台账", async () => {
  const fake = new FakeListChatModel({
    responses: [
      JSON.stringify({
        understood: false,
        brief: "用户想找房但城市未定",
        question: "先看哪个城市？",
        options: [
          { id: "A", label: "北京", description: "北京房源" },
          { id: "B", label: "上海", description: "上海房源" },
        ],
      }),
      "已按北京给出找房建议。",
      JSON.stringify({ passes: true, reason: "回答满足需求", feedback: "" }),
    ],
  });
  const graph = createWorkflowGraph(testProfile, {
    agent: fake as unknown as WorkflowChatModel,
    analyst: fake as unknown as WorkflowChatModel,
    reviewer: fake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const threadId = `headless-${randomUUID()}`;
  const result = await graph.invoke(
    { messages: [new HumanMessage("帮我找房")] },
    { configurable: { thread_id: threadId, headless: true } },
  ) as unknown as {
    messages: Array<{ content: unknown }>;
    __interrupt__?: unknown[];
    clarificationHistory?: string;
    requirementBrief?: string;
    headlessAssumption?: string;
  };

  // 关键：不挂起（否则无人应答的外部调用会拿到空输出）
  assert.equal(result.__interrupt__, undefined, "无头模式不得产生 interrupt");
  assert.ok(result.messages.some((m) => m.content === "已按北京给出找房建议。"));
  assert.match(result.clarificationHistory ?? "", /北京/, "假设应写进澄清历史");
  assert.match(result.requirementBrief ?? "", /【无头模式自动假设】/, "假设应进入需求 brief");
  assert.match(result.headlessAssumption ?? "", /先看哪个城市/);
  assert.match(result.headlessAssumption ?? "", /北京/);
});

test("连续模式：每轮有工具动作时不受三次回炉上限约束，直到反思通过才结束", async () => {
  // 消费序列：analyze → (工具, 答1, 拒) ×4 → (工具, 答5, 过)。
  // 普通模式在第 4 次失败（attempts=3）就强制结束；连续模式必须继续到第 5 轮通过。
  const agentFake = new ScriptedToolCallModel([
    "TOOL", "答1", "TOOL", "答2", "TOOL", "答3", "TOOL", "答4", "TOOL", "答5",
  ]);
  const judgeFake = new FakeListChatModel({
    responses: [
      JSON.stringify({ understood: true, brief: "构建并验证项目", question: "", options: [] }),
      JSON.stringify({ passes: false, reason: "未完成", feedback: "继续执行" }),
      JSON.stringify({ passes: false, reason: "未完成", feedback: "继续执行" }),
      JSON.stringify({ passes: false, reason: "未完成", feedback: "继续执行" }),
      JSON.stringify({ passes: false, reason: "未完成", feedback: "继续执行" }),
      JSON.stringify({ passes: true, reason: "构建完成且测试通过", feedback: "" }),
    ],
  });
  const graph = createWorkflowGraph(toolProfile, {
    agent: agentFake as unknown as WorkflowChatModel,
    analyst: judgeFake as unknown as WorkflowChatModel,
    reviewer: judgeFake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const result = await graph.invoke(
    { messages: [new HumanMessage("构建并验证项目")] },
    { recursionLimit: AGENT_RECURSION_LIMIT, configurable: { thread_id: `continuous-${randomUUID()}`, continuous: true } },
  ) as unknown as { messages: Array<{ content: unknown }>; reviewAttempts?: number; continuousMode?: boolean };

  // 标记必须写入图状态：审批 resume 走同一线程检查点，靠它续存
  assert.equal(result.continuousMode, true);
  assert.equal(result.reviewAttempts, 5);
  const answers = result.messages.map((message) => String(message.content));
  assert.ok(answers.includes("答5"), "第 4 次失败后必须继续回炉并产出第 5 个回答");
});

test("连续模式：反思连续失败且期间无任何工具动作时，三轮即空转熔断", async () => {
  const fake = new FakeListChatModel({
    responses: [
      JSON.stringify({ understood: true, brief: "长任务", question: "", options: [] }),
      "空转1", JSON.stringify({ passes: false, reason: "未完成", feedback: "继续" }),
      "空转2", JSON.stringify({ passes: false, reason: "未完成", feedback: "继续" }),
      "空转3", JSON.stringify({ passes: false, reason: "未完成", feedback: "继续" }),
      "空转4", JSON.stringify({ passes: false, reason: "未完成", feedback: "继续" }),
    ],
  });
  const graph = createWorkflowGraph(testProfile, {
    agent: fake as unknown as WorkflowChatModel,
    analyst: fake as unknown as WorkflowChatModel,
    reviewer: fake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const result = await graph.invoke(
    { messages: [new HumanMessage("做一个大项目")] },
    { recursionLimit: AGENT_RECURSION_LIMIT, configurable: { thread_id: `idle-${randomUUID()}`, continuous: true } },
  ) as unknown as { messages: Array<{ content: unknown }>; reviewAttempts?: number };

  // 熔断在第 3 次失败反思后生效：第 4 个纯文本回答不应存在
  const answers = result.messages.map((message) => String(message.content)).filter((text) => text.startsWith("空转"));
  assert.equal(answers.length, 3);
  assert.equal(result.reviewAttempts, 3);
});

test("工具返回 stopAgent 时生成登录收尾并结束本轮，不再调用模型重试", async () => {
  const agentFake = new ScriptedToolCallModel(["TOOL", "不应出现的第二次回答"]);
  const analystFake = new FakeListChatModel({
    responses: [JSON.stringify({ understood: true, brief: "查询房源", question: "", options: [] })],
  });
  const reviewerFake = new FakeListChatModel({
    responses: [JSON.stringify({ passes: true, reason: "无需反思", feedback: "" })],
  });
  const graph = createWorkflowGraph(stoppingToolProfile, {
    agent: agentFake as unknown as WorkflowChatModel,
    analyst: analystFake as unknown as WorkflowChatModel,
    reviewer: reviewerFake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const result = await graph.invoke(
    { messages: [new HumanMessage("帮我找青岛两室")] },
    { configurable: { thread_id: `stop-tool-${randomUUID()}` } },
  ) as unknown as { messages: BaseMessage[] };

  const texts = result.messages.map((message) => String(message.content));
  assert.ok(texts.some((text) => text.includes("需要登录")));
  assert.equal(texts.includes("不应出现的第二次回答"), false);
  const last = result.messages.at(-1);
  assert.equal(last?.getType(), "ai");
  assert.match(String(last?.content), /请按以下步骤恢复/);
  assert.match(String(last?.content), /保存成功后回复「继续」/);
});

test("分析提示词禁止「正文追问」：必填前提缺失必须走 questions 澄清卡", async () => {
  // 真实事故：租房需求写了户型/预算/配套，唯独没说城市 —— 模型按「约束都给了」
  // 判 understood=true，然后在回答正文里问「您想租哪个城市」，澄清卡不出现，
  // 用户只能手打，任务看起来卡住。修复：提示词明确必填前提优先于「不要多问」。
  const { ANALYZE_PROMPT } = await import("../../src/agent/workflow/prompts.js");
  assert.match(ANALYZE_PROMPT, /必填前提/);
  assert.match(ANALYZE_PROMPT, /禁止先判 understood=true、再在执行阶段的回答正文里向用户追问/);
  assert.match(ANALYZE_PROMPT, /补充规则的必填前提优先于第 1 条/);

  const { estateProfile } = await import("../../src/agent/estate.js");
  assert.match(estateProfile.analystGuidance ?? "", /城市缺失时 understood 必须为 false/);
  assert.match(estateProfile.analystGuidance ?? "", /禁止把城市追问留到执行阶段的回答正文里/);

  const { jobProfile } = await import("../../src/agent/job.js");
  assert.match(jobProfile.analystGuidance ?? "", /questions 必须非空/);
  assert.match(jobProfile.analystGuidance ?? "", /禁止判 understood=true 后在回答正文里追问/);
});

test("工具要求先登录且回答已说明时，反思直接收口，不再原样回炉", async () => {
  // 真实事故：job_collect 登录预检中止，结论已写明「去设置→插件→求职岗位登录」，
  // 反思仍判「没采集到岗位」不通过；temperature=0 的模型每轮重说同一段，
  // 用户看到三条一模一样的回答。登录阻塞只能由用户处理，反思必须直接收口。
  const answer = "需要登录后才能继续：智联招聘未登录。请打开「设置 → 插件 → 求职岗位」登录后回复「继续」。";
  const agentFake = new ScriptedToolCallModel(
    ["TOOL", answer, "不应出现的第三次回答"],
    "job_collect",
  );
  const analystFake = new FakeListChatModel({
    responses: [JSON.stringify({ understood: true, brief: "采集青岛 Java 岗位", questions: [], plan: null })],
  });
  const reviewerFake = new FakeListChatModel({
    responses: Array.from({ length: 3 }, () =>
      JSON.stringify({ passes: false, reason: "没有采集到岗位", feedback: "请继续采集" })),
  });
  const graph = createWorkflowGraph(jobLoginBlockedProfile, {
    agent: agentFake as unknown as WorkflowChatModel,
    analyst: analystFake as unknown as WorkflowChatModel,
    reviewer: reviewerFake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const result = await graph.invoke(
    { messages: [new HumanMessage("帮我采集青岛 Java 岗位")] },
    { configurable: { thread_id: `job-login-${randomUUID()}` } },
  ) as unknown as { messages: BaseMessage[]; reviewAttempts: number };

  const texts = result.messages.map((message) => String(message.content));
  assert.equal(texts.filter((text) => text === answer).length, 1, "登录说明只能出现一次");
  assert.equal(texts.includes("不应出现的第三次回答"), false, "反思不得把登录阻塞回炉给模型");
  assert.equal(result.reviewAttempts, 1);
});

test("需要用户处理的工具判定：登录/配置阻塞命中，普通失败、历史轮次与非白名单工具不命中", () => {
  const human = new HumanMessage("帮我采集青岛 Java 岗位");
  const ai = new AIMessage({
    content: "",
    tool_calls: [{ name: "job_collect", args: {}, id: "c1", type: "tool_call" }],
  });
  const login = new ToolMessage({
    content: JSON.stringify({ needsLogin: ["智联招聘"] }),
    tool_call_id: "c1",
    name: "job_collect",
  });
  assert.deepEqual(latestTurnToolBlocker([human, ai, login]), { kind: "login", tool: "job_collect" });

  const config = new ToolMessage({
    content: JSON.stringify({ retryable: false, error: "数据目录不可写" }),
    tool_call_id: "c1",
    name: "job_collect",
  });
  assert.deepEqual(latestTurnToolBlocker([human, ai, config]), { kind: "config", tool: "job_collect" });

  const plain = new ToolMessage({
    content: JSON.stringify({ ok: false, summary: "采集失败：站点超时" }),
    tool_call_id: "c1",
    name: "job_collect",
  });
  assert.equal(latestTurnToolBlocker([human, ai, plain]), null, "普通失败仍走正常反思");

  // 上一轮的阻塞结果不能带到新回合：用户重新开口后重新判定。
  assert.equal(
    latestTurnToolBlocker([human, ai, login, new HumanMessage("先采个大概"), new AIMessage("好的")]),
    null,
  );

  // 只有白名单工具能声明「需要用户处理」，防止任意工具结果劫持反思。
  const other = new ToolMessage({
    content: JSON.stringify({ needsLogin: ["x"] }),
    tool_call_id: "c1",
    name: "job_query",
  });
  assert.equal(latestTurnToolBlocker([human, ai, other]), null);
});

test("浏览器控制权跳过：最新结果阻塞反思，后续成功结果可解除", () => {
  const human = new HumanMessage("打开浏览器查登录页");
  const ai = new AIMessage({
    content: "",
    tool_calls: [{ name: "browser_snapshot", args: {}, id: "b1", type: "tool_call" }],
  });
  const skipped = new ToolMessage({
    content: JSON.stringify({
      ok: false,
      browserSkipped: true,
      skipReason: "用户正在操作浏览器，AI 已等待 3 次仍未获得控制权",
    }),
    tool_call_id: "b1",
    name: "browser_snapshot",
  });
  assert.deepEqual(latestBrowserControlSkip([human, ai, skipped]), {
    tool: "browser_snapshot",
    reason: "用户正在操作浏览器，AI 已等待 3 次仍未获得控制权",
  });
  assert.deepEqual(latestTurnToolBlocker([human, ai, skipped]), {
    kind: "human-control",
    tool: "browser_snapshot",
    reason: "用户正在操作浏览器，AI 已等待 3 次仍未获得控制权",
  });
  const success = new ToolMessage({
    content: JSON.stringify({ ok: true }),
    tool_call_id: "b1",
    name: "browser_snapshot",
  });
  assert.equal(latestBrowserControlSkip([human, ai, skipped, success]), null);
});

test("house_search 返回登录失效时立即收尾，不再回炉", async () => {
  // 真实事故：房产 Agent 主查询走 house_search，登录失效时同样返回
  // authRequired + stopAgent，但 stopAgent 白名单原先只有 house_lookup /
  // house_market → 回到模型回答 → 反思回炉，登录说明被重复三遍。
  const agentFake = new ScriptedToolCallModel(["TOOL", "不应出现的第二次回答"], "house_search");
  const analystFake = new FakeListChatModel({
    responses: [JSON.stringify({ understood: true, brief: "在青岛找租房", questions: [], plan: null })],
  });
  const reviewerFake = new FakeListChatModel({
    responses: [JSON.stringify({ passes: true, reason: "无需反思", feedback: "" })],
  });
  const graph = createWorkflowGraph(estateLoginStoppedProfile, {
    agent: agentFake as unknown as WorkflowChatModel,
    analyst: analystFake as unknown as WorkflowChatModel,
    reviewer: reviewerFake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const result = await graph.invoke(
    { messages: [new HumanMessage("帮我在青岛找租房")] },
    { configurable: { thread_id: `estate-stop-${randomUUID()}` } },
  ) as unknown as { messages: BaseMessage[] };

  const texts = result.messages.map((message) => String(message.content));
  assert.equal(texts.includes("不应出现的第二次回答"), false, "登录失效不应回到模型继续回答");
  const last = result.messages.at(-1);
  assert.equal(last?.getType(), "ai");
  assert.match(String(last?.content), /请按以下步骤恢复/);
});

test("贝壳限流冷却：结论说明等待后反思收口，不再回炉", async () => {
  // 限流冷却不是「回答没写好」，而是任何重试都必须等时间过去；反思回炉只会让
  // 模型把同一句「请等待 N 秒」重说三遍。
  const answer = "贝壳数据服务暂时繁忙，已进入冷却，请等待约 60 秒后再试，我不会马上重复查询。";
  const agentFake = new ScriptedToolCallModel(["TOOL", answer, "不应出现的第三次回答"], "house_search");
  const analystFake = new FakeListChatModel({
    responses: [JSON.stringify({ understood: true, brief: "在青岛找租房", questions: [], plan: null })],
  });
  const reviewerFake = new FakeListChatModel({
    responses: Array.from({ length: 3 }, () =>
      JSON.stringify({ passes: false, reason: "没有查到房源", feedback: "请继续查询" })),
  });
  const graph = createWorkflowGraph(estateCooldownProfile, {
    agent: agentFake as unknown as WorkflowChatModel,
    analyst: analystFake as unknown as WorkflowChatModel,
    reviewer: reviewerFake as unknown as WorkflowChatModel,
  }, { checkpointer: new MemorySaver() });
  const result = await graph.invoke(
    { messages: [new HumanMessage("帮我在青岛找租房")] },
    { configurable: { thread_id: `estate-wait-${randomUUID()}` } },
  ) as unknown as { messages: BaseMessage[]; reviewAttempts: number };

  const texts = result.messages.map((message) => String(message.content));
  assert.equal(texts.filter((text) => text === answer).length, 1, "等待说明只能出现一次");
  assert.equal(texts.includes("不应出现的第三次回答"), false);
  assert.equal(result.reviewAttempts, 1);
});

test("需要用户处理的工具判定：冷却等待命中，普通失败不命中", () => {
  const human = new HumanMessage("帮我在青岛找租房");
  const ai = new AIMessage({
    content: "",
    tool_calls: [{ name: "house_search", args: {}, id: "c1", type: "tool_call" }],
  });
  const cooldown = new ToolMessage({
    content: JSON.stringify({ ok: false, cooldownActive: true, retryAfterMs: 60_000 }),
    tool_call_id: "c1",
    name: "house_search",
  });
  assert.deepEqual(latestTurnToolBlocker([human, ai, cooldown]), { kind: "wait", tool: "house_search" });

  const plain = new ToolMessage({
    content: JSON.stringify({ ok: false, error: "贝壳查询失败" }),
    tool_call_id: "c1",
    name: "house_search",
  });
  assert.equal(latestTurnToolBlocker([human, ai, plain]), null);
});

/** 直接驱动反思节点：只填节点实际读取的运行时字段，避免为单测建整张图。 */
function reviewRuntime(reviewer: WorkflowChatModel): WorkflowRuntime {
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
    requirementBrief: "在青岛找租房并对比",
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

test("反思：流程步骤 failed 且回答说明原因时收口，不再要求继续", async () => {
  // 流程契约允许把数据缺失的步骤标 failed；反思规则若继续把 failed 当未完成，
  // 两者互相矛盾 → 同一段结论被反复回炉（真实事故：房源对比结论重复三遍）。
  const reviewerFake = new FakeListChatModel({
    responses: [JSON.stringify({ passes: true, reason: "数据缺失已在回答里说明", feedback: "" })],
  });
  const node = createReviewNode(reviewRuntime(reviewerFake as unknown as WorkflowChatModel));
  const plan = {
    id: "plan-1",
    revision: 2,
    goal: "在青岛找租房并对比",
    status: "running",
    activeStepId: null,
    createdAt: 1,
    updatedAt: 2,
    steps: [
      { id: "step-1", title: "搜索候选", status: "completed" },
      { id: "step-2", title: "补充详情", status: "failed", note: "新贵都A区详情缺失" },
    ],
  };
  const result = await node(reviewState({
    messages: [
      new HumanMessage("帮我找青岛租房并对比"),
      new AIMessage("首选当代美居 ¥2,700/月；7080 中心广场 ¥3,000/月；逍遥小区 ¥3,000/月；新贵都A区详情缺失。"),
    ],
    workflowPlan: plan as never,
  }) as never, {});

  assert.equal(result.reviewFeedback, "");
  assert.equal((result as { workflowPlan?: { status?: string } }).workflowPlan?.status, "failed");
});

test("反思：同一段结论原样重复时直接收口，不再回炉", async () => {
  const answer = "首选当代美居 ¥2,700/月；取舍 7080 中心广场 ¥3,000/月；风险：阳台未标注。";
  let calls = 0;
  const reviewer: WorkflowChatModel = {
    invoke: async () => {
      calls += 1;
      return new AIMessage(JSON.stringify({ passes: false, reason: "未完成", feedback: "请继续" }));
    },
  };
  const node = createReviewNode(reviewRuntime(reviewer));
  const result = await node(reviewState({
    messages: [new HumanMessage("帮我找青岛租房"), new AIMessage(answer), new AIMessage(answer)],
  }) as never, {});

  assert.equal(result.reviewFeedback, "");
  assert.equal(calls, 0, "重复结论不应再调用反思模型");
});

test("反思：跨回合相同回答不触发重复熔断", async () => {
  const answer = "首选当代美居 ¥2,700/月。";
  let calls = 0;
  const reviewer: WorkflowChatModel = {
    invoke: async () => {
      calls += 1;
      return new AIMessage(JSON.stringify({ passes: false, reason: "没覆盖新要求", feedback: "请补充 7080 的方案" }));
    },
  };
  const node = createReviewNode(reviewRuntime(reviewer));
  const result = await node(reviewState({
    messages: [
      new HumanMessage("第一问"),
      new AIMessage(answer),
      new HumanMessage("再问一遍并补充对比"),
      new AIMessage(answer),
    ],
  }) as never, {});

  assert.equal(calls, 1, "跨回合重复回答仍应走正常反思");
  assert.match(String(result.reviewFeedback), /请补充 7080 的方案/);
});
