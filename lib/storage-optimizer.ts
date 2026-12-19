"use client";

import { flushAccountStorage } from "./account-storage";
import { chatDb } from "./chat-db";
import { hydrateChatStorage, updateChatMessage } from "./chat-storage";
import { estimateValueBytes } from "./data-management/serializers";
import { FIN_SMS_DEDUP_PREFIX, flushFinanceStorage } from "./finance-storage";
import { compressExistingKvEntries, hydrateKvDb, kvGet, kvKeysWithPrefix, kvRemove, kvSet, registerKvMigration } from "./kv-db";
import { optimizeExistingMediaCacheImages, storeMediaBlob } from "./media-cache-storage";
import { momentsDb } from "./moments-db";
import { hydrateMomentsStorage, updateMomentPost } from "./moments-storage";
import {
  SHOP_ACCOUNT_PREFIX,
  SHOP_CACHE_KEY,
  SHOP_CONFIG_KEY,
  SHOP_GEO_KEY,
  flushShopStorage,
  pruneShopCacheSafely,
} from "./shop-storage";
import { dataUrlToBlobChunked } from "./storage-compression";
import { optimizeExistingThemeAssets, saveThemeAssetFromBlob } from "./theme-storage";

export type StorageOptimizeProgress = {
  stage: "theme" | "media" | "inline" | "cache" | "kv" | "done";
  detail: string;
  percent: number;
};

export type StorageOptimizeResult = {
  startedAt: string;
  finishedAt: string;
  themeMigratedToBlob: number;
  themeImagesCompressed: number;
  themeFreedBytes: number;
  mediaImagesCompressed: number;
  mediaFreedBytes: number;
  inlineImagesExtracted: number;
  inlineFreedBytes: number;
  redundantCacheCleaned?: number;
  redundantCacheFreedBytes?: number;
  kvEntriesCompressed: number;
  kvFreedBytes: number;
  totalFreedBytes: number;
};

export type StorageOptimizeState = {
  lastRunAt?: string;
  lastResult?: StorageOptimizeResult;
  lastError?: string;
};

const OPTIMIZE_STATE_KEY = "ai_phone_storage_optimize_state_v1";
const INLINE_IMAGE_MIN_CHARS = 16 * 1024;

registerKvMigration(OPTIMIZE_STATE_KEY);

let activeOptimization: Promise<StorageOptimizeResult> | null = null;

export function loadStorageOptimizeState(): StorageOptimizeState {
  const raw = kvGet(OPTIMIZE_STATE_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as StorageOptimizeState) : {};
  } catch {
    return {};
  }
}

function saveStorageOptimizeState(state: StorageOptimizeState): void {
  kvSet(OPTIMIZE_STATE_KEY, JSON.stringify(state));
}

