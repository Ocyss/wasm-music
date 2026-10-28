<script lang="ts" setup>
import type { ClipRanges, Lyrics, WordLyricLine, WordTiming } from "@/data";
import { Message } from "@/utils/message";
// 显式导入（与仓库其它文件一致）：不依赖 unplugin-vue-components 自动注入，
// 避免生产构建中 resolveComponent 回退渲染成无样式的未知元素
import UiAlert from "@/components/UiAlert.vue";
import UiButton from "@/components/UiButton.vue";
import UiCheckbox from "@/components/UiCheckbox.vue";
import UiInput from "@/components/UiInput.vue";

const props = withDefaults(
  defineProps<{
    lines: Lyrics;
    enhanced?: boolean;
    /** 逐字数据源（enhancedLrc 解析副本）：行索引与 lines 对齐；null = 无逐字能力 */
    wordLines?: WordLyricLine[] | null;
    clipRanges?: ClipRanges | null;
    /** 父级 timelineDirty：是否存在可撤销的时间轴编辑 */
    dirty?: boolean;
  }>(),
  {
    lines: () => [],
    enhanced: false,
    wordLines: null,
    clipRanges: null,
    dirty: false,
  },
);

const emit = defineEmits<{
  (e: "commit", lines: Lyrics): void;
  (e: "commitWords", lineIndex: number, words: WordTiming[]): void;
  /** 行内撤销：恢复该行的字级相对位置（行 start 不变） */
  (e: "resetLine", index: number): void;
  (e: "select", index: number): void;
  (e: "reset"): void;
}>();

/** 宿主 B 站播放器 video（与 clip.vue 同源选择器） */
let video: HTMLVideoElement | null = null;
let resizeObserver: ResizeObserver | null = null;

/** 虚拟播放头时间（ms），与 video.currentTime 解耦，非响应式：每帧直写 DOM */
let displayTimeMs = 0;
let playheadRafId = 0;
let docRafId = 0;
let pendingClientX = 0;
/** 拖拽期间 props.lines 变化被跳过时置位，mouseup 后补偿同步 */
let resyncPending = false;

/** 行级拖拽状态（普通对象，避免响应式开销） */
const drag = {
  active: false,
  moved: false,
  index: -1,
  startClientX: 0,
  startMs: 0,
  lastT: 0,
  blockEl: null as HTMLElement | null,
  timeEl: null as HTMLElement | null,
};
/** 空白处拖拽平移状态 */
const pan = { active: false, moved: false, startClientX: 0, startView: 0 };

const workingLines = shallowRef<Lyrics>(
  (props.lines ?? []).map(([t, s]): [number, string] => [t, s]),
);
const selectedId = ref<number | null>(null);
const activeIndex = ref(-1);
/** 当前活跃词下标（-1 = 无高亮）：仅在 updateActiveIndex 内门控写入（词级频率） */
const activeWordIndex = ref(-1);
/** 行内面板当前选中词下标（依赖 selectedId 行选中） */
const selectedWordId = ref<number | null>(null);

/** 行内可视化子时间轴：字块轨道宽度、行内播放指针、是否落在选中行内、拖拽预览 */
const wordTrackEl = ref<HTMLElement | null>(null);
const wordPlayheadEl = ref<HTMLElement | null>(null);
const wordTrackW = ref(0);
const wordInLine = ref(false);
const wordDragPreviewMs = ref<number | null>(null);
/** 字块拖拽状态（普通对象避免响应式开销；模板只依赖 wordDragPreviewMs） */
const wordDrag = {
  active: false,
  moved: false,
  index: -1,
  lineIndex: -1,
  startClientX: 0,
  startMs: 0,
  lastMs: 0,
};
const isPlaying = ref(false);
const hasVideo = ref(false);
const followPlayhead = ref(true);
/** 点击时间块时是否将播放指针跳到该块开始时间（与「跟随播放指针」相互独立的两个功能） */
const seekOnClick = ref(true);
/** 选中行是否跟随播放指针（独立于视口跟随：播放头跨句时自动选中该行） */
const followSelectedLine = ref(false);
/** 上一次应用「选中行跟随」的播放时间（避免行表变化等非指针移动场景误改选中） */
let lastFollowTimeMs = Number.NaN;
const windowSec = ref(30);
const viewStartMs = ref(0);
const trackW = ref(0);
const durationMs = ref(0);
const shiftInput = ref("");

const bodyEl = ref<HTMLElement | null>(null);
const trackEl = ref<HTMLElement | null>(null);
const playheadEl = ref<HTMLElement | null>(null);
const timeEl = ref<HTMLElement | null>(null);
const scrollTrackEl = ref<HTMLElement | null>(null);
/** 横向滚动条拖拽状态（普通对象，避免响应式开销） */
const scrollbar = { active: false, startClientX: 0, startView: 0 };

const WINDOW_PRESETS = [15, 30, 60];
/** 拖拽磁吸播放头的阈值（ms） */
const SNAP_MS = 80;
/** 判定点击 vs 拖拽的像素阈值 */
const MOVE_THRESHOLD_PX = 3;

const pxPerSec = computed(() =>
  trackW.value > 0 && windowSec.value > 0 ? trackW.value / windowSec.value : 40,
);
const panX = computed(() => (viewStartMs.value / 1000) * pxPerSec.value);

const contentEndMs = computed(() => {
  const lines = workingLines.value;
  const last = lines.length ? lines[lines.length - 1][0] : 0;
  return Math.max(durationMs.value, last);
});

const viewMaxStart = computed(() => Math.max(0, contentEndMs.value - windowSec.value * 1000));

/** 滚动条内容总长（至少一个窗口，避免除零） */
const contentTotalMs = computed(() => Math.max(contentEndMs.value, windowSec.value * 1000));

/** 滑块位置：纯百分比，随视口平移 / 缩放 / 播放跟随实时联动 */
const scrollThumbStyle = computed(() => {
  const total = contentTotalMs.value;
  const winMs = windowSec.value * 1000;
  return {
    left: `${(viewStartMs.value / total) * 100}%`,
    width: `${Math.min(100, (winMs / total) * 100)}%`,
  };
});

function setViewStart(ms: number) {
  const v = Math.min(Math.max(0, ms), viewMaxStart.value);
  if (v !== viewStartMs.value) viewStartMs.value = v;
}

