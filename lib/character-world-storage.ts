import { loadCharacters } from "./character-storage";
import { loadChatContacts } from "./chat-storage";
import { isKvHydrated, kvGet, kvSet, registerKvMigration } from "./kv-db";
import type { Character } from "./character-types";
import type { MomentComment, MomentLike, MomentPost } from "./moments-types";
import { getBindingAndIdentityRawSnapshot, loadUserIdentities, resolveUserIdentity } from "./settings-storage";
import { extractRawUserId, makeCharEntityId, makeUserEntityId } from "./entity-id";
import { resolvePrivacyPolicy } from "./privacy-settings";

const CHARACTER_WORLDS_KEY = "ai_phone_character_worlds_v1";
const CHARACTER_WORLDS_LAST_GOOD_KEY = "ai_phone_character_worlds_last_good_v1";
const CROSS_WORLD_RELATIONS_KEY = "ai_phone_cross_world_relations_v1";
const CITY_DISTANCES_KEY = "ai_phone_city_distances_v1";
const WORLD_GRAPH_SETTINGS_KEY = "ai_phone_world_graph_settings_v1";

export const CHARACTER_WORLDS_UPDATED_EVENT = "character-worlds-updated";
export const WORLD_GRAPH_SETTINGS_UPDATED_EVENT = "world-graph-settings-updated";
export const DEFAULT_CHARACTER_WORLD_ID = "world_default";
export const DEFAULT_CHARACTER_WORLD_DISPLAY_NAME = "A 市";
/** 关系网中的用户是特殊节点，不会被当作可聊天/可选剧情角色。 */
export const CHARACTER_WORLD_USER_NODE_ID = "__current_user_identity__";
export const CHARACTER_WORLD_USER_NODE_PREFIX = "__user_identity__:";

export type CityDistanceLevel = "adjacent" | "cross_region" | "long_distance";

export const CITY_DISTANCE_LABELS: Record<CityDistanceLevel, string> = {
    adjacent: "邻近",
    cross_region: "跨区域",
    long_distance: "远程",
};

export type WorldGraphSettings = {
    /** 可选规则（默认关）：开启后仅在关系图里有连线的角色才会出现在通讯录中 */
    contactsRequireGraphRelation: boolean;
};

registerKvMigration(CROSS_WORLD_RELATIONS_KEY);
registerKvMigration(CITY_DISTANCES_KEY);
registerKvMigration(WORLD_GRAPH_SETTINGS_KEY);

export function getCharacterWorldUserNodeId(identityId: string): string {
    return `${CHARACTER_WORLD_USER_NODE_PREFIX}${identityId}`;
}

export function getCharacterWorldUserIdentityId(nodeId: string): string | null {
    return nodeId.startsWith(CHARACTER_WORLD_USER_NODE_PREFIX)
        ? nodeId.slice(CHARACTER_WORLD_USER_NODE_PREFIX.length) || null
        : null;
}

registerKvMigration(CHARACTER_WORLDS_KEY);
registerKvMigration(CHARACTER_WORLDS_LAST_GOOD_KEY);

export type CharacterWorldRelation = {
    id: string;
    fromCharacterId: string;
    toCharacterId: string;
    label: string;
    /** 阶段 D：标记为跨城市关系连线 */
    crossWorld?: boolean;
};

export type CharacterWorldGroup = {
    id: string;
    /** 内部名称：默认世界始终保留 "默认世界"，不改内部标识 */
    name: string;
    /** 阶段 D：对外展示名（默认世界默认显示 "A 市"，可自定义而不改变内部 id/name） */
    displayName?: string;
    description: string;
    memberIds: string[];
    relations: CharacterWorldRelation[];
    /** 手动加入当前世界的身份；角色绑定的身份会自动出现，无需重复保存。 */
    userIdentityIds: string[];
    /** 被用户显式移出当前世界看板的身份 ID（仅影响本页展示与坐标，严禁删除全局用户档案或角色绑定） */
    hiddenUserIdentityIds?: string[];
    userNodes: Record<string, {
        canvasX: number;
        canvasY: number;
        canvasRot: number;
        canvasZIndex: number;
    }>;
    createdAt: string;
    updatedAt: string;
};

/** 获取城市的展示名称（默认世界不改内部 name，优先展示 displayName，缺省为 "A 市"）。 */
export function getCharacterWorldDisplayName(
    group: Pick<CharacterWorldGroup, "id" | "name" | "displayName"> | null | undefined,
): string {
    if (!group) return DEFAULT_CHARACTER_WORLD_DISPLAY_NAME;
    const custom = typeof group.displayName === "string" ? group.displayName.trim() : "";
    if (custom) return custom;
    if (group.id === DEFAULT_CHARACTER_WORLD_ID) return DEFAULT_CHARACTER_WORLD_DISPLAY_NAME;
    return group.name?.trim() || "未命名城市";
}

function isBrowser(): boolean {
    return typeof window !== "undefined";
}

function generateId(prefix: string): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function dispatchUpdated(): void {
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(CHARACTER_WORLDS_UPDATED_EVENT));
    }
}

function createDefaultGroup(memberIds: string[], now = new Date().toISOString()): CharacterWorldGroup {
    return {
        id: DEFAULT_CHARACTER_WORLD_ID,
        name: "默认世界",
        displayName: DEFAULT_CHARACTER_WORLD_DISPLAY_NAME,
        description: "",
        memberIds,
        relations: [],
        userIdentityIds: [],
        userNodes: {},
        createdAt: now,
        updatedAt: now,
    };
}

