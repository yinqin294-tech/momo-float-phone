import type { CalendarScheduleItem } from "./calendar-types";
import {
  isCalendarLinkedToApps,
  loadCalendarWeekPlan,
  loadOwnerCalendarPlans,
  removeEmptyCalendarWeekPlan,
  replaceCalendarWeekItems,
  upsertCalendarScheduleItem,
} from "./calendar-storage";
import {
  formatIsoDate,
  getWeekStartIso,
  isCalendarTimeRangeAllowed,
  normalizeTime,
  parseIsoDate,
  sortScheduleItems,
} from "./calendar-utils";
import { loadMemoryConfig, loadMemoryEntries, saveMemoryEntry } from "./memory-storage";
import { generateEmbedding, resolveEmbeddingModel } from "./memory-embedding";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import type { MemoryEntry } from "./memory-types";

export type ScheduleMemoryStage = "permanent" | "vivid" | "fuzzy" | "fading" | "forgotten";

export type ParsedCalendarReminder = {
  date: string;       // YYYY-MM-DD
  startTime: string;  // HH:MM
  endTime: string;    // HH:MM
  title: string;
  location: string;
};

export const CALENDAR_REMINDER_RECORDED_EVENT = "calendar-reminder-recorded";

const DAY_MS = 86_400_000;

/**
 * 判断一条日历项是否属于“永久留存”（不受 7 天日常遗忘曲线清理）：
 * - 用户手动添加的日程
 * - 聊天/群聊/剧情约定备忘（kind="reminder"）
 * - 重大事项或里程碑（importanceTier="major"|"milestone"）
 * - 已沉淀进长期/核心记忆的记录
 */
export function isPermanentCalendarItem(item: CalendarScheduleItem): boolean {
  if (item.source === "manual") return true;
  if (item.kind === "reminder") return true;
  if (item.importanceTier === "major" || item.importanceTier === "milestone") return true;
  if (item.memoryPromoted) return true;
  return false;
}

/**
 * 计算单条日程在艾宾浩斯记忆曲线中的阶段：
 * - permanent：永久留存（手动日程 / 约定备忘 / 重大事项 / 里程碑）
 * - vivid：0 ~ 1 天（清晰记忆）
 * - fuzzy：1 ~ 3 天（模糊记忆）
 * - fading：3 ~ 7 天（淡忘残影）
 * - forgotten：≥ 7 天（完全遗忘，可自动清理释放存储）
 */
export function getScheduleMemoryStage(
  item: CalendarScheduleItem,
  now = new Date(),
): ScheduleMemoryStage {
  if (isPermanentCalendarItem(item)) return "permanent";
  const todayIso = formatIsoDate(now);
  if (item.date >= todayIso) return "vivid";
  const todayMs = parseIsoDate(todayIso).getTime();
  const itemMs = parseIsoDate(item.date).getTime();
  if (!Number.isFinite(itemMs)) return "vivid";
  const ageDays = Math.floor((todayMs - itemMs) / DAY_MS);
  if (ageDays <= 1) return "vivid";
  if (ageDays <= 3) return "fuzzy";
  if (ageDays < 7) return "fading";
  return "forgotten";
}

export function formatMemoryStageLabel(stage: ScheduleMemoryStage): string {
  switch (stage) {
    case "permanent": return "永久留存";
    case "vivid": return "清晰记忆（0-1天）";
    case "fuzzy": return "模糊记忆（1-3天）";
    case "fading": return "渐忘残影（3-7天）";
    case "forgotten": return "已满7天待清理";
  }
}

/**
 * 清理指定角色 7 天及以前的普通日常小事（保留手动日程、约定备忘、重大事项与里程碑），
 * 并删除变空的周计划对象以释放本地存储。
 */
export function pruneForgottenRoutineSchedules(
  characterId: string,
  now = new Date(),
): { removedCount: number; cleanedWeeks: number } {
  const plans = loadOwnerCalendarPlans("character", characterId);
  if (plans.length === 0) return { removedCount: 0, cleanedWeeks: 0 };

  let removedCount = 0;
  let cleanedWeeks = 0;

  for (const plan of plans) {
    const kept: CalendarScheduleItem[] = [];
    let changed = false;
    for (const item of plan.items) {
      const stage = getScheduleMemoryStage(item, now);
      if (stage === "forgotten") {
        removedCount += 1;
        changed = true;
      } else {
        kept.push(item);
      }
    }
    if (!changed) continue;
    replaceCalendarWeekItems("character", characterId, plan.weekStart, kept);
    if (kept.length === 0) {
      removeEmptyCalendarWeekPlan("character", characterId, plan.weekStart);
      cleanedWeeks += 1;
    }
  }

  if (removedCount > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("calendar-updated", { detail: { characterId, pruned: removedCount } }));
  }

  return { removedCount, cleanedWeeks };
}

