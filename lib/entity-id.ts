// lib/entity-id.ts
// 统一实体 ID 规范：废除新写入中的裸 "user" / "self"，同时兼容旧数据的解析与归属回退。
//
// 规范格式：
// - 用户主身份: "user:<identityId>"
// - 聊天小号马甲: "alt:<chatAccountId>"（在聊天/群聊中作为参与方，钱包/订单/隐私归属其主用户）
// - 角色: "char:<characterId>"
// - NPC: "npc:<npcId>"
// - 银行/系统: "bank" | "system"

import { findChatAltAccount } from "./chat-alt-account-storage";

export const ENTITY_USER_PREFIX = "user:";
export const ENTITY_ALT_PREFIX = "alt:";
export const ENTITY_CHAR_PREFIX = "char:";
export const ENTITY_NPC_PREFIX = "npc:";
export const ENTITY_BANK_ID = "bank";
export const ENTITY_SYSTEM_ID = "system";

export type EntityKind = "user" | "alt" | "character" | "npc" | "bank" | "system" | "legacy_user" | "unknown";

export type ParsedEntityId = {
    kind: EntityKind;
    rawId: string;
    canonicalId: string;
};

export function makeUserEntityId(identityId: string): string {
    const clean = identityId.trim();
    if (!clean) return "";
    return clean.startsWith(ENTITY_USER_PREFIX) ? clean : `${ENTITY_USER_PREFIX}${clean}`;
}

export function makeAltEntityId(chatAccountId: string): string {
    const clean = chatAccountId.trim();
    if (!clean) return "";
    return clean.startsWith(ENTITY_ALT_PREFIX) ? clean : `${ENTITY_ALT_PREFIX}${clean}`;
}

export function makeCharEntityId(characterId: string): string {
    const clean = characterId.trim();
    if (!clean) return "";
    return clean.startsWith(ENTITY_CHAR_PREFIX) ? clean : `${ENTITY_CHAR_PREFIX}${clean}`;
}

export function makeNpcEntityId(npcId: string): string {
    const clean = npcId.trim();
    if (!clean) return "";
    return clean.startsWith(ENTITY_NPC_PREFIX) ? clean : `${ENTITY_NPC_PREFIX}${clean}`;
}

/** 是否为旧版硬编码的模糊用户占位符（"user" / "self" / "__current_user_identity__"）。 */
export function isLegacyWildcardUserId(value?: string | null): boolean {
    if (!value) return false;
    const clean = value.trim();
    return clean === "user" || clean === "self" || clean === "__current_user_identity__";
}

export function parseEntityId(value?: string | null): ParsedEntityId {
    const clean = typeof value === "string" ? value.trim() : "";
    if (!clean) return { kind: "unknown", rawId: "", canonicalId: "" };
    if (clean === ENTITY_BANK_ID) return { kind: "bank", rawId: ENTITY_BANK_ID, canonicalId: ENTITY_BANK_ID };
    if (clean === ENTITY_SYSTEM_ID) return { kind: "system", rawId: ENTITY_SYSTEM_ID, canonicalId: ENTITY_SYSTEM_ID };
    if (isLegacyWildcardUserId(clean)) {
        return { kind: "legacy_user", rawId: clean, canonicalId: clean };
    }
    if (clean.startsWith(ENTITY_USER_PREFIX)) {
        const rawId = clean.slice(ENTITY_USER_PREFIX.length).trim();
        return rawId
            ? { kind: "user", rawId, canonicalId: `${ENTITY_USER_PREFIX}${rawId}` }
            : { kind: "unknown", rawId: "", canonicalId: "" };
    }
    if (clean.startsWith(ENTITY_ALT_PREFIX)) {
        const rawId = clean.slice(ENTITY_ALT_PREFIX.length).trim();
        return rawId
            ? { kind: "alt", rawId, canonicalId: `${ENTITY_ALT_PREFIX}${rawId}` }
            : { kind: "unknown", rawId: "", canonicalId: "" };
    }
    if (clean.startsWith(ENTITY_CHAR_PREFIX)) {
        const rawId = clean.slice(ENTITY_CHAR_PREFIX.length).trim();
        return rawId
            ? { kind: "character", rawId, canonicalId: `${ENTITY_CHAR_PREFIX}${rawId}` }
            : { kind: "unknown", rawId: "", canonicalId: "" };
    }
    if (clean.startsWith(ENTITY_NPC_PREFIX)) {
        const rawId = clean.slice(ENTITY_NPC_PREFIX.length).trim();
        return rawId
            ? { kind: "npc", rawId, canonicalId: `${ENTITY_NPC_PREFIX}${rawId}` }
            : { kind: "unknown", rawId: "", canonicalId: "" };
    }
    // 兼容历史身份节点前缀 "__user_identity__:<id>"
    if (clean.startsWith("__user_identity__:")) {
        const rawId = clean.slice("__user_identity__:".length).trim();
        return rawId
            ? { kind: "user", rawId, canonicalId: `${ENTITY_USER_PREFIX}${rawId}` }
            : { kind: "unknown", rawId: "", canonicalId: "" };
    }
    // 兼容历史小号身份伪 ID "chat-alt-identity:<altId>"
    if (clean.startsWith("chat-alt-identity:")) {
        const rawId = clean.slice("chat-alt-identity:".length).trim();
        return rawId
            ? { kind: "alt", rawId, canonicalId: `${ENTITY_ALT_PREFIX}${rawId}` }
            : { kind: "unknown", rawId: "", canonicalId: "" };
    }
    return { kind: "unknown", rawId: clean, canonicalId: clean };
}

