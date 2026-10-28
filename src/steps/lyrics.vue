<script lang="ts" setup>
import { fromData, Lyrics, userConfig } from "@/data";
import type {
  LyricsMode,
  LyricsType,
  LyricsWorkshopDraft,
  LyricsWorkshopState,
  WordLyrics,
  WordTiming,
} from "@/data";
import {
  parseEnhancedLrc,
  parseYrc,
  shiftTimestampsInLine,
  wordLyricsToEnhancedLrc,
} from "@/utils/yrcParser";
import { onMounted, onBeforeUnmount, ref, computed, reactive } from "vue";
import { clone } from "@/utils/deepmerge";
import { request } from "@/utils/requests";
import Btn from "@/components/btn.vue";
import UiCheckbox from "@/components/UiCheckbox.vue";
import UiButton from "@/components/UiButton.vue";
import UiInput from "@/components/UiInput.vue";
import UiTextarea from "@/components/UiTextarea.vue";
import UiSpin from "@/components/UiSpin.vue";
import UiAlert from "@/components/UiAlert.vue";
import UiSelect from "@/components/UiSelect.vue";
import UiResult from "@/components/UiResult.vue";
import UiModal from "@/components/UiModal.vue";
import UiTabs from "@/components/UiTabs.vue";
// 显式导入（与仓库其它文件一致）：构建模式下 unplugin-vue-components
// 不注入该组件，回退 resolveComponent 会因未注册而渲染为空白
import LyricsTimeline from "@/components/LyricsTimeline.vue";
import { Message } from "@/utils/message";

interface SelectOption {
  label: string;
  value: string | number;
  disabled?: boolean;
}

interface SelectOptionGroup {
  isGroup: true;
  label: string;
  options: SelectOption[];
}
import { callOpenAI, ChatCompletionMessageParam } from "@/utils/gpt";
import { diffChars, diffWords, diffLines, Change } from "diff";
import { logger } from "@/utils/logger";
import { getActiveDefaultRule } from "@/episode";
import {
  correctLyrics,
  cleanOriginalLyrics,
  cleanOriginalLyricsPlain,
  isMetaLine,
} from "@/utils/lyricsCorrector";
import { selectSubtitleForAuto, subtitleToLyrics } from "@/utils/lyrics";

const emits = defineEmits(["next", "prev"]);

type SubTitle = PlayerData["subtitle"]["subtitles"][number];

const subtitles = ref<SubTitle[]>([]);
const noSubtitle = ref(false);
const subtitle = ref<string[]>([]);

const subtitleEdit = ref<SubTitle | null>(null);
const subtitleEditMode = ref<LyricsMode>("ai");

/** 当前工作台草稿对应的来源 id（"empty" 表示无 AI 字幕） */
const currentSourceId = ref("");

const lyricsRecord = {
  label: undefined as string | undefined,
};

/**
 * 工作台会话状态：存放在 fromData 中，随主窗口生命周期重置。
 * 工作台开关、步骤切换（组件卸载/重建）都不会丢失编辑状态。
 */
function ensureWorkshopState(): LyricsWorkshopState {
  if (!fromData.lyricsWorkshop) {
    fromData.lyricsWorkshop = {
      selectedSourceId: null,
      skipped: false,
      drafts: {},
      result: null,
    };
  }
  return fromData.lyricsWorkshop;
}

/** 持久化字幕选择/跳过状态，供步骤重建后恢复 */
function persistSelection() {
  const state = ensureWorkshopState();
  const selected = subtitle.value[0];
  if (selected) {
    state.selectedSourceId = selected;
  } else if (noSubtitle.value) {
    // 只有用户明确跳过后才记住“空选择”；加载中的空选择保留原值，
    // 下次进入仍按默认规则选中第一条，避免快速切步骤后无人选中字幕
    state.selectedSourceId = "empty";
  }
  state.skipped = noSubtitle.value;
}

/** 最近一次工作台确认结果 */
const appliedResult = computed(() => fromData.lyricsWorkshop?.result ?? null);

/** 已确认结果是否含有可导出的歌词 */
const hasAppliedLyrics = computed(() => {
  const data = subtitleEdit.value?.data;
  if (!data) return false;
  return (data._lyricsBody?.length ?? 0) > 0 || data.body.length > 0;
});

/** 已确认结果的预览文本（去掉逐字标签），用于主面板卡片 */
const appliedLyricsText = computed(() => {
  const data = subtitleEdit.value?.data;
  if (!data) return "";
  const source = data._lyricsBody?.length
    ? data._lyricsBody.map(([, text]) => text).join("\n")
    : (data._editBody ?? "");
  return source.replace(/<\d{1,3}:\d{2}\.\d{3}>/g, "");
});

const appliedLyricsLineCount = computed(() => {
  const data = subtitleEdit.value?.data;
  if (!data) return 0;
  return (
    data._lyricsBody?.length ?? (data._editBody ?? "").split("\n").filter((line) => line).length
  );
});

/** 清除工作台确认结果（改动字幕选择/跳过时调用），同步清掉逐字歌词导出态 */
function clearWorkshopResult() {
  if (fromData.lyricsWorkshop) fromData.lyricsWorkshop.result = null;
  subtitleEdit.value = null;
  subtitleEditMode.value = "ai";
  fromData.lyricsData = null;
  fromData.enhancedLrc = "";
  fromData.useEnhancedLyrics = false;
}

/** 从主窗口会话状态恢复上一次确认结果（步骤切换/重新进入歌词步骤时） */
function restoreWorkshopResult() {
  const result = fromData.lyricsWorkshop?.result;
  if (!result) return;
  subtitleEdit.value = clone(result.data) as SubTitle;
  subtitleEditMode.value = result.mode;
  lyricsRecord.label = result.label;
  noSubtitle.value = false;
  fromData.enhancedLrc = result.enhancedLrc;
  fromData.useEnhancedLyrics = result.useEnhancedLyrics;
}

/** 用已确认结果同步导出态：取消工作台/组件卸载时，未确认的草稿不得影响导出 */
function restoreExportStateFromResult() {
  const result = fromData.lyricsWorkshop?.result;
  fromData.enhancedLrc = result?.enhancedLrc ?? "";
  fromData.useEnhancedLyrics = result?.useEnhancedLyrics ?? false;
}

/** 恢复字幕选择（无保存记录时沿用旧行为：默认选中第一个） */
function applySavedSelection(list: SubTitle[]) {
  const savedId = fromData.lyricsWorkshop?.selectedSourceId;
  const saved =
    savedId && savedId !== "empty" ? list.find((item) => item.id_str === savedId) : undefined;
  if (saved) {
    subtitle.value = [saved.id_str];
    lyricsRecord.label = saved.lan_doc;
  } else if (savedId === "empty") {
    subtitle.value = [];
    lyricsRecord.label = undefined;
  } else if (list.length > 0) {
    subtitle.value = [list[0].id_str];
    lyricsRecord.label = list[0].lan_doc;
  }
  persistSelection();
}

function toggleSubtitle(id: string) {
  const index = subtitle.value.indexOf(id);
  if (index > -1) {
    subtitle.value = [];
    fromData.lyricsData = null;
    lyricsRecord.label = undefined;
    noSubtitle.value = true;
    clearWorkshopResult();
  } else {
    subtitle.value = [id];
    const s = subtitles.value.find((item) => item.id_str === id);
    lyricsRecord.label = s?.lan_doc;
    noSubtitle.value = false;
    clearWorkshopResult();
  }
  persistSelection();
}

const onChange = (v: (string | number | boolean)[]) => {
  const val = v.at(-1);
  if (val !== undefined && val !== false) {
    subtitle.value = [val.toString()];
    const s = subtitles.value.find((item) => item.id_str === val.toString());
    lyricsRecord.label = s?.lan_doc;
    noSubtitle.value = false;
    clearWorkshopResult();
  } else {
    fromData.lyricsData = null;
    subtitle.value = [];
    lyricsRecord.label = undefined;
    noSubtitle.value = true;
    clearWorkshopResult();
  }
  persistSelection();
};

const error = ref("");

function skipLyrics() {
  noSubtitle.value = true;
  clearWorkshopResult();
  persistSelection();
  next();
}

function next() {
  fromData.record.lyrics = lyricsRecord.label;
  fromData.record.externalLyrics = fromData.externalLyrics;
  let lyricsData: Lyrics = [];

  if (noSubtitle.value) {
    Message.info("跳过歌词嵌入");
  } else if (subtitleEdit.value?.data) {
    const data = subtitleEdit.value.data;
    const lines = (data._editBody ?? "").split("\n");

    if (subtitleEditMode.value === "online") {
      lyricsData = data._lyricsBody ?? [];
    } else {
      if (lines.length !== data.body.length) {
        Message.error("歌词行数与 AI 字幕时间轴不一致");
        return;
      }
      lyricsData = data.body.map((item, index) => [Math.round(item.from * 1000), lines[index]]);
      if (subtitleEditMode.value === "ai-corrected" && data._lyricsBody?.length) {
        lyricsData = data._lyricsBody;
      }
    }

    if (lyricsData.length === 0 || lyricsData.length !== lines.length) {
      Message.error("歌词时间轴无效，请重新处理歌词");
      return;
    }
  } else {
    const s = subtitles.value.find((item) => item.id_str === subtitle.value[0]);
    if (!s?.data) {
      Message.error("歌词数据错误");
      return;
    }
    lyricsData = s.data.body.map((item) => [Math.round(item.from * 1000), item.content]);
  }

  fromData.lyricsData = lyricsData;
  emits("next");
}

onMounted(() => {
  if (!fromData.videoData) return;

  // 恢复主窗口会话内的工作台结果与跳过状态（步骤切换后重建组件时）
  restoreWorkshopResult();
  if (!fromData.lyricsWorkshop?.result && fromData.lyricsWorkshop?.skipped) {
    noSubtitle.value = true;
  }

  // 缓存命中：playerData 已存在（含已解析的字幕），直接恢复本地状态
  if (fromData.playerData?.subtitle?.subtitles?.length) {
    const cached = fromData.playerData.subtitle.subtitles;
    subtitles.value = cached;
    error.value = "";
    applySavedSelection(cached);
    // 阻止 UiSpin 显示加载状态
    return;
  }

  const cid = fromData.videoData.cid.toString();
  const bvid = fromData.videoData.bvid;
  const aid = fromData.videoData.aid.toString();
  logger.debug({ cid, bvid, aid });
  request
    .get({
      url:
        "https://api.bilibili.com/x/player/wbi/v2?" +
        new URLSearchParams({
          cid,
          bvid,
          aid,
        }),
    })
    .then(async (res: any) => {
      logger.debug("playerData", res);
      if (!res.data) return;
      fromData.playerData = res.data as PlayerData;
      fromData.playerData.aid = fromData.playerData.aid || fromData.videoData!.aid;
      fromData.playerData.cid = fromData.videoData!.cid;
      fromData.playerData.bvid = fromData.playerData.bvid || fromData.videoData!.bvid;
      fromData.playerData.subtitle =
        fromData.playerData.subtitle || ({ subtitles: [] } as unknown as PlayerData["subtitle"]);
      fromData.playerData.subtitle.subtitles = fromData.playerData.subtitle.subtitles || [];
      if (fromData.playerData.subtitle.subtitles.length === 0) {
        // 没有 AI 字幕：默认跳过嵌入；若用户已通过工作台选定在线歌词，则保留结果
        if (!subtitleEdit.value?.data) {
          error.value = "当前视频没有字幕";
          noSubtitle.value = true;
        }
        persistSelection();
        if (fromData.usedefaultconfig) emits("next");
        return;
      }
      const _subtitles = await Promise.all(
        fromData.playerData.subtitle.subtitles.map(async (item) => {
          item.data = await request.get({ url: `http:${item.subtitle_url}` });
          return item;
        }),
      );
      subtitles.value = _subtitles;
      if (fromData.playerData) fromData.playerData.subtitle.subtitles = _subtitles;

      // 新增：尝试使用本地默认语言配置（lan_doc），否则回退到第一个
      if (_subtitles.length > 0) {
        if (fromData.usedefaultconfig) {
          const preferredLanguage = getActiveDefaultRule()?.lyrics;
          const selected = selectSubtitleForAuto(_subtitles, preferredLanguage);
          if (selected) {
            subtitle.value = [selected.id_str];
            lyricsRecord.label = selected.lan_doc;
            fromData.lyricsData = subtitleToLyrics(selected);
          }

          emits("next");
        } else {
          applySavedSelection(_subtitles);
        }
      }
      logger.info("[lyrics] 字幕数据加载完成:", { count: _subtitles.length });
    })
    .catch((err) => {
      if (fromData.usedefaultconfig) {
        fromData.playerData = {
          aid: fromData.videoData!.aid,
          cid: fromData.videoData!.cid,
          bvid: fromData.videoData!.bvid,
          subtitle: {
            subtitles: [],
          },
        } as unknown as PlayerData;
        fromData.lyricsData = null;
        logger.warn("字幕信息获取失败，自动下载将跳过字幕", err);
        emits("next");
      } else {
        error.value = err.message;
      }
    });
});

