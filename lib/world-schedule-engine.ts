import { loadCharacters } from "./character-storage";
import { recordBlackbox } from "./crash-blackbox";
import { getRealCalendarDayContext } from "./calendar-china";
import {
  isCharacterLifeAutoSyncEnabled,
  loadCalendarConfig,
  replaceCharacterFutureScheduleItems,
} from "./calendar-storage";
import type { CalendarAvailability, CalendarScheduleItem } from "./calendar-types";
import {
  formatIsoDate,
  getWeekdayLabel,
  isCalendarTimeRangeAllowed,
  pickScheduleColorKey,
  sanitizeScheduleEmoji,
} from "./calendar-utils";
import { sendLLMRequest } from "./chat-engine";
import { getCharacterWorldGroup } from "./character-world-storage";
import { listAtlasPlacesFlattened } from "./facing-map-location";
import {
  calculateMapLocationDistance,
  loadAllFacingAtlases,
  loadFacingAtlases,
  mapCharacterResidence,
  type FacingAtlas,
} from "./facing-map-storage";
import { simulateCharacterLifeToNow } from "./life-engine";
import {
  applyMoodDecay,
  loadCharacterLifeState,
  saveCharacterLifeState,
} from "./life-engine-storage";
import type { CharacterLifeState } from "./life-engine-types";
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
import { getPromptTags, matchesActiveTags } from "./content-tag-utils";
import { applyOutputRegex } from "./llm-prompt-assembler";
import { MacroEngine, postProcessTrim } from "./macro-engine";
import { getLogisticsWeatherForCity } from "./shop-geo-engine";
import { loadShopGeo } from "./shop-storage";
import {
  estimateIntercityMinutesFromShopGeo,
  findRoadNameBetweenNodes,
  isWithinBusinessHours,
  listAssociatedNpcsForCharacter,
} from "./world-map-presence";
import { formatFuzzyAmount, resolveEffectiveUserAccountId } from "./account-storage";
import { getSpendableAssetsSnapshot, validateAndApplyAiProposal } from "./account-transactions";
import { getCharAccountId } from "./account-types";
import {
  canEmitGlobalWorldEventNow,
  collectFinanceScheduleHintsForCharacter,
  markGlobalWorldEventEmitted,
} from "./world-finance-bridge";
import { collectShoppingScheduleHintsForCharacter } from "./world-shop-bridge";
import {
  collectIntelScheduleHintsForCharacter,
  syncOngoingEventToIntelCommission,
} from "./world-intel-bridge";
import {
  listOtherUserIdentityNames,
  resolveCohabitingUserPresence,
  type CohabitingUserPresence,
} from "./cohabitation-presence";
import {
  addOrUpdateLifeImprint,
  recordCrossSystemRecentIncident,
  resolveEffectiveSuddenEventConfig,
  rollSuddenEventForSchedule,
  type SuddenEventRollDirective,
} from "./sudden-event-engine";
import { loadRecentWorldEvents, publishWorldEvent } from "./world-event-bus";
import {
  enqueueWorldLlmTask,
  getWorldLlmQueueSnapshot,
  WorldQuotaExceededError,
} from "./world-llm-queue";
import {
  getEffectiveDailyCallLimit,
  getWorldDailyCallStats,
  loadWorldLastActiveAt,
  loadWorldScheduleSettings,
  recordWorldScheduleMetric,
  saveWorldLastActiveAt,
} from "./world-schedule-settings";
import type {
  WorldActivityState,
  WorldBlockSource,
  WorldCharacterTimelineDiagnostic,
  WorldLocationNode,
  WorldScheduleChangeProposal,
  WorldScheduleEventTag,
  WorldTimelineDiagnostics,
} from "./world-schedule-types";
import {
  deriveCharacterLocationFromSchedule,
  getActiveScheduleBlockAt,
  getLatestScheduleBlockUpTo,
  getTimelineHorizon,
  inferActivityState,
  resolveBlockTimeRangeMs,
} from "./world-timeline-query";

export const WORLD_TIMELINE_UPDATED_EVENT = "world-timeline-updated";

const CHAT_CHANGE_DEBOUNCE_MS = 1600;
const FALLBACK_DEFAULT_MINUTES = 45;
const MAX_ROLLING_WINDOW_HARD_CAP = 480;
const MAX_STABLE_RENEW_MINUTES = 720;
const MIN_BLOCK_MINUTES = 10;

function floorToMinuteMs(ms: number): number {
  return Math.floor(ms / 60_000) * 60_000;
}

/** 保证每条日程块至少有可读的自然生活叙述，避免详情页空框或只剩标题 */
export function buildDefaultEventNarrative(params: {
  title: string;
  locationName?: string;
  activityState: WorldActivityState;
  fromLocationName?: string;
  isNap?: boolean;
  subSteps?: CalendarScheduleItem["subSteps"];
}): string {
  const loc = params.locationName?.trim() || "";
  const title = params.title?.trim() || "日常活动";
  if (params.activityState === "sleeping") {
    if (params.isNap || /午睡|小憩|午休/.test(title)) {
      return loc ? `在${loc}小睡片刻，闭目养神补充精力。` : "小睡片刻，闭目养神补充精力。";
    }
    return loc ? `在${loc}安稳入睡，保持安静休息到天亮。` : "安稳入睡，保持安静休息到天亮。";
  }
  if (params.activityState === "working") {
    return loc
      ? `在${loc}专注推进「${title}」，按既定节奏处理手头事务。`
      : `专注推进「${title}」，按既定节奏处理手头事务。`;
  }
  if (params.activityState === "moving") {
    if (params.fromLocationName && loc && params.fromLocationName !== loc) {
      return `从${params.fromLocationName}出发前往${loc}，正在路上通行。`;
    }
    return loc ? `正在前往${loc}的路上，按行程顺利推进。` : `正在「${title}」途中，按行程推进。`;
  }
  if (params.subSteps && params.subSteps.length > 1) {
    const stepSummary = params.subSteps.slice(0, 3).map(s => s.title).join(" → ");
    return loc
      ? `在${loc}一带进行「${title}」，大致经过：${stepSummary}。`
      : `进行「${title}」，大致经过：${stepSummary}。`;
  }
  if (params.activityState === "home") {
    return loc
      ? `在${loc}放松休整，进行「${title}」，按自己的节奏度过这段时间。`
      : `在家放松休整，进行「${title}」，按自己的节奏度过这段时间。`;
  }
  return loc
    ? `在${loc}进行「${title}」，按计划自然推进。`
    : `进行「${title}」，按计划自然推进。`;
}

function buildDefaultMoodNote(activityState: WorldActivityState): string {
  if (activityState === "sleeping") return "安稳平静";
  if (activityState === "working") return "专注平稳";
  if (activityState === "moving") return "平静赶路";
  if (activityState === "home") return "轻松舒展";
  return "状态平稳";
}

let schedulerRunning = false;
let lastTickAt: string | null = null;
let rollingTickInFlight: Promise<WorldRollingTickResult> | null = null;

// 聊天/剧情改日程的防抖与冷却表（按 characterId 隔离）
const lastChatChangeAiAtByChar = new Map<string, number>();
const pendingChatProposals = new Map<string, WorldScheduleChangeProposal[]>();
const pendingChatTimers = new Map<string, ReturnType<typeof setTimeout>>();

export type WorldRollingTickResult = {
  checked: number;
  renewed: number;
  rolledByAi: number;
  fallbackCount: number;
  skippedReason?: string;
};

type RawAiSubStep = {
  durationMinutes?: number;
  title?: string;
  locationNodeId?: string;
  locationName?: string;
  activityState?: string;
};

type RawAiTimelineBlock = {
  durationMinutes?: number;
  locationNodeId?: string;
  locationName?: string;
  activity?: string;
  detail?: string;
  moodNote?: string;
  activityState?: string;
  availability?: string;
  companions?: string[];
  emoji?: string;
  isSuddenEvent?: boolean;
  subSteps?: RawAiSubStep[];
  eventTag?: {
    type?: string;
    summary?: string;
    industry?: string;
    company?: string;
    direction?: string;
    intensity?: number;
  } | null;
};

type RawAiCharacterPlan = {
  characterId?: string;
  blocks?: RawAiTimelineBlock[];
  ongoingEventUpdate?: {
    action?: "none" | "start" | "continue" | "resolve";
    title?: string;
    summary?: string;
    pendingThread?: string;
    availability?: string;
    causalSeed?: string;
  } | null;
  lifeImprint?: string | null;
  moneyProposal?: {
    kind?: "spend";
    amount?: number;
    title?: string;
    category?: string;
    paymentMethod?: "auto" | "wallet" | "bank_card" | "subcard";
    paymentHint?: string;
  } | null;
  phoneNotice?: { sender?: string; text?: string } | null;
  moodDelta?: { pleasure?: number; energy?: number; stability?: number } | null;
};

type RawAiGlobalEvent = {
  type?: string;
  summary?: string;
  industry?: string;
  company?: string;
  direction?: string;
  intensity?: number;
};

function formatHHMM(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function normalizeMatchKey(text: string): string {
  return text.trim().toLowerCase().replace(/[\s·\-_・,，.。()（）]/g, "");
}

function normalizeActivityState(raw: unknown, fallbackText = ""): WorldActivityState {
  if (raw === "home" || raw === "out" || raw === "moving" || raw === "sleeping" || raw === "working" || raw === "other") {
    return raw;
  }
  return inferActivityState({ title: fallbackText, location: "" });
}

function normalizeAvailability(raw: unknown, activityState: WorldActivityState): CalendarAvailability {
  if (raw === "busy" || raw === "忙碌") return "busy";
  if (raw === "unreachable" || raw === "不可触达") return "unreachable";
  if (raw === "available" || raw === "正常" || raw === "空闲") return "available";
  if (activityState === "sleeping") return "unreachable";
  if (activityState === "working") return "busy";
  return "available";
}

function sanitizeEventTag(raw?: RawAiTimelineBlock["eventTag"]): WorldScheduleEventTag | null {
  if (!raw || typeof raw !== "object") return null;
  const type = String(raw.type || "").trim().slice(0, 40);
  if (!type) return null;
  const summary = typeof raw.summary === "string" && raw.summary.trim() ? raw.summary.trim().slice(0, 100) : undefined;
  const industry = typeof raw.industry === "string" && raw.industry.trim() ? raw.industry.trim().slice(0, 24) : undefined;
  const company = typeof raw.company === "string" && raw.company.trim() ? raw.company.trim().slice(0, 32) : undefined;
  const direction = raw.direction === "up" || raw.direction === "down" ? raw.direction : "neutral";
  const rawIntensity = Math.round(Number(raw.intensity));
  const intensity: 1 | 2 | 3 = rawIntensity >= 3 ? 3 : rawIntensity <= 1 ? 1 : 2;
  return {
    type,
    ...(summary ? { summary } : {}),
    ...(industry ? { industry } : {}),
    ...(company ? { company } : {}),
    direction,
    intensity,
  };
}

function notifyTimelineUpdated(detail?: Record<string, unknown>): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(WORLD_TIMELINE_UPDATED_EVENT, { detail }));
}

export function setWorldSchedulerRunning(running: boolean): void {
  schedulerRunning = running;
}

// ── 1. 参与角色与可用地点节点池 ──────────────────────────────────────────────

/** 仅开启生活系统的角色参与滚动日程（未开启的不参与，按普通 NPC 规则处理） */
export function listEligibleWorldScheduleCharacterIds(): string[] {
  const chars = loadCharacters();
  const calConfig = loadCalendarConfig();
  return chars
    .filter(c => {
      const life = loadCharacterLifeState(c.id);
      return life.enabled && isCharacterLifeAutoSyncEnabled(c.id, calConfig);
    })
    .map(c => c.id);
}

function getAtlasesForCharacter(characterId: string): FacingAtlas[] {
  if (typeof window === "undefined") return [];
  const worldId = mapCharacterResidence(characterId) ?? getCharacterWorldGroup(characterId)?.id ?? characterId;
  const scoped = loadFacingAtlases(worldId);
  if (scoped.length > 0) return scoped;
  return loadAllFacingAtlases();
}

