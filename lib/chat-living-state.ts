// lib/chat-living-state.ts
// 聊天气泡「活人感 / 真实关系博弈」状态存储与协议定义。
// 严格按 ownerScopeId + characterId 隔离（支持多用户与独立小号），
// 持久化走项目统一 kv-db，零改动现有 IndexedDB 表结构。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { getActiveChatActor } from "./chat-scope-storage";
import { loadUserIdentities } from "./settings-storage";
import { extractRawUserId, makeAltEntityId, makeUserEntityId } from "./entity-id";
import type { PresetConfig } from "./settings-types";
import { CHAT_LIVING_INTERACTION_CONTENT, CHAT_LIVING_INTERACTION_ENTRY_ID } from "./chat-living-prompt";

export { CHAT_LIVING_INTERACTION_CONTENT, CHAT_LIVING_INTERACTION_ENTRY_ID };
export const CHAT_LIVING_STATE_KEY = "ai_phone_chat_living_state_v1";
export const CHAT_LIVING_STATE_UPDATED_EVENT = "chat-living-state-updated";

registerKvMigration(CHAT_LIVING_STATE_KEY);

export type LivingRelationKey = `${string}::${string}`;

export interface ChatLivingRelationState {
    ownerScopeId: string;
    characterId: string;
    /** 心里的那根刺：角色第一人称 1~2 句人话备忘；空表示已翻篇/无心结 */
    emotionalResidue?: string;
    emotionalResidueUpdatedAt?: string;

    /** 角色对当前用户屏蔽朋友圈 */
    momentsBlocked?: boolean;
    momentsBlockedAt?: string;

    /** 角色反向拉黑当前用户（与 session.isBlacklisted 用户拉黑角色完全分离） */
    blockedByCharacter?: boolean;
    blockedByCharacterAt?: string;
    blockedByCharacterReason?: string;

    /** 跨 APP 哄人重评节流与去重元数据 */
    lastReevalAt?: string;
    lastReevalSource?: "mail" | "shop_gift" | "intercession";
    processedReevalEventIds?: string[];
}

type LivingStateStore = Record<LivingRelationKey, ChatLivingRelationState>;

const RESIDUE_MAX_LENGTH = 180;
const MAX_PROCESSED_REEVAL_EVENTS = 20;

const RESIDUE_CLEAR_TOKENS = new Set([
    "clear",
    "none",
    "null",
    "empty",
    "无",
    "清空",
    "已翻篇",
    "翻篇",
    "消气了",
]);

let _memoryStore: LivingStateStore | null = null;
let _cachedRaw: string | null | undefined = undefined;

function readStore(): LivingStateStore {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(CHAT_LIVING_STATE_KEY);
        if (_memoryStore && _cachedRaw === raw) return _memoryStore;
        _cachedRaw = raw;
        if (!raw) {
            _memoryStore = {};
            return _memoryStore;
        }
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            _memoryStore = parsed as LivingStateStore;
            return _memoryStore;
        }
    } catch {
        // Ignore corrupted payload and start clean.
    }
    _memoryStore = {};
    return _memoryStore;
}

function persistStore(store: LivingStateStore, changedKey?: LivingRelationKey, detail?: Partial<ChatLivingRelationState>): void {
    _memoryStore = store;
    if (typeof window === "undefined") return;
    try {
        const serialized = JSON.stringify(store);
        _cachedRaw = serialized;
        kvSet(CHAT_LIVING_STATE_KEY, serialized);
    } catch {
        // Ignore storage write errors.
    }
    try {
        window.dispatchEvent(new CustomEvent(CHAT_LIVING_STATE_UPDATED_EVENT, {
            detail: {
                key: changedKey,
                ownerScopeId: detail?.ownerScopeId,
                characterId: detail?.characterId,
            },
        }));
    } catch {
        // Ignore event dispatch errors.
    }
}

/**
 * 解析当前互动所属的用户隔离作用域 ID。
 * - 小号会话（存在 chatAccountId）：独立使用 "alt:<chatAccountId>"，绝不与主号串态；
 * - 主号会话：使用冻结传入的 ownerUserEntityId（规范格式 "user:<id>"）；
 * - 兜底仅在未提供冻结上下文的纯 UI 读取处使用当前活跃账号。
 */
export function resolveLivingRelationScopeId(params?: {
    chatAccountId?: string | null;
    ownerUserEntityId?: string | null;
    ownerUserId?: string | null;
}): string {
    const altId = params?.chatAccountId?.trim();
    if (altId) {
        return altId.startsWith("alt:") ? altId : makeAltEntityId(altId);
    }
    const entityOrRaw = params?.ownerUserEntityId?.trim() || params?.ownerUserId?.trim();
    if (entityOrRaw) {
        if (entityOrRaw.startsWith("alt:") || entityOrRaw.startsWith("user:")) {
            return entityOrRaw;
        }
        const raw = extractRawUserId(entityOrRaw) || entityOrRaw;
        return makeUserEntityId(raw);
    }
    const active = getActiveChatActor();
    if (active.chatAccountId) return makeAltEntityId(active.chatAccountId);
    if (active.ownerUserEntityId) return active.ownerUserEntityId;
    if (active.ownerUserId) return makeUserEntityId(active.ownerUserId);
    const firstIdentity = loadUserIdentities()[0];
    if (firstIdentity?.id) return makeUserEntityId(firstIdentity.id);
    return "user:default";
}

