import { DEFAULT_THEME_PROFILE, normalizeThemeProfile, type ThemeAssetType, type ThemeProfile } from "@/lib/theme-types";
import { kvGet, kvSet, kvRemove, registerKvMigration } from "./kv-db";
import { openIndexedDbAtLeast } from "./idb-open";
import { sha256BlobHex } from "./sha256-stream";
import {
  blobToDataUrlSafe,
  compressRasterToWebp,
  dataUrlToBlobChunked,
  type ImageCompressProfile,
} from "./storage-compression";
import { themePresetUsesAsset } from "./theme-preset-storage";

export const THEME_PROFILE_STORAGE_KEY = "ai_phone_theme_profile_v1";
registerKvMigration(THEME_PROFILE_STORAGE_KEY);

const THEME_DB_NAME = "ai_phone_theme_db_v1";
const THEME_DB_VERSION = 3;
const THEME_ASSET_STORE = "assets";
const THEME_HASH_INDEX = "by_hash";
/**
 * 动图（GIF）不经 canvas 重编码，会原样落库，因此单独限制体积。
 * dataUrl 存储比原文件再大约 1/3，超过这个阈值应让用户换图而不是静默拍平成静帧。
 */
export const ANIMATED_ASSET_MAX_BYTES = 3 * 1024 * 1024;

/** 动图体积超限：调用方应提示用户换一张更小的图。 */
export class AnimatedAssetTooLargeError extends Error {
  constructor() {
    super("动图体积超出限制");
    this.name = "AnimatedAssetTooLargeError";
  }
}

/** 该 blob 是否是必须保留原始编码的动图格式。 */
export function isAnimatedImageBlob(blob: Blob): boolean {
  return (blob.type || "").toLowerCase() === "image/gif";
}

/** 上传前预检：返回给用户看的错误文案，通过则返回 null。 */
export function checkAnimatedAssetSize(blob: Blob): string | null {
  if (!isAnimatedImageBlob(blob)) return null;
  if (blob.size <= ANIMATED_ASSET_MAX_BYTES) return null;
  const limitMb = Math.round(ANIMATED_ASSET_MAX_BYTES / (1024 * 1024));
  return `GIF 需小于 ${limitMb}MB（当前 ${(blob.size / (1024 * 1024)).toFixed(1)}MB），请换一张`;
}

/** 把上传异常翻译成给用户看的文案。 */
export function describeAssetSaveError(error: unknown, fallback = "上传失败，请重试"): string {
  if (error instanceof AnimatedAssetTooLargeError) {
    const limitMb = Math.round(ANIMATED_ASSET_MAX_BYTES / (1024 * 1024));
    return `GIF 需小于 ${limitMb}MB，请换一张`;
  }
  return fallback;
}

export type ThemeAssetRecord = {
  id: string;
  type: ThemeAssetType;
  mimeType: string;
  /** 兼容旧记录与旧调用方；Blob 模式下落盘存空串，读取 API 透明转换 */
  dataUrl: string;
  /** 原生二进制 Blob（相比 Base64 省约 25% 磁盘空间） */
  blob?: Blob;
  /** SHA-256 内容哈希，用于相同素材去重 */
  contentHash?: string;
  /** 去重复用计数：> 1 时单处删除仅递减计数 */
  refCount?: number;
  updatedAt: string;
};

