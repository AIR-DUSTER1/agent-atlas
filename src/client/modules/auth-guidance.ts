/**
 * auth-guidance.ts — 把工具返回的登录态失败转成用户可执行的下一步
 * ============================================================
 * 模型常常只会把“未登录”写进思考过程，最终正文却漏掉动作。这里只在工具结果
 * 明确携带 `needsLogin` / `authRequired`（或相关性明确的登录错误）时生成固定文案，
 * 保证用户总能看到去哪个设置入口、登录什么、登录后如何继续。
 */

export interface LoginGuidancePayload {
  needsLogin?: unknown;
  authRequired?: unknown;
  loginUrl?: unknown;
  error?: unknown;
  summary?: unknown;
  output?: unknown;
  nextAction?: unknown;
}

const JOB_PLATFORM_LABELS: Record<string, string> = {
  boss: "BOSS直聘",
  zhilian: "智联招聘",
  job51: "前程无忧",
  liepin: "猎聘",
};

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function platformLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === "string") return JOB_PLATFORM_LABELS[item] || item;
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const raw = textOf(record.platform) || textOf(record.name) || textOf(record.label);
      return JOB_PLATFORM_LABELS[raw] || raw;
    }
    return "";
  }).filter((item): item is string => Boolean(item));
}

function parsePayload(content: string): LoginGuidancePayload | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === "object" ? parsed as LoginGuidancePayload : null;
  } catch {
    return null;
  }
}

/**
 * 生成登录指引；返回 null 表示这不是一个可确认的登录态失败，避免把普通错误误报为登录问题。
 */
export function loginGuidanceForTool(toolName: string, content: string): string | null {
  const payload = parsePayload(content);
  const needsLogin = payload?.needsLogin;
  const hasNeedsLogin = Array.isArray(needsLogin)
    ? needsLogin.length > 0
    : needsLogin === true;
  const rawText = [payload?.error, payload?.summary, payload?.output].map(textOf).join(" ");
  const hasAuthError = payload?.authRequired === true
    || /(?:未登录|需要登录|登录已失效|登录状态|认证失败|login required|unauthori[sz]ed)/i.test(rawText);
  if (!hasNeedsLogin && !hasAuthError) return null;

  const nextAction = textOf(payload?.nextAction);
  const continuation = nextAction
    ? `\n\n下一步：${nextAction}\n登录完成后回到本会话回复“继续”。`
    : `\n\n登录完成后回到本会话回复“继续”。`;
  const platforms = platformLabels(needsLogin);
  const platformText = platforms.length ? platforms.join(" / ") : "BOSS直聘 / 智联招聘";

  if (toolName.startsWith("job_") || /zhipin|zhaopin|51job|liepin/i.test(rawText)) {
    return `**需要登录后才能继续**\n\n请打开「设置 → 插件 → 求职岗位」，登录 ${platformText}。${continuation}`;
  }
  if (toolName.startsWith("house_") || /beike|贝壳/i.test(rawText)) {
    return `**需要登录后才能继续**\n\n请打开「设置 → 插件 → 找房数据源」，点击「打开官方登录页」完成贝壳登录，并把页面显示的 Key 保存到设置中。${continuation}`;
  }
  if (toolName.startsWith("browser_")) {
    return `**需要登录后才能继续**\n\n请在右侧 Browser Use 窗口完成页面登录，不要重复切换参数重试。${continuation}`;
  }
  return `**需要登录后才能继续**\n\n请打开「设置 → 插件」中的对应数据源完成登录。${continuation}`;
}

/** 防止同一轮多个相同失败结果重复插入登录提示。 */
export function isLoginGuidanceText(value: string): boolean {
  return /需要登录后才能继续/.test(value) && /设置 → 插件|Browser Use 窗口/.test(value);
}
