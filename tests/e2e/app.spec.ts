/**
 * app.spec.ts — 真实浏览器主流程
 * ============================================================
 * 覆盖登录、设置导航、供应商弹窗关闭、新建会话、消息发送、刷新恢复、
 * 人工审批折叠且只保留一个头像、停止流与退出登录。
 */
import { expect, test } from "@playwright/test";
import { createChat, login, sendMessage, selectAntdvOption, antdvSelectText } from "./helpers.js";

test("本机直连静默建立设备会话，不再弹出令牌框", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-app-ready", "true");
  await expect(page.locator("#ui-dialog-input")).toBeHidden();
  await expect(page.locator("#new-chat-btn")).toBeVisible();
});

test("静默会话、设置分区、供应商弹窗与设备隔离提示", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);

  await expect(page.locator("#theme-btn svg")).toBeVisible();
  const beforeTheme = await page.locator("html").getAttribute("data-theme");
  await page.locator("#theme-btn").click();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", beforeTheme ?? "dark");
  await expect(page.locator("#theme-btn svg")).toBeVisible();

  await page.locator("#settings-btn").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  await page.locator('[data-settings-view="models"]').click();
  await expect(page.locator("#provider-list")).toBeVisible();
  await page.locator("#add-provider-btn").click();
  await expect(page.locator("#provider-modal")).toBeVisible();
  const configInput = page.locator("#pf-name");
  await expect(configInput).toHaveAttribute("data-ui-component", "config-control");
  await expect(configInput).toHaveClass(/ui-config-control/);
  const inputStyle = await configInput.evaluate((el) => {
    const style = getComputedStyle(el);
    return {
      minHeight: parseFloat(style.minHeight),
      borderStyle: style.borderStyle,
      borderRadius: parseFloat(style.borderTopLeftRadius),
      backgroundColor: style.backgroundColor,
    };
  });
  expect(inputStyle.minHeight).toBeGreaterThanOrEqual(38);
  expect(inputStyle.borderStyle).toBe("solid");
  expect(inputStyle.borderRadius).toBeGreaterThanOrEqual(8);
  expect(inputStyle.backgroundColor).not.toBe("rgba(0, 0, 0, 0)");
  await configInput.focus();
  const focusedShadow = await configInput.evaluate((el) => getComputedStyle(el).boxShadow);
  expect(focusedShadow).not.toBe("none");
  await page.locator("#provider-modal-close").click();
  await expect(page.locator("#provider-modal")).toBeHidden();

  await page.locator('[data-settings-view="plugins"]').click();
  await expect(page.locator("#plugins-panel")).toBeVisible();
  await expect(page.locator("#plugin-list")).toContainText(/RAG|Computer Use/);
  await expect(page.locator('[data-plugin-id="browser"]')).toContainText("Browser Use");
  await expect(page.locator('[data-plugin-id="browser"] .plugin-switch')).not.toBeChecked();
  await expect(page.locator('[data-plugin-id="computer"]')).toContainText("电脑控制");
  const computerSwitch = page.locator('[data-plugin-id="computer"] .plugin-switch');
  await expect(computerSwitch).not.toBeChecked();
  if (process.platform === "win32") {
    // antdv Switch 是 <button role="switch">，用 click（check/uncheck 只认 input）
    await computerSwitch.click();
    await expect(computerSwitch).toHaveAttribute("aria-checked", "true", { timeout: 10_000 });
    await expect(page.locator('[data-plugin-id="computer"]')).toContainText("已启用");
    await computerSwitch.click();
    await expect(computerSwitch).toHaveAttribute("aria-checked", "false", { timeout: 10_000 });
    await expect(page.locator('[data-plugin-id="computer"]')).toContainText("已停用");
  } else {
    await expect(computerSwitch).toBeDisabled();
    await expect(page.locator('[data-plugin-id="computer"]')).toContainText("仅支持 Windows");
  }

  await page.locator('[data-settings-view="tracing"]').click();
  await expect(page.locator("#tracing-panel")).toBeVisible();
  expect(await antdvSelectText(page, "#tracing-backend")).toBe("关闭（默认）");
  await expect(page.locator("#tracing-enabled")).not.toBeChecked();
  await selectAntdvOption(page, "#tracing-backend", "LangSmith 云端");
  await expect(page.locator("#tracing-enabled")).toBeChecked();
  await expect(page.locator("#tracing-warning")).toContainText("保存后开始向 LangSmith 上报");
  await selectAntdvOption(page, "#tracing-backend", "关闭（默认）");
  await page.locator("#settings-back-btn").click();
  await expect(page.locator("#settings-page")).toBeHidden();

  await page.locator("#settings-btn").click();
  // 静默设备会话可自动恢复，主动退出没有实际意义，因此不再展示退出按钮。
  await expect(page.locator("#settings-logout-btn")).toBeHidden();
  await expect(page.locator("#ui-dialog-input")).toBeHidden();
  expect(pageErrors).toEqual([]);
});

test("非管理员设置页不渲染用户管理入口", async ({ page }) => {
  await page.route("**/api/auth/me", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        userId: "e2e-member",
        username: "member",
        displayName: "普通成员",
        role: "member",
        mustChangePassword: false,
        backend: "postgres",
      }),
    });
  });
  await login(page);
  await page.locator("#settings-btn").click();
  await expect(page.locator("#settings-page")).toBeVisible();
  await expect(page.locator('[data-settings-view="users"]')).toHaveCount(0);
  await expect(page.locator('[data-settings-view="models"]')).toBeVisible();
});

