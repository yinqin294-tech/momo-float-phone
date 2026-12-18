import type { CalendarAvailability, CalendarScheduleItem } from "./calendar-types";
import { loadOwnerCalendarPlans } from "./calendar-storage";
import { formatIsoDate, parseIsoDate, sortScheduleItems, timeToMinutes } from "./calendar-utils";
import type { DerivedScheduleLocation, WorldActivityState } from "./world-schedule-types";

/** 将单条日程块的开始/结束转为本地时间戳（毫秒）；23:59 视为覆盖至次日 00:00，消除跨午夜 1 分钟盲区 */
export function resolveBlockTimeRangeMs(item: CalendarScheduleItem): { startMs: number; endMs: number } | null {
  const base = parseIsoDate(item.date);
  const nextDayStartMs = !Number.isNaN(base.getTime())
    ? new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 0, 0, 0, 0).getTime()
    : NaN;

  if (item.startAt && item.endAt) {
    const s = Date.parse(item.startAt);
    let e = Date.parse(item.endAt);
    if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
      // 若结束时间为 23:59 且 endAt 停在 23:59:00，补齐至次日 00:00:00 避免 23:59-00:00 失覆盖
      if (item.endTime === "23:59" && Number.isFinite(nextDayStartMs) && e < nextDayStartMs && nextDayStartMs - e <= 60_000) {
        e = nextDayStartMs;
      }
      return { startMs: s, endMs: e };
    }
  }
  const sMin = timeToMinutes(item.startTime);
  const eMin = timeToMinutes(item.endTime);
  if (Number.isNaN(sMin) || Number.isNaN(eMin) || eMin <= sMin) return null;
  if (Number.isNaN(base.getTime())) return null;
  const startMs = new Date(base.getFullYear(), base.getMonth(), base.getDate(), Math.floor(sMin / 60), sMin % 60, 0, 0).getTime();
  const endMs = item.endTime === "23:59"
    ? nextDayStartMs
    : new Date(base.getFullYear(), base.getMonth(), base.getDate(), Math.floor(eMin / 60), eMin % 60, 0, 0).getTime();
  return endMs > startMs ? { startMs, endMs } : null;
}

/** 根据活动文本和可用性兜底推断核心状态枚举（兼容旧数据未写 activityState 的情况） */
export function inferActivityState(item: Pick<CalendarScheduleItem, "activityState" | "title" | "location" | "availability">): WorldActivityState {
  if (item.activityState) return item.activityState;
  const text = `${item.title || ""} ${item.location || ""}`;
  if (/前往|赶往|出发去|路上|通勤|坐车|打车|地铁|步行去|回程|返程|移动/.test(text)) return "moving";
  if (/睡|入睡|午睡|小憩|补觉|休息中|熬夜睡/.test(text)) return "sleeping";
  if (/上班|办公|开会|会议|工位|加班|上课|自习|值班|写代码|写方案|项目|排练|拍摄/.test(text)) return "working";
  if (/家|卧室|客厅|宿舍|公寓|住处|居家|在家/.test(text)) return "home";
  if (item.location?.trim()) return "out";
  return "other";
}

/** 读取指定角色在日期范围内的全部唯一时间线日程块（默认排除仅作备忘录的 reminder） */
export function loadCharacterTimelineBlocks(
  characterId: string,
  options?: {
    fromDate?: string;
    toDate?: string;
    includeReminders?: boolean;
  },
): CalendarScheduleItem[] {
  const plans = loadOwnerCalendarPlans("character", characterId);
  if (plans.length === 0) return [];
  const includeReminders = options?.includeReminders === true;
  const items: CalendarScheduleItem[] = [];
  for (const plan of plans) {
    for (const item of plan.items) {
      if (!includeReminders && item.kind === "reminder") continue;
      if (options?.fromDate && item.date < options.fromDate) continue;
      if (options?.toDate && item.date > options.toDate) continue;
      items.push(item);
    }
  }
  return sortScheduleItems(items);
}

