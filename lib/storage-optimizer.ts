"use client";

import { chatDb } from "./chat-db";
import { hydrateChatStorage, updateChatMessage } from "./chat-storage";
import { estimateValueBytes } from "./data-management/serializers";
import { compressExistingKvEntries, hydrateKvDb, kvGet, kvSet, registerKvMigration } from "./kv-db";
import { optimizeExistingMediaCacheImages, storeMediaBlob } from "./media-cache-storage";
import { momentsDb } from "./moments-db";
import { hydrateMomentsStorage, updateMomentPost } from "./moments-storage";
import { dataUrlToBlobChunked } from "./storage-compression";
import { optimizeExistingThemeAssets, saveThemeAssetFromBlob } from "./theme-storage";

export type StorageOptimizeProgress = {
  stage: "theme" | "media" | "inline" | "kv" | "done";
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

export function formatStorageOptimizeResult(result: StorageOptimizeResult): string {
  const actions = result.themeMigratedToBlob
    + result.themeImagesCompressed
    + result.mediaImagesCompressed
    + result.inlineImagesExtracted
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
  if (result.kvEntriesCompressed > 0) {
    parts.push(`配置与记录无损 gzip 压缩 ${result.kvEntriesCompressed} 项`);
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

      onProgress?.({ stage: "kv", detail: "正在无损 gzip 压缩配置与文本记录…", percent: 80 });
      const kvRes = await compressExistingKvEntries((done, total) => {
        const ratio = total > 0 ? done / total : 1;
        onProgress?.({
          stage: "kv",
          detail: `无损压缩 KV 数据（${done}/${total}）…`,
          percent: Math.round(80 + ratio * 18),
        });
      });

      const totalFreedBytes = themeRes.freedBytes
        + mediaRes.freedBytes
        + inlineRes.freedBytes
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
