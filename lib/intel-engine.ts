// lib/intel-engine.ts
// 多用户隔离·阶段 E：情报系统（黑客小弟查人）核心引擎
//
// 严格规则：
// 1. 委托生成经代码校验（总开关、是否允许查用户、同一目标冷却、执行者来自关系图、报酬走真实账户）；
// 2. 成败与是否被反查完全由代码掷骰决定（依据委托人权势、渠道、城市距离、目标名气/权势/防护与成败倾向），AI 只负责叙事；
// 3. 委托按世界时间惰性推进（零轮询、零额外 AI 调用）；
// 4. 情报条目只能提取世界里真实存在的数据并附可追溯 sourceRef，严禁凭空编造；私密聊天内容、密码、私房卡默认永不泄露；
// 5. 结果只对委托方可见，并登记到「目标档案」保证后续聊天一致；
// 6. 失败或被反查产生世界事件（带冷却），进入剧情与突发事件总线；
// 7. 查手机可见与执行者的聊天/转账/通话记录，统一经观察者+隐私级别过滤；
// 8. 仅存在情报事件/档案时才向提示词追加极简一段。

import { loadCharacters } from "./character-storage";
import { loadUserIdentities } from "./settings-storage";
import {
    CITY_DISTANCE_LABELS,
    getCharacterWorldDisplayName,
    getCharacterWorldGroup,
    getCharacterWorldGroupId,
    getCharacterWorldUserIdentityId,
    getCityDistanceLevel,
    listAllRelationsForNode,
    loadCharacterWorldGroups,
    type CityDistanceLevel,
} from "./character-world-storage";
import {
    dedupeEntityIds,
    extractRawCharId,
    extractRawUserId,
    makeCharEntityId,
    makeUserEntityId,
    parseEntityId,
} from "./entity-id";
import {
    computeNetAssets,
    formatFuzzyAmount,
    loadAccountHot,
    resolveEffectiveUserAccountId,
} from "./account-storage";
import { getCharAccountId } from "./account-types";
import { sendTransfer } from "./account-transactions";
import { loadAccountFinanceHot, loadCompanyRegistry, loadFinanceGlobalSettings } from "./finance-storage";
import { loadShopAccountData } from "./shop-storage";
import { deriveCharacterLocationFromSchedule } from "./world-timeline-query";
import { publishWorldEvent } from "./world-event-bus";
import {
    createCharacterObserver,
    evaluateRecordVisibility,
    type DataObserver,
    type VisibilityDecision,
} from "./data-access";
import { resolvePrivacyPolicy } from "./privacy-settings";
import { loadChatSessions } from "./chat-storage";
import {
    loadIntelSettings,
    loadIntelStore,
    makeIntelDossierKey,
    saveIntelStore,
} from "./intel-storage";
import {
    INTEL_CHANNEL_LABELS,
    INTEL_EXECUTOR_ROLE_LABELS,
    INTEL_GRADE_LABELS,
    type IntelChannel,
    type IntelCommission,
    type IntelEntry,
    type IntelExecutorCandidate,
    type IntelExecutorInteraction,
    type IntelExecutorRole,
    type IntelGrade,
    type IntelRollDetail,
    type IntelSourceType,
} from "./intel-types";

// ── 工具函数 ────────────────────────────────────────────────────────────────

function genIntelId(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}

function hashSeed(input: string): number {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < input.length; i += 1) {
        h ^= input.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
}

function deterministicRoll100(seed: string): number {
    const h = hashSeed(seed);
    return (h % 100) + 1; // 1..100
}

function resolveEntityName(entityId: string): string {
    const parsed = parseEntityId(entityId);
    if (parsed.kind === "character") {
        return loadCharacters().find(c => c.id === parsed.rawId)?.name || parsed.rawId;
    }
    if (parsed.kind === "user") {
        return loadUserIdentities().find(u => u.id === parsed.rawId)?.name || parsed.rawId;
    }
    return entityId;
}

function resolveEntityAccountId(entityId: string): string {
    const parsed = parseEntityId(entityId);
    if (parsed.kind === "character") {
        return getCharAccountId(parsed.rawId);
    }
    return resolveEffectiveUserAccountId(parsed.rawId);
}

function resolveEntityWorldId(entityId: string): string | null {
    const parsed = parseEntityId(entityId);
    if (parsed.kind === "character") {
        return getCharacterWorldGroupId(parsed.rawId);
    }
    if (parsed.kind === "user") {
        const groups = loadCharacterWorldGroups();
        const found = groups.find(g => g.userIdentityIds.includes(parsed.rawId) || Boolean(g.userNodes?.[parsed.rawId]));
        return found?.id ?? groups[0]?.id ?? null;
    }
    return null;
}

// ── 1. 从关系图筛选执行者 ───────────────────────────────────────────────────

function classifyExecutorRole(label: string, persona = ""): {
    role: IntelExecutorRole;
    recommendedChannel: IntelChannel;
    powerBonus: number;
} {
    const text = `${label} ${persona}`;
    if (/侦探|私家侦探|调查|狗仔|线人|记者|情报/.test(text)) {
        return { role: "detective", recommendedChannel: "local", powerBonus: 12 };
    }
    if (/黑客|极客|技术|网安|程序员|小弟|跟班|手下|打手|马仔|保镖/.test(text)) {
        return {
            role: "underling",
            recommendedChannel: /黑客|极客|技术|网安|程序员/.test(text) ? "network" : "local",
            powerBonus: /黑客|网安/.test(text) ? 14 : 8,
        };
    }
    if (/秘书|助理|管家|特助|律师|幕僚|顾问/.test(text)) {
        return { role: "secretary", recommendedChannel: "connections", powerBonus: 10 };
    }
    return { role: "connection", recommendedChannel: "connections", powerBonus: 6 };
}

