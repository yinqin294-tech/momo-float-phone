import { formatIsoDate } from "./calendar-utils";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import type {
  SuddenEventCategory,
  SuddenEventIntensityPreset,
  SuddenEventTuningConfig,
} from "./life-engine-types";
import type {
  SuddenEventCharOverride,
  WorldDailyCallStats,
  WorldScheduleSettings,
} from "./world-schedule-types";

const WORLD_SCHEDULE_SETTINGS_KEY = "ai_phone_world_schedule_settings_v1";
const WORLD_SCHEDULE_QUOTA_KEY = "ai_phone_world_schedule_quota_v1";
const WORLD_LAST_ACTIVE_AT_KEY = "ai_phone_world_last_active_at_v1";

registerKvMigration(WORLD_SCHEDULE_SETTINGS_KEY);
registerKvMigration(WORLD_SCHEDULE_QUOTA_KEY);
registerKvMigration(WORLD_LAST_ACTIVE_AT_KEY);

export const WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT = "world-schedule-settings-updated";
export const WORLD_SCHEDULE_QUOTA_UPDATED_EVENT = "world-schedule-quota-updated";

export const ALL_SUDDEN_EVENT_CATEGORIES: SuddenEventCategory[] = [
  "career",
  "health",
  "finance",
  "social",
  "family",
  "commute",
  "daily",
  "housing",
];

const VALID_SUDDEN_CATEGORIES = new Set<SuddenEventCategory>(ALL_SUDDEN_EVENT_CATEGORIES);

export const DEFAULT_SUDDEN_EVENT_CONFIG: SuddenEventTuningConfig = {
  intensityPreset: "realistic",
  minorFreqLevel: 3,
  mediumFreqLevel: 3,
  majorFreqLevel: 3,
  mediumMinIntervalDays: 21,
  majorMinIntervalDays: 270,
  calmPeriodMinDays: 90,
  calmPeriodMaxDays: 240,
  turbulentPeriodMinDays: 7,
  turbulentPeriodMaxDays: 21,
  chainTendency: 0.65,
  blockedCategories: [],
  allowFinanceImpact: true,
  allowShoppingTrigger: true,
  allowTurbulenceResonance: true,
};

export const SUDDEN_EVENT_PRESETS: Record<Exclude<SuddenEventIntensityPreset, "custom">, Partial<SuddenEventTuningConfig>> = {
  off: {
    intensityPreset: "off",
    minorFreqLevel: 1,
    mediumFreqLevel: 1,
    majorFreqLevel: 1,
  },
  calm: {
    intensityPreset: "calm",
    minorFreqLevel: 2,
    mediumFreqLevel: 2,
    majorFreqLevel: 2,
    mediumMinIntervalDays: 35,
    majorMinIntervalDays: 365,
    calmPeriodMinDays: 150,
    calmPeriodMaxDays: 360,
    turbulentPeriodMinDays: 5,
    turbulentPeriodMaxDays: 12,
    chainTendency: 0.5,
  },
  realistic: {
    intensityPreset: "realistic",
    minorFreqLevel: 3,
    mediumFreqLevel: 3,
    majorFreqLevel: 3,
    mediumMinIntervalDays: 21,
    majorMinIntervalDays: 270,
    calmPeriodMinDays: 90,
    calmPeriodMaxDays: 240,
    turbulentPeriodMinDays: 7,
    turbulentPeriodMaxDays: 21,
    chainTendency: 0.65,
  },
  dramatic: {
    intensityPreset: "dramatic",
    minorFreqLevel: 4,
    mediumFreqLevel: 5,
    majorFreqLevel: 4,
    mediumMinIntervalDays: 10,
    majorMinIntervalDays: 120,
    calmPeriodMinDays: 35,
    calmPeriodMaxDays: 110,
    turbulentPeriodMinDays: 12,
    turbulentPeriodMaxDays: 30,
    chainTendency: 0.78,
  },
};

export function getSuddenEventPresetPatch(preset: SuddenEventIntensityPreset): Partial<SuddenEventTuningConfig> {
  if (preset === "custom") return { intensityPreset: "custom" };
  return { ...(SUDDEN_EVENT_PRESETS[preset] ?? SUDDEN_EVENT_PRESETS.realistic) };
}

