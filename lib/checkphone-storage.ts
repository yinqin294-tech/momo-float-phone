import Dexie from "dexie";
import { CHECKPHONE_APP_SPECS, type CheckPhoneAppId, type CheckPhoneManifest, type CheckPhoneSnapshot } from "./checkphone-config";
import { kvEstimatePrefixDiskBytes, kvGet, kvKeysWithPrefix, kvRemove, kvSet, registerDynamicPrefix } from "./kv-db";
import { estimateValueBytes } from "./data-management/serializers";
import { formatPromptTimestamp } from "./prompt-time";

type CheckPhoneManifestRow = CheckPhoneManifest;
type CheckPhoneSnapshotRow = CheckPhoneSnapshot;
export type CheckPhoneProjectionEntry = {
  id: string;
  appId: CheckPhoneAppId;
  timestamp: string;
  content: string;
};

const CHECKPHONE_EVENT_PREFIX = "ai_phone_checkphone_events_";
const CHECKPHONE_UNREAD_PREFIX = "ai_phone_checkphone_unread_";
const MAX_CHECKPHONE_EVENTS_PER_CHARACTER = 120;

registerDynamicPrefix(CHECKPHONE_EVENT_PREFIX);
registerDynamicPrefix(CHECKPHONE_UNREAD_PREFIX);

class CheckPhoneDatabase extends Dexie {
  manifests!: Dexie.Table<CheckPhoneManifestRow, string>;
  snapshots!: Dexie.Table<CheckPhoneSnapshotRow, string>;

  constructor() {
    super("AiPhoneCheckPhoneDB");
    this.version(1).stores({
      manifests: "characterId, updatedAt",
    });
    this.version(2).stores({
      manifests: "characterId, updatedAt",
      snapshots: "id, characterId, appId, updatedAt, [characterId+appId]",
    });
  }
}

const db = new CheckPhoneDatabase();
const manifestCache = new Map<string, CheckPhoneManifest>();
const snapshotCache = new Map<string, CheckPhoneSnapshot>();
let hydrated = false;
let hydratePromise: Promise<void> | null = null;

export function isCheckPhoneStorageHydrated(): boolean {
  return hydrated;
}

function projectionStorageKey(characterId: string): string {
  return `${CHECKPHONE_EVENT_PREFIX}${characterId}`;
}

function unreadStorageKey(characterId: string): string {
  return `${CHECKPHONE_UNREAD_PREFIX}${characterId}`;
}

export function loadCheckPhoneUnreadAppIds(characterId: string): CheckPhoneAppId[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(unreadStorageKey(characterId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((appId): appId is CheckPhoneAppId =>
      typeof appId === "string" && appId in CHECKPHONE_APP_SPECS
    ))];
  } catch {
    return [];
  }
}

export function saveCheckPhoneUnreadAppIds(characterId: string, appIds: CheckPhoneAppId[]): void {
  if (typeof window === "undefined") return;
  const normalized = [...new Set(appIds.filter((appId) => appId in CHECKPHONE_APP_SPECS))];
  if (normalized.length === 0) {
    kvRemove(unreadStorageKey(characterId));
    return;
  }
  kvSet(unreadStorageKey(characterId), JSON.stringify(normalized));
}

function cleanEventText(value: unknown, maxLength: number): string {
  const text = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function loadProjectionEventsByKey(key: string): CheckPhoneProjectionEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is CheckPhoneProjectionEntry =>
        entry
        && typeof entry.id === "string"
        && typeof entry.appId === "string"
        && entry.appId in CHECKPHONE_APP_SPECS
        && typeof entry.timestamp === "string"
        && typeof entry.content === "string"
      )
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  } catch {
    return [];
  }
}

function saveProjectionEventsByKey(key: string, entries: CheckPhoneProjectionEntry[]): void {
  if (typeof window === "undefined") return;
  const compacted = [...entries]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .slice(-MAX_CHECKPHONE_EVENTS_PER_CHARACTER);
  kvSet(key, JSON.stringify(compacted));
}

