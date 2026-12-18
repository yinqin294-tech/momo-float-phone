import type { CalendarColorKey, CalendarOwnerType, CalendarScheduleItem, CalendarWeekPlan } from "./calendar-types";
import {
  formatIsoDate,
  getOwnerStorageKey,
  getWeekDates,
  getWeekStartIso,
  getWeekdayLabel,
  isCalendarColorKey,
  isCalendarTimeRangeAllowed,
  normalizeTime,
  pickScheduleColorKey,
  sanitizeScheduleEmoji,
  sortScheduleItems,
  timeToMinutes,
} from "./calendar-utils";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";

const STORAGE_KEY = "ai_phone_calendar_plans_v1";
const CALENDAR_CONFIG_KEY = "ai_phone_calendar_config_v1";
registerKvMigration(STORAGE_KEY);
registerKvMigration(CALENDAR_CONFIG_KEY);

type PersistedCalendarStore = {
  plans: CalendarWeekPlan[];
};

export type CalendarConfig = {
  autoGenerateEnabled: boolean;
  /** 旧版「每周自动生成」启用的角色 ID 名单；未配置时（undefined）兼容旧版表示全部角色，配置数组后仅所选角色自动生成 */
  autoGenerateCharacterIds?: string[];
  theme: string;
  /** 详情页时间轴一页显示的天数（1/2/3/5/7），默认 2 */
  daysPerPage: number;
  /** 是否将日历日程与角色生活轨迹联动注入聊天及其他 APP（朋友圈/日记/剧情/小红书/访谈等），默认开启 */
  linkCalendarToApps: boolean;
  /** 是否在打开日历/聊天时自动懒加载回顾补全角色生活轨迹（距上次同步 ≥ 60 分钟），默认开启 */
  lifeEngineAutoSync: boolean;
  /** 新版「生活轨迹自动生成/补全」启用的角色 ID 名单；未配置时（undefined）兼容旧版表示全部角色，配置数组后仅所选角色自动生成 */
  lifeEngineAutoSyncCharacterIds?: string[];
};

const DEFAULT_CALENDAR_CONFIG: CalendarConfig = {
  autoGenerateEnabled: false,
  theme: "light",
  daysPerPage: 2,
  linkCalendarToApps: true,
  lifeEngineAutoSync: true,
};

export const CALENDAR_DAYS_PER_PAGE_OPTIONS = [1, 2, 3, 5, 7] as const;

export function normalizeCalendarDaysPerPage(value: unknown): number {
  const num = typeof value === "number" ? Math.round(value) : NaN;
  return (CALENDAR_DAYS_PER_PAGE_OPTIONS as readonly number[]).includes(num)
    ? num
    : DEFAULT_CALENDAR_CONFIG.daysPerPage;
}

/** 旧版主题 id → 新版主题 id（v2 改版后主题全部重定义） */
const LEGACY_THEME_MAP: Record<string, string> = {
  ocean: "light",
  orange: "cream",
  honey: "cream",
  melon: "mint",
};

export const CALENDAR_THEME_IDS = ["light", "dark", "cream", "mint", "mist", "sakura"] as const;

export function normalizeCalendarTheme(theme: unknown): string {
  if (typeof theme !== "string" || !theme) return DEFAULT_CALENDAR_CONFIG.theme;
  const mapped = LEGACY_THEME_MAP[theme] ?? theme;
  return (CALENDAR_THEME_IDS as readonly string[]).includes(mapped) ? mapped : DEFAULT_CALENDAR_CONFIG.theme;
}

function loadStore(): PersistedCalendarStore {
  if (typeof window === "undefined") return { plans: [] };
  try {
    const raw = kvGet(STORAGE_KEY);
    if (!raw) return { plans: [] };
    const parsed = JSON.parse(raw) as Partial<PersistedCalendarStore>;
    return { plans: Array.isArray(parsed.plans) ? parsed.plans : [] };
  } catch {
    return { plans: [] };
  }
}

function saveStore(store: PersistedCalendarStore): void {
  if (typeof window === "undefined") return;
  kvSet(STORAGE_KEY, JSON.stringify(store));
}

export function loadCalendarConfig(): CalendarConfig {
  if (typeof window === "undefined") return { ...DEFAULT_CALENDAR_CONFIG };
  try {
    const raw = kvGet(CALENDAR_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_CALENDAR_CONFIG };
    const parsed = { ...DEFAULT_CALENDAR_CONFIG, ...JSON.parse(raw) } as CalendarConfig;
    parsed.theme = normalizeCalendarTheme(parsed.theme);
    parsed.daysPerPage = normalizeCalendarDaysPerPage(parsed.daysPerPage);
    if (parsed.autoGenerateCharacterIds !== undefined) {
      parsed.autoGenerateCharacterIds = Array.isArray(parsed.autoGenerateCharacterIds)
        ? Array.from(new Set(parsed.autoGenerateCharacterIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)))
        : undefined;
    }
    if (parsed.lifeEngineAutoSyncCharacterIds !== undefined) {
      parsed.lifeEngineAutoSyncCharacterIds = Array.isArray(parsed.lifeEngineAutoSyncCharacterIds)
        ? Array.from(new Set(parsed.lifeEngineAutoSyncCharacterIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)))
        : undefined;
    }
    return parsed;
  } catch {
    return { ...DEFAULT_CALENDAR_CONFIG };
  }
}