/** 从关系图（含同城与跨城连线）为委托人筛选可用执行者。 */
export function listIntelExecutorCandidates(clientEntityId: string): IntelExecutorCandidate[] {
    const parsed = parseEntityId(clientEntityId);
    const nodeId = parsed.kind === "character"
        ? parsed.rawId
        : (parsed.kind === "user" ? `__user_identity__:${parsed.rawId}` : "");
    if (!nodeId) return [];

    const relations = listAllRelationsForNode(nodeId);
    const chars = loadCharacters();
    const charById = new Map(chars.map(c => [c.id, c]));
    const seen = new Set<string>();
    const candidates: IntelExecutorCandidate[] = [];

    for (const rel of relations) {
        const otherId = rel.fromCharacterId === nodeId ? rel.toCharacterId : rel.fromCharacterId;
        if (!otherId || getCharacterWorldUserIdentityId(otherId)) continue;
        if (seen.has(otherId)) continue;
        const char = charById.get(otherId);
        if (!char) continue;
        seen.add(otherId);

        const cls = classifyExecutorRole(rel.label, `${char.persona || ""} ${char.personality || ""}`);
        const world = getCharacterWorldGroup(char.id);
        candidates.push({
            entityId: makeCharEntityId(char.id),
            characterId: char.id,
            name: char.name || char.id,
            role: cls.role,
            relationLabel: rel.label,
            worldId: world?.id ?? null,
            worldName: getCharacterWorldDisplayName(world),
            recommendedChannel: cls.recommendedChannel,
            powerBonus: cls.powerBonus,
        });
    }

    // 优先排序：专职侦探/黑客小弟/秘书 > 普通人脉
    const order: Record<IntelExecutorRole, number> = {
        detective: 0,
        underling: 1,
        secretary: 2,
        connection: 3,
    };
    return candidates.sort((a, b) => order[a.role] - order[b.role] || b.powerBonus - a.powerBonus);
}

// ── 2. 基于世界真实数据评估权势 / 名气 / 防护 ─────────────────────────────────

function computeEntityMetrics(entityId: string): {
    power: number;
    fame: number;
    defense: number;
} {
    const parsed = parseEntityId(entityId);
    const acctId = resolveEntityAccountId(entityId);
    const hot = loadAccountHot(acctId);
    const netAssets = hot ? computeNetAssets(hot).netAssets : 0;
    const registry = loadCompanyRegistry();
    const ownedCompanies = registry.companies.filter(c => c.ownerId === acctId);
    const listedCount = ownedCompanies.filter(c => c.isListed).length;

    const tierScoreMap: Record<string, number> = {
        tight: 15,
        modest: 30,
        comfortable: 48,
        affluent: 68,
        wealthy: 86,
    };
    let power = hot ? (tierScoreMap[hot.tierTag] ?? 35) : 35;
    if (netAssets >= 50_000_000) power += 12;
    else if (netAssets >= 5_000_000) power += 6;
    power += Math.min(12, ownedCompanies.length * 5);

    let fame = 25 + listedCount * 20 + Math.min(18, ownedCompanies.length * 6);
    let defense = 25 + (hot?.hasPassword ? 10 : 0);

    if (parsed.kind === "character") {
        const char = loadCharacters().find(c => c.id === parsed.rawId);
        const relCount = listAllRelationsForNode(parsed.rawId).length;
        power += Math.min(12, relCount * 3);
        fame += Math.min(12, relCount * 2);

        const text = `${char?.persona || ""} ${char?.personality || ""}`;
        if (/总裁|董事长|集团|财阀|家主|高官|首富|黑道|帮主|掌权/.test(text)) {
            power += 14;
            defense += 14;
            fame += 12;
        }
        if (/明星|网红|主播|公众人物|歌手|演员|作家|名流/.test(text)) {
            fame += 24;
        }
        if (/保镖|安保|警惕|谨慎|隐秘|黑客|特工|反侦察|低调/.test(text)) {
            defense += 18;
        }
    } else if (parsed.kind === "user") {
        const identity = loadUserIdentities().find(u => u.id === parsed.rawId);
        const relCount = listAllRelationsForNode(`__user_identity__:${parsed.rawId}`).length;
        power += Math.min(10, relCount * 3);
        const text = `${identity?.occupation || ""} ${identity?.bio || ""} ${identity?.customSettings || ""}`;
        if (/总裁|高管|富|家族|律师|警|黑客/.test(text)) {
            power += 10;
            defense += 10;
        }
    }

    return {
        power: clamp(Math.round(power), 10, 100),
        fame: clamp(Math.round(fame), 10, 100),
        defense: clamp(Math.round(defense), 10, 100),
    };
}

function estimateCommissionFeeAndHours(
    channel: IntelChannel,
    grade: IntelGrade,
    distance: CityDistanceLevel | "same",
): { fee: number; durationHours: number } {
    const baseFee = grade === "high" ? 3000 : grade === "medium" ? 1200 : 400;
    const channelFactor = channel === "network" ? 1.0 : channel === "local" ? 1.25 : 1.15;
    const distFeeFactor = channel === "network" || distance === "same"
        ? 1.0
        : distance === "adjacent"
            ? 1.15
            : distance === "cross_region"
                ? 1.4
                : 1.8;

    const baseHours = grade === "high" ? 18 : grade === "medium" ? 8 : 3;
    const distHoursBonus = channel === "network" || distance === "same"
        ? 0
        : distance === "adjacent"
            ? 3
            : distance === "cross_region"
                ? 8
                : 16;

    return {
        fee: Math.max(100, Math.round((baseFee * channelFactor * distFeeFactor) / 50) * 50),
        durationHours: Math.max(1, baseHours + distHoursBonus),
    };
}

