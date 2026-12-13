"use client";

import { chatDb } from "./chat-db";
import {
  deleteChatMessagesByIds,
  hydrateChatStorage,
  loadChatMessages,
  loadChatSessions,
  updateChatMessage,
  type ChatMessage,
} from "./chat-storage";
import { loadChatOfflineTurns, saveChatOfflineTurns } from "./chat-offline-storage";
import { estimateValueBytes } from "./data-management/serializers";
import { collectRoomImageRefs, listDwellingLayouts, saveDwellingLayout } from "./dwelling-storage";
import { kvGet, kvKeysWithPrefix, kvRemove } from "./kv-db";
import {
  cleanChatImage,
  cleanChatXiaohongshuShareImage,
  cleanupOrphanThemeAssets,
  isChatImageMessage,
  isChatXiaohongshuShareImage,
  listThemeAssetSummaries,
  scanAllStorageStrings,
  scannableSlice,
} from "./media-maintenance";
import {
  deleteMediaRef,
  isMediaStoreRef,
  listMediaCacheSummaries,
  loadMediaBlob,
  MEDIA_STORE_PROTOCOL,
} from "./media-cache-storage";
import { momentsDb } from "./moments-db";
import { deleteMomentPost, hydrateMomentsStorage, loadMomentPosts, updateMomentPost } from "./moments-storage";
import { deleteTrack, getAudioBlob, loadAllTracks } from "./music-storage";
import { deleteRawFile, hydrateReadingStorage, listRawFileSummaries, loadBooks } from "./reading-storage";
import { loadXiaohongshuState, saveXiaohongshuState } from "./xiaohongshu-storage";
import { deleteDiaryEntry, loadDiaryEntries } from "./diary-entry-storage";
import { clearStoryMessagesBefore, getStoryMessagesStats } from "./story-storage";
import {
  deleteReverseSession,
  estimateReverseSessionBytes,
  listAllReverseSessionIds,
  loadReverseSession,
} from "./reverse-phone-storage";
import { clearAllCheckPhoneSnapshots, getCheckPhoneSnapshotStats } from "./checkphone-storage";
import { clearVnMessagesBefore, getVnMessagesStats } from "./vn-storage";
import { FACING_MEETING_PREFIX, type FacingMeeting } from "./facing-storage";
import { clearAllMapData, getMapStorageStats } from "./map-storage";
import {
  deleteInterviewDraft,
  deleteInterviewIssue,
  loadInterviewDrafts,
  loadInterviewIssues,
} from "./interview-magazine-storage";
import { deleteCoCreateSession, loadCoCreateLibrary } from "./cocreate-storage";
import { discardBlackMarketSceneSession, loadBlackMarketSceneSessions } from "./black-market-storage";
import { loadGameState, saveGameState } from "./game-storage";
import { deleteMixSession, loadMixSessions } from "./mixology/storage";
import { clearAllScenes, getAllScenes } from "../components/world-builder/scene-db";
import { clearAllModels, getUserModelsStats } from "../components/world-builder/model-db";
import { preserveAllShortTermMemoriesForAllCharacters } from "./short-term-memory-snapshot";

/**
 * 「存储空间」引擎：把本机占用按用户能看懂的内容类别统计出来，并支持
 * 逐类清理（聊天类可按时间保留最近 N 天）。
 *
 * 边界（产品约定）：
 * - 只统计/清理用户自己产生的数据。任何清了之后要从站点重新下载的内容
 *   （内置 3D 世界模型、内置素材等）一律不出现在这里——重新拉取烧的是
 *   站点的流量额度。
 * - 清理动作全部走各业务模块自己的写路径（同步内存缓存），清完不需要
 *   重启应用。
 */

export type StorageCategoryId =
  | "chat_images"
  | "chat_voice"
  | "chat_media_files"
  | "moments_images"
  | "xiaohongshu_images"
  | "local_music"
  | "dwelling_images"
  | "theme_assets"
  | "reading_raw_files"
  | "orphan_media"
  | "chat_records"
  | "story_records"
  | "reverse_phone_records"
  | "checkphone_snapshots"
  | "moments_records"
  | "xiaohongshu_records"
  | "diary_records"
  | "vn_records"
  | "facing_records"
  | "map_records"
  | "interview_cocreate_records"
  | "theater_game_records"
  | "mixology_records"
  | "world_builder_records";

export type StorageCategoryGroup = "media" | "app_records";

export type StorageCategoryStat = {
  id: StorageCategoryId;
  group: StorageCategoryGroup;
  label: string;
  description: string;
  bytes: number;
  count: number;
  /** 支持「保留最近 N 天」粒度（按内容创建/最近使用时间） */
  supportsKeepDays: boolean;
};

export type StorageClearResult = {
  cleared: number;
  freedBytes: number;
};

const MEDIA_CACHE_DB = "AiPhoneMediaCacheDB";
// 刚写入还没被引用方保存的媒体（如生成中的图片）不能当孤儿删掉。
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

