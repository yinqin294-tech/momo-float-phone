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
import {
  isKvHydrated,
  kvEstimateDiskBytesByKeys,
  kvEstimatePrefixDiskBytes,
  kvGet,
  kvKeysWithPrefix,
  kvRemove,
  kvSet,
} from "./kv-db";
import { flushAccountStorage, listAllAccountIds, loadAccountHot, saveAccountHot } from "./account-storage";
import { loadOwnerCalendarPlans, removeEmptyCalendarWeekPlan, replaceCalendarWeekItems } from "./calendar-storage";
import { loadCharacters } from "./character-storage";
import { FIN_SMS_DEDUP_PREFIX, flushFinanceStorage } from "./finance-storage";
import { loadIntelStore, saveIntelStore } from "./intel-storage";
import { listAllLifeStateCharacterIds, loadCharacterLifeState, saveCharacterLifeState } from "./life-engine-storage";
import { isPermanentCalendarItem } from "./life-memory-bridge";
import { clearHistoricalMailRecords, getCleanableMailStorageStats } from "./mail-storage";
import {
  clearAllNovelLibrary,
  clearNovelDiscoveryPitchesCache,
  getNovelLibraryStorageStats,
} from "./novel-storage";
import {
  SHOP_ACCOUNT_PREFIX,
  SHOP_CACHE_KEY,
  SHOP_CONFIG_KEY,
  SHOP_GEO_KEY,
  flushShopStorage,
  loadShopAccountData,
  loadShopCache,
  pruneShopCacheSafely,
  saveShopAccountData,
} from "./shop-storage";
import { collectProtectedShopProductIds } from "./storage-optimizer";
import { WORLD_EVENT_MAX_COUNT, loadRecentWorldEvents, pruneWorldEventsBefore } from "./world-event-bus";
import { loadWorldEncounterCards, pruneWorldEncounterCardsBefore } from "./world-story-encounter";
import {
  cleanChatImage,
  cleanChatXiaohongshuShareImage,
  cleanupOrphanThemeAssets,
  isChatImageMessage,
  isChatXiaohongshuShareImage,
  listThemeAssetSummaries,
  scanAllStorageStrings,
  scanOrphanThemeAssets,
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
import {
  cleanupLegacyReadingRawFiles,
  clearAllReadingBooks,
  clearReadingAnnotationsBefore,
  deleteRawFile,
  getReadingStorageBreakdown,
  hydrateReadingStorage,
  listRawFileSummaries,
  loadBooks,
} from "./reading-storage";
import { loadXiaohongshuState, saveXiaohongshuState } from "./xiaohongshu-storage";
import type {
  XhsCharacterPrivateBucket,
  XhsContentBucket,
  XhsCoreBucket,
  XhsLiveBucket,
  XhsLiveRoomRecord,
  XhsNoteV2,
  XhsSocialBucket,
  XhsUserPrivateBucket,
} from "./xiaohongshu-v2-types";
import {
  XHS_V2_CHAR_PREFIX,
  XHS_V2_WORLD_PREFIX,
  emitXhsV2ScopedUpdate,
  loadXhsWorldRegistry,
} from "./xiaohongshu-v2-world";
import { deleteDiaryEntry, loadDiaryEntries } from "./diary-entry-storage";
import { clearStoryMessagesBefore, getStoryMessagesStats } from "./story-storage";
import {
  REVERSE_PREFIX,
  cleanupOrphanReverseMedia,
  clearReverseSessionReplayFrames,
  deleteReverseSession,
  estimateReverseSessionDiskBytes,
  estimateReverseStorageDiskBreakdown,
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
import { clearStickerEmbeddings, getStickerEmbeddingStorageStats } from "./sticker-embedding";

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
  | "sticker_embeddings"
  | "reverse_phone_replays"
  | "reading_raw_files"
  | "reading_library"
  | "orphan_media"
  | "chat_records"
  | "story_records"
  | "reverse_phone_records"
  | "checkphone_snapshots"
  | "moments_records"
  | "xiaohongshu_records"
  | "xiaohongshu_legacy_backup"
  | "mail_records"
  | "diary_records"
  | "vn_records"
  | "facing_records"
  | "map_records"
  | "interview_cocreate_records"
  | "theater_game_records"
  | "mixology_records"
  | "world_builder_records"
  | "shopping_v2_records"
  | "finance_wallet_logs"
  | "intel_records"
  | "world_life_records";

export type StorageCategoryGroup = "media" | "app_records";

export type StorageSubCategoryStat = {
  id: string;
  label: string;
  description?: string;
  bytes: number;
  count: number;
};

export type StorageCategoryStat = {
  id: StorageCategoryId;
  group: StorageCategoryGroup;
  label: string;
  description: string;
  bytes: number;
  count: number;
  /** 支持「保留最近 N 天」粒度（按内容创建/最近使用时间） */
  supportsKeepDays: boolean;
  /** 可选补充说明（如主题总素材体积供参考） */
  note?: string;
  /** 高危操作警示（弹窗内以醒目样式展示，防误删） */
  dangerWarning?: string;
  /** 可选分项明细（弹窗内支持用户独立勾选要清理的子项） */
  subStats?: StorageSubCategoryStat[];
};

export type StorageClearOptions = {
  keepDays?: number;
  /** 当类别带有 subStats（如阅读书库与同人文）时，指定勾选要清理的子项 ID */
  subKeys?: string[];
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
    label: "小红书 V2 图片与直播画面",
    description: "全部世界共享池笔记的单图/多图与已结束直播间画面。清理后保留笔记文字、直播回顾、账号头像、主页封面与自定义礼物图。",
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
    label: "桌面与主题 · 闲置美化素材",
    description: "仅展示并清理确定脱离当前界面、全部已保存主题预设及业务引用的孤儿壁纸/图标/旧字体/图片，绝不影响正在使用的美化方案。",
    supportsKeepDays: false,
  },
  sticker_embeddings: {
    group: "media",
    label: "表情包语义向量缓存（AiPhoneStickerEmbeddingDB）",
    description: "仅清理本地表情包语义向量索引，绝不删除任何表情包图片或图集配置。需要语义联想/角色匹配时，可随时在表情包管理中重新向量化重建。",
    supportsKeepDays: false,
  },
  reverse_phone_replays: {
    group: "media",
    label: "反查手机 · 仅清理回放画面帧",
    description: "仅清理反查手机回放画面帧与冻结图片（体积大头），完整保留全部查岗文字过程、任务明细、短期记忆、权限设置与浏览器记录。",
    supportsKeepDays: true,
  },
  reading_raw_files: {
    group: "app_records",
    label: "阅读 · AI 伴读批注与导入缓存",
    description: "清理 AI 伴读批注（支持按天数保留）、非 PDF/孤儿原始文件、导入诊断缓存与同人文刷书单缓存。绝对保护全部已导入书籍、章节正文、进度、PDF 原文、同人文作品与阅读外观/字体。",
    supportsKeepDays: true,
  },
  reading_library: {
    group: "app_records",
    label: "阅读 · 已导入书籍与同人文库",
    description: "本地书架已导入的 TXT/EPUB/PDF 书籍正文及 PDF 原文，与同人文小说库（AiPhoneNovelDB）。点击清理后可分开勾选，防误删珍藏书目。",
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
    label: "反查手机 · 彻底清理查岗历史",
    description: "角色查岗（含聊天/邮箱/小红书/钱包/金融/购物/收藏/浏览器/阅读）的历史记录、文字过程、回放画面帧与过期回执。清理前会确保写入角色短期记忆，严格保留权限设置与浏览器记录。",
    supportsKeepDays: true,
  },
  checkphone_snapshots: {
    group: "app_records",
    label: "查手机快照与缓存",
    description: "偷看角色手机生成的桌面清单、各 APP 快照与红点未读缓存。清理前已自动沉淀短期记忆并保留留痕事件，下次打开会自动重建。",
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
    label: "小红书 V2 内容与互动记录",
    description: "全部世界共享池的笔记/评论/热搜、私聊、粉丝群消息、已结束直播间及全用户/角色私有桶的通知、搜索历史与浏览足迹。清理前沉淀短期记忆，严格保留账号档案、马甲掉马状态、关注、黑名单、世界观与经济账本核心资产。",
    supportsKeepDays: true,
  },
  xiaohongshu_legacy_backup: {
    group: "app_records",
    label: "小红书历史迁移残留（旧版 V1 & 老单用户桶）",
    description: "仅清理迁移后留存的历史回滚副本，不影响当前小红书 V2 任何数据（仅在确认世界共享池迁移完成且非空时开放清理）。",
    supportsKeepDays: false,
  },
  mail_records: {
    group: "app_records",
    label: "邮箱记录（历史已读非星标邮件）",
    description: "已读且非星标的历史邮件线索与过期去重缓存。清理前会自动沉淀短期记忆，完整保留邮箱账号配置、星标邮件、未读邮件与草稿。",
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
  shopping_v2_records: {
    group: "app_records",
    label: "新版购物商城（缓存与历史）",
    description: "商城商品/店铺浏览缓存、旧浏览足迹、已完结历史订单、已过期优惠券与短信去重索引。清理后完整保留收货地址、购物车、收藏、进行中订单及聊天商品卡片快照。",
    supportsKeepDays: true,
  },
  finance_wallet_logs: {
    group: "app_records",
    label: "钱包与金融（历史流水与缓存）",
    description: "历史收支流水、访问日志、旧提醒、已完结交易记录与公司详情缓存。绝对保护现金余额、在途资金、银行卡、理财借条、股市股权、副卡与审计备份，严守资金守恒。",
    supportsKeepDays: true,
  },
  intel_records: {
    group: "app_records",
    label: "情报系统（已完结委托与往来）",
    description: "已完结的情报委托、对应情报条目与执行者往来记录。清理前会沉淀短期记忆，完整保留进行中委托、目标档案与情报设置。",
    supportsKeepDays: true,
  },
  world_life_records: {
    group: "app_records",
    label: "世界事件、日程与突发事件",
    description: "历史世界事件、偶遇事件卡、已结束突发事件历史与过期普通日常日程。清理前会沉淀短期记忆，完整保留进行中突发事件、人生烙印、约定备忘、重大事项与里程碑。",
    supportsKeepDays: true,
  },
};

const SHOP_SPACE_META_KEYS = new Set<string>([
  SHOP_CACHE_KEY,
  SHOP_GEO_KEY,
  SHOP_CONFIG_KEY,
  "shop:flash_sales",
]);
const FIN_COMPANY_DETAIL_PREFIX = "fin:codetail:";
const SHOP_SMS_DEDUP_PREFIX = "shop_sms:";
const FINISHED_SHOP_ORDER_STATUSES = new Set<string>(["completed", "canceled", "refunded"]);

function listShopAccountStorageIds(): string[] {
  const ids: string[] = [];
  for (const key of kvKeysWithPrefix(SHOP_ACCOUNT_PREFIX)) {
    if (SHOP_SPACE_META_KEYS.has(key)) continue;
    const id = key.slice(SHOP_ACCOUNT_PREFIX.length);
    if (id) ids.push(id);
  }
  return ids;
}

function makeStat(
  id: StorageCategoryId,
  bytes: number,
  count: number,
  extra?: Partial<Pick<StorageCategoryStat, "description" | "note" | "dangerWarning" | "subStats">>,
): StorageCategoryStat {
  return { id, ...CATEGORY_META[id], ...extra, bytes, count };
}

function formatCompactSize(bytes: number): string {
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

const READING_DIAG_KV_KEYS = ["reading-import-diagnostic-v1", "reading_import_diag_v1"] as const;
const XHS_LEGACY_V1_KEY = "ai_phone_xiaohongshu_state_v1";
const XHS_LEGACY_OWNER_BUCKETS = new Set(["accounts", "content", "social", "live"]);

function collectXhsNoteAssetIds(note: Pick<XhsNoteV2, "imageAssetId" | "imageAssetIds">): string[] {
  const ids = new Set<string>();
  if (typeof note.imageAssetId === "string" && note.imageAssetId.trim()) {
    ids.add(note.imageAssetId.trim());
  }
  if (Array.isArray(note.imageAssetIds)) {
    for (const item of note.imageAssetIds) {
      if (typeof item === "string" && item.trim()) ids.add(item.trim());
    }
  }
  return Array.from(ids);
}

function parseJsonSafe<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 扫描确认已完成世界共享池迁移且世界池非空的历史只读回滚副本键（绝不含当前 V2 世界池、core/private/economy）。 */
function collectCleanableXhsLegacyKeys(): string[] {
  if (typeof window === "undefined" || !isKvHydrated()) return [];
  const allXhsKeys = kvKeysWithPrefix("xhs:v2:");
  if (allXhsKeys.length === 0) return [];

  // 1. 验证至少存在一个非空的世界共享池（accounts 或 content 非空）
  let hasNonEmptyWorldPool = false;
  for (const key of allXhsKeys) {
    if (!key.startsWith(XHS_V2_WORLD_PREFIX)) continue;
    if (key.endsWith(":accounts")) {
      const bucket = parseJsonSafe<{ accounts?: Record<string, unknown> }>(kvGet(key));
      if (bucket?.accounts && Object.keys(bucket.accounts).length > 0) {
        hasNonEmptyWorldPool = true;
        break;
      }
    } else if (key.endsWith(":content")) {
      const bucket = parseJsonSafe<{ notes?: unknown[] }>(kvGet(key));
      if (Array.isArray(bucket?.notes) && bucket.notes.length > 0) {
        hasNonEmptyWorldPool = true;
        break;
      }
    }
  }
  if (!hasNonEmptyWorldPool) return [];

  const registry = loadXhsWorldRegistry();
  const migratedSet = new Set(registry.migratedOwnerUserIds);
  const eligible: string[] = [];

  // 2. 旧单用户桶：仅当 ownerId 已登记在 migratedOwnerUserIds 中，且键为 accounts/content/social/live
  let anyMigratedFromV1 = false;
  for (const key of allXhsKeys) {
    if (key.startsWith(XHS_V2_WORLD_PREFIX) || key.startsWith(XHS_V2_CHAR_PREFIX)) continue;
    const rest = key.slice("xhs:v2:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) continue;
    const ownerId = rest.slice(0, sep);
    const bucket = rest.slice(sep + 1);
    if (!ownerId || ownerId === "world" || ownerId === "char") continue;
    if (bucket === "core") {
      const core = parseJsonSafe<Partial<XhsCoreBucket>>(kvGet(key));
      if (core?.migratedFromLegacyV1) anyMigratedFromV1 = true;
      continue;
    }
    if (XHS_LEGACY_OWNER_BUCKETS.has(bucket) && migratedSet.has(ownerId)) {
      eligible.push(key);
    }
  }

  // 3. 旧版 V1 键：确认已迁移且世界池非空时才允许清理
  if (kvGet(XHS_LEGACY_V1_KEY) && (anyMigratedFromV1 || migratedSet.size > 0)) {
    eligible.push(XHS_LEGACY_V1_KEY);
  }

  return eligible;
}

/** 扫描小红书 V2 全生态（全部世界共享池 + 全用户/角色私有桶），按真实落盘字节折算可清理记录与媒体占用。 */
async function scanXiaohongshuV2Space(
  themeBytesById: Map<string, number>,
  mediaBytesById: Map<string, number>,
): Promise<{
  recordBytes: number;
  recordCount: number;
  imageBytes: number;
  imageCount: number;
  legacyBytes: number;
  legacyCount: number;
}> {
  const allWorldKeys = kvKeysWithPrefix(XHS_V2_WORLD_PREFIX);
  const allV2Keys = kvKeysWithPrefix("xhs:v2:");
  const privateKeys = allV2Keys.filter((key) => {
    if (key.startsWith(XHS_V2_WORLD_PREFIX)) return false;
    return key.endsWith(":private");
  });

  const legacyKeys = collectCleanableXhsLegacyKeys();
  const keysToMeasure = Array.from(new Set([...allWorldKeys, ...privateKeys, ...legacyKeys]));
  const diskBytesMap = keysToMeasure.length > 0
    ? await kvEstimateDiskBytesByKeys(keysToMeasure).catch(() => new Map<string, number>())
    : new Map<string, number>();

  let legacyBytes = 0;
  for (const key of legacyKeys) {
    legacyBytes += diskBytesMap.get(key) ?? estimateValueBytes(kvGet(key) ?? "");
  }

  let recordBytes = 0;
  let recordCount = 0;
  let imageBytes = 0;
  let imageCount = 0;
  const seenThemeAssets = new Set<string>();
  const seenMediaRefs = new Set<string>();

  const hasWorldContentOrLive = allWorldKeys.some(
    (k) => k.endsWith(":content") || k.endsWith(":social") || k.endsWith(":live"),
  );

  if (hasWorldContentOrLive) {
    for (const key of allWorldKeys) {
      const raw = kvGet(key);
      if (!raw) continue;
      const diskBytes = diskBytesMap.get(key) ?? estimateValueBytes(raw);
      const rawEst = Math.max(1, estimateValueBytes(raw));
      const ratio = Math.min(1, diskBytes / rawEst);

      if (key.endsWith(":content")) {
        const bucket = parseJsonSafe<Partial<XhsContentBucket>>(raw);
        if (!bucket) continue;
        const notes = Array.isArray(bucket.notes) ? bucket.notes : [];
        const hotTrends = Array.isArray(bucket.hotTrends) ? bucket.hotTrends : [];
        const notifications = Array.isArray(bucket.notifications) ? bucket.notifications : [];
        const searchHistory = Array.isArray(bucket.searchHistory) ? bucket.searchHistory : [];
        let cleanablePlain = 0;
        for (const note of notes) {
          recordCount += 1;
          cleanablePlain += estimateValueBytes(note);
          for (const assetId of collectXhsNoteAssetIds(note)) {
            if (seenThemeAssets.has(assetId)) continue;
            const b = themeBytesById.get(assetId) ?? 0;
            if (b > 0) {
              seenThemeAssets.add(assetId);
              imageBytes += b;
              imageCount += 1;
            }
          }
        }
        if (hotTrends.length > 0) {
          recordCount += hotTrends.length;
          cleanablePlain += estimateValueBytes(hotTrends);
        }
        if (notifications.length > 0) {
          recordCount += notifications.length;
          cleanablePlain += estimateValueBytes(notifications);
        }
        if (searchHistory.length > 0) {
          recordCount += searchHistory.length;
          cleanablePlain += estimateValueBytes(searchHistory);
        }
        recordBytes += Math.min(diskBytes, Math.round(cleanablePlain * ratio));
      } else if (key.endsWith(":social")) {
        const bucket = parseJsonSafe<Partial<XhsSocialBucket>>(raw);
        if (!bucket) continue;
        let cleanablePlain = 0;
        const dmThreads = Array.isArray(bucket.dmThreads) ? bucket.dmThreads : [];
        for (const thread of dmThreads) {
          recordCount += Math.max(1, thread.messages?.length ?? 0);
          cleanablePlain += estimateValueBytes(thread);
        }
        const fanGroups = Array.isArray(bucket.fanGroups) ? bucket.fanGroups : [];
        for (const group of fanGroups) {
          if (group.dissolved) {
            recordCount += 1 + (group.messages?.length ?? 0);
            cleanablePlain += estimateValueBytes(group);
          } else if (Array.isArray(group.messages) && group.messages.length > 0) {
            recordCount += group.messages.length;
            cleanablePlain += estimateValueBytes(group.messages);
          }
        }
        recordBytes += Math.min(diskBytes, Math.round(cleanablePlain * ratio));
      } else if (key.endsWith(":live")) {
        const bucket = parseJsonSafe<Partial<XhsLiveBucket>>(raw);
        if (!bucket || !Array.isArray(bucket.rooms)) continue;
        let cleanablePlain = 0;
        for (const room of bucket.rooms) {
          // 严格跳过正在进行的直播间
          if (room.status !== "ended") continue;
          recordCount += 1;
          cleanablePlain += estimateValueBytes(room);
          if (room.stageMediaRef && isMediaStoreRef(room.stageMediaRef) && !seenMediaRefs.has(room.stageMediaRef)) {
            const b = mediaRefBytes(room.stageMediaRef, new Set(), mediaBytesById);
            if (b > 0) {
              seenMediaRefs.add(room.stageMediaRef);
              imageBytes += b;
              imageCount += 1;
            }
          }
          if (Array.isArray(room.stageMediaHistory)) {
            for (const item of room.stageMediaHistory) {
              if (!item?.mediaRef || !isMediaStoreRef(item.mediaRef) || seenMediaRefs.has(item.mediaRef)) continue;
              const b = mediaRefBytes(item.mediaRef, new Set(), mediaBytesById);
              if (b > 0) {
                seenMediaRefs.add(item.mediaRef);
                imageBytes += b;
                imageCount += 1;
              }
            }
          }
          if (room.stageImageAssetId && !seenThemeAssets.has(room.stageImageAssetId)) {
            const b = themeBytesById.get(room.stageImageAssetId) ?? 0;
            if (b > 0) {
              seenThemeAssets.add(room.stageImageAssetId);
              imageBytes += b;
              imageCount += 1;
            }
          }
        }
        recordBytes += Math.min(diskBytes, Math.round(cleanablePlain * ratio));
      }
    }

    // 用户私有桶与角色私有桶：统计通知、搜索历史、角色浏览足迹
    for (const key of privateKeys) {
      const raw = kvGet(key);
      if (!raw) continue;
      const diskBytes = diskBytesMap.get(key) ?? estimateValueBytes(raw);
      const rawEst = Math.max(1, estimateValueBytes(raw));
      const ratio = Math.min(1, diskBytes / rawEst);
      const bucket = parseJsonSafe<Partial<XhsUserPrivateBucket & XhsCharacterPrivateBucket>>(raw);
      if (!bucket) continue;
      let cleanablePlain = 0;
      if (Array.isArray(bucket.notifications) && bucket.notifications.length > 0) {
        recordCount += bucket.notifications.length;
        cleanablePlain += estimateValueBytes(bucket.notifications);
      }
      if (Array.isArray(bucket.searchHistory) && bucket.searchHistory.length > 0) {
        recordCount += bucket.searchHistory.length;
        cleanablePlain += estimateValueBytes(bucket.searchHistory);
      }
      if (Array.isArray(bucket.viewedNoteIds) && bucket.viewedNoteIds.length > 0) {
        recordCount += bucket.viewedNoteIds.length;
        cleanablePlain += estimateValueBytes(bucket.viewedNoteIds);
      }
      recordBytes += Math.min(diskBytes, Math.round(cleanablePlain * ratio));
    }
  } else {
    // 兼容尚未迁入 V2 世界池的极老存档
    const xhsState = loadXiaohongshuState();
    for (const note of xhsState.notes) {
      recordBytes += estimateValueBytes(note);
      recordCount += 1;
      for (const assetId of collectXhsNoteAssetIds(note)) {
        if (seenThemeAssets.has(assetId)) continue;
        const b = themeBytesById.get(assetId) ?? 0;
        if (b > 0) {
          seenThemeAssets.add(assetId);
          imageBytes += b;
          imageCount += 1;
        }
      }
    }
  }

  return {
    recordBytes,
    recordCount,
    imageBytes,
    imageCount,
    legacyBytes,
    legacyCount: legacyKeys.length,
  };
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

  onProgress?.("扫描主题素材与闲置孤儿…");
  const themeSummaries = await listThemeAssetSummaries().catch(() => []);
  const themeBytesById = new Map(themeSummaries.map((item) => [item.id, item.bytes] as const));
  const orphanThemeScan = await scanOrphanThemeAssets({ minAgeMs: 0 }).catch(() => ({
    totalCount: themeSummaries.length,
    totalBytes: themeSummaries.reduce((sum, item) => sum + item.bytes, 0),
    orphanCount: 0,
    orphanBytes: 0,
    orphans: [],
  }));
  stats.push(makeStat("theme_assets", orphanThemeScan.orphanBytes, orphanThemeScan.orphanCount, {
    note: orphanThemeScan.totalBytes > 0
      ? `主题素材库总占用 ${formatCompactSize(orphanThemeScan.totalBytes)}（共 ${orphanThemeScan.totalCount} 项，含壁纸/图标/字体/表情包/漫卷/社交配图），正在使用与已保存预设受完全保护`
      : undefined,
  }));

  onProgress?.("统计表情包语义向量缓存…");
  const stickerEmbStats = await getStickerEmbeddingStorageStats().catch(() => ({ count: 0, bytes: 0 }));
  stats.push(makeStat("sticker_embeddings", stickerEmbStats.bytes, stickerEmbStats.count));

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
    const rawMediaLen = message.mediaUrl?.startsWith("data:") ? estimateValueBytes(message.mediaUrl) : 0;
    chatRecordBytes += Math.max(0, estimateValueBytes(message) - rawMediaLen);
    const kind = chatMediaClass(message);
    if (!kind) return;
    const bytes = chatMessageMediaBytes(message, themeBytesById, mediaBytesById);
    if (bytes <= 0) return;
    chatTotals[kind].bytes += bytes;
    chatTotals[kind].count += 1;
  }).catch(() => undefined);
  const offlineTurnsDiskMap = await kvEstimatePrefixDiskBytes("ai_phone_chat_offline_turns:").catch(() => new Map<string, number>());
  for (const [key, diskBytes] of offlineTurnsDiskMap.entries()) {
    chatRecordBytes += diskBytes;
    const raw = kvGet(key);
    if (!raw) continue;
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
    const rawPhotoLen = post.photoUrl?.startsWith("data:") ? estimateValueBytes(post.photoUrl) : 0;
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

  onProgress?.("统计小红书 V2 全生态与邮箱…");
  const xhsSpace = await scanXiaohongshuV2Space(themeBytesById, mediaBytesById);
  stats.push(makeStat("xiaohongshu_images", xhsSpace.imageBytes, xhsSpace.imageCount));
  stats.push(makeStat("xiaohongshu_records", xhsSpace.recordBytes, xhsSpace.recordCount));
  stats.push(makeStat("xiaohongshu_legacy_backup", xhsSpace.legacyBytes, xhsSpace.legacyCount));

  const mailStats = await getCleanableMailStorageStats().catch(() => ({ threadCount: 0, messageCount: 0, bytes: 0 }));
  stats.push(makeStat("mail_records", mailStats.bytes, Math.max(mailStats.messageCount, mailStats.threadCount)));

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

  onProgress?.("统计阅读书库、批注与同人文…");
  const [readingBreakdown, novelStats, readingDiagDiskMap] = await Promise.all([
    getReadingStorageBreakdown().catch(() => ({
      annotationCount: 0,
      annotationBytes: 0,
      bookCount: 0,
      chapterCount: 0,
      pdfRawCount: 0,
      libraryBytes: 0,
      deletableRawCount: 0,
      deletableRawBytes: 0,
    })),
    getNovelLibraryStorageStats().catch(() => ({
      novelCount: 0,
      chapterCount: 0,
      commentCount: 0,
      libraryBytes: 0,
      discoveryPitchCount: 0,
      discoveryPitchBytes: 0,
    })),
    kvEstimateDiskBytesByKeys([...READING_DIAG_KV_KEYS]).catch(() => new Map<string, number>()),
  ]);
  let readingDiagBytes = 0;
  let readingDiagCount = 0;
  for (const key of READING_DIAG_KV_KEYS) {
    if (kvGet(key)) {
      readingDiagCount += 1;
      readingDiagBytes += readingDiagDiskMap.get(key) ?? estimateValueBytes(kvGet(key) ?? "");
    }
  }
  stats.push(makeStat(
    "reading_raw_files",
    readingBreakdown.annotationBytes + readingBreakdown.deletableRawBytes + readingDiagBytes + novelStats.discoveryPitchBytes,
    readingBreakdown.annotationCount + readingBreakdown.deletableRawCount + readingDiagCount + novelStats.discoveryPitchCount,
  ));
  stats.push(makeStat(
    "reading_library",
    readingBreakdown.libraryBytes + novelStats.libraryBytes,
    readingBreakdown.bookCount + novelStats.novelCount,
    {
      dangerWarning: "高危操作：删除后已导入的本地书籍正文/PDF 原文或同人文作品无法恢复（仅保留阅读外观、自定义字体与标签池配置）。建议先在下方导出备份。",
      subStats: [
        {
          id: "books",
          label: "清空本地导入书籍",
          description: `TXT / EPUB / PDF 书籍正文、进度与 PDF 原文（${readingBreakdown.bookCount} 本）`,
          bytes: readingBreakdown.libraryBytes,
          count: readingBreakdown.bookCount,
        },
        {
          id: "novels",
          label: "清空同人文与小说库",
          description: `AiPhoneNovelDB 全部同人文作品、章节与评论（${novelStats.novelCount} 本）`,
          bytes: novelStats.libraryBytes,
          count: novelStats.novelCount,
        },
      ],
    },
  ));

  onProgress?.("统计剧情与玩法数据…");
  const storyStats = await getStoryMessagesStats().catch(() => ({ count: 0, bytes: 0 }));
  stats.push(makeStat("story_records", storyStats.bytes, storyStats.count));

  const reverseBreakdown = await estimateReverseStorageDiskBreakdown().catch(() => ({
    sessionCount: 0,
    replaySessionCount: 0,
    textBytes: 0,
    replayHtmlBytes: 0,
    referencedMediaCount: 0,
    referencedMediaBytes: 0,
    orphanMediaCount: 0,
    orphanMediaBytes: 0,
    replayTotalBytes: 0,
    opReceiptCount: 0,
    opReceiptBytes: 0,
    settingsAndBrowserBytes: 0,
    totalBytes: 0,
  }));
  stats.push(makeStat(
    "reverse_phone_replays",
    reverseBreakdown.replayTotalBytes,
    reverseBreakdown.replaySessionCount > 0 ? reverseBreakdown.replaySessionCount : reverseBreakdown.orphanMediaCount,
    {
      note: reverseBreakdown.orphanMediaCount > 0
        ? `含 ${reverseBreakdown.orphanMediaCount} 张孤儿回放图（约 ${formatCompactSize(reverseBreakdown.orphanMediaBytes)}）`
        : undefined,
    },
  ));
  stats.push(makeStat(
    "reverse_phone_records",
    reverseBreakdown.textBytes + reverseBreakdown.replayTotalBytes + reverseBreakdown.opReceiptBytes,
    reverseBreakdown.sessionCount,
  ));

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

  const facingDiskMap = await kvEstimatePrefixDiskBytes(FACING_MEETING_PREFIX).catch(() => new Map<string, number>());
  let facingBytes = 0;
  for (const b of facingDiskMap.values()) facingBytes += b;
  stats.push(makeStat("facing_records", facingBytes, facingDiskMap.size));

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

  onProgress?.("统计钱包、购物、情报与世界系统…");
  try {
    flushAccountStorage();
    flushFinanceStorage();
    flushShopStorage();
  } catch { /* ignore */ }

  // 1) 新版购物商城（缓存与历史）
  let shopBytes = 0;
  let shopCount = 0;
  try {
    const cache = loadShopCache();
    const cacheItems = Object.keys(cache.slots).length
      + Object.keys(cache.products).length
      + Object.keys(cache.reviews).length
      + Object.keys(cache.serviceThreads).length;
    if (cacheItems > 0) {
      shopCount += cacheItems;
      const cacheDiskMap = await kvEstimateDiskBytesByKeys([SHOP_CACHE_KEY]).catch(() => new Map<string, number>());
      shopBytes += cacheDiskMap.get(SHOP_CACHE_KEY) ?? estimateValueBytes(cache);
    }
    const todayIso = new Date().toISOString().slice(0, 10);
    for (const acctId of listShopAccountStorageIds()) {
      const acct = loadShopAccountData(acctId);
      for (const item of acct.browsingHistory) {
        shopCount += 1;
        shopBytes += estimateValueBytes(item);
      }
      for (const ord of acct.orders) {
        if (FINISHED_SHOP_ORDER_STATUSES.has(ord.status)) {
          shopCount += 1;
          shopBytes += estimateValueBytes(ord);
        }
      }
      for (const cp of acct.coupons) {
        if (cp.status !== "available" || (cp.expiresDate && cp.expiresDate < todayIso)) {
          shopCount += 1;
          shopBytes += estimateValueBytes(cp);
        }
      }
      for (const req of acct.payForMeRequests) {
        if (req.status !== "pending") {
          shopCount += 1;
          shopBytes += estimateValueBytes(req);
        }
      }
      for (const ev of acct.recentEvents) {
        shopCount += 1;
        shopBytes += estimateValueBytes(ev);
      }
    }
    const shopSmsDiskMap = await kvEstimatePrefixDiskBytes(SHOP_SMS_DEDUP_PREFIX).catch(() => new Map<string, number>());
    for (const [key, diskBytes] of shopSmsDiskMap.entries()) {
      shopBytes += diskBytes;
      const raw = kvGet(key);
      if (!raw) { shopCount += 1; continue; }
      try {
        const parsed = JSON.parse(raw);
        shopCount += Array.isArray(parsed) ? parsed.length : 1;
      } catch { shopCount += 1; }
    }
  } catch { /* ignore */ }
  stats.push(makeStat("shopping_v2_records", shopBytes, shopCount));

  // 2) 钱包与金融（历史流水与可重建缓存，不含核心资产）
  let financeLogBytes = 0;
  let financeLogCount = 0;
  try {
    for (const acctId of listAllAccountIds()) {
      const hot = loadAccountHot(acctId);
      if (!hot) continue;
      for (const entry of hot.ledger) {
        financeLogCount += 1;
        financeLogBytes += estimateValueBytes(entry);
      }
      for (const log of hot.accessLogs) {
        financeLogCount += 1;
        financeLogBytes += estimateValueBytes(log);
      }
      for (const alert of hot.alerts) {
        financeLogCount += 1;
        financeLogBytes += estimateValueBytes(alert);
      }
      for (const tx of hot.pendingTxs) {
        if (tx.status !== "pending") {
          financeLogCount += 1;
          financeLogBytes += estimateValueBytes(tx);
        }
      }
      for (const req of hot.paymentRequests) {
        if (req.status !== "pending") {
          financeLogCount += 1;
          financeLogBytes += estimateValueBytes(req);
        }
      }
      for (const prop of hot.subCardProposals) {
        if (prop.status !== "pending") {
          financeLogCount += 1;
          financeLogBytes += estimateValueBytes(prop);
        }
      }
    }
    const [finCoDiskMap, finSmsDiskMap] = await Promise.all([
      kvEstimatePrefixDiskBytes(FIN_COMPANY_DETAIL_PREFIX).catch(() => new Map<string, number>()),
      kvEstimatePrefixDiskBytes(FIN_SMS_DEDUP_PREFIX).catch(() => new Map<string, number>()),
    ]);
    for (const diskBytes of finCoDiskMap.values()) {
      financeLogCount += 1;
      financeLogBytes += diskBytes;
    }
    for (const [key, diskBytes] of finSmsDiskMap.entries()) {
      financeLogBytes += diskBytes;
      const raw = kvGet(key);
      if (!raw) { financeLogCount += 1; continue; }
      try {
        const parsed = JSON.parse(raw);
        financeLogCount += Array.isArray(parsed) ? parsed.length : 1;
      } catch { financeLogCount += 1; }
    }
  } catch { /* ignore */ }
  stats.push(makeStat("finance_wallet_logs", financeLogBytes, financeLogCount));

  // 3) 情报系统（已完结委托、条目与往来）
  let intelBytes = 0;
  let intelCount = 0;
  try {
    const intelStore = loadIntelStore();
    const activeCommissionIds = new Set(
      intelStore.commissions.filter((c) => c.status === "in_progress").map((c) => c.id),
    );
    for (const comm of intelStore.commissions) {
      if (comm.status !== "in_progress") {
        intelCount += 1;
        intelBytes += estimateValueBytes(comm);
      }
    }
    for (const entry of intelStore.entries) {
      if (!activeCommissionIds.has(entry.commissionId)) {
        intelCount += 1;
        intelBytes += estimateValueBytes(entry);
      }
    }
    for (const inter of intelStore.interactions) {
      if (!activeCommissionIds.has(inter.commissionId)) {
        intelCount += 1;
        intelBytes += estimateValueBytes(inter);
      }
    }
  } catch { /* ignore */ }
  stats.push(makeStat("intel_records", intelBytes, intelCount));

  // 4) 世界事件、日程与突发事件历史
  let worldLifeBytes = 0;
  let worldLifeCount = 0;
  try {
    const events = loadRecentWorldEvents(WORLD_EVENT_MAX_COUNT);
    for (const ev of events) {
      worldLifeCount += 1;
      worldLifeBytes += estimateValueBytes(ev);
    }
    const cards = loadWorldEncounterCards();
    for (const card of cards) {
      worldLifeCount += 1;
      worldLifeBytes += estimateValueBytes(card);
    }
    for (const cid of listAllLifeStateCharacterIds()) {
      const life = loadCharacterLifeState(cid);
      const history = life.suddenEventState?.recentHistory ?? [];
      for (const h of history) {
        worldLifeCount += 1;
        worldLifeBytes += estimateValueBytes(h);
      }
    }
    const todayIso = new Date().toISOString().slice(0, 10);
    for (const ch of loadCharacters()) {
      for (const plan of loadOwnerCalendarPlans("character", ch.id)) {
        for (const item of plan.items) {
          if (item.date < todayIso && !isPermanentCalendarItem(item)) {
            worldLifeCount += 1;
            worldLifeBytes += estimateValueBytes(item);
          }
        }
      }
    }
  } catch { /* ignore */ }
  stats.push(makeStat("world_life_records", worldLifeBytes, worldLifeCount));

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
  const worldKeys = kvKeysWithPrefix(XHS_V2_WORLD_PREFIX);
  const hasWorldContentOrLive = worldKeys.some((k) => k.endsWith(":content") || k.endsWith(":live"));

  let cleared = 0;
  let freedBytes = 0;
  let strippedThemeAssets = false;
  const touchedWorldIds = new Set<string>();

  if (hasWorldContentOrLive) {
    for (const key of worldKeys) {
      const match = /^xhs:v2:world:([^:]+):(content|live)$/.exec(key);
      if (!match) continue;
      const [, worldviewId, kind] = match;
      const raw = kvGet(key);
      if (!raw) continue;

      if (kind === "content") {
        const bucket = parseJsonSafe<XhsContentBucket>(raw);
        if (!bucket || !Array.isArray(bucket.notes)) continue;
        let changed = false;
        const nextNotes = bucket.notes.map((note) => {
          const assetIds = collectXhsNoteAssetIds(note);
          if (assetIds.length === 0) return note;
          if (!isBeforeCutoff(note.createdAt, cutoff)) return note;
          changed = true;
          strippedThemeAssets = true;
          cleared += assetIds.length;
          return {
            ...note,
            imageAssetId: undefined,
            imageAssetIds: undefined,
            imageCleanedAt: nowIso,
            updatedAt: nowIso,
          };
        });
        if (changed) {
          kvSet(key, JSON.stringify({ ...bucket, notes: nextNotes, updatedAt: nowIso }));
          touchedWorldIds.add(worldviewId);
        }
      } else if (kind === "live") {
        const bucket = parseJsonSafe<XhsLiveBucket>(raw);
        if (!bucket || !Array.isArray(bucket.rooms)) continue;
        let changed = false;
        const nextRooms: XhsLiveRoomRecord[] = [];
        for (const room of bucket.rooms) {
          // 严格跳过正在进行的直播间；仅清理已结束直播间画面
          if (room.status !== "ended" || !isBeforeCutoff(room.endedAt || room.startedAt, cutoff)) {
            nextRooms.push(room);
            continue;
          }
          const mediaRefs = new Set<string>();
          if (room.stageMediaRef && isMediaStoreRef(room.stageMediaRef)) {
            mediaRefs.add(room.stageMediaRef);
          }
          if (Array.isArray(room.stageMediaHistory)) {
            for (const item of room.stageMediaHistory) {
              if (item?.mediaRef && isMediaStoreRef(item.mediaRef)) mediaRefs.add(item.mediaRef);
            }
          }
          const hasStageAsset = Boolean(room.stageImageAssetId);
          if (mediaRefs.size === 0 && !hasStageAsset) {
            nextRooms.push(room);
            continue;
          }
          for (const ref of mediaRefs) {
            const stored = await loadMediaBlob(ref).catch(() => null);
            freedBytes += stored?.blob.size ?? 0;
            await deleteMediaRef(ref).catch(() => undefined);
            cleared += 1;
          }
          if (hasStageAsset) {
            strippedThemeAssets = true;
            cleared += 1;
          }
          changed = true;
          nextRooms.push({
            ...room,
            stageMediaRef: undefined,
            stageMediaHistory: undefined,
            stageImageAssetId: undefined,
          });
        }
        if (changed) {
          kvSet(key, JSON.stringify({ ...bucket, rooms: nextRooms, updatedAt: nowIso }));
          touchedWorldIds.add(worldviewId);
        }
      }
    }
  } else {
    // 兼容极老未迁入 V2 世界池的存档
    let state = loadXiaohongshuState();
    let changed = false;
    for (const note of state.notes) {
      const assetIds = collectXhsNoteAssetIds(note);
      if (assetIds.length === 0) continue;
      if (!isBeforeCutoff(note.createdAt, cutoff)) continue;
      state = {
        ...state,
        notes: state.notes.map((item) => (item.id === note.id
          ? { ...item, imageAssetId: undefined, imageAssetIds: undefined, imageCleanedAt: nowIso, updatedAt: nowIso }
          : item)),
      };
      cleared += assetIds.length;
      strippedThemeAssets = true;
      changed = true;
    }
    if (changed) saveXiaohongshuState(state);
  }

  if (strippedThemeAssets) {
    const orphan = await cleanupOrphanThemeAssets().catch(() => ({ deletedAssets: 0, freedBytes: 0 }));
    freedBytes += orphan.freedBytes;
  }
  if (cleared > 0 && typeof window !== "undefined") {
    for (const worldviewId of touchedWorldIds) {
      emitXhsV2ScopedUpdate({ scope: "world", worldviewId });
    }
    window.dispatchEvent(new CustomEvent("xiaohongshu-updated"));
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

async function clearReadingRawFiles(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();

  let cleared = 0;
  let freedBytes = 0;

  // 1. 按天数清理 AI 伴读批注（严格保留书籍、章节正文、阅读进度与 PDF 原文）
  const annotRes = await clearReadingAnnotationsBefore(cutoff).catch(() => ({ cleared: 0, freedBytes: 0 }));
  cleared += annotRes.cleared;
  freedBytes += annotRes.freedBytes;

  // 2. 清理非 PDF / 孤儿原始文件（保留全部 PDF 原文）
  const deletable = await listDeletableRawFiles();
  for (const item of deletable) {
    try {
      await deleteRawFile(item.bookId);
    } catch {
      continue;
    }
    cleared += 1;
    freedBytes += item.bytes;
  }

  // 3. 安全清理遗留 reading-db.rawFiles 冗余副本（无对应 PDF 书或与 reading-raw-files 重复）
  const legacyRawRes = await cleanupLegacyReadingRawFiles().catch(() => ({ cleanedCount: 0, freedBytes: 0 }));
  cleared += legacyRawRes.cleanedCount;
  freedBytes += legacyRawRes.freedBytes;

  // 4. 清理阅读导入诊断缓存
  const diagDiskMap = await kvEstimateDiskBytesByKeys([...READING_DIAG_KV_KEYS]).catch(() => new Map<string, number>());
  for (const key of READING_DIAG_KV_KEYS) {
    const raw = kvGet(key);
    if (!raw) continue;
    freedBytes += diagDiskMap.get(key) ?? estimateValueBytes(raw);
    kvRemove(key);
    cleared += 1;
  }

  // 5. 清理同人文刷书单缓存（保留全部同人文作品、章节、评论与标签池）
  const pitchRes = clearNovelDiscoveryPitchesCache();
  cleared += pitchRes.cleared;
  freedBytes += pitchRes.freedBytes;

  return { cleared, freedBytes };
}

async function clearReadingLibrary(subKeys?: string[]): Promise<StorageClearResult> {
  const targets = new Set(subKeys && subKeys.length > 0 ? subKeys : ["books", "novels"]);
  await preserveBeforeAppRecordClear();

  let cleared = 0;
  let freedBytes = 0;
  if (targets.has("books")) {
    const res = await clearAllReadingBooks().catch(() => ({ cleared: 0, freedBytes: 0 }));
    cleared += res.cleared;
    freedBytes += res.freedBytes;
  }
  if (targets.has("novels")) {
    const res = await clearAllNovelLibrary().catch(() => ({ cleared: 0, freedBytes: 0 }));
    cleared += res.cleared;
    freedBytes += res.freedBytes;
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

async function clearReversePhoneReplays(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const ids = listAllReverseSessionIds();
  let cleared = 0;
  let freedBytes = 0;
  for (const id of ids) {
    const session = loadReverseSession(id, false);
    if (!isBeforeCutoff(session?.updatedAt || session?.createdAt, cutoff)) continue;
    const res = await clearReverseSessionReplayFrames(id, { skipOrphanCleanup: true }).catch(() => ({
      cleared: false,
      freedBytes: 0,
      orphanMediaDeleted: 0,
      orphanMediaFreedBytes: 0,
    }));
    if (res.cleared) {
      cleared += 1;
      freedBytes += res.freedBytes;
    }
  }
  // 统一回收不再被任何回放引用的冻结图片 media:*（存在活跃查岗 lease 时自动保护跳过）
  const orphanRes = await cleanupOrphanReverseMedia().catch(() => ({ deletedCount: 0, freedBytes: 0 }));
  freedBytes += orphanRes.freedBytes;
  if (cleared === 0 && orphanRes.deletedCount > 0) {
    cleared += orphanRes.deletedCount;
  }
  return { cleared, freedBytes };
}

async function clearReversePhoneRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const ids = listAllReverseSessionIds();
  let cleared = 0;
  let freedBytes = 0;
  for (const id of ids) {
    const session = loadReverseSession(id, false);
    if (!isBeforeCutoff(session?.updatedAt || session?.createdAt, cutoff)) continue;
    const disk = await estimateReverseSessionDiskBytes(id).catch(() => ({
      textBytes: 0,
      replayHtmlBytes: 0,
      mediaBytes: 0,
      totalBytes: 0,
    }));
    const removed = await deleteReverseSession(id, { skipOrphanCleanup: true }).catch(() => false);
    if (removed) {
      cleared += 1;
      freedBytes += disk.textBytes + disk.replayHtmlBytes;
    }
  }

  // 统一联动回收孤儿冻结图片 media:*（存在活跃查岗 lease 时自动跳过防误删）
  const orphanRes = await cleanupOrphanReverseMedia().catch(() => ({ deletedCount: 0, freedBytes: 0 }));
  freedBytes += orphanRes.freedBytes;

  // 清理对应时间范围内的过期小红书幂等操作回执 xhs_op:*（严禁触碰 settings:* 与 browser:*）
  const xhsOpKeys = kvKeysWithPrefix(`${REVERSE_PREFIX}xhs_op:`);
  const expiredOpKeys: string[] = [];
  for (const key of xhsOpKeys) {
    const raw = kvGet(key);
    if (!raw) continue;
    const parsed = parseJsonSafe<{ at?: string }>(raw);
    if (isBeforeCutoff(parsed?.at, cutoff)) {
      expiredOpKeys.push(key);
    }
  }
  if (expiredOpKeys.length > 0) {
    const diskMap = await kvEstimateDiskBytesByKeys(expiredOpKeys).catch(() => new Map<string, number>());
    for (const key of expiredOpKeys) {
      freedBytes += diskMap.get(key) ?? estimateValueBytes(kvGet(key) ?? "");
      kvRemove(key);
    }
    if (cleared === 0) cleared += expiredOpKeys.length;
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
  const nowIso = new Date().toISOString();
  await preserveBeforeAppRecordClear();

  const worldKeys = kvKeysWithPrefix(XHS_V2_WORLD_PREFIX);
  const hasWorldBuckets = worldKeys.some((k) => k.endsWith(":content") || k.endsWith(":social") || k.endsWith(":live"));

  let cleared = 0;
  let freedBytes = 0;
  let strippedThemeAssets = false;
  const touchedWorldIds = new Set<string>();
  const touchedUserIds = new Set<string>();
  const touchedCharIds = new Set<string>();
  const deletedNoteIds = new Set<string>();

  if (hasWorldBuckets) {
    const allV2Keys = kvKeysWithPrefix("xhs:v2:");
    const privateKeys = allV2Keys.filter((k) => !k.startsWith(XHS_V2_WORLD_PREFIX) && k.endsWith(":private"));
    const beforeDiskMap = await kvEstimateDiskBytesByKeys([...worldKeys, ...privateKeys]).catch(
      () => new Map<string, number>(),
    );

    // 1) 清理全部世界共享池：notes/评论/热搜、dmThreads、fanGroups 消息、已结束 live rooms
    // 严禁触碰 accounts（账号档案/马甲掉马状态）、config（世界观与自动配置）、followEdges、blockedAccountIds 与 economy
    for (const key of worldKeys) {
      const match = /^xhs:v2:world:([^:]+):(content|social|live)$/.exec(key);
      if (!match) continue;
      const [, worldviewId, kind] = match;
      const raw = kvGet(key);
      if (!raw) continue;
      const beforeDisk = beforeDiskMap.get(key) ?? estimateValueBytes(raw);
      const beforePlain = Math.max(1, estimateValueBytes(raw));
      const diskRatio = Math.min(1, beforeDisk / beforePlain);

      if (kind === "content") {
        const bucket = parseJsonSafe<XhsContentBucket>(raw);
        if (!bucket) continue;
        let changed = false;
        const notes = Array.isArray(bucket.notes) ? bucket.notes : [];
        const keptNotes: XhsNoteV2[] = [];
        for (const note of notes) {
          if (isBeforeCutoff(note.createdAt, cutoff)) {
            deletedNoteIds.add(note.id);
            if (collectXhsNoteAssetIds(note).length > 0) strippedThemeAssets = true;
            cleared += 1;
            changed = true;
          } else {
            keptNotes.push(note);
          }
        }
        const hotTrends = Array.isArray(bucket.hotTrends) ? bucket.hotTrends : [];
        const keptTrends = hotTrends.filter((trend) => {
          if (isBeforeCutoff(trend.updatedAt, cutoff)) {
            cleared += 1;
            changed = true;
            return false;
          }
          return true;
        });
        const notifications = Array.isArray(bucket.notifications) ? bucket.notifications : [];
        const keptNotifications = notifications.filter((n) => {
          if (isBeforeCutoff(n.createdAt, cutoff)) {
            cleared += 1;
            changed = true;
            return false;
          }
          return true;
        });
        const searchHistory = Array.isArray(bucket.searchHistory) ? bucket.searchHistory : [];
        const clearSearch = !Number.isFinite(cutoff) && searchHistory.length > 0;
        if (clearSearch) {
          cleared += searchHistory.length;
          changed = true;
        }
        if (changed) {
          const nextBucket: XhsContentBucket = {
            ...bucket,
            notes: keptNotes,
            hotTrends: keptTrends,
            notifications: keptNotifications,
            ...(clearSearch ? { searchHistory: [] } : {}),
            updatedAt: nowIso,
          };
          const nextRaw = JSON.stringify(nextBucket);
          kvSet(key, nextRaw);
          freedBytes += Math.max(0, Math.round((beforePlain - estimateValueBytes(nextRaw)) * diskRatio));
          touchedWorldIds.add(worldviewId);
        }
      } else if (kind === "social") {
        const bucket = parseJsonSafe<XhsSocialBucket>(raw);
        if (!bucket) continue;
        let changed = false;
        const dmThreads = Array.isArray(bucket.dmThreads) ? bucket.dmThreads : [];
        const keptThreads = dmThreads.flatMap((thread) => {
          const msgs = Array.isArray(thread.messages) ? thread.messages : [];
          const keptMsgs = msgs.filter((msg) => {
            if (isBeforeCutoff(msg.createdAt, cutoff)) {
              cleared += 1;
              changed = true;
              return false;
            }
            return true;
          });
          if (keptMsgs.length === 0 && isBeforeCutoff(thread.updatedAt, cutoff)) {
            if (msgs.length === 0) cleared += 1;
            changed = true;
            return [];
          }
          if (keptMsgs.length !== msgs.length) {
            return [{ ...thread, messages: keptMsgs, unreadCount: 0, updatedAt: nowIso }];
          }
          return [thread];
        });

        const fanGroups = Array.isArray(bucket.fanGroups) ? bucket.fanGroups : [];
        const keptGroups = fanGroups.flatMap((group) => {
          if (group.dissolved && isBeforeCutoff(group.dissolvedAt || group.updatedAt, cutoff)) {
            cleared += 1 + (group.messages?.length ?? 0);
            changed = true;
            return [];
          }
          const msgs = Array.isArray(group.messages) ? group.messages : [];
          const keptMsgs = msgs.filter((msg) => {
            if (isBeforeCutoff(msg.createdAt, cutoff)) {
              cleared += 1;
              changed = true;
              return false;
            }
            return true;
          });
          if (keptMsgs.length !== msgs.length) {
            return [{ ...group, messages: keptMsgs, updatedAt: nowIso }];
          }
          return [group];
        });

        if (changed) {
          // 严格保留 socialGraph（关注关系/粉丝）、followEdges、blockedAccountIds
          const nextBucket: XhsSocialBucket = {
            ...bucket,
            dmThreads: keptThreads,
            fanGroups: keptGroups,
            updatedAt: nowIso,
          };
          const nextRaw = JSON.stringify(nextBucket);
          kvSet(key, nextRaw);
          freedBytes += Math.max(0, Math.round((beforePlain - estimateValueBytes(nextRaw)) * diskRatio));
          touchedWorldIds.add(worldviewId);
        }
      } else if (kind === "live") {
        const bucket = parseJsonSafe<XhsLiveBucket>(raw);
        if (!bucket || !Array.isArray(bucket.rooms)) continue;
        let changed = false;
        const keptRooms: XhsLiveRoomRecord[] = [];
        for (const room of bucket.rooms) {
          // 严格跳过正在直播的房间，仅清理已结束直播间
          if (room.status !== "ended" || !isBeforeCutoff(room.endedAt || room.startedAt, cutoff)) {
            keptRooms.push(room);
            continue;
          }
          const mediaRefs = new Set<string>();
          if (room.stageMediaRef && isMediaStoreRef(room.stageMediaRef)) mediaRefs.add(room.stageMediaRef);
          if (Array.isArray(room.stageMediaHistory)) {
            for (const item of room.stageMediaHistory) {
              if (item?.mediaRef && isMediaStoreRef(item.mediaRef)) mediaRefs.add(item.mediaRef);
            }
          }
          for (const ref of mediaRefs) {
            const stored = await loadMediaBlob(ref).catch(() => null);
            freedBytes += stored?.blob.size ?? 0;
            await deleteMediaRef(ref).catch(() => undefined);
          }
          if (room.stageImageAssetId) strippedThemeAssets = true;
          cleared += 1;
          changed = true;
        }
        if (changed) {
          const keptIds = new Set(keptRooms.map((r) => r.id));
          const nextBucket: XhsLiveBucket = {
            ...bucket,
            activeRoomId: bucket.activeRoomId && keptIds.has(bucket.activeRoomId) ? bucket.activeRoomId : null,
            rooms: keptRooms,
            updatedAt: nowIso,
          };
          const nextRaw = JSON.stringify(nextBucket);
          kvSet(key, nextRaw);
          freedBytes += Math.max(0, Math.round((beforePlain - estimateValueBytes(nextRaw)) * diskRatio));
          touchedWorldIds.add(worldviewId);
        }
      }
    }

    // 2) 清理全部用户私有桶与角色私有桶的通知、搜索历史与浏览足迹（严格保留黑名单、已退群、直播偏好、activeAccountId）
    for (const key of privateKeys) {
      const raw = kvGet(key);
      if (!raw) continue;
      const beforeDisk = beforeDiskMap.get(key) ?? estimateValueBytes(raw);
      const beforePlain = Math.max(1, estimateValueBytes(raw));
      const diskRatio = Math.min(1, beforeDisk / beforePlain);
      const isCharPrivate = key.startsWith(XHS_V2_CHAR_PREFIX);

      const bucket = parseJsonSafe<Partial<XhsUserPrivateBucket & XhsCharacterPrivateBucket>>(raw);
      if (!bucket) continue;
      let changed = false;

      const notifications = Array.isArray(bucket.notifications) ? bucket.notifications : [];
      const keptNotifications = notifications.filter((item) => {
        if (isBeforeCutoff(item.createdAt, cutoff)) {
          cleared += 1;
          changed = true;
          return false;
        }
        return true;
      });

      const searchHistory = Array.isArray(bucket.searchHistory) ? bucket.searchHistory : [];
      const clearSearch = searchHistory.length > 0 && (!Number.isFinite(cutoff) || isBeforeCutoff(bucket.updatedAt, cutoff));
      if (clearSearch) {
        cleared += searchHistory.length;
        changed = true;
      }

      const viewedNoteIds = Array.isArray(bucket.viewedNoteIds) ? bucket.viewedNoteIds : [];
      let nextViewedNoteIds = viewedNoteIds;
      if (isCharPrivate && viewedNoteIds.length > 0) {
        if (!Number.isFinite(cutoff) || isBeforeCutoff(bucket.updatedAt, cutoff)) {
          cleared += viewedNoteIds.length;
          nextViewedNoteIds = [];
          changed = true;
        } else if (deletedNoteIds.size > 0) {
          const filtered = viewedNoteIds.filter((id) => !deletedNoteIds.has(id));
          if (filtered.length !== viewedNoteIds.length) {
            nextViewedNoteIds = filtered;
            changed = true;
          }
        }
      }

      let nextFeedHidden = bucket.feedHiddenNoteIds;
      if (Array.isArray(bucket.feedHiddenNoteIds) && deletedNoteIds.size > 0) {
        const filtered = bucket.feedHiddenNoteIds.filter((id) => !deletedNoteIds.has(id));
        if (filtered.length !== bucket.feedHiddenNoteIds.length) {
          nextFeedHidden = filtered;
          changed = true;
        }
      }

      let nextInteractions = bucket.userInteractions;
      if (bucket.userInteractions && deletedNoteIds.size > 0) {
        const liked = (bucket.userInteractions.likedNoteIds ?? []).filter((id) => !deletedNoteIds.has(id));
        const saved = (bucket.userInteractions.savedNoteIds ?? []).filter((id) => !deletedNoteIds.has(id));
        const commented = (bucket.userInteractions.commentedNoteIds ?? []).filter((id) => !deletedNoteIds.has(id));
        if (
          liked.length !== (bucket.userInteractions.likedNoteIds ?? []).length
          || saved.length !== (bucket.userInteractions.savedNoteIds ?? []).length
          || commented.length !== (bucket.userInteractions.commentedNoteIds ?? []).length
        ) {
          nextInteractions = {
            ...bucket.userInteractions,
            likedNoteIds: liked,
            savedNoteIds: saved,
            commentedNoteIds: commented,
          };
          changed = true;
        }
      }

      if (changed) {
        const nextBucket = {
          ...bucket,
          notifications: keptNotifications,
          ...(clearSearch ? { searchHistory: [] } : {}),
          ...(isCharPrivate ? { viewedNoteIds: nextViewedNoteIds } : {}),
          ...(nextFeedHidden ? { feedHiddenNoteIds: nextFeedHidden } : {}),
          ...(nextInteractions ? { userInteractions: nextInteractions } : {}),
          updatedAt: nowIso,
        };
        const nextRaw = JSON.stringify(nextBucket);
        kvSet(key, nextRaw);
        freedBytes += Math.max(0, Math.round((beforePlain - estimateValueBytes(nextRaw)) * diskRatio));
        if (isCharPrivate && typeof bucket.characterId === "string" && bucket.characterId) {
          touchedCharIds.add(bucket.characterId);
        } else if (!isCharPrivate && typeof bucket.ownerUserId === "string" && bucket.ownerUserId) {
          touchedUserIds.add(bucket.ownerUserId);
        }
      }
    }
  } else {
    // 兼容极老未迁入 V2 世界池的存档
    const state = loadXiaohongshuState();
    const kept: typeof state.notes = [];
    for (const note of state.notes) {
      if (isBeforeCutoff(note.createdAt, cutoff)) {
        freedBytes += estimateValueBytes(note);
        if (collectXhsNoteAssetIds(note).length > 0) strippedThemeAssets = true;
        cleared += 1;
      } else {
        kept.push(note);
      }
    }
    if (cleared > 0) {
      saveXiaohongshuState({ ...state, notes: kept });
    }
  }

  if (strippedThemeAssets) {
    const orphan = await cleanupOrphanThemeAssets().catch(() => ({ deletedAssets: 0, freedBytes: 0 }));
    freedBytes += orphan.freedBytes;
  }
  if (cleared > 0 && typeof window !== "undefined") {
    for (const worldviewId of touchedWorldIds) {
      emitXhsV2ScopedUpdate({ scope: "world", worldviewId });
    }
    for (const ownerUserId of touchedUserIds) {
      emitXhsV2ScopedUpdate({ scope: "user", ownerUserId });
    }
    for (const characterId of touchedCharIds) {
      emitXhsV2ScopedUpdate({ scope: "character", characterId });
    }
    window.dispatchEvent(new CustomEvent("xiaohongshu-updated"));
  }
  return { cleared, freedBytes };
}

/** 手动清理确认迁移完成后的小红书历史回滚副本（旧版 V1 键与旧单用户桶），不影响当前 V2 任何数据。 */
async function clearXiaohongshuLegacyBackup(): Promise<StorageClearResult> {
  const keys = collectCleanableXhsLegacyKeys();
  if (keys.length === 0) return { cleared: 0, freedBytes: 0 };
  const diskMap = await kvEstimateDiskBytesByKeys(keys).catch(() => new Map<string, number>());
  let freedBytes = 0;
  for (const key of keys) {
    freedBytes += diskMap.get(key) ?? estimateValueBytes(kvGet(key) ?? "");
    kvRemove(key);
  }
  return { cleared: keys.length, freedBytes };
}

async function clearMailRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();
  return clearHistoricalMailRecords(cutoff);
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
  const diskMap = await kvEstimatePrefixDiskBytes(FACING_MEETING_PREFIX).catch(() => new Map<string, number>());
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
    freedBytes += diskMap.get(key) ?? estimateValueBytes(raw);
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
  options: StorageClearOptions = {},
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
    case "sticker_embeddings": {
      const before = await getStickerEmbeddingStorageStats().catch(() => ({ count: 0, bytes: 0 }));
      await clearStickerEmbeddings();
      return { cleared: before.count, freedBytes: before.bytes };
    }
    case "reverse_phone_replays": return clearReversePhoneReplays(options.keepDays);
    case "reading_raw_files": return clearReadingRawFiles(options.keepDays);
    case "reading_library": return clearReadingLibrary(options.subKeys);
    case "orphan_media": return clearOrphanMedia();
    case "chat_records": return clearChatRecords(options.keepDays);
    case "story_records": return clearStoryRecords(options.keepDays);
    case "reverse_phone_records": return clearReversePhoneRecords(options.keepDays);
    case "checkphone_snapshots": return clearCheckPhoneSnapshotsCategory();
    case "moments_records": return clearMomentsRecords(options.keepDays);
    case "xiaohongshu_records": return clearXiaohongshuRecords(options.keepDays);
    case "xiaohongshu_legacy_backup": return clearXiaohongshuLegacyBackup();
    case "mail_records": return clearMailRecords(options.keepDays);
    case "diary_records": return clearDiaryRecords(options.keepDays);
    case "vn_records": return clearVnRecords(options.keepDays);
    case "facing_records": return clearFacingRecords(options.keepDays);
    case "map_records": return clearMapRecords();
    case "interview_cocreate_records": return clearInterviewCocreateRecords(options.keepDays);
    case "theater_game_records": return clearTheaterGameRecords(options.keepDays);
    case "mixology_records": return clearMixologyRecords(options.keepDays);
    case "world_builder_records": return clearWorldBuilderRecords();
    case "shopping_v2_records": return clearShoppingV2Records(options.keepDays);
    case "finance_wallet_logs": return clearFinanceWalletLogs(options.keepDays);
    case "intel_records": return clearIntelRecords(options.keepDays);
    case "world_life_records": return clearWorldLifeRecords(options.keepDays);
  }
}

function pruneSmsDedupByCutoff(prefix: string, cutoff: number): StorageClearResult {
  let cleared = 0;
  let freedBytes = 0;
  const cutoffIso = Number.isFinite(cutoff) ? new Date(cutoff).toISOString().slice(0, 10) : null;
  for (const key of kvKeysWithPrefix(prefix)) {
    const raw = kvGet(key);
    if (!raw) continue;
    if (!cutoffIso) {
      freedBytes += estimateValueBytes(raw);
      try {
        const parsed = JSON.parse(raw);
        cleared += Array.isArray(parsed) ? Math.max(1, parsed.length) : 1;
      } catch { cleared += 1; }
      kvRemove(key);
      continue;
    }
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) continue;
      const kept = parsed.filter((entry): entry is string => {
        if (typeof entry !== "string") return false;
        const datePart = entry.slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return true;
        return datePart >= cutoffIso;
      });
      if (kept.length === parsed.length) continue;
      cleared += parsed.length - kept.length;
      const nextRaw = JSON.stringify(kept);
      freedBytes += Math.max(0, estimateValueBytes(raw) - (kept.length === 0 ? 0 : estimateValueBytes(nextRaw)));
      if (kept.length === 0) kvRemove(key);
      else kvSet(key, nextRaw);
    } catch { /* ignore */ }
  }
  return { cleared, freedBytes };
}

async function clearShoppingV2Records(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  const todayIso = new Date().toISOString().slice(0, 10);
  flushShopStorage();

  let cleared = 0;
  let freedBytes = 0;

  // 1) 安全清理 shop:cache（严格保护聊天商品卡片、购物车、收藏与未完结订单引用的商品快照）
  const protectedIds = await collectProtectedShopProductIds().catch(() => new Set<string>());
  const cacheRes = pruneShopCacheSafely({
    mode: keepDays && keepDays > 0 ? "expired" : "non_protected",
    protectedProductIds: protectedIds,
  });
  cleared += cacheRes.removedItems;
  freedBytes += cacheRes.freedBytes;

  // 2) 安全清理各账户历史（完整保留收货地址、购物车、收藏、进行中订单与月度汇总）
  for (const acctId of listShopAccountStorageIds()) {
    const acct = loadShopAccountData(acctId);
    let changed = false;

    const keptBrowsing = acct.browsingHistory.filter((item) => {
      if (isBeforeCutoff(item.viewedAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(item);
        changed = true;
        return false;
      }
      return true;
    });

    const keptOrders = acct.orders.filter((ord) => {
      if (FINISHED_SHOP_ORDER_STATUSES.has(ord.status) && isBeforeCutoff(ord.updatedAt || ord.createdAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(ord);
        changed = true;
        return false;
      }
      return true;
    });

    const keptCoupons = acct.coupons.filter((cp) => {
      const inactive = cp.status !== "available" || (cp.expiresDate && cp.expiresDate < todayIso);
      if (inactive && isBeforeCutoff(cp.expiresDate || cp.issuedAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(cp);
        changed = true;
        return false;
      }
      return true;
    });

    const keptPayReqs = acct.payForMeRequests.filter((req) => {
      if (req.status !== "pending" && isBeforeCutoff(req.resolvedAt || req.createdAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(req);
        changed = true;
        return false;
      }
      return true;
    });

    const keptEvents = acct.recentEvents.filter((ev) => {
      if (isBeforeCutoff(ev.createdAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(ev);
        changed = true;
        return false;
      }
      return true;
    });

    if (changed) {
      saveShopAccountData({
        ...acct,
        browsingHistory: keptBrowsing,
        orders: keptOrders,
        coupons: keptCoupons,
        payForMeRequests: keptPayReqs,
        recentEvents: keptEvents,
      }, { immediate: true });
    }
  }

  // 3) 清理购物短信去重索引
  const smsRes = pruneSmsDedupByCutoff(SHOP_SMS_DEDUP_PREFIX, cutoff);
  cleared += smsRes.cleared;
  freedBytes += smsRes.freedBytes;

  return { cleared, freedBytes };
}

async function clearFinanceWalletLogs(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  flushAccountStorage();
  flushFinanceStorage();

  let cleared = 0;
  let freedBytes = 0;

  // 严守资金守恒：绝不触碰 cash、nonCash、subCards、在途 pendingTxs、bankCards、contracts、holdings、prof:*、fin_backup:*
  for (const acctId of listAllAccountIds()) {
    const hot = loadAccountHot(acctId);
    if (!hot) continue;
    let changed = false;

    const keptLedger = hot.ledger.filter((entry) => {
      if (isBeforeCutoff(entry.t, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(entry);
        changed = true;
        return false;
      }
      return true;
    });

    const keptLogs = hot.accessLogs.filter((log) => {
      if (isBeforeCutoff(log.t, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(log);
        changed = true;
        return false;
      }
      return true;
    });

    const keptAlerts = !Number.isFinite(cutoff)
      ? (() => {
          for (const alert of hot.alerts) {
            cleared += 1;
            freedBytes += estimateValueBytes(alert);
            changed = true;
          }
          return [] as string[];
        })()
      : hot.alerts;

    const keptPendingTxs = hot.pendingTxs.filter((tx) => {
      if (tx.status !== "pending" && isBeforeCutoff(tx.resolvedAt || tx.createdAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(tx);
        changed = true;
        return false;
      }
      return true;
    });

    const keptPayReqs = hot.paymentRequests.filter((req) => {
      if (req.status !== "pending" && isBeforeCutoff(req.resolvedAt || req.createdAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(req);
        changed = true;
        return false;
      }
      return true;
    });

    const keptProposals = hot.subCardProposals.filter((prop) => {
      if (prop.status !== "pending" && isBeforeCutoff(prop.createdAt, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(prop);
        changed = true;
        return false;
      }
      return true;
    });

    if (changed) {
      saveAccountHot({
        ...hot,
        ledger: keptLedger,
        accessLogs: keptLogs,
        alerts: keptAlerts,
        pendingTxs: keptPendingTxs,
        paymentRequests: keptPayReqs,
        subCardProposals: keptProposals,
      }, { immediate: true });
    }
  }

  // NPC 公司详情缓存可按需重新生成，清理不影响公司注册表与持仓估值
  for (const key of kvKeysWithPrefix(FIN_COMPANY_DETAIL_PREFIX)) {
    const raw = kvGet(key);
    if (!raw) continue;
    let updatedAt: string | undefined;
    try {
      const parsed = JSON.parse(raw) as { updatedAt?: string; generatedAt?: string };
      updatedAt = parsed.updatedAt || parsed.generatedAt;
    } catch { /* allow cleanup */ }
    if (!isBeforeCutoff(updatedAt, cutoff)) continue;
    freedBytes += estimateValueBytes(raw);
    cleared += 1;
    kvRemove(key);
  }

  const smsRes = pruneSmsDedupByCutoff(FIN_SMS_DEDUP_PREFIX, cutoff);
  cleared += smsRes.cleared;
  freedBytes += smsRes.freedBytes;

  return { cleared, freedBytes };
}

async function clearIntelRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();

  const store = loadIntelStore();
  let cleared = 0;
  let freedBytes = 0;
  let changed = false;

  const activeCommissionIds = new Set(
    store.commissions.filter((c) => c.status === "in_progress").map((c) => c.id),
  );

  const keptCommissions = store.commissions.filter((comm) => {
    if (comm.status !== "in_progress" && isBeforeCutoff(comm.resolvedAt || comm.createdAt, cutoff)) {
      cleared += 1;
      freedBytes += estimateValueBytes(comm);
      changed = true;
      return false;
    }
    return true;
  });

  const removedEntryIds = new Set<string>();
  const keptEntries = store.entries.filter((entry) => {
    if (!activeCommissionIds.has(entry.commissionId) && isBeforeCutoff(entry.createdAt, cutoff)) {
      removedEntryIds.add(entry.id);
      cleared += 1;
      freedBytes += estimateValueBytes(entry);
      changed = true;
      return false;
    }
    return true;
  });

  const keptInteractions = store.interactions.filter((inter) => {
    if (!activeCommissionIds.has(inter.commissionId) && isBeforeCutoff(inter.createdAt, cutoff)) {
      cleared += 1;
      freedBytes += estimateValueBytes(inter);
      changed = true;
      return false;
    }
    return true;
  });

  // 完整保留目标档案（summaryLine 等核心认知），仅剔除已删条目的失效 ID 引用
  const nextDossiers = { ...store.dossiers };
  if (removedEntryIds.size > 0) {
    for (const [dKey, dossier] of Object.entries(nextDossiers)) {
      const nextIds = dossier.entryIds.filter((id) => !removedEntryIds.has(id));
      if (nextIds.length !== dossier.entryIds.length) {
        nextDossiers[dKey] = { ...dossier, entryIds: nextIds };
        changed = true;
      }
    }
  }

  const nextRiskMap: Record<string, string> = {};
  for (const [pairKey, at] of Object.entries(store.lastRiskEventAtByPair)) {
    if (isBeforeCutoff(at, cutoff)) {
      changed = true;
      continue;
    }
    nextRiskMap[pairKey] = at;
  }

  if (changed) {
    saveIntelStore({
      ...store,
      commissions: keptCommissions,
      entries: keptEntries,
      dossiers: nextDossiers,
      interactions: keptInteractions,
      lastRiskEventAtByPair: nextRiskMap,
    });
  }

  return { cleared, freedBytes };
}

async function clearWorldLifeRecords(keepDays?: number): Promise<StorageClearResult> {
  const cutoff = cutoffMs(keepDays);
  await preserveBeforeAppRecordClear();

  let cleared = 0;
  let freedBytes = 0;

  // 1) 世界事件总线历史
  const eventsBefore = loadRecentWorldEvents(WORLD_EVENT_MAX_COUNT);
  for (const ev of eventsBefore) {
    if (isBeforeCutoff(ev.timestamp, cutoff)) freedBytes += estimateValueBytes(ev);
  }
  const evRes = pruneWorldEventsBefore(cutoff);
  cleared += evRes.cleared;

  // 2) 世界偶遇卡片
  const cardsBefore = loadWorldEncounterCards();
  for (const card of cardsBefore) {
    if (isBeforeCutoff(card.createdAt, cutoff)) freedBytes += estimateValueBytes(card);
  }
  const cardRes = pruneWorldEncounterCardsBefore(cutoff);
  cleared += cardRes.cleared;

  // 3) 各角色已结束突发事件历史（严格保留 ongoingEvent、lifeImprints、心情与生活档案）
  for (const cid of listAllLifeStateCharacterIds()) {
    const life = loadCharacterLifeState(cid);
    const st = life.suddenEventState;
    if (!st) continue;
    const history = st.recentHistory ?? [];
    const keptHistory = history.filter((h) => {
      if (isBeforeCutoff(h.at, cutoff)) {
        cleared += 1;
        freedBytes += estimateValueBytes(h);
        return false;
      }
      return true;
    });
    const clearRecentTitles = !Number.isFinite(cutoff) && life.recentSuddenEventTitles.length > 0;
    if (keptHistory.length !== history.length || clearRecentTitles) {
      saveCharacterLifeState({
        ...life,
        recentSuddenEventTitles: clearRecentTitles ? [] : life.recentSuddenEventTitles,
        suddenEventState: {
          ...st,
          recentHistory: keptHistory,
        },
      });
    }
  }

  // 4) 过期非永久普通日常日程（完整保留手动日程、约定备忘、重大事项、里程碑与今日及未来日程）
  const todayIso = new Date().toISOString().slice(0, 10);
  const cutoffDateIso = Number.isFinite(cutoff) ? new Date(cutoff).toISOString().slice(0, 10) : todayIso;
  for (const ch of loadCharacters()) {
    const plans = loadOwnerCalendarPlans("character", ch.id);
    for (const plan of plans) {
      const keptItems = plan.items.filter((item) => {
        if (item.date >= todayIso || isPermanentCalendarItem(item)) return true;
        if (!Number.isFinite(cutoff) || item.date < cutoffDateIso) {
          cleared += 1;
          freedBytes += estimateValueBytes(item);
          return false;
        }
        return true;
      });
      if (keptItems.length !== plan.items.length) {
        if (keptItems.length === 0) {
          replaceCalendarWeekItems("character", ch.id, plan.weekStart, []);
          removeEmptyCalendarWeekPlan("character", ch.id, plan.weekStart);
        } else {
          replaceCalendarWeekItems("character", ch.id, plan.weekStart, keptItems);
        }
      }
    }
  }

  return { cleared, freedBytes };
}