/** 供 UI 预览报酬与预计耗时（与 createIntelCommission 使用同一套计算规则）。 */
export function estimateIntelCommissionQuote(input: {
    clientEntityId: string;
    targetEntityId: string;
    channel: IntelChannel;
    targetGrade: IntelGrade;
}): { fee: number; durationHours: number; cityDistance: CityDistanceLevel | "same" } {
    const clientWorldId = resolveEntityWorldId(input.clientEntityId);
    const targetWorldId = resolveEntityWorldId(input.targetEntityId);
    const cityDistance = getCityDistanceLevel(clientWorldId, targetWorldId);
    const est = estimateCommissionFeeAndHours(input.channel, input.targetGrade, cityDistance);
    return { ...est, cityDistance };
}

// ── 生命周期事件钩子（解耦供 world-intel-bridge 同步日程与突发事件，零循环依赖） ──

export type IntelLifecycleEvent =
    | { kind: "created"; commission: IntelCommission; now: Date }
    | {
        kind: "settled";
        results: Array<{ commission: IntelCommission; newEntries: IntelEntry[] }>;
        now: Date;
    };

export type IntelLifecycleListener = (event: IntelLifecycleEvent) => void;

const intelLifecycleListeners = new Set<IntelLifecycleListener>();

export function subscribeIntelLifecycle(listener: IntelLifecycleListener): () => void {
    intelLifecycleListeners.add(listener);
    return () => {
        intelLifecycleListeners.delete(listener);
    };
}

function emitIntelLifecycle(event: IntelLifecycleEvent): void {
    for (const listener of Array.from(intelLifecycleListeners)) {
        try {
            listener(event);
        } catch (err) {
            console.warn("[IntelEngine] lifecycle listener error:", err);
        }
    }
}

// ── 3. 创建委托（代码校验 + 扣报酬 + 登记与执行者往来） ──────────────────────

export type CreateIntelCommissionInput = {
    clientEntityId: string;
    targetEntityId: string;
    executorCharacterId?: string;
    channel?: IntelChannel;
    targetGrade?: IntelGrade;
    customFee?: number;
    customDurationHours?: number;
    now?: Date;
};

