"use client";

import { flushAccountStorage } from "./account-storage";
import { chatDb } from "./chat-db";
import { hydrateChatStorage, loadChatSessions, saveChatSessions, updateChatMessage } from "./chat-storage";
import { estimateValueBytes } from "./data-management/serializers";
import { FIN_SMS_DEDUP_PREFIX, flushFinanceStorage } from "./finance-storage";
import {
  compressExistingKvEntries,
  hydrateKvDb,
  isKvHydrated,
  kvEstimateDiskBytesByKeys,
  kvGet,
  kvKeysWithPrefix,
  kvRemove,
  kvSet,
  registerKvMigration,
} from "./kv-db";
import { MASCOT_SETTINGS_KEY, loadMascotSettings, saveMascotSettings } from "./mascot-settings";
import { optimizeExistingMediaCacheImages, storeMediaBlob } from "./media-cache-storage";
import {
  ORPHAN_THEME_GRACE_MS,
  cleanupOrphanThemeAssets,
  collectReferencedThemeAssetIds,
} from "./media-maintenance";
import { momentsDb } from "./moments-db";
import { hydrateMomentsStorage, updateMomentPost } from "./moments-storage";
import { MUSIC_BG_EVENT } from "./music-bg";
import { loadReadingBackground, saveReadingBackground } from "./reading-appearance";
import { cleanupLegacyReadingRawFiles } from "./reading-storage";
import {
  REVERSE_PREFIX,
  cleanupOrphanReverseMedia,
  collectReferencedReverseMediaHashes,
  hasActiveReverseLease,
} from "./reverse-phone-storage";
import {
  SHOP_ACCOUNT_PREFIX,
  SHOP_CACHE_KEY,
  SHOP_CONFIG_KEY,
  SHOP_GEO_KEY,
  flushShopStorage,
  pruneShopCacheSafely,
} from "./shop-storage";
import {
  blobToDataUrlSafe,
  compressRasterToWebp,
  dataUrlToBlobChunked,
  estimateKvEntryDiskBytes,
  isAnimatedImageBinary,
  type CompressImageOptions,
} from "./storage-compression";
import {
  listThemeAssetDedupeMetadata,
  optimizeExistingThemeAssets,
  purgeUnreferencedDuplicateThemeAssets,
  saveThemeAssetFromBlob,
  type ThemeAssetDedupeEntry,
} from "./theme-storage";
import type { ThemeAssetType } from "./theme-types";
import { XHS_V2_WORLD_PREFIX, emitXhsV2ScopedUpdate } from "./xiaohongshu-v2-world";

export type StorageOptimizeProgress = {
  stage: "theme" | "theme_dedupe" | "media" | "inline" | "app_deep" | "orphan" | "reverse" | "cache" | "kv" | "done";
  detail: string;
  percent: number;
};