function parseGroups(raw: string | null): CharacterWorldGroup[] {
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function normalizeGroups(groups: CharacterWorldGroup[], characters: Character[]): { groups: CharacterWorldGroup[]; changed: boolean } {
    const now = new Date().toISOString();
    const validIds = new Set(characters.map(character => character.id));
    const assigned = new Set<string>();
    const identities = loadUserIdentities();
    const validIdentityIds = new Set(identities.map(identity => identity.id));
    let changed = false;

    let normalized = groups
        .filter(group => group && typeof group.id === "string" && typeof group.name === "string")
        .map((group): CharacterWorldGroup => {
            const members: string[] = [];
            for (const memberId of Array.isArray(group.memberIds) ? group.memberIds : []) {
                if (!validIds.has(memberId) || assigned.has(memberId)) {
                    changed = true;
                    continue;
                }
                assigned.add(memberId);
                members.push(memberId);
            }

            const rawGroup = group as CharacterWorldGroup & {
                userNode?: { canvasX?: number; canvasY?: number; canvasRot?: number; canvasZIndex?: number };
                userIdentityIds?: string[];
                hiddenUserIdentityIds?: string[];
                userNodes?: CharacterWorldGroup["userNodes"];
            };
            if (!Array.isArray(rawGroup.userIdentityIds) || !rawGroup.userNodes) changed = true;
            const userIdentityIds = Array.from(new Set(
                (Array.isArray(rawGroup.userIdentityIds) ? rawGroup.userIdentityIds : [])
                    .filter(identityId => validIdentityIds.has(identityId))
            ));
            const hiddenUserIdentityIds = Array.from(new Set(
                (Array.isArray(rawGroup.hiddenUserIdentityIds) ? rawGroup.hiddenUserIdentityIds : [])
                    .filter(identityId => validIdentityIds.has(identityId) && !userIdentityIds.includes(identityId))
            ));
            const hiddenUserIdSet = new Set(hiddenUserIdentityIds);
            const boundIdentityIds = members
                .map(memberId => resolveUserIdentity(memberId)?.id)
                .filter((identityId): identityId is string => Boolean(identityId) && !hiddenUserIdSet.has(identityId));
            const defaultIdentityId = resolveUserIdentity()?.id || identities[0]?.id;
            const visibleIdentityIds = Array.from(new Set([
                ...userIdentityIds,
                ...boundIdentityIds,
                ...(userIdentityIds.length === 0 && boundIdentityIds.length === 0 && hiddenUserIdentityIds.length === 0 && defaultIdentityId ? [defaultIdentityId] : []),
            ]));
            const fallbackIdentityId = visibleIdentityIds[0] || defaultIdentityId;
            const userNodes: CharacterWorldGroup["userNodes"] = {};
            visibleIdentityIds.forEach((identityId, index) => {
                const stored = rawGroup.userNodes?.[identityId];
                const legacy = index === 0 ? rawGroup.userNode : undefined;
                const source = stored || legacy;
                userNodes[identityId] = {
                    canvasX: Number.isFinite(source?.canvasX) ? Number(source?.canvasX) : 70 + index * 150,
                    canvasY: Number.isFinite(source?.canvasY) ? Number(source?.canvasY) : 90 + (index % 2) * 180,
                    canvasRot: Number.isFinite(source?.canvasRot) ? Number(source?.canvasRot) : -3 + index * 2,
                    canvasZIndex: Number.isFinite(source?.canvasZIndex) ? Number(source?.canvasZIndex) : 180 + index,
                };
            });
            const validUserNodeIds = new Set(identities.map(identity => getCharacterWorldUserNodeId(identity.id)));
            const memberSet = new Set([...members, ...validUserNodeIds]);
            const rawRelations = Array.isArray(group.relations) ? group.relations : [];
            if (rawRelations.some(relation => relation.fromCharacterId === CHARACTER_WORLD_USER_NODE_ID || relation.toCharacterId === CHARACTER_WORLD_USER_NODE_ID)) {
                changed = true;
            }
            const relations = rawRelations
                .map(relation => fallbackIdentityId ? {
                    ...relation,
                    fromCharacterId: relation.fromCharacterId === CHARACTER_WORLD_USER_NODE_ID
                        ? getCharacterWorldUserNodeId(fallbackIdentityId)
                        : relation.fromCharacterId,
                    toCharacterId: relation.toCharacterId === CHARACTER_WORLD_USER_NODE_ID
                        ? getCharacterWorldUserNodeId(fallbackIdentityId)
                        : relation.toCharacterId,
                } : relation)
                .filter(relation => (
                    relation
                    && typeof relation.id === "string"
                    && typeof relation.fromCharacterId === "string"
                    && typeof relation.toCharacterId === "string"
                    && typeof relation.label === "string"
                    && relation.label.trim()
                    && memberSet.has(relation.fromCharacterId)
                    && memberSet.has(relation.toCharacterId)
                    && relation.fromCharacterId !== relation.toCharacterId
                ))
                .map(relation => ({
                    ...relation,
                    label: relation.label.trim(),
                }));

            if (relations.length !== (Array.isArray(group.relations) ? group.relations.length : 0)) changed = true;

            const normalizedName = group.id === DEFAULT_CHARACTER_WORLD_ID
                ? "默认世界"
                : (group.name.trim() || "未命名世界");
            const normalizedDisplayName = typeof group.displayName === "string" && group.displayName.trim()
                ? group.displayName.trim()
                : (group.id === DEFAULT_CHARACTER_WORLD_ID ? DEFAULT_CHARACTER_WORLD_DISPLAY_NAME : undefined);

            return {
                id: group.id,
                name: normalizedName,
                ...(normalizedDisplayName ? { displayName: normalizedDisplayName } : {}),
                description: typeof group.description === "string" ? group.description.trim() : "",
                memberIds: members,
                relations,
                userIdentityIds,
                ...(hiddenUserIdentityIds.length > 0 ? { hiddenUserIdentityIds } : {}),
                userNodes,
                createdAt: group.createdAt || now,
                updatedAt: group.updatedAt || now,
            };
        });

    if (normalized.length === 0) {
        changed = true;
        normalized = [createDefaultGroup(characters.map(character => character.id), now)];
        return { groups: normalized, changed };
    }

    let defaultGroup = normalized.find(group => group.id === DEFAULT_CHARACTER_WORLD_ID);
    if (!defaultGroup) {
        changed = true;
        defaultGroup = createDefaultGroup([], now);
        normalized = [defaultGroup, ...normalized];
    }

    const missingIds = characters.map(character => character.id).filter(id => !assigned.has(id));
    if (missingIds.length > 0) {
        changed = true;
        defaultGroup.memberIds = [...defaultGroup.memberIds, ...missingIds];
        defaultGroup.updatedAt = now;
    }

    return { groups: normalized, changed };
}

function countTotalWorldMembers(groups: ReadonlyArray<CharacterWorldGroup>): number {
    let total = 0;
    for (const group of groups) {
        if (Array.isArray(group?.memberIds)) total += group.memberIds.length;
    }
    return total;
}

function countNonDefaultWorldMembers(groups: ReadonlyArray<CharacterWorldGroup>): number {
    let total = 0;
    for (const group of groups) {
        if (!group || group.id === DEFAULT_CHARACTER_WORLD_ID) continue;
        if (Array.isArray(group.memberIds)) total += group.memberIds.length;
    }
    return total;
}

function loadLastGoodWorldsSnapshot(): CharacterWorldGroup[] {
    if (!isBrowser()) return [];
    return parseGroups(kvGet(CHARACTER_WORLDS_LAST_GOOD_KEY));
}

function writeLastGoodWorldsSnapshot(groups: CharacterWorldGroup[]): void {
    if (!isBrowser() || !isKvHydrated()) return;
    const serialized = JSON.stringify(groups);
    if (kvGet(CHARACTER_WORLDS_LAST_GOOD_KEY) !== serialized) {
        kvSet(CHARACTER_WORLDS_LAST_GOOD_KEY, serialized);
    }
}

type CharacterWorldsCacheEntry = {
    hydrated: boolean;
    raw: string | null;
    lastGoodRaw: string | null;
    charsRef: Character[];
    bindingsRaw: string | null;
    identitiesRaw: string | null;
    groups: CharacterWorldGroup[];
    memberToGroupId: Map<string, string>;
};

let _characterWorldsCache: CharacterWorldsCacheEntry | null = null;

export function invalidateCharacterWorldGroupsCache(): void {
    _characterWorldsCache = null;
}

function buildMemberToGroupIdMap(groups: ReadonlyArray<CharacterWorldGroup>): Map<string, string> {
    const map = new Map<string, string>();
    for (const group of groups) {
        for (const memberId of group.memberIds) {
            if (!map.has(memberId)) map.set(memberId, group.id);
        }
    }
    return map;
}

function getCharacterWorldsCacheEntry(): CharacterWorldsCacheEntry {
    const hydrated = isKvHydrated();
    const characters = loadCharacters();
    const raw = kvGet(CHARACTER_WORLDS_KEY);
    const lastGoodRaw = kvGet(CHARACTER_WORLDS_LAST_GOOD_KEY);
    const { bindingsRaw, identitiesRaw } = getBindingAndIdentityRawSnapshot();

    if (
        _characterWorldsCache
        && _characterWorldsCache.hydrated === hydrated
        && _characterWorldsCache.raw === raw
        && _characterWorldsCache.lastGoodRaw === lastGoodRaw
        && _characterWorldsCache.charsRef === characters
        && _characterWorldsCache.bindingsRaw === bindingsRaw
        && _characterWorldsCache.identitiesRaw === identitiesRaw
    ) {
        return _characterWorldsCache;
    }

    const commitCache = (groups: CharacterWorldGroup[]): CharacterWorldsCacheEntry => {
        const entry: CharacterWorldsCacheEntry = {
            hydrated,
            raw: kvGet(CHARACTER_WORLDS_KEY),
            lastGoodRaw: kvGet(CHARACTER_WORLDS_LAST_GOOD_KEY),
            charsRef: characters,
            bindingsRaw,
            identitiesRaw,
            groups,
            memberToGroupId: buildMemberToGroupIdMap(groups),
        };
        _characterWorldsCache = entry;
        return entry;
    };

    // 水合闸门：IndexedDB 尚未水合完成前，kvGet 可能返回 null 或字符表尚未就绪，
    // 绝不允许把默认的单城市「A 市」回写覆盖掉持久化中的真实城市划分与关系连线。
    if (!hydrated) {
        return commitCache(normalizeGroups(parseGroups(raw), characters).groups);
    }
    // 损坏保护：若原存储非空但 JSON 异常解析为空，不盲目回写覆盖原数据，仅返回默认兜底。
    let parsedRaw: CharacterWorldGroup[] = [];
    let rawCorrupted = false;
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                parsedRaw = parsed;
            } else {
                rawCorrupted = true;
            }
        } catch {
            rawCorrupted = true;
            console.warn("[CharacterWorld] 存储数据解析失败，跳过自动回写以免覆盖原城市数据");
        }
    }

    // 防线 1（空角色表禁写保护）：角色表为空但持久化城市中仍有成员时，绝不把非默认城市洗成 0 并落盘。
    if (characters.length === 0 && countTotalWorldMembers(parsedRaw) > 0) {
        console.warn("[CharacterWorld] 角色表为空但城市存储包含既有成员，跳过清洗回写以免丢失城市归属");
        const safeGroups = parsedRaw
            .filter(group => group && typeof group.id === "string" && typeof group.name === "string")
            .map(group => ({
                ...group,
                description: typeof group.description === "string" ? group.description : "",
                memberIds: Array.isArray(group.memberIds) ? group.memberIds : [],
                relations: Array.isArray(group.relations) ? group.relations : [],
                userIdentityIds: Array.isArray(group.userIdentityIds) ? group.userIdentityIds : [],
                userNodes: group.userNodes && typeof group.userNodes === "object" ? group.userNodes : {},
            }));
        return commitCache(safeGroups);
    }

    // 防线 3（last_good 异常恢复）：若主存储意外缺失/损坏或所有非默认城市被异常清空，
    // 而 last_good 快照仍保留着匹配当前角色表的多城市归属，则自动按快照恢复。
    if (
        characters.length > 0
        && (rawCorrupted || parsedRaw.length === 0 || countNonDefaultWorldMembers(parsedRaw) === 0)
    ) {
        const lastGood = loadLastGoodWorldsSnapshot();
        if (lastGood.length > 1 && countNonDefaultWorldMembers(lastGood) > 0) {
            const recovered = normalizeGroups(lastGood, characters).groups;
            if (countNonDefaultWorldMembers(recovered) > 0) {
                console.warn("[CharacterWorld] 检测到主存储城市归属异常清空，已从 last_good 快照恢复多城市划分");
                if (isBrowser()) {
                    kvSet(CHARACTER_WORLDS_KEY, JSON.stringify(recovered));
                }
                return commitCache(recovered);
            }
        }
    }

    const beforeTotal = countTotalWorldMembers(parsedRaw);
    const beforeNonDefault = countNonDefaultWorldMembers(parsedRaw);
    const { groups, changed } = normalizeGroups(parsedRaw, characters);
    const afterTotal = countTotalWorldMembers(groups);
    const afterNonDefault = countNonDefaultWorldMembers(groups);

    // 防线 2（高危清洗熔断）：被动读取时若准备把多个既有成员/全部非默认城市一次性洗空，拒绝自动回写。
    const suspiciousMassWashout = (
        (beforeNonDefault >= 2 && afterNonDefault === 0)
        || (beforeTotal >= 3 && afterTotal === 0)
        || (beforeTotal >= 4 && beforeNonDefault > 0 && afterNonDefault === 0)
    );
    if (suspiciousMassWashout) {
        console.warn("[CharacterWorld] 检测到异常批量清洗（非默认城市成员将被清空），熔断自动回写以保护原城市划分");
        return commitCache(groups);
    }

    if (changed && !rawCorrupted && isBrowser()) {
        kvSet(CHARACTER_WORLDS_KEY, JSON.stringify(groups));
    }
    if (!rawCorrupted && characters.length > 0 && groups.length > 1 && afterNonDefault > 0) {
        writeLastGoodWorldsSnapshot(groups);
    }
    return commitCache(groups);
}

