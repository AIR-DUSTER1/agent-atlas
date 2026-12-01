/**
 * browser-interaction-contract.test.ts — Browser Use 批量交互协议单测
 * ============================================================
 * 只验证纯契约：HTTP schema、sequence 幂等/冲突和安全 cursor 白名单。
 * 真实键盘/鼠标执行由 browser:smoke 与浏览器 E2E 覆盖。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BROWSER_INTERACTION_MAX_EVENTS, decideBrowserSequence, normalizeBrowserCursor,
  validateBrowserInteractionBatch,
} from "../../src/server/browser-input.js";
import { browserOperateBodySchema } from "../../src/server/routes/browser-use.js";
import { safeBrowserCursor } from "../../src/client/modules/remote-cursor.js";

test("批量交互 schema：接受 pointer/key/text，拒绝越界、空批次和超量事件", () => {
  const valid = {
    action: "interaction",
    sequence: 1,
    capture: "none",
    events: [
      { type: "pointer", event: "down", x: 20, y: 30, button: "left", buttons: 1, pointerId: 7, clickCount: 1 },
      { type: "pointer", event: "up", x: 20, y: 30, button: "left", buttons: 0, pointerId: 7, clickCount: 1 },
      { type: "text", text: "中文输入", source: "composition" },
    ],
  };
  assert.equal(browserOperateBodySchema.safeParse(valid).success, true);
  assert.equal(browserOperateBodySchema.safeParse({ ...valid, sequence: 0 }).success, false);
  assert.equal(browserOperateBodySchema.safeParse({ ...valid, events: [] }).success, false);
  assert.equal(browserOperateBodySchema.safeParse({
    ...valid,
    events: Array.from({ length: BROWSER_INTERACTION_MAX_EVENTS + 1 }, () => ({ type: "cancel" })),
  }).success, false);
  assert.equal(browserOperateBodySchema.safeParse({
    ...valid,
    events: [{ type: "pointer", event: "down", x: 1_280, y: 10, button: "left", buttons: 1, pointerId: 1 }],
  }).success, false);
  assert.equal(browserOperateBodySchema.safeParse({
    ...valid,
    events: [{ type: "pointer", event: "up", x: 10, y: 10, button: "left", buttons: 0, pointerId: 1 }],
  }).success, true);
  assert.deepEqual(validateBrowserInteractionBatch(valid), { ...valid, capture: "none" });
});

test("交互序号：同号幂等、小号冲突、大号执行", () => {
  assert.equal(decideBrowserSequence(4, 4), "duplicate");
  assert.equal(decideBrowserSequence(4, 3), "conflict");
  assert.equal(decideBrowserSequence(4, 5), "execute");
});

test("安全光标：标准语义保留，url 与未知值回退默认箭头", () => {
  assert.equal(normalizeBrowserCursor("pointer"), "pointer");
  assert.equal(normalizeBrowserCursor("url(https://evil.invalid/a.cur), text"), "text");
  assert.equal(normalizeBrowserCursor("url(https://evil.invalid/a.cur)"), "default");
  assert.equal(normalizeBrowserCursor("super-secret-cursor"), "default");
  assert.equal(safeBrowserCursor("text"), "text");
  assert.equal(safeBrowserCursor("url(https://evil.invalid/a.cur), pointer"), "default");
});