const CATEGORY_META: Record<StorageCategoryId, { group: StorageCategoryGroup; label: string; description: string; supportsKeepDays: boolean }> = {
  chat_images: {
    group: "media",
    label: "聊天图片",
    description: "聊天里收发和 AI 生成的图片。清理后聊天文字保留，图片显示为已清理。",
    supportsKeepDays: true,
  },
  chat_voice: {
    group: "media",
    label: "语音消息",
    description: "聊天里的语音条和音频文件。清理后气泡保留但无法再播放。",
    supportsKeepDays: true,
  },
  chat_media_files: {
    group: "media",
    label: "聊天视频与文件",
    description: "聊天里收发的视频和其他文件。清理后无法再打开。",
    supportsKeepDays: true,
  },
  moments_images: {
    group: "media",
    label: "朋友圈图片",
    description: "朋友圈帖子里的真实图片。清理后帖子和文字保留。",
    supportsKeepDays: true,
  },
  xiaohongshu_images: {
    group: "media",
    label: "小红书图片",
    description: "小红书笔记里的真实图片。清理后笔记文字保留。",
    supportsKeepDays: true,
  },
  local_music: {
    group: "media",
    label: "本地音乐",
    description: "导入的本地音乐文件（不含在线音乐）。清理后需重新导入。",
    supportsKeepDays: true,
  },
  dwelling_images: {
    group: "media",
    label: "栖所房间图",
    description: "栖所生成的房间效果图。清理后可以在栖所里重新生成。",
    supportsKeepDays: false,
  },
  theme_assets: {
    group: "media",
    label: "主题素材",
    description: "壁纸、字体、图标等素材总占用。清理只删除确定无引用的旧素材，正在使用的不受影响。",
    supportsKeepDays: false,
  },
  reading_raw_files: {
    group: "media",
    label: "阅读原始文件",
    description: "TXT/EPUB 导入后的原始文件（章节已单独入库，删除不影响阅读）。PDF 需要原文才能阅读，会自动保留。",
    supportsKeepDays: false,
  },
  orphan_media: {
    group: "media",
    label: "残留媒体",
    description: "没有任何内容引用的遗留媒体文件，可以放心清理。",
    supportsKeepDays: false,
  },
  chat_records: {
    group: "app_records",
    label: "聊天记录（私聊/群聊/线下）",
    description: "各会话聊天消息与线下模式回合。清理前会自动沉淀进独立短期记忆，保留联系人与设置。",
    supportsKeepDays: true,
  },
  story_records: {
    group: "app_records",
    label: "剧情（故事）记录",
    description: "剧情模式的历史消息。清理前会自动将摘要沉淀进独立短期记忆，保留会话与外观方案。",
    supportsKeepDays: true,
  },
  reverse_phone_records: {
    group: "app_records",
    label: "反查手机（查岗）记录",
    description: "角色查岗的历史记录与回放画面帧（体积较大）。清理前会确保内容已写入角色短期记忆。",
    supportsKeepDays: true,
  },
  checkphone_snapshots: {
    group: "app_records",
    label: "查手机快照",
    description: "偷看角色手机生成的桌面与各 APP 快照。清理前会自动保留查手机短期记忆，下次查看会重新生成。",
    supportsKeepDays: false,
  },
  moments_records: {
    group: "app_records",
    label: "朋友圈动态与评论",
    description: "历史朋友圈帖子和评论。清理前会自动将动态与互动沉淀进独立短期记忆。",
    supportsKeepDays: true,
  },
  xiaohongshu_records: {
    group: "app_records",
    label: "小红书笔记记录",
    description: "历史小红书笔记和评论。清理前会自动沉淀进独立短期记忆，保留账号配置。",
    supportsKeepDays: true,
  },
  diary_records: {
    group: "app_records",
    label: "角色日记记录",
    description: "角色写下的历史日记。清理前会自动将日记摘要沉淀进独立短期记忆。",
    supportsKeepDays: true,
  },
  vn_records: {
    group: "app_records",
    label: "漫卷（视觉小说）记录",
    description: "漫卷的历史对话记录。清理前会自动沉淀已归档章节记忆，保留立绘与场景素材。",
    supportsKeepDays: true,
  },
  facing_records: {
    group: "app_records",
    label: "面对面（在场）记录",
    description: "面对面玩法的历史见面会话。清理前会自动沉淀进独立短期记忆，保留角色立绘与场景。",
    supportsKeepDays: true,
  },
  map_records: {
    group: "app_records",
    label: "地图冒险存档",
    description: "地图冒险的世界与探索存档。清理前会自动将冒险记录沉淀进独立短期记忆。",
    supportsKeepDays: false,
  },
  interview_cocreate_records: {
    group: "app_records",
    label: "访谈杂志与共创记录",
    description: "访谈期刊、草稿及共创作品会话。清理前会自动沉淀进独立短期记忆。",
    supportsKeepDays: true,
  },
  theater_game_records: {
    group: "app_records",
    label: "黑市剧场与小游戏记录",
    description: "黑市剧场游玩会话及小游戏存档记录。清理前会自动沉淀进独立短期记忆，保留已安装内容与草稿箱。",
    supportsKeepDays: true,
  },
  mixology_records: {
    group: "app_records",
    label: "独家特调对局记录",
    description: "独家特调的历史对局记录。清理后保留酒柜材料与特调配方。",
    supportsKeepDays: true,
  },
  world_builder_records: {
    group: "app_records",
    label: "筑境 3D 场景与模型",
    description: "本地保存的 3D 场景与导入的用户模型文件（体积较大）。清理后可重新搭建或导入。",
    supportsKeepDays: false,
  },
};

function makeStat(id: StorageCategoryId, bytes: number, count: number): StorageCategoryStat {
  return { id, ...CATEGORY_META[id], bytes, count };
}