const visible = ref(false);

// 歌词工作台全屏弹窗打开时，隐藏悬浮按钮防止遮挡
watch(visible, (v) => {
  document.documentElement.classList.toggle("hide-floating-buttons", v);
});

const editLyricsData = ref<SubTitle | null>(null);

const lyricsMode = ref<LyricsMode>("ai");
/**
 * 是否真正执行过「智能纠错」。
 * 不能用 lyricsMode === 'ai-corrected' 判断：时间轴编辑也会把 ai 提升为
 * ai-corrected（next() 路由需要），与纠错无关，会误显示「已纠错」且误入取消分支。
 */
const smartCorrected = ref(false);
const originalAiBody = ref<Body[]>([]);
const originalAiText = ref("");

const onlineLyrics = ref<string>("");
/** 在线 YRC 逐字歌词原始文本 */
const onlineYrc = ref<string>("");
/**
 * 已加载的在线歌词候选 id：恢复工作台草稿时用它跳过重复请求，
 * 避免 watcher 用 pristine 源重建右框、吞掉手动编辑与字条微调。
 */
const loadedOnlineLyricsIndex = ref("");

/**
 * 恢复工作台草稿期间抑制格式化/换源 watcher。
 * 草稿里已经保存了格式化后的右框文本，重建会丢掉手动编辑与字条微调。
 */
let suppressWorkshopRestore = false;

/** 当前激活的 tab */
const activeTab = ref("1");
/** tab4 时间轴页是否临时显示左侧歌词文本面板（随工作台草稿持久） */
const showTimelineText = ref(false);

/** 是否显示 OpenAI 设置面板 */
const showOpenAISettings = ref(false);

/** 是否使用在线歌词 */
const useOnlineLyrics = ref(false);
/** 歌词类型：normal=普通LRC, enhanced=逐字Enhanced LRC */
const lyricsType = ref<LyricsType>("normal");
/** 缓存普通 LRC 格式的在线歌词，用于切换回普通格式时恢复 */
const cachedNormalLyrics = ref("");

/**
 * 时间轴（Tab 4）是否手动编辑过 _lyricsBody。
 * 为 true 时 handleOk 不得再从 textarea/YRC 快照整表重写 _lyricsBody，
 * 否则会吞掉行级拖拽编辑。任何整表重建 _lyricsBody 的函数都应将其重置为 false。
 */
const timelineDirty = ref(false);
/**
 * 首次编辑（时间轴拖拽/整体偏移/字条微调/左面板文本）前的时间轴快照，供「撤销」恢复。
 * 仅在 timelineDirty false→true 的入口（onTimelineCommit / onTimelineWordCommit /
 * _editBody watcher）捕获；dirty=false 期间按钮禁用，不会用到旧值。
 */
const timelineBaseline = ref<Lyrics | null>(null);
/** 与 timelineBaseline 同刻的 enhancedLrc 快照（null 表示当时未记录） */
const timelineBaselineEnhanced = ref<string | null>(null);
/** 与 timelineBaseline 同刻的左面板文本快照（撤销时连同 _editBody 一并恢复） */
const timelineBaselineEditBody = ref<string | null>(null);

/**
 * 切换使用在线歌词状态
 */
let isReplacingLyrics = false;
function toggleUseOnlineLyrics() {
  if (isReplacingLyrics) return;
  if (useOnlineLyrics.value) {
    undoReplaceLyrics();
  } else if (lyricsType.value === "enhanced") {
    applyEnhancedLyrics();
  } else {
    replaceWithOnlineLyrics();
  }
}

/**
 * 监听歌词类型切换，仅切换右侧在线歌词预览框的内容格式
 * - normal: 标准 LRC（行级时间戳）
 * - enhanced: Enhanced LRC（逐字时间戳）
 */
watch(lyricsType, (newType) => {
  if (!onlineLyrics.value) return;
  if (isReplacingLyrics) return;
  if (suppressWorkshopRestore) return;

  if (newType === "enhanced") {
    if (!onlineYrc.value) return;
    // 缓存当前普通格式（切回 normal 时恢复），再从 YRC 重建——
    // 走 applyFormatting 使「智能保留歌词正文」等格式化选项对逐字格式同样即刻生效
    cachedNormalLyrics.value = editableOnlineLyrics.value;
    applyFormatting();
  } else {
    // 恢复缓存的普通格式并重新应用当前格式化选项
    applyFormatting();
  }
});

/**
 * 解析 LRC 格式的歌词，提取时间轴和歌词文本
 * @param lrcText LRC 格式的歌词文本
 * @returns Array<[毫秒, 歌词文本]>
 */
function parseLrcToLyrics(lrcText: string): Array<[number, string]> {
  const result: Array<[number, string]> = [];
  const timestamp = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,4}))?\]/g;

  for (const line of lrcText.split(/\r?\n/)) {
    const matches = [...line.matchAll(timestamp)];
    if (matches.length === 0) continue;
    const content = line.replace(timestamp, "").trim();
    if (!content) continue;

    for (const match of matches) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      if (seconds >= 60) continue;
      const fraction = (match[3] ?? "0").slice(0, 3).padEnd(3, "0");
      result.push([minutes * 60000 + seconds * 1000 + Number(fraction), content]);
    }
  }

  return result.sort((a, b) => a[0] - b[0]);
}

/**
 * 视频时长（ms），截断超出时长歌词的统一基准。
 * 优先取当前分 P 的 pages[].duration（videoData.duration 在多 P 视频上是总时长），
 * episode.ts 已将分集 duration 归一为当前分集时长；未知（0）时不截断。
 */
const videoDurationMs = computed(() => {
  const vd = fromData.videoData;
  if (!vd) return 0;
  const page = vd.pages?.find((p) => p.cid === vd.cid);
  const sec = page?.duration || vd.duration || 0;
  return sec > 0 ? sec * 1000 : 0;
});

/** mm:ss 紧凑格式（警告/提示文案用） */
function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * 文本级截断：按行首时间戳丢弃开始时间 ≥ 视频时长的物理行。
 * 无时间戳的行（元信息/空行）原样保留；多时间戳行以首个为准；
 * 增强歌词行（`[mm:ss.xxx]<...>`）同样以行首标签判定。
 * 时长未知（videoDurationMs=0）或无文本时原样返回。
 */
function truncateLrcText(text: string): string {
  const dur = videoDurationMs.value;
  if (dur <= 0 || !text) return text;
  const timestamp = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,4}))?\]/;
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const match = line.match(timestamp);
      if (!match) return true;
      const ms =
        Number(match[1]) * 60000 +
        Number(match[2]) * 1000 +
        Number((match[3] ?? "0").slice(0, 3).padEnd(3, "0"));
      return ms < dur;
    })
    .join("\n");
}

/** 结构级截断：丢弃 startMs ≥ 视频时长的逐字行；时长未知原样返回 */
function truncateWordLyricsToDuration(lines: WordLyrics): WordLyrics {
  const dur = videoDurationMs.value;
  if (dur <= 0) return lines;
  return lines.filter((line) => line.startMs < dur);
}

/**
 * 在线歌词（原始 LRC）超出视频时长的信息：last=末句开始时间，dropped=超长句数。
 * null = 未超出或时长/歌词未知。用于选源提醒与 Tab1 常驻警告。
 */
function getOnlineLyricsOverflow(lrcText: string): { last: number; dropped: number } | null {
  const dur = videoDurationMs.value;
  if (dur <= 0 || !lrcText) return null;
  const parsed = parseLrcToLyrics(lrcText);
  if (!parsed.length) return null;
  const dropped = parsed.filter(([ms]) => ms >= dur).length;
  if (!dropped) return null;
  return { last: parsed[parsed.length - 1][0], dropped };
}

/** 当前选中在线歌词源的超时长信息（Tab1 常驻警告用；基于原始 LRC，与框内截断状态无关） */
const onlineLyricsOverflow = computed(() => getOnlineLyricsOverflow(onlineLyrics.value));

/**
 * 行级写回：把 _lyricsBody 的行级时间按行整体平移同步进 enhancedLrc
 * （该行行标签 + 全部字标签同移，行内相对间隔不变）。
 *
 * - 幂等：delta 由当前解析结果推导，同步后再调用全为 0；
 * - 字符串手术（shiftTimestampsInLine）而非整表重序列化：
 *   行级文档（timeAxis 关闭的无字标签文档）、框内元信息行等非结构行字节保真；
 * - 行数不齐（框/表发生结构性变化）时整体跳过并警告，由 handleOk 归并；
 * - 行级拖拽与整体偏移统一走此函数，替代旧的 globalDelta 通道（防双重平移）。
 * @returns 是否完成同步
 */
function syncEnhancedLrcFromTimeline(): boolean {
  const data = editLyricsData.value?.data;
  if (!fromData.useEnhancedLyrics || !fromData.enhancedLrc || !data?._lyricsBody?.length) {
    return false;
  }
  const parsed = parseEnhancedLrc(fromData.enhancedLrc);
  if (parsed.lines.length !== data._lyricsBody.length) {
    logger.warn("[lyrics] enhancedLrc 与时间轴行数不一致，跳过行级写回:", {
      enhanced: parsed.lines.length,
      timeline: data._lyricsBody.length,
    });
    return false;
  }
  const rawLines = fromData.enhancedLrc.split(/\r?\n/);
  let changed = false;
  for (let i = 0; i < parsed.lines.length; i++) {
    const delta = data._lyricsBody[i][0] - parsed.lines[i].startMs;
    if (!delta) continue;
    rawLines[parsed.rawIndices[i]] = shiftTimestampsInLine(rawLines[parsed.rawIndices[i]], delta);
    changed = true;
  }
  if (changed) fromData.enhancedLrc = rawLines.join("\n");
  return true;
}

/**
 * 物化当前模式下的时间轴行（与 next() 的三模式取数逻辑同构）。
 * online → _lyricsBody（空时仅在已点「使用在线歌词」下兜底解析右侧编辑框）；
 * ai-corrected → _lyricsBody；
 * ai → body[i].from ↔ _editBody 行。
 */
function getTimelineLines(): Lyrics {
  const data = editLyricsData.value?.data;
  if (!data) return [];
  if (lyricsMode.value === "online") {
    if (data._lyricsBody?.length) return data._lyricsBody;
    // 未点「使用在线歌词」不兜底解析右侧候选框：无 AI 字幕时 editLyrics 默认进
    // online 模式，且 searchOnlineLyrics 会自动选中首个结果填充候选框——
    // 无条件解析会让时间轴显示用户从未应用过的在线歌词（左面板仍是空的）
    if (!useOnlineLyrics.value) return [];
    return parseLrcToLyrics(editableOnlineLyrics.value);
  }
  if (lyricsMode.value === "ai-corrected" && data._lyricsBody?.length) {
    return data._lyricsBody;
  }
  const editLines = (data._editBody ?? "").split("\n");
  return data.body.map((item, index) => [
    Math.round(item.from * 1000),
    editLines[index] ?? item.content,
  ]);
}

/** 时间轴（Tab 4）初值与行数校验基线 */
const timelineLines = computed(() => getTimelineLines());

/**
 * 逐字高亮/字条的数据源：enhancedLrc 的解析副本。
 * 事件级重算（仅 enhancedLrc 写入时触发），绝不读播放头——
 * 播放头驱动的高亮由 LyricsTimeline 内部的门控 activeWordIndex 负责。
 * 行级文档（timeAxis 关闭、无 <...> 标签）返回 null：无高亮无字条。
 */
const enhancedWordLines = computed<WordLyrics | null>(() => {
  if (!fromData.useEnhancedLyrics || !fromData.enhancedLrc) return null;
  const parsed = parseEnhancedLrc(fromData.enhancedLrc);
  return parsed.hasWordTags && parsed.lines.length ? parsed.lines : null;
});

/**
 * LyricsTimeline 的 commit 写回：行数守恒校验 → _lyricsBody →
 * ai 模式提升为 ai-corrected（否则 next() 只读 body[].from 会静默丢弃编辑）→
 * 逐字歌词按行写回 enhancedLrc。
 */
function onTimelineCommit(next: Lyrics) {
  const data = editLyricsData.value?.data;
  if (!data) return;
  const expected = getTimelineLines().length;
  if (next.length === 0 || next.length !== expected) {
    Message.error("时间轴行数与歌词不一致");
    return;
  }
  // dirty false→true：捕获编辑前的原始时间轴快照（含 enhancedLrc）
  if (!timelineDirty.value) {
    timelineBaseline.value = getTimelineLines().map(([t, s]): [number, string] => [t, s]);
    timelineBaselineEnhanced.value = fromData.enhancedLrc;
    timelineBaselineEditBody.value = data._editBody ?? "";
  }
  const normalized: Lyrics = next.map(([ms, t]) => [Math.max(0, Math.round(ms)), t]);
  data._lyricsBody = normalized;
  if (lyricsMode.value === "ai") {
    lyricsMode.value = "ai-corrected";
    subtitleEditMode.value = "ai-corrected";
  }
  timelineDirty.value = true;
  syncEnhancedLrcFromTimeline();
}

