/**
 * composer-chips.ts — composer 菜单型 chip（模型 / 思考）的 Vue 挂载
 * ============================================================
 * 让输入框上方的全部 chip 统一走组件库 Button（权限 chip 已是 antdv，
 * 模型/思考此前是原生 button，混排导致同行度量不一致——真实事故）。
 * 必须在 main.ts 绑定 click **之前同步挂载**（on() 才能找到 #cm-model /
 * #cm-thinking），与 perm-chip 的挂载时序约束一致。本模块动态 import
 * （Vue 不进 1:1 静态图）；菜单容器仍是原生 .cm-menu，由 composer-bar.ts
 * 命令式渲染。
 */
import { createApp } from "vue";
import { pinia } from "../../stores/pinia.js";
import ComposerChipVue from "./composer-chip-vue.vue";

function mountChip(mountId: string, chipId: string, icon: string, title: string): void {
  const target = document.getElementById(mountId);
  if (!target || target.dataset.vueMounted === "1") return;
  target.dataset.vueMounted = "1";
  createApp(ComposerChipVue, { chipId, icon, title }).use(pinia).mount(target);
}

/** 模型 / 思考两枚菜单型 chip（启动时同步调用，幂等）。 */
export function mountComposerMenuChips(): void {
  mountChip("cm-model-mount", "cm-model", "Zap", "切换模型");
  mountChip("cm-thinking-mount", "cm-thinking", "Brain", "思考等级（按供应商方言适配）");
}
