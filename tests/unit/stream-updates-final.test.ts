import assert from "node:assert/strict";
import { test } from "node:test";
import { AIMessage, AIMessageChunk, ToolMessage } from "@langchain/core/messages";
import { runGraphEvents } from "../../src/server/stream.js";
import type { AgentEvent } from "../../src/server/events.js";

test("stream：工具结果后 updates 兜底补出最终回答，即使该轮没有流式 token", async () => {
  const toolMessage = new ToolMessage({
    content: "计算结果：(128+512)*3 = 1920",
    tool_call_id: "calc",
    name: "calculator",
    status: "success",
  });
  const finalAi = new AIMessage({
    id: "final-1",
    content: "计算结果：1920",
  });
  const graph = {
    stream: async () =>
      (async function* () {
        // 网关没有返回流式 token，只在上层 updates 里回显完整最终 AI 消息。
        yield [
          "messages",
          [toolMessage, { langgraph_node: "tools", checkpoint_ns: "tools" }],
        ];
        yield [
          "updates",
          { agent: { messages: [finalAi] } },
        ];
      })(),
  };
  const events: AgentEvent[] = [];
  for await (const event of runGraphEvents(graph, {}, { threadId: "updates-final-answer-test" })) {
    events.push(event);
  }
  const tools = events.filter((event) => event.type === "tool_result");
  assert.equal(tools.length, 1);
  assert.deepEqual(tools[0] && tools[0].type === "tool_result" ? tools[0].content : "", "计算结果：(128+512)*3 = 1920");
  const finalText = events.filter((event) => event.type === "ai_message" || event.type === "token")
    .map((event) => event.type === "ai_message" ? event.content : event.text)
    .join("");
  assert.match(finalText, /1920/, "没有流式 token 时 updates 兜底也要补出最终回答");
  assert.equal(events.at(-1)?.type, "done");
});
