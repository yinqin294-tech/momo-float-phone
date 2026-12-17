// lib/privacy-settings.ts
// 多用户隐私设置：全局默认 + 按用户默认 + 按「用户对某角色」单独覆盖。
//
// 默认策略：
// - 角色视角（查手机）看与其他用户的往来：默认 "fuzzy"（只显示“与某人有往来”的模糊提示）；
// - 角色提示词跨用户记忆：聊天细节默认不带入（false），长期记忆默认不带入（false），
//   仅带入允许的粗粒度关系事实（true）。
// - 聊天小号的隐私策略归属其所属主用户（通过 resolveOwnerUserEntityId 归一）。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { extractRawCharId, extractRawUserId, makeCharEntityId, makeUserEntityId } from "./entity-id";

const PRIVACY_SETTINGS_KEY = "ai_phone_user_privacy_v1";
export const PRIVACY_SETTINGS_UPDATED_EVENT = "user-privacy-settings-updated";

registerKvMigration(PRIVACY_SETTINGS_KEY);

/** 查手机/角色视角下看到「某用户与其他人往来」时的三档隐私级别。 */
export type PrivacyVisibilityLevel = "hidden" | "fuzzy" | "full";

export type PrivacyPolicy = {
    /** 角色视角（查手机）查看与该用户相关记录的显示档位：hidden=隐藏 / fuzzy=模糊提示 / full=完整显示 */
    checkPhoneVisibility: PrivacyVisibilityLevel;
    /** 角色提示词中，是否允许将与该用户的对话细节带入与其他用户的对话 */
    shareChatDetails: boolean;
    /** 角色提示词中，是否允许将与该用户的长期记忆带入与其他用户的对话 */
    shareLongTermMemory: boolean;
    /** 角色提示词中，是否允许带入粗粒度关系事实（如“认识某人、是朋友”） */
    shareCoarseRelationFacts: boolean;
};

export type PrivacyPolicyOverride = Partial<PrivacyPolicy>;

export type PrivacySettingsStore = {
    version: 1;
    /** 全局默认隐私策略 */
    globalDefault: PrivacyPolicy;
    /** 按主用户实体 ID ("user:<id>") 覆盖默认策略 */
    byUser: Record<string, PrivacyPolicyOverride>;
    /** 按主用户 × 角色单独覆盖：byUserCharacter["user:<uid>"]["char:<cid>"] */
    byUserCharacter: Record<string, Record<string, PrivacyPolicyOverride>>;
    updatedAt: string;
};

export const DEFAULT_PRIVACY_POLICY: PrivacyPolicy = {
    checkPhoneVisibility: "fuzzy",
    shareChatDetails: false,
    shareLongTermMemory: false,
    shareCoarseRelationFacts: true,
};

let _cachedStore: PrivacySettingsStore | null = null;
let _privacyRevision = 0;

/** 返回单调递增版本号，供数据访问层做会话级缓存失效判定。 */
export function getPrivacySettingsRevision(): number {
    return _privacyRevision;
}

function isVisibilityLevel(value: unknown): value is PrivacyVisibilityLevel {
    return value === "hidden" || value === "fuzzy" || value === "full";
}

function normalizeOverride(raw: unknown): PrivacyPolicyOverride {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const obj = raw as Record<string, unknown>;
    const out: PrivacyPolicyOverride = {};
    if (isVisibilityLevel(obj.checkPhoneVisibility)) out.checkPhoneVisibility = obj.checkPhoneVisibility;
    if (typeof obj.shareChatDetails === "boolean") out.shareChatDetails = obj.shareChatDetails;
    if (typeof obj.shareLongTermMemory === "boolean") out.shareLongTermMemory = obj.shareLongTermMemory;
    if (typeof obj.shareCoarseRelationFacts === "boolean") out.shareCoarseRelationFacts = obj.shareCoarseRelationFacts;
    return out;
}

function normalizePolicy(raw: unknown): PrivacyPolicy {
    const patch = normalizeOverride(raw);
    return {
        ...DEFAULT_PRIVACY_POLICY,
        ...patch,
    };
}

function normalizeStore(raw: unknown): PrivacySettingsStore {
    const now = new Date().toISOString();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {
            version: 1,
            globalDefault: { ...DEFAULT_PRIVACY_POLICY },
            byUser: {},
            byUserCharacter: {},
            updatedAt: now,
        };
    }
    const obj = raw as Record<string, unknown>;
    const byUser: Record<string, PrivacyPolicyOverride> = {};
    if (obj.byUser && typeof obj.byUser === "object" && !Array.isArray(obj.byUser)) {
        for (const [key, val] of Object.entries(obj.byUser as Record<string, unknown>)) {
            const rawUid = extractRawUserId(key);
            if (!rawUid) continue;
            const normalized = normalizeOverride(val);
            if (Object.keys(normalized).length > 0) {
                byUser[makeUserEntityId(rawUid)] = normalized;
            }
        }
    }
    const byUserCharacter: Record<string, Record<string, PrivacyPolicyOverride>> = {};
    if (obj.byUserCharacter && typeof obj.byUserCharacter === "object" && !Array.isArray(obj.byUserCharacter)) {
        for (const [uKey, charMap] of Object.entries(obj.byUserCharacter as Record<string, unknown>)) {
            const rawUid = extractRawUserId(uKey);
            if (!rawUid || !charMap || typeof charMap !== "object" || Array.isArray(charMap)) continue;
            const userEntityKey = makeUserEntityId(rawUid);
            const normalizedChars: Record<string, PrivacyPolicyOverride> = {};
            for (const [cKey, val] of Object.entries(charMap as Record<string, unknown>)) {
                const rawCid = extractRawCharId(cKey);
                if (!rawCid) continue;
                const normalized = normalizeOverride(val);
                if (Object.keys(normalized).length > 0) {
                    normalizedChars[makeCharEntityId(rawCid)] = normalized;
                }
            }
            if (Object.keys(normalizedChars).length > 0) {
                byUserCharacter[userEntityKey] = normalizedChars;
            }
        }
    }
    return {
        version: 1,
        globalDefault: normalizePolicy(obj.globalDefault),
        byUser,
        byUserCharacter,
        updatedAt: typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : now,
    };
}