export const DEFAULT_WORLD_SCHEDULE_SETTINGS: WorldScheduleSettings = {
  enabled: true,
  windowMaxMinutes: 180,
  minEventMinutes: 30,
  prefetchLeadMinutes: 5,
  maxBatchCharacters: 4,
  maxConcurrency: 2,
  dailyCallLimit: 80,
  economyMode: false,
  chatScheduleChangeEnabled: true,
  chatScheduleChangeCooldownSec: 120,
  offlineThresholdMinutes: 15,
  mapVisibilityMode: "all",
  sharedLocationCharacterIds: [],
  mapMaxVisibleAvatars: 8,
  mapRefreshIntervalSec: 5,
  financeEventLinkEnabled: true,
  financeMaxSingleStockBias: 0.012,
  financeMaxCumulativeStockBias: 0.03,
  financeEventCooldownMinutes: 120,
  financeImpactHalfLifeHours: 24,
  globalEventCooldownMinutes: 360,
  financeMaxRateShiftBp: 25,
  storyEncounterEnabled: true,
  storyTriggerProbability: 0.28,
  storyCooldownMinutes: 45,
  storyRhythmMode: "bursty",
  suddenEvent: { ...DEFAULT_SUDDEN_EVENT_CONFIG },
  suddenEventCharOverrides: {},
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampFloat(value: unknown, fallback: number, min: number, max: number, digits = 2): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Number(Math.max(min, Math.min(max, n)).toFixed(digits));
}

export function normalizeSuddenEventConfig(
  raw?: Partial<SuddenEventTuningConfig> | null,
  base: SuddenEventTuningConfig = DEFAULT_SUDDEN_EVENT_CONFIG,
): SuddenEventTuningConfig {
  const input = (raw || {}) as Partial<SuddenEventTuningConfig> & Record<string, unknown>;
  const preset: SuddenEventIntensityPreset =
    input.intensityPreset === "off"
    || input.intensityPreset === "calm"
    || input.intensityPreset === "realistic"
    || input.intensityPreset === "dramatic"
    || input.intensityPreset === "custom"
      ? input.intensityPreset
      : base.intensityPreset;

  const blocked = Array.isArray(input.blockedCategories)
    ? Array.from(new Set(input.blockedCategories.filter((c): c is SuddenEventCategory => VALID_SUDDEN_CATEGORIES.has(c as SuddenEventCategory))))
    : [...base.blockedCategories];

  const calmPeriodMinDays = clampInt(input.calmPeriodMinDays, base.calmPeriodMinDays, 14, 540);
  const calmPeriodMaxDays = Math.max(
    calmPeriodMinDays + 7,
    clampInt(input.calmPeriodMaxDays, base.calmPeriodMaxDays, 30, 720),
  );
  const turbulentPeriodMinDays = clampInt(input.turbulentPeriodMinDays, base.turbulentPeriodMinDays, 2, 60);
  const turbulentPeriodMaxDays = Math.max(
    turbulentPeriodMinDays + 2,
    clampInt(input.turbulentPeriodMaxDays, base.turbulentPeriodMaxDays, 4, 90),
  );

  return {
    intensityPreset: preset,
    minorFreqLevel: clampInt(input.minorFreqLevel, base.minorFreqLevel, 1, 5),
    mediumFreqLevel: clampInt(input.mediumFreqLevel, base.mediumFreqLevel, 1, 5),
    majorFreqLevel: clampInt(input.majorFreqLevel, base.majorFreqLevel, 1, 5),
    mediumMinIntervalDays: clampInt(input.mediumMinIntervalDays, base.mediumMinIntervalDays, 3, 180),
    majorMinIntervalDays: clampInt(input.majorMinIntervalDays, base.majorMinIntervalDays, 30, 730),
    calmPeriodMinDays,
    calmPeriodMaxDays,
    turbulentPeriodMinDays,
    turbulentPeriodMaxDays,
    chainTendency: clampFloat(input.chainTendency, base.chainTendency, 0, 0.9, 2),
    blockedCategories: blocked,
    allowFinanceImpact: input.allowFinanceImpact !== undefined ? Boolean(input.allowFinanceImpact) : base.allowFinanceImpact,
    allowShoppingTrigger: input.allowShoppingTrigger !== undefined ? Boolean(input.allowShoppingTrigger) : base.allowShoppingTrigger,
    allowTurbulenceResonance: input.allowTurbulenceResonance !== undefined ? Boolean(input.allowTurbulenceResonance) : base.allowTurbulenceResonance,
  };
}