/**
 * 字条微调 commit：改写 enhancedLrc 中该行的字级时间（行标签不动，
 * 行内各字按组件侧钳制后的时间写入）。同步右侧编辑框的对应物理行——
 * 行拼接而非整框覆写：保住元信息行与其它行的待编辑文本；仅当框行数
 * 一致且该行文本仍匹配时执行（该行文本已改则跳过，handleOk 的文本归并兜底）。
 * _lyricsBody 不动（字词微调不改行时间）；dirty 基线捕获与 onTimelineCommit 同模式。
 */
function onTimelineWordCommit(lineIndex: number, words: WordTiming[]) {
  const data = editLyricsData.value?.data;
  if (!fromData.useEnhancedLyrics || !fromData.enhancedLrc || !data?._lyricsBody?.length) return;
  const parsed = parseEnhancedLrc(fromData.enhancedLrc);
  if (parsed.lines.length !== data._lyricsBody.length || !parsed.lines[lineIndex]) {
    logger.warn("[lyrics] 字条微调跳过：enhancedLrc 与时间轴行数不一致", {
      enhanced: parsed.lines.length,
      timeline: data._lyricsBody.length,
      lineIndex,
    });
    return;
  }
  // dirty false→true：捕获编辑前基线（含 enhancedLrc），供「撤销」整体回滚
  if (!timelineDirty.value) {
    timelineBaseline.value = getTimelineLines().map(([t, s]): [number, string] => [t, s]);
    timelineBaselineEnhanced.value = fromData.enhancedLrc;
    timelineBaselineEditBody.value = data._editBody ?? "";
  }

  const newLines = parsed.lines.map((line, i) => (i === lineIndex ? { ...line, words } : line));
  fromData.enhancedLrc = wordLyricsToEnhancedLrc(newLines, parsed.hasWordTags);
  timelineDirty.value = true;

  // 编辑框行拼接同步：仅该行、且框文本仍与原行匹配时
  const boxParsed = parseEnhancedLrc(editableOnlineLyrics.value);
  if (
    boxParsed.lines.length === parsed.lines.length &&
    boxParsed.lines[lineIndex]?.text === parsed.lines[lineIndex].text
  ) {
    const arr = editableOnlineLyrics.value.split(/\r?\n/);
    arr[boxParsed.rawIndices[lineIndex]] = wordLyricsToEnhancedLrc(
      [newLines[lineIndex]],
      parsed.hasWordTags,
    );
    editableOnlineLyrics.value = arr.join("\n");
  }
}

/**
 * 行内撤销：只回滚选中行的**字级相对位置**（word.startMs − 行 start），
 * 不改变整行的开始时间——行 start 由行级编辑/整体偏移负责，字级编辑按
 * 「行锚定」相对位置生效，行整体平移时相对位置本就应该跟着走。
 * 基线取首次编辑前的 enhancedLrc；恢复值 = 基线相对偏移 + 当前行标签。
 * 文本不回滚（文本编辑由左面板/全局撤销负责）。
 */
function onTimelineLineReset(index: number) {
  const data = editLyricsData.value?.data;
  if (!data || !timelineDirty.value || !timelineBaselineEnhanced.value || !fromData.enhancedLrc) {
    Message.info("当前行没有可撤销的字级编辑");
    return;
  }
  const baseParsed = parseEnhancedLrc(timelineBaselineEnhanced.value);
  const curParsed = parseEnhancedLrc(fromData.enhancedLrc);
  const baseLine = baseParsed.lines[index];
  const curLine = curParsed.lines[index];
  if (
    !baseLine ||
    !curLine ||
    baseParsed.lines.length !== curParsed.lines.length ||
    baseLine.words.length !== curLine.words.length
  ) {
    Message.info("当前行没有可撤销的字级编辑");
    return;
  }

  // 只比较行内相对偏移；行 start 变化不算「行内编辑」
  const offsetsEqual = curLine.words.every(
    (word, i) => word.startMs - curLine.startMs === baseLine.words[i].startMs - baseLine.startMs,
  );
  if (offsetsEqual) {
    Message.info("当前行没有可撤销的字级编辑");
    return;
  }

  // 行标签（整行时间）保持当前值，仅把基线相对偏移重新落到该行上
  const lineShift = curLine.startMs - baseLine.startMs;
  const restoredLine = {
    ...curLine,
    words: curLine.words.map((word, i) => ({
      ...word,
      startMs: baseLine.words[i].startMs + lineShift,
    })),
  };
  const lines = curParsed.lines.map((line, i) => (i === index ? restoredLine : line));
  fromData.enhancedLrc = wordLyricsToEnhancedLrc(lines, curParsed.hasWordTags);

  // 编辑框行拼接同步：仅该行、且框文本仍与原行匹配时
  const boxParsed = parseEnhancedLrc(editableOnlineLyrics.value);
  if (
    boxParsed.lines.length === curParsed.lines.length &&
    boxParsed.lines[index]?.text === curLine.text
  ) {
    const arr = editableOnlineLyrics.value.split(/\r?\n/);
    arr[boxParsed.rawIndices[index]] = wordLyricsToEnhancedLrc(
      [restoredLine],
      curParsed.hasWordTags,
    );
    editableOnlineLyrics.value = arr.join("\n");
  }

  Message.success("已撤销当前行的字级编辑（行开始时间不变）");
}

/**
 * 撤销所有时间轴编辑：恢复到首次编辑前的原始快照。
 * 会同步恢复左面板文本（_editBody）、enhancedLrc（含行级拖拽与字条微调）、
 * 清 dirty；ai 模式曾被提升为 ai-corrected 但基线内容与原 AI zip 等价，
 * 无需回退模式。
 */
function resetTimelineEdits() {
  const data = editLyricsData.value?.data;
  if (!timelineDirty.value || !timelineBaseline.value || !data) return;
  const restored: Lyrics = timelineBaseline.value.map(([t, s]): [number, string] => [t, s]);
  data._lyricsBody = restored;
  // 连带恢复左面板文本：否则左面板停留在编辑后状态，且下一次按键会经
  // _editBody→_lyricsBody 同步 watcher 把旧文本写回、冲掉刚恢复的时间轴表。
  // 快照缺失时兜底用基线表文本重建（非 online 下二者本就配对）
  markInternalEditBodyWrite();
  const restoredEditBody =
    timelineBaselineEditBody.value ??
    (restored.length ? restored.map(([, t]) => t).join("\n") : null);
  if (restoredEditBody !== null) {
    data._editBody = restoredEditBody;
  }
  if (timelineBaselineEnhanced.value !== null) {
    fromData.enhancedLrc = timelineBaselineEnhanced.value;
  }
  timelineDirty.value = false;
  Message.success("已恢复原始时间轴");
}

/**
 * 左面板文本 → _lyricsBody 单向同步（合并歌词块的基础能力）：
 * 在以 _lyricsBody 为权威的模式（ai-corrected 等）下，把左面板文本按 index
 * 回写到 _lyricsBody，时间戳不动——预览、时间轴块文本、导出（next() 的
 * ai-corrected 覆盖路径）随之实时生效。
 * - online 模式跳过：文本权威在右侧编辑框（handleOk 会用右侧 parse 覆盖左面板）
 * - 行数不一致跳过（增删换行的场景，由行数警告层负责提示），行数恢复后自愈
 * - 用户文本编辑（非 online、非抑制的净变更）一律拍“编辑前”基线并激活撤销，
 *   不区分纯 ai / ai-corrected、不设行数前置门槛——行数增删同属应回滚的编辑；
 *   程序性整表写入经 markInternalEditBodyWrite() 抑制，不会误激活
 */
let suppressTextArm = false;

/**
 * 程序性写入 _editBody 的抑制窗口：紧随其后的这次变更跳过同步/激活逻辑。
 * 由 nextTick 统一关闭——即使写入值未变导致 watcher 未触发也能复位，不留脏标记。
 */
function markInternalEditBodyWrite() {
  suppressTextArm = true;
  nextTick(() => {
    suppressTextArm = false;
  });
}

watch(
  () => editLyricsData.value?.data?._editBody,
  (body, oldBody) => {
    if (suppressTextArm) return;
    if (lyricsMode.value === "online") return;
    const data = editLyricsData.value?.data;
    if (!data) return;

    // 激活撤销：任何非抑制、非 online 的净文本变更（oldBody 为敲键前文本）。
    // 基线取“编辑前”状态——有表用表（文本仍为旧值），无表用编辑前 zip；
    // 不设行数/模式门槛，避免任一子分支守卫误拦导致激活失效
    if (oldBody !== body && !timelineDirty.value) {
      const oldLines = (oldBody ?? "").split("\n");
      timelineBaseline.value = data._lyricsBody?.length
        ? data._lyricsBody.map(([t, s]): [number, string] => [t, s])
        : (data.body ?? []).map((item, index): [number, string] => [
            Math.round(item.from * 1000),
            oldLines[index] ?? item.content,
          ]);
      timelineBaselineEnhanced.value = fromData.enhancedLrc;
      timelineBaselineEditBody.value = oldBody ?? "";
      timelineDirty.value = true;
    }

    // 单向同步（守卫不变）：有表且行数一致才把文本回写 _lyricsBody
    if (!data._lyricsBody?.length) return;
    const lines = (body ?? "").split("\n");
    if (lines.length !== data._lyricsBody.length) return;
    data._lyricsBody = data._lyricsBody.map(([t], i): [number, string] => [t, lines[i]]);
  },
);

/**
 * 左面板行数 vs 时间轴行数的实时校准警告（口径与 onTimelineCommit / next()
 * 的行数守恒一致）。online 未应用前左侧仍是 AI 文本、天然不齐，不告警。
 */
const timelineLineMismatch = computed<{ text: number; timeline: number } | null>(() => {
  const data = editLyricsData.value?.data;
  if (!data) return null;
  if (lyricsMode.value === "online" && !data._lyricsBody?.length) return null;
  const textCount = (data._editBody ?? "").split("\n").length;
  const timelineCount = getTimelineLines().length;
  if (timelineCount === 0 || textCount === timelineCount) return null;
  return { text: textCount, timeline: timelineCount };
});

const leftTextareaRef = ref<InstanceType<typeof UiTextarea> | null>(null);

/**
 * 时间轴选中行 → 左侧文本面板同步跳转到对应行。
 * 面板未打开（v-show display:none）时直接跳过同步逻辑。
 */
function onTimelineSelect(index: number) {
  const root = leftTextareaRef.value?.$el as HTMLElement | undefined;
  const ta = root?.querySelector("textarea");
  if (!ta || ta.offsetParent === null) return;
  const text = ta.value;
  // 定位第 index 行的字符起点：跳过 index 个换行符（行数不足时停在最后一行）
  let pos = 0;
  for (let line = 0; line < index && pos < text.length; line++) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  let end = text.indexOf("\n", pos);
  if (end === -1) end = text.length;
  // 选中整行：浏览器把选区滚入可视区（textarea 软换行场景由浏览器计算，不会算错行）
  ta.focus();
  ta.setSelectionRange(pos, end);
}

const diffFunc = {
  no: ["不显示差异", (oldStr: string, newStr: string) => [{ value: newStr }] as Change[]] as const,
  Chars: ["字符差异", diffChars] as const,
  Words: ["单词差异", diffWords] as const,
  Lines: ["行差异", diffLines] as const,
};

type DiffType = keyof typeof diffFunc;

const lyricsBodySwitch = reactive({
  timeAxis: true,
  blankChar: true,
  metaInfo: false,
  stripMeta: false,
  stripMetaPlain: false,

  note: false,

  onlineDiff: "no" as DiffType,
  aiDiff: "no" as DiffType,
});

const onlineLyricsDiff = computed(() => {
  if (!editLyricsData.value?.data) return [];
  return diffFunc[lyricsBodySwitch.onlineDiff][1](
    editLyricsData.value.data._editBody ?? "",
    editableOnlineLyrics.value,
  );
});

const lyricsBodyLine = computed(() => {
  // 原长度，剪辑长度，AI改写长度
  if (!editLyricsData.value?.data) return [0, 0, 0];

  // 当使用在线歌词时，原行数使用在线歌词的行数
  const originalLineCount =
    editLyricsData.value.data._lyricsBody && editLyricsData.value.data._lyricsBody.length > 0
      ? editLyricsData.value.data._lyricsBody.length
      : editLyricsData.value.data.body.length;

  return [
    originalLineCount,
    (editLyricsData.value.data._editBody ?? "").split("\n").length,
    aiRewriteContent.value.trim().split("\n").length,
  ];
});

