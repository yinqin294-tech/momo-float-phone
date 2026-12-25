// lib/novel-types.ts
// 同人文与小说生成阅读 APP（AiPhoneNovelDB）核心类型与默认配置定义。

export type NovelCastMode = "1v1" | "harem" | "char_cp" | "original";
export type NovelStatus = "serializing" | "completed";
export type NovelUiTheme = "dark-atelier" | "clean-site";
export type NovelReaderBg = "day" | "parchment" | "night";

export type NovelCoverTheme =
  | "midnight-rose"
  | "ink-indigo"
  | "amber-paper"
  | "crimson-velvet"
  | "jade-mist"
  | "slate-noir"
  | "plum-dusk";

export const NOVEL_COVER_THEMES: NovelCoverTheme[] = [
  "midnight-rose",
  "ink-indigo",
  "amber-paper",
  "crimson-velvet",
  "jade-mist",
  "slate-noir",
  "plum-dusk",
];

export type NovelTagCategoryId = "worldview" | "trope" | "style" | "custom";

export type NovelTagPool = Record<NovelTagCategoryId, string[]>;

export const DEFAULT_NOVEL_TAG_POOL: NovelTagPool = {
  worldview: [
    "现代都市",
    "ABO",
    "赛博朋克",
    "哨向",
    "西幻魔法",
    "校园青春",
    "民国旧梦",
    "末世求生",
    "娱乐圈",
    "古风权谋",
    "无限流",
    "克苏鲁微恐",
  ],
  trope: [
    "破镜重圆",
    "先婚后爱",
    "死对头变情人",
    "强制爱",
    "暗恋成真",
    "修罗场",
    "双向奔赴",
    "失忆梗",
    "伪骨科",
    "救赎文学",
    "年下克制",
    "替身文学",
    "掉马现场",
    "青梅竹马",
  ],
  style: [
    "酸涩拉扯",
    "高甜日常",
    "慢热细腻",
    "悬疑反转",
    "微虐HE",
    "电影感白描",
    "轻松沙雕",
    "强张力对峙",
    "意识流氛围",
    "狗血抓马",
  ],
  custom: [],
};

export const NOVEL_TAG_CATEGORY_LABELS: Record<NovelTagCategoryId, string> = {
  worldview: "题材 / 世界观",
  trope: "关系 / 经典梗",
  style: "文风 / 节奏",
  custom: "我的自定义标签",
};

/** 参演阵容快照（防角色后续改名或删除导致旧书展示错乱） */
export type NovelCastMember = {
  kind: "character" | "user";
  id: string;
  name: string;
  roleLabel?: string;
};

/** 一本同人文 / 小说主档 */
export type NovelBook = {
  id: string;
  /** 严格多用户隔离："user:<id>" */
  ownerUserId: string;
  title: string;
  authorPenName: string;
  summary: string;
  tags: string[];
  inspirationPrompt: string;
  castMode: NovelCastMode;
  castMembers: NovelCastMember[];
  /** 主绑定角色 ID，用于解析 reading 场景的 API/预设/世界书；纯原创时为 undefined */
  primaryCharacterId?: string;
  status: NovelStatus;
  coverTheme: NovelCoverTheme;
  /** 故事总大纲（开书生成，用户随时可手动编辑） */
  outline: string;
  /** 核心设定、人物关系底色与文风锚点 */
  coreSettings: string;
  /** 预期章数参考 */
  targetChapterHint?: number;
  totalChapters: number;
  totalWordCount: number;
  /** 是否在生成章节时开启作者有话说与伪装评论区 */
  enableComments: boolean;
  /** 防吃书滑动窗口阈值（默认 3 章：已写章数超过该值后早期章节自动折叠为摘要） */
  windowThreshold: number;
  /** 滑动窗口内保留完整正文的最近章数（默认 2 章） */
  recentFullChapters: number;
  lastReadChapterIndex: number;
  createdAt: string;
  updatedAt: string;
};