/** 查询角色在指定时刻 `now` 正在进行的唯一时间线日程块 */
export function getActiveScheduleBlockAt(
  characterId: string,
  now = new Date(),
): CalendarScheduleItem | null {
  const nowMs = now.getTime();
  const todayIso = formatIsoDate(now);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);

  const candidates = loadCharacterTimelineBlocks(characterId, {
    fromDate: formatIsoDate(yesterday),
    toDate: formatIsoDate(tomorrow),
    includeReminders: false,
  });

  // 优先精确命中 [startMs, endMs)；若多条重叠，取最晚更新/最晚开始的块
  const matched: Array<{ item: CalendarScheduleItem; startMs: number; endMs: number }> = [];
  for (const item of candidates) {
    const range = resolveBlockTimeRangeMs(item);
    if (!range) continue;
    if (range.startMs <= nowMs && nowMs < range.endMs) {
      matched.push({ item, ...range });
    }
  }
  if (matched.length === 0) return null;
  matched.sort((a, b) => {
    const aManualOrChat = a.item.blockSource === "chat_change" || a.item.blockSource === "story" || a.item.source === "manual" ? 1 : 0;
    const bManualOrChat = b.item.blockSource === "chat_change" || b.item.blockSource === "story" || b.item.source === "manual" ? 1 : 0;
    if (aManualOrChat !== bManualOrChat) return bManualOrChat - aManualOrChat;
    if (a.startMs !== b.startMs) return b.startMs - a.startMs;
    return (b.item.updatedAt || "").localeCompare(a.item.updatedAt || "");
  });
  void todayIso;
  return matched[0].item;
}

/** 读取角色在 `now` 之前（含此刻）最近一块已结束或正在进行的日程块 */
export function getLatestScheduleBlockUpTo(
  characterId: string,
  now = new Date(),
): CalendarScheduleItem | null {
  const active = getActiveScheduleBlockAt(characterId, now);
  if (active) return active;

  const nowMs = now.getTime();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const candidates = loadCharacterTimelineBlocks(characterId, {
    fromDate: formatIsoDate(yesterday),
    toDate: formatIsoDate(now),
    includeReminders: false,
  });

  let latest: { item: CalendarScheduleItem; endMs: number } | null = null;
  for (const item of candidates) {
    const range = resolveBlockTimeRangeMs(item);
    if (!range || range.startMs > nowMs) continue;
    if (!latest || range.endMs >= latest.endMs) {
      latest = { item, endMs: range.endMs };
    }
  }
  return latest?.item ?? null;
}

/** 查询角色当前连续时间线向未来覆盖到的最晚结束时刻、当前进行中事件与最后一个块 */
export function getTimelineHorizon(
  characterId: string,
  now = new Date(),
): {
  horizonEnd: Date | null;
  lastBlock: CalendarScheduleItem | null;
  remainingMinutes: number;
  currentBlock: CalendarScheduleItem | null;
  currentBlockEnd: Date | null;
  currentRemainingMinutes: number;
  hasPrefetchedNext: boolean;
} {
  const nowMs = now.getTime();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const blocks = loadCharacterTimelineBlocks(characterId, {
    fromDate: formatIsoDate(yesterday),
    toDate: formatIsoDate(tomorrow),
    includeReminders: false,
  });

  const relevant: Array<{ item: CalendarScheduleItem; startMs: number; endMs: number }> = [];
  for (const item of blocks) {
    const range = resolveBlockTimeRangeMs(item);
    if (!range) continue;
    if (range.endMs > nowMs) {
      relevant.push({ item, ...range });
    }
  }
  if (relevant.length === 0) {
    return {
      horizonEnd: null,
      lastBlock: null,
      remainingMinutes: 0,
      currentBlock: null,
      currentBlockEnd: null,
      currentRemainingMinutes: 0,
      hasPrefetchedNext: false,
    };
  }
  relevant.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  // 只要第一块覆盖 now（或距 now 间隙 <= 2 分钟），沿连续块向前推进算出连续覆盖末端
  if (relevant[0].startMs > nowMs + 2 * 60_000) {
    return {
      horizonEnd: null,
      lastBlock: null,
      remainingMinutes: 0,
      currentBlock: null,
      currentBlockEnd: null,
      currentRemainingMinutes: 0,
      hasPrefetchedNext: false,
    };
  }

  const activeEntry = relevant.find(r => r.startMs <= nowMs && nowMs < r.endMs) ?? null;

  let cursorEndMs = relevant[0].endMs;
  let lastBlock = relevant[0].item;
  for (let i = 1; i < relevant.length; i += 1) {
    const cur = relevant[i];
    if (cur.startMs <= cursorEndMs + 2 * 60_000) {
      if (cur.endMs > cursorEndMs) {
        cursorEndMs = cur.endMs;
        lastBlock = cur.item;
      }
    } else {
      break;
    }
  }

  const currentBlock = activeEntry?.item ?? null;
  const currentBlockEndMs = activeEntry?.endMs ?? null;
  const currentRemainingMinutes = currentBlockEndMs ? Math.max(0, (currentBlockEndMs - nowMs) / 60_000) : 0;
  // 若当前事件结束后已有紧邻的后续事件（延伸超过当前事件 2 分钟以上），视为已预取下一个事件
  const hasPrefetchedNext = Boolean(currentBlockEndMs && cursorEndMs > currentBlockEndMs + 2 * 60_000);

  return {
    horizonEnd: new Date(cursorEndMs),
    lastBlock,
    remainingMinutes: Math.max(0, (cursorEndMs - nowMs) / 60_000),
    currentBlock,
    currentBlockEnd: currentBlockEndMs ? new Date(currentBlockEndMs) : null,
    currentRemainingMinutes,
    hasPrefetchedNext,
  };
}

