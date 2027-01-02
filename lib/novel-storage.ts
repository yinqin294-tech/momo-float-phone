// lib/novel-storage.ts
// 同人文与小说独立 Dexie IndexedDB（AiPhoneNovelDB）存储层：
// - 书籍、大纲、章节正文、伴生摘要与伪装评论区全部存入独立 AiPhoneNovelDB；
// - 严格按 ownerUserId ("user:<id>") 多用户隔离，读写均校验归属；
// - 轻量用户配置与自定义标签池存入独立 KV 键（ai_phone_novel_config_v1），按 ownerUserId 分桶。

import Dexie from "dexie";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { estimateValueBytes } from "./data-management/serializers";
import { getActiveChatActor } from "./chat-scope-storage";
import { loadUserIdentities } from "./settings-storage";
import { makeUserEntityId, extractRawUserId } from "./entity-id";
import {
  DEFAULT_NOVEL_TAG_POOL,
  DEFAULT_NOVEL_USER_CONFIG,
  NOVEL_COVER_THEMES,
  type NovelBook,
  type NovelChapter,
  type NovelChapterSummary,
  type NovelComment,
  type NovelCommentReply,
  type NovelCoverTheme,
  type NovelTagCategoryId,
  type NovelUserConfig,
} from "./novel-types";

export const NOVEL_DB_NAME = "AiPhoneNovelDB";
export const NOVEL_CONFIG_KV_KEY = "ai_phone_novel_config_v1";
export const NOVEL_UPDATED_EVENT = "novel-library-updated";

registerKvMigration(NOVEL_CONFIG_KV_KEY);

class NovelDatabase extends Dexie {
  novels!: Dexie.Table<NovelBook, string>;
  chapters!: Dexie.Table<NovelChapter, string>;
  comments!: Dexie.Table<NovelComment, string>;

  constructor() {
    super(NOVEL_DB_NAME);
    this.version(1).stores({
      novels: "id, ownerUserId, status, updatedAt, [ownerUserId+updatedAt], [ownerUserId+status]",
      chapters: "id, novelId, ownerUserId, index, [novelId+index], [ownerUserId+novelId]",
      comments: "id, novelId, chapterId, ownerUserId, createdAt, [chapterId+createdAt], [novelId+chapterId]",
    });
  }
}

const novelDb = new NovelDatabase();

export function makeNovelRecordId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function normalizeNovelOwnerUserId(ownerUserId?: string | null): string {
  if (ownerUserId && ownerUserId.trim()) {
    const raw = extractRawUserId(ownerUserId.trim());
    return raw ? makeUserEntityId(raw) : ownerUserId.trim();
  }
  const actor = getActiveChatActor();
  if (actor.ownerUserEntityId) return actor.ownerUserEntityId;
  if (actor.ownerUserId) return makeUserEntityId(actor.ownerUserId);
  const first = loadUserIdentities()[0];
  if (first?.id) return makeUserEntityId(first.id);
  return "user:default";
}

export function pickCoverTheme(seed: string): NovelCoverTheme {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return NOVEL_COVER_THEMES[hash % NOVEL_COVER_THEMES.length];
}

export function countParagraphWords(paragraphs: string[]): number {
  let count = 0;
  for (const p of paragraphs) {
    count += p.replace(/\s+/g, "").length;
  }
  return count;
}

export function emitNovelUpdated(detail?: { ownerUserId?: string; novelId?: string }): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NOVEL_UPDATED_EVENT, { detail: detail ?? {} }));
}

// ── 1. 用户配置与自定义标签池（KV 分桶） ────────────────────────────────────

function loadAllConfigsMap(): Record<string, Partial<NovelUserConfig>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = kvGet(NOVEL_CONFIG_KV_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, Partial<NovelUserConfig>>;
  } catch {
    return {};
  }
}

function saveAllConfigsMap(map: Record<string, Partial<NovelUserConfig>>): void {
  if (typeof window === "undefined") return;
  kvSet(NOVEL_CONFIG_KV_KEY, JSON.stringify(map));
}

