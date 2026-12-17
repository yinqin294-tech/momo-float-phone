import type { CalendarAvailability, CalendarScheduleItem } from "./calendar-types";

/** 时间线块的核心状态枚举（供日程引擎、状态栏、后续地图位置派生共用） */
export type WorldActivityState = "home" | "out" | "moving" | "sleeping" | "working" | "other";

/** 时间线块的生成来源 */
export type WorldBlockSource =
  | "rolling"
  | "chat_change"
  | "story"
  | "renew"
  | "fallback"
  | "offline_backfill"
  | "manual";

/** 世界事件影响标签（严格限幅，供后续金融/剧情/购物模块订阅） */
export type WorldEventImpact = {
  industry?: string;
  company?: string;
  direction?: "up" | "down" | "neutral";
  /** 强度严格限制为 1 ~ 3 */
  intensity: 1 | 2 | 3;
};

/** 挂载在日程块上的可空事件标签 */
export type WorldScheduleEventTag = {
  type: string;
  summary?: string;
  industry?: string;
  company?: string;
  direction?: "up" | "down" | "neutral";
  intensity?: 1 | 2 | 3;
};

export type WorldEventSource = "schedule" | "story" | "chat" | "global";

/** 世界事件总线标准载荷：谁在何时何地发生了什么、带什么影响标签 */
export type WorldEvent = {
  id: string;
  timestamp: string;
  actorId?: string;
  actorName?: string;
  actorType: "character" | "npc" | "company" | "global";
  locationNodeId?: string;
  locationName?: string;
  type: string;
  summary: string;
  impact?: WorldEventImpact;
  source: WorldEventSource;
  dedupeKey?: string;
};

/** 可用地点节点（来自面对面地图标点或角色常去池兜底） */
export type WorldLocationNode = {
  id: string;
  name: string;
  category: string;
  atlasId?: string;
  pageId?: string;
  placeId?: string;
  x?: number;
  y?: number;
  city?: string;
  country?: string;
  isHomeForCharacterIds?: string[];
  tier?: 0 | 1 | 2 | 3 | 4;
};

/** 由「日程 + 当前时间」实时派生出的角色位置（永不单独存储） */
export type DerivedScheduleLocation = {
  characterId: string;
  status: "staying" | "moving" | "unknown";
  nodeId?: string;
  nodeName?: string;
  fromNodeId?: string;
  fromNodeName?: string;
  toNodeId?: string;
  toNodeName?: string;
  /** 处于移动中时的路线插值进度 0~1 */
  progress?: number;
  activity?: string;
  activityState?: WorldActivityState;
  availability?: CalendarAvailability;
  block?: CalendarScheduleItem;
  at: string;
};

/** 统一 AI 调用优先级：聊天回复 > 改日程 > 滚动生成 > 其他 */
export type WorldLlmPriority = "chat" | "schedule_change" | "schedule_roll" | "other";

