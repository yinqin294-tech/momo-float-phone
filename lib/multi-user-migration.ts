// lib/multi-user-migration.ts
// 多用户隔离·阶段 C：旧数据归属迁移、迁移前自动备份与一键回滚、资金守恒与逐角色查手机审计。
//
// 核心原则：
// 1. 凡能按参与方（对方角色所在城市的默认绑定用户）推导归属的旧数据，自动补写显式归属与参与方字段；
// 2. 无法可靠拆分的旧数据（如旧固定 "user" 账户总余额、无交易对手杂项流水）绝不强行拆分，
//    原样保留并列入「待确认清单」供用户确认；
// 3. 迁移前强制创建完整快照备份（若备份失败则立即中止，不修改任何业务数据），支持一键回滚；
// 4. 迁移前后严格校验「全系统现金 + 在途冻结总额」守恒（差额必须为 0）；
// 5. 迁移后逐角色模拟查手机视角抽查，验证不含与该角色无关的泄露记录。

import { kvGet, kvRemove, kvSet, registerKvMigration } from "./kv-db";
import { loadCharacters } from "./character-storage";
import { loadUserIdentities } from "./settings-storage";
import {
    loadChatMessages,
    loadChatSessions,
    reassignPrivateSessionOwnerInStorage,
    saveChatSessions,
    updateChatMessage,
    type ChatMessage,
    type ChatSession,
    type ReassignPrivateSessionOwnerResult,
} from "./chat-storage";
import {
    ACTIVE_USER_UPDATED_EVENT,
    getActiveChatActor,
    resolveDefaultUserIdForCharacter,
} from "./chat-scope-storage";
import { findChatAltAccount } from "./chat-alt-account-storage";
import {
    dedupeEntityIds,
    extractRawCharId,
    extractRawUserId,
    makeAltEntityId,
    makeCharEntityId,
    makeUserEntityId,
    parseEntityId,
} from "./entity-id";
import {
    createCharacterObserver,
    evaluateRecordVisibility,
    evaluateSessionVisibility,
    resolveMemoryEntryOwnership,
    resolveSessionOwnership,
} from "./data-access";
import {
    getAllCharacterIdsWithMemories,
    loadMemoryEntries,
    saveMemoryEntry,
} from "./memory-storage";
import type { MemoryEntry } from "./memory-types";
import {
    USER_ACCOUNT_ID,
    getCharAccountId,
    parseAccountId,
    type AccountHotState,
} from "./account-types";
import {
    ACCOUNT_UPDATED_EVENT,
    flushAccountStorage,
    formatCnyInt,
    getDefaultBoundUserIdForAccountAlias,
    listAllAccountIds,
    loadAccountHot,
    resolveEffectiveUserAccountId,
    saveAccountHot,
} from "./account-storage";
import {
    loadShopAccountData,
    saveShopAccountData,
} from "./shop-storage";
import type { ShopAccountData } from "./shop-types";

const MIGRATION_BACKUP_KEY = "ai_phone_multiuser_migration_backup_v1";
const MIGRATION_STATE_KEY = "ai_phone_multiuser_migration_state_v1";

registerKvMigration(MIGRATION_BACKUP_KEY);
registerKvMigration(MIGRATION_STATE_KEY);

// ── 类型定义 ────────────────────────────────────────────────────────────────

export type AccountMoneyItem = {
    accountId: string;
    label: string;
    kind: "user" | "character";
    isLegacyUserKey: boolean;
    cash: number;
    pendingOutgoing: number;
    pendingCount: number;
};

export type MoneyConservationSnapshot = {
    capturedAt: string;
    totalCash: number;
    totalPendingFrozen: number;
    grandTotal: number;
    legacyUserCash: number;
    accountCount: number;
    accounts: AccountMoneyItem[];
};

export type UnresolvableMigrationItem = {
    category: "wallet_balance" | "ledger" | "session" | "order" | "memory";
    title: string;
    detail: string;
    recommendedAction: string;
};

export type MigrationPreviewSummary = {
    scannedAt: string;
    defaultUserId: string | null;
    defaultUserName: string;
    sessionsTotal: number;
    sessionsNeedMigration: number;
    messagesNeedMigration: number;
    memoriesTotal: number;
    memoriesNeedMigration: number;
    accountsScanned: number;
    accountLedgerNeedMigration: number;
    accountSubCardsNeedMigration: number;
    accountTxsNeedMigration: number;
    shopOrdersTotal: number;
    shopOrdersNeedMigration: number;
    shopPayRequestsNeedMigration: number;
    moneySnapshot: MoneyConservationSnapshot;
    unresolvableItems: UnresolvableMigrationItem[];
};

export type CharacterCheckPhoneAudit = {
    characterId: string;
    characterName: string;
    relatedSessions: number;
    visibleSessionsFull: number;
    visibleSessionsFuzzy: number;
    visibleSessionsHidden: number;
    leakedUnrelatedSessions: number;
    memoriesTotal: number;
    memoriesExplicitOwner: number;
    memoriesLegacyFallback: number;
    relatedShopOrders: number;
    leakedUnrelatedShopOrders: number;
    ledgerTotal: number;
    ledgerWithParticipants: number;
};

export type PostMigrationAuditResult = {
    auditedAt: string;
    moneyCurrent: MoneyConservationSnapshot;
    moneyBefore: MoneyConservationSnapshot | null;
    moneyConserved: boolean;
    moneyDelta: number;
    totalCharactersAudited: number;
    totalLeakedSessions: number;
    totalLeakedShopOrders: number;
    characters: CharacterCheckPhoneAudit[];
    unresolvableItems: UnresolvableMigrationItem[];
};

export type MigrationExecutionStats = {
    sessionsUpdated: number;
    messagesUpdated: number;
    memoriesUpdated: number;
    accountLedgerUpdated: number;
    accountSubCardsUpdated: number;
    accountTxsUpdated: number;
    shopOrdersUpdated: number;
    shopPayRequestsUpdated: number;
};

export type MigrationBackupSnapshot = {
    version: 1;
    createdAt: string;
    beforeMoney: MoneyConservationSnapshot;
    sessionsSnapshot: ChatSession[] | null;
    messagePatches: Array<{
        messageId: string;
        sessionId: string;
        prevSenderEntityId?: string;
        prevSenderName?: string;
    }>;
    memoriesSnapshot: MemoryEntry[];
    accountsSnapshot: AccountHotState[];
    shopAccountsSnapshot: ShopAccountData[];
    stats: MigrationExecutionStats;
};

export type MigrationPersistedState = {
    status: "idle" | "migrated" | "rolled_back";
    lastMigratedAt?: string;
    lastRolledBackAt?: string;
    backupCreatedAt?: string;
    stats?: MigrationExecutionStats;
    beforeMoney?: MoneyConservationSnapshot;
    afterMoney?: MoneyConservationSnapshot;
};

export type MigrationRunResult = {
    ok: boolean;
    error?: string;
    stats: MigrationExecutionStats;
    beforeMoney: MoneyConservationSnapshot;
    afterMoney: MoneyConservationSnapshot;
    moneyConserved: boolean;
    audit: PostMigrationAuditResult;
    reportText: string;
};

export type MigrationRollbackResult = {
    ok: boolean;
    error?: string;
    restoredSessions: number;
    restoredMessages: number;
    restoredMemories: number;
    restoredAccounts: number;
    restoredShopAccounts: number;
    beforeRollbackMoney: MoneyConservationSnapshot;
    afterRollbackMoney: MoneyConservationSnapshot;
    matchesOriginalBackupTotal: boolean;
};

// ── 工具函数 ────────────────────────────────────────────────────────────────

function deepClone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function getUserNameMap(): Map<string, string> {
    return new Map(loadUserIdentities().map(u => [u.id, u.name || "未命名用户"]));
}

function getCharNameMap(): Map<string, string> {
    return new Map(loadCharacters().map(c => [c.id, c.name || "未命名角色"]));
}