const lyricsBodyContent = computed(() => {
  if (!editLyricsData.value?.data) return "";
  const text = (editLyricsData.value.data._editBody ?? "")
    // 去除逐字歌词的 <mm:ss.sss> 内联标签
    .replace(/<\d{1,3}:\d{2}\.\d{3}>/g, "");
  if (lyricsBodySwitch.note) {
    return text
      .split("\n")
      .map((item) => `♪ ${item} ♪`)
      .join("\n");
  }
  return text;
});

function onlineLyricsContentFormat(
  {
    metaInfo,
    timeAxis,
    blankChar,
    stripMeta,
    stripMetaPlain,
  }: {
    timeAxis: boolean;
    blankChar: boolean;
    metaInfo: boolean;
    stripMeta: boolean;
    stripMetaPlain: boolean;
  },
  source?: string,
) {
  let content = source ?? onlineLyrics.value;

  // 智能保留歌词正文（纯文本）：先去时间戳再去元信息
  if (stripMetaPlain) {
    content = cleanOriginalLyricsPlain(content);
  } else if (stripMeta) {
    // 智能保留歌词正文（保留时间轴）：仅去元信息，保留时间戳
    content = cleanOriginalLyrics(content);
  }

  // 如果不显示元信息，移除类似 [ti:xxx] 格式的信息
  if (!metaInfo) {
    content = content.replace(/^\[(ti|ar|al|by|offset):.*?\]\n?/gm, "");
  }

  // 移除空歌词行: 匹配 [xx:xx.xx]\n 并整行去除（含换行符）
  content = content.replace(/\[\d{1,3}:\d{2}[.:]\d{1,4}]\n/g, "");

  // 如果不显示时间轴，移除所有时间标记 [00:00.00] 格式
  if (!timeAxis) {
    content = content.replace(/\[\d{1,3}:\d{2}[.:]\d{1,4}]/g, "");
  }

  // 如果不显示空白字符，移除空行
  if (!blankChar) {
    content = content
      .split("\n")
      .filter((line) => line.trim())
      .join("\n");
  }

  return content;
}

/** 可编辑的在线歌词副本，用户可手动修改后用于纠错 */
const editableOnlineLyrics = ref("");
const onlineLyricsViewMode = ref<"edit" | "diff">("edit");

/**
 * WYSIWYG 格式化：从缓存源数据重新应用所有格式化选项，写入在线歌词编辑框
 */
function applyFormatting() {
  if (lyricsType.value === "enhanced") {
    if (!onlineYrc.value) return;
    const wordLyrics = parseYrc(onlineYrc.value);
    if (wordLyrics.length === 0) return;

    let lines: WordLyrics;
    // 智能保留正文（与普通模式同口径）：在解析后的行文本上过滤标题/元信息行——
    // 原始 Enhanced 行 content 以 `<...>` 开头会击穿 isMetaLine 的 key:value 正则，
    // 必须先 parseYrc 再判断。不移植 stripMusicNotes（删 ♪ 会破坏 1 字符↔1 词映射，
    // YRC 源本身不携带音符）。
    if (lyricsBodySwitch.stripMetaPlain || lyricsBodySwitch.stripMeta) {
      lines = wordLyrics.filter((l) => l.text.trim() && !isMetaLine(l.text));
    } else {
      lines = wordLyrics;
    }
    // 超时长截断：候选框只保留视频时长内的行（时长未知时为原样）
    lines = truncateWordLyricsToDuration(lines);

    let enhanced = wordLyricsToEnhancedLrc(lines);

    // 元信息：移除 [ti:xxx] 等头部标签行
    if (!lyricsBodySwitch.metaInfo) {
      enhanced = enhanced.replace(/^\[(ti|ar|al|by|offset):.*\]\n?/gm, "");
    }

    // 空白字符：移除空行
    if (!lyricsBodySwitch.blankChar) {
      enhanced = enhanced
        .split("\n")
        .filter((line) => line.trim())
        .join("\n");
    }

    // 逐字时间轴：去掉 <mm:ss.sss> 内联标签（降级为行级时间戳）
    if (!lyricsBodySwitch.timeAxis) {
      enhanced = enhanced.replace(/<\d{1,3}:\d{2}\.\d{3}>/g, "");
    }

    // 纯文本：剥离全部时间标签（与 cleanOriginalLyricsPlain 对齐）。
    // 此后点「使用在线歌词」因解析不出时间轴而报错，与普通模式表现一致。
    if (lyricsBodySwitch.stripMetaPlain) {
      enhanced = enhanced
        .replace(/\[\d{1,3}:\d{2}[.:]\d{1,4}\]/g, "")
        .replace(/<\d{1,3}:\d{2}\.\d{3}>/g, "");
    }

    editableOnlineLyrics.value = enhanced;
  } else {
    if (!cachedNormalLyrics.value) return;
    // 超时长截断：格式化输出后再按行首时间戳裁掉超出视频时长的行
    editableOnlineLyrics.value = truncateLrcText(
      onlineLyricsContentFormat(lyricsBodySwitch, cachedNormalLyrics.value),
    );
  }
}

// 监听格式化选项变化，实时更新编辑框（stripMetaPlain > stripMeta 优先级）
const formatKey = computed(
  () =>
    `${lyricsBodySwitch.timeAxis}-${lyricsBodySwitch.blankChar}-${lyricsBodySwitch.metaInfo}-${lyricsBodySwitch.stripMeta}-${lyricsBodySwitch.stripMetaPlain}`,
);
watch(formatKey, () => {
  if (suppressWorkshopRestore) return;
  applyFormatting();
});

const aiRewriteLoading = ref(false);
const aiRewriteContent = ref("");

const aiLyricsDiff = computed(() => {
  if (!editLyricsData.value?.data) return [];
  return diffFunc[lyricsBodySwitch.aiDiff][1](
    editLyricsData.value.data._editBody ?? "",
    aiRewriteContent.value,
  );
});

const aiRewritePrompt = ref("{{onlineLyrics}}");

const aiRewrite = async () => {
  const editBody = editLyricsData.value?.data?._editBody;
  if (!editBody) {
    Message.warning("没有可用的歌词内容");
    return;
  }
  aiRewriteLoading.value = true;

  function render(template: string, context: Record<string, string>) {
    return template.replace(/\{\{(.*?)\}\}/g, (match, key) => context[key]);
  }
  const _prompt = render(aiRewritePrompt.value, {
    onlineLyrics: onlineLyricsContentFormat(
      {
        timeAxis: false,
        blankChar: false,
        metaInfo: false,
        stripMeta: false,
        stripMetaPlain: false,
      },
      cachedNormalLyrics.value,
    ),
  });
  try {
    const table = editBody
      .split("\n")
      .map((item) => `|${item}| |`)
      .join("\n");

    const prompt: ChatCompletionMessageParam[] = [
      {
        role: "system",
        content: `你是一个严格的字幕纠错专家。你的唯一任务是修正语音识别产生的错别字。
        起因是我利用AI工具给视频添加字幕，但是错误率较高，常常导致我被老板批评, 要是你纠正有错不按照规则，就只能将你杀死
        
## 严格要求：
1. 必须严格保持表格格式与行数，绝对禁止增加或删除任何一行
2. 只能修改错别字，一般不改变句子结构
3. 如果无法100%确定是错字，必须保持原样
4. 禁止对歌词进行任何形式的重写或优化
5. 返回纠正后的完整歌词，格式与给定的表格一致`,
      },
      {
        role: "user",
        content: `请帮我完成以下纠正表，参考互联网歌词和拼音进行纠正，每一行需要对应：
\`\`\` 互联网歌词（仅供参考）
${_prompt}
\`\`\`

|待纠正字幕|纠正字幕|
|------|------|
${table}


## 输出
返回纠正后的表，要严格按照格式输出`,
      },
    ];
    const res = await callOpenAI(prompt);
    if (res && editLyricsData.value?.data?._editBody) {
      const match = res.match(/\|(.+)\|(.+)\|/g);
      const contentMap = editBody.split("\n").reduce<Record<string, true>>((pre, cur) => {
        pre[cur] = true;
        return pre;
      }, {});
      let result = "";
      for (const item of match) {
        const l = item.split("|");
        if (l.length === 4 && contentMap[l[1]]) {
          result += l[2] + "\n";
        }
      }
      // AI 改写结果日志已禁用
      aiRewriteContent.value = result;
      // const match = res.match(/```[\s\S]*?\n([\s\S]*?)\n```/);
      // aiRewriteContent.value = match ? match[1].trim() : res;
    }
  } finally {
    aiRewriteLoading.value = false;
  }
};

const onlineSearch = ref<string>(fromData.data?.music_title || "");

const onlineLyricsLoading = ref(false);
const onlineLyricsLoading2 = ref(false);

const onlineLyricsOptions = ref<SelectOptionGroup[]>([]);

const onlineLyricsIndex = ref<string>("");

/**
 * 加载选中候选的歌词详情并应用到右框（含「已使用在线歌词」时的自动重应用）。
 * 单独抽出以便恢复草稿时按「已加载候选」判定是否需要补请求。
 */
async function loadOnlineLyricsDetail(value: string) {
  const [label] = value.split(".");
  const api = onlineLyricsApis.find((item) => item.label === label);
  const songId = lyricsIdMap.value[value];
  if (!api || !songId) {
    logger.warn("[lyrics] 在线歌词详情参数无效:", { value, label, songId });
    return;
  }

  onlineLyricsLoading2.value = true;
  // 清除旧的逐字歌词状态
  fromData.enhancedLrc = "";
  fromData.useEnhancedLyrics = false;
  try {
    const { lrc, yrc } = await fetchOnlineLyrics(api, songId);
    if (onlineLyricsIndex.value !== value) return;
    logger.info("[lyrics] 歌词详情加载成功:", {
      value,
      lrcLength: lrc.length,
      yrcLength: yrc.length,
    });
    onlineLyrics.value = lrc;
    onlineYrc.value = yrc;
    loadedOnlineLyricsIndex.value = value;
    // WYSIWYG：初始化缓存并应用当前格式化选项
    cachedNormalLyrics.value = lrc;
    applyFormatting();
    // 超出视频时长：大概率选错歌（自动选中的首个候选尤其常见），立即提醒；
    // applyFormatting 已把候选框截断，应用/时间轴只会收到截断后的内容
    const overflow = getOnlineLyricsOverflow(lrc);
    if (overflow) {
      Message.warning(
        `在线歌词时长（${formatClock(overflow.last)}）超出视频时长（${formatClock(videoDurationMs.value)}），可能选错歌曲；使用时自动截断超出的 ${overflow.dropped} 句`,
      );
    }
    // 已在使用在线歌词时更换歌词源：自动重新应用到左侧文本与时间轴，
    // 否则左侧仍显示旧源的内容（需要手动再点一次「使用在线歌词」）
    if (useOnlineLyrics.value) {
      if (lyricsType.value === "enhanced") {
        if (onlineYrc.value) {
          applyEnhancedLyrics();
        } else {
          Message.warning("新歌词源没有逐字歌词，请切换为普通歌词或重新选择");
        }
      } else {
        replaceWithOnlineLyrics();
      }
    }
  } catch (err) {
    if (onlineLyricsIndex.value !== value) return;
    logger.error("[lyrics] 歌词详情请求失败:", err);
    Message.error("获取歌词失败");
  } finally {
    if (onlineLyricsIndex.value === value) onlineLyricsLoading2.value = false;
  }
}

watch(onlineLyricsIndex, (value) => {
  if (!value) return;
  // 恢复草稿时草稿已含解析好的在线歌词，无需重新请求/重建右框
  if (suppressWorkshopRestore) return;
  if (value === loadedOnlineLyricsIndex.value) return;
  void loadOnlineLyricsDetail(value);
});

/** 缓存原始歌词，用于撤销替换 */
const originalEditBody = ref("");

