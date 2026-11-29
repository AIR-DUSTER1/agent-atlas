/**
 * knowledge-chip.ts — composer 知识库开关（知识检索的用户侧入口）
 * ============================================================
 * RAG 插件启用时在输入框上方显示「知识库」chip；点击切换 state.knowledgeEnabled
 * （localStorage 持久化，默认关闭）。关闭时每轮 chat 携带 useKnowledge:false，
 * 服务端经 configurable 门控 retrieve_docs（tools-rag.ts）——工具仍注册在模型
 * 工具集里，但调用会得到明确中文回执而不是真实检索。
 * chip 本体是组件库 Button（composer-chip-vue.vue，与其它 chip 统一度量）：
 * 本模块负责挂载、显隐（挂在 #knowledge-chip-mount 容器上）与 on 态切换。
 * 插件状态一次性拉取 /api/plugins；旧服务没有该接口或拉取失败时保持隐藏，
 * 保守不误导用户开启一个不可用的功能。
 */
import { api } from "../../core/api.js";
import { $ } from "../../core/dom.js";
import { saveLocal, state } from "../../core/state.js";
import type { PluginSettingsState } from "../../modules/types-api.js";
import { createApp } from "vue";
import { pinia } from "../../stores/pinia.js";
import ComposerChipVue from "./composer-chip-vue.vue";

let ragPluginEnabled = false;

/** 同步 chip 可见性与激活态（插件未启用时整体隐藏）。 */
export function renderKnowledgeChip(): void {
  const mount = $("knowledge-chip-mount");
  if (!mount) return;
  mount.classList.toggle("hidden", !ragPluginEnabled);
  const chip = $("cm-knowledge");
  if (!chip) return;
  const on = ragPluginEnabled && state.knowledgeEnabled;
  chip.classList.toggle("on", on);
  chip.setAttribute("aria-pressed", on ? "true" : "false");
}

/** 挂载知识库 chip（同步、幂等）：与菜单型 chip 同一组件壳，无箭头（开关不是菜单）。 */
function mountKnowledgeChip(): void {
  const target = $("knowledge-chip-mount");
  if (!target || target.dataset.vueMounted === "1") return;
  target.dataset.vueMounted = "1";
  createApp(ComposerChipVue, {
    chipId: "cm-knowledge",
    icon: "BookOpen",
    label: "知识库",
    title: "知识库检索：开启后本轮对话可检索知识库（需在设置→插件中启用并配置 RAG 服务）",
    arrow: false,
  }).use(pinia).mount(target);
}

export function initKnowledgeChip(): void {
  mountKnowledgeChip();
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