/** 收集系统内全部有数据的商城存储账户 ID（去重，涵盖默认 "user"、各其他用户、全部角色）。 */
function listAllShopStorageAccountIds(): string[] {
    const ids = new Set<string>([USER_ACCOUNT_ID]);
    for (const acctId of listAllAccountIds()) {
        ids.add(acctId);
    }
    for (const user of loadUserIdentities()) {
        ids.add(resolveEffectiveUserAccountId(user.id));
    }
    for (const char of loadCharacters()) {
        ids.add(getCharAccountId(char.id));
    }
    return Array.from(ids);
}

function resolveDefaultOwnerEntityForChars(charIds: string[], appId: "chat" | "group_chat" = "chat"): string | null {
    for (const cid of charIds) {
        const rawCid = extractRawCharId(cid);
        if (!rawCid) continue;
        const bound = resolveDefaultUserIdForCharacter(rawCid, appId);
        if (bound) return makeUserEntityId(bound);
    }
    const fallback = resolveDefaultUserIdForCharacter(undefined, appId) || getDefaultBoundUserIdForAccountAlias();
    return fallback ? makeUserEntityId(fallback) : null;
}

function resolveAccountLabel(accountId: string, userNames: Map<string, string>, charNames: Map<string, string>): string {
    const parsed = parseAccountId(accountId);
    if (parsed.kind === "character" && parsed.characterId) {
        return `角色·${charNames.get(parsed.characterId) || parsed.characterId}`;
    }
    if (parsed.isLegacyUser || !parsed.userId) {
        const aliasUid = getDefaultBoundUserIdForAccountAlias();
        const aliasName = aliasUid ? (userNames.get(aliasUid) || aliasUid) : "默认用户";
        return `默认用户账户(acct:user → ${aliasName})`;
    }
    return `用户·${userNames.get(parsed.userId) || parsed.userId}`;
}

// ── 1. 资金总额守恒快照 ─────────────────────────────────────────────────────

export function computeMoneyConservationSnapshot(): MoneyConservationSnapshot {
    flushAccountStorage();
    const userNames = getUserNameMap();
    const charNames = getCharNameMap();
    const allIds = listAllAccountIds();
    const accounts: AccountMoneyItem[] = [];
    const seenPendingTxIds = new Set<string>();

    let totalCash = 0;
    let totalPendingFrozen = 0;
    let legacyUserCash = 0;

    for (const id of allIds) {
        const hot = loadAccountHot(id);
        if (!hot) continue;
        const cash = Math.max(0, Math.round(Number(hot.cash) || 0));
        totalCash += cash;

        const parsed = parseAccountId(hot.id);
        const isLegacyUserKey = parsed.kind === "user" && Boolean(parsed.isLegacyUser);
        if (isLegacyUserKey) {
            legacyUserCash = cash;
        }

        let pendingOutgoing = 0;
        let pendingCount = 0;
        for (const tx of hot.pendingTxs || []) {
            if (tx.status !== "pending") continue;
            pendingCount += 1;
            // 群聊拼手气红包按剩余未领金额计入在途冻结，保证部分领取期间资金总额严格守恒
            const rawAmt = tx.isGroupPool ? (tx.remainingAmount ?? 0) : tx.amount;
            const amt = Math.max(0, Math.round(Number(rawAmt) || 0));
            if (tx.fromAccountId === hot.id) {
                pendingOutgoing += amt;
            }
            if (tx.id && !seenPendingTxIds.has(tx.id)) {
                seenPendingTxIds.add(tx.id);
                totalPendingFrozen += amt;
            }
        }

        accounts.push({
            accountId: hot.id,
            label: resolveAccountLabel(hot.id, userNames, charNames),
            kind: parsed.kind,
            isLegacyUserKey,
            cash,
            pendingOutgoing,
            pendingCount,
        });
    }

    return {
        capturedAt: new Date().toISOString(),
        totalCash,
        totalPendingFrozen,
        grandTotal: totalCash + totalPendingFrozen,
        legacyUserCash,
        accountCount: accounts.length,
        accounts,
    };
}

// ── 2. 状态与备份读取 ───────────────────────────────────────────────────────

export function loadMigrationState(): MigrationPersistedState {
    if (typeof window === "undefined") return { status: "idle" };
    try {
        const raw = kvGet(MIGRATION_STATE_KEY);
        if (!raw) return { status: "idle" };
        const parsed = JSON.parse(raw) as MigrationPersistedState;
        return parsed && typeof parsed === "object" ? parsed : { status: "idle" };
    } catch {
        return { status: "idle" };
    }
}

export function loadMigrationBackup(): MigrationBackupSnapshot | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = kvGet(MIGRATION_BACKUP_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as MigrationBackupSnapshot;
        if (!parsed || parsed.version !== 1) return null;
        return parsed;
    } catch {
        return null;
    }
}

function saveMigrationState(state: MigrationPersistedState): void {
    if (typeof window === "undefined") return;
    kvSet(MIGRATION_STATE_KEY, JSON.stringify(state));
}

// ── 3. 收集无法自动拆分的待确认项 ──────────────────────────────────────────

function collectUnresolvableItems(
    moneySnapshot: MoneyConservationSnapshot,
    sessions: ChatSession[],
): UnresolvableMigrationItem[] {
    const items: UnresolvableMigrationItem[] = [];
    const userNames = getUserNameMap();
    const defaultUid = getDefaultBoundUserIdForAccountAlias();
    const defaultUserName = defaultUid ? (userNames.get(defaultUid) || defaultUid) : "默认用户";

    // 1. 现有旧固定 user 账户余额（无法按交易自动拆分给多用户）
    const legacyHot = loadAccountHot(USER_ACCOUNT_ID);
    if (legacyHot) {
        items.push({
            category: "wallet_balance",
            title: `旧固定 user 账户现金余额：${formatCnyInt(moneySnapshot.legacyUserCash)}`,
            detail: `该账户现存现金 ${formatCnyInt(moneySnapshot.legacyUserCash)}，无法按历史流水自动拆分为多位用户余额；当前沿用别名映射归属「${defaultUserName}」，余额零损耗。`,
            recommendedAction: `请确认是否继续将该余额完整归属给默认用户「${defaultUserName}」；如需分给其他用户，迁移后可通过用户间转账划拨（保持总额守恒）。`,
        });

        // 统计旧 user 账户里无交易对手（非角色、非明确用户）的历史流水
        const ambiguousLedger = (legacyHot.ledger || []).filter(entry => {
            if (entry.participantIds?.length) return false;
            if (entry.cp && parseEntityId(entry.cp).kind === "character") return false;
            return true;
        });
        if (ambiguousLedger.length > 0) {
            const totalIn = ambiguousLedger.filter(e => e.d === "in").reduce((s, e) => s + e.a, 0);
            const totalOut = ambiguousLedger.filter(e => e.d === "out").reduce((s, e) => s + e.a, 0);
            items.push({
                category: "ledger",
                title: `旧 user 账户无对手方流水：${ambiguousLedger.length} 条`,
                detail: `包含无明确角色/用户对手的历史收入 ${formatCnyInt(totalIn)}、支出 ${formatCnyInt(totalOut)}，无法推导属于哪位用户。`,
                recommendedAction: `保留在默认用户「${defaultUserName}」账户流水内，未改动任何金额。`,
            });
        }
    }

    // 2. 找不到任何有效参与方的孤立会话
    const orphanSessions = sessions.filter(session => {
        if (session.isGroup && session.isSpectator) return false;
        const own = resolveSessionOwnership(session);
        return own.ownerUserIds.length === 0;
    });
    if (orphanSessions.length > 0) {
        items.push({
            category: "session",
            title: `无关联归属会话：${orphanSessions.length} 个`,
            detail: `会话 ID：${orphanSessions.slice(0, 5).map(s => s.id).join(", ")}${orphanSessions.length > 5 ? "…" : ""}。未绑定角色且无创建用户，无法自动归属。`,
            recommendedAction: "请确认是否为已删除角色的残留会话，可在聊天列表手动清理或保留。",
        });
    }

    // 3. 商城旧订单中既无收件角色又无明确下单用户的记录
    const defaultShop = loadShopAccountData(USER_ACCOUNT_ID);
    const ambiguousOrders = (defaultShop.orders || []).filter(order =>
        !order.ownerUserId && !order.recipientCharacterId && !order.participantIds?.length,
    );
    if (ambiguousOrders.length > 0) {
        items.push({
            category: "order",
            title: `旧商城自购订单（无收件角色）：${ambiguousOrders.length} 单`,
            detail: `这些旧订单未指定收件角色，默认按当前绑定策略归给默认用户「${defaultUserName}」。`,
            recommendedAction: `若其中包含其他用户的历史订单，请确认后再手动处理；当前已归入「${defaultUserName}」以防数据丢失。`,
        });
    }

    return items;
}