/** 收集角色可用的地点节点列表（来自面对面地图标点 + 角色常去地池 + 保底住处节点） */
export function buildWorldLocationNodesForCharacter(characterId: string): WorldLocationNode[] {
  const nodes: WorldLocationNode[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  const atlases = getAtlasesForCharacter(characterId);
  for (const atlas of atlases) {
    const flat = listAtlasPlacesFlattened(atlas);
    for (const entry of flat) {
      if (entry.isInterior) continue;
      const id = `map:${atlas.id}:${entry.place.id}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      seenNames.add(normalizeMatchKey(entry.place.name));
      nodes.push({
        id,
        name: entry.place.name,
        category: entry.place.category || "other",
        atlasId: atlas.id,
        pageId: entry.page.id,
        placeId: entry.place.id,
        x: entry.place.x,
        y: entry.place.y,
        city: entry.place.city || atlas.city,
        country: entry.place.country || atlas.country,
        isHomeForCharacterIds: entry.place.homeCharacterIds,
        tier: entry.place.homeCharacterIds?.includes(characterId) ? 0 : 1,
      });
    }
  }

  const life = loadCharacterLifeState(characterId);
  for (const p of life.placePool || []) {
    const clean = p.name?.trim();
    if (!clean) continue;
    const key = normalizeMatchKey(clean);
    if (!key || seenNames.has(key)) continue;
    seenNames.add(key);
    const id = `pool:${key.slice(0, 24)}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    nodes.push({
      id,
      name: clean,
      category: /家|住处|公寓|卧室|宿舍/.test(clean) ? "home" : /公司|办公|学校|工作室/.test(clean) ? "work" : "other",
      tier: p.tier,
    });
  }

  // 外地城市节点：沿用购物系统的虚构/现实城市表（shop:geo），与物流共用同一城市表
  try {
    const shopGeo = loadShopGeo();
    for (const city of shopGeo.cities) {
      if (city.id === shopGeo.localCityId) continue;
      const key = normalizeMatchKey(city.name);
      if (!key || seenNames.has(key)) continue;
      const id = `city:${city.id}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      seenNames.add(key);
      nodes.push({
        id,
        name: city.name,
        category: "transit",
        city: city.name,
        tier: city.distanceLevel,
      });
    }
  } catch {
    // shop:geo 未初始化时安全忽略
  }

  // 保底节点：确保未建地图标点的角色至少有「住处」和「附近街区」可选
  const hasHome = nodes.some(n => n.category === "home" || n.isHomeForCharacterIds?.includes(characterId));
  if (!hasHome) {
    nodes.unshift({
      id: `fallback:home:${characterId}`,
      name: "住处",
      category: "home",
      isHomeForCharacterIds: [characterId],
      tier: 0,
    });
  }
  if (nodes.length < 2) {
    nodes.push({
      id: `fallback:nearby:${characterId}`,
      name: "附近街区",
      category: "other",
      tier: 1,
    });
  }

  return nodes.slice(0, 36);
}

/** 严格将 AI 提议的节点 id / 地点名映射到已有节点池 */
export function resolveLocationNode(
  nodes: WorldLocationNode[],
  requestedId?: string,
  requestedName?: string,
  fallbackNode?: WorldLocationNode,
): WorldLocationNode {
  if (requestedId) {
    const byId = nodes.find(n => n.id === requestedId || n.placeId === requestedId);
    if (byId) return byId;
  }
  const query = (requestedName || requestedId || "").trim();
  if (query) {
    const key = normalizeMatchKey(query);
    if (key) {
      const exact = nodes.find(n => normalizeMatchKey(n.name) === key);
      if (exact) return exact;
      if (key.length >= 2) {
        const partial = nodes.find(n => {
          const nk = normalizeMatchKey(n.name);
          return nk.length >= 2 && (nk.includes(key) || key.includes(nk));
        });
        if (partial) return partial;
      }
      if (/家|卧室|客厅|公寓|宿舍|住处|睡觉/.test(query)) {
        const home = nodes.find(n => n.category === "home");
        if (home) return home;
      }
      if (/公司|办公|工位|会议|上班|工作室|学校/.test(query)) {
        const work = nodes.find(n => n.category === "work");
        if (work) return work;
      }
    }
  }
  return fallbackNode ?? nodes[0];
}

/** 估算两个地点节点之间的通行分钟数（优先坐标距离，其次按城市/层级估算） */
export function estimateTravelMinutesBetweenNodes(
  from?: WorldLocationNode | null,
  to?: WorldLocationNode | null,
): number {
  if (!from || !to) return 0;
  if (from.id === to.id || normalizeMatchKey(from.name) === normalizeMatchKey(to.name)) return 0;

  // 1. 优先使用面对面地图真实距离计算
  if (
    typeof from.x === "number"
    && typeof from.y === "number"
    && typeof to.x === "number"
    && typeof to.y === "number"
    && from.atlasId
    && to.atlasId
  ) {
    try {
      const dist = calculateMapLocationDistance(
        {
          atlasId: from.atlasId,
          pageId: from.pageId,
          placeId: from.placeId,
          name: from.name,
          x: from.x,
          y: from.y,
          city: from.city,
          country: from.country,
        },
        {
          atlasId: to.atlasId,
          pageId: to.pageId,
          placeId: to.placeId,
          name: to.name,
          x: to.x,
          y: to.y,
          city: to.city,
          country: to.country,
        },
      );
      if (dist && Number.isFinite(dist.meters) && dist.meters > 0) {
        if (dist.meters <= 400) return 5;
        if (dist.meters <= 1500) return Math.max(6, Math.round(dist.meters / 140));
        if (dist.meters <= 15_000) return Math.max(10, Math.min(35, Math.round(dist.meters / 450)));
        return Math.max(30, Math.min(180, Math.round(dist.meters / 1000)));
      }
    } catch {
      // 回落到层级估算
    }
  }

  // 2. 跨城判断（优先沿用购物系统虚构城市表的 distanceLevel 估算）
  if (from.city && to.city && normalizeMatchKey(from.city) !== normalizeMatchKey(to.city)) {
    return estimateIntercityMinutesFromShopGeo(from.city, to.city) ?? 60;
  }

  // 3. 无坐标按节点 tier / 分类估算
  const tierDiff = Math.abs((from.tier ?? 1) - (to.tier ?? 1));
  if (tierDiff >= 2) return 20;
  if (from.category === to.category) return 8;
  return 12;
}

// ── 2. 稳定状态零调用续约判断（直接续约到起床 / 午休 / 下班时间，绝不切成小段） ──

/** 按角色作息底色与当天是否周末/节假日，推导次日或当日的自然起床时间（小时/分钟） */
function resolveWakeUpClock(lifeState: CharacterLifeState, refDate: Date): { hour: number; minute: number } {
  const wakeDay = new Date(refDate);
  if (refDate.getHours() >= 20) {
    wakeDay.setDate(wakeDay.getDate() + 1);
  }
  const dayCtx = getRealCalendarDayContext(formatIsoDate(wakeDay));
  const isRestDay = dayCtx.dayType === "weekend" || dayCtx.dayType === "legal_holiday";
  const rhythm = `${lifeState.profile?.rhythmHint || ""} ${lifeState.profile?.roleSummary || ""}`;

  let totalMinutes = isRestDay ? 8 * 60 + 30 : 7 * 60 + 30; // 工作日默认 07:30，周末/节假日默认 08:30
  if (/早起|自律|晨跑|早睡|医生|教师|学生/.test(rhythm)) {
    totalMinutes -= 30;
  } else if (/夜猫|晚睡|赖床|熬夜|自由职业|夜班/.test(rhythm)) {
    totalMinutes += 60;
  }
  totalMinutes = Math.max(6 * 60, Math.min(10 * 60 + 30, totalMinutes));
  return { hour: Math.floor(totalMinutes / 60), minute: totalMinutes % 60 };
}

/** 按角色作息底色推导常规下班时间 */
function resolveOffWorkClock(lifeState: CharacterLifeState): { hour: number; minute: number } {
  const rhythm = `${lifeState.profile?.rhythmHint || ""} ${lifeState.profile?.roleSummary || ""}`;
  if (/早下班|准点下班|清闲|学生/.test(rhythm)) return { hour: 17, minute: 30 };
  if (/加班|工作狂|忙碌|高管|创业|程序员/.test(rhythm)) return { hour: 19, minute: 0 };
  return { hour: 18, minute: 0 };
}

/** 计算指定稳定状态的目标自然结束时刻（毫秒）；返回 null 表示当前不在可续约稳定区间 */
export function resolveStableTargetEndMs(
  state: WorldActivityState,
  title: string,
  lifeState: CharacterLifeState,
  refDate: Date,
  existingStableUntil?: string,
): { targetEndMs: number; reason: string } | null {
  const refMs = floorToMinuteMs(refDate.getTime());
  const hour = refDate.getHours();
  const min = refDate.getMinutes();

  // 若事件本身已声明明确的 stableUntil 且尚未到达，直接续约至该时刻
  if (existingStableUntil) {
    const untilMs = floorToMinuteMs(Date.parse(existingStableUntil));
    if (Number.isFinite(untilMs) && untilMs - refMs >= 10 * 60_000 && untilMs - refMs <= MAX_STABLE_RENEW_MINUTES * 60_000) {
      return { targetEndMs: untilMs, reason: "explicit_stable_until" };
    }
  }

  // 1) 睡眠稳定态：夜间一次性续约到自然起床时间；午睡一次性续约到 14:00（不切片）
  if (state === "sleeping") {
    const wake = resolveWakeUpClock(lifeState, refDate);
    const inNightSleep = hour >= 21 || hour < wake.hour || (hour === wake.hour && min < wake.minute - 10);
    if (inNightSleep) {
      const target = new Date(refMs);
      if (hour >= 21) target.setDate(target.getDate() + 1);
      target.setHours(wake.hour, wake.minute, 0, 0);
      if (target.getTime() - refMs >= 10 * 60_000) {
        return { targetEndMs: target.getTime(), reason: "sleeping_until_wake" };
      }
    }
    // 午睡 / 小憩：12:00 ~ 14:15 一次性续到 14:00（最长不超过 14:30）
    if (hour >= 12 && (hour < 14 || (hour === 14 && min < 15))) {
      const target = new Date(refMs);
      target.setHours(14, 0, 0, 0);
      if (target.getTime() - refMs < 15 * 60_000) {
        target.setHours(14, 30, 0, 0);
      }
      if (target.getTime() - refMs >= 10 * 60_000) {
        return { targetEndMs: target.getTime(), reason: "nap_until_afternoon" };
      }
    }
    return null;
  }

  // 2) 上班 / 上课 / 专注办公 / 值班 / 拍戏 / 排练：一次性续约到午休或下班时间
  const isStableWork =
    state === "working"
    || /上班|办公|长会议|开会|上课|自习|值班|拍戏|排练|写代码|赶稿|专注工作/.test(title);
  if (isStableWork) {
    // 上午工作/上课（08:00 ~ 11:45）→ 续约到 12:00 午休
    if (hour >= 8 && (hour < 11 || (hour === 11 && min <= 45))) {
      const noon = new Date(refMs);
      noon.setHours(12, 0, 0, 0);
      if (noon.getTime() - refMs >= 10 * 60_000) {
        return { targetEndMs: noon.getTime(), reason: "working_until_noon" };
      }
    }
    // 下午工作/上课（13:00 ~ 下班前 15 分钟）→ 续约到下班时间
    const offWork = resolveOffWorkClock(lifeState);
    const offWorkMinutes = offWork.hour * 60 + offWork.minute;
    const curMinutes = hour * 60 + min;
    if (curMinutes >= 13 * 60 && curMinutes <= offWorkMinutes - 15) {
      const target = new Date(refMs);
      target.setHours(offWork.hour, offWork.minute, 0, 0);
      if (target.getTime() - refMs >= 10 * 60_000) {
        return { targetEndMs: target.getTime(), reason: "working_until_offwork" };
      }
    }
    // 晚间加班 / 晚自习 / 夜班（19:00 ~ 21:45）→ 续约到 22:00
    if (/加班|晚自习|夜班|值班/.test(title) && hour >= 19 && (hour < 21 || (hour === 21 && min <= 45))) {
      const target = new Date(refMs);
      target.setHours(22, 0, 0, 0);
      if (target.getTime() - refMs >= 10 * 60_000) {
        return { targetEndMs: target.getTime(), reason: "overtime_until_finish" };
      }
    }
    return null;
  }

  return null;
}

/** 判断一个末尾日程块是否属于「稳定状态」可由代码直接零调用续约到自然结束时刻（不切成小段） */
export function isStableRenewableBlock(
  lastBlock: CalendarScheduleItem | null,
  lifeState: CharacterLifeState,
  refTime: Date,
  economyMode = false,
): { renewable: boolean; extendMinutes: number; targetEndMs?: number; reason?: string } {
  if (!lastBlock) return { renewable: false, extendMinutes: 0 };

  // 有未消化的聊天锚点、聊天口述状况（兼容旧字段与 v2 队列）或活跃突发事件时，交由 AI 决定转折而非盲目续约
  const hasChatDeclared = (lifeState.chatDeclaredSituations?.length ?? 0) > 0
    || (lifeState.suddenEventState?.chatDeclaredQueue?.length ?? 0) > 0;
  if (lifeState.pendingAnchors.length > 0 || hasChatDeclared) {
    return { renewable: false, extendMinutes: 0, reason: "has_pending_anchor" };
  }
  if (lifeState.ongoingEvent?.status === "active") {
    return { renewable: false, extendMinutes: 0, reason: "has_ongoing_event" };
  }

  const state = inferActivityState(lastBlock);
  const title = lastBlock.title || "";
  const refMs = floorToMinuteMs(refTime.getTime());

  // 1 & 2) 睡眠、上班/上课/值班/长途行程：一次性续约至起床 / 午休 / 下班 / stableUntil
  const resolved = resolveStableTargetEndMs(state, title, lifeState, refTime, lastBlock.stableUntil);
  if (resolved) {
    const extendMinutes = Math.max(MIN_BLOCK_MINUTES, Math.round((resolved.targetEndMs - refMs) / 60_000));
    return {
      renewable: true,
      extendMinutes,
      targetEndMs: resolved.targetEndMs,
      reason: resolved.reason,
    };
  }

  // 3) 省钱模式下：居家休整块若尚未续约过，一次性延至下一个自然节点（最多 90 分钟）
  if (economyMode && state === "home" && lastBlock.blockSource !== "renew") {
    const hour = refTime.getHours();
    const target = new Date(refMs + 90 * 60_000);
    // 不越过常规饭点或夜间睡眠点
    if (hour < 12 && target.getHours() >= 12) target.setHours(12, 0, 0, 0);
    else if (hour < 18 && target.getHours() >= 18) target.setHours(18, 0, 0, 0);
    else if (hour < 23 && target.getHours() >= 23) target.setHours(23, 0, 0, 0);
    const ext = Math.round((target.getTime() - refMs) / 60_000);
    if (ext >= 20) {
      return { renewable: true, extendMinutes: ext, targetEndMs: target.getTime(), reason: "economy_home_renew" };
    }
  }

  return { renewable: false, extendMinutes: 0 };
}

// ── 3. 纯函数日程块构建与代码校验器（支持跨午夜拆分 + 路程补移动块） ─────────────

function splitRangeByMidnight(
  startMs: number,
  endMs: number,
): Array<{ date: string; startTime: string; endTime: string; startAt: string; endAt: string }> {
  const segments: Array<{ date: string; startTime: string; endTime: string; startAt: string; endAt: string }> = [];
  let cursor = floorToMinuteMs(startMs);
  const safeEnd = Math.max(cursor + 60_000, floorToMinuteMs(endMs));
  while (cursor < safeEnd) {
    const curDate = new Date(cursor);
    const dateIso = formatIsoDate(curDate);
    const nextDayStart = new Date(curDate.getFullYear(), curDate.getMonth(), curDate.getDate() + 1, 0, 0, 0, 0).getTime();
    const segEnd = Math.min(safeEnd, nextDayStart);
    const startTime = formatHHMM(curDate);
    // 跨午夜段截至 23:59（endAt 精确到次日 00:00:00），次日从 00:00 接续，避免 23:59-00:00 盲区
    const endTime = segEnd === nextDayStart ? "23:59" : formatHHMM(new Date(segEnd));
    if (isCalendarTimeRangeAllowed(startTime, endTime)) {
      segments.push({
        date: dateIso,
        startTime,
        endTime,
        startAt: new Date(cursor).toISOString(),
        endAt: new Date(segEnd).toISOString(),
      });
    } else if (startTime === "23:59" && segEnd === nextDayStart && safeEnd > nextDayStart) {
      // 恰好卡在 23:59 跨越午夜，直接进入次日 00:00 段，不丢失后续事件
      cursor = nextDayStart;
      continue;
    }
    cursor = segEnd;
  }
  return segments;
}

function makeScheduleItemsFromWindow(params: {
  startMs: number;
  endMs: number;
  title: string;
  node: WorldLocationNode;
  fromNode?: WorldLocationNode;
  activityState: WorldActivityState;
  availability: CalendarAvailability;
  blockSource: WorldBlockSource;
  companions?: string[];
  emoji?: string;
  eventTag?: WorldScheduleEventTag | null;
  detail?: string;
  moodNote?: string;
  isSuddenEvent?: boolean;
  subSteps?: CalendarScheduleItem["subSteps"];
  stableUntil?: string;
}): CalendarScheduleItem[] {
  const nowIso = new Date().toISOString();
  const segments = splitRangeByMidnight(params.startMs, params.endMs);
  // 严格道路名规则：移动块只在地图上存在真实道路名称时写入 location，无道路名时留空 ""，绝不写入「前往xx路上 / xx路程」
  const resolvedMovingLocation = params.activityState === "moving"
    ? findRoadNameBetweenNodes(params.fromNode, params.node)
    : params.node.name;

  const ensuredDetail = params.detail?.trim() || buildDefaultEventNarrative({
    title: params.title,
    locationName: params.node.name,
    activityState: params.activityState,
    fromLocationName: params.fromNode?.name,
    subSteps: params.subSteps,
  });
  const ensuredMoodNote = params.moodNote?.trim() || buildDefaultMoodNote(params.activityState);

  return segments.map((seg, idx) => ({
    id: `wt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${idx}`,
    date: seg.date,
    weekday: getWeekdayLabel(seg.date),
    startTime: seg.startTime,
    endTime: seg.endTime,
    startAt: seg.startAt,
    endAt: seg.endAt,
    location: resolvedMovingLocation,
    locationNodeId: params.node.id,
    ...(params.activityState === "moving" && params.fromNode
      ? {
        fromNodeId: params.fromNode.id,
        fromLocationName: params.fromNode.name,
        toNodeId: params.node.id,
        toLocationName: params.node.name,
      }
      : {}),
    title: params.title.slice(0, 40),
    emoji: sanitizeScheduleEmoji(params.emoji || (params.activityState === "moving" ? "🚶" : params.activityState === "sleeping" ? "💤" : undefined)),
    colorKey: pickScheduleColorKey(`${seg.date}-${seg.startTime}-${params.title}`),
    source: "generated",
    blockSource: params.blockSource,
    availability: params.availability,
    activityState: params.activityState,
    companions: params.companions?.length ? params.companions.slice(0, 6) : undefined,
    eventTag: idx === 0 ? (params.eventTag ?? null) : null,
    kind: params.isSuddenEvent || params.eventTag ? "event" : "activity",
    importanceTier: params.isSuddenEvent || params.eventTag ? "notable" : "routine",
    detail: ensuredDetail,
    moodNote: ensuredMoodNote,
    ...(params.isSuddenEvent ? { isSuddenEvent: true } : {}),
    ...(idx === 0 && params.subSteps?.length ? { subSteps: params.subSteps } : {}),
    ...(params.stableUntil ? { stableUntil: params.stableUntil } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  }));
}

/**
 * 核心代码校验器（以「完整事件」为单位）：
 * 1. 绝不写入 <= cutoffMs 的过去部分，起始时刻精确对齐分钟；
 * 2. 地点强校验为已有节点池中的节点；
 * 3. 时长由 AI 按现实估算，代码只做 [minEventMinutes, maxEventMinutes] 上下限夹取；
 *    若事件属于睡觉/上班等稳定状态，自动补全到自然起床/午休/下班时间，不切碎；
 * 4. 跨节点通勤自动折叠为该事件的第一个 subStep（保留地图移动动画），不再拆出独立顶层块；
 * 5. 若 AI 误返回多段过短同类块，自动合并为同一事件，并确保每条事件都有完整 detail 叙述；
 * 6. 事件标签强度严格限幅 1~3。
 */
export function validateAndAdjustProposedBlocks(params: {
  cutoffMs: number;
  startFromMs: number;
  windowMaxMinutes: number;
  minEventMinutes?: number;
  lifeState?: CharacterLifeState;
  cohabitingPresence?: CohabitingUserPresence;
  otherUserNames?: Set<string>;
  previousNode: WorldLocationNode;
  nodes: WorldLocationNode[];
  proposed: RawAiTimelineBlock[];
  blockSource: WorldBlockSource;
  allowTravelOverflow?: boolean;
}): {
  valid: boolean;
  items: CalendarScheduleItem[];
  emittedEventTags: Array<{ tag: WorldScheduleEventTag; node: WorldLocationNode; timestamp: string }>;
  reason?: string;
} {
  const safeMinEvent = Math.max(
    MIN_BLOCK_MINUTES,
    Math.min(120, Math.round(params.minEventMinutes ?? 30)),
  );
  const safeMaxEvent = Math.max(
    safeMinEvent,
    Math.min(MAX_ROLLING_WINDOW_HARD_CAP, Math.round(params.windowMaxMinutes)),
  );
  const startCursor = floorToMinuteMs(Math.max(params.cutoffMs, params.startFromMs));

  if (!Array.isArray(params.proposed) || params.proposed.length === 0) {
    return { valid: false, items: [], emittedEventTags: [], reason: "empty_blocks" };
  }

  // 若 AI 误拆了多段同类/短块，先在原始层合并相邻过短同类事件，保证以「完整事件」落地
  const validRawList = params.proposed.filter(b => Boolean(String(b.activity || "").trim()));
  if (validRawList.length === 0) {
    return { valid: false, items: [], emittedEventTags: [], reason: "empty_blocks" };
  }

  const normalizedProposed: RawAiTimelineBlock[] = [];
  for (const raw of validRawList.slice(0, 4)) {
    if (normalizedProposed.length === 0) {
      normalizedProposed.push({ ...raw, subSteps: raw.subSteps ? [...raw.subSteps] : undefined });
      continue;
    }
    const prev = normalizedProposed[normalizedProposed.length - 1];
    const prevDur = Math.round(Number(prev.durationMinutes) || safeMinEvent);
    const curDur = Math.round(Number(raw.durationMinutes) || safeMinEvent);
    const prevState = normalizeActivityState(prev.activityState, String(prev.activity || ""));
    const curState = normalizeActivityState(raw.activityState, String(raw.activity || ""));
    const shouldMerge =
      params.blockSource === "rolling"
      || prevState === curState && (prevDur < safeMinEvent || curDur < safeMinEvent || prevState === "sleeping" || prevState === "working");

    if (shouldMerge && (prevDur + curDur) <= safeMaxEvent) {
      const mergedSteps: RawAiSubStep[] = prev.subSteps?.length
        ? [...prev.subSteps]
        : [{
          durationMinutes: prevDur,
          title: String(prev.activity || "").trim(),
          locationNodeId: prev.locationNodeId,
          locationName: prev.locationName,
          activityState: prevState,
        }];
      if (raw.subSteps?.length) {
        mergedSteps.push(...raw.subSteps);
      } else {
        mergedSteps.push({
          durationMinutes: curDur,
          title: String(raw.activity || "").trim(),
          locationNodeId: raw.locationNodeId,
          locationName: raw.locationName,
          activityState: curState,
        });
      }
      const prevDetail = String(prev.detail || "").trim();
      const curDetail = String(raw.detail || "").trim();
      prev.durationMinutes = prevDur + curDur;
      prev.subSteps = mergedSteps.slice(0, 8);
      if (curDetail && curDetail !== prevDetail) {
        prev.detail = prevDetail ? `${prevDetail}；${curDetail}`.slice(0, 220) : curDetail;
      }
      if (!prev.moodNote && raw.moodNote) prev.moodNote = raw.moodNote;
      if (raw.isSuddenEvent) prev.isSuddenEvent = true;
      if (!prev.eventTag && raw.eventTag) prev.eventTag = raw.eventTag;
    } else {
      normalizedProposed.push({ ...raw, subSteps: raw.subSteps ? [...raw.subSteps] : undefined });
    }
  }

  // 滚动生成严格每次只落 1 件完整事件，不在单次调用里堆多条顶层日程
  const blocksToCommit = params.blockSource === "rolling"
    ? normalizedProposed.slice(0, 1)
    : normalizedProposed.slice(0, 2);

  const items: CalendarScheduleItem[] = [];
  const emittedEventTags: Array<{ tag: WorldScheduleEventTag; node: WorldLocationNode; timestamp: string }> = [];
  let cursorMs = startCursor;
  let currentNode = params.previousNode;

  for (const raw of blocksToCommit) {
    const title = String(raw.activity || "").trim();
    if (!title) continue;

    const targetNode = resolveLocationNode(params.nodes, raw.locationNodeId, raw.locationName, currentNode);
    const activityState = normalizeActivityState(raw.activityState, `${title} ${targetNode.name}`);
    const availability = normalizeAvailability(raw.availability, activityState);
    let companionList = Array.isArray(raw.companions)
      ? raw.companions
        .map(c => String(c || "").trim())
        .filter(Boolean)
        .filter(name => !params.otherUserNames?.has(name))
        .slice(0, 6)
      : [];
    // 同居且绑定用户未外出：角色处于居家时段（非明确独处/关门闭关）时，自然确保同居用户在场
    const cohab = params.cohabitingPresence;
    const isHomeNode = activityState === "home" || targetNode.category === "home";
    const isExplicitSolo = /独自|一个人|关门|锁门|闭关|独处/.test(title);
    if (
      cohab?.cohabiting
      && cohab.isHomeWithCharacter
      && cohab.boundUserName
      && isHomeNode
      && activityState !== "moving"
      && !isExplicitSolo
      && !companionList.includes(cohab.boundUserName)
    ) {
      companionList = [cohab.boundUserName, ...companionList].slice(0, 6);
    }
    const companions = companionList.length > 0 ? companionList : undefined;

    // 路程估算：跨地点时把通勤折叠为本事件首个 subStep，不单独拆分顶层日程块
    const travelMin = activityState !== "moving"
      ? estimateTravelMinutesBetweenNodes(currentNode, targetNode)
      : 0;
    const cappedTravel = travelMin > 0 ? Math.min(travelMin, 60) : 0;

    // 时长由 AI 按现实估算，代码仅做 [minEventMinutes, maxEventMinutes] 夹取
    const aiRequestedMin = Math.round(Number(raw.durationMinutes) || Math.max(45, safeMinEvent));
    let durMin = Math.max(safeMinEvent, Math.min(safeMaxEvent, aiRequestedMin));
    if (activityState === "moving" && travelMin > durMin) {
      durMin = Math.min(safeMaxEvent, travelMin);
    }
    if (cappedTravel > 0 && durMin < cappedTravel + 15) {
      durMin = Math.min(params.allowTravelOverflow ? safeMaxEvent + cappedTravel : safeMaxEvent, cappedTravel + 20);
    }

    // 若该事件属于睡觉/上班稳定状态，直接一次性覆盖到自然起床/午休/下班时间，不切成短块
    let stableUntil: string | undefined;
    if (params.lifeState && (activityState === "sleeping" || activityState === "working")) {
      const stableTarget = resolveStableTargetEndMs(activityState, title, params.lifeState, new Date(cursorMs));
      if (stableTarget) {
        const stableDur = Math.round((stableTarget.targetEndMs - cursorMs) / 60_000);
        if (stableDur >= safeMinEvent && stableDur <= MAX_STABLE_RENEW_MINUTES) {
          durMin = Math.max(durMin, stableDur);
          stableUntil = new Date(cursorMs + durMin * 60_000).toISOString();
        }
      }
    }

    const endMs = floorToMinuteMs(cursorMs + durMin * 60_000);
    const eventTag = sanitizeEventTag(raw.eventTag);

    // 整理子步骤 subSteps：跨节点移动自动前置为第一个子步骤，其余由 AI 提供的子步骤自然衔接
    const rawStepsInput: RawAiSubStep[] = Array.isArray(raw.subSteps) ? [...raw.subSteps] : [];
    const firstStepAlreadyMoving = rawStepsInput.length > 0 && normalizeActivityState(
      rawStepsInput[0].activityState,
      String(rawStepsInput[0].title || ""),
    ) === "moving";

    if (cappedTravel > 0 && !firstStepAlreadyMoving) {
      rawStepsInput.unshift({
        durationMinutes: cappedTravel,
        title: `前往${targetNode.name}`,
        locationNodeId: targetNode.id,
        locationName: targetNode.name,
        activityState: "moving",
      });
      if (rawStepsInput.length === 1) {
        rawStepsInput.push({
          durationMinutes: Math.max(10, durMin - cappedTravel),
          title,
          locationNodeId: targetNode.id,
          locationName: targetNode.name,
          activityState,
        });
      }
    }

    let subSteps: CalendarScheduleItem["subSteps"];
    if (rawStepsInput.length > 0) {
      const builtSteps: NonNullable<CalendarScheduleItem["subSteps"]> = [];
      let stepCursor = cursorMs;
      let stepNode = currentNode;
      const slicedSteps = rawStepsInput.slice(0, 8);
      for (let si = 0; si < slicedSteps.length; si += 1) {
        const rawStep = slicedSteps[si];
        const sTitle = String(rawStep.title || "").trim().slice(0, 32);
        if (!sTitle || stepCursor >= endMs) continue;
        const leftMin = Math.max(1, Math.round((endMs - stepCursor) / 60_000));
        const isLastStep = si === slicedSteps.length - 1;
        const sDur = isLastStep
          ? leftMin
          : Math.max(2, Math.min(leftMin, Math.round(Number(rawStep.durationMinutes) || Math.ceil(leftMin / Math.max(1, slicedSteps.length - si)))));
        const sEnd = isLastStep ? endMs : Math.min(endMs, stepCursor + sDur * 60_000);
        const sNode = resolveLocationNode(params.nodes, rawStep.locationNodeId, rawStep.locationName, targetNode);
        const sState = normalizeActivityState(rawStep.activityState, `${sTitle} ${sNode.name}`);
        builtSteps.push({
          startTime: formatHHMM(new Date(stepCursor)),
          endTime: formatHHMM(new Date(sEnd)),
          title: sTitle,
          location: sState === "moving" ? (findRoadNameBetweenNodes(stepNode, sNode) || undefined) : sNode.name,
          locationNodeId: sNode.id,
          activityState: sState,
          ...(sState === "moving"
            ? {
              fromNodeId: stepNode.id,
              toNodeId: sNode.id,
              fromLocationName: stepNode.name,
              toLocationName: sNode.name,
            }
            : {}),
        });
        stepCursor = sEnd;
        stepNode = sNode;
      }
      if (builtSteps.length > 0) subSteps = builtSteps;
    }

    const detailText = typeof raw.detail === "string" && raw.detail.trim()
      ? raw.detail.trim().slice(0, 220)
      : buildDefaultEventNarrative({
        title,
        locationName: targetNode.name,
        activityState,
        fromLocationName: activityState === "moving" ? currentNode.name : undefined,
        subSteps,
      });
    const moodNoteText = typeof raw.moodNote === "string" && raw.moodNote.trim()
      ? raw.moodNote.trim().slice(0, 80)
      : buildDefaultMoodNote(activityState);

    const created = makeScheduleItemsFromWindow({
      startMs: cursorMs,
      endMs,
      title,
      node: targetNode,
      fromNode: activityState === "moving" ? currentNode : undefined,
      activityState,
      availability,
      blockSource: params.blockSource,
      companions,
      emoji: raw.emoji,
      eventTag,
      detail: detailText,
      moodNote: moodNoteText,
      isSuddenEvent: Boolean(raw.isSuddenEvent),
      subSteps,
      stableUntil,
    });
    items.push(...created);
    if (eventTag) {
      emittedEventTags.push({
        tag: eventTag,
        node: targetNode,
        timestamp: new Date(cursorMs).toISOString(),
      });
    }
    cursorMs = endMs;
    currentNode = targetNode;
  }

  if (items.length === 0) {
    return { valid: false, items: [], emittedEventTags: [], reason: "no_valid_items" };
  }

  return { valid: true, items, emittedEventTags };
}

// ── 4. 落库辅助（同步日程时间线 + currentStatus 派生缓存 + 世界事件发布） ──────

function commitValidatedTimelineBlocks(params: {
  characterId: string;
  characterName: string;
  cutoff: Date;
  items: CalendarScheduleItem[];
  emittedEventTags?: Array<{ tag: WorldScheduleEventTag; node: WorldLocationNode; timestamp: string }>;
  eventSource?: "schedule" | "chat" | "story";
  clearPendingAnchors?: boolean;
  minEventMinutes?: number;
  now?: Date;
}): void {
  const now = params.now ?? new Date();
  const minEventMinutes = params.minEventMinutes ?? loadWorldScheduleSettings().minEventMinutes;
  replaceCharacterFutureScheduleItems(params.characterId, params.cutoff, params.items, {
    preserveManualAndReminders: true,
    minEventMinutes,
  });

  // 同步更新 lifeState.currentStatus 缓存，保证旧组件/聊天状态栏即时一致
  const derived = deriveCharacterLocationFromSchedule(params.characterId, now);
  const state = loadCharacterLifeState(params.characterId);
  if (derived.block) {
    const nextStatus = {
      activity: derived.activity || derived.block.title,
      location: derived.status === "moving"
        ? (derived.block.location?.trim() || "")
        : (derived.nodeName || ""),
      availability: derived.availability || "available",
      reason: derived.availability && derived.availability !== "available" ? (derived.activity || "") : "",
      emoji: derived.block.emoji,
      startedAt: derived.block.startAt || now.toISOString(),
      expectedEndAt: derived.block.endAt,
      source: (derived.block.blockSource === "chat_change" || derived.block.blockSource === "story"
        ? "chat_decision"
        : "simulation") as "chat_decision" | "simulation",
    };
    saveCharacterLifeState({
      ...state,
      currentStatus: nextStatus,
      ...(params.clearPendingAnchors ? { pendingAnchors: [] } : {}),
    });
  } else if (params.clearPendingAnchors && state.pendingAnchors.length > 0) {
    saveCharacterLifeState({ ...state, pendingAnchors: [] });
  }

  // 将带事件标签的日程块发布至世界事件总线（解耦供金融/剧情等模块订阅）
  for (const entry of params.emittedEventTags ?? []) {
    publishWorldEvent({
      actorId: params.characterId,
      actorName: params.characterName,
      actorType: "character",
      locationNodeId: entry.node.id,
      locationName: entry.node.name,
      type: entry.tag.type,
      summary: entry.tag.summary || `${params.characterName}在${entry.node.name}：${entry.tag.type}`,
      impact: entry.tag.industry || entry.tag.company
        ? {
          industry: entry.tag.industry,
          company: entry.tag.company,
          direction: entry.tag.direction,
          intensity: entry.tag.intensity ?? 1,
        }
        : undefined,
      source: params.eventSource ?? "schedule",
      timestamp: entry.timestamp,
    });
  }

  notifyTimelineUpdated({ characterId: params.characterId });
}

// ── 5. 续约、即时补覆与降级兜底（0 次 AI 调用，永不留空档，永不缺叙述） ─────────

function applyDeterministicExtension(params: {
  characterId: string;
  characterName: string;
  now: Date;
  horizonEnd: Date | null;
  lastBlock: CalendarScheduleItem | null;
  extendMinutes: number;
  targetEndMs?: number;
  startFromMs?: number;
  blockSource: "renew" | "fallback";
}): void {
  const nodes = buildWorldLocationNodesForCharacter(params.characterId);
  const last = params.lastBlock;
  const fallbackNode = resolveLocationNode(
    nodes,
    last?.toNodeId || last?.locationNodeId,
    last?.toLocationName || last?.location,
    nodes[0],
  );
  const rawStartMs = params.startFromMs
    ?? (params.horizonEnd ? params.horizonEnd.getTime() : params.now.getTime());
  const startMs = floorToMinuteMs(rawStartMs);

  let endMs: number;
  if (params.targetEndMs && Number.isFinite(params.targetEndMs) && params.targetEndMs > startMs + MIN_BLOCK_MINUTES * 60_000) {
    const cappedTarget = Math.min(params.targetEndMs, startMs + MAX_STABLE_RENEW_MINUTES * 60_000);
    endMs = floorToMinuteMs(cappedTarget);
  } else {
    const cap = params.blockSource === "renew" ? MAX_STABLE_RENEW_MINUTES : MAX_ROLLING_WINDOW_HARD_CAP;
    const durMin = Math.max(MIN_BLOCK_MINUTES, Math.min(cap, Math.round(params.extendMinutes)));
    endMs = floorToMinuteMs(startMs + durMin * 60_000);
  }
  // 确保覆盖到至少超过 now 若干分钟，避免落盘瞬间又落空
  const minCoverEnd = floorToMinuteMs(params.now.getTime()) + MIN_BLOCK_MINUTES * 60_000;
  if (endMs < minCoverEnd) {
    endMs = minCoverEnd;
  }

  const refDate = new Date(startMs);
  const isNightHour = refDate.getHours() >= 23 || refDate.getHours() < 6;
  let activityState: WorldActivityState = last
    ? inferActivityState(last)
    : (isNightHour ? "sleeping" : "home");
  let title = last?.title || (activityState === "sleeping" ? "就寝入睡" : "在室内休整");
  // 若上一块刚好是移动中，延长时自然落地为抵达后活动
  if (activityState === "moving") {
    activityState = fallbackNode.category === "home" ? "home" : fallbackNode.category === "work" ? "working" : "out";
    title = `在${fallbackNode.name}停留`;
  }
  const availability = normalizeAvailability(last?.availability, activityState);

  const inheritedDetail = last && inferActivityState(last) === activityState && last.detail?.trim()
    ? last.detail.trim()
    : undefined;
  const detail = inheritedDetail || buildDefaultEventNarrative({
    title,
    locationName: fallbackNode.name,
    activityState,
  });
  const moodNote = last?.moodNote?.trim() || buildDefaultMoodNote(activityState);

  const items = makeScheduleItemsFromWindow({
    startMs,
    endMs,
    title,
    node: fallbackNode,
    activityState,
    availability,
    blockSource: params.blockSource,
    companions: last?.companions,
    emoji: last?.emoji,
    detail,
    moodNote,
    stableUntil: params.blockSource === "renew" ? new Date(endMs).toISOString() : undefined,
  });

  // 续约/降级从 startMs 往后接续（若当天已有同名/同稳定态块，storage 会自动原地延长合并，绝不堆叠重复块）
  commitValidatedTimelineBlocks({
    characterId: params.characterId,
    characterName: params.characterName,
    cutoff: new Date(startMs),
    items,
    now: params.now,
  });
  recordWorldScheduleMetric(params.blockSource === "renew" ? "renew" : "fallback", 1, params.now);
}

/** 计算在当前时刻缺失覆盖时，应该从何时起补齐（消除跨午夜 00:00~00:07 等短缺口） */
function resolveGapStartMs(lastBlock: CalendarScheduleItem | null, now: Date): number {
  const nowFloor = floorToMinuteMs(now.getTime());
  if (lastBlock) {
    const lastRange = resolveBlockTimeRangeMs(lastBlock);
    if (lastRange && lastRange.endMs <= nowFloor) {
      const gapMin = (nowFloor - lastRange.endMs) / 60_000;
      // 刚结束不久（<= 30 分钟，含跨午夜 23:59 → 00:07）：从上一块结束时刻无缝接续，彻底消除空白隙
      if (gapMin <= 30) {
        return floorToMinuteMs(lastRange.endMs);
      }
    }
  }
  // 凌晨 00:00~00:30 且今天尚无块：从 00:00 接起
  if (now.getHours() === 0 && now.getMinutes() <= 30) {
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime();
    return dayStart;
  }
  return nowFloor;
}

/**
 * 同步零调用即时覆盖检查：确保在凌晨跨午夜（如 00:07）或冷启动的瞬间，
 * 处于睡眠/上班等稳定态或深夜空白期的角色立刻被代码续约覆盖，不必等待定时器或 AI 响应。
 */
export function ensureImmediateCoverageForEligibleCharacters(now = new Date()): number {
  const settings = loadWorldScheduleSettings();
  if (!settings.enabled) return 0;
  const eligibleIds = listEligibleWorldScheduleCharacterIds();
  if (eligibleIds.length === 0) return 0;
  const charMap = new Map(loadCharacters().map(c => [c.id, c]));
  let covered = 0;

  for (const cid of eligibleIds) {
    const active = getActiveScheduleBlockAt(cid, now);
    if (active) continue;

    const char = charMap.get(cid);
    if (!char) continue;
    const lifeState = loadCharacterLifeState(cid);
    const lastBlock = getLatestScheduleBlockUpTo(cid, now);
    const gapStartMs = resolveGapStartMs(lastBlock, now);
    const stableCheck = isStableRenewableBlock(lastBlock, lifeState, new Date(gapStartMs), settings.economyMode);

    if (stableCheck.renewable && stableCheck.targetEndMs && stableCheck.targetEndMs > now.getTime()) {
      applyDeterministicExtension({
        characterId: cid,
        characterName: char.name,
        now,
        horizonEnd: new Date(gapStartMs),
        startFromMs: gapStartMs,
        lastBlock,
        extendMinutes: stableCheck.extendMinutes,
        targetEndMs: stableCheck.targetEndMs,
        blockSource: "renew",
      });
      covered += 1;
      continue;
    }

    // 深夜/凌晨（23:00 ~ 06:00）且完全无活跃块：直接由代码落地睡眠块至次日起床，保证 00:07 等时刻永不留空
    const hour = now.getHours();
    if ((hour >= 23 || hour < 6) && lifeState.pendingAnchors.length === 0 && lifeState.ongoingEvent?.status !== "active") {
      const wakeTarget = resolveStableTargetEndMs("sleeping", "就寝入睡", lifeState, new Date(gapStartMs));
      if (wakeTarget && wakeTarget.targetEndMs > now.getTime()) {
        const homeNodes = buildWorldLocationNodesForCharacter(cid);
        const homeNode = homeNodes.find(n => n.category === "home") ?? homeNodes[0];
        const sleepStart = gapStartMs;
        const sleepEnd = wakeTarget.targetEndMs;
        const sleepItems = makeScheduleItemsFromWindow({
          startMs: sleepStart,
          endMs: sleepEnd,
          title: lastBlock && inferActivityState(lastBlock) === "sleeping" ? lastBlock.title : "就寝入睡",
          node: homeNode,
          activityState: "sleeping",
          availability: "unreachable",
          blockSource: "renew",
          emoji: "💤",
          detail: lastBlock && inferActivityState(lastBlock) === "sleeping" && lastBlock.detail?.trim()
            ? lastBlock.detail.trim()
            : buildDefaultEventNarrative({ title: "就寝入睡", locationName: homeNode.name, activityState: "sleeping" }),
          moodNote: lastBlock?.moodNote?.trim() || "安稳平静",
          stableUntil: new Date(sleepEnd).toISOString(),
        });
        commitValidatedTimelineBlocks({
          characterId: cid,
          characterName: char.name,
          cutoff: new Date(sleepStart),
          items: sleepItems,
          now,
        });
        recordWorldScheduleMetric("renew", 1, now);
        covered += 1;
      }
    }
  }

  return covered;
}

// ── 6. LLM 批量滚动生成（日历统一绑定 + 子标签精准预设 + 合并调用 + 重试 + 降级） ──

type CalendarBindingBundle = {
  apiConfig: ApiConfig;
  imageConfigId?: string;
  preset: PresetConfig | null;
  worldBooks: WorldBookConfig[];
  regexes: RegexConfig[];
};

/**
 * 统一解析「日历 (calendar)」配置绑定：
 * 优先级：角色日历覆盖 > 角色默认 > 日历 APP 绑定 > 全局绑定；
 * 世界书自动与全局叠加；用户身份严禁走 APP/全局兜底（由 resolveCohabitingUserPresence 独立隔离）。
 */
function resolveCalendarBindingBundle(characterIds: string[]): CalendarBindingBundle | null {
  const bindings = loadBindingConfig();
  const apiConfigs = loadApiConfigs();
  const presets = loadPresets();
  const allWorldBooks = loadWorldBooks();
  const allRegexes = loadRegexes();

  let chosenApi: ApiConfig | null = null;
  let chosenImageConfigId: string | undefined;
  let chosenPreset: PresetConfig | null = null;
  const wbIdSet = new Set<string>();
  const regexIdSet = new Set<string>();

  for (const cid of characterIds) {
    const slot = resolveBinding(bindings, cid, "calendar");
    if (!chosenApi && slot.apiConfigId) {
      chosenApi = apiConfigs.find(a => a.id === slot.apiConfigId) ?? null;
    }
    if (!chosenImageConfigId && slot.imageConfigId) {
      chosenImageConfigId = slot.imageConfigId;
    }
    if (!chosenPreset && slot.presetId) {
      chosenPreset = presets.find(p => p.id === slot.presetId) ?? null;
    }
    for (const wbId of slot.worldBookIds ?? []) wbIdSet.add(wbId);
    for (const rxId of slot.regexIds ?? []) regexIdSet.add(rxId);
  }

  if (!chosenApi) {
    const fallbackSlot = resolveBinding(bindings, undefined, "calendar");
    chosenApi = (fallbackSlot.apiConfigId ? apiConfigs.find(a => a.id === fallbackSlot.apiConfigId) : null)
      ?? apiConfigs[0]
      ?? null;
    if (!chosenPreset && fallbackSlot.presetId) {
      chosenPreset = presets.find(p => p.id === fallbackSlot.presetId) ?? null;
    }
    for (const wbId of fallbackSlot.worldBookIds ?? []) wbIdSet.add(wbId);
    for (const rxId of fallbackSlot.regexIds ?? []) regexIdSet.add(rxId);
  }
  if (!chosenApi) return null;

  if (!chosenPreset) {
    chosenPreset = presets.find(p => p.builtIn) ?? null;
  }

  const worldBooks = wbIdSet.size > 0
    ? allWorldBooks.filter(wb => wbIdSet.has(wb.id))
    : [];
  const regexes = regexIdSet.size > 0
    ? allRegexes.filter(rx => regexIdSet.has(rx.id))
    : [];

  return {
    apiConfig: chosenApi,
    imageConfigId: chosenImageConfigId,
    preset: chosenPreset,
    worldBooks,
    regexes,
  };
}

/**
 * 按标准 matchesActiveTags 逻辑完整提取日历预设条目（不做硬字数截断）：
 * 同时完整保留无标签全通用条目（含基础人设、用户设定、记忆等）与命中对应 calendar 子标签的条目。
 */
function extractScopedCalendarPresetPrompt(
  preset: PresetConfig | null,
  activeTags: string[],
  macroEngine: MacroEngine,
): string {
  if (!preset || !Array.isArray(preset.prompts) || preset.prompts.length === 0) return "";
  const promptById = new Map(preset.prompts.map(p => [p.identifier, p]));
  const orderedEntries = Array.isArray(preset.prompt_order) && preset.prompt_order.length > 0
    ? preset.prompt_order
    : preset.prompts.map(p => ({ identifier: p.identifier, enabled: p.enabled !== false }));

  const chunks: string[] = [];

  for (const orderEntry of orderedEntries) {
    if (orderEntry.enabled === false) continue;
    const p = promptById.get(orderEntry.identifier);
    if (!p || p.marker || p.enabled === false) continue;

    const entryTags = getPromptTags(p);
    // 标准 matchesActiveTags：无标签全通用条目 + 显式命中 activeTags 的条目均完整放行
    if (!matchesActiveTags(entryTags, activeTags)) continue;

    const expanded = postProcessTrim(macroEngine.expand(p.content || "")).trim();
    if (!expanded) continue;
    chunks.push(expanded);
  }

  return chunks.join("\n\n").trim();
}

/** 从绑定的日历/角色/全局世界书中按当前地点与角色关键词紧凑激活设定（严控 Token） */
function extractCompactCalendarWorldBookContext(
  worldBooks: WorldBookConfig[],
  activationText: string,
  macroEngine: MacroEngine,
  maxChars = 700,
): string {
  if (!worldBooks.length) return "";
  const lowerAct = activationText.toLowerCase();
  const matched: Array<{ order: number; text: string }> = [];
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
      matched.push({ order: Number(entry.insertion_order) || 100, text: expanded.slice(0, 180) });
    }
  }

  matched.sort((a, b) => a.order - b.order);
  const lines: string[] = [];
  let used = 0;
  for (const item of matched) {
    if (used + item.text.length > maxChars) {
      const left = maxChars - used;
      if (left > 40) lines.push(`- ${item.text.slice(0, left - 3)}…`);
      break;
    }
    lines.push(`- ${item.text}`);
    used += item.text.length + 3;
  }
  return lines.join("\n");
}

function applyCalendarDisplayRegexToBlocks(
  items: CalendarScheduleItem[],
  regexes: RegexConfig[],
  activeTags: string[],
  characterName: string,
  userName: string,
): CalendarScheduleItem[] {
  if (!regexes.length || !items.length) return items;
  const macroEngine = new MacroEngine(characterName, userName);
  return items.map(item => {
    let nextDetail = item.detail;
    let nextMood = item.moodNote;
    try {
      if (nextDetail) {
        const processed = applyOutputRegex(nextDetail, regexes, { macroEngine, activeTags }).trim();
        if (processed) nextDetail = processed.slice(0, 220);
      }
      if (nextMood) {
        const processedMood = applyOutputRegex(nextMood, regexes, { macroEngine, activeTags }).trim();
        if (processedMood) nextMood = processedMood.slice(0, 80);
      }
    } catch {
      // 忽略异常正则，保留原始展示文本
    }
    return { ...item, detail: nextDetail, moodNote: nextMood };
  });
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

type BatchRollCandidate = {
  characterId: string;
  characterName: string;
  personaBrief: string;
  lifeState: CharacterLifeState;
  nodes: WorldLocationNode[];
  previousNode: WorldLocationNode;
  startFromMs: number;
  lastBlock: CalendarScheduleItem | null;
  suddenDirective?: SuddenEventRollDirective;
};

function formatAssociatedNpcsForSchedule(
  characterId: string,
  allCharacters: ReturnType<typeof loadCharacters>,
  now: Date,
): string {
  const npcs = listAssociatedNpcsForCharacter(characterId, allCharacters);
  if (npcs.length === 0) return "";
  const ruleLabel = (rule?: string) => {
    if (rule === "work") return "跟工作";
    if (rule === "home") return "守住处";
    if (rule === "on_call") return "随叫随到";
    if (rule === "companion") return "同行现身";
    return "常驻";
  };
  return npcs
    .slice(0, 6)
    .map(n => {
      if (n.npcKind === "fixed") {
        const open = isWithinBusinessHours(n.businessHours, now);
        const locPart = n.defaultLocationName ? `@${n.defaultLocationName}` : "";
        return `${n.name}(${n.relationToChar || "固定NPC"}${locPart}${open ? ",营业中" : ",已打烊"})`;
      }
      return `${n.name}(${n.relationToChar || "主要NPC"}/${ruleLabel(n.followRule)}${n.defaultLocationName ? `@${n.defaultLocationName}` : ""})`;
    })
    .join("、");
}

function buildCompactBatchRollPrompt(
  candidates: BatchRollCandidate[],
  now: Date,
  windowMaxMinutes: number,
  minEventMinutes: number,
  options?: { retryHint?: string; allowGlobalEvent?: boolean },
): { prompt: string; hasFinanceHints: boolean; hasSuddenActive: boolean; activationText: string } {
  const todayIso = formatIsoDate(now);
  const dayCtx = getRealCalendarDayContext(todayIso);
  const geo = loadShopGeo();
  const localCity = geo.cities.find(c => c.id === geo.localCityId)?.name || "本地";
  const weather = getLogisticsWeatherForCity(localCity, todayIso);
  const recentEvents = loadRecentWorldEvents(5);
  const allCharacters = loadCharacters();
  let hasFinanceHints = false;
  let hasSuddenActive = false;
  const activationParts: string[] = [localCity, dayCtx.summaryText];

  const charSnapshots = candidates.map(c => {
    const mood = applyMoodDecay(c.lifeState.mood, now);
    const nodeTable = c.nodes.slice(0, 14).map(n => `${n.id}=${n.name}(${n.category})`).join("; ");
    const anchors = c.lifeState.pendingAnchors.slice(-2).map(a => `${a.activity}${a.location ? `@${a.location}` : ""}`).join("；");
    const financeHints = collectFinanceScheduleHintsForCharacter(c.characterId, now);
    if (financeHints.length > 0) hasFinanceHints = true;
    if (c.suddenDirective && c.suddenDirective.action !== "none") hasSuddenActive = true;
    const shoppingHints = collectShoppingScheduleHintsForCharacter(c.characterId, now);
    const intelHints = collectIntelScheduleHintsForCharacter(c.characterId, now);
    const associatedNpcsLine = formatAssociatedNpcsForSchedule(c.characterId, allCharacters, now);
    const cohab = resolveCohabitingUserPresence(c.characterId, now);
    const boundUserAcctId = cohab.boundUserEntityId ? resolveEffectiveUserAccountId(cohab.boundUserEntityId) : null;
    const spendSnap = getSpendableAssetsSnapshot(getCharAccountId(c.characterId), boundUserAcctId);
    const bankBrief = spendSnap.bankTotal > 0 ? `银行卡${formatFuzzyAmount(spendSnap.bankTotal)}` : "";
    const subBrief = spendSnap.subCardTotal > 0
      ? `可用副卡${formatFuzzyAmount(spendSnap.subCardTotal)}(${spendSnap.subCards.slice(0, 2).map(s => s.ownerName.slice(0, 5)).join("/")})`
      : "";
    const assetBriefParts = [
      `零钱${formatFuzzyAmount(spendSnap.walletCash)}`,
      bankBrief,
      subBrief,
      `总可用${formatFuzzyAmount(spendSnap.totalSpendable)}`,
    ].filter(Boolean);
    const assetLine = `${assetBriefParts.join("，")}（零钱不足或大额消费可直接用银行卡/副卡，勿因零钱少就认为没钱）`;
    const cohabLine = cohab.cohabiting
      ? (cohab.isHomeWithCharacter
        ? `与绑定用户「${cohab.boundUserName}」同居，且${cohab.boundUserName}此刻在家未外出（居家时段请自然带上${cohab.boundUserName}并列入 companions；严禁出现其他用户）`
        : `与绑定用户「${cohab.boundUserName}」同居，但${cohab.boundUserName}当前暂时外出（${cohab.awayLocation || cohab.awaySnippet || "不在家"}），居家时段按独处安排`)
      : (cohab.boundUser
        ? `未与绑定用户「${cohab.boundUserName}」同居（仅明确见面或锚点提及才同框，严禁串入其他用户）`
        : "无同居用户");
    const imprints = (c.lifeState.lifeImprints ?? []).map(i => i.text).join("；");
    activationParts.push(c.characterName, c.previousNode.name, anchors, c.lastBlock?.title || "");
    return [
      `- id=${c.characterId}｜名=${c.characterName}｜人设=${c.personaBrief}`,
      `  上一事件=${c.lastBlock ? `${c.lastBlock.startTime}-${c.lastBlock.endTime} ${c.lastBlock.title}@${c.previousNode.name}(${c.previousNode.id})` : "无"}｜新事件起始=${formatHHMM(new Date(c.startFromMs))}`,
      `  心情=愉悦${mood.pleasure}/活力${mood.energy}｜待办锚点=${anchors || "无"}${imprints ? `｜人生烙印=${imprints}` : ""}`,
      `  同居与在场状态=${cohabLine}`,
      associatedNpcsLine ? `  身边关联NPC（合情理时自然互动并填入 companions）：${associatedNpcsLine}` : "",
      c.suddenDirective ? `  突发事件裁定（必须严格服从）：${c.suddenDirective.promptDirective}` : "",
      `  可用资金快照=${assetLine}`,
      intelHints.length > 0 ? `  真实情报动态（须据实衔接）：${intelHints.join("；")}` : "",
      financeHints.length > 0 ? `  近期财务与市场参考素材：${financeHints.join("；")}` : "",
      shoppingHints.length > 0 ? `  购物与快递参考素材：${shoppingHints.join("；")}` : "",
      `  可选地点节点=[${nodeTable}]`,
    ].filter(Boolean).join("\n");
  }).join("\n");

  const eventLines = recentEvents.length > 0
    ? recentEvents.map(e => `${e.actorName || e.actorType}:${e.summary}`).join("；")
    : "无";

  const globalEventSchemaHint = options?.allowGlobalEvent
    ? `本轮允许可选输出顶层 "globalEvent":{"type":"央行利率|行业新闻","summary":"<=24字","industry?":"...","company?":"...","direction":"up|down|neutral","intensity":1|2|3}（无则 null）。`
    : "";

  const prompt = [
    `【世界快照】时间=${todayIso} ${formatHHMM(now)}｜日历=${dayCtx.summaryText}｜城市天气=${localCity}/${weather.label}｜近期世界事件=${eventLines}`,
    `【本轮时长夹取范围】每个角色严格输出 1 个完整事件（${minEventMinutes}~${windowMaxMinutes} 分钟，睡觉/上班由系统自动续约；locationNodeId 必须来自对应可选地点节点）。`,
    `【角色状态与可用节点】\n${charSnapshots}`,
    globalEventSchemaHint,
    options?.retryHint ? `【上次校验未通过，请修正】${options.retryHint}` : "",
    // 最精简 JSON 结构防崩兜底：即使预设条目被用户关闭或改写，依然保证可解析的 JSON 输出
    `【硬性 JSON 输出协议】只输出严格合法 JSON，不要解释文字或多余文本；每块必须含非空 detail 与 moodNote，activityState 限 home|out|moving|sleeping|working|other，availability 限 available|busy|unreachable：`,
    options?.allowGlobalEvent
      ? `{"plans":[{"characterId":"...","blocks":[{"durationMinutes":75,"locationNodeId":"...","activity":"吃午饭","detail":"...","moodNote":"...","activityState":"out","availability":"available","companions":[],"emoji":"🍽️","isSuddenEvent":false,"subSteps":[{"durationMinutes":12,"title":"出发前往","locationNodeId":"...","activityState":"moving"},{"durationMinutes":50,"title":"点餐吃午饭","locationNodeId":"...","activityState":"out"}],"eventTag":null}],"ongoingEventUpdate":null,"lifeImprint":null,"moneyProposal":null,"phoneNotice":null,"moodDelta":null}],"globalEvent":null}`
      : `{"plans":[{"characterId":"...","blocks":[{"durationMinutes":75,"locationNodeId":"...","activity":"吃午饭","detail":"...","moodNote":"...","activityState":"out","availability":"available","companions":[],"emoji":"🍽️","isSuddenEvent":false,"subSteps":[{"durationMinutes":12,"title":"出发前往","locationNodeId":"...","activityState":"moving"},{"durationMinutes":50,"title":"点餐吃午饭","locationNodeId":"...","activityState":"out"}],"eventTag":null}],"ongoingEventUpdate":null,"lifeImprint":null,"moneyProposal":null,"phoneNotice":null,"moodDelta":null}]}`,
  ].filter(Boolean).join("\n");

  return {
    prompt,
    hasFinanceHints,
    hasSuddenActive,
    activationText: activationParts.filter(Boolean).join(" "),
  };
}

async function runBatchAiRoll(
  candidates: BatchRollCandidate[],
  now: Date,
  windowMaxMinutes: number,
  minEventMinutes: number,
): Promise<{ rolledByAi: number; fallbackCount: number }> {
  const apiBundle = resolveCalendarBindingBundle(candidates.map(c => c.characterId));
  if (!apiBundle) {
    for (const c of candidates) {
      applyDeterministicExtension({
        characterId: c.characterId,
        characterName: c.characterName,
        now,
        horizonEnd: new Date(c.startFromMs),
        startFromMs: c.startFromMs,
        lastBlock: c.lastBlock,
        extendMinutes: Math.max(minEventMinutes, Math.min(windowMaxMinutes, FALLBACK_DEFAULT_MINUTES)),
        blockSource: "fallback",
      });
    }
    return { rolledByAi: 0, fallbackCount: candidates.length };
  }

  let remaining = [...candidates];
  let rolledByAi = 0;
  let fallbackCount = 0;

  let globalEventEmittedInBatch = false;
  for (let attempt = 0; attempt < 2 && remaining.length > 0; attempt += 1) {
    const retryHint = attempt === 1 ? "请返回合法 JSON，每个角色输出 1 个完整事件块（含 detail 叙述），且 locationNodeId 必须来自可选节点。" : undefined;
    const allowGlobalEvent = attempt === 0 && !globalEventEmittedInBatch && canEmitGlobalWorldEventNow(now);
    const built = buildCompactBatchRollPrompt(remaining, now, windowMaxMinutes, minEventMinutes, { retryHint, allowGlobalEvent });

    const batchUserName = remaining.length === 1
      ? (resolveCohabitingUserPresence(remaining[0].characterId, now).boundUserName || "用户")
      : "系统";
    const batchCharName = remaining.length === 1 ? remaining[0].characterName : "世界时间线";
    const activeTags = ["calendar", "rolling"];
    if (allowGlobalEvent || built.hasFinanceHints) activeTags.push("world_finance");
    if (built.hasSuddenActive) activeTags.push("sudden_event");

    const macroEngine = new MacroEngine(batchCharName, batchUserName);
    if (remaining.length === 1) {
      const singleChar = loadCharacters().find(item => item.id === remaining[0].characterId);
      const singleCohab = resolveCohabitingUserPresence(remaining[0].characterId, now);
      if (singleChar) {
        macroEngine.description = singleChar.persona ?? "";
        macroEngine.personality = singleChar.personality ?? "";
      }
      if (singleCohab.boundUser?.bio) {
        macroEngine.persona = singleCohab.boundUser.bio;
      }
    }
    const presetInstructions = extractScopedCalendarPresetPrompt(apiBundle.preset, activeTags, macroEngine);
    const worldBookContext = extractCompactCalendarWorldBookContext(apiBundle.worldBooks, built.activationText, macroEngine, 700);
    const systemPrompt = [
      presetInstructions || "你是世界时间线事件调度器。请结合角色人设与世界快照，为每个角色生成自然连贯的下一件完整事件并严格输出 JSON。",
      worldBookContext ? `【相关世界书设定】\n${worldBookContext}` : "",
    ].filter(Boolean).join("\n\n");

    let rawText = "";
    try {
      rawText = await enqueueWorldLlmTask({
        priority: "schedule_roll",
        quotaKind: "rolling",
        label: `roll:${remaining.length}`,
        run: () => sendLLMRequest(
          apiBundle.apiConfig,
          apiBundle.preset,
          [
            { role: "system", content: systemPrompt },
            { role: "user", content: built.prompt },
          ],
          [],
          { characterName: "世界时间线", userName: batchUserName },
          { appId: "calendar", appTags: activeTags, skipOutputRegex: true },
        ),
      });
    } catch (err) {
      // 配额耗尽或限流/网络失败：直接降级延长，不重试、不抛出
      if (!(err instanceof WorldQuotaExceededError)) {
        console.warn("[WorldSchedule] batch roll LLM failed, falling back:", err);
      }
      for (const c of remaining) {
        applyDeterministicExtension({
          characterId: c.characterId,
          characterName: c.characterName,
          now,
          horizonEnd: new Date(c.startFromMs),
          startFromMs: c.startFromMs,
          lastBlock: c.lastBlock,
          extendMinutes: Math.max(minEventMinutes, Math.min(windowMaxMinutes, FALLBACK_DEFAULT_MINUTES)),
          blockSource: "fallback",
        });
        fallbackCount += 1;
      }
      return { rolledByAi, fallbackCount };
    }

    const parsed = extractJsonObject(rawText) as { plans?: RawAiCharacterPlan[]; globalEvent?: RawAiGlobalEvent | null } | null;
    const plans = Array.isArray(parsed?.plans) ? parsed!.plans : [];

    // 低频顺带全局事件（央行动向、行业新闻）：不增加调用，经严格校验与强度限幅后推入总线
    if (allowGlobalEvent && parsed?.globalEvent && !globalEventEmittedInBatch) {
      const sanitizedGlobal = sanitizeEventTag(parsed.globalEvent);
      if (sanitizedGlobal && sanitizedGlobal.summary) {
        const published = publishWorldEvent({
          actorType: sanitizedGlobal.company ? "company" : "global",
          actorName: sanitizedGlobal.company || sanitizedGlobal.industry || "宏观动态",
          type: sanitizedGlobal.type,
          summary: sanitizedGlobal.summary.slice(0, 48),
          impact: {
            ...(sanitizedGlobal.industry ? { industry: sanitizedGlobal.industry } : {}),
            ...(sanitizedGlobal.company ? { company: sanitizedGlobal.company } : {}),
            direction: sanitizedGlobal.direction ?? "neutral",
            intensity: sanitizedGlobal.intensity ?? 1,
          },
          source: "global",
          timestamp: now.toISOString(),
        });
        if (published) {
          markGlobalWorldEventEmitted(now);
          globalEventEmittedInBatch = true;
        }
      }
    }
    const failedForRetry: BatchRollCandidate[] = [];

    for (const c of remaining) {
      const plan = plans.find(p => p.characterId === c.characterId) ?? (remaining.length === 1 ? plans[0] : undefined);
      const cohabPresence = resolveCohabitingUserPresence(c.characterId, now);
      const otherUserNames = listOtherUserIdentityNames(cohabPresence.boundUserId);
      const checked = validateAndAdjustProposedBlocks({
        cutoffMs: c.startFromMs,
        startFromMs: c.startFromMs,
        windowMaxMinutes,
        minEventMinutes,
        lifeState: c.lifeState,
        cohabitingPresence: cohabPresence,
        otherUserNames,
        previousNode: c.previousNode,
        nodes: c.nodes,
        proposed: plan?.blocks ?? [],
        blockSource: "rolling",
      });
      if (checked.valid) {
        const finalItems = applyCalendarDisplayRegexToBlocks(
          checked.items,
          apiBundle.regexes,
          activeTags,
          c.characterName,
          cohabPresence.boundUserName || "用户",
        );
        commitValidatedTimelineBlocks({
          characterId: c.characterId,
          characterName: c.characterName,
          cutoff: new Date(c.startFromMs),
          items: finalItems,
          emittedEventTags: checked.emittedEventTags,
          eventSource: "schedule",
          clearPendingAnchors: true,
          minEventMinutes,
          now,
        });

        // 突发事件 v2 状态落地（全容错，任何字段缺失均安全跳过不崩溃）
        if (c.suddenDirective) {
          try {
            const dir = c.suddenDirective;
            const curLife = loadCharacterLifeState(c.characterId);
            let nextOngoing = curLife.ongoingEvent;
            const nextSuddenState = { ...dir.nextState };
            const oeu = plan?.ongoingEventUpdate;

            if (dir.action === "resolve_ongoing" || oeu?.action === "resolve") {
              if (nextOngoing) {
                nextSuddenState.lastCausalSeed = oeu?.causalSeed?.trim().slice(0, 60) || nextOngoing.title;
                nextSuddenState.lastCausalAt = now.toISOString();
              }
              nextOngoing = null;
              if (dir.requestLifeImprint && typeof plan?.lifeImprint === "string" && plan.lifeImprint.trim()) {
                addOrUpdateLifeImprint(c.characterId, {
                  text: plan.lifeImprint.trim(),
                  sourceEventTitle: dir.ongoingEvent?.title || "人生经历",
                }, now);
              }
            } else if (dir.action === "continue_ongoing" && nextOngoing) {
              nextOngoing = {
                ...nextOngoing,
                summary: oeu?.summary?.trim().slice(0, 180) || nextOngoing.summary,
                pendingThread: oeu?.pendingThread?.trim().slice(0, 140) || nextOngoing.pendingThread,
                lastUpdatedAt: now.toISOString(),
                progressStage: (nextOngoing.progressStage ?? 0) + 1,
              };
            } else if (dir.action === "trigger_new" && (dir.tier === "medium" || dir.tier === "major")) {
              const evTitle = (oeu?.title || checked.items[0]?.title || "突发状况").trim().slice(0, 48);
              const evSummary = (oeu?.summary || checked.items[0]?.detail || evTitle).trim().slice(0, 180);
              const durDays = dir.tier === "major" ? 10 : 3;
              nextOngoing = {
                id: `sevt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                title: evTitle,
                summary: evSummary,
                startedAt: now.toISOString(),
                lastUpdatedAt: now.toISOString(),
                pendingThread: (oeu?.pendingThread || "等待后续处理").trim().slice(0, 140),
                status: "active",
                tier: dir.tier,
                category: dir.category,
                locationNodeId: checked.items[0]?.locationNodeId,
                locationName: checked.items[0]?.location || undefined,
                expectedEndAt: new Date(now.getTime() + durDays * 86_400_000).toISOString(),
                progressStage: 1,
                causalSeed: oeu?.causalSeed?.trim().slice(0, 60) || evTitle,
                availability: oeu?.availability === "unreachable" || oeu?.availability === "busy" ? oeu.availability : undefined,
              };
              nextSuddenState.lastCausalSeed = nextOngoing.causalSeed;
              nextSuddenState.lastCausalAt = now.toISOString();
            }

            const nextChatQueue = dir.action === "chat_declared"
              ? (curLife.chatDeclaredSituations ?? []).slice(1)
              : (curLife.chatDeclaredSituations ?? []);

            saveCharacterLifeState({
              ...loadCharacterLifeState(c.characterId),
              ongoingEvent: nextOngoing,
              suddenEventState: nextSuddenState,
              chatDeclaredSituations: nextChatQueue,
            });

            // 突发事件 → 情报系统自动联动（调查类事件自动关联/派发真实情报委托，零额外 AI 调用）
            if (nextOngoing && nextOngoing.status === "active") {
              syncOngoingEventToIntelCommission(c.characterId, nextOngoing, now);
            }

            if (dir.action === "trigger_new" && dir.tier && dir.category) {
              const firstItem = checked.items[0];
              recordCrossSystemRecentIncident(
                c.characterId,
                {
                  tier: dir.tier,
                  category: dir.category,
                  title: plan?.ongoingEventUpdate?.title || firstItem?.title || "突发事件",
                  source: "sudden",
                },
                now,
              );
            }
          } catch (err) {
            console.warn("[WorldSchedule] sudden event post-process skipped:", err);
          }
        }
        // 落地日程/突发事件附带的消费扣款提议（自动路由零钱→银行卡→可用副卡，严格按绑定用户隔离）
        if (plan?.moneyProposal && typeof plan.moneyProposal.amount === "number" && plan.moneyProposal.amount > 0) {
          try {
            const boundUserAcctId = cohabPresence.boundUserEntityId
              ? resolveEffectiveUserAccountId(cohabPresence.boundUserEntityId)
              : undefined;
            validateAndApplyAiProposal({
              kind: "spend",
              charAccountId: getCharAccountId(c.characterId),
              ...(boundUserAcctId ? { targetUserAccountId: boundUserAcctId } : {}),
              amount: Math.round(plan.moneyProposal.amount),
              title: (plan.moneyProposal.title || checked.items[0]?.title || "日程花销").trim().slice(0, 28),
              category: plan.moneyProposal.category?.trim() || "日程消费",
              ...(plan.moneyProposal.paymentMethod ? { paymentMethod: plan.moneyProposal.paymentMethod } : {}),
              ...(plan.moneyProposal.paymentHint ? { paymentHint: plan.moneyProposal.paymentHint } : {}),
            });
          } catch (err) {
            console.warn("[WorldSchedule] moneyProposal skipped:", err);
          }
        }
        rolledByAi += 1;
      } else {
        failedForRetry.push(c);
      }
    }
    remaining = failedForRetry;
  }

  // 重试仍未通过的角色走平滑降级，绝不留空档
  for (const c of remaining) {
    applyDeterministicExtension({
      characterId: c.characterId,
      characterName: c.characterName,
      now,
      horizonEnd: new Date(c.startFromMs),
      startFromMs: c.startFromMs,
      lastBlock: c.lastBlock,
      extendMinutes: Math.max(minEventMinutes, Math.min(windowMaxMinutes, FALLBACK_DEFAULT_MINUTES)),
      blockSource: "fallback",
    });
    fallbackCount += 1;
  }

  return { rolledByAi, fallbackCount };
}

