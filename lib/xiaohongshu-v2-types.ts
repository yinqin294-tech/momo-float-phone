import type {
  XiaohongshuNote,
  XiaohongshuNotification,
  XiaohongshuSettings,
  XiaohongshuSocialGraph,
  XiaohongshuUserInteractions,
} from "./xiaohongshu-types";

export const XHS_V2_DEFAULT_AVATARS = [
  "/xiaohongshu/avatars/default-01.png",
  "/xiaohongshu/avatars/default-02.png",
  "/xiaohongshu/avatars/default-03.png",
  "/xiaohongshu/avatars/default-04.png",
  "/xiaohongshu/avatars/default-05.png",
  "/xiaohongshu/avatars/default-06.png",
] as const;

export type XhsWorldviewMode = "default" | "custom";

export type XhsCustomWorldview = {
  name: string;
  keywords: string[];
  eraAndSetting: string;
  platformCulture: string;
  npcArchetypes: string;
  tabooOrRules?: string;
  generatedBy: "manual" | "ai";
  updatedAt: string;
};

export type XhsSavedWorldview = {
  id: string;
  name: string;
  customWorld: XhsCustomWorldview;
};

export type XhsWorldviewConfig = {
  mode: XhsWorldviewMode;
  activeSavedId?: string;
  customWorld: XhsCustomWorldview;
  savedWorlds: XhsSavedWorldview[];
};

export const DEFAULT_XHS_CUSTOM_WORLDVIEW: XhsCustomWorldview = {
  name: "未命名专属世界观",
  keywords: [],
  eraAndSetting: "与当下相近的都市日常背景，城市节奏鲜活，各行业与圈层交织。",
  platformCulture: "碎片化分享、探店吐槽、行业吃瓜、情感树洞与热梗传播。",
  npcArchetypes: "打工人、学生党、自由职业者、领域博主、热心路人、吃瓜网友与毒舌杠精。",
  tabooOrRules: "保持真实互联网社区口吻，不打破次元壁。",
  generatedBy: "manual",
  updatedAt: "",
};

export const DEFAULT_XHS_WORLDVIEW_CONFIG: XhsWorldviewConfig = {
  mode: "default",
  customWorld: { ...DEFAULT_XHS_CUSTOM_WORLDVIEW },
  savedWorlds: [],
};

export type XhsAccountKind =
  | "user_main"
  | "user_alt"
  | "character_main"
  | "character_alt"
  | "npc";

/**
 * 角色自主身份策略：
 * - public_only: 只开公开大号
 * - public_and_hidden_alt: 有公开大号 + 私下另养隐藏马甲小号
 * - hidden_mask_only: 不公开大号，仅以隐藏马甲冲浪
 */
export type XhsCharacterIdentityStrategy =
  | "public_only"
  | "public_and_hidden_alt"
  | "hidden_mask_only";

export type XhsIdentityMask = {
  isHidden: boolean;
  /** 内部一致性原因，前端正常态严禁展示 */
  maskReason?: string;
  /** 兼容旧字段：单用户时代的掉马标记（迁移后严禁提升为公开自爆） */
  exposedToUser: boolean;
  /** 公开自爆：全服所有 user 均可见真实身份 */
  exposedPublicly?: boolean;
  /** 私下对特定 ownerUserId 掉马：仅该列表内的 viewer 可见真实身份，对其他 user 零剧透 */
  exposedToUserIds?: string[];
  exposedCluesByUserId?: Record<string, { at: string; clue?: string }>;
  exposedAt?: string;
  exposedClue?: string;
};

/** NPC 主播持久化人设（一次生成、全站跨直播/私信/主页复用，保持长相与性格前后一致） */
export type XhsNpcLivePersona = {
  personality: string;
  /** 固定外貌描写（供视频直播生图锚定防换头） */
  appearancePrompt: string;
  voiceStyle: string;
  catchphrase: string;
  liveTags: string[];
  generatedAt?: string;
};

