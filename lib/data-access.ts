// lib/data-access.ts
// 多用户隔离·阶段 A：统一带「观察者(observer)」参数的数据访问与可见性判定入口、
// 会话级缓存判定器、旧数据缺省归属兜底、长期记忆归属与提示词拼装前二次归属检查闸门。
//
// 核心约束：
// 1. 隐私和归属判断放在会话级/记录级，不逐条消息重复判断；利用 WeakMap + 版本号缓存保持零卡顿。
// 2. 阶段 A/B 期间，缺少参与方字段的旧数据视为属于关联角色的默认绑定用户（不消失、不串）；精确归属留给阶段 C。
// 3. 旧长期记忆无归属字段时归给角色的默认绑定用户并标记 provenance="unknown"（来源不明），默认不带入其他用户对话。
// 4. 提示词归属二次校验失败时丢弃该部分并记录审计日志，绝不抛错中断对话。

import type { ChatMessage, ChatSession } from "./chat-storage";
import type { MemoryEntry, MemoryProvenance } from "./memory-types";
import type { WorldEvent } from "./world-schedule-types";
import { getDefaultBoundUserIdForAccountAlias } from "./account-storage";
import {
    getActiveChatActor,
    getChatScopeRevision,
    loadChatScope,
    resolveStrictCharacterBoundUserId,
    setActiveUserIdentity,
} from "./chat-scope-storage";
import { findChatAltAccount } from "./chat-alt-account-storage";
import { loadUserIdentities } from "./settings-storage";
import {
    dedupeEntityIds,
    extractCharacterIdsFromParticipants,
    extractOwnerUserEntityIds,
    extractRawCharId,
    extractRawUserId,
    makeAltEntityId,
    makeCharEntityId,
    makeUserEntityId,
    parseEntityId,
    resolveOwnerUserEntityId,
} from "./entity-id";
import {
    getPrivacySettingsRevision,
    resolvePrivacyPolicy,
    type PrivacyVisibilityLevel,
} from "./privacy-settings";

// ── 1. 观察者定义 ─────────────────────────────────────────────────────────────

export type UserObserver = {
    kind: "user";
    /** 主用户裸 ID 或 "user:<id>" */
    userId: string;
    /** 若当前以聊天小号身份观察，填小号 ID；否则 null/undefined */
    altAccountId?: string | null;
    /** true 时严格限定只看该小号参与的聊天（聊天列表小号空间用）；false/缺省时按主用户归属看名下全部记录 */
    strictAltMatch?: boolean;
};

export type CharacterObserver = {
    kind: "character";
    /** 角色裸 ID 或 "char:<id>" */
    characterId: string;
    /**
     * 可选：当前正在与该角色互动或查手机的“视角用户 ID”。
     * - 涉及该用户自身的往来：按 full 处理（不自己隐藏自己）；
     * - 涉及其他用户的往来：按那位用户对该角色的隐私设置（hidden / fuzzy / full）过滤。
     */
    contextUserId?: string | null;
};

export type DataObserver = UserObserver | CharacterObserver;

export function createUserObserver(
    userId: string,
    options?: { altAccountId?: string | null; strictAltMatch?: boolean },
): UserObserver {
    const rawUid = extractRawUserId(userId) || userId.trim();
    return {
        kind: "user",
        userId: makeUserEntityId(rawUid),
        altAccountId: options?.altAccountId ?? null,
        strictAltMatch: options?.strictAltMatch === true,
    };
}

export function createCharacterObserver(
    characterId: string,
    contextUserId?: string | null,
): CharacterObserver {
    const rawCid = extractRawCharId(characterId) || characterId.trim();
    const rawCtxUid = contextUserId ? extractRawUserId(contextUserId) : null;
    return {
        kind: "character",
        characterId: makeCharEntityId(rawCid),
        contextUserId: rawCtxUid ? makeUserEntityId(rawCtxUid) : null,
    };
}

/** 构造当前全局操作用户的观察者对象（基于唯一真相源 chat-scope-storage）。 */
export function getActiveUserObserver(options?: { strictAltMatch?: boolean }): UserObserver | null {
    const actor = getActiveChatActor();
    if (!actor.ownerUserId) return null;
    return createUserObserver(actor.ownerUserId, {
        altAccountId: actor.chatAccountId,
        strictAltMatch: options?.strictAltMatch,
    });
}

// ── 2. 通用记录参与方解析与旧数据回退 ─────────────────────────────────────────

export type ScopedRecordLike = {
    participantIds?: ReadonlyArray<string> | null;
    ownerUserId?: string | null;
    ownerUserIds?: ReadonlyArray<string> | null;
    /** 聊天小号 ID（若存在，参与方包含 alt:<id>，所属主用户自动解析为该小号归属用户） */
    chatAccountId?: string | null;
    /** 旧数据缺少参与方时用于推导默认绑定用户的关联角色 ID */
    fallbackCharacterId?: string | null;
    fallbackCharacterIds?: ReadonlyArray<string> | null;
    fallbackAppId?: string;
    /** 明确无用户参与方的记录（如围观群）禁止走旧数据默认绑定用户兜底 */
    disableLegacyOwnerFallback?: boolean;
};