// ── 7. 前台事件驱动预取 Tick 入口（仅在当前事件快结束或存在覆盖缺口时触发） ───

export async function rollWorldSchedulesTick(options?: {
  now?: Date;
  force?: boolean;
  targetCharacterIds?: string[];
}): Promise<WorldRollingTickResult> {
  if (rollingTickInFlight && !options?.targetCharacterIds) {
    return rollingTickInFlight;
  }

  const run = async (): Promise<WorldRollingTickResult> => {
    const now = options?.now ?? new Date();
    const settings = loadWorldScheduleSettings();
    lastTickAt = now.toISOString();

    if (!settings.enabled && !options?.force) {
      return { checked: 0, renewed: 0, rolledByAi: 0, fallbackCount: 0, skippedReason: "disabled" };
    }

    const eligibleIds = options?.targetCharacterIds?.length
      ? options.targetCharacterIds.filter(id => loadCharacterLifeState(id).enabled)
      : listEligibleWorldScheduleCharacterIds();

    if (eligibleIds.length === 0) {
      return { checked: 0, renewed: 0, rolledByAi: 0, fallbackCount: 0, skippedReason: "no_eligible_characters" };
    }

    const charMap = new Map(loadCharacters().map(c => [c.id, c]));
    let renewed = 0;
    const aiCandidates: BatchRollCandidate[] = [];

    for (const cid of eligibleIds) {
      const char = charMap.get(cid);
      if (!char) continue;
      const horizon = getTimelineHorizon(cid, now);
      const lifeState = loadCharacterLifeState(cid);

      // 触发时机（事件驱动而非固定时间窗口）：
      // 1) 当前已有进行中事件，且其后已经预取好下一个事件 → 绝不重复生成
      if (!options?.force && horizon.currentBlock && horizon.hasPrefetchedNext) {
        continue;
      }
      // 2) 当前已有进行中事件，且距离该事件结束还超过 prefetchLeadMinutes → 等待快结束再预取下一个
      if (!options?.force && horizon.currentBlock && horizon.currentRemainingMinutes > settings.prefetchLeadMinutes) {
        continue;
      }

      const lastBlock = horizon.lastBlock ?? horizon.currentBlock ?? getLatestScheduleBlockUpTo(cid, now);

      // 新事件严格从上一个事件的结束时刻开始（若有缺口则从缺口起点接续，保证 00:07 等任意时刻都被覆盖）
      const startFromMs = horizon.currentBlock && horizon.currentBlockEnd
        ? floorToMinuteMs(horizon.currentBlockEnd.getTime())
        : (horizon.horizonEnd
          ? floorToMinuteMs(horizon.horizonEnd.getTime())
          : resolveGapStartMs(lastBlock, now));

      // 生成前防重复检查：若目标起始时刻往后已被某个事件覆盖，避免重复生成叠加块
      if (!options?.force && getActiveScheduleBlockAt(cid, new Date(startFromMs + 60_000))) {
        continue;
      }

      // 优先检查稳定状态零调用续约（直接续约到起床 / 午休 / 下班时间，不切小段）
      const stableCheck = isStableRenewableBlock(lastBlock, lifeState, new Date(startFromMs), settings.economyMode);
      if (stableCheck.renewable && stableCheck.targetEndMs && stableCheck.targetEndMs > startFromMs + MIN_BLOCK_MINUTES * 60_000) {
        applyDeterministicExtension({
          characterId: cid,
          characterName: char.name,
          now,
          horizonEnd: new Date(startFromMs),
          startFromMs,
          lastBlock,
          extendMinutes: stableCheck.extendMinutes,
          targetEndMs: stableCheck.targetEndMs,
          blockSource: "renew",
        });
        renewed += 1;
        continue;
      }

      // 若此刻完全无事件覆盖且处于深夜/凌晨（23:00~06:00），直接代码落地完整睡眠块至起床，绝不留空也不耗 AI
      if (
        !horizon.currentBlock
        && (now.getHours() >= 23 || now.getHours() < 6)
        && lifeState.pendingAnchors.length === 0
        && lifeState.ongoingEvent?.status !== "active"
      ) {
        const wakeTarget = resolveStableTargetEndMs("sleeping", "就寝入睡", lifeState, new Date(startFromMs));
        if (wakeTarget && wakeTarget.targetEndMs > now.getTime()) {
          applyDeterministicExtension({
            characterId: cid,
            characterName: char.name,
            now,
            horizonEnd: new Date(startFromMs),
            startFromMs,
            lastBlock: lastBlock && inferActivityState(lastBlock) === "sleeping" ? lastBlock : null,
            extendMinutes: Math.round((wakeTarget.targetEndMs - startFromMs) / 60_000),
            targetEndMs: wakeTarget.targetEndMs,
            blockSource: "renew",
          });
          renewed += 1;
          continue;
        }
      }

      const nodes = buildWorldLocationNodesForCharacter(cid);
      const previousNode = resolveLocationNode(
        nodes,
        lastBlock?.toNodeId || lastBlock?.locationNodeId,
        lastBlock?.toLocationName || lastBlock?.location || lifeState.currentStatus?.location,
        nodes[0],
      );
      const suddenCfg = resolveEffectiveSuddenEventConfig(cid);
      const suddenDirective = rollSuddenEventForSchedule({
        life: lifeState,
        cfg: suddenCfg,
        now,
        currentActivityState: lastBlock ? inferActivityState(lastBlock) : undefined,
        currentLocationName: previousNode.name,
        financeStressHint: collectFinanceScheduleHintsForCharacter(cid, now).length > 0,
      });

      aiCandidates.push({
        characterId: cid,
        characterName: char.name,
        personaBrief: (char.briefPersona || char.personality || lifeState.profile.roleSummary || "日常角色").slice(0, 60),
        lifeState,
        nodes,
        previousNode,
        startFromMs,
        lastBlock,
        suddenDirective,
      });
    }

    let rolledByAi = 0;
    let fallbackCount = 0;
    const batchSize = Math.max(1, settings.maxBatchCharacters);
    // 按 (apiConfigId, presetId) 分组批量合并：同绑定角色继续合并为 1 次调用省额度，不同专属绑定角色精准隔离不串配置
    const bindingsSnapshot = loadBindingConfig();
    const groupedCandidates = new Map<string, BatchRollCandidate[]>();
    for (const cand of aiCandidates) {
      const slot = resolveBinding(bindingsSnapshot, cand.characterId, "calendar");
      const groupKey = `${slot.apiConfigId || "__default__"}::${slot.presetId || "__default__"}`;
      const list = groupedCandidates.get(groupKey) ?? [];
      list.push(cand);
      groupedCandidates.set(groupKey, list);
    }
    for (const group of groupedCandidates.values()) {
      for (let i = 0; i < group.length; i += batchSize) {
        const batch = group.slice(i, i + batchSize);
        const res = await runBatchAiRoll(batch, now, settings.windowMaxMinutes, settings.minEventMinutes);
        rolledByAi += res.rolledByAi;
        fallbackCount += res.fallbackCount;
      }
    }

    notifyTimelineUpdated({ tickAt: lastTickAt });
    return {
      checked: eligibleIds.length,
      renewed,
      rolledByAi,
      fallbackCount,
    };
  };

  if (options?.targetCharacterIds) {
    return run();
  }
  rollingTickInFlight = run().finally(() => {
    rollingTickInFlight = null;
  });
  return rollingTickInFlight;
}