export type XhsAccountProfile = {
  id: string;
  /** 全站唯一可精确搜索的小红书号 */
  xhsId: string;
  kind: XhsAccountKind;
  ownerUserId: string;
  /** 仅 character_main / character_alt 绑定真实角色卡 ID */
  linkedCharacterId?: string;
  /** 仅「角色」APP 关系网关联的重要 NPC / 配角轻量账号使用，防止被重复克隆清理器误删 */
  linkedNpcCharacterId?: string;
  nickname: string;
  avatar: string;
  /** 用户本地上传头像持久化到 IndexedDB 的资产 ID（避免 KV 存大体积 base64） */
  avatarAssetId?: string;
  coverImageAssetId?: string;
  bio: string;
  gender: string;
  ipLocation: string;
  verifiedTitle?: string;
  tags: string[];
  followerCount: number;
  followingCount: number;
  likedAndSavedCount: number;
  /** 观众财富等级 Lv.1 ~ Lv.60 */
  wealthLevel: number;
  /** 角色 / NPC 是否满足粉丝量级(≥1000)且人设本身有营业意愿开设粉丝群 */
  hasFanGroup?: boolean;
  /** 角色开播人设意愿：willing=愿意开播，rare=偶尔，never=社恐/低调/厌镜头不开播 */
  liveWillingness?: "willing" | "rare" | "never";
  liveWillingnessReason?: string;
  identityMask?: XhsIdentityMask;
  /** NPC 主播持久化直播人设 */
  livePersona?: XhsNpcLivePersona;
  generationState: "manual" | "generated" | "pending";
  generatedWorldviewHash?: string;
  identityStrategy?: XhsCharacterIdentityStrategy;
  syncedFromChatIdentity?: boolean;
  hasAltAccount?: boolean;
  altAccountIds?: string[];
  createdAt: string;
  updatedAt: string;
};

export type XhsCharacterRosterEntry = {
  characterId: string;
  generated: boolean;
  generatedAt?: string;
  strategy?: XhsCharacterIdentityStrategy;
  /** 方案 A 公开入口可见账号：公开大号，或已掉马账号；纯隐身未掉马时为 null */
  publicAccount: XhsAccountProfile | null;
  /** 仍处于隐身态的隐藏马甲列表（仅调试开关开启或内部逻辑使用，常规 UI 严禁剧透） */
  hiddenAccounts: XhsAccountProfile[];
  /** 已掉马翻转的马甲小号 */
  exposedAltAccounts: XhsAccountProfile[];
};

export type XhsSearchAccountHit = {
  account: XhsAccountProfile;
  matchedBy: "xhsId_exact" | "xhsId_partial" | "nickname" | "tag";
};

export type XhsSearchTopicHit = {
  tag: string;
  noteCount: number;
  totalLikes: number;
  trend?: XhsHotTrend;
};

export type XhsComprehensiveSearchResult = {
  query: string;
  accounts: XhsSearchAccountHit[];
  notes: XhsNoteV2[];
  topics: XhsSearchTopicHit[];
};

export type XhsTextVideoScene = {
  id: string;
  atSec: number;
  /** 批次 4C：单帧时长秒数（可选，缺省按相邻 atSec 或默认 4s 推进，严格向下兼容老视频） */
  durationSec?: number;
  visualDesc: string;
  /** 批次 4C：镜头/动作说明（如：缓慢推进特写 / 俯拍拉远） */
  cameraAction?: string;
  subtitle: string;
  /** 批次 4C：配乐/音效氛围标签（如：咖啡杯轻碰声 / 雨声渐起） */
  audioAmbience?: string;
  stickerNote?: string;
};

export type XhsTextVideoScript = {
  durationSec: number;
  bgmTitle: string;
  aspectMood: string;
  scenes: XhsTextVideoScene[];
};

export type XhsNoteVisibilityMode =
  | "public"
  | "followers"
  | "following"
  | "mutual"
  | "allow_list"
  | "deny_list"
  | "private";

export type XhsNoteVisibility = {
  mode: XhsNoteVisibilityMode;
  /** 仅 allow_list / deny_list 使用：目标账号 ID 列表（兼容角色 ID） */
  accountIds?: string[];
};

export type XhsNoteCommentPermission =
  | "everyone"
  | "followers"
  | "following"
  | "mutual"
  | "closed";

