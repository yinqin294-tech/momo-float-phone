import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { getRealCalendarDayContext } from "./calendar-china";
import { isCalendarLinkedToApps, loadCalendarWeekPlan, loadOwnerCalendarPlans } from "./calendar-storage";
import { formatIsoDate, getWeekStartIso, sortScheduleItems, timeToMinutes } from "./calendar-utils";
import type { CalendarScheduleItem } from "./calendar-types";
import type {
  CharacterLifeState,
  LifeAvailability,
  LifeCommitment,
  LifeCommitmentKind,
  LifeCurrentStatus,
  LifeMilestone,
  LifeMilestoneCategory,
  LifeMilestoneTier,
  LifeMoodAxes,
  LifeMoodState,
  LifePlaceTag,
} from "./life-engine-types";
import {
  getScheduleMemoryStage,
  loadUpcomingReminders,
  pruneForgottenRoutineSchedules,
} from "./life-memory-bridge";
import { getAccountLifeEffectSummary } from "./account-settlement";
import { getCharAccountId } from "./account-types";
import { loadBindingConfig, loadUserIdentities } from "./settings-storage";
import {
  getActiveScheduleBlockAt,
  inferActivityState,
  resolveBlockTimeRangeMs,
} from "./world-timeline-query";

const LIFE_ENGINE_STORAGE_KEY = "ai_phone_life_engine_v1";
registerKvMigration(LIFE_ENGINE_STORAGE_KEY);

export const LIFE_ENGINE_UPDATED_EVENT = "life-engine-updated";

type PersistedLifeEngineStore = {
  byCharacterId: Record<string, CharacterLifeState>;
};

export function clampMoodAxis(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-100, Math.min(100, Math.round(value)));
}

export function clampDecayRate(value: number): number {
  if (!Number.isFinite(value)) return 0.08;
  return Math.max(0.02, Math.min(0.28, Number(value.toFixed(3))));
}

export function createDefaultLifeState(characterId: string): CharacterLifeState {
  const now = new Date().toISOString();
  return {
    characterId,
    enabled: true,
    blockReplyWhenUnreachable: true,
    lastSimulatedAt: null,
    profile: {
      inferred: false,
      roleSummary: "",
      rhythmHint: "",
      wealthTier: "comfortable",
      schoolBreakMode: "auto",
      inferredSchoolBreakAffected: false,
      cohabiting: false,
    },
    mood: {
      axes: { pleasure: 12, energy: 10, stability: 15, connection: 10 },
      baseline: { pleasure: 10, energy: 10, stability: 15, connection: 8 },
      decayRatePerHour: { pleasure: 0.1, energy: 0.12, stability: 0.07, connection: 0.06 },
      description: "状态平稳，正在按自己的节奏过日子。",
      updatedAt: now,
    },
    currentStatus: null,
    pendingAnchors: [],
    ongoingEvent: null,
    recentSuddenEventTitles: [],
    lifeImprints: [],
    chatDeclaredSituations: [],
    placePool: [],
    dislikedPlaces: [],
    temporaryTrip: null,
    commitments: [],
    unreachableNotice: { pendingCount: 0 },
    milestones: [],
    autoPromoteMajorToMemory: true,
    autoForgetRoutineAfter7Days: true,
    updatedAt: now,
  };
}

function loadStore(): PersistedLifeEngineStore {
  if (typeof window === "undefined") return { byCharacterId: {} };
  try {
    const raw = kvGet(LIFE_ENGINE_STORAGE_KEY);
    if (!raw) return { byCharacterId: {} };
    const parsed = JSON.parse(raw) as Partial<PersistedLifeEngineStore>;
    return {
      byCharacterId: parsed.byCharacterId && typeof parsed.byCharacterId === "object"
        ? parsed.byCharacterId
        : {},
    };
  } catch {
    return { byCharacterId: {} };
  }
}

function saveStore(store: PersistedLifeEngineStore, characterId?: string): void {
  if (typeof window === "undefined") return;
  kvSet(LIFE_ENGINE_STORAGE_KEY, JSON.stringify(store));
  window.dispatchEvent(new CustomEvent(LIFE_ENGINE_UPDATED_EVENT, { detail: { characterId } }));
}

export function loadCharacterLifeState(characterId: string): CharacterLifeState {
  const store = loadStore();
  const saved = store.byCharacterId[characterId];
  const base = createDefaultLifeState(characterId);
  if (!saved) return base;
  return {
    ...base,
    ...saved,
    characterId,
    profile: { ...base.profile, ...(saved.profile || {}) },
    mood: {
      ...base.mood,
      ...(saved.mood || {}),
      axes: { ...base.mood.axes, ...(saved.mood?.axes || {}) },
      baseline: { ...base.mood.baseline, ...(saved.mood?.baseline || {}) },
      decayRatePerHour: { ...base.mood.decayRatePerHour, ...(saved.mood?.decayRatePerHour || {}) },
    },
    pendingAnchors: Array.isArray(saved.pendingAnchors) ? saved.pendingAnchors : [],
    recentSuddenEventTitles: Array.isArray(saved.recentSuddenEventTitles) ? saved.recentSuddenEventTitles : [],
    lifeImprints: Array.isArray(saved.lifeImprints) ? saved.lifeImprints.slice(0, 5) : [],
    chatDeclaredSituations: Array.isArray(saved.chatDeclaredSituations) ? saved.chatDeclaredSituations.slice(-5) : [],
    placePool: Array.isArray(saved.placePool) ? saved.placePool : [],
    dislikedPlaces: Array.isArray(saved.dislikedPlaces) ? saved.dislikedPlaces : [],
    commitments: Array.isArray(saved.commitments) ? saved.commitments : [],
    unreachableNotice: {
      ...base.unreachableNotice,
      ...(saved.unreachableNotice || {}),
    },
    milestones: Array.isArray(saved.milestones) ? saved.milestones : [],
    autoPromoteMajorToMemory: saved.autoPromoteMajorToMemory !== false,
    autoForgetRoutineAfter7Days: saved.autoForgetRoutineAfter7Days !== false,
  };
}