export type StorageOptimizeResult = {
  startedAt: string;
  finishedAt: string;
  themeMigratedToBlob: number;
  themeImagesCompressed: number;
  themeFreedBytes: number;
  themeAssetsDeduplicated?: number;
  themeDedupeFreedBytes?: number;
  mediaImagesCompressed: number;
  mediaFreedBytes: number;
  inlineImagesExtracted: number;
  inlineFreedBytes: number;
  widgetAndPresetImagesExtracted?: number;
  widgetAndPresetFreedBytes?: number;
  orphanThemeAssetsDeleted?: number;
  orphanThemeFreedBytes?: number;
  reverseMediaCompressed?: number;
  reverseMediaFreedBytes?: number;
  reverseOrphanMediaDeleted?: number;
  reverseOrphanMediaFreedBytes?: number;
  reverseExpiredKeysCleaned?: number;
  xhsInlineImagesExtracted?: number;
  xhsInlineFreedBytes?: number;
  readingBgCompressed?: number;
  readingBgFreedBytes?: number;
  readingLegacyRawCleaned?: number;
  readingLegacyRawFreedBytes?: number;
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
    + (result.themeAssetsDeduplicated ?? 0)
    + result.mediaImagesCompressed
    + result.inlineImagesExtracted
    + (result.widgetAndPresetImagesExtracted ?? 0)
    + (result.orphanThemeAssetsDeleted ?? 0)
    + (result.reverseMediaCompressed ?? 0)
    + (result.reverseOrphanMediaDeleted ?? 0)
    + (result.reverseExpiredKeysCleaned ?? 0)
    + (result.xhsInlineImagesExtracted ?? 0)
    + (result.readingBgCompressed ?? 0)
    + (result.readingLegacyRawCleaned ?? 0)
    + (result.redundantCacheCleaned ?? 0)
    + result.kvEntriesCompressed;
  if (actions === 0 && result.totalFreedBytes === 0) {
    return "当前数据已处于最紧凑状态，无需额外压缩。";
  }
  const parts: string[] = [];
  if (result.themeMigratedToBlob > 0 || result.themeImagesCompressed > 0 || (result.themeAssetsDeduplicated ?? 0) > 0) {
    const themeSub: string[] = [];
    if (result.themeMigratedToBlob > 0) themeSub.push(`Blob 迁移 ${result.themeMigratedToBlob}`);
    if (result.themeImagesCompressed > 0) themeSub.push(`转 WebP ${result.themeImagesCompressed}`);
    if ((result.themeAssetsDeduplicated ?? 0) > 0) themeSub.push(`跨 ID 去重合并 ${result.themeAssetsDeduplicated}`);
    parts.push(`主题素材：${themeSub.join("、")}`);
  }
  if (result.mediaImagesCompressed > 0) {
    parts.push(`媒体库图片转 WebP ${result.mediaImagesCompressed} 张`);
  }
  if (result.inlineImagesExtracted > 0) {
    parts.push(`聊天/朋友圈内联大图外置 ${result.inlineImagesExtracted} 张`);
  }
  if ((result.widgetAndPresetImagesExtracted ?? 0) > 0) {
    parts.push(`小组件/预设/桌宠/音乐背景外置去重 ${result.widgetAndPresetImagesExtracted} 张`);
  }
  if ((result.orphanThemeAssetsDeleted ?? 0) > 0) {
    parts.push(`回收闲置孤儿主题素材 ${result.orphanThemeAssetsDeleted} 项`);
  }
  if ((result.reverseMediaCompressed ?? 0) > 0 || (result.reverseOrphanMediaDeleted ?? 0) > 0 || (result.reverseExpiredKeysCleaned ?? 0) > 0) {
    const revSub: string[] = [];
    if ((result.reverseMediaCompressed ?? 0) > 0) revSub.push(`回放图压 WebP ${result.reverseMediaCompressed} 张`);
    if ((result.reverseOrphanMediaDeleted ?? 0) > 0) revSub.push(`孤儿回放图回收 ${result.reverseOrphanMediaDeleted} 张`);
    if ((result.reverseExpiredKeysCleaned ?? 0) > 0) revSub.push(`过期回执/锁 ${result.reverseExpiredKeysCleaned} 项`);
    parts.push(`反查手机：${revSub.join("、")}`);
  }
  if ((result.xhsInlineImagesExtracted ?? 0) > 0) {
    parts.push(`小红书 V2 残留内联图外置 ${result.xhsInlineImagesExtracted} 张`);
  }
  if ((result.readingBgCompressed ?? 0) > 0 || (result.readingLegacyRawCleaned ?? 0) > 0) {
    const readSub: string[] = [];
    if ((result.readingBgCompressed ?? 0) > 0) readSub.push(`背景图转 WebP ${result.readingBgCompressed} 张`);
    if ((result.readingLegacyRawCleaned ?? 0) > 0) readSub.push(`遗留旧表副本 ${result.readingLegacyRawCleaned} 项`);
    parts.push(`阅读：${readSub.join("、")}`);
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

/** 严格跳过 GIF / SVG / APNG 的大体积静态内联图检测（二进制级动图校验另在解码后通过 isAnimatedImageBinary 执行）。 */
function isStaticLargeInlineImage(value: unknown): value is string {
  return isLargeInlineImage(value)
    && !/^data:image\/(?:gif|svg\+xml|apng)/i.test(value);
}

const WIDGETS_KV_KEY = "ai_phone_widgets_v1";
const THEME_PRESETS_KV_KEY = "ai_phone_theme_presets_v1";
const MUSIC_BG_KV_KEY = "music-custom-bg-v1";
const REVERSE_MEDIA_PREFIX = `${REVERSE_PREFIX}media:`;
const REVERSE_XHS_OP_PREFIX = `${REVERSE_PREFIX}xhs_op:`;
const REVERSE_LEASE_PREFIX = `${REVERSE_PREFIX}lease:`;
const REVERSE_XHS_OP_KEEP_MS = 7 * 86_400_000;

/**
 * 将单张静态光栅 data:image/ 转为 WebP 并存入 ai_phone_theme_db_v1（自动 SHA-256 去重）。
 * 严格跳过 GIF / SVG / APNG / 动图 WebP；若解码失败或不是静态光栅图返回 null。
 */
async function extractStaticInlineDataUrlToThemeAsset(
  dataUrl: string,
  assetType: ThemeAssetType,
  compressOptions: CompressImageOptions,
  createdAssetIds: Set<string>,
): Promise<{ assetId: string; ref: string; freedBytes: number } | null> {
  if (!isStaticLargeInlineImage(dataUrl)) return null;
  const beforeBytes = estimateValueBytes(dataUrl);
  const blob = dataUrlToBlobChunked(dataUrl, "image/png");
  if (!blob.size) return null;
  if (await isAnimatedImageBinary(blob)) return null;

  const optimized = await compressRasterToWebp(blob, compressOptions).catch(() => null);
  const finalBlob = optimized?.changed && optimized.blob.size > 0 ? optimized.blob : blob;
  const assetId = await saveThemeAssetFromBlob(finalBlob, assetType);
  const ref = `asset://${assetId}`;
  const isDuplicateInPass = createdAssetIds.has(assetId);
  createdAssetIds.add(assetId);
  const addedBytes = isDuplicateInPass ? 0 : finalBlob.size;
  const freedBytes = Math.max(0, beforeBytes - ref.length - addedBytes);
  return { assetId, ref, freedBytes };
}

/**
 * 阶段 A：扫描桌面小组件、主题预设、桌宠设置、音乐自定义背景中的 >= 16KB 静态内联 Base64 图片，
 * 转 WebP 后通过 saveThemeAssetFromBlob 外置并按 SHA-256 去重，回写短引用 `asset://<id>`。
 */
async function optimizeWidgetPresetMascotMusicImages(
  onProgress?: (detail: string) => void,
): Promise<{ extractedCount: number; freedBytes: number }> {
  let extractedCount = 0;
  let freedBytes = 0;
  const createdAssetIds = new Set<string>();

  // 1. 桌面小组件（ai_phone_widgets_v1）
  onProgress?.("正在扫描桌面小组件内联图片…");
  const widgetsRaw = kvGet(WIDGETS_KV_KEY);
  if (widgetsRaw && widgetsRaw.includes("data:image/")) {
    try {
      const parsed = JSON.parse(widgetsRaw) as unknown;
      if (Array.isArray(parsed)) {
        let changed = false;
        let ops = 0;
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const config = (item as { config?: unknown }).config;
          if (!config || typeof config !== "object" || Array.isArray(config)) continue;
          const record = config as Record<string, unknown>;
          for (const [key, val] of Object.entries(record)) {
            if (!isStaticLargeInlineImage(val)) continue;
            try {
              const res = await extractStaticInlineDataUrlToThemeAsset(
                val,
                "bg",
                { maxSide: 800, quality: 0.84, targetMaxBytes: 350 * 1024 },
                createdAssetIds,
              );
              if (res) {
                record[key] = res.ref;
                changed = true;
                extractedCount += 1;
                freedBytes += res.freedBytes;
              }
            } catch { /* 单张失败保持原图 */ }
            ops += 1;
            if (ops % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
          }
        }
        if (changed) {
          kvSet(WIDGETS_KV_KEY, JSON.stringify(parsed));
        }
      }
    } catch { /* ignore */ }
  }

  // 2. 已保存主题预设（ai_phone_theme_presets_v1）中的小组件内联图（跨预设自动 SHA-256 去重）
  onProgress?.("正在扫描主题预设小组件内联图片…");
  const presetsRaw = kvGet(THEME_PRESETS_KV_KEY);
  if (presetsRaw && presetsRaw.includes("data:image/")) {
    try {
      const parsed = JSON.parse(presetsRaw) as unknown;
      if (Array.isArray(parsed)) {
        let changed = false;
        let ops = 0;
        for (const preset of parsed) {
          if (!preset || typeof preset !== "object") continue;
          const widgets = (preset as { widgets?: unknown }).widgets;
          if (!Array.isArray(widgets)) continue;
          for (const widget of widgets) {
            if (!widget || typeof widget !== "object") continue;
            const config = (widget as { config?: unknown }).config;
            if (!config || typeof config !== "object" || Array.isArray(config)) continue;
            const record = config as Record<string, unknown>;
            for (const [key, val] of Object.entries(record)) {
              if (!isStaticLargeInlineImage(val)) continue;
              try {
                const res = await extractStaticInlineDataUrlToThemeAsset(
                  val,
                  "bg",
                  { maxSide: 800, quality: 0.84, targetMaxBytes: 350 * 1024 },
                  createdAssetIds,
                );
                if (res) {
                  record[key] = res.ref;
                  changed = true;
                  extractedCount += 1;
                  freedBytes += res.freedBytes;
                }
              } catch { /* 单张失败保持原图 */ }
              ops += 1;
              if (ops % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
            }
          }
        }
        if (changed) {
          kvSet(THEME_PRESETS_KV_KEY, JSON.stringify(parsed));
        }
      }
    } catch { /* ignore */ }
  }

  // 3. 桌宠设置（ai_phone_mascot_settings_v1）：仅检查 avatarImage 与 chatBackgroundImage
  onProgress?.("正在扫描桌宠头像与聊天背景…");
  const mascotRaw = kvGet(MASCOT_SETTINGS_KEY);
  if (mascotRaw && mascotRaw.includes("data:image/")) {
    try {
      const settings = loadMascotSettings();
      const next = { ...settings };
      let changed = false;
      if (isStaticLargeInlineImage(next.avatarImage)) {
        const res = await extractStaticInlineDataUrlToThemeAsset(
          next.avatarImage,
          "chat_bg",
          { maxSide: 768, quality: 0.84, targetMaxBytes: 300 * 1024 },
          createdAssetIds,
        ).catch(() => null);
        if (res) {
          next.avatarImage = res.ref;
          changed = true;
          extractedCount += 1;
          freedBytes += res.freedBytes;
        }
      }
      if (isStaticLargeInlineImage(next.chatBackgroundImage)) {
        const res = await extractStaticInlineDataUrlToThemeAsset(
          next.chatBackgroundImage,
          "chat_bg",
          { profile: "wallpaper" },
          createdAssetIds,
        ).catch(() => null);
        if (res) {
          next.chatBackgroundImage = res.ref;
          changed = true;
          extractedCount += 1;
          freedBytes += res.freedBytes;
        }
      }
      if (changed) {
        saveMascotSettings(next);
      }
    } catch { /* ignore */ }
  }

  // 4. 音乐自定义背景（music-custom-bg-v1）：仅检查 image 与 playerImage
  onProgress?.("正在扫描音乐自定义背景图…");
  const musicBgRaw = kvGet(MUSIC_BG_KV_KEY);
  if (musicBgRaw && musicBgRaw.includes("data:image/")) {
    try {
      const parsed = JSON.parse(musicBgRaw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        let changed = false;
        for (const field of ["image", "playerImage"] as const) {
          const val = parsed[field];
          if (!isStaticLargeInlineImage(val)) continue;
          const res = await extractStaticInlineDataUrlToThemeAsset(
            val,
            "bg",
            { maxSide: 1440, quality: 0.82, targetMaxBytes: 600 * 1024 },
            createdAssetIds,
          ).catch(() => null);
          if (res) {
            parsed[field] = res.ref;
            changed = true;
            extractedCount += 1;
            freedBytes += res.freedBytes;
          }
        }
        if (changed) {
          kvSet(MUSIC_BG_KV_KEY, JSON.stringify(parsed));
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent(MUSIC_BG_EVENT));
          }
        }
      }
    } catch { /* ignore */ }
  }

  return { extractedCount, freedBytes };
}

/**
 * 阶段 C：反查手机冻结媒体压缩 + 孤儿回收 + 过期幂等回执/租约锁清理。
 * - 被有效 replay:* 引用的 media:<hash>：静态光栅图按 maxSide=960, quality=0.78 转 WebP，仅缩小 >= 10% 时原地覆写；
 * - 无活跃查岗 lease 时回收无引用孤儿 media:*；
 * - 清理 7 天前 xhs_op:* 幂等回执与已过期 lease:*。
 */
async function optimizeReversePhoneStorage(
  onProgress?: (done: number, total: number) => void,
): Promise<{
  mediaCompressed: number;
  mediaFreedBytes: number;
  orphanMediaDeleted: number;
  orphanMediaFreedBytes: number;
  expiredKeysCleaned: number;
  expiredKeysFreedBytes: number;
}> {
  const referencedHashes = Array.from(collectReferencedReverseMediaHashes());
  let mediaCompressed = 0;
  let mediaFreedBytes = 0;

  const total = referencedHashes.length;
  for (let idx = 0; idx < total; idx += 1) {
    onProgress?.(idx + 1, total);
    const hash = referencedHashes[idx];
    const key = `${REVERSE_MEDIA_PREFIX}${hash}`;
    const raw = kvGet(key);
    if (!raw || !raw.startsWith("data:image/")) continue;
    if (/^data:image\/(?:gif|svg\+xml|apng)/i.test(raw)) continue;

    try {
      const blob = dataUrlToBlobChunked(raw, "image/png");
      if (!blob.size) continue;
      if (await isAnimatedImageBinary(blob)) continue;

      const optimized = await compressRasterToWebp(blob, {
        maxSide: 960,
        quality: 0.78,
        minSavingsRatio: 0.1,
      }).catch(() => null);
      if (!optimized?.changed || !optimized.blob.size) continue;

      const nextDataUrl = await blobToDataUrlSafe(optimized.blob);
      // 仅当 Base64 落盘体积净缩小 >= 10% 时原地覆写，不改 <hash> key
      if (!nextDataUrl || nextDataUrl.length > raw.length * 0.9) continue;

      const beforeBytes = estimateKvEntryDiskBytes({ key, value: raw });
      const afterBytes = estimateKvEntryDiskBytes({ key, value: nextDataUrl });
      kvSet(key, nextDataUrl);
      mediaCompressed += 1;
      mediaFreedBytes += Math.max(0, beforeBytes - afterBytes);
    } catch {
      // 单张失败跳过，原图不动
    }

    if ((idx + 1) % 4 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  // 无活跃 lease 时回收孤儿 media:*
  let orphanMediaDeleted = 0;
  let orphanMediaFreedBytes = 0;
  if (!hasActiveReverseLease()) {
    const orphanRes = await cleanupOrphanReverseMedia().catch(() => ({ deletedCount: 0, freedBytes: 0 }));
    orphanMediaDeleted = orphanRes.deletedCount;
    orphanMediaFreedBytes = orphanRes.freedBytes;
  }

  // 清理超过 7 天的过期 xhs_op:* 与已过期 lease:*
  const now = Date.now();
  const cutoffMs = now - REVERSE_XHS_OP_KEEP_MS;
  const expiredKeys: string[] = [];

  for (const key of kvKeysWithPrefix(REVERSE_XHS_OP_PREFIX)) {
    const raw = kvGet(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { at?: string } | null;
      const ts = parsed?.at ? Date.parse(parsed.at) : Number.NaN;
      if (Number.isFinite(ts) && ts < cutoffMs) {
        expiredKeys.push(key);
      }
    } catch {
      // 无法解析的损坏回执不冒进删除
    }
  }

  for (const key of kvKeysWithPrefix(REVERSE_LEASE_PREFIX)) {
    const raw = kvGet(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as { until?: number } | null;
      if (!parsed || (typeof parsed.until === "number" && parsed.until < now)) {
        expiredKeys.push(key);
      }
    } catch {
      expiredKeys.push(key);
    }
  }

  let expiredKeysFreedBytes = 0;
  if (expiredKeys.length > 0) {
    const diskMap = await kvEstimateDiskBytesByKeys(expiredKeys).catch(() => new Map<string, number>());
    for (const key of expiredKeys) {
      expiredKeysFreedBytes += diskMap.get(key) ?? estimateKvEntryDiskBytes({ key, value: kvGet(key) ?? "" });
      kvRemove(key);
    }
  }

  return {
    mediaCompressed,
    mediaFreedBytes,
    orphanMediaDeleted,
    orphanMediaFreedBytes,
    expiredKeysCleaned: expiredKeys.length,
    expiredKeysFreedBytes,
  };
}

/**
 * 阶段 D1：小红书 V2 世界共享池残留内联图外置瘦身。
 * 严格约束：
 * - 仅扫 `xhs:v2:world:<worldId>:accounts`（`account.avatar` 静态大图 → `avatarAssetId` + 清空 `avatar`，三类账号渲染器均已支持）
 *   与 `xhs:v2:world:<worldId>:content`（仅修正误存 `data:image/` 的 `note.imageAssetId` / `note.imageAssetIds` 为纯 `assetId`）；
 * - 绝不删除 V1 旧键 `ai_phone_xiaohongshu_state_v1` 与旧单用户桶（策略 A）；
 * - 绝不触碰 `xhs:v2:<uid>:economy` 资金账本。
 */
async function optimizeXiaohongshuV2InlineImages(): Promise<{ extractedCount: number; freedBytes: number }> {
  let extractedCount = 0;
  let freedBytes = 0;
  const createdAssetIds = new Set<string>();
  const touchedWorldIds = new Set<string>();

  const worldKeys = kvKeysWithPrefix(XHS_V2_WORLD_PREFIX);
  let ops = 0;

  for (const key of worldKeys) {
    const suffixMatch = /^xhs:v2:world:([^:]+):(accounts|content)$/.exec(key);
    if (!suffixMatch) continue;
    const [, worldviewId, bucketKind] = suffixMatch;
    const raw = kvGet(key);
    if (!raw || !raw.includes("data:image/")) continue;

    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object") continue;

      if (bucketKind === "accounts") {
        const accounts = parsed.accounts;
        if (!accounts || typeof accounts !== "object" || Array.isArray(accounts)) continue;
        let changed = false;
        for (const acc of Object.values(accounts as Record<string, Record<string, unknown>>)) {
          if (!acc || typeof acc !== "object") continue;
          if (typeof acc.avatarAssetId === "string" && acc.avatarAssetId.trim()) continue;
          if (!isStaticLargeInlineImage(acc.avatar)) continue;
          const res = await extractStaticInlineDataUrlToThemeAsset(
            acc.avatar,
            "chat_bg",
            { maxSide: 512, quality: 0.84, targetMaxBytes: 240 * 1024 },
            createdAssetIds,
          ).catch(() => null);
          if (res) {
            acc.avatarAssetId = res.assetId;
            acc.avatar = "";
            changed = true;
            extractedCount += 1;
            freedBytes += res.freedBytes;
          }
          ops += 1;
          if (ops % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (changed) {
          parsed.updatedAt = new Date().toISOString();
          kvSet(key, JSON.stringify(parsed));
          touchedWorldIds.add(worldviewId);
        }
      } else if (bucketKind === "content") {
        const notes = parsed.notes;
        if (!Array.isArray(notes)) continue;
        let changed = false;
        for (const note of notes as Array<Record<string, unknown>>) {
          if (!note || typeof note !== "object") continue;
          if (isStaticLargeInlineImage(note.imageAssetId)) {
            const res = await extractStaticInlineDataUrlToThemeAsset(
              note.imageAssetId,
              "chat_bg",
              { profile: "content" },
              createdAssetIds,
            ).catch(() => null);
            if (res) {
              note.imageAssetId = res.assetId;
              changed = true;
              extractedCount += 1;
              freedBytes += res.freedBytes;
            }
            ops += 1;
            if (ops % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
          }
          if (Array.isArray(note.imageAssetIds)) {
            const ids = note.imageAssetIds as unknown[];
            for (let i = 0; i < ids.length; i += 1) {
              const item = ids[i];
              if (!isStaticLargeInlineImage(item)) continue;
              const res = await extractStaticInlineDataUrlToThemeAsset(
                item,
                "chat_bg",
                { profile: "content" },
                createdAssetIds,
              ).catch(() => null);
              if (res) {
                ids[i] = res.assetId;
                changed = true;
                extractedCount += 1;
                freedBytes += res.freedBytes;
              }
              ops += 1;
              if (ops % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
            }
          }
        }
        if (changed) {
          parsed.updatedAt = new Date().toISOString();
          kvSet(key, JSON.stringify(parsed));
          touchedWorldIds.add(worldviewId);
        }
      }
    } catch { /* 单桶失败跳过 */ }
  }

  for (const worldviewId of touchedWorldIds) {
    emitXhsV2ScopedUpdate({ scope: "world", worldviewId });
  }

  return { extractedCount, freedBytes };
}

/**
 * 阶段 D2：阅读深度瘦身。
 * - 将 `reading-appearance-assets` 中的 `shared-background`（非动图）转 WebP 瘦身（保留原长宽比与透明通道）；
 * - 安全清理已无对应 PDF 书或与 `reading-raw-files` 重复的遗留 `reading-db.rawFiles`。
 */
async function optimizeReadingStorage(): Promise<{
  bgCompressed: number;
  bgFreedBytes: number;
  legacyRawCleaned: number;
  legacyRawFreedBytes: number;
}> {
  let bgCompressed = 0;
  let bgFreedBytes = 0;

  try {
    const bgBlob = await loadReadingBackground();
    if (bgBlob && bgBlob.size > 0) {
      const mime = (bgBlob.type || "").toLowerCase();
      const isStaticRaster = mime.startsWith("image/")
        && mime !== "image/gif"
        && mime !== "image/svg+xml"
        && mime !== "image/apng"
        && !(await isAnimatedImageBinary(bgBlob));
      if (isStaticRaster) {
        const optimized = await compressRasterToWebp(bgBlob, {
          profile: "wallpaper",
          minSavingsRatio: 0.08,
        }).catch(() => null);
        if (optimized?.changed && optimized.blob.size > 0 && optimized.blob.size < bgBlob.size) {
          await saveReadingBackground(optimized.blob);
          bgCompressed = 1;
          bgFreedBytes = Math.max(0, bgBlob.size - optimized.blob.size);
        }
      }
    }
  } catch { /* ignore */ }

  const legacyRes = await cleanupLegacyReadingRawFiles().catch(() => ({ cleanedCount: 0, freedBytes: 0 }));

  return {
    bgCompressed,
    bgFreedBytes,
    legacyRawCleaned: legacyRes.cleanedCount,
    legacyRawFreedBytes: legacyRes.freedBytes,
  };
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
      if (!msg || !isStaticLargeInlineImage(msg.mediaUrl)) continue;
      const beforeBytes = estimateValueBytes(msg.mediaUrl);
      const blob = dataUrlToBlobChunked(msg.mediaUrl, "image/png");
      if (!blob.size || (await isAnimatedImageBinary(blob))) continue;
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
      if (!post || !isStaticLargeInlineImage(post.photoUrl)) continue;
      const beforeBytes = estimateValueBytes(post.photoUrl);
      const blob = dataUrlToBlobChunked(post.photoUrl, "image/png");
      if (!blob.size || (await isAnimatedImageBinary(blob))) continue;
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

/** 允许存量跨 ID 内容去重合并的安全主题素材类型（保守跳过 facing_media 与未知类型）。 */
const SAFE_DEDUPE_THEME_ASSET_TYPES = new Set<ThemeAssetType>([
  "wallpaper",
  "icon_skin",
  "dock_skin",
  "font",
  "bg",
  "sticker",
  "vn_scene",
  "vn_sprite",
  "chat_bg",
]);

/** 支持安全重指向主题素材 ID 的白名单 KV 键（严禁触碰资金账本与核心安全配置）。 */
const THEME_ASSET_REWRITE_KV_KEYS = [
  "ai_phone_theme_profile_v1",
  "ai_phone_theme_presets_v1",
  "ai_phone_widgets_v1",
  "ai_phone_diy_templates_v1",
  "ai_phone_sticker_packs_v1",
  "ai_phone_vn_scenes_v1",
  "ai_phone_vn_sprites_v1",
  "ai_phone_mascot_settings_v1",
  "music-custom-bg-v1",
  "moments_cover_asset_v1",
  "moments_cover_asset_id",
  "moments_identity_profiles_v1",
  "ai_phone_bg_items_v1",
  "ai_phone_diary_entry_font_asset_v1",
] as const;

const EMBEDDED_ASSET_REF_RE = /(asset|theme-asset):\/\/([A-Za-z0-9_-]+)/gi;

function rewriteThemeAssetIdString(
  raw: string,
  remap: Map<string, string>,
): { value: string; changed: boolean } {
  if (!raw || raw.startsWith("data:")) return { value: raw, changed: false };
  const exact = remap.get(raw);
  if (exact) return { value: exact, changed: true };
  if (!raw.includes("://")) return { value: raw, changed: false };
  let changed = false;
  EMBEDDED_ASSET_REF_RE.lastIndex = 0;
  const next = raw.replace(EMBEDDED_ASSET_REF_RE, (full, scheme: string, id: string) => {
    const mapped = remap.get(id);
    if (!mapped) return full;
    changed = true;
    return `${scheme}://${mapped}`;
  });
  return { value: next, changed };
}

function rewriteThemeAssetRefsDeep(
  value: unknown,
  remap: Map<string, string>,
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    return rewriteThemeAssetIdString(value, remap);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const res = rewriteThemeAssetRefsDeep(item, remap);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const res = rewriteThemeAssetRefsDeep(v, remap);
      if (res.changed) changed = true;
      out[k] = res.value;
    }
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

/**
 * 存量主题素材跨 ID 无损去重（双保险门禁）：
 * 1. 仅按 `(type, contentHash, bytes)` 合并安全白名单类型内完全一致的重复 Blob，保守跳过 `facing_media` 等不确定类型；
 * 2. 精准重指向白名单 KV（含当前主题配置、全部已保存主题预设、小组件、表情包图集、漫卷素材、小红书 V2 世界池等）
 *    与白名单 IDB（朋友圈帖子、聊天消息与聊天会话背景）；
 * 3. 物理删除前执行全库二次零引用复扫（涵盖全部 KV、localStorage 与全部 IDB 含收藏夹与自定义 CSS），
 *    只删除确认全库 0 引用的重复 ID，任何仍有残留引用的重复 ID 保守跳过，确保零裂图。
 */
async function deduplicateExistingThemeAssets(
  onProgress?: (detail: string) => void,
): Promise<{ deduplicatedCount: number; freedBytes: number }> {
  if (typeof window === "undefined") return { deduplicatedCount: 0, freedBytes: 0 };
  await hydrateKvDb().catch(() => undefined);
  if (!isKvHydrated()) return { deduplicatedCount: 0, freedBytes: 0 };

  onProgress?.("正在扫描存量主题素材的 SHA-256 重复副本…");
  const entries = await listThemeAssetDedupeMetadata().catch(() => [] as ThemeAssetDedupeEntry[]);
  if (entries.length < 2) return { deduplicatedCount: 0, freedBytes: 0 };

  const groups = new Map<string, ThemeAssetDedupeEntry[]>();
  for (const entry of entries) {
    if (!SAFE_DEDUPE_THEME_ASSET_TYPES.has(entry.type)) continue;
    const groupKey = `${entry.type}\0${entry.contentHash}\0${entry.bytes}`;
    const bucket = groups.get(groupKey);
    if (bucket) bucket.push(entry);
    else groups.set(groupKey, [entry]);
  }

  const remap = new Map<string, string>();
  const duplicatesByCanonical = new Map<string, string[]>();
  const allCandidateIds = new Set<string>();

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => {
      if (b.refCount !== a.refCount) return b.refCount - a.refCount;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt.localeCompare(b.updatedAt);
      return a.id.localeCompare(b.id);
    });
    const canonical = group[0];
    const dups = group.slice(1).map((item) => item.id);
    if (dups.length === 0) continue;
    allCandidateIds.add(canonical.id);
    duplicatesByCanonical.set(canonical.id, dups);
    for (const dupId of dups) {
      remap.set(dupId, canonical.id);
      allCandidateIds.add(dupId);
    }
  }

  if (remap.size === 0) return { deduplicatedCount: 0, freedBytes: 0 };

  onProgress?.(`发现 ${remap.size} 项重复素材，正在安全重指向引用…`);

  // 1) 重指向白名单 KV 键（含全部已保存主题预设、桌面配置、小组件、表情包、漫卷、桌宠、音乐背景等）
  let musicBgTouched = false;
  for (const key of THEME_ASSET_REWRITE_KV_KEYS) {
    const raw = kvGet(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const rewritten = rewriteThemeAssetRefsDeep(parsed, remap);
      if (!rewritten.changed) continue;
      let finalValue = rewritten.value;
      // 主题配置壁纸库重指向后去重，防止出现重复壁纸缩略项
      if (key === "ai_phone_theme_profile_v1" && finalValue && typeof finalValue === "object" && !Array.isArray(finalValue)) {
        const profile = finalValue as Record<string, unknown>;
        if (Array.isArray(profile.wallpaperLibrary)) {
          profile.wallpaperLibrary = Array.from(new Set(profile.wallpaperLibrary.filter((v): v is string => typeof v === "string" && v.length > 0)));
        }
        finalValue = profile;
      }
      kvSet(key, JSON.stringify(finalValue));
      if (key === MUSIC_BG_KV_KEY) musicBgTouched = true;
    } catch {
      const rewrittenStr = rewriteThemeAssetIdString(raw, remap);
      if (rewrittenStr.changed) {
        kvSet(key, rewrittenStr.value);
        if (key === MUSIC_BG_KV_KEY) musicBgTouched = true;
      }
    }
  }
  if (musicBgTouched) {
    window.dispatchEvent(new CustomEvent(MUSIC_BG_EVENT));
  }

  // 2) 重指向小红书 V2 世界共享池（仅 accounts / content / live，严禁触碰 economy 与私有桶）
  const touchedXhsWorlds = new Set<string>();
  for (const key of kvKeysWithPrefix(XHS_V2_WORLD_PREFIX)) {
    const match = /^xhs:v2:world:([^:]+):(accounts|content|live)$/.exec(key);
    if (!match) continue;
    const [, worldviewId] = match;
    const raw = kvGet(key);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      const rewritten = rewriteThemeAssetRefsDeep(parsed, remap);
      if (!rewritten.changed) continue;
      kvSet(key, JSON.stringify(rewritten.value));
      touchedXhsWorlds.add(worldviewId);
    } catch { /* ignore */ }
  }
  if (touchedXhsWorlds.size > 0) {
    for (const worldviewId of touchedXhsWorlds) {
      emitXhsV2ScopedUpdate({ scope: "world", worldviewId });
    }
    window.dispatchEvent(new CustomEvent("xiaohongshu-updated"));
  }

  // 3) 重指向朋友圈帖子配图（同步内存缓存 + IDB）
  await hydrateMomentsStorage().catch(() => undefined);
  let momentsTouched = false;
  const momentPosts = await momentsDb.posts.toArray().catch(() => []);
  for (const post of momentPosts) {
    if (!post.photoUrl) continue;
    const rewritten = rewriteThemeAssetIdString(post.photoUrl, remap);
    if (!rewritten.changed) continue;
    const updated = updateMomentPost(post.id, { photoUrl: rewritten.value });
    await momentsDb.posts.put(updated ?? { ...post, photoUrl: rewritten.value }).catch(() => undefined);
    momentsTouched = true;
  }
  if (momentsTouched) {
    window.dispatchEvent(new CustomEvent("moments-updated"));
  }

  // 4) 重指向聊天会话背景与聊天消息内的小红书分享图/配图引用（同步内存缓存 + IDB）
  await hydrateChatStorage().catch(() => undefined);
  try {
    const sessions = loadChatSessions();
    let sessionsChanged = false;
    const nextSessions = sessions.map((session) => {
      let sChanged = false;
      const next = { ...session };
      for (const field of ["backgroundImage", "videoBackground", "voiceBackground"] as const) {
        const val = next[field];
        if (typeof val !== "string" || !val) continue;
        const rewritten = rewriteThemeAssetIdString(val, remap);
        if (rewritten.changed) {
          next[field] = rewritten.value;
          sChanged = true;
        }
      }
      if (next.groupVideoBackgrounds && typeof next.groupVideoBackgrounds === "object") {
        let mapChanged = false;
        const nextMap: Record<string, string> = {};
        for (const [k, v] of Object.entries(next.groupVideoBackgrounds)) {
          const rewritten = rewriteThemeAssetIdString(v, remap);
          if (rewritten.changed) mapChanged = true;
          nextMap[k] = rewritten.value;
        }
        if (mapChanged) {
          next.groupVideoBackgrounds = nextMap;
          sChanged = true;
        }
      }
      if (sChanged) sessionsChanged = true;
      return sChanged ? next : session;
    });
    if (sessionsChanged) {
      saveChatSessions(nextSessions);
    }
  } catch { /* ignore */ }

  const chatMsgPatchIds: Array<{ id: string; mediaUrl?: string; xhsAssetId?: string }> = [];
  await chatDb.messages.each((msg) => {
    const urlRes = typeof msg.mediaUrl === "string"
      ? rewriteThemeAssetIdString(msg.mediaUrl, remap)
      : { value: "", changed: false };
    const xhsRaw = msg.mediaData?.xiaohongshuImageAssetId;
    const xhsRes = typeof xhsRaw === "string"
      ? rewriteThemeAssetIdString(xhsRaw, remap)
      : { value: "", changed: false };
    if (urlRes.changed || xhsRes.changed) {
      chatMsgPatchIds.push({
        id: msg.id,
        ...(urlRes.changed ? { mediaUrl: urlRes.value } : {}),
        ...(xhsRes.changed ? { xhsAssetId: xhsRes.value } : {}),
      });
    }
  }).catch(() => undefined);

  for (const patch of chatMsgPatchIds) {
    const msg = await chatDb.messages.get(patch.id).catch(() => undefined);
    if (!msg) continue;
    const nextPatch: { mediaUrl?: string; mediaData?: typeof msg.mediaData } = {};
    if (patch.mediaUrl !== undefined) nextPatch.mediaUrl = patch.mediaUrl;
    if (patch.xhsAssetId !== undefined) {
      nextPatch.mediaData = {
        ...msg.mediaData,
        xiaohongshuImageAssetId: patch.xhsAssetId,
      };
    }
    const cached = updateChatMessage(msg.id, nextPatch);
    await chatDb.messages.put(cached ?? { ...msg, ...nextPatch }).catch(() => undefined);
  }

  // 5) 黄金安全门禁：全库二次零引用复扫（覆盖收藏夹、自定义 CSS、遗留键与全部 IDB）
  onProgress?.("正在全库二次复扫核验引用安全性…");
  const stillReferenced = await collectReferencedThemeAssetIds(allCandidateIds).catch(() => null);
  if (!stillReferenced || stillReferenced.size === 0) {
    // 理智检查失败时绝不执行任何物理删除
    return { deduplicatedCount: 0, freedBytes: 0 };
  }

  let deduplicatedCount = 0;
  let freedBytes = 0;
  for (const [canonicalId, dupIds] of duplicatesByCanonical.entries()) {
    const safeToDelete = dupIds.filter((dupId) => !stillReferenced.has(dupId));
    if (safeToDelete.length === 0) continue;
    const res = await purgeUnreferencedDuplicateThemeAssets(canonicalId, safeToDelete).catch(() => ({
      deletedCount: 0,
      freedBytes: 0,
    }));
    deduplicatedCount += res.deletedCount;
    freedBytes += res.freedBytes;
  }

  return { deduplicatedCount, freedBytes };
}

/**
 * 全量存量数据无损/保图瘦身：
 * 绝不删除任何正在使用的聊天记录、图片、主题预设、资金账本、小红书历史回滚副本或记忆：
 * 1. 主题素材库：Base64 dataUrl → 原生 Blob + 静态图转 WebP + SHA-256 哈希索引
 * 2. 媒体缓存库：静态图转 WebP + SHA-256 哈希索引（保留动图与原 ID）
 * 3. 内联大图外置与去重：聊天/朋友圈 + 桌面小组件/主题预设/桌宠/音乐自定义背景静态图转 WebP 外置去重
 * 4. 小红书 V2 & 阅读深度瘦身：世界池残留静态内联图外置、阅读背景转 WebP、安全清理遗留 reading-db.rawFiles
 * 5. 主题孤儿素材安全回收：强制 24 小时宽限期 + referenced.size > 0 理智校验 + 全量主题预设保护
 * 6. 反查手机回放媒体优化：有效冻结图转 WebP（maxSide=960, quality=0.78，仅缩小 >= 10% 覆写）、无活跃租约时回收孤儿 media:*、清理过期 xhs_op:* 与 lease:*
 * 7. 过期冗余缓存清理：过期商城浏览缓存、7 天前短信去重索引、7 天前归零金融守卫
 * 8. KV 数据库：>= 2KB 明文记录无损 gzip 落盘压缩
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
      themeAssetsDeduplicated: 0,
      themeDedupeFreedBytes: 0,
      mediaImagesCompressed: 0,
      mediaFreedBytes: 0,
      inlineImagesExtracted: 0,
      inlineFreedBytes: 0,
      widgetAndPresetImagesExtracted: 0,
      widgetAndPresetFreedBytes: 0,
      orphanThemeAssetsDeleted: 0,
      orphanThemeFreedBytes: 0,
      reverseMediaCompressed: 0,
      reverseMediaFreedBytes: 0,
      reverseOrphanMediaDeleted: 0,
      reverseOrphanMediaFreedBytes: 0,
      reverseExpiredKeysCleaned: 0,
      xhsInlineImagesExtracted: 0,
      xhsInlineFreedBytes: 0,
      readingBgCompressed: 0,
      readingBgFreedBytes: 0,
      readingLegacyRawCleaned: 0,
      readingLegacyRawFreedBytes: 0,
      redundantCacheCleaned: 0,
      redundantCacheFreedBytes: 0,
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
          percent: Math.round(5 + ratio * 17),
        });
      });

      onProgress?.({ stage: "media", detail: "正在压缩聊天与剧情媒体图片（转 WebP）…", percent: 22 });
      const mediaRes = await optimizeExistingMediaCacheImages((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "media",
          detail: `压缩媒体库图片（${done}/${total}）…`,
          percent: Math.round(22 + ratio * 16),
        });
      });

      onProgress?.({ stage: "inline", detail: "正在外置聊天与朋友圈内联大图…", percent: 38 });
      const inlineRes = await optimizeInlineImages((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "inline",
          detail: `外置聊天/朋友圈大图（${done}/${total}）…`,
          percent: Math.round(38 + ratio * 10),
        });
      });

      onProgress?.({ stage: "inline", detail: "正在外置并去重小组件、主题预设、桌宠与音乐背景图…", percent: 48 });
      const widgetPresetRes = await optimizeWidgetPresetMascotMusicImages((detail) => {
        onProgress?.({ stage: "inline", detail, percent: 52 });
      });

      onProgress?.({ stage: "app_deep", detail: "正在深度瘦身小红书 V2 残留内联图与阅读外观/旧表…", percent: 56 });
      const xhsRes = await optimizeXiaohongshuV2InlineImages();
      onProgress?.({ stage: "app_deep", detail: "正在优化阅读背景图与遗留旧表副本…", percent: 62 });
      const readingRes = await optimizeReadingStorage();

      // 阶段 A2：存量主题素材跨 ID 内容去重（同类型同 SHA-256 引用重指向 + 全库二次零引用复扫门禁）
      onProgress?.({ stage: "theme_dedupe", detail: "正在安全合并存量完全相同的重复主题素材…", percent: 65 });
      const themeDedupeRes = await deduplicateExistingThemeAssets((detail) => {
        onProgress?.({ stage: "theme_dedupe", detail, percent: 67 });
      }).catch(() => ({ deduplicatedCount: 0, freedBytes: 0 }));

      // 阶段 B：必须在全部内联图外置与跨 ID 去重写回 KV 之后执行，确保所有有效 asset://<id> 全部在引用扫描保护范围内
      onProgress?.({ stage: "orphan", detail: "正在安全回收确定无引用的闲置主题孤儿素材（保护全部预设）…", percent: 70 });
      const orphanThemeRes = await cleanupOrphanThemeAssets({ minAgeMs: ORPHAN_THEME_GRACE_MS }).catch(() => ({
        deletedAssets: 0,
        freedBytes: 0,
      }));

      // 阶段 C：反查手机回放媒体 WebP 压缩 + 孤儿回收 + 过期键清理
      onProgress?.({ stage: "reverse", detail: "正在压缩反查手机回放冻结图片并回收孤儿资源…", percent: 74 });
      const reverseRes = await optimizeReversePhoneStorage((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "reverse",
          detail: `优化反查手机回放媒体（${done}/${total}）…`,
          percent: Math.round(74 + ratio * 10),
        });
      });

      try {
        flushAccountStorage();
        flushFinanceStorage();
        flushShopStorage();
      } catch { /* ignore flush errors */ }

      onProgress?.({ stage: "cache", detail: "正在清理过期商城/短信去重缓存（保留全部业务与商品卡片）…", percent: 84 });
      const cacheRes = await cleanupSafeRedundantCaches();

      onProgress?.({ stage: "kv", detail: "正在无损 gzip 压缩小红书、钱包、金融、购物、世界与情报等记录…", percent: 88 });
      const kvRes = await compressExistingKvEntries((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "kv",
          detail: `无损压缩 KV 数据（${done}/${total}）…`,
          percent: Math.round(88 + ratio * 10),
        });
      }, { minBytes: 2048, maxKeepRatio: 0.85 });

      const totalFreedBytes = themeRes.freedBytes
        + themeDedupeRes.freedBytes
        + mediaRes.freedBytes
        + inlineRes.freedBytes
        + widgetPresetRes.freedBytes
        + orphanThemeRes.freedBytes
        + reverseRes.mediaFreedBytes
        + reverseRes.orphanMediaFreedBytes
        + reverseRes.expiredKeysFreedBytes
        + xhsRes.freedBytes
        + readingRes.bgFreedBytes
        + readingRes.legacyRawFreedBytes
        + cacheRes.freedBytes
        + kvRes.freedBytes;

      const result: StorageOptimizeResult = {
        startedAt,
        finishedAt: new Date().toISOString(),
        themeMigratedToBlob: themeRes.migratedToBlob,
        themeImagesCompressed: themeRes.compressedImages,
        themeFreedBytes: themeRes.freedBytes,
        themeAssetsDeduplicated: themeDedupeRes.deduplicatedCount,
        themeDedupeFreedBytes: themeDedupeRes.freedBytes,
        mediaImagesCompressed: mediaRes.compressedCount,
        mediaFreedBytes: mediaRes.freedBytes,
        inlineImagesExtracted: inlineRes.extractedCount,
        inlineFreedBytes: inlineRes.freedBytes,
        widgetAndPresetImagesExtracted: widgetPresetRes.extractedCount,
        widgetAndPresetFreedBytes: widgetPresetRes.freedBytes,
        orphanThemeAssetsDeleted: orphanThemeRes.deletedAssets,
        orphanThemeFreedBytes: orphanThemeRes.freedBytes,
        reverseMediaCompressed: reverseRes.mediaCompressed,
        reverseMediaFreedBytes: reverseRes.mediaFreedBytes,
        reverseOrphanMediaDeleted: reverseRes.orphanMediaDeleted,
        reverseOrphanMediaFreedBytes: reverseRes.orphanMediaFreedBytes,
        reverseExpiredKeysCleaned: reverseRes.expiredKeysCleaned,
        xhsInlineImagesExtracted: xhsRes.extractedCount,
        xhsInlineFreedBytes: xhsRes.freedBytes,
        readingBgCompressed: readingRes.bgCompressed,
        readingBgFreedBytes: readingRes.bgFreedBytes,
        readingLegacyRawCleaned: readingRes.legacyRawCleaned,
        readingLegacyRawFreedBytes: readingRes.legacyRawFreedBytes,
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