export type XhsNoteV2 = XiaohongshuNote & {
  authorAccountId?: string;
  authorXhsId?: string;
  /** 仅用于隐藏马甲发帖后的内部事件归属，前端常规视图严禁透底 */
  hiddenCharacterId?: string;
  videoScript?: XhsTextVideoScript;
  /** 批次 4B：帖子精细可见性（缺省视为公开 public） */
  visibility?: XhsNoteVisibility;
  /** 批次 4B：帖子评论区权限（缺省视为所有人可评 everyone） */
  commentPermission?: XhsNoteCommentPermission;
};

export type XhsHotTrend = {
  id: string;
  rank: number;
  keyword: string;
  badge?: "爆" | "热" | "新" | "沸";
  heatValue: number;
  category: "world" | "character" | "user_viral" | "live_clip" | "internet_meme";
  summary: string;
  relatedAccountIds?: string[];
  relatedNoteIds: string[];
  updatedAt: string;
};

export type XhsDmMessageV2 = {
  id: string;
  senderAccountId: string;
  text: string;
  stickerName?: string;
  stickerUrl?: string;
  cardType?: "text" | "note_share" | "live_invite" | "fan_group_invite";
  cardRefId?: string;
  recalled?: boolean;
  recalledAt?: string;
  recalledBy?: "user" | "peer";
  /** 批次 4A：单侧视角删除墓碑（跨 user 共享会话中仅对这些 accountId 隐藏，不影响对方历史） */
  deletedForAccountIds?: string[];
  createdAt: string;
  read: boolean;
};

export type XhsDmThreadV2 = {
  id: string;
  ownerAccountId: string;
  peerAccountId: string;
  /** 规范化双向参与者对（跨 user 共享会话检索用） */
  participantAccountIds?: [string, string];
  peerHasReplied: boolean;
  userSentBeforeReplyCount: number;
  messages: XhsDmMessageV2[];
  unreadCount: number;
  /** 跨 user 共享会话按账号分别统计未读数 */
  unreadByAccountId?: Record<string, number>;
  /** 跨 user 私信是否允许 AI 代回（默认 false，按会话持久化） */
  allowAiAutoReply?: boolean;
  /** 批次 4A：单侧删除会话墓碑（跨 user 不影响对方侧会话与历史） */
  deletedForAccountIds?: string[];
  /** 批次 4A：单侧清空时间线（该账号仅显示 createdAt 晚于此 ISO 时间的新消息） */
  clearedBeforeByAccountId?: Record<string, string>;
  updatedAt: string;
};

export type XhsFanGroupMessageV2 = {
  id: string;
  senderAccountId: string;
  senderName: string;
  text: string;
  stickerName?: string;
  stickerUrl?: string;
  activityKind?: "chain" | "poll";
  activityId?: string;
  groupChain?: import("./group-activity").GroupChainRecord;
  groupPoll?: import("./group-activity").GroupPollRecord;
  recalled?: boolean;
  recalledAt?: string;
  recalledBy?: "user" | "other";
  createdAt: string;
};

export type XhsFanGroupV2 = {
  id: string;
  ownerAccountId: string;
  name: string;
  announcement: string;
  avatar: string;
  joinRule: "open" | "follow_required" | "wealth_level_min";
  minWealthLevel?: number;
  memberAccountIds: string[];
  messages: XhsFanGroupMessageV2[];
  joined: boolean;
  /** 批次 4A：群主解散标记（解散后从全站群列表隐藏并停止推送） */
  dissolved?: boolean;
  dissolvedAt?: string;
  updatedAt: string;
};

export type XhsGiftCategory = "casual" | "romantic" | "luxury" | "supreme";

export type XhsGiftEffectTier = "normal" | "banner" | "fullscreen";

export type XhsGiftDefinition = {
  id: string;
  name: string;
  icon: string;
  coins: number;
  category: XhsGiftCategory;
  effectTier: XhsGiftEffectTier;
  accentColor: string;
  /** 本地上传的自定义礼物图片资产 ID（存于 IndexedDB，存在时优先渲染图片） */
  imageAssetId?: string;
  /** 是否为用户新增的自定义礼物 */
  isCustom?: boolean;
  /** 是否已下架隐藏（送礼面板与角色刷礼自动过滤） */
  hidden?: boolean;
};

export type XhsGiftCatalogOverrides = {
  patchedBuiltins?: Record<string, Partial<Omit<XhsGiftDefinition, "id" | "isCustom">>>;
  customGifts?: XhsGiftDefinition[];
};

