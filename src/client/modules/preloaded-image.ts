/**
 * preloaded-image.ts — 截图地址的「预加载后原子切换」
 * ============================================================
 * `<img :src="x">` 换地址时浏览器会先清空旧图、等新图加载完再显示，中间
 * 有一帧空白——实时画面每 1s 换一次帧就会一直闪（真实事故：Browser Use 操作
 * 时闪烁、求职登录窗口抽动）。
 *
 * 本组合式函数只暴露一个 `displayedSrc`：
 *  - 目标 `src` 变化时先在离屏 Image 里拉新图；
 *  - 加载成功才替换 `displayedSrc`，旧画面在新图就绪前一直可见；
 *  - 加载失败保留旧图（网络恢复后调用方会再给同一个地址，重试）；
 *  - 地址清空时立即清空（关闭画面不能卡住）。
 * 过期加载结果用 token 丢弃，避免乱序回滚到旧帧。
 */
import { ref, watch, type Ref } from "vue";

export function usePreloadedImage(src: Ref<string>) {
  const displayedSrc = ref("");
  const ready = ref(false);
  let token = 0;

  watch(src, async (next) => {
    const current = ++token;
    if (!next) {
      displayedSrc.value = "";
      ready.value = false;
      return;
    }
    const image = new Image();
    const loaded = await new Promise<boolean>((resolve) => {
      image.onload = () => resolve(true);
      image.onerror = () => resolve(false);
      image.src = next;
    });
    if (current !== token) return;
    if (!loaded) {
      // 新图拉取失败：保留旧画面；从未成功过才标记未就绪。
      if (!displayedSrc.value) ready.value = false;
      return;
    }
    displayedSrc.value = next;
    ready.value = true;
  }, { immediate: true });

  return { displayedSrc, ready };
}