/** 用在线歌词替换当前编辑区的歌词 */
function replaceWithOnlineLyrics() {
  if (!editableOnlineLyrics.value || !editLyricsData.value?.data) {
    Message.warning("没有可用的在线歌词");
    return;
  }

  isReplacingLyrics = true;
  try {
    // 超时长收口：手动粘贴的完整版歌词也在此截断，右框与 _lyricsBody 保持同源
    const truncatedBox = truncateLrcText(editableOnlineLyrics.value);
    if (truncatedBox !== editableOnlineLyrics.value) {
      editableOnlineLyrics.value = truncatedBox;
      Message.info("已自动截断超出视频时长的歌词行");
    }
    const parsedLyrics = parseLrcToLyrics(editableOnlineLyrics.value);
    if (parsedLyrics.length === 0) {
      Message.warning("在线歌词中没有有效时间轴，请开启时间轴后再使用");
      useOnlineLyrics.value = false;
      editLyricsData.value.data._lyricsBody = [];
      timelineDirty.value = false;
      smartCorrected.value = false;
      return;
    }

    originalEditBody.value = editLyricsData.value.data._editBody ?? originalAiText.value;
    lyricsMode.value = "online";
    subtitleEditMode.value = "online";

    editLyricsData.value.data._lyricsBody = parsedLyrics;
    editLyricsData.value.data._editBody = parsedLyrics.map(([, text]) => text).join("\n");
    // 普通歌词应用后必须清掉逐字导出态，否则 handleOk/audio 会继续使用旧的 enhancedLrc
    fromData.enhancedLrc = "";
    fromData.useEnhancedLyrics = false;
    // 整表重建时间轴基线：清除时间轴编辑记账
    timelineDirty.value = false;
    smartCorrected.value = false;

    useOnlineLyrics.value = true;
    Message.success("已替换为在线歌词（含时间轴）");
  } finally {
    isReplacingLyrics = false;
  }
}

/** 撤销：一键恢复为原始 AI 歌词状态（不论当前处于何种中间状态） */
function undoReplaceLyrics() {
  const data = editLyricsData.value?.data;
  if (!data) return;
  // 无 AI 字幕时 originalAiText 为空——旧守卫 `!originalAiText` 会直接 return，
  // 导致「使用在线歌词」点了无法取消；此处仍允许清空。但模式须保持 online：
  // ai 路由会拿空 body 做行数校验（"" split 出 1 行 vs 0 行），卡死 next()。
  const hasAiBody = data.body.length > 0;
  markInternalEditBodyWrite();
  data._editBody = originalAiText.value;
  data._lyricsBody = [];
  timelineDirty.value = false;
  smartCorrected.value = false;
  lyricsMode.value = hasAiBody ? "ai" : "online";
  subtitleEditMode.value = hasAiBody ? "ai" : "online";
  originalEditBody.value = "";
  useOnlineLyrics.value = false;
  lyricsType.value = "normal";
  aiRewriteContent.value = "";
  fromData.enhancedLrc = "";
  fromData.useEnhancedLyrics = false;
  Message.success("已恢复原始歌词");
}

/**
 * 使用在线逐字歌词：右侧编辑框为结构与文本权威（parseEnhancedLrc 直读手改内容，
 * 不覆写框），解析结果物化到 _editBody/_lyricsBody 并序列化 enhancedLrc 嵌入音频。
 * 兜底仅限编辑框为空时从 pristine YRC 构建；框非空但无时间轴（如勾「纯文本」）
 * 与普通模式同样报「没有有效时间轴」。
 */
function applyEnhancedLyrics() {
  if (!editLyricsData.value?.data) return;

  const boxEmpty = !editableOnlineLyrics.value.trim();
  let parsed = null;
  if (!boxEmpty) {
    // 超时长收口：先截断右框再解析（手动粘贴旁路），框与 _lyricsBody/_editBody 同源
    const truncatedBox = truncateLrcText(editableOnlineLyrics.value);
    if (truncatedBox !== editableOnlineLyrics.value) {
      editableOnlineLyrics.value = truncatedBox;
      Message.info("已自动截断超出视频时长的歌词行");
    }
    parsed = parseEnhancedLrc(editableOnlineLyrics.value);
  }

  if (!parsed || parsed.lines.length === 0) {
    if (!boxEmpty) {
      Message.warning("在线歌词中没有有效时间轴，请开启时间轴后再使用");
      return;
    }
    if (!onlineYrc.value) {
      Message.warning("当前歌曲无逐字歌词数据");
      return;
    }
    const wordLyrics = truncateWordLyricsToDuration(parseYrc(onlineYrc.value));
    if (wordLyrics.length === 0) {
      Message.warning(
        videoDurationMs.value > 0 ? "逐字歌词全部超出视频时长或解析失败" : "逐字歌词解析失败或为空",
      );
      return;
    }
    editableOnlineLyrics.value = wordLyricsToEnhancedLrc(wordLyrics);
    parsed = { lines: wordLyrics, hasWordTags: true, rawIndices: wordLyrics.map((_, i) => i) };
  }

  // 保存原始状态用于撤销
  if (!originalEditBody.value) {
    originalEditBody.value = editLyricsData.value.data._editBody ?? originalAiText.value;
  }

  const lines = parsed.lines;
  // 左侧编辑框保持纯文本（供用户查看/编辑歌词内容）
  editLyricsData.value.data._editBody = lines.map((line) => line.text).join("\n");
  // 行级歌词：时间轴 UI 的数据源（导出以 enhancedLrc 为准）
  editLyricsData.value.data._lyricsBody = lines.map((line) => [line.startMs, line.text]);
  timelineDirty.value = false;
  smartCorrected.value = false;

  fromData.enhancedLrc = wordLyricsToEnhancedLrc(lines, parsed.hasWordTags);
  fromData.useEnhancedLyrics = true;
  lyricsMode.value = "online";
  subtitleEditMode.value = "online";
  useOnlineLyrics.value = true;

  Message.success(`已启用逐字歌词（${lines.length} 行）`);
}

/** 智能纠错：用在线歌词纠正 AI 字幕的错别字，再次点击取消纠错 */
function smartCorrectLyrics() {
  // 取消纠错：恢复为原始 AI 歌词（仅在真正执行过纠错时；时间轴提升的 ai-corrected 不算）
  if (smartCorrected.value) {
    markInternalEditBodyWrite();
    if (originalEditBody.value) {
      editLyricsData.value!.data!._editBody = originalEditBody.value;
    }
    editLyricsData.value!.data!._lyricsBody = [];
    timelineDirty.value = false;
    smartCorrected.value = false;
    lyricsMode.value = "ai";
    subtitleEditMode.value = "ai";
    originalEditBody.value = "";
    fromData.enhancedLrc = "";
    fromData.useEnhancedLyrics = false;
    Message.success("已取消智能纠错");
    return;
  }

  if (!onlineLyrics.value) {
    Message.warning("请先搜索并加载在线歌词");
    return;
  }
  if (!editLyricsData.value?.data?.body) {
    Message.warning("没有可用的 AI 字幕数据");
    return;
  }
  const aiBody = editLyricsData.value.data.body;
  // 使用右侧编辑框的内容（可能来自智能去除算法和用户手动修改的结果）
  const onlineText = editableOnlineLyrics.value;

  const corrected = correctLyrics(aiBody, onlineText);
  if (!corrected) {
    Message.warning("未找到匹配的原曲歌词，跳过纠错");
    return;
  }

  const { lyrics, diffCount } = corrected;
  originalEditBody.value = editLyricsData.value.data._editBody ?? originalAiText.value;
  editLyricsData.value.data._lyricsBody = lyrics;
  markInternalEditBodyWrite();
  editLyricsData.value.data._editBody = lyrics.map((item) => item[1]).join("\n");
  timelineDirty.value = false;
  smartCorrected.value = true;
  lyricsMode.value = "ai-corrected";
  subtitleEditMode.value = "ai-corrected";
  useOnlineLyrics.value = false;
  // 纠错使用 AI 时间轴，清掉可能残留的逐字导出态
  fromData.enhancedLrc = "";
  fromData.useEnhancedLyrics = false;
  Message.success("智能纠错完成，共替换 " + diffCount + " 个字符");
}

function handleLeftPanelPaste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData("text") || "";
  if (/\[\d{1,2}:\d{2}[.:]\d{2,3}\]/.test(text)) {
    Message.warning("检测到带时间轴的歌词，请粘贴到右侧「在线歌词」面板并点击「使用在线歌词」");
  }
}

function handleOk() {
  if (lyricsMode.value === "online") {
    const data = editLyricsData.value!.data!;
    // 超时长收口：确定前统一截断右框（覆盖手动粘贴后未点「使用在线歌词」直接确定的路径），
    // 其后所有归并分支都基于截断后的框解析
    const truncatedBox = truncateLrcText(editableOnlineLyrics.value);
    if (truncatedBox !== editableOnlineLyrics.value) {
      editableOnlineLyrics.value = truncatedBox;
      Message.info("已自动截断超出视频时长的歌词行");
    }

    if (fromData.useEnhancedLyrics) {
      // 逐字歌词归并契约：时间权威 _lyricsBody（总被重基）＞ 框 ＞ enhancedLrc；
      // 文本权威右侧编辑框 ＞ enhancedLrc；字条微调存于 enhancedLrc，
      // 框文本一致时保留（textsDiffer 门——否则 formatKey 用 pristine 重建框后
      // 会从旧字级时间整表覆盖、静默丢掉字条微调）。
      const boxParsed = parseEnhancedLrc(editableOnlineLyrics.value);

      if (timelineDirty.value && data._lyricsBody?.length) {
        const enhParsed = parseEnhancedLrc(fromData.enhancedLrc);
        const countOk = boxParsed.lines.length === data._lyricsBody.length;
        const enhAligned = enhParsed.lines.length === data._lyricsBody.length;
        const textsDiffer =
          !enhAligned || boxParsed.lines.some((line, i) => line.text !== enhParsed.lines[i].text);

        if (countOk && textsDiffer) {
          // 框有待处理文本编辑：框结构按 _lyricsBody 时间重基（每行统一 δ 平移行+字）
          const merged = boxParsed.lines.map((line, i) => {
            const delta = data._lyricsBody![i][0] - line.startMs;
            return {
              startMs: data._lyricsBody![i][0],
              text: line.text,
              words: line.words.map((w) => ({ ...w, startMs: Math.max(0, w.startMs + delta) })),
            };
          });
          fromData.enhancedLrc = wordLyricsToEnhancedLrc(merged, boxParsed.hasWordTags);
          data._lyricsBody = merged.map((line, i): [number, string] => [
            data._lyricsBody![i][0],
            line.text,
          ]);
          data._editBody = merged.map((line) => line.text).join("\n");
        } else if (countOk) {
          // 无待处理文本编辑：不动 enhancedLrc 结构（保住字条微调），仅归并行级时间
          syncEnhancedLrcFromTimeline();
          data._editBody = boxParsed.lines.map((line) => line.text).join("\n");
        } else {
          Message.warning("在线歌词文本行数与时间轴不一致，已保留时间轴编辑");
          data._editBody = data._lyricsBody.map(([, text]) => text).join("\n");
          // enhancedLrc 与时间轴的归并与框无关，独立执行
          syncEnhancedLrcFromTimeline();
        }
      } else {
        // 非 dirty：整表从框重建（框为权威），时间取框原值——对齐只走时间轴 Tab
        if (boxParsed.lines.length === 0) {
          Message.error("在线歌词时间轴无效，请开启时间轴后再使用");
          return;
        }
        data._lyricsBody = boxParsed.lines.map((line) => [line.startMs, line.text]);
        data._editBody = boxParsed.lines.map((line) => line.text).join("\n");
        fromData.enhancedLrc = wordLyricsToEnhancedLrc(boxParsed.lines, boxParsed.hasWordTags);
      }
    } else {
      const parsedLyrics = parseLrcToLyrics(editableOnlineLyrics.value);
      if (timelineDirty.value && data._lyricsBody?.length) {
        // 普通歌词：时间轴已编辑 → 时间保留 _lyricsBody，文本以右侧编辑框为准（行数一致时）
        if (parsedLyrics.length === data._lyricsBody.length) {
          data._lyricsBody = data._lyricsBody.map(([time], index): [number, string] => [
            time,
            parsedLyrics[index][1],
          ]);
          data._editBody = parsedLyrics.map(([, text]) => text).join("\n");
        } else {
          Message.warning("在线歌词文本行数与时间轴不一致，已保留时间轴编辑");
          data._editBody = data._lyricsBody.map(([, text]) => text).join("\n");
        }
      } else {
        // 普通歌词（未触碰时间轴）：整表取框解析结果，无 offset（对齐只走时间轴 Tab）
        if (parsedLyrics.length === 0) {
          Message.error("在线歌词时间轴无效，请开启时间轴后再使用");
          return;
        }
        data._lyricsBody = parsedLyrics;
        data._editBody = parsedLyrics.map(([, text]) => text).join("\n");
      }
    }
  }

  // 导出结果：仅逐字在线歌词保留 enhanced 导出态，其余模式一律回归行级 LRC
  if (!(lyricsMode.value === "online" && fromData.useEnhancedLyrics)) {
    fromData.enhancedLrc = "";
    fromData.useEnhancedLyrics = false;
  }

  subtitleEditMode.value = lyricsMode.value;
  subtitleEdit.value = JSON.parse(JSON.stringify(editLyricsData.value));
  // 工作台确认后有歌词数据，重置 noSubtitle 以便 next() 正常嵌入
  noSubtitle.value = false;

  // 持久化确认结果：跨工作台开关与步骤切换后仍能撤销/继续编辑
  const state = ensureWorkshopState();
  const sourceId = currentSourceId.value || subtitle.value[0] || "empty";
  const label =
    lyricsMode.value === "online"
      ? "在线歌词"
      : (lyricsRecord.label ?? subtitleEdit.value?.lan_doc ?? "歌词");
  lyricsRecord.label = label;
  if (subtitleEdit.value?.data) {
    const applied = clone(subtitleEdit.value);
    state.result = {
      sourceId,
      mode: lyricsMode.value,
      label,
      data: applied,
      enhancedLrc: fromData.enhancedLrc,
      useEnhancedLyrics: fromData.useEnhancedLyrics,
    };
  }
  state.selectedSourceId = sourceId;
  state.skipped = false;
  captureWorkshopDraft();
  error.value = "";
  visible.value = false;
}

