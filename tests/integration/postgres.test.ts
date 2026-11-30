/**
 * postgres.test.ts — 多用户 PostgreSQL RLS 集成测试（需要真实数据库）
 * ============================================================
 * 运行：
 *   TEST_DATABASE_URL=postgres://app_user:...@host/db \
 *   TEST_DATABASE_ADMIN_URL=postgres://admin:...@host/db \
 *   npm run test:postgres
 *
 * 应用角色必须是普通角色（NOBYPASSRLS），否则本测试会明确失败——这正是生产要求。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const databaseUrl = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.TEST_DATABASE_ADMIN_URL;
const enabled = Boolean(databaseUrl && adminUrl);
const previous = {
  STATE_BACKEND: process.env.STATE_BACKEND,
  DATABASE_URL: process.env.DATABASE_URL,
  DATABASE_ADMIN_URL: process.env.DATABASE_ADMIN_URL,
};

test("PostgreSQL userId + RLS：跨 userId 查询不可见，事务变量不串用户", { skip: !enabled }, async () => {
  process.env.STATE_BACKEND = "postgres";
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATABASE_ADMIN_URL = adminUrl;
  const { closePostgres, initializePostgres, querySystem, withUserTransaction } = await import("../../src/server/persistence/postgres.js");
  const { createUserWithToken } = await import("../../src/server/persistence/accounts.js");
  const created: string[] = [];
  try {
    await initializePostgres();
    const a = await createUserWithToken({ displayName: `rls-a-${randomUUID()}` });
    const b = await createUserWithToken({ displayName: `rls-b-${randomUUID()}` });
    created.push(a.userId, b.userId);
    await withUserTransaction(a.userId, (client) => client.query(
      "INSERT INTO session_journal_events(user_id, event) VALUES ($1, $2)",
      [a.userId, { ev: "session", userId: a.userId, id: "rls-only-a" }],
    ));
    const visibleA = await withUserTransaction(a.userId, (client) => client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM session_journal_events",
    ));
    const visibleB = await withUserTransaction(b.userId, (client) => client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM session_journal_events",
    ));
    assert.equal(visibleA.rows[0]?.count, "1");
    assert.equal(visibleB.rows[0]?.count, "0");
  } finally {
    if (created.length) {
      await querySystem("DELETE FROM users WHERE id = ANY($1::uuid[])", [created]).catch(() => {});
    }
    await closePostgres();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
test("PostgreSQL 用户管理：弱密码被拒绝，禁用状态可读", { skip: !enabled }, async () => {
  process.env.STATE_BACKEND = "postgres";
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATABASE_ADMIN_URL = adminUrl;
  const { closePostgres, initializePostgres, querySystem } = await import("../../src/server/persistence/postgres.js");
  const { createManagedUser, findUserByUsername, setUserStatus } = await import("../../src/server/persistence/accounts.js");
  const username = `weak-${randomUUID().slice(0, 8)}`;
  try {
    await initializePostgres();
    await assert.rejects(
      () => createManagedUser({ username, displayName: "弱密码用户", role: "member", password: "short" }),
      /密码至少/,
    );
    const created = await createManagedUser({ username, displayName: "禁用用户", role: "member", password: "valid-password-123" });
    assert.equal((await findUserByUsername(username))?.status, "active");
    await setUserStatus(created.userId, "disabled");
    assert.equal((await findUserByUsername(username))?.status, "disabled");
  } finally {
    await querySystem("DELETE FROM users WHERE username = $1", [username]).catch(() => {});
    await closePostgres();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("PostgreSQL 模型供应商按用户隔离且 API Key 加密落库", { skip: !enabled }, async () => {
  process.env.STATE_BACKEND = "postgres";
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATABASE_ADMIN_URL = adminUrl;
  const previousDataKey = process.env.DATA_KEY;
  process.env.DATA_KEY = Buffer.alloc(32, 7).toString("base64");
  const { closePostgres, initializePostgres, querySystem } = await import("../../src/server/persistence/postgres.js");
  const { createUserWithToken } = await import("../../src/server/persistence/accounts.js");
  const { runWithUserContext } = await import("../../src/server/middleware/user-context.js");
  const { addProvider, ensureModelSettingsLoaded, listProviders } = await import("../../src/server/settings.js");
  const created: string[] = [];
  const keyA = `sk-user-a-${randomUUID()}`;
  const keyB = `sk-user-b-${randomUUID()}`;
  try {
    await initializePostgres();
    const a = await createUserWithToken({ displayName: `model-a-${randomUUID()}`, role: "member" });
    const b = await createUserWithToken({ displayName: `model-b-${randomUUID()}`, role: "member" });
    created.push(a.userId, b.userId);

    await runWithUserContext({ userId: a.userId, deviceId: "test-a", role: "member" }, async () => {
      await ensureModelSettingsLoaded(a.userId, "member");
      await addProvider({
        name: "A 的供应商",
        baseURL: "https://a.example.test/v1",
        apiKey: keyA,
        models: [{ name: "a-model" }],
      });
    });
    await runWithUserContext({ userId: b.userId, deviceId: "test-b", role: "member" }, async () => {
      await ensureModelSettingsLoaded(b.userId, "member");
      await addProvider({
        name: "B 的供应商",
        baseURL: "https://b.example.test/v1",
        apiKey: keyB,
        models: [{ name: "b-model" }],
      });
    });

    const visibleA = await runWithUserContext(
      { userId: a.userId, deviceId: "test-a", role: "member" },
      () => listProviders(a.userId),
    );
    const visibleB = await runWithUserContext(
      { userId: b.userId, deviceId: "test-b", role: "member" },
      () => listProviders(b.userId),
    );
    assert.deepEqual(visibleA.map((provider) => provider.name), ["A 的供应商"]);
    assert.deepEqual(visibleB.map((provider) => provider.name), ["B 的供应商"]);
    assert.equal(visibleA.some((provider) => provider.name === "B 的供应商"), false);
    assert.equal(visibleB.some((provider) => provider.name === "A 的供应商"), false);

    const stored = await querySystem<{ settings: unknown }>(
      "SELECT settings FROM user_settings WHERE user_id = $1",
      [a.userId],
    );
    const raw = JSON.stringify(stored.rows[0]?.settings ?? {});
    assert.equal(raw.includes(keyA), false, "用户 API Key 不能以明文写进 user_settings");
    assert.match(raw, /__agentSecret/, "落库的 API Key 必须是 AES-GCM 密文对象");
  } finally {
    if (created.length) {
      await querySystem("DELETE FROM users WHERE id = ANY($1::uuid[])", [created]).catch(() => {});
    }
    await closePostgres();
    if (previousDataKey === undefined) delete process.env.DATA_KEY;
    else process.env.DATA_KEY = previousDataKey;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("PostgreSQL 子代理配置按用户隔离", { skip: !enabled }, async () => {
  process.env.STATE_BACKEND = "postgres";
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATABASE_ADMIN_URL = adminUrl;
  const { closePostgres, initializePostgres, querySystem } = await import("../../src/server/persistence/postgres.js");
  const { createUserWithToken } = await import("../../src/server/persistence/accounts.js");
  const { runWithUserContext } = await import("../../src/server/middleware/user-context.js");
  const { createSubagent, ensureSubagentSettingsLoaded, getSubagentSettings } = await import("../../src/server/subagent-settings.js");
  const created: string[] = [];
  try {
    await initializePostgres();
    const a = await createUserWithToken({ displayName: `subagent-a-${randomUUID()}`, role: "member" });
    const b = await createUserWithToken({ displayName: `subagent-b-${randomUUID()}`, role: "member" });
    created.push(a.userId, b.userId);

    await runWithUserContext({ userId: a.userId, deviceId: "test-a", role: "member" }, async () => {
      await ensureSubagentSettingsLoaded(a.userId, "member");
      await createSubagent({
        name: "A 的专用子代理",
        description: "只属于用户 A",
        enabled: true,
        model: { mode: "inherit" },
        routing: { keywords: ["A专用"], suitableFor: [], notSuitableFor: [] },
      });
    });
    await runWithUserContext({ userId: b.userId, deviceId: "test-b", role: "member" }, async () => {
      await ensureSubagentSettingsLoaded(b.userId, "member");
      await createSubagent({
        name: "B 的专用子代理",
        description: "只属于用户 B",
        enabled: true,
        model: { mode: "inherit" },
        routing: { keywords: ["B专用"], suitableFor: [], notSuitableFor: [] },
      });
    });

    const visibleA = await runWithUserContext(
      { userId: a.userId, deviceId: "test-a", role: "member" },
      () => getSubagentSettings(a.userId).agents.map((agent) => agent.name),
    );
    const visibleB = await runWithUserContext(
      { userId: b.userId, deviceId: "test-b", role: "member" },
      () => getSubagentSettings(b.userId).agents.map((agent) => agent.name),
    );
    assert.ok(visibleA.includes("A 的专用子代理"));
    assert.equal(visibleA.includes("B 的专用子代理"), false);
    assert.ok(visibleB.includes("B 的专用子代理"));
    assert.equal(visibleB.includes("A 的专用子代理"), false);

    const stored = await querySystem<{ subagents: unknown }>(
      "SELECT settings->'subagents' AS subagents FROM user_settings WHERE user_id = $1",
      [a.userId],
    );
    assert.ok(Array.isArray(stored.rows[0]?.subagents));
  } finally {
    if (created.length) {
      await querySystem("DELETE FROM users WHERE id = ANY($1::uuid[])", [created]).catch(() => {});
    }
    await closePostgres();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
