/**
 * settings-access.ts — 设置导航的角色门禁
 * ============================================================
 * 职责：把「哪个分区对哪种认证形态可见」收敛为纯函数，供 Pinia getter 与单测共用。
 * 设计立场：unknown 阶段按最小权限处理，用户管理先隐藏；权限探测失败绝不放开。
 */

export type SettingsAccess = "unknown" | "file" | "postgres-admin" | "postgres-member";

/** 用户管理只对文件模式（本地密码锁）或 PostgreSQL 管理员开放。 */
export function canAccessSettingsView(
  view: string,
  access: SettingsAccess,
): boolean {
  if (view !== "users") return true;
  return access === "file" || access === "postgres-admin";
}