export function listAllLifeStateCharacterIds(): string[] {
  return Object.keys(loadStore().byCharacterId);
}

export function hasCharacterLifeState(characterId: string): boolean {
  const store = loadStore();
  return Boolean(store.byCharacterId[characterId]?.lastSimulatedAt || store.byCharacterId[characterId]?.currentStatus);
}

export function saveCharacterLifeState(state: CharacterLifeState): CharacterLifeState {
  const store = loadStore();
  const normalized: CharacterLifeState = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  store.byCharacterId[state.characterId] = normalized;
  saveStore(store, state.characterId);
  return normalized;
}

export function updateCharacterLifeState(
  characterId: string,
  updater: (current: CharacterLifeState) => CharacterLifeState,
): CharacterLifeState {
  const current = loadCharacterLifeState(characterId);
  const next = updater(current);
  return saveCharacterLifeState(next);
}

/**
 * 四轴心情自然衰减：随时间按各自速率平滑回归性格基线。
 */
export function applyMoodDecay(mood: LifeMoodState, now = new Date()): LifeMoodAxes {
  const updatedMs = new Date(mood.updatedAt).getTime();
  if (!Number.isFinite(updatedMs)) return { ...mood.axes };
  const elapsedHours = Math.max(0, (now.getTime() - updatedMs) / 3600_000);
  if (elapsedHours < 0.05) return { ...mood.axes };

  const decayAxis = (current: number, baseline: number, ratePerHour: number): number => {
    const factor = Math.exp(-clampDecayRate(ratePerHour) * elapsedHours);
    return clampMoodAxis(baseline + (current - baseline) * factor);
  };

  return {
    pleasure: decayAxis(mood.axes.pleasure, mood.baseline.pleasure, mood.decayRatePerHour.pleasure),
    energy: decayAxis(mood.axes.energy, mood.baseline.energy, mood.decayRatePerHour.energy),
    stability: decayAxis(mood.axes.stability, mood.baseline.stability, mood.decayRatePerHour.stability),
    connection: decayAxis(mood.axes.connection, mood.baseline.connection, mood.decayRatePerHour.connection),
  };
}

export function isSchoolBreakEffectiveForCharacter(state: CharacterLifeState): boolean {
  if (state.profile.schoolBreakMode === "on") return true;
  if (state.profile.schoolBreakMode === "off") return false;
  return Boolean(state.profile.inferredSchoolBreakAffected);
}

export function formatAvailabilityLabel(availability: LifeAvailability | undefined): string {
  if (availability === "unreachable") return "暂不可触达";
  if (availability === "busy") return "忙碌中";
  return "在线可聊";
}

/**
 * 结合预计结束时间解析当前生效的状态。
 * 若处于不可触达状态但已过 expectedEndAt，则自动恢复为 available（可选落库，并记录刚刚恢复的语境）。
 */
function deriveLifeStatusFromScheduleBlock(
  characterId: string,
  now: Date,
): LifeCurrentStatus | null {
  const active = getActiveScheduleBlockAt(characterId, now);
  if (!active) return null;
  const range = resolveBlockTimeRangeMs(active);
  const activityState = inferActivityState(active);
  const availability: LifeAvailability = active.availability
    ?? (activityState === "sleeping" ? "unreachable" : activityState === "working" ? "busy" : "available");
  // 严格道路名规则：移动中只有存在真实道路名时才保留 location，否则留空，绝不拼造「前往xx路上」写入地点
  const location = activityState === "moving"
    ? (active.location?.trim() || "")
    : (active.location || "");
  return {
    activity: active.title,
    location,
    availability,
    reason: availability === "available" ? "" : active.title,
    emoji: active.emoji,
    startedAt: range ? new Date(range.startMs).toISOString() : (active.startAt || now.toISOString()),
    expectedEndAt: range ? new Date(range.endMs).toISOString() : active.endAt,
    source: active.blockSource === "chat_change" || active.blockSource === "story" ? "chat_decision" : "simulation",
  };
}