// ── 聊天媒体归类 ──

type ChatMediaClass = "image" | "voice" | "file";

function chatMediaClass(message: ChatMessage): ChatMediaClass | null {
  if (isChatXiaohongshuShareImage(message)) return "image";
  if (isChatImageMessage(message)) {
    return message.mediaUrl || message.mediaData?.imageGenerationMediaRef ? "image" : null;
  }
  if (!message.mediaUrl) return null;
  const fileType = message.mediaData?.fileType;
  if (message.mediaType === "audio" || (message.mediaType === "media_file" && fileType === "audio")) return "voice";
  if (message.mediaType === "video" || (message.mediaType === "media_file" && (fileType === "video" || fileType === "file"))) return "file";
  return null;
}

/** 同步版媒体尺寸：media-store 引用查摘要表（不加载 blob），dataURL 按字符串估算。
 *  统计路径必须保持"游标逐条 + 零 blob 加载"，否则重度用户（消息表里带
 *  语音 dataURL 音频）会在进入数据管理时整页 OOM 闪退。 */
function mediaRefBytes(ref: string | undefined, seen: Set<string>, mediaBytesById: Map<string, number>): number {
  if (!ref || seen.has(ref)) return 0;
  seen.add(ref);
  if (isMediaStoreRef(ref)) {
    return mediaBytesById.get(ref.slice(MEDIA_STORE_PROTOCOL.length)) ?? 0;
  }
  if (ref.startsWith("data:")) return estimateValueBytes(ref);
  return 0;
}

function chatMessageMediaBytes(
  message: ChatMessage,
  themeBytesById: Map<string, number>,
  mediaBytesById: Map<string, number>,
): number {
  const seen = new Set<string>();
  let bytes = 0;
  bytes += mediaRefBytes(message.mediaUrl, seen, mediaBytesById);
  bytes += mediaRefBytes(message.mediaData?.imageGenerationMediaRef, seen, mediaBytesById);
  const assetId = message.mediaData?.xiaohongshuImageAssetId;
  if (assetId) bytes += themeBytesById.get(assetId) ?? 0;
  return bytes;
}

// ── 孤儿媒体判定（全存储引用扫描，安全性与「清理未引用主题素材」同构） ──

const MEDIA_ID_RE = /mc_\d+_[a-z0-9]+/g;

async function collectOrphanMedia(): Promise<Array<{ id: string; bytes: number }>> {
  const summaries = await listMediaCacheSummaries();
  if (summaries.length === 0) return [];
  const known = new Set(summaries.map((item) => item.id));
  const referenced = new Set<string>();
  await scanAllStorageStrings((raw) => {
    if (!raw.includes("mc_")) return;
    const value = scannableSlice(raw);
    MEDIA_ID_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MEDIA_ID_RE.exec(value)) !== null) {
      if (known.has(match[0])) referenced.add(match[0]);
    }
  }, [MEDIA_CACHE_DB]);
  const now = Date.now();
  return summaries
    .filter((item) => !referenced.has(item.id) && now - item.createdAt >= ORPHAN_GRACE_MS)
    .map((item) => ({ id: item.id, bytes: item.bytes }));
}

// ── 扫描 ──