export function loadCharacterWorldGroups(): CharacterWorldGroup[] {
    return getCharacterWorldsCacheEntry().groups.slice();
}

export function saveCharacterWorldGroups(groups: CharacterWorldGroup[]): void {
    if (!isBrowser()) return;
    if (!isKvHydrated()) {
        console.warn("[CharacterWorld] KV 未水合完成，跳过 saveCharacterWorldGroups 写入以避免覆盖持久化城市数据");
        return;
    }
    const characters = loadCharacters();
    if (characters.length === 0) {
        const storedGroups = parseGroups(kvGet(CHARACTER_WORLDS_KEY));
        if (countTotalWorldMembers(groups) > 0 || countTotalWorldMembers(storedGroups) > 0) {
            console.warn("[CharacterWorld] 角色表为空但分组仍包含成员，跳过 saveCharacterWorldGroups 以免清空城市归属");
            return;
        }
    }
    const { groups: normalized } = normalizeGroups(groups, characters);
    kvSet(CHARACTER_WORLDS_KEY, JSON.stringify(normalized));
    // 显式用户操作落盘时同步刷新 last_good 快照，确保用户主动移城/清空非默认城市不会被旧快照回弹。
    if (characters.length > 0) {
        writeLastGoodWorldsSnapshot(normalized);
    }
    invalidateCharacterWorldGroupsCache();
    dispatchUpdated();
}