const onlineLyricsApis: { label: string; url: string; detailUrl: string }[] = [
  {
    label: "LuoXueAPI",
    url: "https://api.vkeys.cn/v2/music/tencent/search/song?",
    detailUrl: "https://api.vkeys.cn/v2/music/tencent/lyric?",
  },
];

type CachedSearch = {
  songs: Array<{ id: string; name: string }>;
  expiresAt: number;
};

const SEARCH_CACHE_TTL = 15 * 60 * 1000;
const DETAIL_CACHE_TTL = 24 * 60 * 60 * 1000;
const onlineSearchCache = new Map<string, CachedSearch>();
const onlineSearchPending = new Map<string, Promise<CachedSearch>>();
const onlineLyricsCache = new Map<string, { lrc: string; yrc: string; expiresAt: number }>();
const onlineLyricsPending = new Map<string, Promise<{ lrc: string; yrc: string }>>();

function cacheKey(value: string) {
  return value.trim().toLocaleLowerCase();
}

async function fetchOnlineSearch(api: (typeof onlineLyricsApis)[number], word: string) {
  const key = `${api.label}:${cacheKey(word)}`;
  const cached = onlineSearchCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached;
  if (cached) onlineSearchCache.delete(key);

  const pending = onlineSearchPending.get(key);
  if (pending) return pending;

  const url = api.url + new URLSearchParams({ word: word.trim() });
  const task = Promise.race([
    request.get<any>({ url, cookie: false, timeout: 5 }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("搜索请求超时")), 8000)),
  ])
    .then((res: any) => {
      const list = Array.isArray(res?.data)
        ? res.data
            .filter((song: any) => song?.id != null && (song?.name || song?.song))
            .map((song: any) => {
              // 歌手与 id 同层级（singer 字段，可能是字符串或数组）
              const rawSinger = song.singer;
              const singer =
                typeof rawSinger === "string"
                  ? rawSinger
                  : Array.isArray(rawSinger)
                    ? rawSinger.map((s: unknown) => String(s)).join("/")
                    : "";
              return { id: String(song.id), name: String(song.name || song.song), singer };
            })
        : [];
      const result = { songs: list, expiresAt: Date.now() + SEARCH_CACHE_TTL };
      // 仅当搜索结果不为空时才写入缓存，避免空结果导致后续无法重新搜索
      if (list.length > 0) {
        onlineSearchCache.set(key, result);
      }
      return result;
    })
    .finally(() => onlineSearchPending.delete(key));

  onlineSearchPending.set(key, task);
  return task;
}

async function fetchOnlineLyrics(api: (typeof onlineLyricsApis)[number], songId: string) {
  const key = `${api.label}:${songId}`;
  const cached = onlineLyricsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return { lrc: cached.lrc, yrc: cached.yrc };
  if (cached) onlineLyricsCache.delete(key);

  const pending = onlineLyricsPending.get(key);
  if (pending) return pending;

  const task = request
    .get<any>({
      url: api.detailUrl + new URLSearchParams({ id: songId }),
      cookie: false,
    })
    .then((res) => {
      const lrc = res?.data?.lrc;
      if (typeof lrc !== "string" || !lrc) throw new Error("响应中未找到歌词");
      const yrc = typeof res?.data?.yrc === "string" ? res.data.yrc : "";
      // 仅当歌词内容不为空时才写入缓存，避免空结果导致后续无法重新搜索
      if (lrc.length > 0) {
        onlineLyricsCache.set(key, { lrc, yrc, expiresAt: Date.now() + DETAIL_CACHE_TTL });
      }
      return { lrc, yrc };
    })
    .finally(() => onlineLyricsPending.delete(key));

  onlineLyricsPending.set(key, task);
  return task;
}

/** 搜索结果 id 映射，供选中后获取歌词使用 */
const lyricsIdMap = ref<Record<string, string>>({});

async function searchOnlineLyrics() {
  const word = onlineSearch.value.trim();
  if (!word) {
    Message.warning("请输入歌名");
    return;
  }
  onlineLyricsLoading.value = true;
  onlineLyricsOptions.value = [];
  onlineLyricsIndex.value = "";
  loadedOnlineLyricsIndex.value = "";
  onlineLyrics.value = "";
  editableOnlineLyrics.value = "";
  lyricsIdMap.value = {};

  try {
    await Promise.all(
      onlineLyricsApis.map(async (item): Promise<void> => {
        try {
          const result = await fetchOnlineSearch(item, word);
          const opt: SelectOptionGroup = { isGroup: true, label: item.label, options: [] };
          for (const song of result.songs) {
            const value = item.label + "." + song.id;
            // 候选列表展示「歌名 - 歌手」；无歌手信息时只显示歌名
            opt.options.push({
              label: song.singer ? `${song.name} - ${song.singer}` : song.name,
              value,
            });
            lyricsIdMap.value[value] = song.id;
          }
          onlineLyricsOptions.value.push(opt);
          if (!onlineLyricsIndex.value && result.songs.length > 0) {
            const firstValue = `${item.label}.${result.songs[0].id}`;
            onlineLyricsIndex.value = firstValue;
          }
        } catch (err) {
          logger.error("[lyrics] 搜索请求失败 [" + item.label + "]:", err);
          throw err;
        }
      }),
    );
  } catch (err) {
    Message.error("搜索歌词失败" + (err as Error).message);
  } finally {
    onlineLyricsLoading.value = false;
  }
}

/** 把当前工作台状态写入 fromData 会话缓存（关闭工作台/组件卸载时调用） */
function captureWorkshopDraft() {
  if (!currentSourceId.value) return;
  const state = ensureWorkshopState();
  state.drafts[currentSourceId.value] = {
    sourceId: currentSourceId.value,
    editData: clone(editLyricsData.value),
    mode: lyricsMode.value,
    smartCorrected: smartCorrected.value,
    originalAiBody: clone(originalAiBody.value),
    originalAiText: originalAiText.value,
    originalEditBody: originalEditBody.value,
    useOnlineLyrics: useOnlineLyrics.value,
    lyricsType: lyricsType.value,
    onlineLyrics: onlineLyrics.value,
    onlineYrc: onlineYrc.value,
    cachedNormalLyrics: cachedNormalLyrics.value,
    editableOnlineLyrics: editableOnlineLyrics.value,
    onlineSearch: onlineSearch.value,
    onlineLyricsIndex: onlineLyricsIndex.value,
    loadedOnlineLyricsIndex: loadedOnlineLyricsIndex.value,
    onlineLyricsOptions: clone(onlineLyricsOptions.value),
    lyricsIdMap: { ...lyricsIdMap.value },
    timelineDirty: timelineDirty.value,
    timelineBaseline: clone(timelineBaseline.value),
    timelineBaselineEnhanced: timelineBaselineEnhanced.value,
    timelineBaselineEditBody: timelineBaselineEditBody.value,
    enhancedLrc: fromData.enhancedLrc,
    useEnhancedLyrics: fromData.useEnhancedLyrics,
    activeTab: activeTab.value,
    showTimelineText: showTimelineText.value,
    onlineLyricsViewMode: onlineLyricsViewMode.value,
    aiRewritePrompt: aiRewritePrompt.value,
    aiRewriteContent: aiRewriteContent.value,
    bodySwitch: { ...lyricsBodySwitch },
  };
}

/** 恢复工作台草稿（工作台重新打开或步骤切换回来后） */
function restoreWorkshopDraft(draft: LyricsWorkshopDraft) {
  suppressWorkshopRestore = true;
  // 程序性写入 _editBody：不参与“文本编辑→激活撤销”
  markInternalEditBodyWrite();

  currentSourceId.value = draft.sourceId;
  editLyricsData.value = clone(draft.editData) as SubTitle | null;
  lyricsMode.value = draft.mode;
  smartCorrected.value = draft.smartCorrected;
  originalAiBody.value = clone(draft.originalAiBody);
  originalAiText.value = draft.originalAiText;
  originalEditBody.value = draft.originalEditBody;
  useOnlineLyrics.value = draft.useOnlineLyrics;
  lyricsType.value = draft.lyricsType;
  onlineLyrics.value = draft.onlineLyrics;
  onlineYrc.value = draft.onlineYrc;
  cachedNormalLyrics.value = draft.cachedNormalLyrics;
  editableOnlineLyrics.value = draft.editableOnlineLyrics;
  onlineSearch.value = draft.onlineSearch;
  onlineLyricsIndex.value = draft.onlineLyricsIndex;
  loadedOnlineLyricsIndex.value = draft.loadedOnlineLyricsIndex;
  onlineLyricsOptions.value = clone(draft.onlineLyricsOptions);
  lyricsIdMap.value = { ...draft.lyricsIdMap };
  timelineDirty.value = draft.timelineDirty;
  timelineBaseline.value = clone(draft.timelineBaseline);
  timelineBaselineEnhanced.value = draft.timelineBaselineEnhanced;
  timelineBaselineEditBody.value = draft.timelineBaselineEditBody;
  fromData.enhancedLrc = draft.enhancedLrc;
  fromData.useEnhancedLyrics = draft.useEnhancedLyrics;
  activeTab.value = draft.activeTab;
  showTimelineText.value = draft.showTimelineText;
  onlineLyricsViewMode.value = draft.onlineLyricsViewMode;
  aiRewritePrompt.value = draft.aiRewritePrompt;
  aiRewriteContent.value = draft.aiRewriteContent;
  Object.assign(lyricsBodySwitch, draft.bodySwitch);

  // 关闭时详情请求尚未完成：恢复后补一次请求（watcher 已被抑制，不会自动触发）
  const pendingIndex =
    draft.onlineLyricsIndex && draft.onlineLyricsIndex !== draft.loadedOnlineLyricsIndex
      ? draft.onlineLyricsIndex
      : "";

  // watcher 在下一轮 flush 触发，nextTick 后再解除抑制
  nextTick(() => {
    suppressWorkshopRestore = false;
    if (pendingIndex) void loadOnlineLyricsDetail(pendingIndex);
  });
}

function initWorkshop(item: SubTitle) {
  currentSourceId.value = item.id_str || "empty";
  // 程序性写入：重开工作台不参与“文本编辑→激活撤销”
  markInternalEditBodyWrite();
  editLyricsData.value = JSON.parse(JSON.stringify(item)) as Subtitle2;
  if (editLyricsData.value.data) {
    originalAiBody.value = editLyricsData.value.data.body.map((item) => ({ ...item }));
    originalAiText.value = originalAiBody.value
      .map((item) => item.content.replaceAll(/(^♪ )|( ♪$)/g, ""))
      .join("\n");
    // 没有 AI 字幕时默认使用 online 模式，跳过行数校验
    const hasAiBody = editLyricsData.value.data.body.length > 0;
    lyricsMode.value = hasAiBody ? "ai" : "online";
    subtitleEditMode.value = hasAiBody ? "ai" : "online";
    originalEditBody.value = "";
    useOnlineLyrics.value = false;
    timelineDirty.value = false;
    timelineBaseline.value = null;
    timelineBaselineEnhanced.value = null;
    timelineBaselineEditBody.value = null;
    smartCorrected.value = false;
    // 新来源从普通歌词开始；逐字格式只跟随该来源自己的草稿恢复
    lyricsType.value = "normal";
    aiRewriteContent.value = "";
    // 将 ♪ 复选框默认设为勾选（预览时显示 ♪）
    lyricsBodySwitch.note = false;

    const aiText = originalAiText.value;
    if (
      fromData.clipRanges &&
      fromData.clipRanges.length > 0 &&
      editLyricsData.value.data._lyricsBody?.length
    ) {
      editLyricsData.value.data._editBody = editLyricsData.value.data._lyricsBody
        .map((item) => item[1].replaceAll(/(^♪ )|( ♪$)/g, ""))
        .join("\n");
    } else {
      editLyricsData.value.data._editBody = aiText;
    }
  }
  onlineSearch.value = fromData.data?.music_title || "";
  loadedOnlineLyricsIndex.value = "";

  searchOnlineLyrics();
}

/**
 * 创建空的 SubTitle 对象，允许用户使用在线歌词
 */