// ── 4. 逐模块计划与变换函数（预览与执行共用同一规则，确保 100% 一致） ──────

function computeMigratedSession(session: ChatSession): { changed: boolean; next: ChatSession; actorEntityId: string | null } {
    if (session.isGroup && session.isSpectator) {
        // 围观群：不含用户参与方，仅补全角色规范实体
        const charEntities = (session.participantIds || [])
            .map(cid => extractRawCharId(cid))
            .filter((cid): cid is string => Boolean(cid))
            .map(cid => makeCharEntityId(cid));
        const nextEntityParticipants = dedupeEntityIds([
            ...(session.entityParticipantIds || []).filter(id => {
                const k = parseEntityId(id).kind;
                return k !== "user" && k !== "alt";
            }),
            ...charEntities,
        ]);
        const changed = !session.entityParticipantIds?.length
            || nextEntityParticipants.length !== session.entityParticipantIds.length;
        return {
            changed,
            next: changed ? { ...session, entityParticipantIds: nextEntityParticipants } : session,
            actorEntityId: null,
        };
    }

    const own = resolveSessionOwnership(session);
    const ownerUserIds = own.ownerUserIds.length > 0
        ? own.ownerUserIds
        : (() => {
            const fallback = resolveDefaultOwnerEntityForChars(
                own.characterIds,
                session.isGroup ? "group_chat" : "chat",
            );
            return fallback ? [fallback] : [];
        })();

    const primaryOwnerEntity = ownerUserIds[0] || null;
    const actorEntityId = session.chatAccountId
        ? makeAltEntityId(session.chatAccountId)
        : primaryOwnerEntity;

    const targetEntityParticipants = dedupeEntityIds([
        ...(session.entityParticipantIds || []),
        ...own.participantIds,
        ...(actorEntityId ? [actorEntityId] : []),
        ...ownerUserIds,
    ]);

    const nextOwnerUserIds = dedupeEntityIds([
        ...(session.ownerUserIds || []),
        ...ownerUserIds,
    ]);

    const nextCreatedBy = session.createdByUserId
        || (primaryOwnerEntity ? (extractRawUserId(primaryOwnerEntity) || undefined) : undefined);

    const hasSameParticipants = (session.entityParticipantIds?.length || 0) === targetEntityParticipants.length
        && targetEntityParticipants.every(id => session.entityParticipantIds?.includes(id));
    const hasSameOwners = (session.ownerUserIds?.length || 0) === nextOwnerUserIds.length
        && nextOwnerUserIds.every(id => session.ownerUserIds?.includes(id));
    const hasSameCreator = session.createdByUserId === nextCreatedBy;

    const changed = !(hasSameParticipants && hasSameOwners && hasSameCreator);
    if (!changed) return { changed: false, next: session, actorEntityId };

    return {
        changed: true,
        next: {
            ...session,
            entityParticipantIds: targetEntityParticipants,
            ownerUserIds: nextOwnerUserIds,
            ...(nextCreatedBy ? { createdByUserId: nextCreatedBy } : {}),
        },
        actorEntityId,
    };
}

function computeMigratedMemory(entry: MemoryEntry): { changed: boolean; next: MemoryEntry } {
    if (entry.ownerUserId && entry.participantIds?.length) {
        return { changed: false, next: entry };
    }
    const own = resolveMemoryEntryOwnership(entry);
    const ownerEntity = own.ownerUserEntityId
        || resolveDefaultOwnerEntityForChars([entry.characterId], "chat");
    if (!ownerEntity) {
        return { changed: false, next: entry };
    }
    const charEntity = makeCharEntityId(entry.characterId);
    const nextParticipants = dedupeEntityIds([
        ...(entry.participantIds || []),
        charEntity,
        ownerEntity,
    ]);
    return {
        changed: true,
        next: {
            ...entry,
            ownerUserId: entry.ownerUserId || ownerEntity,
            participantIds: nextParticipants,
            provenance: entry.provenance || "unknown",
        },
    };
}