export type ResolvedParticipants = {
    /** 规范参与方实体 ID 列表（如 ["user:u1", "char:c1"] 或 ["alt:a1", "char:c1"]） */
    participantIds: string[];
    /** 所有涉及的主用户规范实体 ID 列表（小号马甲已归一至所属主用户） */
    ownerUserIds: string[];
    /** 所有涉及的角色裸 ID 列表 */
    characterIds: string[];
    /** 是否通过阶段 A/B 旧数据回退规则推导得出（精确归属留待阶段 C 迁移） */
    isLegacyFallback: boolean;
};

export type VisibilityDecision = {
    visible: boolean;
    level: PrivacyVisibilityLevel;
    /** 观察者是否为该记录的直接归属方（自身/当前上下文用户） */
    isOwn: boolean;
    /** 记录归属的主用户实体 ID 列表 */
    ownerUserIds: string[];
    /** 当 level === "fuzzy" 时的统一模糊提示文案 */
    maskedSummary?: string;
    reason: string;
};

const PRIVACY_RANK: Record<PrivacyVisibilityLevel, number> = {
    hidden: 0,
    fuzzy: 1,
    full: 2,
};

function strictestPrivacyLevel(a: PrivacyVisibilityLevel, b: PrivacyVisibilityLevel): PrivacyVisibilityLevel {
    return PRIVACY_RANK[a] <= PRIVACY_RANK[b] ? a : b;
}

/**
 * 旧存档只读兼容层：缺少参与方字段的历史记录，优先按关联角色的显式绑定用户归属；
 * 角色未显式绑定时，锁定回退到升级时固化的旧存档归属用户（LEGACY_USER_ACCOUNT_OWNER_KEY），
 * 不再动态跟随全局默认用户，保证旧数据不消失且不随运行时配置飘移。
 */
export function resolveFallbackOwnerUserEntityId(
    fallbackCharacterIds?: ReadonlyArray<string | null | undefined>,
    appId = "chat",
): string | null {
    const cleanChars = (fallbackCharacterIds ?? [])
        .map(id => extractRawCharId(id))
        .filter((id): id is string => Boolean(id));
    for (const charId of cleanChars) {
        const boundId = resolveStrictCharacterBoundUserId(charId, appId);
        if (boundId) return makeUserEntityId(boundId);
    }
    const lockedLegacyOwner = getDefaultBoundUserIdForAccountAlias();
    return lockedLegacyOwner ? makeUserEntityId(lockedLegacyOwner) : null;
}

export function resolveRecordParticipants(record: ScopedRecordLike): ResolvedParticipants {
    const rawParticipants: string[] = [];
    if (record.participantIds?.length) {
        for (const id of record.participantIds) {
            if (!id) continue;
            const parsed = parseEntityId(id);
            if (parsed.kind !== "unknown" && parsed.kind !== "legacy_user") {
                rawParticipants.push(parsed.canonicalId);
            }
        }
    }
    if (record.chatAccountId) {
        rawParticipants.push(makeAltEntityId(record.chatAccountId));
    }

    const explicitOwners: string[] = [];
    if (record.ownerUserId) {
        const resolved = resolveOwnerUserEntityId(record.ownerUserId) || (extractRawUserId(record.ownerUserId) ? makeUserEntityId(extractRawUserId(record.ownerUserId)!) : null);
        if (resolved) explicitOwners.push(resolved);
    }
    if (record.ownerUserIds?.length) {
        for (const id of record.ownerUserIds) {
            const resolved = resolveOwnerUserEntityId(id) || (extractRawUserId(id) ? makeUserEntityId(extractRawUserId(id)!) : null);
            if (resolved) explicitOwners.push(resolved);
        }
    }
    if (record.chatAccountId) {
        const alt = findChatAltAccount(record.chatAccountId);
        if (alt?.userIdentityId) {
            explicitOwners.push(makeUserEntityId(alt.userIdentityId));
        }
    }

    const fallbackChars: string[] = [];
    if (record.fallbackCharacterId) {
        const cid = extractRawCharId(record.fallbackCharacterId);
        if (cid) fallbackChars.push(cid);
    }
    if (record.fallbackCharacterIds?.length) {
        for (const id of record.fallbackCharacterIds) {
            const cid = extractRawCharId(id);
            if (cid) fallbackChars.push(cid);
        }
    }

    let participantIds = dedupeEntityIds([
        ...rawParticipants,
        ...fallbackChars.map(cid => makeCharEntityId(cid)),
    ]);
    let ownerUserIds = dedupeEntityIds([
        ...explicitOwners,
        ...extractOwnerUserEntityIds(participantIds),
    ]);

    let isLegacyFallback = false;
    if (ownerUserIds.length === 0 && !record.disableLegacyOwnerFallback) {
        // 阶段 A/B 旧数据兜底：无主用户归属时归到关联角色的默认绑定用户
        const allChars = Array.from(new Set([
            ...extractCharacterIdsFromParticipants(participantIds),
            ...fallbackChars,
        ]));
        const fallbackOwner = resolveFallbackOwnerUserEntityId(allChars, record.fallbackAppId || "chat");
        if (fallbackOwner) {
            ownerUserIds = [fallbackOwner];
            if (!record.chatAccountId) {
                participantIds = dedupeEntityIds([fallbackOwner, ...participantIds]);
            }
            isLegacyFallback = true;
        }
    }

    const characterIds = extractCharacterIdsFromParticipants(participantIds);
    return {
        participantIds,
        ownerUserIds,
        characterIds,
        isLegacyFallback,
    };
}