test("Browser Use 右侧浏览器面板可打开、直接操作、跟随会话列并关闭", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);
  await createChat(page);

  const sessionId = await page.evaluate(async () => {
    const list = await fetch("/api/sessions", { credentials: "include" }).then((r) => r.json()) as Array<{ id: string }>;
    return list[0]?.id ?? "";
  });
  expect(sessionId).toBeTruthy();
  let controlMode: "agent" | "user" = "agent";
  let lastSequence = 0;
  const interactionBodies: Array<{ sequence: number; events: Array<{ type: string; text?: string }> }> = [];
  const pageState = () => ({
    sessionId,
    active: true,
    busy: false,
    url: "https://example.com/",
    title: "Browser Use Test",
    updatedAt: Date.now(),
    screenshotUpdatedAt: Date.now(),
    viewport: { width: 1280, height: 800 },
    controlMode,
    controlChangedAt: Date.now(),
    interactionProtocol: 1,
    interactionOwner: controlMode === "agent" ? "agent" : "user",
    safeCursor: "text",
    activeElement: controlMode === "user"
      ? {
        tag: "input", role: "", type: "text", labelHint: "搜索", editable: true, hasSelection: false,
        caret: { x: 640, y: 400, height: 20 },
      }
      : null,
    manualLeaseUntil: controlMode === "user" ? Date.now() + 5_000 : null,
    lastSequence,
  });
  await page.route("**/api/browser/sessions/**", async (route) => {
    const url = route.request().url();
    if (url.includes("/screenshot")) {
      await route.fulfill({
        status: 200,
        contentType: "image/png",
        body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z3XcAAAAASUVORK5CYII=", "base64"),
      });
      return;
    }
    if (route.request().method() === "GET") {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(pageState()) });
      return;
    }
    if (url.includes("/control")) {
      const body = route.request().postDataJSON() as { mode?: "agent" | "user" };
      controlMode = body.mode === "user" ? "user" : "agent";
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, state: pageState() }) });
      return;
    }
    if (url.includes("/operate")) {
      const body = route.request().postDataJSON() as {
        sequence: number;
        events: Array<{ type: string; text?: string }>;
      };
      interactionBodies.push(body);
      lastSequence = body.sequence;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          ackSequence: body.sequence,
          duplicate: false,
          state: pageState(),
          interaction: {
            owner: "user",
            manualLeaseUntil: Date.now() + 5_000,
            safeCursor: "text",
            capturePending: false,
          },
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true }) });
  });

  await page.locator("#input").fill("打开右侧浏览器");
  await page.locator("#send-btn").click();
  await expect(page.locator("#browser-dock")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("#main")).toHaveClass(/browser-open/);
  await expect(page.locator("#browser-dock-title")).toHaveText("Browser Use Test");
  await expect(page.locator("#browser-dock-url")).toHaveText("https://example.com/");
  await expect(page.locator("#browser-dock-state")).toHaveText("AI 控制");
  await expect(page.locator("#browser-dock-control-switch")).toBeVisible();
  await expect(page.locator("#browser-dock-interaction-status")).toContainText("切换到");

  // 会话列是关闭按钮、消息流和输入框的唯一定位锚点。
  expect(await page.evaluate(() => {
    const lane = document.getElementById("conversation-lane");
    return Boolean(
      lane
      && lane.contains(document.getElementById("chat-scroll"))
      && lane.contains(document.getElementById("composer"))
      && lane.querySelector(".scroll-bottom-btn"),
    );
  })).toBe(true);

  await page.locator("#browser-dock-control-switch").click();
  await expect(page.locator("#browser-dock-ime")).toHaveCount(1);
  await expect(page.locator("#browser-dock-interaction-status")).toContainText("可直接输入");
  // 远端聚焦输入框后，截图上必须叠出输入竖线（headless 截图本身不含系统 caret）。
  // 1×1 测试图被渲染成 3×3（含边框），所以竖线定位按百分比换算后应落在图片内部。
  const caretBox = await page.locator("#browser-dock-caret").boundingBox();
  const screenBox = await page.locator("#browser-dock-screen").boundingBox();
  expect(caretBox).not.toBeNull();
  expect(screenBox).not.toBeNull();
  expect(caretBox!.x).toBeGreaterThanOrEqual(screenBox!.x);
  expect(caretBox!.x).toBeLessThanOrEqual(screenBox!.x + screenBox!.width);
  expect(caretBox!.y).toBeGreaterThanOrEqual(screenBox!.y);
  expect(caretBox!.y).toBeLessThanOrEqual(screenBox!.y + screenBox!.height);
  await page.evaluate(() => {
    const screen = document.getElementById("browser-dock-screen") as HTMLImageElement;
    const rect = screen.getBoundingClientRect();
    const x = rect.left + Math.max(0.1, rect.width * 0.25);
    const y = rect.top + Math.max(0.1, rect.height * 0.25);
    screen.dispatchEvent(new PointerEvent("pointerdown", {
      bubbles: true, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 11,
    }));
    screen.dispatchEvent(new PointerEvent("pointerup", {
      bubbles: true, clientX: x, clientY: y, button: 0, buttons: 0, pointerId: 11,
    }));
  });
  await expect.poll(() => interactionBodies.some((body) => body.events.some((event) => event.type === "pointer"))).toBe(true);
  expect(await page.evaluate(() => document.activeElement?.id)).toBe("browser-dock-ime");
  await page.keyboard.type("abc");
  await expect.poll(() => interactionBodies.some((body) => body.events.some((event) => event.type === "text" && event.text === "abc"))).toBe(true);

  // 后台会话不能抢占当前画面；切回原会话后必须恢复对应浏览器。
  await createChat(page);
  await expect(page.locator("#browser-dock")).toBeHidden();
  await expect(page.locator("#main")).not.toHaveClass(/browser-open/);
  await page.locator("#session-list .session-item", { hasText: "打开右侧浏览器" }).first().click();
  await expect(page.locator("#browser-dock")).toBeVisible({ timeout: 25_000 });
  await expect(page.locator("#browser-dock-title")).toHaveText("Browser Use Test");

  await page.locator("#browser-dock-close").click();
  await expect(page.locator("#browser-dock")).toBeHidden();
  await expect(page.locator("#main")).not.toHaveClass(/browser-open/);
  expect(pageErrors).toEqual([]);
});
test("求职登录失败会在结论中给出设置入口", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);
  await createChat(page);
  await sendMessage(page, "求职登录测试");
  const conclusion = page.locator("#messages .md").last();
  await expect(conclusion).toContainText("设置 → 插件 → 求职岗位", { timeout: 20_000 });
  await expect(conclusion).toContainText("BOSS直聘 / 智联招聘");
  await expect(conclusion).toContainText("完成扫码后重新采集");
  expect(pageErrors).toEqual([]);
});

