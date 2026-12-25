/**
 * state-paths.test.ts — 状态根重定向与 ".setting" 路径守门
 * ============================================================
 * 安装包的代码目录只读，桌面端靠 AGENTATLAS_STATE_DIR 把全部可写状态迁到
 * 用户数据目录。这里锁定两件事：重定向后布局整体迁移；运行时代码不再手写
 * ".setting" 路径（漏改的文件在安装包里会写进 app.asar 而失败）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function withStateDir<T>(value: string | undefined, run: () => T): T {
  const previous = process.env.AGENTATLAS_STATE_DIR;
  if (value === undefined) delete process.env.AGENTATLAS_STATE_DIR;
  else process.env.AGENTATLAS_STATE_DIR = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.AGENTATLAS_STATE_DIR;
    else process.env.AGENTATLAS_STATE_DIR = previous;
  }
}

async function listSourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await listSourceFiles(rel)));
    else if (entry.name.endsWith(".ts")) out.push(rel);
  }
  return out;
}

test("未设置 AGENTATLAS_STATE_DIR 时状态与工作区都在代码根，与开发态布局一致", async () => {
  const paths = await import("../../src/state-paths.js");
  withStateDir(undefined, () => {
    assert.equal(paths.stateRoot(), paths.CODE_ROOT);
    assert.equal(paths.stateFile(".web-config.json"), join(paths.CODE_ROOT, ".web-config.json"));
    assert.equal(paths.settingFile("sessions.ndjson"), join(paths.CODE_ROOT, ".setting", "sessions.ndjson"));
    assert.equal(paths.workspaceRoot(), paths.CODE_ROOT);
  });
});

test("设置 AGENTATLAS_STATE_DIR 后状态文件与默认工作区整体迁移", async () => {
  const paths = await import("../../src/state-paths.js");
  const relocated = join(ROOT, "relocated-state");
  withStateDir(`  ${relocated}  `, () => {
    assert.equal(paths.stateRoot(), relocated);
    assert.equal(paths.stateFile(".web-config.json"), join(relocated, ".web-config.json"));
    assert.equal(paths.settingFile("audit.ndjson"), join(relocated, ".setting", "audit.ndjson"));
    assert.equal(paths.workspaceRoot(), join(relocated, "workspace"));
  });
  assert.equal(paths.settingFileUnder(join(ROOT, "deploy"), "sessions.ndjson"), join(ROOT, "deploy", ".setting", "sessions.ndjson"));
});

test("运行时代码不得手写 .setting 路径，状态文件必须经过 state-paths", async () => {
  const allowed = new Set([
    "src/state-paths.ts", // 唯一可以拼 .setting 字面量的位置
    "src/server/files.ts", // 只把 .setting 当目录名过滤，不拼路径
  ]);
  const offenders: string[] = [];
  for (const rel of await listSourceFiles("src")) {
    if (rel.startsWith("src/client/") || rel.startsWith("src/server/public/")) continue;
    if (allowed.has(rel)) continue;
    const text = await readFile(join(ROOT, rel), "utf8");
    if (/["']\.setting["']/.test(text)) offenders.push(rel);
  }
  assert.deepEqual(offenders, [], `这些文件手写了 .setting 路径：${offenders.join(", ")}`);
});