function recordCheckPhoneSnapshotEvent(snapshot: CheckPhoneSnapshot): void {
  const characterId = cleanEventText(snapshot.characterId, 160);
  if (!characterId) return;
  const spec = CHECKPHONE_APP_SPECS[snapshot.appId];
  if (!spec) return;

  const timestamp = snapshot.updatedAt || snapshot.generatedAt || new Date().toISOString();
  const formattedTime = formatPromptTimestamp(timestamp);
  const label = cleanEventText(spec.shortLabel || spec.label, 40) || snapshot.appId;
  const entry: CheckPhoneProjectionEntry = {
    id: `checkphone_${snapshot.appId}_${Date.parse(timestamp) || Date.now()}`,
    appId: snapshot.appId,
    timestamp,
    content: `${formattedTime ? `[查手机 ${formattedTime}]` : "[查手机]"} {{user}}偷窥了{{char}}的手机的${label}APP。`,
  };

  const key = projectionStorageKey(characterId);
  const current = loadProjectionEventsByKey(key);
  saveProjectionEventsByKey(key, [entry, ...current.filter(item => item.id !== entry.id)]);
}

export async function hydrateCheckPhoneStorage(): Promise<void> {
  if (hydrated || typeof window === "undefined") return;
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    try {
      const [rows, snapshots] = await Promise.all([
        db.manifests.toArray(),
        db.snapshots.toArray(),
      ]);
      for (const row of rows) {
        if (!manifestCache.has(row.characterId)) {
          manifestCache.set(row.characterId, row);
        }
      }
      for (const row of snapshots) {
        if (!snapshotCache.has(row.id)) {
          snapshotCache.set(row.id, row);
        }
      }
      hydrated = true;
    } catch (error) {
      console.warn("[CheckPhoneStorage] hydrate error:", error);
    } finally {
      hydratePromise = null;
    }
  })();
  return hydratePromise;
}

export function readPhoneManifestCache(characterId: string): CheckPhoneManifest | null {
  return manifestCache.get(characterId) ?? null;
}

export async function loadPhoneManifest(characterId: string): Promise<CheckPhoneManifest | null> {
  const cached = manifestCache.get(characterId);
  if (cached) return cached;
  try {
    const row = await db.manifests.get(characterId);
    if (row) {
      manifestCache.set(characterId, row);
      return row;
    }
  } catch (error) {
    console.warn("[CheckPhoneStorage] load manifest error:", error);
  }
  return null;
}

export async function savePhoneManifest(manifest: CheckPhoneManifest): Promise<void> {
  manifestCache.set(manifest.characterId, manifest);
  try {
    await db.manifests.put(manifest);
  } catch (error) {
    console.warn("[CheckPhoneStorage] save manifest error:", error);
  }
}

export async function clearPhoneManifest(characterId: string): Promise<void> {
  manifestCache.delete(characterId);
  try {
    await db.manifests.delete(characterId);
  } catch (error) {
    console.warn("[CheckPhoneStorage] clear manifest error:", error);
  }
}

function snapshotKey(characterId: string, appId: CheckPhoneAppId): string {
  return `${characterId}:${appId}`;
}

export function readPhoneSnapshotCache<AppPayload = unknown>(
  characterId: string,
  appId: CheckPhoneAppId,
): CheckPhoneSnapshot<AppPayload> | null {
  return (snapshotCache.get(snapshotKey(characterId, appId)) as CheckPhoneSnapshot<AppPayload> | undefined) ?? null;
}

export async function loadPhoneSnapshot<AppPayload = unknown>(
  characterId: string,
  appId: CheckPhoneAppId,
): Promise<CheckPhoneSnapshot<AppPayload> | null> {
  const key = snapshotKey(characterId, appId);
  const cached = snapshotCache.get(key);
  if (cached) return cached as CheckPhoneSnapshot<AppPayload>;
  try {
    const row = await db.snapshots.get(key);
    if (row) {
      snapshotCache.set(key, row);
      return row as CheckPhoneSnapshot<AppPayload>;
    }
  } catch (error) {
    console.warn("[CheckPhoneStorage] load snapshot error:", error);
  }
  return null;
}

export async function savePhoneSnapshot<AppPayload = unknown>(
  snapshot: CheckPhoneSnapshot<AppPayload>,
  options?: { silent?: boolean },
): Promise<void> {
  snapshotCache.set(snapshot.id, snapshot as CheckPhoneSnapshot);
  try {
    await db.snapshots.put(snapshot as CheckPhoneSnapshot);
  } catch (error) {
    console.warn("[CheckPhoneStorage] save snapshot error:", error);
  }
  if (!options?.silent) {
    recordCheckPhoneSnapshotEvent(snapshot as CheckPhoneSnapshot);
  }
}