test("会话发送、刷新恢复、人工审批折叠且只出现一个助手头像", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);
  await createChat(page);
  await sendMessage(page, "你好");
  await expect(page.locator(".msg-assistant").last()).toContainText("模拟模式", { timeout: 20_000 });
  await expect(page.locator("#stop-btn")).toBeHidden();

  await page.reload();
  await expect(page.locator("#ui-dialog-input")).toBeHidden();
  // 无项目时刷新会先进入 Agent 选择页；旧会话仍保留在侧栏，点击后应完整恢复。
  await expect(page.locator("#welcome-title")).toHaveText("选择一个 Agent 开始新会话");
  await page.locator("#session-list .session-item").first().click();
  await expect(page.locator(".msg-assistant").last()).toContainText("模拟模式", { timeout: 20_000 });

  await createChat(page);
  await sendMessage(page, "给 boss@example.com 发一封邮件，主题是项目进度");
  await expect(page.getByRole("button", { name: "✓ 批准并执行" }).last()).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "✓ 批准并执行" }).last().click();
  await expect(page.locator(".msg-assistant").last()).toContainText("邮件已按你的批准发送完成", { timeout: 20_000 });
  await expect(page.locator("#messages .typing")).toHaveCount(0);
  await expect(page.locator("#messages .cursor")).toHaveCount(0);
  await expect(page.locator("#messages .tool-card").last()).not.toHaveClass(/awaiting/);
  await expect(page.locator("#messages .tool-card").last().locator(".tool-status")).toContainText("完成");
  await expect(page.locator(".approval-card.collapsed")).toHaveCount(1);
  await expect(page.locator(".msg-assistant").last().locator(".avatar")).toHaveCount(1);
  await page.locator(".approval-card .approval-summary").click();
  await expect(page.locator(".approval-card")).not.toHaveClass(/collapsed/);
  expect(pageErrors).toEqual([]);
});

test("用户消息与 AI 总结可复制，按钮就地反馈成功", async ({ page, context }) => {
  await page.goto("/");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(page.url()).origin,
  });
  await login(page);
  await createChat(page);
  await sendMessage(page, "你好");
  await expect(page.locator(".msg-assistant").last()).toContainText("模拟模式", { timeout: 20_000 });

  const user = page.locator(".msg-user").last();
  const userCopy = user.getByRole("button", { name: "复制", exact: true });
  await user.hover();
  await expect(userCopy).toHaveCSS("opacity", "1");
  expect(await userCopy.textContent()).toBe("");
  await userCopy.click();
  await expect(user.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("你好");

  const assistant = page.locator(".msg-assistant").last();
  const summaryCopy = assistant.getByRole("button", { name: "复制总结", exact: true });
  await expect(assistant.locator(".usage-caption")).toBeVisible({ timeout: 20_000 });
  await expect(assistant.locator(".assistant-footer")).toBeVisible();
  await assistant.hover();
  await expect(summaryCopy).toHaveCSS("opacity", "1", { timeout: 20_000 });
  expect(await summaryCopy.textContent()).toBe("");
  const copyBox = await summaryCopy.boundingBox();
  const usageBox = await assistant.locator(".usage-caption").boundingBox();
  expect(copyBox).not.toBeNull();
  expect(usageBox).not.toBeNull();
  expect(copyBox!.height).toBeGreaterThanOrEqual(28);
  expect(Math.abs((copyBox!.y + copyBox!.height / 2) - (usageBox!.y + usageBox!.height / 2))).toBeLessThan(3);
  await summaryCopy.click();
  await expect(assistant.getByRole("button", { name: "总结已复制", exact: true })).toBeVisible();
  const summary = await page.evaluate(() => navigator.clipboard.readText());
  expect(summary).toContain("模拟模式");
  expect(summary).not.toContain("思考过程");
});
test("不选择项目时默认会话仍显示在左侧会话树", async ({ page }) => {
  await login(page);
  await createChat(page);
  await sendMessage(page, "无项目会话回归");
  await expect(page.locator(".msg-assistant").last()).toContainText("模拟模式", { timeout: 20_000 });

  await page.locator("#project-btn").click();
  await page.getByRole("menuitem", { name: /不选择项目/ }).click();
  await expect(page.locator("#project-btn")).toContainText("不选择项目");
  const item = page.locator("#session-list .session-item").filter({ hasText: "无项目会话回归" });
  await expect(item).toBeVisible();
  await expect(item).toHaveClass(/active/);
});
test("新建会话不继承上一会话的上下文用量显示", async ({ page }) => {
  await login(page);
  await createChat(page);
  await sendMessage(page, "你好");
  await expect(page.locator("#context-bar")).toBeVisible({ timeout: 20_000 });
  // 容量条只保留上下文、占比、最近请求量与平均输出速度；预算细节收进标题。
  await expect(page.locator("#ctx-text")).toContainText("上下文");
  await expect(page.locator("#ctx-text")).toContainText("↑");
  await expect(page.locator("#ctx-text")).toContainText("↓");
  await expect(page.locator("#ctx-text")).not.toContainText("输出预留");
  await expect(page.locator("#context-bar")).toHaveAttribute("title", /模型窗口/);
  await expect(page.locator("#ctx-speed")).toContainText("输出均速", { timeout: 20_000 });
  await expect(page.locator("#ctx-speed")).toContainText("tok/s");

  await createChat(page);
  await expect(page.locator("#context-bar")).toBeHidden();
});