export async function scanStorageSpace(onProgress?: (detail: string) => void): Promise<StorageCategoryStat[]> {
  const stats: StorageCategoryStat[] = [];

  onProgress?.("统计主题素材…");
  const themeSummaries = await listThemeAssetSummaries().catch(() => []);
  const themeBytesById = new Map(themeSummaries.map((item) => [item.id, item.bytes] as const));
  stats.push(makeStat("theme_assets", themeSummaries.reduce((sum, item) => sum + item.bytes, 0), themeSummaries.length));

  onProgress?.("统计聊天媒体…");
  const mediaSummaries = await listMediaCacheSummaries().catch(() => []);
  const mediaBytesById = new Map(mediaSummaries.map((item) => [item.id, item.bytes] as const));
  const chatTotals: Record<ChatMediaClass, { bytes: number; count: number }> = {
    image: { bytes: 0, count: 0 },
    voice: { bytes: 0, count: 0 },
    file: { bytes: 0, count: 0 },
  };
  let chatRecordBytes = 0;
  let chatRecordCount = 0;
  // 游标逐条：不再 toArray() 把整张消息表二次搬进内存（启动水合已有一份全量缓存，
  // 语音条的 dataURL 音频动辄数 MB，重度用户曾因此进数据管理页即 OOM 闪退）
  await chatDb.messages.each((message) => {
    chatRecordCount += 1;
    const rawMediaLen = message.mediaUrl?.startsWith("data:") ? message.mediaUrl.length * 2 : 0;
    chatRecordBytes += Math.max(0, estimateValueBytes(message) - rawMediaLen);
    const kind = chatMediaClass(message);
    if (!kind) return;
    const bytes = chatMessageMediaBytes(message, themeBytesById, mediaBytesById);
    if (bytes <= 0) return;
    chatTotals[kind].bytes += bytes;
    chatTotals[kind].count += 1;
  }).catch(() => undefined);
  for (const key of kvKeysWithPrefix("ai_phone_chat_offline_turns:")) {
    const raw = kvGet(key);
    if (!raw) continue;
    chatRecordBytes += raw.length * 2;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) chatRecordCount += parsed.length;
    } catch { /* ignore */ }
  }
  stats.push(makeStat("chat_images", chatTotals.image.bytes, chatTotals.image.count));
  stats.push(makeStat("chat_voice", chatTotals.voice.bytes, chatTotals.voice.count));
  stats.push(makeStat("chat_media_files", chatTotals.file.bytes, chatTotals.file.count));
  stats.push(makeStat("chat_records", chatRecordBytes, chatRecordCount));

  onProgress?.("统计朋友圈数据…");
  await hydrateMomentsStorage().catch(() => undefined);
  let momentsBytes = 0;
  let momentsCount = 0;
  let momentsRecordBytes = 0;
  let momentsRecordCount = 0;
  // 同聊天：游标逐条，避免整表二次进内存
  await momentsDb.posts.each((post) => {
    momentsRecordCount += 1;
    const rawPhotoLen = post.photoUrl?.startsWith("data:") ? post.photoUrl.length * 2 : 0;
    momentsRecordBytes += Math.max(0, estimateValueBytes(post) - rawPhotoLen);
    if (!post.photoUrl) return;
    const assetId = themeAssetIdFromUrl(post.photoUrl);
    const bytes = assetId
      ? themeBytesById.get(assetId) ?? 0
      : mediaRefBytes(post.photoUrl, new Set(), mediaBytesById);
    if (bytes <= 0) return;
    momentsBytes += bytes;
    momentsCount += 1;
  }).catch(() => undefined);
  await momentsDb.comments.each((comment) => {
    momentsRecordBytes += estimateValueBytes(comment);
  }).catch(() => undefined);
  stats.push(makeStat("moments_images", momentsBytes, momentsCount));
  stats.push(makeStat("moments_records", momentsRecordBytes, momentsRecordCount));

  onProgress?.("统计小红书数据…");
  const xhsState = loadXiaohongshuState();
  let xhsBytes = 0;
  let xhsCount = 0;
  let xhsRecordBytes = 0;
  for (const note of xhsState.notes) {
    xhsRecordBytes += estimateValueBytes(note);
    if (!note.imageAssetId) continue;
    const bytes = themeBytesById.get(note.imageAssetId) ?? 0;
    if (bytes <= 0) continue;
    xhsBytes += bytes;
    xhsCount += 1;
  }
  stats.push(makeStat("xiaohongshu_images", xhsBytes, xhsCount));
  stats.push(makeStat("xiaohongshu_records", xhsRecordBytes, xhsState.notes.length));

  onProgress?.("统计本地音乐…");
  const tracks = await loadAllTracks().catch(() => []);
  let musicBytes = 0;
  let musicCount = 0;
  for (const track of tracks) {
    if (track.id.startsWith("netease_")) continue;
    const blob = await getAudioBlob(track.id).catch(() => null);
    if (!blob) continue;
    musicBytes += blob.size;
    musicCount += 1;
  }
  stats.push(makeStat("local_music", musicBytes, musicCount));

  onProgress?.("统计栖所房间图…");
  const layouts = await listDwellingLayouts();
  let dwellingBytes = 0;
  let dwellingCount = 0;
  for (const { layout } of layouts) {
    for (const ref of collectRoomImageRefs(layout)) {
      const stored = await loadMediaBlob(ref).catch(() => null);
      if (!stored) continue;
      dwellingBytes += stored.blob.size;
      dwellingCount += 1;
    }
  }
  stats.push(makeStat("dwelling_images", dwellingBytes, dwellingCount));

  onProgress?.("统计阅读原始文件…");
  const deletableRawFiles = await listDeletableRawFiles();
  stats.push(makeStat(
    "reading_raw_files",
    deletableRawFiles.reduce((sum, item) => sum + item.bytes, 0),
    deletableRawFiles.length,
  ));

  onProgress?.("统计剧情与玩法数据…");
  const storyStats = await getStoryMessagesStats().catch(() => ({ count: 0, bytes: 0 }));
  stats.push(makeStat("story_records", storyStats.bytes, storyStats.count));

  const reverseIds = listAllReverseSessionIds();
  let reverseBytes = 0;
  for (const id of reverseIds) reverseBytes += estimateReverseSessionBytes(id);
  stats.push(makeStat("reverse_phone_records", reverseBytes, reverseIds.length));

  const checkPhoneStats = await getCheckPhoneSnapshotStats().catch(() => ({ count: 0, bytes: 0 }));
  stats.push(makeStat("checkphone_snapshots", checkPhoneStats.bytes, checkPhoneStats.count));

  const diaryEntries = loadDiaryEntries();
  stats.push(makeStat(
    "diary_records",
    diaryEntries.reduce((sum, entry) => sum + estimateValueBytes(entry), 0),
    diaryEntries.length,
  ));

  const vnStats = await getVnMessagesStats().catch(() => ({ count: 0, bytes: 0 }));
  stats.push(makeStat("vn_records", vnStats.bytes, vnStats.count));

  const facingKeys = kvKeysWithPrefix(FACING_MEETING_PREFIX);
  let facingBytes = 0;
  for (const key of facingKeys) {
    const raw = kvGet(key);
    if (raw) facingBytes += raw.length * 2;
  }
  stats.push(makeStat("facing_records", facingBytes, facingKeys.length));

  const mapStats = await getMapStorageStats().catch(() => ({ count: 0, bytes: 0 }));
  stats.push(makeStat("map_records", mapStats.bytes, mapStats.count));

  const interviewIssues = loadInterviewIssues();
  const interviewDrafts = loadInterviewDrafts();
  const coCreateSessions = loadCoCreateLibrary().sessions;
  const interviewCoCreateBytes =
    interviewIssues.reduce((sum, item) => sum + estimateValueBytes(item), 0)
    + interviewDrafts.reduce((sum, item) => sum + estimateValueBytes(item), 0)
    + coCreateSessions.reduce((sum, item) => sum + estimateValueBytes(item), 0);
  stats.push(makeStat(
    "interview_cocreate_records",
    interviewCoCreateBytes,
    interviewIssues.length + interviewDrafts.length + coCreateSessions.length,
  ));

  const bmSessions = loadBlackMarketSceneSessions();
  const gameState = loadGameState();
  const theaterGameBytes =
    bmSessions.reduce((sum, item) => sum + estimateValueBytes(item), 0)
    + gameState.saves.reduce((sum, item) => sum + estimateValueBytes(item), 0)
    + gameState.gameEvents.reduce((sum, item) => sum + estimateValueBytes(item), 0);
  stats.push(makeStat(
    "theater_game_records",
    theaterGameBytes,
    bmSessions.length + gameState.saves.length + gameState.gameEvents.length,
  ));

  const mixSessions = loadMixSessions();
  stats.push(makeStat(
    "mixology_records",
    mixSessions.reduce((sum, item) => sum + estimateValueBytes(item), 0),
    mixSessions.length,
  ));

  let wbBytes = 0;
  let wbCount = 0;
  try {
    const scenes = await getAllScenes();
    wbCount += scenes.length;
    for (const scene of scenes) {
      wbBytes += estimateValueBytes(scene.objects) + (scene.name?.length ?? 0) * 2 + 128;
      for (const blob of Object.values(scene.blobs || {})) {
        wbBytes += blob?.size ?? 0;
      }
    }
  } catch { /* ignore */ }
  try {
    const modelStats = await getUserModelsStats();
    wbCount += modelStats.count;
    wbBytes += modelStats.bytes;
  } catch { /* ignore */ }
  stats.push(makeStat("world_builder_records", wbBytes, wbCount));

  onProgress?.("扫描残留媒体（全库引用检查，需要一点时间）…");
  const orphans = await collectOrphanMedia().catch(() => []);
  stats.push(makeStat("orphan_media", orphans.reduce((sum, item) => sum + item.bytes, 0), orphans.length));

  return stats.sort((a, b) => b.bytes - a.bytes);
}