function createEmptySubtitle(): Subtitle2 {
  return {
    id: 0,
    lan: "ai",
    lan_doc: "AI 字幕",
    is_lock: false,
    subtitle_url: "",
    type: 0,
    id_str: "empty",
    ai_type: 0,
    ai_status: 0,
    data: {
      font_size: 0.5,
      font_color: "#ffffff",
      background_alpha: 0.5,
      background_color: "#ffffff",
      Stroke: "none",
      type: "AI",
      lang: "ai-zh",
      version: "0",
      body: [],
      _editBody: "",
      _lyricsBody: [],
    },
  };
}

/**
 * 打开歌词工作台（常驻按钮调用）
 * 同一来源再次打开时恢复上次关闭时的草稿，不再重置为 AI 初始状态。
 * @param item - 可选的字幕项，如果未提供则根据当前选中的字幕自动匹配，未选则为空
 */
function openWorkshop(item?: SubTitle) {
  const source =
    item ??
    (subtitle.value.length > 0
      ? (subtitles.value.find((s) => s.id_str === subtitle.value[0]) ?? createEmptySubtitle())
      : createEmptySubtitle());
  const sourceId = source.id_str || "empty";
  const draft = fromData.lyricsWorkshop?.drafts?.[sourceId];
  if (draft) {
    restoreWorkshopDraft(draft);
  } else {
    initWorkshop(source);
  }
  visible.value = true;
}

function handleCancel() {
  captureWorkshopDraft();
  // 未确认的草稿不改变导出态
  restoreExportStateFromResult();
  visible.value = false;
}

onBeforeUnmount(() => {
  // 步骤切换/主窗口关闭：保存草稿与选择，供下次进入恢复
  captureWorkshopDraft();
  persistSelection();
  restoreExportStateFromResult();
  document.documentElement.classList.remove("hide-floating-buttons");
});
</script>

<template>
  <div>
    <UiSpin :loading="!fromData.playerData && !error">
      <form @submit.prevent>
        <div class="lyrics-workshop-container" v-if="fromData.playerData">
          <div class="lyrics-workshop-header">
            <UiButton type="primary" @click="openWorkshop()">
              <template #icon>
                <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14">
                  <path
                    d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"
                  />
                </svg>
              </template>
              歌词工作台
            </UiButton>
          </div>
          <UiResult
            v-if="error && !hasAppliedLyrics"
            status="error"
            :title="error"
            subtitle="请查看视频是否有字幕,包括AI字幕,如果没有,请跳过；也可以进入歌词工作台选用在线歌词"
          >
            <template #extra>
              <div style="display: flex; gap: 8px">
                <UiButton type="primary" @click="skipLyrics">跳过字幕嵌入</UiButton>
              </div>
            </template>
          </UiResult>
          <div class="lyrics-list-scroll" v-else>
            <UiAlert
              v-if="appliedResult && (appliedResult.mode !== 'ai' || !subtitles.length)"
              type="success"
              style="margin-bottom: 12px"
            >
              已应用{{ appliedResult.mode === "online" ? "在线歌词" : "歌词工作台结果" }}（{{
                appliedLyricsLineCount
              }}
              行），「下一步」将嵌入该歌词；进入歌词工作台可继续调整，或撤销回 AI 字幕。
            </UiAlert>
            <div class="lyrics-list">
              <div v-for="item in subtitles" :key="item.id">
                <div
                  class="lyrics-card"
                  :class="{ 'lyrics-card-checked': subtitle.includes(item.id_str) }"
                  @click="toggleSubtitle(item.id_str)"
                >
                  <div class="lyrics-card-checkbox">
                    <div class="lyrics-card-checkbox-dot" v-if="subtitle.includes(item.id_str)" />
                  </div>
                  <div class="lyrics-card-content">
                    <div class="lyrics-card-header">
                      <span class="lyrics-card-title">{{ item.lan_doc }}</span>
                    </div>

                    <div v-if="item.data" class="lyrics-card-preview">
                      {{
                        subtitleEdit &&
                        subtitleEdit.data &&
                        item.id_str === subtitleEdit.id_str &&
                        appliedLyricsText
                          ? appliedLyricsText
                          : item.data.body.map((item) => item.content).join("\n")
                      }}
                    </div>
                  </div>
                </div>
              </div>
              <!-- 无 AI 字幕但已通过工作台选定在线歌词：以虚拟卡片展示 -->
              <div
                v-if="!subtitles.length && appliedResult"
                class="lyrics-card lyrics-card-checked"
                @click="openWorkshop()"
              >
                <div class="lyrics-card-checkbox">
                  <div class="lyrics-card-checkbox-dot" />
                </div>
                <div class="lyrics-card-content">
                  <div class="lyrics-card-header">
                    <span class="lyrics-card-title">{{ appliedResult.label || "在线歌词" }}</span>
                  </div>
                  <div class="lyrics-card-preview">{{ appliedLyricsText }}</div>
                </div>
              </div>
            </div>
            <div
              v-if="!subtitles.length && appliedResult"
              style="display: flex; justify-content: center; margin-top: 12px"
            >
              <UiButton size="small" @click="skipLyrics">跳过歌词嵌入</UiButton>
            </div>
          </div>
        </div>
        <UiCheckbox v-model="fromData.externalLyrics" style="margin-top: 8px">
          外置歌词（保存为独立 .lrc 文件，不嵌入音频）
        </UiCheckbox>
        <UiAlert type="warning" style="margin-top: 8px; margin-left: 12px; margin-right: 12px">
          ⚠️ 歌词工作台内的操作（如在线歌词、智能纠错、AI
          改写等）无法被保存至默认规则。批量下载时请使用手工下载模式。
        </UiAlert>
        <Btn @next="next" @prev="$emit('prev')" />
      </form>
    </UiSpin>
    <UiModal v-model:visible="visible" title="歌词工作台" fullscreen>
      <template #footer>
        <UiButton @click="handleCancel"> 取消 </UiButton>
        <UiButton
          type="primary"
          :disabled="!useOnlineLyrics && lyricsBodyLine[0] !== lyricsBodyLine[1]"
          @click="handleOk"
        >
          确定
        </UiButton>
      </template>
      <div v-if="editLyricsData && editLyricsData.data" class="lyrics-workspace">
        <!-- 时间轴 tab 下收起左面板让右列全宽；必须用 v-show 以保留 textarea 的 undo 栈 -->
        <div v-show="activeTab !== '4' || showTimelineText" class="lyrics-left-panel">
          <!-- online 模式文本权威在右框（handleOk 从右框整表重建 _editBody），左面板编辑不生效 -->
          <div v-if="lyricsMode === 'online'" class="lyrics-left-hint">
            ⚠️
            在线歌词模式下左侧文本为只读展示，此处修改不会生效；文本请在右侧「在线歌词」面板编辑，时间对齐请用「时间轴」Tab。
          </div>
          <UiTextarea
            ref="leftTextareaRef"
            class="lyrics-left-textarea"
            v-model="editLyricsData.data._editBody"
            :rows="20"
            :readonly="lyricsMode === 'online'"
            @paste="handleLeftPanelPaste"
          />
          <UiAlert
            v-if="timelineLineMismatch"
            type="warning"
            style="margin-top: 8px; flex-shrink: 0"
          >
            ⚠️ 文本行数（{{ timelineLineMismatch?.text }}）与时间轴行数（{{
              timelineLineMismatch?.timeline
            }}）不一致：请勿增删换行，否则时间轴提交与「下一步」会被阻止；合并歌词时删空一行请保留空行占位。
          </UiAlert>
          <div class="lyrics-left-footer">
            <span>格式化：</span>
            <UiCheckbox v-model="lyricsBodySwitch.note"> ♪ </UiCheckbox>
          </div>
        </div>
        <UiTabs
          class="lyrics-right-panel"
          :active-key="activeTab"
          @change="activeTab = $event"
          :tabs="[
            { key: '1', title: '在线歌词' },
            { key: '2', title: 'AI 改写' },
            { key: '3', title: '结果预览' },
            { key: '4', title: '时间轴' },
          ]"
        >
          <Transition name="lyrics-tab" mode="out-in">
            <div v-if="activeTab === '1'">
              <UiSpin
                style="height: 100%; display: flex; flex-direction: column"
                :loading="onlineLyricsLoading || onlineLyricsLoading2"
                tip="正在搜索在线歌词"
              >
                <div style="display: flex; gap: 8px; flex-wrap: wrap">
                  <UiInput :style="{ width: '160px' }" placeholder="歌名" v-model="onlineSearch" />
                  <UiButton @click="searchOnlineLyrics">
                    <template #icon>
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="2"
                        width="16"
                        height="16"
                      >
                        <circle cx="11" cy="11" r="8" />
                        <path d="M21 21l-4.35-4.35" />
                      </svg>
                    </template>
                  </UiButton>
                  <UiSelect
                    :options="onlineLyricsOptions.flatMap((group) => group.options)"
                    :style="{ width: '160px' }"
                    placeholder="在线歌词"
                    v-model="onlineLyricsIndex"
                  />
                  <UiCheckbox v-model="lyricsBodySwitch.timeAxis">时间轴</UiCheckbox>
                  <UiCheckbox v-model="lyricsBodySwitch.blankChar">空白字符</UiCheckbox>
                  <UiCheckbox v-model="lyricsBodySwitch.metaInfo">元信息</UiCheckbox>
                  <UiCheckbox v-model="lyricsBodySwitch.stripMeta"
                    >智能保留歌词正文（保留时间轴）</UiCheckbox
                  >
                </div>
                <div style="margin: 10px 0; display: flex; align-items: center; gap: 10px">
                  <UiButton
                    :type="useOnlineLyrics ? 'primary' : 'outline'"
                    :disabled="!onlineLyrics"
                    @click="toggleUseOnlineLyrics"
                  >
                    {{ useOnlineLyrics ? "✓ 已使用在线歌词" : "使用在线歌词" }}
                  </UiButton>
                  <UiButton
                    :disabled="!useOnlineLyrics && !smartCorrected"
                    @click="undoReplaceLyrics"
                  >
                    ↩ 撤销
                  </UiButton>
                </div>
                <UiAlert v-if="onlineLyricsOverflow" type="warning" style="margin-bottom: 10px">
                  ⚠️ 在线歌词时长（{{ formatClock(onlineLyricsOverflow.last) }}）超出视频时长（{{
                    formatClock(videoDurationMs)
                  }}），大概率选错了歌曲；下方编辑框与「使用在线歌词」、时间轴均已自动截断超出的
                  {{ onlineLyricsOverflow.dropped }} 句，可换选其它搜索候选核对。
                </UiAlert>
                <UiAlert type="info" style="margin-bottom: 10px">
                  💡
                  使用在线歌词：勾选后会自动替换歌词并使用在线歌词的时间轴。需要调整首句出现位置时，请到「时间轴」标签页用「整体偏移」或拖动色块对齐。为了方便对齐，可以勾选「智能保留歌词正文（保留时间轴）」快速删除在线歌词中的非正文部分（如标题，歌手）。若提示无时间轴，应当勾选「时间轴」选项。
                </UiAlert>
                <div style="margin: 10px 0; display: flex; align-items: center; gap: 8px">
                  <UiButton
                    :type="smartCorrected ? 'primary' : 'outline'"
                    :disabled="!onlineLyrics || useOnlineLyrics"
                    @click="smartCorrectLyrics"
                  >
                    {{ smartCorrected ? "✓ 已纠错" : "智能纠错" }}
                  </UiButton>
                  <UiCheckbox v-model="lyricsBodySwitch.stripMetaPlain"
                    >智能保留歌词正文（纯文本）</UiCheckbox
                  >
                </div>
                <UiAlert type="info" style="margin-bottom: 10px">
                  💡
                  智能纠错：勾选后会保留AI的时间轴，使用在线歌词与AI歌词进行差异比对和自动纠错，智能纠错需要删除所有在线歌词的非歌词正文部分，为了方便可以勾选「智能保留歌词正文（纯文本）」快速删除在线歌词中的非正文部分（如标题，歌手）。
                </UiAlert>
                <div style="flex: 1; overflow: auto; display: flex; flex-direction: column">
                  <div style="display: flex; gap: 8px; margin-bottom: 10px">
                    <UiSelect
                      v-model="lyricsBodySwitch.onlineDiff"
                      :options="
                        Object.entries(diffFunc).map(([key, [label]]) => ({ label, value: key }))
                      "
                      style="width: 140px"
                    />
                    <UiButton
                      @click="
                        onlineLyricsViewMode = onlineLyricsViewMode === 'edit' ? 'diff' : 'edit'
                      "
                    >
                      {{ onlineLyricsViewMode === "edit" ? "查看差异" : "编辑歌词" }}
                    </UiButton>
                    <UiSelect
                      v-model="lyricsType"
                      placeholder="歌词类型"
                      :options="[
                        { label: '普通歌词', value: 'normal' },
                        { label: '逐字歌词', value: 'enhanced' },
                      ]"
                      style="width: 110px"
                    />
                  </div>

                  <div v-if="onlineLyricsViewMode === 'diff'" class="diff-container-textarea">
                    <span
                      v-for="(part, index) in onlineLyricsDiff"
                      :key="index"
                      :class="{
                        'diff-added': part.added,
                        'diff-removed': part.removed,
                      }"
                      >{{ part.value }}</span
                    >
                  </div>
                  <UiTextarea
                    v-else
                    class="online-lyrics-editor"
                    v-model="editableOnlineLyrics"
                    :rows="15"
                    placeholder="在线歌词（可编辑，修改后用于智能纠错）"
                  />
                </div>
              </UiSpin>
            </div>
          </Transition>
          <Transition name="lyrics-tab" mode="out-in">
            <div v-if="activeTab === '2'" style="display: flex; flex-direction: column">
              <div style="display: flex; flex-direction: column; gap: 8px">
                <UiAlert type="info"
                  >将网络歌词给AI进行纠正（此部分未进行维护，可用性未知）</UiAlert
                >

                <UiButton type="primary" @click="aiRewrite">AI 改写</UiButton>
                <div style="position: relative">
                  <UiButton type="primary" @click="showOpenAISettings = !showOpenAISettings">
                    <template #icon>
                      <svg viewBox="0 0 24 24" fill="currentColor" width="14" height="14">
                        <path
                          d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.07.62-.07.94s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.25.41.48.41h3.84c.24 0 .44-.17.47-.41l.36 2.54c.59.24 1.13.56 1.62.94l2.39.96c.22.08.47 0 .59-.22l2.74-1.88c.12-.21.08-.47-.12-.61l-2.03-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"
                        />
                      </svg>
                    </template>
                  </UiButton>
                  <div
                    v-if="showOpenAISettings"
                    style="
                      position: absolute;
                      left: 0;
                      top: 100%;
                      margin-top: 4px;
                      padding: 10px;
                      width: 200px;
                      background-color: var(--color-bg-popup);
                      border-radius: 4px;
                      box-shadow: 0 2px 8px 0 rgba(0, 0, 0, 0.15);
                      z-index: 1000;
                    "
                  >
                    <UiInput
                      placeholder="Host"
                      v-model="userConfig.openai.host"
                      style="margin-bottom: 8px"
                    />
                    <UiInput
                      placeholder="Key"
                      v-model="userConfig.openai.key"
                      style="margin-bottom: 8px"
                    />
                    <UiInput placeholder="Modal" v-model="userConfig.openai.modal" />
                  </div>
                </div>
              </div>
              <UiSpin
                style="margin-top: 10px; flex: 1; overflow: auto; width: 100%"
                :loading="aiRewriteLoading"
              >
                <details
                  style="
                    margin-bottom: 10px;
                    border: 1px solid #e3e5e7;
                    border-radius: 6px;
                    padding: 8px;
                  "
                >
                  <summary style="cursor: pointer; font-weight: 500; margin-bottom: 10px">
                    自定义 Prompt
                  </summary>
                  <div style="display: flex; gap: 8px; margin-bottom: 10px">
                    <UiButton type="primary" @click="aiRewritePrompt += ' {{onlineLyrics}}'">
                      在线歌词
                    </UiButton>

                    <UiButton
                      type="primary"
                      @click="aiRewritePrompt += ' {{danmu}}'"
                      :disabled="true"
                    >
                      添加弹幕
                    </UiButton>
                  </div>
                  <UiTextarea v-model="aiRewritePrompt" :rows="4" />
                </details>
                <div style="margin-bottom: 10px">
                  <UiSelect
                    v-model="lyricsBodySwitch.aiDiff"
                    :options="
                      Object.entries(diffFunc).map(([key, [label]]) => ({ label, value: key }))
                    "
                  />
                  <UiAlert :type="lyricsBodyLine[0] === lyricsBodyLine[2] ? 'success' : 'error'"
                    ><span style="margin-right: 20px">原行数：{{ lyricsBodyLine[0] }}</span
                    ><span>AI行数：{{ lyricsBodyLine[2] }}</span>
                  </UiAlert>
                </div>
                <div class="diff-container-textarea">
                  <span
                    v-for="(part, index) in aiLyricsDiff"
                    :key="index"
                    :class="{
                      'diff-added': part.added,
                      'diff-removed': part.removed,
                    }"
                    >{{ part.value }}</span
                  >
                </div>
              </UiSpin>
            </div>
          </Transition>
          <Transition name="lyrics-tab" mode="out-in">
            <div v-if="activeTab === '3'">
              <UiTextarea
                class="result-preview-editor"
                :model-value="lyricsBodyContent"
                :rows="25"
              />
            </div>
          </Transition>
          <Transition name="lyrics-tab" mode="out-in">
            <div v-if="activeTab === '4'">
              <div style="display: flex; justify-content: flex-end; margin-bottom: 8px">
                <UiButton size="small" type="outline" @click="showTimelineText = !showTimelineText">
                  {{ showTimelineText ? "隐藏文本面板" : "显示文本面板" }}
                </UiButton>
              </div>
              <LyricsTimeline
                :lines="timelineLines"
                :enhanced="fromData.useEnhancedLyrics"
                :word-lines="enhancedWordLines"
                :clip-ranges="fromData.clipRanges"
                :dirty="timelineDirty"
                @commit="onTimelineCommit"
                @commit-words="onTimelineWordCommit"
                @reset-line="onTimelineLineReset"
                @select="onTimelineSelect"
                @reset="resetTimelineEdits"
              />
              <UiAlert type="info" style="margin-top: 8px">
                💡
                时间轴采用「左对齐」编辑逻辑（与常见剪辑软件不同）：每个色块只控制本句的开始时间，右侧自动延伸填充至下一句的开始位置（自动对齐，不产生间隙或重叠）。工作台关闭后仍会记住当前状态；若遇到异常
                bug，请关闭整个下载窗口后重新打开以重置工作状态。
              </UiAlert>
            </div>
          </Transition>
        </UiTabs>
      </div>
    </UiModal>
  </div>
