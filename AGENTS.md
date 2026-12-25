# AGENTS.md — agentatlas 常驻工程宪法

> 本文件是 L0 常驻红线，只放所有任务都必须遵守、且违反后会造成安全、数据、架构或交付事故的规则。
> 任务操作步骤放在 `.agents/skills/agentatlas-*`；用户/运维契约放 `docs/`，开发设计、评测、计划和工程规范放 `.plans/development-docs/`。
> 开发规范索引见 `.plans/development-docs/engineering-standards.md`；与本文件冲突时，以本文件为准。

## 1. 项目定位与产品边界

agentatlas 是 LangGraph.js（TypeScript）实现的本地优先 Agent 工作台，包含 Web、CLI、Electron 和单实例自托管部署。

- 未交付能力不得在 README「当前能力」中冒充已完成。
- 通用、房产、求职 Agent 必须保持 Profile、工具 allowlist、审批与记忆 scope 隔离。
- `STATE_BACKEND=file` 仍是默认单实例边界；`STATE_BACKEND=postgres` 提供 userId + RLS 多用户数据面，但 SSE、限流与浏览器会话仍按单实例设计，不得暗示已支持集群高可用。

## 2. 规范分层与 Skill 路由

| 任务 | 使用 Skill | 权威文档 |
|---|---|---|
| LangGraph、Profile、工具、审批、路由、子代理、记忆 | `$agentatlas-agent-runtime` | `.plans/development-docs/agent-orchestration.md`、`docs/memory-slot.md` |
| HTTP、SSE、配置、持久化、认证、可观测性 | `$agentatlas-service-contract` | `.plans/development-docs/agent-orchestration.md`、`docs/security-and-tls.md` |
| Web UI、HTML、CSS、设置页、可访问性、浏览器构建 | `$agentatlas-frontend` | `.plans/development-docs/engineering-standards.md` |
| antdv-next 组件选型、表单重构、组件 API 查询、主题 token | `$antdv` | `.plans/development-docs/engineering-standards.md` §5.1 |
| 版本、Docker、桌面安装包、部署、备份恢复、生产发布 | `$agentatlas-release-ops` | `.plans/development-docs/versioning.md`、`docs/deployment.md` |

规则：

- 本文件始终生效；Skill 只补充任务流程，不得覆盖 L0 红线。
- 一个任务跨越多个领域时可以组合 Skill，但不得复制出第三套规则。
- 新增规则先分类：常驻红线、领域 Skill、用户/运维契约、开发计划或自动测试；禁止把长篇流程继续塞回本文件。
- Skill 本体采用渐进式披露：`SKILL.md` 只留路由、红线与流程骨架，深表放
  `.agents/skills/<name>/references/*.md` 并在 SKILL.md 显式引用（`npm run skills:check`
  校验引用存在、无孤儿文件与大小预算）。

## 3. 技术栈红线

| 约束 | 说明 |
|---|---|
| TypeScript | `strict` + `NodeNext` + `noEmit`；服务端 ESM import 必须带 `.js` 后缀 |
| 后端 | Hono（`@hono/node-server`）；带体路由必须经 `validation.ts` 的 `jsonBody(schema)` 声明请求 schema（官方 `zValidator` 包在 `readBody` 之后，保住体积上限），SSE 走 `streamSSE`；横切一律走 middleware，禁止在 handler 内手写横切 |
| 前端 | Vue 3 SFC + Pinia + antdv-next（限通用控件）；构建链 Vite；组件不得 import `src/server/**`；业务状态只能经 Pinia store，不得组件内私建副本 |
| antdv-next | 只在 `views/*.vue` 里 import（`.ts` 禁用），模板包 `<AntdvProvider>`；写代码前先 `npx antdv info <C> --ver 1.5.2`；主题只改 `ui/antdv-theme.ts`；体积必须留在懒加载 chunk。细则见工程规范 §5.1 与 `$antdv` Skill |
| 前端依赖 | 必须登记版本、许可证和体积；依赖清单由守门测试直接断言；Vite 直接打包 npm 依赖（图标白名单见 `src/client/ui/icons.ts`） |
| 服务端依赖 | 遵守运行时白名单（Hono / `@hono/node-server` / `@hono/zod-validator` / 现有登记）；新增依赖前先证明标准库/现有依赖不可行 |
| 执行方式 | TS 使用 `tsx` 直跑；新增脚本必须能被 `tsx` 直接执行 |
| 可选前端能力 | 图表、Markdown、高亮必须动态加载且有降级路径，不得进入首屏启动闭包 |
| 可访问性 | 图标按钮和表单必须有可访问名称；正文对比度 ≥ 4.5:1；流式区使用 live region |

> 迁移收尾中（见 `.plans/development-docs/framework-migration-plan.md`）：业务页面使用 Vue SFC；流式热路径与 UI 原语共用 `src/client/ui/dom.ts`；legacy `state` 导入已由 Pinia store facade 承接。新增路由必须落在 `src/server/routes/*.ts`，新增页面不得再手写业务 DOM。
> 领域层红线不变：`src/agent/**`、`src/memory/**`、`src/routing/**` 不得 import `hono` / `vue` / `antdv-next`。


