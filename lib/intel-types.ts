// lib/intel-types.ts
// 多用户隔离·阶段 E：情报系统（黑客小弟查人）核心类型与默认配置

import type { CityDistanceLevel } from "./character-world-storage";

export type IntelChannel = "network" | "local" | "connections";
export type IntelExecutorRole = "underling" | "detective" | "secretary" | "connection";
export type IntelGrade = "public" | "medium" | "high";
export type IntelIntensity = "low" | "normal" | "high";

export type IntelCommissionStatus =
    | "in_progress"
    | "completed"
    | "failed"
    | "compromised"
    | "canceled";

export type IntelSourceType =
    | "profile"
    | "world_city"
    | "relations"
    | "finance"
    | "company"
    | "schedule_location"
    | "shopping"
    | "user_interactions";

export const INTEL_CHANNEL_LABELS: Record<IntelChannel, string> = {
    network: "网络渠道",
    local: "本地渠道",
    connections: "人脉渠道",
};

export const INTEL_EXECUTOR_ROLE_LABELS: Record<IntelExecutorRole, string> = {
    underling: "小弟",
    detective: "私家侦探",
    secretary: "秘书",
    connection: "人脉",
};

export const INTEL_GRADE_LABELS: Record<IntelGrade, string> = {
    public: "公开",
    medium: "中等",
    high: "高等",
};

export const INTEL_INTENSITY_LABELS: Record<IntelIntensity, string> = {
    low: "克制（易拦截/保守）",
    normal: "标准",
    high: "深入（高产出/高风险）",
};

export type IntelSettings = {
    /** 总开关 */
    enabled: boolean;
    /** 情报强度：影响产出条目上限与深度 */
    intensity: IntelIntensity;
    /** 是否允许查询用户（默认关） */
    allowQueryUsers: boolean;
    /** 是否开放用户之间的私人往来细节（默认关） */
    allowUserPrivateInteractions: boolean;
    /** 成败倾向修正：-20 ~ +20，默认 0 */
    successBias: number;
    /** 对同一目标的委托冷却时间（小时，默认 24） */
    cooldownHours: number;
    /** 失败/被反查触发世界事件的冷却时间（小时，默认 48） */
    riskCooldownHours: number;
};

export const DEFAULT_INTEL_SETTINGS: IntelSettings = {
    enabled: true,
    intensity: "normal",
    allowQueryUsers: false,
    allowUserPrivateInteractions: false,
    successBias: 0,
    cooldownHours: 24,
    riskCooldownHours: 48,
};

export type IntelExecutorCandidate = {
    entityId: string;
    characterId: string;
    name: string;
    role: IntelExecutorRole;
    relationLabel: string;
    worldId: string | null;
    worldName: string;
    recommendedChannel: IntelChannel;
    powerBonus: number;
};

export type IntelRollDetail = {
    clientPower: number;
    targetFame: number;
    targetPower: number;
    targetDefense: number;
    channelModifier: number;
    distanceModifier: number;
    executorBonus: number;
    bias: number;
    successChance: number;
    roll: number;
    detectedChance: number;
    detectedRoll: number;
    detected: boolean;
};

export type IntelCommission = {
    id: string;
    /** 委托人实体 ID（char:<id> 或 user:<id>） */
    clientEntityId: string;
    clientName: string;
    clientAccountId: string;
    /** 目标实体 ID（char:<id> 或 user:<id>） */
    targetEntityId: string;
    targetName: string;
    /** 从关系图选出的执行者 */
    executorEntityId: string;
    executorName: string;
    executorRole: IntelExecutorRole;
    channel: IntelChannel;
    targetGrade: IntelGrade;
    /** 报酬（元，走真实账户） */
    fee: number;
    ledgerEntryId?: string;
    cityDistance: CityDistanceLevel | "same";
    durationHours: number;
    createdAt: string;
    dueAt: string;
    resolvedAt?: string;
    status: IntelCommissionStatus;
    rollDetail?: IntelRollDetail;
    /** 仅委托人与执行者参与（不含被查目标，用于查手机与可见性隔离） */
    participantIds: string[];
    ownerUserId?: string;
    resultEntryIds: string[];
    riskEventId?: string;
    summary?: string;
};

export type IntelEntry = {
    id: string;
    commissionId: string;
    /** 只对委托方可见 */
    ownerClientEntityId: string;
    targetEntityId: string;
    targetName: string;
    grade: IntelGrade;
    /** 可信度 0.45 ~ 0.98 */
    confidence: number;
    /** 必须来自世界真实数据，绝不编造 */
    fact: string;
    sourceType: IntelSourceType;
    /** 可追溯的真实数据来源引用（如 character:c1 / acct:char:c1 / relation:rel_1） */
    sourceRef: string;
    participantIds: string[];
    createdAt: string;
};

export type IntelTargetDossier = {
    /** key = `${ownerClientEntityId}::${targetEntityId}` */
    key: string;
    ownerClientEntityId: string;
    targetEntityId: string;
    targetName: string;
    entryIds: string[];
    summaryLine: string;
    updatedAt: string;
};

/** 委托方与执行者的查手机互动记录（聊天/转账/通话，受隐私分级过滤） */
export type IntelExecutorInteraction = {
    id: string;
    commissionId: string;
    clientEntityId: string;
    executorEntityId: string;
    executorName: string;
    kind: "chat" | "transfer" | "call";
    summary: string;
    amount?: number;
    createdAt: string;
    participantIds: string[];
    ownerUserId?: string;
};

export type IntelStoreState = {
    commissions: IntelCommission[];
    entries: IntelEntry[];
    dossiers: Record<string, IntelTargetDossier>;
    interactions: IntelExecutorInteraction[];
    lastRiskEventAtByPair: Record<string, string>;
    updatedAt: string;
};
