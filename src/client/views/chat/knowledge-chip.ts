/**
 * knowledge-chip.ts — composer 知识库开关（知识检索的用户侧入口）
 * ============================================================
 * RAG 插件启用时在输入框上方显示「知识库」chip；点击切换 state.knowledgeEnabled
 * （localStorage 持久化，默认关闭）。关闭时每轮 chat 携带 useKnowledge:false，
 * 服务端经 configurable 门控 retrieve_docs（tools-rag.ts）——工具仍注册在模型
 * 工具集里，但调用会得到明确中文回执而不是真实检索。
 * 插件状态一次性拉取 /api/plugins；旧服务没有该接口或拉取失败时保持隐藏，
 * 保守不误导用户开启一个不可用的功能。
 */
import { api } from "../../core/api.js";
import { $ } from "../../core/dom.js";
import { saveLocal, state } from "../../core/state.js";
import type { PluginSettingsState } from "../../modules/types-api.js";

let ragPluginEnabled = false;

/** 同步 chip 可见性与激活态（插件未启用时整体隐藏）。 */
export function renderKnowledgeChip(): void {
  const chip = $("cm-knowledge");
  if (!chip) return;
  chip.classList.toggle("hidden", !ragPluginEnabled);
  const on = ragPluginEnabled && state.knowledgeEnabled;
  chip.classList.toggle("on", on);
  chip.setAttribute("aria-pressed", on ? "true" : "false");
}

export function initKnowledgeChip(): void {
  $("cm-knowledge")?.addEventListener("click", () => {
    if (!ragPluginEnabled) return;
    state.knowledgeEnabled = !state.knowledgeEnabled;
    saveLocal();
    renderKnowledgeChip();
  });
  void api<PluginSettingsState>("/api/plugins")
    .then((data) => {
      ragPluginEnabled = data?.enabled?.rag === true;
      renderKnowledgeChip();
    })
    .catch(() => { /* 旧服务进程无 /api/plugins：保持隐藏 */ });
}