export function createCharacterWorldGroup(name: string): CharacterWorldGroup {
    const groups = loadCharacterWorldGroups();
    const now = new Date().toISOString();
    const group: CharacterWorldGroup = {
        id: generateId("world"),
        name: name.trim() || "新的世界",
        description: "",
        memberIds: [],
        relations: [],
        userIdentityIds: [],
        userNodes: {},
        createdAt: now,
        updatedAt: now,
    };
    saveCharacterWorldGroups([...groups, group]);
    return group;
}

export function renameCharacterWorldGroup(groupId: string, name: string): void {
    if (groupId === DEFAULT_CHARACTER_WORLD_ID) return; // 默认世界内部名不可修改
    const trimmed = name.trim();
    if (!trimmed) return;
    const now = new Date().toISOString();
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group =>
        group.id === groupId
            ? { ...group, name: trimmed, updatedAt: now }
            : group
    ));
}

/** 修改城市对外显示名（支持默认世界修改显示名，同时保持其内部 id="world_default" 和 name="默认世界" 不变）。 */
export function updateCharacterWorldDisplayName(groupId: string, displayName: string): void {
    const trimmed = displayName.trim();
    const now = new Date().toISOString();
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group => {
        if (group.id !== groupId) return group;
        const nextDisplay = trimmed || (group.id === DEFAULT_CHARACTER_WORLD_ID ? DEFAULT_CHARACTER_WORLD_DISPLAY_NAME : undefined);
        return {
            ...group,
            displayName: nextDisplay,
            updatedAt: now,
        };
    }));
}

export function updateCharacterWorldDescription(groupId: string, description: string): void {
    const now = new Date().toISOString();
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group =>
        group.id === groupId
            ? { ...group, description, updatedAt: now }
            : group
    ));
}

export function deleteCharacterWorldGroup(groupId: string): void {
    if (groupId === DEFAULT_CHARACTER_WORLD_ID) return;
    const groups = loadCharacterWorldGroups();
    const target = groups.find(group => group.id === groupId);
    if (!target) return;
    const now = new Date().toISOString();
    saveCharacterWorldGroups(groups
        .filter(group => group.id !== groupId)
        .map(group => group.id === DEFAULT_CHARACTER_WORLD_ID
            ? {
                ...group,
                memberIds: [...group.memberIds, ...target.memberIds],
                relations: [...group.relations, ...target.relations],
                updatedAt: now,
            }
            : group
        ));
}

export function moveCharacterToWorld(characterId: string, groupId: string): void {
    const now = new Date().toISOString();
    const currentGroups = loadCharacterWorldGroups();
    const migratedToCross: CharacterWorldRelation[] = [];
    const nextGroups = currentGroups.map(group => {
        const nextMemberIds = group.memberIds.filter(id => id !== characterId);
        const receivesMember = group.id === groupId;
        const memberIds = receivesMember ? [...nextMemberIds, characterId] : nextMemberIds;
        const memberSet = new Set([
            ...memberIds,
            ...loadUserIdentities().map(identity => getCharacterWorldUserNodeId(identity.id)),
        ]);
        const keptRelations: CharacterWorldRelation[] = [];
        for (const relation of group.relations) {
            if (memberSet.has(relation.fromCharacterId) && memberSet.has(relation.toCharacterId)) {
                keptRelations.push(relation);
            } else if (relation.fromCharacterId === characterId || relation.toCharacterId === characterId) {
                // 阶段 D：移城时保留原本连线并转为跨城连线，不再无故剪断
                migratedToCross.push({ ...relation, crossWorld: true });
            }
        }
        return {
            ...group,
            memberIds,
            relations: keptRelations,
            updatedAt: receivesMember || nextMemberIds.length !== group.memberIds.length ? now : group.updatedAt,
        };
    });
    if (migratedToCross.length > 0) {
        const existingCross = loadCrossWorldRelations();
        const existingIds = new Set(existingCross.map(r => r.id));
        const merged = [
            ...existingCross,
            ...migratedToCross.filter(r => !existingIds.has(r.id)),
        ];
        saveCrossWorldRelations(merged);
    }
    saveCharacterWorldGroups(nextGroups);
}

// ── 阶段 D：跨城市关系连线存储与查询 ─────────────────────────────────────────

function getValidGraphNodeIdSet(): Set<string> {
    const set = new Set<string>();
    for (const c of loadCharacters()) set.add(c.id);
    for (const u of loadUserIdentities()) set.add(getCharacterWorldUserNodeId(u.id));
    return set;
}

export function loadCrossWorldRelations(): CharacterWorldRelation[] {
    if (!isBrowser()) return [];
    const raw = kvGet(CROSS_WORLD_RELATIONS_KEY);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const validNodes = getValidGraphNodeIdSet();
        return parsed
            .filter((r): r is CharacterWorldRelation => (
                Boolean(r)
                && typeof r.id === "string"
                && typeof r.fromCharacterId === "string"
                && typeof r.toCharacterId === "string"
                && typeof r.label === "string"
                && Boolean(r.label.trim())
                && r.fromCharacterId !== r.toCharacterId
                && validNodes.has(r.fromCharacterId)
                && validNodes.has(r.toCharacterId)
            ))
            .map(r => ({
                ...r,
                label: r.label.trim(),
                crossWorld: true,
            }));
    } catch {
        return [];
    }
}

export function saveCrossWorldRelations(relations: CharacterWorldRelation[]): void {
    if (!isBrowser()) return;
    if (!isKvHydrated()) {
        console.warn("[CharacterWorld] KV 未水合完成，跳过 saveCrossWorldRelations 写入以避免覆盖跨城关系");
        return;
    }
    const validNodes = getValidGraphNodeIdSet();
    const cleaned = relations
        .filter(r => (
            r
            && typeof r.id === "string"
            && r.fromCharacterId !== r.toCharacterId
            && Boolean(r.label?.trim())
            && validNodes.has(r.fromCharacterId)
            && validNodes.has(r.toCharacterId)
        ))
        .map(r => ({
            id: r.id,
            fromCharacterId: r.fromCharacterId,
            toCharacterId: r.toCharacterId,
            label: r.label.trim(),
            crossWorld: true as const,
        }));
    kvSet(CROSS_WORLD_RELATIONS_KEY, JSON.stringify(cleaned));
    dispatchUpdated();
}

export function addCrossWorldRelation(
    fromNodeId: string,
    toNodeId: string,
    label: string,
): CharacterWorldRelation | null {
    const trimmed = label.trim();
    if (!trimmed || !fromNodeId || !toNodeId || fromNodeId === toNodeId) return null;
    const validNodes = getValidGraphNodeIdSet();
    if (!validNodes.has(fromNodeId) || !validNodes.has(toNodeId)) return null;

    // 若双方都是同城市角色，直接复用同城关系；否则写入跨城关系表
    const fromWorld = getCharacterWorldUserIdentityId(fromNodeId) ? null : getCharacterWorldGroupId(fromNodeId);
    const toWorld = getCharacterWorldUserIdentityId(toNodeId) ? null : getCharacterWorldGroupId(toNodeId);
    if (fromWorld && toWorld && fromWorld === toWorld) {
        addCharacterWorldRelation(fromWorld, fromNodeId, toNodeId, trimmed);
        return {
            id: generateId("relation"),
            fromCharacterId: fromNodeId,
            toCharacterId: toNodeId,
            label: trimmed,
            crossWorld: false,
        };
    }

    const created: CharacterWorldRelation = {
        id: generateId("xrel"),
        fromCharacterId: fromNodeId,
        toCharacterId: toNodeId,
        label: trimmed,
        crossWorld: true,
    };
    saveCrossWorldRelations([...loadCrossWorldRelations(), created]);
    return created;
}