/**
 * 唯一真相派生函数：由「日程 + 当前时间」实时算出角色位置与状态（位置永不单独存储）。
 * - 处于停留块：返回 nodeId / nodeName；
 * - 处于移动块：返回 fromNodeId / toNodeId 与线性进度 progress (0~1)。
 */
export function deriveCharacterLocationFromSchedule(
  characterId: string,
  now = new Date(),
): DerivedScheduleLocation {
  const active = getActiveScheduleBlockAt(characterId, now);
  const at = now.toISOString();
  if (!active) {
    return {
      characterId,
      status: "unknown",
      at,
    };
  }

  const activityState = inferActivityState(active);
  const availability: CalendarAvailability = active.availability
    ?? (activityState === "sleeping" ? "unreachable" : activityState === "working" ? "busy" : "available");

  // 若主事件包含 subSteps（事件集），按当前时间自动落到对应子步骤，实现同一件事不重复调 AI 也能推进地图位置
  if (Array.isArray(active.subSteps) && active.subSteps.length > 0) {
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const matchedStep = active.subSteps.find(step => {
      const s = timeToMinutes(step.startTime);
      const e = timeToMinutes(step.endTime);
      return !Number.isNaN(s) && !Number.isNaN(e) && s <= nowMin && nowMin < e;
    });
    if (matchedStep) {
      const stepState = matchedStep.activityState ?? inferActivityState({
        title: matchedStep.title,
        location: matchedStep.location || active.location,
        availability: active.availability,
      });
      if (stepState === "moving") {
        const s = timeToMinutes(matchedStep.startTime);
        const e = timeToMinutes(matchedStep.endTime);
        const progress = e > s ? Math.max(0, Math.min(1, (nowMin - s) / (e - s))) : 0.5;
        return {
          characterId,
          status: "moving",
          nodeId: matchedStep.toNodeId || matchedStep.locationNodeId || active.locationNodeId,
          nodeName: matchedStep.toLocationName || matchedStep.location || active.location || undefined,
          fromNodeId: matchedStep.fromNodeId || active.fromNodeId,
          fromNodeName: matchedStep.fromLocationName || active.fromLocationName,
          toNodeId: matchedStep.toNodeId || matchedStep.locationNodeId || active.locationNodeId,
          toNodeName: matchedStep.toLocationName || matchedStep.location || active.location || undefined,
          progress: Number(progress.toFixed(3)),
          activity: `${active.title} · ${matchedStep.title}`,
          activityState: "moving",
          availability,
          block: active,
          at,
        };
      }
      return {
        characterId,
        status: "staying",
        nodeId: matchedStep.locationNodeId || active.locationNodeId,
        nodeName: matchedStep.location || active.location || undefined,
        activity: `${active.title} · ${matchedStep.title}`,
        activityState: stepState,
        availability,
        block: active,
        at,
      };
    }
  }

  if (activityState === "moving") {
    const range = resolveBlockTimeRangeMs(active);
    const progress = range && range.endMs > range.startMs
      ? Math.max(0, Math.min(1, (now.getTime() - range.startMs) / (range.endMs - range.startMs)))
      : 0.5;
    return {
      characterId,
      status: "moving",
      nodeId: active.toNodeId || active.locationNodeId,
      nodeName: active.toLocationName || active.location || undefined,
      fromNodeId: active.fromNodeId,
      fromNodeName: active.fromLocationName,
      toNodeId: active.toNodeId || active.locationNodeId,
      toNodeName: active.toLocationName || active.location || undefined,
      progress: Number(progress.toFixed(3)),
      activity: active.title,
      activityState,
      availability,
      block: active,
      at,
    };
  }

  return {
    characterId,
    status: "staying",
    nodeId: active.locationNodeId,
    nodeName: active.location || undefined,
    activity: active.title,
    activityState,
    availability,
    block: active,
    at,
  };
}