/** 阶段 A：世界时间线与日程调度设置项 */
export type WorldScheduleSettings = {
  /** 总开关：启用前台实时滚动时间线（关闭后不自动滚动，仍保留手动/离线补账） */
  enabled: boolean;
  /** 单次 AI 滚动生成的窗口长度上限（分钟，硬上限 30） */
  windowMaxMinutes: number;
  /** 预取提前量（当前时间线剩余 <= 该分钟数时预取下一段） */
  prefetchLeadMinutes: number;
  /** 同批合并调用最多包含几个角色 */
  maxBatchCharacters: number;
  /** 世界调度最大并发请求数 */
  maxConcurrency: number;
  /** 每天世界层 AI 调用上限（达上限后平滑降级为 fallback 延长） */
  dailyCallLimit: number;
  /** 省钱模式：延长稳定状态续约、减少非必要滚动调用 */
  economyMode: boolean;
  /** 允许聊天/剧情触发即时改日程 */
  chatScheduleChangeEnabled: boolean;
  /** 聊天改日程冷却时间（秒，同一角色在冷却内合并/跳过重复 AI 重排） */
  chatScheduleChangeCooldownSec: number;
  /** 切后台/关闭超过该分钟数后，回来走离线粗粒度补账 */
  offlineThresholdMinutes: number;
  /** 阶段 B：地图位置可见性模式（all=全部开启生活系统的角色可见；shared_only=仅开启位置共享的可见；hidden=全部隐藏） */
  mapVisibilityMode: "all" | "shared_only" | "hidden";
  /** 阶段 B：已向你开启位置共享的角色 ID 列表（可由设置或聊天/剧情标记切换） */
  sharedLocationCharacterIds: string[];
  /** 阶段 B：地图同屏显示的头像数量上限（超出自动聚合） */
  mapMaxVisibleAvatars: number;
  /** 阶段 B：地图页打开时的节流刷新间隔（秒；离开地图立即停止计算） */
  mapRefreshIntervalSec: number;
  /** 阶段 C：启用世界事件与金融系统联动 */
  financeEventLinkEnabled: boolean;
  /** 阶段 C：单次事件对单只股票 trendBias 的最大推幅（如 0.012 = 1.2%） */
  financeMaxSingleStockBias: number;
  /** 阶段 C：同一公司/行业短期累计 trendBias 影响上限（如 0.03 = 3%） */
  financeMaxCumulativeStockBias: number;
  /** 阶段 C：单个公司/行业金融事件冷却时间（分钟） */
  financeEventCooldownMinutes: number;
  /** 阶段 C：累计金融影响的衰减半衰期（小时） */
  financeImpactHalfLifeHours: number;
  /** 阶段 C：全局宏观/央行利率事件顺带生成的最低冷却间隔（分钟） */
  globalEventCooldownMinutes: number;
  /** 阶段 C：银行利率单次浮动上限（基点 bp，如 25 = 0.25%） */
  financeMaxRateShiftBp: number;
  /** 阶段 D：启用世界相遇与剧情联动 */
  storyEncounterEnabled: boolean;
  /** 阶段 D：单次相遇候选的基础触发概率（0.05 ~ 1.0） */
  storyTriggerProbability: number;
  /** 阶段 D：相遇剧情全局最小冷却时间（分钟） */
  storyCooldownMinutes: number;
  /** 阶段 D：相遇与突发事件共享节奏模式（steady=平稳 / bursty=扎堆与沉寂交替 / quiet=极少打扰） */
  storyRhythmMode: WorldStoryRhythmMode;
  /** 突发事件系统 v2 全局配置（全部交给用户设置，代码掷骰） */
  suddenEvent: import("./life-engine-types").SuddenEventTuningConfig;
  /** 突发事件系统 v2 全局配置 */
  suddenEvent: SuddenEventConfig;
  /** 突发事件系统 v2 单角色覆盖配置（key=characterId） */
  suddenEventCharOverrides: Record<string, SuddenEventCharOverride>;
};

export type WorldStoryRhythmMode = "steady" | "bursty" | "quiet";

export type SuddenEventIntensityPreset = "off" | "calm" | "realistic" | "dramatic" | "custom";

