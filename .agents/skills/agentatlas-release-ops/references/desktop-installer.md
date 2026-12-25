# 桌面安装包（Windows NSIS）

> `$agentatlas-release-ops` 的按需深入层：生成或验收桌面安装包时再读。
> 面向用户与运维的说明见 `docs/desktop.md`。

## 命令

```bash
npm run pack:desktop                    # 构建 + electron-builder + app.asar 内容审计
npm run smoke:desktop -- --packaged     # 免安装目录的真实启动验收
npm run smoke:desktop -- --exe "<已安装的 exe>"
```

两条命令都只能在 Windows 上执行。GitHub CI 运行在 Linux 上，既不产出也不验收安装包，
所以改动以下范围后必须在本机补跑：`desktop/**`、`scripts/build-runtime.ts`、
`scripts/pack-desktop.ts`、`electron-builder.config.ts`、`tsconfig.runtime.json`、
`src/state-paths.ts`、`src/versioning.ts`。

## 红线

- 版本唯一来源是 `package.json`：安装包文件名、exe 版本资源与 `/api/version` 必须一致，
  `pack:desktop` 在打包前复用 `collectVersioningIssues` 做校验。
- 安装包只携带编译产物（`desktop/build/**`、`runtime/**`、生产依赖）。源码、测试、
  `.env`、`.web-config.json`、`.setting/` 不得进包，由 `pack:desktop` 读取 `app.asar`
  清单审计，静态契约由 `tests/unit/desktop-package.test.ts` 守门。
- 运行状态必须落在用户数据目录（`AGENTATLAS_STATE_DIR` → userData），不得写入
  `app.asar` 或安装目录。
- 不签名、不推送、不打 tag：`pack:desktop` 固定 `--publish never`。

## 交付证据

- 安装包文件名、大小、SHA-256（`pack:desktop` 输出）与对应的 commit。
- `smoke:desktop -- --packaged` 的结果，必要时附已安装 exe 的验收结果。
- 需要演练安装/卸载时：安装包以 `/S` 静默安装，`Uninstall agentatlas.exe /S` 静默卸载，
  确认安装目录、注册表项与快捷方式都已清理。