function normalizeTagList(list: unknown, fallback: string[]): string[] {
  if (!Array.isArray(list)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const clean = item.trim().slice(0, 24);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function loadNovelUserConfig(ownerUserId?: string | null): NovelUserConfig {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const saved = loadAllConfigsMap()[owner];
  if (!saved) {
    return {
      ...DEFAULT_NOVEL_USER_CONFIG,
      tagPool: {
        worldview: [...DEFAULT_NOVEL_TAG_POOL.worldview],
        trope: [...DEFAULT_NOVEL_TAG_POOL.trope],
        style: [...DEFAULT_NOVEL_TAG_POOL.style],
        custom: [],
      },
    };
  }
  return {
    uiTheme: saved.uiTheme === "clean-site" ? "clean-site" : "dark-atelier",
    readerBg:
      saved.readerBg === "day" || saved.readerBg === "parchment" || saved.readerBg === "night"
        ? saved.readerBg
        : DEFAULT_NOVEL_USER_CONFIG.readerBg,
    readerFontSize: clampNumber(saved.readerFontSize, DEFAULT_NOVEL_USER_CONFIG.readerFontSize, 13, 28),
    readerLineHeight: clampNumber(saved.readerLineHeight, DEFAULT_NOVEL_USER_CONFIG.readerLineHeight, 1.4, 2.6),
    defaultEnableComments: saved.defaultEnableComments !== false,
    defaultWindowThreshold: Math.round(
      clampNumber(saved.defaultWindowThreshold, DEFAULT_NOVEL_USER_CONFIG.defaultWindowThreshold, 1, 12),
    ),
    defaultRecentFullChapters: Math.round(
      clampNumber(saved.defaultRecentFullChapters, DEFAULT_NOVEL_USER_CONFIG.defaultRecentFullChapters, 1, 5),
    ),
    tagPool: {
      worldview: normalizeTagList(saved.tagPool?.worldview, DEFAULT_NOVEL_TAG_POOL.worldview),
      trope: normalizeTagList(saved.tagPool?.trope, DEFAULT_NOVEL_TAG_POOL.trope),
      style: normalizeTagList(saved.tagPool?.style, DEFAULT_NOVEL_TAG_POOL.style),
      custom: normalizeTagList(saved.tagPool?.custom, []),
    },
    lastDiscoveryPitches: Array.isArray(saved.lastDiscoveryPitches) ? saved.lastDiscoveryPitches.slice(0, 6) : undefined,
  };
}

export function saveNovelUserConfig(
  patch: Partial<NovelUserConfig>,
  ownerUserId?: string | null,
): NovelUserConfig {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const current = loadNovelUserConfig(owner);
  const merged: NovelUserConfig = {
    ...current,
    ...patch,
    tagPool: patch.tagPool
      ? {
          worldview: normalizeTagList(patch.tagPool.worldview, current.tagPool.worldview),
          trope: normalizeTagList(patch.tagPool.trope, current.tagPool.trope),
          style: normalizeTagList(patch.tagPool.style, current.tagPool.style),
          custom: normalizeTagList(patch.tagPool.custom, current.tagPool.custom),
        }
      : current.tagPool,
  };
  const all = loadAllConfigsMap();
  all[owner] = merged;
  saveAllConfigsMap(all);
  return merged;
}

export function addNovelPoolTag(
  category: NovelTagCategoryId,
  rawTag: string,
  ownerUserId?: string | null,
): NovelUserConfig {
  const clean = rawTag.trim().slice(0, 24);
  const current = loadNovelUserConfig(ownerUserId);
  if (!clean) return current;
  const list = current.tagPool[category];
  if (list.includes(clean)) return current;
  return saveNovelUserConfig(
    {
      tagPool: {
        ...current.tagPool,
        [category]: [...list, clean],
      },
    },
    ownerUserId,
  );
}

export function removeNovelPoolTag(
  category: NovelTagCategoryId,
  tag: string,
  ownerUserId?: string | null,
): NovelUserConfig {
  const current = loadNovelUserConfig(ownerUserId);
  return saveNovelUserConfig(
    {
      tagPool: {
        ...current.tagPool,
        [category]: current.tagPool[category].filter(item => item !== tag),
      },
    },
    ownerUserId,
  );
}

// ── 2. 书籍 CRUD（严格 ownerUserId 隔离） ────────────────────────────────────

export async function listNovelsForUser(ownerUserId?: string | null): Promise<NovelBook[]> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const rows = await novelDb.novels.where("ownerUserId").equals(owner).toArray();
  return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getNovelById(
  novelId: string,
  ownerUserId?: string | null,
): Promise<NovelBook | null> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const book = await novelDb.novels.get(novelId);
  if (!book || book.ownerUserId !== owner) return null;
  return book;
}

export async function saveNovelBook(book: NovelBook): Promise<NovelBook> {
  const normalized: NovelBook = {
    ...book,
    ownerUserId: normalizeNovelOwnerUserId(book.ownerUserId),
    updatedAt: new Date().toISOString(),
  };
  await novelDb.novels.put(normalized);
  emitNovelUpdated({ ownerUserId: normalized.ownerUserId, novelId: normalized.id });
  return normalized;
}

export async function updateNovelBook(
  novelId: string,
  patch: Partial<Omit<NovelBook, "id" | "ownerUserId" | "createdAt">>,
  ownerUserId?: string | null,
): Promise<NovelBook | null> {
  const existing = await getNovelById(novelId, ownerUserId);
  if (!existing) return null;
  const updated: NovelBook = {
    ...existing,
    ...patch,
    id: existing.id,
    ownerUserId: existing.ownerUserId,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
  };
  await novelDb.novels.put(updated);
  emitNovelUpdated({ ownerUserId: updated.ownerUserId, novelId: updated.id });
  return updated;
}

export async function deleteNovelBook(
  novelId: string,
  ownerUserId?: string | null,
): Promise<boolean> {
  const existing = await getNovelById(novelId, ownerUserId);
  if (!existing) return false;
  await novelDb.transaction("rw", novelDb.novels, novelDb.chapters, novelDb.comments, async () => {
    await novelDb.novels.delete(novelId);
    await novelDb.chapters.where("novelId").equals(novelId).delete();
    await novelDb.comments.where("novelId").equals(novelId).delete();
  });
  emitNovelUpdated({ ownerUserId: existing.ownerUserId, novelId });
  return true;
}

// ── 3. 章节与剧情记忆库 CRUD ──────────────────────────────────────────────────

export async function listNovelChapters(
  novelId: string,
  ownerUserId?: string | null,
): Promise<NovelChapter[]> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const rows = await novelDb.chapters
    .where("[novelId+index]")
    .between([novelId, Dexie.minKey], [novelId, Dexie.maxKey])
    .toArray();
  return rows.filter(ch => ch.ownerUserId === owner).sort((a, b) => a.index - b.index);
}