export type SuddenEventConfig = {
  /** 整体事件强度档位（off=完全关闭 / calm=平淡 / realistic=真实 / dramatic=跌宕 / custom=自定义） */
  intensityPreset: SuddenEventIntensityPreset;
  /** 小插曲发生频率倍率（0 ~ 3，默认 1.0） */
  minorFreqMultiplier: number;
  /** 中波折发生频率倍率（0 ~ 3，默认 1.0） */
  mediumFreqMultiplier: number;
  /** 大事件发生频率倍率（0 ~ 3，默认 1.0） */
  majorFreqMultiplier: number;
  /** 中波折之间最短间隔（天，默认 21） */
  mediumMinIntervalDays: number;
  /** 大事件之间最短间隔（天，默认 270） */
  majorMinIntervalDays: number;
  /** 平稳期基准时长（天，实际走非均匀长尾分布，默认 150） */
  calmPeriodDays: number;
  /** 动荡期基准时长（天，默认 14） */
  turbulentPeriodDays: number;
  /** 事件牵出下一件事的因果倾向（0 ~ 0.9，默认 0.65） */
  chainTendency: number;
  /** 用户屏蔽的事件类别（不会触发） */
  blockedCategories: import("./life-engine-types").SuddenEventCategory[];
  /** 联动开关 1：允许个人事件影响关联公司股价与个人收入 */
  allowFinanceImpact: boolean;
  /** 联动开关 2：允许事件提议触发购物订单 */
  allowShoppingTrigger: boolean;
  /** 可选开关：动荡期其他系统意外概率轻微上浮（世界共振） */
  allowTurbulenceResonance: boolean;
};

export type SuddenEventCharOverride = {
  /** 是否启用单角色独立覆盖 */
  enabled: boolean;
  /** 覆盖项（仅覆盖填写的字段） */
  config?: Partial<SuddenEventConfig>;
};

/** 阶段 D：代码检测出的同地点/营业时段相遇候选 */
export type WorldEncounterCandidate = {
  key: string;
  kind: "user_char" | "user_fixed_npc" | "char_char" | "char_npc";
  worldId: string;
  atlasId: string;
  placeId: string;
  placeName: string;
  actorIds: string[];
  actorNames: string[];
  includesUser: boolean;
  primaryCharacterId?: string;
  npcIds: string[];
  contextSummary: string;
};

/** 阶段 D：非打断式世界偶遇事件卡（持久化上限 30 条） */
export type WorldEncounterCard = {
  id: string;
  createdAt: string;
  worldId: string;
  atlasId: string;
  placeId: string;
  placeName: string;
  kind: WorldEncounterCandidate["kind"];
  title: string;
  storyText: string;
  actorIds: string[];
  actorNames: string[];
  includesUser: boolean;
  primaryCharacterId?: string;
  /** 代码校验后实际落地的写回摘要（如日程更新/扣款/世界事件/心情变化） */
  appliedEffects: string[];
  read: boolean;
};

export type WorldDailyCallStats = {
  date: string; // YYYY-MM-DD
  totalCalls: number;
  rollingCalls: number;
  chatChangeCalls: number;
  otherCalls: number;
  renewCount: number;
  fallbackCount: number;
  updatedAt: string;
};

/** 聊天或剧情中提议改日程的输入载荷 */
export type WorldScheduleChangeProposal = {
  characterId: string;
  source: "chat" | "story";
  activity: string;
  location?: string;
  locationNodeId?: string;
  availability?: CalendarAvailability;
  activityState?: WorldActivityState;
  durationMinutes?: number;
  companions?: string[];
  reason?: string;
  /** 合并时用于上下文摘要 */
  note?: string;
};

/** 给设置页只读状态诊断条展示的运行时快照 */
export type WorldCharacterTimelineDiagnostic = {
  characterId: string;
  characterName: string;
  currentBlockTitle: string;
  currentLocation: string;
  currentLocationNodeId?: string;
  activityState?: WorldActivityState;
  blockSource?: WorldBlockSource;
  currentEndTime?: string;
  horizonEndAt?: string;
  remainingMinutes: number;
  isMoving: boolean;
  moveProgress?: number;
};

export type WorldTimelineDiagnostics = {
  schedulerRunning: boolean;
  lastTickAt: string | null;
  lastActiveAt: string | null;
  activeChatRequests: number;
  queueRunning: number;
  queuePending: number;
  dailyStats: WorldDailyCallStats;
  dailyLimit: number;
  enabledCharacterCount: number;
  recentEventCount: number;
  characters: WorldCharacterTimelineDiagnostic[];
};
