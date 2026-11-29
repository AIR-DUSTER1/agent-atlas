/**
 * llm-responses-compat.test.ts — Responses 协议流式兼容修补
 * ============================================================
 * 守真实事故：opencode 的 reasoning 模型在 responses 流里返回的 reasoning item
 * 不带 summary，@langchain/openai 转换器对 undefined 调 .map 直接崩，导致需求分析
 * 与结果反思节点静默失败（澄清卡不出现、聊天流底部冒英文错误）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createResponsesSseFixer, patchResponsesSseLine } from "../../src/llm-responses-compat.js";

const reasoningAdded = (summary?: unknown): string => {
  const item: Record<string, unknown> = { type: "reasoning", id: "rs_1" };
  if (summary !== undefined) item.summary = summary;
  return `data: ${JSON.stringify({ type: "response.output_item.added", item })}\n`;
};

test("缺 summary 的 reasoning item 被补成空数组", () => {
  const patched = patchResponsesSseLine(reasoningAdded());
  const parsed = JSON.parse(patched.replace(/^data: /, "")) as { item: { summary: unknown } };
  assert.deepEqual(parsed.item.summary, [], "summary 必须补成可 map 的数组");
});

test("已有 summary 的事件原样不动（不重复补、不改内容）", () => {
  const original = reasoningAdded([{ type: "summary_text", text: "思考中" }]);
  assert.equal(patchResponsesSseLine(original), original);
});

test("非 reasoning 事件、坏 JSON、非 data 行都原样透传", () => {
  const textDelta = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n`;
  assert.equal(patchResponsesSseLine(textDelta), textDelta);
  const broken = "data: {not-json reasoning\n";
  assert.equal(patchResponsesSseLine(broken), broken);
  const comment = ": heartbeat\n";
  assert.equal(patchResponsesSseLine(comment), comment);
});

test("跨网络分片的 data 行仍能修补（行缓冲）", async () => {
  const payload = JSON.stringify({ type: "response.output_item.done", item: { type: "reasoning" } });
  const parts = ["data: " + payload.slice(0, 20), payload.slice(20) + "\n", "data: {\"type\":\"response.done\"}\n"];
  const fixer = createResponsesSseFixer();
  const writer = fixer.writable.getWriter();
  const reader = fixer.readable.getReader();
  // 必须边写边读：TransformStream 有背压，先写完再读会在第二个分片上阻塞。
  const collect = (async () => {
    const chunks: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    return chunks.join("");
  })();
  for (const part of parts) await writer.write(part);
  await writer.close();
  const joined = await collect;
  assert.match(joined, /"summary":\[\]/);
  assert.match(joined, /response\.done/);
});

test("output_text 缺 annotations 时补空数组（真实崩点）", () => {
  // @langchain/openai 的 convertResponsesMessageToAIMessage 对 part.annotations.map，
  // 兼容网关省略该字段就抛 TypeError（实测崩点，比 summary 更常见）。
  const event = {
    type: "response.output_item.done",
    item: { type: "message", content: [{ type: "output_text", text: "hi" }] },
  };
  const patched = patchResponsesSseLine(`data: ${JSON.stringify(event)}\n`);
  const parsed = JSON.parse(patched.replace(/^data: /, "")) as {
    item: { content: Array<{ annotations: unknown }> };
  };
  assert.deepEqual(parsed.item.content[0]?.annotations, []);
});