export function saveCalendarConfig(config: CalendarConfig): void {
  if (typeof window === "undefined") return;
  kvSet(CALENDAR_CONFIG_KEY, JSON.stringify(config));
  window.dispatchEvent(new CustomEvent("calendar-config-updated", { detail: config }));
}

export function isCalendarLinkedToApps(): boolean {
  return loadCalendarConfig().linkCalendarToApps !== false;
}

/** 将「未单独配置（undefined）」解析为默认全部角色，方便角色多选 UI 展示与编辑。 */
export function resolveSelectedAutoCharacterIds(
  savedIds: string[] | undefined,
  allCharacterIds: string[],
): string[] {
  if (savedIds === undefined) return [...allCharacterIds];
  const valid = new Set(allCharacterIds);
  return savedIds.filter(id => valid.has(id));
}

/** 判断指定角色是否启用了「旧版：每周自动生成日程」。 */
export function isCharacterWeeklyAutoGenerateEnabled(
  characterId: string,
  config: CalendarConfig = loadCalendarConfig(),
): boolean {
  if (!config.autoGenerateEnabled || !characterId) return false;
  if (config.autoGenerateCharacterIds === undefined) return true;
  return config.autoGenerateCharacterIds.includes(characterId);
}

/** 判断指定角色是否启用了「新版：生活轨迹自动补全/自动生成日程」。 */
export function isCharacterLifeAutoSyncEnabled(
  characterId: string,
  config: CalendarConfig = loadCalendarConfig(),
): boolean {
  if (config.lifeEngineAutoSync === false || !characterId) return false;
  if (config.lifeEngineAutoSyncCharacterIds === undefined) return true;
  return config.lifeEngineAutoSyncCharacterIds.includes(characterId);
}

export function loadCalendarWeekPlan(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
): CalendarWeekPlan | null {
  const store = loadStore();
  const plan = store.plans.find(
    entry => entry.ownerType === ownerType && entry.ownerId === ownerId && entry.weekStart === weekStart,
  );
  if (!plan) return null;
  return {
    ...plan,
    items: sortScheduleItems((plan.items || [])
      .filter(item => isCalendarTimeRangeAllowed(item.startTime, item.endTime))
      .map(item => ({
        ...item,
        weekday: item.weekday || getWeekdayLabel(item.date),
        colorKey: item.colorKey || pickScheduleColorKey(item.startTime),
      }))),
  };
}

export function loadOwnerCalendarPlans(
  ownerType: CalendarOwnerType,
  ownerId: string,
): CalendarWeekPlan[] {
  const store = loadStore();
  return store.plans
    .filter(entry => entry.ownerType === ownerType && entry.ownerId === ownerId)
    .map(entry => ({
      ...entry,
      items: sortScheduleItems((entry.items || []).filter(item => isCalendarTimeRangeAllowed(item.startTime, item.endTime))),
    }))
    .sort((a, b) => a.weekStart.localeCompare(b.weekStart));
}

export function saveCalendarWeekPlan(plan: CalendarWeekPlan): CalendarWeekPlan {
  const store = loadStore();
  const normalized: CalendarWeekPlan = {
    ...plan,
    updatedAt: new Date().toISOString(),
    items: sortScheduleItems(plan.items.map(item => ({
      ...item,
      weekday: item.weekday || getWeekdayLabel(item.date),
      colorKey: item.colorKey || pickScheduleColorKey(item.startTime),
    }))),
  };
  const nextPlans = store.plans.filter(
    entry => !(entry.ownerType === plan.ownerType && entry.ownerId === plan.ownerId && entry.weekStart === plan.weekStart),
  );
  nextPlans.push(normalized);
  saveStore({ plans: nextPlans });
  return normalized;
}