function hasBrowserApi(): boolean {
  return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function hasLocalStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

function runRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function runTransactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function openThemeDb(): Promise<IDBDatabase | null> {
  if (!hasBrowserApi()) {
    return null;
  }

  // Open at >= THEME_DB_VERSION: a backup restore may have bumped the stored
  // version higher, and opening at a fixed lower version would throw a VersionError.
  return openIndexedDbAtLeast(THEME_DB_NAME, THEME_DB_VERSION, (database, _oldVersion, tx) => {
    let store: IDBObjectStore;
    if (!database.objectStoreNames.contains(THEME_ASSET_STORE)) {
      store = database.createObjectStore(THEME_ASSET_STORE, { keyPath: "id" });
    } else if (tx) {
      store = tx.objectStore(THEME_ASSET_STORE);
    } else {
      return;
    }
    if (!store.indexNames.contains(THEME_HASH_INDEX)) {
      store.createIndex(THEME_HASH_INDEX, "contentHash", { unique: false });
    }
  }).then((database) => {
    database.onversionchange = () => database.close();
    return database;
  }).catch(() => null);
}

function dataUrlToMimeType(dataUrl: string): string {
  const match = /^data:([^;,]+)[;,]/.exec(dataUrl);
  return match ? match[1] : "application/octet-stream";
}

function profileForThemeAssetType(type: ThemeAssetType): ImageCompressProfile {
  if (type === "icon_skin" || type === "sticker") return "icon";
  if (
    type === "wallpaper"
    || type === "dock_skin"
    || type === "bg"
    || type === "chat_bg"
    || type === "vn_scene"
    || type === "vn_sprite"
  ) {
    return "wallpaper";
  }
  return "content";
}

async function normalizeIncomingBlob(blob: Blob, type: ThemeAssetType): Promise<Blob> {
  const mime = (blob.type || "").toLowerCase();
  if (mime === "image/svg+xml") {
    return blob;
  }
  if (mime === "image/gif") {
    // GIF 必须原样保留：canvas 只能取到第一帧，重编码等于把动图拍平成静态图。
    // 代价是无法压缩，所以改为体积超限时报错，交给调用方提示用户。
    if (blob.size > ANIMATED_ASSET_MAX_BYTES) {
      throw new AnimatedAssetTooLargeError();
    }
    return blob;
  }
  if (!mime.startsWith("image/")) {
    return blob;
  }
  const optimized = await compressRasterToWebp(blob, { profile: profileForThemeAssetType(type) }).catch(() => null);
  return optimized?.changed && optimized.blob.size > 0 ? optimized.blob : blob;
}

/** 从一条主题素材记录提取原生 Blob（兼容新版 blob 存储与旧版 dataUrl 存储）。 */
export function themeAssetRecordToBlob(record: Pick<ThemeAssetRecord, "blob" | "dataUrl" | "mimeType"> | null | undefined): Blob | null {
  if (!record) return null;
  if (record.blob instanceof Blob && record.blob.size > 0) {
    if (record.blob.type || !record.mimeType) return record.blob;
    return record.blob.slice(0, record.blob.size, record.mimeType);
  }
  if (typeof record.dataUrl === "string" && record.dataUrl.startsWith("data:")) {
    return dataUrlToBlobChunked(record.dataUrl, record.mimeType || dataUrlToMimeType(record.dataUrl));
  }
  return null;
}

/** 从一条主题素材记录获取标准 data: URL（旧记录直接返回，新 Blob 记录按需转换）。 */
export async function themeAssetRecordToDataUrl(record: Pick<ThemeAssetRecord, "blob" | "dataUrl" | "mimeType"> | null | undefined): Promise<string | null> {
  if (!record) return null;
  if (typeof record.dataUrl === "string" && record.dataUrl.length > 0) {
    return record.dataUrl;
  }
  if (record.blob instanceof Blob && record.blob.size > 0) {
    const typed = record.blob.type || !record.mimeType
      ? record.blob
      : record.blob.slice(0, record.blob.size, record.mimeType);
    return blobToDataUrlSafe(typed);
  }
  return null;
}

/** 将待落盘记录统一标准化为原生 Blob 存储（清除多余的 Base64 dataUrl 节省 25%+ 空间）。 */
function normalizeRecordForDisk(record: ThemeAssetRecord): ThemeAssetRecord {
  const blob = themeAssetRecordToBlob(record);
  if (blob && blob.size > 0) {
    return {
      ...record,
      mimeType: record.mimeType || blob.type || "application/octet-stream",
      blob,
      dataUrl: "",
      updatedAt: record.updatedAt || new Date().toISOString(),
    };
  }
  return {
    ...record,
    updatedAt: record.updatedAt || new Date().toISOString(),
  };
}

function createThemeAssetId(type: ThemeAssetType): string {
  const uuid = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}_${Math.random()}`;
  return `${type}_${uuid}`;
}

async function saveAssetRecord(record: ThemeAssetRecord): Promise<void> {
  const database = await openThemeDb();
  if (!database) {
    throw new Error("无法打开本地图片存储");
  }

  try {
    const transaction = database.transaction(THEME_ASSET_STORE, "readwrite");
    const store = transaction.objectStore(THEME_ASSET_STORE);
    store.put(record);
    await runTransactionDone(transaction);
  } finally {
    database.close();
  }
}

async function readAssetRecord(id: string): Promise<ThemeAssetRecord | null> {
  const database = await openThemeDb();
  if (!database) {
    return null;
  }

  try {
    const transaction = database.transaction(THEME_ASSET_STORE, "readonly");
    const store = transaction.objectStore(THEME_ASSET_STORE);
    const result = await runRequest(store.get(id));
    await runTransactionDone(transaction);
    return (result as ThemeAssetRecord | undefined) ?? null;
  } finally {
    database.close();
  }
}

export async function getThemeAssetBlob(id: string): Promise<Blob | null> {
  const record = await readAssetRecord(id);
  return themeAssetRecordToBlob(record);
}

const THEME_ASSET_REF_RE = /^(?:asset|theme-asset):\/\/([A-Za-z0-9_-]+)$/i;
const resolvedThemeRefCache = new Map<string, string>();
const RESOLVED_THEME_REF_CACHE_MAX = 96;

/** 从 `asset://<id>` / `theme-asset://<id>` 提取主题素材 ID；非此类引用返回 null。 */
export function extractThemeAssetIdFromRef(ref: string | null | undefined): string | null {
  if (typeof ref !== "string") return null;
  const match = THEME_ASSET_REF_RE.exec(ref.trim());
  return match?.[1] ?? null;
}

export async function getThemeAssetDataUrl(id: string): Promise<string | null> {
  const record = await readAssetRecord(id);
  return themeAssetRecordToDataUrl(record);
}

/** 同步读取已解析缓存（供组件首帧无闪烁渲染）。 */
export function getCachedThemeAssetRefUrl(ref: string | null | undefined): string | null {
  if (typeof ref !== "string") return null;
  const assetId = extractThemeAssetIdFromRef(ref);
  if (!assetId) return ref;
  return resolvedThemeRefCache.get(assetId) ?? null;
}

/** 透明解析 `asset://<id>` / `theme-asset://<id>` 为可渲染 data URL；其他 URL 原样返回。 */
export async function resolveThemeAssetRef(ref: string | null | undefined): Promise<string> {
  if (typeof ref !== "string") return "";
  const trimmed = ref.trim();
  if (!trimmed) return "";
  const assetId = extractThemeAssetIdFromRef(trimmed);
  if (!assetId) return trimmed;
  const cached = resolvedThemeRefCache.get(assetId);
  if (cached) return cached;
  const dataUrl = await getThemeAssetDataUrl(assetId).catch(() => null);
  if (!dataUrl) return "";
  resolvedThemeRefCache.set(assetId, dataUrl);
  while (resolvedThemeRefCache.size > RESOLVED_THEME_REF_CACHE_MAX) {
    const oldest = resolvedThemeRefCache.keys().next().value;
    if (oldest) resolvedThemeRefCache.delete(oldest);
    else break;
  }
  return dataUrl;
}

export async function getThemeAssetMap(ids: string[]): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  const storedIds = uniqueIds.filter((id) => !/^(?:https?:|data:|blob:)/i.test(id));
  uniqueIds.forEach((id) => {
    if (/^(?:https?:|data:|blob:)/i.test(id)) map[id] = id;
  });
  const rows = await Promise.all(storedIds.map((id) => readAssetRecord(id)));
  const resolved = await Promise.all(
    rows.map(async (row) => {
      if (!row) return null;
      const url = await themeAssetRecordToDataUrl(row).catch(() => null);
      return url ? { id: row.id, url } : null;
    }),
  );
  resolved.forEach((item) => {
    if (item) map[item.id] = item.url;
  });
  return map;
}

