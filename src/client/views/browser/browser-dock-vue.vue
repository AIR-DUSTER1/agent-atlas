<!--
  browser-dock-vue.vue — Browser Use 右侧实时画面（框架迁移 M4 批次 4.4）
  ============================================================
  职责：#browser-dock 面板的声明式渲染（标题 / 状态胶囊 / URL / 截图 / 空态 /
  关闭按钮）。DOM 契约与 h() 版逐 id 一致：browser-dock / -title / -state /
  -url / -close / -screen / -empty / -meta，e2e 依赖这些锚点与
  `#main.browser-open` 的联动。
  立场：
  - 数据从 window 快照通道来（bundle 与 1:1 副本是两个 pinia 实例）；
  - 轮询、会话隔离判定、关闭 API 都仍由 views/browser-use.ts 负责；
  - 截图 img 的 ready 类由 load/error 事件驱动（CSS 用 display 控制可见性）。
-->
<script setup lang="ts">
import { Button } from "antdv-next";
import AntdvProvider from "../../ui/antdv-provider.vue";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useBrowserDockStore } from "../../stores/browser/browser-dock.js";
import type { BrowserDockUserInput } from "../../stores/browser/browser-dock.js";
import { state } from "../../core/state.js";

const store = useBrowserDockStore();
const screenReady = ref(false);

const snapshot = computed(() => store.snapshot);
// 这是跨会话渲染的最后一道防线：即使后台事件误把快照推上来，只要 owner
// 不是当前聊天会话，面板也必须保持隐藏。
const visible = computed(() => {
  if (!store.visible) return false;
  const owner = snapshot.value?.ownerSessionId;
  if (!owner) return true;
  if (owner === state.currentId) return true;
  const current = state.sessions.find((item) => item.id === state.currentId);
  return Boolean(current?.threadId && current.threadId === owner);
});
const title = computed(() => snapshot.value?.title ?? "等待网页");
const url = computed(() => snapshot.value?.url ?? "about:blank");
const stateText = computed(() => snapshot.value?.stateText ?? "未连接");
const meta = computed(() => snapshot.value?.meta ?? "会话隔离 · 空闲 10 分钟自动关闭");

/** 画面地址变化即重置 ready（不等 load 事件回来）。 */
const screenshotSrc = computed(() => snapshot.value?.screenshotSrc ?? "");
watch(screenshotSrc, () => { screenReady.value = false; });

function onLoad(): void {
  screenReady.value = true;
}

function onError(): void {
  screenReady.value = false;
}

function close(): void {
  window.__agentatlasBrowserDockCommands?.close?.();
}

// ---------------------------------------------------------------------------
// 用户手动操作：点击画面按坐标换算成 1280×800 视口坐标，输入文字投给页面里
// 当前聚焦的输入框。job 源（sessionId 为空）不开放手动操作，避免打乱采集节奏。
// ---------------------------------------------------------------------------
const operable = computed(() => visible.value && Boolean(snapshot.value?.sessionId));
const typeText = ref("");

function operate(input: BrowserDockUserInput): Promise<boolean> {
  return window.__agentatlasBrowserDockCommands?.operate?.(input) ?? Promise.resolve(false);
}