test("工具卡展示统一分类、原始工具名与可读参数摘要", async ({ page }) => {
  await login(page);
  await createChat(page);
  await sendMessage(page, "帮我查北京天气");
  const card = page.locator(".tool-card").first();
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card.locator(".tool-category")).toHaveText("工具调用");
  await expect(card.locator(".tool-name")).toHaveText("get_weather");
  await expect(card.locator(".tool-args-preview")).toContainText("北京");
  await expect(card).toHaveAttribute("data-tool-category", "other");
});
test("自主执行流程窗体默认折叠、无计划隐藏并实时同步步骤", async ({ page }) => {
  await login(page);
  await createChat(page);
  // 新会话还没有流程，窗体不能占用输入框上方空间。
  await expect(page.locator("#workflow-panel")).toBeHidden();
  await sendMessage(page, "请自主规划并分步骤完成：先查北京天气，再写一句总结");
  await expect(page.locator("#workflow-panel")).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("#context-bar")).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => {
    const workflow = document.getElementById("workflow-panel")?.getBoundingClientRect();
    const context = document.getElementById("context-bar")?.getBoundingClientRect();
    return Boolean(workflow && context && workflow.top < context.top);
  })).toBe(true);
  await expect(page.locator("#workflow-panel")).not.toHaveAttribute("open", "");
  await expect(page.locator("#workflow-steps")).toBeHidden({ timeout: 2_000 });
  await expect(page.locator("#workflow-status")).toHaveText("已完成", { timeout: 20_000 });
  await expect(page.locator("#workflow-count")).toHaveText("3/3 步");
  await page.locator("#workflow-panel .workflow-summary").click();
  await expect(page.locator("#workflow-steps .workflow-step")).toHaveCount(3);
  await expect(page.locator("#workflow-steps .workflow-step.status-completed")).toHaveCount(3);
  const markers = page.locator("#workflow-steps .workflow-step-marker .ui-icon");
  await expect(markers).toHaveCount(3);
  expect(await markers.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.icon))).toEqual([
    "Check", "Check", "Check",
  ]);
  expect(await markers.evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.iconReady))).toEqual(["1", "1", "1"]);
  await expect(markers.locator("svg")).toHaveCount(3);
  const markerBox = await page.locator("#workflow-steps .workflow-step-marker").first().boundingBox();
  const iconBox = await markers.first().boundingBox();
  expect(markerBox?.width).toBeGreaterThanOrEqual(19);
  expect(markerBox?.height).toBeGreaterThanOrEqual(19);
  expect(iconBox?.width).toBeGreaterThanOrEqual(12);
  expect(iconBox?.height).toBeGreaterThanOrEqual(12);
});
test("流式停止按钮可中断生成并恢复输入", async ({ page }) => {
  await login(page);
  await createChat(page);
  await sendMessage(page, "帮我查北京天气，然后写一首关于春夏秋冬的长诗");
  await expect(page.locator("#stop-btn")).toBeVisible({ timeout: 10_000 });
  await page.locator("#stop-btn").click();
  await expect(page.locator("#stop-btn")).toBeHidden({ timeout: 10_000 });
  await expect(page.locator("#send-btn")).toBeVisible();
  await expect(page.locator("#composer-hint")).toHaveCount(0);
});

test("多个会话可并行生成，切换会话不弹等待框", async ({ page }) => {
  await login(page);
  await page.route("**/api/chat", async (route) => {
    // 保持两个模拟流存活，避免快速模型响应导致停止按钮在切换会话前就消失。
    await new Promise((resolve) => setTimeout(resolve, 60_000));
    await route.continue();
  });

  await createChat(page); // 会话 A
  await createChat(page); // 会话 B（最新项，索引 0）

  const items = page.locator("#session-list .session-item");
  await items.nth(1).click(); // 切回 A
  await sendMessage(page, "并发任务一：请写一段较长的自我介绍");
  await expect(page.locator("#stop-btn")).toBeVisible();

  await items.nth(0).click(); // A 仍生成时切到 B
  await expect(items.nth(0)).toHaveClass(/active/);
  await expect(page.locator("#ui-dialog-mask")).toBeHidden();
  await expect(page.locator("#send-btn")).toBeVisible();
  await expect(page.locator("#stop-btn")).toBeHidden();

  await sendMessage(page, "并发任务二：请写一首短诗");
  await expect(page.locator("#stop-btn")).toBeVisible();
  await expect(page.locator("#session-list .s-running")).toHaveCount(2);

  await items.nth(1).click(); // 回到仍在生成的 A
  await expect(page.locator("#stop-btn")).toBeVisible();
  await page.locator("#stop-btn").click();
  await expect(page.locator("#stop-btn")).toBeHidden({ timeout: 10_000 });

  await items.nth(0).click();
  await expect(page.locator("#stop-btn")).toBeVisible();
  await page.locator("#stop-btn").click();
  await expect(page.locator("#stop-btn")).toBeHidden({ timeout: 10_000 });
});