export type XhsLiveDanmakuKind =
  | "chat"
  | "enter_vip"
  | "gift"
  | "system"
  | "host_speech"
  | "host_action"
  | "pk_notice"
  | "mic_speech";

export type XhsLiveDanmakuItem = {
  id: string;
  kind: XhsLiveDanmakuKind;
  senderAccountId?: string;
  senderName: string;
  wealthLevel?: number;
  fanBadge?: string;
  text: string;
  giftId?: string;
  giftName?: string;
  giftIcon?: string;
  giftImageAssetId?: string;
  giftCoins?: number;
  giftCount?: number;
  createdAt: string;
};

export type XhsLiveContributor = {
  accountId: string;
  nickname: string;
  avatar: string;
  wealthLevel: number;
  totalCoins: number;
};

export type XhsLivePkState = {
  status: "idle" | "active" | "punishment" | "finished";
  opponentAccountId: string;
  opponentNickname: string;
  opponentAvatar: string;
  opponentCharacterId?: string;
  myScore: number;
  opponentScore: number;
  endsAt: string;
  snipeAlert?: string;
  punishmentText?: string;
  winner?: "me" | "opponent" | "draw";
};

export type XhsLiveMicSlot = {
  slotIndex: number;
  guestAccountId: string;
  guestNickname: string;
  guestAvatar: string;
  guestArchetype: "superfan" | "troll" | "character_real" | "character_masked" | "passerby";
  linkedCharacterId?: string;
  isMuted: boolean;
  recentLines: string[];
};

export type XhsLiveLuckyBag = {
  id: string;
  totalCoins: number;
  slots: number;
  endsAt: string;
  condition: "comment" | "follow";
  keyword?: string;
  claimedBy: string[];
  userClaimed?: boolean;
};

export type XhsLiveSummaryReport = {
  durationSec: number;
  peakViewerCount: number;
  totalLikes: number;
  earnedBeans: number;
  withdrawableCny: number;
  newFollowersCount: number;
  topContributor?: { accountId: string; nickname: string; totalCoins: number; wealthLevel: number };
  highlightHeadline: string;
  highlightSummary: string;
  involvedCharacterIds: string[];
  endedAt: string;
};

export type XhsLiveBroadcastType = "video" | "audio";

export type XhsLiveStageHistoryItem = {
  id: string;
  mediaRef: string;
  caption?: string;
  visualPrompt?: string;
  trigger: "first_frame" | "manual" | "scene_change";
  createdAt: string;
};

export type XhsLiveTriggerMode = "manual" | "interval";

export type XhsLivePreferences = {
  /** API 触发节奏：manual=仅互动/手动推进（默认）；interval=定时自动拉取 */
  triggerMode: XhsLiveTriggerMode;
  /** 定时自动调用间隔秒数（支持 15 / 30 / 60 / 120 或自定义 10~600 秒） */
  intervalSec: number;
  /** 视频直播进房/开播自动生成首张定妆图（默认开启；未配生图 API 时静默降级） */
  autoFirstFrameImage: boolean;
  /** 剧情/动作变化自动重绘（默认关闭，平时靠手动抓拍省费） */
  autoSceneChangeImage: boolean;
};

export const XHS_LIVE_MIN_INTERVAL_SEC = 10;
export const XHS_LIVE_MAX_INTERVAL_SEC = 600;
export const XHS_LIVE_INTERVAL_PRESETS = [15, 30, 60, 120] as const;

export const DEFAULT_XHS_LIVE_PREFERENCES: XhsLivePreferences = {
  triggerMode: "manual",
  intervalSec: 30,
  autoFirstFrameImage: true,
  autoSceneChangeImage: false,
};

