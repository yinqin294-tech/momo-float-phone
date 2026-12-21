import { jsonrepair } from "jsonrepair";
import type { UserIdentity } from "@/components/settings/user-identity";
import { getCharAccountId } from "./account-types";
import { validateAndApplyAiProposal } from "./account-transactions";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import {
  formatCharacterRelationsForPrompt,
  getCharacterWorldGroup,
  getCharacterWorldUserNodeId,
} from "./character-world-storage";
import { sendLLMRequest } from "./chat-engine";
import {
  getActiveUserId,
  getActiveUserIdentity,
} from "./chat-scope-storage";
import {
  resolveCharacterBoundUserIdentity,
  resolveCohabitingUserPresence,
} from "./cohabitation-presence";
import { getPromptTags, matchesActiveTags } from "./content-tag-utils";
import { makeUserEntityId } from "./entity-id";
import { resolveUserCurrentMapLocation } from "./facing-map-location";
import {
  loadAllFacingAtlases,
  loadFacingAtlases,
  type FacingAtlas,
} from "./facing-map-storage";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import {
  clampMoodAxis,
  loadCharacterLifeState,
  saveCharacterLifeState,
} from "./life-engine-storage";
import { applyOutputRegex } from "./llm-prompt-assembler";
import { MacroEngine, postProcessTrim } from "./macro-engine";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { loadMemoryConfig } from "./memory-storage";
import { prepareShortTermContext } from "./short-term-assembler";
import {
  loadApiConfigs,
  loadBindingConfig,
  loadPresets,
  loadRegexes,
  loadWorldBooks,
  resolveBinding,
} from "./settings-storage";
import type {
  ApiConfig,
  PresetConfig,
  RegexConfig,
  WorldBookConfig,
} from "./settings-types";
import { cleanStreamText } from "./stream-preview";
import { publishWorldEvent } from "./world-event-bus";
import { enqueueWorldLlmTask, WorldQuotaExceededError } from "./world-llm-queue";
import {
  deriveMapPresenceSnapshot,
  recordNpcLinkageMemory,
  resolveEffectiveNpcConfig,
  type MapPresenceEntity,
} from "./world-map-presence";
import { proposeScheduleChangeFromInteraction } from "./world-schedule-engine";
import { loadWorldScheduleSettings } from "./world-schedule-settings";
import type {
  WorldEncounterCandidate,
  WorldEncounterCard,
  WorldStoryRhythmMode,
} from "./world-schedule-types";

const WORLD_STORY_CARDS_KEY = "ai_phone_world_story_cards_v1";
const WORLD_STORY_RHYTHM_KEY = "ai_phone_world_story_rhythm_v1";
registerKvMigration(WORLD_STORY_CARDS_KEY);
registerKvMigration(WORLD_STORY_RHYTHM_KEY);

export const WORLD_STORY_ENCOUNTER_EVENT = "world-story-encounter-created";
export const WORLD_STORY_CARDS_UPDATED_EVENT = "world-story-cards-updated";
export const WORLD_STORY_OPEN_DRAWER_EVENT = "world-story-open-drawer";

const MAX_STORED_CARDS = 60;
const MAX_VISIBLE_CARDS_PER_USER = 30;
const BURST_WINDOW_MINUTES = 35;
const BURST_MAX_COUNT = 3;
const ENCOUNTER_APP_TAGS = ["facing", "world_encounter"];

type StoryRhythmState = {
  lastGlobalTriggerAtMs: number;
  lastCandidateAtMs: Record<string, number>;
  /** bursty 节奏：扎堆窗口截止时刻与本轮扎堆计数 */
  burstUntilMs: number;
  burstCount: number;
  /** bursty 节奏：扎堆结束后进入一段沉寂期，直到 quietUntilMs */
  quietUntilMs: number;
};

type RawStoryEncounterAiOutput = {
  title?: string;
  storyText?: string;
  scheduleProposal?: {
    characterId?: string;
    activity?: string;
    durationMinutes?: number;
    availability?: "available" | "busy" | "unreachable";
  } | null;
  worldEvent?: {
    type?: string;
    summary?: string;
    industry?: string;
    company?: string;
    direction?: "up" | "down" | "neutral";
    intensity?: number;
  } | null;
  moneyProposal?: {
    characterId?: string;
    kind?: "spend";
    amount?: number;
    title?: string;
    category?: string;
  } | null;
  moodProposal?: {
    characterId?: string;
    pleasureDelta?: number;
    connectionDelta?: number;
  } | null;
};

let encounterTickInFlight = false;

function loadRhythmState(): StoryRhythmState {
  const empty: StoryRhythmState = {
    lastGlobalTriggerAtMs: 0,
    lastCandidateAtMs: {},
    burstUntilMs: 0,
    burstCount: 0,
    quietUntilMs: 0,
  };
  if (typeof window === "undefined") return empty;
  try {
    const raw = kvGet(WORLD_STORY_RHYTHM_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<StoryRhythmState>;
    return {
      lastGlobalTriggerAtMs: Number(parsed.lastGlobalTriggerAtMs) || 0,
      lastCandidateAtMs: parsed.lastCandidateAtMs && typeof parsed.lastCandidateAtMs === "object"
        ? parsed.lastCandidateAtMs
        : {},
      burstUntilMs: Number(parsed.burstUntilMs) || 0,
      burstCount: Number(parsed.burstCount) || 0,
      quietUntilMs: Number(parsed.quietUntilMs) || 0,
    };
  } catch {
    return empty;
  }
}

function saveRhythmState(state: StoryRhythmState): void {
  if (typeof window === "undefined") return;
  const trimmedPairs = Object.entries(state.lastCandidateAtMs)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 40);
  kvSet(
    WORLD_STORY_RHYTHM_KEY,
    JSON.stringify({
      ...state,
      lastCandidateAtMs: Object.fromEntries(trimmedPairs),
    }),
  );
}

// ── 1. 事件卡存储 CRUD（多用户隔离 + 单用户上限 30 条） ─────────────────────────

function loadAllStoredWorldEncounterCards(): WorldEncounterCard[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(WORLD_STORY_CARDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((c): c is WorldEncounterCard => Boolean(c && typeof c === "object" && typeof (c as WorldEncounterCard).id === "string"));
  } catch {
    return [];
  }
}

/** 判定一张偶遇事件卡是否对指定操作用户可见（严守多用户隔离） */
export function isEncounterCardVisibleToUser(
  card: WorldEncounterCard,
  activeUserId: string | null = getActiveUserId(),
): boolean {
  if (!activeUserId) return true;
  if (card.ownerUserId) {
    return card.ownerUserId === activeUserId;
  }
  // 兼容旧卡片（未写入 ownerUserId）：按主角绑定的用户归属推断，避免把其他用户的角色偶遇串进当前列表
  if (card.primaryCharacterId) {
    const bound = resolveCharacterBoundUserIdentity(card.primaryCharacterId);
    if (bound?.id && bound.id !== activeUserId) {
      return false;
    }
  }
  return true;
}