export function createIntelCommission(input: CreateIntelCommissionInput): {
    ok: boolean;
    commission?: IntelCommission;
    error?: string;
} {
    const settings = loadIntelSettings();
    if (!settings.enabled) {
        return { ok: false, error: "情报系统已在设置中关闭" };
    }

    const clientParsed = parseEntityId(input.clientEntityId);
    const targetParsed = parseEntityId(input.targetEntityId);
    if (clientParsed.kind !== "character" && clientParsed.kind !== "user") {
        return { ok: false, error: "无效的委托人身份" };
    }
    if (targetParsed.kind !== "character" && targetParsed.kind !== "user") {
        return { ok: false, error: "无效的查询目标" };
    }
    if (clientParsed.canonicalId === targetParsed.canonicalId) {
        return { ok: false, error: "无法委托调查自己" };
    }
    if (targetParsed.kind === "user" && !settings.allowQueryUsers) {
        return { ok: false, error: "设置未开启「允许查询用户」，已拦截本次委托" };
    }
    if (input.executorCharacterId && makeCharEntityId(input.executorCharacterId) === targetParsed.canonicalId) {
        return { ok: false, error: "执行者不能同时是查询目标，请更换执行者或查询目标" };
    }

    const allCandidates = listIntelExecutorCandidates(clientParsed.canonicalId);
    const candidates = allCandidates.filter(c => c.entityId !== targetParsed.canonicalId);
    if (candidates.length === 0) {
        return {
            ok: false,
            error: allCandidates.length > 0
                ? "关系图中仅有查询目标本人，没有其他可用的执行者"
                : "关系图中没有可用的执行者（小弟/私家侦探/秘书/人脉），请先在关系图建立连线",
        };
    }
    const executor = input.executorCharacterId
        ? candidates.find(c => c.characterId === input.executorCharacterId)
        : candidates[0];
    if (!executor) {
        return { ok: false, error: "指定的执行者不在委托人的关系图中" };
    }

    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const store = loadIntelStore();

    // 同一委托人对同一目标的冷却校验
    const cooldownMs = settings.cooldownHours * 3_600_000;
    const recentSame = store.commissions.find(c =>
        c.clientEntityId === clientParsed.canonicalId
        && c.targetEntityId === targetParsed.canonicalId
        && c.status !== "canceled"
        && (c.status === "in_progress" || (nowMs - Date.parse(c.createdAt)) < cooldownMs),
    );
    if (recentSame) {
        return {
            ok: false,
            error: recentSame.status === "in_progress"
                ? `对「${recentSame.targetName}」的调查仍在进行中`
                : `对「${recentSame.targetName}」的调查尚在 ${settings.cooldownHours} 小时冷却内`,
        };
    }

    const clientWorldId = resolveEntityWorldId(clientParsed.canonicalId);
    const targetWorldId = resolveEntityWorldId(targetParsed.canonicalId);
    const cityDistance = getCityDistanceLevel(clientWorldId, targetWorldId);

    const channel: IntelChannel = input.channel || executor.recommendedChannel;
    const targetGrade: IntelGrade = input.targetGrade || (settings.intensity === "high" ? "high" : settings.intensity === "low" ? "public" : "medium");
    const est = estimateCommissionFeeAndHours(channel, targetGrade, cityDistance);
    const fee = input.customFee && input.customFee > 0 ? Math.round(input.customFee) : est.fee;
    const durationHours = input.customDurationHours && input.customDurationHours > 0
        ? Math.max(1, Math.min(168, Math.round(input.customDurationHours)))
        : est.durationHours;

    const clientAccountId = resolveEntityAccountId(clientParsed.canonicalId);
    const executorAccountId = getCharAccountId(executor.characterId);
    const clientName = resolveEntityName(clientParsed.canonicalId);
    const targetName = resolveEntityName(targetParsed.canonicalId);

    // 报酬走真实账户转账给执行者（严格资金守恒：直接即时到账）
    // 超大额阈值或零钱现金不足时，自动路由日常银行卡活期（绝不动私房卡，绝不凭空生钱）
    const largeThreshold = loadFinanceGlobalSettings().largeTransferThreshold || 5000;
    const clientHot = loadAccountHot(clientAccountId);
    const preferBankCard = fee > largeThreshold || (clientHot !== null && clientHot.cash < fee);
    const transferNote = `情报委托报酬(${INTEL_CHANNEL_LABELS[channel]})`;

    let payRes = sendTransfer({
        fromAccountId: clientAccountId,
        toAccountId: executorAccountId,
        amount: fee,
        note: transferNote,
        requireAcceptance: false,
        ...(preferBankCard
            ? {
                fundingSource: "bank_card" as const,
                allowPrivateStash: false,
                skipPasswordCheck: true,
            }
            : { fundingSource: "wallet" as const }),
    });
    if (!payRes.ok && !preferBankCard) {
        // 首次钱包扣款失败（例如账户刚惰性结算后零钱不足），尝试日常活期银行卡兜底
        const bankFallback = sendTransfer({
            fromAccountId: clientAccountId,
            toAccountId: executorAccountId,
            amount: fee,
            note: transferNote,
            requireAcceptance: false,
            fundingSource: "bank_card",
            allowPrivateStash: false,
            skipPasswordCheck: true,
        });
        if (bankFallback.ok) {
            payRes = bankFallback;
        }
    } else if (!payRes.ok && preferBankCard && fee <= largeThreshold) {
        // 银行卡无活期余额但金额未超阈值时，再回退检查一次钱包零钱
        const walletFallback = sendTransfer({
            fromAccountId: clientAccountId,
            toAccountId: executorAccountId,
            amount: fee,
            note: transferNote,
            requireAcceptance: false,
            fundingSource: "wallet",
        });
        if (walletFallback.ok) {
            payRes = walletFallback;
        }
    }
    if (!payRes.ok) {
        return { ok: false, error: `委托报酬支付失败（需 ¥${fee}）：${payRes.error || "余额不足"}` };
    }

    const createdAt = now.toISOString();
    const dueAt = new Date(nowMs + durationHours * 3_600_000).toISOString();
    const ownerUserId = clientParsed.kind === "user" ? clientParsed.canonicalId : undefined;
    const participantIds = dedupeEntityIds([clientParsed.canonicalId, executor.entityId]);

    const commission: IntelCommission = {
        id: genIntelId("intel"),
        clientEntityId: clientParsed.canonicalId,
        clientName,
        clientAccountId,
        targetEntityId: targetParsed.canonicalId,
        targetName,
        executorEntityId: executor.entityId,
        executorName: executor.name,
        executorRole: executor.role,
        channel,
        targetGrade,
        fee,
        ledgerEntryId: payRes.tx?.id,
        cityDistance,
        durationHours,
        createdAt,
        dueAt,
        status: "in_progress",
        participantIds,
        ...(ownerUserId ? { ownerUserId } : {}),
        resultEntryIds: [],
    };

    // 记录与执行者的查手机互动（委托聊天 + 报酬转账）
    const chatLog: IntelExecutorInteraction = {
        id: genIntelId("iact"),
        commissionId: commission.id,
        clientEntityId: commission.clientEntityId,
        executorEntityId: commission.executorEntityId,
        executorName: commission.executorName,
        kind: "chat",
        summary: `委托${executor.name}（${INTEL_EXECUTOR_ROLE_LABELS[executor.role]}）通过${INTEL_CHANNEL_LABELS[channel]}查一下「${targetName}」（${INTEL_GRADE_LABELS[targetGrade]}，预计 ${durationHours} 小时）`,
        createdAt,
        participantIds,
        ...(ownerUserId ? { ownerUserId } : {}),
    };
    const transferLog: IntelExecutorInteraction = {
        id: genIntelId("iact"),
        commissionId: commission.id,
        clientEntityId: commission.clientEntityId,
        executorEntityId: commission.executorEntityId,
        executorName: commission.executorName,
        kind: "transfer",
        summary: `向${executor.name}支付情报委托报酬 ¥${fee}`,
        amount: fee,
        createdAt,
        participantIds,
        ...(ownerUserId ? { ownerUserId } : {}),
    };

    saveIntelStore({
        ...store,
        commissions: [commission, ...store.commissions],
        interactions: [transferLog, chatLog, ...store.interactions],
    });

    emitIntelLifecycle({ kind: "created", commission, now });

    return { ok: true, commission };
}