</template>

<style>
/* 歌词列表样式 */
.lyrics-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.lyrics-card {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 16px;
  border: 1px solid #e3e5e7;
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.2s ease;
}

.lyrics-card:hover {
  border-color: #00aeec;
  background: #f5f5f5;
}

.lyrics-card-checked {
  border-color: #00aeec;
  background: #e6f7ff;
}

.lyrics-card-checkbox {
  width: 18px;
  height: 18px;
  border: 2px solid #c9ccd0;
  border-radius: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 2px;
  transition: all 0.2s ease;
}

.lyrics-card-checked .lyrics-card-checkbox {
  background: #00aeec;
  border-color: #00aeec;
}

.lyrics-card-checkbox-dot {
  width: 10px;
  height: 10px;
  background: #fff;
  border-radius: 2px;
}

.lyrics-card-content {
  flex: 1;
  min-width: 0;
}

.lyrics-card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}

.lyrics-card-title {
  font-size: 14px;
  font-weight: 500;
  color: #18191c;
}

.lyrics-card-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  background: #00aeec;
  color: #fff;
  border: none;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.2s ease;
}

.lyrics-card-btn:hover {
  background: #00a1d6;
}

.lyrics-card-preview {
  width: 100%;
  height: 200px;
  white-space: break-spaces;
  overflow-y: auto;
  color: #666;
  font-size: 13px;
  line-height: 1.6;
  background: transparent;
  border-radius: 4px;
  padding: 8px;
}

.lyrics-list-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 12px;
  min-height: 0;
}

.lyrics-workshop-container {
  display: flex;
  flex-direction: column;
  max-height: 65vh;
  overflow: hidden;
}

.lyrics-workshop-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 16px 12px;
  border-bottom: 1px solid #e3e5e7;
  flex-shrink: 0;
}

/* 深色模式 */
body[arco-theme="dark"] .lyrics-card,
body[data-theme="dark"] .lyrics-card {
  border-color: #444;
  background: #2a2a2a;
}

body[arco-theme="dark"] .lyrics-workshop-header,
body[data-theme="dark"] .lyrics-workshop-header {
  border-bottom-color: #444;
}

body[arco-theme="dark"] .lyrics-workshop-container,
body[data-theme="dark"] .lyrics-workshop-container {
  background: #2a2a2a;
}

body[arco-theme="dark"] .lyrics-card:hover,
body[data-theme="dark"] .lyrics-card:hover {
  background: #3a3a3a;
}

body[arco-theme="dark"] .lyrics-card-checked,
body[data-theme="dark"] .lyrics-card-checked {
  background: #173344;
  border-color: #00aeec;
}

body[arco-theme="dark"] .lyrics-card-checkbox,
body[data-theme="dark"] .lyrics-card-checkbox {
  border-color: #555;
}

body[arco-theme="dark"] .lyrics-card-title,
body[data-theme="dark"] .lyrics-card-title {
  color: #e0e0e0;
}

body[arco-theme="dark"] .lyrics-card-preview,
body[data-theme="dark"] .lyrics-card-preview {
  color: #999;
}

/* 深色模式：歌词预览文字 */
body[arco-theme="dark"] .lyrics-preview-text {
  color: #b0b5bb;
}

.lyrics-left-textarea .ui-textarea {
  resize: none;
}

/* 在线歌词编辑框、结果预览框高度 */
.lyrics-right-panel .online-lyrics-editor .ui-textarea,
.lyrics-right-panel .result-preview-editor .ui-textarea {
  min-height: 300px;
}

/* 工作台整体布局 */
.lyrics-workspace {
  display: flex;
  height: 100%;
  min-height: 0;
  gap: 16px;
}

/* 左侧：歌词编辑框 */
.lyrics-left-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  max-height: 100%;
  overflow: hidden;
}
.lyrics-left-textarea {
  flex: 1;
  min-height: 0;
  resize: none;
}
/* 在线歌词模式：左面板只读提示 */
.lyrics-left-hint {
  flex-shrink: 0;
  margin-bottom: 8px;
  padding: 6px 10px;
  border: 1px dashed #91d5ff;
  border-radius: 6px;
  background: #e6f7ff;
  color: #1070b0;
  font-size: 12px;
  line-height: 1.6;
}
body[arco-theme="dark"] .lyrics-left-hint,
body[data-theme="dark"] .lyrics-left-hint {
  background: #112636;
  border-color: #15395b;
  color: #4aa3e8;
}
.lyrics-left-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 0;
  font-size: 14px;
  color: #666;
  flex-shrink: 0;
  border-top: 1px solid #e3e5e7;
  margin-top: 8px;
}

/* 右侧：tab 面板整体可滚动 */
.lyrics-right-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
}
.lyrics-right-panel .ui-tabs-nav {
  flex-shrink: 0;
}
.lyrics-right-panel .ui-tabs-content {
  flex: 1;
  min-height: 0;
  height: auto !important;
  overflow: visible !important;
}

/* 工作台 tab 面板切换动画（out-in：先出后进，避免双面板并排导致布局跳动） */
.lyrics-tab-enter-active,
.lyrics-tab-leave-active {
  transition:
    opacity 0.18s ease,
    transform 0.18s ease;
}
.lyrics-tab-enter-from {
  opacity: 0;
  transform: translateY(6px);
}
.lyrics-tab-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

/* diff 容器 */
.diff-container-textarea {
  min-height: 300px;
  max-height: 500px;
}

.diff-container-textarea {
  overflow-y: scroll;
  white-space: pre-wrap;
  font-family: monospace;
  background: #f5f5f5;
  width: 100%;
  padding-right: 0;
  padding-left: 0;
  color: inherit;
  border: none;
  border-radius: 0;
  outline: 0;
  cursor: inherit;
  display: block;
  box-sizing: border-box;
  padding: 4px 12px;
  font-size: 14px;
  line-height: 1.5715;
  font-family: var(--bew-font-family, var(--bew-fonts-mandarin-cn));
}

/* 差异高亮样式 */
.diff-added {
  background-color: #e6ffe6;
  color: #1a1a1a;
}

.diff-removed {
  background-color: #ffe6e6;
  color: #1a1a1a;
}

/* 深色模式：差异容器背景 */
body[arco-theme="dark"] .diff-container-textarea {
  background: #2a2a2a;
  color: #e0e0e0;
}

/* 深色模式：差异高亮色 */
body[arco-theme="dark"] .diff-added {
  background-color: #1a3a1a;
  color: #90ee90;
}

body[arco-theme="dark"] .diff-removed {
  background-color: #3a1a1a;
  color: #ff6b6b;
}

/* 歌词工作台全屏弹窗打开时，隐藏悬浮按钮防止遮挡 */
html.hide-floating-buttons .wasm-music-floating-entry,
html.hide-floating-buttons .wasm-music-task-center {
  display: none !important;
}
</style>