// ── 8. 聊天 / 剧情即时改日程（防抖 + 合并 + 冷却 + 只改现在往后） ───────────────

async function executeMergedScheduleChange(
  characterId: string,
  proposals: WorldScheduleChangeProposal[],
  now = new Date(),
): Promise<{ applied: boolean; usedAi: boolean }> {
  const settings = loadWorldScheduleSettings();
  if (!settings.chatScheduleChangeEnabled || proposals.length === 0) {
    return { applied: false, usedAi: false };
  }
  const lifeState = loadCharacterLifeState(characterId);
  if (!lifeState.enabled) {
    return { applied: false, usedAi: false };
  }
  const char = loadCharacters().find(c => c.id === characterId);
  const characterName = char?.name || characterId;

  // 合并同一防抖窗口内的多条提议：以最新一条为主活动，其余拼入背景备注
  const latest = proposals[proposals.length - 1];
  const mergedNotes = proposals.map(p => `${p.activity}${p.location ? `@${p.location}` : ""}${p.note ? `(${p.note})` : ""}`).join(" → ");
  const blockSource: WorldBlockSource = latest.source === "story" ? "story" : "chat_change";

  const nodes = buildWorldLocationNodesForCharacter(characterId);
  const activeBlock = getActiveScheduleBlockAt(characterId, now) ?? getLatestScheduleBlockUpTo(characterId, now);
  const previousNode = resolveLocationNode(
    nodes,
    activeBlock?.toNodeId || activeBlock?.locationNodeId,
    activeBlock?.toLocationName || activeBlock?.location || lifeState.currentStatus?.location,
    nodes[0],
  );
  const targetNode = resolveLocationNode(nodes, latest.locationNodeId, latest.location, previousNode);

  const requestedDuration = latest.durationMinutes && latest.durationMinutes > 0
    ? Math.min(settings.windowMaxMinutes, Math.max(settings.minEventMinutes, Math.round(latest.durationMinutes)))
    : Math.min(settings.windowMaxMinutes, Math.max(settings.minEventMinutes, 45));

  const cohabPresence = resolveCohabitingUserPresence(characterId, now);
  const otherUserNames = listOtherUserIdentityNames(cohabPresence.boundUserId);

  const applyLocalDeterministicChange = (): boolean => {
    const inferredState = latest.activityState ?? normalizeActivityState(undefined, `${latest.activity} ${targetNode.name}`);
    const checked = validateAndAdjustProposedBlocks({
      cutoffMs: floorToMinuteMs(now.getTime()),
      startFromMs: floorToMinuteMs(now.getTime()),
      windowMaxMinutes: settings.windowMaxMinutes,
      minEventMinutes: settings.minEventMinutes,
      lifeState,
      cohabitingPresence: cohabPresence,
      otherUserNames,
      previousNode,
      nodes,
      proposed: [{
        durationMinutes: requestedDuration,
        locationNodeId: targetNode.id,
        locationName: targetNode.name,
        activity: latest.activity,
        detail: latest.reason?.trim() || buildDefaultEventNarrative({
          title: latest.activity,
          locationName: targetNode.name,
          activityState: inferredState,
        }),
        activityState: inferredState,
        availability: latest.availability ?? normalizeAvailability(undefined, inferredState),
        companions: latest.companions,
      }],
      blockSource,
      allowTravelOverflow: true,
    });
    if (!checked.valid) return false;

    commitValidatedTimelineBlocks({
      characterId,
      characterName,
      cutoff: new Date(floorToMinuteMs(now.getTime())),
      items: checked.items,
      emittedEventTags: checked.emittedEventTags,
      eventSource: latest.source,
      minEventMinutes: settings.minEventMinutes,
      now,
    });
    publishWorldEvent({
      actorId: characterId,
      actorName: characterName,
      actorType: "character",
      locationNodeId: targetNode.id,
      locationName: targetNode.name,
      type: "schedule_changed",
      summary: `${characterName}临时改了计划：${latest.activity}（@${targetNode.name}）`,
      source: latest.source,
      timestamp: now.toISOString(),
    });
    return true;
  };

  // 角色级冷却检查：冷却期内避免循环 AI 调用，直接本地校验落地立刻生效
  const lastAiMs = lastChatChangeAiAtByChar.get(characterId) ?? 0;
  const inCooldown = now.getTime() - lastAiMs < settings.chatScheduleChangeCooldownSec * 1000;
  const apiBundle = inCooldown ? null : resolveCalendarBindingBundle([characterId]);

  if (!apiBundle) {
    return { applied: applyLocalDeterministicChange(), usedAi: false };
  }

  lastChatChangeAiAtByChar.set(characterId, now.getTime());
  const changeAppTags = ["calendar", "rolling"];
  const changeUserName = cohabPresence.boundUserName || "用户";
  const changeMacro = new MacroEngine(characterName, changeUserName);
  if (char) {
    changeMacro.description = char.persona ?? "";
    changeMacro.personality = char.personality ?? "";
  }
  if (cohabPresence.boundUser?.bio) {
    changeMacro.persona = cohabPresence.boundUser.bio;
  }
  const presetInstructions = extractScopedCalendarPresetPrompt(apiBundle.preset, changeAppTags, changeMacro);
  const worldBookContext = extractCompactCalendarWorldBookContext(
    apiBundle.worldBooks,
    `${characterName} ${targetNode.name} ${previousNode.name} ${mergedNotes}`,
    changeMacro,
    500,
  );
  const systemPrompt = [
    presetInstructions || "你是世界时间线即时改日程调度器。请严格从此刻往后重排下一件完整事件并输出严格 JSON。",
    worldBookContext ? `【相关世界书设定】\n${worldBookContext}` : "",
  ].filter(Boolean).join("\n\n");

  const nodeTable = nodes.slice(0, 14).map(n => `${n.id}=${n.name}(${n.category})`).join("; ");
  const associatedNpcsLine = formatAssociatedNpcsForSchedule(characterId, loadCharacters(), now);
  const cohabLine = cohabPresence.cohabiting && cohabPresence.boundUserName
    ? `同居对象：${cohabPresence.boundUserName}（${cohabPresence.isHomeWithCharacter ? "目前大概率在家，居家/顺路可自然互动" : `当前已外出${cohabPresence.awayLocation ? `@${cohabPresence.awayLocation}` : ""}`}；仅允许提及该绑定用户，严禁混入其他用户）`
    : (cohabPresence.boundUserName ? `绑定用户：${cohabPresence.boundUserName}（严禁混入其他用户）` : "");
  const prompt = [
    `角色「${characterName}」在${latest.source === "story" ? "剧情" : "聊天"}中改变了接下来的计划，请以「完整事件」为单位重排从此刻(${formatHHMM(now)})开始的下一件事件（按现实估算 ${settings.minEventMinutes}~${settings.windowMaxMinutes} 分钟，绝不修改过去）。`,
    `变更意向：${mergedNotes}；期望地点：${targetNode.name}(${targetNode.id})；当前所在：${previousNode.name}(${previousNode.id})。`,
    cohabLine,
    associatedNpcsLine ? `身边关联NPC（合情理时可同行并写入 companions）：${associatedNpcsLine}` : "",
    `可选地点节点：[${nodeTable}]`,
    // 最精简 JSON 结构防崩兜底
    `【硬性 JSON 输出协议】只输出严格合法 JSON（务必填写非空 detail 叙述与 moodNote）：{"blocks":[{"durationMinutes":60,"locationNodeId":"...","activity":"...","detail":"1~2句自然生活经过","moodNote":"简短情绪","activityState":"out","availability":"available","companions":[],"emoji":"✨","subSteps":[],"eventTag":null}]}`,
  ].filter(Boolean).join("\n");

  try {
    const rawText = await enqueueWorldLlmTask({
      priority: "schedule_change",
      quotaKind: "chat_change",
      label: `change:${characterId}`,
      run: () => sendLLMRequest(
        apiBundle.apiConfig,
        apiBundle.preset,
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: prompt },
        ],
        [],
        { characterName: `改日程:${characterName}`, userName: changeUserName },
        { appId: "calendar", appTags: changeAppTags, skipOutputRegex: true },
      ),
    });
    const parsed = extractJsonObject(rawText) as { blocks?: RawAiTimelineBlock[] } | null;
    const checked = validateAndAdjustProposedBlocks({
      cutoffMs: floorToMinuteMs(now.getTime()),
      startFromMs: floorToMinuteMs(now.getTime()),
      windowMaxMinutes: settings.windowMaxMinutes,
      minEventMinutes: settings.minEventMinutes,
      lifeState,
      cohabitingPresence: cohabPresence,
      otherUserNames,
      previousNode,
      nodes,
      proposed: parsed?.blocks ?? [],
      blockSource,
      allowTravelOverflow: true,
    });
    if (checked.valid) {
      const finalItems = applyCalendarDisplayRegexToBlocks(
        checked.items,
        apiBundle.regexes,
        changeAppTags,
        characterName,
        changeUserName,
      );
      commitValidatedTimelineBlocks({
        characterId,
        characterName,
        cutoff: new Date(floorToMinuteMs(now.getTime())),
        items: finalItems,
        emittedEventTags: checked.emittedEventTags,
        eventSource: latest.source,
        minEventMinutes: settings.minEventMinutes,
        now,
      });
      publishWorldEvent({
        actorId: characterId,
        actorName: characterName,
        actorType: "character",
        locationNodeId: checked.items[checked.items.length - 1]?.locationNodeId || targetNode.id,
        locationName: checked.items[checked.items.length - 1]?.location || targetNode.name,
        type: "schedule_changed",
        summary: `${characterName}因互动调整了日程：${latest.activity}`,
        source: latest.source,
        timestamp: now.toISOString(),
      });
      return { applied: true, usedAi: true };
    }
  } catch (err) {
    if (!(err instanceof WorldQuotaExceededError)) {
      console.warn("[WorldSchedule] chat schedule change AI failed, using deterministic fallback:", err);
    }
  }

  return { applied: applyLocalDeterministicChange(), usedAi: false };
}

