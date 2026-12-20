import {
    WORLD_GRAPH_SETTINGS_UPDATED_EVENT,
    getCharacterWorldDisplayName,
    getCharacterWorldGroupId,
    hasAnyRelationInGraph,
    isContactsGraphRelationFilterEnabled,
    loadCharacterWorldGroups,
} from "./character-world-storage";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { loadBindingConfig, loadUserIdentities, resolveBinding, resolveUserIdentity } from "./settings-storage";
import type { UserIdentity } from "@/components/settings/user-identity";
import { findChatAltAccount, resolveChatAltAccountIdentity } from "./chat-alt-account-storage";
import { makeAltEntityId, makeUserEntityId } from "./entity-id";

const CHAT_SCOPE_KEY = "ai_phone_chat_scope_v1";
export const CHAT_SCOPE_UPDATED_EVENT = "chat-scope-updated";
/** 当前操作用户切换事件（由本模块作为全 App 唯一真相源统一派发）。 */
export const ACTIVE_USER_UPDATED_EVENT = "active-user-updated";

registerKvMigration(CHAT_SCOPE_KEY);

export type ChatScopeState = {
    /** 当前操作用户的主身份 ID；null 表示回退至全局默认/首个用户身份（兼容旧状态与筛选重置）。 */
    userIdentityId: string | null;
    worldId: string | null;
    /** null=主号；有值时聊天、好友与用户动态进入该小号的独立空间（马甲仍归属其 userIdentityId 主用户）。 */
    chatAccountId: string | null;
};

/** 当前操作者在聊天/全 App 中的完整身份上下文。 */
export type ActiveChatActor = {
    /** 所属主用户裸 ID（钱包、订单、金融、隐私统一归属该用户） */
    ownerUserId: string | null;
    /** 所属主用户实体 ID："user:<ownerUserId>" */
    ownerUserEntityId: string | null;
    /** 当前聊天/群聊发言参与方实体 ID：主号为 "user:<ownerUserId>"，小号为 "alt:<chatAccountId>" */
    actorEntityId: string | null;
    /** 若当前使用小号马甲，则为小号 ID；主号为 null */
    chatAccountId: string | null;
    /** 当前生效的展示身份资料（小号时为小号人设，主号时为主用户身份） */
    identity: UserIdentity | null;
    /** 所属主用户的完整身份资料 */
    ownerIdentity: UserIdentity | null;
};

export const DEFAULT_CHAT_SCOPE: ChatScopeState = {
    userIdentityId: null,
    worldId: null,
    chatAccountId: null,
};

let _scopeCache: ChatScopeState | null = null;
let _scopeRevision = 0;
let _scopeListenersBound = false;

function ensureScopeCacheListeners(): void {
    if (_scopeListenersBound || typeof window === "undefined") return;
    _scopeListenersBound = true;
    const invalidate = () => {
        _scopeCache = null;
        _scopeRevision += 1;
    };
    window.addEventListener("user-identities-updated", invalidate);
    window.addEventListener("character-worlds-updated", invalidate);
    window.addEventListener("chat-alt-accounts-updated", invalidate);
    window.addEventListener(WORLD_GRAPH_SETTINGS_UPDATED_EVENT, () => {
        invalidate();
        window.dispatchEvent(new CustomEvent(CHAT_SCOPE_UPDATED_EVENT, { detail: loadChatScope() }));
    });
}

/** 供缓存层检测当前操作用户/作用域是否变更。 */
export function getChatScopeRevision(): number {
    return _scopeRevision;
}

function normalizeScope(value: Partial<ChatScopeState> | null | undefined): ChatScopeState {
    const identities = loadUserIdentities();
    const worlds = loadCharacterWorldGroups();
    const selectedAccount = typeof value?.chatAccountId === "string"
        ? findChatAltAccount(value.chatAccountId)
        : null;
    const activeAccount = selectedAccount?.deletedAt ? null : selectedAccount;
    const userIdentityId = activeAccount?.userIdentityId || (typeof value?.userIdentityId === "string"
        && identities.some(identity => identity.id === value.userIdentityId)
        ? value.userIdentityId
        : null);
    const worldId = typeof value?.worldId === "string"
        && worlds.some(world => world.id === value.worldId)
        ? value.worldId
        : null;
    return { userIdentityId, worldId, chatAccountId: activeAccount?.id || null };
}

export function loadChatScope(): ChatScopeState {
    if (typeof window === "undefined") return DEFAULT_CHAT_SCOPE;
    ensureScopeCacheListeners();
    if (_scopeCache) return _scopeCache;
    try {
        const raw = kvGet(CHAT_SCOPE_KEY);
        _scopeCache = normalizeScope(raw ? JSON.parse(raw) as Partial<ChatScopeState> : null);
        return _scopeCache;
    } catch {
        _scopeCache = DEFAULT_CHAT_SCOPE;
        return DEFAULT_CHAT_SCOPE;
    }
}