test("100KB Markdown 用户消息换行正常且不撑破容器", async ({ page }) => {
  await login(page);
  const message = "# 负载测试标题\n".repeat(18_000);
  const result = await page.evaluate(async (text) => {
    const created = await fetch("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "agent" }),
    });
    const session = await created.json() as { id: string };
    const chat = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: session.id, message: text }),
    });
    const body = await chat.text();
    return { created: created.status, chat: chat.status, done: body.includes('"type":"done"') };
  }, message);
  expect(result).toEqual({ created: 200, chat: 200, done: true });

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-app-ready", "true");
  await page.locator("#session-list .session-item").first().click();
  const userBlock = page.locator(".msg-user").last();
  await expect(userBlock).toBeVisible();
  expect((await userBlock.textContent())?.length).toBeGreaterThan(100_000);
  const metrics = await userBlock.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    scrollWidth: element.scrollWidth,
    viewport: document.documentElement.clientWidth,
  }));
  expect(metrics.width).toBeLessThanOrEqual(metrics.viewport);
  expect(metrics.scrollWidth).toBeLessThanOrEqual(Math.ceil(metrics.width) + 2);
});
test("记忆与个性化：默认上下文、scope 隔离、导出导入与 HTTP 失败提示", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);
  await page.locator("#settings-btn").click();
  await page.locator('[data-settings-view="memories"]').click();
  await expect(page.locator("#memories-modal")).toBeVisible();
  await expect(page.locator("#mem-health-badge")).toHaveText("可用", { timeout: 15_000 });
  expect(await antdvSelectText(page, "#mem-active-provider")).toBe("内置本地记忆");
  expect(await antdvSelectText(page, "#mem-distill-mode")).toBe("智能沉淀");
  await expect(page.locator("#mem-retention-active")).toHaveValue("2000");
  await expect(page.locator("#mem-semantic-status")).toContainText("语义召回未启用");
  await expect(page.locator("#mem-add-btn")).toHaveCount(0);
  await expect(page.locator("#mem-key")).toHaveCount(0);

  await expect(page.locator("#mem-personalization-enabled")).toBeChecked();
  await expect(page.locator("#mem-personalization-text")).toHaveValue("");
  await expect(page.locator("#mem-personalization-text")).toHaveClass(/ui-config-textarea/);
  await page.locator("#mem-personalization-text").fill("称呼我为老王；回答先给结论，默认使用中文。");
  await page.locator("#mem-personalization-save-btn").click();
  await expect(page.locator("#mem-personalization-status")).toContainText("已保存", { timeout: 10_000 });
  const savedConfig = await page.evaluate(async () => {
    const res = await fetch("/api/memory/config", { credentials: "include" });
    return res.json() as Promise<{ config: { personalization: { enabled: boolean; text: string } } }>;
  });
  expect(savedConfig.config.personalization).toEqual({
    enabled: true,
    text: "称呼我为老王；回答先给结论，默认使用中文。",
  });

  await selectAntdvOption(page, "#mem-import-mode", "替换当前 scope");
  await page.locator("#memories-modal input[type=file]").setInputFiles({
    name: "e2e-memories.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({
      schemaVersion: 3,
      memories: [{ key: "E2E 记忆偏好", content: "回答先给结论，再给依据", status: "active" }],
    })),
  });
  await expect(page.locator("#ui-dialog-ok")).toBeVisible();
  await page.locator("#ui-dialog-ok").click();
  await expect(page.locator("#memories-list")).toContainText("E2E 记忆偏好", { timeout: 10_000 });

  const downloadPromise = page.waitForEvent("download");
  await page.locator("#mem-export-btn").click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/^memories-general-\d{4}-\d{2}-\d{2}\.json$/);
  expect(await download.path()).toBeTruthy();

  await selectAntdvOption(page, "#mem-profile-filter", "租房 / 房产 Agent");
  await expect(page.locator("#memories-list")).not.toContainText("E2E 记忆偏好", { timeout: 10_000 });

  await page.locator("#mem-http-enabled").check();
  await page.locator("#mem-http-base-url").fill("http://127.0.0.1:1");
  await page.locator("#mem-http-timeout").fill("500");
  await page.locator("#mem-test-http-btn").click();
  await expect(page.locator("#mem-http-status")).toContainText(/连接失败|无法连接|超时/, { timeout: 10_000 });

  await page.locator("#mem-embedding-enabled").check();
  await page.locator("#mem-embedding-base-url").fill("http://127.0.0.1:1/v1");
  await page.locator("#mem-embedding-model").fill("mock-embedding");
  await page.locator("#mem-embedding-timeout").fill("500");
  await page.locator("#mem-test-embedding-btn").click();
  await expect(page.locator("#mem-embedding-status")).toContainText(/失败|超时|HTTP/, { timeout: 10_000 });
  await page.locator("#mem-embedding-enabled").uncheck();
  expect(pageErrors).toEqual([]);
});

