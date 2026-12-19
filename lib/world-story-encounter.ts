import { getCharAccountId } from "./account-types";
import { validateAndApplyAiProposal } from "./account-transactions";
import { loadCharacters } from "./character-storage";
import { sendLLMRequest } from "./chat-engine";
import { resolveCohabitingUserPresence } from "./cohabitation-presence";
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
import {
  loadApiConfigs,
  loadBindingConfig,
  resolveBinding,
  resolveUserIdentity,
} from "./settings-storage";
import { publishWorldEvent } from "./world-event-bus";
import { enqueueWorldLlmTask, WorldQuotaExceededError } from "./world-llm-queue";
import {
  deriveMapPresenceSnapshot,
  recordNpcLinkageMemory,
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

const MAX_STORED_CARDS = 30;
const BURST_WINDOW_MINUTES = 35;
const BURST_MAX_COUNT = 3;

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

// ── 1. 事件卡存储 CRUD（上限 30 条） ──────────────────────────────────────────

export function loadWorldEncounterCards(): WorldEncounterCard[] {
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

function persistWorldEncounterCards(cards: WorldEncounterCard[]): void {
  if (typeof window === "undefined") return;
  const trimmed = cards.slice(0, MAX_STORED_CARDS);
  kvSet(WORLD_STORY_CARDS_KEY, JSON.stringify(trimmed));
  window.dispatchEvent(new CustomEvent(WORLD_STORY_CARDS_UPDATED_EVENT, { detail: { count: trimmed.length } }));
}

export function getUnreadWorldEncounterCount(): number {
  return loadWorldEncounterCards().filter(c => !c.read).length;
}

export function markWorldEncounterCardRead(cardId: string): void {
  const cards = loadWorldEncounterCards();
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

export function markAllWorldEncounterCardsRead(): void {
  const cards = loadWorldEncounterCards();
  if (!cards.some(c => !c.read)) return;
  persistWorldEncounterCards(cards.map(c => ({ ...c, read: true })));
}

/** 清理早于 cutoffMs 的世界偶遇卡片（cutoffMs = Infinity 表示清空）。 */
export function pruneWorldEncounterCardsBefore(cutoffMs: number): { cleared: number; remaining: number } {
  const cards = loadWorldEncounterCards();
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

// ── 2. 相遇候选检测（零 AI 调用，严格读日程派生位置 + 同世界隔离） ─────────────

export function detectWorldEncounterCandidates(options?: {
  now?: Date;
  targetWorldId?: string;
  focusUserPlace?: { atlasId: string; placeId: string; placeName?: string };
}): WorldEncounterCandidate[] {
  if (typeof window === "undefined") return [];
  const now = options?.now ?? new Date();
  const characters = loadCharacters();
  if (characters.length === 0) return [];

  const atlases: FacingAtlas[] = options?.targetWorldId
    ? loadFacingAtlases(options.targetWorldId)
    : loadAllFacingAtlases();
  if (atlases.length === 0) return [];

  const defaultUserIdentity = resolveUserIdentity();
  const defaultUserName = defaultUserIdentity?.name?.trim() || "你";
  const defaultUserLoc = options?.focusUserPlace ?? resolveUserCurrentMapLocation(defaultUserIdentity?.id ?? null);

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
    });

    // 按当前停留地点聚合实体（移动中的不判定点相遇）
    const byPlace = new Map<string, MapPresenceEntity[]>();
    for (const entity of presence.allEntities) {
      if (entity.isMoving || !entity.placeId) continue;
      const list = byPlace.get(entity.placeId) ?? [];
      list.push(entity);
      byPlace.set(entity.placeId, list);
    }

    const defaultUserPlaceIdInAtlas =
      defaultUserLoc && defaultUserLoc.atlasId === atlas.id && defaultUserLoc.placeId
        ? defaultUserLoc.placeId
        : (defaultUserIdentity?.id ? atlas.userPlaces[defaultUserIdentity.id] : atlas.userPlaces.default);

    for (const [placeId, members] of byPlace.entries()) {
      const place = rootPage.places.find(p => p.id === placeId);
      const placeName = place?.name || members[0]?.placeName || "某地";
      const eligibleChars = members.filter(m => m.kind === "character");
      const eligibleFixed = members.filter(m => m.kind === "fixed_npc" && m.canTriggerStory !== false);
      const eligibleMajor = members.filter(m => m.kind === "major_npc" && m.canTriggerStory !== false);

      // A1) 逐角色检查其对应「绑定/同居用户」是否在场（严守多用户隔离，不串其他用户）
      const matchedCharsWithBoundUser: Array<{ entity: MapPresenceEntity; userId: string | null; userName: string }> = [];
      for (const ch of eligibleChars) {
        const cohab = resolveCohabitingUserPresence(ch.id, now);
        const boundId = cohab.boundUserId;
        const boundName = cohab.boundUserName || defaultUserName;
        let boundUserHere = false;

        if (options?.focusUserPlace && options.focusUserPlace.atlasId === atlas.id && options.focusUserPlace.placeId === placeId) {
          // 显式指定当前聚焦地点时，仅在绑定用户与默认用户一致时匹配
          boundUserHere = !boundId || !defaultUserIdentity?.id || boundId === defaultUserIdentity.id;
        } else if (boundId) {
          const boundLoc = resolveUserCurrentMapLocation(boundId, ch.id);
          const boundPlaceId = boundLoc && boundLoc.atlasId === atlas.id && boundLoc.placeId
            ? boundLoc.placeId
            : atlas.userPlaces[boundId];
          boundUserHere = Boolean(boundPlaceId && boundPlaceId === placeId);
          // 同居且未外出时，若角色此刻位于家中地点，默认该绑定同居用户在场
          if (!boundUserHere && cohab.cohabiting && cohab.isHomeWithCharacter) {
            const isCharHome = Boolean(
              place?.homeCharacterIds?.includes(ch.id)
              || place?.category === "home"
              || ch.activityState === "home",
            );
            if (isCharHome) boundUserHere = true;
          }
        } else {
          boundUserHere = Boolean(defaultUserPlaceIdInAtlas && defaultUserPlaceIdInAtlas === placeId);
        }

        if (boundUserHere) {
          matchedCharsWithBoundUser.push({ entity: ch, userId: boundId, userName: boundName });
        }
      }

      if (matchedCharsWithBoundUser.length > 0) {
        // 按绑定用户分组，防止同一地点把不同用户的角色混进同一个相遇事件
        const firstUserId = matchedCharsWithBoundUser[0].userId;
        const firstUserName = matchedCharsWithBoundUser[0].userName;
        const picked = matchedCharsWithBoundUser
          .filter(item => item.userId === firstUserId)
          .slice(0, 2)
          .map(item => item.entity);
        const npcCompanion = eligibleMajor[0] ?? eligibleFixed[0];
        const group = npcCompanion ? [...picked, npcCompanion] : picked;
        const actorIds = group.map(g => g.id).sort();
        const key = `u:${atlas.id}:${placeId}:${firstUserId || "default"}:${actorIds.join(",")}`;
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
            actorNames: [firstUserName, ...group.map(g => g.name)],
            includesUser: true,
            primaryCharacterId: picked[0].id,
            npcIds: group.filter(g => g.kind !== "character").map(g => g.id),
            contextSummary: group.map(g => `${g.name}正在${g.activity}`).join("；"),
          });
        }
      } else if (defaultUserPlaceIdInAtlas && defaultUserPlaceIdInAtlas === placeId && eligibleFixed.length > 0) {
        const npc = eligibleFixed[0];
        const key = `uf:${atlas.id}:${placeId}:${npc.id}`;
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
            actorNames: [defaultUserName, npc.name],
            includesUser: true,
            npcIds: [npc.id],
            contextSummary: `${defaultUserName}在营业时段到访${placeName}，遇见${npc.name}（${npc.activity}）`,
          });
        }
      }

      // B) 同地点多个角色 / 角色与可触发剧情的 NPC 时间重叠相遇
      const charsHere = members.filter(m => m.kind === "character");
      const npcsHere = members.filter(m => m.kind !== "character" && m.canTriggerStory !== false);

      if (charsHere.length >= 2) {
        const pair = charsHere.slice(0, 2);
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
          });
        }
      } else if (charsHere.length === 1 && npcsHere.length >= 1) {
        const ch = charsHere[0];
        const npc = npcsHere[0];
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
          });
        }
      }
    }
  }

  // 有用户参与的相遇优先级略高于纯后台角色相遇
  candidates.sort((a, b) => Number(b.includesUser) - Number(a.includesUser));
  return candidates;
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