export function saveChatScope(scope: ChatScopeState): ChatScopeState {
    const normalized = normalizeScope(scope);
    _scopeCache = normalized;
    _scopeRevision += 1;
    if (typeof window !== "undefined") {
        kvSet(CHAT_SCOPE_KEY, JSON.stringify(normalized));
        window.dispatchEvent(new CustomEvent(CHAT_SCOPE_UPDATED_EVENT, { detail: normalized }));
        window.dispatchEvent(new CustomEvent(ACTIVE_USER_UPDATED_EVENT, {
            detail: {
                scope: normalized,
                activeUserId: getActiveUserId(normalized),
                activeUserEntityId: getActiveUserEntityId(normalized),
            },
        }));
    }
    return normalized;
}

export function clearChatScope(): ChatScopeState {
    return saveChatScope(DEFAULT_CHAT_SCOPE);
}

/**
 * 全 App 唯一「当前操作用户」主身份解析：
 * - 若当前处于聊天小号，返回该小号所属的主用户身份；
 * - 若已在作用域中选中用户身份，返回该身份；
 * - 否则回退到全局默认绑定的身份 / 首个用户身份。
 * 注意：不再受对方角色或具体 APP 覆盖影响，“我是谁”只由当前操作用户决定。
 */
export function getActiveUserIdentity(scope = loadChatScope()): UserIdentity | null {
    const identities = loadUserIdentities();
    if (identities.length === 0) return null;

    if (scope.chatAccountId) {
        const alt = findChatAltAccount(scope.chatAccountId);
        if (alt && !alt.deletedAt) {
            const owner = identities.find(identity => identity.id === alt.userIdentityId);
            if (owner) return owner;
        }
    }
    if (scope.userIdentityId) {
        const selected = identities.find(identity => identity.id === scope.userIdentityId);
        if (selected) return selected;
    }
    const globalDefaultId = loadBindingConfig().globalDefaults.userIdentityId;
    if (globalDefaultId) {
        const found = identities.find(identity => identity.id === globalDefaultId);
        if (found) return found;
    }
    return identities[0];
}

/** 返回当前操作用户的主身份裸 ID（如 "identity-1"）。 */
export function getActiveUserId(scope = loadChatScope()): string | null {
    return getActiveUserIdentity(scope)?.id ?? null;
}

/** 返回当前操作用户的规范实体 ID（如 "user:identity-1"）。 */
export function getActiveUserEntityId(scope = loadChatScope()): string | null {
    const id = getActiveUserId(scope);
    return id ? makeUserEntityId(id) : null;
}

/**
 * 切换全局当前操作用户。
 * - 若传入主用户 ID 与当前小号所属用户不一致，会自动切回主号，避免跨用户挂着别的小号。
 */
export function setActiveUserIdentity(
    userIdentityId: string | null,
    options?: { chatAccountId?: string | null; worldId?: string | null },
): ChatScopeState {
    const current = loadChatScope();
    let nextChatAccountId = options?.chatAccountId !== undefined ? options.chatAccountId : current.chatAccountId;
    if (nextChatAccountId) {
        const alt = findChatAltAccount(nextChatAccountId);
        if (!alt || alt.deletedAt || (userIdentityId && alt.userIdentityId !== userIdentityId)) {
            nextChatAccountId = null;
        }
    }
    return saveChatScope({
        userIdentityId,
        chatAccountId: nextChatAccountId,
        worldId: options?.worldId !== undefined ? options.worldId : current.worldId,
    });
}

/**
 * 获取当前操作者在聊天/群聊中的完整行动者信息：
 * - 主号：actorEntityId = "user:<ownerUserId>"，ownerUserEntityId = "user:<ownerUserId>"；
 * - 小号：actorEntityId = "alt:<chatAccountId>"，ownerUserEntityId = "user:<ownerUserId>"。
 */
export function getActiveChatActor(scope = loadChatScope()): ActiveChatActor {
    const ownerIdentity = getActiveUserIdentity(scope);
    const ownerUserId = ownerIdentity?.id ?? null;
    const ownerUserEntityId = ownerUserId ? makeUserEntityId(ownerUserId) : null;
    const alt = scope.chatAccountId ? findChatAltAccount(scope.chatAccountId) : null;
    if (alt && !alt.deletedAt) {
        const altIdentity = resolveChatAltAccountIdentity(alt.id);
        return {
            ownerUserId,
            ownerUserEntityId,
            actorEntityId: makeAltEntityId(alt.id),
            chatAccountId: alt.id,
            identity: altIdentity || ownerIdentity,
            ownerIdentity,
        };
    }
    return {
        ownerUserId,
        ownerUserEntityId,
        actorEntityId: ownerUserEntityId,
        chatAccountId: null,
        identity: ownerIdentity,
        ownerIdentity,
    };
}

/**
 * 降级后的级联绑定入口：
 * 仅用于「新建会话时默认的“我”」以及「阶段 A/B 缺少参与方字段的旧数据默认归属」，
 * 不再作为全 App 当前操作用户的决定源。
 */