详细依赖登记和体积见 `.plans/development-docs/engineering-standards.md`。

## 4. 架构与目录边界

```text
src/agent/**      LangGraph、Profile、审批、路由；禁止 import server/client
src/memory/**     记忆领域；禁止 import server/client
src/routing/**    路由决策领域；禁止 import server/client
src/server/**     HTTP/SSE/持久化/运维；routes 不得直接操作 fs
src/client/**     前端；只能通过 /api/* 与服务端通信
src/client/ui     共享交互原语、图标白名单与 Vue 基础组件
src/versioning.ts 产品版本、构建标识与发布一致性权威工具
desktop/**        Electron 主进程与 preload
docs/**           功能介绍、部署、运维、安全等用户/operator 文档
.plans/**         开发设计、规范、评测与计划；gitignore，永不提交
```

必须保持：

- `src/agent/workflow.ts` 只做稳定 re-export 门面；节点在 `workflow/nodes/`，图接线在 `workflow/graph.ts`。
- `src/client/index.html` 只保留根壳、CSP 与 build-info 注入点（`pages/` 片段机制已退役）。
- **前端页面按 `views/<page>/` 组织**：一个页面一个目录，页面专属的 SFC / 逻辑 / 挂载模块
  都在里面；`views/` 根目录不得有文件；`src/client/apps` 与 `src/client/pages` 均不得回流。
  跨页共享上移到 `core/` / `modules/` / `ui/` / `stores/`；叶子页面之间不得互相 import。
  细则见工程规范 §4.1，守门 `tests/unit/view-layout.test.ts`。
- `src/client/core/state.ts` 是前端唯一可变状态源；不能让多个模块各存状态副本。
- 通用消息渲染不得 import 房产/求职实现；业务专属卡通过增强注册表注入。
- 单文件只做一件事；超过约 500 行时先判断是否混合了多个职责。

## 5. 代码风格

1. 注释统一中文，解释为什么、契约和踩过的坑；模块头必须有职责 banner。
2. 文件名小写连字符；函数动词开头；类型 PascalCase；常量全大写。
3. 请求和工具参数必须校验，错误信息中文且说明缺什么、怎么改。
4. 网络调用必须带 `AbortSignal.timeout(ms)`；后台 fire-and-forget 必须自行捕获异常。
5. 截断、条数、超时、递归等限制定义成模块顶部有注释的 `UPPER_SNAKE` 常量。
6. 不写无意义注释、装饰性 emoji、注释掉的代码块或静默吞错。

## 6. 横切红线

### 6.1 配置与密钥

- 配置优先级：`.env < .web-config.json < 运行中内存`。
- 写入只能走 `config-store.ts` 的 `mergeConfig`；运行时修改后必须 `await persist()`。
- API Key 只回传掩码；编辑留空表示保持，空串表示清除。
- `.env`、`.web-config.json`、`.setting/`、`data/` 和任何真实密钥永不入库。

### 6.2 文件与网络安全

- 文件访问只走 `files.ts`：先 `resolve`，再 `assertAuthorized`，再处理二进制、超长截断和敏感路径。
- 外部 URL 必须经过统一 SSRF 防线；不得信任前端传来的路径、域名或协议。
- 日志不得记录 prompt、对话正文、Cookie、Authorization、Key 或未脱敏的用户资料。
- 用户内容不得直接拼进 `innerHTML`；使用 `textContent`、`h()` 或 DOMPurify 安全路径。

### 6.3 HTTP 与 SSE

- 新路由落在 `src/server/routes/*.ts`，在 `app.ts` 原生挂载并声明请求 schema（`jsonBody` = `zValidator` + 2MB 防线）；handler 经 `parsedJsonOf(req)` 读路由层已校验的请求体，回包仍走原生 res（经 `captured` 收束）。
- async 业务在路由中必须 `await`；`JSON.stringify(Promise)` 会静默得到 `{}`，不能把 Promise 当数据返回。
- 新 SSE 事件必须同步：`server/events.ts`、产出端、`client/stream/events.ts`、`client/modules/types-api.ts`。
- 每轮结束必须发送 `task_usage`，位置在最后一条 `usage` 后、`done` 前；`usage` 不可替代任务累计。
- 会 `interrupt()` 的新节点必须处理无头模式，否则无人应答的批处理会挂起。

### 6.4 Agent、工具与审批

- 每个工具必须属于明确的 Profile allowlist；不得恢复跨领域全局工具表。
- 执行命令、写文件、安装、发消息、浏览器写操作、电脑控制等改世界动作必须在 `agent/hitl.ts` 登记审批。
- 工具失败返回模型可读的中文文本或 `{ error }`，不要 throw 穿透图。
- 子代理工具集只能缩小，不能扩大主 Agent 的授权。
- 记忆按 Profile scope 隔离；子代理不直接写长期记忆；敏感内容默认拒绝。

### 6.5 思考型网关

- DeepSeek 等思考网关的 `reasoning_content` 回传只能在 `reasoning-passthrough.ts` 与 `llm.ts` 的 fetch 边界实现。
- 只对 `protocol === "openai"` 生效；其他层只登记历史 reasoning，不重复实现透明回传。