export function loadWorldEncounterCards(options?: {
  userId?: string | null;
  includeAll?: boolean;
}): WorldEncounterCard[] {
  const all = loadAllStoredWorldEncounterCards();
  if (options?.includeAll) return all;
  const targetUserId = options?.userId !== undefined ? options.userId : getActiveUserId();
  return all
    .filter(card => isEncounterCardVisibleToUser(card, targetUserId))
    .slice(0, MAX_VISIBLE_CARDS_PER_USER);
}

function persistWorldEncounterCards(cards: WorldEncounterCard[]): void {
  if (typeof window === "undefined") return;
  const trimmed = cards.slice(0, MAX_STORED_CARDS);
  kvSet(WORLD_STORY_CARDS_KEY, JSON.stringify(trimmed));
  window.dispatchEvent(new CustomEvent(WORLD_STORY_CARDS_UPDATED_EVENT, { detail: { count: trimmed.length } }));
}

export function getUnreadWorldEncounterCount(userId?: string | null): number {
  return loadWorldEncounterCards({ userId }).filter(c => !c.read).length;
}

export function markWorldEncounterCardRead(cardId: string): void {
  const cards = loadAllStoredWorldEncounterCards();
  let changed = false;
  const next = cards.map(c => {
    if (c.id === cardId && !c.read) {
      changed = true;
      return { ...c, read: true };
    }
    return c;
  });
  if (changed) persistWorldEncounterCards(next);
}

export function markAllWorldEncounterCardsRead(userId?: string | null): void {
  const targetUserId = userId !== undefined ? userId : getActiveUserId();
  const cards = loadAllStoredWorldEncounterCards();
  let changed = false;
  const next = cards.map(c => {
    if (!c.read && isEncounterCardVisibleToUser(c, targetUserId)) {
      changed = true;
      return { ...c, read: true };
    }
    return c;
  });
  if (changed) persistWorldEncounterCards(next);
}

/** 清理早于 cutoffMs 的世界偶遇卡片（cutoffMs = Infinity 表示清空）。 */
export function pruneWorldEncounterCardsBefore(cutoffMs: number): { cleared: number; remaining: number } {
  const cards = loadAllStoredWorldEncounterCards();
  if (cards.length === 0) return { cleared: 0, remaining: 0 };
  if (!Number.isFinite(cutoffMs)) {
    persistWorldEncounterCards([]);
    return { cleared: cards.length, remaining: 0 };
  }
  const kept = cards.filter((card) => {
    const ts = Date.parse(card.createdAt || "");
    return Number.isFinite(ts) && ts >= cutoffMs;
  });
  const cleared = cards.length - kept.length;
  if (cleared > 0) persistWorldEncounterCards(kept);
  return { cleared, remaining: kept.length };
}

export function openWorldEncounterDrawer(cardId?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WORLD_STORY_OPEN_DRAWER_EVENT, { detail: { cardId } }));
}

// ── 2. 相遇候选检测（零 AI 调用，严格读日程派生位置 + 同世界隔离 + 多用户隔离） ───

const HOME_PLACE_NAME_RE = /家|公寓|卧室|客厅|宿舍|住处|出租屋|住宅|小区|别墅|书房|主卧|客房|宅/;

function isCharacterHomeLocation(
  place: { name?: string; category?: string; homeCharacterIds?: string[] } | undefined,
  entity: MapPresenceEntity,
): boolean {
  if (place?.homeCharacterIds?.includes(entity.id)) return true;
  if (place?.category === "home" || place?.category === "room") return true;
  if (entity.activityState === "home") return true;
  if (place?.name && HOME_PLACE_NAME_RE.test(place.name)) return true;
  return false;
}

/** 判断角色是否对当前操作用户可见（严守多用户隔离，不跨户泄露其他用户的角色偶遇） */
function isCharacterVisibleToActiveUser(characterId: string, activeUserId: string | null): boolean {
  if (!activeUserId) return true;
  const bound = resolveCharacterBoundUserIdentity(characterId);
  return !bound?.id || bound.id === activeUserId;
}