export type XhsLiveRoomV2 = {
  id: string;
  mode: "user_host" | "watch_host";
  /** 双模式直播：video=视频露脸直播（老存档缺省兼容视为 video）；audio=语音声控/电台直播 */
  broadcastType?: XhsLiveBroadcastType;
  hostAccountId: string;
  hostNickname: string;
  hostAvatar: string;
  hostCharacterId?: string;
  title: string;
  category: string;
  themePrompt: string;
  allowMic: boolean;
  status: "live" | "ended";
  viewerCount: number;
  peakViewerCount: number;
  likeCount: number;
  earnedBeans: number;
  newFollowersCount: number;
  danmaku: XhsLiveDanmakuItem[];
  contributors: XhsLiveContributor[];
  pkState?: XhsLivePkState;
  micSlots: XhsLiveMicSlot[];
  luckyBag?: XhsLiveLuckyBag;
  /** 用户自播上传的本地出镜图/封面图（chat-asset-storage IndexedDB assetId） */
  stageImageAssetId?: string;
  /** 视频直播最近一张生图 API 产图缓存引用（media-store://...） */
  stageMediaRef?: string;
  /** 视频直播抓拍/换镜头历史记录（最多保留 8 条） */
  stageMediaHistory?: XhsLiveStageHistoryItem[];
  /** 当前镜头/画面状态微字幕（不糊脸的极简状态描述） */
  stageCaption?: string;
  /** 本场触发剧情变化自动重绘次数 */
  stageSceneChangedCount?: number;
  /** 主播人设摘要（供直播间信息条与多轮对话复用） */
  hostPersonaSummary?: string;
  /** 计划直播时长（分钟，通常 25~90 分钟，到期自动结算归档） */
  plannedDurationMin?: number;
  /** 自动/手动关播后的轻量回顾摘要 */
  endSummary?: string;
  endedReason?: "manual" | "expired";
  /** 用户开播后已触发关注角色通知的时间戳 */
  hostWatchersNotifiedAt?: string;
  /** 收到开播提醒的角色自主观看决策记录 */
  characterWatchDecisions?: XhsLiveWatchDecision[];
  summaryReport?: XhsLiveSummaryReport;
  startedAt: string;
  endedAt?: string;
};

export type XhsLiveWatchDecision = {
  characterId: string;
  decision: "watch" | "skip";
  reason?: string;
  decidedAt: string;
};

export type XhsCharacterLiveOverride = "auto" | "allow" | "never";

export type XhsLiveRoomRecord = XhsLiveRoomV2;

export type XhsEconomyLedgerItem = {
  id: string;
  kind: "recharge" | "gift_out" | "gift_in" | "withdraw";
  coins: number;
  cnyAmount?: number;
  channel?: "wallet" | "bank_card";
  note: string;
  createdAt: string;
};

export type XhsCoreBucket = {
  version: 2;
  ownerUserId: string;
  registered: boolean;
  activeUserAccountId: string | null;
  userAccountIds: string[];
  /** 当前 user 所在同服世界 ID（默认 "default"；同 worldviewId 下的所有 user 共享世界池） */
  activeWorldviewId?: string;
  worldview: XhsWorldviewConfig;
  settings: XiaohongshuSettings;
  debug: {
    revealHiddenMasksInDebug: boolean;
  };
  migratedFromLegacyV1?: boolean;
  updatedAt: string;
};

export const XHS_DEFAULT_WORLDVIEW_ID = "default";

export type XhsWorldRegistryEntry = {
  id: string;
  name: string;
  mode: XhsWorldviewMode;
  customWorld?: XhsCustomWorldview;
  updatedAt: string;
};

export type XhsWorldRegistry = {
  version: 1;
  worlds: Record<string, XhsWorldRegistryEntry>;
  /** 已完成老存档无损合并入世界池的 ownerUserId 列表 */
  migratedOwnerUserIds: string[];
  updatedAt: string;
};