function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value >= 10 || idx === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[idx]}`;
}

const SHOP_META_KEYS = new Set<string>([
  SHOP_CACHE_KEY,
  SHOP_GEO_KEY,
  SHOP_CONFIG_KEY,
  "shop:flash_sales",
]);

/**
 * 收集全库受保护的新版商城商品 ID（绝不从 shop:cache 误删）：
 * 1. 所有聊天消息中 shop_product_share 商品卡片引用的 productId；
 * 2. 所有用户/角色购物账户（shop:<id>）购物车、收藏夹与未完结订单引用的 productId。
 */
export async function collectProtectedShopProductIds(): Promise<Set<string>> {
  const protectedIds = new Set<string>();
  await chatDb.messages.each((msg) => {
    const share = msg.mediaData?.shopProductShare as { productId?: unknown } | undefined;
    if (share && typeof share.productId === "string" && share.productId.trim()) {
      protectedIds.add(share.productId.trim());
    }
  }).catch(() => undefined);

  for (const key of kvKeysWithPrefix(SHOP_ACCOUNT_PREFIX)) {
    if (SHOP_META_KEYS.has(key)) continue;
    const raw = kvGet(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as {
        cart?: Array<{ productId?: string }>;
        favoriteProductIds?: string[];
        orders?: Array<{ status?: string; items?: Array<{ productId?: string }> }>;
      };
      for (const item of parsed.cart ?? []) {
        if (typeof item?.productId === "string" && item.productId.trim()) protectedIds.add(item.productId.trim());
      }
      for (const pid of parsed.favoriteProductIds ?? []) {
        if (typeof pid === "string" && pid.trim()) protectedIds.add(pid.trim());
      }
      for (const ord of parsed.orders ?? []) {
        if (ord?.status && !["completed", "canceled", "refunded"].includes(ord.status)) {
          for (const item of ord.items ?? []) {
            if (typeof item?.productId === "string" && item.productId.trim()) protectedIds.add(item.productId.trim());
          }
        }
      }
    } catch { /* ignore */ }
  }
  return protectedIds;
}

function pruneOldSmsDedupPrefix(prefix: string, keepDays = 7): { cleaned: number; freedBytes: number } {
  const cutoffIso = new Date(Date.now() - keepDays * 86_400_000).toISOString().slice(0, 10);
  let cleaned = 0;
  let freedBytes = 0;
  for (const key of kvKeysWithPrefix(prefix)) {
    const raw = kvGet(key);
    if (!raw) continue;
    try {
      const list = JSON.parse(raw) as unknown;
      if (!Array.isArray(list)) continue;
      const kept = list.filter((entry): entry is string => {
        if (typeof entry !== "string") return false;
        const datePart = entry.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return true;
        return datePart >= cutoffIso;
      });
      if (kept.length === list.length) continue;
      cleaned += list.length - kept.length;
      const nextRaw = JSON.stringify(kept);
      freedBytes += Math.max(0, estimateValueBytes(raw) - (kept.length === 0 ? 0 : estimateValueBytes(nextRaw)));
      if (kept.length === 0) kvRemove(key);
      else kvSet(key, nextRaw);
    } catch { /* ignore */ }
  }
  return { cleaned, freedBytes };
}

function pruneExpiredWorldFinanceGuard(keepDays = 7): { cleaned: number; freedBytes: number } {
  const key = "ai_phone_world_finance_guard_v1";
  const raw = kvGet(key);
  if (!raw) return { cleaned: 0, freedBytes: 0 };
  try {
    const parsed = JSON.parse(raw) as {
      buckets?: Record<string, { cumulative?: number; updatedAtMs?: number; lastEventAtMs?: number }>;
      lastGlobalEventAtMs?: number;
      handledEventIds?: string[];
    };
    if (!parsed || typeof parsed !== "object" || !parsed.buckets || typeof parsed.buckets !== "object") {
      return { cleaned: 0, freedBytes: 0 };
    }
    const cutoffMs = Date.now() - keepDays * 86_400_000;
    const nextBuckets: Record<string, { cumulative?: number; updatedAtMs?: number; lastEventAtMs?: number }> = {};
    let cleaned = 0;
    for (const [bKey, bucket] of Object.entries(parsed.buckets)) {
      const updatedMs = Number(bucket?.updatedAtMs ?? bucket?.lastEventAtMs ?? 0);
      const isZero = Math.abs(Number(bucket?.cumulative ?? 0)) < 0.0001;
      if (isZero && Number.isFinite(updatedMs) && updatedMs > 0 && updatedMs < cutoffMs) {
        cleaned += 1;
        continue;
      }
      nextBuckets[bKey] = bucket;
    }
    if (cleaned === 0) return { cleaned: 0, freedBytes: 0 };
    const nextRaw = JSON.stringify({ ...parsed, buckets: nextBuckets });
    kvSet(key, nextRaw);
    return { cleaned, freedBytes: Math.max(0, estimateValueBytes(raw) - estimateValueBytes(nextRaw)) };
  } catch {
    return { cleaned: 0, freedBytes: 0 };
  }
}

async function cleanupSafeRedundantCaches(): Promise<{ cleanedCount: number; freedBytes: number }> {
  let cleanedCount = 0;
  let freedBytes = 0;

  try {
    const protectedProductIds = await collectProtectedShopProductIds();
    const shopPrune = pruneShopCacheSafely({ mode: "expired", protectedProductIds });
    cleanedCount += shopPrune.removedItems;
    freedBytes += shopPrune.freedBytes;
  } catch { /* ignore */ }

  const shopSms = pruneOldSmsDedupPrefix("shop_sms:", 7);
  cleanedCount += shopSms.cleaned;
  freedBytes += shopSms.freedBytes;

  const finSms = pruneOldSmsDedupPrefix(FIN_SMS_DEDUP_PREFIX, 7);
  cleanedCount += finSms.cleaned;
  freedBytes += finSms.freedBytes;

  const guardRes = pruneExpiredWorldFinanceGuard(7);
  cleanedCount += guardRes.cleaned;
  freedBytes += guardRes.freedBytes;

  return { cleanedCount, freedBytes };
}

export function formatStorageOptimizeResult(result: StorageOptimizeResult): string {
  const actions = result.themeMigratedToBlob
    + result.themeImagesCompressed
    + result.mediaImagesCompressed
    + result.inlineImagesExtracted
    + (result.redundantCacheCleaned ?? 0)
    + result.kvEntriesCompressed;
  if (actions === 0 && result.totalFreedBytes === 0) {
    return "当前数据已处于最紧凑状态，无需额外压缩。";
  }
  const parts: string[] = [];
  if (result.themeMigratedToBlob > 0 || result.themeImagesCompressed > 0) {
    parts.push(`主题素材：Blob 迁移 ${result.themeMigratedToBlob}、转 WebP ${result.themeImagesCompressed}`);
  }
  if (result.mediaImagesCompressed > 0) {
    parts.push(`媒体库图片转 WebP ${result.mediaImagesCompressed} 张`);
  }
  if (result.inlineImagesExtracted > 0) {
    parts.push(`聊天/朋友圈内联大图外置 ${result.inlineImagesExtracted} 张`);
  }
  if ((result.redundantCacheCleaned ?? 0) > 0) {
    parts.push(`过期冗余缓存清理 ${result.redundantCacheCleaned} 项`);
  }
  if (result.kvEntriesCompressed > 0) {
    parts.push(`配置与业务记录无损 gzip 压缩 ${result.kvEntriesCompressed} 项`);
  }
  parts.push(`累计节省约 ${formatBytesCompact(result.totalFreedBytes)}`);
  return parts.join("；");
}

function isLargeInlineImage(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= INLINE_IMAGE_MIN_CHARS
    && /^data:image\//i.test(value);
}

async function optimizeInlineImages(
  onProgress?: (done: number, total: number) => void,
): Promise<{ extractedCount: number; freedBytes: number }> {
  await hydrateChatStorage().catch(() => undefined);
  await hydrateMomentsStorage().catch(() => undefined);

  const chatTargetIds: string[] = [];
  await chatDb.messages.each((msg) => {
    if (isLargeInlineImage(msg.mediaUrl)) chatTargetIds.push(msg.id);
  }).catch(() => undefined);

  const momentTargetIds: string[] = [];
  await momentsDb.posts.each((post) => {
    if (isLargeInlineImage(post.photoUrl)) momentTargetIds.push(post.id);
  }).catch(() => undefined);

  const total = chatTargetIds.length + momentTargetIds.length;
  let done = 0;
  let extractedCount = 0;
  let freedBytes = 0;

  for (const msgId of chatTargetIds) {
    done += 1;
    onProgress?.(done, total);
    try {
      const msg = await chatDb.messages.get(msgId);
      if (!msg || !isLargeInlineImage(msg.mediaUrl)) continue;
      const beforeBytes = estimateValueBytes(msg.mediaUrl);
      const blob = dataUrlToBlobChunked(msg.mediaUrl, "image/png");
      if (!blob.size) continue;
      const ref = await storeMediaBlob(blob, blob.type || "image/png", "image");
      const cached = updateChatMessage(msg.id, { mediaUrl: ref });
      await chatDb.messages.put(cached ?? { ...msg, mediaUrl: ref });
      extractedCount += 1;
      // 估算节省（storeMediaBlob 内部已转 WebP 并去重，外置后消息本身省下全部 Base64 字符串）
      freedBytes += Math.max(0, beforeBytes - Math.round(blob.size * 0.45));
    } catch {
      // 单条失败跳过，保持原图不动
    }
    if (done % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  let momentChanged = false;
  for (const postId of momentTargetIds) {
    done += 1;
    onProgress?.(done, total);
    try {
      const post = await momentsDb.posts.get(postId);
      if (!post || !isLargeInlineImage(post.photoUrl)) continue;
      const beforeBytes = estimateValueBytes(post.photoUrl);
      const blob = dataUrlToBlobChunked(post.photoUrl, "image/png");
      if (!blob.size) continue;
      const assetId = await saveThemeAssetFromBlob(blob, "chat_bg");
      const nextUrl = `asset://${assetId}`;
      const updated = updateMomentPost(post.id, { photoUrl: nextUrl });
      if (updated) {
        await momentsDb.posts.put(updated);
      } else {
        await momentsDb.posts.put({ ...post, photoUrl: nextUrl });
      }
      momentChanged = true;
      extractedCount += 1;
      freedBytes += Math.max(0, beforeBytes - Math.round(blob.size * 0.45));
    } catch {
      // 单条失败跳过
    }
    if (done % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }

  if (momentChanged && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("moments-updated"));
  }

  return { extractedCount, freedBytes };
}

