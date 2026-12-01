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
import { Button, Switch } from "antdv-next";
import AntdvProvider from "../../ui/antdv-provider.vue";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useBrowserDockStore } from "../../stores/browser/browser-dock.js";
import type {
  BrowserDockUserInput, BrowserInteractionAck, BrowserInteractionRequest,
} from "../../stores/browser/browser-dock.js";
import { state } from "../../core/state.js";
import { useLiveBrowserPointer } from "../../modules/live-browser-pointer.js";
import { useLiveBrowserKeyboard } from "../../modules/live-browser-keyboard.js";
import { safeBrowserCursor } from "../../modules/remote-cursor.js";
import { remoteCaretPlacement } from "../../modules/remote-caret.js";

const store = useBrowserDockStore();
/**
 * 画面就绪态只在「首帧加载成功」与「加载失败」之间切换；
 * 换 src 时不再先清掉 ready，否则旧图会先消失、留下一帧空白（真实闪烁根因）。
 */
const screenReady = ref(false);
/** 预加载完成后才把主 img 的 src 换过去，旧画面在新图就绪前一直可见。 */
const displayedScreenshotSrc = ref("");
let preloadToken = 0;
const controlBusy = ref(false);
const screenElement = ref<HTMLImageElement | null>(null);
const screenWrap = ref<HTMLDivElement | null>(null);
/** 叠加层相对 wrapper 的像素位置；由 ResizeObserver 同步，避免 object-fit 缩放后错位。 */
const screenBox = ref({ left: 0, top: 0, width: 0, height: 0 });
let screenResizeObserver: ResizeObserver | null = null;

/** 读取 img 在 wrapper 内的实际渲染矩形；img 未就绪时清零让叠加层隐藏。 */
function syncScreenBox(): void {
  const img = screenElement.value;
  const wrap = screenWrap.value;
  if (!img || !wrap || !img.naturalWidth) {
    screenBox.value = { left: 0, top: 0, width: 0, height: 0 };
    return;
  }
  const imgRect = img.getBoundingClientRect();
  const wrapRect = wrap.getBoundingClientRect();
  screenBox.value = {
    left: imgRect.left - wrapRect.left,
    top: imgRect.top - wrapRect.top,
    width: imgRect.width,
    height: imgRect.height,
  };
}
const imeInput = ref<HTMLTextAreaElement | null>(null);
const keyboardFocused = ref(false);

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

const screenshotSrc = computed(() => snapshot.value?.screenshotSrc ?? "");

/**
 * 截图地址变化时先在离屏 Image 里拉新图，加载成功后再替换主 img。
 * 这样主 img 永远只在「旧图」与「新图」之间原子切换，不会经过空白中间态。
 */
watch(screenshotSrc, async (next) => {
  const token = ++preloadToken;
  if (!next) {
    displayedScreenshotSrc.value = "";
    screenReady.value = false;
    return;
  }
  const image = new Image();
  const loaded = await new Promise<boolean>((resolve) => {
    image.onload = () => resolve(true);
    image.onerror = () => resolve(false);
    image.src = next;
  });
  // 期间又来了更新的截图：旧结果直接丢弃，避免回滚到过期画面。
  if (token !== preloadToken) return;
  if (!loaded) {
    // 新图拉取失败时保留旧画面，不清空；网络恢复后下一次轮询会重试。
    if (!displayedScreenshotSrc.value) screenReady.value = false;
    return;
  }
  displayedScreenshotSrc.value = next;
  screenReady.value = true;
});

function onLoad(): void {
  screenReady.value = true;
  void nextTick(syncScreenBox);
}

function onError(): void {
  screenReady.value = false;
}

function close(): void {
  window.__agentatlasBrowserDockCommands?.close?.();
}

/** 侧边栏未打开浏览器时，空态里的「打开浏览器」。 */
function openBrowser(): void {
  window.__agentatlasBrowserDockCommands?.open?.();
}

/** 开关的 checked 表示 AI 控制；切换失败时由 legacy 层提示原因。 */
async function toggleControl(checked: boolean): Promise<void> {
  if (!controlSwitchVisible.value || controlBusy.value) return;
  controlBusy.value = true;
  try {
    await window.__agentatlasBrowserDockCommands?.setControl?.(checked ? "agent" : "user");
  } finally {
    controlBusy.value = false;
  }
}

