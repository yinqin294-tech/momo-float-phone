import { kvGet, kvSet, kvSetAsync, registerDynamicPrefix } from "./kv-db";
import { getNativeTimelineEntryKey } from "./native-timeline-key";
import type { NativeTimelineEntry } from "./short-term-assembler";
import type { ChatMessage } from "./chat-storage";
import { isNativeMemorySourceDeleted } from "./memory-source-deletions";

const HIDDEN = "ai_phone_hidden_short_term_memory:";
const MANUAL = "ai_phone_manual_short_term_memory:";
const MEMORY_CONFIG_KEY = "ai_phone_memory_config_v1";
registerDynamicPrefix(HIDDEN); registerDynamicPrefix(MANUAL);

/** 是否开启「删除记录时将短期记忆独立留存」（默认开启）。 */
export function isShortTermMemoryIndependentEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = kvGet(MEMORY_CONFIG_KEY);
    if (!raw) return true;
    const parsed = JSON.parse(raw) as { preserveShortTermMemoryOnSourceDelete?: boolean } | null;
    return parsed?.preserveShortTermMemoryOnSourceDelete !== false;
  } catch {
    return true;
  }
}
export const SHORT_MEMORY_CHANGED = "short-term-memory-changed";
const cache = new Map<string, { raw: string | null; values: unknown[] }>();
function read(key: string): unknown[] {
  const raw = kvGet(key) ?? null, saved = cache.get(key);
  if (saved?.raw === raw) return saved.values;
  let values: unknown[] = [];
  try { const parsed = JSON.parse(raw || "[]"); if (Array.isArray(parsed)) values = parsed; } catch { /* Ignore corrupt imported configuration. */ }
  if (cache.size > 40) cache.delete(cache.keys().next().value!);
  cache.set(key, { raw, values }); return values;
}
export const hiddenMemoryKeys = (characterId: string) => new Set(read(HIDDEN + characterId).filter((value): value is string => typeof value === "string"));
const legacyKey = (entry: NativeTimelineEntry) => entry.sourceDetail === "direct" ? getNativeTimelineEntryKey({ ...entry, sessionId: undefined }) : "";
export const isMemoryEntryDeleted = (entry: NativeTimelineEntry, keys: Set<string>) => keys.has(getNativeTimelineEntryKey(entry)) || keys.has(legacyKey(entry));
function changed(characterId: string) { if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(SHORT_MEMORY_CHANGED, { detail: { characterId } })); }

export function hideNativeTimelineEntries(characterId: string, entries: NativeTimelineEntry[]): number {
  if (!characterId || !entries.length) return 0;
  const keys = hiddenMemoryKeys(characterId), before = keys.size;
  const removedKeys = new Set<string>();
  entries.forEach(entry => {
    const key = getNativeTimelineEntryKey(entry);
    keys.add(key);
    removedKeys.add(key);
    const legacy = legacyKey(entry);
    if (legacy) removedKeys.add(legacy);
  });
  // Never expire old deletions when newer entries are removed.
  kvSet(HIDDEN + characterId, JSON.stringify([...keys]));
  // 用户在记忆库主动删除短期记忆时，同步清理独立短期记忆表中的对应副本，避免继续占空间。
  const manual = loadManualShortMemories(characterId);
  if (manual.length) {
    const remaining = manual.filter(entry => {
      const key = getNativeTimelineEntryKey(entry);
      return !removedKeys.has(key) && !removedKeys.has(legacyKey(entry));
    });
    if (remaining.length !== manual.length) {
      kvSet(MANUAL + characterId, JSON.stringify(remaining));
    }
  }
  changed(characterId);
  return keys.size - before;
}

export function restoreNativeTimelineEntries(characterId: string, entries: NativeTimelineEntry[]): void {
  const keys = hiddenMemoryKeys(characterId);
  entries.forEach(entry => { keys.delete(getNativeTimelineEntryKey(entry)); keys.delete(legacyKey(entry)); });
  kvSet(HIDDEN + characterId, JSON.stringify([...keys])); changed(characterId);
}

export function loadManualShortMemories(characterId: string): NativeTimelineEntry[] {
  return read(MANUAL + characterId).filter((value): value is NativeTimelineEntry => !!value && typeof value === "object"
    && typeof (value as NativeTimelineEntry).id === "string" && typeof (value as NativeTimelineEntry).content === "string"
    && Number.isFinite(Date.parse((value as NativeTimelineEntry).timestamp)))
    .map(entry => ({ ...entry, memorySupplement: true }));
}