/** Financial edits must fail visibly and update the cache only after the transaction commits. */
export async function updatePhoneSnapshot<AppPayload>(characterId: string, appId: CheckPhoneAppId,
  update: (snapshot: CheckPhoneSnapshot<AppPayload>) => CheckPhoneSnapshot<AppPayload>, createIfMissing?:CheckPhoneSnapshot<AppPayload>): Promise<CheckPhoneSnapshot<AppPayload>> {
  const id = snapshotKey(characterId, appId);
  const saved = await db.transaction("rw", db.snapshots, async () => {
    const current = await db.snapshots.get(id) ?? createIfMissing;
    if (!current) throw new Error("角色尚无已保存的资产，请先在查手机中建立角色资产。");
    const result = update(current as CheckPhoneSnapshot<AppPayload>);
    await db.snapshots.put(result as CheckPhoneSnapshot);
    return result;
  });
  snapshotCache.set(id, saved as CheckPhoneSnapshot);
  return saved;
}

export async function clearPhoneSnapshot(characterId: string, appId: CheckPhoneAppId): Promise<void> {
  const key = snapshotKey(characterId, appId);
  snapshotCache.delete(key);
  try {
    await db.snapshots.delete(key);
  } catch (error) {
    console.warn("[CheckPhoneStorage] clear snapshot error:", error);
  }
}

export async function getCheckPhoneSnapshotStats(): Promise<{ count: number; bytes: number }> {
  await hydrateCheckPhoneStorage();
  const [manifests, snapshots, unreadDiskMap] = await Promise.all([
    db.manifests.toArray().catch(() => [] as CheckPhoneManifest[]),
    db.snapshots.toArray().catch(() => [] as CheckPhoneSnapshot[]),
    kvEstimatePrefixDiskBytes(CHECKPHONE_UNREAD_PREFIX).catch(() => new Map<string, number>()),
  ]);
  let bytes = 0;
  for (const row of manifests) bytes += estimateValueBytes(row);
  for (const row of snapshots) bytes += estimateValueBytes(row);
  for (const entryBytes of unreadDiskMap.values()) bytes += entryBytes;
  return { count: manifests.length + snapshots.length + unreadDiskMap.size, bytes };
}

/** 清理全部查手机快照、桌面缓存与未读红点缓存（严格保留 ai_phone_checkphone_events_* 与短期记忆）。 */
export async function clearAllCheckPhoneSnapshots(): Promise<{ cleared: number; freedBytes: number }> {
  const stats = await getCheckPhoneSnapshotStats();
  manifestCache.clear();
  snapshotCache.clear();
  await Promise.all([
    db.manifests.clear().catch(() => undefined),
    db.snapshots.clear().catch(() => undefined),
  ]);
  for (const key of kvKeysWithPrefix(CHECKPHONE_UNREAD_PREFIX)) {
    kvRemove(key);
  }
  return { cleared: stats.count, freedBytes: stats.bytes };
}

/** 清除某角色查手机（查岗）写入短期记忆的全部记录。 */
export function clearCheckPhoneProjectionEntries(characterId: string): void {
  if (typeof window === "undefined") return;
  kvRemove(projectionStorageKey(characterId));
}

/** 删除某角色查手机记录中的一条。 */
export function removeCheckPhoneProjectionEntry(characterId: string, entryId: string): void {
  if (typeof window === "undefined") return;
  const key = projectionStorageKey(characterId);
  const remaining = loadProjectionEventsByKey(key).filter(entry => entry.id !== entryId);
  if (remaining.length === 0) {
    kvRemove(key);
    return;
  }
  saveProjectionEventsByKey(key, remaining);
}

/** 用户在角色手机里代角色发送/接收消息时，写入该角色的短期记忆事件。
 * 和快照分开存储，以稳定的 messageId 去重；遵循已有 checkphone 记忆开关。
 */
export function recordCharacterPhoneChatMemory(
  characterId: string,
  messageId: string,
  content: string,
  timestamp = new Date().toISOString(),
): void {
  if (!characterId || !messageId || !content.trim() || typeof window === "undefined") return;
  const key = projectionStorageKey(characterId);
  const id = `character_phone_chat_${messageId}`;
  const current = loadProjectionEventsByKey(key);
  if (current.some(entry => entry.id === id)) return;
  saveProjectionEventsByKey(key, [...current, {
    id, appId: "chat", timestamp,
    content: `[角色手机代回复] ${cleanEventText(content, 3000)}`,
  }]);
}

