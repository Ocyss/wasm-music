<script lang="ts" setup>
import { ref, onMounted, onUnmounted } from "vue";

const props = withDefaults(
  defineProps<{
    onOpen?: () => void;
  }>(),
  {
    onOpen: () => {},
  },
);

const visible = ref(false);
const isSupportedRoute = () => /^\/(?:video|list)\//i.test(location.pathname);

/** 播放器网页全屏 / 全屏播放时命中的选择器（宽屏 wide 不隐藏） */
const PLAYER_FULLSCREEN_SELECTOR = [
  // 新版 bpx 播放器：data-screen 标记当前屏幕模式
  ".bpx-player-container[data-screen='web']",
  ".bpx-player-container[data-screen='full']",
  // 网页全屏按钮的激活态（部分版本不改 data-screen）
  ".bpx-player-ctrl-btn.bpx-player-ctrl-web.bpx-state-active",
  // 老版播放器
  "#bilibili-player.mode-webfullscreen",
  "#bilibili-player.mode-webscreen",
  "#bilibili-player.mode-fullscreen",
  ".bilibili-player.mode-webfullscreen",
  ".bilibili-player.mode-webscreen",
  ".bilibili-player.mode-fullscreen",
].join(",");

/** 老版播放器网页全屏会挂到 html/body 上的类名 */
const PAGE_FULLSCREEN_CLASSES = ["bpx-player-web-fullscreen", "bilibili-player-web-fullscreen"];

function isScreenFullscreen() {
  const doc = document as Document & { webkitFullscreenElement?: Element | null };
  if (document.fullscreenElement || doc.webkitFullscreenElement) return true;
  if (document.querySelector(PLAYER_FULLSCREEN_SELECTOR)) return true;
  return PAGE_FULLSCREEN_CLASSES.some(
    (cls) =>
      document.documentElement.classList.contains(cls) || document.body?.classList.contains(cls),
  );
}

function checkRoute() {
  visible.value = isSupportedRoute() && !isScreenFullscreen();
}

/** DOM 变动频繁，合并成低频检查，避免每帧全文档查询 */
let checkTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCheck() {
  if (checkTimer !== null) return;
  checkTimer = setTimeout(() => {
    checkTimer = null;
    checkRoute();
  }, 150);
}

function handleClick(event: MouseEvent) {
  event.preventDefault();
  event.stopPropagation();
  props.onOpen();
}

let observer: MutationObserver | null = null;

onMounted(() => {
  checkRoute();
  window.addEventListener("popstate", checkRoute);
  window.addEventListener("hashchange", checkRoute);
  document.addEventListener("fullscreenchange", checkRoute);
  document.addEventListener("webkitfullscreenchange", checkRoute);
  observer = new MutationObserver(scheduleCheck);
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["class", "data-screen"],
  });
});

onUnmounted(() => {
  window.removeEventListener("popstate", checkRoute);
  window.removeEventListener("hashchange", checkRoute);
  document.removeEventListener("fullscreenchange", checkRoute);
  document.removeEventListener("webkitfullscreenchange", checkRoute);
  observer?.disconnect();
  observer = null;
  if (checkTimer !== null) {
    clearTimeout(checkTimer);
    checkTimer = null;
  }
});
</script>

<template>
  <button
    v-if="visible"
    class="wasm-music-floating-entry"
    data-testid="wasm-music-floating-entry"
    type="button"
    aria-label="打开 Wasm 音乐姬"
    title="打开 Wasm 音乐姬"
    @click="handleClick"
  >
    <span class="wasm-music-floating-entry-icon">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M14 3v10.55A4 4 0 1 0 16 17V7h4V3h-6ZM8 19a2 2 0 1 1 0-4 2 2 0 0 1 0 4Z" />
      </svg>
    </span>
    <span class="wasm-music-floating-entry-text">音乐姬</span>
  </button>
</template>

<style scoped>
.wasm-music-floating-entry {
  position: fixed;
  right: 18px;
  bottom: 20px;
  z-index: 10070;
  display: flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  min-width: 108px;
  height: 46px;
  gap: 7px;
  padding: 0 16px;
  color: #fff;
  background: linear-gradient(135deg, #00aeec, #1684d6);
  border: 0;
  border-radius: 24px;
  box-shadow: 0 6px 20px rgba(0, 102, 170, 0.3);
  cursor: pointer;
  font-family: Arial, "Microsoft YaHei", sans-serif;
  font-size: 14px;
  font-weight: 700;
  transition:
    transform 0.18s ease,
    box-shadow 0.18s ease;
}

.wasm-music-floating-entry:hover {
  transform: translateY(-2px);
  box-shadow: 0 9px 26px rgba(0, 102, 170, 0.38);
}

.wasm-music-floating-entry:focus-visible {
  outline: 3px solid rgba(0, 174, 236, 0.32);
  outline-offset: 3px;
}

.wasm-music-floating-entry-icon {
  display: inline-flex;
  width: 22px;
  height: 22px;
}

.wasm-music-floating-entry-icon svg {
  width: 100%;
  height: 100%;
  fill: currentColor;
}

@media (max-width: 640px) {
  .wasm-music-floating-entry {
    right: 12px;
    bottom: 14px;
    min-width: 46px;
    width: 46px;
    padding: 0;
  }

  .wasm-music-floating-entry-text {
    display: none;
  }
}
</style>

<style>
html[arco-theme="dark"] .wasm-music-floating-entry,
html[data-theme="dark"] .wasm-music-floating-entry {
  background: linear-gradient(135deg, #00a1d6, #1272b8);
  box-shadow: 0 6px 20px rgba(0, 102, 170, 0.4);
}

html[arco-theme="dark"] .wasm-music-floating-entry:hover,
html[data-theme="dark"] .wasm-music-floating-entry:hover {
  box-shadow: 0 9px 26px rgba(0, 102, 170, 0.5);
}
</style>