function themeAssetIdFromUrl(value: string | undefined): string | null {
  if (!value?.startsWith("asset://")) return null;
  return value.slice("asset://".length).trim() || null;
}

// ── 清理 ──

function cutoffMs(keepDays?: number): number {
  if (!keepDays || keepDays <= 0) return Number.POSITIVE_INFINITY; // 全部清理
  return Date.now() - keepDays * 24 * 60 * 60 * 1000;
}

function isBeforeCutoff(value: string | number | undefined, cutoff: number): boolean {
  if (cutoff === Number.POSITIVE_INFINITY) return true;
  if (value === undefined || value === null || value === "") return true; // 没有时间戳的按最旧算
  const parsed = typeof value === "number" ? value : Date.parse(value);
  return !Number.isFinite(parsed) || parsed < cutoff;
}

/** 语音/视频/文件消息：删掉媒体本体，保留气泡（时长、文件名等元信息不动）。 */
async function cleanChatGenericMedia(message: ChatMessage, nowIso: string): Promise<number> {
  const seen = new Set<string>();
  let freedBytes = 0;
  const ref = message.mediaUrl;
  if (ref && isMediaStoreRef(ref)) {
    const stored = await loadMediaBlob(ref).catch(() => null);
    freedBytes += stored?.blob.size ?? 0;
    await deleteMediaRef(ref).catch(() => undefined);
    seen.add(ref);
  } else if (ref) {
    freedBytes += estimateValueBytes(ref);
  }
  const nextMediaData: ChatMessage["mediaData"] = {
    ...message.mediaData,
    mediaCleanedAt: nowIso,
  };
  const cached = updateChatMessage(message.id, { mediaUrl: undefined, mediaData: nextMediaData });
  await chatDb.messages.put(cached ?? { ...message, mediaUrl: undefined, mediaData: nextMediaData });
  return freedBytes;
}

async function clearChatCategory(kind: ChatMediaClass, keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const nowIso = new Date().toISOString();
  const messages = await chatDb.messages.toArray().catch(() => [] as ChatMessage[]);
  let cleared = 0;
  let freedBytes = 0;
  let strippedThemeAssetRefs = false;
  for (const message of messages) {
    if (chatMediaClass(message) !== kind) continue;
    if (!isBeforeCutoff(message.createdAt, cutoff)) continue;
    if (kind === "image") {
      if (isChatXiaohongshuShareImage(message)) {
        freedBytes += await cleanChatXiaohongshuShareImage(message, nowIso).catch(() => 0);
        strippedThemeAssetRefs = true;
      } else {
        freedBytes += await cleanChatImage(message, nowIso).catch(() => 0);
      }
    } else {
      freedBytes += await cleanChatGenericMedia(message, nowIso).catch(() => 0);
    }
    cleared += 1;
  }
  // 小红书分享图存在主题素材库里，剥掉引用后立刻回收孤儿素材，让释放真实发生。
  if (strippedThemeAssetRefs) {
    const orphan = await cleanupOrphanThemeAssets().catch(() => ({ deletedAssets: 0, freedBytes: 0 }));
    freedBytes += orphan.freedBytes;
  }
  return { cleared, freedBytes };
}