/**
 * 统一观察者可见性判定：
 * - 用户视角：只显示自己是参与方（或名下小号为参与方）的记录；
 * - 角色视角（查手机等）：只显示该角色是参与方的记录；其中涉及其他用户的往来按那位用户对该角色的隐私档位显示。
 */
export function evaluateRecordVisibility(
    record: ScopedRecordLike,
    observer: DataObserver,
    options?: { fuzzyLabel?: string },
): VisibilityDecision {
    const resolved = resolveRecordParticipants(record);

    if (observer.kind === "user") {
        const obsUserEntity = makeUserEntityId(extractRawUserId(observer.userId) || observer.userId);
        const obsAltEntity = observer.altAccountId ? makeAltEntityId(observer.altAccountId) : null;

        if (observer.strictAltMatch) {
            const targetActor = obsAltEntity || obsUserEntity;
            const hasDirectActor = resolved.participantIds.includes(targetActor);
            const matchesMainLegacy = !obsAltEntity
                && !record.chatAccountId
                && resolved.ownerUserIds.includes(obsUserEntity);
            const matched = hasDirectActor || matchesMainLegacy;
            return {
                visible: matched,
                level: matched ? "full" : "hidden",
                isOwn: matched,
                ownerUserIds: resolved.ownerUserIds,
                reason: matched ? "user_actor_participant" : "user_actor_not_participant",
            };
        }

        const isOwner = resolved.ownerUserIds.includes(obsUserEntity)
            || resolved.participantIds.includes(obsUserEntity)
            || Boolean(obsAltEntity && resolved.participantIds.includes(obsAltEntity));
        return {
            visible: isOwner,
            level: isOwner ? "full" : "hidden",
            isOwn: isOwner,
            ownerUserIds: resolved.ownerUserIds,
            reason: isOwner ? "user_is_participant" : "user_not_participant",
        };
    }

    // 角色视角（如查手机）
    const obsCharRaw = extractRawCharId(observer.characterId) || observer.characterId;
    const obsCharEntity = makeCharEntityId(obsCharRaw);
    const charParticipates = resolved.characterIds.includes(obsCharRaw)
        || resolved.participantIds.includes(obsCharEntity);

    if (!charParticipates) {
        return {
            visible: false,
            level: "hidden",
            isOwn: false,
            ownerUserIds: resolved.ownerUserIds,
            reason: "character_not_participant",
        };
    }

    // 纯角色间 / 角色与 NPC 的往来，不涉及任何用户，对角色直接完整可见
    if (resolved.ownerUserIds.length === 0) {
        return {
            visible: true,
            level: "full",
            isOwn: true,
            ownerUserIds: [],
            reason: "character_non_user_record",
        };
    }

    const contextUserEntity = observer.contextUserId
        ? makeUserEntityId(extractRawUserId(observer.contextUserId) || observer.contextUserId)
        : null;
    const otherUserIds = contextUserEntity
        ? resolved.ownerUserIds.filter(uid => uid !== contextUserEntity)
        : resolved.ownerUserIds;

    // 仅涉及当前上下文用户自己（不涉及其他用户），完整显示
    if (otherUserIds.length === 0) {
        return {
            visible: true,
            level: "full",
            isOwn: true,
            ownerUserIds: resolved.ownerUserIds,
            reason: "character_with_context_user",
        };
    }

    // 涉及其他用户：按其他用户对该角色的隐私档位取最严格档位
    let effectiveLevel: PrivacyVisibilityLevel = "full";
    for (const otherUid of otherUserIds) {
        const policy = resolvePrivacyPolicy(otherUid, obsCharEntity);
        effectiveLevel = strictestPrivacyLevel(effectiveLevel, policy.checkPhoneVisibility);
        if (effectiveLevel === "hidden") break;
    }

    if (effectiveLevel === "hidden") {
        return {
            visible: false,
            level: "hidden",
            isOwn: false,
            ownerUserIds: resolved.ownerUserIds,
            reason: "other_user_privacy_hidden",
        };
    }

    if (effectiveLevel === "fuzzy") {
        return {
            visible: true,
            level: "fuzzy",
            isOwn: false,
            ownerUserIds: resolved.ownerUserIds,
            maskedSummary: options?.fuzzyLabel || "与某人有往来",
            reason: "other_user_privacy_fuzzy",
        };
    }

    return {
        visible: true,
        level: "full",
        isOwn: false,
        ownerUserIds: resolved.ownerUserIds,
        reason: "other_user_privacy_full",
    };
}

export function filterRecordsForObserver<T>(
    records: ReadonlyArray<T>,
    toScope: (record: T) => ScopedRecordLike,
    observer: DataObserver,
    options?: { fuzzyLabel?: string },
): Array<{ record: T; decision: VisibilityDecision }> {
    const out: Array<{ record: T; decision: VisibilityDecision }> = [];
    for (const record of records) {
        const decision = evaluateRecordVisibility(toScope(record), observer, options);
        if (decision.visible) {
            out.push({ record, decision });
        }
    }
    return out;
}

// ── 3. 会话级归属与隐私判定（带 WeakMap 缓存，不逐条消息判断） ──────────────

type SessionCacheEntry = {
    scopeRev: number;
    privacyRev: number;
    resolved: ResolvedParticipants;
    decisions: Map<string, VisibilityDecision>;
};