// ---------------------------------------------------------------------------
// 用户手动操作：画面点击/滚动/输入都走共享组合式函数（与求职登录窗口同一套
// 坐标换算与节流）。interactive 由快照声明：Browser Use 会话与求职登录/采集
// 画面为 true，避免未就绪时把点击投给错误目标。
// ---------------------------------------------------------------------------
import { useLiveBrowserInput } from "../../modules/live-browser-input.js";

const operable = computed(() =>
  visible.value
  && snapshot.value?.interactive === true
  && snapshot.value?.controlMode === "user"
);
const controlSwitchVisible = computed(() => visible.value && snapshot.value?.controlSwitchVisible === true);
const agentControlled = computed(() => snapshot.value?.controlMode !== "user");
const bulkInteraction = computed(() => controlSwitchVisible.value && snapshot.value?.interactionProtocol === 1);
const canvasCursor = computed(() => operable.value ? safeBrowserCursor(snapshot.value?.safeCursor) : "default");
/**
 * 远端输入光标：只在用户可操作、画面就绪、且远端聚焦在可编辑元素时显示。
 * 用百分比定位跟随截图缩放；resize 不需要重算。
 */
const caretPlacement = computed(() => {
  const focus = snapshot.value?.activeElement;
  if (!operable.value || !screenReady.value || !focus?.editable) return null;
  return remoteCaretPlacement(focus.caret ?? null, snapshot.value?.viewport);
});
/** caret 像素定位 = 图片渲染矩形 + 百分比偏移；宽度为 0（图片未就绪）时不渲染。 */
const caretStyle = computed(() => {
  const placement = caretPlacement.value;
  const box = screenBox.value;
  if (!placement || box.width <= 0 || box.height <= 0) return null;
  return {
    left: `${box.left + (placement.leftPercent / 100) * box.width}px`,
    top: `${box.top + (placement.topPercent / 100) * box.height}px`,
    height: `${(placement.heightPercent / 100) * box.height}px`,
  };
});
const focusHint = computed(() => {
  if (!operable.value) return agentControlled.value ? "切换到「用户操作」可接管页面" : "等待页面就绪";
  if (snapshot.value?.activeElement?.editable) {
    const label = snapshot.value.activeElement.labelHint;
    return label ? `可直接输入：${label}` : "可直接输入";
  }
  return "点击页面输入框后可直接键入";
});

function operate(input: BrowserDockUserInput): Promise<boolean> {
  return window.__agentatlasBrowserDockCommands?.operate?.(input) ?? Promise.resolve(false);
}

function interact(request: BrowserInteractionRequest): Promise<BrowserInteractionAck | null> {
  const sessionId = snapshot.value?.sessionId;
  if (!sessionId) return Promise.resolve(null);
  return window.__agentatlasBrowserDockCommands?.interact?.({ ...request, sessionId }) ?? Promise.resolve(null);
}

const {
  text: typeText,
  clickScreen,
  wheelScreen,
  submitText,
  pressKey,
  clearField,
} = useLiveBrowserInput(operate, operable);

const pointer = useLiveBrowserPointer(interact, operable, () => {
  imeInput.value?.focus({ preventScroll: true });
});
const keyboard = useLiveBrowserKeyboard(interact, operable, imeInput);

function onScreenClick(event: MouseEvent): void {
  if (!bulkInteraction.value) clickScreen(event);
}

function onScreenWheel(event: WheelEvent): void {
  if (bulkInteraction.value) pointer.onWheel(event);
  else wheelScreen(event);
}

function onScreenFocus(): void {
  if (bulkInteraction.value && operable.value) imeInput.value?.focus({ preventScroll: true });
}

function onImeFocus(): void {
  keyboardFocused.value = true;
}

function onImeBlur(): void {
  keyboardFocused.value = false;
  keyboard.onBlur();
}

function releaseBrowserInput(): void {
  pointer.release();
  keyboard.release();
}

