import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import type { WorldEvent, WorldEventImpact } from "./world-schedule-types";
import {
  dedupeEntityIds,
  extractOwnerUserEntityIds,
  extractRawCharId,
  extractRawUserId,
  makeCharEntityId,
  makeNpcEntityId,
  makeUserEntityId,
  parseEntityId,
} from "./entity-id";
import {
  evaluateWorldEventVisibility,
  type DataObserver,
  type VisibilityDecision,
} from "./data-access";

const WORLD_EVENTS_STORAGE_KEY = "ai_phone_world_events_v1";
registerKvMigration(WORLD_EVENTS_STORAGE_KEY);

export const WORLD_EVENTS_UPDATED_EVENT = "world-events-updated";

/** 存储上限：只保留最近 100 条并去重，控制存储体积 */
export const WORLD_EVENT_MAX_COUNT = 100;
const DEFAULT_DEDUPE_WINDOW_MS = 10 * 60_000;

export type WorldEventListener = (event: WorldEvent) => void;

const listeners = new Set<WorldEventListener>();

function clampImpact(impact?: WorldEventImpact): WorldEventImpact | undefined {
  if (!impact) return undefined;
  const raw = Math.round(Number(impact.intensity));
  const clamped: 1 | 2 | 3 = raw >= 3 ? 3 : raw <= 1 ? 1 : 2;
  const direction = impact.direction === "up" || impact.direction === "down" ? impact.direction : "neutral";
  const industry = typeof impact.industry === "string" && impact.industry.trim()
    ? impact.industry.trim().slice(0, 24)
    : undefined;
  const company = typeof impact.company === "string" && impact.company.trim()
    ? impact.company.trim().slice(0, 32)
    : undefined;
  return {
    ...(industry ? { industry } : {}),
    ...(company ? { company } : {}),
    direction,
    intensity: clamped,
  };
}

function readStoredEvents(): WorldEvent[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(WORLD_EVENTS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is WorldEvent => Boolean(
      item && typeof item === "object" && typeof (item as WorldEvent).id === "string" && typeof (item as WorldEvent).type === "string",
    ));
  } catch {
    return [];
  }
}

function writeStoredEvents(events: WorldEvent[]): void {
  if (typeof window === "undefined") return;
  const trimmed = events.slice(-WORLD_EVENT_MAX_COUNT);
  kvSet(WORLD_EVENTS_STORAGE_KEY, JSON.stringify(trimmed));
  window.dispatchEvent(new CustomEvent(WORLD_EVENTS_UPDATED_EVENT, { detail: { count: trimmed.length } }));
}

export function loadRecentWorldEvents(limit = 20): WorldEvent[] {
  const all = readStoredEvents();
  if (limit <= 0) return [];
  return all.slice(-Math.min(limit, WORLD_EVENT_MAX_COUNT));
}

/** 带观察者参数的世界事件读取入口：按参与方与隐私档位过滤。 */
export function loadVisibleWorldEvents(
  observer: DataObserver,
  limit = 20,
): Array<{ event: WorldEvent; decision: VisibilityDecision }> {
  if (limit <= 0) return [];
  const all = readStoredEvents();
  const visible: Array<{ event: WorldEvent; decision: VisibilityDecision }> = [];
  for (let i = all.length - 1; i >= 0 && visible.length < Math.min(limit, WORLD_EVENT_MAX_COUNT); i -= 1) {
    const event = all[i];
    const decision = evaluateWorldEventVisibility(event, observer);
    if (decision.visible) {
      visible.push({ event, decision });
    }
  }
  return visible.reverse();
}

export function clearWorldEvents(): void {
  writeStoredEvents([]);
}

/** 清理早于 cutoffMs 的历史世界事件（cutoffMs = Infinity 表示清空），返回清理条数与估算字节。 */
export function pruneWorldEventsBefore(cutoffMs: number): { cleared: number; remaining: number } {
  const all = readStoredEvents();
  if (all.length === 0) return { cleared: 0, remaining: 0 };
  if (!Number.isFinite(cutoffMs)) {
    writeStoredEvents([]);
    return { cleared: all.length, remaining: 0 };
  }
  const kept = all.filter((event) => {
    const ts = Date.parse(event.timestamp || "");
    return Number.isFinite(ts) && ts >= cutoffMs;
  });
  const cleared = all.length - kept.length;
  if (cleared > 0) writeStoredEvents(kept);
  return { cleared, remaining: kept.length };
}