const _sessionVisibilityCache = new WeakMap<ChatSession, SessionCacheEntry>();

function observerCacheKey(observer: DataObserver): string {
    if (observer.kind === "user") {
        return `u:${observer.userId}:${observer.altAccountId ?? ""}:${observer.strictAltMatch ? "1" : "0"}`;
    }
    return `c:${observer.characterId}:${observer.contextUserId ?? ""}`;
}

export function buildSessionScope(session: ChatSession): ScopedRecordLike {
    const fallbackChars: string[] = [];
    if (session.isGroup) {
        if (session.participantIds?.length) {
            for (const cid of session.participantIds) {
                const raw = extractRawCharId(cid);
                if (raw) fallbackChars.push(raw);
            }
        }
    } else if (session.contactId) {
        const parsedContact = parseEntityId(session.contactId);
        if (parsedContact.kind === "character") {
            fallbackChars.push(parsedContact.rawId);
        } else if (parsedContact.kind === "unknown" && !session.contactId.startsWith("group_")) {
            fallbackChars.push(session.contactId);
        }
    }

    const explicitParticipants: string[] = [];
    if (session.entityParticipantIds?.length) {
        explicitParticipants.push(...session.entityParticipantIds);
    } else {
        // 兼容尚未写入 entityParticipantIds 的会话
        for (const cid of fallbackChars) {
            explicitParticipants.push(makeCharEntityId(cid));
        }
        if (session.chatAccountId) {
            explicitParticipants.push(makeAltEntityId(session.chatAccountId));
        }
    }

    // 围观群不含用户参与方（禁止回退补入默认绑定用户，防止角色视角误按其他用户隐私屏蔽）
    if (session.isGroup && session.isSpectator) {
        return {
            participantIds: dedupeEntityIds(explicitParticipants.filter(id => {
                const k = parseEntityId(id).kind;
                return k !== "user" && k !== "alt";
            })),
            ownerUserIds: [],
            fallbackCharacterIds: fallbackChars,
            fallbackAppId: "group_chat",
            disableLegacyOwnerFallback: true,
        };
    }

    return {
        participantIds: explicitParticipants,
        ownerUserId: session.createdByUserId || undefined,
        ownerUserIds: session.ownerUserIds,
        chatAccountId: session.chatAccountId ?? null,
        fallbackCharacterIds: fallbackChars,
        fallbackAppId: session.isGroup ? "group_chat" : "chat",
    };
}

function getSessionCacheEntry(session: ChatSession): SessionCacheEntry {
    const scopeRev = getChatScopeRevision();
    const privacyRev = getPrivacySettingsRevision();
    const existing = _sessionVisibilityCache.get(session);
    if (existing && existing.scopeRev === scopeRev && existing.privacyRev === privacyRev) {
        return existing;
    }
    const created: SessionCacheEntry = {
        scopeRev,
        privacyRev,
        resolved: resolveRecordParticipants(buildSessionScope(session)),
        decisions: new Map(),
    };
    _sessionVisibilityCache.set(session, created);
    return created;
}

/** 解析会话的参与方与归属主用户（带 WeakMap 缓存）。 */
export function resolveSessionOwnership(session: ChatSession): ResolvedParticipants {
    return getSessionCacheEntry(session).resolved;
}

export type ChatSessionScopeTarget = {
    ownerUserId: string | null;
    chatAccountId: string | null;
};

/**
 * 解析聊天会话所属的主用户裸 ID 与小号 ID：
 * - 小号会话锚定到该小号所属主用户；
 * - 多用户群聊或用户间私聊若当前活跃用户本就是参与方之一，保持当前用户不变；
 * - 其余单聊/群聊按会话归属主用户解析（含旧数据回退）。
 */
export function resolveSessionTargetScope(session: ChatSession): ChatSessionScopeTarget {
    const chatAccountId = session.chatAccountId || null;
    if (chatAccountId) {
        const alt = findChatAltAccount(chatAccountId);
        if (alt && !alt.deletedAt && alt.userIdentityId) {
            return { ownerUserId: alt.userIdentityId, chatAccountId: alt.id };
        }
    }
    const ownership = resolveSessionOwnership(session);
    const activeActor = getActiveChatActor();
    const activeOwnerEntity = activeActor.ownerUserEntityId;
    if (
        (session.isGroup || session.peerKind === "user")
        && activeOwnerEntity
        && ownership.ownerUserIds.includes(activeOwnerEntity)
    ) {
        return { ownerUserId: activeActor.ownerUserId, chatAccountId: null };
    }
    const primaryOwnerEntity = session.createdByUserId || ownership.ownerUserIds[0] || null;
    const rawOwnerId = primaryOwnerEntity ? (extractRawUserId(primaryOwnerEntity) || primaryOwnerEntity) : null;
    return { ownerUserId: rawOwnerId, chatAccountId: null };
}

/**
 * 通知/推送点击跳转前的多用户隔离校验与静默切号：
 * 优先依据会话真实归属或通知携带的 ownerUserId / chatAccountId 校验，
 * 若与当前活跃用户/小号不一致则先静默切换至目标用户，确保聊天列表与单聊上下文完全对齐。
 */
