import { GM_getValue, GM_setValue, unsafeWindow } from "$";
import { reactive } from "vue";

import { deepmerge, clone } from "@/utils/deepmerge";
import { logger } from "@/utils/logger";
// import { ClipRanges, Lyrics } from "@ocyss/wasm-music-backend";

export const defaultUserConfig = {
  openai: {
    host: "https://api.openai.com/v1",
    key: "",
    modal: "gpt-4o-mini",
  },
};

export const userConfig = reactive(
  deepmerge(defaultUserConfig, GM_getValue("userConfig", {}), {
    clone: false,
  }),
);

watch(userConfig, (newVal) => {
  // 配置变更日志已禁用
  GM_setValue("userConfig", clone(newVal));
});

export type Lyrics = Array<[number, string]>;
export type ClipRanges = Array<[number, number]>;
export type OutputFormat = "m4a" | "mp3" | "flac" | "ogg";

/** 歌词工作台内容来源/模式 */
export type LyricsMode = "ai" | "ai-corrected" | "online";
/** 歌词类型：normal=普通 LRC，enhanced=逐字 Enhanced LRC */
export type LyricsType = "normal" | "enhanced";

export interface LyricsWorkshopSelectOption {
  label: string;
  value: string | number;
  disabled?: boolean;
}

export interface LyricsWorkshopSelectGroup {
  isGroup: true;
  label: string;
  options: LyricsWorkshopSelectOption[];
}

/** 在线歌词格式化开关（工作台右栏 Tab1） */
export interface LyricsWorkshopBodySwitch {
  timeAxis: boolean;
  blankChar: boolean;
  metaInfo: boolean;
  stripMeta: boolean;
  stripMetaPlain: boolean;
  note: boolean;
  onlineDiff: string;
  aiDiff: string;
}

/**
 * 单个字幕来源的工作台草稿。
 * 工作台关闭/步骤切换后恢复用；主窗口关闭或切换视频时随 fromData.reset() 清空。
 */
export interface LyricsWorkshopDraft {
  sourceId: string;
  editData: Subtitle2 | null;
  mode: LyricsMode;
  smartCorrected: boolean;
  originalAiBody: Body[];
  originalAiText: string;
  originalEditBody: string;
  useOnlineLyrics: boolean;
  lyricsType: LyricsType;
  onlineLyrics: string;
  onlineYrc: string;
  cachedNormalLyrics: string;
  editableOnlineLyrics: string;
  onlineSearch: string;
  onlineLyricsIndex: string;
  /** 已成功加载详情的候选 id（用于恢复时判断是否需要重新请求） */
  loadedOnlineLyricsIndex: string;
  onlineLyricsOptions: LyricsWorkshopSelectGroup[];
  lyricsIdMap: Record<string, string>;
  timelineDirty: boolean;
  timelineBaseline: Lyrics | null;
  timelineBaselineEnhanced: string | null;
  timelineBaselineEditBody: string | null;
  /** 工作台内的逐字歌词文本与逐字导出态（草稿态，确认后才成为导出态） */
  enhancedLrc: string;
  useEnhancedLyrics: boolean;
  activeTab: string;
  showTimelineText: boolean;
  onlineLyricsViewMode: "edit" | "diff";
  aiRewritePrompt: string;
  aiRewriteContent: string;
  bodySwitch: LyricsWorkshopBodySwitch;
}

/** 歌词工作台「确定」后的导出结果 */
export interface LyricsWorkshopResult {
  sourceId: string;
  mode: LyricsMode;
  label: string;
  data: Subtitle2;
  /** 逐字歌词导出态（仅逐字在线歌词非空） */
  enhancedLrc: string;
  useEnhancedLyrics: boolean;
}

/** 歌词工作台会话状态（沿用主窗口生命周期） */
export interface LyricsWorkshopState {
  /** 当前选中的来源 id；"empty" 表示没有 AI 字幕 */
  selectedSourceId: string | null;
  /** 用户明确跳过歌词嵌入 */
  skipped: boolean;
  /** 按来源 id 保存的工作台草稿 */
  drafts: Record<string, LyricsWorkshopDraft>;
  /** 最近一次「确定」的结果（导出以此为准） */
  result: LyricsWorkshopResult | null;
}