/** 聊天中角色提出「找人查一下」的 AI 提议校验与落库入口。 */
export function applyAiIntelProposal(params: {
    clientCharacterId: string;
    targetName: string;
    channelHint?: string;
    gradeHint?: string;
    executorHint?: string;
}): { ok: boolean; commission?: IntelCommission; error?: string } {
    const cleanTarget = params.targetName.trim();
    if (!cleanTarget) return { ok: false, error: "目标名称为空" };

    const chars = loadCharacters();
    const matchedChar = chars.find(c => c.name === cleanTarget)
        || chars.find(c => c.name.includes(cleanTarget) || cleanTarget.includes(c.name));
    let targetEntityId = matchedChar ? makeCharEntityId(matchedChar.id) : "";

    if (!targetEntityId) {
        const users = loadUserIdentities();
        const matchedUser = users.find(u => u.name === cleanTarget)
            || users.find(u => u.name && (u.name.includes(cleanTarget) || cleanTarget.includes(u.name)));
        if (matchedUser) {
            targetEntityId = makeUserEntityId(matchedUser.id);
        }
    }
    if (!targetEntityId) {
        return { ok: false, error: `世界里不存在名为「${cleanTarget}」的真实目标，拒绝凭空调查` };
    }

    let channel: IntelChannel | undefined;
    if (params.channelHint) {
        if (/网络|黑客|线上|net/i.test(params.channelHint)) channel = "network";
        else if (/本地|实地|跟踪|蹲点|local/i.test(params.channelHint)) channel = "local";
        else if (/人脉|关系|打听|圈子|conn/i.test(params.channelHint)) channel = "connections";
    }

    let targetGrade: IntelGrade | undefined;
    if (params.gradeHint) {
        if (/高|深度|机密|high/i.test(params.gradeHint)) targetGrade = "high";
        else if (/中|常规|medium/i.test(params.gradeHint)) targetGrade = "medium";
        else if (/公|浅|基础|public/i.test(params.gradeHint)) targetGrade = "public";
    }

    const clientEntityId = makeCharEntityId(params.clientCharacterId);
    const candidates = listIntelExecutorCandidates(clientEntityId);
    const pickedExecutor = params.executorHint
        ? candidates.find(c => c.name.includes(params.executorHint!) || c.relationLabel.includes(params.executorHint!))
        : candidates[0];

    return createIntelCommission({
        clientEntityId,
        targetEntityId,
        executorCharacterId: pickedExecutor?.characterId,
        channel,
        targetGrade,
    });
}

// ── 4. 从世界真实数据提取可追溯情报事实（绝不编造、绝不泄私密聊天/密码） ───

type RawFactCandidate = {
    grade: IntelGrade;
    fact: string;
    sourceType: IntelSourceType;
    sourceRef: string;
    baseConfidence: number;
};