export function alignActiveUserScopeForSession(input: {
    session?: ChatSession | null;
    ownerUserId?: string | null;
    chatAccountId?: string | null;
}): { switched: boolean; ownerUserId: string | null; chatAccountId: string | null } {
    const fromSession = input.session
        ? resolveSessionTargetScope(input.session)
        : { ownerUserId: null, chatAccountId: null };
    const rawInputOwner = input.ownerUserId
        ? (extractRawUserId(input.ownerUserId) || input.ownerUserId.trim())
        : null;
    const targetAltId = (input.chatAccountId !== undefined ? input.chatAccountId : fromSession.chatAccountId) || null;
    const alt = targetAltId ? findChatAltAccount(targetAltId) : null;
    const validAlt = alt && !alt.deletedAt ? alt : null;

    const identities = loadUserIdentities();
    const isValidIdentity = (id: string | null | undefined): id is string =>
        Boolean(id && identities.some(item => item.id === id));

    let targetOwnerId: string | null = validAlt?.userIdentityId || null;
    if (!targetOwnerId) {
        if (input.session && !input.session.isGroup && input.session.peerKind !== "user") {
            // 普通人-角色单聊：优先信任本地会话的权威归属，缺省再回退通知携带的 ownerUserId
            targetOwnerId = isValidIdentity(fromSession.ownerUserId)
                ? fromSession.ownerUserId
                : (isValidIdentity(rawInputOwner) ? rawInputOwner : null);
        } else {
            targetOwnerId = isValidIdentity(rawInputOwner)
                ? rawInputOwner
                : (isValidIdentity(fromSession.ownerUserId) ? fromSession.ownerUserId : null);
        }
    }

    const currentScope = loadChatScope();
    const currentActor = getActiveChatActor(currentScope);
    const nextAltId = validAlt ? validAlt.id : null;
    const needsSwitch = Boolean(
        targetOwnerId && (
            currentActor.ownerUserId !== targetOwnerId
            || currentScope.userIdentityId !== targetOwnerId
            || currentScope.chatAccountId !== nextAltId
        ),
    );

    if (needsSwitch && targetOwnerId) {
        setActiveUserIdentity(targetOwnerId, {
            chatAccountId: nextAltId,
            worldId: null,
        });
        return { switched: true, ownerUserId: targetOwnerId, chatAccountId: nextAltId };
    }
    return {
        switched: false,
        ownerUserId: currentActor.ownerUserId,
        chatAccountId: currentScope.chatAccountId,
    };
}

/**
 * 会话级可见性判定（带缓存，整段会话只判一次，绝不逐条消息重复判断）。
 */
export function evaluateSessionVisibility(
    session: ChatSession,
    observer: DataObserver,
): VisibilityDecision {
    const entry = getSessionCacheEntry(session);
    const key = observerCacheKey(observer);
    const cached = entry.decisions.get(key);
    if (cached) return cached;

    // 围观群特殊处理：角色视角可见，用户视角按围观群归属/创建者或非严格模式可见
    if (session.isGroup && session.isSpectator && observer.kind === "user") {
        const obsUserEntity = makeUserEntityId(extractRawUserId(observer.userId) || observer.userId);
        const ownerIds = session.ownerUserIds?.length
            ? dedupeEntityIds(session.ownerUserIds)
            : (session.createdByUserId ? dedupeEntityIds([makeUserEntityId(session.createdByUserId)]) : []);
        const visible = ownerIds.length === 0 || ownerIds.includes(obsUserEntity);
        const decision: VisibilityDecision = {
            visible,
            level: visible ? "full" : "hidden",
            isOwn: visible,
            ownerUserIds: ownerIds,
            reason: visible ? "spectator_group_visible" : "spectator_group_other_owner",
        };
        entry.decisions.set(key, decision);
        return decision;
    }

    const decision = evaluateRecordVisibility(buildSessionScope(session), observer, {
        fuzzyLabel: session.isGroup ? "参与过一个群聊" : "与某人有私聊往来",
    });
    entry.decisions.set(key, decision);
    return decision;
}

/** 按观察者过滤会话列表（会话级一次判定）。 */
export function filterSessionsForObserver(
    sessions: ReadonlyArray<ChatSession>,
    observer: DataObserver,
): Array<{ session: ChatSession; decision: VisibilityDecision }> {
    const out: Array<{ session: ChatSession; decision: VisibilityDecision }> = [];
    for (const session of sessions) {
        const decision = evaluateSessionVisibility(session, observer);
        if (decision.visible) {
            out.push({ session, decision });
        }
    }
    return out;
}

/**
 * 会话级消息读取包装：
 * 仅在会话级做一次可见性判断，不逐条消息重复评估隐私，保持 O(1) 判定开销。
 */
export function gateSessionMessagesForObserver(
    session: ChatSession,
    messages: ReadonlyArray<ChatMessage>,
    observer: DataObserver,
): { decision: VisibilityDecision; messages: ChatMessage[] } {
    const decision = evaluateSessionVisibility(session, observer);
    if (!decision.visible || decision.level === "hidden") {
        return { decision, messages: [] };
    }
    if (decision.level === "fuzzy") {
        // 模糊档不暴露逐条对话细节
        return { decision, messages: [] };
    }
    return { decision, messages: messages as ChatMessage[] };
}

// ── 4. 长期记忆归属解析与跨用户对话过滤 ──────────────────────────────────────