export function normalizeWorldScheduleSettings(raw?: Partial<WorldScheduleSettings> | null): WorldScheduleSettings {
  const input = raw || {};
  const normalizedSudden = normalizeSuddenEventConfig(input.suddenEvent, DEFAULT_SUDDEN_EVENT_CONFIG);
  const rawOverrides = input.suddenEventCharOverrides && typeof input.suddenEventCharOverrides === "object"
    ? input.suddenEventCharOverrides
    : {};
  const suddenEventCharOverrides: Record<string, SuddenEventCharOverride> = {};
  for (const [cid, ov] of Object.entries(rawOverrides)) {
    if (!cid || !ov || typeof ov !== "object") continue;
    suddenEventCharOverrides[cid] = {
      enabled: ov.enabled === true,
      ...(ov.config && typeof ov.config === "object" ? { config: ov.config } : {}),
    };
  }
  const minEventMinutes = clampInt(input.minEventMinutes, DEFAULT_WORLD_SCHEDULE_SETTINGS.minEventMinutes, 10, 120);
  const windowMaxMinutes = Math.max(
    minEventMinutes,
    clampInt(input.windowMaxMinutes, DEFAULT_WORLD_SCHEDULE_SETTINGS.windowMaxMinutes, 30, 480),
  );
  return {
    enabled: input.enabled !== false,
    windowMaxMinutes,
    minEventMinutes,
    prefetchLeadMinutes: clampInt(input.prefetchLeadMinutes, DEFAULT_WORLD_SCHEDULE_SETTINGS.prefetchLeadMinutes, 1, 15),
    maxBatchCharacters: clampInt(input.maxBatchCharacters, DEFAULT_WORLD_SCHEDULE_SETTINGS.maxBatchCharacters, 1, 10),
    maxConcurrency: clampInt(input.maxConcurrency, DEFAULT_WORLD_SCHEDULE_SETTINGS.maxConcurrency, 1, 5),
    dailyCallLimit: clampInt(input.dailyCallLimit, DEFAULT_WORLD_SCHEDULE_SETTINGS.dailyCallLimit, 5, 500),
    economyMode: input.economyMode === true,
    chatScheduleChangeEnabled: input.chatScheduleChangeEnabled !== false,
    chatScheduleChangeCooldownSec: clampInt(
      input.chatScheduleChangeCooldownSec,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.chatScheduleChangeCooldownSec,
      15,
      900,
    ),
    offlineThresholdMinutes: clampInt(
      input.offlineThresholdMinutes,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.offlineThresholdMinutes,
      5,
      180,
    ),
    mapVisibilityMode:
      input.mapVisibilityMode === "shared_only" || input.mapVisibilityMode === "hidden"
        ? input.mapVisibilityMode
        : "all",
    sharedLocationCharacterIds: Array.isArray(input.sharedLocationCharacterIds)
      ? Array.from(new Set(input.sharedLocationCharacterIds.map(id => String(id || "").trim()).filter(Boolean)))
      : [],
    mapMaxVisibleAvatars: clampInt(
      input.mapMaxVisibleAvatars,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.mapMaxVisibleAvatars,
      2,
      24,
    ),
    mapRefreshIntervalSec: clampInt(
      input.mapRefreshIntervalSec,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.mapRefreshIntervalSec,
      2,
      60,
    ),
    financeEventLinkEnabled: input.financeEventLinkEnabled !== false,
    financeMaxSingleStockBias: Number(
      Math.max(0.002, Math.min(0.03, Number(input.financeMaxSingleStockBias) || DEFAULT_WORLD_SCHEDULE_SETTINGS.financeMaxSingleStockBias)).toFixed(4),
    ),
    financeMaxCumulativeStockBias: Number(
      Math.max(0.005, Math.min(0.08, Number(input.financeMaxCumulativeStockBias) || DEFAULT_WORLD_SCHEDULE_SETTINGS.financeMaxCumulativeStockBias)).toFixed(4),
    ),
    financeEventCooldownMinutes: clampInt(
      input.financeEventCooldownMinutes,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.financeEventCooldownMinutes,
      10,
      1440,
    ),
    financeImpactHalfLifeHours: clampInt(
      input.financeImpactHalfLifeHours,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.financeImpactHalfLifeHours,
      2,
      168,
    ),
    globalEventCooldownMinutes: clampInt(
      input.globalEventCooldownMinutes,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.globalEventCooldownMinutes,
      60,
      2880,
    ),
    financeMaxRateShiftBp: clampInt(
      input.financeMaxRateShiftBp,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.financeMaxRateShiftBp,
      5,
      100,
    ),
    storyEncounterEnabled: input.storyEncounterEnabled !== false,
    storyTriggerProbability: Number(
      Math.max(0.05, Math.min(1, Number(input.storyTriggerProbability) || DEFAULT_WORLD_SCHEDULE_SETTINGS.storyTriggerProbability)).toFixed(2),
    ),
    storyCooldownMinutes: clampInt(
      input.storyCooldownMinutes,
      DEFAULT_WORLD_SCHEDULE_SETTINGS.storyCooldownMinutes,
      5,
      720,
    ),
    storyRhythmMode:
      input.storyRhythmMode === "steady" || input.storyRhythmMode === "quiet"
        ? input.storyRhythmMode
        : "bursty",
    suddenEvent: normalizedSudden,
    suddenEventCharOverrides,
  };
}