function collectRealWorldFactsForTarget(
    targetEntityId: string,
    clientEntityId: string,
    maxGrade: IntelGrade,
): RawFactCandidate[] {
    const settings = loadIntelSettings();
    const parsed = parseEntityId(targetEntityId);
    const facts: RawFactCandidate[] = [];
    const allowedGrades = new Set<IntelGrade>(
        maxGrade === "high"
            ? ["public", "medium", "high"]
            : maxGrade === "medium"
                ? ["public", "medium"]
                : ["public"],
    );

    const acctId = resolveEntityAccountId(targetEntityId);
    const hot = loadAccountHot(acctId);
    const fin = loadAccountFinanceHot(acctId);
    const registry = loadCompanyRegistry();
    const ownedCompanies = registry.companies.filter(c => c.ownerId === acctId);

    if (parsed.kind === "character") {
        const char = loadCharacters().find(c => c.id === parsed.rawId);
        if (!char) return [];

        const world = getCharacterWorldGroup(char.id);
        const cityName = getCharacterWorldDisplayName(world);
        if (allowedGrades.has("public")) {
            facts.push({
                grade: "public",
                fact: `常驻城市为「${cityName}」`,
                sourceType: "world_city",
                sourceRef: `world:${world?.id || "world_default"}`,
                baseConfidence: 0.95,
            });
            const publicSnippet = (char.briefPersona || char.personality || char.persona || "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 48);
            if (publicSnippet) {
                facts.push({
                    grade: "public",
                    fact: `公开印象与背景线索：${publicSnippet}`,
                    sourceType: "profile",
                    sourceRef: `character:${char.id}`,
                    baseConfidence: 0.86,
                });
            }
            if (ownedCompanies.length > 0) {
                facts.push({
                    grade: "public",
                    fact: `名下关联企业：${ownedCompanies.map(c => `${c.name}(${c.industry})`).join("、")}`,
                    sourceType: "company",
                    sourceRef: `company:${ownedCompanies[0].id}`,
                    baseConfidence: 0.94,
                });
            }
        }

        if (allowedGrades.has("medium")) {
            // 关系网真实连线（涉及用户时须过隐私检查）
            const rels = listAllRelationsForNode(char.id);
            const safeRels: string[] = [];
            for (const rel of rels) {
                const otherNode = rel.fromCharacterId === char.id ? rel.toCharacterId : rel.fromCharacterId;
                const otherUid = getCharacterWorldUserIdentityId(otherNode);
                if (otherUid) {
                    const policy = resolvePrivacyPolicy(makeUserEntityId(otherUid), targetEntityId);
                    if (!policy.shareCoarseRelationFacts) continue;
                    const uName = loadUserIdentities().find(u => u.id === otherUid)?.name || "某人";
                    safeRels.push(`${uName}(${rel.label})`);
                } else {
                    const otherChar = loadCharacters().find(c => c.id === otherNode);
                    if (otherChar) safeRels.push(`${otherChar.name}(${rel.label})`);
                }
            }
            if (safeRels.length > 0) {
                facts.push({
                    grade: "medium",
                    fact: `关系网可查关联：${safeRels.slice(0, 5).join("、")}`,
                    sourceType: "relations",
                    sourceRef: `relations:${char.id}`,
                    baseConfidence: 0.84,
                });
            }

            // 当前真实日程位置（不伪造）
            const loc = deriveCharacterLocationFromSchedule(char.id, new Date());
            if (loc.status !== "unknown" && loc.locationName) {
                facts.push({
                    grade: "medium",
                    fact: `近期行踪显示其活动于「${loc.locationName}」（${loc.activityTitle || loc.activityState}）`,
                    sourceType: "schedule_location",
                    sourceRef: `schedule:${char.id}`,
                    baseConfidence: 0.78,
                });
            }

            if (hot) {
                const net = computeNetAssets(hot);
                facts.push({
                    grade: "medium",
                    fact: `财务阶层为「${hot.tierLabel.slice(0, 16)}」，估算净资产${formatFuzzyAmount(net.netAssets)}`,
                    sourceType: "finance",
                    sourceRef: `acct:${acctId}`,
                    baseConfidence: 0.8,
                });
            }
        }

        if (allowedGrades.has("high")) {
            if (hot && fin) {
                const holdingsCount = fin.holdings.length;
                const loansCount = fin.loans.filter(l => l.status === "active").length;
                facts.push({
                    grade: "high",
                    fact: `流动现金${formatFuzzyAmount(hot.cash)}，持有 ${holdingsCount} 支股票，在贷 ${loansCount} 笔，信用评估为「${fin.creditImpression}」`,
                    sourceType: "finance",
                    sourceRef: `fin:${acctId}`,
                    baseConfidence: 0.74,
                });
            }
            const shop = loadShopAccountData(acctId);
            if (shop.orders.length > 0) {
                const recentItems = shop.orders
                    .filter(o => !(o.isGift && o.giftMystery))
                    .slice(0, 3)
                    .map(o => o.items[0]?.productName)
                    .filter(Boolean);
                if (recentItems.length > 0) {
                    facts.push({
                        grade: "high",
                        fact: `近期公开物流记录共 ${shop.orders.length} 单，涉及品类/物品如：${recentItems.join("、")}`,
                        sourceType: "shopping",
                        sourceRef: `shop:${acctId}`,
                        baseConfidence: 0.72,
                    });
                }
            }
        }
        return facts;
    }

    // 目标为用户（仅当 allowQueryUsers === true 时才可能进入此处）
    if (parsed.kind === "user") {
        const identity = loadUserIdentities().find(u => u.id === parsed.rawId);
        if (!identity) return [];

        if (allowedGrades.has("public")) {
            const worldId = resolveEntityWorldId(targetEntityId);
            const world = loadCharacterWorldGroups().find(g => g.id === worldId);
            facts.push({
                grade: "public",
                fact: `公开身份：${identity.name || "用户"}${identity.occupation ? `，职业：${identity.occupation}` : ""}${world ? `，所在城市：${getCharacterWorldDisplayName(world)}` : ""}`,
                sourceType: "profile",
                sourceRef: `user:${identity.id}`,
                baseConfidence: 0.9,
            });
        }

        if (allowedGrades.has("medium") && hot) {
            facts.push({
                grade: "medium",
                fact: `公开消费层级：${hot.tierLabel.slice(0, 16)}（流动力${formatFuzzyAmount(hot.cash)}）`,
                sourceType: "finance",
                sourceRef: `acct:${acctId}`,
                baseConfidence: 0.76,
            });
        }

        // 用户之间的私人往来细节默认不开放，须设置项显式开启（且绝不泄露聊天内容，只给往来人数/事实）
        if (allowedGrades.has("high") && settings.allowUserPrivateInteractions) {
            const targetUserSessions = loadChatSessions().filter(s =>
                !s.isGroup
                && s.peerKind === "user"
                && (s.ownerUserIds?.includes(targetEntityId) || s.entityParticipantIds?.includes(targetEntityId)),
            );
            if (targetUserSessions.length > 0) {
                facts.push({
                    grade: "high",
                    fact: `与其他用户存在 ${targetUserSessions.length} 条私人联络记录（不含具体聊天内容）`,
                    sourceType: "user_interactions",
                    sourceRef: `user_sessions:${identity.id}`,
                    baseConfidence: 0.7,
                });
            }
        }
        // 避免 unused warning
        void clientEntityId;
    }

    return facts;
}

// ── 5. 掷骰结算（按世界时间惰性推进，也支持立即结算用于测试） ─────────────────

function resolveSingleCommission(
    commission: IntelCommission,
    store: ReturnType<typeof loadIntelStore>,
    now: Date,
): {
    updatedCommission: IntelCommission;
    newEntries: IntelEntry[];
    newInteractions: IntelExecutorInteraction[];
    riskEventId?: string;
} {
    const settings = loadIntelSettings();
    const clientMetrics = computeEntityMetrics(commission.clientEntityId);
    const targetMetrics = computeEntityMetrics(commission.targetEntityId);

    const executorCandidates = listIntelExecutorCandidates(commission.clientEntityId);
    const execInfo = executorCandidates.find(c => c.entityId === commission.executorEntityId);
    const executorBonus = execInfo?.powerBonus ?? 8;

    // 渠道规则：网络不受距离影响；本地受城市距离影响；人脉看权势差
    let channelModifier = 0;
    let distanceModifier = 0;
    if (commission.channel === "network") {
        channelModifier = 6;
        distanceModifier = 0;
    } else if (commission.channel === "local") {
        channelModifier = 4;
        distanceModifier = commission.cityDistance === "same"
            ? 8
            : commission.cityDistance === "adjacent"
                ? -4
                : commission.cityDistance === "cross_region"
                    ? -12
                    : -22;
    } else {
        // connections
        const powerDiff = clientMetrics.power - targetMetrics.power;
        channelModifier = clamp(Math.round(powerDiff * 0.45), -18, 22);
        distanceModifier = commission.cityDistance === "long_distance" ? -6 : 0;
    }

    const gradePenalty = commission.targetGrade === "high" ? -16 : commission.targetGrade === "medium" ? -6 : 6;
    const rawSuccess = 52
        + Math.round((clientMetrics.power - targetMetrics.defense) * 0.35)
        + Math.round((targetMetrics.fame - 40) * 0.2)
        + channelModifier
        + distanceModifier
        + executorBonus
        + gradePenalty
        + settings.successBias;
    const successChance = clamp(rawSuccess, 12, 92);

    const roll = deterministicRoll100(`${commission.id}:success:${commission.dueAt}`);
    const succeeded = roll <= successChance;

    // 被反查 / 察觉概率（失败风险更高，高等情报与深入强度风险更高）
    const intensityRisk = settings.intensity === "high" ? 10 : settings.intensity === "low" ? -6 : 0;
    const rawDetected = (succeeded ? 12 : 34)
        + Math.round((targetMetrics.defense - clientMetrics.power) * 0.3)
        + (commission.targetGrade === "high" ? 12 : 0)
        + intensityRisk;
    const detectedChance = clamp(rawDetected, 5, 80);
    const detectedRoll = deterministicRoll100(`${commission.id}:detect:${commission.dueAt}`);
    const detected = detectedRoll <= detectedChance;

    const rollDetail: IntelRollDetail = {
        clientPower: clientMetrics.power,
        targetFame: targetMetrics.fame,
        targetPower: targetMetrics.power,
        targetDefense: targetMetrics.defense,
        channelModifier,
        distanceModifier,
        executorBonus,
        bias: settings.successBias,
        successChance,
        roll,
        detectedChance,
        detectedRoll,
        detected,
    };

    const resolvedAt = now.toISOString();
    const newEntries: IntelEntry[] = [];
    const newInteractions: IntelExecutorInteraction[] = [];
    let riskEventId: string | undefined;

    if (succeeded) {
        const candidates = collectRealWorldFactsForTarget(
            commission.targetEntityId,
            commission.clientEntityId,
            commission.targetGrade,
        );
        const maxCount = settings.intensity === "high" ? 5 : settings.intensity === "low" ? 2 : 3;
        const marginBonus = clamp((successChance - roll) / 200, 0, 0.12);
        const selected = candidates.slice(0, maxCount);

        for (const item of selected) {
            const conf = Number(clamp(item.baseConfidence + marginBonus, 0.45, 0.98).toFixed(2));
            newEntries.push({
                id: genIntelId("ient"),
                commissionId: commission.id,
                ownerClientEntityId: commission.clientEntityId,
                targetEntityId: commission.targetEntityId,
                targetName: commission.targetName,
                grade: item.grade,
                confidence: conf,
                fact: item.fact,
                sourceType: item.sourceType,
                sourceRef: item.sourceRef,
                participantIds: dedupeEntityIds([commission.clientEntityId, commission.executorEntityId]),
                createdAt: resolvedAt,
            });
        }
    }

    // 风险：失败或被反查时按冷却发布世界事件（被察觉）
    const pairKey = `${commission.clientEntityId}::${commission.targetEntityId}`;
    const lastRiskIso = store.lastRiskEventAtByPair[pairKey];
    const riskCooldownMs = settings.riskCooldownHours * 3_600_000;
    const canFireRisk = !lastRiskIso || (now.getTime() - Date.parse(lastRiskIso)) >= riskCooldownMs;

    if (detected && canFireRisk) {
        const targetParsed = parseEntityId(commission.targetEntityId);
        const clientParsed = parseEntityId(commission.clientEntityId);
        const evt = publishWorldEvent({
            actorId: targetParsed.rawId,
            actorName: commission.targetName,
            actorType: targetParsed.kind === "user" ? "user" : "character",
            type: "intel_compromised",
            summary: `${commission.targetName}察觉到有人通过${INTEL_CHANNEL_LABELS[commission.channel]}在暗中调查自己${!succeeded ? "（调查受阻暴露）" : ""}`,
            source: "chat",
            impact: { direction: "down", intensity: succeeded ? 2 : 3 },
            participantIds: dedupeEntityIds([commission.clientEntityId, commission.targetEntityId]),
            visibility: "participants",
            dedupeKey: `intel_risk:${pairKey}:${resolvedAt.slice(0, 10)}`,
        });
        if (evt) {
            riskEventId = evt.id;
            store.lastRiskEventAtByPair[pairKey] = resolvedAt;
        }
        void clientParsed;
    }

    const status: IntelCommission["status"] = succeeded
        ? (detected ? "compromised" : "completed")
        : (detected ? "compromised" : "failed");

    const summary = succeeded
        ? `已查明 ${newEntries.length} 条关于「${commission.targetName}」的核实线索${detected ? "（行动有暴露风险）" : ""}`
        : `调查「${commission.targetName}」未获有效线索${detected ? "，且对方已起警觉" : ""}`;

    // 记录执行者回报（查手机可见的通话/聊天回执）
    newInteractions.push({
        id: genIntelId("iact"),
        commissionId: commission.id,
        clientEntityId: commission.clientEntityId,
        executorEntityId: commission.executorEntityId,
        executorName: commission.executorName,
        kind: commission.channel === "local" ? "call" : "chat",
        summary: `${commission.executorName}回报：${summary}`,
        createdAt: resolvedAt,
        participantIds: commission.participantIds,
        ...(commission.ownerUserId ? { ownerUserId: commission.ownerUserId } : {}),
    });

    const updatedCommission: IntelCommission = {
        ...commission,
        status,
        resolvedAt,
        rollDetail,
        resultEntryIds: newEntries.map(e => e.id),
        ...(riskEventId ? { riskEventId } : {}),
        summary,
    };

    return { updatedCommission, newEntries, newInteractions, riskEventId };
}

/** 惰性推进到期委托（可传入 forceAll=true 立即结算进行中委托，便于小手机快速体验）。 */
export function settleIntelCommissionsLazily(
    now = new Date(),
    options?: { forceCommissionId?: string; forceAll?: boolean },
): { settledCount: number; newlyAddedEntries: IntelEntry[] } {
    const store = loadIntelStore();
    const nowMs = now.getTime();
    let settledCount = 0;
    const newlyAddedEntries: IntelEntry[] = [];
    const newInteractionsAll: IntelExecutorInteraction[] = [];
    const settledResults: Array<{ commission: IntelCommission; newEntries: IntelEntry[] }> = [];

    const nextCommissions = store.commissions.map(commission => {
        if (commission.status !== "in_progress") return commission;
        const dueMs = Date.parse(commission.dueAt);
        const shouldSettle = options?.forceAll === true
            || options?.forceCommissionId === commission.id
            || (Number.isFinite(dueMs) && dueMs <= nowMs);
        if (!shouldSettle) return commission;

        const res = resolveSingleCommission(commission, store, now);
        settledCount += 1;
        newlyAddedEntries.push(...res.newEntries);
        newInteractionsAll.push(...res.newInteractions);
        settledResults.push({ commission: res.updatedCommission, newEntries: res.newEntries });
        return res.updatedCommission;
    });

    if (settledCount === 0) {
        return { settledCount: 0, newlyAddedEntries: [] };
    }

    const nextEntries = [...newlyAddedEntries, ...store.entries];
    const nextDossiers = { ...store.dossiers };

    // 将新条目登记到「目标档案」（仅委托方可见）
    for (const entry of newlyAddedEntries) {
        const key = makeIntelDossierKey(entry.ownerClientEntityId, entry.targetEntityId);
        const existing = nextDossiers[key];
        const entryIds = Array.from(new Set([entry.id, ...(existing?.entryIds ?? [])])).slice(0, 20);
        const latestFacts = entryIds
            .map(id => nextEntries.find(e => e.id === id))
            .filter((e): e is IntelEntry => Boolean(e))
            .slice(0, 3)
            .map(e => e.fact);
        nextDossiers[key] = {
            key,
            ownerClientEntityId: entry.ownerClientEntityId,
            targetEntityId: entry.targetEntityId,
            targetName: entry.targetName,
            entryIds,
            summaryLine: latestFacts.join("；").slice(0, 140),
            updatedAt: entry.createdAt,
        };
    }

    saveIntelStore({
        ...store,
        commissions: nextCommissions,
        entries: nextEntries,
        dossiers: nextDossiers,
        interactions: [...newInteractionsAll, ...store.interactions],
    });

    emitIntelLifecycle({ kind: "settled", results: settledResults, now });

    return { settledCount, newlyAddedEntries };
}

// ── 6. 查手机视角读取与执行者的往来（严格按隐私分级过滤） ─────────────────────

export function loadVisibleIntelInteractionsForObserver(
    observer: DataObserver,
): Array<{ interaction: IntelExecutorInteraction; decision: VisibilityDecision }> {
    settleIntelCommissionsLazily();
    const store = loadIntelStore();
    const out: Array<{ interaction: IntelExecutorInteraction; decision: VisibilityDecision }> = [];
    for (const item of store.interactions) {
        const decision = evaluateRecordVisibility(
            {
                participantIds: item.participantIds,
                ownerUserId: item.ownerUserId,
                fallbackCharacterIds: [
                    extractRawCharId(item.clientEntityId),
                    extractRawCharId(item.executorEntityId),
                ].filter((id): id is string => Boolean(id)),
            },
            observer,
            { fuzzyLabel: `与${item.executorName}有过隐秘联络` },
        );
        if (decision.visible) {
            out.push({ interaction: item, decision });
        }
    }
    return out;
}

export function loadCheckPhoneIntelRecordsForCharacter(
    characterId: string,
    contextUserId?: string | null,
): Array<{ interaction: IntelExecutorInteraction; decision: VisibilityDecision }> {
    return loadVisibleIntelInteractionsForObserver(
        createCharacterObserver(characterId, contextUserId),
    );
}

// ── 7. 提示词极简注入（仅存在情报事件/档案时才追加一小段） ────────────────────

export function buildIntelPromptNote(
    characterId: string,
    targetUserId?: string | null,
): string {
    const settings = loadIntelSettings();
    if (!settings.enabled || !characterId) return "";

    settleIntelCommissionsLazily();
    const store = loadIntelStore();
    const charEntity = makeCharEntityId(characterId);
    const notes: string[] = [];

    // 1. 进行中的委托（只对委托方注入）
    const active = store.commissions
        .filter(c => c.clientEntityId === charEntity && c.status === "in_progress")
        .slice(0, 1);
    if (active.length > 0) {
        const c = active[0];
        notes.push(`已托${c.executorName}查「${c.targetName}」(进行中)`);
    }

    // 2. 已登记的目标档案（只对委托方注入，若正在与某用户对话且查过该用户，优先注入）
    const targetUserEntity = targetUserId ? makeUserEntityId(extractRawUserId(targetUserId) || targetUserId) : null;
    const ownDossiers = Object.values(store.dossiers)
        .filter(d => d.ownerClientEntityId === charEntity)
        .sort((a, b) => {
            if (targetUserEntity && a.targetEntityId === targetUserEntity) return -1;
            if (targetUserEntity && b.targetEntityId === targetUserEntity) return 1;
            return b.updatedAt.localeCompare(a.updatedAt);
        })
        .slice(0, 2);
    for (const d of ownDossiers) {
        if (d.summaryLine) {
            notes.push(`档案[${d.targetName}]：${d.summaryLine.slice(0, 46)}`);
        }
    }

    // 3. 近期被反查风险（对方已警觉，或自己刚察觉被人查）
    const recentCompromised = store.commissions.find(
        c => c.status === "compromised"
            && (c.clientEntityId === charEntity || c.targetEntityId === charEntity)
            && c.resolvedAt
            && (Date.now() - Date.parse(c.resolvedAt)) <= 48 * 3_600_000,
    );
    if (recentCompromised) {
        if (recentCompromised.targetEntityId === charEntity) {
            notes.push("警觉：察觉近期有人暗中打听你的底细");
        } else {
            notes.push(`风声：查「${recentCompromised.targetName}」时可能已惊动对方`);
        }
    }

    if (notes.length === 0) return "";
    return `情报线索(真实核实，勿凭空编造)：${notes.join("；")}。`;
}