/** 逐字歌词：每个字/词的起始时间和持续时间 */
export type WordTiming = { startMs: number; durMs: number; text: string };
/** 逐字歌词行：行起始时间 + 行文本 + 逐字数据 */
export type WordLyricLine = { startMs: number; text: string; words: WordTiming[] };
export type WordLyrics = WordLyricLine[];

export type RecordData = typeof defaultRecordData;

export const defaultRecordData = {
  format: {
    title: "",
    author: "",
    file: "",
  },
  cover: undefined as string | undefined,
  lyrics: undefined as string | undefined,
  clipRanges: null as ClipRanges | null,
  speed: 1,
  outputFormat: "" as OutputFormat,
  // 外置歌词：不嵌入音频，单独保存为 .lrc 文件
  externalLyrics: false,
};

export function normalizeRecordProcessingRule(
  rule: Partial<RecordData> | null | undefined,
): Pick<RecordData, "clipRanges" | "speed" | "outputFormat" | "externalLyrics"> {
  const clipRanges = Array.isArray(rule?.clipRanges)
    ? rule.clipRanges
        .filter(
          (range): range is [number, number] =>
            Array.isArray(range) &&
            range.length >= 2 &&
            Number.isFinite(Number(range[0])) &&
            Number.isFinite(Number(range[1])),
        )
        .map(
          ([start, end]) =>
            [Math.max(0, Math.round(Number(start))), Math.max(0, Math.round(Number(end)))] as [
              number,
              number,
            ],
        )
        .filter(([start, end]) => end > start)
    : null;
  const storedSpeed = Number(rule?.speed);
  const speed =
    Number.isFinite(storedSpeed) && storedSpeed >= 0.5 && storedSpeed <= 2 ? storedSpeed : 1;

  // 输出格式：验证是否为支持的格式
  const supportedFormats = ["m4a", "mp3", "flac", "ogg"];
  const outputFormat =
    rule?.outputFormat && supportedFormats.includes(rule.outputFormat) ? rule.outputFormat : "m4a";

  // 外置歌词：布尔值，默认 false
  const externalLyrics = Boolean(rule?.externalLyrics);

  return {
    clipRanges: clipRanges && clipRanges.length > 0 ? clipRanges : null,
    speed,
    outputFormat,
    externalLyrics,
  };
}

export const defaultData = {
  data: null as MusicData | null,
  err: null as any,
  coverUrl: null as null | string,
  lyricsData: null as null | Lyrics,
  clipRanges: null as null | ClipRanges,
  videoData: null as VideoData | null,
  playerData: null as PlayerData | null,
  videoParse: null as VideoParse | null,

  title: "",
  author: "",
  file: "",
  // 输出格式：m4a | mp3 | flac | ogg
  outputFormat: "m4a" as OutputFormat,
  // 下载/播放倍速
  speed: 1,
  record: defaultRecordData,
  usedefaultconfig: false,
  // 外置歌词：不嵌入音频，单独保存为 .lrc 文件
  externalLyrics: false,
  // Enhanced LRC 字符串（逐字歌词格式）
  enhancedLrc: "",
  // 是否使用逐字歌词
  useEnhancedLyrics: false,
  /**
   * 歌词工作台会话状态：工作台关闭/步骤切换后仍然记忆，主窗口关闭或切换视频时
   * 随 reset() 清空（防止跨视频串数据，也作为工作台异常的最终兜底）。
   */
  lyricsWorkshop: null as LyricsWorkshopState | null,
};

export const fromData = reactive(clone(defaultData));

export const reset = () => {
  deepmerge(fromData, defaultData, { clone: false });
};

unsafeWindow._bilibili_music_fromData = fromData;
unsafeWindow._bilibili_music_userConfig = userConfig;
