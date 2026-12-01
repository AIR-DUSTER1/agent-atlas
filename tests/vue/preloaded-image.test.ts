/**
 * preloaded-image.test.ts — 截图预加载原子切换组合式函数
 * ============================================================
 * 覆盖：目标地址变化时旧图保持可见、新图加载成功后才切换、拉取失败保留旧图、
 * 地址清空立即收起。真实 <img> 换 src 会先清空再等加载（登录窗口抽动根因），
 * 这里用可控 Image 替身决定「何时加载完成」。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref } from "vue";
import { mount, flushPromises } from "@vue/test-utils";
import { usePreloadedImage } from "../../src/client/modules/preloaded-image.js";

const pending: Array<{ src: string; onload: (() => void) | null; onerror: (() => void) | null }> = [];

function installImageStub(): void {
  pending.length = 0;
  vi.stubGlobal("Image", class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { pending.push(this); }
    src = "";
  });
}

function flushLast(success = true): void {
  const image = pending[pending.length - 1];
  if (!image) throw new Error("没有待处理的预加载图片");
  if (success) image.onload?.();
  else image.onerror?.();
}

function mountHost(initial: string) {
  const target = ref(initial);
  const Probe = defineComponent({
    setup() {
      const { displayedSrc, ready } = usePreloadedImage(target);
      return () => h("img", { "data-src": displayedSrc.value, "data-ready": String(ready.value) });
    },
  });
  const wrapper = mount(Probe);
  return { wrapper, target };
}

describe("usePreloadedImage", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("首帧预加载成功后才显示", async () => {
    installImageStub();
    const { wrapper, target } = mountHost("/shot?v=1");
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("");
    flushLast();
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("/shot?v=1");
    expect(wrapper.find("img").attributes("data-ready")).toBe("true");
    void target;
  });

  it("换图期间旧图保持可见，新图就绪后原子切换", async () => {
    installImageStub();
    const { wrapper, target } = mountHost("/shot?v=1");
    await flushPromises();
    flushLast();
    await flushPromises();
    target.value = "/shot?v=2";
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("/shot?v=1");
    expect(wrapper.find("img").attributes("data-ready")).toBe("true");
    flushLast();
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("/shot?v=2");
  });

  it("新图拉取失败保留旧画面", async () => {
    installImageStub();
    const { wrapper, target } = mountHost("/shot?v=1");
    await flushPromises();
    flushLast();
    await flushPromises();
    target.value = "/shot?v=2";
    await flushPromises();
    flushLast(false);
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("/shot?v=1");
    expect(wrapper.find("img").attributes("data-ready")).toBe("true");
  });

  it("乱序加载：旧结果不覆盖新目标", async () => {
    installImageStub();
    const { wrapper, target } = mountHost("/shot?v=1");
    await flushPromises();
    target.value = "/shot?v=2";
    await flushPromises();
    target.value = "/shot?v=3";
    await flushPromises();
    // v=2 的加载晚于 v=3 完成：必须被丢弃
    pending[1]!.onload?.();
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("");
    flushLast();
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("/shot?v=3");
  });

  it("地址清空立即收起", async () => {
    installImageStub();
    const { wrapper, target } = mountHost("/shot?v=1");
    await flushPromises();
    flushLast();
    await flushPromises();
    target.value = "";
    await nextTick();
    await flushPromises();
    expect(wrapper.find("img").attributes("data-src")).toBe("");
    expect(wrapper.find("img").attributes("data-ready")).toBe("false");
  });
});