function computeMigratedAccountHot(
    hot: AccountHotState,
    userNames: Map<string, string>,
): {
    changed: boolean;
    next: AccountHotState;
    ledgerUpdated: number;
    subCardsUpdated: number;
    txsUpdated: number;
} {
    const parsedAcct = parseAccountId(hot.id);
    const defaultAliasUid = getDefaultBoundUserIdForAccountAlias();
    const selfEntityId = parsedAcct.kind === "character" && parsedAcct.characterId
        ? makeCharEntityId(parsedAcct.characterId)
        : (parsedAcct.userId
            ? makeUserEntityId(parsedAcct.userId)
            : (defaultAliasUid ? makeUserEntityId(defaultAliasUid) : null));

    const defaultOwnerForChar = parsedAcct.kind === "character" && parsedAcct.characterId
        ? resolveDefaultOwnerEntityForChars([parsedAcct.characterId], "chat")
        : null;

    let ledgerUpdated = 0;
    let subCardsUpdated = 0;
    let txsUpdated = 0;

    // 1. 流水 participantIds 与 cp 归一（绝不改金额）
    const nextLedger = (hot.ledger || []).map(entry => {
        if (entry.participantIds?.length && entry.cp !== USER_ACCOUNT_ID) {
            return entry;
        }
        let nextCp = entry.cp;
        if (nextCp === USER_ACCOUNT_ID) {
            nextCp = defaultOwnerForChar || (defaultAliasUid ? makeUserEntityId(defaultAliasUid) : undefined);
        }
        const candidates: Array<string | null | undefined> = [selfEntityId];
        if (nextCp) {
            const parsedCp = parseEntityId(nextCp);
            if (parsedCp.kind === "character" || parsedCp.kind === "user" || parsedCp.kind === "alt" || parsedCp.kind === "npc") {
                candidates.push(parsedCp.canonicalId);
            }
        } else if (
            parsedAcct.kind === "character"
            && defaultOwnerForChar
            && (entry.src === "transfer" || entry.src === "red_packet" || entry.src === "gift" || entry.src === "subcard" || entry.src === "iou")
        ) {
            nextCp = defaultOwnerForChar;
            candidates.push(defaultOwnerForChar);
        } else if (parsedAcct.kind === "user" && selfEntityId) {
            // user 账户下若已有 char:<id> 对手则自动纳入；无对手流水不强行臆造对手
            if (nextCp) candidates.push(nextCp);
        }

        const nextParticipants = dedupeEntityIds([
            ...(entry.participantIds || []),
            ...candidates,
        ]);

        const cpChanged = nextCp !== entry.cp;
        const pChanged = nextParticipants.length > 0 && (
            !entry.participantIds?.length
            || nextParticipants.length !== entry.participantIds.length
            || nextParticipants.some(id => !entry.participantIds?.includes(id))
        );
        if (!cpChanged && !pChanged) return entry;
        ledgerUpdated += 1;
        return {
            ...entry,
            ...(nextCp ? { cp: nextCp } : {}),
            ...(nextParticipants.length > 0 ? { participantIds: nextParticipants } : {}),
        };
    });

    // 2. 副卡持卡人规范化（统一写作 user:<uid>，同步纠偏旧迁移错挂与历史姓名偏差）
    const nextSubCards = (hot.subCards || []).map(card => {
        let nextHolderId = card.holderId;
        let nextHolderName = card.holderName;
        const participants: Array<string | null | undefined> = [selfEntityId];

        if (card.holderType === "user") {
            const rawHolder = (card.holderId || "").trim();
            if (!rawHolder || rawHolder === USER_ACCOUNT_ID || rawHolder === "self") {
                // 优先取该角色真实绑定的归属用户；无明确绑定时不再盲目回退到全局默认别名用户，避免错挂他人
                const targetOwnerEntity = defaultOwnerForChar;
                const rawTargetUid = targetOwnerEntity ? extractRawUserId(targetOwnerEntity) : null;
                if (rawTargetUid) {
                    const canonicalUid = makeUserEntityId(rawTargetUid);
                    nextHolderId = canonicalUid;
                    const resolvedName = userNames.get(rawTargetUid);
                    if (resolvedName) {
                        nextHolderName = resolvedName;
                    }
                    participants.push(canonicalUid);
                }
            } else {
                const isBareLegacyUid = !rawHolder.startsWith("user:");
                let rawUid = extractRawUserId(rawHolder);
                // 若是旧迁移写入的裸 defaultAliasUid，但该角色实际绑定到另一位用户，自动纠偏回真实归属用户
                if (
                    isBareLegacyUid
                    && parsedAcct.kind === "character"
                    && defaultOwnerForChar
                    && defaultAliasUid
                    && rawUid === defaultAliasUid
                ) {
                    const boundUid = extractRawUserId(defaultOwnerForChar);
                    if (boundUid && boundUid !== rawUid) {
                        rawUid = boundUid;
                    }
                }
                if (rawUid) {
                    const canonicalUid = makeUserEntityId(rawUid);
                    nextHolderId = canonicalUid;
                    const resolvedName = userNames.get(rawUid);
                    if (resolvedName && resolvedName !== nextHolderName) {
                        nextHolderName = resolvedName;
                    }
                    participants.push(canonicalUid);
                }
            }
        } else if (card.holderType === "character" && card.holderId) {
            participants.push(makeCharEntityId(card.holderId.replace(/^char:/, "")));
        }

        const nextParticipants = dedupeEntityIds([...(card.participantIds || []), ...participants]);
        const changed = nextHolderId !== card.holderId
            || nextHolderName !== card.holderName
            || (nextParticipants.length > 0 && (
                !card.participantIds?.length
                || nextParticipants.length !== card.participantIds.length
            ));
        if (!changed) return card;
        subCardsUpdated += 1;
        return {
            ...card,
            holderId: nextHolderId,
            holderName: nextHolderName,
            ...(nextParticipants.length > 0 ? { participantIds: nextParticipants } : {}),
        };
    });

    // 3. 在途交易与收款请求补齐 participantIds（绝不改金额与状态）
    const resolveAccountIdToEntity = (acctId: string, fallbackCharId?: string): string | null => {
        const p = parseAccountId(acctId);
        if (p.kind === "character" && p.characterId) return makeCharEntityId(p.characterId);
        if (p.userId) return makeUserEntityId(p.userId);
        if (fallbackCharId) {
            const byChar = resolveDefaultOwnerEntityForChars([fallbackCharId], "chat");
            if (byChar) return byChar;
        }
        return defaultAliasUid ? makeUserEntityId(defaultAliasUid) : null;
    };

    const nextPendingTxs = (hot.pendingTxs || []).map(tx => {
        if (tx.participantIds?.length && tx.fromEntityId && tx.toEntityId) return tx;
        const fromParsed = parseAccountId(tx.fromAccountId);
        const toParsed = parseAccountId(tx.toAccountId);
        const charHint = fromParsed.characterId || toParsed.characterId;
        const fromEntity = tx.fromEntityId || resolveAccountIdToEntity(tx.fromAccountId, charHint) || undefined;
        const toEntity = tx.toEntityId || resolveAccountIdToEntity(tx.toAccountId, charHint) || undefined;
        const nextParticipants = dedupeEntityIds([
            ...(tx.participantIds || []),
            fromEntity,
            toEntity,
        ]);
        if (nextParticipants.length === 0 && !fromEntity && !toEntity) return tx;
        txsUpdated += 1;
        return {
            ...tx,
            ...(fromEntity ? { fromEntityId: fromEntity } : {}),
            ...(toEntity ? { toEntityId: toEntity } : {}),
            ...(nextParticipants.length > 0 ? { participantIds: nextParticipants } : {}),
        };
    });

    const nextPaymentRequests = (hot.paymentRequests || []).map(req => {
        if (req.participantIds?.length && req.targetUserId) return req;
        const fromParsed = parseAccountId(req.requesterAccountId);
        const charHint = fromParsed.characterId || (parsedAcct.kind === "character" ? parsedAcct.characterId : undefined);
        const targetOwner = req.targetUserId
            || defaultOwnerForChar
            || (charHint ? resolveDefaultOwnerEntityForChars([charHint], "chat") : null)
            || (defaultAliasUid ? makeUserEntityId(defaultAliasUid) : null);
        const nextParticipants = dedupeEntityIds([
            ...(req.participantIds || []),
            resolveAccountIdToEntity(req.requesterAccountId, charHint),
            targetOwner,
        ]);
        if (nextParticipants.length === 0) return req;
        txsUpdated += 1;
        return {
            ...req,
            ...(targetOwner ? { targetUserId: targetOwner } : {}),
            participantIds: nextParticipants,
        };
    });

    const changed = ledgerUpdated > 0 || subCardsUpdated > 0 || txsUpdated > 0;
    if (!changed) {
        return { changed: false, next: hot, ledgerUpdated: 0, subCardsUpdated: 0, txsUpdated: 0 };
    }
    return {
        changed: true,
        next: {
            ...hot,
            ledger: nextLedger,
            subCards: nextSubCards,
            pendingTxs: nextPendingTxs,
            paymentRequests: nextPaymentRequests,
        },
        ledgerUpdated,
        subCardsUpdated,
        txsUpdated,
    };
}