/** 强制伴生章节结构化摘要（本书剧情记忆库单章节点） */
export type NovelChapterSummary = {
  /** 时间与地点 */
  timeLocation: string;
  /** 本章登场人物 */
  characters: string[];
  /** 核心事件推进 */
  coreEvents: string;
  /** 关键行为与决策 */
  keyActions: string;
  /** 情绪与关系变化 */
  relationChanges: string;
  /** 未解伏笔与钩子 */
  foreshadowing: string;
  editedByUser?: boolean;
};

/** 章节正文实体 */
export type NovelChapter = {
  id: string;
  novelId: string;
  ownerUserId: string;
  /** 0-based（第 1 章为 0） */
  index: number;
  title: string;
  paragraphs: string[];
  wordCount: number;
  isFinale?: boolean;
  /** 生成本章时用户附带的一句话走向微调或催更建议 */
  userDirection?: string;
  summary: NovelChapterSummary;
  authorNote?: string;
  createdAt: string;
  updatedAt: string;
};

/** 评论区楼中楼回复 */
export type NovelCommentReply = {
  id: string;
  authorType: "user" | "reader" | "author";
  authorName: string;
  content: string;
  replyToName?: string;
  createdAt: string;
};

/** 伪装评论区评论（含作者有话说衍生互动与读者评论） */
export type NovelComment = {
  id: string;
  novelId: string;
  chapterId: string;
  ownerUserId: string;
  authorType: "reader" | "author" | "user";
  authorName: string;
  badge?: string;
  content: string;
  likes: number;
  likedByUser?: boolean;
  /** 催更标记：用户点击催更或带建议的催更评论 */
  isUrge?: boolean;
  /** 是否带入下一章生成指令 */
  carryToNextChapter?: boolean;
  replies: NovelCommentReply[];
  createdAt: string;
};

/** 逛站模式（刷书单）候选卡片 */
export type NovelDiscoveryPitch = {
  id: string;
  title: string;
  authorPenName: string;
  tags: string[];
  blurb: string;
  hookLine: string;
  statusBadge: "连载中" | "已完结" | "新坑热更";
  estimatedChapters: string;
  coverTheme: NovelCoverTheme;
};

/** 每位用户的阅读与生成偏好（存 KV 按 ownerUserId 分桶） */
export type NovelUserConfig = {
  uiTheme: NovelUiTheme;
  readerBg: NovelReaderBg;
  readerFontSize: number;
  readerLineHeight: number;
  defaultEnableComments: boolean;
  defaultWindowThreshold: number;
  defaultRecentFullChapters: number;
  tagPool: NovelTagPool;
  /** 上次逛站刷出的书单缓存，避免切页丢失 */
  lastDiscoveryPitches?: NovelDiscoveryPitch[];
};

export const DEFAULT_NOVEL_USER_CONFIG: NovelUserConfig = {
  uiTheme: "dark-atelier",
  readerBg: "night",
  readerFontSize: 17,
  readerLineHeight: 1.9,
  defaultEnableComments: true,
  defaultWindowThreshold: 3,
  defaultRecentFullChapters: 2,
  tagPool: {
    worldview: [...DEFAULT_NOVEL_TAG_POOL.worldview],
    trope: [...DEFAULT_NOVEL_TAG_POOL.trope],
    style: [...DEFAULT_NOVEL_TAG_POOL.style],
    custom: [],
  },
};

/** 聊天「发给角色一起看」富文本分享卡片快照（阶段 3 聊天联动复用） */
export type NovelShareSnapshot = {
  novelId: string;
  ownerUserId: string;
  title: string;
  authorPenName: string;
  coverTheme: NovelCoverTheme;
  status: NovelStatus;
  tags: string[];
  castNames: string[];
  summary: string;
  chapterIndex?: number;
  chapterTitle?: string;
  chapterSummaryText?: string;
  sharedAt: string;
};