export async function readThemeAssetRecords(ids: string[]): Promise<ThemeAssetRecord[]> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  const rows = await Promise.all(uniqueIds.map((id) => readAssetRecord(id)));
  return rows.filter((row): row is ThemeAssetRecord => Boolean(row));
}

export async function writeThemeAssetRecords(records: ThemeAssetRecord[]): Promise<void> {
  const uniqueRecords = new Map<string, ThemeAssetRecord>();
  records.forEach((record) => {
    const hasContent = Boolean((record.blob instanceof Blob && record.blob.size > 0) || record.dataUrl);
    if (!record.id || !hasContent) {
      return;
    }
    uniqueRecords.set(record.id, normalizeRecordForDisk(record));
  });

  await Promise.all(Array.from(uniqueRecords.values()).map((record) => saveAssetRecord(record)));
}

export async function deleteThemeAsset(id: string): Promise<void> {
  if (await (await import("./favorites-storage")).favoriteUsesMedia(id)) return;
  // 本地主题预设只保存资源引用；只要仍有预设使用该资源，就不能物理删除，
  // 否则用户切回预设时会出现壁纸、图标或字体丢失。
  if (themePresetUsesAsset(id)) {
    return;
  }
  const database = await openThemeDb();
  if (!database) {
    return;
  }
  try {
    const transaction = database.transaction(THEME_ASSET_STORE, "readwrite");
    const store = transaction.objectStore(THEME_ASSET_STORE);
    const existing = (await runRequest(store.get(id))) as ThemeAssetRecord | undefined;
    if (existing && (existing.refCount ?? 1) > 1) {
      store.put({ ...existing, refCount: (existing.refCount ?? 1) - 1 });
    } else {
      store.delete(id);
    }
    await runTransactionDone(transaction);
  } finally {
    database.close();
  }
}