test("自定义命令可创建、搜索、改名并从斜杠菜单同步", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);

  await page.locator("#settings-btn").click();
  await page.locator('[data-settings-view="commands"]').click();
  await expect(page.locator("#commands-modal")).toBeVisible();
  await expect(page.locator("#commands-count")).toContainText("0 个命令");

  await page.locator("#cmd-new-btn").click();
  await expect(page.locator("#command-form")).toBeVisible();
  await page.locator("#cmd-name").fill("e2e-command");
  await page.locator("#cmd-title").fill("E2E 命令标题");
  await page.locator("#cmd-desc").fill("验证命令管理流程");
  await page.locator("#cmd-template").fill("请检查以下内容：");
  await page.getByRole("button", { name: "{{selection}} · 当前输入" }).click();
  await expect(page.locator("#cmd-template")).toHaveValue("请检查以下内容：{{selection}}");
  await page.locator("#cmd-save-btn").click();

  const commandCard = page.locator(".command-card").filter({
    has: page.getByRole("button", { name: "打开命令 /e2e-command", exact: true }),
  });
  await expect(commandCard).toBeVisible({ timeout: 10_000 });
  await expect(commandCard).toContainText("E2E 命令标题");
  await expect(page.locator("#commands-status")).toContainText("已创建 /e2e-command");

  await page.locator("#commands-search").fill("不存在的命令");
  await expect(page.locator("#commands-list")).toContainText("没有匹配的命令");
  await page.locator("#commands-search").fill("e2e-command");
  await expect(commandCard).toBeVisible();

  await page.getByRole("button", { name: "编辑命令 /e2e-command" }).click();
  await page.locator("#cmd-name").fill("e2e-command-renamed");
  await page.locator("#cmd-title").fill("尚未保存的标题");
  await page.locator("#cmd-template").fill("请按新模板审查：{{date}}");

  await page.locator("#cmd-new-btn").click();
  await expect(page.locator("#ui-dialog-ok")).toBeVisible();
  await page.locator("#ui-dialog-cancel").click();
  await expect(page.locator("#cmd-title")).toHaveValue("尚未保存的标题");

  await page.locator("#cmd-title").fill("E2E 改名后命令");
  await page.locator("#cmd-save-btn").click();

  const renamedCard = page.locator(".command-card").filter({
    has: page.getByRole("button", { name: "打开命令 /e2e-command-renamed", exact: true }),
  });
  await expect(renamedCard).toBeVisible({ timeout: 10_000 });
  await expect(renamedCard).toContainText("E2E 改名后命令");
  await expect(page.getByRole("button", { name: "打开命令 /e2e-command", exact: true })).toHaveCount(0);

  await page.locator("#settings-back-btn").click();
  await createChat(page);
  await page.locator("#input").fill("/");
  await expect(page.locator("#composer-menu")).toContainText("E2E 改名后命令");
  await page.keyboard.press("Escape");

  await page.locator("#settings-btn").click();
  await page.locator('[data-settings-view="commands"]').click();
  const reloadedCard = page.locator(".command-card").filter({
    has: page.getByRole("button", { name: "打开命令 /e2e-command-renamed", exact: true }),
  });
  await expect(reloadedCard).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "删除命令 /e2e-command-renamed" }).click();
  await expect(page.locator("#ui-dialog-ok")).toBeVisible();
  await page.locator("#ui-dialog-ok").click();
  await expect(reloadedCard).toHaveCount(0);
  await expect(page.locator("#commands-count")).toContainText("0 个命令");

  const persisted = await page.evaluate(async () => {
    const response = await fetch("/api/commands");
    return await response.json() as { commands?: Array<{ name: string }> };
  });
  expect(persisted.commands?.some((command) => command.name.includes("e2e-command"))).toBe(false);
  expect(pageErrors).toEqual([]);
});