function sanitizePreservedShortMemoryEntry(entry: NativeTimelineEntry): NativeTimelineEntry {
  const next: NativeTimelineEntry = {
    ...entry,
    memorySupplement: true,
    preservedSnapshot: true,
  };
  // 剥离大体积图片 URL，仅保留纯文字描述，确保独立短期记忆表极致轻量。
  if (next.momentsMeta?.photoUrl) {
    const { photoUrl: _omitPhotoUrl, ...restMeta } = next.momentsMeta;
    next.momentsMeta = restMeta;
  }
  return next;
}

/**
 * 将原生记录的纯文本短期记忆安全沉淀到独立短期记忆库。
 * - 跳过已被用户在记忆库主动隐藏/删除的条目（绝不复活已删记忆）；
 * - 不覆盖用户手动导入或修改过的非保底快照条目；
 * - 仅在确实有新增或更新时写盘。
 */
export function preserveShortMemories(
  characterId: string,
  entries: NativeTimelineEntry[],
  options?: { skipBeforeOrAtTimestamp?: string | null },
): number {
  if (typeof window === "undefined" || !characterId || !entries.length) return 0;
  const hidden = hiddenMemoryKeys(characterId);
  const skipBeforeOrAt = options?.skipBeforeOrAtTimestamp || null;
  const map = new Map(loadManualShortMemories(characterId).map(entry => [getNativeTimelineEntryKey(entry), entry]));
  let saved = 0;
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || !entry.id || typeof entry.content !== "string" || !entry.content.trim()) continue;
    if (!Number.isFinite(Date.parse(entry.timestamp))) continue;
    if (skipBeforeOrAt && entry.timestamp <= skipBeforeOrAt) continue;
    if (isMemoryEntryDeleted(entry, hidden) || isNativeMemorySourceDeleted(characterId, entry)) continue;
    const key = getNativeTimelineEntryKey(entry);
    const existing = map.get(key);
    if (existing && !existing.preservedSnapshot) continue;
    const sanitized = sanitizePreservedShortMemoryEntry(entry);
    if (
      existing
      && existing.content === sanitized.content
      && existing.timestamp === sanitized.timestamp
      && existing.memoryRawContent === sanitized.memoryRawContent
    ) {
      continue;
    }
    map.set(key, sanitized);
    saved++;
  }
  if (saved > 0) {
    kvSet(MANUAL + characterId, JSON.stringify([...map.values()]));
    changed(characterId);
  }
  return saved;
}

/**
 * 清理已经总结进长期记忆、且不在最近 keepRecentCount 条以内的自动沉淀短期记忆快照。
 * - 绝不触碰长期记忆和向量数据（embedding）；
 * - 绝不删除用户手动导入/补充的非保底快照条目；
 * - 绝不删除尚未总结的新短期记忆。
 */
export function pruneSummarizedShortTermSnapshots(
  characterId: string,
  summarizedUntilTimestamp: string | null | undefined,
  keepRecentCount = 200,
): { removedCount: number; freedBytes: number } {
  if (typeof window === "undefined" || !characterId || !summarizedUntilTimestamp) {
    return { removedCount: 0, freedBytes: 0 };
  }
  const key = MANUAL + characterId;
  const beforeRaw = kvGet(key) ?? "";
  const all = loadManualShortMemories(characterId).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const safeKeep = Math.max(0, Math.floor(keepRecentCount));
  if (all.length <= safeKeep) return { removedCount: 0, freedBytes: 0 };

  const cutoffIndex = all.length - safeKeep;
  const survivors: NativeTimelineEntry[] = [];
  let removedCount = 0;

  for (let i = 0; i < all.length; i++) {
    const entry = all[i];
    if (i < cutoffIndex && entry.preservedSnapshot && entry.timestamp <= summarizedUntilTimestamp) {
      removedCount++;
      continue;
    }
    survivors.push(entry);
  }

  if (removedCount === 0) return { removedCount: 0, freedBytes: 0 };
  const afterRaw = JSON.stringify(survivors);
  kvSet(key, afterRaw);
  changed(characterId);
  return {
    removedCount,
    freedBytes: Math.max(0, beforeRaw.length - afterRaw.length),
  };
}

