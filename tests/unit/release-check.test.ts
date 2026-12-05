/**
 * ============================================================
 * release-check.test.ts — 生产镜像运行面与发布工程守门
 * ============================================================
 * 用临时“镜像根”验证 release-check 的正反路径，并静态检查 Dockerfile /
 * compose 的关键约束，防止以后重新把 devDependencies、测试或密钥打进运行层。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  FORBIDDEN_RUNTIME_PATHS,
  REQUIRED_RUNTIME_ASSETS,
  collectProductionReleaseChecks,
  failedReleaseChecks,
} from "../../src/server/release-check.js";
import { parseReleaseVersion } from "../../src/versioning.js";

const PRODUCTION_ENV: NodeJS.ProcessEnv = {
  PRODUCTION: "1",
  NODE_ENV: "production",
  AUTH_TOKEN: "test-auth-token-with-enough-length",
  SESSION_SECRET: "test-session-secret-with-at-least-thirty-two-characters",
  DATA_KEY: randomBytes(32).toString("base64"),
  COOKIE_SECURE: "true",
};

/** 比较稳定版号；安全底线测试只接受不低于最低修复版本的依赖。 */
function assertVersionAtLeast(actual: string, minimum: string, packageName: string): void {
  const toParts = (value: string) => value.split("-", 1)[0].split(".").map((part) => Number(part));
  const [actualMajor, actualMinor, actualPatch] = toParts(actual);
  const [minMajor, minMinor, minPatch] = toParts(minimum);
  const actualScore = actualMajor * 1_000_000 + actualMinor * 1_000 + actualPatch;
  const minimumScore = minMajor * 1_000_000 + minMinor * 1_000 + minPatch;
  assert.ok(actualScore >= minimumScore, `${packageName} 必须 >= ${minimum}，当前 ${actual}`);
}

async function makeRuntimeFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "agent-release-check-"));
  await writeFile(join(root, "package.json"), JSON.stringify({
    version: "0.7.0-beta.1",
    dependencies: { tsx: "4.23.15", "playwright-core": "1.64.1" },
  }));
  for (const relative of REQUIRED_RUNTIME_ASSETS) {
    await mkdir(dirname(join(root, relative)), { recursive: true });
    if (relative === "src/server/public/build-info.json") continue;
    await writeFile(join(root, relative), "fixture", "utf8");
  }
  await writeFile(join(root, "src/server/public/build-info.json"), JSON.stringify({
    version: "0.7.0-beta.1",
    channel: "dev",
    releaseStage: "beta",
    commit: "12345678",
    builtAt: "2026-11-18T12:00:00.000Z",
    buildId: "dev.20261118T120000Z.12345678",
  }), "utf8");
  await mkdir(join(root, "node_modules", "tsx"), { recursive: true });
  await writeFile(join(root, "node_modules", "tsx", "package.json"), JSON.stringify({ name: "tsx", version: "4.23.15", main: "index.cjs" }));
  await writeFile(join(root, "node_modules", "tsx", "index.cjs"), "module.exports = {};\n", "utf8");
  await mkdir(join(root, "node_modules", "playwright-core"), { recursive: true });
  await writeFile(join(root, "node_modules", "playwright-core", "package.json"), JSON.stringify({ name: "playwright-core", version: "1.64.1", main: "index.js" }));
  await writeFile(join(root, "node_modules", "playwright-core", "index.js"), "module.exports = {};\n", "utf8");
  return root;
}

function envFor(root: string): NodeJS.ProcessEnv {
  return {
    ...PRODUCTION_ENV,
    WEB_CONFIG_FILE: join(root, "data", "web-config.json"),
    SESSIONS_FILE: join(root, "data", "sessions.ndjson"),
    CHECKPOINT_FILE: join(root, "data", "checkpoints.ndjson"),
    MEMORIES_FILE: join(root, "data", "memories.json"),
    AUDIT_FILE: join(root, "data", "audit.ndjson"),
  };
}

/**
 * 把 Dockerfile 里 shell 形式的 RUN 还原成 Docker 交给 /bin/sh 的脚本：续行按 Docker 规则去掉
 * 反斜杠换行后直接拼接。下面对「拉依赖回退」的结构守卫都基于它，避免正则被续行和缩进打散。
 */