### 6.6 扩展机制

| 机制 | 是否执行代码 | 风险边界 |
|---|---|---|
| `.setting/skills/*.md` | 否 | 只影响提示词 |
| `.setting/commands.json` | 否 | 只填提示词模板 |
| MCP Server | 是 | 第三方代码，工具默认登记审批 |
| Hook | 规划中 | 落地时默认关闭、授权、超时、递归和审计 |

能做成文档或模板的扩展，不得升级成可执行代码。

### 6.7 版本与发布

- `package.json.version` 是唯一产品版本源；前端、健康探针、镜像和文档必须使用同一 build-info。
- 不得手工维护前端日期版本；API 版本与数据 schema 版本独立于产品版本。
- 未经用户明确授权，不 push、不创建/移动 tag、不推送镜像、不修改生产环境。
- 生产镜像固定 digest；禁止 `latest`；发布规则见 `.plans/development-docs/versioning.md`。

## 7. 交付协议

### 7.1 质量门

```bash
npm run skills:check
npm run version:check
npm run typecheck
npm run build:client
npm run build:desktop
npm test
npm run test:vue
```

> `npx antdv lint ./src` 已从质量门移除：该子命令在 `@antdv-next/cli@0.0.0-beta.1`
> 里是空壳（只打印 `Parsed args` 后退出 0），永远绿等于假覆盖；职能由
> `tests/unit/antdv-usage.test.ts`（node:test，已并入 `npm test`）接管。
>
> **`tests/unit/` 下每个 `*.test.ts` 都必须登记在 `npm test` 的文件清单里**：
> 未登记的文件既不跑也不报错，等于守门静默失效（本项目真发生过，见
> `tests/unit/test-inventory.test.ts` 的断言）。

前端、部署或发布相关改动按 Skill 指引补充 E2E、审计、数据检查与镜像 smoke。存在阻断项时必须如实报告，不能用静态检查冒充运行验证。

桌面安装包（`desktop/**`、`electron-builder.config.ts`、`scripts/build-runtime.ts`、`scripts/pack-desktop.ts`）CI 不覆盖：改动后必须在本机 Windows 执行 `npm run pack:desktop` 与 `npm run smoke:desktop -- --packaged`。

### 7.2 main 合并 CI 门禁

合并 `dev` 到 `main` 前，候选提交必须满足以下任一同等级证据：

1. GitHub CI 对**同一 commit SHA** 的 `quality`、`e2e`、`image` 全部绿色；
2. 本地在候选提交上完整执行 `git fetch origin main && npm run ci:verify` 并通过。

`ci:verify` 必须覆盖 CI 的版本、Skill、类型、构建、Node/Vue 测试、覆盖率、依赖审计、SBOM、E2E 与生产镜像 smoke。Docker daemon 不可用、CI pending、任一 job 失败或只跑了部分质量门，均禁止合并 main。依赖变更还必须在目标 PR 上确认 `dependency-review` 通过。

### 7.3 文档同步

- 用户可见能力或使用方式变化：更新 `README.md`。
- 模块职责、调用链、评测或踩坑变化：更新 `.plans/development-docs/agent-wiki.md`，不得写进 `docs/`。
- 用户可见功能或运维契约变化：更新对应 `docs/*.md`；开发设计、评测和工程规范只写 `.plans/development-docs/`。
- 开发计划、攻面分析、评测和交接：只写 `.plans/`，永不提交。
- 未完成能力不得写成已交付。

### 7.4 提交规范

整个提交信息只能一行：

```text
<type>: <中文主题概括>，<具体变更1>，<具体变更2>
```

- 类型后使用半角冒号加一个空格。
- 一个提交只表达一个主题；中文主题末尾不加句号。
- `refactor` 仅用于 5 个以上文件且改变架构/目录/技术方案；其余使用 `fix`。
- 禁止多行、正文式展开、空行分隔、序号列表和重复主题。
- 提交前清点 `git status` 与 `git diff`，不得包含密钥、临时文件、`.plans/`、构建产物或无关改动。

详细类型表和示例见 `.plans/development-docs/engineering-standards.md` §7。

## 8. 平台约束

- Windows PowerShell 5.1 的含中文脚本必须使用 UTF-8 BOM，或改为全英文。
- Windows 启动 `.cmd` 必须 `shell: true`；终止进程树使用 `taskkill /pid <pid> /T /F`。
- 后台服务测试每轮更换端口，结束后清理 node 孤儿和临时数据。
- 递归删除或移动前必须确认解析后的绝对路径位于目标工作区或明确临时目录。
- Web 端口 3000、桌面 3123，自动化使用 3456+，不得抢占用户日常进程。

## 9. 规范治理

新增或修改规范时：

1. 判断是否属于 L0、L1、L2 或 L3。
2. 能由测试稳定判断的，写测试，不只写文档。
3. 只在权威位置维护一次，其他地方链接引用。
4. 修改领域流程时同步对应 `agentatlas-*` Skill。
5. 修改 Skill 后运行 `npm run skills:check`，并确认描述能准确路由、不会吸引无关任务。