export function deleteCrossWorldRelation(relationId: string): void {
    const current = loadCrossWorldRelations();
    const next = current.filter(item => item.id !== relationId);
    if (next.length !== current.length) {
        saveCrossWorldRelations(next);
    }
}

export type BatchRelationAppendInput = {
    fromNodeId: string;
    toNodeId: string;
    label: string;
};

export type BatchRelationAppendResult = {
    addedLocalCount: number;
    addedCrossCount: number;
    skippedCount: number;
};

function makeUndirectedNodePairKey(a: string, b: string): string {
    return a <= b ? `${a}::${b}` : `${b}::${a}`;
}

/**
 * 批量无损新增关系连线（用于「一键补齐关联」确认写入）：
 * - 绝不删除或覆盖已有连线；
 * - 写入前二次检查无向对去重，防止重复生成；
 * - 自动分流：同城角色对及「角色 ↔ 用户身份」写入对应城市的 group.relations，
 *   跨城角色对写入跨城关系表 ai_phone_cross_world_relations_v1。
 */
export function batchAppendCharacterWorldRelations(
    items: ReadonlyArray<BatchRelationAppendInput>,
): BatchRelationAppendResult {
    if (!isBrowser() || items.length === 0) {
        return { addedLocalCount: 0, addedCrossCount: 0, skippedCount: items.length };
    }
    if (!isKvHydrated()) {
        console.warn("[CharacterWorld] KV 未水合完成，跳过 batchAppendCharacterWorldRelations 写入");
        return { addedLocalCount: 0, addedCrossCount: 0, skippedCount: items.length };
    }

    const groups = loadCharacterWorldGroups();
    const crossRelations = loadCrossWorldRelations();
    const validNodes = getValidGraphNodeIdSet();

    const worldIdByCharId = new Map<string, string>();
    const existingPairs = new Set<string>();
    for (const group of groups) {
        for (const memberId of group.memberIds) {
            worldIdByCharId.set(memberId, group.id);
        }
        for (const rel of group.relations) {
            existingPairs.add(makeUndirectedNodePairKey(rel.fromCharacterId, rel.toCharacterId));
        }
    }
    for (const rel of crossRelations) {
        existingPairs.add(makeUndirectedNodePairKey(rel.fromCharacterId, rel.toCharacterId));
    }

    const localAddsByWorldId = new Map<string, CharacterWorldRelation[]>();
    const localUserIdsByWorldId = new Map<string, Set<string>>();
    const crossAdds: CharacterWorldRelation[] = [];
    let skippedCount = 0;

    for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const fromNodeId = item.fromNodeId?.trim() || "";
        const toNodeId = item.toNodeId?.trim() || "";
        const label = item.label?.trim() || "";
        if (!fromNodeId || !toNodeId || !label || fromNodeId === toNodeId) {
            skippedCount += 1;
            continue;
        }
        if (!validNodes.has(fromNodeId) || !validNodes.has(toNodeId)) {
            skippedCount += 1;
            continue;
        }

        const fromUserId = getCharacterWorldUserIdentityId(fromNodeId);
        const toUserId = getCharacterWorldUserIdentityId(toNodeId);
        // 禁止用户 ↔ 用户连线
        if (fromUserId && toUserId) {
            skippedCount += 1;
            continue;
        }

        const pairKey = makeUndirectedNodePairKey(fromNodeId, toNodeId);
        if (existingPairs.has(pairKey)) {
            skippedCount += 1;
            continue;
        }

        const fromWorldId = fromUserId ? null : (worldIdByCharId.get(fromNodeId) ?? null);
        const toWorldId = toUserId ? null : (worldIdByCharId.get(toNodeId) ?? null);

        if (fromUserId || toUserId) {
            // 角色 ↔ 用户身份：写入该角色所在城市的 group.relations
            const targetWorldId = fromWorldId || toWorldId;
            const userId = fromUserId || toUserId;
            if (!targetWorldId || !userId) {
                skippedCount += 1;
                continue;
            }
            const bucket = localAddsByWorldId.get(targetWorldId) ?? [];
            bucket.push({
                id: `${generateId("relation")}_${i}`,
                fromCharacterId: fromNodeId,
                toCharacterId: toNodeId,
                label,
            });
            localAddsByWorldId.set(targetWorldId, bucket);
            const uSet = localUserIdsByWorldId.get(targetWorldId) ?? new Set<string>();
            uSet.add(userId);
            localUserIdsByWorldId.set(targetWorldId, uSet);
            existingPairs.add(pairKey);
        } else if (fromWorldId && toWorldId && fromWorldId === toWorldId) {
            // 同城角色对
            const bucket = localAddsByWorldId.get(fromWorldId) ?? [];
            bucket.push({
                id: `${generateId("relation")}_${i}`,
                fromCharacterId: fromNodeId,
                toCharacterId: toNodeId,
                label,
            });
            localAddsByWorldId.set(fromWorldId, bucket);
            existingPairs.add(pairKey);
        } else if (fromWorldId && toWorldId && fromWorldId !== toWorldId) {
            // 跨城角色对
            crossAdds.push({
                id: `${generateId("xrel")}_${i}`,
                fromCharacterId: fromNodeId,
                toCharacterId: toNodeId,
                label,
                crossWorld: true,
            });
            existingPairs.add(pairKey);
        } else {
            skippedCount += 1;
        }
    }

    let addedLocalCount = 0;
    if (localAddsByWorldId.size > 0) {
        const now = new Date().toISOString();
        const nextGroups = groups.map(group => {
            const additions = localAddsByWorldId.get(group.id);
            if (!additions || additions.length === 0) return group;
            addedLocalCount += additions.length;
            const extraUserIds = localUserIdsByWorldId.get(group.id);
            let nextUserIdentityIds = group.userIdentityIds;
            if (extraUserIds && extraUserIds.size > 0) {
                const existingUserNodes = new Set([
                    ...group.userIdentityIds,
                    ...Object.keys(group.userNodes || {}),
                ]);
                const toAddUsers = [...extraUserIds].filter(uid => !existingUserNodes.has(uid));
                if (toAddUsers.length > 0) {
                    nextUserIdentityIds = [...group.userIdentityIds, ...toAddUsers];
                }
            }
            const nextHiddenUserIds = extraUserIds && extraUserIds.size > 0
                ? (group.hiddenUserIdentityIds ?? []).filter(uid => !extraUserIds.has(uid))
                : group.hiddenUserIdentityIds;
            return {
                ...group,
                relations: [...group.relations, ...additions],
                userIdentityIds: nextUserIdentityIds,
                ...(nextHiddenUserIds && nextHiddenUserIds.length > 0
                    ? { hiddenUserIdentityIds: nextHiddenUserIds }
                    : { hiddenUserIdentityIds: undefined }),
                updatedAt: now,
            };
        });
        saveCharacterWorldGroups(nextGroups);
    }

    if (crossAdds.length > 0) {
        saveCrossWorldRelations([...crossRelations, ...crossAdds]);
    }

    return {
        addedLocalCount,
        addedCrossCount: crossAdds.length,
        skippedCount,
    };
}