test("技能文件可上传、禁用并在刷新后保持状态", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);
  await page.evaluate(async () => {
    for (let i = 0; i < 5; i += 1) {
      await fetch("/api/skills/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          files: [{
            name: `seed-skill-${i}.md`,
            content: `---\nname: Z 技能 ${i}\ndescription: 用于验证技能分页\ntriggers: 分页${i}\n---\n分页验证正文 ${i}`,
          }],
          overwrite: false,
        }),
      });
    }
  });
  await page.locator("#settings-btn").click();
  await page.locator('[data-settings-view="skills"]').click();
  await expect(page.locator("#skills-modal")).toBeVisible();
  await expect(page.locator("#skill-create-btn")).toHaveCount(0);
  await expect(page.locator("#skill-editor-details")).toHaveCount(0);
  await page.locator("#skills-search").fill("不存在的技能");
  await expect(page.locator("#skills-list")).toContainText("没有匹配的技能");
  await page.locator("#skills-search").fill("");

  const file = {
    name: "e2e-upload-skill.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(`---\nname: E2E 上传技能\ndescription: 浏览器上传回归\ntriggers: e2e技能\n---\n# 执行规则\n上传后应出现在技能列表。\n`),
  };
  const chooserPromise = page.waitForEvent("filechooser");
  await page.locator("#skill-upload-btn").click();
  const chooser = await chooserPromise;
  await chooser.setFiles(file);
  const row = page.locator(".skill-card").filter({ hasText: "E2E 上传技能" });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(page.locator("#skills-pagination")).toBeVisible();
  const toggle = page.getByRole("switch", { name: "启用技能 E2E 上传技能" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await page.locator('[data-skill-filter="disabled"]').click();
  await expect(row).toBeVisible();
  await expect(row).toHaveClass(/disabled/);
  await expect(row).toContainText("已禁用");
  await page.locator("#skills-refresh-btn").click();
  await expect(row).toBeVisible();

  const persisted = await page.evaluate(async () => {
    const response = await fetch("/api/skills");
    return await response.json() as { skills?: Array<{ id: string; enabled: boolean }> };
  });
  expect(persisted.skills?.find((skill) => skill.id === "e2e-upload-skill")?.enabled).toBe(false);

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-app-ready", "true");
  await page.locator("#settings-btn").click();
  await page.locator('[data-settings-view="skills"]').click();
  await page.locator('[data-skill-filter="disabled"]').click();
  const reloadedRow = page.locator(".skill-card").filter({ hasText: "E2E 上传技能" });
  await expect(reloadedRow).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("switch", { name: "启用技能 E2E 上传技能" })).not.toBeChecked();
  await reloadedRow.getByRole("button", { name: "删除技能 E2E 上传技能" }).click();
  await expect(page.locator("#ui-dialog-ok")).toBeVisible();
  await page.locator("#ui-dialog-ok").click();
  await expect(reloadedRow).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test("没有项目时首屏与新建对话直接展示 Agent 选择页", async ({ page }) => {
  await login(page);

  await expect(page.locator("#welcome")).toBeVisible();
  await expect(page.locator("#welcome-title")).toHaveText("选择一个 Agent 开始新会话");
  await expect(page.locator("#welcome-subtitle")).toContainText("当前还没有添加项目");
  await expect(page.locator("#example-chips")).toBeHidden();
  await expect(page.locator("#modal-mask")).toBeHidden();
  await expect(page.locator("#demo-cards .demo-card").nth(1)).toContainText("租房 / 房产 Agent");
  // 选 Agent 的页面还没有会话：整个输入区隐藏，而不是留一个发不出去的输入框
  await expect(page.locator("#composer")).toBeHidden();

  await page.locator("#new-chat-btn").click();
  await expect(page.locator("#welcome-title")).toHaveText("选择一个 Agent 开始新会话");
  await expect(page.locator("#modal-mask")).toBeHidden();
  await expect(page.locator("#composer")).toBeHidden();

  await page.locator("#demo-cards .demo-card").nth(1).click();
  await expect(page.locator("#demo-badge")).toContainText("租房 / 房产 Agent");
  // 进入会话后输入区恢复
  await expect(page.locator("#composer")).toBeVisible();
  await expect(page.locator("#input")).toBeEnabled();
});

test("顶栏模型框已移除且输入框模型菜单可正常打开", async ({ page }) => {
  await login(page);
  await createChat(page);
  await expect(page.locator("#provider-btn")).toHaveCount(0);
  await expect(page.locator(".provider-switch")).toHaveCount(0);
  await page.locator("#cm-model").click();
  await expect(page.locator("#cm-model-menu")).toBeVisible();
  await expect(page.locator("#cm-model-menu .cm-item").first()).toBeVisible();
});
test("思考档位菜单用普通用户看得懂的两行文案，且不超出视口", async ({ page }) => {
  await login(page);
  await createChat(page);

  // 固定到 DeepSeek 原生方言，验证菜单只出现 none / low / high / max。
  const setReasoning = await page.request.post("/api/config/reasoning", {
    data: { dialect: "deepseek-thinking", level: "max" },
  });
  expect(setReasoning.ok()).toBeTruthy();
  // 已登录过，reload 直接带 cookie 恢复；再走 login() 会等一个不会出现的登录框
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-app-ready", "true");
  await page.locator("#session-list .session-item").first().click();

  await page.locator("#cm-thinking").click();
  const menu = page.locator("#cm-thinking-menu");
  await expect(menu).toBeVisible();
  await expect(menu.locator(".cm-item").first()).toBeVisible();
  await expect(menu.locator(".cm-item")).toHaveCount(4);
  // 名称只说「想多深」，第二行讲清适合什么、多快；真实参数只在悬浮提示里
  await expect(menu).toContainText("不思考");
  await expect(menu).toContainText("极限思考");
  await expect(menu).toContainText("想得最深，最慢、消耗最多");
  await expect(menu).toContainText("想得越深回答越稳");
  await expect(menu).not.toContainText("极简思考");
  await expect(menu).not.toContainText("标准思考");
  // 第二行不暴露参数名
  await expect(menu).not.toContainText("reasoning_effort=");
  const box = await menu.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(228);
  expect(box!.width).toBeLessThanOrEqual(321);
  expect(box!.height).toBeLessThanOrEqual(321);
  const overflow = await menu.evaluate((element) => ({
    width: element.clientWidth,
    scrollWidth: element.scrollWidth,
    viewport: document.documentElement.clientWidth,
    right: element.getBoundingClientRect().right,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.width + 1);
  expect(overflow.right).toBeLessThanOrEqual(overflow.viewport);
});

/**
 * 保存模型后必须给出可见反馈并关闭编辑区。
 * 曾经的实现保存成功后调用 openModelForm() 重新打开表单，用户会以为「点了没反应」；
 * 关闭后如果提示条在表单内部也会一起消失，所以两个断言缺一不可。
 */
test("保存模型后关闭编辑区并给出成功提示", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);
  await page.locator("#settings-btn").click();
  await page.locator('[data-settings-view="models"]').click();
  await expect(page.locator("#provider-list")).toBeVisible();

  // 选一个有模型的供应商，进入某个模型的编辑面板
  await expect(page.locator("#provider-list .provider-nav-item").first()).toBeVisible();
  await page.locator("#provider-list .provider-nav-item").first().click();
  const editBtn = page.locator("#pf-model-list .model-row .m-edit").first();
  await expect(editBtn).toBeVisible();
  await editBtn.click();
  await expect(page.locator("#model-form-wrap")).toBeVisible();

  await page.locator("#mf-save").click();

  // 1) 编辑区关闭
  await expect(page.locator("#model-form-wrap")).toBeHidden();
  // 2) 成功提示仍然可见（提示条在表单外面，不能被一起隐藏）
  await expect(page.locator("#settings-status")).toContainText(/已保存模型/);
  expect(pageErrors).toEqual([]);
});

test("模型选择弹窗支持搜索、分组、多选并批量应用", async ({ page }) => {
  const addedModels: Array<Record<string, unknown>> = [];
  await page.route("**/api/models", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        models: [
          { id: "glm-5-turbo", contextWindow: 200000, supportsReasoning: true },
          { id: "glm-5.3-flash", contextWindow: 1000000, supportsReasoning: true, supportsVision: true },
          { id: "glm-5.3", contextWindow: 1000000, supportsReasoning: true },
        ],
      }),
    });
  });
  await page.route("**/api/config/providers/*/models", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    addedModels.push(route.request().postDataJSON() as Record<string, unknown>);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, created: true, model: { id: "glm-5-turbo", name: "glm-5-turbo" } }),
    });
  });
  await login(page);
  await page.locator("#settings-btn").click();
  await page.locator('[data-settings-view="models"]').click();
  await page.locator("#provider-list .provider-nav-item").first().click();
  await page.locator("#pf-fetch-models").click();

  const modal = page.locator("#gateway-model-picker");
  await expect(modal).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("选择模型", { exact: true })).toBeVisible();
  await expect(modal.getByPlaceholder("搜索模型...")).toBeVisible();
  // 「供应商返回的模型」不再做可视标题（贴首项上方会被当成一条模型，用户实际反馈）；
  // 分组语义只保留在 aria-label 上，屏幕阅读器仍能听出这是网关返回的那一组。
  await expect(modal.locator('.model-picker-group[aria-label="供应商返回的模型"]')).toHaveCount(1);
  await expect(modal.locator('.model-picker-group[aria-label="供应商返回的模型"] .model-picker-group-title')).toHaveCount(0);
  await expect(modal).toContainText("已选");
  await expect(modal).toContainText("只看已选");
  await expect(modal.locator(".model-picker-select-all")).toBeVisible();
  await expect(modal.locator(".model-picker-clear-all")).toBeVisible();
  await expect(modal.locator(".model-picker-apply")).toBeVisible();

  await modal.getByPlaceholder("搜索模型...").fill("flash");
  await expect(modal.locator('.model-picker-row[data-model-id="glm-5.3-flash"]')).toBeVisible();
  await expect(modal.locator(".model-picker-row")).toHaveCount(1);
  await modal.getByPlaceholder("搜索模型...").fill("");
  await modal.locator('.model-picker-row[data-model-id="glm-5-turbo"] input[type="checkbox"]').click();
  await modal.locator(".model-picker-apply").click();
  await expect(modal).toBeHidden();
  expect(addedModels[0]?.name).toBe("glm-5-turbo");
  expect(addedModels[0]?.makeActive).toBe(false);
});