function computeMigratedShopAccount(data: ShopAccountData): {
    changed: boolean;
    next: ShopAccountData;
    ordersUpdated: number;
    payRequestsUpdated: number;
} {
    const parsedAcct = parseAccountId(data.accountId);
    const defaultAliasUid = getDefaultBoundUserIdForAccountAlias();
    const acctOwnerEntity = parsedAcct.kind === "user"
        ? (parsedAcct.userId ? makeUserEntityId(parsedAcct.userId) : (defaultAliasUid ? makeUserEntityId(defaultAliasUid) : null))
        : null;
    const acctCharEntity = parsedAcct.kind === "character" && parsedAcct.characterId
        ? makeCharEntityId(parsedAcct.characterId)
        : null;

    let ordersUpdated = 0;
    let payRequestsUpdated = 0;

    const nextOrders = (data.orders || []).map(order => {
        const buyerParsed = parseAccountId(order.buyerAccountId || data.accountId);
        const inferredOwner = order.ownerUserId
            || (buyerParsed.kind === "user"
                ? (buyerParsed.userId
                    ? makeUserEntityId(buyerParsed.userId)
                    : (order.recipientCharacterId
                        ? resolveDefaultOwnerEntityForChars([order.recipientCharacterId], "chat")
                        : acctOwnerEntity))
                : (order.address?.recipientKind === "user"
                    ? (order.address.recipientId
                        ? makeUserEntityId(order.address.recipientId)
                        : (buyerParsed.characterId
                            ? resolveDefaultOwnerEntityForChars([buyerParsed.characterId], "chat")
                            : acctOwnerEntity))
                    : undefined));

        const inferredRecipientEntity = order.recipientEntityId
            || (order.recipientCharacterId
                ? makeCharEntityId(order.recipientCharacterId)
                : (order.address?.recipientKind === "character" && order.address.recipientId
                    ? makeCharEntityId(order.address.recipientId)
                    : (order.address?.recipientKind === "user"
                        ? (order.address.recipientId
                            ? makeUserEntityId(order.address.recipientId)
                            : inferredOwner)
                        : undefined)));

        const buyerEntity = buyerParsed.kind === "character" && buyerParsed.characterId
            ? makeCharEntityId(buyerParsed.characterId)
            : (buyerParsed.userId ? makeUserEntityId(buyerParsed.userId) : inferredOwner);

        const payerEntity = order.payment?.payerAccountId
            ? (() => {
                const pp = parseAccountId(order.payment.payerAccountId);
                if (pp.kind === "character" && pp.characterId) return makeCharEntityId(pp.characterId);
                if (pp.userId) return makeUserEntityId(pp.userId);
                return inferredOwner;
            })()
            : null;

        const nextParticipants = dedupeEntityIds([
            ...(order.participantIds || []),
            buyerEntity,
            payerEntity,
            inferredRecipientEntity,
            inferredOwner,
            acctCharEntity,
        ]);

        const ownerChanged = Boolean(inferredOwner && inferredOwner !== order.ownerUserId);
        const recipientChanged = Boolean(inferredRecipientEntity && inferredRecipientEntity !== order.recipientEntityId);
        const participantsChanged = nextParticipants.length > 0 && (
            !order.participantIds?.length
            || nextParticipants.length !== order.participantIds.length
            || nextParticipants.some(id => !order.participantIds?.includes(id))
        );
        if (!ownerChanged && !recipientChanged && !participantsChanged) return order;
        ordersUpdated += 1;
        return {
            ...order,
            ...(inferredOwner ? { ownerUserId: inferredOwner } : {}),
            ...(inferredRecipientEntity ? { recipientEntityId: inferredRecipientEntity } : {}),
            ...(nextParticipants.length > 0 ? { participantIds: nextParticipants } : {}),
        };
    });

    const nextPayRequests = (data.payForMeRequests || []).map(req => {
        if (req.targetUserId && req.participantIds?.length) return req;
        const targetUser = req.targetUserId
            || acctOwnerEntity
            || resolveDefaultOwnerEntityForChars([req.requesterCharacterId], "chat");
        const nextParticipants = dedupeEntityIds([
            ...(req.participantIds || []),
            makeCharEntityId(req.requesterCharacterId),
            targetUser,
        ]);
        if (!targetUser && nextParticipants.length === 0) return req;
        payRequestsUpdated += 1;
        return {
            ...req,
            ...(targetUser ? { targetUserId: targetUser } : {}),
            ...(nextParticipants.length > 0 ? { participantIds: nextParticipants } : {}),
        };
    });

    const changed = ordersUpdated > 0 || payRequestsUpdated > 0;
    if (!changed) {
        return { changed: false, next: data, ordersUpdated: 0, payRequestsUpdated: 0 };
    }
    return {
        changed: true,
        next: {
            ...data,
            orders: nextOrders,
            payForMeRequests: nextPayRequests,
        },
        ordersUpdated,
        payRequestsUpdated,
    };
}

// ── 5. 预检扫描（只读） ─────────────────────────────────────────────────────

export async function previewMultiUserMigration(): Promise<MigrationPreviewSummary> {
    const moneySnapshot = computeMoneyConservationSnapshot();
    const userNames = getUserNameMap();
    const defaultUid = getDefaultBoundUserIdForAccountAlias();
    const defaultUserName = defaultUid ? (userNames.get(defaultUid) || defaultUid) : "未设置";

    const sessions = loadChatSessions();
    let sessionsNeedMigration = 0;
    let messagesNeedMigration = 0;
    for (const session of sessions) {
        const plan = computeMigratedSession(session);
        if (plan.changed) sessionsNeedMigration += 1;
        if (plan.actorEntityId) {
            const msgs = loadChatMessages(session.id);
            for (const msg of msgs) {
                if (msg.role === "user" && !msg.senderEntityId) {
                    messagesNeedMigration += 1;
                }
            }
        }
    }

    const memCharIds = await getAllCharacterIdsWithMemories();
    let memoriesTotal = 0;
    let memoriesNeedMigration = 0;
    for (const cid of memCharIds) {
        const entries = await loadMemoryEntries(cid);
        memoriesTotal += entries.length;
        for (const entry of entries) {
            if (computeMigratedMemory(entry).changed) memoriesNeedMigration += 1;
        }
    }

    const acctIds = listAllAccountIds();
    let accountLedgerNeedMigration = 0;
    let accountSubCardsNeedMigration = 0;
    let accountTxsNeedMigration = 0;
    for (const id of acctIds) {
        const hot = loadAccountHot(id);
        if (!hot) continue;
        const plan = computeMigratedAccountHot(hot, userNames);
        accountLedgerNeedMigration += plan.ledgerUpdated;
        accountSubCardsNeedMigration += plan.subCardsUpdated;
        accountTxsNeedMigration += plan.txsUpdated;
    }

    const shopAcctIds = listAllShopStorageAccountIds();
    let shopOrdersTotal = 0;
    let shopOrdersNeedMigration = 0;
    let shopPayRequestsNeedMigration = 0;
    for (const id of shopAcctIds) {
        const data = loadShopAccountData(id);
        shopOrdersTotal += (data.orders || []).length;
        const plan = computeMigratedShopAccount(data);
        shopOrdersNeedMigration += plan.ordersUpdated;
        shopPayRequestsNeedMigration += plan.payRequestsUpdated;
    }

    const unresolvableItems = collectUnresolvableItems(moneySnapshot, sessions);

    return {
        scannedAt: new Date().toISOString(),
        defaultUserId: defaultUid,
        defaultUserName,
        sessionsTotal: sessions.length,
        sessionsNeedMigration,
        messagesNeedMigration,
        memoriesTotal,
        memoriesNeedMigration,
        accountsScanned: acctIds.length,
        accountLedgerNeedMigration,
        accountSubCardsNeedMigration,
        accountTxsNeedMigration,
        shopOrdersTotal,
        shopOrdersNeedMigration,
        shopPayRequestsNeedMigration,
        moneySnapshot,
        unresolvableItems,
    };
}

// ── 6. 迁移后全量审计（总额守恒 + 逐角色查手机抽查） ────────────────────────