export function resolveEffectiveCurrentStatus(
  state: CharacterLifeState,
  now = new Date(),
  options?: { persistAutoRecovery?: boolean },
): {
  status: LifeCurrentStatus | null;
  autoRecovered: boolean;
} {
  // 唯一时间线原则：开启生活系统的角色，当前状态优先由「日程 + 当前时间」实时派生
  if (state.enabled) {
    const derived = deriveLifeStatusFromScheduleBlock(state.characterId, now);
    if (derived) {
      if (derived.availability === "unreachable") {
        const bypassUntilMs = state.unreachableNotice.bypassUntil
          ? new Date(state.unreachableNotice.bypassUntil).getTime()
          : NaN;
        const bypassActivity = state.unreachableNotice.bypassActivity;
        const isManualBypassActive =
          Number.isFinite(bypassUntilMs) &&
          now.getTime() < bypassUntilMs &&
          (!bypassActivity || bypassActivity === derived.activity);
        if (isManualBypassActive) {
          return {
            status: {
              ...derived,
              availability: "available",
              reason: "",
              expectedEndAt: undefined,
            },
            autoRecovered: false,
          };
        }
      }

      const cur = state.currentStatus;
      // 若之前标记为不可触达，而时间线已自然切到可触达块，则触发一次自动恢复语境清算
      if (cur?.availability === "unreachable" && derived.availability !== "unreachable") {
        if (options?.persistAutoRecovery) {
          const missed = state.unreachableNotice.pendingCount || 0;
          saveCharacterLifeState({
            ...state,
            currentStatus: derived,
            unreachableNotice: {
              pendingCount: 0,
              pendingSince: undefined,
              bypassUntil: undefined,
              bypassActivity: undefined,
              justRecoveredContext: missed > 0
                ? {
                  activity: cur.activity,
                  location: cur.location,
                  reason: cur.reason,
                  missedCount: missed,
                  recoveredAt: now.toISOString(),
                }
                : state.unreachableNotice.justRecoveredContext,
            },
          });
        }
        return { status: derived, autoRecovered: true };
      }
      return { status: derived, autoRecovered: false };
    }
  }

  const cur = state.currentStatus;
  if (!cur) return { status: null, autoRecovered: false };
  if (cur.availability === "unreachable") {
    const endMs = cur.expectedEndAt ? new Date(cur.expectedEndAt).getTime() : NaN;
    const startedMs = cur.startedAt ? new Date(cur.startedAt).getTime() : NaN;
    const STALE_UNREACHABLE_FALLBACK_MS = 12 * 3600_000;
    const isExpiredByEnd = Number.isFinite(endMs) && now.getTime() >= endMs;
    // 兜底：若历史状态缺 expectedEndAt 且 startedAt 距今超 12 小时，自动解除不可触达，避免主动消息永久卡死
    const isExpiredByStaleStart = !cur.expectedEndAt
      && Number.isFinite(startedMs)
      && (now.getTime() - startedMs) >= STALE_UNREACHABLE_FALLBACK_MS;
    if (isExpiredByEnd || isExpiredByStaleStart) {
      const recoveredStatus: LifeCurrentStatus = {
        ...cur,
        availability: "available",
        reason: "",
        expectedEndAt: undefined,
      };
      if (options?.persistAutoRecovery) {
        const missed = state.unreachableNotice.pendingCount || 0;
        saveCharacterLifeState({
          ...state,
          currentStatus: recoveredStatus,
          unreachableNotice: {
            pendingCount: 0,
            pendingSince: undefined,
            justRecoveredContext: missed > 0
              ? {
                activity: cur.activity,
                location: cur.location,
                reason: cur.reason,
                missedCount: missed,
                recoveredAt: now.toISOString(),
              }
              : state.unreachableNotice.justRecoveredContext,
          },
        });
      }
      return { status: recoveredStatus, autoRecovered: true };
    }
  }
  return { status: cur, autoRecovered: false };
}

/**
 * 判断当前在聊天里是否应该暂缓回复（仅当：全局联动开启 + 角色引擎开启 + 暂缓开关开启 + 状态确实为 unreachable）。
 */
export function getActiveUnreachableBlock(
  characterId: string,
  now = new Date(),
): {
  blocked: boolean;
  status: LifeCurrentStatus | null;
  pendingCount: number;
} {
  if (!isCalendarLinkedToApps()) {
    return { blocked: false, status: null, pendingCount: 0 };
  }
  const state = loadCharacterLifeState(characterId);
  if (!state.enabled || !state.blockReplyWhenUnreachable) {
    return { blocked: false, status: state.currentStatus, pendingCount: 0 };
  }
  const { status } = resolveEffectiveCurrentStatus(state, now, { persistAutoRecovery: true });
  if (status?.availability === "unreachable") {
    return {
      blocked: true,
      status,
      pendingCount: state.unreachableNotice.pendingCount || 0,
    };
  }
  return { blocked: false, status, pendingCount: 0 };
}

/**
 * 判断角色在指定时刻是否因「不可触达 / 睡觉」而不应发出主动消息（追问、冷场重连、定时唤醒、经期关心及对应离线预约）。
 * 仅在全局日历联动开启、角色生活引擎开启且启用「不可触达时暂缓」时生效；
 * 若用户对当前时段点击了「跳过等待」（bypassUntil 有效），则不拦截。
 */