export function loadPrivacySettings(): PrivacySettingsStore {
    if (_cachedStore) return _cachedStore;
    if (typeof window === "undefined") {
        return normalizeStore(null);
    }
    try {
        const raw = kvGet(PRIVACY_SETTINGS_KEY);
        _cachedStore = normalizeStore(raw ? JSON.parse(raw) : null);
        return _cachedStore;
    } catch {
        _cachedStore = normalizeStore(null);
        return _cachedStore;
    }
}

export function savePrivacySettings(next: PrivacySettingsStore): PrivacySettingsStore {
    const normalized = normalizeStore({ ...next, updatedAt: new Date().toISOString() });
    _cachedStore = normalized;
    _privacyRevision += 1;
    if (typeof window !== "undefined") {
        kvSet(PRIVACY_SETTINGS_KEY, JSON.stringify(normalized));
        window.dispatchEvent(new CustomEvent(PRIVACY_SETTINGS_UPDATED_EVENT, { detail: normalized }));
    }
    return normalized;
}

/** 更新全局默认隐私策略。 */
export function updateGlobalPrivacyDefault(patch: PrivacyPolicyOverride): PrivacySettingsStore {
    const current = loadPrivacySettings();
    return savePrivacySettings({
        ...current,
        globalDefault: { ...current.globalDefault, ...normalizeOverride(patch) },
    });
}

/** 设置某个主用户的默认隐私覆盖（传入 null 表示清除覆盖、回退全局默认）。 */
export function setUserPrivacyOverride(userIdOrEntity: string, patch: PrivacyPolicyOverride | null): PrivacySettingsStore {
    const rawUid = extractRawUserId(userIdOrEntity);
    const current = loadPrivacySettings();
    if (!rawUid) return current;
    const key = makeUserEntityId(rawUid);
    const nextByUser = { ...current.byUser };
    if (patch === null) {
        delete nextByUser[key];
    } else {
        const merged = { ...(nextByUser[key] ?? {}), ...normalizeOverride(patch) };
        if (Object.keys(merged).length > 0) nextByUser[key] = merged;
        else delete nextByUser[key];
    }
    return savePrivacySettings({ ...current, byUser: nextByUser });
}

/** 设置「某个主用户对某个角色」的单独隐私覆盖（传入 null 表示清除覆盖）。 */
export function setUserCharacterPrivacyOverride(
    userIdOrEntity: string,
    characterIdOrEntity: string,
    patch: PrivacyPolicyOverride | null,
): PrivacySettingsStore {
    const rawUid = extractRawUserId(userIdOrEntity);
    const rawCid = extractRawCharId(characterIdOrEntity);
    const current = loadPrivacySettings();
    if (!rawUid || !rawCid) return current;
    const uKey = makeUserEntityId(rawUid);
    const cKey = makeCharEntityId(rawCid);
    const nextByUserChar = { ...current.byUserCharacter };
    const currentCharMap = { ...(nextByUserChar[uKey] ?? {}) };
    if (patch === null) {
        delete currentCharMap[cKey];
    } else {
        const merged = { ...(currentCharMap[cKey] ?? {}), ...normalizeOverride(patch) };
        if (Object.keys(merged).length > 0) currentCharMap[cKey] = merged;
        else delete currentCharMap[cKey];
    }
    if (Object.keys(currentCharMap).length > 0) {
        nextByUserChar[uKey] = currentCharMap;
    } else {
        delete nextByUserChar[uKey];
    }
    return savePrivacySettings({ ...current, byUserCharacter: nextByUserChar });
}

/**
 * 级联解析最终生效的隐私策略：
 * 全局默认 → 该主用户默认覆盖 → 该主用户对该角色的单独覆盖。
 * 若传入小号实体 ID ("alt:<id>")，自动归属到所属主用户解析。
 */
export function resolvePrivacyPolicy(
    ownerUserIdOrEntity?: string | null,
    characterIdOrEntity?: string | null,
): PrivacyPolicy {
    const store = loadPrivacySettings();
    const rawUid = extractRawUserId(ownerUserIdOrEntity);
    if (!rawUid) return { ...store.globalDefault };

    const uKey = makeUserEntityId(rawUid);
    const userOverride = store.byUser[uKey];
    const rawCid = extractRawCharId(characterIdOrEntity);
    const charOverride = rawCid ? store.byUserCharacter[uKey]?.[makeCharEntityId(rawCid)] : undefined;

    return {
        ...store.globalDefault,
        ...(userOverride ?? {}),
        ...(charOverride ?? {}),
    };
}

/** 仅供测试/水合刷新场景重置内存缓存。 */
export function invalidatePrivacySettingsCache(): void {
    _cachedStore = null;
    _privacyRevision += 1;
}
