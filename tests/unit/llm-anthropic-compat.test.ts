/**
 * llm-anthropic-compat.test.ts — Anthropic Messages 协议下的主 Agent 请求形状契约
 * ============================================================
 * 真实事故：需求理解 / 执行流程注记被拼成第二条 system，@langchain/anthropic 在发请求前
 * 直接抛「System messages are only permitted as the first passed message」。当时没有任何
 * 测试经过 Anthropic 客户端，主流程在该协议下每个真实请求都是「思考完就结束」。
 * 这里用真实 ChatAnthropic + 假 fetch 走完整出站链路，不访问任何真实网关。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import { config } from "../../src/config.js";
import { createChatModel, normalizeAnthropicApiUrl } from "../../src/llm.js";
import { buildAgentContext } from "../../src/agent/context-builder.js";
import { DEFAULT_REASONING } from "../../src/reasoning.js";
import type { AgentProfile } from "../../src/agent/profile.js";

interface AnthropicPayload {
  system?: unknown;
  stream?: boolean;
  messages: Array<{ role: string; content: unknown }>;
}

const PROFILE: AgentProfile = {
  id: "general",
  displayName: "契约测试 Agent",
  systemPrompt: "你是通用 Agent。",
  tools: [],
  approvalDescriptions: {},
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (part as { text?: string }).text ?? "").join("");
  }
  return "";
}

/** 非流式 Messages 响应（子 Agent 的 graph.invoke 走这条路径）。 */
function messageResponse(text: string): Response {
  return new Response(JSON.stringify({
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "deepseek-flash",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 12, output_tokens: 3 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

/** 流式 SSE 响应（Web 端 LangGraph messages 模式走这条路径）。 */
function streamResponse(text: string): Response {
  const events: Array<[string, unknown]> = [
    ["message_start", {
      type: "message_start",
      message: {
        id: "msg_test", type: "message", role: "assistant", model: "deepseek-flash",
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 1 },
      },
    }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    }],
    ["message_stop", { type: "message_stop" }],
  ];
  const body = events.map(([event, data]) => "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n").join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** 记录出站请求体，并按请求是否流式返回对应形状的响应。 */
function mockAnthropic(text: string) {
  const payloads: AnthropicPayload[] = [];
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    urls.push(input instanceof Request ? input.url : String(input));
    const payload = JSON.parse(String(init?.body ?? "{}")) as AnthropicPayload;
    payloads.push(payload);
    return payload.stream ? streamResponse(text) : messageResponse(text);
  };
  return { payloads, urls, fetchImpl };
}

/**
 * 与 LangGraph messages 模式同构的流式回调：@langchain/core 只认
 * lc_prefer_streaming 标记（StreamMessagesHandler 内部就是设了它）才让 invoke 走 SSE，
 * 仅实现 handleLLMNewToken 的普通对象不会触发流式。
 */
class StreamingHandler extends BaseCallbackHandler {
  name = "streaming-handler";
  lc_prefer_streaming = true;
  handleLLMNewToken(): void {}
}

async function withAnthropicGateway<T>(run: () => Promise<T>): Promise<T> {
  const original = {
    baseURL: config.baseURL,
    apiKey: config.apiKey,
    model: config.model,
    protocol: config.protocol,
    reasoning: { ...config.reasoning },
  };
  config.baseURL = "https://anthropic-gateway.example/v1";
  config.apiKey = "test-key";
  config.model = "deepseek-flash";
  config.protocol = "anthropic";
  config.reasoning = { ...DEFAULT_REASONING };
  try {
    return await run();
  } finally {
    Object.assign(config, original);
  }
}

test("主 Agent 上下文（固定提示 + 注记）经真实 Anthropic 客户端发出：system 只有一条", async () => {
  await withAnthropicGateway(async () => {
    const { payloads, urls, fetchImpl } = mockAnthropic("ok");
    const model = createChatModel(0, { fetch: fetchImpl });
    const context = buildAgentContext({
      profile: PROFILE,
      messages: [new HumanMessage("青岛市内四区两室靠地铁的房源有哪些")],
      requirementBrief: "找青岛市内四区的两室地铁房",
      workflowPlanNote: "【执行流程】第 1 步：检索房源",
    });

    const response = await model.invoke(context.messages);

    assert.equal(textOf(response.content), "ok");
    assert.equal(payloads.length, 1);
    const payload = payloads[0]!;
    assert.equal(typeof payload.system, "string", "system 必须是单个字符串，不能是数组或缺省");
    assert.match(String(payload.system), /^你是通用 Agent。/);
    assert.match(String(payload.system), /需求理解/);
    assert.match(String(payload.system), /执行流程/);
    assert.deepEqual(payload.messages.map((message) => message.role), ["user"]);
    // OpenAI 习惯的「…/v1」网关地址不能被拼成 /v1/v1/messages
    assert.deepEqual(urls, ["https://anthropic-gateway.example/v1/messages"]);
  });
});

test("Anthropic 网关根地址：去掉结尾 /v1，官方 DeepSeek 写法保持不变", () => {
  assert.equal(normalizeAnthropicApiUrl("https://gateway.example/v1"), "https://gateway.example");
  assert.equal(normalizeAnthropicApiUrl("https://gateway.example/V1/"), "https://gateway.example");
  assert.equal(normalizeAnthropicApiUrl("https://api.deepseek.com/anthropic"), "https://api.deepseek.com/anthropic");
  assert.equal(normalizeAnthropicApiUrl("https://ai.csdn.net/api/model/coding/"), "https://ai.csdn.net/api/model/coding");
  assert.equal(normalizeAnthropicApiUrl(""), undefined);
  assert.equal(normalizeAnthropicApiUrl(undefined), undefined);
});

test("多轮工具调用后的上下文同样被接受，tool_result 紧跟 assistant", async () => {
  await withAnthropicGateway(async () => {
    const { payloads, fetchImpl } = mockAnthropic("10:00");
    const model = createChatModel(0, { fetch: fetchImpl });
    const context = buildAgentContext({
      profile: PROFILE,
      messages: [
        new HumanMessage("现在几点"),
        new AIMessage({ content: "", tool_calls: [{ id: "call-1", name: "get_current_time", args: {} }] }),
        new ToolMessage({ content: "10:00", tool_call_id: "call-1", name: "get_current_time" }),
      ],
      requirementBrief: "查询当前时间",
    });

    await model.invoke(context.messages);

    const payload = payloads[0]!;
    assert.equal(typeof payload.system, "string");
    assert.deepEqual(payload.messages.map((message) => message.role), ["user", "assistant", "user"]);
    const toolResult = (payload.messages[2]!.content as Array<Record<string, unknown>>)
      .find((block) => block.type === "tool_result");
    assert.equal(toolResult?.tool_use_id, "call-1");
  });
});

test("流式路径（Web 端 messages 模式）同样通过消息转换", async () => {
  await withAnthropicGateway(async () => {
    const { payloads, fetchImpl } = mockAnthropic("ok");
    const model = createChatModel(0, { fetch: fetchImpl });
    const context = buildAgentContext({
      profile: PROFILE,
      messages: [new HumanMessage("你好")],
      requirementBrief: "打个招呼",
    });

    const response = await model.invoke(context.messages, { callbacks: [new StreamingHandler()] });

    assert.equal(textOf(response.content), "ok");
    assert.equal(payloads[0]?.stream, true, "带流式回调时必须走 SSE 请求");
    assert.equal(typeof payloads[0]?.system, "string");
  });
});

test("对照：两条 system 会在发请求前被 Anthropic 客户端拒绝（证明上面的用例不是空转）", async () => {
  await withAnthropicGateway(async () => {
    const { payloads, fetchImpl } = mockAnthropic("ok");
    const model = createChatModel(0, { fetch: fetchImpl });

    await assert.rejects(
      model.invoke([new SystemMessage("第一条"), new SystemMessage("第二条"), new HumanMessage("你好")]),
      /System messages are only permitted as the first passed message/,
    );
    assert.equal(payloads.length, 0, "转换失败发生在发请求之前");
  });
});