export function getProactiveScheduleBlock(
  characterId: string,
  at = new Date(),
): {
  blocked: boolean;
  untilMs: number | null;
  reason?: string;
} {
  if (!isCalendarLinkedToApps()) {
    return { blocked: false, untilMs: null };
  }
  const state = loadCharacterLifeState(characterId);
  if (!state.enabled || !state.blockReplyWhenUnreachable) {
    return { blocked: false, untilMs: null };
  }
  const atMs = at.getTime();
  const isNearNow = Math.abs(atMs - Date.now()) < 60_000;
  const { status } = resolveEffectiveCurrentStatus(state, at, { persistAutoRecovery: isNearNow });
  const activeBlock = getActiveScheduleBlockAt(characterId, at);
  const isSleepingBlock = Boolean(activeBlock && inferActivityState(activeBlock) === "sleeping");

  const bypassUntilMs = state.unreachableNotice.bypassUntil
    ? new Date(state.unreachableNotice.bypassUntil).getTime()
    : NaN;
  const bypassActivity = state.unreachableNotice.bypassActivity;
  const isManualBypassActive =
    Number.isFinite(bypassUntilMs) &&
    atMs < bypassUntilMs &&
    (!bypassActivity || bypassActivity === (status?.activity || activeBlock?.title));

  if (isManualBypassActive) {
    return { blocked: false, untilMs: null };
  }

  if (status?.availability === "unreachable" || isSleepingBlock) {
    const expectedEndMs = status?.expectedEndAt ? Date.parse(status.expectedEndAt) : NaN;
    const blockRange = activeBlock ? resolveBlockTimeRangeMs(activeBlock) : null;
    const untilMs = Number.isFinite(expectedEndMs) && expectedEndMs > atMs
      ? expectedEndMs
      : (blockRange && blockRange.endMs > atMs ? blockRange.endMs : null);
    return {
      blocked: true,
      untilMs,
      reason: status?.activity || activeBlock?.title || (isSleepingBlock ? "睡觉中" : "暂不可触达"),
    };
  }
  return { blocked: false, untilMs: null };
}

/** 用户在角色不可触达期间发了消息：累加待查看计数。 */
export function noteUserMessageWhileUnreachable(characterId: string, now = new Date()): void {
  updateCharacterLifeState(characterId, current => ({
    ...current,
    unreachableNotice: {
      ...current.unreachableNotice,
      pendingSince: current.unreachableNotice.pendingSince || now.toISOString(),
      pendingCount: (current.unreachableNotice.pendingCount || 0) + 1,
    },
  }));
}

/** 手动跳过等待/提前恢复可触达，并保留「刚才在忙没看到」语境。 */
export function recoverFromUnreachableNow(characterId: string, now = new Date()): CharacterLifeState {
  return updateCharacterLifeState(characterId, current => {
    const effective = resolveEffectiveCurrentStatus(current, now).status ?? current.currentStatus;
    const missed = Math.max(1, current.unreachableNotice.pendingCount || 0);
    const expectedEndMs = effective?.expectedEndAt ? new Date(effective.expectedEndAt).getTime() : NaN;
    const fallbackEndMs = now.getTime() + 15 * 60_000;
    const bypassUntil = Number.isFinite(expectedEndMs) && expectedEndMs > now.getTime()
      ? new Date(expectedEndMs).toISOString()
      : new Date(fallbackEndMs).toISOString();
    return {
      ...current,
      currentStatus: effective
        ? {
          ...effective,
          availability: "available",
          reason: "",
          expectedEndAt: undefined,
          source: "manual",
        }
        : null,
      unreachableNotice: {
        pendingCount: 0,
        pendingSince: undefined,
        bypassUntil,
        bypassActivity: effective?.activity,
        justRecoveredContext: effective
          ? {
            activity: effective.activity,
            location: effective.location,
            reason: effective.reason,
            missedCount: missed,
            recoveredAt: now.toISOString(),
          }
          : current.unreachableNotice.justRecoveredContext,
      },
    };
  });
}

/** 消费一次性「刚才在忙没看到」恢复语境（在成功生成回复后清除）。 */
export function consumeJustRecoveredContext(characterId: string): void {
  const current = loadCharacterLifeState(characterId);
  if (!current.unreachableNotice.justRecoveredContext) return;
  saveCharacterLifeState({
    ...current,
    unreachableNotice: {
      ...current.unreachableNotice,
      justRecoveredContext: undefined,
    },
  });
}

/**
 * 两层结构：聊天中角色当场决定的事立刻生效到 currentStatus，并记为 pendingAnchor 供下次补全织入轨迹。
 */
