/** reasoning-levels.test.ts — DeepSeek / GLM 只暴露供应商原生思考档位 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { detectDialect, getDialect, resolveReasoning } from "../../src/reasoning.js";

function levelIds(dialectId: "deepseek-thinking" | "zhipu-thinking"): string[] {
  return getDialect(dialectId).levels.map((level) => level.id);
}
test("DeepSeek 只暴露原生 low / high / max", () => {
  assert.deepEqual(levelIds("deepseek-thinking"), ["default", "low", "high", "max"]);
  for (const level of ["low", "high", "max"]) {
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

test("国内思考档位文案为轻度/中度/最大", () => {
  for (const d of ["deepseek-thinking", "zhipu-thinking"] as const) {
    const labels = getDialect(d).levels.filter((l) => l.id !== "default").map((l) => `${l.id} ${l.label}`);
    assert.deepEqual(labels, ["low 轻度思考", "high 中度思考", "max 最大思考"]);
  }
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

test("DeepSeek / GLM 走 Anthropic 兼容协议时仍保留国模三档", () => {
  assert.equal(detectDialect({ model: "deepseek-flash", protocol: "anthropic" }), "deepseek-thinking");
  assert.equal(detectDialect({ model: "glm-5.3-flash", protocol: "anthropic" }), "zhipu-thinking");
  const levels = getDialect("deepseek-thinking").levels.filter((level) => level.id !== "default");
  assert.deepEqual(levels.map((level) => `${level.id} ${level.label}`), ["low 轻度思考", "high 中度思考", "max 最大思考"]);
});