export async function getNovelChapterById(
  chapterId: string,
  ownerUserId?: string | null,
): Promise<NovelChapter | null> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const ch = await novelDb.chapters.get(chapterId);
  if (!ch || ch.ownerUserId !== owner) return null;
  return ch;
}

export async function saveNovelChapterAndSyncBook(chapter: NovelChapter): Promise<{
  chapter: NovelChapter;
  book: NovelBook | null;
}> {
  const owner = normalizeNovelOwnerUserId(chapter.ownerUserId);
  const now = new Date().toISOString();
  const normalized: NovelChapter = {
    ...chapter,
    ownerUserId: owner,
    wordCount: countParagraphWords(chapter.paragraphs),
    updatedAt: now,
  };
  let updatedBook: NovelBook | null = null;
  await novelDb.transaction("rw", novelDb.novels, novelDb.chapters, async () => {
    await novelDb.chapters.put(normalized);
    const book = await novelDb.novels.get(normalized.novelId);
    if (book && book.ownerUserId === owner) {
      const allChapters = await novelDb.chapters
        .where("novelId")
        .equals(normalized.novelId)
        .toArray();
      const ownChapters = allChapters.filter(c => c.ownerUserId === owner);
      const totalWordCount = ownChapters.reduce((sum, c) => sum + (c.wordCount || countParagraphWords(c.paragraphs)), 0);
      updatedBook = {
        ...book,
        totalChapters: ownChapters.length,
        totalWordCount,
        status: normalized.isFinale ? "completed" : book.status,
        updatedAt: now,
      };
      await novelDb.novels.put(updatedBook);
    }
  });
  emitNovelUpdated({ ownerUserId: owner, novelId: normalized.novelId });
  return { chapter: normalized, book: updatedBook };
}

