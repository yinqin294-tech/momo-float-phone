// lib/cohabitation-presence.ts
// 角色级绑定用户解析与同居在场/外出判定（严格多用户隔离，不读取全局当前操作用户）

import type { UserIdentity } from "@/components/settings/user-identity";
import { getCharacterWorldGroup } from "./character-world-storage";
import { loadChatMessages, loadChatSessions } from "./chat-storage";
import { resolveSessionOwnership } from "./data-access";
import { makeUserEntityId } from "./entity-id";
import {
  getUserBoundAtlas,
  loadAllFacingAtlases,
  loadFacingAtlases,
  loadUserMapBinding,
  mapCharacterResidence,
  mapPlace,
  type FacingAtlas,
  type MapPlace,
} from "./facing-map-storage";
import { loadCharacterLifeState } from "./life-engine-storage";
import { loadBindingConfig, loadUserIdentities } from "./settings-storage";

export type CohabitingUserPresence = {
  cohabiting: boolean;
  boundUser: UserIdentity | null;
  boundUserId: string | null;
  boundUserEntityId: string | null;
  boundUserName: string;
  /** 仅当 cohabiting=true 且该绑定用户未在聊天或地图明确外出时为 true */
  isHomeWithCharacter: boolean;
  awayReason?: "map" | "chat";
  awayLocation?: string;
  awaySnippet?: string;
};

const AWAY_LOOKBACK_MS = 18 * 3_600_000;

const HOME_PLACE_NAME_RE = /家|公寓|卧室|客厅|宿舍|住处|出租屋|住宅|小区|别墅|书房|主卧|客房|宅/;
const RETURN_HOME_MSG_RE = /(?:到家了|回家了|刚到家|回到家|在家呢|我在家|在家里|躺床上|回住处了|刚回住处|我回来了|刚回来)/;
const AWAY_MSG_RE = /(?:出门了|刚出门|已经出门|出去了|去上班|到公司了|在公司|在单位|在办公室|去学校|在学校|去上课|在教室|出差了|出差中|去出差|在外面|出去逛|去逛街|出去吃饭|聚餐中|回老家|坐高铁|坐飞机|上飞机了|在机场|在火车站|去外地|不在家|今晚不回|不回去了|去.{1,10}路上)/;
const NEGATED_AWAY_RE = /(?:没出门|不出门|没出去|不出去|没去上班|不去上班|没出差|不出差|没在外面|不会不在家)/;
const OTHER_SUBJECT_AWAY_RE = /(?:你|您|他|她|它|他们|她们|同事|朋友|老板).{0,6}(?:出门|出去|去上班|到公司|在公司|在单位|在办公室|去学校|在学校|去上课|在教室|出差|在外面|去逛街|出去吃饭|聚餐|回老家|坐高铁|坐飞机|在机场|在火车站|去外地|不在家|不回)/;
const NON_PRESENT_TENSE_RE = /(?:明天|后天|下周|下个月|周末|过两天|打算|计划|准备去|昨天|前天|上周|上次|之前|以前|曾经|如果|假如|要是)/;
const EXPLICIT_SELF_NOW_RE = /(?:我现在|我刚|我已经|我这会儿|我正|我还在)/;

function isSelfCurrentlyAwayMessage(text: string): boolean {
  if (!AWAY_MSG_RE.test(text) || NEGATED_AWAY_RE.test(text)) return false;
  // 排除明显询问/谈论他人的句子（如「你现在在公司吗？」）
  if (OTHER_SUBJECT_AWAY_RE.test(text) && !EXPLICIT_SELF_NOW_RE.test(text)) return false;
  if (/[？?]\s*$/.test(text) && !EXPLICIT_SELF_NOW_RE.test(text)) return false;
  // 排除过去/未来/假设语境（如「明天去上班」「昨天出去吃饭」），除非同句明确强调「我现在/我刚/我已经」
  if (NON_PRESENT_TENSE_RE.test(text) && !EXPLICIT_SELF_NOW_RE.test(text)) return false;
  return true;
}

function isSelfReturnHomeMessage(text: string): boolean {
  if (!RETURN_HOME_MSG_RE.test(text)) return false;
  if (/(?:你|您|他|她).{0,4}(?:到家|回家|在家|回来)/.test(text) && !/(?:我|咱)/.test(text)) return false;
  if (/[？?]\s*$/.test(text) && !/(?:我|咱)/.test(text)) return false;
  return true;
}

function isHomeLikePlace(place: Pick<MapPlace, "name" | "category" | "homeCharacterIds">, characterId: string): boolean {
  if (place.homeCharacterIds?.includes(characterId)) return true;
  if (place.category === "home" || place.category === "room") return true;
  return HOME_PLACE_NAME_RE.test(place.name || "");
}