/**
 * 全量存量数据无损/保图瘦身：
 * 绝不删除任何聊天记录、图片、主题素材、设置或记忆，仅做格式转换与无损压缩：
 * 1. 主题素材库：Base64 dataUrl → 原生 Blob + 静态图转 WebP + SHA-256 哈希索引
 * 2. 媒体缓存库：静态图转 WebP + SHA-256 哈希索引（保留动图与原 ID）
 * 3. 聊天/朋友圈内联 Base64 大图：转 WebP 外置到媒体库
 * 4. KV 数据库：>= 8KB 明文记录无损 gzip 落盘压缩
 */
export async function runLosslessStorageOptimization(
  onProgress?: (progress: StorageOptimizeProgress) => void,
): Promise<StorageOptimizeResult> {
  if (typeof window === "undefined") {
    const now = new Date().toISOString();
    return {
      startedAt: now,
      finishedAt: now,
      themeMigratedToBlob: 0,
      themeImagesCompressed: 0,
      themeFreedBytes: 0,
      mediaImagesCompressed: 0,
      mediaFreedBytes: 0,
      inlineImagesExtracted: 0,
      inlineFreedBytes: 0,
      kvEntriesCompressed: 0,
      kvFreedBytes: 0,
      totalFreedBytes: 0,
    };
  }
  if (activeOptimization) return activeOptimization;

  activeOptimization = (async () => {
    const startedAt = new Date().toISOString();
    try {
      await hydrateKvDb().catch(() => undefined);

      onProgress?.({ stage: "theme", detail: "正在优化主题素材与壁纸（Base64 → Blob + WebP）…", percent: 5 });
      const themeRes = await optimizeExistingThemeAssets((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "theme",
          detail: `优化主题素材（${done}/${total}）…`,
          percent: Math.round(5 + ratio * 25),
        });
      });

      onProgress?.({ stage: "media", detail: "正在压缩聊天与剧情媒体图片（转 WebP）…", percent: 30 });
      const mediaRes = await optimizeExistingMediaCacheImages((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "media",
          detail: `压缩媒体库图片（${done}/${total}）…`,
          percent: Math.round(30 + ratio * 30),
        });
      });

      onProgress?.({ stage: "inline", detail: "正在外置聊天与朋友圈内联大图…", percent: 60 });
      const inlineRes = await optimizeInlineImages((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "inline",
          detail: `外置内联大图（${done}/${total}）…`,
          percent: Math.round(60 + ratio * 20),
        });
      });

      try {
        flushAccountStorage();
        flushFinanceStorage();
        flushShopStorage();
      } catch { /* ignore flush errors */ }

      onProgress?.({ stage: "cache", detail: "正在清理过期商城/短信去重缓存（保留全部业务与商品卡片）…", percent: 78 });
      const cacheRes = await cleanupSafeRedundantCaches();

      onProgress?.({ stage: "kv", detail: "正在无损 gzip 压缩钱包、金融、购物、世界与情报等记录…", percent: 84 });
      const kvRes = await compressExistingKvEntries((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "kv",
          detail: `无损压缩 KV 数据（${done}/${total}）…`,
          percent: Math.round(84 + ratio * 14),
        });
      }, { minBytes: 2048, maxKeepRatio: 0.85 });

      const totalFreedBytes = themeRes.freedBytes
        + mediaRes.freedBytes
        + inlineRes.freedBytes
        + cacheRes.freedBytes
        + kvRes.freedBytes;

      const result: StorageOptimizeResult = {
        startedAt,
        finishedAt: new Date().toISOString(),
        themeMigratedToBlob: themeRes.migratedToBlob,
        themeImagesCompressed: themeRes.compressedImages,
        themeFreedBytes: themeRes.freedBytes,
        mediaImagesCompressed: mediaRes.compressedCount,
        mediaFreedBytes: mediaRes.freedBytes,
        inlineImagesExtracted: inlineRes.extractedCount,
        inlineFreedBytes: inlineRes.freedBytes,
        redundantCacheCleaned: cacheRes.cleanedCount,
        redundantCacheFreedBytes: cacheRes.freedBytes,
        kvEntriesCompressed: kvRes.compressedCount,
        kvFreedBytes: kvRes.freedBytes,
        totalFreedBytes,
      };

      saveStorageOptimizeState({
        lastRunAt: result.finishedAt,
        lastResult: result,
        lastError: undefined,
      });

      onProgress?.({ stage: "done", detail: "瘦身完成", percent: 100 });
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      saveStorageOptimizeState({
        ...loadStorageOptimizeState(),
        lastRunAt: new Date().toISOString(),
        lastError: message,
      });
      throw error;
    } finally {
      activeOptimization = null;
    }
  })();

  return activeOptimization;
}