// ── 4. AI 生成剧情内容 + 严格「提议 → 代码校验」写回 ────────────────────────────

function resolveEncounterApiConfig(characterId?: string) {
  const bindings = loadBindingConfig();
  const apiConfigs = loadApiConfigs();
  const slot = resolveBinding(bindings, characterId, "story");
  if (slot.apiConfigId) {
    const found = apiConfigs.find(a => a.id === slot.apiConfigId);
    if (found) return found;
  }
  const chatSlot = resolveBinding(bindings, characterId, "chat");
  if (chatSlot.apiConfigId) {
    const found = apiConfigs.find(a => a.id === chatSlot.apiConfigId);
    if (found) return found;
  }
  return apiConfigs[0] ?? null;
}

function extractJsonObject(raw: string): unknown {
  const cleaned = raw.replace(/```(?:json)?\s*/gi, "").replace(/```/g, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function generateAndApplyEncounter(
  candidate: WorldEncounterCandidate,
  now: Date,
): Promise<WorldEncounterCard | null> {
  const apiConfig = resolveEncounterApiConfig(candidate.primaryCharacterId);
  if (!apiConfig) return null;

  const chars = loadCharacters();
  const charById = new Map(chars.map(c => [c.id, c]));
  const actorProfiles = candidate.actorIds
    .map(id => {
      const c = charById.get(id);
      if (!c) return "";
      const brief = (c.briefPersona || c.personality || c.persona || "").slice(0, 70);
      return `${c.name}(id=${c.id}): ${brief}`;
    })
    .filter(Boolean)
    .join("\n");

  const prompt = [
    `你是世界事件微剧情编剧。以下人物此刻在「${candidate.placeName}」自然相遇，请写一段简短、克制、有生活气息的偶遇小插曲（80~160字）。`,
    `【时间】${now.toLocaleString("zh-CN")}`,
    `【地点】${candidate.placeName}`,
    `【在场人物】${candidate.actorNames.join("、")}`,
    `【当前情境】${candidate.contextSummary}`,
    actorProfiles ? `【人物简述】\n${actorProfiles}` : "",
    `【输出要求】`,
    `1. 只写本场相遇经过，不替用户做重大人生决定，不虚构过长未来。`,
    `2. 以下可选提议字段若无真实发生一律填 null（均由代码严格校验，不合理会被丢弃）：`,
    `   - scheduleProposal: {characterId, activity, durationMinutes(10~30), availability("available"|"busy")}（仅当角色因相遇临时多待一会儿或改做某事时）`,
    `   - worldEvent: {type, summary(<=24字), industry?, company?, direction("up"|"down"|"neutral"), intensity(1|2|3)}（仅当发生值得记入世界动态的事时）`,
    `   - moneyProposal: {characterId, kind:"spend", amount(1~500正整数), title, category}（仅当角色偶遇请客/买了小物件时）`,
    `   - moodProposal: {characterId, pleasureDelta(-15~15), connectionDelta(-15~15)}`,
    `只输出严格 JSON：{"title":"4~14字标题","storyText":"80~160字偶遇片段","scheduleProposal":null,"worldEvent":null,"moneyProposal":null,"moodProposal":null}`,
  ].filter(Boolean).join("\n");

  let rawText = "";
  try {
    rawText = await enqueueWorldLlmTask({
      priority: "other",
      quotaKind: "other",
      label: `story_encounter:${candidate.placeName}`,
      run: () => sendLLMRequest(
        apiConfig,
        null,
        [{ role: "user", content: prompt }],
        [],
        { characterName: "世界偶遇", userName: "系统" },
        { appId: "story", appTags: ["story"], skipOutputRegex: true },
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
  const storyText = String(parsed?.storyText || "").trim().slice(0, 240);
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
      : (resolveUserIdentity()?.name?.trim() || "你");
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
    appliedEffects,
    read: false,
  };

  const existing = loadWorldEncounterCards();
  persistWorldEncounterCards([card, ...existing]);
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