watch(() => snapshot.value?.controlMode, (mode) => {
  if (mode !== "user") releaseBrowserInput();
});
onUnmounted(releaseBrowserInput);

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
  window.addEventListener("blur", releaseBrowserInput);
  window.addEventListener("resize", syncScreenBox);
  if (typeof ResizeObserver !== "undefined" && screenWrap.value) {
    screenResizeObserver = new ResizeObserver(() => syncScreenBox());
    screenResizeObserver.observe(screenWrap.value);
  }
  (window.__agentatlasBrowserDockListeners ??= new Set()).add(listener);
});
onUnmounted(() => {
  window.removeEventListener("blur", releaseBrowserInput);
  window.removeEventListener("resize", syncScreenBox);
  screenResizeObserver?.disconnect();
  screenResizeObserver = null;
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
      <div v-if="controlSwitchVisible" class="browser-dock-control">
        <span class="browser-dock-control-label">{{ agentControlled ? "AI 操作" : "用户操作" }}</span>
        <Switch
          id="browser-dock-control-switch"
          class="browser-dock-control-switch"
          :checked="agentControlled"
          :loading="controlBusy"
          :disabled="!snapshot?.interactive"
          aria-label="切换浏览器控制权：AI 操作或用户操作"
          @update:checked="toggleControl"
        />
      </div>
    </div>
    <div v-if="bulkInteraction" id="browser-dock-interaction-status" class="browser-dock-interaction-status" aria-live="polite">
      <span>{{ focusHint }}</span>
      <span v-if="keyboard.inputError.value" class="browser-dock-input-error" role="alert">{{ keyboard.inputError.value }}</span>
      <span v-else class="browser-dock-keyboard-state">{{ keyboardFocused ? "键盘已聚焦画面" : "画面未聚焦" }}</span>
    </div>
    <div v-else class="browser-dock-inputbar" :class="{ disabled: !operable }">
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
    <div class="browser-dock-canvas" :class="{ 'keyboard-focused': keyboardFocused }">
      <div ref="screenWrap" class="browser-dock-screen-wrap">
        <img
          id="browser-dock-screen"
          ref="screenElement"
          :class="{ ready: screenReady, dragging: pointer.dragging.value }"
          :src="displayedScreenshotSrc || undefined"
          alt="Browser Use 当前页面画面"
          role="application"
          tabindex="0"
          :aria-label="bulkInteraction ? 'Browser Use 页面，可直接点击和键盘输入' : 'Browser Use 当前页面画面'"
          :style="{ cursor: canvasCursor }"
          :title="operable
            ? focusHint
            : agentControlled ? '当前由 AI 控制；切换为用户操作后可手动点击' : '等待页面就绪'"
          @load="onLoad"
          @error="onError"
          @click="onScreenClick"
          @wheel.prevent="onScreenWheel"
          @pointerdown="pointer.onPointerDown"
          @pointermove="pointer.onPointerMove"
          @pointerup="pointer.onPointerUp"
          @pointercancel="pointer.onPointerCancel"
          @contextmenu.prevent
          @focus="onScreenFocus"
        />
        <!-- 远端 caret 叠加：pointer-events:none，不拦截任何鼠标/键盘事件；
             aria-hidden，读屏用户由 focusHint 得知当前可输入。 -->
        <span
          v-if="caretPlacement"
          id="browser-dock-caret"
          class="browser-dock-caret"
          aria-hidden="true"
          :style="caretStyle ?? undefined"
        ></span>
      </div>
      <textarea
        v-if="bulkInteraction"
        id="browser-dock-ime"
        ref="imeInput"
        class="browser-dock-ime"
        tabindex="-1"
        aria-label="向 Browser Use 页面输入文字"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        @focus="onImeFocus"
        @blur="onImeBlur"
        @compositionstart="keyboard.onCompositionStart"
        @compositionend="keyboard.onCompositionEnd"
        @input="keyboard.onInput"
        @keydown="keyboard.onKeyDown"
      ></textarea>
      <div id="browser-dock-empty" class="browser-dock-empty" :style="{ visibility: snapshot?.emptyVisible === false ? 'hidden' : 'visible' }">
        <i class="ui-icon" data-icon="Globe" aria-hidden="true"></i>
        <strong>{{ snapshot?.emptyTitle ?? '等待 Agent 打开网页' }}</strong>
        <span>{{ snapshot?.emptyDetail ?? '浏览器画面会在这里实时更新' }}</span>
        <Button v-if="snapshot?.emptyAction" id="browser-dock-open" size="small" type="primary" @click="openBrowser">打开浏览器</Button>
      </div>
    </div>
    <footer class="browser-dock-foot">
      <span id="browser-dock-meta">{{ meta }}</span>
      <span>Chrome / Edge</span>
    </footer>
  </aside>
  </AntdvProvider>
</template>