/**
 * 用户在查角色手机内对小红书执行了实质代操作（改资料、发帖、赞藏、评/删评、私聊、群聊、关注/拉黑等）时，
 * 逐条写入 `ai_phone_checkphone_events_<characterId>`，接入「查手机记录」管理与角色短期记忆。
 * 铁律：严禁用于记录单纯浏览或切换/查看隐藏马甲。
 */
export function recordCheckPhoneXiaohongshuProxyAction(
  characterId: string,
  actionSummary: string,
  options?: {
    dedupeKey?: string;
    timestamp?: string;
  },
): void {
  if (!characterId || !actionSummary.trim() || typeof window === "undefined") return;
  const timestamp = options?.timestamp || new Date().toISOString();
  const formattedTime = formatPromptTimestamp(timestamp);
  const id = options?.dedupeKey
    ? `checkphone_xhs_proxy_${options.dedupeKey}`
    : `checkphone_xhs_proxy_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const key = projectionStorageKey(characterId);
  const current = loadProjectionEventsByKey(key);
  if (current.some(entry => entry.id === id)) return;
  const entry: CheckPhoneProjectionEntry = {
    id,
    appId: "xiaohongshu",
    timestamp,
    content: `${formattedTime ? `[查手机 ${formattedTime}]` : "[查手机]"} {{user}}用{{char}}的手机操作了小红书：${cleanEventText(actionSummary, 400)}`,
  };
  saveProjectionEventsByKey(key, [...current, entry]);
}

/**
 * 用户在查角色手机内纯翻看小红书（未做任何实质写操作）时，每会话最多记录 1 条笼统偷看留痕。
 * 铁律：文案严禁提及隐藏马甲或任何敏感身份信息。
 */
export function recordCheckPhoneXiaohongshuPeekEvent(
  characterId: string,
  sessionKey: string,
  timestamp = new Date().toISOString(),
): void {
  if (!characterId || !sessionKey || typeof window === "undefined") return;
  const key = projectionStorageKey(characterId);
  const id = `checkphone_xhs_peek_${sessionKey}`;
  const current = loadProjectionEventsByKey(key);
  if (current.some(entry => entry.id === id)) return;
  const formattedTime = formatPromptTimestamp(timestamp);
  const entry: CheckPhoneProjectionEntry = {
    id,
    appId: "xiaohongshu",
    timestamp,
    content: `${formattedTime ? `[查手机 ${formattedTime}]` : "[查手机]"} {{user}}翻看了{{char}}手机里的小红书APP。`,
  };
  saveProjectionEventsByKey(key, [...current, entry]);
}

export function loadCheckPhoneProjectionEntries(
  characterId: string,
  options?: { afterTimestamp?: string },
): CheckPhoneProjectionEntry[] {
  const entries = loadProjectionEventsByKey(projectionStorageKey(characterId));
  if (!options?.afterTimestamp) return entries;
  return entries.filter(entry => entry.timestamp > options.afterTimestamp!);
}

/** Role-to-role phone conversations must commit both sides together. */
export async function updatePhoneSnapshotPair<T>(first:CheckPhoneSnapshot<T>,second:CheckPhoneSnapshot<T>,
  updateFirst:(value:CheckPhoneSnapshot<T>)=>CheckPhoneSnapshot<T>, updateSecond:(value:CheckPhoneSnapshot<T>)=>CheckPhoneSnapshot<T>) {
  if(first.id===second.id)throw new Error("不能把同一手机作为会话双方。");
  const result=await db.transaction("rw",db.snapshots,async()=>{
    const a=updateFirst((await db.snapshots.get(first.id)??first) as CheckPhoneSnapshot<T>);
    const b=updateSecond((await db.snapshots.get(second.id)??second) as CheckPhoneSnapshot<T>);
    await db.snapshots.bulkPut([a,b] as CheckPhoneSnapshot[]);return [a,b] as const;
  });
  for(const value of result)snapshotCache.set(value.id,value as CheckPhoneSnapshot);
  return result[0];
}