export async function updateNovelChapterSummary(
  chapterId: string,
  summary: NovelChapterSummary,
  ownerUserId?: string | null,
): Promise<NovelChapter | null> {
  const existing = await getNovelChapterById(chapterId, ownerUserId);
  if (!existing) return null;
  const updated: NovelChapter = {
    ...existing,
    summary: { ...summary, editedByUser: true },
    updatedAt: new Date().toISOString(),
  };
  await novelDb.chapters.put(updated);
  emitNovelUpdated({ ownerUserId: existing.ownerUserId, novelId: existing.novelId });
  return updated;
}

export async function deleteNovelChapter(
  chapterId: string,
  ownerUserId?: string | null,
): Promise<boolean> {
  const existing = await getNovelChapterById(chapterId, ownerUserId);
  if (!existing) return false;
  const owner = existing.ownerUserId;
  await novelDb.transaction("rw", novelDb.novels, novelDb.chapters, novelDb.comments, async () => {
    await novelDb.chapters.delete(chapterId);
    await novelDb.comments.where("chapterId").equals(chapterId).delete();
    const remaining = (
      await novelDb.chapters.where("novelId").equals(existing.novelId).toArray()
    )
      .filter(c => c.ownerUserId === owner)
      .sort((a, b) => a.index - b.index);
    // 重排索引保持连续
    const reindexed = remaining.map((ch, idx) => ({ ...ch, index: idx }));
    if (reindexed.length > 0) {
      await novelDb.chapters.bulkPut(reindexed);
    }
    const book = await novelDb.novels.get(existing.novelId);
    if (book && book.ownerUserId === owner) {
      await novelDb.novels.put({
        ...book,
        totalChapters: reindexed.length,
        totalWordCount: reindexed.reduce((sum, c) => sum + c.wordCount, 0),
        lastReadChapterIndex: Math.max(0, Math.min(book.lastReadChapterIndex, reindexed.length - 1)),
        updatedAt: new Date().toISOString(),
      });
    }
  });
  emitNovelUpdated({ ownerUserId: owner, novelId: existing.novelId });
  return true;
}

// ── 4. 伪装评论区 CRUD ────────────────────────────────────────────────────────

export async function listNovelComments(
  chapterId: string,
  ownerUserId?: string | null,
): Promise<NovelComment[]> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const rows = await novelDb.comments
    .where("[chapterId+createdAt]")
    .between([chapterId, Dexie.minKey], [chapterId, Dexie.maxKey])
    .toArray();
  return rows.filter(c => c.ownerUserId === owner);
}

export async function listAllNovelCommentsForBook(
  novelId: string,
  ownerUserId?: string | null,
): Promise<NovelComment[]> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const rows = await novelDb.comments.where("novelId").equals(novelId).toArray();
  return rows
    .filter(c => c.ownerUserId === owner)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function saveNovelComments(comments: NovelComment[]): Promise<void> {
  if (comments.length === 0) return;
  const normalized = comments.map(c => ({
    ...c,
    ownerUserId: normalizeNovelOwnerUserId(c.ownerUserId),
  }));
  await novelDb.comments.bulkPut(normalized);
  emitNovelUpdated({
    ownerUserId: normalized[0].ownerUserId,
    novelId: normalized[0].novelId,
  });
}

export async function addNovelComment(comment: NovelComment): Promise<NovelComment> {
  const normalized: NovelComment = {
    ...comment,
    ownerUserId: normalizeNovelOwnerUserId(comment.ownerUserId),
  };
  await novelDb.comments.put(normalized);
  emitNovelUpdated({ ownerUserId: normalized.ownerUserId, novelId: normalized.novelId });
  return normalized;
}

export async function appendReplyToNovelComment(
  commentId: string,
  reply: NovelCommentReply,
  ownerUserId?: string | null,
): Promise<NovelComment | null> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const existing = await novelDb.comments.get(commentId);
  if (!existing || existing.ownerUserId !== owner) return null;
  const updated: NovelComment = {
    ...existing,
    replies: [...(existing.replies || []), reply],
  };
  await novelDb.comments.put(updated);
  emitNovelUpdated({ ownerUserId: owner, novelId: existing.novelId });
  return updated;
}

export async function toggleNovelCommentLike(
  commentId: string,
  ownerUserId?: string | null,
): Promise<NovelComment | null> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const existing = await novelDb.comments.get(commentId);
  if (!existing || existing.ownerUserId !== owner) return null;
  const nextLiked = !existing.likedByUser;
  const updated: NovelComment = {
    ...existing,
    likedByUser: nextLiked,
    likes: Math.max(0, existing.likes + (nextLiked ? 1 : -1)),
  };
  await novelDb.comments.put(updated);
  return updated;
}