export async function runPostMigrationAudit(): Promise<PostMigrationAuditResult> {
    const moneyCurrent = computeMoneyConservationSnapshot();
    const state = loadMigrationState();
    const backup = loadMigrationBackup();
    const moneyBefore = state.beforeMoney || backup?.beforeMoney || null;
    const moneyDelta = moneyBefore ? (moneyCurrent.grandTotal - moneyBefore.grandTotal) : 0;
    const moneyConserved = moneyDelta === 0;

    const characters = loadCharacters();
    const sessions = loadChatSessions();
    const activeActor = getActiveChatActor();
    const contextUserEntityId = activeActor.ownerUserEntityId;

    // 汇总全部商城账户中的去重订单（用于检验角色查手机是否混入无关订单）
    const allShopOrdersMap = new Map<string, ShopAccountData["orders"][number]>();
    for (const acctId of listAllShopStorageAccountIds()) {
        const data = loadShopAccountData(acctId);
        for (const order of data.orders || []) {
            if (!allShopOrdersMap.has(order.id)) {
                allShopOrdersMap.set(order.id, order);
            }
        }
    }
    const allShopOrders = Array.from(allShopOrdersMap.values());

    const charAudits: CharacterCheckPhoneAudit[] = [];
    let totalLeakedSessions = 0;
    let totalLeakedShopOrders = 0;

    for (const char of characters) {
        const observer = createCharacterObserver(char.id, contextUserEntityId);
        const charEntity = makeCharEntityId(char.id);

        // 1. 会话抽查
        let relatedSessions = 0;
        let visibleSessionsFull = 0;
        let visibleSessionsFuzzy = 0;
        let visibleSessionsHidden = 0;
        let leakedUnrelatedSessions = 0;

        for (const session of sessions) {
            const isRelated = session.isGroup
                ? (session.participantIds || []).includes(char.id)
                : (session.peerKind !== "user" && session.contactId === char.id);
            const dec = evaluateSessionVisibility(session, observer);
            if (isRelated) {
                relatedSessions += 1;
                if (!dec.visible || dec.level === "hidden") visibleSessionsHidden += 1;
                else if (dec.level === "fuzzy") visibleSessionsFuzzy += 1;
                else visibleSessionsFull += 1;
            } else if (dec.visible) {
                leakedUnrelatedSessions += 1;
            }
        }
        totalLeakedSessions += leakedUnrelatedSessions;

        // 2. 长期记忆抽查
        const memEntries = await loadMemoryEntries(char.id);
        let memoriesExplicitOwner = 0;
        let memoriesLegacyFallback = 0;
        for (const entry of memEntries) {
            if (entry.ownerUserId && entry.participantIds?.length) {
                memoriesExplicitOwner += 1;
            } else if (resolveMemoryEntryOwnership(entry).isLegacyUnknown) {
                memoriesLegacyFallback += 1;
            }
        }

        // 3. 商城订单抽查
        let relatedShopOrders = 0;
        let leakedUnrelatedShopOrders = 0;
        for (const order of allShopOrders) {
            const isRelated = order.buyerAccountId === getCharAccountId(char.id)
                || order.recipientCharacterId === char.id
                || order.recipientEntityId === charEntity
                || Boolean(order.participantIds?.includes(charEntity))
                || order.payment?.payerAccountId === getCharAccountId(char.id);
            const dec = evaluateRecordVisibility({
                participantIds: order.participantIds,
                ownerUserId: order.ownerUserId,
                fallbackCharacterId: order.recipientCharacterId || (parseAccountId(order.buyerAccountId).characterId ?? null),
            }, observer);
            if (isRelated) {
                relatedShopOrders += 1;
            } else if (dec.visible) {
                leakedUnrelatedShopOrders += 1;
            }
        }
        totalLeakedShopOrders += leakedUnrelatedShopOrders;

        // 4. 角色账户流水抽查
        const charHot = loadAccountHot(getCharAccountId(char.id));
        const ledger = charHot?.ledger || [];
        const ledgerWithParticipants = ledger.filter(item => Boolean(item.participantIds?.length)).length;

        charAudits.push({
            characterId: char.id,
            characterName: char.name || char.id,
            relatedSessions,
            visibleSessionsFull,
            visibleSessionsFuzzy,
            visibleSessionsHidden,
            leakedUnrelatedSessions,
            memoriesTotal: memEntries.length,
            memoriesExplicitOwner,
            memoriesLegacyFallback,
            relatedShopOrders,
            leakedUnrelatedShopOrders,
            ledgerTotal: ledger.length,
            ledgerWithParticipants,
        });
    }

    const unresolvableItems = collectUnresolvableItems(moneyCurrent, sessions);

    return {
        auditedAt: new Date().toISOString(),
        moneyCurrent,
        moneyBefore,
        moneyConserved,
        moneyDelta,
        totalCharactersAudited: charAudits.length,
        totalLeakedSessions,
        totalLeakedShopOrders,
        characters: charAudits,
        unresolvableItems,
    };
}

// ── 7. 备份 + 执行迁移 ──────────────────────────────────────────────────────

function broadcastMigrationRefreshEvents(): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent(ACCOUNT_UPDATED_EVENT, { detail: { accountId: USER_ACCOUNT_ID } }));
    window.dispatchEvent(new CustomEvent(ACTIVE_USER_UPDATED_EVENT, { detail: { source: "migration" } }));
    window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { source: "migration" } }));
}

export async function runMultiUserMigration(): Promise<MigrationRunResult> {
    const beforeMoney = computeMoneyConservationSnapshot();
    const userNames = getUserNameMap();

    const sessions = loadChatSessions();
    const nextSessions: ChatSession[] = [];
    let sessionsUpdated = 0;
    const messagePatches: MigrationBackupSnapshot["messagePatches"] = [];
    const pendingMessageUpdates: Array<{
        messageId: string;
        patch: Partial<ChatMessage>;
    }> = [];

    for (const session of sessions) {
        const plan = computeMigratedSession(session);
        if (plan.changed) {
            sessionsUpdated += 1;
            nextSessions.push(plan.next);
        } else {
            nextSessions.push(session);
        }

        if (plan.actorEntityId) {
            const actorParsed = parseEntityId(plan.actorEntityId);
            const fallbackSenderName = actorParsed.kind === "alt"
                ? (findChatAltAccount(actorParsed.rawId)?.name || undefined)
                : (actorParsed.kind === "user" ? userNames.get(actorParsed.rawId) : undefined);

            const msgs = loadChatMessages(session.id);
            for (const msg of msgs) {
                if (msg.role === "user" && !msg.senderEntityId) {
                    messagePatches.push({
                        messageId: msg.id,
                        sessionId: session.id,
                        prevSenderEntityId: msg.senderEntityId,
                        prevSenderName: msg.senderName,
                    });
                    pendingMessageUpdates.push({
                        messageId: msg.id,
                        patch: {
                            senderEntityId: plan.actorEntityId,
                            ...(msg.senderName ? {} : (fallbackSenderName ? { senderName: fallbackSenderName } : {})),
                        },
                    });
                }
            }
        }
    }

    // 长期记忆计划
    const memCharIds = await getAllCharacterIdsWithMemories();
    const memoriesSnapshot: MemoryEntry[] = [];
    const memoriesToSave: MemoryEntry[] = [];
    for (const cid of memCharIds) {
        const entries = await loadMemoryEntries(cid);
        for (const entry of entries) {
            const plan = computeMigratedMemory(entry);
            if (plan.changed) {
                memoriesSnapshot.push(deepClone(entry));
                memoriesToSave.push(plan.next);
            }
        }
    }

    // 账户热数据计划（绝不改余额，只补全参与方/持卡人字段）
    const acctIds = listAllAccountIds();
    const accountsSnapshot: AccountHotState[] = [];
    const accountsToSave: AccountHotState[] = [];
    let accountLedgerUpdated = 0;
    let accountSubCardsUpdated = 0;
    let accountTxsUpdated = 0;
    for (const id of acctIds) {
        const hot = loadAccountHot(id);
        if (!hot) continue;
        const plan = computeMigratedAccountHot(hot, userNames);
        if (plan.changed) {
            accountsSnapshot.push(deepClone(hot));
            accountsToSave.push(plan.next);
            accountLedgerUpdated += plan.ledgerUpdated;
            accountSubCardsUpdated += plan.subCardsUpdated;
            accountTxsUpdated += plan.txsUpdated;
        }
    }

    // 商城账户计划
    const shopAcctIds = listAllShopStorageAccountIds();
    const shopAccountsSnapshot: ShopAccountData[] = [];
    const shopAccountsToSave: ShopAccountData[] = [];
    let shopOrdersUpdated = 0;
    let shopPayRequestsUpdated = 0;
    for (const id of shopAcctIds) {
        const data = loadShopAccountData(id);
        const plan = computeMigratedShopAccount(data);
        if (plan.changed) {
            shopAccountsSnapshot.push(deepClone(data));
            shopAccountsToSave.push(plan.next);
            shopOrdersUpdated += plan.ordersUpdated;
            shopPayRequestsUpdated += plan.payRequestsUpdated;
        }
    }

    const stats: MigrationExecutionStats = {
        sessionsUpdated,
        messagesUpdated: pendingMessageUpdates.length,
        memoriesUpdated: memoriesToSave.length,
        accountLedgerUpdated,
        accountSubCardsUpdated,
        accountTxsUpdated,
        shopOrdersUpdated,
        shopPayRequestsUpdated,
    };

    const totalChanges = stats.sessionsUpdated
        + stats.messagesUpdated
        + stats.memoriesUpdated
        + stats.accountLedgerUpdated
        + stats.accountSubCardsUpdated
        + stats.accountTxsUpdated
        + stats.shopOrdersUpdated
        + stats.shopPayRequestsUpdated;

    // 1. 迁移前自动备份（若无任何变更则无需覆盖已有备份）
    const nowIso = new Date().toISOString();
    let backupCreatedAt = loadMigrationBackup()?.createdAt;
    if (totalChanges > 0) {
        try {
            const snapshot: MigrationBackupSnapshot = {
                version: 1,
                createdAt: nowIso,
                beforeMoney,
                sessionsSnapshot: sessionsUpdated > 0 ? deepClone(sessions) : null,
                messagePatches,
                memoriesSnapshot,
                accountsSnapshot,
                shopAccountsSnapshot,
                stats,
            };
            kvSet(MIGRATION_BACKUP_KEY, JSON.stringify(snapshot));
            backupCreatedAt = nowIso;
        } catch (err) {
            const audit = await runPostMigrationAudit();
            const message = err instanceof Error ? err.message : String(err);
            return {
                ok: false,
                error: `迁移前备份保存失败，已中止迁移（业务数据未改动）：${message}`,
                stats,
                beforeMoney,
                afterMoney: beforeMoney,
                moneyConserved: true,
                audit,
                reportText: formatMigrationAuditReport(audit, stats, `备份失败：${message}`),
            };
        }
    }

    // 2. 执行写入
    if (sessionsUpdated > 0) {
        saveChatSessions(nextSessions);
    }
    for (const item of pendingMessageUpdates) {
        updateChatMessage(item.messageId, item.patch);
    }
    for (const entry of memoriesToSave) {
        try {
            await saveMemoryEntry(entry);
        } catch {
            // 已删除来源的衍生记忆会被 memory-storage 主动拦截，跳过以不中断整批迁移
        }
    }
    for (const hot of accountsToSave) {
        saveAccountHot(hot, { immediate: true });
    }
    for (const shopData of shopAccountsToSave) {
        saveShopAccountData(shopData);
    }

    flushAccountStorage();
    const afterMoney = computeMoneyConservationSnapshot();
    const moneyConserved = afterMoney.grandTotal === beforeMoney.grandTotal;

    saveMigrationState({
        status: "migrated",
        lastMigratedAt: nowIso,
        backupCreatedAt,
        stats,
        beforeMoney,
        afterMoney,
    });

    broadcastMigrationRefreshEvents();
    const audit = await runPostMigrationAudit();
    const reportText = formatMigrationAuditReport(audit, stats);

    return {
        ok: true,
        stats,
        beforeMoney,
        afterMoney,
        moneyConserved,
        audit,
        reportText,
    };
}

