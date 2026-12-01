/**
 * ============================================================
 * stores/browser-dock.ts — Browser Use 右侧画面视图状态（M4 批次 4.4）
 * ============================================================
 * 职责：把轮询得到的页面状态整理成一份可渲染快照，经 window 通道推给
 * browser-dock-vue.vue。
 * 为什么不用 store 直接互调：bundle 与 1:1 过渡树是两个模块实例（各有独立
 * pinia），e2e 用 1:1 副本的 openBrowserDock 驱动 dock 时，只有 window 是
 * 两者都能访问的通道（与上下文容量条同一解法）。
 * 设计立场：
 *  - 快照只含展示字段，不含网页内容，不落 localStorage；
 *  - 轮询与关闭仍由 legacy views/browser-use.ts 负责（它持有 core state）。
 */
import { defineStore } from "pinia";
import "../pinia.js";

/** 右侧浏览器画面的完整展示状态。 */
export type BrowserControlMode = "agent" | "user";
export type BrowserInteractionOwner = "agent" | "user" | "idle";

/** 远端输入光标相对视口的像素位置；前端按截图缩放比例叠一根竖线。 */
export interface BrowserCaretSnapshot {
  x: number;
  y: number;
  height: number;
}

export interface BrowserFocusSnapshot {
  tag: string;
  role: string;
  type: string;
  labelHint: string;
  editable: boolean;
  hasSelection: boolean;
  caret?: BrowserCaretSnapshot | null;
}

export type BrowserInteractionEvent =
  | {
    type: "pointer";
    event: "move" | "down" | "up" | "cancel";
    x: number;
    y: number;
    buttons: number;
    pointerId: number;
    button?: "left" | "middle" | "right";
    clickCount?: number;
  }
  | { type: "wheel"; x?: number; y?: number; deltaX: number; deltaY: number }
  | { type: "key"; action: "down" | "up" | "press"; key: string }
  | { type: "text"; text: string; source: "typing" | "composition" }
  | { type: "cancel"; reason?: string };

export interface BrowserInteractionRequest {
  /** 组件捕获的 owner session；迟到 blur/cancel 不得投给切换后的新会话。 */
  sessionId?: string;
  events: BrowserInteractionEvent[];
  capture?: "none" | "settled";
}

export interface BrowserInteractionAck {
  ok: true;
  ackSequence: number;
  duplicate: boolean;
  interaction: {
    owner: BrowserInteractionOwner;
    manualLeaseUntil: number | null;
    safeCursor: string;
    capturePending: boolean;
  };
}

export interface BrowserDockSnapshot {
  /** 发起 Browser Use / 求职采集的聊天会话 id；组件据此拒绝跨会话显示。 */
  ownerSessionId: string;
  sessionId: string;
  /** false = 收起（#browser-dock 加 hidden、#main 去掉 browser-open）。 */
  visible: boolean;
  title: string;
  url: string;
  /** 状态胶囊文案（连接中 / 实时连接 / AI 操作中 / 页面异常 / 已关闭）。 */
  stateText: string;
  /** 胶囊色调：live / busy / 空。 */
  stateTone: "live" | "busy" | "";
  meta: string;
  /** 截图画面的地址（带 updatedAt 版本参数；空串 = 尚无画面）。 */
  screenshotSrc: string;
  /** 是否允许用户手动操作（Browser Use 会话与求职登录/采集画面都支持）。 */
  interactive?: boolean;
  /** 远端固定视口；caret 叠加层据此把服务端像素坐标换算成百分比。 */
  viewport?: { width: number; height: number };
  /** 浏览器控制权：AI 操作 / 用户操作。 */
  controlMode?: BrowserControlMode;
  controlChangedAt?: number;
  interactionProtocol?: number;
  interactionOwner?: BrowserInteractionOwner;
  safeCursor?: string;
  activeElement?: BrowserFocusSnapshot | null;
  manualLeaseUntil?: number | null;
  lastSequence?: number;
  /** 只有 Browser Use 显示控制权开关；求职采集画面保持独立。 */
  controlSwitchVisible?: boolean;
  /** 空态是否显示「打开浏览器」按钮（右上角侧边栏的未打开状态）。 */
  emptyAction?: boolean;
  emptyVisible: boolean;
  emptyTitle: string;
  emptyDetail: string;
}

/** 用户在右侧画面里的手动操作（坐标按 1280×800 视口换算后提交）。 */
export type BrowserDockUserInput =
  | { action: "click"; x: number; y: number }
  | { action: "type"; text: string }
  | { action: "press"; key: string }
  | { action: "scroll"; deltaY: number }
  | { action: "clear" };

/** 组件侧的命令入口（由 legacy 轮询器注册，Vue 只负责触发）。 */
export interface BrowserDockCommands {
  close?: () => void;
  /** 切换 AI / 用户控制权；job 源不提供此命令。 */
  setControl?: (mode: BrowserControlMode) => Promise<boolean>;
  /** 地址栏手动导航：job 源走采集画面端点，Browser Use 会话走会话导航端点。 */
  navigate?: (url: string) => void;
  /** 旧版单动作通道：求职登录窗口和缺少批量协议时继续使用。 */
  operate?: (input: BrowserDockUserInput) => Promise<boolean>;
  /** 新版批量交互通道；sequence 与背压由 legacy 层统一管理。 */
  interact?: (request: BrowserInteractionRequest) => Promise<BrowserInteractionAck | null>;
  /** 侧边栏未打开状态下的「打开浏览器」按钮。 */
  open?: () => void;
}

declare global {
  interface Window {
    __agentatlasBrowserDock?: BrowserDockSnapshot | null;
    __agentatlasBrowserDockListeners?: Set<() => void>;
    __agentatlasBrowserDockCommands?: BrowserDockCommands;
  }
}

/** legacy 侧发布快照：同时写 window 并唤醒所有已挂载组件。 */
export function publishBrowserDock(snapshot: BrowserDockSnapshot | null): void {
  if (typeof window === "undefined") return;
  window.__agentatlasBrowserDock = snapshot;
  for (const listener of window.__agentatlasBrowserDockListeners ?? []) listener();
}

export const useBrowserDockStore = defineStore("browserDock", {
  state: () => ({
    snapshot: null as BrowserDockSnapshot | null,
    /** 收到过快照的版本号（同一份快照重复推送也能触发重算）。 */
    revision: 0,
  }),
  getters: {
    visible(): boolean {
      return this.snapshot?.visible === true;
    },
    stateTone(): string {
      return this.snapshot?.stateTone ?? "";
    },
    screenshotSrc(): string {
      return this.snapshot?.screenshotSrc ?? "";
    },
  },
  actions: {
    apply(snapshot: BrowserDockSnapshot | null): void {
      this.snapshot = snapshot;
      this.revision += 1;
    },
  },
});