function clickScreen(event: MouseEvent): void {
  if (!operable.value) return;
  const img = event.currentTarget as HTMLImageElement | null;
  if (!img) return;
  const rect = img.getBoundingClientRect();
  // object-fit: contain 下 img 元素盒本身保持图片比例；naturalWidth 是服务端
  // 视口宽度（1280），用它换算就能和服务端的坐标校验对齐。
  const width = img.naturalWidth || rect.width;
  const height = img.naturalHeight || rect.height;
  if (rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return;
  const x = Math.round(((event.clientX - rect.left) / rect.width) * width);
  const y = Math.round(((event.clientY - rect.top) / rect.height) * height);
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  void operate({ action: "click", x, y });
}

let lastWheelAt = 0;
function wheelScreen(event: WheelEvent): void {
  if (!operable.value) return;
  // 节流：一次滚动只发一个动作；服务端还要等 450ms 稳定再截图，堆请求只会更慢。
  const now = Date.now();
  if (now - lastWheelAt < 180) return;
  lastWheelAt = now;
  const magnitude = Math.max(120, Math.min(1_200, Math.abs(event.deltaY) * 2 || 400));
  void operate({ action: "scroll", deltaY: event.deltaY < 0 ? -magnitude : magnitude });
}

async function submitText(): Promise<void> {
  const text = typeText.value;
  if (!text || !operable.value) return;
  // 失败时保留输入：可能是页面输入框尚未聚焦，用户点一下输入框即可重试。
  if (await operate({ action: "type", text })) typeText.value = "";
}

function pressKey(key: "Enter" | "Tab"): void {
  if (!operable.value) return;
  void operate({ action: "press", key });
}

function clearField(): void {
  if (!operable.value) return;
  void operate({ action: "clear" });
}

// ---------------------------------------------------------------------------
// 地址栏点击编辑：默认只读 span（e2e 文本契约），点击换成 input，回车提交导航。
// ---------------------------------------------------------------------------
const editing = ref(false);
const editingUrl = ref("");

function startEdit(): void {
  editingUrl.value = url.value === "about:blank" ? "" : url.value;
  editing.value = true;
  void nextTick(() => {
    const input = document.querySelector<HTMLInputElement>(".browser-dock-url-input");
    input?.focus();
    input?.select();
  });
}

function cancelEdit(): void {
  editing.value = false;
}

function submitNavigate(): void {
  const value = editingUrl.value.trim();
  editing.value = false;
  if (!value) return;
  window.__agentatlasBrowserDockCommands?.navigate?.(value);
}

const listener = (): void => {
  store.apply(window.__agentatlasBrowserDock ?? null);
  // 不能在这里无条件重置 screenReady：状态文本变化（帧没变、src 不动）也会推
  // 快照，img 不会重新触发 load —— 图会被隐藏且再也不恢复（真实事故：采集
  // 画面一直闪）。重置只跟随 screenshotSrc 的 watch。
};

onMounted(() => {
  store.apply(window.__agentatlasBrowserDock ?? null);
  (window.__agentatlasBrowserDockListeners ??= new Set()).add(listener);
});
onUnmounted(() => {
  window.__agentatlasBrowserDockListeners?.delete(listener);
});
</script>

<template>
  <AntdvProvider>
  <aside
    v-show="visible"
    id="browser-dock"
    :class="{ hidden: !visible }"
    aria-label="Browser Use 浏览器画面"
  >
    <header class="browser-dock-head">
      <div class="browser-dock-heading">
        <span class="browser-dock-icon"><i class="ui-icon" data-icon="Globe" aria-hidden="true"></i></span>
        <div class="browser-dock-copy">
          <strong>Browser Use</strong>
          <span id="browser-dock-title">{{ title }}</span>
        </div>
      </div>
      <span id="browser-dock-state" class="browser-dock-state" :class="store.stateTone" role="status" aria-live="polite">{{ stateText }}</span>
      <Button id="browser-dock-close" class="browser-dock-close" aria-label="关闭 Browser Use 浏览器" title="关闭浏览器" @click="close">
        <i class="ui-icon" data-icon="X" aria-hidden="true"></i>
      </Button>
    </header>
    <div class="browser-dock-toolbar">
      <span class="browser-dock-dot" aria-hidden="true"></span>
      <!-- 地址栏点击进入编辑（默认仍是 span，e2e 依赖 #browser-dock-url 文本契约）。
           提交走 dock commands：job 源导航采集浏览器，Browser Use 会话导航对应会话；
           URL 服务端统一过 SSRF 防线，内网地址会被明确拒绝。 -->
      <input
        v-if="editing"
        v-model="editingUrl"
        class="browser-dock-url browser-dock-url-input"
        type="text"
        aria-label="浏览器地址，输入网址后回车跳转"
        @keydown.enter.prevent="submitNavigate"
        @keydown.esc.prevent="cancelEdit"
        @blur="cancelEdit"
      />
      <span
        v-else
        id="browser-dock-url"
        class="browser-dock-url browser-dock-url-editable"
        title="点击编辑地址并跳转"
        role="button"
        tabindex="0"
        aria-label="浏览器地址，点击编辑并跳转"
        @click="startEdit"
        @keydown.enter.prevent="startEdit"
      >{{ url }}</span>
      <span class="browser-dock-owner">{{ operable ? "AI 控制 · 可手动操作" : "AI 控制" }}</span>
    </div>
    <div class="browser-dock-inputbar" :class="{ disabled: !operable }">
      <!-- 手动操作只对 Browser Use 会话开放：先点画面里的输入框拿到焦点，再在这里
           输入文字；回车只发送文本，不代替页面里的提交动作。 -->
      <input
        id="browser-dock-type"
        v-model="typeText"
        class="browser-dock-type"
        type="text"
        :disabled="!operable"
        autocomplete="off"
        spellcheck="false"
        aria-label="输入文字到浏览器当前聚焦的输入框"
        placeholder="点击页面输入框后，在此输入文字"
        @keydown.enter.prevent="submitText"
      />
      <Button id="browser-dock-type-send" size="small" :disabled="!operable || !typeText" @click="submitText">输入</Button>
      <Button id="browser-dock-key-enter" size="small" :disabled="!operable" title="向页面发送回车" @click="pressKey('Enter')">回车</Button>
      <Button id="browser-dock-key-tab" size="small" :disabled="!operable" title="向页面发送 Tab，切换输入焦点" @click="pressKey('Tab')">Tab</Button>
      <Button id="browser-dock-clear" size="small" :disabled="!operable" title="清空页面当前聚焦的输入框" @click="clearField">清空</Button>
    </div>
    <div class="browser-dock-canvas">
      <img
        id="browser-dock-screen"
        :class="{ ready: screenReady }"
        :src="screenshotSrc || undefined"
        alt="Browser Use 当前页面画面"
        :title="operable ? '点击画面即可操作页面；滚轮可翻页' : '等待 Agent 打开网页'"
        @load="onLoad"
        @error="onError"
        @click="clickScreen"
        @wheel.prevent="wheelScreen"
      />
      <div id="browser-dock-empty" class="browser-dock-empty" :style="{ visibility: snapshot?.emptyVisible === false ? 'hidden' : 'visible' }">
        <i class="ui-icon" data-icon="Globe" aria-hidden="true"></i>
        <strong>{{ snapshot?.emptyTitle ?? '等待 Agent 打开网页' }}</strong>
        <span>{{ snapshot?.emptyDetail ?? '浏览器画面会在这里实时更新' }}</span>
      </div>
    </div>
    <footer class="browser-dock-foot">
      <span id="browser-dock-meta">{{ meta }}</span>
      <span>Chrome / Edge</span>
    </footer>
  </aside>
  </AntdvProvider>
</template>