export function importShortMemories(characterId: string, entries: NativeTimelineEntry[]): { added: number; overwritten: number } {
  const map = new Map(loadManualShortMemories(characterId).map(entry => [getNativeTimelineEntryKey(entry), entry]));
  let added = 0, overwritten = 0;
  for (const entry of entries) {
    const key = getNativeTimelineEntryKey(entry);
    if (map.has(key)) overwritten++; else added++;
    const { preservedSnapshot: _clearSnapshot, ...manualEntry } = entry;
    map.set(key, { ...manualEntry, memorySupplement: true });
  }
  kvSet(MANUAL + characterId, JSON.stringify([...map.values()]));
  restoreNativeTimelineEntries(characterId, entries);
  return { added, overwritten };
}

/** Imports can exceed localStorage fallback capacity: report success only after IndexedDB commits. */
export async function persistShortMemoryChanges(characterId: string): Promise<void> {
  for (const prefix of [MANUAL, HIDDEN]) {
    const key = prefix + characterId, value = kvGet(key);
    if (value != null) await kvSetAsync(key, value);
  }
}

export function removeManualShortMemoryUpdate(characterId: string, id: string) {
  return { [MANUAL + characterId]: (raw: string | null) => {
    const entries: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(entries)) throw new Error("无法读取角色短期记忆。");
    return JSON.stringify(entries.filter(item => item?.id !== id));
  } };
}

export function mergeShortMemoryEntries(characterId: string, native: NativeTimelineEntry[], includeDeleted = false, after?: string): NativeTimelineEntry[] {
  const map = new Map(native.map(entry => [getNativeTimelineEntryKey(entry), entry]));
  loadManualShortMemories(characterId).forEach(entry => {
    if (after && entry.timestamp <= after) return;
    const key = getNativeTimelineEntryKey(entry);
    // 自动沉淀的保底快照：只要原记录还在，永远以最新的原记录为准；原记录被删后自动无缝顶上。
    if (entry.preservedSnapshot && map.has(key)) return;
    map.set(key, entry);
  });
  const hidden = hiddenMemoryKeys(characterId);
  return [...map.values()].filter(entry => !isNativeMemorySourceDeleted(characterId, entry) && (includeDeleted || !isMemoryEntryDeleted(entry, hidden))).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/** Exclude deleted current-chat turns too; the original visible chat remains intact. */
export function applyShortMemoryToChatHistory(characterId: string, history: ChatMessage[], appId: string): ChatMessage[] {
  if (appId !== "chat" && appId !== "group_chat") return history;
  const hidden = hiddenMemoryKeys(characterId);
  const manual = new Map(loadManualShortMemories(characterId)
    .filter(entry => entry.sourceApp === "chat" && !entry.preservedSnapshot)
    .map(entry => [`${entry.groupSessionId || entry.sessionId}\u0000${entry.id}`, entry]));
  return history.filter(message => {
    const entry: NativeTimelineEntry = { id: message.id, sourceApp: "chat", sourceDetail: appId === "group_chat" ? "group" : "direct",
      ...(appId === "group_chat" ? { groupSessionId: message.sessionId } : { sessionId: message.sessionId }), timestamp: message.createdAt, content: message.content };
    const reactionId = message.mediaData?.personalNoteReactionId;
    return !isMemoryEntryDeleted(entry, hidden) && !isNativeMemorySourceDeleted(characterId, entry)
      && !(reactionId && isNativeMemorySourceDeleted(characterId, { sourceApp: "diary", id: `personal_note_reaction_${reactionId}` }));
  }).map(message => {
    const replacement = manual.get(`${message.sessionId}\u0000${message.id}`);
    return replacement ? { ...message, content: replacement.memoryRawContent ?? replacement.content, createdAt: replacement.timestamp } : message;
  });
}

export function isSharedMemoryEntry(entry: NativeTimelineEntry): boolean {
  return entry.memoryScope ? entry.memoryScope === "shared" : (entry.sourceApp === "moments" && entry.postAuthorType === "user")
    || (entry.sourceApp === "chat" && entry.sourceDetail === "group") || entry.sourceDetail === "interview_shared_issue";
}
