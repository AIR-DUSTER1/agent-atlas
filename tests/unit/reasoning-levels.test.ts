/** reasoning-levels.test.ts — DeepSeek / GLM 只暴露供应商原生思考档位 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { reasoningDescLine } from "../../src/client/modules/reasoning-display.js";
import { detectDialect, DIALECTS, getDialect, resolveReasoning } from "../../src/reasoning.js";

function levelIds(dialectId: "deepseek-thinking" | "zhipu-thinking"): string[] {
  return getDialect(dialectId).levels.map((level) => level.id);
}

test("DeepSeek 只暴露原生 none / low / high / max", () => {
  assert.deepEqual(levelIds("deepseek-thinking"), ["default", "none", "low", "high", "max"]);
  for (const level of ["none", "low", "high", "max"]) {
    const resolved = resolveReasoning(
      { dialect: "deepseek-thinking", level },
      { model: "deepseek-v4.1-flash", protocol: "openai" },
    );
    assert.equal(resolved.level, level);
    assert.deepEqual(resolved.params, { reasoning_effort: level });
  }
  assert.equal(
    resolveReasoning(
      { dialect: "deepseek-thinking", level: "medium" },
      { model: "deepseek-v4.1-flash", protocol: "openai" },
    ).params,
    null,
  );
});

test("GLM-5.3 只暴露原生 low / high / max，且不支持关闭思考", () => {
  assert.deepEqual(levelIds("zhipu-thinking"), ["default", "low", "high", "max"]);
  for (const level of ["low", "high", "max"]) {
    const resolved = resolveReasoning(
      { dialect: "zhipu-thinking", level },
      { model: "glm-5.3", protocol: "openai" },
    );
    assert.equal(resolved.level, level);
    assert.deepEqual(resolved.params, { reasoning_effort: level });
  }
  assert.equal(
    resolveReasoning(
      { dialect: "zhipu-thinking", level: "disabled" },
      { model: "glm-5.3", protocol: "openai" },
    ).params,
    null,
  );
});

test("思考档位文案面向普通用户：名称只说想多深，说明讲清场景与快慢", () => {
  // 真实反馈：菜单里写「轻量（2k tokens）」「自适应额度」，用户看不出区别也不知道怎么选。
  for (const dialect of DIALECTS) {
    for (const level of dialect.levels) {
      const where = `${dialect.id}/${level.id}`;
      assert.doesNotMatch(level.label, /\(|（|[a-z_]+=|tokens?\b/i, `${where} 的名称应面向普通用户：${level.label}`);
      assert.ok(level.desc.trim().length > 0, `${where} 缺少说明`);
      if (level.id === "default" || level.id === "custom" || dialect.id === "none") continue;
      // 真实请求参数保留在说明末尾的括号里（悬浮提示可见），第二行只留人话
      assert.match(level.desc, /（[^（）]+=[^（）]+）$/, `${where} 的说明应以真实请求参数结尾：${level.desc}`);
      const line = reasoningDescLine(level);
      assert.ok(line.length >= 6, `${where} 去掉参数后应保留一句可读说明：${line}`);
      assert.doesNotMatch(line, /[a-z_]+=/i, `${where} 的展示行不应暴露参数名：${line}`);
    }
  }
  assert.equal(reasoningDescLine({ id: "default", label: "默认", desc: "不额外设置，按模型自己的默认方式思考" }), "不额外设置，按模型自己的默认方式思考");
  assert.equal(reasoningDescLine(undefined), "");
});

test("未设置档位时对用户显示「默认」，不再出现「供应商默认」", () => {
  const resolved = resolveReasoning(
    { dialect: "anthropic-budget", level: "default" },
    { model: "deepseek-flash", protocol: "anthropic" },
  );
  assert.equal(resolved.label, "默认");
  assert.equal(resolved.params, null);
  const extreme = resolveReasoning(
    { dialect: "anthropic-budget", level: "budget-32000" },
    { model: "deepseek-flash", protocol: "anthropic" },
  );
  assert.equal(extreme.label, "极限思考");
  assert.deepEqual(extreme.params, { thinking: { type: "enabled", budget_tokens: 32000 } });
});

test("模型名仍能自动识别 DeepSeek / GLM 方言", () => {
  assert.equal(detectDialect({ model: "deepseek-v4.1-flash", protocol: "openai" }), "deepseek-thinking");
  assert.equal(detectDialect({ model: "glm-5.3-flash", protocol: "openai" }), "zhipu-thinking");
});