/** 清理已删除用户身份名下的全部活人感关系状态键（user:<identityId>::*）。 */
export function cleanupLivingRelationStatesForUser(identityId: string): number {
    const clean = identityId.trim();
    if (!clean) return 0;
    const prefix = `${makeUserEntityId(clean)}::`;
    const store = { ...readStore() };
    let removed = 0;
    for (const key of Object.keys(store)) {
        if (key.startsWith(prefix)) {
            delete store[key as LivingRelationKey];
            removed += 1;
        }
    }
    if (removed > 0) {
        persistStore(store);
    }
    return removed;
}

export function makeLivingRelationKey(ownerScopeId: string, characterId: string): LivingRelationKey {
    return `${ownerScopeId}::${characterId}`;
}

export function getChatLivingRelationState(
    ownerScopeId: string,
    characterId: string,
): ChatLivingRelationState {
    const key = makeLivingRelationKey(ownerScopeId, characterId);
    const existing = readStore()[key];
    if (existing) {
        return {
            ...existing,
            ownerScopeId,
            characterId,
        };
    }
    return {
        ownerScopeId,
        characterId,
    };
}

export function listLivingRelationStatesForScope(ownerScopeId: string): ChatLivingRelationState[] {
    const store = readStore();
    const prefix = `${ownerScopeId}::`;
    return Object.entries(store)
        .filter(([k]) => k.startsWith(prefix))
        .map(([, v]) => ({ ...v }));
}

export function listBlockedByCharacterStatesForOwner(ownerScopeId: string): ChatLivingRelationState[] {
    return listLivingRelationStatesForScope(ownerScopeId).filter(item => item.blockedByCharacter === true);
}

export function hasActiveLivingRelationState(state: ChatLivingRelationState | null | undefined): boolean {
    if (!state) return false;
    return Boolean(
        state.emotionalResidue?.trim()
        || state.momentsBlocked
        || state.blockedByCharacter,
    );
}

function isEmptyRecord(state: ChatLivingRelationState): boolean {
    return !state.emotionalResidue?.trim()
        && !state.momentsBlocked
        && !state.blockedByCharacter
        && !state.lastReevalAt
        && (!state.processedReevalEventIds || state.processedReevalEventIds.length === 0);
}

export function updateChatLivingRelationState(
    ownerScopeId: string,
    characterId: string,
    patch: Partial<Omit<ChatLivingRelationState, "ownerScopeId" | "characterId">>,
): ChatLivingRelationState {
    const store = { ...readStore() };
    const key = makeLivingRelationKey(ownerScopeId, characterId);
    const prev = store[key] ?? { ownerScopeId, characterId };
    const next: ChatLivingRelationState = {
        ...prev,
        ...patch,
        ownerScopeId,
        characterId,
    };
    if (isEmptyRecord(next)) {
        delete store[key];
    } else {
        store[key] = next;
    }
    persistStore(store, key, next);
    return next;
}

export function normalizeEmotionalResidueInput(raw: string | null | undefined): string {
    if (!raw) return "";
    const trimmed = raw.replace(/\s+/g, " ").trim();
    if (!trimmed) return "";
    if (RESIDUE_CLEAR_TOKENS.has(trimmed.toLowerCase()) || RESIDUE_CLEAR_TOKENS.has(trimmed)) {
        return "";
    }
    return trimmed.slice(0, RESIDUE_MAX_LENGTH);
}

export function setEmotionalResidue(
    ownerScopeId: string,
    characterId: string,
    residue: string | null | undefined,
): ChatLivingRelationState {
    const normalized = normalizeEmotionalResidueInput(residue);
    return updateChatLivingRelationState(ownerScopeId, characterId, {
        emotionalResidue: normalized || undefined,
        emotionalResidueUpdatedAt: normalized ? new Date().toISOString() : undefined,
    });
}

export function setMomentsBlockedByCharacter(
    ownerScopeId: string,
    characterId: string,
    blocked: boolean,
): ChatLivingRelationState {
    return updateChatLivingRelationState(ownerScopeId, characterId, {
        momentsBlocked: blocked || undefined,
        momentsBlockedAt: blocked ? new Date().toISOString() : undefined,
    });
}