async function clearMomentsImages(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const nowIso = new Date().toISOString();
  await hydrateMomentsStorage().catch(() => undefined);
  const posts = await momentsDb.posts.toArray().catch(() => []);
  let cleared = 0;
  let freedBytes = 0;
  let strippedThemeAssetRefs = false;
  for (const post of posts) {
    if (!post.photoUrl) continue;
    if (!isBeforeCutoff(post.createdAt, cutoff)) continue;
    if (themeAssetIdFromUrl(post.photoUrl)) strippedThemeAssetRefs = true;
    else freedBytes += estimateValueBytes(post.photoUrl);
    const updated = updateMomentPost(post.id, { photoUrl: undefined, photoCleanedAt: nowIso });
    if (updated) await momentsDb.posts.put(updated);
    cleared += 1;
  }
  if (strippedThemeAssetRefs) {
    const orphan = await cleanupOrphanThemeAssets().catch(() => ({ deletedAssets: 0, freedBytes: 0 }));
    freedBytes += orphan.freedBytes;
  }
  if (cleared > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("moments-updated"));
  }
  return { cleared, freedBytes };
}

async function clearXiaohongshuImages(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const nowIso = new Date().toISOString();
  let state = loadXiaohongshuState();
  let cleared = 0;
  for (const note of state.notes) {
    if (!note.imageAssetId) continue;
    if (!isBeforeCutoff(note.createdAt, cutoff)) continue;
    state = {
      ...state,
      notes: state.notes.map((item) => (item.id === note.id
        ? { ...item, imageAssetId: undefined, imageCleanedAt: nowIso, updatedAt: nowIso }
        : item)),
    };
    cleared += 1;
  }
  let freedBytes = 0;
  if (cleared > 0) {
    saveXiaohongshuState(state);
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("xiaohongshu-updated"));
    const orphan = await cleanupOrphanThemeAssets().catch(() => ({ deletedAssets: 0, freedBytes: 0 }));
    freedBytes = orphan.freedBytes;
  }
  return { cleared, freedBytes };
}

async function clearLocalMusic(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const tracks = await loadAllTracks().catch(() => []);
  let cleared = 0;
  let freedBytes = 0;
  for (const track of tracks) {
    if (track.id.startsWith("netease_")) continue;
    if (!isBeforeCutoff(track.lastPlayedAt || track.addedAt, cutoff)) continue;
    const blob = await getAudioBlob(track.id).catch(() => null);
    await deleteTrack(track.id).catch(() => undefined);
    cleared += 1;
    freedBytes += blob?.size ?? 0;
  }
  if (cleared > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("music-library-updated"));
  }
  return { cleared, freedBytes };
}

async function clearDwellingImages(): Promise<StorageClearResult> {
  const layouts = await listDwellingLayouts();
  let cleared = 0;
  let freedBytes = 0;
  for (const { characterId, layout } of layouts) {
    const refs = collectRoomImageRefs(layout);
    if (refs.length === 0) continue;
    for (const ref of refs) {
      const stored = await loadMediaBlob(ref).catch(() => null);
      freedBytes += stored?.blob.size ?? 0;
      await deleteMediaRef(ref).catch(() => undefined);
      cleared += 1;
    }
    const nextLayout = {
      ...layout,
      rooms: layout.rooms.map((room) => (room.imageAssetId ? { ...room, imageAssetId: undefined } : room)),
    };
    await saveDwellingLayout(characterId, nextLayout);
  }
  return { cleared, freedBytes };
}

/** 可删除的原始文件 = 非 PDF 书的原件（TXT/EPUB 章节已入库）+ 书已删除的孤儿原件。
 *  PDF 的正文渲染和章节懒解析都要现读原文件，删了书就打不开了，必须保留。 */
async function listDeletableRawFiles(): Promise<Array<{ bookId: string; bytes: number }>> {
  const [summaries] = await Promise.all([
    listRawFileSummaries(),
    hydrateReadingStorage().catch(() => undefined),
  ]);
  if (summaries.length === 0) return [];
  const pdfBookIds = new Set(loadBooks().filter((book) => book.format === "pdf").map((book) => book.id));
  return summaries.filter((item) => !pdfBookIds.has(item.bookId));
}

async function clearReadingRawFiles(): Promise<StorageClearResult> {
  const deletable = await listDeletableRawFiles();
  let cleared = 0;
  let freedBytes = 0;
  for (const item of deletable) {
    try {
      await deleteRawFile(item.bookId);
    } catch {
      continue;
    }
    cleared += 1;
    freedBytes += item.bytes;
  }
  return { cleared, freedBytes };
}

async function clearOrphanMedia(): Promise<StorageClearResult> {
  const orphans = await collectOrphanMedia();
  let cleared = 0;
  let freedBytes = 0;
  for (const orphan of orphans) {
    // 单个删除失败不中断整批，下次扫描还会看到它。
    try {
      await deleteMediaRef(`media-store://${orphan.id}`);
    } catch {
      continue;
    }
    cleared += 1;
    freedBytes += orphan.bytes;
  }
  return { cleared, freedBytes };
}