export function listAllRelationsForWorld(worldId: string): {
    local: CharacterWorldRelation[];
    cross: CharacterWorldRelation[];
} {
    const groups = loadCharacterWorldGroups();
    const target = groups.find(g => g.id === worldId);
    const local = target?.relations ?? [];
    if (!target) return { local: [], cross: [] };

    const memberSet = new Set(target.memberIds);
    const cross = loadCrossWorldRelations().filter(rel =>
        memberSet.has(rel.fromCharacterId) || memberSet.has(rel.toCharacterId),
    );
    return { local, cross };
}

export function listAllRelationsForNode(nodeId: string): CharacterWorldRelation[] {
    const out: CharacterWorldRelation[] = [];
    const seen = new Set<string>();
    for (const group of loadCharacterWorldGroups()) {
        for (const rel of group.relations) {
            if (rel.fromCharacterId !== nodeId && rel.toCharacterId !== nodeId) continue;
            if (seen.has(rel.id)) continue;
            seen.add(rel.id);
            out.push(rel);
        }
    }
    for (const rel of loadCrossWorldRelations()) {
        if (rel.fromCharacterId !== nodeId && rel.toCharacterId !== nodeId) continue;
        if (seen.has(rel.id)) continue;
        seen.add(rel.id);
        out.push(rel);
    }
    return out;
}

/** 判定某角色在关系图中是否存在至少一条连线（含同城连线与跨城连线）。 */
export function hasAnyRelationInGraph(characterId: string): boolean {
    if (!characterId) return false;
    for (const group of loadCharacterWorldGroups()) {
        if (group.relations.some(r => r.fromCharacterId === characterId || r.toCharacterId === characterId)) {
            return true;
        }
    }
    return loadCrossWorldRelations().some(
        r => r.fromCharacterId === characterId || r.toCharacterId === characterId,
    );
}

// ── 阶段 D：城市之间距离等级（邻近 / 跨区域 / 远程） ─────────────────────────

function makeCityPairKey(worldIdA: string, worldIdB: string): string {
    return worldIdA <= worldIdB ? `${worldIdA}::${worldIdB}` : `${worldIdB}::${worldIdA}`;
}

function defaultDistanceForCityPair(worldIdA: string, worldIdB: string): CityDistanceLevel {
    const key = makeCityPairKey(worldIdA, worldIdB);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < key.length; i += 1) {
        h ^= key.charCodeAt(i);
        h = Math.imul(h, 16777619) >>> 0;
    }
    const levels: CityDistanceLevel[] = ["adjacent", "cross_region", "long_distance"];
    return levels[h % levels.length];
}

function loadCityDistanceMap(): Record<string, CityDistanceLevel> {
    if (!isBrowser()) return {};
    const raw = kvGet(CITY_DISTANCES_KEY);
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const result: Record<string, CityDistanceLevel> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (v === "adjacent" || v === "cross_region" || v === "long_distance") {
                result[k] = v;
            }
        }
        return result;
    } catch {
        return {};
    }
}

export function getCityDistanceLevel(worldIdA?: string | null, worldIdB?: string | null): CityDistanceLevel | "same" {
    if (!worldIdA || !worldIdB || worldIdA === worldIdB) return "same";
    const stored = loadCityDistanceMap()[makeCityPairKey(worldIdA, worldIdB)];
    return stored ?? defaultDistanceForCityPair(worldIdA, worldIdB);
}

/** 转为商城物流兼容的数值距离等级（1同城 / 2邻近 / 3跨区域 / 4远程）。 */
export function getCityDistanceShopLevel(worldIdA?: string | null, worldIdB?: string | null): 1 | 2 | 3 | 4 {
    const level = getCityDistanceLevel(worldIdA, worldIdB);
    if (level === "same") return 1;
    if (level === "adjacent") return 2;
    if (level === "cross_region") return 3;
    return 4;
}

export function setCityDistanceLevel(worldIdA: string, worldIdB: string, level: CityDistanceLevel): void {
    if (!isBrowser() || !worldIdA || !worldIdB || worldIdA === worldIdB) return;
    const map = loadCityDistanceMap();
    map[makeCityPairKey(worldIdA, worldIdB)] = level;
    kvSet(CITY_DISTANCES_KEY, JSON.stringify(map));
    dispatchUpdated();
}

export function listAllCityDistancePairs(): Array<{
    worldIdA: string;
    worldIdB: string;
    nameA: string;
    nameB: string;
    level: CityDistanceLevel;
    isCustom: boolean;
}> {
    const groups = loadCharacterWorldGroups();
    const map = loadCityDistanceMap();
    const out: Array<{
        worldIdA: string;
        worldIdB: string;
        nameA: string;
        nameB: string;
        level: CityDistanceLevel;
        isCustom: boolean;
    }> = [];
    for (let i = 0; i < groups.length; i += 1) {
        for (let j = i + 1; j < groups.length; j += 1) {
            const a = groups[i];
            const b = groups[j];
            const key = makeCityPairKey(a.id, b.id);
            const custom = map[key];
            out.push({
                worldIdA: a.id,
                worldIdB: b.id,
                nameA: getCharacterWorldDisplayName(a),
                nameB: getCharacterWorldDisplayName(b),
                level: custom ?? defaultDistanceForCityPair(a.id, b.id),
                isCustom: Boolean(custom),
            });
        }
    }
    return out;
}

// ── 阶段 D：可选规则设置（仅关系图连线角色出现在通讯录，默认关） ──────────────

const DEFAULT_WORLD_GRAPH_SETTINGS: WorldGraphSettings = {
    contactsRequireGraphRelation: false,
};

export function loadWorldGraphSettings(): WorldGraphSettings {
    if (!isBrowser()) return DEFAULT_WORLD_GRAPH_SETTINGS;
    const raw = kvGet(WORLD_GRAPH_SETTINGS_KEY);
    if (!raw) return DEFAULT_WORLD_GRAPH_SETTINGS;
    try {
        const parsed = JSON.parse(raw) as Partial<WorldGraphSettings>;
        return {
            contactsRequireGraphRelation: parsed?.contactsRequireGraphRelation === true,
        };
    } catch {
        return DEFAULT_WORLD_GRAPH_SETTINGS;
    }
}

export function saveWorldGraphSettings(patch: Partial<WorldGraphSettings>): WorldGraphSettings {
    const next: WorldGraphSettings = {
        ...loadWorldGraphSettings(),
        ...patch,
    };
    if (isBrowser()) {
        kvSet(WORLD_GRAPH_SETTINGS_KEY, JSON.stringify(next));
        window.dispatchEvent(new CustomEvent(WORLD_GRAPH_SETTINGS_UPDATED_EVENT, { detail: next }));
    }
    return next;
}