export function recordChatLifeDecision(
  characterId: string,
  decision: {
    activity: string;
    location?: string;
    availability?: LifeAvailability;
    durationMinutes?: number;
    reason?: string;
    emoji?: string;
  },
  now = new Date(),
): CharacterLifeState {
  const activity = decision.activity.trim();
  if (!activity) return loadCharacterLifeState(characterId);
  const availability: LifeAvailability = decision.availability || "available";
  const durationMinutes = decision.durationMinutes && decision.durationMinutes > 0
    ? Math.min(360, Math.round(decision.durationMinutes))
    : undefined;
  const expectedEndAt = durationMinutes
    ? new Date(now.getTime() + durationMinutes * 60_000).toISOString()
    : undefined;

  return updateCharacterLifeState(characterId, current => {
    const location = decision.location?.trim() || current.currentStatus?.location || "";
    const nextStatus: LifeCurrentStatus = {
      activity,
      location,
      availability,
      reason: decision.reason?.trim() || (availability === "available" ? "" : activity),
      emoji: decision.emoji?.trim() || current.currentStatus?.emoji,
      startedAt: now.toISOString(),
      expectedEndAt,
      source: "chat_decision",
    };
    const nextAnchors = [
      ...current.pendingAnchors.slice(-11),
      {
        id: `anchor_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        createdAt: now.toISOString(),
        activity,
        location: location || undefined,
        availability,
        durationMinutes,
        note: "聊天中当场决定",
      },
    ];
    return {
      ...current,
      currentStatus: nextStatus,
      pendingAnchors: nextAnchors,
    };
  });
}

export function upsertLifeCommitment(
  characterId: string,
  input: {
    id?: string;
    kind: LifeCommitmentKind;
    title: string;
    detail?: string;
    targetDate?: string;
    status?: LifeCommitment["status"];
    lastFrictionNote?: string;
  },
): CharacterLifeState {
  const title = input.title.trim();
  if (!title) return loadCharacterLifeState(characterId);
  const now = new Date().toISOString();
  return updateCharacterLifeState(characterId, current => {
    const existingIdx = input.id
      ? current.commitments.findIndex(item => item.id === input.id)
      : current.commitments.findIndex(item => item.kind === input.kind && item.title === title && item.status === "active");
    const nextList = [...current.commitments];
    if (existingIdx >= 0) {
      nextList[existingIdx] = {
        ...nextList[existingIdx],
        kind: input.kind,
        title,
        detail: input.detail !== undefined ? input.detail.trim() : nextList[existingIdx].detail,
        targetDate: input.targetDate !== undefined ? input.targetDate : nextList[existingIdx].targetDate,
        status: input.status ?? nextList[existingIdx].status,
        lastFrictionNote: input.lastFrictionNote !== undefined ? input.lastFrictionNote : nextList[existingIdx].lastFrictionNote,
        updatedAt: now,
      };
    } else {
      nextList.unshift({
        id: input.id || `commit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: input.kind,
        title,
        detail: input.detail?.trim() || undefined,
        targetDate: input.targetDate || undefined,
        status: input.status ?? "active",
        lastFrictionNote: input.lastFrictionNote?.trim() || undefined,
        createdAt: now,
        updatedAt: now,
      });
    }
    return { ...current, commitments: nextList.slice(0, 30) };
  });
}

export function removeLifeCommitment(characterId: string, commitmentId: string): CharacterLifeState {
  return updateCharacterLifeState(characterId, current => ({
    ...current,
    commitments: current.commitments.filter(item => item.id !== commitmentId),
  }));
}