function getCharacterAtlases(characterId: string): FacingAtlas[] {
  if (typeof window === "undefined") return [];
  const worldId = mapCharacterResidence(characterId) ?? getCharacterWorldGroup(characterId)?.id ?? characterId;
  const scoped = loadFacingAtlases(worldId);
  if (scoped.length > 0) return scoped;
  return loadAllFacingAtlases();
}

/**
 * 严格按「该角色自身的绑定配置」解析其绑定用户身份：
 * 优先级：角色 chat 覆盖 → 角色默认绑定 → 角色 calendar 覆盖 → 全局 chat 默认 → 全局默认 → 首个用户身份。
 * 绝不读取全局「当前操作用户」(getActiveUserId)，确保多用户彻底隔离。
 */
export function resolveCharacterBoundUserIdentity(characterId: string): UserIdentity | null {
  const identities = loadUserIdentities();
  if (identities.length === 0) return null;

  const byId = new Map(identities.map(u => [u.id, u]));
  const config = loadBindingConfig();
  const charBinding = config.characterBindings.find(b => b.characterId === characterId);

  const candidateIds = [
    charBinding?.appOverrides?.chat?.userIdentityId,
    charBinding?.defaults?.userIdentityId,
    charBinding?.appOverrides?.calendar?.userIdentityId,
    config.appDefaults?.chat?.userIdentityId,
    config.appDefaults?.calendar?.userIdentityId,
    config.globalDefaults?.userIdentityId,
  ];

  for (const id of candidateIds) {
    if (id && byId.has(id)) {
      return byId.get(id)!;
    }
  }
  return identities[0] ?? null;
}

/** 获取除该角色绑定用户外的其他用户姓名集合（用于在日程 companions 中拦截串户）。 */
export function listOtherUserIdentityNames(boundUserId: string | null): Set<string> {
  const names = new Set<string>();
  for (const identity of loadUserIdentities()) {
    if (boundUserId && identity.id === boundUserId) continue;
    const clean = identity.name?.trim();
    if (clean) names.add(clean);
  }
  return names;
}

/**
 * 检查指定绑定用户在地图侧是否处于明确外出状态：
 * - 严格只读取该 `boundUserId` 自己的定位，禁止回退 `.default`；
 * - 若未设置过地图定位，视为未外出（返回 null）；
 * - 若定位在明确非住处地点（且在近期或显式标注在地图上），判定为已外出。
 */
function detectUserAwayOnMap(
  characterId: string,
  boundUserId: string,
  nowMs: number,
): { away: boolean; locationName?: string; updatedAtMs?: number } {
  if (typeof window === "undefined") return { away: false };

  const binding = loadUserMapBinding();
  const snap = binding.currentPlaceByIdentity[boundUserId];
  if (snap) {
    const updatedMs = Date.parse(snap.updatedAt);
    const isFresh = Number.isFinite(updatedMs) && (nowMs - updatedMs) <= AWAY_LOOKBACK_MS;
    if (isFresh) {
      const atlas = snap.atlasId ? loadAllFacingAtlases().find(a => a.id === snap.atlasId) : undefined;
      const found = atlas && snap.placeId ? mapPlace(atlas, snap.placeId) : undefined;
      if (found) {
        if (isHomeLikePlace(found.place, characterId)) {
          return { away: false, updatedAtMs: updatedMs };
        }
        return { away: true, locationName: found.place.name, updatedAtMs: updatedMs };
      }
      if (snap.name && !HOME_PLACE_NAME_RE.test(snap.name)) {
        return { away: true, locationName: snap.name, updatedAtMs: updatedMs };
      }
      return { away: false, updatedAtMs: updatedMs };
    }
  }

  // 检查该用户自己绑定的地图与角色世界地图里的 userPlaces[boundUserId]（绝不回退 .default）
  const boundAtlas = getUserBoundAtlas(boundUserId);
  const charAtlases = getCharacterAtlases(characterId);
  const candidateAtlases = [boundAtlas, ...charAtlases].filter(
    (atlas, idx, arr): atlas is FacingAtlas => Boolean(atlas) && arr.findIndex(x => x?.id === atlas!.id) === idx,
  );

  for (const atlas of candidateAtlases) {
    const placeId = atlas.userPlaces?.[boundUserId];
    if (!placeId) continue;
    const found = mapPlace(atlas, placeId);
    if (!found) continue;
    if (isHomeLikePlace(found.place, characterId)) {
      return { away: false };
    }
    // 必须存在近 18 小时内的真实到访或近期地图更新记录，避免历史遗留定位把用户永久锁成「不在家」
    const recentVisit = [...(atlas.visits || [])]
      .reverse()
      .find(v => v.identityId === boundUserId && v.placeId === placeId);
    const visitMs = recentVisit ? Date.parse(recentVisit.at) : NaN;
    const atlasUpdatedMs = atlas.updatedAt ? Date.parse(atlas.updatedAt) : NaN;
    const effectiveMs = Number.isFinite(visitMs) ? visitMs : atlasUpdatedMs;
    if (!Number.isFinite(effectiveMs) || (nowMs - effectiveMs) > AWAY_LOOKBACK_MS) {
      continue;
    }
    return { away: true, locationName: found.place.name, updatedAtMs: effectiveMs };
  }

  return { away: false };
}