export function isContactsGraphRelationFilterEnabled(): boolean {
    return loadWorldGraphSettings().contactsRequireGraphRelation === true;
}

export function addCharacterWorldRelation(groupId: string, fromCharacterId: string, toCharacterId: string, label: string): void {
    const trimmedLabel = label.trim();
    if (!trimmedLabel || fromCharacterId === toCharacterId) return;
    const now = new Date().toISOString();
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group => {
        if (group.id !== groupId) return group;
        const memberSet = new Set([
            ...group.memberIds,
            ...loadUserIdentities().map(identity => getCharacterWorldUserNodeId(identity.id)),
        ]);
        if (!memberSet.has(fromCharacterId) || !memberSet.has(toCharacterId)) return group;
        return {
            ...group,
            relations: [
                ...group.relations,
                {
                    id: generateId("relation"),
                    fromCharacterId,
                    toCharacterId,
                    label: trimmedLabel,
                },
            ],
            updatedAt: now,
        };
    }));
}

export function addUserIdentityToCharacterWorld(groupId: string, identityId: string): void {
    const now = new Date().toISOString();
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group => {
        if (group.id !== groupId) return group;
        const wasHidden = Boolean(group.hiddenUserIdentityIds?.includes(identityId));
        const alreadyListed = group.userIdentityIds.includes(identityId);
        if (alreadyListed && !wasHidden && group.userNodes[identityId]) return group;
        const index = Object.keys(group.userNodes).length;
        const nextHidden = (group.hiddenUserIdentityIds ?? []).filter(id => id !== identityId);
        return {
            ...group,
            userIdentityIds: alreadyListed ? group.userIdentityIds : [...group.userIdentityIds, identityId],
            hiddenUserIdentityIds: nextHidden.length > 0 ? nextHidden : undefined,
            userNodes: {
                ...group.userNodes,
                [identityId]: group.userNodes[identityId] || {
                    canvasX: 70 + index * 150,
                    canvasY: 90 + (index % 2) * 180,
                    canvasRot: -3 + index * 2,
                    canvasZIndex: 180 + index,
                },
            },
            updatedAt: now,
        };
    }));
}

/**
 * 无损将用户卡片移出指定世界/城市看板：
 * - 仅解除该用户与当前世界看板的挂载、删除本画布坐标，并清理本画布上依赖此节点的悬空连线；
 * - 记录到本世界 hiddenUserIdentityIds，避免因同城角色绑定或默认兜底重新弹回，后续仍可随时重新加入；
 * - 严禁删除全局用户档案、小号数据、角色绑定及该用户名下的任何聊天记录、记忆或状态。
 */
export function removeUserIdentityFromCharacterWorld(groupId: string, identityId: string): void {
    if (!groupId || !identityId) return;
    const now = new Date().toISOString();
    const userNodeId = getCharacterWorldUserNodeId(identityId);
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group => {
        if (group.id !== groupId) return group;
        const nextUserIdentityIds = group.userIdentityIds.filter(id => id !== identityId);
        const nextHiddenUserIds = Array.from(new Set([...(group.hiddenUserIdentityIds ?? []), identityId]));
        const nextUserNodes = { ...group.userNodes };
        delete nextUserNodes[identityId];
        const nextRelations = group.relations.filter(
            relation => relation.fromCharacterId !== userNodeId && relation.toCharacterId !== userNodeId,
        );
        return {
            ...group,
            userIdentityIds: nextUserIdentityIds,
            hiddenUserIdentityIds: nextHiddenUserIds,
            userNodes: nextUserNodes,
            relations: nextRelations,
            updatedAt: now,
        };
    }));
}

export function updateCharacterWorldUserNodePosition(groupId: string, identityId: string, canvasX: number, canvasY: number): void {
    const now = new Date().toISOString();
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group => group.id === groupId ? {
        ...group,
        userNodes: {
            ...group.userNodes,
            [identityId]: {
                ...(group.userNodes[identityId] || { canvasRot: -3, canvasZIndex: 180 }),
                canvasX,
                canvasY,
            },
        },
        updatedAt: now,
    } : group));
}

export function deleteCharacterWorldRelation(groupId: string, relationId: string): void {
    const now = new Date().toISOString();
    saveCharacterWorldGroups(loadCharacterWorldGroups().map(group =>
        group.id === groupId
            ? { ...group, relations: group.relations.filter(relation => relation.id !== relationId), updatedAt: now }
            : group
    ));
}

export function getCharacterWorldGroupId(characterId: string): string | null {
    if (!characterId) return null;
    return getCharacterWorldsCacheEntry().memberToGroupId.get(characterId) ?? null;
}

export function getCharacterWorldGroup(characterId: string): CharacterWorldGroup | null {
    return loadCharacterWorldGroups().find(group => group.memberIds.includes(characterId)) ?? null;
}

export function areCharactersInSameWorld(firstCharacterId: string, secondCharacterId: string): boolean {
    if (!firstCharacterId || !secondCharacterId) return false;
    if (firstCharacterId === secondCharacterId) return true;
    const firstGroupId = getCharacterWorldGroupId(firstCharacterId);
    const secondGroupId = getCharacterWorldGroupId(secondCharacterId);
    return Boolean(firstGroupId && secondGroupId && firstGroupId === secondGroupId);
}

export function canCharacterSeeMomentPost(post: MomentPost, viewerCharacterId: string): boolean {
    if (post.authorType === "user") return post.visibility.includes(viewerCharacterId);
    if (post.authorId === viewerCharacterId) return true;
    return post.visibility.includes(viewerCharacterId) && areCharactersInSameWorld(post.authorId, viewerCharacterId);
}

export function isMomentRealCharacterAllowedForViewer(viewerCharacterId: string, targetCharacterId: string): boolean {
    return areCharactersInSameWorld(viewerCharacterId, targetCharacterId);
}

export function isMomentRealCharacterAllowedForPost(post: MomentPost, targetCharacterId: string, anchorCharacterId?: string): boolean {
    if (post.authorType === "character") {
        return areCharactersInSameWorld(post.authorId, targetCharacterId);
    }
    if (anchorCharacterId) {
        return areCharactersInSameWorld(anchorCharacterId, targetCharacterId);
    }
    return post.visibility.includes(targetCharacterId);
}

export function isMomentCommentVisibleToCharacter(post: MomentPost, comment: MomentComment, viewerCharacterId: string): boolean {
    if (!canCharacterSeeMomentPost(post, viewerCharacterId)) return false;

    if (comment.replyToAuthorType === "character" && comment.replyToAuthorId) {
        return areCharactersInSameWorld(viewerCharacterId, comment.replyToAuthorId);
    }

    if (comment.authorType === "user") return true;

    if (comment.authorType === "character" && !areCharactersInSameWorld(viewerCharacterId, comment.authorId)) {
        return false;
    }

    if (comment.authorType === "npc" && post.authorType === "character" && !areCharactersInSameWorld(viewerCharacterId, post.authorId)) {
        return false;
    }

    return true;
}

export function getVisibleMomentCommentsForCharacter(post: MomentPost, viewerCharacterId: string, comments: MomentComment[]): MomentComment[] {
    return comments.filter(comment => isMomentCommentVisibleToCharacter(post, comment, viewerCharacterId));
}

