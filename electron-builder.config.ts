/**
 * electron-builder.config.ts — 桌面安装包配置（Windows NSIS）
 * ============================================================
 * 入口：npm run pack:desktop（scripts/pack-desktop.ts 先产出 runtime/ 与 desktop/build/）。
 * 红线：files 是白名单，只带编译产物；源码、测试、文档、.env、.web-config.json、.setting/
 * 永不进包，打包脚本会用 asar 清单审计，静态契约由 tests/unit/desktop-package.test.ts 守门。
 * 当前未做代码签名：安装时会出现 SmartScreen / 未知发布者提示（见 docs/desktop.md）。
 */
import type { Configuration } from "electron-builder";
import { DESKTOP_APP_ID, DESKTOP_PRODUCT_NAME } from "./desktop/app-identity.js";

const config: Configuration = {
  appId: DESKTOP_APP_ID,
  productName: DESKTOP_PRODUCT_NAME,
  copyright: `Copyright © ${new Date().getFullYear()} ${DESKTOP_PRODUCT_NAME}`,
  // 例：agentatlas-Setup-0.10.0-beta.14-x64.exe（版本唯一来源是 package.json）
  artifactName: `${DESKTOP_PRODUCT_NAME}-Setup-\${version}-\${arch}.\${ext}`,
  directories: { output: "dist/desktop", buildResources: "desktop/packaging" },
  asar: true,
  // 界面只有中文：只带中英文 Chromium 语言包（全量 55 个约 48 MB，占安装包体积近四成）
  electronLanguages: ["zh-CN", "en-US"],
  // 没有原生模块：跳过 rebuild，避免无谓的原生工具链探测
  npmRebuild: false,
  files: [
    "desktop/build/**",
    "runtime/**",
    "package.json",
    "!**/*.map",
    // 开发态与镜像直跑 TS 用的编译器不进安装包（依赖仍留在 dependencies 给 Docker 用）
    "!node_modules/tsx{,/**/*}",
    "!node_modules/esbuild{,/**/*}",
    "!node_modules/@esbuild{,/**/*}",
    // 类型声明运行时用不到，约占包体 13 MB
    "!node_modules/**/*.d.ts",
    "!node_modules/**/*.d.mts",
    "!node_modules/**/*.d.cts",
  ],
  win: {
    executableName: DESKTOP_PRODUCT_NAME,
    icon: "desktop/packaging/icon.ico",
    target: [{ target: "nsis", arch: ["x64"] }],
    verifyUpdateCodeSignature: false,
  },
  nsis: {
    // 引导式安装：可选目录、不需管理员；卸载保留会话/配置/记忆等用户数据
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    allowElevation: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: DESKTOP_PRODUCT_NAME,
    uninstallDisplayName: DESKTOP_PRODUCT_NAME,
    deleteAppDataOnUninstall: false,
    installerLanguages: ["zh_CN"],
    language: "2052",
  },
};

export default config;