/**
 * 订阅世界事件总线（各模块如金融/剧情/购物可独立订阅，不互相直接调用）。
 * 返回取消订阅函数。
 */
export function subscribeWorldEvents(listener: WorldEventListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 带观察者过滤的世界事件订阅：订阅者只收到对观察者可见的事件及对应隐私判定。 */
export function subscribeVisibleWorldEvents(
  observer: DataObserver,
  listener: (event: WorldEvent, decision: VisibilityDecision) => void,
): () => void {
  return subscribeWorldEvents((event) => {
    const decision = evaluateWorldEventVisibility(event, observer);
    if (decision.visible) {
      listener(event, decision);
    }
  });
}

/**
 * 发布一条世界事件：自动校验、限幅、按 dedupeKey 或近 10 分钟同主体同摘要去重，
 * 截断至最近 100 条并异步通知订阅者（单个订阅者异常不影响总线与调用方）。
 */
export function publishWorldEvent(
  input: Omit<WorldEvent, "id" | "timestamp"> & {
    id?: string;
    timestamp?: string;
    dedupeWindowMs?: number;
  },
): WorldEvent | null {
  const cleanType = String(input.type || "").trim().slice(0, 40);
  const cleanSummary = String(input.summary || "").trim().slice(0, 120);
  if (!cleanType || !cleanSummary) return null;

  const timestamp = input.timestamp || new Date().toISOString();
  const tsMs = Date.parse(timestamp) || Date.now();
  const dedupeWindowMs = Math.max(0, input.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS);
  const dedupeKey = (input.dedupeKey || `${input.actorId || input.actorType}:${cleanType}:${cleanSummary}`).slice(0, 120);

  const existing = readStoredEvents();
  const duplicated = existing.some((item) => {
    const itemMs = Date.parse(item.timestamp) || 0;
    if (dedupeWindowMs > 0 && Math.abs(tsMs - itemMs) > dedupeWindowMs) return false;
    if (item.dedupeKey && item.dedupeKey === dedupeKey) return true;
    return item.actorId === input.actorId && item.type === cleanType && item.summary === cleanSummary;
  });
  if (duplicated) return null;

  const rawParticipants: string[] = [...(input.participantIds ?? [])];
  if (input.actorId) {
    if (input.actorType === "user") {
      const uid = extractRawUserId(input.actorId);
      if (uid) rawParticipants.push(makeUserEntityId(uid));
    } else if (input.actorType === "character") {
      const cid = extractRawCharId(input.actorId);
      if (cid) rawParticipants.push(makeCharEntityId(cid));
    } else if (input.actorType === "npc") {
      const parsed = parseEntityId(input.actorId);
      rawParticipants.push(parsed.kind === "unknown" ? makeNpcEntityId(input.actorId) : parsed.canonicalId);
    }
  }
  const participantIds = dedupeEntityIds(rawParticipants);
  const ownerUserIds = dedupeEntityIds([
    ...(input.ownerUserIds ?? []),
    ...extractOwnerUserEntityIds(participantIds),
  ]);
  const visibility = input.visibility
    ?? (participantIds.length === 0 && (input.actorType === "global" || input.actorType === "company")
      ? "public"
      : "participants");

  const event: WorldEvent = {
    id: input.id || `wevt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp,
    actorId: input.actorId,
    actorName: input.actorName?.trim().slice(0, 32) || undefined,
    actorType: input.actorType,
    locationNodeId: input.locationNodeId,
    locationName: input.locationName?.trim().slice(0, 40) || undefined,
    type: cleanType,
    summary: cleanSummary,
    impact: clampImpact(input.impact),
    source: input.source,
    dedupeKey,
    ...(participantIds.length ? { participantIds } : {}),
    ...(ownerUserIds.length ? { ownerUserIds } : {}),
    visibility,
  };

  writeStoredEvents([...existing, event]);

  for (const listener of Array.from(listeners)) {
    try {
      listener(event);
    } catch (err) {
      console.warn("[WorldEventBus] subscriber error:", err);
    }
  }

  return event;
}