export function getVisibleMomentLikesForCharacter(post: MomentPost, viewerCharacterId: string, likes: MomentLike[]): MomentLike[] {
    if (!canCharacterSeeMomentPost(post, viewerCharacterId)) return [];
    return likes.filter(like => {
        if (like.authorType === "user") return true;
        if (like.authorType === "character") return areCharactersInSameWorld(viewerCharacterId, like.authorId);
        if (post.authorType === "character") return areCharactersInSameWorld(viewerCharacterId, post.authorId);
        return true;
    });
}

export function formatCharacterRelationsForPrompt(characterId: string, targetUserId?: string | null): string {
    const groups = loadCharacterWorldGroups();
    const group = groups.find(item => item.memberIds.includes(characterId)) ?? null;
    if (!group) return "";
    const crossRelations = loadCrossWorldRelations().filter(
        rel => rel.fromCharacterId === characterId || rel.toCharacterId === characterId,
    );
    const worldDescription = group.description.trim();
    const hasWorldSetup = groups.length > 1
        || group.id !== DEFAULT_CHARACTER_WORLD_ID
        || group.relations.length > 0
        || crossRelations.length > 0
        || Boolean(worldDescription);
    if (!hasWorldSetup) return "";

    const characters = loadCharacters();
    const identities = loadUserIdentities();
    const explicitRawUid = targetUserId ? extractRawUserId(targetUserId) : null;
    const userIdentity = (explicitRawUid
        ? identities.find(identity => identity.id === explicitRawUid)
        : null) || resolveUserIdentity(characterId);
    const userName = userIdentity?.name?.trim() || "用户";
    const nameById = new Map(characters.map(character => [character.id, character.name]));
    for (const identity of identities) {
        nameById.set(getCharacterWorldUserNodeId(identity.id), identity.name?.trim() || "用户");
    }
    const worldByCharId = new Map<string, CharacterWorldGroup>();
    for (const g of groups) {
        for (const mid of g.memberIds) worldByCharId.set(mid, g);
    }
    // 标注哪些同世界角色已是用户好友——供「推荐联系人」判断是否还需要发名片
    const contactIds = new Set(loadChatContacts().map(contact => contact.characterId));
    const memberNames = group.memberIds
        .map(memberId => {
            const name = nameById.get(memberId);
            if (!name) return null;
            return contactIds.has(memberId) ? `${name}（已是用户好友）` : name;
        })
        .filter((name): name is string => Boolean(name));

    const lines: string[] = [];
    const currentCityName = getCharacterWorldDisplayName(group);
    lines.push(`当前所在城市/世界：${currentCityName}。`);
    if (worldDescription) {
        lines.push(`城市/世界观描述：${worldDescription}`);
    }
    if (memberNames.length > 0 && (groups.length > 1 || group.id !== DEFAULT_CHARACTER_WORLD_ID || worldDescription)) {
        lines.push(`同城角色：${memberNames.join("、")}。`);
    }

    const currentUserId = userIdentity?.id ?? null;
    const charEntity = makeCharEntityId(characterId);
    const canIncludeRelation = (relation: CharacterWorldRelation): boolean => {
        // 阶段 B1 多用户隔离：涉及其他用户节点的关系边，按那位用户对该角色的隐私设置决定是否带入粗粒度关系事实
        const fromUid = getCharacterWorldUserIdentityId(relation.fromCharacterId);
        const toUid = getCharacterWorldUserIdentityId(relation.toCharacterId);
        const otherUids = [fromUid, toUid].filter((uid): uid is string => Boolean(uid && uid !== currentUserId));
        return !otherUids.some(uid => !resolvePrivacyPolicy(makeUserEntityId(uid), charEntity).shareCoarseRelationFacts);
    };

    for (const relation of group.relations) {
        if (!canIncludeRelation(relation)) continue;
        const fromName = nameById.get(relation.fromCharacterId);
        const toName = nameById.get(relation.toCharacterId);
        if (!fromName || !toName) continue;
        lines.push(`${fromName}是${toName}的${relation.label}。`);
    }

    // 阶段 D：跨城市关系连线（标注对方城市与距离等级）
    for (const relation of crossRelations) {
        if (!canIncludeRelation(relation)) continue;
        const fromName = nameById.get(relation.fromCharacterId);
        const toName = nameById.get(relation.toCharacterId);
        if (!fromName || !toName) continue;
        const otherId = relation.fromCharacterId === characterId ? relation.toCharacterId : relation.fromCharacterId;
        const otherWorld = worldByCharId.get(otherId);
        const cityNote = otherWorld && otherWorld.id !== group.id
            ? (() => {
                const dist = getCityDistanceLevel(group.id, otherWorld.id);
                const distLabel = dist === "same" ? "同城" : CITY_DISTANCE_LABELS[dist];
                return `（跨城：对方在${getCharacterWorldDisplayName(otherWorld)}，${distLabel}）`;
            })()
            : "（跨城关系）";
        lines.push(`${fromName}是${toName}的${relation.label}${cityNote}。`);
    }

    const allRelevantRelations = [...group.relations, ...crossRelations];
    const currentUserNodeId = userIdentity ? getCharacterWorldUserNodeId(userIdentity.id) : "";
    if (currentUserNodeId && allRelevantRelations.some(relation => relation.fromCharacterId === currentUserNodeId || relation.toCharacterId === currentUserNodeId)) {
        const identityDetails = [
            userIdentity?.gender ? `性别：${userIdentity.gender}` : "",
            userIdentity?.age ? `年龄：${userIdentity.age}` : "",
            userIdentity?.occupation ? `职业：${userIdentity.occupation}` : "",
            userIdentity?.bio?.trim() ? `简介：${userIdentity.bio.trim()}` : "",
            userIdentity?.customSettings?.trim() ? `补充设定：${userIdentity.customSettings.trim()}` : "",
        ].filter(Boolean).join("；");
        lines.push(`当前用户身份节点：${userName}${identityDetails ? `（${identityDetails}）` : ""}。`);
    }

    // 一跳视角简介：与 viewer 拉过线的角色（含跨城一跳），附上各自的简量人设，
    // 让 viewer 生成时「知道对方是谁」，避免对方在其口中/笔下 OOC。
    const characterById = new Map(characters.map(character => [character.id, character]));
    const counterpartIds = new Set<string>();
    for (const relation of allRelevantRelations) {
        if (relation.fromCharacterId === characterId) counterpartIds.add(relation.toCharacterId);
        else if (relation.toCharacterId === characterId) counterpartIds.add(relation.fromCharacterId);
    }
    const briefLines: string[] = [];
    for (const counterpartId of counterpartIds) {
        const counterpart = characterById.get(counterpartId);
        const brief = counterpart?.briefPersona?.trim();
        if (!counterpart || !brief) continue;
        briefLines.push(`- ${counterpart.name}：${brief}`);
    }
    if (briefLines.length > 0) {
        lines.push("与你有关系的角色简介（供你在提及、转述或与其互动时保持其人设一致）：");
        lines.push(...briefLines);
    }

    return lines.join("\n");
}