function dockerfileRunScripts(dockerfile: string): string[] {
  const scripts: string[] = [];
  for (const chunk of dockerfile.split(/\r?\n(?=RUN )/).slice(1)) {
    const lines: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.endsWith("\\")) {
        lines.push(line.slice(0, -1));
        continue;
      }
      lines.push(line);
      break;
    }
    scripts.push(lines.join("").replace(/^RUN /, ""));
  }
  return scripts;
}

test("生产发布自检：完整运行面通过", async () => {
  const root = await makeRuntimeFixture();
  try {
    const checks = await collectProductionReleaseChecks({
      root,
      env: envFor(root),
      platform: "linux",
      processUid: 1000,
    });
    assert.deepEqual(failedReleaseChecks(checks), []);
    assert.ok(checks.some((check) => check.id === "runtime-surface" && check.ok));
    assert.ok(checks.some((check) => check.id === "non-root" && check.ok));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("生产发布自检：固定浏览器路径存在才通过", async () => {
  const root = await makeRuntimeFixture();
  try {
    const present = await collectProductionReleaseChecks({
      root,
      env: { ...envFor(root), BROWSER_USE_EXECUTABLE_PATH: process.execPath },
      platform: "linux",
      processUid: 1000,
    });
    assert.ok(present.some((check) => check.id === "browser-executable" && check.ok));
    const missing = await collectProductionReleaseChecks({
      root,
      env: { ...envFor(root), BROWSER_USE_EXECUTABLE_PATH: join(root, "missing-browser") },
      platform: "linux",
      processUid: 1000,
    });
    assert.ok(failedReleaseChecks(missing).some((check) => check.id === "browser-executable"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("生产发布自检：缺产物、开发文件、root 与弱环境均 fail-closed", async () => {
  const root = await makeRuntimeFixture();
  try {
    await rm(join(root, REQUIRED_RUNTIME_ASSETS[3]), { force: true });
    await mkdir(join(root, "node_modules", "typescript"), { recursive: true });
    const checks = await collectProductionReleaseChecks({
      root,
      env: { ...envFor(root), PRODUCTION: "0", SESSION_SECRET: "", COOKIE_SECURE: "false" },
      platform: "linux",
      processUid: 0,
    });
    const failed = new Set(failedReleaseChecks(checks).map((check) => check.id));
    assert.ok(failed.has("runtime-assets"));
    assert.ok(failed.has("runtime-surface"));
    assert.ok(failed.has("non-root"));
    assert.ok(failed.has("production-mode"));
    assert.ok(failed.has("session-secret"));
    assert.ok(failed.has("cookie-secure"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("发布工程：依赖分类与镜像边界不回退", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
    version: string;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.doesNotThrow(() => parseReleaseVersion(pkg.version));
  assert.ok(pkg.dependencies.tsx);
  assert.ok(!pkg.dependencies.electron);
  assert.ok(!pkg.dependencies.typescript);
  for (const name of ["chart.js", "dompurify", "highlight.js", "lucide", "marked"]) {
    assert.ok(pkg.devDependencies[name], `${name} 应只用于构建`);
  }
  // Vue 运行时只存在于 Vite 产物，且运行层会删除前端源码。
  // 若误放回 dependencies，npm ci --omit=dev 会把整套组件库及其传递依赖带进生产镜像。
  for (const name of ["antdv-next", "pinia", "vue"]) {
    assert.ok(pkg.devDependencies[name], `${name} 应只用于前端构建`);
    assert.ok(!pkg.dependencies[name], `${name} 不得进入生产运行依赖`);
  }

  const dockerfile = await readFile("Dockerfile", "utf8");
  assert.match(dockerfile, /COPY tsconfig\.json tsconfig\.client\.json tsconfig\.desktop\.json vite\.config\.ts \.\//);
  assert.match(dockerfile, /src\/server\/public\/styles\/base\/ui\.css/);
  assert.doesNotMatch(dockerfile, /src\/server\/public\/styles\/ui\.css/);
  assert.match(dockerfile, /AS builder/);
  assert.match(dockerfile, /AS production-deps/);
  // 依赖拉取统一经 run_npm（主源探活 + 失败回退 registry.npmjs.org）。只看 RUN 脚本，注释里提到 npm pack 不算。
  const runScripts = dockerfileRunScripts(dockerfile);
  assert.equal(runScripts.length, dockerfile.split(/\r?\n(?=RUN )/).length - 1, "每个 RUN 都应被还原成一段脚本");
  for (const script of runScripts) {
    assert.doesNotMatch(script, /(^|[\s;&|])npm (ci|install|pack)\b/m, "npm ci/pack 必须经 run_npm 调用，否则镜像源故障时没有回退");
  }
  assert.match(dockerfile, /run_npm ci[^\n]*--omit=dev --omit=optional --ignore-scripts/, "生产依赖必须排除 optional peer，防止 Vue/TypeScript 回流");
  assert.match(dockerfile, /run_npm pack[^\n]*@esbuild\/linux-x64@0\.28\.2/, "esbuild 平台二进制由 production-deps 自身 npm pack 拉取，避免 COPY from=builder 造成串行依赖");
  assert.doesNotMatch(dockerfile, /COPY --from=builder[^\n]*@esbuild\/linux-x64/, "禁止 COPY builder 的 esbuild 二进制，否则 production-deps 被 builder 串行拖住");
  // npm pack 不会自动创建 --pack-destination 目录：不先 mkdir 会 ENOENT 直接打挂 production-deps
  // （真实事故）。守卫同一 RUN 内 mkdir 必须先于 npm pack，且解包后校验可执行位。
  const packIndex = dockerfile.indexOf("run_npm pack --pack-destination");
  const packDir = packIndex >= 0 ? /--pack-destination (\S+)/.exec(dockerfile.slice(packIndex))?.[1] : undefined;
  assert.ok(packDir, "npm pack 必须显式指定 --pack-destination，避免 tarball 落到 /app 污染层");
  const packRun = dockerfile.slice(dockerfile.lastIndexOf("\nRUN ", packIndex), packIndex);
  assert.ok(
    packRun.split("\n").some((line) => line.includes("mkdir -p") && line.includes(packDir!)),
    `npm pack 不会自动创建目标目录，必须在同一 RUN 内先 mkdir -p ${packDir}（ENOENT 真实事故）`,
  );
  assert.match(dockerfile, /test -x \.\/node_modules\/@esbuild\/linux-x64\/bin\/esbuild/, "解包后必须校验 esbuild 可执行位，避免拖到容器启动才暴露");

  // 拉依赖「国内镜像优先，失败回退官方源」的结构守卫。
  const npmLayers = runScripts.filter((script) => /run_npm (ci|pack)\b/.test(script));
  assert.equal(npmLayers.length, 2, "builder 与 production-deps 各有一层用 run_npm 拉依赖");
  for (const [index, script] of npmLayers.entries()) {
    const label = `第 ${index + 1} 个 npm 依赖层`;
    const defineAt = script.indexOf("run_npm() {");
    assert.ok(defineAt >= 0 && defineAt < script.indexOf("run_npm ci"), `${label}：run_npm 必须在同一 RUN 内先定义后调用（shell 函数不跨层）`);
    assert.match(script, /for npm_registry in "\$\{NPM_REGISTRY\}" https:\/\/registry\.npmjs\.org; do/, `${label}：源顺序必须是 国内主源 → registry.npmjs.org`);
    assert.match(script, /npm ping --registry="\$\{npm_registry\}" --fetch-retries=0 --fetch-timeout=15000/, `${label}：每个源执行前必须先单次短超时探活`);
    assert.match(script, /npm_retry_opts="--fetch-retries=0 --fetch-timeout=20000"/, `${label}：探活不通必须关闭逐包重试，否则镜像站不可达时 npm 按 tarball 逐一重试才放弃`);
    assert.match(script, /npm "\$@" --registry="\$\{npm_registry\}" --replace-registry-host=always \$\{npm_retry_opts\}/, `${label}：执行必须带 replace-registry-host=always，lockfile 混入的 npmmirror 固定地址才会跟着当前源走`);
  }
  // replace-registry-host=always 会把 lockfile 每个 resolved 的主机都改写成当前源，因此 resolved 只能是
  // registry tarball 地址；一旦出现 git / 第三方直链，回退会把它改坏。
  const lock = JSON.parse(await readFile("package-lock.json", "utf8")) as { packages: Record<string, { resolved?: string }> };
  const foreignResolved = Object.values(lock.packages)
    .flatMap((entry) => (entry.resolved ? [entry.resolved] : []))
    .filter((resolved) => !/^https:\/\/registry\.(npmjs\.org|npmmirror\.com)\//.test(resolved));
  assert.deepEqual(foreignResolved, [], "package-lock.json 的 resolved 只能指向 registry.npmjs.org / registry.npmmirror.com");

  // apt 是 sed 原地改写官方源：改之前必须备份，镜像源失败后恢复官方源重试。
  const aptLayers = runScripts.filter((script) => script.includes("apt-get install"));
  assert.equal(aptLayers.length, 2, "browser 与 runtime 各有一层 apt 安装");
  for (const [index, script] of aptLayers.entries()) {
    const label = `第 ${index + 1} 个 apt 安装层`;
    const backupAt = script.indexOf('cp -a /etc/apt/sources.list.d/debian.sources "${apt_backup}/debian.sources"');
    assert.ok(backupAt >= 0 && backupAt < script.indexOf("sed -i "), `${label}：必须先备份官方源再 sed 改写，否则镜像站故障时无路可退`);
    assert.match(
      script,
      /if ! install_apt [^;]*; then\s+echo "\[apt\] 镜像源 \$\{mirror\} 安装失败，恢复 Debian 官方源重试" >&2;\s+if \[ -f "\$\{apt_backup\}\/debian\.sources" \]; then cp -a "\$\{apt_backup\}\/debian\.sources" \/etc\/apt\/sources\.list\.d\/debian\.sources; fi;\s+if \[ -f "\$\{apt_backup\}\/sources\.list" \]; then cp -a "\$\{apt_backup\}\/sources\.list" \/etc\/apt\/sources\.list; fi;\s+install_apt /,
      `${label}：镜像源安装失败后必须恢复官方源再重试`,
    );
  }

  // Chrome 的 SHA256 校验必须是下载循环内的成功条件，镜像站给出损坏 zip 时才会换官方地址重试。
  const chromeLayer = runScripts.find((script) => script.includes("chrome-linux64.zip"));
  assert.ok(chromeLayer, "browser 阶段必须有 Chrome 下载层");
  assert.match(
    chromeLayer,
    /if curl [^;]*-o chrome-linux64\.zip\s+&& echo "\$\{CHROME_LINUX_SHA256\} {2}\/tmp\/browser\/chrome-linux64\.zip" \| sha256sum -c -; then\s+download_ok=1; break 2;\s+fi;/,
    "SHA256 校验必须并入下载循环：下载「成功」但在循环外校验失败，会错过官方地址兜底",
  );
  assert.match(dockerfile, /AS runtime-base/);
  assert.match(dockerfile, /AS runtime/);
  assert.match(dockerfile, /AS minimal/);
  assert.match(dockerfile, /chrome-linux64\.zip/, "内置浏览器必须是完整 Chromium（chrome-for-testing chrome-linux64），非 headless-shell");
  assert.match(dockerfile, /CHROME_LINUX_SHA256=[0-9a-f]{64}/);
  assert.match(dockerfile, /BROWSER_USE_EXECUTABLE_PATH=\/opt\/chrome-linux64\/chrome/);
  assert.match(dockerfile, /BROWSER_USE_CONTAINER=1/);
  assert.match(dockerfile, /BEIKE_INSTALL_DIR=\/data\/tools\/beike/);
  assert.match(dockerfile, /BEIKE_USER_HOME=\/data\/beike-home/);
  const runtime = dockerfile.slice(dockerfile.indexOf("AS runtime"));
  assert.doesNotMatch(runtime, /COPY[^\n]*(tests|docs|desktop|src\/client)/);
  assert.match(runtime, /USER node/);
  assert.match(runtime, /CHECKPOINT_FILE=\/data\/checkpoints\.ndjson/);
  assert.match(runtime, /MEMORIES_FILE=\/data\/memories\.json/);
  assert.match(runtime, /MEMORY_STORE_DIR=\/data\/memory-store/);
  // 允许两种运行面策略：精确清单复制，或整体复制 src/scripts 后在运行层删除 client。
  const copiesWholeSource = /COPY[^\n]*\/app\/src \.\/src/.test(runtime);
  const copiesWholeScripts = /COPY[^\n]*\/app\/scripts \.\/scripts/.test(runtime);
  if (copiesWholeSource) {
    assert.match(runtime, /rm -rf src\/client/, "整体复制策略必须移除前端源码");
    assert.ok(copiesWholeScripts, "整体复制 src 时必须同时复制 scripts");
  } else {
    assert.match(runtime, /scripts\/data-cli\.ts/);
    for (const entry of await readdir("src", { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "client") continue;
      assert.match(
        runtime,
        new RegExp(`COPY[^\\n]*\\/app\\/src\\/${entry.name} \\.\\/src\\/${entry.name}`),
        `Docker runtime 未复制 src/${entry.name}`,
      );
    }
  }

  const productionCompose = await readFile("docker-compose.production.yml", "utf8");
  assert.match(productionCompose, /\$\{AGENT_IMAGE:\?/);
  assert.match(productionCompose, /COOKIE_SECURE: "true"/);
  assert.match(productionCompose, /read_only: true/);
  assert.match(productionCompose, /cap_drop:/);
  assert.match(productionCompose, /no-new-privileges:true/);
  assert.match(productionCompose, /shm_size: 256mb/);
  assert.match(productionCompose, /pids_limit: 512/);

  const dockerignore = await readFile(".dockerignore", "utf8");
  for (const pattern of [".env", ".web-config.json*", ".setting", ".agents", "data", "*.log"]) {
    assert.ok(dockerignore.includes(pattern), `.dockerignore 缺少 ${pattern}`);
  }
  assert.equal(new Set(REQUIRED_RUNTIME_ASSETS).size, REQUIRED_RUNTIME_ASSETS.length);
  assert.ok(FORBIDDEN_RUNTIME_PATHS.includes("node_modules/electron"));
  assert.ok(FORBIDDEN_RUNTIME_PATHS.includes(".agents"));
});

test("发布工程：Dockerfile 的 RUN 脚本通过 sh 语法检查", async (t) => {
  const scripts = dockerfileRunScripts(await readFile("Dockerfile", "utf8"));
  assert.ok(scripts.length >= 5, "Dockerfile 应有 builder / production-deps / browser / runtime 等 RUN 层");
  // 只解析不执行：函数定义、分组回退这类写法少个分号要到 docker build 才暴露，这里提前拦。
  // 没有 sh 的环境（Windows 上从 PowerShell 直跑 npm test）如实跳过，不假装通过。
  const check = spawnSync(process.platform === "win32" ? "sh" : "/bin/sh", ["-n"], {
    input: scripts.join("\n"),
    encoding: "utf8",
    windowsHide: true,
  });
  if ((check.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    t.skip("当前环境找不到 sh，跳过 Dockerfile RUN 语法检查");
    return;
  }
  assert.equal(check.status, 0, `Dockerfile 的 RUN 脚本存在 shell 语法错误：\n${check.stderr}`);
});
test("依赖安全：glob / minimatch / cross-spawn 不得回退到已知漏洞版本", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
    overrides?: Record<string, string>;
  };
  assert.ok(pkg.overrides?.glob, "必须用 overrides 固定 glob 修复版本");
  assert.ok(pkg.overrides?.minimatch, "必须用 overrides 固定 minimatch 修复版本");
  assert.ok(pkg.overrides?.["cross-spawn"], "必须用 overrides 固定 cross-spawn 修复版本");

  const lock = JSON.parse(await readFile("package-lock.json", "utf8")) as {
    packages: Record<string, { version?: string }>;
  };
  const globVersion = lock.packages["node_modules/glob"]?.version;
  const minimatchVersion = lock.packages["node_modules/minimatch"]?.version;
  const crossSpawnVersion = lock.packages["node_modules/cross-spawn"]?.version;
  assert.ok(globVersion, "锁文件必须包含 glob");
  assert.ok(minimatchVersion, "锁文件必须包含 minimatch");
  assert.ok(crossSpawnVersion, "锁文件必须包含 cross-spawn");
  assert.equal(globVersion, pkg.overrides.glob);
  assert.equal(minimatchVersion, pkg.overrides.minimatch);
  assert.equal(crossSpawnVersion, pkg.overrides["cross-spawn"]);
  // GHSA-3g3m-2fjr-6pw4：glob 14.0.2 起修复；GHSA-g3hv-75wg-m249：minimatch 11.0.1 起修复。
  assertVersionAtLeast(globVersion, "14.0.2", "glob");
  assertVersionAtLeast(minimatchVersion, "11.0.1", "minimatch");
  // GHSA-ghv9-86vm-4v8m / CVE-2026-137199：cross-spawn 7.1.0 起修复。
  assertVersionAtLeast(crossSpawnVersion, "7.1.0", "cross-spawn");
});

test("main 合并 CI 验收入口与镜像 smoke 路径保持一致", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as { scripts?: Record<string, string> };
  assert.equal(pkg.scripts?.["ci:verify"], "tsx scripts/ci-verify.ts");
  const workflow = await readFile(".github/workflows/ci.yml", "utf8");
  assert.match(workflow, /name: Vue component tests/);
  assert.match(workflow, /npm run test:vue/);
  const smoke = await readFile("scripts/docker-smoke.ts", "utf8");
  assert.match(smoke, /styles\/base\/ui\.css/);
  assert.doesNotMatch(smoke, /styles\/ui\.css/);
  assert.match(smoke, /pluginsBody\.container/);
  assert.match(smoke, /Docker 容器必须禁用 Computer Use/);
  const agents = await readFile("AGENTS.md", "utf8");
  assert.match(agents, /git fetch origin main && npm run ci:verify/);
  assert.match(agents, /Docker daemon 不可用[\s\S]*禁止合并 main/);
  const listed = spawnSync(process.execPath, ["--import", "tsx", "scripts/ci-verify.ts", "--list"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /image:smoke/);
  assert.match(listed.stdout, /test:vue/);
  assert.match(listed.stdout, /version:main-guard/);
});

test("依赖审查覆盖 main/dev PR，且不重复挂在高成本 CI 上", async () => {
  const [ciWorkflow, dependencyWorkflow] = await Promise.all([
    readFile(".github/workflows/ci.yml", "utf8"),
    readFile(".github/workflows/dependency-review.yml", "utf8"),
  ]);
  assert.match(dependencyWorkflow, /pull_request:\s*\r?\n\s*branches:\s*\[main, dev\]/);
  assert.match(dependencyWorkflow, /actions\/dependency-review-action@[0-9a-f]{40}/);
  assert.match(dependencyWorkflow, /fail-on-severity:\s*high/);
  assert.match(dependencyWorkflow, /fail-on-scopes:\s*runtime, development/);
  assert.doesNotMatch(ciWorkflow, /^\s{2}dependency-review:/m, "dependency-review 不应重复挂在高成本 CI 工作流");
});

test("CI 外部 Action 全部固定到完整 commit SHA", async () => {
  const [ciWorkflow, dependencyWorkflow] = await Promise.all([
    readFile(".github/workflows/ci.yml", "utf8"),
    readFile(".github/workflows/dependency-review.yml", "utf8"),
  ]);
  const workflow = `${ciWorkflow}\n${dependencyWorkflow}`;
  const refs = [...workflow.matchAll(/uses:\s*([^\s#]+)(?:\s*#\s*(\S+))?/g)].map((match) => ({
    ref: match[1] ?? "",
    version: match[2] ?? "",
  }));
  assert.ok(refs.length >= 10, `CI Action 数量异常：${refs.length}`);
  for (const item of refs) {
    assert.match(item.ref, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/, item.ref);
    assert.match(item.version, /^v\d+\.\d+\.\d+$/, `${item.ref} 缺少可读版本注释`);
  }
  assert.ok(refs.some((item) => item.ref === "aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25"));
  assert.doesNotMatch(workflow, /aquasecurity\/trivy-action@0\.28\.0/);
  assert.match(ciWorkflow, /fetch-depth: 0/);
  assert.match(ciWorkflow, /name: Main merge version advance/);
  assert.match(ciWorkflow, /VERSION_BASE_REF:.*github\.event\.pull_request\.base\.sha/);
  assert.match(ciWorkflow, /npm run version:main-guard/);
});