/** 获取指定角色生效的突发事件配置（合并单角色独立覆盖） */
export function getEffectiveSuddenEventConfig(
  characterId?: string,
  settings?: WorldScheduleSettings,
): SuddenEventTuningConfig {
  const cfg = settings ?? loadWorldScheduleSettings();
  const base = normalizeSuddenEventConfig(cfg.suddenEvent, DEFAULT_SUDDEN_EVENT_CONFIG);
  if (!characterId) return base;
  const ov = cfg.suddenEventCharOverrides?.[characterId];
  if (!ov || !ov.enabled || !ov.config) return base;
  return normalizeSuddenEventConfig(ov.config, base);
}

/** 保存单角色突发事件覆盖配置并立即生效 */
export function saveCharacterSuddenEventOverride(
  characterId: string,
  override: SuddenEventCharOverride,
): WorldScheduleSettings {
  const cleanId = characterId.trim();
  const cur = loadWorldScheduleSettings();
  if (!cleanId) return cur;
  const nextOverrides = {
    ...cur.suddenEventCharOverrides,
    [cleanId]: override,
  };
  return saveWorldScheduleSettings({ suddenEventCharOverrides: nextOverrides });
}

/** 开启或关闭某角色对你的地图位置共享（支持设置页切换与剧情/聊天触发） */
export function setCharacterLocationShared(characterId: string, shared: boolean): WorldScheduleSettings {
  const cleanId = characterId.trim();
  const cur = loadWorldScheduleSettings();
  if (!cleanId) return cur;
  const set = new Set(cur.sharedLocationCharacterIds);
  if (shared) set.add(cleanId);
  else set.delete(cleanId);
  return saveWorldScheduleSettings({ sharedLocationCharacterIds: Array.from(set) });
}

export function isCharacterLocationShared(characterId: string, settings?: WorldScheduleSettings): boolean {
  const cfg = settings ?? loadWorldScheduleSettings();
  if (cfg.mapVisibilityMode === "hidden") return false;
  if (cfg.mapVisibilityMode === "all") return true;
  return cfg.sharedLocationCharacterIds.includes(characterId);
}

export function loadWorldScheduleSettings(): WorldScheduleSettings {
  if (typeof window === "undefined") return { ...DEFAULT_WORLD_SCHEDULE_SETTINGS };
  try {
    const raw = kvGet(WORLD_SCHEDULE_SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_WORLD_SCHEDULE_SETTINGS };
    return normalizeWorldScheduleSettings(JSON.parse(raw) as Partial<WorldScheduleSettings>);
  } catch {
    return { ...DEFAULT_WORLD_SCHEDULE_SETTINGS };
  }
}

export function saveWorldScheduleSettings(patch: Partial<WorldScheduleSettings>): WorldScheduleSettings {
  const next = normalizeWorldScheduleSettings({
    ...loadWorldScheduleSettings(),
    ...patch,
  });
  if (typeof window !== "undefined") {
    kvSet(WORLD_SCHEDULE_SETTINGS_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT, { detail: next }));
  }
  return next;
}

export function resetWorldScheduleSettings(): WorldScheduleSettings {
  const next = { ...DEFAULT_WORLD_SCHEDULE_SETTINGS };
  if (typeof window !== "undefined") {
    kvSet(WORLD_SCHEDULE_SETTINGS_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent(WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT, { detail: next }));
  }
  return next;
}