export function replaceCalendarWeekItems(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  items: CalendarScheduleItem[],
): CalendarWeekPlan {
  const existing = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  const plan: CalendarWeekPlan = {
    id: existing?.id ?? `calendar_week_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    ownerType,
    ownerId,
    weekStart,
    items,
    updatedAt: new Date().toISOString(),
  };
  return saveCalendarWeekPlan(plan);
}

export function upsertCalendarScheduleItem(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  item: Omit<CalendarScheduleItem, "id" | "weekday" | "colorKey" | "createdAt" | "updatedAt"> & Partial<Pick<CalendarScheduleItem, "id" | "weekday" | "colorKey" | "createdAt" | "updatedAt">>,
): CalendarWeekPlan {
  const plan = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  const existingItems = plan?.items ?? [];
  const now = new Date().toISOString();
  const normalized: CalendarScheduleItem = {
    id: item.id ?? `calendar_item_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    date: item.date,
    weekday: item.weekday || getWeekdayLabel(item.date),
    startTime: item.startTime,
    endTime: item.endTime,
    location: item.location.trim(),
    title: item.title.trim(),
    emoji: sanitizeScheduleEmoji(item.emoji),
    colorKey: item.colorKey || pickScheduleColorKey(item.startTime),
    source: item.source,
    ...(item.availability ? { availability: item.availability } : {}),
    ...(item.kind ? { kind: item.kind } : {}),
    ...(item.importanceTier ? { importanceTier: item.importanceTier } : {}),
    ...(item.memoryPromoted ? { memoryPromoted: item.memoryPromoted } : {}),
    ...(item.reminderSource ? { reminderSource: item.reminderSource } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    ...(item.moodNote ? { moodNote: item.moodNote } : {}),
    ...(item.placeTier !== undefined ? { placeTier: item.placeTier } : {}),
    ...(item.isSuddenEvent ? { isSuddenEvent: true } : {}),
    ...(item.subSteps?.length ? { subSteps: item.subSteps } : {}),
    ...(item.startAt ? { startAt: item.startAt } : {}),
    ...(item.endAt ? { endAt: item.endAt } : {}),
    ...(item.locationNodeId ? { locationNodeId: item.locationNodeId } : {}),
    ...(item.fromNodeId ? { fromNodeId: item.fromNodeId } : {}),
    ...(item.toNodeId ? { toNodeId: item.toNodeId } : {}),
    ...(item.fromLocationName ? { fromLocationName: item.fromLocationName } : {}),
    ...(item.toLocationName ? { toLocationName: item.toLocationName } : {}),
    ...(item.companions?.length ? { companions: item.companions } : {}),
    ...(item.activityState ? { activityState: item.activityState } : {}),
    ...(item.eventTag !== undefined ? { eventTag: item.eventTag } : {}),
    ...(item.blockSource ? { blockSource: item.blockSource } : {}),
    ...(item.stableUntil ? { stableUntil: item.stableUntil } : {}),
    createdAt: item.createdAt ?? now,
    updatedAt: now,
  };
  const nextItems = existingItems.filter(entry => entry.id !== normalized.id);
  nextItems.push(normalized);
  const saved = replaceCalendarWeekItems(ownerType, ownerId, weekStart, nextItems);

  // 角色日程写入新地点时，后台静默联动同步到当前角色绑定的面对面地图（境外地点自动后台建整张国外地图）
  if (typeof window !== "undefined" && ownerType === "character" && normalized.location) {
    void import("./facing-calendar-map-bridge")
      .then(({ syncCalendarLocationsToFacingMap }) => syncCalendarLocationsToFacingMap(ownerId, {
        locations: [{ name: normalized.location, tier: normalized.placeTier, note: normalized.title, detail: normalized.detail }],
        reason: normalized.title,
      }))
      .catch(() => undefined);
  }

  return saved;
}

export function deleteCalendarScheduleItem(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  itemId: string,
): CalendarWeekPlan {
  const plan = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  return replaceCalendarWeekItems(ownerType, ownerId, weekStart, (plan?.items ?? []).filter(item => item.id !== itemId));
}

export function formatCalendarScheduleForPrompt(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
): string {
  const plan = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  if (!plan || plan.items.length === 0) {
    return "本周暂无明确日程安排。";
  }

  const grouped = new Map<string, CalendarScheduleItem[]>();
  for (const item of plan.items) {
    const arr = grouped.get(item.date) || [];
    arr.push(item);
    grouped.set(item.date, arr);
  }

  return getWeekDates(weekStart)
    .map(date => {
      const items = sortScheduleItems(grouped.get(date) || []);
      if (items.length === 0) {
        return `${date} ${getWeekdayLabel(date)}：暂无明确安排`;
      }
      const summary = items
        .map(item => `${item.startTime}-${item.endTime} @${item.location || "未定"} ${item.title}`)
        .join("；");
      return `${date} ${getWeekdayLabel(date)}：${summary}`;
    })
    .join("\n");
}

export function formatCalendarScheduleItemForPrompt(item: Pick<CalendarScheduleItem, "startTime" | "endTime" | "location" | "title">): string {
  return `${item.startTime}-${item.endTime} @${item.location || "未定"} ${item.title}`;
}

export function getCurrentCalendarScheduleForPrompt(
  ownerType: CalendarOwnerType,
  ownerId: string,
  now = new Date(),
): string {
  const date = formatIsoDate(now);
  const weekStart = getWeekStartIso(now);
  const currentMinute = now.getHours() * 60 + now.getMinutes();
  const plan = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  if (!plan) return "无";

  const activeItems = sortScheduleItems(plan.items).filter(item => {
    if (item.date !== date) return false;
    const start = timeToMinutes(item.startTime);
    const end = timeToMinutes(item.endTime);
    if (Number.isNaN(start) || Number.isNaN(end)) return false;
    return start <= currentMinute && currentMinute < end;
  });

  if (activeItems.length === 0) return "无";
  return activeItems.map(formatCalendarScheduleItemForPrompt).join("；");
}

/**
 * 重新生成前清掉本周的 AI 生成条目（保留手动条目）。
 * 否则旧的生成结果会经由日程 marker 进入提示词，被模型原样照抄——
 * 导致"重新生成永远一字不差"。返回被移除的条目，供生成失败时恢复。
 */
export function clearGeneratedWeekItems(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
): CalendarScheduleItem[] {
  const existing = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  const items = existing?.items ?? [];
  const removed = items.filter(item => item.source !== "manual");
  if (removed.length === 0) return [];
  replaceCalendarWeekItems(ownerType, ownerId, weekStart, items.filter(item => item.source === "manual"));
  return removed;
}

/** 生成失败时，把 clearGeneratedWeekItems 移除的条目加回本周计划。 */
export function restoreCalendarWeekItems(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  itemsToRestore: CalendarScheduleItem[],
): void {
  if (itemsToRestore.length === 0) return;
  const existing = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  replaceCalendarWeekItems(ownerType, ownerId, weekStart, sortScheduleItems([
    ...(existing?.items ?? []),
    ...itemsToRestore,
  ]));
}

export function buildCalendarScheduleMarker(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
): string {
  const ownerLabel = ownerType === "user" ? "用户" : "角色";
  return [
    `当前查看周起始日期：${weekStart}`,
    `${ownerLabel}本周日程：`,
    formatCalendarScheduleForPrompt(ownerType, ownerId, weekStart),
  ].join("\n");
}

export function normalizeGeneratedScheduleItems(
  rawItems: Array<{
    date: string;
    startTime: string;
    endTime: string;
    location: string;
    title: string;
    emoji?: string;
    colorKey?: CalendarColorKey;
    availability?: CalendarScheduleItem["availability"];
    kind?: CalendarScheduleItem["kind"];
    importanceTier?: CalendarScheduleItem["importanceTier"];
    memoryPromoted?: CalendarScheduleItem["memoryPromoted"];
    reminderSource?: CalendarScheduleItem["reminderSource"];
    detail?: string;
    moodNote?: string;
    placeTier?: CalendarScheduleItem["placeTier"];
    isSuddenEvent?: boolean;
    subSteps?: CalendarScheduleItem["subSteps"];
    startAt?: string;
    endAt?: string;
    locationNodeId?: string;
    fromNodeId?: string;
    toNodeId?: string;
    fromLocationName?: string;
    toLocationName?: string;
    companions?: string[];
    activityState?: CalendarScheduleItem["activityState"];
    eventTag?: CalendarScheduleItem["eventTag"];
    blockSource?: CalendarScheduleItem["blockSource"];
    stableUntil?: string;
  }>,
): CalendarScheduleItem[] {
  const now = new Date().toISOString();
  return sortScheduleItems(
    rawItems
      .map(item => ({
        id: `calendar_item_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        date: item.date,
        weekday: getWeekdayLabel(item.date),
        startTime: normalizeTime(item.startTime) || item.startTime,
        endTime: normalizeTime(item.endTime) || item.endTime,
        location: item.location.trim(),
        title: item.title.trim(),
        emoji: sanitizeScheduleEmoji(item.emoji),
        colorKey: isCalendarColorKey(item.colorKey) ? item.colorKey : pickScheduleColorKey(item.startTime),
        source: "generated" as const,
        ...(item.availability ? { availability: item.availability } : {}),
        ...(item.kind ? { kind: item.kind } : {}),
        ...(item.importanceTier ? { importanceTier: item.importanceTier } : {}),
        ...(item.memoryPromoted ? { memoryPromoted: item.memoryPromoted } : {}),
        ...(item.reminderSource ? { reminderSource: item.reminderSource } : {}),
        ...(item.detail?.trim() ? { detail: item.detail.trim() } : {}),
        ...(item.moodNote?.trim() ? { moodNote: item.moodNote.trim() } : {}),
        ...(item.placeTier !== undefined ? { placeTier: item.placeTier } : {}),
        ...(item.isSuddenEvent ? { isSuddenEvent: true } : {}),
        ...(item.subSteps?.length ? { subSteps: item.subSteps } : {}),
        ...(item.startAt ? { startAt: item.startAt } : {}),
        ...(item.endAt ? { endAt: item.endAt } : {}),
        ...(item.locationNodeId ? { locationNodeId: item.locationNodeId } : {}),
        ...(item.fromNodeId ? { fromNodeId: item.fromNodeId } : {}),
        ...(item.toNodeId ? { toNodeId: item.toNodeId } : {}),
        ...(item.fromLocationName ? { fromLocationName: item.fromLocationName } : {}),
        ...(item.toLocationName ? { toLocationName: item.toLocationName } : {}),
        ...(item.companions?.length ? { companions: item.companions } : {}),
        ...(item.activityState ? { activityState: item.activityState } : {}),
        ...(item.eventTag !== undefined ? { eventTag: item.eventTag } : {}),
        ...(item.blockSource ? { blockSource: item.blockSource } : {}),
        ...(item.stableUntil ? { stableUntil: item.stableUntil } : {}),
        createdAt: now,
        updatedAt: now,
      }))
      .filter(item => isCalendarTimeRangeAllowed(item.startTime, item.endTime)),
  );
}

/** 清理单个 owner 的空周计划对象（用于日常小事 7 天后清理完彻底释放存储）。 */
export function removeEmptyCalendarWeekPlan(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
): void {
  const store = loadStore();
  const nextPlans = store.plans.filter(
    entry => !(entry.ownerType === ownerType && entry.ownerId === ownerId && entry.weekStart === weekStart && (entry.items || []).length === 0),
  );
  if (nextPlans.length !== store.plans.length) {
    saveStore({ plans: nextPlans });
  }
}

export function cloneWeekPlanWithManualEdits(
  ownerType: CalendarOwnerType,
  ownerId: string,
  weekStart: string,
  generatedItems: CalendarScheduleItem[],
): CalendarWeekPlan {
  const existing = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
  const manualItems = (existing?.items ?? []).filter(item => item.source === "manual");
  const nextItems = [...generatedItems.filter(item => item.source !== "manual")];
  for (const item of manualItems) {
    const collides = nextItems.find(
      entry =>
        entry.date === item.date &&
        entry.startTime === item.startTime &&
        entry.endTime === item.endTime &&
        entry.title === item.title,
    );
    if (!collides) {
      nextItems.push(item);
    }
  }
  return replaceCalendarWeekItems(ownerType, ownerId, weekStart, nextItems);
}

export function validateScheduleDraft(item: {
  date: string;
  startTime: string;
  endTime: string;
  location: string;
  title: string;
}): string | null {
  const start = normalizeTime(item.startTime);
  const end = normalizeTime(item.endTime);
  if (!item.date || !/^\d{4}-\d{2}-\d{2}$/.test(item.date)) return "请选择日期";
  if (!start || !end) return "请输入正确的时间格式";
  if (start >= end) return "结束时间需要晚于开始时间";
  if (!item.title.trim()) return "请输入事项";
  return null;
}

export function getCalendarOwnerLabel(ownerType: CalendarOwnerType, ownerName: string): string {
  return ownerType === "user" ? `${ownerName}的日程` : `${ownerName}的日程`;
}

export function getCalendarOwnerKey(ownerType: CalendarOwnerType, ownerId: string): string {
  return getOwnerStorageKey(ownerType, ownerId);
}

function normalizeScheduleKey(text?: string): string {
  return (text || "").trim().toLowerCase().replace(/[\s·\-_・,，.。()（）「」『』]/g, "");
}

function inferSimpleScheduleCategory(item: CalendarScheduleItem): string {
  if (item.activityState) return item.activityState;
  const text = `${item.title || ""} ${item.location || ""}`;
  if (/前往|赶往|出发去|路上|通勤|坐车|打车|地铁|步行去|回程|返程|移动/.test(text)) return "moving";
  if (/睡|入睡|就寝|午睡|小憩|补觉|安睡|休息中/.test(text)) return "sleeping";
  if (/上班|办公|开会|会议|工位|加班|上课|自习|值班|写代码|写方案|项目|排练|拍摄/.test(text)) return "working";
  if (/家|卧室|客厅|宿舍|公寓|住处|居家|在家/.test(text)) return "home";
  if (item.location?.trim()) return "out";
  return "other";
}

function scheduleBlockPriority(item: CalendarScheduleItem): number {
  if (item.source === "manual") return 4;
  if (item.blockSource === "chat_change" || item.blockSource === "story") return 3;
  if (item.blockSource === "rolling") return 2;
  if (item.blockSource === "renew") return 1;
  return 0;
}

function effectiveEndMinute(endTime: string): number {
  if (endTime === "23:59") return 1440;
  return timeToMinutes(endTime);
}

function buildIsoAtDateTime(dateIso: string, hhmm: string): string {
  const m = timeToMinutes(hhmm);
  if (Number.isNaN(m)) return new Date().toISOString();
  const base = new Date(`${dateIso}T00:00:00`);
  if (hhmm === "23:59") {
    return new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 0, 0, 0, 0).toISOString();
  }
  return new Date(base.getFullYear(), base.getMonth(), base.getDate(), Math.floor(m / 60), m % 60, 0, 0).toISOString();
}

function mergeTwoScheduleItems(
  prev: CalendarScheduleItem,
  cur: CalendarScheduleItem,
  foldAsSubSteps: boolean,
): CalendarScheduleItem {
  const prevEnd = effectiveEndMinute(prev.endTime);
  const curEnd = effectiveEndMinute(cur.endTime);
  const endTime = curEnd >= prevEnd ? cur.endTime : prev.endTime;
  const endAt = curEnd >= prevEnd
    ? (cur.endAt || buildIsoAtDateTime(prev.date, endTime))
    : (prev.endAt || buildIsoAtDateTime(prev.date, endTime));

  const prevDetail = prev.detail?.trim() || "";
  const curDetail = cur.detail?.trim() || "";
  let mergedDetail = prevDetail;
  if (!prevDetail) {
    mergedDetail = curDetail;
  } else if (curDetail && curDetail !== prevDetail && !prevDetail.includes(curDetail)) {
    mergedDetail = foldAsSubSteps
      ? `${prevDetail}；${curDetail}`.slice(0, 240)
      : (curDetail.length > prevDetail.length ? curDetail : prevDetail);
  }

  let mergedSubSteps = prev.subSteps ? [...prev.subSteps] : undefined;
  if (foldAsSubSteps && normalizeScheduleKey(prev.title) !== normalizeScheduleKey(cur.title)) {
    const steps: NonNullable<CalendarScheduleItem["subSteps"]> = mergedSubSteps ? [...mergedSubSteps] : [
      {
        startTime: prev.startTime,
        endTime: prev.endTime,
        title: prev.title,
        location: prev.location || undefined,
        locationNodeId: prev.locationNodeId,
        activityState: prev.activityState,
      },
    ];
    if (cur.subSteps && cur.subSteps.length > 0) {
      steps.push(...cur.subSteps);
    } else {
      steps.push({
        startTime: cur.startTime,
        endTime: cur.endTime,
        title: cur.title,
        location: cur.location || undefined,
        locationNodeId: cur.locationNodeId,
        activityState: cur.activityState,
      });
    }
    const seen = new Set<string>();
    mergedSubSteps = steps.filter(s => {
      const k = `${s.startTime}-${s.endTime}-${normalizeScheduleKey(s.title)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    }).slice(0, 10);
  } else if (cur.subSteps?.length) {
    const existing = mergedSubSteps ?? [];
    const seen = new Set(existing.map(s => `${s.startTime}-${normalizeScheduleKey(s.title)}`));
    const extra = cur.subSteps.filter(s => !seen.has(`${s.startTime}-${normalizeScheduleKey(s.title)}`));
    mergedSubSteps = [...existing, ...extra].slice(0, 10);
  }

  const stableUntil = prev.stableUntil && cur.stableUntil
    ? (prev.stableUntil > cur.stableUntil ? prev.stableUntil : cur.stableUntil)
    : (cur.stableUntil || prev.stableUntil);

  return {
    ...prev,
    endTime,
    endAt,
    location: prev.location || cur.location,
    locationNodeId: prev.locationNodeId || cur.locationNodeId,
    detail: mergedDetail || prev.detail || cur.detail,
    moodNote: prev.moodNote || cur.moodNote,
    ...(mergedSubSteps?.length ? { subSteps: mergedSubSteps } : {}),
    ...(stableUntil ? { stableUntil } : {}),
    updatedAt: cur.updatedAt || new Date().toISOString(),
  };
}

/**
 * 同一日历周内去重、消除重叠并自动合并相邻同类/过短事件：
 * 1. 同日期、同名且重叠或相邻（间隔 <= 3 分钟）的日程自动合并为 1 条；
 * 2. 同日期、同稳定状态（sleeping / working）的相邻/重叠自动日程合并为 1 条，绝不拆碎或堆叠多条「就寝入睡」；
 * 3. 若指定 minEventMinutes，相邻且过短（< minEventMinutes）的同类自动事件自动合并（原事件保留在 subSteps 内）；
 * 4. 不同名自动事件发生时间重叠时自动裁剪或去重，避免日历出现重叠叠加块。
 */
export function deduplicateAndMergeScheduleItems(
  items: CalendarScheduleItem[],
  options?: { minEventMinutes?: number },
): CalendarScheduleItem[] {
  const reminders: CalendarScheduleItem[] = [];
  const byDate = new Map<string, CalendarScheduleItem[]>();

  for (const item of items) {
    if (item.kind === "reminder") {
      reminders.push(item);
      continue;
    }
    if (!isCalendarTimeRangeAllowed(item.startTime, item.endTime)) continue;
    const list = byDate.get(item.date) ?? [];
    list.push(item);
    byDate.set(item.date, list);
  }

  const minEventMinutes = options?.minEventMinutes && options.minEventMinutes > 0
    ? Math.round(options.minEventMinutes)
    : 0;
  const output: CalendarScheduleItem[] = [...reminders];

  for (const [, dayItems] of byDate.entries()) {
    const sorted = [...dayItems].sort((a, b) => {
      const sa = timeToMinutes(a.startTime);
      const sb = timeToMinutes(b.startTime);
      if (sa !== sb) return sa - sb;
      const pa = scheduleBlockPriority(a);
      const pb = scheduleBlockPriority(b);
      if (pa !== pb) return pb - pa;
      const ea = effectiveEndMinute(a.endTime);
      const eb = effectiveEndMinute(b.endTime);
      if (ea !== eb) return eb - ea;
      return (b.updatedAt || "").localeCompare(a.updatedAt || "");
    });

    const merged: CalendarScheduleItem[] = [];
    for (const raw of sorted) {
      let cur = { ...raw };
      if (merged.length === 0) {
        merged.push(cur);
        continue;
      }

      const prev = merged[merged.length - 1];
      const ps = timeToMinutes(prev.startTime);
      const pe = effectiveEndMinute(prev.endTime);
      const cs = timeToMinutes(cur.startTime);
      const ce = effectiveEndMinute(cur.endTime);
      if (Number.isNaN(ps) || Number.isNaN(pe) || Number.isNaN(cs) || Number.isNaN(ce)) {
        merged.push(cur);
        continue;
      }

      const sameTitle = normalizeScheduleKey(prev.title) !== ""
        && normalizeScheduleKey(prev.title) === normalizeScheduleKey(cur.title);
      const prevCat = inferSimpleScheduleCategory(prev);
      const curCat = inferSimpleScheduleCategory(cur);
      const bothAuto = prev.source !== "manual" && cur.source !== "manual";
      const neitherSudden = !prev.isSuddenEvent && !cur.isSuddenEvent;
      const gap = cs - pe;

      // 1) 同名且重叠或紧邻（<= 3 分钟）→ 合并为 1 条
      if (sameTitle && gap <= 3 && (bothAuto || prev.startTime === cur.startTime)) {
        merged[merged.length - 1] = mergeTwoScheduleItems(prev, cur, false);
        continue;
      }

      // 2) 同稳定状态（sleeping / working）的相邻/重叠自动块 → 合并为 1 条
      if (
        bothAuto
        && neitherSudden
        && gap <= 3
        && prevCat === curCat
        && (prevCat === "sleeping" || prevCat === "working")
      ) {
        merged[merged.length - 1] = mergeTwoScheduleItems(prev, cur, false);
        continue;
      }

      // 3) 过短的相邻同类自动事件自动合并（保留子步骤与合并叙述）
      if (
        minEventMinutes > 0
        && bothAuto
        && neitherSudden
        && prev.kind !== "chat"
        && cur.kind !== "chat"
        && gap >= -2
        && gap <= 3
        && prevCat === curCat
        && ((pe - ps) < minEventMinutes || (ce - cs) < minEventMinutes)
        && (Math.max(pe, ce) - ps) <= 480
      ) {
        const samePlaceOrIndoor =
          prevCat === "home"
          || prevCat === "sleeping"
          || prevCat === "working"
          || (normalizeScheduleKey(prev.location) !== "" && normalizeScheduleKey(prev.location) === normalizeScheduleKey(cur.location));
        if (samePlaceOrIndoor) {
          merged[merged.length - 1] = mergeTwoScheduleItems(prev, cur, true);
          continue;
        }
      }

      // 4) 不同名事件发生时间重叠：避免重叠叠加
      if (cs < pe) {
        if (cur.source === "manual") {
          // 手动日程优先：若上一条是自动日程且早于手动开始，截断上一条
          if (prev.source !== "manual" && ps < cs && isCalendarTimeRangeAllowed(prev.startTime, cur.startTime)) {
            merged[merged.length - 1] = {
              ...prev,
              endTime: cur.startTime,
              endAt: cur.startAt || buildIsoAtDateTime(prev.date, cur.startTime),
            };
          }
          merged.push(cur);
          continue;
        }
        // 自动日程重叠在已有块之后：若完全被覆盖则丢弃，否则从 prev.endTime 顺延开始
        if (ce <= pe || prev.endTime === "23:59") {
          continue;
        }
        const trimmedStart = prev.endTime;
        if (!isCalendarTimeRangeAllowed(trimmedStart, cur.endTime)) {
          continue;
        }
        cur = {
          ...cur,
          startTime: trimmedStart,
          startAt: prev.endAt || buildIsoAtDateTime(cur.date, trimmedStart),
        };
      }

      merged.push(cur);
    }

    output.push(...merged);
  }

  return sortScheduleItems(output);
}

/**
 * 世界层时间线专用写入：严格保护 <= cutoff（已发生部分）以及手动日程/约定备忘不被改写；
 * 若某条自动生成的日程跨越 cutoff，则将其截断至 cutoff（保留已发生部分），然后写入 > cutoff 的新块，
 * 并统一执行防重复、防重叠与过短相邻同类事件自动合并。
 */
export function replaceCharacterFutureScheduleItems(
  characterId: string,
  cutoff: Date,
  incomingFutureItems: CalendarScheduleItem[],
  options?: {
    /** 仅替换未来某日期及之后的条目（默认覆盖所有 > cutoff 的自动日程块，但永不删 manual/reminder） */
    preserveManualAndReminders?: boolean;
    /** 最短事件时长（分钟）：用于自动合并过短的相邻同类自动事件 */
    minEventMinutes?: number;
  },
): { keptCount: number; addedCount: number } {
  const preserveProtected = options?.preserveManualAndReminders !== false;
  const cutoffIsoDate = formatIsoDate(cutoff);
  const cutoffMinutes = cutoff.getHours() * 60 + cutoff.getMinutes();
  const cutoffHHMM = `${String(cutoff.getHours()).padStart(2, "0")}:${String(cutoff.getMinutes()).padStart(2, "0")}`;
  const nowIso = new Date().toISOString();

  const existingPlans = loadOwnerCalendarPlans("character", characterId);
  const touchedWeeks = new Set<string>();
  const keptByWeek = new Map<string, CalendarScheduleItem[]>();

  for (const plan of existingPlans) {
    const kept: CalendarScheduleItem[] = [];
    let changed = false;
    for (const item of plan.items) {
      const isProtected = preserveProtected && (item.source === "manual" || item.kind === "reminder");
      if (isProtected || item.date < cutoffIsoDate) {
        kept.push(item);
        continue;
      }
      if (item.date > cutoffIsoDate) {
        changed = true;
        continue;
      }
      // 同一天：根据起止分钟与 cutoff 比较
      const sMin = timeToMinutes(item.startTime);
      const eMin = effectiveEndMinute(item.endTime);
      if (Number.isNaN(sMin) || Number.isNaN(eMin)) {
        kept.push(item);
        continue;
      }
      if (eMin <= cutoffMinutes) {
        // 已完全发生，严禁修改
        kept.push(item);
      } else if (sMin < cutoffMinutes && eMin > cutoffMinutes) {
        // 正在进行中：保留 [startTime, cutoff]，截断未来部分
        if (isCalendarTimeRangeAllowed(item.startTime, cutoffHHMM)) {
          kept.push({
            ...item,
            endTime: cutoffHHMM,
            endAt: buildIsoAtDateTime(item.date, cutoffHHMM),
            updatedAt: nowIso,
          });
        }
        changed = true;
      } else {
        // sMin >= cutoffMinutes：尚未发生的自动日程，可被未来计划替换
        changed = true;
      }
    }
    if (changed) {
      touchedWeeks.add(plan.weekStart);
    }
    keptByWeek.set(plan.weekStart, kept);
  }

  // 过滤 incomingFutureItems：硬约束绝不写入 <= cutoff 的过去块
  let addedCount = 0;
  for (const raw of incomingFutureItems) {
    if (raw.date < cutoffIsoDate) continue;
    let startTime = normalizeTime(raw.startTime);
    const endTime = normalizeTime(raw.endTime);
    if (!startTime || !endTime) continue;
    if (raw.date === cutoffIsoDate) {
      const sMin = timeToMinutes(startTime);
      const eMin = effectiveEndMinute(endTime);
      if (Number.isNaN(sMin) || Number.isNaN(eMin) || eMin <= cutoffMinutes) continue;
      if (sMin < cutoffMinutes) {
        startTime = cutoffHHMM;
      }
    }
    if (!isCalendarTimeRangeAllowed(startTime, endTime)) continue;

    const weekStart = getWeekStartIso(new Date(`${raw.date}T00:00:00`));
    const bucket = keptByWeek.get(weekStart) ?? [...(loadCalendarWeekPlan("character", characterId, weekStart)?.items ?? [])];
    const nextItem: CalendarScheduleItem = {
      ...raw,
      startTime,
      endTime,
      startAt: raw.startAt || buildIsoAtDateTime(raw.date, startTime),
      endAt: raw.endAt || buildIsoAtDateTime(raw.date, endTime),
      updatedAt: nowIso,
    };
    bucket.push(nextItem);
    keptByWeek.set(weekStart, bucket);
    touchedWeeks.add(weekStart);
    addedCount += 1;
  }

  let keptCount = 0;
  for (const weekStart of touchedWeeks) {
    const items = deduplicateAndMergeScheduleItems(keptByWeek.get(weekStart) ?? [], {
      minEventMinutes: options?.minEventMinutes,
    });
    keptCount += items.length;
    replaceCalendarWeekItems("character", characterId, weekStart, items);
  }

  if (touchedWeeks.size > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("calendar-updated", { detail: { characterId, source: "world_timeline" } }));
  }

  return { keptCount, addedCount };
}