export type ResolvedMemoryOwnership = {
    ownerUserId: string | null;
    provenance: MemoryProvenance;
    isLegacyUnknown: boolean;
};

/**
 * 解析一条长期/核心记忆的用户归属：
 * - 新记忆显式携带 ownerUserId；
 * - 旧记忆缺失 ownerUserId 时，归给 entry.characterId 的默认绑定用户，并标记 provenance="unknown"（来源不明）。
 */
export function resolveMemoryEntryOwnership(entry: MemoryEntry): ResolvedMemoryOwnership {
    if (entry.ownerUserId) {
        const normalized = resolveOwnerUserEntityId(entry.ownerUserId)
            || (extractRawUserId(entry.ownerUserId) ? makeUserEntityId(extractRawUserId(entry.ownerUserId)!) : null);
        if (normalized) {
            return {
                ownerUserId: normalized,
                provenance: entry.provenance ?? "direct",
                isLegacyUnknown: entry.provenance === "unknown",
            };
        }
    }
    const fromParticipants = extractOwnerUserEntityIds(entry.participantIds);
    if (fromParticipants.length > 0) {
        return {
            ownerUserId: fromParticipants[0],
            provenance: entry.provenance ?? "direct",
            isLegacyUnknown: entry.provenance === "unknown",
        };
    }
    // 旧长期记忆：归给角色的默认绑定用户并标记“来源不明”
    const fallbackOwner = resolveFallbackOwnerUserEntityId([entry.characterId], "chat");
    return {
        ownerUserId: fallbackOwner,
        provenance: "unknown",
        isLegacyUnknown: true,
    };
}

/**
 * 判断一条长期/核心记忆是否允许带入「characterId 与 targetUserId」的当前对话提示词：
 * - 必须是同一角色；
 * - 归属当前 targetUserId → 允许；
 * - 归属其他用户 → 若为来源不明旧记忆（provenance="unknown"），默认严禁带入；
 *   否则按该归属用户对 characterId 的 privacy.shareLongTermMemory 开关决定（默认 false）。
 */
export function isMemoryEntryAllowedForDialogue(
    entry: MemoryEntry,
    characterId: string,
    targetUserIdOrEntity: string,
): { allowed: boolean; ownership: ResolvedMemoryOwnership; reason: string } {
    const rawCid = extractRawCharId(characterId) || characterId;
    if (entry.characterId !== rawCid) {
        return {
            allowed: false,
            ownership: resolveMemoryEntryOwnership(entry),
            reason: "memory_character_mismatch",
        };
    }
    const ownership = resolveMemoryEntryOwnership(entry);
    const targetUserEntity = makeUserEntityId(extractRawUserId(targetUserIdOrEntity) || targetUserIdOrEntity);

    if (!ownership.ownerUserId) {
        // 无任何可识别用户时，出于安全不跨户泄露
        return { allowed: false, ownership, reason: "memory_unowned" };
    }
    if (ownership.ownerUserId === targetUserEntity) {
        return { allowed: true, ownership, reason: "memory_same_owner" };
    }
    if (ownership.isLegacyUnknown || ownership.provenance === "unknown") {
        return { allowed: false, ownership, reason: "memory_legacy_unknown_blocked_cross_user" };
    }
    const policy = resolvePrivacyPolicy(ownership.ownerUserId, makeCharEntityId(rawCid));
    if (policy.shareLongTermMemory) {
        return { allowed: true, ownership, reason: "memory_cross_user_allowed_by_privacy" };
    }
    return { allowed: false, ownership, reason: "memory_cross_user_blocked_by_privacy" };
}

export function filterMemoryEntriesForDialogue(
    entries: ReadonlyArray<MemoryEntry>,
    characterId: string,
    targetUserIdOrEntity: string,
): MemoryEntry[] {
    return entries.filter(entry => isMemoryEntryAllowedForDialogue(entry, characterId, targetUserIdOrEntity).allowed);
}

// ── 5. 世界事件可见性过滤 ────────────────────────────────────────────────────

export function evaluateWorldEventVisibility(
    event: WorldEvent,
    observer: DataObserver,
): VisibilityDecision {
    // 明确标记公开的宏观/世界事件，对所有观察者可见
    if (event.visibility === "public") {
        return {
            visible: true,
            level: "full",
            isOwn: true,
            ownerUserIds: event.ownerUserIds ? [...event.ownerUserIds] : [],
            reason: "world_event_public",
        };
    }

    const hasExplicitParticipants = Boolean(event.participantIds?.length || event.ownerUserIds?.length);
    if (!hasExplicitParticipants && (event.actorType === "global" || event.actorType === "company")) {
        return {
            visible: true,
            level: "full",
            isOwn: true,
            ownerUserIds: [],
            reason: "world_event_global_default_public",
        };
    }

    const fallbackChars: string[] = [];
    if (event.actorType === "character" && event.actorId) {
        const cid = extractRawCharId(event.actorId);
        if (cid) fallbackChars.push(cid);
    }
    const participantIds = [...(event.participantIds ?? [])];
    if (event.actorType === "user" && event.actorId) {
        const uid = extractRawUserId(event.actorId);
        if (uid) participantIds.push(makeUserEntityId(uid));
    } else if (event.actorType === "character" && event.actorId) {
        const cid = extractRawCharId(event.actorId);
        if (cid) participantIds.push(makeCharEntityId(cid));
    }

    return evaluateRecordVisibility(
        {
            participantIds,
            ownerUserIds: event.ownerUserIds,
            fallbackCharacterIds: fallbackChars,
        },
        observer,
        { fuzzyLabel: "发生了一件与某人相关的事件" },
    );
}

