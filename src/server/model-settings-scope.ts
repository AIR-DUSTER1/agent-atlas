/**
 * model-settings-scope.ts — 模型供应商的用户作用域缓存与持久化
 * ============================================================
 * 职责：在 PostgreSQL 模式下按 userId 懒加载模型配置，避免把用户 Key
 * 写进进程级 config；文件后端仍由 settings.ts 维护单一实例配置。
 * 设计立场：
 *  - 同一用户并发请求只触发一次 DB 读取；
 *  - apiKey 落库前统一走 AES-256-GCM 密封；
 *  - 读取失败直接向上抛，绝不回退到管理员/其他用户状态。
 */
import { sealSensitiveConfig, unsealSensitiveConfig } from "./security/config-crypto.js";
import { isPostgresBackend, withUserTransaction } from "./persistence/postgres.js";

export type ScopedUserRole = "admin" | "member";

export interface ScopedModelSettings<TProvider> {
  providers: TProvider[];
  activeId: string | null;
}

interface ScopeStoreOptions<TProvider> {
  currentUserId(userId?: string): string;
  currentRole(): ScopedUserRole;
  initial(role: ScopedUserRole): ScopedModelSettings<TProvider>;
  normalize(raw: unknown): ScopedModelSettings<TProvider>;
}

export class ModelSettingsScopeStore<TProvider> {
  private readonly states = new Map<string, ScopedModelSettings<TProvider>>();
  private readonly loads = new Map<string, Promise<void>>();

  constructor(private readonly options: ScopeStoreOptions<TProvider>) {}

  userId(userId?: string): string {
    return this.options.currentUserId(userId);
  }

  state(userId?: string): ScopedModelSettings<TProvider> {
    const key = this.userId(userId);
    let state = this.states.get(key);
    if (!state) {
      state = { providers: [], activeId: null };
      this.states.set(key, state);
    }
    return state;
  }

  async ensure(userId?: string, role?: ScopedUserRole): Promise<void> {
    if (!isPostgresBackend()) return;
    const key = this.userId(userId);
    if (this.states.has(key)) return;
    const pending = this.loads.get(key);
    if (pending) return pending;

    const load = (async () => {
      const row = await withUserTransaction(key, (client) => client.query<{ model_config: unknown }>(
        "SELECT settings->'modelConfig' AS model_config FROM user_settings WHERE user_id = $1",
        [key],
      ));
      const stored = row.rows[0]?.model_config;
      let state: ScopedModelSettings<TProvider>;
      if (stored !== undefined && stored !== null) {
        state = this.options.normalize(unsealSensitiveConfig(stored));
      } else {
        state = this.options.initial(role ?? this.options.currentRole());
        await this.write(key, state);
      }
      this.states.set(key, state);
    })().finally(() => {
      this.loads.delete(key);
    });
    this.loads.set(key, load);
    await load;
  }

  /** 写当前用户模型配置；保留 user_settings 中 activeProjectId 等其它键。 */
  async persist(userId?: string): Promise<void> {
    if (!isPostgresBackend()) return;
    await this.ensure(userId);
    await this.write(this.userId(userId), this.state(userId));
  }

  private async write(userId: string, state: ScopedModelSettings<TProvider>): Promise<void> {
    const sealed = sealSensitiveConfig({ version: 2, providers: state.providers, activeId: state.activeId });
    await withUserTransaction(userId, async (client) => {
      await client.query(
        `INSERT INTO user_settings(user_id, settings, updated_at)
         VALUES ($1, jsonb_build_object('modelConfig', $2::jsonb), now())
         ON CONFLICT (user_id) DO UPDATE SET
           settings = jsonb_set(user_settings.settings, '{modelConfig}', $2::jsonb, true),
           updated_at = now()`,
        [userId, JSON.stringify(sealed)],
      );
    });
  }
}