/**
 * 供聊天室（前台/后台）和剧情引擎调用的统一改日程提议入口：
 * - 支持防抖合并（同一轮多次改动自动合并成 1 次）；
 * - 支持角色级冷却，防止反馈循环；
 * - 严格只改受影响角色从现在往后的部分。
 */
export function proposeScheduleChangeFromInteraction(
  proposal: WorldScheduleChangeProposal,
  options?: { immediate?: boolean; now?: Date },
): Promise<{ applied: boolean; usedAi: boolean }> | void {
  const settings = loadWorldScheduleSettings();
  if (!settings.chatScheduleChangeEnabled) return;
  const cleanActivity = proposal.activity?.trim();
  if (!cleanActivity || !proposal.characterId) return;

  const normalized: WorldScheduleChangeProposal = {
    ...proposal,
    activity: cleanActivity,
  };

  if (options?.immediate) {
    const existing = pendingChatProposals.get(proposal.characterId) ?? [];
    pendingChatProposals.delete(proposal.characterId);
    const timer = pendingChatTimers.get(proposal.characterId);
    if (timer) {
      clearTimeout(timer);
      pendingChatTimers.delete(proposal.characterId);
    }
    return executeMergedScheduleChange(proposal.characterId, [...existing, normalized], options.now ?? new Date());
  }

  const queue = pendingChatProposals.get(proposal.characterId) ?? [];
  queue.push(normalized);
  pendingChatProposals.set(proposal.characterId, queue);

  const prevTimer = pendingChatTimers.get(proposal.characterId);
  if (prevTimer) clearTimeout(prevTimer);

  const timer = setTimeout(() => {
    pendingChatTimers.delete(proposal.characterId);
    const merged = pendingChatProposals.get(proposal.characterId) ?? [];
    pendingChatProposals.delete(proposal.characterId);
    if (merged.length > 0) {
      void executeMergedScheduleChange(proposal.characterId, merged, new Date());
    }
  }, CHAT_CHANGE_DEBOUNCE_MS);
  pendingChatTimers.set(proposal.characterId, timer);
}