// ── 6. 提示词拼装前二次归属校验闸门（失败丢弃并记日志，不中断对话） ──────────

export type PromptOwnershipKind =
    | "chat_history"
    | "short_term_event"
    | "long_term_memory"
    | "core_memory"
    | "relation_fact"
    | "account_status"
    | "shop_event"
    | "world_event"
    | "other";

export type PromptOwnershipContext = {
    /** 当前对话的主角角色 ID（单聊）或允许参与的角色 ID 列表（群聊） */
    characterId?: string;
    allowedCharacterIds?: ReadonlyArray<string>;
    /** 当前对话的目标主用户 ID（或群聊中允许的所有主用户 ID） */
    targetUserId?: string | null;
    allowedUserIds?: ReadonlyArray<string>;
    /** 可选：调用来源标签，用于审计日志定位 */
    sourceLabel?: string;
};

export type PromptOwnershipCandidate<T = string> = {
    id?: string;
    kind: PromptOwnershipKind;
    payload: T;
    characterId?: string | null;
    ownerUserId?: string | null;
    ownerUserIds?: ReadonlyArray<string> | null;
    participantIds?: ReadonlyArray<string> | null;
    provenance?: MemoryProvenance;
    /** 仅用于日志定位的短标签（严禁写入敏感正文） */
    summaryLabel?: string;
};

export type PromptOwnershipAuditLog = {
    timestamp: string;
    sourceLabel: string;
    kind: PromptOwnershipKind;
    candidateId?: string;
    summaryLabel?: string;
    reason: string;
    targetCharacterIds: string[];
    targetUserIds: string[];
    candidateOwnerUserIds: string[];
};

const MAX_PROMPT_AUDIT_LOGS = 200;
const _promptAuditLogs: PromptOwnershipAuditLog[] = [];

function recordPromptOwnershipDrop(log: PromptOwnershipAuditLog): void {
    _promptAuditLogs.push(log);
    if (_promptAuditLogs.length > MAX_PROMPT_AUDIT_LOGS) {
        _promptAuditLogs.splice(0, _promptAuditLogs.length - MAX_PROMPT_AUDIT_LOGS);
    }
    console.warn(
        `[PromptOwnershipGuard] dropped ${log.kind}${log.summaryLabel ? `(${log.summaryLabel})` : ""}: ${log.reason}`,
        {
            source: log.sourceLabel,
            targetCharacters: log.targetCharacterIds,
            targetUsers: log.targetUserIds,
            candidateOwners: log.candidateOwnerUserIds,
        },
    );
}

export function getRecentPromptOwnershipAuditLogs(limit = 50): PromptOwnershipAuditLog[] {
    if (limit <= 0) return [];
    return _promptAuditLogs.slice(-Math.min(limit, MAX_PROMPT_AUDIT_LOGS));
}

export function clearPromptOwnershipAuditLogs(): void {
    _promptAuditLogs.length = 0;
}

/**
 * 校验单条待拼入提示词的数据块归属是否合法。
 * 绝不抛出异常；校验失败返回 allowed: false 与明确原因。
 */
