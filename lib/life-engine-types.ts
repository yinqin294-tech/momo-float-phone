import type { CalendarAvailability } from "./calendar-types";
import type { SchoolBreakRange } from "./calendar-china";

export type LifeAvailability = CalendarAvailability;

/** 四轴心情（每轴 -100 ~ 100） */
export type LifeMoodAxes = {
  /** 愉悦度：低落/烦躁 (-100) ↔ 开心/舒展 (+100) */
  pleasure: number;
  /** 活力：疲惫/耗竭 (-100) ↔ 精力充沛 (+100) */
  energy: number;
  /** 安定度：焦虑/焦灼 (-100) ↔ 踏实/从容 (+100) */
  stability: number;
  /** 连接感：孤独/疏离 (-100) ↔ 亲密/被理解 (+100) */
  connection: number;
};

export type LifeMoodState = {
  axes: LifeMoodAxes;
  /** 性格驱动基线（各轴随时间自然回归的目标值） */
  baseline: LifeMoodAxes;
  /** 各轴每小时回归基线的比例（0.02 ~ 0.25） */
  decayRatePerHour: LifeMoodAxes;
  /** AI 用自然语言描绘的此刻细腻情绪 */
  description: string;
  updatedAt: string;
};

/** 实时层：当前正在做什么（可被聊天当场决定立刻改写） */
export type LifeCurrentStatus = {
  activity: string;
  location: string;
  availability: LifeAvailability;
  /** 忙碌或不可触达时的简短原因，用于展示给用户缓解焦虑 */
  reason?: string;
  emoji?: string;
  startedAt: string;
  /** 预计何时结束/恢复可触达（ISO 时间，不可触达时用于自动恢复） */
  expectedEndAt?: string;
  source: "simulated" | "chat_decision" | "manual";
};

/** 聊天中角色当场决定的事项锚点：下次补全 gap 时必须织入轨迹 */
export type LifePendingAnchor = {
  id: string;
  createdAt: string;
  activity: string;
  location?: string;
  availability?: LifeAvailability;
  durationMinutes?: number;
  note?: string;
};

/** 未处理完的突发事件（拖尾，下次生成优先延续） */
export type LifeOngoingEvent = {
  id: string;
  title: string;
  summary: string;
  startedAt: string;
  lastUpdatedAt: string;
  /** 尚未解决的悬念/下一步线索 */
  pendingThread: string;
  status: "active" | "resolved";
};

/** 地点标签库条目（纯文字，无地图坐标） */
export type LifePlaceTag = {
  name: string;
  /** 0=常去池, 1=新探索, 2=短途周边, 3=异地出差/国内旅行, 4=长途/境外 */
  tier: 0 | 1 | 2 | 3 | 4;
  /** 性格权重 1~100 */
  weight: number;
  visitCount: number;
  lastVisitedAt?: string;
  note?: string;
};

/** 出差 / 旅行期间的临时地点池 */
export type LifeTemporaryTrip = {
  destination: string;
  reason: string;
  tier: 2 | 3 | 4;
  startedAt: string;
  expectedReturnDate?: string;
  places: string[];
};

export type LifeCommitmentKind = "once" | "habit" | "restraint";

export type LifeMilestoneCategory = "relationship" | "growth" | "habit" | "footprint";
export type LifeMilestoneTier = "moment" | "milestone" | "imprint";

/** 永久留存的重大里程碑 / 成就墙徽章（不受 7 天日常遗忘曲线清理影响） */
export type LifeMilestone = {
  id: string;
  title: string;
  category: LifeMilestoneCategory;
  /** moment=纪念时刻, milestone=珍贵里程碑(入长期记忆), imprint=人生印记(入核心记忆) */
  tier: LifeMilestoneTier;
  emoji: string;
  /** 达成日期 YYYY-MM-DD */
  date: string;
  summary: string;
  /** 角色当时的一句真情实感纪念语 */
  characterQuote?: string;
  /** 若已同步沉淀进原生记忆库，记录目标层级 */
  memoryPromoted?: "long_term" | "core";
  source: "ai" | "manual";
  createdAt: string;
};