// ── 9. 前台 / 后台离线粗粒度接管 ─────────────────────────────────────────────

/**
 * App 回到前台或重新打开时调用：
 * - 若离线超过 offlineThresholdMinutes，先走现有 simulateCharacterLifeToNow 粗粒度补账过去缺口（不逐分钟模拟）；
 * - 随后立刻执行一次实时滚动 tick 补齐当前向后的未来窗口。
 */
export async function handleWorldForegroundResume(now = new Date()): Promise<{
  offlineMinutes: number;
  didOfflineBackfill: boolean;
  tickResult: WorldRollingTickResult;
}> {
  const settings = loadWorldScheduleSettings();
  const prevActiveIso = loadWorldLastActiveAt();
  const prevMs = prevActiveIso ? Date.parse(prevActiveIso) : NaN;
  const offlineMinutes = Number.isFinite(prevMs)
    ? Math.max(0, (now.getTime() - prevMs) / 60_000)
    : 0;
  saveWorldLastActiveAt(now.toISOString());

  recordBlackbox("bg:world_resume", `offMin=${Math.round(offlineMinutes)},enabled=${settings.enabled ? 1 : 0}`);
  let didOfflineBackfill = false;
  if (settings.enabled && offlineMinutes >= settings.offlineThresholdMinutes) {
    const eligibleIds = listEligibleWorldScheduleCharacterIds();
    // 粗粒度补账：复用既有生活系统离线接口，走最低优队列避免与刚打开的聊天抢额度
    for (const cid of eligibleIds.slice(0, Math.max(2, settings.maxBatchCharacters))) {
      try {
        await enqueueWorldLlmTask({
          priority: "other",
          quotaKind: "other",
          label: `offline_backfill:${cid}`,
          run: () => simulateCharacterLifeToNow(cid, {
            force: false,
            now,
            minGapMinutes: settings.offlineThresholdMinutes,
          }),
        });
        didOfflineBackfill = true;
      } catch (err) {
        if (err instanceof WorldQuotaExceededError) break;
      }
    }
  }

  const tickResult = await rollWorldSchedulesTick({ now });
  return { offlineMinutes: Math.round(offlineMinutes), didOfflineBackfill, tickResult };
}