/**
 * 回归：审批卡出现后切到别的会话再切回来，按钮必须仍然可点。
 *
 * 线上表现是「点不动」且毫无反馈：interrupt 到达时前端仍认为该会话在生成
 * （侧栏挂着「生成中」、输入框是停止键），decideApproval 首行直接静默 return。
 * 现在 interrupt 会立即解除流占用，且万一被挡住也会有明确 toast。
 */
test("审批卡出现后切走再切回，批准按钮仍可执行", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await login(page);
  await createChat(page);
  await sendMessage(page, "给 boss@example.com 发一封邮件，主题是回归验证");
  await expect(page.getByRole("button", { name: "✓ 批准并执行" }).last()).toBeVisible({ timeout: 20_000 });

  // interrupt 到达即视为本轮结束：不应再显示停止键，侧栏也不该挂着「生成中」
  await expect(page.locator("#stop-btn")).toBeHidden();
  await expect(page.locator("#send-btn")).toBeVisible();
  await expect(page.locator(".s-running")).toHaveCount(0);
  await expect(page.locator(".s-pending").first()).toBeVisible();

  // 切到另一个会话再切回来
  await createChat(page);
  await expect(page.locator("#input")).toBeVisible();
  await page.locator("#session-list .session-item", { has: page.locator(".s-pending") }).first().click();
  await expect(page.getByRole("button", { name: "✓ 批准并执行" }).last()).toBeVisible({ timeout: 10_000 });

  await page.getByRole("button", { name: "✓ 批准并执行" }).last().click();
  await expect(page.locator(".msg-assistant").last()).toContainText("邮件已按你的批准发送完成", { timeout: 20_000 });
  await expect(page.locator(".s-pending")).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

/**
 * 回归：求职会话必须有权限切换入口。
 *
 * 权限 chip 的显隐曾硬编码 `kind === "agent" || kind === "estate"`，
 * 加求职 Agent 时漏改，导致求职会话完全没有权限控制入口
 * （工具审批照旧生效，但用户看不到也切不了只读/自主/自动）。
 */
test("求职会话显示权限切换，且切换后前后端一致", async ({ page }) => {
  await login(page);
  // M3 起页面跑 Vite bundle：会话必须由 bundle 自己创建（1:1 副本注入 state 的旧法
  // 会让权限 chip 读到空会话）。走真实 Agent 选择页点「求职岗位 Agent」卡片。
  await page.locator("#new-chat-btn").click();
  const jobCard = page.locator("#demo-cards .demo-card", { hasText: "求职岗位 Agent" })
    .or(page.locator("#modal-cards .demo-card", { hasText: "求职岗位 Agent" })).first();
  await jobCard.click();
  await expect(page.locator("#perm-group")).toBeVisible();
  await expect(page.locator("#cm-perm .cm-text")).toHaveText(/权限·审批/);

  await page.locator("#cm-perm").click();
  await expect(page.locator("#cm-perm-menu .cm-item").first()).toBeVisible();
  await page.locator("#cm-perm-menu .cm-item").first().click();
  await expect(page.locator("#cm-perm .cm-text")).toHaveText(/权限·只读/);

  // 服务端也要真的记下（不只是前端 chip 文案变了）
  const serverMode = await page.evaluate(async () => {
    const res = await fetch("/api/sessions", { credentials: "include" });
    const list = await res.json() as Array<{ id: string; permissionMode?: string }>;
    return list[0]?.permissionMode;
  });
  expect(serverMode).toBe("readonly");
});