function formatMsShort(ms: number): string {
  const t = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

function formatMsFull(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  const m = Math.floor(v / 60000);
  const s = Math.floor((v % 60000) / 1000);
  const f = v % 1000;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(f).padStart(3, "0")}`;
}

/** 可见窗口内的歌词块（±半窗缓冲），只渲染相交的块 */
const visibleRows = computed(() => {
  const rows: Array<{
    i: number;
    left: number;
    width: number;
    time: string;
    full: string;
    text: string;
  }> = [];
  const pps = pxPerSec.value;
  const margin = windowSec.value * 1000 * 0.5;
  const v0 = viewStartMs.value - margin;
  const v1 = viewStartMs.value + windowSec.value * 1000 + margin;
  const lines = workingLines.value;
  for (let i = 0; i < lines.length; i++) {
    const start = lines[i][0];
    const end =
      i + 1 < lines.length
        ? lines[i + 1][0]
        : durationMs.value > start
          ? durationMs.value
          : start + 5000;
    if (end < v0 || start > v1) continue;
    // 不设最小宽度：强行撑到 8px 会在两句同刻（拖到夹紧边界）时压在下一句上造成重合。
    // 等时/极近的行渲染为细线标记（选中态 outline 仍可见），数据层等时间戳是合法的。
    const width = Math.max(0, ((end - start) / 1000) * pps);
    rows.push({
      i,
      left: (start / 1000) * pps,
      width,
      time: formatMsShort(start),
      full: `${formatMsFull(start)} ${lines[i][1]}`,
      text: lines[i][1],
    });
  }
  return rows;
});

/** 标尺刻度：选择使相邻刻度间距 ≥70px 的档位 */
const rulerTicks = computed(() => {
  const pps = pxPerSec.value;
  const candidates = [100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000];
  const step = candidates.find((s) => (s / 1000) * pps >= 70) ?? 300000;
  const windowMs = windowSec.value * 1000;
  const start = Math.floor(viewStartMs.value / step) * step;
  const ticks: Array<{ t: number; left: number; label: string }> = [];
  for (let t = start; t <= viewStartMs.value + windowMs + step; t += step) {
    if (t < 0) continue;
    ticks.push({ t, left: (t / 1000) * pps, label: formatMsShort(t) });
  }
  return ticks;
});

/** 剪辑删除区遮罩（源视频时间，仅视觉提示） */
const clipMasks = computed(() =>
  (props.clipRanges ?? []).map(([s, e]) => ({
    left: (s / 1000) * pxPerSec.value,
    width: Math.max(2, ((e - s) / 1000) * pxPerSec.value),
  })),
);

const selectedInfo = computed(() => {
  const i = selectedId.value;
  if (i === null || !workingLines.value[i]) return "";
  const [t, text] = workingLines.value[i];
  return `第 ${i + 1}/${workingLines.value.length} 句 · ${formatMsFull(t)} · ${text}`;
});

/** 当前歌词预览行（activeIndex 驱动：仅播放头跨句/表变更时重算） */
type PreviewRow = { i: number; time: string; text: string };

function makePreviewRow(i: number): PreviewRow {
  const line = workingLines.value[i];
  if (!line) return { i, time: "--:--", text: "" };
  return { i, time: formatMsShort(line[0]), text: line[1] };
}

const previewCurrentRow = computed<PreviewRow | null>(() => {
  const idx = activeIndex.value;
  return idx >= 0 && idx < workingLines.value.length ? makePreviewRow(idx) : null;
});

/** 从 from 开始沿 step 方向找最近的非空文本行（跳过合并歌词后遗留的空行） */
function findPreviewRow(from: number, step: -1 | 1): PreviewRow | null {
  const lines = workingLines.value;
  for (let i = from; i >= 0 && i < lines.length; i += step) {
    if (lines[i][1].trim()) return makePreviewRow(i);
  }
  return null;
}

const previewPrevRow = computed<PreviewRow | null>(() => findPreviewRow(activeIndex.value - 1, -1));

const previewNextRow = computed<PreviewRow | null>(() => {
  // 播放头在第一句之前时，从第一句开始找
  const start = activeIndex.value < 0 ? 0 : activeIndex.value + 1;
  return findPreviewRow(start, 1);
});

/**
 * 预览当前行的逐字渲染数据：资格不满足（普通模式 / 行级文档 / 行数不齐 /
 * 文本未归并 / 空行）→ null，模板回退为纯文本展示。
 */
const karaokeCurrent = computed(() => {
  const idx = activeIndex.value;
  const line = eligibleWordLine(idx);
  if (!line) return null;
  return { words: line.words, lineIndex: idx };
});

function cloneLines(lines: Lyrics): Lyrics {
  return lines.map(([t, s]): [number, string] => [t, s]);
}

/** 父级基线变化（如外部整表重建）时同步本地工作副本；拖拽中跳过并记账 */
watch(
  () => props.lines,
  (val) => {
    if (drag.active) {
      resyncPending = true;
      return;
    }
    workingLines.value = cloneLines(val);
  },
);

function syncPlayheadDom() {
  const el = playheadEl.value;
  if (el) {
    const x = ((displayTimeMs - viewStartMs.value) / 1000) * pxPerSec.value;
    el.style.transform = `translate3d(${x}px, 0, 0)`;
  }
  syncWordPlayheadDom();
}

/**
 * 行内子时间轴播放指针：仅在播放指针落在选中行内时可见并同步；
 * 越界时把指针移出可视区，由头部提示「播放指针不在行内」。
 * wordInLine 仅在跨越行边界时写一次（rAF 每帧不写响应式）。
 */
function syncWordPlayheadDom() {
  const el = wordPlayheadEl.value;
  const wp = wordPanel.value;
  if (!el || !wp) {
    if (wordInLine.value) wordInLine.value = false;
    return;
  }
  const inLine = displayTimeMs >= wp.startAbs && displayTimeMs < wp.endAbs;
  if (inLine !== wordInLine.value) wordInLine.value = inLine;
  const transform = inLine
    ? `translate3d(${wp.span > 0 ? ((displayTimeMs - wp.startAbs) / wp.span) * wordTrackW.value : 0}px, 0, 0)`
    : "translate3d(-9999px, 0, 0)";
  // 逐帧调用：仅位移变化时写 DOM
  if (el.style.transform !== transform) el.style.transform = transform;
}

function writeStatusTime() {
  const el = timeEl.value;
  if (!el) return;
  // 逐帧调用：内容未变时不写 DOM，避免无谓的行内布局失效
  const text = formatMsFull(displayTimeMs);
  if (el.textContent !== text) el.textContent = text;
}

/** 二分查找当前时间所在行（workingLines 按时间升序，邻接夹紧保证） */
function findActiveIndex(tMs: number): number {
  const lines = workingLines.value;
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid][0] <= tMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function updateActiveIndex() {
  const idx = findActiveIndex(displayTimeMs);
  if (idx !== activeIndex.value) activeIndex.value = idx;
  updateActiveWord(idx);
  syncSelectedToPlayhead(idx);
}

/**
 * 选中行跟随播放指针：仅在播放时间真正变化时应用——行表重排/拖拽提交
 * 不改变播放时间，不应抢走用户刚选中的行；手动点击选行也保持到指针下次移动。
 */
function syncSelectedToPlayhead(idx: number) {
  if (!followSelectedLine.value) return;
  if (displayTimeMs === lastFollowTimeMs) return;
  lastFollowTimeMs = displayTimeMs;
  // 拖拽/平移期间不抢选中行，避免字块拖拽中途切换目标行
  if (wordDrag.active || drag.active || pan.active) return;
  if (idx < 0 || selectedId.value === idx) return;
  selectedId.value = idx;
  emit("select", idx);
}

watch(followSelectedLine, (on) => {
  if (!on) return;
  // 开启时立即对齐当前播放头所在行（暂停状态下也生效）
  lastFollowTimeMs = Number.NaN;
  updateActiveIndex();
});

/**
 * 行 i 的逐字资格：逐字模式、数据齐、行数与时间轴对齐、文本一致。
 * 文本不一致（框内已改但未归并的行）回退纯文本展示，高亮与行内面板同时停用。
 */
function eligibleWordLine(i: number): WordLyricLine | null {
  const wl = props.wordLines;
  const lines = workingLines.value;
  if (!props.enhanced || !wl) return null;
  if (i < 0 || i >= lines.length || wl.length !== lines.length) return null;
  const line = wl[i];
  if (!line || !line.words.length || line.text !== lines[i][1]) return null;
  return line;
}

/**
 * 逐字高亮：行锚定换算（绝对时间 = 时间轴行 start + 词相对 offset），
 * 色块被拖动时高亮随块走（所见即所得），行级写回归并后与导出真值收敛。
 * 门控写入：仅词切换时更新 ref，rAF 每帧只读不写（响应式红线）。
 */
function updateActiveWord(idx: number) {
  const line = eligibleWordLine(idx);
  if (!line) {
    if (activeWordIndex.value !== -1) activeWordIndex.value = -1;
    return;
  }
  const anchor = workingLines.value[idx][0] - line.startMs;
  let j = -1;
  const words = line.words;
  for (let k = 0; k < words.length; k++) {
    if (anchor + words[k].startMs <= displayTimeMs) j = k;
    else break;
  }
  if (j !== activeWordIndex.value) activeWordIndex.value = j;
}

watch([viewStartMs, pxPerSec], syncPlayheadDom);

// 时间表被整体改写（commit/整体偏移/重同步）后，播放指针所在的行可能变化，重算活跃行
watch(workingLines, updateActiveIndex);

// 字级时间被改写（行内面板微调/行级写回/撤销）后刷新高亮与字词选中
watch(
  () => props.wordLines,
  () => {
    updateActiveWord(activeIndex.value);
  },
);

watch(selectedId, () => {
  selectedWordId.value = null;
});

function seekTo(ms: number) {
  // 时长已知时钳到 [0, 时长]：浏览器 seek 不会超过 duration，放任虚拟指针
  // 越过会造成「页面指针在走、浏览器播放已暂停」的错位
  const max = durationMs.value > 0 ? durationMs.value : Number.MAX_SAFE_INTEGER;
  displayTimeMs = Math.min(Math.max(0, ms), max);
  syncPlayheadDom();
  writeStatusTime();
  updateActiveIndex();
  if (video) {
    const target = displayTimeMs / 1000;
    // 与 clip.vue 一致：rAF 内执行 seek，避免阻塞事件处理
    requestAnimationFrame(() => {
      if (video) video.currentTime = target;
    });
  }
}

/**
 * 行 i 的上界：邻接下一句 start；末行不越过歌曲结束（时长未知时不限制）。
 * 末行已越过时长（历史数据/时长变化）时以当前位置为上界——不再继续右移，但可拖回。
 */
function lineMax(i: number, lines: Lyrics): number {
  if (i < lines.length - 1) return lines[i + 1][0];
  return durationMs.value > 0 ? Math.max(lines[i][0], durationMs.value) : Number.MAX_SAFE_INTEGER;
}

function clampLine(i: number, t: number, lines: Lyrics): number {
  const min = i > 0 ? lines[i - 1][0] : 0;
  const max = lineMax(i, lines);
  return Math.min(Math.max(t, min), max);
}

function emitCommit() {
  emit(
    "commit",
    workingLines.value.map(([t, s]): [number, string] => [t, s]),
  );
}

function replaceLine(i: number, t: number) {
  workingLines.value = workingLines.value.map((l, idx): [number, string] =>
    idx === i ? [t, l[1]] : [l[0], l[1]],
  );
  emitCommit();
}

function onBlockMouseDown(e: MouseEvent, i: number) {
  if (e.button !== 0) return;
  const line = workingLines.value[i];
  if (!line) return;
  e.preventDefault();
  const el = e.currentTarget as HTMLElement;
  drag.active = true;
  drag.moved = false;
  drag.index = i;
  drag.startClientX = e.clientX;
  drag.startMs = line[0];
  drag.lastT = line[0];
  drag.blockEl = el;
  drag.timeEl = el.querySelector(".lt-block-time");
  selectedId.value = i;
  document.addEventListener("mousemove", onDocMouseMove);
  document.addEventListener("mouseup", onDocMouseUp);
}

function applyDrag(clientX: number) {
  const i = drag.index;
  const lines = workingLines.value;
  if (i < 0 || i >= lines.length || !drag.blockEl) return;
  const deltaPx = clientX - drag.startClientX;
  if (Math.abs(deltaPx) > MOVE_THRESHOLD_PX) drag.moved = true;
  const min = i > 0 ? lines[i - 1][0] : 0;
  const max = lineMax(i, lines);
  let t = drag.startMs + (deltaPx / pxPerSec.value) * 1000;
  // 磁吸播放头（目标须在邻接边界内才吸附）
  if (Math.abs(t - displayTimeMs) < SNAP_MS && displayTimeMs >= min && displayTimeMs <= max) {
    t = displayTimeMs;
  }
  t = Math.min(Math.max(t, min), max);
  drag.lastT = t;
  // 拖拽中只直写该块样式，不改响应式数组
  drag.blockEl.style.left = `${(t / 1000) * pxPerSec.value}px`;
  if (drag.timeEl) drag.timeEl.textContent = formatMsShort(t);
}

function applyPan(clientX: number) {
  const deltaPx = clientX - pan.startClientX;
  if (Math.abs(deltaPx) > MOVE_THRESHOLD_PX) pan.moved = true;
  setViewStart(pan.startView - (deltaPx / pxPerSec.value) * 1000);
}

function onBodyMouseDown(e: MouseEvent) {
  if (e.button !== 0 || drag.active) return;
  pan.active = true;
  pan.moved = false;
  pan.startClientX = e.clientX;
  pan.startView = viewStartMs.value;
  document.addEventListener("mousemove", onDocMouseMove);
  document.addEventListener("mouseup", onDocMouseUp);
}

/** 滚动条滑块拖拽：像素位移按「轨道宽 / 内容总长」换算为时间平移 */
function onScrollbarThumbDown(e: MouseEvent) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  scrollbar.active = true;
  scrollbar.startClientX = e.clientX;
  scrollbar.startView = viewStartMs.value;
  document.addEventListener("mousemove", onDocMouseMove);
  document.addEventListener("mouseup", onDocMouseUp);
}

function applyScrollbar(clientX: number) {
  const track = scrollTrackEl.value;
  if (!track) return;
  const rect = track.getBoundingClientRect();
  const deltaMs = ((clientX - scrollbar.startClientX) / rect.width) * contentTotalMs.value;
  setViewStart(scrollbar.startView + deltaMs);
}

/** 点击轨道空白处：视口中心跳到点击位置 */
function onScrollbarTrackDown(e: MouseEvent) {
  if (e.button !== 0 || !scrollTrackEl.value) return;
  const rect = scrollTrackEl.value.getBoundingClientRect();
  const ratio = (e.clientX - rect.left) / rect.width;
  setViewStart(ratio * contentTotalMs.value - (windowSec.value * 1000) / 2);
}

function onDocMouseMove(e: MouseEvent) {
  // 事件派发后同步捕获坐标，rAF 内消费（勿展开原生 MouseEvent，会丢失 clientX）
  pendingClientX = e.clientX;
  if (docRafId) cancelAnimationFrame(docRafId);
  docRafId = requestAnimationFrame(() => {
    docRafId = 0;
    if (wordDrag.active) applyWordDrag(pendingClientX);
    else if (drag.active) applyDrag(pendingClientX);
    else if (pan.active) applyPan(pendingClientX);
    else if (scrollbar.active) applyScrollbar(pendingClientX);
  });
}

function onDocMouseUp(e: MouseEvent) {
  if (docRafId) {
    cancelAnimationFrame(docRafId);
    docRafId = 0;
  }
  document.removeEventListener("mousemove", onDocMouseMove);
  document.removeEventListener("mouseup", onDocMouseUp);

  if (wordDrag.active) {
    const i = wordDrag.lineIndex;
    const j = wordDrag.index;
    const moved = wordDrag.moved;
    const target = wordDrag.lastMs;
    const line = eligibleWordLine(i);
    const row = workingLines.value[i];
    wordDrag.active = false;
    wordDragPreviewMs.value = null;
    if (moved) {
      // 提交后父级同步词级时间；清预览与 prop 更新在同一渲染周期内完成
      applyWordTime(i, j, target);
    } else if (seekOnClick.value && line && row && line.words[j]) {
      // 未拖动视为点击：选中已在 mousedown 完成，按选项跳转播放指针
      seekTo(row[0] + (line.words[j].startMs - line.startMs));
    }
  } else if (drag.active) {
    const i = drag.index;
    if (drag.moved) {
      applyDrag(e.clientX);
      replaceLine(i, drag.lastT);
    } else {
      // 未超过阈值视为点击：是否跳转播放指针由「点击跳转指针」选项控制；
      // 选中（selectedId/文本同步）不受该选项影响，始终执行
      if (seekOnClick.value) seekTo(drag.startMs);
    }
    selectedId.value = i;
    // 选中行变化 → 通知父级同步左侧文本面板（点击与拖拽松手均触发一次）
    emit("select", i);
    drag.active = false;
    drag.blockEl = null;
    drag.timeEl = null;
  } else if (pan.active) {
    // 先结束平移态再 seek：否则「选中行跟随指针」的拖拽守卫会拦截这次选中
    const wasClick = !pan.moved;
    pan.active = false;
    if (wasClick && bodyEl.value) {
      // 空白单击：seek 到光标时间
      const rect = bodyEl.value.getBoundingClientRect();
      const t = viewStartMs.value + ((e.clientX - rect.left) / pxPerSec.value) * 1000;
      seekTo(t);
    }
  } else if (scrollbar.active) {
    scrollbar.active = false;
  }

  if (resyncPending) {
    resyncPending = false;
    workingLines.value = cloneLines(props.lines);
  }
}

function onWheel(e: WheelEvent) {
  const body = bodyEl.value;
  if (!body) return;
  const rect = body.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const tAnchor = viewStartMs.value + (x / pxPerSec.value) * 1000;
  const factor = e.deltaY > 0 ? 1.25 : 0.8;
  windowSec.value = Math.min(120, Math.max(5, windowSec.value * factor));
  // 缩放后保持锚点时间仍在光标下
  setViewStart(tAnchor - (x / pxPerSec.value) * 1000);
}

function setWindowSec(sec: number) {
  const center = viewStartMs.value + (windowSec.value * 1000) / 2;
  windowSec.value = sec;
  setViewStart(center - (sec * 1000) / 2);
}

function togglePlay() {
  if (!video) {
    Message.info("未检测到宿主播放器");
    return;
  }
  if (isPlaying.value) {
    video.pause();
  } else {
    video.play().catch((err) => {
      console.error("视频播放失败:", err);
    });
  }
}

function requireSelection(): number | null {
  const i = selectedId.value;
  if (i === null || !workingLines.value[i]) {
    Message.info("请先点击选择歌词行");
    return null;
  }
  return i;
}

function nudgeSelected(deltaMs: number) {
  const i = requireSelection();
  if (i === null) return;
  const t = clampLine(i, workingLines.value[i][0] + deltaMs, workingLines.value);
  replaceLine(i, t);
}

function alignSelectedToPlayhead() {
  const i = requireSelection();
  if (i === null) return;
  const t = clampLine(i, displayTimeMs, workingLines.value);
  replaceLine(i, t);
}

/** 选中行的逐字数据（资格不满足 → null，行内面板整体隐藏） */
const stripLine = computed(() =>
  selectedId.value === null ? null : eligibleWordLine(selectedId.value),
);

/**
 * 行内可视化子时间轴：只展示选中行，坐标按「本行时长」自适应铺满，
 * 与主时间轴同宽但使用独立比例（一句通常只有几秒）。
 * 词块按「到下一个词开始」延伸；拖拽预览时用 wordDragPreviewMs 覆盖该词起点，
 * 使前一个词的右缘同步跟随。
 */
const wordPanel = computed(() => {
  const i = selectedId.value;
  if (i === null) return null;
  const line = stripLine.value;
  const row = workingLines.value[i];
  if (!line || !row) return null;
  const startAbs = row[0];
  // enhancedLrc 帧 → 时间轴帧：绝对时间 = 行 start + 词相对 offset
  const anchor = startAbs - line.startMs;
  let endAbs = lineMax(i, workingLines.value);
  if (i === workingLines.value.length - 1 && durationMs.value <= startAbs) {
    // 时长未知/已越过：末行以最后一个字的结束（至少 200ms）为面板右缘，
    // 否则 MAX_SAFE_INTEGER 会把所有字块压成 0 宽
    const last = line.words[line.words.length - 1];
    endAbs = Math.max(anchor + last.startMs + Math.max(last.durMs, 200), startAbs + 1000);
  }
  const span = Math.max(1, endAbs - startAbs);
  const points = line.words.map((w, j) => {
    // 先无条件读取 ref，保证 computed 依赖它（wordDrag 为普通对象不参与追踪）
    const previewMs = wordDragPreviewMs.value;
    const startMs =
      wordDrag.active && wordDrag.index === j && previewMs !== null ? previewMs : w.startMs;
    return { j, text: w.text, startMs, abs: anchor + startMs };
  });
  const words = points.map((w, j) => {
    const nextAbs = j + 1 < points.length ? points[j + 1].abs : endAbs;
    const leftMs = Math.min(Math.max(w.abs, startAbs), endAbs);
    const rightMs = Math.max(Math.min(nextAbs, endAbs), leftMs);
    return {
      ...w,
      time: formatMsFull(w.abs),
      leftPct: ((leftMs - startAbs) / span) * 100,
      widthPct: ((rightMs - leftMs) / span) * 100,
    };
  });
  return { i, line, startAbs, endAbs, span, anchor, words };
});

/** 行内标尺：相对本行开始，选使刻度间距 ≥60px 的档位 */
const wordRulerTicks = computed(() => {
  const wp = wordPanel.value;
  if (!wp || wordTrackW.value <= 0) return [];
  const candidates = [50, 100, 200, 250, 500, 1000, 2000, 5000];
  const step = candidates.find((s) => (s / wp.span) * wordTrackW.value >= 60) ?? 5000;
  const digits = step % 1000 === 0 ? 1 : step % 100 === 0 ? 1 : 2;
  const ticks: Array<{ t: number; leftPct: number; label: string }> = [];
  for (let rel = 0; rel <= wp.span + step; rel += step) {
    ticks.push({
      t: wp.startAbs + rel,
      leftPct: (rel / wp.span) * 100,
      label: `+${(rel / 1000).toFixed(digits)}s`,
    });
  }
  return ticks;
});

/** 头部信息：选中字序号 + 绝对开始时间（拖拽中随预览实时变化） */
const selectedWordInfo = computed(() => {
  const wp = wordPanel.value;
  const j = selectedWordId.value;
  if (!wp || j === null || !wp.words[j]) return "未选中字";
  const w = wp.words[j];
  return `第 ${j + 1}/${wp.words.length} 字 · ${w.time}`;
});

// 字级数据变化（换源/撤销/归并）后选中词可能越界，直接清空避免微调写错字
watch(stripLine, (line) => {
  if (selectedWordId.value !== null && (!line || !line.words[selectedWordId.value])) {
    selectedWordId.value = null;
  }
});

/**
 * 字词可调范围（enhancedLrc 帧）：行内邻接，首词 ≥ 行 start，
 * 末词 ≤ 下一行 start（时长未知时为 MAX）。
 */
function wordClampRange(i: number, j: number, line: WordLyricLine): { min: number; max: number } {
  const wl = props.wordLines;
  const words = line.words;
  const nextLineStart =
    wl && i + 1 < wl.length
      ? wl[i + 1].startMs
      : durationMs.value > 0
        ? durationMs.value
        : Number.MAX_SAFE_INTEGER;
  return {
    min: j === 0 ? line.startMs : words[j - 1].startMs,
    max: j < words.length - 1 ? words[j + 1].startMs : nextLineStart,
  };
}

/** 字词邻接夹紧后写回父级；返回是否真正提交（拖拽据此决定是否保留预览） */
function applyWordTime(i: number, j: number, target: number): boolean {
  // 按行号取数而非当前选中行：拖拽期间选中行变化也不会写错行
  const line = eligibleWordLine(i);
  if (!line || !props.wordLines || !line.words[j]) return false;
  const words = line.words.map((w): WordTiming => ({ ...w }));
  const { min, max } = wordClampRange(i, j, line);
  const t = Math.min(Math.max(Math.round(target), min), max);
  if (t === words[j].startMs) {
    Message.info("已到达边界");
    return false;
  }
  words[j].startMs = t;
  emit("commitWords", i, words);
  return true;
}

function nudgeWord(deltaMs: number) {
  const i = requireSelection();
  if (i === null) return;
  const j = selectedWordId.value;
  const line = eligibleWordLine(i);
  if (j === null || !line || !line.words[j]) {
    Message.info("请先点击选择字词");
    return;
  }
  applyWordTime(i, j, line.words[j].startMs + deltaMs);
}

function alignWordToPlayhead() {
  const i = requireSelection();
  if (i === null) return;
  const j = selectedWordId.value;
  const line = eligibleWordLine(i);
  if (j === null || !line || !line.words[j]) {
    Message.info("请先点击选择字词");
    return;
  }
  // 播放指针（时间轴帧）→ 字词（enhancedLrc 帧）：行级写回后两帧重合，此式仍通用
  const target = line.startMs + (displayTimeMs - workingLines.value[i][0]);
  applyWordTime(i, j, target);
}

function onWordBlockMouseDown(e: MouseEvent, j: number) {
  if (e.button !== 0) return;
  const i = selectedId.value;
  const line = stripLine.value;
  if (i === null || !line) return;
  e.preventDefault();
  e.stopPropagation();
  selectedWordId.value = j;
  wordDrag.active = true;
  wordDrag.moved = false;
  wordDrag.index = j;
  wordDrag.lineIndex = i;
  wordDrag.startClientX = e.clientX;
  wordDrag.startMs = line.words[j].startMs;
  wordDrag.lastMs = line.words[j].startMs;
  wordDragPreviewMs.value = line.words[j].startMs;
  document.addEventListener("mousemove", onDocMouseMove);
  document.addEventListener("mouseup", onDocMouseUp);
}

function applyWordDrag(clientX: number) {
  const i = wordDrag.lineIndex;
  const line = eligibleWordLine(i);
  const wp = wordPanel.value;
  if (!line || !wp || wp.i !== i || wordDrag.index < 0 || wordTrackW.value <= 0) return;
  const j = wordDrag.index;
  const range = wordClampRange(i, j, line);
  const deltaPx = clientX - wordDrag.startClientX;
  if (Math.abs(deltaPx) > MOVE_THRESHOLD_PX) wordDrag.moved = true;
  // 行内面板铺满本行时长：像素位移按面板宽度换算为毫秒（与显示比例一致）
  let t = wordDrag.startMs + (deltaPx / wordTrackW.value) * wp.span;
  // 与主时间轴一致：距播放指针 SNAP_MS 内磁吸（目标须在可调范围内）
  const playheadInFrame = displayTimeMs - wp.anchor;
  if (
    Math.abs(t - playheadInFrame) < SNAP_MS &&
    playheadInFrame >= range.min &&
    playheadInFrame <= range.max
  ) {
    t = playheadInFrame;
  }
  t = Math.min(Math.max(t, range.min), range.max);
  wordDrag.lastMs = Math.round(t);
  wordDragPreviewMs.value = wordDrag.lastMs;
}

/** 行内空白处点击：把播放指针移到本行内的对应时间（与主时间轴空白点击一致） */
function onWordTrackMouseDown(e: MouseEvent) {
  if (e.button !== 0) return;
  const wp = wordPanel.value;
  const track = wordTrackEl.value;
  if (!wp || !track) return;
  e.preventDefault();
  const rect = track.getBoundingClientRect();
  if (rect.width <= 0) return;
  const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
  seekTo(wp.startAbs + ratio * wp.span);
}

// 行内面板出现/消失时接上尺寸观察，驱动标尺与播放指针像素换算
watch(wordTrackEl, (el, oldEl) => {
  if (oldEl) resizeObserver?.unobserve(oldEl);
  if (el) {
    if (resizeObserver) resizeObserver.observe(el);
    wordTrackW.value = el.clientWidth;
  } else {
    wordTrackW.value = 0;
  }
});

watch(wordTrackW, syncWordPlayheadDom);

// 选中行 / 行表 / 逐字数据 / 时长变化后，等 DOM 更新完再同步行内播放指针
watch([selectedId, workingLines, () => props.wordLines, durationMs], () =>
  nextTick(syncWordPlayheadDom),
);

/**
 * 整体偏移统一入口：钳制到歌曲范围后整表平移，成功应用返回 true。
 * 快捷按钮与自定义输入共用此逻辑，保证边界钳制/提示完全一致。
 */
function applyShiftMs(requested: number): boolean {
  const lines = workingLines.value;
  if (!lines.length) return false;

  // 溢出检查：整体平移必须让整表留在 [0, 歌曲结束] 内。
  // 钳制的是「统一 delta」而不是逐行 Math.max——逐行钳制会让出界行堆叠在 0、破坏行距。
  const minDelta = -lines[0][0]; // 首句最早对齐 00:00（表有序 → 全表 ≥0）
  // 末句上界地板为 0：歌词已超出视频时长时（在线整首歌词 vs 短视频/片段），
  // 不地板的 maxDelta 为负——Math.min 会把正向请求钳成负 delta（info 显示
  // 「-xxx 秒」并整表倒退），且 deltaMs 恒≠0 绕过下方边界拒绝，表现为
  // 触碰边界不回退。地板到 0 后区间 [minDelta, maxDelta] 恒非空、
  // 钳制结果与请求同号：超长歌词只允许往回收，不允许继续右移。
  const maxDelta =
    durationMs.value > 0
      ? Math.max(0, durationMs.value - lines[lines.length - 1][0])
      : Number.MAX_SAFE_INTEGER;
  const deltaMs = Math.min(Math.max(requested, minDelta), maxDelta);

  if (deltaMs !== requested) {
    if (deltaMs === 0) {
      Message.warning("已到达歌曲边界，无法继续偏移");
      return false;
    }
    Message.info(`偏移超出歌曲范围，已调整为 ${(deltaMs / 1000).toFixed(3)} 秒`);
  }

  workingLines.value = lines.map(([t, s]): [number, string] => [t + deltaMs, s]);
  // 整体位移由父级从表上逐行推导写回逐字歌词（syncEnhancedLrcFromTimeline）
  emitCommit();
  return true;
}

function applyShiftAll() {
  const raw = shiftInput.value.trim();
  const sec = Number(raw);
  if (!raw || !Number.isFinite(sec) || sec === 0) {
    Message.warning("请输入偏移秒数，如 0.5 或 -0.3");
    return;
  }
  if (applyShiftMs(Math.round(sec * 1000))) {
    shiftInput.value = "";
  }
}

/** 快捷整体偏移（±1s）：点击即生效，保留自定义输入框内容 */
function quickShift(deltaMs: number) {
  applyShiftMs(deltaMs);
}

/** 播放头 rAF 循环：仅播放中运行；每帧只直写 transform/文本 + 条件性 activeIndex */
function playheadTick() {
  playheadRafId = 0;
  if (!video || video.paused) {
    isPlaying.value = false;
    return;
  }
  displayTimeMs = video.currentTime * 1000;
  syncPlayheadDom();
  writeStatusTime();
  updateActiveIndex();
  maybeFollow();
  playheadRafId = requestAnimationFrame(playheadTick);
}

function startPlayheadLoop() {
  if (playheadRafId) return;
  playheadRafId = requestAnimationFrame(playheadTick);
}

function stopPlayheadLoop() {
  if (playheadRafId) {
    cancelAnimationFrame(playheadRafId);
    playheadRafId = 0;
  }
}

function maybeFollow() {
  if (!followPlayhead.value || drag.active || pan.active || trackW.value <= 0) return;
  const x = ((displayTimeMs - viewStartMs.value) / 1000) * pxPerSec.value;
  if (x > trackW.value * 0.8 || (x < trackW.value * 0.1 && displayTimeMs > 1000)) {
    setViewStart(displayTimeMs - ((trackW.value * 0.2) / pxPerSec.value) * 1000);
  }
}

function handlePlay() {
  isPlaying.value = true;
  startPlayheadLoop();
}

function handlePause() {
  isPlaying.value = false;
  stopPlayheadLoop();
  if (video) {
    displayTimeMs = video.currentTime * 1000;
    syncPlayheadDom();
    writeStatusTime();
    updateActiveIndex();
  }
}

function handleEnded() {
  isPlaying.value = false;
  stopPlayheadLoop();
}

/** 时长同步：mounted 时元数据可能未就绪（duration 为 NaN），此后由事件补写，
 * 否则 applyShiftAll 的歌曲结束边界会静默缺失（maxDelta 恒为 MAX） */
function handleDurationChange() {
  if (!video) return;
  durationMs.value = Number.isFinite(video.duration) ? video.duration * 1000 : 0;
}

onMounted(() => {
  video = document.querySelector(`.bpx-player-video-wrap video`);
  if (video) {
    hasVideo.value = true;
    handleDurationChange();
    displayTimeMs = video.currentTime * 1000;
    video.addEventListener("play", handlePlay);
    video.addEventListener("pause", handlePause);
    video.addEventListener("ended", handleEnded);
    video.addEventListener("loadedmetadata", handleDurationChange);
    video.addEventListener("durationchange", handleDurationChange);
    if (!video.paused) {
      isPlaying.value = true;
      startPlayheadLoop();
    }
  }

  if (trackEl.value && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const w = entry.contentRect.width;
        if (entry.target === trackEl.value) trackW.value = w;
        else if (entry.target === wordTrackEl.value) wordTrackW.value = w;
      }
    });
    resizeObserver.observe(trackEl.value);
    if (wordTrackEl.value) resizeObserver.observe(wordTrackEl.value);
  } else if (trackEl.value) {
    trackW.value = trackEl.value.clientWidth;
    if (wordTrackEl.value) wordTrackW.value = wordTrackEl.value.clientWidth;
  }

  // 初始视口对准第一句附近
  const first = workingLines.value[0]?.[0] ?? 0;
  setViewStart(first > 0 ? first - 2000 : 0);
  syncPlayheadDom();
  writeStatusTime();
  updateActiveIndex();
});

onUnmounted(() => {
  stopPlayheadLoop();
  if (docRafId) {
    cancelAnimationFrame(docRafId);
    docRafId = 0;
  }
  document.removeEventListener("mousemove", onDocMouseMove);
  document.removeEventListener("mouseup", onDocMouseUp);
  if (video) {
    video.removeEventListener("play", handlePlay);
    video.removeEventListener("pause", handlePause);
    video.removeEventListener("ended", handleEnded);
    video.removeEventListener("loadedmetadata", handleDurationChange);
    video.removeEventListener("durationchange", handleDurationChange);
    video = null;
  }
  resizeObserver?.disconnect();
  resizeObserver = null;
  drag.active = false;
  pan.active = false;
  scrollbar.active = false;
  wordDrag.active = false;
  wordDragPreviewMs.value = null;
});
</script>

<template>
  <div class="lyrics-timeline">
    <UiAlert v-if="enhanced" type="warning" style="margin-bottom: 8px">
      逐字歌词模式：行级拖拽 /
      整体偏移会同步平移该句的行级与全部字级时间（保持句内相对间隔）；字级微调请选中行后，在下方「逐字微调」行内时间轴上拖动字块（播放指针在行内时自动同步）。导出逐字时间以
      Enhanced LRC 为准，「撤销」可整体回滚。
    </UiAlert>
    <UiAlert v-if="!hasVideo" type="warning" style="margin-bottom: 8px">
      未检测到宿主播放器，无法试听；时间轴仍可编辑。
    </UiAlert>

    <div class="lt-toolbar">
      <UiButton
        size="small"
        :type="isPlaying ? 'primary' : 'outline'"
        :disabled="!hasVideo"
        @click="togglePlay"
      >
        {{ isPlaying ? "⏸ 暂停" : "▶ 播放" }}
      </UiButton>
      <span class="lt-label">窗口</span>
      <UiButton
        v-for="w in WINDOW_PRESETS"
        :key="w"
        size="small"
        :type="Math.abs(windowSec - w) < 0.5 ? 'primary' : 'outline'"
        @click="setWindowSec(w)"
      >
        {{ w }}s
      </UiButton>
      <UiCheckbox v-model="followPlayhead">跟随播放指针</UiCheckbox>
      <UiCheckbox
        v-model="seekOnClick"
        title="开启后，点击时间块会将播放指针跳到该块的开始时间；关闭后点击仅选中该块（不影响跟随播放指针）"
      >
        点击跳转指针
      </UiCheckbox>
      <UiCheckbox
        v-model="followSelectedLine"
        title="开启后，播放指针移动时自动选中其所在行，行内可视化调节面板随之切换到该行"
      >
        选中行跟随指针
      </UiCheckbox>
      <span class="lt-divider"></span>
      <span class="lt-label">整体偏移(秒)</span>
      <UiInput
        v-model="shiftInput"
        style="width: 90px"
        placeholder="如 -0.3"
        @keyup.enter="applyShiftAll"
      />
      <UiButton size="small" @click="applyShiftAll">应用</UiButton>
      <UiButton size="small" title="整表向前移动 1 秒（点击即生效）" @click="quickShift(-1000)">
        −1s
      </UiButton>
      <UiButton size="small" title="整表向后移动 1 秒（点击即生效）" @click="quickShift(1000)">
        +1s
      </UiButton>
      <span class="lt-divider"></span>
      <UiButton
        size="small"
        :disabled="selectedId === null"
        title="将选中行的开始时间设为播放指针当前所在的时间点"
        @click="alignSelectedToPlayhead"
      >
        对齐到播放指针
      </UiButton>
      <UiButton size="small" :disabled="selectedId === null" @click="nudgeSelected(-100)">
        −100ms
      </UiButton>
      <UiButton size="small" :disabled="selectedId === null" @click="nudgeSelected(100)">
        +100ms
      </UiButton>
      <UiButton
        size="small"
        :disabled="!dirty"
        title="撤销所有时间轴编辑（含整体偏移、逐字微调与左面板文本改动），恢复到编辑前的原始状态"
        @click="emit('reset')"
      >
        撤销
      </UiButton>
    </div>

    <div
      v-if="workingLines.length"
      ref="bodyEl"
      class="lt-body"
      @mousedown="onBodyMouseDown"
      @wheel.prevent="onWheel"
    >
      <div class="lt-ruler">
        <div class="lt-layer" :style="{ transform: `translateX(${-panX}px)` }">
          <div
            v-for="tick in rulerTicks"
            :key="tick.t"
            class="lt-tick"
            :style="{ left: tick.left + 'px' }"
          >
            <span class="lt-tick-label">{{ tick.label }}</span>
          </div>
        </div>
      </div>
      <div ref="trackEl" class="lt-track">
        <div class="lt-layer lt-viewport" :style="{ transform: `translateX(${-panX}px)` }">
          <div
            v-for="mask in clipMasks"
            :key="'mask-' + mask.left"
            class="lt-clip-mask"
            :style="{ left: mask.left + 'px', width: mask.width + 'px' }"
          ></div>
          <div
            v-for="row in visibleRows"
            :key="row.i"
            class="lt-block"
            :class="{
              'lt-block-active': activeIndex === row.i,
              'lt-block-selected': selectedId === row.i,
            }"
            :style="{ left: row.left + 'px', width: row.width + 'px' }"
            :title="row.full"
            @mousedown.stop="onBlockMouseDown($event, row.i)"
          >
            <span class="lt-block-time">{{ row.time }}</span>
            <span class="lt-block-text">{{ row.text }}</span>
          </div>
        </div>
      </div>
      <div ref="playheadEl" class="lt-playhead"></div>
    </div>
    <UiAlert v-else type="info">暂无歌词时间轴数据，请先加载歌词。</UiAlert>

    <!-- 横向滚动条：拖动滑块快速平移视口，点击轨道跳页（transform 平移架构下原生 overflow 滚动不可用，手写实现） -->
    <div
      v-if="workingLines.length"
      ref="scrollTrackEl"
      class="lt-scrollbar"
      title="拖动快速平移时间轴，点击轨道跳转"
      @mousedown="onScrollbarTrackDown"
    >
      <div
        class="lt-scrollbar-thumb"
        :style="scrollThumbStyle"
        @mousedown.stop="onScrollbarThumbDown"
      ></div>
    </div>

    <!-- 行内可视化子时间轴：逐字模式 + 选中行时出现，与主时间轴同宽；
         只展示选中行的字块，播放指针在行内时同步，越界给出提示 -->
    <div v-if="wordPanel" class="lt-word-panel">
      <div class="lt-word-header">
        <span class="lt-word-title">逐字微调 · 第 {{ wordPanel.i + 1 }} 句</span>
        <span class="lt-word-selected">{{ selectedWordInfo }}</span>
        <span class="lt-word-hint" :class="{ 'lt-word-hint-out': !wordInLine }">
          {{ wordInLine ? "播放指针在行内" : "播放指针不在行内" }}
        </span>
        <span class="lt-divider"></span>
        <UiButton size="small" :disabled="selectedWordId === null" @click="nudgeWord(-50)">
          −50ms
        </UiButton>
        <UiButton size="small" :disabled="selectedWordId === null" @click="nudgeWord(-10)">
          −10ms
        </UiButton>
        <UiButton size="small" :disabled="selectedWordId === null" @click="nudgeWord(10)">
          +10ms
        </UiButton>
        <UiButton size="small" :disabled="selectedWordId === null" @click="nudgeWord(50)">
          +50ms
        </UiButton>
        <UiButton
          size="small"
          :disabled="selectedWordId === null"
          title="将选中字词的开始时间设为播放指针当前所在的时间点"
          @click="alignWordToPlayhead"
        >
          对齐到播放指针
        </UiButton>
        <span class="lt-divider"></span>
        <UiButton
          size="small"
          :disabled="!dirty"
          title="撤销当前选中行的字级相对位置编辑（不改变行开始时间）"
          @click="emit('resetLine', wordPanel.i)"
        >
          行内撤销
        </UiButton>
      </div>
      <div class="lt-word-ruler">
        <div
          v-for="tick in wordRulerTicks"
          :key="tick.t"
          class="lt-word-tick"
          :style="{ left: tick.leftPct + '%' }"
        >
          <span class="lt-word-tick-label">{{ tick.label }}</span>
        </div>
      </div>
      <div
        ref="wordTrackEl"
        class="lt-word-track"
        title="拖动字块调整该字开始时间；点击空白处跳转播放指针"
        @mousedown="onWordTrackMouseDown"
      >
        <div
          v-for="w in wordPanel.words"
          :key="w.j"
          class="lt-word-block"
          :class="{
            'lt-word-block-selected': selectedWordId === w.j,
            'lt-word-block-sung': wordInLine && activeWordIndex === w.j,
            'lt-word-block-dragging': wordDragPreviewMs !== null && selectedWordId === w.j,
          }"
          :style="{ left: w.leftPct + '%', width: w.widthPct + '%' }"
          :title="`${w.time} ${w.text}`"
          @mousedown.stop="onWordBlockMouseDown($event, w.j)"
        >
          <span class="lt-word-block-text">{{ w.text || "♪" }}</span>
        </div>
        <div ref="wordPlayheadEl" class="lt-word-playhead"></div>
      </div>
    </div>

    <!-- 当前歌词预览：跟随播放指针所在句（上一句/当前句/下一句），点击任意行跳转试听。
         固定行高 + 单行省略，行切换与左面板开合引起的宽度变化都不造成布局抖动 -->
    <div
      v-if="workingLines.length"
      class="lt-preview"
      title="跟随播放指针的当前歌词，点击可跳转试听"
    >
      <div
        v-if="previewPrevRow"
        class="lt-preview-row lt-preview-prev"
        @click="previewPrevRow && seekTo(workingLines[previewPrevRow.i][0])"
      >
        <span class="lt-preview-time">{{ previewPrevRow.time }}</span>
        <span class="lt-preview-text">{{ previewPrevRow.text || "♪" }}</span>
      </div>
      <div
        class="lt-preview-row lt-preview-current"
        :class="{ 'lt-preview-empty': !previewCurrentRow }"
        @click="previewCurrentRow && seekTo(workingLines[previewCurrentRow.i][0])"
      >
        <template v-if="previewCurrentRow">
          <span class="lt-preview-time">{{ previewCurrentRow.time }}</span>
          <!-- 逐字高亮：资格满足时按词渲染（行锚定，随色块/写回联动），否则回退纯文本 -->
          <span v-if="karaokeCurrent && previewCurrentRow.text.trim()" class="lt-preview-text">
            <span
              v-for="(w, j) in karaokeCurrent.words"
              :key="j"
              class="lt-word"
              :class="{ 'lt-word-sung': j <= activeWordIndex }"
              >{{ w.text }}</span
            >
          </span>
          <span
            v-else
            class="lt-preview-text"
            :class="{ 'lt-preview-empty-text': !previewCurrentRow.text.trim() }"
          >
            {{ previewCurrentRow.text.trim() ? previewCurrentRow.text : "（空行）" }}
          </span>
          <span class="lt-preview-index">
            {{ previewCurrentRow.i + 1 }}/{{ workingLines.length }}
          </span>
        </template>
        <template v-else>
          <span class="lt-preview-time">--:--</span>
          <span class="lt-preview-text">尚未播放到歌词</span>
        </template>
      </div>
      <div
        v-if="previewNextRow"
        class="lt-preview-row lt-preview-next"
        @click="previewNextRow && seekTo(workingLines[previewNextRow.i][0])"
      >
        <span class="lt-preview-time">{{ previewNextRow.time }}</span>
        <span class="lt-preview-text">{{ previewNextRow.text || "♪" }}</span>
      </div>
    </div>

    <div class="lt-status">
      <span ref="timeEl" class="lt-status-time">00:00.000</span>
      <span class="lt-status-sel">{{ selectedInfo || "未选中行" }}</span>
      <span class="lt-status-hint">拖动色块调整时间 · 点击试听 · 滚轮缩放 · 拖空白平移</span>
    </div>
  </div>
</template>

<style scoped>
.lyrics-timeline {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}

.lt-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.lt-label {
  font-size: 12px;
  color: var(--color-bili-text-secondary, #666);
  white-space: nowrap;
}

.lt-divider {
  width: 1px;
  height: 16px;
  background: var(--color-bili-border, #e3e5e7);
}

.lt-body {
  position: relative;
  border: 1px solid var(--color-bili-border, #e3e5e7);
  border-radius: 6px;
  background: var(--color-bili-bg, #fff);
  overflow: hidden;
  cursor: grab;
  user-select: none;
}

.lt-body:active {
  cursor: grabbing;
}

.lt-ruler {
  position: relative;
  height: 26px;
  border-bottom: 1px solid var(--color-bili-border, #e3e5e7);
  overflow: hidden;
}

.lt-layer {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  will-change: transform;
}

.lt-tick {
  position: absolute;
  bottom: 0;
  height: 100%;
  border-left: 1px solid var(--color-bili-border, #d0d3d6);
  padding-left: 4px;
}

.lt-tick-label {
  font-size: 10px;
  line-height: 26px;
  color: var(--color-bili-text-muted, #999);
  font-variant-numeric: tabular-nums;
}

.lt-track {
  position: relative;
  height: 88px;
  overflow: hidden;
}

.lt-viewport {
  overflow: visible;
}

.lt-block {
  position: absolute;
  top: 18px;
  height: 52px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 6px;
  /* 块本体不带 padding：border-box 下指定宽度小于 padding+border 时，
     浏览器会把实际占位撑到 padding+border（约 18px），且 overflow 裁剪边界
     是 padding box——近零时长的块会连底色带漏出的文字一起压进下一句。
     左右内边距改由子元素承担（time 的 margin-left / text 的 padding-right），
     块本体因此可真正收缩到仅剩 1px 边框。 */
  background: rgba(0, 174, 236, 0.12);
  border: 1px solid rgba(0, 174, 236, 0.45);
  border-radius: 4px;
  cursor: grab;
  overflow: hidden;
  white-space: nowrap;
  font-size: 12px;
  color: var(--color-bili-text, #18191c);
  transition:
    background 0.15s ease,
    border-color 0.15s ease;
}

.lt-block:hover {
  background: rgba(0, 174, 236, 0.22);
}

.lt-block-active {
  background: rgba(0, 174, 236, 0.3);
  border-color: var(--color-bili-blue, #00aeec);
}

.lt-block-selected {
  outline: 2px solid var(--color-bili-blue, #00aeec);
  outline-offset: 1px;
  z-index: 2;
}

.lt-block-time {
  flex: none;
  /* 替代块本体的左内边距；子元素 margin 不参与父块占位计算 */
  margin-left: 8px;
  font-size: 10px;
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
}

.lt-block-text {
  overflow: hidden;
  text-overflow: ellipsis;
  /* 替代块本体的右内边距，收在自身盒内不影响父块占位 */
  padding-right: 8px;
}

/* 横向滚动条 */
.lt-scrollbar {
  position: relative;
  height: 12px;
  border-radius: 6px;
  overflow: hidden;
  background: rgba(0, 174, 236, 0.08);
  border: 1px solid var(--color-bili-border, #e3e5e7);
  cursor: pointer;
  flex-shrink: 0;
}

.lt-scrollbar-thumb {
  position: absolute;
  top: 1px;
  bottom: 1px;
  min-width: 16px;
  border-radius: 5px;
  background: rgba(0, 174, 236, 0.45);
  cursor: grab;
}

.lt-scrollbar-thumb:hover {
  background: rgba(0, 174, 236, 0.65);
}

/* 当前歌词预览：宽度 100% 随右列（左面板开合）自适应；
   固定行高 + 单行省略，跨句切换与宽度变化不引起布局抖动 */
.lt-preview {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--color-bili-border, #e3e5e7);
  border-radius: 6px;
  background: var(--color-bili-bg, #fff);
}

.lt-preview-row {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 22px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 12px;
  color: var(--color-bili-text-muted, #999);
  cursor: pointer;
  overflow: hidden;
}

.lt-preview-row:hover {
  background: rgba(0, 174, 236, 0.08);
}

.lt-preview-prev,
.lt-preview-next {
  opacity: 0.7;
}

.lt-preview-current {
  height: 34px;
  font-size: 17px;
  font-weight: 600;
  color: var(--color-bili-text, #18191c);
  background: rgba(0, 174, 236, 0.1);
}

.lt-preview-current:hover {
  background: rgba(0, 174, 236, 0.16);
}

.lt-preview-empty {
  background: transparent;
  font-size: 14px;
  font-weight: 500;
  color: var(--color-bili-text-muted, #999);
  cursor: default;
}

.lt-preview-empty:hover {
  background: transparent;
}

.lt-preview-time {
  flex: none;
  min-width: 44px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--color-bili-blue, #00aeec);
  opacity: 0.85;
}

.lt-preview-current .lt-preview-time {
  font-size: 14px;
}

.lt-preview-empty .lt-preview-time {
  color: var(--color-bili-text-muted, #999);
  opacity: 1;
}

.lt-preview-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.lt-preview-index {
  flex: none;
  font-size: 12px;
  font-weight: 400;
  opacity: 0.6;
  color: var(--color-bili-text-secondary, #666);
}

/* 当前句为合并遗留的空行时的占位样式 */
.lt-preview-empty-text {
  font-weight: 500;
  color: var(--color-bili-text-muted, #999);
}

/* 逐字高亮：预览当前行的词序列（已唱词点亮） */
.lt-word {
  transition: color 0.12s linear;
}

.lt-word-sung {
  color: var(--color-bili-blue, #00aeec);
}

/* 行内可视化子时间轴：与主时间轴同宽的选中行字块编辑面板 */
.lt-word-panel {
  position: relative;
  border: 1px solid var(--color-bili-border, #e3e5e7);
  border-radius: 6px;
  background: var(--color-bili-bg, #fff);
  overflow: hidden;
}

.lt-word-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--color-bili-border, #e3e5e7);
}

.lt-word-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--color-bili-text-secondary, #666);
  white-space: nowrap;
}

.lt-word-selected {
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--color-bili-blue, #00aeec);
  white-space: nowrap;
}

.lt-word-hint {
  margin-left: auto;
  font-size: 12px;
  color: #18a058;
  white-space: nowrap;
}

.lt-word-hint-out {
  color: #faad14;
}

.lt-word-ruler {
  position: relative;
  height: 20px;
  border-bottom: 1px solid var(--color-bili-border, #e3e5e7);
  overflow: hidden;
}

.lt-word-tick {
  position: absolute;
  top: 0;
  height: 100%;
  border-left: 1px solid var(--color-bili-border, #d0d3d6);
  padding-left: 4px;
  pointer-events: none;
}

.lt-word-tick-label {
  font-size: 10px;
  line-height: 20px;
  color: var(--color-bili-text-muted, #999);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.lt-word-track {
  position: relative;
  height: 52px;
  overflow: hidden;
  user-select: none;
  cursor: crosshair;
}

.lt-word-block {
  position: absolute;
  top: 8px;
  height: 36px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  /* 与主时间轴一致：块本体不设 padding / min-width，近零时长可收缩到 1px 边框 */
  background: rgba(0, 174, 236, 0.12);
  border: 1px solid rgba(0, 174, 236, 0.45);
  border-radius: 4px;
  cursor: grab;
  overflow: hidden;
  white-space: nowrap;
  font-size: 12px;
  color: var(--color-bili-text, #18191c);
  transition:
    background 0.15s ease,
    border-color 0.15s ease;
}

.lt-word-block:hover {
  background: rgba(0, 174, 236, 0.22);
}

.lt-word-block-selected {
  outline: 2px solid var(--color-bili-blue, #00aeec);
  outline-offset: 1px;
  z-index: 2;
}

.lt-word-block-sung {
  background: rgba(0, 174, 236, 0.3);
  border-color: var(--color-bili-blue, #00aeec);
}

.lt-word-block-dragging {
  cursor: grabbing;
  z-index: 3;
}

.lt-word-block-text {
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 0 6px;
}

.lt-word-playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--color-bili-blue, #00aeec);
  pointer-events: none;
  z-index: 3;
  will-change: transform;
}

.lt-clip-mask {
  position: absolute;
  top: 0;
  height: 100%;
  background: rgba(255, 77, 79, 0.16);
  border-left: 1px solid rgba(255, 77, 79, 0.5);
  border-right: 1px solid rgba(255, 77, 79, 0.5);
  pointer-events: none;
  z-index: 1;
}

.lt-playhead {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 2px;
  margin-left: -1px;
  background: var(--color-bili-blue, #00aeec);
  pointer-events: none;
  z-index: 3;
}

.lt-status {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: var(--color-bili-text-secondary, #666);
  min-height: 18px;
}

.lt-status-time {
  font-variant-numeric: tabular-nums;
  color: var(--color-bili-blue, #00aeec);
  font-weight: 600;
  /* 固定时间槽宽：逐帧变化的数字若宽度不一，会推挤右侧歌词详情造成反复抽搐 */
  min-width: 9ch;
  flex-shrink: 0;
  white-space: nowrap;
}

.lt-status-sel {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 50%;
}

.lt-status-hint {
  margin-left: auto;
  color: var(--color-bili-text-muted, #999);
}
</style>

<style>
/* 深色模式 */
body[arco-theme="dark"] .lt-body,
body[data-theme="dark"] .lt-body {
  background: #1f1f1f;
  border-color: #444;
}

body[arco-theme="dark"] .lt-ruler,
body[data-theme="dark"] .lt-ruler {
  border-bottom-color: #444;
}

body[arco-theme="dark"] .lt-tick,
body[data-theme="dark"] .lt-tick {
  border-left-color: #3a3a3a;
}

body[arco-theme="dark"] .lt-tick-label,
body[data-theme="dark"] .lt-tick-label {
  color: #999;
}

body[arco-theme="dark"] .lt-block,
body[data-theme="dark"] .lt-block {
  background: rgba(0, 174, 236, 0.16);
  border-color: rgba(0, 174, 236, 0.5);
  color: #e0e0e0;
}

body[arco-theme="dark"] .lt-block:hover,
body[data-theme="dark"] .lt-block:hover {
  background: rgba(0, 174, 236, 0.26);
}

body[arco-theme="dark"] .lt-block-active,
body[data-theme="dark"] .lt-block-active {
  background: rgba(0, 174, 236, 0.34);
}

body[arco-theme="dark"] .lt-clip-mask,
body[data-theme="dark"] .lt-clip-mask {
  background: rgba(255, 77, 79, 0.22);
}

body[arco-theme="dark"] .lt-label,
body[data-theme="dark"] .lt-label,
body[arco-theme="dark"] .lt-status,
body[data-theme="dark"] .lt-status {
  color: #999;
}

body[arco-theme="dark"] .lt-status-hint,
body[data-theme="dark"] .lt-status-hint {
  color: #666;
}

body[arco-theme="dark"] .lt-preview,
body[data-theme="dark"] .lt-preview {
  background: #1f1f1f;
  border-color: #444;
}

body[arco-theme="dark"] .lt-preview-row,
body[data-theme="dark"] .lt-preview-row {
  color: #666;
}

body[arco-theme="dark"] .lt-preview-row:hover,
body[data-theme="dark"] .lt-preview-row:hover {
  background: rgba(0, 174, 236, 0.12);
}

body[arco-theme="dark"] .lt-preview-current,
body[data-theme="dark"] .lt-preview-current {
  color: #e0e0e0;
  background: rgba(0, 174, 236, 0.16);
}

body[arco-theme="dark"] .lt-preview-current:hover,
body[data-theme="dark"] .lt-preview-current:hover {
  background: rgba(0, 174, 236, 0.22);
}

body[arco-theme="dark"] .lt-preview-empty,
body[data-theme="dark"] .lt-preview-empty {
  background: transparent;
  color: #666;
}

body[arco-theme="dark"] .lt-preview-empty:hover,
body[data-theme="dark"] .lt-preview-empty:hover {
  background: transparent;
}

body[arco-theme="dark"] .lt-preview-index,
body[data-theme="dark"] .lt-preview-index {
  color: #999;
}

body[arco-theme="dark"] .lt-preview-empty-text,
body[data-theme="dark"] .lt-preview-empty-text {
  color: #666;
}

body[arco-theme="dark"] .lt-scrollbar,
body[data-theme="dark"] .lt-scrollbar {
  background: rgba(255, 255, 255, 0.06);
  border-color: #444;
}

body[arco-theme="dark"] .lt-scrollbar-thumb,
body[data-theme="dark"] .lt-scrollbar-thumb {
  background: rgba(0, 174, 236, 0.5);
}

body[arco-theme="dark"] .lt-scrollbar-thumb:hover,
body[data-theme="dark"] .lt-scrollbar-thumb:hover {
  background: rgba(0, 174, 236, 0.7);
}

body[arco-theme="dark"] .lt-divider,
body[data-theme="dark"] .lt-divider {
  background: #444;
}

body[arco-theme="dark"] .lt-word-sung,
body[data-theme="dark"] .lt-word-sung {
  color: #33c5ff;
}

body[arco-theme="dark"] .lt-word-panel,
body[data-theme="dark"] .lt-word-panel {
  background: #1f1f1f;
  border-color: #444;
}

body[arco-theme="dark"] .lt-word-header,
body[data-theme="dark"] .lt-word-header,
body[arco-theme="dark"] .lt-word-ruler,
body[data-theme="dark"] .lt-word-ruler {
  border-bottom-color: #444;
}

body[arco-theme="dark"] .lt-word-title,
body[data-theme="dark"] .lt-word-title {
  color: #999;
}

body[arco-theme="dark"] .lt-word-tick,
body[data-theme="dark"] .lt-word-tick {
  border-left-color: #3a3a3a;
}

body[arco-theme="dark"] .lt-word-tick-label,
body[data-theme="dark"] .lt-word-tick-label {
  color: #999;
}

body[arco-theme="dark"] .lt-word-block,
body[data-theme="dark"] .lt-word-block {
  background: rgba(0, 174, 236, 0.16);
  border-color: rgba(0, 174, 236, 0.5);
  color: #e0e0e0;
}

body[arco-theme="dark"] .lt-word-block:hover,
body[data-theme="dark"] .lt-word-block:hover {
  background: rgba(0, 174, 236, 0.26);
}

body[arco-theme="dark"] .lt-word-block-sung,
body[data-theme="dark"] .lt-word-block-sung {
  background: rgba(0, 174, 236, 0.34);
}

body[arco-theme="dark"] .lt-word-hint-out,
body[data-theme="dark"] .lt-word-hint-out {
  color: #e6a23c;
}
</style>