export type XhsAutoActivityConfig = {
  /** 总开关：出厂默认关闭（防老用户升级后不知情消耗 Token）；手动发帖反应与「立即发帖」不受影响 */
  enabled: boolean;
  /** 参与定时自动发笔记的角色 ID 列表（受 excludedCharacterIds 约束） */
  autoPostCharacterIds: string[];
  /** 参与定时自动刷小红书（巡检信息流点赞/评论）的角色 ID 列表（受 excludedCharacterIds 约束） */
  autoBrowseCharacterIds: string[];
  /** 最短自动发帖间隔（分钟，默认 180 = 3 小时，范围 5~2880） */
  postIntervalMinMinutes: number;
  /** 最长自动发帖间隔（分钟，默认 720 = 12 小时，范围 10~4320） */
  postIntervalMaxMinutes: number;
  /** 自动刷小红书巡检间隔（分钟，默认 30，范围 2~360） */
  browseIntervalMinutes: number;
  /** 首条评论延迟（秒，默认 90，范围 5~600） */
  firstCommentDelaySec: number;
  /** 后续评论间隔（秒，默认 45，范围 5~300） */
  commentGapSec: number;
  /** NPC 互动延迟（分钟，默认 10，范围 1~60） */
  npcReactionDelayMin: number;
  /** 角色回复 NPC 评论延迟（秒，默认 8，范围 1~60） */
  replyDelaySec: number;
  /** 1. 其他角色刷到该帖子的概率（0~100） */
  seePostProb: number;
  /** 2. 其他角色点赞的概率（0~100） */
  likeProb: number;
  /** 3. 其他角色评论/回复的概率（0~100） */
  commentProb: number;
  /** 4. 发帖角色回复评论的概率（0~100） */
  authorReplyProb: number;
  /** 5. 其他 NPC（路人）评论/回复的概率（0~100） */
  npcCommentProb: number;
  /** 6. 收到关注对象开播提醒后进房观看的概率权重（0~100，供批次 3 直播开播通知读取） */
  liveWatchProb: number;
  /** 优先联动「角色」APP 关系网（默认开启）：刷帖优先看到有关系的角色帖子并注入双方关系，发帖/补评时优先安排关联的重要 NPC 现身评论区 */
  prioritizeRelationNetwork?: boolean;
};

export const DEFAULT_XHS_AUTO_ACTIVITY_CONFIG: XhsAutoActivityConfig = {
  enabled: false,
  autoPostCharacterIds: [],
  autoBrowseCharacterIds: [],
  postIntervalMinMinutes: 180,
  postIntervalMaxMinutes: 720,
  browseIntervalMinutes: 30,
  firstCommentDelaySec: 90,
  commentGapSec: 45,
  npcReactionDelayMin: 10,
  replyDelaySec: 8,
  seePostProb: 55,
  likeProb: 70,
  commentProb: 45,
  authorReplyProb: 60,
  npcCommentProb: 50,
  liveWatchProb: 65,
  prioritizeRelationNetwork: true,
};

export type XhsAutoPostSchedule = {
  characterId: string;
  lastPostAt: number;
  nextPostAt: number;
};

export type XhsPendingInteractionTask = {
  id: string;
  kind: "char_browse" | "char_reply" | "npc_comment";
  noteId?: string;
  characterId?: string;
  fireAt: number;
};

export type XhsWorldScheduleBucket = {
  worldviewId: string;
  postSchedules: Record<string, XhsAutoPostSchedule>;
  lastBrowseAtByCharId: Record<string, number>;
  lastGlobalAutoRunAt: number;
  pendingTasks: XhsPendingInteractionTask[];
  updatedAt: string;
};

export type XhsWorldConfigBucket = {
  worldviewId: string;
  name: string;
  mode: XhsWorldviewMode;
  customWorld?: XhsCustomWorldview;
  /**
   * 「参与此世界的角色」采用排除列表（excludedCharacterIds）：
   * - 老存档与后续新建角色默认全部参与当前世界；
   * - 用户在设置面板取消勾选某角色（如古风/修仙角色）即加入此排除列表，全站搜号/广场/评论/直播/定时活跃立即隔离。
   */
  excludedCharacterIds: string[];
  /** 世界级小红书定时自动活跃与互动概率配置（同服共享，防止多 user 重复触发） */
  autoActivity?: XhsAutoActivityConfig;
  /** 角色是否会开直播的手动覆盖（auto=跟随人设，allow=允许开播，never=永不开播） */
  characterLiveOverride?: Record<string, XhsCharacterLiveOverride>;
  updatedAt: string;
};

export type XhsFollowEdge = {
  followerAccountId: string;
  followeeAccountId: string;
  createdAt: string;
};

export type XhsUserPrivateBucket = {
  ownerUserId: string;
  feedHiddenNoteIds: string[];
  notifications: XiaohongshuNotification[];
  userInteractions: XiaohongshuUserInteractions & {
    likedCommentIds?: string[];
    dislikedCommentIds?: string[];
  };
  searchHistory?: string[];
  blockedAccountIds?: string[];
  blockedAtById?: Record<string, string>;
  /** 批次 4A：用户主动退出的粉丝群 ID（从该用户群列表移除并停止新消息推送） */
  leftFanGroupIds?: string[];
  livePreferences?: XhsLivePreferences;
  updatedAt: string;
};