/**
 * 检查指定绑定用户在与该角色的专属私聊中，近期是否明确说过自己外出了（且之后未说到家/回家）。
 * 严格按 resolveSessionOwnership(session).ownerUserIds 隔离，绝不读取其他用户的聊天记录。
 */
function detectUserAwayInChat(
  characterId: string,
  boundUserEntityId: string,
  nowMs: number,
): { away: boolean; returnedHomeAtMs?: number; snippet?: string } {
  if (typeof window === "undefined") return { away: false };

  const sessions = loadChatSessions().filter(s => {
    if (s.isGroup || s.chatAccountId || s.contactId !== characterId) return false;
    const own = resolveSessionOwnership(s);
    return own.ownerUserIds.includes(boundUserEntityId);
  });
  if (sessions.length === 0) return { away: false };

  const recentUserMsgs: Array<{ timeMs: number; text: string }> = [];
  for (const session of sessions) {
    const msgs = loadChatMessages(session.id);
    for (let i = msgs.length - 1; i >= 0 && recentUserMsgs.length < 24; i -= 1) {
      const msg = msgs[i];
      if (msg.role !== "user") continue;
      if (msg.mediaType === "tool_notice" || msg.mediaType === "tool_result") continue;
      const t = Date.parse(msg.createdAt);
      if (!Number.isFinite(t) || t > nowMs || (nowMs - t) > AWAY_LOOKBACK_MS) continue;
      const text = (msg.content || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      recentUserMsgs.push({ timeMs: t, text });
    }
  }

  if (recentUserMsgs.length === 0) return { away: false };
  recentUserMsgs.sort((a, b) => b.timeMs - a.timeMs);

  for (const msg of recentUserMsgs.slice(0, 12)) {
    if (isSelfReturnHomeMessage(msg.text)) {
      return { away: false, returnedHomeAtMs: msg.timeMs };
    }
    if (isSelfCurrentlyAwayMessage(msg.text)) {
      return { away: true, snippet: msg.text.slice(0, 28) };
    }
  }
  return { away: false };
}

/**
 * 统一判定角色与其绑定同居用户当前的在场关系：
 * - 若未开启同居，返回 cohabiting=false；
 * - 若开启同居，仅检查「该角色对应的绑定用户」是否在聊天/地图中明确外出；
 * - 若聊天中明确说到家的时间晚于地图外出时间，以最新聊天状态为准判定已在家；
 * - 未明确外出时，默认该同居用户在角色家中在场（isHomeWithCharacter=true）。
 */
export function resolveCohabitingUserPresence(
  characterId: string,
  now = new Date(),
): CohabitingUserPresence {
  const lifeState = loadCharacterLifeState(characterId);
  const boundUser = resolveCharacterBoundUserIdentity(characterId);
  const boundUserId = boundUser?.id ?? null;
  const boundUserEntityId = boundUserId ? makeUserEntityId(boundUserId) : null;
  const boundUserName = boundUser?.name?.trim() || "用户";
  const cohabiting = Boolean(lifeState.profile?.cohabiting && boundUserId);

  if (!cohabiting || !boundUserId || !boundUserEntityId) {
    return {
      cohabiting: false,
      boundUser,
      boundUserId,
      boundUserEntityId,
      boundUserName,
      isHomeWithCharacter: false,
    };
  }

  const nowMs = now.getTime();
  const chatCheck = detectUserAwayInChat(characterId, boundUserEntityId, nowMs);
  if (chatCheck.away) {
    return {
      cohabiting: true,
      boundUser,
      boundUserId,
      boundUserEntityId,
      boundUserName,
      isHomeWithCharacter: false,
      awayReason: "chat",
      awaySnippet: chatCheck.snippet,
    };
  }

  const mapCheck = detectUserAwayOnMap(characterId, boundUserId, nowMs);
  const returnedHomeAfterMap = Boolean(
    chatCheck.returnedHomeAtMs
    && (!mapCheck.updatedAtMs || chatCheck.returnedHomeAtMs >= mapCheck.updatedAtMs),
  );
  if (mapCheck.away && !returnedHomeAfterMap) {
    return {
      cohabiting: true,
      boundUser,
      boundUserId,
      boundUserEntityId,
      boundUserName,
      isHomeWithCharacter: false,
      awayReason: "map",
      awayLocation: mapCheck.locationName,
    };
  }

  return {
    cohabiting: true,
    boundUser,
    boundUserId,
    boundUserEntityId,
    boundUserName,
    isHomeWithCharacter: true,
  };
}
