/**
 * app-identity.ts — 桌面应用身份（安装包与运行时的唯一来源）
 * ============================================================
 * electron-builder（写进快捷方式与 exe 资源）和 Electron 主进程（任务栏分组、通知归属）
 * 必须使用同一个 AppUserModelID，否则 Windows 会把快捷方式与运行中的窗口当成两个应用。
 * 这里只放纯常量，不 import Electron，方便安装包配置与单测直接引用。
 */
export const DESKTOP_PRODUCT_NAME = "agentatlas";
export const DESKTOP_APP_ID = "com.agentatlas.desktop";