export function extractRawUserId(entityOrUserId?: string | null): string | null {
    const parsed = parseEntityId(entityOrUserId);
    if (parsed.kind === "user") return parsed.rawId;
    if (parsed.kind === "alt") {
        const alt = findChatAltAccount(parsed.rawId);
        return alt?.userIdentityId || null;
    }
    if (parsed.kind === "unknown" && parsed.rawId) return parsed.rawId;
    return null;
}

export function extractRawCharId(entityOrCharId?: string | null): string | null {
    const parsed = parseEntityId(entityOrCharId);
    if (parsed.kind === "character") return parsed.rawId;
    if (parsed.kind === "unknown" && parsed.rawId) return parsed.rawId;
    return null;
}

/**
 * 将任意实体 ID 归一为「所属主用户实体 ID」（"user:<identityId>"）：
 * - "user:<id>" -> "user:<id>"
 * - "alt:<altId>" -> 查找该小号归属的主用户，返回 "user:<ownerIdentityId>"（马甲归主用户）
 * - 其他非用户实体（char/npc/bank/system/legacy_user）-> null
 */
export function resolveOwnerUserEntityId(entityId?: string | null): string | null {
    const parsed = parseEntityId(entityId);
    if (parsed.kind === "user") return parsed.canonicalId;
    if (parsed.kind === "alt") {
        const alt = findChatAltAccount(parsed.rawId);
        return alt?.userIdentityId ? makeUserEntityId(alt.userIdentityId) : null;
    }
    return null;
}

/** 仅按预期类型将裸 ID 或已有前缀 ID 规范化。 */
export function normalizeEntityId(
    value: string | null | undefined,
    fallbackKind?: "user" | "alt" | "character" | "npc",
): string | null {
    if (!value || !value.trim()) return null;
    const parsed = parseEntityId(value);
    if (parsed.kind === "user" || parsed.kind === "alt" || parsed.kind === "character" || parsed.kind === "npc" || parsed.kind === "bank" || parsed.kind === "system") {
        return parsed.canonicalId;
    }
    if (parsed.kind === "legacy_user") return null;
    if (fallbackKind === "user") return makeUserEntityId(parsed.rawId);
    if (fallbackKind === "alt") return makeAltEntityId(parsed.rawId);
    if (fallbackKind === "character") return makeCharEntityId(parsed.rawId);
    if (fallbackKind === "npc") return makeNpcEntityId(parsed.rawId);
    return parsed.canonicalId || null;
}

/** 去重并清洗实体 ID 列表（过滤空串与 legacy_user 占位符）。 */
export function dedupeEntityIds(ids: ReadonlyArray<string | null | undefined>): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of ids) {
        if (!item) continue;
        const parsed = parseEntityId(item);
        if (!parsed.canonicalId || parsed.kind === "legacy_user") continue;
        if (seen.has(parsed.canonicalId)) continue;
        seen.add(parsed.canonicalId);
        result.push(parsed.canonicalId);
    }
    return result;
}

/** 从参与方列表中提取所有涉及的规范主用户实体 ID（自动展开小号马甲到所属主用户）。 */
export function extractOwnerUserEntityIds(participantIds?: ReadonlyArray<string | null | undefined>): string[] {
    if (!participantIds?.length) return [];
    const owners: string[] = [];
    for (const id of participantIds) {
        const owner = resolveOwnerUserEntityId(id);
        if (owner) owners.push(owner);
    }
    return dedupeEntityIds(owners);
}

/** 从参与方列表中提取所有涉及的角色裸 ID。 */
export function extractCharacterIdsFromParticipants(participantIds?: ReadonlyArray<string | null | undefined>): string[] {
    if (!participantIds?.length) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const id of participantIds) {
        const parsed = parseEntityId(id);
        if (parsed.kind === "character" && !seen.has(parsed.rawId)) {
            seen.add(parsed.rawId);
            result.push(parsed.rawId);
        }
    }
    return result;
}