/**
 * 将完成后的重大事项、完结突发事件或里程碑，按重要程度自动注入项目原生「长期记忆」或「核心记忆」。
 * - importance >= 0.85 → 核心记忆 (core)
 * - importance >= 0.65 → 长期记忆 (long_term)
 */
export async function promoteLifeEventToNativeMemory(params: {
  characterId: string;
  title: string;
  summary: string;
  date: string;
  importance: number;
  forceType?: "long_term" | "core";
  sourceKey?: string;
  category?: string;
}): Promise<{ promoted: "long_term" | "core" | null; duplicated?: boolean }> {
  const { characterId, title, summary, date, importance, forceType, sourceKey, category } = params;
  const cleanTitle = title.trim();
  const cleanSummary = summary.trim();
  if (!characterId || !cleanTitle || !cleanSummary) return { promoted: null };

  const targetType: "long_term" | "core" | null = forceType
    ?? (importance >= 0.85 ? "core" : importance >= 0.65 ? "long_term" : null);
  if (!targetType) return { promoted: null };

  const dedupeKey = sourceKey || `life:${date}:${cleanTitle}`;
  try {
    const existing = await loadMemoryEntries(characterId);
    const alreadyExists = existing.some(entry =>
      entry.metadata?.lifeSourceKey === dedupeKey
      || (entry.sourceApp === "calendar" && entry.metadata?.eventDate === date && entry.metadata?.lifeTitle === cleanTitle),
    );
    if (alreadyExists) {
      return { promoted: targetType, duplicated: true };
    }

    const content = `【${date} · ${cleanTitle}】${cleanSummary}`;
    let embedding: number[] | undefined;
    try {
      const memConfig = loadMemoryConfig();
      if (memConfig.vectorRecallEnabled && targetType === "long_term") {
        const embeddingApi = resolveAuxiliaryApiConfig("embeddingApiConfigId");
        if (embeddingApi && resolveEmbeddingModel(embeddingApi)) {
          const vec = await generateEmbedding(content, embeddingApi);
          if (vec && vec.length > 0) embedding = vec;
        }
      }
    } catch {
      // 向量计算失败不阻断记忆落库
    }

    const nowIso = new Date().toISOString();
    const entry: MemoryEntry = {
      id: `mem_life_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      characterId,
      sourceApp: "calendar",
      type: targetType,
      content,
      embedding,
      importance: Math.max(0.5, Math.min(1, Number(importance.toFixed(2)))),
      createdAt: nowIso,
      updatedAt: nowIso,
      metadata: {
        lifeSourceKey: dedupeKey,
        lifeTitle: cleanTitle,
        eventDate: date,
        category: category || "life_event",
        active: targetType === "core" ? true : undefined,
      },
    };
    await saveMemoryEntry(entry);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("memory-updated", { detail: { characterId, type: targetType } }));
    }
    return { promoted: targetType };
  } catch (err) {
    console.warn("[LifeMemoryBridge] Failed to promote memory:", err);
    return { promoted: null };
  }
}

/**
 * 读取角色今天及未来 N 天内的真实约定备忘录（kind="reminder"），
 * 用于在当天及前一天提醒角色不要忘记与用户的约定。
 */
export function loadUpcomingReminders(
  characterId: string,
  now = new Date(),
  withinDays = 7,
): CalendarScheduleItem[] {
  const todayIso = formatIsoDate(now);
  const endDate = parseIsoDate(todayIso);
  endDate.setDate(endDate.getDate() + Math.max(0, withinDays));
  const maxIso = formatIsoDate(endDate);

  const plans = loadOwnerCalendarPlans("character", characterId);
  const reminders: CalendarScheduleItem[] = [];
  for (const plan of plans) {
    for (const item of plan.items) {
      if (item.kind !== "reminder") continue;
      if (item.date < todayIso || item.date > maxIso) continue;
      reminders.push(item);
    }
  }
  return sortScheduleItems(reminders);
}

// ── 跨渠道（私聊 / 群聊 / 剧情）约定备忘录控制标记解析与落库 ──

export function buildCalendarReminderPromptRule(now = new Date()): string {
  const todayIso = formatIsoDate(now);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowIso = formatIsoDate(tomorrow);
  return [
    "日历约定备忘规则（像手机备忘录一样防遗忘；控制标记不会展示给用户，仅在双方真的明确约定了某一天要做什么时才输出，不要滥用）：",
    `- 当你与用户在对话/剧情中明确约定了某一天（如今天 ${todayIso}、明天 ${tomorrowIso} 或某个具体日期）要一起做什么、或角色答应在某天办某件事时，在回复末尾另起一行输出：[日历备忘:YYYY-MM-DD|开始-结束或全天|简短事项|地点]`,
    `- 示例：[日历备忘:${tomorrowIso}|19:00-21:00|一起去看电影|万达影城] 或 [日历备忘:${tomorrowIso}|全天|陪你去体检|市一医院]`,
  ].join("\n");
}

function resolveDateToken(rawDate: string, now = new Date()): string | null {
  const clean = rawDate.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  // 兼容 YYYY/MM/DD 或 YYYY.MM.DD 或 MM-DD / M月D日
  const slashMatch = clean.match(/^(\d{4})[/.年-](\d{1,2})[/.月-](\d{1,2})日?$/);
  if (slashMatch) {
    return `${slashMatch[1]}-${slashMatch[2].padStart(2, "0")}-${slashMatch[3].padStart(2, "0")}`;
  }
  const mdMatch = clean.match(/^(\d{1,2})[月/-](\d{1,2})日?$/);
  if (mdMatch) {
    const year = now.getFullYear();
    const candidate = `${year}-${mdMatch[1].padStart(2, "0")}-${mdMatch[2].padStart(2, "0")}`;
    // 如果该月日已过去超过 60 天，自动推到明年
    const diffDays = (parseIsoDate(candidate).getTime() - parseIsoDate(formatIsoDate(now)).getTime()) / DAY_MS;
    if (diffDays < -60) {
      return `${year + 1}-${mdMatch[1].padStart(2, "0")}-${mdMatch[2].padStart(2, "0")}`;
    }
    return candidate;
  }
  const base = parseIsoDate(formatIsoDate(now));
  if (clean === "今天" || clean === "今日") return formatIsoDate(base);
  if (clean === "明天" || clean === "明日") {
    base.setDate(base.getDate() + 1);
    return formatIsoDate(base);
  }
  if (clean === "后天") {
    base.setDate(base.getDate() + 2);
    return formatIsoDate(base);
  }
  if (clean === "大后天") {
    base.setDate(base.getDate() + 3);
    return formatIsoDate(base);
  }
  return null;
}

function parseTimeRangeToken(rawTime: string): { startTime: string; endTime: string } {
  const clean = (rawTime || "").trim();
  if (!clean || clean === "全天" || clean === "未定") {
    return { startTime: "09:00", endTime: "10:00" };
  }
  const rangeMatch = clean.match(/(\d{1,2}[:：]\d{2})\s*[-~—至到]\s*(\d{1,2}[:：]\d{2})/);
  if (rangeMatch) {
    const s = normalizeTime(rangeMatch[1].replace("：", ":"));
    const e = normalizeTime(rangeMatch[2].replace("：", ":"));
    if (s && e && isCalendarTimeRangeAllowed(s, e)) return { startTime: s, endTime: e };
  }
  const singleMatch = clean.match(/(\d{1,2}[:：]\d{2})/);
  if (singleMatch) {
    const s = normalizeTime(singleMatch[1].replace("：", ":"));
    if (s) {
      const [h, m] = s.split(":").map(Number);
      const endH = Math.min(23, h + 1);
      const endM = endH === h ? Math.min(59, m + 30) : m;
      const e = `${String(endH).padStart(2, "0")}:${String(endM).padStart(2, "0")}`;
      if (isCalendarTimeRangeAllowed(s, e)) return { startTime: s, endTime: e };
    }
  }
  if (clean.includes("早") || clean.includes("上午")) return { startTime: "09:30", endTime: "11:00" };
  if (clean.includes("中午") || clean.includes("午饭")) return { startTime: "12:00", endTime: "13:30" };
  if (clean.includes("下午")) return { startTime: "14:30", endTime: "16:30" };
  if (clean.includes("傍晚") || clean.includes("晚饭")) return { startTime: "18:00", endTime: "20:00" };
  if (clean.includes("晚") || clean.includes("夜")) return { startTime: "19:30", endTime: "21:30" };
  return { startTime: "10:00", endTime: "11:30" };
}

const CALENDAR_REMINDER_RE = /[\[【]\s*(?:日历备忘|日程备忘|约定备忘)\s*[：:]\s*([^\]】\n]{3,160})\s*[\]】]/g;

export function parseCalendarReminderControls(rawText: string, now = new Date()): ParsedCalendarReminder[] {
  const results: ParsedCalendarReminder[] = [];
  if (!rawText) return results;
  for (const match of rawText.matchAll(CALENDAR_REMINDER_RE)) {
    const body = match[1]?.trim();
    if (!body) continue;
    const segments = body.split(/[|｜]/).map(s => s.trim());
    if (segments.length < 2) continue;
    const date = resolveDateToken(segments[0], now);
    if (!date) continue;

    // 兼容 3 段 [日期|事项|地点] 与 4 段 [日期|时间|事项|地点]
    let startTime = "10:00";
    let endTime = "11:30";
    let title = "";
    let location = "";
    if (segments.length >= 3 && (/^\d{1,2}[:：]|全天|未定|上午|下午|中午|傍晚|晚上|早上/.test(segments[1]))) {
      const parsedTime = parseTimeRangeToken(segments[1]);
      startTime = parsedTime.startTime;
      endTime = parsedTime.endTime;
      title = segments[2] || "";
      location = segments[3] || "";
    } else {
      title = segments[1] || "";
      location = segments[2] || "";
    }
    title = title.trim().slice(0, 40);
    if (!title) continue;
    results.push({
      date,
      startTime,
      endTime,
      title,
      location: location.trim().slice(0, 30),
    });
  }
  return results;
}

export function stripCalendarReminderControls(rawText: string): string {
  if (!rawText) return rawText;
  return rawText.replace(CALENDAR_REMINDER_RE, "").replace(/\n{3,}/g, "\n\n");
}

/**
 * 将私聊/群聊/剧情中达成的约定立刻写入相关角色日历 + 用户日历（去重，标记为 📌 约定备忘，永不被 7 天清理）。
 */
export function recordCalendarRemindersFromInteraction(params: {
  characterIds: string[];
  reminders: ParsedCalendarReminder[];
  source: "chat" | "group_chat" | "story";
  alsoWriteUserCalendar?: boolean;
  sourceLabel?: string;
}): number {
  if (!isCalendarLinkedToApps()) return 0;
  const { characterIds, reminders, source, alsoWriteUserCalendar = true, sourceLabel } = params;
  const uniqueCharIds = Array.from(new Set(characterIds.filter(Boolean)));
  if (reminders.length === 0 || uniqueCharIds.length === 0) return 0;

  let written = 0;
  const sourceName = sourceLabel || (source === "group_chat" ? "群聊约定" : source === "story" ? "剧情约定" : "私聊约定");

  const writeForOwner = (ownerType: "character" | "user", ownerId: string, r: ParsedCalendarReminder): boolean => {
    const weekStart = getWeekStartIso(parseIsoDate(r.date));
    const existing = loadCalendarWeekPlan(ownerType, ownerId, weekStart);
    const duplicate = (existing?.items ?? []).some(
      item => item.date === r.date && item.title === r.title,
    );
    if (duplicate) return false;

    upsertCalendarScheduleItem(ownerType, ownerId, weekStart, {
      date: r.date,
      startTime: r.startTime,
      endTime: r.endTime,
      location: r.location,
      title: r.title,
      emoji: "📌",
      colorKey: "rose",
      source: "manual",
      kind: "reminder",
      importanceTier: "major",
      reminderSource: source,
      detail: `${sourceName}：提前记在日历备忘里，到那天不要忘记。`,
    });
    return true;
  };

  for (const r of reminders) {
    let anyForThis = false;
    for (const cid of uniqueCharIds) {
      if (writeForOwner("character", cid, r)) anyForThis = true;
    }
    if (alsoWriteUserCalendar) {
      writeForOwner("user", "self", r);
    }
    if (anyForThis) written += 1;
  }

  if (written > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("calendar-updated", { detail: { source, reminders } }));
    window.dispatchEvent(new CustomEvent(CALENDAR_REMINDER_RECORDED_EVENT, {
      detail: { source, reminders, characterIds: uniqueCharIds },
    }));
  }

  return written;
}