export function detectWorldEncounterCandidates(options?: {
  now?: Date;
  targetWorldId?: string;
  focusUserPlace?: { atlasId: string; placeId: string; placeName?: string };
  activeUserId?: string | null;
}): WorldEncounterCandidate[] {
  if (typeof window === "undefined") return [];
  const now = options?.now ?? new Date();
  const characters = loadCharacters();
  if (characters.length === 0) return [];

  const atlases: FacingAtlas[] = options?.targetWorldId
    ? loadFacingAtlases(options.targetWorldId)
    : loadAllFacingAtlases();
  if (atlases.length === 0) return [];

  const activeUser = getActiveUserIdentity();
  const activeUserId = options?.activeUserId !== undefined ? options.activeUserId : (activeUser?.id ?? null);
  const activeUserName = activeUser?.name?.trim() || "你";
  const activeUserLoc = options?.focusUserPlace ?? resolveUserCurrentMapLocation(activeUserId);

  const candidates: WorldEncounterCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const atlas of atlases) {
    if (atlas.isForeign) continue;
    const rootPage = atlas.pages[0];
    if (!rootPage || rootPage.places.length === 0) continue;

    // 复用阶段 B 的纯派生结果（严格同世界隔离、包含营业中固定 NPC 与随日程联动的主要 NPC，且不在候选扫描中写记忆）
    const presence = deriveMapPresenceSnapshot({
      atlas,
      page: rootPage,
      characters,
      now,
      recordNpcMemory: false,
      showNpcs: true,
    });

    // 按当前停留地点聚合实体（移动中的不判定点相遇）
    const byPlace = new Map<string, MapPresenceEntity[]>();
    for (const entity of presence.allEntities) {
      if (entity.isMoving || !entity.placeId) continue;
      const list = byPlace.get(entity.placeId) ?? [];
      list.push(entity);
      byPlace.set(entity.placeId, list);
    }

    const activeUserPlaceIdInAtlas =
      activeUserLoc && activeUserLoc.atlasId === atlas.id && activeUserLoc.placeId
        ? activeUserLoc.placeId
        : (activeUserId ? atlas.userPlaces[activeUserId] : atlas.userPlaces.default);

    for (const [placeId, members] of byPlace.entries()) {
      const place = rootPage.places.find(p => p.id === placeId);
      const placeName = place?.name || members[0]?.placeName || "某地";
      const visibleChars = members.filter(
        m => m.kind === "character" && isCharacterVisibleToActiveUser(m.id, activeUserId),
      );
      const eligibleFixed = members.filter(m => m.kind === "fixed_npc" && m.canTriggerStory !== false);
      const eligibleMajor = members.filter(
        m => m.kind === "major_npc"
          && m.canTriggerStory !== false
          && (!m.relatedCharacterId || isCharacterVisibleToActiveUser(m.relatedCharacterId, activeUserId)),
      );

      const userExplicitlyHere = Boolean(
        (options?.focusUserPlace && options.focusUserPlace.atlasId === atlas.id && options.focusUserPlace.placeId === placeId)
        || (activeUserPlaceIdInAtlas && activeUserPlaceIdInAtlas === placeId),
      );

      // A1) 当前操作用户与同地点角色的偶遇（排除同居住处无意义刷屏）
      const matchedCharsForActiveUser: MapPresenceEntity[] = [];
      for (const ch of visibleChars) {
        const cohab = resolveCohabitingUserPresence(ch.id, now);
        const boundId = cohab.boundUserId;
        // 严守多用户隔离：只为当前操作用户检测 user_char 偶遇
        if (activeUserId && boundId && boundId !== activeUserId) continue;

        const isCharHome = isCharacterHomeLocation(place, ch);
        // 核心规则：同居双方都在共同住处时，不算随机“偶遇”，彻底杜绝走廊刷屏占冷却
        if (cohab.cohabiting && isCharHome) {
          continue;
        }

        let userHereForChar = userExplicitlyHere;
        if (!userHereForChar && boundId && boundId === activeUserId) {
          const boundLoc = resolveUserCurrentMapLocation(boundId, ch.id);
          const boundPlaceId = boundLoc && boundLoc.atlasId === atlas.id && boundLoc.placeId
            ? boundLoc.placeId
            : atlas.userPlaces[boundId];
          userHereForChar = Boolean(boundPlaceId && boundPlaceId === placeId);
        }

        if (userHereForChar) {
          matchedCharsForActiveUser.push(ch);
        }
      }

      if (matchedCharsForActiveUser.length > 0) {
        const picked = matchedCharsForActiveUser.slice(0, 2);
        const npcCompanion = eligibleMajor[0] ?? eligibleFixed[0];
        const group = npcCompanion ? [...picked, npcCompanion] : picked;
        const actorIds = group.map(g => g.id).sort();
        const key = `u:${atlas.id}:${placeId}:${activeUserId || "default"}:${actorIds.join(",")}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          candidates.push({
            key,
            kind: "user_char",
            worldId: atlas.worldId,
            atlasId: atlas.id,
            placeId,
            placeName,
            actorIds,
            actorNames: [activeUserName, ...group.map(g => g.name)],
            includesUser: true,
            primaryCharacterId: picked[0].id,
            npcIds: group.filter(g => g.kind !== "character").map(g => g.id),
            contextSummary: group.map(g => `${g.name}正在${g.activity}`).join("；"),
            ownerUserId: activeUserId,
          });
        }
      }

      // A2) 当前操作用户到访营业中固定 NPC（不再被 user_char 的 else-if 吞掉）
      if (userExplicitlyHere && eligibleFixed.length > 0) {
        for (const npc of eligibleFixed.slice(0, 2)) {
          const key = `uf:${atlas.id}:${placeId}:${activeUserId || "default"}:${npc.id}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            candidates.push({
              key,
              kind: "user_fixed_npc",
              worldId: atlas.worldId,
              atlasId: atlas.id,
              placeId,
              placeName,
              actorIds: [npc.id],
              actorNames: [activeUserName, npc.name],
              includesUser: true,
              npcIds: [npc.id],
              contextSummary: `${activeUserName}在营业时段到访${placeName}，遇见${npc.name}（${npc.relationToChar ? `${npc.relationToChar}，` : ""}${npc.activity}）`,
              ownerUserId: activeUserId,
            });
          }
        }
      }

      // A3) 当前操作用户与同地点主要 NPC 偶遇（如遇到角色助理、家人、好友等；排除同居家中）
      if (userExplicitlyHere && eligibleMajor.length > 0) {
        for (const npc of eligibleMajor.slice(0, 2)) {
          const isHomePlace = place?.category === "home" || place?.category === "room";
          if (isHomePlace && npc.relatedCharacterId) {
            const relCohab = resolveCohabitingUserPresence(npc.relatedCharacterId, now);
            if (relCohab.cohabiting) continue;
          }
          const key = `um:${atlas.id}:${placeId}:${activeUserId || "default"}:${npc.id}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            candidates.push({
              key,
              kind: "user_major_npc",
              worldId: atlas.worldId,
              atlasId: atlas.id,
              placeId,
              placeName,
              actorIds: [npc.id],
              actorNames: [activeUserName, npc.name],
              includesUser: true,
              primaryCharacterId: npc.relatedCharacterId,
              npcIds: [npc.id],
              contextSummary: `${activeUserName}在${placeName}遇见${npc.name}（${npc.relatedCharacterName ? `${npc.relatedCharacterName}的${npc.relationToChar || "身边人"}，` : ""}${npc.activity}）`,
              ownerUserId: activeUserId,
            });
          }
        }
      }

      // B) 同地点多个当前用户可见角色 / 角色与可触发剧情的 NPC 时间重叠相遇
      const npcsHere = [...eligibleMajor, ...eligibleFixed];

      if (visibleChars.length >= 2) {
        const pair = visibleChars.slice(0, 2);
        const actorIds = pair.map(p => p.id).sort();
        const key = `cc:${atlas.id}:${placeId}:${actorIds.join(",")}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          candidates.push({
            key,
            kind: "char_char",
            worldId: atlas.worldId,
            atlasId: atlas.id,
            placeId,
            placeName,
            actorIds,
            actorNames: pair.map(p => p.name),
            includesUser: false,
            primaryCharacterId: pair[0].id,
            npcIds: [],
            contextSummary: pair.map(p => `${p.name}正在${p.activity}`).join("；"),
            ownerUserId: activeUserId,
          });
        }
      }

      if (visibleChars.length >= 1 && npcsHere.length >= 1) {
        const ch = visibleChars[0];
        const npc = npcsHere[0];
        // 若是同居或居家日常守候（home 规则 NPC 守在主角家里），不把在家碰见自家管家/家人当频繁外部偶遇刷屏；外部场所和固定店长正常触发
        const skipHomeRoutineNpc = npc.followRule === "home" && isCharacterHomeLocation(place, ch);
        if (!skipHomeRoutineNpc) {
          const actorIds = [ch.id, npc.id].sort();
          const key = `cn:${atlas.id}:${placeId}:${actorIds.join(",")}`;
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            candidates.push({
              key,
              kind: "char_npc",
              worldId: atlas.worldId,
              atlasId: atlas.id,
              placeId,
              placeName,
              actorIds,
              actorNames: [ch.name, npc.name],
              includesUser: false,
              primaryCharacterId: ch.id,
              npcIds: [npc.id],
              contextSummary: `${ch.name}（${ch.activity}）与${npc.name}（${npc.relationToChar ? `${npc.relationToChar}，` : ""}${npc.activity}）在${placeName}同处一地`,
              ownerUserId: activeUserId,
            });
          }
        }
      }
    }
  }

  // 公平权重排序：用户直接参与略优先，同时让 NPC 偶遇与角色偶遇按久未触发优先 + 轻微随机轮换，避免固定某一组垄断冷却
  const rhythm = loadRhythmState();
  const kindWeight: Record<WorldEncounterCandidate["kind"], number> = {
    user_char: 3.0,
    user_fixed_npc: 2.9,
    user_major_npc: 2.8,
    char_npc: 2.0,
    char_char: 1.9,
  };
  const scored = candidates.map(cand => {
    const lastAt = rhythm.lastCandidateAtMs[cand.key] ?? 0;
    const freshnessBonus = lastAt === 0 ? 1.2 : Math.min(1.0, (now.getTime() - lastAt) / (6 * 3_600_000));
    const jitter = Math.random() * 0.65;
    return { cand, score: (kindWeight[cand.kind] ?? 1.5) + freshnessBonus + jitter };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.map(item => item.cand);
}

// ── 3. 代码节奏、冷却与概率判定（支持扎堆与沉寂） ─────────────────────────────

function evaluateRhythmGate(
  candidate: WorldEncounterCandidate,
  rhythm: StoryRhythmState,
  nowMs: number,
  options: {
    baseProbability: number;
    cooldownMinutes: number;
    mode: WorldStoryRhythmMode;
    userTriggeredBoost?: boolean;
  },
): { allowed: boolean; effectiveProbability: number } {
  const globalCooldownMs = Math.max(5, options.cooldownMinutes) * 60_000;
  const pairCooldownMs = globalCooldownMs * 2;
  const lastPairAt = rhythm.lastCandidateAtMs[candidate.key] ?? 0;

  // 同组合候选冷却（避免同一对角色在同一地点反复刷屏）
  if (lastPairAt > 0 && nowMs - lastPairAt < pairCooldownMs) {
    return { allowed: false, effectiveProbability: 0 };
  }

  let effectiveCooldown = globalCooldownMs;
  let prob = options.baseProbability;

  if (options.mode === "quiet") {
    effectiveCooldown = globalCooldownMs * 2;
    prob *= 0.45;
  } else if (options.mode === "bursty") {
    if (nowMs < rhythm.quietUntilMs && !options.userTriggeredBoost) {
      // 沉寂期：大幅压低概率并延长冷却，营造“很久相安无事”的节奏
      effectiveCooldown = globalCooldownMs * 2.5;
      prob *= 0.25;
    } else if (nowMs < rhythm.burstUntilMs && rhythm.burstCount < BURST_MAX_COUNT) {
      // 扎堆活跃窗：冷却缩短为 35%，概率提升 1.7 倍
      effectiveCooldown = Math.max(4 * 60_000, globalCooldownMs * 0.35);
      prob = Math.min(0.95, prob * 1.7);
    }
  }

  // 用户主动前往新地点时给予轻微触发加成，但仍受冷却约束
  if (options.userTriggeredBoost) {
    effectiveCooldown = Math.min(effectiveCooldown, Math.max(3 * 60_000, globalCooldownMs * 0.4));
    prob = Math.min(0.92, prob * 1.45);
  }

  if (rhythm.lastGlobalTriggerAtMs > 0 && nowMs - rhythm.lastGlobalTriggerAtMs < effectiveCooldown) {
    return { allowed: false, effectiveProbability: 0 };
  }

  return { allowed: true, effectiveProbability: Math.max(0.05, Math.min(1, prob)) };
}

function advanceRhythmAfterTrigger(
  rhythm: StoryRhythmState,
  candidateKey: string,
  nowMs: number,
  mode: WorldStoryRhythmMode,
  cooldownMinutes: number,
): StoryRhythmState {
  const next: StoryRhythmState = {
    ...rhythm,
    lastGlobalTriggerAtMs: nowMs,
    lastCandidateAtMs: {
      ...rhythm.lastCandidateAtMs,
      [candidateKey]: nowMs,
    },
  };

  if (mode === "bursty") {
    if (nowMs < rhythm.burstUntilMs && rhythm.burstCount < BURST_MAX_COUNT) {
      next.burstCount = rhythm.burstCount + 1;
      if (next.burstCount >= BURST_MAX_COUNT) {
        // 扎堆够了：切入 3~5 倍冷却的沉寂窗口
        next.burstUntilMs = 0;
        next.quietUntilMs = nowMs + Math.max(120, cooldownMinutes * 4) * 60_000;
      }
    } else {
      // 35% 概率开启一段新的“扎堆窗”，否则保持常规节奏
      if (Math.random() < 0.35) {
        next.burstUntilMs = nowMs + BURST_WINDOW_MINUTES * 60_000;
        next.burstCount = 1;
        next.quietUntilMs = 0;
      } else {
        next.burstUntilMs = 0;
        next.burstCount = 0;
      }
    }
  }

  return next;
}

// ── 4. 配置绑定解析 + 紧凑上下文裁剪 + AI 生成剧情与写回 ─────────────────────

type EncounterBindingBundle = {
  apiConfig: ApiConfig;
  imageConfigId?: string;
  preset: PresetConfig | null;
  worldBooks: WorldBookConfig[];
  regexes: RegexConfig[];
  userIdentity: UserIdentity | null;
};

/**
 * 统一解析偶遇生成所需的配置绑定（严格收口至「面对面 (facing)」APP）：
 * 优先级：角色面对面覆盖 > 角色默认 > 面对面 APP 绑定 > 全局绑定；
 * 世界书由 resolveBinding 自动与全局叠加；
 * 用户身份严禁走 APP/全局兜底：含用户互动场景认当前操作用户，纯角色/NPC 后台场景只认角色显式绑定用户。
 */
function resolveEncounterBindingBundle(candidate: WorldEncounterCandidate): EncounterBindingBundle | null {
  const bindings = loadBindingConfig();
  const apiConfigs = loadApiConfigs();
  const presets = loadPresets();
  const allWorldBooks = loadWorldBooks();
  const allRegexes = loadRegexes();

  const slot = resolveBinding(bindings, candidate.primaryCharacterId, "facing");
  const apiConfig = (slot.apiConfigId
    ? apiConfigs.find(a => a.id === slot.apiConfigId) ?? null
    : null) ?? apiConfigs[0] ?? null;
  if (!apiConfig) return null;

  const preset = (slot.presetId ? presets.find(p => p.id === slot.presetId) : null)
    ?? presets.find(p => p.builtIn)
    ?? null;

  const wbIds = slot.worldBookIds ?? [];
  const worldBooks = wbIds.length > 0
    ? allWorldBooks.filter(wb => wbIds.includes(wb.id))
    : [];

  const regexIds = slot.regexIds ?? [];
  const regexes = regexIds.length > 0
    ? allRegexes.filter(r => regexIds.includes(r.id))
    : [];

  // 严格多用户隔离：用户参与的偶遇认当前操作用户；纯角色/NPC 后台偶遇只认主角显式绑定用户（绝不走 APP/全局兜底）
  const userIdentity = candidate.includesUser
    ? getActiveUserIdentity()
    : (candidate.primaryCharacterId ? resolveCharacterBoundUserIdentity(candidate.primaryCharacterId) : null);

  return {
    apiConfig,
    imageConfigId: slot.imageConfigId,
    preset,
    worldBooks,
    regexes,
    userIdentity,
  };
}

const SKIP_PRESET_FOR_JSON_RE = /(?:output_format|reply_format|chat_optional|account_proposal|status_region|tool|function_call|xml|json|segments|follow_up|bilingual|思维链|输出格式|状态栏|工具调用|消息气泡|分段标签|回复长度)/i;

/**
 * 从面对面绑定预设中分层提取提示词：
 * 1. scopedInstructions：精准命中「面对面 · 世界相遇」及「面对面 · 通用」的显式标签条目；
 * 2. styleGuidance：可选通用文风与防 OOC 条目（自动过滤聊天格式/工具协议，保护 JSON 输出并严控 Token）。
 */
function extractEncounterPresetSections(
  preset: PresetConfig | null,
  macroEngine: MacroEngine,
  options?: { maxScopedChars?: number; maxStyleChars?: number },
): { scopedInstructions: string; styleGuidance: string } {
  if (!preset || !Array.isArray(preset.prompts) || preset.prompts.length === 0) {
    return { scopedInstructions: "", styleGuidance: "" };
  }
  const maxScoped = options?.maxScopedChars ?? 1600;
  const maxStyle = options?.maxStyleChars ?? 700;
  const promptById = new Map(preset.prompts.map(p => [p.identifier, p]));
  const orderedEntries = Array.isArray(preset.prompt_order) && preset.prompt_order.length > 0
    ? preset.prompt_order
    : preset.prompts.map(p => ({ identifier: p.identifier, enabled: p.enabled !== false }));

  const scopedChunks: string[] = [];
  const styleChunks: string[] = [];
  let scopedLen = 0;
  let styleLen = 0;

  for (const orderEntry of orderedEntries) {
    if (orderEntry.enabled === false) continue;
    const p = promptById.get(orderEntry.identifier);
    if (!p || p.marker || p.enabled === false) continue;

    const entryTags = getPromptTags(p);
    if (entryTags.length > 0) {
      if (!matchesActiveTags(entryTags, ENCOUNTER_APP_TAGS)) continue;
      const expanded = postProcessTrim(macroEngine.expand(p.content || "")).replace(/\n{3,}/g, "\n\n").trim();
      if (!expanded) continue;
      const remaining = maxScoped - scopedLen;
      if (remaining <= 40) continue;
      const piece = expanded.length > remaining ? `${expanded.slice(0, remaining - 1)}…` : expanded;
      scopedChunks.push(piece);
      scopedLen += piece.length + 2;
      continue;
    }

    // 无标签通用条目：仅摘取安全文风/防OOC规则，过滤掉聊天格式与工具协议，防止干扰 JSON 输出
    const metaText = `${p.identifier} ${p.name || ""}`;
    if (SKIP_PRESET_FOR_JSON_RE.test(metaText)) continue;
    let expanded = postProcessTrim(macroEngine.expand(p.content || "")).trim();
    if (!expanded) continue;
    if (/\[状态值[:：]|<thinking>|\[转账[:：]|\[工具|segments.*dialogue/i.test(expanded)) continue;
    expanded = expanded.replace(/\n{3,}/g, "\n\n");

    const remaining = maxStyle - styleLen;
    if (remaining <= 40) continue;
    const piece = expanded.length > remaining ? `${expanded.slice(0, remaining - 1)}…` : expanded;
    styleChunks.push(piece);
    styleLen += piece.length + 1;
  }

  return {
    scopedInstructions: scopedChunks.join("\n\n").trim(),
    styleGuidance: styleChunks.join("\n").trim(),
  };
}

/** 按多用户隔离规则紧凑提取主角核心记忆、长期记忆与面对面近期记忆（严控 Token） */
async function extractCompactEncounterMemoryContext(
  characterId: string | undefined,
  activationText: string,
  targetUserId: string | null,
  maxChars = 750,
): Promise<string> {
  if (!characterId) return "";
  try {
    const memConfig = loadMemoryConfig();
    const prepared = prepareShortTermContext(characterId, "facing", {
      history: [],
      ...(targetUserId ? { targetUserId } : {}),
    });
    const [coreRes, longRes] = await Promise.all([
      retrieveCoreMemoriesForPrompt(characterId, memConfig, { targetUserId }).catch(() => []),
      retrieveMemoriesForPrompt(characterId, [activationText, prepared.wbActivationContext].filter(Boolean).join("\n"), memConfig, { targetUserId }).catch(() => []),
    ]);
    const coreText = formatCoreMemories(coreRes).trim();
    const longText = formatLongTermMemories(longRes).trim();
    const shortEvents = (prepared.unifiedRecentItems ?? [])
      .filter((item): item is Extract<typeof item, { kind: "event" }> => item.kind === "event" && Boolean(item.text?.trim()))
      .slice(-4)
      .map(item => item.text.replace(/\s+/g, " ").trim().slice(0, 100));

    const parts: string[] = [];
    if (coreText) parts.push(`核心记忆：${coreText.replace(/\s+/g, " ").slice(0, 260)}`);
    if (longText) parts.push(`相关长期记忆：${longText.replace(/\s+/g, " ").slice(0, 280)}`);
    if (shortEvents.length > 0) parts.push(`近期动态：${shortEvents.join("；").slice(0, 220)}`);
    const merged = parts.join("\n").trim();
    return merged.length > maxChars ? `${merged.slice(0, maxChars - 1)}…` : merged;
  } catch {
    return "";
  }
}

/** 按在场人物、地点与情境关键词，从绑定世界书中紧凑激活相关设定（严控 token） */
function extractCompactWorldBookContext(
  worldBooks: WorldBookConfig[],
  activationText: string,
  macroEngine: MacroEngine,
  maxChars = 800,
): string {
  if (!worldBooks.length) return "";
  const lowerAct = activationText.toLowerCase();
  const matchedEntries: Array<{ order: number; text: string }> = [];
  const seen = new Set<string>();

  for (const wb of worldBooks) {
    for (const entry of wb.entries ?? []) {
      if (entry.disable || !entry.content?.trim()) continue;
      let hit = Boolean(entry.constant);
      if (!hit && entry.key?.trim()) {
        const keys = entry.key.split(/[,，]/).map(k => k.trim()).filter(Boolean);
        for (const key of keys) {
          if (entry.use_regex) {
            try {
              if (new RegExp(key, "i").test(activationText)) {
                hit = true;
                break;
              }
            } catch {
              // ignore invalid regex
            }
          } else if (lowerAct.includes(key.toLowerCase())) {
            hit = true;
            break;
          }
        }
      }
      if (!hit) continue;
      const expanded = postProcessTrim(macroEngine.expand(entry.content)).replace(/\s+/g, " ").trim();
      if (!expanded || seen.has(expanded)) continue;
      seen.add(expanded);
      matchedEntries.push({
        order: Number(entry.insertion_order) || 100,
        text: expanded.slice(0, 220),
      });
    }
  }

  matchedEntries.sort((a, b) => a.order - b.order);
  const lines: string[] = [];
  let used = 0;
  for (const item of matchedEntries) {
    if (used + item.text.length > maxChars) {
      const left = maxChars - used;
      if (left > 50) lines.push(`- ${item.text.slice(0, left - 3)}…`);
      break;
    }
    lines.push(`- ${item.text}`);
    used += item.text.length + 3;
  }
  return lines.join("\n");
}

/** 构造在场人物之间的真实关系说明（读取关系网 + 同居状态，彻底消除“恋人写成客气邻居”的 OOC） */
function buildEncounterRelationshipContext(
  candidate: WorldEncounterCandidate,
  charById: Map<string, Character>,
  userIdentity: UserIdentity | null,
  now: Date,
): string {
  const lines: string[] = [];
  const userName = userIdentity?.name?.trim() || "你";
  const userNodeId = userIdentity?.id ? getCharacterWorldUserNodeId(userIdentity.id) : "";
  const seen = new Set<string>();

  const pushUnique = (line: string) => {
    const clean = line.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      lines.push(clean);
    }
  };

  for (const actorId of candidate.actorIds) {
    const actor = charById.get(actorId);
    if (!actor) continue;
    const npcCfg = resolveEffectiveNpcConfig(actor, charById);
    if (npcCfg?.enabled) {
      const relTarget = npcCfg.relatedCharacterId ? charById.get(npcCfg.relatedCharacterId) : undefined;
      if (relTarget && npcCfg.relationToChar) {
        pushUnique(`${actor.name}是${relTarget.name}的${npcCfg.relationToChar}（${npcCfg.npcKind === "fixed" ? "固定NPC" : "主要NPC"}）。`);
      } else if (npcCfg.relationToChar) {
        pushUnique(`${actor.name}的身份：${npcCfg.relationToChar}。`);
      }
    } else if (candidate.includesUser) {
      const cohab = resolveCohabitingUserPresence(actor.id, now);
      if (cohab.cohabiting && (!userIdentity?.id || cohab.boundUserId === userIdentity.id)) {
        pushUnique(`${actor.name}与${userName}目前是同居关系（亲密熟稔，绝不是客气疏离的陌生人或普通邻居）。`);
      }
    }

    // 读取世界关系图里与在场人物或当前用户直接相连的关系标签
    const group = getCharacterWorldGroup(actor.id);
    if (group) {
      for (const rel of group.relations) {
        const involvesActor = rel.fromCharacterId === actor.id || rel.toCharacterId === actor.id;
        if (!involvesActor) continue;
        const otherId = rel.fromCharacterId === actor.id ? rel.toCharacterId : rel.fromCharacterId;
        const otherIsPresent = candidate.actorIds.includes(otherId) || (candidate.includesUser && userNodeId && otherId === userNodeId);
        if (!otherIsPresent) continue;
        const fromName = rel.fromCharacterId === userNodeId ? userName : (charById.get(rel.fromCharacterId)?.name || "");
        const toName = rel.toCharacterId === userNodeId ? userName : (charById.get(rel.toCharacterId)?.name || "");
        if (fromName && toName) {
          pushUnique(`${fromName}是${toName}的「${rel.label}」。`);
        }
      }
    }
  }

  // 若主角存在关系网简述且上方仍较单薄，补充精简摘录（限 260 字）
  if (candidate.primaryCharacterId && lines.length < 3) {
    const formatted = formatCharacterRelationsForPrompt(candidate.primaryCharacterId, userIdentity?.id ?? null);
    if (formatted) {
      const compact = formatted
        .split("\n")
        .filter(l => /是.+的/.test(l))
        .slice(0, 4)
        .join(" ");
      if (compact) pushUnique(compact.slice(0, 260));
    }
  }

  return lines.slice(0, 6).join("\n");
}

function extractJsonObject(raw: string): unknown {
  const withoutThink = cleanStreamText(raw, {
    stripXmlTags: ["think", "thinking", "analysis", "reasoning"],
  }).trim();
  const cleaned = withoutThink.replace(/```(?:json)?\s*/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const slice = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    try {
      return JSON.parse(jsonrepair(slice));
    } catch {
      return null;
    }
  }
}

async function generateAndApplyEncounter(
  candidate: WorldEncounterCandidate,
  now: Date,
): Promise<WorldEncounterCard | null> {
  const bundle = resolveEncounterBindingBundle(candidate);
  if (!bundle) return null;

  const chars = loadCharacters();
  const charById = new Map(chars.map(c => [c.id, c]));
  const primaryChar = candidate.primaryCharacterId ? charById.get(candidate.primaryCharacterId) : charById.get(candidate.actorIds[0]);
  const userName = bundle.userIdentity?.name?.trim() || "你";
  const targetUserId = bundle.userIdentity?.id ? makeUserEntityId(bundle.userIdentity.id) : null;
  const macroEngine = new MacroEngine(primaryChar?.name || candidate.actorNames[0] || "角色", userName);

  const actorProfiles = candidate.actorIds
    .map(id => {
      const c = charById.get(id);
      if (!c) return "";
      const isNpc = candidate.npcIds.includes(id);
      const maxLen = isNpc ? 180 : 280;
      const parts = [
        c.personality?.trim() ? `性格/风格：${c.personality.trim().slice(0, 80)}` : "",
        c.briefPersona?.trim()
          ? `简述：${c.briefPersona.trim().slice(0, 160)}`
          : (c.persona?.trim() ? `设定：${c.persona.trim().slice(0, maxLen)}` : ""),
      ].filter(Boolean);
      const detail = parts.join("；").slice(0, maxLen);
      return `- ${c.name}(id=${c.id}${isNpc ? ", NPC" : ""})：${detail || "普通角色"}`;
    })
    .filter(Boolean)
    .join("\n");

  const userProfileLine = candidate.includesUser && bundle.userIdentity
    ? [
      bundle.userIdentity.name?.trim(),
      bundle.userIdentity.gender,
      bundle.userIdentity.occupation,
      bundle.userIdentity.bio?.trim()?.slice(0, 80),
    ].filter(Boolean).join(" / ").slice(0, 130)
    : "";

  const relationshipContext = buildEncounterRelationshipContext(candidate, charById, bundle.userIdentity, now);
  const { scopedInstructions, styleGuidance } = extractEncounterPresetSections(bundle.preset, macroEngine, {
    maxScopedChars: 1600,
    maxStyleChars: 700,
  });
  const activationText = [
    candidate.placeName,
    candidate.actorNames.join(" "),
    candidate.contextSummary,
    relationshipContext,
  ].filter(Boolean).join("\n");
  const worldBookContext = extractCompactWorldBookContext(bundle.worldBooks, activationText, macroEngine, 800);
  const memoryContext = await extractCompactEncounterMemoryContext(
    candidate.primaryCharacterId,
    activationText,
    targetUserId,
    750,
  );

  const systemSections = [
    scopedInstructions || `你是世界事件微剧情编剧，正在为「${candidate.placeName}」的一次自然相遇撰写偶遇事件卡（90~170字）。必须严格遵守在场人物的真实关系、人设与说话风格。`,
    styleGuidance ? `【绑定预设文风与防OOC规则（仅采纳文风与人设约束，输出格式仍严格服从下方 JSON 协议）】\n${styleGuidance}` : "",
    memoryContext ? `【角色相关记忆摘录】\n${memoryContext}` : "",
    worldBookContext ? `【相关世界书设定】\n${worldBookContext}` : "",
  ].filter(Boolean).join("\n\n");

  const userPrompt = [
    `【时间】${now.toLocaleString("zh-CN")}`,
    `【地点】${candidate.placeName}`,
    `【在场人物】${candidate.actorNames.join("、")}`,
    `【当前情境】${candidate.contextSummary}`,
    relationshipContext ? `【人物真实关系（严禁 OOC）】\n${relationshipContext}` : "",
    userProfileLine ? `【用户身份】${userProfileLine}` : "",
    actorProfiles ? `【在场人物人设与说话风格】\n${actorProfiles}` : "",
    // 最精简 JSON 结构防崩兜底：即使预设条目被关闭或改写，依然保证可解析的单层 JSON
    `【硬性 JSON 输出协议】严禁输出额外解释或标签，只输出严格合法 JSON（无触发的可选提议填 null；scheduleProposal.durationMinutes 限 10~30，worldEvent.intensity 限 1~3，moneyProposal.amount 限 1~500，moodProposal 增量限 -15~15）：`,
    `{"title":"4~14字标题","storyText":"90~170字偶遇片段","scheduleProposal":null,"worldEvent":null,"moneyProposal":null,"moodProposal":null}`,
  ].filter(Boolean).join("\n");

  let rawText = "";
  try {
    rawText = await enqueueWorldLlmTask({
      priority: "other",
      quotaKind: "other",
      label: `story_encounter:${candidate.placeName}`,
      run: () => sendLLMRequest(
        bundle.apiConfig,
        bundle.preset,
        [
          { role: "system", content: systemSections },
          { role: "user", content: userPrompt },
        ],
        [],
        { characterName: primaryChar?.name || "世界偶遇", userName },
        { appId: "facing", appTags: ENCOUNTER_APP_TAGS, skipOutputRegex: true },
      ),
    });
  } catch (err) {
    if (!(err instanceof WorldQuotaExceededError)) {
      console.warn("[WorldStoryEncounter] LLM generation failed:", err);
    }
    return null;
  }

  const parsed = extractJsonObject(rawText) as RawStoryEncounterAiOutput | null;
  const title = String(parsed?.title || "").trim().slice(0, 24);
  let storyText = String(parsed?.storyText || "").trim();
  if (storyText && bundle.regexes.length > 0) {
    try {
      const processed = applyOutputRegex(storyText, bundle.regexes, {
        macroEngine,
        activeTags: ENCOUNTER_APP_TAGS,
      }).trim();
      if (processed) storyText = processed;
    } catch {
      // 忽略异常正则，保留正文
    }
  }
  storyText = storyText.slice(0, 280);
  if (!title || !storyText) return null;

  const appliedEffects: string[] = [];

  // 写回 1：日程提议 → 走阶段 A 唯一时间线改日程入口（只改现在往后，绝不动过去）
  if (parsed?.scheduleProposal?.activity) {
    const targetCharId =
      parsed.scheduleProposal.characterId && candidate.actorIds.includes(parsed.scheduleProposal.characterId)
        ? parsed.scheduleProposal.characterId
        : candidate.primaryCharacterId;
    if (targetCharId && loadCharacterLifeState(targetCharId).enabled) {
      const dur = Math.max(10, Math.min(30, Math.round(Number(parsed.scheduleProposal.durationMinutes) || 15)));
      void proposeScheduleChangeFromInteraction({
        characterId: targetCharId,
        source: "story",
        activity: parsed.scheduleProposal.activity.trim().slice(0, 32),
        location: candidate.placeName,
        locationNodeId: `map:${candidate.atlasId}:${candidate.placeId}`,
        availability: parsed.scheduleProposal.availability === "busy" ? "busy" : "available",
        durationMinutes: dur,
        companions: candidate.actorNames.slice(0, 4),
        note: `偶遇剧情：${title}`,
      }, { immediate: true, now });
      appliedEffects.push(`已更新日程：${parsed.scheduleProposal.activity.trim().slice(0, 14)}`);
    }
  }

  // 写回 2：世界事件 → 强度限幅 1~3 后推入总线（自动供金融/提示词订阅）
  if (parsed?.worldEvent?.type && parsed.worldEvent.summary) {
    const rawInt = Math.round(Number(parsed.worldEvent.intensity));
    const intensity: 1 | 2 | 3 = rawInt >= 3 ? 3 : rawInt <= 1 ? 1 : 2;
    const ev = publishWorldEvent({
      actorId: candidate.primaryCharacterId || candidate.actorIds[0],
      actorName: candidate.actorNames[0],
      actorType: candidate.primaryCharacterId ? "character" : "npc",
      locationNodeId: `map:${candidate.atlasId}:${candidate.placeId}`,
      locationName: candidate.placeName,
      type: String(parsed.worldEvent.type).trim().slice(0, 24),
      summary: String(parsed.worldEvent.summary).trim().slice(0, 48),
      impact: parsed.worldEvent.company || parsed.worldEvent.industry
        ? {
          ...(parsed.worldEvent.industry ? { industry: String(parsed.worldEvent.industry).trim().slice(0, 20) } : {}),
          ...(parsed.worldEvent.company ? { company: String(parsed.worldEvent.company).trim().slice(0, 28) } : {}),
          direction: parsed.worldEvent.direction === "up" || parsed.worldEvent.direction === "down" ? parsed.worldEvent.direction : "neutral",
          intensity,
        }
        : undefined,
      source: "story",
      timestamp: now.toISOString(),
    });
    if (ev) {
      appliedEffects.push(`已记录世界事件：${ev.summary.slice(0, 16)}`);
    }
  }

  // 写回 3：金钱变动 → 一律走真实账户模块的「提议 → 代码校验」
  if (parsed?.moneyProposal && parsed.moneyProposal.kind === "spend") {
    const targetCharId =
      parsed.moneyProposal.characterId && candidate.actorIds.includes(parsed.moneyProposal.characterId)
        ? parsed.moneyProposal.characterId
        : candidate.primaryCharacterId;
    const amt = Math.round(Number(parsed.moneyProposal.amount));
    if (targetCharId && Number.isFinite(amt) && amt >= 1 && amt <= 500) {
      const checked = validateAndApplyAiProposal({
        kind: "spend",
        charAccountId: getCharAccountId(targetCharId),
        amount: amt,
        title: String(parsed.moneyProposal.title || title).trim().slice(0, 20),
        category: String(parsed.moneyProposal.category || "偶遇消费").trim().slice(0, 12),
      });
      if (checked.applied) {
        appliedEffects.push(`账户校验扣款 ¥${amt}`);
      }
    }
  }

  // 写回 4：心情/关系感微调（代码硬限幅 ±15）+ 参与 NPC 写入极简循环记忆
  if (parsed?.moodProposal) {
    const targetCharId =
      parsed.moodProposal.characterId && candidate.actorIds.includes(parsed.moodProposal.characterId)
        ? parsed.moodProposal.characterId
        : candidate.primaryCharacterId;
    if (targetCharId) {
      const life = loadCharacterLifeState(targetCharId);
      if (life.enabled) {
        const dp = Math.max(-15, Math.min(15, Math.round(Number(parsed.moodProposal.pleasureDelta) || 0)));
        const dc = Math.max(-15, Math.min(15, Math.round(Number(parsed.moodProposal.connectionDelta) || 0)));
        if (dp !== 0 || dc !== 0) {
          saveCharacterLifeState({
            ...life,
            mood: {
              ...life.mood,
              axes: {
                ...life.mood.axes,
                pleasure: clampMoodAxis(life.mood.axes.pleasure + dp),
                connection: clampMoodAxis(life.mood.axes.connection + dc),
              },
              updatedAt: now.toISOString(),
            },
          });
          appliedEffects.push(`关系与心情微调（愉悦${dp >= 0 ? `+${dp}` : dp} / 连接${dc >= 0 ? `+${dc}` : dc}）`);
        }
      }
    }
  }

  // 同步给参与偶遇的 NPC 写入极简循环记忆（零调用、低体积）
  for (const npcId of candidate.npcIds) {
    const npc = charById.get(npcId);
    const counterpartId = candidate.primaryCharacterId || "user";
    const counterpartName = candidate.primaryCharacterId
      ? (charById.get(candidate.primaryCharacterId)?.name || "对方")
      : (getActiveUserIdentity()?.name?.trim() || "你");
    if (npc) {
      recordNpcLinkageMemory({
        npcId: npc.id,
        npcName: npc.name,
        relatedCharacterId: counterpartId,
        relatedCharacterName: counterpartName,
        locationName: candidate.placeName,
        activity: title,
        now,
      });
    }
  }

  const card: WorldEncounterCard = {
    id: `wenc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    createdAt: now.toISOString(),
    worldId: candidate.worldId,
    atlasId: candidate.atlasId,
    placeId: candidate.placeId,
    placeName: candidate.placeName,
    kind: candidate.kind,
    title,
    storyText,
    actorIds: candidate.actorIds,
    actorNames: candidate.actorNames,
    includesUser: candidate.includesUser,
    primaryCharacterId: candidate.primaryCharacterId,
    ownerUserId: candidate.ownerUserId !== undefined ? candidate.ownerUserId : getActiveUserId(),
    appliedEffects,
    read: false,
  };

  const existingAll = loadAllStoredWorldEncounterCards();
  persistWorldEncounterCards([card, ...existingAll]);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(WORLD_STORY_ENCOUNTER_EVENT, { detail: card }));
  }
  return card;
}

// ── 5. 统一触发检查入口（前台定时 + 用户地图移动/定位时调用） ───────────────────

export async function evaluateWorldEncountersTick(options?: {
  now?: Date;
  targetWorldId?: string;
  focusUserPlace?: { atlasId: string; placeId: string; placeName?: string };
  userTriggeredBoost?: boolean;
}): Promise<{ candidateCount: number; triggeredCard: WorldEncounterCard | null }> {
  if (encounterTickInFlight) {
    return { candidateCount: 0, triggeredCard: null };
  }
  const settings = loadWorldScheduleSettings();
  if (!settings.storyEncounterEnabled) {
    return { candidateCount: 0, triggeredCard: null };
  }

  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const candidates = detectWorldEncounterCandidates({
    now,
    targetWorldId: options?.targetWorldId,
    focusUserPlace: options?.focusUserPlace,
  });
  if (candidates.length === 0) {
    return { candidateCount: 0, triggeredCard: null };
  }

  const rhythm = loadRhythmState();
  let chosen: WorldEncounterCandidate | null = null;
  for (const cand of candidates) {
    const gate = evaluateRhythmGate(cand, rhythm, nowMs, {
      baseProbability: settings.storyTriggerProbability,
      cooldownMinutes: settings.storyCooldownMinutes,
      mode: settings.storyRhythmMode,
      userTriggeredBoost: options?.userTriggeredBoost && cand.includesUser,
    });
    if (!gate.allowed) continue;
    if (Math.random() <= gate.effectiveProbability) {
      chosen = cand;
      break;
    }
  }

  if (!chosen) {
    return { candidateCount: candidates.length, triggeredCard: null };
  }

  encounterTickInFlight = true;
  try {
    const card = await generateAndApplyEncounter(chosen, now);
    if (card) {
      const nextRhythm = advanceRhythmAfterTrigger(
        rhythm,
        chosen.key,
        nowMs,
        settings.storyRhythmMode,
        settings.storyCooldownMinutes,
      );
      saveRhythmState(nextRhythm);
    }
    return { candidateCount: candidates.length, triggeredCard: card };
  } finally {
    encounterTickInFlight = false;
  }
}