function emptyDailyStats(todayIso: string): WorldDailyCallStats {
  return {
    date: todayIso,
    totalCalls: 0,
    rollingCalls: 0,
    chatChangeCalls: 0,
    otherCalls: 0,
    renewCount: 0,
    fallbackCount: 0,
    updatedAt: new Date().toISOString(),
  };
}

export function getWorldDailyCallStats(now = new Date()): WorldDailyCallStats {
  const todayIso = formatIsoDate(now);
  if (typeof window === "undefined") return emptyDailyStats(todayIso);
  try {
    const raw = kvGet(WORLD_SCHEDULE_QUOTA_KEY);
    if (!raw) return emptyDailyStats(todayIso);
    const parsed = JSON.parse(raw) as Partial<WorldDailyCallStats>;
    if (parsed.date !== todayIso) return emptyDailyStats(todayIso);
    return {
      date: todayIso,
      totalCalls: Math.max(0, Math.round(Number(parsed.totalCalls) || 0)),
      rollingCalls: Math.max(0, Math.round(Number(parsed.rollingCalls) || 0)),
      chatChangeCalls: Math.max(0, Math.round(Number(parsed.chatChangeCalls) || 0)),
      otherCalls: Math.max(0, Math.round(Number(parsed.otherCalls) || 0)),
      renewCount: Math.max(0, Math.round(Number(parsed.renewCount) || 0)),
      fallbackCount: Math.max(0, Math.round(Number(parsed.fallbackCount) || 0)),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return emptyDailyStats(todayIso);
  }
}

function persistDailyStats(stats: WorldDailyCallStats): WorldDailyCallStats {
  if (typeof window !== "undefined") {
    kvSet(WORLD_SCHEDULE_QUOTA_KEY, JSON.stringify(stats));
    window.dispatchEvent(new CustomEvent(WORLD_SCHEDULE_QUOTA_UPDATED_EVENT, { detail: stats }));
  }
  return stats;
}

export function canConsumeWorldLlmQuota(now = new Date()): boolean {
  const settings = loadWorldScheduleSettings();
  const stats = getWorldDailyCallStats(now);
  const effectiveLimit = settings.economyMode
    ? Math.max(5, Math.floor(settings.dailyCallLimit * 0.6))
    : settings.dailyCallLimit;
  return stats.totalCalls < effectiveLimit;
}

export function getEffectiveDailyCallLimit(): number {
  const settings = loadWorldScheduleSettings();
  return settings.economyMode
    ? Math.max(5, Math.floor(settings.dailyCallLimit * 0.6))
    : settings.dailyCallLimit;
}

export function recordWorldLlmCall(
  kind: "rolling" | "chat_change" | "other",
  now = new Date(),
): WorldDailyCallStats {
  const cur = getWorldDailyCallStats(now);
  const next: WorldDailyCallStats = {
    ...cur,
    totalCalls: cur.totalCalls + 1,
    rollingCalls: cur.rollingCalls + (kind === "rolling" ? 1 : 0),
    chatChangeCalls: cur.chatChangeCalls + (kind === "chat_change" ? 1 : 0),
    otherCalls: cur.otherCalls + (kind === "other" ? 1 : 0),
    updatedAt: now.toISOString(),
  };
  return persistDailyStats(next);
}

export function recordWorldScheduleMetric(
  metric: "renew" | "fallback",
  count = 1,
  now = new Date(),
): WorldDailyCallStats {
  const cur = getWorldDailyCallStats(now);
  const delta = Math.max(1, Math.round(count));
  const next: WorldDailyCallStats = {
    ...cur,
    renewCount: cur.renewCount + (metric === "renew" ? delta : 0),
    fallbackCount: cur.fallbackCount + (metric === "fallback" ? delta : 0),
    updatedAt: now.toISOString(),
  };
  return persistDailyStats(next);
}

export function loadWorldLastActiveAt(): string | null {
  if (typeof window === "undefined") return null;
  const raw = kvGet(WORLD_LAST_ACTIVE_AT_KEY);
  return raw && raw.trim() ? raw.trim() : null;
}

export function saveWorldLastActiveAt(iso = new Date().toISOString()): void {
  if (typeof window === "undefined") return;
  kvSet(WORLD_LAST_ACTIVE_AT_KEY, iso);
}