export function markWorldBackgroundPaused(now = new Date()): void {
  saveWorldLastActiveAt(now.toISOString());
}

// ── 10. 设置页只读状态诊断快照 ───────────────────────────────────────────────

export function getWorldTimelineDiagnostics(now = new Date()): WorldTimelineDiagnostics {
  const eligibleIds = listEligibleWorldScheduleCharacterIds();
  const charMap = new Map(loadCharacters().map(c => [c.id, c]));
  const queueSnap = getWorldLlmQueueSnapshot();
  const dailyStats = getWorldDailyCallStats(now);
  const dailyLimit = getEffectiveDailyCallLimit();
  const recentEvents = loadRecentWorldEvents(100);

  const characters: WorldCharacterTimelineDiagnostic[] = eligibleIds.map(cid => {
    const char = charMap.get(cid);
    const derived = deriveCharacterLocationFromSchedule(cid, now);
    const horizon = getTimelineHorizon(cid, now);
    return {
      characterId: cid,
      characterName: char?.name || cid,
      currentBlockTitle: derived.activity || "（待生成）",
      currentLocation: derived.status === "moving"
        ? `${derived.fromNodeName || "出发地"} → ${derived.toNodeName || "目的地"}`
        : (derived.nodeName || "未定位"),
      currentLocationNodeId: derived.nodeId,
      activityState: derived.activityState,
      blockSource: derived.block?.blockSource,
      currentEndTime: derived.block?.endTime,
      horizonEndAt: horizon.horizonEnd?.toISOString(),
      remainingMinutes: Math.round(horizon.remainingMinutes),
      isMoving: derived.status === "moving",
      moveProgress: derived.progress,
    };
  });

  return {
    schedulerRunning,
    lastTickAt,
    lastActiveAt: loadWorldLastActiveAt(),
    activeChatRequests: queueSnap.activeChatRequests,
    queueRunning: queueSnap.running,
    queuePending: queueSnap.pending,
    dailyStats,
    dailyLimit,
    enabledCharacterCount: eligibleIds.length,
    recentEventCount: recentEvents.length,
    characters,
  };
}