export function checkPromptCandidateOwnership<T>(
    candidate: PromptOwnershipCandidate<T>,
    ctx: PromptOwnershipContext,
): { allowed: boolean; reason: string; candidateOwnerUserIds: string[] } {
    try {
        const targetCharIds = dedupeEntityIds([
            ...(ctx.characterId ? [makeCharEntityId(extractRawCharId(ctx.characterId) || ctx.characterId)] : []),
            ...(ctx.allowedCharacterIds ?? []).map(id => makeCharEntityId(extractRawCharId(id) || id)),
        ]);
        const targetUserIds = dedupeEntityIds([
            ...(ctx.targetUserId ? [makeUserEntityId(extractRawUserId(ctx.targetUserId) || ctx.targetUserId)] : []),
            ...(ctx.allowedUserIds ?? []).map(id => makeUserEntityId(extractRawUserId(id) || id)),
        ]);

        // 1. 角色归属检查（若候选项声明了所属角色，必须在本次对话角色范围内）
        if (candidate.characterId && targetCharIds.length > 0) {
            const candChar = makeCharEntityId(extractRawCharId(candidate.characterId) || candidate.characterId);
            if (!targetCharIds.includes(candChar)) {
                return { allowed: false, reason: "character_ownership_mismatch", candidateOwnerUserIds: [] };
            }
        }

        // 2. 提取候选项归属的主用户列表
        const candOwners = dedupeEntityIds([
            ...(candidate.ownerUserId ? [resolveOwnerUserEntityId(candidate.ownerUserId) || (extractRawUserId(candidate.ownerUserId) ? makeUserEntityId(extractRawUserId(candidate.ownerUserId)!) : "")] : []),
            ...(candidate.ownerUserIds ?? []).map(id => resolveOwnerUserEntityId(id) || (extractRawUserId(id) ? makeUserEntityId(extractRawUserId(id)!) : "")),
            ...extractOwnerUserEntityIds(candidate.participantIds),
        ]);

        // 不涉及任何用户的公开/纯角色事实直接放行
        if (candOwners.length === 0) {
            return { allowed: true, reason: "non_user_scoped", candidateOwnerUserIds: [] };
        }

        // 若未提供目标用户上下文，无法验证跨用户隔离，安全起见拦截用户私密内容
        if (targetUserIds.length === 0) {
            if (candidate.kind === "relation_fact" || candidate.kind === "world_event") {
                return { allowed: true, reason: "no_target_user_coarse_fact", candidateOwnerUserIds: candOwners };
            }
            return { allowed: false, reason: "missing_target_user_context", candidateOwnerUserIds: candOwners };
        }

        const foreignOwners = candOwners.filter(uid => !targetUserIds.includes(uid));
        if (foreignOwners.length === 0) {
            return { allowed: true, reason: "same_user_ownership", candidateOwnerUserIds: candOwners };
        }

        // 存在「其他用户」的归属：按数据类型和那位用户的隐私设置决定是否放行
        // 账户/购物个人经济状态严禁跨用户混入
        if (candidate.kind === "account_status" || candidate.kind === "shop_event") {
            return { allowed: false, reason: "cross_user_economy_blocked", candidateOwnerUserIds: candOwners };
        }

        // 来源不明的旧记忆严禁跨用户带入
        if (candidate.provenance === "unknown") {
            return { allowed: false, reason: "cross_user_unknown_provenance_blocked", candidateOwnerUserIds: candOwners };
        }

        const primaryChar = targetCharIds[0] || null;
        for (const foreignUid of foreignOwners) {
            const policy = resolvePrivacyPolicy(foreignUid, primaryChar);
            if (candidate.kind === "chat_history" || candidate.kind === "short_term_event") {
                if (!policy.shareChatDetails) {
                    return { allowed: false, reason: "cross_user_chat_details_blocked_by_privacy", candidateOwnerUserIds: candOwners };
                }
            } else if (candidate.kind === "long_term_memory" || candidate.kind === "core_memory") {
                if (!policy.shareLongTermMemory) {
                    return { allowed: false, reason: "cross_user_long_term_memory_blocked_by_privacy", candidateOwnerUserIds: candOwners };
                }
            } else if (candidate.kind === "relation_fact") {
                if (!policy.shareCoarseRelationFacts) {
                    return { allowed: false, reason: "cross_user_relation_fact_blocked_by_privacy", candidateOwnerUserIds: candOwners };
                }
            } else if (candidate.kind === "world_event") {
                if (policy.checkPhoneVisibility === "hidden") {
                    return { allowed: false, reason: "cross_user_world_event_hidden_by_privacy", candidateOwnerUserIds: candOwners };
                }
            } else {
                // 未知类型默认严格隔离，避免意外泄漏
                return { allowed: false, reason: "cross_user_other_kind_blocked", candidateOwnerUserIds: candOwners };
            }
        }

        return { allowed: true, reason: "cross_user_allowed_by_privacy", candidateOwnerUserIds: candOwners };
    } catch (err) {
        console.warn("[PromptOwnershipGuard] unexpected check error, dropping candidate safely:", err);
        return { allowed: false, reason: "guard_internal_error", candidateOwnerUserIds: [] };
    }
}

/**
 * 提示词拼装前二次检查总入口：
 * - 逐项检查归属合规性；
 * - 不合规项静默丢弃并写入审计日志，绝不中断对话流程。
 */
export function filterPromptCandidatesByOwnership<T>(
    candidates: ReadonlyArray<PromptOwnershipCandidate<T>>,
    ctx: PromptOwnershipContext,
): { allowed: PromptOwnershipCandidate<T>[]; dropped: Array<{ candidate: PromptOwnershipCandidate<T>; reason: string }> } {
    const allowed: PromptOwnershipCandidate<T>[] = [];
    const dropped: Array<{ candidate: PromptOwnershipCandidate<T>; reason: string }> = [];

    const targetCharIds = dedupeEntityIds([
        ...(ctx.characterId ? [makeCharEntityId(extractRawCharId(ctx.characterId) || ctx.characterId)] : []),
        ...(ctx.allowedCharacterIds ?? []).map(id => makeCharEntityId(extractRawCharId(id) || id)),
    ]);
    const targetUserIds = dedupeEntityIds([
        ...(ctx.targetUserId ? [makeUserEntityId(extractRawUserId(ctx.targetUserId) || ctx.targetUserId)] : []),
        ...(ctx.allowedUserIds ?? []).map(id => makeUserEntityId(extractRawUserId(id) || id)),
    ]);

    for (const candidate of candidates) {
        const res = checkPromptCandidateOwnership(candidate, ctx);
        if (res.allowed) {
            allowed.push(candidate);
        } else {
            dropped.push({ candidate, reason: res.reason });
            recordPromptOwnershipDrop({
                timestamp: new Date().toISOString(),
                sourceLabel: ctx.sourceLabel || "prompt_assembler",
                kind: candidate.kind,
                candidateId: candidate.id,
                summaryLabel: candidate.summaryLabel,
                reason: res.reason,
                targetCharacterIds: targetCharIds,
                targetUserIds: targetUserIds,
                candidateOwnerUserIds: res.candidateOwnerUserIds,
            });
        }
    }

    return { allowed, dropped };
}
