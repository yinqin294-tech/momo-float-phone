// lib/short-term-memory-snapshot.ts
// High-level async snapshot utilities to preserve every app's short-term memory
// into the independent short-term memory store before bulk cleanup.

import { loadCharacters } from "./character-storage";
import { hydrateChatStorage } from "./chat-storage";
import { hydrateMomentsStorage } from "./moments-storage";
import { hydrateStoryStorage } from "./story-storage";
import { hydrateVnStorage } from "./vn-storage";
import { hydrateMapStorage } from "./map-storage";
import { hydrateCheckPhoneStorage } from "./checkphone-storage";
import { loadNativeTimelineAsync } from "./short-term-assembler";
import { getLastSummarizedTimestamp, loadMemoryConfig } from "./memory-storage";
import { persistShortMemoryChanges, preserveShortMemories, pruneSummarizedShortTermSnapshots } from "./short-term-memory-records";

async function hydrateAllTimelineSources(): Promise<void> {
  await Promise.allSettled([
    hydrateChatStorage(),
    hydrateMomentsStorage(),
    hydrateStoryStorage(),
    hydrateVnStorage(),
    hydrateMapStorage(),
    hydrateCheckPhoneStorage(),
  ]);
}

export type PreserveCharacterShortTermResult = {
  characterId: string;
  savedCount: number;
  totalTimeline: number;
};

export type PreserveAllShortTermResult = {
  characterCount: number;
  savedCount: number;
  totalTimeline: number;
};

/**
 * 将单个角色在全部软件中当前存在的短期记忆沉淀为独立纯文本副本并持久落库。
 */
export async function preserveAllShortTermMemoriesForCharacter(
  characterId: string,
): Promise<PreserveCharacterShortTermResult> {
  if (!characterId) return { characterId, savedCount: 0, totalTimeline: 0 };
  await hydrateAllTimelineSources();
  const timeline = await loadNativeTimelineAsync(characterId);
  const savedCount = preserveShortMemories(characterId, timeline);
  if (savedCount > 0) {
    await persistShortMemoryChanges(characterId);
  }
  return {
    characterId,
    savedCount,
    totalTimeline: timeline.length,
  };
}

/**
 * 将全部角色在所有软件中的短期记忆批量沉淀为独立纯文本副本并持久落库。
 */
export async function preserveAllShortTermMemoriesForAllCharacters(
  onProgress?: (done: number, total: number) => void,
): Promise<PreserveAllShortTermResult> {
  await hydrateAllTimelineSources();
  const characters = loadCharacters();
  let savedCount = 0;
  let totalTimeline = 0;

  for (let i = 0; i < characters.length; i++) {
    const characterId = characters[i].id;
    const timeline = await loadNativeTimelineAsync(characterId);
    const saved = preserveShortMemories(characterId, timeline);
    if (saved > 0) {
      await persistShortMemoryChanges(characterId);
    }
    savedCount += saved;
    totalTimeline += timeline.length;
    onProgress?.(i + 1, characters.length);
  }

  return {
    characterCount: characters.length,
    savedCount,
    totalTimeline,
  };
}

export type PruneAllShortTermResult = {
  characterCount: number;
  removedCount: number;
  freedBytes: number;
  keepRecentCount: number;
};

/**
 * 清理所有角色已经总结进长期记忆、且不在最近保留条数内的陈年短期记忆保底快照。
 * 绝不删除长期记忆、核心记忆或任何向量（embedding）数据。
 */
export async function pruneAllSummarizedShortTermSnapshots(
  keepRecentCount?: number,
): Promise<PruneAllShortTermResult> {
  const effectiveKeep = keepRecentCount ?? loadMemoryConfig().shortTermSnapshotKeepRecent ?? 200;
  const characters = loadCharacters();
  let removedCount = 0;
  let freedBytes = 0;

  for (const char of characters) {
    const lastSummarized = getLastSummarizedTimestamp(char.id);
    if (!lastSummarized) continue;
    const res = pruneSummarizedShortTermSnapshots(char.id, lastSummarized, effectiveKeep);
    if (res.removedCount > 0) {
      removedCount += res.removedCount;
      freedBytes += res.freedBytes;
      await persistShortMemoryChanges(char.id).catch(() => {});
    }
  }

  return {
    characterCount: characters.length,
    removedCount,
    freedBytes,
    keepRecentCount: effectiveKeep,
  };
}