export function resolveDefaultUserIdForCharacter(characterId?: string, appId = "chat"): string | null {
    return resolveBoundUserIdentityId(characterId, appId);
}

export function resolveChatScopeUserIdentity(characterId?: string, appId = "chat"): UserIdentity | null {
    const scope = loadChatScope();
    const altIdentity = resolveChatAltAccountIdentity(scope.chatAccountId);
    if (altIdentity) return altIdentity;
    const selectedId = scope.userIdentityId;
    if (selectedId) {
        return loadUserIdentities().find(identity => identity.id === selectedId) || null;
    }
    return resolveUserIdentity(characterId, appId);
}

export function resolveChatAccountUserIdentity(accountId: string | null | undefined, characterId?: string, appId = "chat"): UserIdentity | null {
    return resolveChatAltAccountIdentity(accountId) || resolveUserIdentity(characterId, appId);
}

export function sessionMatchesChatScope(session: { chatAccountId?: string }, scope = loadChatScope()): boolean {
    return (session.chatAccountId || null) === scope.chatAccountId;
}

/**
 * 严格解析角色显式绑定的用户身份裸 ID（铁律 B：角色后台/自主行为专用）：
 * 仅检查该角色自身的配置（角色 APP 覆盖 → 角色 chat 覆盖 → 角色默认绑定），
 * 绝不回退 APP 默认、全局默认用户、首个身份或当前全局操作用户；未显式绑定则返回 null。
 */
export function resolveStrictCharacterBoundUserId(characterId?: string, appId = "chat"): string | null {
    if (!characterId) return null;
    const identities = loadUserIdentities();
    if (identities.length === 0) return null;
    const validIds = new Set(identities.map(identity => identity.id));
    const charBinding = loadBindingConfig().characterBindings.find(b => b.characterId === characterId);
    if (!charBinding) return null;
    const candidates = [
        appId ? charBinding.appOverrides?.[appId]?.userIdentityId : undefined,
        appId !== "chat" ? charBinding.appOverrides?.chat?.userIdentityId : undefined,
        charBinding.defaults?.userIdentityId,
    ];
    for (const candidate of candidates) {
        if (candidate && validIds.has(candidate)) return candidate;
    }
    return null;
}

/** 严格解析角色显式绑定的完整用户身份资料（未显式绑定则返回 null，绝不串户）。 */
export function resolveStrictCharacterBoundUserIdentity(characterId?: string, appId = "chat"): UserIdentity | null {
    const boundId = resolveStrictCharacterBoundUserId(characterId, appId);
    if (!boundId) return null;
    return loadUserIdentities().find(identity => identity.id === boundId) ?? null;
}

export function resolveBoundUserIdentityId(characterId?: string, appId = "chat"): string | null {
    const identities = loadUserIdentities();
    if (identities.length === 0) return null;
    const resolved = resolveBinding(loadBindingConfig(), characterId, appId);
    return resolved.userIdentityId && identities.some(identity => identity.id === resolved.userIdentityId)
        ? resolved.userIdentityId
        : identities[0].id;
}

export function characterMatchesChatScope(characterId: string, scope = loadChatScope()): boolean {
    if (!characterId) return false;
    if (isContactsGraphRelationFilterEnabled() && !hasAnyRelationInGraph(characterId)) {
        return false;
    }
    if (!scope.chatAccountId && scope.userIdentityId && resolveBoundUserIdentityId(characterId, "chat") !== scope.userIdentityId) {
        return false;
    }
    if (scope.worldId && getCharacterWorldGroupId(characterId) !== scope.worldId) {
        return false;
    }
    return true;
}

export function groupMatchesChatScope(participantIds: string[] | undefined, scope = loadChatScope()): boolean {
    const ids = (participantIds || []).filter(Boolean);
    if (!scope.chatAccountId && scope.userIdentityId && resolveBoundUserIdentityId(undefined, "group_chat") !== scope.userIdentityId) {
        return false;
    }
    if (scope.worldId) {
        if (ids.length === 0) return false;
        return ids.every(characterId => getCharacterWorldGroupId(characterId) === scope.worldId);
    }
    return true;
}

export function getChatScopeLabel(scope = loadChatScope()): string {
    const accountName = scope.chatAccountId ? findChatAltAccount(scope.chatAccountId)?.nickname : "主号";
    const identityName = scope.userIdentityId
        ? loadUserIdentities().find(identity => identity.id === scope.userIdentityId)?.name
        : "全部身份";
    const matchedWorld = scope.worldId
        ? loadCharacterWorldGroups().find(world => world.id === scope.worldId)
        : null;
    const worldName = scope.worldId
        ? (matchedWorld ? getCharacterWorldDisplayName(matchedWorld) : "城市")
        : "全部城市/世界";
    return `${accountName || "小号"} · ${identityName || "身份"} · ${worldName || "世界观"}`;
}