export async function toggleNovelCommentCarryToNext(
  commentId: string,
  ownerUserId?: string | null,
): Promise<NovelComment | null> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const existing = await novelDb.comments.get(commentId);
  if (!existing || existing.ownerUserId !== owner) return null;
  const updated: NovelComment = {
    ...existing,
    carryToNextChapter: !existing.carryToNextChapter,
  };
  await novelDb.comments.put(updated);
  return updated;
}

export async function deleteNovelComment(
  commentId: string,
  ownerUserId?: string | null,
): Promise<boolean> {
  const owner = normalizeNovelOwnerUserId(ownerUserId);
  const existing = await novelDb.comments.get(commentId);
  if (!existing || existing.ownerUserId !== owner) return false;
  await novelDb.comments.delete(commentId);
  emitNovelUpdated({ ownerUserId: owner, novelId: existing.novelId });
  return true;
}

export type NovelStorageStats = {
  novelCount: number;
  chapterCount: number;
  commentCount: number;
  libraryBytes: number;
  discoveryPitchCount: number;
  discoveryPitchBytes: number;
};

/** 统计同人文库（AiPhoneNovelDB）与刷书单缓存（lastDiscoveryPitches）真实占用。 */
export async function getNovelLibraryStorageStats(): Promise<NovelStorageStats> {
  let novelCount = 0;
  let chapterCount = 0;
  let commentCount = 0;
  let libraryBytes = 0;

  if (typeof window !== "undefined" && typeof indexedDB !== "undefined") {
    await novelDb.novels.each((row) => {
      novelCount += 1;
      libraryBytes += estimateValueBytes(row);
    }).catch(() => undefined);
    await novelDb.chapters.each((row) => {
      chapterCount += 1;
      libraryBytes += estimateValueBytes(row);
    }).catch(() => undefined);
    await novelDb.comments.each((row) => {
      commentCount += 1;
      libraryBytes += estimateValueBytes(row);
    }).catch(() => undefined);
  }

  let discoveryPitchCount = 0;
  let discoveryPitchBytes = 0;
  const cfgMap = loadAllConfigsMap();
  for (const cfg of Object.values(cfgMap)) {
    if (Array.isArray(cfg?.lastDiscoveryPitches) && cfg.lastDiscoveryPitches.length > 0) {
      discoveryPitchCount += cfg.lastDiscoveryPitches.length;
      discoveryPitchBytes += estimateValueBytes(cfg.lastDiscoveryPitches);
    }
  }

  return {
    novelCount,
    chapterCount,
    commentCount,
    libraryBytes,
    discoveryPitchCount,
    discoveryPitchBytes,
  };
}

/** 仅清理同人文刷书单缓存（lastDiscoveryPitches），保留全部同人文作品、标签池与阅读偏好。 */
export function clearNovelDiscoveryPitchesCache(): { cleared: number; freedBytes: number } {
  const cfgMap = loadAllConfigsMap();
  let cleared = 0;
  let freedBytes = 0;
  let changed = false;
  for (const [owner, cfg] of Object.entries(cfgMap)) {
    if (Array.isArray(cfg?.lastDiscoveryPitches) && cfg.lastDiscoveryPitches.length > 0) {
      cleared += cfg.lastDiscoveryPitches.length;
      freedBytes += estimateValueBytes(cfg.lastDiscoveryPitches);
      cfgMap[owner] = { ...cfg, lastDiscoveryPitches: undefined };
      changed = true;
    }
  }
  if (changed) {
    saveAllConfigsMap(cfgMap);
  }
  return { cleared, freedBytes };
}

/** 清空全部同人文与小说库（AiPhoneNovelDB 书籍、章节、评论；保留用户标签池与外观偏好）。 */
export async function clearAllNovelLibrary(): Promise<{ cleared: number; freedBytes: number }> {
  const stats = await getNovelLibraryStorageStats();
  await Promise.all([
    novelDb.novels.clear().catch(() => undefined),
    novelDb.chapters.clear().catch(() => undefined),
    novelDb.comments.clear().catch(() => undefined),
  ]);
  emitNovelUpdated();
  return { cleared: stats.novelCount, freedBytes: stats.libraryBytes };
}