async function preserveBeforeAppRecordClear(): Promise<void> {
  await preserveAllShortTermMemoriesForAllCharacters().catch(() => undefined);
}

async function clearChatRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await hydrateChatStorage().catch(() => undefined);
  await preserveBeforeAppRecordClear();

  let cleared = 0;
  let freedBytes = 0;
  const sessions = loadChatSessions();
  for (const session of sessions) {
    const messages = loadChatMessages(session.id);
    const toDelete = messages.filter((msg) => isBeforeCutoff(msg.createdAt, cutoff));
    if (toDelete.length > 0) {
      for (const msg of toDelete) freedBytes += estimateValueBytes(msg);
      cleared += deleteChatMessagesByIds(session.id, toDelete.map((m) => m.id), {
        preserveShortTermMemory: true,
      });
    }
    const turns = loadChatOfflineTurns(session.id);
    if (turns.length > 0) {
      const kept = turns.filter((turn) => !isBeforeCutoff(turn.createdAt, cutoff));
      if (kept.length !== turns.length) {
        for (const turn of turns) {
          if (isBeforeCutoff(turn.createdAt, cutoff)) {
            freedBytes += estimateValueBytes(turn);
            cleared += 1;
          }
        }
        if (kept.length === 0) kvRemove(`ai_phone_chat_offline_turns:${session.id}`);
        else saveChatOfflineTurns(session.id, kept);
      }
    }
  }
  if (cleared > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("chat-messages-updated"));
  }
  return { cleared, freedBytes };
}

async function clearStoryRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  return clearStoryMessagesBefore(cutoff, { preserveShortTermMemory: true });
}

async function clearReversePhoneRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const ids = listAllReverseSessionIds();
  let cleared = 0;
  let freedBytes = 0;
  for (const id of ids) {
    const session = loadReverseSession(id, false);
    if (!isBeforeCutoff(session?.updatedAt || session?.createdAt, cutoff)) continue;
    const bytes = estimateReverseSessionBytes(id);
    const removed = await deleteReverseSession(id).catch(() => false);
    if (removed) {
      cleared += 1;
      freedBytes += bytes;
    }
  }
  return { cleared, freedBytes };
}

async function clearCheckPhoneSnapshotsCategory(): Promise<StorageClearResult> {
  await preserveBeforeAppRecordClear();
  return clearAllCheckPhoneSnapshots();
}

async function clearMomentsRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await hydrateMomentsStorage().catch(() => undefined);
  await preserveBeforeAppRecordClear();
  const posts = loadMomentPosts();
  let cleared = 0;
  let freedBytes = 0;
  let hadThemeAssets = false;
  for (const post of posts) {
    if (!isBeforeCutoff(post.createdAt, cutoff)) continue;
    if (themeAssetIdFromUrl(post.photoUrl)) hadThemeAssets = true;
    freedBytes += estimateValueBytes(post);
    deleteMomentPost(post.id, { preserveShortTermMemory: true });
    cleared += 1;
  }
  if (hadThemeAssets) {
    const orphan = await cleanupOrphanThemeAssets().catch(() => ({ deletedAssets: 0, freedBytes: 0 }));
    freedBytes += orphan.freedBytes;
  }
  if (cleared > 0 && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("moments-updated"));
  }
  return { cleared, freedBytes };
}

async function clearXiaohongshuRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  const state = loadXiaohongshuState();
  const kept: typeof state.notes = [];
  let cleared = 0;
  let freedBytes = 0;
  let hadAssets = false;
  for (const note of state.notes) {
    if (isBeforeCutoff(note.createdAt, cutoff)) {
      freedBytes += estimateValueBytes(note);
      if (note.imageAssetId || note.imageAssetIds?.length) hadAssets = true;
      cleared += 1;
    } else {
      kept.push(note);
    }
  }
  if (cleared > 0) {
    saveXiaohongshuState({ ...state, notes: kept });
    if (hadAssets) {
      const orphan = await cleanupOrphanThemeAssets().catch(() => ({ deletedAssets: 0, freedBytes: 0 }));
      freedBytes += orphan.freedBytes;
    }
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("xiaohongshu-updated"));
  }
  return { cleared, freedBytes };
}

async function clearDiaryRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  const entries = loadDiaryEntries();
  let cleared = 0;
  let freedBytes = 0;
  for (const entry of entries) {
    if (!isBeforeCutoff(entry.createdAt, cutoff)) continue;
    freedBytes += estimateValueBytes(entry);
    deleteDiaryEntry(entry.id, { preserveShortTermMemory: true });
    cleared += 1;
  }
  return { cleared, freedBytes };
}

async function clearVnRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  return clearVnMessagesBefore(cutoff);
}

async function clearFacingRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  const keys = kvKeysWithPrefix(FACING_MEETING_PREFIX);
  let cleared = 0;
  let freedBytes = 0;
  for (const key of keys) {
    const raw = kvGet(key);
    if (!raw) continue;
    let ts: string | undefined;
    try {
      const meeting = JSON.parse(raw) as Partial<FacingMeeting>;
      ts = meeting.updatedAt || meeting.createdAt;
    } catch { /* corrupt record, allow cleanup */ }
    if (!isBeforeCutoff(ts, cutoff)) continue;
    freedBytes += raw.length * 2;
    kvRemove(key);
    cleared += 1;
  }
  return { cleared, freedBytes };
}

async function clearMapRecords(): Promise<StorageClearResult> {
  await preserveBeforeAppRecordClear();
  return clearAllMapData();
}

