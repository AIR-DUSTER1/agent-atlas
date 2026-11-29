/**
 * tools-rag.test.ts — retrieve_docs 的会话级知识库开关门控
 * ============================================================
 * 真实事故场景：composer 知识库按钮关闭后，本轮对话不应真正检索知识库。
 * 工具仍注册在模型工具集里（图按轮构建，逐轮换工具集成本高），门控在
 * configurable.use_knowledge === false 时返回明确中文回执——模型据此改用
 * 自身知识回答，而不是重试或编造检索结果。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

// 隔离 WEB_CONFIG_FILE，绝不读开发者真实 .web-config.json（rag.js 在 import 时读取）
const dir = await mkdtemp(join(tmpdir(), "rag-gate-"));
process.env.WEB_CONFIG_FILE = join(dir, "web-config.json");

const { retrieveDocs } = await import("../../src/tools-rag.js");

after(async () => {
  delete process.env.WEB_CONFIG_FILE;
  await rm(dir, { recursive: true, force: true });
});

function parse(content: unknown): { query: string; hits: unknown[]; error?: string; note?: string } {
  return JSON.parse(String(content)) as { query: string; hits: unknown[]; error?: string; note?: string };
}

test("configurable.use_knowledge=false：不发起检索，返回明确的关闭回执", async () => {
  const result = await retrieveDocs.invoke(
    { query: "项目部署流程" },
    { configurable: { thread_id: "t1", use_knowledge: false } },
  );
  const data = parse(result);
  assert.equal(data.error, "知识库功能已关闭");
  assert.deepEqual(data.hits, [], "关闭时不得返回任何检索命中");
  assert.match(String(data.note), /不要调用本工具重试/, "回执必须告诉模型不要重试");
  assert.match(String(data.note), /知识库/, "回执必须指向「知识库」开关，用户能理解去哪打开");
});

test("未携带 use_knowledge（缺省开启）：不得进入关闭分支（无 RAG 配置时走检索失败回执）", async () => {
  // 缺省开启：工具会真的尝试 searchRag——测试环境没有 RAG 服务，落入 catch 分支；
  // 关键断言是「不是关闭门控的 error」，证明开关缺省放行。
  const result = await retrieveDocs.invoke(
    { query: "任意问题" },
    { configurable: { thread_id: "t2" } },
  );
  const data = parse(result);
  assert.notEqual(data.error, "知识库功能已关闭");
});
