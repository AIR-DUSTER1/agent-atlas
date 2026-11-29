<!--
  composer-chip-vue.vue — composer chip 的 antdv 统一渲染
  ============================================================
  职责：只渲染按钮壳（图标 / 文本占位 / 可选箭头），让模型/思考/知识库等 chip
  与权限 chip 一样走组件库 Button（此前行内混用原生 button 与 antdv Button，
  度量不一致——34px vs 29px——紧邻的按钮怎么看都像样式不统一）。
  立场：
  - 模板全静态：`.cm-text` 文本由 composer-bar.ts 命令式写入（与权限 chip 相同
    分工），知识库的 on 态 / aria-pressed 由 knowledge-chip.ts 命令式切换；
  - 菜单开合仍由 main.ts 的 toggleCmMenu 切类，本组件不接管交互。
-->
<script setup lang="ts">
import { Button } from "antdv-next";
import AntdvProvider from "../../ui/antdv-provider.vue";

defineProps<{
  chipId: string;
  icon: string;
  title: string;
  arrow?: boolean;
  /** 常量文案（知识库这类开关型 chip）；菜单型 chip（模型/思考）留空，由
   *  composer-bar.ts 命令式写入 .cm-text（模板全静态，不会覆盖手动填充）。 */
  label?: string;
}>();
</script>

<template>
  <AntdvProvider>
    <Button :id="chipId" class="cm-chip" :title="title">
      <span class="cm-ic"><i class="ui-icon" :data-icon="icon" aria-hidden="true"></i></span><span class="cm-text">{{ label }}</span><i v-if="arrow !== false" class="ui-icon cm-arr" data-icon="ChevronDown" aria-hidden="true"></i>
    </Button>
  </AntdvProvider>
</template>