export function upsertLifeMilestone(
  characterId: string,
  input: {
    id?: string;
    title: string;
    category: LifeMilestoneCategory;
    tier: LifeMilestoneTier;
    emoji?: string;
    date: string;
    summary: string;
    characterQuote?: string;
    memoryPromoted?: "long_term" | "core";
    source?: "ai" | "manual";
  },
): CharacterLifeState {
  const title = input.title.trim().slice(0, 40);
  if (!title) return loadCharacterLifeState(characterId);
  const nowIso = new Date().toISOString();
  return updateCharacterLifeState(characterId, current => {
    const existingIdx = input.id
      ? current.milestones.findIndex(m => m.id === input.id)
      : current.milestones.findIndex(m => m.title === title && m.date === input.date);
    const nextList = [...current.milestones];
    const entry: LifeMilestone = {
      id: existingIdx >= 0 ? nextList[existingIdx].id : (input.id || `ms_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
      title,
      category: input.category,
      tier: input.tier,
      emoji: input.emoji?.trim() || (input.category === "relationship" ? "💫" : input.category === "habit" ? "🌿" : input.category === "footprint" ? "🗺️" : "🏆"),
      date: input.date,
      summary: input.summary.trim().slice(0, 200),
      characterQuote: input.characterQuote?.trim().slice(0, 120) || undefined,
      memoryPromoted: input.memoryPromoted ?? (existingIdx >= 0 ? nextList[existingIdx].memoryPromoted : undefined),
      source: input.source ?? (existingIdx >= 0 ? nextList[existingIdx].source : "ai"),
      createdAt: existingIdx >= 0 ? nextList[existingIdx].createdAt : nowIso,
    };
    if (existingIdx >= 0) {
      nextList[existingIdx] = entry;
    } else {
      nextList.unshift(entry);
    }
    return { ...current, milestones: nextList.slice(0, 120) };
  });
}

export function removeLifeMilestone(characterId: string, milestoneId: string): CharacterLifeState {
  return updateCharacterLifeState(characterId, current => ({
    ...current,
    milestones: current.milestones.filter(m => m.id !== milestoneId),
  }));
}

/**
 * 立即执行一次 7 天日常遗忘清理，并更新角色状态中的清理统计。
 */
export function runLifeRoutinePruneNow(
  characterId: string,
  now = new Date(),
): { removedCount: number; cleanedWeeks: number; state: CharacterLifeState } {
  const { removedCount, cleanedWeeks } = pruneForgottenRoutineSchedules(characterId, now);
  const state = updateCharacterLifeState(characterId, current => ({
    ...current,
    lastMemoryPrunedAt: now.toISOString(),
    prunedRoutineCount: (current.prunedRoutineCount || 0) + removedCount,
  }));
  return { removedCount, cleanedWeeks, state };
}

export function updatePlacePoolTag(
  characterId: string,
  action:
    | { type: "add"; name: string; weight?: number; note?: string }
    | { type: "remove"; name: string }
    | { type: "dislike"; name: string }
    | { type: "undislike"; name: string },
): CharacterLifeState {
  return updateCharacterLifeState(characterId, current => {
    const name = action.name.trim();
    if (!name) return current;
    if (action.type === "add") {
      const exists = current.placePool.some(p => p.name === name);
      const nextPool: LifePlaceTag[] = exists
        ? current.placePool.map(p => (p.name === name ? { ...p, weight: action.weight ?? p.weight, note: action.note ?? p.note } : p))
        : [...current.placePool, { name, tier: 0, weight: action.weight ?? 50, visitCount: 0, note: action.note }];
      return {
        ...current,
        placePool: nextPool.slice(0, 40),
        dislikedPlaces: current.dislikedPlaces.filter(d => d !== name),
      };
    }
    if (action.type === "remove") {
      return { ...current, placePool: current.placePool.filter(p => p.name !== name) };
    }
    if (action.type === "dislike") {
      return {
        ...current,
        placePool: current.placePool.filter(p => p.name !== name),
        dislikedPlaces: Array.from(new Set([...current.dislikedPlaces, name])).slice(-30),
      };
    }
    return {
      ...current,
      dislikedPlaces: current.dislikedPlaces.filter(d => d !== name),
    };
  });
}

/**
 * 读取角色今天（及昨天）已发生的日程条目——硬过滤：绝不返回未来时间段的条目。
 */
export function loadElapsedScheduleItemsForDate(
  characterId: string,
  dateIso: string,
  now = new Date(),
): CalendarScheduleItem[] {
  const todayIso = formatIsoDate(now);
  if (dateIso > todayIso) return [];
  const plan = loadCalendarWeekPlan("character", characterId, getWeekStartIso(new Date(`${dateIso}T00:00:00`)));
  if (!plan) return [];
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return sortScheduleItems(plan.items).filter(item => {
    if (item.date !== dateIso) return false;
    if (dateIso < todayIso) return true;
    const startMin = timeToMinutes(item.startTime);
    return !Number.isNaN(startMin) && startMin <= nowMin;
  });
}

/** 读取角色最近几天内（截止 now）已发生的所有日程，用于跨 APP 联动和回顾参考。 */
export function loadRecentElapsedScheduleItems(
  characterId: string,
  daysBack = 2,
  now = new Date(),
): CalendarScheduleItem[] {
  const todayIso = formatIsoDate(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const minDateObj = new Date(now);
  minDateObj.setDate(minDateObj.getDate() - Math.max(0, daysBack));
  const minIso = formatIsoDate(minDateObj);

  const plans = loadOwnerCalendarPlans("character", characterId);
  const result: CalendarScheduleItem[] = [];
  for (const plan of plans) {
    for (const item of plan.items) {
      if (item.date < minIso || item.date > todayIso) continue;
      if (item.date === todayIso) {
        const startMin = timeToMinutes(item.startTime);
        if (Number.isNaN(startMin) || startMin > nowMin) continue;
      }
      result.push(item);
    }
  }
  return sortScheduleItems(result);
}

/**
 * 生成给 {{currentSchedule}} 宏的简短「此刻状态」文本（尊重日历联动开关）。
 */
export function buildEffectiveCurrentScheduleText(
  characterId: string,
  now = new Date(),
  options?: { ignoreLinkSwitch?: boolean },
): string {
  if (!options?.ignoreLinkSwitch && !isCalendarLinkedToApps()) return "";
  const state = loadCharacterLifeState(characterId);
  if (state.enabled) {
    const { status } = resolveEffectiveCurrentStatus(state, now, { persistAutoRecovery: true });
    if (status) {
      const availText = formatAvailabilityLabel(status.availability);
      const loc = status.location ? `@${status.location}` : "";
      const reason = status.reason && status.reason !== status.activity ? `（${status.reason}）` : "";
      return `${status.activity}${loc ? ` ${loc}` : ""} [${availText}${reason}]`;
    }
  }
  // 回退：从今天已开始且覆盖当前时刻的日历项读取
  const todayIso = formatIsoDate(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const items = loadElapsedScheduleItemsForDate(characterId, todayIso, now);
  const active = items.filter(item => {
    const s = timeToMinutes(item.startTime);
    const e = timeToMinutes(item.endTime);
    return !Number.isNaN(s) && !Number.isNaN(e) && s <= nowMin && nowMin < e;
  });
  if (active.length === 0) return "";
  return active.map(i => `${i.startTime}-${i.endTime} @${i.location || "未定"} ${i.title}`).join("；");
}

/**
 * 生成供聊天与所有其他 APP（朋友圈、日记、剧情、小红书、访谈、漫卷、查手机等）使用的完整生活轨迹上下文。
 * 严格遵守：只呈现「已发生 + 此刻状态 + 情绪 + 拖尾事件 + 约定」，绝不预告未来；受「联动日程」总开关控制。
 */
export function buildCharacterLifeContextForPrompt(
  characterId: string,
  now = new Date(),
  options?: {
    ignoreLinkSwitch?: boolean;
    compact?: boolean;
    /** 当前对话目标主用户 ID（裸 ID 或 user:<id>），用于阻止同居信息跨户泄露 */
    targetUserId?: string | null;
    /** 可选：已计算好的同居在场判定（与日程引擎保持一致） */
    cohabitingPresence?: {
      cohabiting: boolean;
      boundUserId: string | null;
      boundUserName: string;
      isHomeWithCharacter: boolean;
      awayLocation?: string;
      awaySnippet?: string;
    };
  },
): string {
  if (!options?.ignoreLinkSwitch && !isCalendarLinkedToApps()) return "";

  const state = loadCharacterLifeState(characterId);
  const todayIso = formatIsoDate(now);
  const includeSchoolBreak = isSchoolBreakEffectiveForCharacter(state);
  const dayCtx = getRealCalendarDayContext(todayIso, {
    includeSchoolBreak,
    schoolBreakRange: state.profile.schoolBreakRange,
  });

  const todayElapsed = loadElapsedScheduleItemsForDate(characterId, todayIso, now);
  const upcomingReminders = loadUpcomingReminders(characterId, now, 7);
  const hasLifeData = Boolean(
    state.lastSimulatedAt
    || state.currentStatus
    || state.ongoingEvent
    || state.commitments.length > 0
    || state.milestones.length > 0
    || upcomingReminders.length > 0,
  );
  if (!hasLifeData && todayElapsed.length === 0) return "";

  const lines: string[] = [];
  lines.push(`现实日期背景：${dayCtx.summaryText}`);

  if (state.enabled) {
    const { status } = resolveEffectiveCurrentStatus(state, now, { persistAutoRecovery: true });
    if (status) {
      const avail = formatAvailabilityLabel(status.availability);
      const loc = status.location ? `（地点：${status.location}）` : "";
      const reason = status.reason && status.reason !== status.activity ? `，原因：${status.reason}` : "";
      lines.push(`此刻状态：${status.activity}${loc}｜可触达性：${avail}${reason}`);
    }

    const decayedMood = applyMoodDecay(state.mood, now);
    const accountEffect = getAccountLifeEffectSummary(getCharAccountId(characterId));
    const energyPenalty = accountEffect.missedMealsStreak >= 2 ? Math.min(35, accountEffect.missedMealsStreak * 8) : 0;
    const stabilityPenalty = accountEffect.hasWaterOrPowerCut ? 25 : accountEffect.hasOverdueBills ? 10 : 0;
    const effectiveEnergy = clampMoodAxis(decayedMood.energy - energyPenalty);
    const effectiveStability = clampMoodAxis(decayedMood.stability - stabilityPenalty);
    lines.push(
      `此刻心情：愉悦 ${decayedMood.pleasure} / 活力 ${effectiveEnergy} / 安定 ${effectiveStability} / 连接感 ${decayedMood.connection}（范围 -100~100）。情绪底色：${state.mood.description || "平稳"}`,
    );
    if (accountEffect.summaryNote) {
      lines.push(`现实财务与生活状态影响：${accountEffect.summaryNote}`);
    }

    if (state.temporaryTrip) {
      lines.push(`当前正处于出行/出差中：目的地「${state.temporaryTrip.destination}」（${state.temporaryTrip.reason}）`);
    }

    if (state.ongoingEvent && state.ongoingEvent.status === "active") {
      lines.push(`未处理完的进行中事件：${state.ongoingEvent.title}——${state.ongoingEvent.summary}（悬念/待办：${state.ongoingEvent.pendingThread}）`);
    }
    if (Array.isArray(state.lifeImprints) && state.lifeImprints.length > 0) {
      lines.push(`近期人生烙印（行为/态度微调，不改变核心性格）：${state.lifeImprints.map(i => i.text).join("；")}`);
    }
    lines.push("【聊天突发事件硬约束】普通聊天中严禁角色自行宣布新的中波折或大事件（如重病、裁员、车祸等）；只允许自然提及日常小状况，或延续上方已有的进行中事件。");

    if (state.profile.cohabiting) {
      const identities = loadUserIdentities();
      const cfg = loadBindingConfig();
      const cb = cfg.characterBindings.find(b => b.characterId === characterId);
      const boundId = options?.cohabitingPresence?.boundUserId
        || cb?.appOverrides?.chat?.userIdentityId
        || cb?.defaults?.userIdentityId
        || cb?.appOverrides?.calendar?.userIdentityId
        || cfg.appDefaults?.chat?.userIdentityId
        || cfg.globalDefaults?.userIdentityId
        || identities[0]?.id;
      const rawTargetUid = options?.targetUserId
        ? options.targetUserId.replace(/^user:/, "").trim()
        : null;
      // 多用户隔离：仅当当前对话用户与同居绑定用户一致（或未指定目标用户）时才注入同居语境，防止跨户泄露同居对象姓名
      const allowCohabitationHint = !rawTargetUid || !boundId || rawTargetUid === boundId;
      if (allowCohabitationHint) {
        const boundName = options?.cohabitingPresence?.boundUserName
          || identities.find(u => u.id === boundId)?.name?.trim()
          || "用户";
        if (options?.cohabitingPresence && !options.cohabitingPresence.isHomeWithCharacter) {
          const awayHint = options.cohabitingPresence.awayLocation || options.cohabitingPresence.awaySnippet || "暂不在家";
          lines.push(`生活关系：目前与「${boundName}」同居，但${boundName}当前明确外出（${awayHint}），居家时段按独处状态处理。`);
        } else {
          lines.push(`生活关系：目前与「${boundName}」同居，居家时段若对方未明确外出，默认${boundName}在家并自然作为生活环境的一部分（仅限${boundName}，不涉及其他用户）。`);
        }
      }
    }

    if (!options?.compact) {
      const activeCommitments = state.commitments.filter(c => c.status === "active").slice(0, 6);
      if (activeCommitments.length > 0) {
        const labelMap: Record<LifeCommitmentKind, string> = {
          once: "约定",
          habit: "习惯/目标",
          restraint: "克制",
        };
        lines.push(
          `挂在心上的事：${activeCommitments.map(c => `[${labelMap[c.kind]}]${c.title}${c.targetDate ? `(${c.targetDate})` : ""}`).join("；")}`,
        );
      }
    }
  }

  // 即将到来的真实约定备忘（仅限已明确约好的备忘，不算预告虚构未来）
  if (upcomingReminders.length > 0) {
    const tomorrowObj = new Date(now);
    tomorrowObj.setDate(tomorrowObj.getDate() + 1);
    const tomorrowIso = formatIsoDate(tomorrowObj);
    const maxRem = options?.compact ? 3 : 6;
    lines.push("📌 日历上的真实约定备忘（双方此前约好的，到来时记得主动提起，不要忘记）：");
    for (const rem of upcomingReminders.slice(0, maxRem)) {
      const dayTag = rem.date === todayIso ? "【就是今天】" : rem.date === tomorrowIso ? "【就是明天】" : rem.date;
      lines.push(`- ${dayTag} ${rem.startTime}-${rem.endTime}${rem.location ? ` @${rem.location}` : ""} ${rem.title}`);
    }
  }

  // 0~1天清晰记忆（今天已发生）
  if (todayElapsed.length > 0) {
    const maxItems = options?.compact ? 6 : 10;
    const recentToday = todayElapsed.slice(-maxItems);
    lines.push("今天已发生的生活轨迹（清晰记忆；严禁预告尚未到来的普通生活安排）：");
    for (const item of recentToday) {
      const detailPart = !options?.compact && item.detail ? ` — ${item.detail}` : "";
      const locPart = item.location ? ` @${item.location}` : "";
      lines.push(`- ${item.startTime}-${item.endTime}${locPart} ${item.title}${detailPart}`);
    }
  }

  // 1~7天按记忆曲线分层衰减：1~3天模糊印象，3~7天淡忘残影（重大事项仍清晰）
  if (!options?.compact) {
    const pastWeek = loadRecentElapsedScheduleItems(characterId, 6, now).filter(item => item.date < todayIso);
    const fuzzyItems: CalendarScheduleItem[] = [];
    const fadingItems: CalendarScheduleItem[] = [];
    for (const item of pastWeek) {
      const stage = getScheduleMemoryStage(item, now);
      if (stage === "fuzzy" || (stage === "vivid" && item.date < todayIso)) fuzzyItems.push(item);
      else if (stage === "fading") fadingItems.push(item);
    }
    if (fuzzyItems.length > 0) {
      lines.push(`前 1-3 天的模糊日常印象（细节已开始模糊，只记得大概）：${fuzzyItems.slice(-5).map(i => `${i.date.slice(5)} ${i.title}${i.location ? `@${i.location}` : ""}`).join("；")}`);
    }
    if (fadingItems.length > 0) {
      lines.push(`前 4-6 天的淡忘残影（只剩零星印象）：${fadingItems.slice(-3).map(i => i.title).join("、")}`);
    }
  }

  // 永久里程碑成就墙高光（只挑最高分量 2~3 条，让角色偶尔能念起珍贵回忆）
  if (state.milestones.length > 0) {
    const featured = [...state.milestones]
      .sort((a, b) => {
        const rank = (t: LifeMilestone["tier"]) => (t === "imprint" ? 3 : t === "milestone" ? 2 : 1);
        return rank(b.tier) - rank(a.tier) || b.date.localeCompare(a.date);
      })
      .slice(0, options?.compact ? 2 : 3);
    lines.push(`🏆 珍贵里程碑印记：${featured.map(m => `${m.date}「${m.title}」`).join("；")}`);
  }

  return lines.join("\n");
}
