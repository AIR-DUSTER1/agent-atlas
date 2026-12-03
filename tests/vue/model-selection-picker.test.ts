/**
 * model-selection-picker.test.ts — 模型多选弹窗
 * ============================================================
 * 覆盖参考图要求的搜索、分组、全选/全不选、只看已选、至少保留一个模型，
 * 以及本地勾选后一次性 emit 应用。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import ModelSelectionPicker from "../../src/client/views/settings/models/model-selection-picker.vue";
import type { GatewayModel } from "../../src/client/modules/types.js";

let wrapper: VueWrapper | null = null;

const MODELS: GatewayModel[] = [
  { id: "glm-5-turbo", contextWindow: 200_000, supportsReasoning: true },
  { id: "glm-5.3-flash", contextWindow: 1_000_000, supportsReasoning: true, supportsVision: true },
  { id: "glm-5.3", contextWindow: 1_000_000, supportsReasoning: true },
];

beforeEach(() => {
  document.body.innerHTML = "";
  document.body.style.overflow = "";
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

function row(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.model-picker-row[data-model-id="${id}"]`);
}

function checkbox(id: string): HTMLInputElement {
  const input = row(id)?.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!input) throw new Error(`找不到 ${id} 的复选框`);
  return input;
}

describe("模型多选弹窗", () => {
  it("支持分组、搜索、全选/全不选、只看已选和批量应用", async () => {
    wrapper = mount(ModelSelectionPicker, {
      attachTo: document.body,
      props: {
        open: true,
        title: "选择模型",
        models: MODELS,
        extraModels: [{ id: "glm-legacy", contextWindow: 200_000 }],
        selectedNames: ["glm-5-turbo", "glm-legacy"],
      },
    });
    await flushPromises();

    expect(document.querySelector(".model-picker-group.is-missing")?.textContent).toContain("不在供应商列表中");
    // 「供应商返回的模型」不再做可视标题（贴首项上方会被当成一条模型，用户实际反馈）；
    // 分组语义只保留在 aria-label 上，屏幕阅读器仍能听出分组。
    const returnedGroup = document.querySelector<HTMLElement>(".model-picker-group:not(.is-missing)");
    expect(returnedGroup?.getAttribute("aria-label")).toBe("供应商返回的模型");
    expect(returnedGroup?.querySelector(".model-picker-group-title")).toBeNull();
    expect(returnedGroup?.textContent).not.toContain("供应商返回的模型");
    // 每个模型行结构一致：checkbox + 名称 + 元信息（防止个别行被渲染成另一种形态）
    const rows = [...document.querySelectorAll<HTMLElement>(".model-picker-row")];
    expect(rows.length).toBe(4);
    for (const item of rows) {
      expect(item.querySelector('input[type="checkbox"]')).not.toBeNull();
      expect(item.querySelector(".model-picker-name")?.textContent?.trim()).toBeTruthy();
      expect(item.querySelector(".model-picker-meta")).not.toBeNull();
    }
    expect(checkbox("glm-5-turbo").checked).toBe(true);
    expect(checkbox("glm-legacy").checked).toBe(true);
    expect(checkbox("glm-5.3").checked).toBe(false);

    const search = document.querySelector<HTMLInputElement>("#model-selection-search")!;
    search.value = "flash";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    await vi.waitFor(() => expect(document.querySelectorAll(".model-picker-row")).toHaveLength(1));
    expect(row("glm-5.3-flash")).not.toBeNull();

    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await flushPromises();
    document.querySelector<HTMLElement>(".model-picker-only-selected input")?.click();
    await flushPromises();
    await vi.waitFor(() => expect(document.querySelectorAll(".model-picker-row")).toHaveLength(2));

    document.querySelector<HTMLElement>(".model-picker-only-selected input")?.click();
    await flushPromises();
    await vi.waitFor(() => expect(document.querySelectorAll(".model-picker-row")).toHaveLength(4));

    document.querySelector<HTMLElement>(".model-picker-clear-all")?.click();
    await flushPromises();
    await vi.waitFor(() => {
      expect(document.querySelector(".model-picker-warning")?.textContent).toContain("至少保留一个模型");
      expect(document.querySelector<HTMLButtonElement>(".model-picker-apply")?.disabled).toBe(true);
    });

    checkbox("glm-5-turbo").click();
    checkbox("glm-5.3-flash").click();
    await flushPromises();
    document.querySelector<HTMLElement>(".model-picker-apply")?.click();
    await flushPromises();

    const applied = wrapper.emitted("apply")?.[0]?.[0] as GatewayModel[];
    expect(applied.map((model) => model.id)).toEqual(["glm-5-turbo", "glm-5.3-flash"]);
  });

  it("整行点击只切换一次，Esc 取消不会提交草稿", async () => {
    wrapper = mount(ModelSelectionPicker, {
      attachTo: document.body,
      props: {
        open: true,
        title: "选择模型",
        models: MODELS,
        selectedNames: ["glm-5-turbo"],
      },
    });
    await flushPromises();

    const rowName = row("glm-5.3")?.querySelector<HTMLElement>(".model-picker-name");
    rowName?.click();
    await flushPromises();
    expect(checkbox("glm-5.3").checked).toBe(true);

    checkbox("glm-5.3").click();
    await flushPromises();
    expect(checkbox("glm-5.3").checked).toBe(false);
    expect(document.body.style.overflow).toBe("hidden");

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted("cancel")).toHaveLength(1);
    expect(wrapper.emitted("apply")).toBeUndefined();

    await wrapper.setProps({ open: false });
    await flushPromises();
    expect(document.body.style.overflow).toBe("");
  });

  it("取消选择最后一个模型时显示保留提示，重新进入后清空状态条", async () => {
    wrapper = mount(ModelSelectionPicker, {
      attachTo: document.body,
      props: {
        open: true,
        title: "选择模型",
        models: MODELS,
        selectedNames: ["glm-5-turbo"],
      },
    });
    await flushPromises();

    checkbox("glm-5-turbo").click();
    await flushPromises();
    expect(document.querySelector(".model-picker-warning")?.textContent).toContain("至少保留一个模型");
    expect(document.querySelector<HTMLButtonElement>(".model-picker-apply")?.disabled).toBe(true);

    // 状态条（#settings-status）由 model-status 写入并自动消失：重新进入面板时 onMounted 清空
    document.body.innerHTML = '<div id="settings-status" class="settings-status err">✗ 每个供应商至少保留一个模型</div>';
    const el = document.getElementById("settings-status")!;
    const { setSettingsStatus } = await import("../../src/client/views/settings/models/model-status.js");
    setSettingsStatus("", "");
    expect(el.textContent).toBe("");
  });
});