async function findDuplicateThemeAsset(
  contentHash: string,
  type: ThemeAssetType,
  expectedSize: number,
): Promise<ThemeAssetRecord | null> {
  const database = await openThemeDb();
  if (!database) return null;
  try {
    const transaction = database.transaction(THEME_ASSET_STORE, "readonly");
    const store = transaction.objectStore(THEME_ASSET_STORE);
    if (store.indexNames.contains(THEME_HASH_INDEX)) {
      const matches = (await runRequest(store.index(THEME_HASH_INDEX).getAll(contentHash))) as ThemeAssetRecord[];
      await runTransactionDone(transaction);
      return matches.find((row) => row.type === type && (row.blob?.size ?? 0) === expectedSize) ?? null;
    }
    // 兼容由备份恢复导致跳过了索引创建的旧结构：轻量游标按 contentHash 匹配
    let matched: ThemeAssetRecord | null = null;
    const req = store.openCursor();
    await new Promise<void>((resolve, reject) => {
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const row = cursor.value as ThemeAssetRecord;
        if (row.contentHash === contentHash && row.type === type && (row.blob?.size ?? 0) === expectedSize) {
          matched = row;
          resolve();
          return;
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
    return matched;
  } catch {
    return null;
  } finally {
    database.close();
  }
}

export async function saveThemeAssetFromBlob(
  blob: Blob,
  type: ThemeAssetType,
  providedId?: string
): Promise<string> {
  // Facing portraits may be APNG or animated WebP. Keep every frame and its alpha channel.
  const normalized = type === "facing_media" ? blob : await normalizeIncomingBlob(blob, type);
  const mimeType = normalized.type || blob.type || "application/octet-stream";

  let contentHash: string | undefined;
  if (normalized.size > 0) {
    contentHash = await sha256BlobHex(normalized).catch(() => undefined);
  }

  // 未指定覆盖 ID 时，对同类型同内容素材执行 SHA-256 去重复用
  if (!providedId && contentHash) {
    const existing = await findDuplicateThemeAsset(contentHash, type, normalized.size);
    if (existing) {
      await saveAssetRecord({
        ...existing,
        refCount: (existing.refCount ?? 1) + 1,
      }).catch(() => undefined);
      return existing.id;
    }
  }

  const id = providedId ?? createThemeAssetId(type);
  const record: ThemeAssetRecord = {
    id,
    type,
    mimeType,
    dataUrl: "",
    blob: normalized,
    ...(contentHash ? { contentHash, refCount: 1 } : {}),
    updatedAt: new Date().toISOString()
  };
  await saveAssetRecord(record);
  return id;
}

/**
 * 存量主题素材原地无损/保图瘦身（不删任何素材、不改任何 ID）：
 * 1. 旧 Base64 dataUrl → 原生 Blob 存储（省 ~25% 空间）
 * 2. 静态图片（跳过 facing_media / GIF / SVG / APNG / 动图 WebP）→ WebP 瘦身
 * 3. 补齐 contentHash 供后续新增素材自动去重
 */
export async function optimizeExistingThemeAssets(
  onProgress?: (done: number, total: number) => void,
): Promise<{ migratedToBlob: number; compressedImages: number; freedBytes: number }> {
  if (!hasBrowserApi()) return { migratedToBlob: 0, compressedImages: 0, freedBytes: 0 };
  const database = await openThemeDb();
  if (!database || !database.objectStoreNames.contains(THEME_ASSET_STORE)) {
    database?.close();
    return { migratedToBlob: 0, compressedImages: 0, freedBytes: 0 };
  }

  // 先只拿所有 id，避免一次性把全部大壁纸载入内存 OOM
  let allIds: string[] = [];
  try {
    const tx = database.transaction(THEME_ASSET_STORE, "readonly");
    allIds = ((await runRequest(tx.objectStore(THEME_ASSET_STORE).getAllKeys())) as string[]) ?? [];
    await runTransactionDone(tx);
  } finally {
    database.close();
  }

  let migratedToBlob = 0;
  let compressedImages = 0;
  let freedBytes = 0;
  let done = 0;

  for (const id of allIds) {
    done += 1;
    onProgress?.(done, allIds.length);
    try {
      const record = await readAssetRecord(id);
      if (!record) continue;

      const hadLegacyDataUrl = typeof record.dataUrl === "string" && record.dataUrl.length > 0;
      const beforeBytes = hadLegacyDataUrl
        ? record.dataUrl.length
        : (record.blob instanceof Blob ? record.blob.size : 0);

      const sourceBlob = themeAssetRecordToBlob(record);
      if (!sourceBlob || sourceBlob.size === 0) continue;

      let nextBlob = sourceBlob;
      let imageChanged = false;
      const mime = (record.mimeType || sourceBlob.type || "").toLowerCase();
      if (record.type !== "facing_media" && mime.startsWith("image/")) {
        const typedBlob = sourceBlob.type ? sourceBlob : sourceBlob.slice(0, sourceBlob.size, mime);
        const optimized = await compressRasterToWebp(typedBlob, {
          profile: profileForThemeAssetType(record.type),
        }).catch(() => null);
        if (optimized?.changed && optimized.blob.size > 0) {
          nextBlob = optimized.blob;
          imageChanged = true;
        }
      }

      const needsHash = !record.contentHash || imageChanged || hadLegacyDataUrl;
      if (!hadLegacyDataUrl && !imageChanged && !needsHash) continue;

      const contentHash = needsHash ? await sha256BlobHex(nextBlob).catch(() => record.contentHash) : record.contentHash;
      await saveAssetRecord({
        ...record,
        mimeType: nextBlob.type || record.mimeType || "application/octet-stream",
        blob: nextBlob,
        dataUrl: "",
        ...(contentHash ? { contentHash } : {}),
        updatedAt: record.updatedAt || new Date().toISOString(),
      });

      if (hadLegacyDataUrl) migratedToBlob += 1;
      if (imageChanged) compressedImages += 1;
      freedBytes += Math.max(0, beforeBytes - nextBlob.size);
    } catch {
      // 单条异常跳过，绝不中断整批
    }
    if (done % 4 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  return { migratedToBlob, compressedImages, freedBytes };
}

export type ThemeAssetDedupeEntry = {
  id: string;
  type: ThemeAssetType;
  contentHash: string;
  bytes: number;
  refCount: number;
  updatedAt: string;
};

/**
 * 以游标方式轻量读取具备 contentHash 与原生 Blob 的主题素材元数据，供存量跨 ID 去重分析使用。
 * 绝不一次性把全部 Blob 载入内存。
 */
export async function listThemeAssetDedupeMetadata(): Promise<ThemeAssetDedupeEntry[]> {
  if (!hasBrowserApi()) return [];
  const database = await openThemeDb();
  if (!database || !database.objectStoreNames.contains(THEME_ASSET_STORE)) {
    database?.close();
    return [];
  }
  try {
    const tx = database.transaction(THEME_ASSET_STORE, "readonly");
    const store = tx.objectStore(THEME_ASSET_STORE);
    const req = store.openCursor();
    const list: ThemeAssetDedupeEntry[] = [];
    await new Promise<void>((resolve, reject) => {
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        const record = cursor.value as Partial<ThemeAssetRecord> | undefined;
        if (
          record?.id
          && typeof record.type === "string"
          && typeof record.contentHash === "string"
          && record.contentHash.length > 0
          && record.blob instanceof Blob
          && record.blob.size > 0
          && !record.dataUrl
        ) {
          list.push({
            id: record.id,
            type: record.type as ThemeAssetType,
            contentHash: record.contentHash,
            bytes: record.blob.size,
            refCount: typeof record.refCount === "number" && Number.isFinite(record.refCount) && record.refCount >= 1
              ? Math.floor(record.refCount)
              : 1,
            updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
          });
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return list;
  } finally {
    database.close();
  }
}

/**
 * 在调用方已完成引用重指向 + 全库二次零引用复扫确认后，将已确认无引用的重复素材 ID 合并进规范 canonicalId 并物理删除重复 Blob。
 */
export async function purgeUnreferencedDuplicateThemeAssets(
  canonicalId: string,
  duplicateIds: string[],
): Promise<{ deletedCount: number; freedBytes: number }> {
  const uniqueDuplicates = Array.from(new Set(duplicateIds.filter((id) => id && id !== canonicalId)));
  if (!hasBrowserApi() || !canonicalId || uniqueDuplicates.length === 0) {
    return { deletedCount: 0, freedBytes: 0 };
  }
  const database = await openThemeDb();
  if (!database || !database.objectStoreNames.contains(THEME_ASSET_STORE)) {
    database?.close();
    return { deletedCount: 0, freedBytes: 0 };
  }

  let deletedCount = 0;
  let freedBytes = 0;
  try {
    const tx = database.transaction(THEME_ASSET_STORE, "readwrite");
    const store = tx.objectStore(THEME_ASSET_STORE);
    const canonical = (await runRequest(store.get(canonicalId))) as ThemeAssetRecord | undefined;
    const canonicalHasContent = Boolean(
      canonical
      && ((canonical.blob instanceof Blob && canonical.blob.size > 0) || canonical.dataUrl),
    );
    if (!canonical || !canonicalHasContent) {
      await runTransactionDone(tx);
      return { deletedCount: 0, freedBytes: 0 };
    }

    let addedRefCount = 0;
    for (const dupId of uniqueDuplicates) {
      const dup = (await runRequest(store.get(dupId))) as ThemeAssetRecord | undefined;
      if (!dup) continue;
      // 再次核对同类型、同哈希，绝不误合并异常记录
      if (
        dup.type !== canonical.type
        || !canonical.contentHash
        || dup.contentHash !== canonical.contentHash
      ) {
        continue;
      }
      const dupBytes = dup.blob instanceof Blob && dup.blob.size > 0
        ? dup.blob.size
        : (typeof dup.dataUrl === "string" ? dup.dataUrl.length : 0);
      addedRefCount += typeof dup.refCount === "number" && dup.refCount >= 1 ? Math.floor(dup.refCount) : 1;
      store.delete(dupId);
      deletedCount += 1;
      freedBytes += dupBytes;
      resolvedThemeRefCache.delete(dupId);
    }

    if (deletedCount > 0) {
      const baseRefCount = typeof canonical.refCount === "number" && canonical.refCount >= 1
        ? Math.floor(canonical.refCount)
        : 1;
      store.put({
        ...canonical,
        refCount: baseRefCount + addedRefCount,
      });
    }
    await runTransactionDone(tx);
  } finally {
    database.close();
  }

  return { deletedCount, freedBytes };
}

export function readThemeProfile(): ThemeProfile {
  if (!hasLocalStorage()) {
    return { ...DEFAULT_THEME_PROFILE };
  }

  const raw = kvGet(THEME_PROFILE_STORAGE_KEY);
  if (!raw) {
    return { ...DEFAULT_THEME_PROFILE };
  }

  try {
    return normalizeThemeProfile(JSON.parse(raw) as unknown);
  } catch {
    kvRemove(THEME_PROFILE_STORAGE_KEY);
    return { ...DEFAULT_THEME_PROFILE };
  }
}

export function writeThemeProfile(profile: ThemeProfile): ThemeProfile {
  const normalized = normalizeThemeProfile({
    ...profile,
    updatedAt: new Date().toISOString()
  });

  if (hasLocalStorage()) {
    kvSet(THEME_PROFILE_STORAGE_KEY, JSON.stringify(normalized));
  }

  return normalized;
}

export function collectThemeAssetIds(profile: ThemeProfile): string[] {
  const iconIds = Object.values(profile.iconSkins).filter((value): value is string => Boolean(value));
  const iconSchemeIds = profile.iconSchemes.flatMap((scheme) =>
    Object.values(scheme.iconSkins).filter((value): value is string => Boolean(value))
  );
  return [
    profile.wallpaperAssetId ?? "",
    profile.fontAssetId ?? "",
    profile.dockSkinAssetId ?? "",
    ...profile.wallpaperLibrary,
    ...iconIds,
    ...iconSchemeIds,
  ].filter(Boolean);
}
