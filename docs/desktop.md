# 桌面端与安装包

agentatlas 桌面端是一个 Electron 窗口，加上一个只监听本机的 Web 服务。默认端口 3123，端口被占用时自动顺延。它适合个人在本机使用；多人共享或公网访问请用 Web + Docker 部署。

## 安装

运行 `agentatlas-Setup-<版本>-x64.exe`，按向导选择安装目录（默认装到当前用户目录，不需要管理员），可创建桌面与开始菜单快捷方式。

> 当前安装包**未做代码签名**：首次运行时 Windows SmartScreen 会提示「未知发布者」，需要点「更多信息 → 仍要运行」。这是没有签名证书时的预期行为，不是安装包损坏。

## 数据位置

安装目录只放程序文件，应用不会往里写东西。会话、配置、记忆、技能、审计等全部写在用户数据目录：

| 位置（Windows） | 内容 |
|---|---|
| `%APPDATA%\agentatlas\.web-config.json` | 供应商、模型等设置（密钥加密保存） |
| `%APPDATA%\agentatlas\.setting\` | 会话、检查点、记忆、技能、审计、备份 |
| `%APPDATA%\agentatlas\workspace\` | 默认工作区：文件浏览与终端的根目录 |
| `%APPDATA%\agentatlas\.env` | 可选；用法与仓库根目录的 `.env` 相同 |

备份或迁移时复制整个 `%APPDATA%\agentatlas` 目录即可。**卸载不会删除该目录**，需要彻底清理时请手动删除。

## 生成安装包

在仓库根目录执行（仅 Windows，需先 `npm install`）：

```bash
npm run pack:desktop   # 产出 dist/desktop/agentatlas-Setup-<版本>-x64.exe
```

脚本依次完成前端构建、桌面壳构建、服务端预编译（含一次真实启动自检）和 electron-builder 打包，最后读取 `app.asar` 清单做内容审计：一旦发现源码、测试、`.env`、`.web-config.json` 或 `.setting/` 进包就直接失败。安装包不签名、不发布，版本号唯一来源是 `package.json`。

验收会短暂弹出应用窗口，结束后自动关闭：

```bash
npm run smoke:desktop -- --packaged               # 验收 dist/desktop/win-unpacked
npm run smoke:desktop -- --exe "<已安装的 exe>"    # 验收已安装的程序
```

## 当前限制

- 未签名、没有自动更新：升级时直接运行新安装包。
- 只提供 Windows x64 安装包。
- Computer Use 依赖本机桌面，只能在 Windows 桌面版里使用。