async function clearInterviewCocreateRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  let cleared = 0;
  let freedBytes = 0;
  for (const issue of loadInterviewIssues()) {
    if (!isBeforeCutoff(issue.createdAt, cutoff)) continue;
    freedBytes += estimateValueBytes(issue);
    deleteInterviewIssue(issue.id);
    cleared += 1;
  }
  for (const draft of loadInterviewDrafts()) {
    if (!isBeforeCutoff(draft.updatedAt || draft.createdAt, cutoff)) continue;
    freedBytes += estimateValueBytes(draft);
    deleteInterviewDraft(draft.id);
    cleared += 1;
  }
  for (const session of loadCoCreateLibrary().sessions) {
    if (!isBeforeCutoff(session.updatedAt || session.createdAt, cutoff)) continue;
    freedBytes += estimateValueBytes(session);
    deleteCoCreateSession(session.id);
    cleared += 1;
  }
  return { cleared, freedBytes };
}

async function clearTheaterGameRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  let cleared = 0;
  let freedBytes = 0;
  for (const session of loadBlackMarketSceneSessions()) {
    if (!isBeforeCutoff(session.updatedAt || session.startedAt, cutoff)) continue;
    freedBytes += estimateValueBytes(session);
    discardBlackMarketSceneSession(session.id);
    cleared += 1;
  }
  const gameState = loadGameState();
  const keptSaves: typeof gameState.saves = [];
  for (const save of gameState.saves) {
    if (isBeforeCutoff(save.updatedAt, cutoff)) {
      freedBytes += estimateValueBytes(save);
      cleared += 1;
    } else {
      keptSaves.push(save);
    }
  }
  const keptEvents: typeof gameState.gameEvents = [];
  for (const event of gameState.gameEvents) {
    if (isBeforeCutoff(event.timestamp, cutoff)) {
      freedBytes += estimateValueBytes(event);
      cleared += 1;
    } else {
      keptEvents.push(event);
    }
  }
  if (keptSaves.length !== gameState.saves.length || keptEvents.length !== gameState.gameEvents.length) {
    saveGameState({ ...gameState, saves: keptSaves, gameEvents: keptEvents });
  }
  return { cleared, freedBytes };
}

async function clearMixologyRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const sessions = loadMixSessions();
  let cleared = 0;
  let freedBytes = 0;
  for (const session of sessions) {
    if (!isBeforeCutoff(session.updatedAt || session.createdAt, cutoff)) continue;
    freedBytes += estimateValueBytes(session);
    deleteMixSession(session.id);
    cleared += 1;
  }
  return { cleared, freedBytes };
}

async function clearWorldBuilderRecords(): Promise<StorageClearResult> {
  let cleared = 0;
  let freedBytes = 0;
  try {
    const scenes = await getAllScenes();
    cleared += scenes.length;
    for (const scene of scenes) {
      freedBytes += estimateValueBytes(scene.objects) + (scene.name?.length ?? 0) * 2 + 128;
      for (const blob of Object.values(scene.blobs || {})) freedBytes += blob?.size ?? 0;
    }
    if (scenes.length > 0) await clearAllScenes();
  } catch { /* ignore */ }
  try {
    const modelStats = await getUserModelsStats();
    cleared += modelStats.count;
    freedBytes += modelStats.bytes;
    if (modelStats.count > 0) await clearAllModels();
  } catch { /* ignore */ }
  return { cleared, freedBytes };
}

export async function clearStorageCategory(
  id: StorageCategoryId,
  options: { keepDays?: number } = {},
): Promise<StorageClearResult> {
  switch (id) {
    case "chat_images": return clearChatCategory("image", options.keepDays);
    case "chat_voice": return clearChatCategory("voice", options.keepDays);
    case "chat_media_files": return clearChatCategory("file", options.keepDays);
    case "moments_images": return clearMomentsImages(options.keepDays);
    case "xiaohongshu_images": return clearXiaohongshuImages(options.keepDays);
    case "local_music": return clearLocalMusic(options.keepDays);
    case "dwelling_images": return clearDwellingImages();
    case "theme_assets": {
      const result = await cleanupOrphanThemeAssets();
      return { cleared: result.deletedAssets, freedBytes: result.freedBytes };
    }
    case "reading_raw_files": return clearReadingRawFiles();
    case "orphan_media": return clearOrphanMedia();
    case "chat_records": return clearChatRecords(options.keepDays);
    case "story_records": return clearStoryRecords(options.keepDays);
    case "reverse_phone_records": return clearReversePhoneRecords(options.keepDays);
    case "checkphone_snapshots": return clearCheckPhoneSnapshotsCategory();
    case "moments_records": return clearMomentsRecords(options.keepDays);
    case "xiaohongshu_records": return clearXiaohongshuRecords(options.keepDays);
    case "diary_records": return clearDiaryRecords(options.keepDays);
    case "vn_records": return clearVnRecords(options.keepDays);
    case "facing_records": return clearFacingRecords(options.keepDays);
    case "map_records": return clearMapRecords();
    case "interview_cocreate_records": return clearInterviewCocreateRecords(options.keepDays);
    case "theater_game_records": return clearTheaterGameRecords(options.keepDays);
    case "mixology_records": return clearMixologyRecords(options.keepDays);
    case "world_builder_records": return clearWorldBuilderRecords();
  }
}
