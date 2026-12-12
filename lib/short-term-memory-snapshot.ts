// lib/short-term-memory-snapshot.ts
// High-level async snapshot utilities to preserve every app's short-term memory
// into the independent short-term memory store before bulk cleanup.

import { loadCharacters } from "./character-storage";
import { hydrateChatStorage } from "./chat-storage";
import { hydrateMomentsStorage } from "./moments-storage";
import { hydrateStoryStorage } from "./story-storage";
import { hydrateVnStorage } from "./vn-storage";
import { hydrateCheckPhoneStorage } from "./checkphone-storage";
import { loadNativeTimelineAsync } from "./short-term-assembler";
import { persistShortMemoryChanges, preserveShortMemories } from "./short-term-memory-records";

async function hydrateAllTimelineSources(): Promise<void> {
  await Promise.allSettled([
    hydrateChatStorage(),
    hydrateMomentsStorage(),
    hydrateStoryStorage(),
    hydrateVnStorage(),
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