export function setBlockedByCharacter(
    ownerScopeId: string,
    characterId: string,
    blocked: boolean,
    reason?: string,
): ChatLivingRelationState {
    const cleanReason = reason?.trim().slice(0, 180) || undefined;
    return updateChatLivingRelationState(ownerScopeId, characterId, {
        blockedByCharacter: blocked || undefined,
        blockedByCharacterAt: blocked ? new Date().toISOString() : undefined,
        blockedByCharacterReason: blocked ? cleanReason : undefined,
    });
}

export function recordReevalEventHandled(
    ownerScopeId: string,
    characterId: string,
    eventId: string,
    source: "mail" | "shop_gift" | "intercession",
): ChatLivingRelationState {
    const current = getChatLivingRelationState(ownerScopeId, characterId);
    const existing = current.processedReevalEventIds ?? [];
    const nextIds = [...existing.filter(id => id !== eventId), eventId].slice(-MAX_PROCESSED_REEVAL_EVENTS);
    return updateChatLivingRelationState(ownerScopeId, characterId, {
        lastReevalAt: new Date().toISOString(),
        lastReevalSource: source,
        processedReevalEventIds: nextIds,
    });
}

export function resetChatLivingRelationState(
    ownerScopeId: string,
    characterId: string,
): ChatLivingRelationState {
    const store = { ...readStore() };
    const key = makeLivingRelationKey(ownerScopeId, characterId);
    delete store[key];
    const empty: ChatLivingRelationState = { ownerScopeId, characterId };
    persistStore(store, key, empty);
    return empty;
}

/**
 * 构建 `{{chatEmotionalResidue}}` 宏展开文本。
 * 无心结且无屏蔽/拉黑状态时返回空字符串，做到零提示词污染。
 */
export function buildChatEmotionalResidueMacroText(
    ownerScopeId: string,
    characterId: string,
    userName?: string,
): string {
    const state = getChatLivingRelationState(ownerScopeId, characterId);
    const lines: string[] = [];
    const targetName = userName?.trim() || "对方";

    if (state.emotionalResidue?.trim()) {
        lines.push(`你心里眼下还惦记着的一点事（按你自己的节奏消化、发作或翻篇，没有固定规矩）：${state.emotionalResidue.trim()}`);
    }
    const statusNotes: string[] = [];
    if (state.momentsBlocked) {
        statusNotes.push(`你目前对${targetName}屏蔽了朋友圈`);
    }
    if (state.blockedByCharacter) {
        statusNotes.push(`你目前在私聊中把${targetName}拉黑了`);
    }
    if (statusNotes.length > 0) {
        lines.push(`你当前的手机状态备忘：${statusNotes.join("；")}。`);
    }
    return lines.join("\n");
}

function getPresetLivingEntryState(preset: PresetConfig | null | undefined): "missing" | "enabled" | "disabled" {
    if (!preset) return "missing";
    const prompt = (preset.prompts || []).find(item => item.identifier === CHAT_LIVING_INTERACTION_ENTRY_ID);
    if (!prompt) return "missing";
    const orderEntry = (preset.prompt_order || []).find(item => item.identifier === CHAT_LIVING_INTERACTION_ENTRY_ID);
    const enabled = orderEntry ? orderEntry.enabled !== false : prompt.enabled !== false;
    return enabled ? "enabled" : "disabled";
}

function presetHasCustomLivingDirective(preset: PresetConfig | null | undefined): boolean {
    if (!preset) return false;
    return (preset.prompts || []).some(item => {
        if (item.identifier === CHAT_LIVING_INTERACTION_ENTRY_ID) return false;
        const content = item.content || "";
        return content.includes("{{chatEmotionalResidue}}") || content.includes("<chat_live_state>");
    });
}

/**
 * 当前预设 + 全局设置下，活人感功能是否生效。
 * 若全局关闭，或用户在内置预设里主动把 `chat_living_interaction` 关掉，则尊重用户选择。
 */
export function isLivingInteractionActiveForPreset(
    preset: PresetConfig | null | undefined,
    livingInteractionEnabled?: boolean,
): boolean {
    if (livingInteractionEnabled === false) return false;
    if (getPresetLivingEntryState(preset) === "disabled") return false;
    return true;
}

/**
 * 切换到不含 `chat_living_interaction` 条目的自定义预设时，是否需要引擎自动兜底注入。
 * 若内置预设存在且被用户显式关闭，则绝不强行兜底。
 */
export function shouldInjectFallbackLivingInteraction(
    preset: PresetConfig | null | undefined,
    livingInteractionEnabled?: boolean,
): boolean {
    if (livingInteractionEnabled === false) return false;
    const state = getPresetLivingEntryState(preset);
    if (state === "enabled" || state === "disabled") return false;
    if (presetHasCustomLivingDirective(preset)) return false;
    return true;
}

export function invalidateChatLivingStateCache(): void {
    _memoryStore = null;
    _cachedRaw = undefined;
}