// ── 8. 一键回滚 ─────────────────────────────────────────────────────────────

export async function rollbackMultiUserMigration(): Promise<MigrationRollbackResult> {
    const backup = loadMigrationBackup();
    const beforeRollbackMoney = computeMoneyConservationSnapshot();
    if (!backup) {
        return {
            ok: false,
            error: "未找到迁移前备份快照，无法回滚。",
            restoredSessions: 0,
            restoredMessages: 0,
            restoredMemories: 0,
            restoredAccounts: 0,
            restoredShopAccounts: 0,
            beforeRollbackMoney,
            afterRollbackMoney: beforeRollbackMoney,
            matchesOriginalBackupTotal: true,
        };
    }

    let restoredSessions = 0;
    if (backup.sessionsSnapshot) {
        saveChatSessions(backup.sessionsSnapshot);
        restoredSessions = backup.sessionsSnapshot.length;
    }

    let restoredMessages = 0;
    for (const patch of backup.messagePatches) {
        updateChatMessage(patch.messageId, {
            senderEntityId: patch.prevSenderEntityId,
            senderName: patch.prevSenderName,
        });
        restoredMessages += 1;
    }

    let restoredMemories = 0;
    for (const entry of backup.memoriesSnapshot) {
        try {
            await saveMemoryEntry(entry);
            restoredMemories += 1;
        } catch {
            // 忽略已删来源记忆，继续还原其余记录
        }
    }

    let restoredAccounts = 0;
    for (const hot of backup.accountsSnapshot) {
        saveAccountHot(hot, { immediate: true });
        restoredAccounts += 1;
    }

    let restoredShopAccounts = 0;
    for (const shopData of backup.shopAccountsSnapshot) {
        saveShopAccountData(shopData);
        restoredShopAccounts += 1;
    }

    flushAccountStorage();
    const afterRollbackMoney = computeMoneyConservationSnapshot();
    const nowIso = new Date().toISOString();

    saveMigrationState({
        status: "rolled_back",
        lastRolledBackAt: nowIso,
        backupCreatedAt: backup.createdAt,
        beforeMoney: backup.beforeMoney,
        afterMoney: afterRollbackMoney,
    });

    broadcastMigrationRefreshEvents();

    return {
        ok: true,
        restoredSessions,
        restoredMessages,
        restoredMemories,
        restoredAccounts,
        restoredShopAccounts,
        beforeRollbackMoney,
        afterRollbackMoney,
        matchesOriginalBackupTotal: afterRollbackMoney.grandTotal === backup.beforeMoney.grandTotal,
    };
}

export function clearMigrationBackup(): void {
    if (typeof window === "undefined") return;
    kvRemove(MIGRATION_BACKUP_KEY);
}

// ── 9. 生成可复制纯文本审计报告 ─────────────────────────────────────────────

export function formatMigrationAuditReport(
    audit: PostMigrationAuditResult,
    stats?: MigrationExecutionStats,
    note?: string,
): string {
    const lines: string[] = [];
    const ts = new Date(audit.auditedAt).toLocaleString("zh-CN");
    const state = loadMigrationState();

    lines.push(`=== 阶段 C · 旧数据迁移与审计报告 (${ts}) ===`);
    lines.push(`当前迁移状态：${state.status === "migrated" ? "已迁移" : state.status === "rolled_back" ? "已回滚" : "未迁移"}`);
    if (state.backupCreatedAt) {
        lines.push(`回滚快照时间：${new Date(state.backupCreatedAt).toLocaleString("zh-CN")}`);
    }
    if (note) {
        lines.push(`备注：${note}`);
    }

    if (stats) {
        lines.push("");
        lines.push("【1. 本次自动归属迁移汇总】");
        lines.push(`- 聊天会话补写参与方/归属：${stats.sessionsUpdated} 个`);
        lines.push(`- 历史用户消息补写 senderEntityId：${stats.messagesUpdated} 条`);
        lines.push(`- 长期/核心记忆补写归属：${stats.memoriesUpdated} 条`);
        lines.push(`- 账户流水补写参与方：${stats.accountLedgerUpdated} 条`);
        lines.push(`- 副卡持卡人规范化：${stats.accountSubCardsUpdated} 张`);
        lines.push(`- 在途交易/收款请求补写参与方：${stats.accountTxsUpdated} 笔`);
        lines.push(`- 商城订单补写归属/参与方：${stats.shopOrdersUpdated} 单`);
        lines.push(`- 商城代付请求补写参与方：${stats.shopPayRequestsUpdated} 笔`);
    }

    lines.push("");
    lines.push("【2. 全系统资金总额守恒校验】");
    lines.push(`- 当前全部账户现金合计：${formatCnyInt(audit.moneyCurrent.totalCash)}（共 ${audit.moneyCurrent.accountCount} 个账户）`);
    lines.push(`- 当前在途冻结总额：${formatCnyInt(audit.moneyCurrent.totalPendingFrozen)}`);
    lines.push(`- 当前系统资金总额（现金 + 在途）：${formatCnyInt(audit.moneyCurrent.grandTotal)}`);
    if (audit.moneyBefore) {
        lines.push(`- 迁移前系统资金总额：${formatCnyInt(audit.moneyBefore.grandTotal)}`);
        lines.push(`- 迁移前后差额：${formatCnyInt(audit.moneyDelta)} => ${audit.moneyConserved ? "✅ 严格守恒" : "❌ 发现差额，请核查或回滚"}`);
    } else {
        lines.push("- 迁移前基线：尚未执行迁移（执行迁移时会自动记录迁移前总额）");
    }
    for (const acct of audit.moneyCurrent.accounts) {
        lines.push(`  · ${acct.label}：现金 ${formatCnyInt(acct.cash)}${acct.pendingOutgoing > 0 ? `，在途冻结 ${formatCnyInt(acct.pendingOutgoing)}` : ""}`);
    }

    lines.push("");
    lines.push("【3. 无法自动拆分的待确认项目】");
    if (audit.unresolvableItems.length === 0) {
        lines.push("- 无待确认项，所有旧数据均有明确参与方归属。");
    } else {
        audit.unresolvableItems.forEach((item, idx) => {
            lines.push(`${idx + 1}. ${item.title}`);
            lines.push(`   说明：${item.detail}`);
            lines.push(`   建议：${item.recommendedAction}`);
        });
    }

    lines.push("");
    lines.push(`【4. 逐角色查手机隔离抽查（共 ${audit.totalCharactersAudited} 位角色）】`);
    lines.push(`- 汇总：无关会话泄露=${audit.totalLeakedSessions}（预期 0），无关商城订单泄露=${audit.totalLeakedShopOrders}（预期 0）`);
    for (const c of audit.characters) {
        const leakFlag = (c.leakedUnrelatedSessions > 0 || c.leakedUnrelatedShopOrders > 0) ? " ⚠️" : " ✓";
        lines.push(
            `- ${c.characterName}${leakFlag}：关联会话 ${c.relatedSessions}（完整 ${c.visibleSessionsFull}/模糊 ${c.visibleSessionsFuzzy}/隐藏 ${c.visibleSessionsHidden}，泄露 ${c.leakedUnrelatedSessions}）`
            + ` | 记忆 ${c.memoriesTotal}（显式 ${c.memoriesExplicitOwner}/旧兜底 ${c.memoriesLegacyFallback}）`
            + ` | 商城订单 ${c.relatedShopOrders}（泄露 ${c.leakedUnrelatedShopOrders}）`
            + ` | 流水 ${c.ledgerWithParticipants}/${c.ledgerTotal}`,
        );
    }

    return lines.join("\n");
}