/**
 * 角色独立小红书私有桶（键名：`xhs:v2:char:<characterId>:private`）：
 * - 沉淀角色后台自动刷小红书的浏览足迹、点赞、收藏、评论、未读提醒；
 * - 承载查手机视角下替角色执行的黑名单、搜索历史、已退群、隐藏笔记以及当前切换的大号/马甲指针；
 * - 完整纳入 `xhs:v2:` 前缀备份，且与所有真实用户私有桶严格隔离。
 */
export type XhsCharacterPrivateBucket = {
  characterId: string;
  /** 查角色手机时当前正在浏览/操作的账号 ID（公开大号或隐藏马甲，仅作本地视角指针，不触发掉马） */
  activeAccountId?: string | null;
  /** 角色浏览足迹（按最近浏览倒序去重，上限 120 条） */
  viewedNoteIds: string[];
  feedHiddenNoteIds: string[];
  notifications: XiaohongshuNotification[];
  userInteractions: XiaohongshuUserInteractions & {
    likedCommentIds?: string[];
    dislikedCommentIds?: string[];
  };
  searchHistory?: string[];
  blockedAccountIds?: string[];
  blockedAtById?: Record<string, string>;
  leftFanGroupIds?: string[];
  updatedAt: string;
};

/**
 * 小红书 V2 统一双视角上下文：
 * - user：真实用户视角（主小红书，或反查手机严格锁定的 ownerUserId）；
 * - character：角色视角（查角色手机，可自由在大号与隐藏马甲间切换且绝不越权触发掉马）。
 */
export type XhsActorPerspective =
  | {
      kind: "user";
      ownerUserId: string;
      worldviewId?: string;
      /** 可选指定用户主/小号；缺省读取该 ownerUserId 的 activeUserAccountId */
      accountId?: string | null;
    }
  | {
      kind: "character";
      characterId: string;
      /** 当前观察该角色手机的真实用户 ID（用于解析所在 worldviewId；绝不读取其私有桶或钱包） */
      observerOwnerUserId: string;
      worldviewId?: string;
      /** 可选指定角色大号或隐藏马甲；缺省读取角色私有桶 activeAccountId 或公开大号 */
      accountId?: string | null;
    };

export type XhsV2UpdateEventDetail = {
  scope?: "world" | "user" | "character";
  ownerUserId?: string;
  characterId?: string;
  worldviewId?: string;
  bucket?: string;
};

export type XhsAccountsBucket = {
  accounts: Record<string, XhsAccountProfile>;
  xhsIdIndex: Record<string, string>;
  characterAccountIds: Record<string, string[]>;
  characterGeneratedAt: Record<string, string>;
  updatedAt: string;
};

export type XhsContentBucket = {
  notes: XhsNoteV2[];
  feedHiddenNoteIds: string[];
  notifications: XiaohongshuNotification[];
  userInteractions: XiaohongshuUserInteractions;
  hotTrends: XhsHotTrend[];
  searchHistory?: string[];
  updatedAt: string;
};

export type XhsSocialBucket = {
  socialGraph: XiaohongshuSocialGraph;
  dmThreads: XhsDmThreadV2[];
  fanGroups: XhsFanGroupV2[];
  /** 小红书账号级黑名单（按 ownerUserId 严格隔离，绝不影响聊天 APP 黑名单） */
  blockedAccountIds?: string[];
  blockedAtById?: Record<string, string>;
  updatedAt: string;
};

export type XhsLiveBucket = {
  activeRoomId: string | null;
  rooms: XhsLiveRoomRecord[];
  /** 直播节奏与三级生图偏好（按 ownerUserId 严格隔离） */
  preferences?: XhsLivePreferences;
  updatedAt: string;
};

export type XhsEconomyBucket = {
  coins: number;
  withdrawableBeans: number;
  totalSpentCoins: number;
  wealthLevel: number;
  ledger: XhsEconomyLedgerItem[];
  /** 用户自定义礼物工坊配置（按 ownerUserId 严格隔离） */
  giftCatalogOverrides?: XhsGiftCatalogOverrides;
  updatedAt: string;
};