/** 约定、长期习惯/目标、在意用户的克制项 */
export type LifeCommitment = {
  id: string;
  kind: LifeCommitmentKind;
  title: string;
  detail?: string;
  /** 一次性约定可附带目标日期 YYYY-MM-DD */
  targetDate?: string;
  status: "active" | "completed" | "paused";
  /** 最近一次努力/摩擦/挣扎的痕迹 */
  lastFrictionNote?: string;
  createdAt: string;
  updatedAt: string;
};

/** 性格驱动底色（首次由 AI 读人设自动推导，用户可随时微调） */
export type LifeCharacterProfile = {
  /** 是否已完成 AI 自动推导 */
  inferred: boolean;
  /** 角色职业/生活身份简述（如 大学生 / 自由插画师 / 投行分析师） */
  roleSummary: string;
  /** 性格驱动的松散作息倾向（非死板时刻表） */
  rhythmHint: string;
  /** 财富层级：影响交通、餐饮与出行质感 */
  wealthTier: "tight" | "modest" | "comfortable" | "affluent" | "wealthy";
  /** 寒暑假模式：auto=按职业/人设自动判断, on=适用寒暑假, off=不受寒暑假影响 */
  schoolBreakMode: "auto" | "on" | "off";
  /** AI 推导出的默认是否受寒暑假影响（当 schoolBreakMode=auto 时生效） */
  inferredSchoolBreakAffected: boolean;
  /** 可选自定义寒暑假区间 */
  schoolBreakRange?: SchoolBreakRange;
  /** 是否与用户同居（同居时用户默认作为生活环境的一部分自然出现） */
  cohabiting: boolean;
};

/** 不可触达期间用户发来的待查看消息记录 */
export type LifeUnreachableNoticeState = {
  /** 进入不可触达前用户尚未被角色看到的最后一条消息时间 */
  pendingSince?: string;
  pendingCount: number;
  /** 状态恢复后，用于给下一轮聊天注入「刚才在忙没看到」语境的一次性提示 */
  justRecoveredContext?: {
    activity: string;
    location?: string;
    reason?: string;
    missedCount: number;
    recoveredAt: string;
  };
};

export type CharacterLifeState = {
  characterId: string;
  /** 是否开启该角色的生活轨迹引擎（默认 true） */
  enabled: boolean;
  /** 是否开启不可触达时暂缓聊天回复（默认 true） */
  blockReplyWhenUnreachable: boolean;
  /** 上次成功回顾补全的时间戳（ISO），硬约束：只补全 lastSimulatedAt → now */
  lastSimulatedAt: string | null;
  profile: LifeCharacterProfile;
  mood: LifeMoodState;
  currentStatus: LifeCurrentStatus | null;
  pendingAnchors: LifePendingAnchor[];
  ongoingEvent: LifeOngoingEvent | null;
  /** 最近发生过的突发事件标题，防止重复 */
  recentSuddenEventTitles: string[];
  /** Tier 0 常去地点标签池 */
  placePool: LifePlaceTag[];
  /** 探索后不喜欢、权重归零不再主动去的地点 */
  dislikedPlaces: string[];
  /** 出差/旅行临时地点池（非空时优先于常去池，结束后清空切回） */
  temporaryTrip: LifeTemporaryTrip | null;
  /** 约定、长期习惯、克制项 */
  commitments: LifeCommitment[];
  /** 不可触达期间消息暂缓与恢复语境 */
  unreachableNotice: LifeUnreachableNoticeState;
  /** 永久留存的重大里程碑与成就墙 */
  milestones: LifeMilestone[];
  /** 重大事项/突发事件完结后是否自动总结注入原生长期记忆或核心记忆（默认 true） */
  autoPromoteMajorToMemory: boolean;
  /** 普通日常小事是否按 1-3-7 天记忆曲线衰减并在满 7 天后自动清理释放存储（默认 true） */
  autoForgetRoutineAfter7Days: boolean;
  /** 上次清理过期日常小事的时间与累计清理条数 */
  lastMemoryPrunedAt?: string;
  prunedRoutineCount?: number;
  updatedAt: string;
};