// ── 9. 存量串户私聊检测、一键安全修正与手动指定改归属 ───────────────────────

export type MisattributedSessionCandidate = {
    sessionId: string;
    contactId: string;
    characterName: string;
    currentOwnerUserId: string;
    currentOwnerName: string;
    expectedOwnerUserId: string;
    expectedOwnerName: string;
    totalMessages: number;
    assistantMessages: number;
    wrongOwnerUserMessages: number;
    /** true=会话内不含错误用户的真实主动发言，可一键安全合并/修正回原用户 */
    canAutoFix: boolean;
    /** 若目标用户下已存在同角色主号会话，记录合并目标 ID */
    existingTargetSessionId: string | null;
    lastMessagePreview?: string;
    updatedAt: string;
};

export type MisattributedSessionFixResult = {
    fixedCount: number;
    mergedCount: number;
    reassignedCount: number;
    movedMessages: number;
    skippedCount: number;
    details: Array<{
        sessionId: string;
        characterName: string;
        mode: "merged" | "reassigned" | "unchanged" | "failed";
        movedMessages: number;
        error?: string;
    }>;
};

/**
 * 扫描主号角色单聊会话：找出当前归属用户与角色默认绑定用户不一致的疑似串户会话。
 * - 不含错误用户真实发言（wrongOwnerUserMessages === 0）标记 canAutoFix=true，可一键安全修正；
 * - 含用户发言的也会列出并标明数量，供用户核对后手动修正。
 */
export function scanMisattributedPrivateSessions(): MisattributedSessionCandidate[] {
    const sessions = loadChatSessions();
    const characters = loadCharacters();
    const charNameById = new Map(characters.map(c => [c.id, c.name || c.id]));
    const userNameById = new Map(loadUserIdentities().map(u => [u.id, u.name || u.id]));

    const mainPrivateSessions = sessions.filter(s => (
        !s.isGroup
        && !s.chatAccountId
        && s.peerKind !== "user"
        && !s.contactId.startsWith("user:")
    ));

    const results: MisattributedSessionCandidate[] = [];

    for (const session of mainPrivateSessions) {
        const defaultUid = resolveDefaultUserIdForCharacter(session.contactId, "chat");
        if (!defaultUid) continue;
        const expectedOwnerEntity = makeUserEntityId(defaultUid);
        const own = resolveSessionOwnership(session);
        const currentOwnerEntity = own.ownerUserIds[0] || "";
        if (!currentOwnerEntity || currentOwnerEntity === expectedOwnerEntity) continue;

        const msgs = loadChatMessages(session.id);
        let assistantMessages = 0;
        let wrongOwnerUserMessages = 0;
        for (const m of msgs) {
            if (m.role === "assistant") assistantMessages += 1;
            else if (m.role === "user") wrongOwnerUserMessages += 1;
        }

        const existingTarget = mainPrivateSessions.find(other => (
            other.id !== session.id
            && other.contactId === session.contactId
            && resolveSessionOwnership(other).ownerUserIds.includes(expectedOwnerEntity)
        ));

        const currentRawUid = extractRawUserId(currentOwnerEntity) || currentOwnerEntity;
        results.push({
            sessionId: session.id,
            contactId: session.contactId,
            characterName: charNameById.get(session.contactId) || session.contactId,
            currentOwnerUserId: currentOwnerEntity,
            currentOwnerName: userNameById.get(currentRawUid) || currentRawUid,
            expectedOwnerUserId: expectedOwnerEntity,
            expectedOwnerName: userNameById.get(defaultUid) || defaultUid,
            totalMessages: msgs.length,
            assistantMessages,
            wrongOwnerUserMessages,
            canAutoFix: wrongOwnerUserMessages === 0,
            existingTargetSessionId: existingTarget?.id || null,
            lastMessagePreview: session.lastMessagePreview,
            updatedAt: session.updatedAt,
        });
    }

    results.sort((a, b) => {
        if (a.canAutoFix !== b.canAutoFix) return a.canAutoFix ? -1 : 1;
        return (b.updatedAt || "").localeCompare(a.updatedAt || "");
    });
    return results;
}

/**
 * 批量修正串户会话：
 * - 不传 sessionIds 时，仅自动修正 canAutoFix=true（不含错误用户真实发言）的候选；
 * - 显式传 sessionIds 时，按指定列表修正（可用于单条确认修正）。
 */
export function fixMisattributedPrivateSessions(
    sessionIds?: string[],
    options?: { mergeIntoExisting?: boolean; updateUserMessagesOwner?: boolean },
): MisattributedSessionFixResult {
    const candidates = scanMisattributedPrivateSessions();
    const idSet = sessionIds ? new Set(sessionIds) : null;
    const targets = idSet
        ? candidates.filter(item => idSet.has(item.sessionId))
        : candidates.filter(item => item.canAutoFix);

    const details: MisattributedSessionFixResult["details"] = [];
    let fixedCount = 0;
    let mergedCount = 0;
    let reassignedCount = 0;
    let movedMessages = 0;
    let skippedCount = 0;

    for (const item of targets) {
        const res = reassignPrivateSessionOwnerInStorage(item.sessionId, item.expectedOwnerUserId, {
            mergeIntoExisting: options?.mergeIntoExisting ?? true,
            updateUserMessagesOwner: options?.updateUserMessagesOwner ?? true,
        });
        if (!res.ok) {
            skippedCount += 1;
            details.push({
                sessionId: item.sessionId,
                characterName: item.characterName,
                mode: "failed",
                movedMessages: 0,
                error: res.error,
            });
            continue;
        }
        if (res.mode === "unchanged") {
            skippedCount += 1;
        } else {
            fixedCount += 1;
            if (res.mode === "merged") mergedCount += 1;
            if (res.mode === "reassigned") reassignedCount += 1;
            movedMessages += res.movedMessages;
        }
        details.push({
            sessionId: item.sessionId,
            characterName: item.characterName,
            mode: res.mode,
            movedMessages: res.movedMessages,
        });
    }

    return {
        fixedCount,
        mergedCount,
        reassignedCount,
        movedMessages,
        skippedCount,
        details,
    };
}

/**
 * 手动将任意主号角色单聊会话的归属修改为指定用户（支持用户曾误点入发过消息的场景）。
 * 若目标用户下已存在同角色会话且 mergeIntoExisting !== false，则自动合并消息并按时间重排。
 */
export function reassignPrivateSessionOwner(
    sessionId: string,
    targetUserId: string,
    options?: { mergeIntoExisting?: boolean; updateUserMessagesOwner?: boolean },
): ReassignPrivateSessionOwnerResult {
    return reassignPrivateSessionOwnerInStorage(sessionId, targetUserId, options);
}
