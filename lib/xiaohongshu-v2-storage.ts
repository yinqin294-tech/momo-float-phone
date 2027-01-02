// lib/xiaohongshu-v2-storage.ts
// 小红书 v2 6 桶 KV 持久化层：
// 1. 全部键统一归口前缀 "xhs:v2:<ownerUserId>:<bucket>"，严格按主用户隔离；
// 2. 历史旧键 ai_phone_xiaohongshu_state_v1 仅对默认/历史归属主用户只读无损迁移，原旧键保持不动；
// 3. 维护全局唯一小红书号索引、用户多小号切换、角色公开/藏马甲（方案 A 强拟真）与掉马翻转。

import type { UserIdentity } from "@/components/settings/user-identity";
import { getDefaultBoundUserIdForAccountAlias } from "./account-storage";
import { getActiveChatActor, getActiveUserId } from "./chat-scope-storage";
import { isKvHydrated, kvGet, kvKeysWithPrefix, kvSet, registerDynamicPrefix } from "./kv-db";
import { loadUserIdentities } from "./settings-storage";
import { loadCharacters } from "./character-storage";
import {
  deleteXiaohongshuProjectionEventForComment,
  deleteXiaohongshuProjectionEventsForNote,
  recordXiaohongshuBlockEvent,
} from "./xiaohongshu-memory";
import {
  DEFAULT_XIAOHONGSHU_PROFILE,
  DEFAULT_XIAOHONGSHU_SETTINGS,
  type XiaohongshuComment,
  type XiaohongshuNote,
  type XiaohongshuNotification,
  type XiaohongshuSettings,
  type XiaohongshuSocialGraph,
  type XiaohongshuUserInteractions,
  type XiaohongshuUserProfile,
} from "./xiaohongshu-types";
import {
  DEFAULT_XHS_CUSTOM_WORLDVIEW,
  DEFAULT_XHS_LIVE_PREFERENCES,
  DEFAULT_XHS_WORLDVIEW_CONFIG,
  XHS_DEFAULT_WORLDVIEW_ID,
  XHS_LIVE_MAX_INTERVAL_SEC,
  XHS_LIVE_MIN_INTERVAL_SEC,
  XHS_V2_DEFAULT_AVATARS,
  type XhsAccountKind,
  type XhsAccountProfile,
  type XhsAccountsBucket,
  type XhsCharacterIdentityStrategy,
  type XhsCharacterRosterEntry,
  type XhsContentBucket,
  type XhsCoreBucket,
  type XhsCustomWorldview,
  type XhsDmMessageV2,
  type XhsDmThreadV2,
  type XhsEconomyBucket,
  type XhsFanGroupMessageV2,
  type XhsFanGroupV2,
  type XhsLiveBroadcastType,
  type XhsLiveBucket,
  type XhsLiveContributor,
  type XhsLiveDanmakuItem,
  type XhsLivePreferences,
  type XhsLiveRoomV2,
  type XhsLiveStageHistoryItem,
  type XhsNoteCommentPermission,
  type XhsNoteV2,
  type XhsNoteVisibility,
  type XhsNoteVisibilityMode,
  type XhsNpcLivePersona,
  type XhsComprehensiveSearchResult,
  type XhsHotTrend,
  type XhsSavedWorldview,
  type XhsSearchAccountHit,
  type XhsSearchTopicHit,
  type XhsSocialBucket,
  type XhsV2UpdateEventDetail,
  type XhsWorldConfigBucket,
  type XhsWorldviewConfig,
} from "./xiaohongshu-v2-types";
import {
  XHS_V2_CHAR_PREFIX,
  buildXhsHotTrendsPromptBlock,
  canCharacterHostLiveInWorld,
  characterPrivateBucketKey,
  createDefaultCharacterPrivateBucket,
  deriveWorldviewIdFromConfig,
  dmThreadMatchesPair,
  emitXhsV2ScopedUpdate,
  ensureLegacyOwnersMigratedToWorldPool,
  ensureOwnerUserAccountsInWorldPool,
  getCharacterLiveOverrideInWorld,
  type XhsLegacyRepairReport,
  inferCharacterLiveWillingnessFallback,
  isAccountHiddenMaskForViewer,
  isCharacterInXhsWorld,
  isOtherUserXhsAccount,
  isOwnXhsAccountForUser,
  listFollowerCharacterIdsForUserAccount,
  loadXhsAutoActivityConfig,
  loadXhsCharacterPrivateBucket,
  loadXhsUserPrivateBucket,
  loadXhsWorldConfig,
  loadXhsWorldHotTrends,
  loadXhsWorldRegistry,
  loadXhsWorldSchedule,
  loadXhsWorldSocialRaw,
  makeCanonicalDmPair,
  normalizeWorldviewId,
  normalizeXhsAutoActivityConfig,
  notifyFollowersOfLiveStart,
  projectDmThreadForAccount,
  pushNotificationToCharacterPrivateBucket,
  pushNotificationToOwnerPrivateBucket,
  recordCharacterXhsBrowseActivity,
  saveXhsAutoActivityConfig,
  saveXhsCharacterPrivateBucket,
  saveXhsUserPrivateBucket,
  saveXhsWorldConfig,
  saveXhsWorldSchedule,
  saveXhsWorldSocialRaw,
  setAllCharactersParticipationInXhsWorld,
  setCharacterLiveOverrideInWorld,
  setCharacterParticipationInXhsWorld,
  settleExpiredLiveRooms,
  worldBucketKey,
} from "./xiaohongshu-v2-world";

export {
  XHS_V2_CHAR_PREFIX,
  buildXhsHotTrendsPromptBlock,
  canCharacterHostLiveInWorld,
  characterPrivateBucketKey,
  createDefaultCharacterPrivateBucket,
  getCharacterLiveOverrideInWorld,
  inferCharacterLiveWillingnessFallback,
  isCharacterInXhsWorld,
  isOtherUserXhsAccount,
  isOwnXhsAccountForUser,
  listFollowerCharacterIdsForUserAccount,
  loadXhsAutoActivityConfig,
  loadXhsCharacterPrivateBucket,
  loadXhsUserPrivateBucket,
  loadXhsWorldConfig,
  loadXhsWorldHotTrends,
  loadXhsWorldRegistry,
  loadXhsWorldSchedule,
  normalizeXhsAutoActivityConfig,
  notifyFollowersOfLiveStart,
  pushNotificationToCharacterPrivateBucket,
  pushNotificationToOwnerPrivateBucket,
  recordCharacterXhsBrowseActivity,
  saveXhsAutoActivityConfig,
  saveXhsCharacterPrivateBucket,
  saveXhsUserPrivateBucket,
  saveXhsWorldConfig,
  saveXhsWorldSchedule,
  setAllCharactersParticipationInXhsWorld,
  setCharacterLiveOverrideInWorld,
  setCharacterParticipationInXhsWorld,
  settleExpiredLiveRooms,
};

export const XHS_V2_PREFIX = "xhs:v2:";
export const XHS_V2_UPDATED_EVENT = "xiaohongshu-v2-updated";
const LEGACY_XHS_STATE_KEY = "ai_phone_xiaohongshu_state_v1";

registerDynamicPrefix(XHS_V2_PREFIX);

type XhsBucketName = "core" | "accounts" | "content" | "social" | "live" | "economy";

function bucketKey(ownerUserId: string, bucket: XhsBucketName): string {
  return `${XHS_V2_PREFIX}${ownerUserId}:${bucket}`;
}

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, maxLength);
}

function cleanMultiline(value: unknown, maxLength: number): string {
  return cleanText(value, maxLength)
    .replace(/\r\n?/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n");
}

function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function pickXhsDefaultAvatar(seed: string): string {
  return XHS_V2_DEFAULT_AVATARS[hashSeed(seed || "xhs") % XHS_V2_DEFAULT_AVATARS.length];
}

export function computeXhsWorldviewHash(worldview: XhsWorldviewConfig): string {
  const payload = worldview.mode === "default"
    ? "default"
    : [
        worldview.customWorld.name,
        worldview.customWorld.eraAndSetting,
        worldview.customWorld.platformCulture,
        worldview.customWorld.npcArchetypes,
        worldview.customWorld.tabooOrRules || "",
      ].join("|");
  return `wv_${hashSeed(payload).toString(36)}`;
}

/** 唯一真相源解析当前小红书隔离主用户 ID（裸 userId，如 "identity-1"） */
export function resolveCurrentXhsOwnerUserId(): string {
  const active = getActiveUserId();
  if (active) return active;
  const legacyLocked = getDefaultBoundUserIdForAccountAlias();
  if (legacyLocked) return legacyLocked;
  const firstIdentity = loadUserIdentities()[0]?.id;
  return firstIdentity || "default";
}

function resolveLegacyV1MigrationOwnerId(): string {
  const legacyLocked = getDefaultBoundUserIdForAccountAlias();
  if (legacyLocked) return legacyLocked;
  const firstIdentity = loadUserIdentities()[0]?.id;
  return firstIdentity || resolveCurrentXhsOwnerUserId();
}

export function emitXhsV2Updated(
  ownerUserId: string,
  bucket?: XhsBucketName | "private" | "config",
  options?: { scope?: "world" | "user" | "character"; worldviewId?: string; characterId?: string },
): void {
  if (typeof window === "undefined") return;
  const detail: XhsV2UpdateEventDetail = {
    scope: options?.scope ?? "user",
    ownerUserId,
    ...(options?.characterId ? { characterId: options.characterId } : {}),
    ...(options?.worldviewId ? { worldviewId: options.worldviewId } : {}),
    bucket,
  };
  emitXhsV2ScopedUpdate(detail);
}

/** 解析指定 ownerUserId 当前所处的同服世界 ID（默认 "default"） */
export function resolveXhsWorldviewIdForOwner(ownerUserId = resolveCurrentXhsOwnerUserId()): string {
  if (typeof window === "undefined") return XHS_DEFAULT_WORLDVIEW_ID;
  ensureLegacyOwnersMigratedToWorldPool();
  try {
    const raw = kvGet(bucketKey(ownerUserId, "core"));
    if (!raw) return XHS_DEFAULT_WORLDVIEW_ID;
    const parsed = JSON.parse(raw) as Partial<XhsCoreBucket>;
    if (parsed.activeWorldviewId) return normalizeWorldviewId(parsed.activeWorldviewId);
    return deriveWorldviewIdFromConfig(parsed.worldview);
  } catch {
    return XHS_DEFAULT_WORLDVIEW_ID;
  }
}

/** 获取指定 ownerUserId 当前所在世界参与的角色 ID 列表（基于排除列表反向计算，新角色默认参与） */
export function listParticipatingCharacterIdsForOwner(
  ownerUserId = resolveCurrentXhsOwnerUserId(),
  allCharacters = loadCharacters(),
): string[] {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const cfg = loadXhsWorldConfig(worldviewId);
  const excluded = new Set(cfg.excludedCharacterIds);
  return allCharacters.map(c => c.id).filter(id => !excluded.has(id));
}

export function isCharacterInOwnerXhsWorld(
  ownerUserId: string,
  characterId: string,
): boolean {
  if (!characterId) return false;
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  return isCharacterInXhsWorld(worldviewId, characterId);
}

/** 读取指定 ownerUserId 当前所在世界配置（供设置面板直接读写） */
export function loadCurrentXhsWorldConfigForOwner(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsWorldConfigBucket {
  return loadXhsWorldConfig(resolveXhsWorldviewIdForOwner(ownerUserId));
}

// ── 唯一小红书号规范化与防重生成 ─────────────────────────────────────────────

export function normalizeXhsIdInput(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_.-]/g, "")
    .slice(0, 24);
}

export function isValidXhsId(raw: string): boolean {
  const normalized = normalizeXhsIdInput(raw);
  return normalized.length >= 4 && normalized.length <= 24;
}

export function generateUniqueXhsId(
  accountsBucket: XhsAccountsBucket,
  preferred?: string,
  seedHint = "",
  excludeAccountId?: string,
): string {
  const isAvailable = (candidate: string): boolean => {
    const key = candidate.toLowerCase();
    const existing = accountsBucket.xhsIdIndex[key];
    return !existing || existing === excludeAccountId;
  };

  if (preferred) {
    const cleaned = normalizeXhsIdInput(preferred);
    if (cleaned.length >= 4 && isAvailable(cleaned)) {
      return cleaned;
    }
    if (cleaned.length >= 3) {
      for (let suffix = 1; suffix <= 99; suffix += 1) {
        const alt = `${cleaned.slice(0, 19)}_${suffix}`;
        if (isAvailable(alt)) return alt;
      }
    }
  }

  // 生成 9~10 位高拟真纯数字小红书号（如 948271630）
  const baseHash = hashSeed(`${seedHint || "xhs"}:${Date.now()}:${Math.random()}`);
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const num = 100_000_000 + ((baseHash + attempt * 7919) % 899_999_999);
    const candidate = String(num);
    if (isAvailable(candidate)) return candidate;
  }
  return `${Date.now().toString().slice(-9)}`;
}

// ── 6 桶默认工厂 ─────────────────────────────────────────────────────────────

export function createDefaultXhsCoreBucket(ownerUserId: string): XhsCoreBucket {
  return {
    version: 2,
    ownerUserId,
    registered: false,
    activeUserAccountId: null,
    userAccountIds: [],
    activeWorldviewId: XHS_DEFAULT_WORLDVIEW_ID,
    worldview: {
      ...DEFAULT_XHS_WORLDVIEW_CONFIG,
      customWorld: { ...DEFAULT_XHS_CUSTOM_WORLDVIEW },
      savedWorlds: [],
    },
    settings: { ...DEFAULT_XIAOHONGSHU_SETTINGS, participantCharacterIds: [] },
    debug: { revealHiddenMasksInDebug: false },
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultXhsAccountsBucket(): XhsAccountsBucket {
  return {
    accounts: {},
    xhsIdIndex: {},
    characterAccountIds: {},
    characterGeneratedAt: {},
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultXhsContentBucket(): XhsContentBucket {
  return {
    notes: [],
    feedHiddenNoteIds: [],
    notifications: [],
    userInteractions: {
      likedNoteIds: [],
      savedNoteIds: [],
      commentedNoteIds: [],
    },
    hotTrends: [],
    searchHistory: [],
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultXhsSocialBucket(): XhsSocialBucket {
  return {
    socialGraph: { following: [], followers: [] },
    dmThreads: [],
    fanGroups: [],
    blockedAccountIds: [],
    blockedAtById: {},
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultXhsLiveBucket(): XhsLiveBucket {
  return {
    activeRoomId: null,
    rooms: [],
    preferences: { ...DEFAULT_XHS_LIVE_PREFERENCES },
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultXhsEconomyBucket(): XhsEconomyBucket {
  return {
    coins: 0,
    withdrawableBeans: 0,
    totalSpentCoins: 0,
    wealthLevel: 1,
    ledger: [],
    updatedAt: new Date().toISOString(),
  };
}

// ── 规范化与无损迁移（从旧版 ai_phone_xiaohongshu_state_v1 只读迁移） ───────

function normalizeCustomWorldview(raw: unknown): XhsCustomWorldview {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const keywords = Array.isArray(rec.keywords)
    ? rec.keywords.map(k => cleanText(k, 24)).filter(Boolean).slice(0, 12)
    : [];
  return {
    name: cleanText(rec.name, 40) || DEFAULT_XHS_CUSTOM_WORLDVIEW.name,
    keywords,
    eraAndSetting: cleanMultiline(rec.eraAndSetting, 1200) || DEFAULT_XHS_CUSTOM_WORLDVIEW.eraAndSetting,
    platformCulture: cleanMultiline(rec.platformCulture, 1200) || DEFAULT_XHS_CUSTOM_WORLDVIEW.platformCulture,
    npcArchetypes: cleanMultiline(rec.npcArchetypes, 1200) || DEFAULT_XHS_CUSTOM_WORLDVIEW.npcArchetypes,
    tabooOrRules: cleanMultiline(rec.tabooOrRules, 600) || undefined,
    generatedBy: rec.generatedBy === "ai" ? "ai" : "manual",
    updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : new Date().toISOString(),
  };
}

function normalizeWorldviewConfig(raw: unknown): XhsWorldviewConfig {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const savedWorlds: XhsSavedWorldview[] = Array.isArray(rec.savedWorlds)
    ? rec.savedWorlds
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
        .map((item) => {
          const customWorld = normalizeCustomWorldview(item.customWorld);
          return {
            id: cleanText(item.id, 80) || makeId("wv"),
            name: cleanText(item.name, 40) || customWorld.name,
            customWorld,
          };
        })
        .slice(0, 20)
    : [];
  return {
    mode: rec.mode === "custom" ? "custom" : "default",
    activeSavedId: cleanText(rec.activeSavedId, 80) || undefined,
    customWorld: normalizeCustomWorldview(rec.customWorld),
    savedWorlds,
  };
}

function normalizeSettings(raw: unknown): XiaohongshuSettings {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const participantCharacterIds = Array.isArray(rec.participantCharacterIds)
    ? Array.from(new Set(rec.participantCharacterIds.map(id => cleanText(id, 120)).filter(Boolean)))
    : [];
  const rawProb = typeof rec.sendToCharacterProbability === "number"
    ? rec.sendToCharacterProbability
    : Number(rec.sendToCharacterProbability ?? DEFAULT_XIAOHONGSHU_SETTINGS.sendToCharacterProbability);
  const prob = Number.isFinite(rawProb)
    ? Math.max(0, Math.min(100, Math.round(rawProb)))
    : DEFAULT_XIAOHONGSHU_SETTINGS.sendToCharacterProbability;
  const npcFeedPrompt = cleanMultiline(rec.npcFeedPrompt, 8000);
  return {
    bilingualTranslationEnabled: rec.bilingualTranslationEnabled !== false,
    collapseBilingualTranslation: rec.collapseBilingualTranslation !== false,
    bilingualTranslationPrompt: cleanMultiline(rec.bilingualTranslationPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.bilingualTranslationPrompt,
    npcIdentityGuardPrompt: cleanMultiline(rec.npcIdentityGuardPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcIdentityGuardPrompt,
    npcFeedPrompt: npcFeedPrompt && npcFeedPrompt.includes("#附近笔记") ? npcFeedPrompt : DEFAULT_XIAOHONGSHU_SETTINGS.npcFeedPrompt,
    npcUserPostReactionPrompt: cleanMultiline(rec.npcUserPostReactionPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcUserPostReactionPrompt,
    npcCommentReplyPrompt: cleanMultiline(rec.npcCommentReplyPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcCommentReplyPrompt,
    npcMoreCommentsPrompt: cleanMultiline(rec.npcMoreCommentsPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcMoreCommentsPrompt,
    npcDmReplyPrompt: cleanMultiline(rec.npcDmReplyPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcDmReplyPrompt,
    npcHotTrendsPrompt: cleanMultiline(rec.npcHotTrendsPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcHotTrendsPrompt,
    npcTrendNotesPrompt: cleanMultiline(rec.npcTrendNotesPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcTrendNotesPrompt,
    npcProfileGenPrompt: cleanMultiline(rec.npcProfileGenPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcProfileGenPrompt,
    npcFanGroupPrompt: cleanMultiline(rec.npcFanGroupPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcFanGroupPrompt,
    npcLivePlazaPrompt: cleanMultiline(rec.npcLivePlazaPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcLivePlazaPrompt,
    npcLiveDanmakuPrompt: cleanMultiline(rec.npcLiveDanmakuPrompt, 8000) || DEFAULT_XIAOHONGSHU_SETTINGS.npcLiveDanmakuPrompt,
    participantCharacterIds,
    sendToCharacterProbability: prob,
  };
}

function rebuildAccountIndexes(bucket: XhsAccountsBucket): XhsAccountsBucket {
  const xhsIdIndex: Record<string, string> = {};
  const characterAccountIds: Record<string, string[]> = {};
  Object.values(bucket.accounts).forEach((account) => {
    if (account.xhsId) {
      xhsIdIndex[account.xhsId.toLowerCase()] = account.id;
    }
    if (account.linkedCharacterId && (account.kind === "character_main" || account.kind === "character_alt")) {
      const list = characterAccountIds[account.linkedCharacterId] ?? [];
      if (!list.includes(account.id)) list.push(account.id);
      characterAccountIds[account.linkedCharacterId] = list;
    }
  });
  return {
    ...bucket,
    xhsIdIndex,
    characterAccountIds,
  };
}

/**
 * 首次为某个 ownerUserId 加载时检查是否需要从旧版单键无损迁移：
 * - 仅历史归属主用户迁移旧版数据（notes/comments/notifications/socialGraph/settings/profile）；
 * - 其余主用户直接从干净未注册状态进入注册引导流；
 * - 旧键 ai_phone_xiaohongshu_state_v1 保持只读不动。
 */
export function ensureXhsV2InitializedForOwner(ownerUserId = resolveCurrentXhsOwnerUserId()): void {
  if (typeof window === "undefined") return;
  // 严禁在 IndexedDB KV 尚未 hydrate 完成前执行初始化或写空桶，否则会覆盖/阻断真实旧存档迁移
  if (!isKvHydrated()) return;
  ensureLegacyOwnersMigratedToWorldPool();
  const coreRaw = kvGet(bucketKey(ownerUserId, "core"));
  if (coreRaw) return;

  const now = new Date().toISOString();
  const core = createDefaultXhsCoreBucket(ownerUserId);
  const accounts = createDefaultXhsAccountsBucket();
  const content = createDefaultXhsContentBucket();
  const social = createDefaultXhsSocialBucket();

  const legacyOwnerId = resolveLegacyV1MigrationOwnerId();
  const legacyRaw = ownerUserId === legacyOwnerId ? kvGet(LEGACY_XHS_STATE_KEY) : null;

  if (legacyRaw) {
    try {
      const parsed = JSON.parse(legacyRaw) as Record<string, unknown>;
      const legacyNotes = Array.isArray(parsed.notes) ? (parsed.notes as XiaohongshuNote[]) : [];
      const legacyNotifications = Array.isArray(parsed.notifications) ? (parsed.notifications as XiaohongshuNotification[]) : [];
      const legacyHidden = Array.isArray(parsed.feedHiddenNoteIds) ? parsed.feedHiddenNoteIds.map(id => String(id)) : [];
      const legacyProfile = parsed.profile && typeof parsed.profile === "object"
        ? (parsed.profile as Partial<XiaohongshuUserProfile>)
        : null;
      const legacyInteractions = parsed.userInteractions && typeof parsed.userInteractions === "object"
        ? (parsed.userInteractions as Partial<XiaohongshuUserInteractions>)
        : null;
      const legacyGraph = parsed.socialGraph && typeof parsed.socialGraph === "object"
        ? (parsed.socialGraph as Partial<XiaohongshuSocialGraph>)
        : null;

      core.settings = normalizeSettings(parsed.settings);
      core.migratedFromLegacyV1 = true;

      const hasLegacyData = legacyNotes.length > 0
        || legacyNotifications.length > 0
        || Boolean(legacyProfile?.nickname && legacyProfile.nickname !== "我")
        || Boolean(legacyGraph?.following?.length || legacyGraph?.followers?.length);

      if (hasLegacyData) {
        const identity = loadUserIdentities().find(item => item.id === ownerUserId) ?? getActiveChatActor().ownerIdentity;
        const mainId = `u_${ownerUserId}_main`;
        const preferredHandle = legacyProfile?.handle && legacyProfile.handle !== DEFAULT_XIAOHONGSHU_PROFILE.handle
          ? legacyProfile.handle
          : undefined;
        const xhsId = generateUniqueXhsId(accounts, preferredHandle, `user:${ownerUserId}`);
        const mainAccount: XhsAccountProfile = {
          id: mainId,
          xhsId,
          kind: "user_main",
          ownerUserId,
          nickname: cleanText(legacyProfile?.nickname, 40) || cleanText(identity?.name, 40) || "小红薯用户",
          avatar: identity?.avatarUrl || pickXhsDefaultAvatar(`user:${ownerUserId}`),
          coverImageAssetId: cleanText(legacyProfile?.coverImageAssetId, 160) || undefined,
          bio: cleanMultiline(legacyProfile?.signature, 160) || cleanText(identity?.bio, 160) || "记录一点日常。",
          gender: cleanText(legacyProfile?.gender, 16) || "♀",
          ipLocation: cleanText(legacyProfile?.ipLocation, 30) || "上海",
          tags: [],
          followerCount: Array.isArray(legacyGraph?.followers) ? legacyGraph.followers.length : 0,
          followingCount: Array.isArray(legacyGraph?.following) ? legacyGraph.following.length : 0,
          likedAndSavedCount: legacyNotes
            .filter(n => n.source === "user")
            .reduce((sum, n) => sum + (Number(n.likeCount) || 0) + (Number(n.saveCount) || 0), 0),
          wealthLevel: 1,
          generationState: "manual",
          createdAt: now,
          updatedAt: now,
        };
        accounts.accounts[mainId] = mainAccount;
        const indexedAccounts = rebuildAccountIndexes(accounts);
        core.registered = true;
        core.activeUserAccountId = mainId;
        core.userAccountIds = [mainId];

        content.notes = legacyNotes.map((note) => ({
          ...note,
          authorAccountId: note.source === "user" ? mainId : undefined,
          authorXhsId: note.source === "user" ? xhsId : undefined,
        }));
        content.feedHiddenNoteIds = legacyHidden;
        content.notifications = legacyNotifications;
        content.userInteractions = {
          likedNoteIds: Array.isArray(legacyInteractions?.likedNoteIds) ? legacyInteractions.likedNoteIds.map(String) : [],
          savedNoteIds: Array.isArray(legacyInteractions?.savedNoteIds) ? legacyInteractions.savedNoteIds.map(String) : [],
          commentedNoteIds: Array.isArray(legacyInteractions?.commentedNoteIds) ? legacyInteractions.commentedNoteIds.map(String) : [],
        };
        social.socialGraph = {
          following: Array.isArray(legacyGraph?.following) ? legacyGraph.following : [],
          followers: Array.isArray(legacyGraph?.followers) ? legacyGraph.followers : [],
        };

        kvSet(bucketKey(ownerUserId, "core"), JSON.stringify(core));
        kvSet(bucketKey(ownerUserId, "accounts"), JSON.stringify(indexedAccounts));
        kvSet(bucketKey(ownerUserId, "content"), JSON.stringify(content));
        kvSet(bucketKey(ownerUserId, "social"), JSON.stringify(social));
        kvSet(bucketKey(ownerUserId, "live"), JSON.stringify(createDefaultXhsLiveBucket()));
        kvSet(bucketKey(ownerUserId, "economy"), JSON.stringify(createDefaultXhsEconomyBucket()));
        return;
      }
    } catch (err) {
      console.warn("[XiaohongshuV2] legacy v1 migration skipped due to parse error:", err);
    }
  }

  kvSet(bucketKey(ownerUserId, "core"), JSON.stringify(core));
  kvSet(bucketKey(ownerUserId, "accounts"), JSON.stringify(accounts));
  kvSet(bucketKey(ownerUserId, "content"), JSON.stringify(content));
  kvSet(bucketKey(ownerUserId, "social"), JSON.stringify(social));
  kvSet(bucketKey(ownerUserId, "live"), JSON.stringify(createDefaultXhsLiveBucket()));
  kvSet(bucketKey(ownerUserId, "economy"), JSON.stringify(createDefaultXhsEconomyBucket()));
  // 立即把新建 owner 也接入世界池迁移，防止首次切 user 产生孤立旧桶
  ensureLegacyOwnersMigratedToWorldPool();
}

// ── 双层桶读写 API（世界共享池 + 个人私有桶叠加视图） ─────────────────────────

export function loadXhsCoreBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsCoreBucket {
  if (typeof window === "undefined") return createDefaultXhsCoreBucket(ownerUserId);
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "core"));
    if (!raw) return createDefaultXhsCoreBucket(ownerUserId);
    const parsed = JSON.parse(raw) as Partial<XhsCoreBucket>;
    const defaults = createDefaultXhsCoreBucket(ownerUserId);
    const worldview = normalizeWorldviewConfig(parsed.worldview);
    const activeWorldviewId = parsed.activeWorldviewId
      ? normalizeWorldviewId(parsed.activeWorldviewId)
      : deriveWorldviewIdFromConfig(worldview);
    return {
      version: 2,
      ownerUserId,
      registered: parsed.registered === true,
      activeUserAccountId: typeof parsed.activeUserAccountId === "string" ? parsed.activeUserAccountId : null,
      userAccountIds: Array.isArray(parsed.userAccountIds)
        ? Array.from(new Set(parsed.userAccountIds.map(id => cleanText(id, 120)).filter(Boolean)))
        : [],
      activeWorldviewId,
      worldview,
      settings: normalizeSettings(parsed.settings),
      debug: {
        revealHiddenMasksInDebug: parsed.debug?.revealHiddenMasksInDebug === true,
      },
      migratedFromLegacyV1: parsed.migratedFromLegacyV1 === true,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : defaults.updatedAt,
    };
  } catch {
    return createDefaultXhsCoreBucket(ownerUserId);
  }
}

export function saveXhsCoreBucket(ownerUserId: string, bucket: XhsCoreBucket): XhsCoreBucket {
  const worldview = normalizeWorldviewConfig(bucket.worldview);
  const activeWorldviewId = bucket.activeWorldviewId
    ? normalizeWorldviewId(bucket.activeWorldviewId)
    : deriveWorldviewIdFromConfig(worldview);
  const next: XhsCoreBucket = {
    ...bucket,
    version: 2,
    ownerUserId,
    activeWorldviewId,
    worldview,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(bucketKey(ownerUserId, "core"), JSON.stringify(next));
    emitXhsV2Updated(ownerUserId, "core", { scope: "user", worldviewId: activeWorldviewId });
  }
  return next;
}

const autoDedupedXhsWorlds = new Set<string>();
const dedupingXhsOwners = new Set<string>();

export function readXhsAccountsBucketRaw(ownerUserId: string, explicitWorldviewId?: string): XhsAccountsBucket {
  const worldviewId = explicitWorldviewId ? normalizeWorldviewId(explicitWorldviewId) : resolveXhsWorldviewIdForOwner(ownerUserId);
  try {
    const raw = kvGet(worldBucketKey(worldviewId, "accounts"));
    if (!raw) return createDefaultXhsAccountsBucket();
    const parsed = JSON.parse(raw) as Partial<XhsAccountsBucket>;
    const accounts: Record<string, XhsAccountProfile> =
      parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {};
    const characterGeneratedAt: Record<string, string> =
      parsed.characterGeneratedAt && typeof parsed.characterGeneratedAt === "object"
        ? parsed.characterGeneratedAt
        : {};
    return rebuildAccountIndexes({
      accounts,
      xhsIdIndex: {},
      characterAccountIds: {},
      characterGeneratedAt,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    });
  } catch {
    return createDefaultXhsAccountsBucket();
  }
}

export function loadXhsAccountsBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsAccountsBucket {
  if (typeof window === "undefined") return createDefaultXhsAccountsBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  let bucket = readXhsAccountsBucketRaw(ownerUserId, worldviewId);
  // 跨世界观/迁移自愈：若已注册用户的账号在当前世界池缺失，自动从其他世界池或旧桶同步过来
  const ensured = ensureOwnerUserAccountsInWorldPool(ownerUserId, worldviewId);
  if (ensured.synced) {
    bucket = rebuildAccountIndexes(ensured.accountsBucket);
  }
  if (!autoDedupedXhsWorlds.has(worldviewId) && !dedupingXhsOwners.has(ownerUserId)) {
    autoDedupedXhsWorlds.add(worldviewId);
    const cleaned = cleanupDuplicateCharacterCloneNpcs(ownerUserId, {
      accountsBucket: bucket,
      silent: true,
    });
    if (cleaned.accountsBucket) {
      return cleaned.accountsBucket;
    }
  }
  return bucket;
}

export function saveXhsAccountsBucketForWorld(
  worldviewId: string,
  bucket: XhsAccountsBucket,
  actorHint?: { ownerUserId?: string; characterId?: string },
): XhsAccountsBucket {
  const safeWorldId = normalizeWorldviewId(worldviewId);
  const next = rebuildAccountIndexes({
    ...bucket,
    updatedAt: new Date().toISOString(),
  });
  if (typeof window !== "undefined") {
    kvSet(worldBucketKey(safeWorldId, "accounts"), JSON.stringify(next));
    emitXhsV2Updated(actorHint?.ownerUserId || "", "accounts", {
      scope: "world",
      worldviewId: safeWorldId,
      characterId: actorHint?.characterId,
    });
  }
  return next;
}

export function saveXhsAccountsBucket(ownerUserId: string, bucket: XhsAccountsBucket): XhsAccountsBucket {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  return saveXhsAccountsBucketForWorld(worldviewId, bucket, { ownerUserId });
}

export function readWorldContentRaw(worldviewId: string): { notes: XhsNoteV2[]; hotTrends: XhsHotTrend[]; updatedAt: string } {
  try {
    const raw = kvGet(worldBucketKey(worldviewId, "content"));
    if (!raw) return { notes: [], hotTrends: [], updatedAt: new Date().toISOString() };
    const parsed = JSON.parse(raw) as { notes?: XhsNoteV2[]; hotTrends?: XhsHotTrend[]; updatedAt?: string };
    return {
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      hotTrends: Array.isArray(parsed.hotTrends) ? parsed.hotTrends : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return { notes: [], hotTrends: [], updatedAt: new Date().toISOString() };
  }
}

export function loadXhsContentBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsContentBucket {
  if (typeof window === "undefined") return createDefaultXhsContentBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldContent = readWorldContentRaw(worldviewId);
  const priv = loadXhsUserPrivateBucket(ownerUserId);
  const worldCfg = loadXhsWorldConfig(worldviewId);
  const excludedCharSet = new Set(worldCfg.excludedCharacterIds);

  const likedNoteSet = new Set(priv.userInteractions.likedNoteIds);
  const savedNoteSet = new Set(priv.userInteractions.savedNoteIds);
  const likedCommentSet = new Set(priv.userInteractions.likedCommentIds ?? []);
  const dislikedCommentSet = new Set(priv.userInteractions.dislikedCommentIds ?? []);

  // 按当前世界角色白名单过滤 + 按个人私有桶动态投影 liked / saved 与评论赞踩态，绝不串用户
  const projectedNotes: XhsNoteV2[] = worldContent.notes
    .filter((note) => {
      if (excludedCharSet.size === 0) return true;
      if (note.source === "character" && excludedCharSet.has(note.authorId)) return false;
      if (note.hiddenCharacterId && excludedCharSet.has(note.hiddenCharacterId)) return false;
      return true;
    })
    .map((note) => ({
      ...note,
      liked: likedNoteSet.has(note.id),
      saved: savedNoteSet.has(note.id),
      comments: (note.comments ?? [])
        .filter((c) => !(excludedCharSet.size > 0 && c.authorType === "character" && excludedCharSet.has(c.authorId)))
        .map((c) => ({
          ...c,
          liked: likedCommentSet.has(c.id),
          disliked: dislikedCommentSet.has(c.id),
        })),
    }));

  return {
    notes: projectedNotes,
    feedHiddenNoteIds: priv.feedHiddenNoteIds,
    notifications: priv.notifications,
    userInteractions: {
      likedNoteIds: priv.userInteractions.likedNoteIds,
      savedNoteIds: priv.userInteractions.savedNoteIds,
      commentedNoteIds: priv.userInteractions.commentedNoteIds,
    },
    hotTrends: worldContent.hotTrends,
    searchHistory: priv.searchHistory ?? [],
    updatedAt:
      worldContent.updatedAt > priv.updatedAt ? worldContent.updatedAt : priv.updatedAt,
  };
}

export function saveXhsContentBucket(ownerUserId: string, bucket: XhsContentBucket): XhsContentBucket {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const now = new Date().toISOString();
  const prevWorld = readWorldContentRaw(worldviewId);
  const prevPriv = loadXhsUserPrivateBucket(ownerUserId);
  const worldCfg = loadXhsWorldConfig(worldviewId);
  const excludedCharSet = new Set(worldCfg.excludedCharacterIds);

  // 1) 提取个人私有赞/藏/评论赞踩状态到私有桶，不污染共享世界笔记
  const likedNoteIds = new Set(bucket.userInteractions?.likedNoteIds ?? []);
  const savedNoteIds = new Set(bucket.userInteractions?.savedNoteIds ?? []);
  const commentedNoteIds = new Set(bucket.userInteractions?.commentedNoteIds ?? []);
  const likedCommentIds = new Set(prevPriv.userInteractions.likedCommentIds ?? []);
  const dislikedCommentIds = new Set(prevPriv.userInteractions.dislikedCommentIds ?? []);

  const incomingIds = new Set<string>();
  const sanitizedIncoming: XhsNoteV2[] = (bucket.notes ?? []).map((note) => {
    incomingIds.add(note.id);
    if (note.liked) likedNoteIds.add(note.id);
    else likedNoteIds.delete(note.id);
    if (note.saved) savedNoteIds.add(note.id);
    else savedNoteIds.delete(note.id);

    const cleanComments = (note.comments ?? []).map((c) => {
      if (c.liked) likedCommentIds.add(c.id);
      else likedCommentIds.delete(c.id);
      if (c.disliked) dislikedCommentIds.add(c.id);
      else dislikedCommentIds.delete(c.id);
      return { ...c, liked: false, disliked: false };
    });

    return {
      ...note,
      liked: false,
      saved: false,
      comments: cleanComments,
    };
  });

  // 保留被当前世界角色白名单隐藏的笔记，防止取消勾选角色后被误物理删除
  const preservedExcludedNotes = excludedCharSet.size > 0
    ? prevWorld.notes.filter((note) => {
        if (incomingIds.has(note.id)) return false;
        return (
          (note.source === "character" && excludedCharSet.has(note.authorId))
          || Boolean(note.hiddenCharacterId && excludedCharSet.has(note.hiddenCharacterId))
        );
      })
    : [];

  const nextWorldNotes = [...sanitizedIncoming, ...preservedExcludedNotes];

  if (typeof window !== "undefined") {
    kvSet(
      worldBucketKey(worldviewId, "content"),
      JSON.stringify({
        notes: nextWorldNotes,
        hotTrends: Array.isArray(bucket.hotTrends) ? bucket.hotTrends : prevWorld.hotTrends,
        updatedAt: now,
      }),
    );
    saveXhsUserPrivateBucket(ownerUserId, {
      ...prevPriv,
      feedHiddenNoteIds: Array.isArray(bucket.feedHiddenNoteIds) ? bucket.feedHiddenNoteIds.map(String) : prevPriv.feedHiddenNoteIds,
      notifications: Array.isArray(bucket.notifications) ? bucket.notifications : prevPriv.notifications,
      userInteractions: {
        likedNoteIds: Array.from(likedNoteIds),
        savedNoteIds: Array.from(savedNoteIds),
        commentedNoteIds: Array.from(commentedNoteIds),
        likedCommentIds: Array.from(likedCommentIds),
        dislikedCommentIds: Array.from(dislikedCommentIds),
      },
      searchHistory: Array.isArray(bucket.searchHistory)
        ? Array.from(new Set(bucket.searchHistory.map(item => cleanText(item, 48)).filter(Boolean))).slice(0, 16)
        : prevPriv.searchHistory,
    });
    emitXhsV2Updated(ownerUserId, "content", { scope: "world", worldviewId });
  }

  return loadXhsContentBucket(ownerUserId);
}

function getOwnerAccountIdSet(ownerUserId: string, accountsBucket: XhsAccountsBucket): Set<string> {
  const core = loadXhsCoreBucket(ownerUserId);
  const set = new Set<string>(core.userAccountIds);
  if (core.activeUserAccountId) set.add(core.activeUserAccountId);
  for (const acc of Object.values(accountsBucket.accounts)) {
    if (isOwnXhsAccountForUser(acc, ownerUserId)) set.add(acc.id);
  }
  return set;
}

function resolveAccountIdToLegacySocialEntry(
  accountId: string,
  followedAt: string,
  accountsBucket: XhsAccountsBucket,
  charactersList = loadCharacters(),
): import("./xiaohongshu-types").XiaohongshuAccount | null {
  const acc = accountsBucket.accounts[accountId];
  if (acc) {
    if (acc.kind === "character_main" && acc.linkedCharacterId) {
      return {
        type: "character",
        id: acc.linkedCharacterId,
        name: acc.nickname,
        avatar: acc.avatar,
        followedAt,
      };
    }
    if (acc.kind === "user_main" || acc.kind === "user_alt") {
      return {
        type: "user",
        id: acc.id,
        name: acc.nickname,
        avatar: acc.avatar,
        followedAt,
      };
    }
    return {
      type: "npc",
      id: acc.id,
      name: acc.nickname,
      avatar: acc.avatar,
      followedAt,
    };
  }
  if (accountId.startsWith("char_ref:")) {
    const charId = accountId.slice("char_ref:".length);
    const ch = charactersList.find(c => c.id === charId);
    if (ch) {
      return {
        type: "character",
        id: ch.id,
        name: ch.name,
        avatar: ch.avatar || undefined,
        followedAt,
      };
    }
  }
  const chDirect = charactersList.find(c => c.id === accountId);
  if (chDirect) {
    return {
      type: "character",
      id: chDirect.id,
      name: chDirect.name,
      avatar: chDirect.avatar || undefined,
      followedAt,
    };
  }
  return null;
}

function resolveLegacySocialEntryToAccountId(
  entry: { type: string; id: string; name?: string },
  accountsBucket: XhsAccountsBucket,
): string {
  if (accountsBucket.accounts[entry.id]) return entry.id;
  if (entry.type === "character") {
    const charMain = `char_${entry.id}_main`;
    if (accountsBucket.accounts[charMain]) return charMain;
    return `char_ref:${entry.id}`;
  }
  if (entry.name) {
    const matched = Object.values(accountsBucket.accounts).find(a => a.nickname === entry.name);
    if (matched) return matched.id;
  }
  return entry.id;
}

export function loadXhsSocialBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsSocialBucket {
  if (typeof window === "undefined") return createDefaultXhsSocialBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ownerUserId, worldviewId);
  const priv = loadXhsUserPrivateBucket(ownerUserId);
  const core = loadXhsCoreBucket(ownerUserId);
  const activeAccId = core.activeUserAccountId || core.userAccountIds[0] || `u_${ownerUserId}_main`;
  const ownerAccountIds = getOwnerAccountIdSet(ownerUserId, accountsBucket);
  const chars = loadCharacters();
  const excludedCharSet = new Set(loadXhsWorldConfig(worldviewId).excludedCharacterIds);

  // 从世界关注边投影当前用户 activeAccount 的 following / followers
  const following: import("./xiaohongshu-types").XiaohongshuAccount[] = [];
  const followers: import("./xiaohongshu-types").XiaohongshuAccount[] = [];
  const seenFollowing = new Set<string>();
  const seenFollowers = new Set<string>();

  for (const edge of worldSocial.followEdges) {
    if (edge.followerAccountId === activeAccId) {
      const entry = resolveAccountIdToLegacySocialEntry(edge.followeeAccountId, edge.createdAt, accountsBucket, chars);
      if (!entry) continue;
      if (entry.type === "character" && excludedCharSet.has(entry.id)) continue;
      const key = `${entry.type}:${entry.id}`;
      if (!seenFollowing.has(key)) {
        seenFollowing.add(key);
        following.push(entry);
      }
    }
    if (edge.followeeAccountId === activeAccId) {
      const entry = resolveAccountIdToLegacySocialEntry(edge.followerAccountId, edge.createdAt, accountsBucket, chars);
      if (!entry) continue;
      if (entry.type === "character" && excludedCharSet.has(entry.id)) continue;
      const key = `${entry.type}:${entry.id}`;
      if (!seenFollowers.has(key)) {
        seenFollowers.add(key);
        followers.push(entry);
      }
    }
  }

  // 投影当前用户账号参与的私聊会话（包含跨 user 共享会话，按当前账号视角翻转 peerAccountId）
  const dmThreads: XhsDmThreadV2[] = [];
  for (const thread of worldSocial.dmThreads) {
    const participants = thread.participantAccountIds ?? [thread.ownerAccountId, thread.peerAccountId];
    const myParticipant = participants.find(id => id === activeAccId) ?? participants.find(id => ownerAccountIds.has(id));
    if (!myParticipant) continue;
    const projected = projectDmThreadForAccount(thread, myParticipant);
    if (!projected) continue;
    const peerAcc = accountsBucket.accounts[projected.peerAccountId];
    if (peerAcc?.linkedCharacterId && excludedCharSet.has(peerAcc.linkedCharacterId)) continue;
    dmThreads.push(projected);
  }
  dmThreads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  // 投影粉丝群（全服共享；过滤已解散群与当前用户已主动退出的群，joined 按 activeAccId 动态计算）
  const leftFanGroupSet = new Set(priv.leftFanGroupIds ?? []);
  const fanGroups: XhsFanGroupV2[] = worldSocial.fanGroups
    .filter((g) => {
      if (g.dissolved) return false;
      const ownerAcc = accountsBucket.accounts[g.ownerAccountId];
      if (ownerAcc?.linkedCharacterId && excludedCharSet.has(ownerAcc.linkedCharacterId)) return false;
      const isMember = g.memberAccountIds.includes(activeAccId) || g.ownerAccountId === activeAccId;
      if (leftFanGroupSet.has(g.id) && !isMember) return false;
      return true;
    })
    .map((g) => ({
      ...g,
      joined: g.memberAccountIds.includes(activeAccId) || g.ownerAccountId === activeAccId,
    }));

  return {
    socialGraph: { following, followers },
    dmThreads,
    fanGroups,
    blockedAccountIds: priv.blockedAccountIds ?? [],
    blockedAtById: priv.blockedAtById ?? {},
    updatedAt: worldSocial.updatedAt > priv.updatedAt ? worldSocial.updatedAt : priv.updatedAt,
  };
}

export function saveXhsSocialBucket(ownerUserId: string, bucket: XhsSocialBucket): XhsSocialBucket {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ownerUserId, worldviewId);
  const priv = loadXhsUserPrivateBucket(ownerUserId);
  const core = loadXhsCoreBucket(ownerUserId);
  const activeAccId = core.activeUserAccountId || core.userAccountIds[0] || `u_${ownerUserId}_main`;
  const ownerAccountIds = getOwnerAccountIdSet(ownerUserId, accountsBucket);
  const now = new Date().toISOString();

  // 1) 更新当前 activeAccId 相关的关注边（不动其他 user 账号之间的关注边）
  const preservedEdges = worldSocial.followEdges.filter(
    e => e.followerAccountId !== activeAccId && e.followeeAccountId !== activeAccId,
  );
  const nextEdgeSet = new Set(preservedEdges.map(e => `${e.followerAccountId}->${e.followeeAccountId}`));
  const nextEdges = [...preservedEdges];

  for (const f of bucket.socialGraph?.following ?? []) {
    const targetId = resolveLegacySocialEntryToAccountId(f, accountsBucket);
    const k = `${activeAccId}->${targetId}`;
    if (!nextEdgeSet.has(k)) {
      nextEdgeSet.add(k);
      nextEdges.push({ followerAccountId: activeAccId, followeeAccountId: targetId, createdAt: f.followedAt || now });
    }
  }
  for (const f of bucket.socialGraph?.followers ?? []) {
    const sourceId = resolveLegacySocialEntryToAccountId(f, accountsBucket);
    const k = `${sourceId}->${activeAccId}`;
    if (!nextEdgeSet.has(k)) {
      nextEdgeSet.add(k);
      nextEdges.push({ followerAccountId: sourceId, followeeAccountId: activeAccId, createdAt: f.followedAt || now });
    }
  }

  // 2) 合并私聊会话（保留其他 user 之间的私聊以及已单侧墓碑隐藏的消息/会话，绝不破坏跨 user 对方侧历史）
  const nextThreadMap = new Map<string, XhsDmThreadV2>(worldSocial.dmThreads.map(t => [t.id, t]));
  const incomingThreadIds = new Set<string>();
  for (const t of bucket.dmThreads ?? []) {
    incomingThreadIds.add(t.id);
    const prev = nextThreadMap.get(t.id);
    const pair = makeCanonicalDmPair(t.ownerAccountId, t.peerAccountId);
    // 合并消息时保留 prev 中因单侧墓碑（deletedForAccountIds / clearedBeforeByAccountId）对当前视角隐藏的对方历史消息
    let mergedMessages = t.messages;
    if (prev && prev.messages.length > 0) {
      const incomingById = new Map(t.messages.map(m => [m.id, m]));
      const clearedBefore = prev.clearedBeforeByAccountId?.[t.ownerAccountId];
      const preservedHidden = prev.messages.filter((m) => {
        if (incomingById.has(m.id)) return false;
        const hiddenForViewer =
          Boolean(m.deletedForAccountIds?.includes(t.ownerAccountId))
          || Boolean(clearedBefore && m.createdAt <= clearedBefore);
        return hiddenForViewer;
      });
      if (preservedHidden.length > 0) {
        mergedMessages = [...preservedHidden, ...t.messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      }
    }
    nextThreadMap.set(t.id, {
      ...prev,
      ...t,
      messages: mergedMessages,
      participantAccountIds: pair,
      deletedForAccountIds: prev?.deletedForAccountIds ?? t.deletedForAccountIds,
      clearedBeforeByAccountId: prev?.clearedBeforeByAccountId ?? t.clearedBeforeByAccountId,
      unreadByAccountId: {
        ...(prev?.unreadByAccountId ?? {}),
        ...(t.unreadByAccountId ?? {}),
        [t.ownerAccountId]: t.unreadCount,
      },
    });
  }
  // 对于未出现在当前投影列表的会话：若已经存在单侧墓碑，保留原记录供对方侧继续查看，不物理删除
  for (const [tid, existing] of Array.from(nextThreadMap.entries())) {
    if (incomingThreadIds.has(tid)) continue;
    if (existing.deletedForAccountIds && existing.deletedForAccountIds.length > 0) continue;
    const participants = existing.participantAccountIds ?? [existing.ownerAccountId, existing.peerAccountId];
    const belongsToCurrent = participants.some(id => id === activeAccId || ownerAccountIds.has(id));
    if (belongsToCurrent) {
      const peerId = participants.find(id => id !== activeAccId && !ownerAccountIds.has(id));
      const peerAcc = peerId ? accountsBucket.accounts[peerId] : undefined;
      if (peerAcc && isOtherUserXhsAccount(peerAcc, ownerUserId)) {
        // 跨 user 共享会话转为单侧墓碑保护
        nextThreadMap.set(tid, {
          ...existing,
          deletedForAccountIds: Array.from(new Set([...(existing.deletedForAccountIds ?? []), activeAccId])),
          clearedBeforeByAccountId: {
            ...(existing.clearedBeforeByAccountId ?? {}),
            [activeAccId]: now,
          },
        });
      } else {
        nextThreadMap.delete(tid);
      }
    }
  }

  // 3) 合并粉丝群（保留世界池内已有群，合并当前修改）
  const nextGroupMap = new Map<string, XhsFanGroupV2>(worldSocial.fanGroups.map(g => [g.id, g]));
  for (const g of bucket.fanGroups ?? []) {
    nextGroupMap.set(g.id, g);
  }

  if (typeof window !== "undefined") {
    saveXhsWorldSocialRaw(worldviewId, {
      followEdges: nextEdges,
      dmThreads: Array.from(nextThreadMap.values()),
      fanGroups: Array.from(nextGroupMap.values()),
      updatedAt: now,
    });
    saveXhsUserPrivateBucket(ownerUserId, {
      ...priv,
      blockedAccountIds: Array.isArray(bucket.blockedAccountIds)
        ? Array.from(new Set(bucket.blockedAccountIds.map(id => cleanText(id, 140)).filter(Boolean)))
        : priv.blockedAccountIds,
      blockedAtById: bucket.blockedAtById ?? priv.blockedAtById,
    });
  }

  return loadXhsSocialBucket(ownerUserId);
}

export function normalizeXhsLivePreferences(raw?: unknown): XhsLivePreferences {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const rawInterval = Number(rec.intervalSec);
  const intervalSec = Number.isFinite(rawInterval)
    ? Math.max(XHS_LIVE_MIN_INTERVAL_SEC, Math.min(XHS_LIVE_MAX_INTERVAL_SEC, Math.round(rawInterval)))
    : DEFAULT_XHS_LIVE_PREFERENCES.intervalSec;
  return {
    triggerMode: rec.triggerMode === "interval" ? "interval" : "manual",
    intervalSec,
    autoFirstFrameImage:
      rec.autoFirstFrameImage === undefined
        ? DEFAULT_XHS_LIVE_PREFERENCES.autoFirstFrameImage
        : Boolean(rec.autoFirstFrameImage),
    autoSceneChangeImage: rec.autoSceneChangeImage === true,
  };
}

function normalizeXhsLiveRoomV2(raw: XhsLiveRoomV2): XhsLiveRoomV2 {
  const broadcastType: XhsLiveBroadcastType = raw.broadcastType === "audio" ? "audio" : "video";
  const stageMediaHistory: XhsLiveStageHistoryItem[] | undefined = Array.isArray(raw.stageMediaHistory)
    ? raw.stageMediaHistory
        .filter((item): item is XhsLiveStageHistoryItem => Boolean(item && typeof item.mediaRef === "string" && item.mediaRef.trim()))
        .slice(-8)
    : undefined;
  return {
    ...raw,
    broadcastType,
    ...(typeof raw.stageImageAssetId === "string" && raw.stageImageAssetId.trim()
      ? { stageImageAssetId: raw.stageImageAssetId.trim() }
      : {}),
    ...(typeof raw.stageMediaRef === "string" && raw.stageMediaRef.trim()
      ? { stageMediaRef: raw.stageMediaRef.trim() }
      : {}),
    ...(stageMediaHistory && stageMediaHistory.length > 0 ? { stageMediaHistory } : {}),
    ...(typeof raw.stageCaption === "string" && raw.stageCaption.trim()
      ? { stageCaption: cleanText(raw.stageCaption, 120) }
      : {}),
    ...(typeof raw.stageSceneChangedCount === "number" && Number.isFinite(raw.stageSceneChangedCount)
      ? { stageSceneChangedCount: Math.max(0, Math.round(raw.stageSceneChangedCount)) }
      : {}),
    ...(typeof raw.hostPersonaSummary === "string" && raw.hostPersonaSummary.trim()
      ? { hostPersonaSummary: cleanText(raw.hostPersonaSummary, 160) }
      : {}),
  };
}

export function loadXhsLiveBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsLiveBucket {
  if (typeof window === "undefined") return createDefaultXhsLiveBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const priv = loadXhsUserPrivateBucket(ownerUserId);
  const excludedCharSet = new Set(loadXhsWorldConfig(worldviewId).excludedCharacterIds);
  try {
    const raw = kvGet(worldBucketKey(worldviewId, "live"));
    if (!raw) {
      return {
        ...createDefaultXhsLiveBucket(),
        preferences: normalizeXhsLivePreferences(priv.livePreferences),
      };
    }
    const parsed = JSON.parse(raw) as Partial<XhsLiveBucket>;
    const rooms = Array.isArray(parsed.rooms)
      ? parsed.rooms
          .filter(Boolean)
          .map(normalizeXhsLiveRoomV2)
          .filter(r => !(r.hostCharacterId && excludedCharSet.has(r.hostCharacterId)))
      : [];
    return {
      activeRoomId: typeof parsed.activeRoomId === "string" ? parsed.activeRoomId : null,
      rooms,
      preferences: normalizeXhsLivePreferences(priv.livePreferences ?? parsed.preferences),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return {
      ...createDefaultXhsLiveBucket(),
      preferences: normalizeXhsLivePreferences(priv.livePreferences),
    };
  }
}

export function saveXhsLiveBucket(ownerUserId: string, bucket: XhsLiveBucket): XhsLiveBucket {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const prefs = normalizeXhsLivePreferences(bucket.preferences);
  const next: XhsLiveBucket = {
    ...bucket,
    rooms: Array.isArray(bucket.rooms) ? bucket.rooms.map(normalizeXhsLiveRoomV2) : [],
    preferences: prefs,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(
      worldBucketKey(worldviewId, "live"),
      JSON.stringify({
        activeRoomId: next.activeRoomId,
        rooms: next.rooms,
        updatedAt: next.updatedAt,
      }),
    );
    const priv = loadXhsUserPrivateBucket(ownerUserId);
    saveXhsUserPrivateBucket(ownerUserId, {
      ...priv,
      livePreferences: prefs,
    });
    emitXhsV2Updated(ownerUserId, "live", { scope: "world", worldviewId });
  }
  return next;
}

export function loadXhsLivePreferences(
  ownerUserId = resolveCurrentXhsOwnerUserId(),
): XhsLivePreferences {
  return normalizeXhsLivePreferences(loadXhsLiveBucket(ownerUserId).preferences);
}

export function saveXhsLivePreferences(
  ownerUserId: string,
  patch: Partial<XhsLivePreferences>,
): XhsLivePreferences {
  const bucket = loadXhsLiveBucket(ownerUserId);
  const nextPrefs = normalizeXhsLivePreferences({
    ...normalizeXhsLivePreferences(bucket.preferences),
    ...patch,
  });
  saveXhsLiveBucket(ownerUserId, {
    ...bucket,
    preferences: nextPrefs,
  });
  return nextPrefs;
}

function normalizeGiftCatalogOverrides(raw: unknown): XhsEconomyBucket["giftCatalogOverrides"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const validCategories = new Set(["casual", "romantic", "luxury", "supreme"]);
  const validTiers = new Set(["normal", "banner", "fullscreen"]);

  let patchedBuiltins: Record<string, Partial<Omit<import("./xiaohongshu-v2-types").XhsGiftDefinition, "id" | "isCustom">>> | undefined;
  if (rec.patchedBuiltins && typeof rec.patchedBuiltins === "object" && !Array.isArray(rec.patchedBuiltins)) {
    const nextPatched: Record<string, Partial<Omit<import("./xiaohongshu-v2-types").XhsGiftDefinition, "id" | "isCustom">>> = {};
    for (const [giftId, rawPatch] of Object.entries(rec.patchedBuiltins as Record<string, unknown>)) {
      const cleanId = cleanText(giftId, 64);
      if (!cleanId || !rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) continue;
      const p = rawPatch as Record<string, unknown>;
      const patch: Partial<Omit<import("./xiaohongshu-v2-types").XhsGiftDefinition, "id" | "isCustom">> = {};
      if (typeof p.name === "string" && cleanText(p.name, 20)) patch.name = cleanText(p.name, 20);
      if (typeof p.icon === "string" && cleanText(p.icon, 16)) patch.icon = cleanText(p.icon, 16);
      if (typeof p.coins === "number" && Number.isFinite(p.coins) && p.coins >= 1) {
        patch.coins = Math.max(1, Math.min(999999, Math.round(p.coins)));
      }
      if (typeof p.category === "string" && validCategories.has(p.category)) {
        patch.category = p.category as import("./xiaohongshu-v2-types").XhsGiftCategory;
      }
      if (typeof p.effectTier === "string" && validTiers.has(p.effectTier)) {
        patch.effectTier = p.effectTier as import("./xiaohongshu-v2-types").XhsGiftEffectTier;
      }
      if (typeof p.accentColor === "string" && cleanText(p.accentColor, 24)) {
        patch.accentColor = cleanText(p.accentColor, 24);
      }
      if (typeof p.imageAssetId === "string") {
        patch.imageAssetId = cleanText(p.imageAssetId, 160) || undefined;
      }
      if (typeof p.hidden === "boolean") {
        patch.hidden = p.hidden;
      }
      if (Object.keys(patch).length > 0) {
        nextPatched[cleanId] = patch;
      }
    }
    if (Object.keys(nextPatched).length > 0) patchedBuiltins = nextPatched;
  }

  let customGifts: import("./xiaohongshu-v2-types").XhsGiftDefinition[] | undefined;
  if (Array.isArray(rec.customGifts)) {
    const seen = new Set<string>();
    const list: import("./xiaohongshu-v2-types").XhsGiftDefinition[] = [];
    for (const rawItem of rec.customGifts) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
      const g = rawItem as Record<string, unknown>;
      const id = cleanText(g.id, 64);
      const name = cleanText(g.name, 20);
      if (!id || !name || seen.has(id)) continue;
      seen.add(id);
      const rawCoins = Number(g.coins);
      const coins = Number.isFinite(rawCoins) ? Math.max(1, Math.min(999999, Math.round(rawCoins))) : 10;
      const category = typeof g.category === "string" && validCategories.has(g.category)
        ? (g.category as import("./xiaohongshu-v2-types").XhsGiftCategory)
        : coins >= 18888
          ? "supreme"
          : coins >= 1888
            ? "luxury"
            : coins >= 199
              ? "romantic"
              : "casual";
      const effectTier = typeof g.effectTier === "string" && validTiers.has(g.effectTier)
        ? (g.effectTier as import("./xiaohongshu-v2-types").XhsGiftEffectTier)
        : coins >= 1888
          ? "fullscreen"
          : coins >= 199
            ? "banner"
            : "normal";
      list.push({
        id,
        name,
        icon: cleanText(g.icon, 16) || "🎁",
        coins,
        category,
        effectTier,
        accentColor: cleanText(g.accentColor, 24) || "#ff2442",
        ...(typeof g.imageAssetId === "string" && cleanText(g.imageAssetId, 160)
          ? { imageAssetId: cleanText(g.imageAssetId, 160) }
          : {}),
        isCustom: true,
        ...(g.hidden === true ? { hidden: true } : {}),
      });
    }
    if (list.length > 0) customGifts = list.slice(0, 80);
  }

  if (!patchedBuiltins && !customGifts) return undefined;
  return {
    ...(patchedBuiltins ? { patchedBuiltins } : {}),
    ...(customGifts ? { customGifts } : {}),
  };
}

export function loadXhsEconomyBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsEconomyBucket {
  if (typeof window === "undefined") return createDefaultXhsEconomyBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "economy"));
    if (!raw) return createDefaultXhsEconomyBucket();
    const parsed = JSON.parse(raw) as Partial<XhsEconomyBucket>;
    const giftCatalogOverrides = normalizeGiftCatalogOverrides(parsed.giftCatalogOverrides);
    return {
      coins: Math.max(0, Math.round(Number(parsed.coins) || 0)),
      withdrawableBeans: Math.max(0, Math.round(Number(parsed.withdrawableBeans) || 0)),
      totalSpentCoins: Math.max(0, Math.round(Number(parsed.totalSpentCoins) || 0)),
      wealthLevel: Math.max(1, Math.min(60, Math.round(Number(parsed.wealthLevel) || 1))),
      ledger: Array.isArray(parsed.ledger) ? parsed.ledger : [],
      ...(giftCatalogOverrides ? { giftCatalogOverrides } : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultXhsEconomyBucket();
  }
}

export function saveXhsEconomyBucket(ownerUserId: string, bucket: XhsEconomyBucket): XhsEconomyBucket {
  const next: XhsEconomyBucket = {
    ...bucket,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(bucketKey(ownerUserId, "economy"), JSON.stringify(next));
    emitXhsV2Updated(ownerUserId, "economy");
  }
  return next;
}

// ── 用户注册、多小号管理与切换 ───────────────────────────────────────────────

export function getActiveXhsUserAccount(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsAccountProfile | null {
  const core = loadXhsCoreBucket(ownerUserId);
  if (!core.registered) return null;
  const accounts = loadXhsAccountsBucket(ownerUserId);
  if (core.activeUserAccountId && accounts.accounts[core.activeUserAccountId]) {
    return accounts.accounts[core.activeUserAccountId];
  }
  for (const id of core.userAccountIds) {
    if (accounts.accounts[id]) return accounts.accounts[id];
  }
  // 兜底：扫描世界池中归属该 ownerUserId 的任意 user_main / user_alt，绝不回落为空占位
  const ownInWorld = Object.values(accounts.accounts).find(
    a => (a.kind === "user_main" || a.kind === "user_alt") && a.ownerUserId === ownerUserId,
  );
  if (ownInWorld) return ownInWorld;
  return null;
}

export function listXhsUserAccounts(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsAccountProfile[] {
  const core = loadXhsCoreBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  return core.userAccountIds
    .map(id => accounts.accounts[id])
    .filter((item): item is XhsAccountProfile => Boolean(item));
}

export function registerXhsMainAccount(
  ownerUserId: string,
  input: {
    nickname: string;
    xhsId?: string;
    avatar?: string;
    avatarAssetId?: string;
    bio?: string;
    gender?: string;
    ipLocation?: string;
    syncedFromChatIdentity?: boolean;
  },
): { core: XhsCoreBucket; account: XhsAccountProfile } {
  const core = loadXhsCoreBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const now = new Date().toISOString();
  const id = `u_${ownerUserId}_main`;
  const xhsId = generateUniqueXhsId(accounts, input.xhsId, `user:${ownerUserId}:${input.nickname}`, id);
  const account: XhsAccountProfile = {
    id,
    xhsId,
    kind: "user_main",
    ownerUserId,
    nickname: cleanText(input.nickname, 40) || "小红薯用户",
    avatar: sanitizeAvatarSrc(input.avatar) || pickXhsDefaultAvatar(`user:${ownerUserId}`),
    ...(input.avatarAssetId ? { avatarAssetId: cleanText(input.avatarAssetId, 160) } : {}),
    bio: cleanMultiline(input.bio, 160) || "记录一点日常。",
    gender: cleanText(input.gender, 16) || "♀",
    ipLocation: cleanText(input.ipLocation, 30) || "上海",
    tags: [],
    followerCount: 0,
    followingCount: 0,
    likedAndSavedCount: 0,
    wealthLevel: 1,
    generationState: "manual",
    syncedFromChatIdentity: input.syncedFromChatIdentity === true,
    createdAt: now,
    updatedAt: now,
  };
  accounts.accounts[id] = account;
  saveXhsAccountsBucket(ownerUserId, accounts);

  const nextCore = saveXhsCoreBucket(ownerUserId, {
    ...core,
    registered: true,
    activeUserAccountId: id,
    userAccountIds: Array.from(new Set([id, ...core.userAccountIds])),
  });
  // 确保当前 ownerUserId 标记为已接入世界池，避免后续误触发旧桶重复覆盖
  const reg = loadXhsWorldRegistry();
  if (!reg.migratedOwnerUserIds.includes(ownerUserId)) {
    reg.migratedOwnerUserIds.push(ownerUserId);
    kvSet("xhs:v2:world:registry", JSON.stringify({ ...reg, updatedAt: new Date().toISOString() }));
  }
  return { core: nextCore, account };
}

export function buildChatIdentityRegistrationDraft(identity?: UserIdentity | null): {
  nickname: string;
  avatar: string;
  bio: string;
  gender: string;
  ipLocation: string;
} {
  const resolved = identity ?? getActiveChatActor().ownerIdentity ?? loadUserIdentities()[0] ?? null;
  const rawGender = (resolved?.gender || "").trim();
  const gender = /男|male|♂/i.test(rawGender) ? "♂" : /女|female|♀/i.test(rawGender) ? "♀" : "♀";
  return {
    nickname: cleanText(resolved?.name, 40) || "小红薯用户",
    avatar: resolved?.avatarUrl || pickXhsDefaultAvatar(`chat_sync:${resolved?.id || "user"}`),
    bio: cleanMultiline(resolved?.bio || resolved?.occupation, 160) || "记录一点日常。",
    gender,
    ipLocation: "上海",
  };
}

export function createXhsUserAltAccount(
  ownerUserId: string,
  input: {
    nickname: string;
    xhsId?: string;
    avatar?: string;
    avatarAssetId?: string;
    bio?: string;
    gender?: string;
    ipLocation?: string;
    switchImmediately?: boolean;
  },
): { core: XhsCoreBucket; account: XhsAccountProfile } {
  const core = loadXhsCoreBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const now = new Date().toISOString();
  const id = makeId(`ualt_${ownerUserId}`);
  const xhsId = generateUniqueXhsId(accounts, input.xhsId, `ualt:${ownerUserId}:${input.nickname}`, id);
  const account: XhsAccountProfile = {
    id,
    xhsId,
    kind: "user_alt",
    ownerUserId,
    nickname: cleanText(input.nickname, 40) || "神秘小号",
    avatar: sanitizeAvatarSrc(input.avatar) || pickXhsDefaultAvatar(id),
    ...(input.avatarAssetId ? { avatarAssetId: cleanText(input.avatarAssetId, 160) } : {}),
    bio: cleanMultiline(input.bio, 160) || "小号随便发点碎碎念。",
    gender: cleanText(input.gender, 16) || "♀",
    ipLocation: cleanText(input.ipLocation, 30) || "未知",
    tags: [],
    followerCount: 0,
    followingCount: 0,
    likedAndSavedCount: 0,
    wealthLevel: 1,
    generationState: "manual",
    createdAt: now,
    updatedAt: now,
  };
  accounts.accounts[id] = account;
  saveXhsAccountsBucket(ownerUserId, accounts);

  const nextCore = saveXhsCoreBucket(ownerUserId, {
    ...core,
    registered: true,
    userAccountIds: [...core.userAccountIds, id],
    activeUserAccountId: input.switchImmediately !== false ? id : (core.activeUserAccountId ?? id),
  });
  return { core: nextCore, account };
}

export function switchActiveXhsUserAccount(ownerUserId: string, accountId: string): XhsCoreBucket {
  const core = loadXhsCoreBucket(ownerUserId);
  if (!core.userAccountIds.includes(accountId)) return core;
  return saveXhsCoreBucket(ownerUserId, {
    ...core,
    activeUserAccountId: accountId,
  });
}

export function deleteXhsUserAltAccount(ownerUserId: string, accountId: string): { ok: boolean; error?: string } {
  const core = loadXhsCoreBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const target = accounts.accounts[accountId];
  if (!target || target.kind !== "user_alt") {
    return { ok: false, error: "主号不可删除，仅支持删除小号。" };
  }
  delete accounts.accounts[accountId];
  saveXhsAccountsBucket(ownerUserId, accounts);
  const nextIds = core.userAccountIds.filter(id => id !== accountId);
  saveXhsCoreBucket(ownerUserId, {
    ...core,
    userAccountIds: nextIds,
    activeUserAccountId: core.activeUserAccountId === accountId ? (nextIds[0] ?? null) : core.activeUserAccountId,
  });
  return { ok: true };
}

export function updateXhsUserAccountProfile(
  ownerUserId: string,
  accountId: string,
  patch: Partial<Pick<XhsAccountProfile, "nickname" | "xhsId" | "avatar" | "avatarAssetId" | "coverImageAssetId" | "bio" | "gender" | "ipLocation">>,
): { ok: boolean; account?: XhsAccountProfile; error?: string } {
  const accounts = loadXhsAccountsBucket(ownerUserId);
  let current = accounts.accounts[accountId];
  if (!current) {
    // 自愈兜底：若是已注册用户的账号在当前世界池缺失（例如切换世界观后尚未落盘），自动无损补建，绝不报「账号不存在。」
    const core = loadXhsCoreBucket(ownerUserId);
    const isOwnRequested =
      core.registered
      && (core.activeUserAccountId === accountId || core.userAccountIds.includes(accountId) || accountId === `u_${ownerUserId}_main`);
    if (!isOwnRequested) {
      return { ok: false, error: "账号不存在。" };
    }
    const draft = buildChatIdentityRegistrationDraft();
    const now = new Date().toISOString();
    current = {
      id: accountId,
      xhsId: generateUniqueXhsId(accounts, patch.xhsId, `user:${ownerUserId}:${draft.nickname}`, accountId),
      kind: accountId.includes("ualt_") ? "user_alt" : "user_main",
      ownerUserId,
      nickname: cleanText(patch.nickname, 40) || draft.nickname,
      avatar: sanitizeAvatarSrc(patch.avatar) || draft.avatar,
      ...(patch.avatarAssetId ? { avatarAssetId: cleanText(patch.avatarAssetId, 160) } : {}),
      ...(patch.coverImageAssetId ? { coverImageAssetId: cleanText(patch.coverImageAssetId, 160) } : {}),
      bio: cleanMultiline(patch.bio, 160) || draft.bio,
      gender: cleanText(patch.gender, 16) || draft.gender,
      ipLocation: cleanText(patch.ipLocation, 30) || draft.ipLocation,
      tags: [],
      followerCount: 0,
      followingCount: 0,
      likedAndSavedCount: 0,
      wealthLevel: 1,
      generationState: "manual",
      createdAt: now,
      updatedAt: now,
    };
    accounts.accounts[accountId] = current;
  }

  let nextXhsId = current.xhsId;
  if (patch.xhsId !== undefined && patch.xhsId.trim() !== current.xhsId) {
    const cleaned = normalizeXhsIdInput(patch.xhsId);
    if (!isValidXhsId(cleaned)) {
      return { ok: false, error: "小红书号需为 4~24 位字母、数字或下划线。" };
    }
    const existingOwner = accounts.xhsIdIndex[cleaned.toLowerCase()];
    if (existingOwner && existingOwner !== accountId) {
      return { ok: false, error: `小红书号「${cleaned}」已被占用，请换一个。` };
    }
    nextXhsId = cleaned;
  }

  const nextAvatar = patch.avatar !== undefined ? (sanitizeAvatarSrc(patch.avatar) || current.avatar) : current.avatar;
  const nextAvatarAssetId =
    patch.avatarAssetId !== undefined
      ? (cleanText(patch.avatarAssetId, 160) || undefined)
      : current.avatarAssetId;

  const updated: XhsAccountProfile = {
    ...current,
    nickname: patch.nickname !== undefined ? (cleanText(patch.nickname, 40) || current.nickname) : current.nickname,
    xhsId: nextXhsId,
    avatar: nextAvatar,
    avatarAssetId: nextAvatarAssetId,
    coverImageAssetId: patch.coverImageAssetId !== undefined ? (cleanText(patch.coverImageAssetId, 160) || undefined) : current.coverImageAssetId,
    bio: patch.bio !== undefined ? cleanMultiline(patch.bio, 160) : current.bio,
    gender: patch.gender !== undefined ? (cleanText(patch.gender, 16) || current.gender) : current.gender,
    ipLocation: patch.ipLocation !== undefined ? (cleanText(patch.ipLocation, 30) || current.ipLocation) : current.ipLocation,
    updatedAt: new Date().toISOString(),
  };
  accounts.accounts[accountId] = updated;
  saveXhsAccountsBucket(ownerUserId, accounts);
  return { ok: true, account: updated };
}

// ── 世界观管理 ───────────────────────────────────────────────────────────────

export function updateXhsWorldviewConfig(
  ownerUserId: string,
  updater: (prev: XhsWorldviewConfig) => XhsWorldviewConfig,
): XhsWorldviewConfig {
  const core = loadXhsCoreBucket(ownerUserId);
  const nextWorldview = normalizeWorldviewConfig(updater(core.worldview));
  const nextWorldviewId = deriveWorldviewIdFromConfig(nextWorldview);
  // 同步确保目标世界配置存在并登记到世界注册表
  const existingWorldCfg = loadXhsWorldConfig(nextWorldviewId);
  saveXhsWorldConfig(nextWorldviewId, {
    ...existingWorldCfg,
    name: nextWorldview.mode === "custom" ? nextWorldview.customWorld.name : "默认现实生态",
    mode: nextWorldview.mode,
    ...(nextWorldview.mode === "custom" ? { customWorld: nextWorldview.customWorld } : {}),
  });
  saveXhsCoreBucket(ownerUserId, {
    ...core,
    activeWorldviewId: nextWorldviewId,
    worldview: nextWorldview,
  });
  // 切换世界观后立即将当前用户的主/小号同步到目标世界池，防止进入新世界观后出现占位或保存报错
  ensureOwnerUserAccountsInWorldPool(ownerUserId, nextWorldviewId);
  return nextWorldview;
}

/**
 * 手动/自愈兜底：扫描全部旧 xhs:v2:<ownerUserId>:* 桶及所有世界池，
 * 无损找回漏迁或错位落桶的用户主/小号、已生成角色档案与笔记，并修复当前用户核心指针。
 */
export function repairAndRemigrateXhsLegacyData(
  ownerUserId = resolveCurrentXhsOwnerUserId(),
): XhsLegacyRepairReport & { syncedUserAccounts: boolean } {
  const report = ensureLegacyOwnersMigratedToWorldPool({ forceRescan: true, targetOwnerUserId: ownerUserId });
  const currentWorldId = resolveXhsWorldviewIdForOwner(ownerUserId);

  // 额外检查：若用户在 default 世界观之外（或其他世界池）存在同名/同源角色或自己主号，而当前世界池缺失自己的账号，补齐进当前世界池
  const ensured = ensureOwnerUserAccountsInWorldPool(ownerUserId, currentWorldId);

  // 若旧桶存在已生成角色但之前被迁到了另一个 worldviewId（例如 default 与 custom hash 错位），把缺失的角色档案与对应笔记无损合入当前世界池
  const currentAccounts = readXhsAccountsBucketRaw(ownerUserId, currentWorldId);
  let accountsDirty = false;
  let extraRecoveredChars = 0;
  let extraRecoveredAccounts = 0;
  let extraRecoveredNotes = 0;

  const oldAccRaw = kvGet(`xhs:v2:${ownerUserId}:accounts`);
  if (oldAccRaw) {
    try {
      const parsed = JSON.parse(oldAccRaw) as Partial<XhsAccountsBucket>;
      const incoming = parsed.accounts && typeof parsed.accounts === "object" ? Object.values(parsed.accounts) : [];
      for (const acc of incoming) {
        if (!acc || !acc.id) continue;
        if (currentAccounts.accounts[acc.id]) continue;
        if (acc.linkedCharacterId && (acc.kind === "character_main" || acc.kind === "character_alt")) {
          const existsSameChar = Object.values(currentAccounts.accounts).some(
            w => w.kind === acc.kind && w.linkedCharacterId === acc.linkedCharacterId,
          );
          if (existsSameChar) continue;
          extraRecoveredChars += 1;
        }
        currentAccounts.accounts[acc.id] = acc;
        extraRecoveredAccounts += 1;
        accountsDirty = true;
      }
      if (parsed.characterGeneratedAt && typeof parsed.characterGeneratedAt === "object") {
        for (const [cid, ts] of Object.entries(parsed.characterGeneratedAt)) {
          if (!currentAccounts.characterGeneratedAt[cid]) {
            currentAccounts.characterGeneratedAt[cid] = ts;
            accountsDirty = true;
          }
        }
      }
    } catch { /* ignore */ }
  }

  // 同时扫描其他 xhs:v2:world:*:accounts，若当前世界池缺少某个真实 user 主/小号，补齐
  for (const key of kvKeysWithPrefix("xhs:v2:world:")) {
    if (!key.endsWith(":accounts") || key === worldBucketKey(currentWorldId, "accounts")) continue;
    try {
      const raw = kvGet(key);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<XhsAccountsBucket>;
      if (!parsed.accounts || typeof parsed.accounts !== "object") continue;
      for (const acc of Object.values(parsed.accounts)) {
        if (!acc || !acc.id) continue;
        if ((acc.kind === "user_main" || acc.kind === "user_alt") && acc.ownerUserId === ownerUserId && !currentAccounts.accounts[acc.id]) {
          currentAccounts.accounts[acc.id] = acc;
          extraRecoveredAccounts += 1;
          accountsDirty = true;
        }
      }
    } catch { /* ignore */ }
  }

  if (accountsDirty) {
    saveXhsAccountsBucket(ownerUserId, currentAccounts);
  }

  // 补齐旧 content 桶中当前世界池缺少的笔记（按 note.id 去重）
  const oldContentRaw = kvGet(`xhs:v2:${ownerUserId}:content`);
  if (oldContentRaw) {
    try {
      const parsed = JSON.parse(oldContentRaw) as Partial<XhsContentBucket>;
      const oldNotes = Array.isArray(parsed.notes) ? parsed.notes : [];
      if (oldNotes.length > 0) {
        const currentWorldContent = readWorldContentRaw(currentWorldId);
        const existingIds = new Set(currentWorldContent.notes.map(n => n.id));
        const missingNotes = oldNotes
          .filter(n => n && n.id && !existingIds.has(n.id))
          .map(n => ({
            ...n,
            liked: false,
            saved: false,
            comments: (n.comments ?? []).map(c => ({ ...c, liked: false, disliked: false })),
          }));
        if (missingNotes.length > 0) {
          extraRecoveredNotes += missingNotes.length;
          const merged = [...missingNotes, ...currentWorldContent.notes].sort((a, b) =>
            (b.createdAt || "").localeCompare(a.createdAt || ""),
          );
          kvSet(
            worldBucketKey(currentWorldId, "content"),
            JSON.stringify({
              ...currentWorldContent,
              notes: merged,
              updatedAt: new Date().toISOString(),
            }),
          );
          emitXhsV2Updated(ownerUserId, "content", { scope: "world", worldviewId: currentWorldId });
        }
      }
    } catch { /* ignore */ }
  }

  // 修复 core 指针
  const core = loadXhsCoreBucket(ownerUserId);
  const latestAccs = readXhsAccountsBucketRaw(ownerUserId, currentWorldId);
  const ownIds = Object.values(latestAccs.accounts)
    .filter(a => (a.kind === "user_main" || a.kind === "user_alt") && a.ownerUserId === ownerUserId)
    .map(a => a.id);
  if (ownIds.length > 0) {
    const nextUserIds = Array.from(new Set([...core.userAccountIds, ...ownIds]));
    const nextActiveId =
      core.activeUserAccountId && latestAccs.accounts[core.activeUserAccountId]
        ? core.activeUserAccountId
        : ownIds[0];
    if (
      nextActiveId !== core.activeUserAccountId
      || nextUserIds.length !== core.userAccountIds.length
      || !core.registered
    ) {
      saveXhsCoreBucket(ownerUserId, {
        ...core,
        registered: true,
        activeUserAccountId: nextActiveId,
        userAccountIds: nextUserIds,
      });
    }
  }

  return {
    scannedOwners: Math.max(report.scannedOwners, 1),
    recoveredAccounts: report.recoveredAccounts + extraRecoveredAccounts,
    recoveredCharacters: report.recoveredCharacters + extraRecoveredChars,
    recoveredNotes: report.recoveredNotes + extraRecoveredNotes,
    repairedCores: report.repairedCores,
    syncedUserAccounts: ensured.synced || accountsDirty,
  };
}

export function saveCustomWorldviewPreset(
  ownerUserId: string,
  customWorld: XhsCustomWorldview,
  options?: { activate?: boolean; presetId?: string },
): XhsWorldviewConfig {
  return updateXhsWorldviewConfig(ownerUserId, (prev) => {
    const normalized = normalizeCustomWorldview(customWorld);
    const id = options?.presetId || makeId("wv");
    const exists = prev.savedWorlds.some(item => item.id === id);
    const savedWorlds = exists
      ? prev.savedWorlds.map(item => (item.id === id ? { id, name: normalized.name, customWorld: normalized } : item))
      : [{ id, name: normalized.name, customWorld: normalized }, ...prev.savedWorlds].slice(0, 20);
    return {
      mode: options?.activate === false ? prev.mode : "custom",
      activeSavedId: options?.activate === false ? prev.activeSavedId : id,
      customWorld: normalized,
      savedWorlds,
    };
  });
}

// ── 角色账号、藏马甲（方案 A 强拟真）与全局精确搜索 ──────────────────────────

export function isXhsAccountHiddenMask(
  account: XhsAccountProfile | null | undefined,
  viewerUserId?: string,
): boolean {
  return isAccountHiddenMaskForViewer(account, viewerUserId);
}

export function getCharacterXhsRosterEntry(
  ownerUserId: string,
  characterId: string,
  accountsBucket = loadXhsAccountsBucket(ownerUserId),
): XhsCharacterRosterEntry {
  const ids = accountsBucket.characterAccountIds[characterId] ?? [];
  const all = ids
    .map(id => accountsBucket.accounts[id])
    .filter((item): item is XhsAccountProfile => Boolean(item));
  const generatedAt = accountsBucket.characterGeneratedAt[characterId];
  const generated = Boolean(generatedAt) || all.length > 0;

  const mainAccount = all.find(a => a.kind === "character_main") ?? null;
  const altAccounts = all.filter(a => a.kind === "character_alt");

  const hiddenAccounts = all.filter(a => isXhsAccountHiddenMask(a, ownerUserId));
  const exposedAltAccounts = altAccounts.filter(a => !isXhsAccountHiddenMask(a, ownerUserId));

  // 方案 A 细化规则（双态掉马：仅对已向当前 ownerUserId 掉马或公开自爆的账号解锁）：
  // 1) 有公开大号（非隐藏）-> 直接返回公开大号（隐身小号继续藏匿）
  // 2) 只用马甲冲浪且未对当前 user 掉马 -> 返回 null（角色入口显示“暂未公开小红书账号”）
  // 3) 对当前 user 掉马或公开自爆后 -> 解锁返回已掉马的账号
  let publicAccount: XhsAccountProfile | null = null;
  if (mainAccount && !isXhsAccountHiddenMask(mainAccount, ownerUserId)) {
    publicAccount = mainAccount;
  } else if (exposedAltAccounts.length > 0) {
    publicAccount = exposedAltAccounts[0];
  }

  const strategy: XhsCharacterIdentityStrategy | undefined =
    mainAccount?.identityStrategy ??
    all[0]?.identityStrategy ??
    (all.length > 0
      ? mainAccount && !isXhsAccountHiddenMask(mainAccount)
        ? altAccounts.length > 0
          ? "public_and_hidden_alt"
          : "public_only"
        : "hidden_mask_only"
      : undefined);

  return {
    characterId,
    generated,
    generatedAt,
    strategy,
    publicAccount,
    hiddenAccounts,
    exposedAltAccounts,
  };
}

export function upsertGeneratedCharacterXhsBundle(
  ownerUserId: string,
  params: {
    characterId: string;
    strategy: XhsCharacterIdentityStrategy;
    accounts: XhsAccountProfile[];
    notes: XhsNoteV2[];
    replaceExisting?: boolean;
  },
): { accounts: XhsAccountsBucket; content: XhsContentBucket } {
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const contentBucket = loadXhsContentBucket(ownerUserId);
  const now = new Date().toISOString();

  const previousIds = accountsBucket.characterAccountIds[params.characterId] ?? [];
  if (params.replaceExisting && previousIds.length > 0) {
    const prevSet = new Set(previousIds);
    previousIds.forEach((id) => {
      delete accountsBucket.accounts[id];
    });
    contentBucket.notes = contentBucket.notes.filter(
      note => !(note.authorAccountId && prevSet.has(note.authorAccountId)),
    );
  }

  // 二次确保所有新生成账号的 xhsId 全站唯一
  const savedAccounts: XhsAccountProfile[] = [];
  for (const acc of params.accounts) {
    const uniqueXhsId = generateUniqueXhsId(accountsBucket, acc.xhsId, `${acc.id}:${acc.nickname}`, acc.id);
    const finalized: XhsAccountProfile = {
      ...acc,
      xhsId: uniqueXhsId,
      ownerUserId,
      linkedCharacterId: params.characterId,
      identityStrategy: params.strategy,
      generationState: "generated",
      updatedAt: now,
    };
    accountsBucket.accounts[finalized.id] = finalized;
    accountsBucket.xhsIdIndex[finalized.xhsId.toLowerCase()] = finalized.id;
    savedAccounts.push(finalized);
  }

  accountsBucket.characterGeneratedAt[params.characterId] = now;
  const savedAccById = new Map(savedAccounts.map(a => [a.id, a]));

  const finalizedNotes: XhsNoteV2[] = params.notes.map((note) => {
    const acc = note.authorAccountId ? savedAccById.get(note.authorAccountId) : undefined;
    return {
      ...note,
      authorXhsId: acc?.xhsId ?? note.authorXhsId,
    };
  });

  const existingNoteIds = new Set(contentBucket.notes.map(n => n.id));
  const mergedNotes = [
    ...finalizedNotes.filter(n => !existingNoteIds.has(n.id)),
    ...contentBucket.notes,
  ];
  contentBucket.notes = mergedNotes;

  const savedAccountsBucket = saveXhsAccountsBucket(ownerUserId, accountsBucket);
  const savedContentBucket = saveXhsContentBucket(ownerUserId, contentBucket);
  return { accounts: savedAccountsBucket, content: savedContentBucket };
}

export function markXhsAccountMaskExposed(
  ownerUserId: string,
  accountId: string,
  clue?: string,
  options?: { publicly?: boolean },
): XhsAccountProfile | null {
  const bucket = loadXhsAccountsBucket(ownerUserId);
  const target = bucket.accounts[accountId];
  if (!target || !target.identityMask) return null;
  const now = new Date().toISOString();
  const cleanClue = cleanText(clue, 200) || target.identityMask.exposedClue;
  const nextUserIds = Array.from(new Set([...(target.identityMask.exposedToUserIds ?? []), ownerUserId]));
  const nextClues = {
    ...(target.identityMask.exposedCluesByUserId ?? {}),
    [ownerUserId]: { at: now, ...(cleanClue ? { clue: cleanClue } : {}) },
  };
  const exposedPublicly = options?.publicly === true || target.identityMask.exposedPublicly === true;
  const updated: XhsAccountProfile = {
    ...target,
    identityMask: {
      ...target.identityMask,
      exposedToUser: exposedPublicly,
      ...(exposedPublicly ? { exposedPublicly: true } : {}),
      exposedToUserIds: nextUserIds,
      exposedCluesByUserId: nextClues,
      exposedAt: now,
      exposedClue: cleanClue,
    },
    updatedAt: now,
  };
  bucket.accounts[accountId] = updated;
  saveXhsAccountsBucket(ownerUserId, bucket);
  return updated;
}

export function findXhsAccountByExactXhsId(
  ownerUserId: string,
  xhsId: string,
): XhsAccountProfile | null {
  const key = normalizeXhsIdInput(xhsId).toLowerCase();
  if (!key) return null;
  const bucket = loadXhsAccountsBucket(ownerUserId);
  const accountId = bucket.xhsIdIndex[key];
  return accountId ? bucket.accounts[accountId] ?? null : null;
}

/**
 * 全站账号搜索（支持精确小红书号 / 昵称 / 标签）：
 * - 隐藏马甲只能通过其伪装的小红书号、伪装昵称或公开标签搜到，绝不通过角色真名泄露！
 */
export function searchXhsAccounts(
  ownerUserId: string,
  query: string,
): XhsSearchAccountHit[] {
  const raw = query.trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const normalizedId = normalizeXhsIdInput(raw).toLowerCase();
  const bucket = loadXhsAccountsBucket(ownerUserId);
  const social = loadXhsSocialBucket(ownerUserId);
  const blockedSet = new Set(social.blockedAccountIds ?? []);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const excludedCharSet = new Set(loadXhsWorldConfig(worldviewId).excludedCharacterIds);
  const hits: XhsSearchAccountHit[] = [];

  for (const account of Object.values(bucket.accounts)) {
    if (blockedSet.has(account.id)) continue;
    // 严格遵守「参与此世界的角色」白名单：未参与当前世界的角色不出现在搜号结果中
    if (account.linkedCharacterId && excludedCharSet.has(account.linkedCharacterId)) continue;
    const accXhsId = account.xhsId.toLowerCase();
    if (normalizedId && accXhsId === normalizedId) {
      hits.push({ account, matchedBy: "xhsId_exact" });
      continue;
    }
    if (normalizedId && accXhsId.includes(normalizedId)) {
      hits.push({ account, matchedBy: "xhsId_partial" });
      continue;
    }
    if (account.nickname.toLowerCase().includes(lower)) {
      hits.push({ account, matchedBy: "nickname" });
      continue;
    }
    if (account.tags.some(tag => tag.toLowerCase().includes(lower))) {
      hits.push({ account, matchedBy: "tag" });
    }
  }

  const weight: Record<XhsSearchAccountHit["matchedBy"], number> = {
    xhsId_exact: 0,
    xhsId_partial: 1,
    nickname: 2,
    tag: 3,
  };
  return hits.sort((a, b) => weight[a.matchedBy] - weight[b.matchedBy]);
}

export function collectAllXhsAccountDisplayNames(ownerUserId = resolveCurrentXhsOwnerUserId()): string[] {
  const bucket = loadXhsAccountsBucket(ownerUserId);
  const names = new Set<string>();
  Object.values(bucket.accounts).forEach((account) => {
    const n = account.nickname.trim();
    if (n) names.add(n);
  });
  return Array.from(names);
}

export function setXhsDebugRevealMasks(ownerUserId: string, enabled: boolean): XhsCoreBucket {
  const core = loadXhsCoreBucket(ownerUserId);
  return saveXhsCoreBucket(ownerUserId, {
    ...core,
    debug: { ...core.debug, revealHiddenMasksInDebug: enabled },
  });
}

export function listNotesByAccountId(ownerUserId: string, accountId: string): XhsNoteV2[] {
  const content = loadXhsContentBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const account = accounts.accounts[accountId];
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const viewerAccountId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  return content.notes
    .filter((note) => {
      const matchesAccount =
        note.authorAccountId === accountId
        || Boolean(
          account
          && account.kind === "character_main"
          && account.linkedCharacterId
          && !note.authorAccountId
          && note.source === "character"
          && note.authorId === account.linkedCharacterId,
        );
      if (!matchesAccount) return false;
      return canAccountViewNote(worldviewId, note, { ownerUserId, accountId: viewerAccountId });
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getXhsAccountKindLabel(kind: XhsAccountKind): string {
  if (kind === "user_main") return "我的大号";
  if (kind === "user_alt") return "我的小号";
  if (kind === "character_main") return "小红书博主";
  if (kind === "character_alt") return "小红书用户";
  return "小红书网友";
}

// ── Phase 2：热搜榜、搜索历史与全站综合搜索 ──────────────────────────────────

export function saveXhsHotTrends(
  ownerUserId: string,
  trends: XhsHotTrend[],
): XhsContentBucket {
  const content = loadXhsContentBucket(ownerUserId);
  return saveXhsContentBucket(ownerUserId, {
    ...content,
    hotTrends: trends.slice(0, 20),
  });
}

export function appendNotesToXhsHotTrend(
  ownerUserId: string,
  trendId: string,
  newNotes: XhsNoteV2[],
): { content: XhsContentBucket; trend: XhsHotTrend | null } {
  const content = loadXhsContentBucket(ownerUserId);
  const existingIds = new Set(content.notes.map(n => n.id));
  const uniqueNew = newNotes.filter(n => !existingIds.has(n.id));
  const addedIds = uniqueNew.map(n => n.id);
  let matchedTrend: XhsHotTrend | null = null;
  const nextTrends = content.hotTrends.map((trend) => {
    if (trend.id !== trendId) return trend;
    matchedTrend = {
      ...trend,
      relatedNoteIds: Array.from(new Set([...addedIds, ...trend.relatedNoteIds])),
      updatedAt: new Date().toISOString(),
    };
    return matchedTrend;
  });
  const saved = saveXhsContentBucket(ownerUserId, {
    ...content,
    notes: [...uniqueNew, ...content.notes],
    hotTrends: nextTrends,
  });
  return { content: saved, trend: matchedTrend };
}

export function addXhsSearchHistory(ownerUserId: string, query: string): string[] {
  const cleaned = cleanText(query, 48);
  const content = loadXhsContentBucket(ownerUserId);
  if (!cleaned) return content.searchHistory ?? [];
  const next = [cleaned, ...(content.searchHistory ?? []).filter(item => item !== cleaned)].slice(0, 16);
  saveXhsContentBucket(ownerUserId, {
    ...content,
    searchHistory: next,
  });
  return next;
}

export function removeXhsSearchHistory(ownerUserId: string, query: string): string[] {
  const content = loadXhsContentBucket(ownerUserId);
  const next = (content.searchHistory ?? []).filter(item => item !== query);
  saveXhsContentBucket(ownerUserId, {
    ...content,
    searchHistory: next,
  });
  return next;
}

export function clearXhsSearchHistory(ownerUserId: string): string[] {
  const content = loadXhsContentBucket(ownerUserId);
  saveXhsContentBucket(ownerUserId, {
    ...content,
    searchHistory: [],
  });
  return [];
}

/**
 * 综合搜索：全站唯一小红书号、账号（严格延续隐藏马甲防剧透）、笔记与话题
 */
export function searchXhsComprehensive(
  ownerUserId: string,
  rawQuery: string,
): XhsComprehensiveSearchResult {
  const query = cleanText(rawQuery, 48);
  if (!query) {
    return { query: "", accounts: [], notes: [], topics: [] };
  }
  const lower = query.toLowerCase();
  const cleanTagQuery = lower.replace(/^#+/, "");
  const accounts = searchXhsAccounts(ownerUserId, query);
  const content = loadXhsContentBucket(ownerUserId);
  const social = loadXhsSocialBucket(ownerUserId);
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const blockedSet = new Set(social.blockedAccountIds ?? []);

  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const viewerAccountId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const viewableNotes = content.notes.filter(
    note =>
      !isNoteBlockedBySet(note, blockedSet, accountsBucket)
      && canAccountViewNote(worldviewId, note, { ownerUserId, accountId: viewerAccountId }),
  );

  const notes = viewableNotes
    .filter((note) => {
      if (note.title.toLowerCase().includes(lower)) return true;
      if (note.body.toLowerCase().includes(lower)) return true;
      if (note.authorName.toLowerCase().includes(lower)) return true;
      if (note.authorXhsId?.toLowerCase().includes(lower)) return true;
      if (note.tags.some(tag => tag.toLowerCase().includes(cleanTagQuery))) return true;
      return false;
    })
    .sort((a, b) => (b.likeCount + b.saveCount * 2) - (a.likeCount + a.saveCount * 2));

  const topicMap = new Map<string, XhsSearchTopicHit>();
  for (const trend of content.hotTrends) {
    if (
      trend.keyword.toLowerCase().includes(cleanTagQuery)
      || trend.summary.toLowerCase().includes(lower)
    ) {
      topicMap.set(trend.keyword.toLowerCase(), {
        tag: trend.keyword,
        noteCount: trend.relatedNoteIds.length,
        totalLikes: trend.heatValue,
        trend,
      });
    }
  }
  for (const note of viewableNotes) {
    for (const tag of note.tags) {
      const tagLower = tag.toLowerCase();
      if (!tagLower.includes(cleanTagQuery)) continue;
      const existing = topicMap.get(tagLower);
      if (existing) {
        existing.noteCount += 1;
        existing.totalLikes += note.likeCount;
      } else {
        topicMap.set(tagLower, {
          tag,
          noteCount: 1,
          totalLikes: note.likeCount,
        });
      }
    }
  }

  const topics = Array.from(topicMap.values())
    .sort((a, b) => {
      if (a.trend && !b.trend) return -1;
      if (!a.trend && b.trend) return 1;
      return b.noteCount - a.noteCount || b.totalLikes - a.totalLikes;
    })
    .slice(0, 12);

  return { query, accounts, notes, topics };
}

export function listNotesForHotTrend(ownerUserId: string, trend: XhsHotTrend): XhsNoteV2[] {
  const content = loadXhsContentBucket(ownerUserId);
  const social = loadXhsSocialBucket(ownerUserId);
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const blockedSet = new Set(social.blockedAccountIds ?? []);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const viewerAccountId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const idSet = new Set(trend.relatedNoteIds);
  const cleanKw = trend.keyword.replace(/^#+/, "").toLowerCase();
  const matched = content.notes.filter((note) => {
    if (isNoteBlockedBySet(note, blockedSet, accountsBucket)) return false;
    if (!canAccountViewNote(worldviewId, note, { ownerUserId, accountId: viewerAccountId })) return false;
    if (idSet.has(note.id)) return true;
    if (!cleanKw) return false;
    if (note.tags.some(t => t.toLowerCase().includes(cleanKw) || cleanKw.includes(t.toLowerCase()))) return true;
    if (note.title.toLowerCase().includes(cleanKw) || note.body.toLowerCase().includes(cleanKw)) return true;
    return false;
  });
  return matched.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function listNotesForTopicTag(ownerUserId: string, tag: string): XhsNoteV2[] {
  const content = loadXhsContentBucket(ownerUserId);
  const social = loadXhsSocialBucket(ownerUserId);
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const blockedSet = new Set(social.blockedAccountIds ?? []);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const viewerAccountId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const cleanTag = tag.replace(/^#+/, "").toLowerCase();
  if (!cleanTag) return [];
  return content.notes
    .filter(
      note =>
        !isNoteBlockedBySet(note, blockedSet, accountsBucket)
        && canAccountViewNote(worldviewId, note, { ownerUserId, accountId: viewerAccountId })
        && (
          note.tags.some(t => t.toLowerCase().includes(cleanTag))
          || note.title.toLowerCase().includes(cleanTag)
          || note.body.toLowerCase().includes(cleanTag)
        ),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// ── Phase 3：拉黑屏蔽、任意 NPC 持久化、独立铁律私信、2分钟撤回与粉丝群 ────────

export const XHS_MESSAGE_RECALL_WINDOW_MS = 2 * 60 * 1000;

export function canRecallMessageWithinWindow(createdAt: string, nowMs = Date.now()): boolean {
  const ts = Date.parse(createdAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts <= XHS_MESSAGE_RECALL_WINDOW_MS;
}

export function isNoteBlockedBySet(
  note: XhsNoteV2,
  blockedSet: Set<string>,
  accountsBucket?: XhsAccountsBucket,
): boolean {
  if (blockedSet.size === 0) return false;
  if (note.authorAccountId && blockedSet.has(note.authorAccountId)) return true;
  if (note.authorId && blockedSet.has(note.authorId)) return true;
  if (note.source === "character" && blockedSet.has(`char_${note.authorId}_main`)) return true;
  if (accountsBucket) {
    for (const blockedId of blockedSet) {
      const acc = accountsBucket.accounts[blockedId];
      if (!acc) continue;
      if (acc.kind === "npc" && note.source === "npc" && acc.nickname === note.authorName) return true;
      if (acc.kind === "character_alt" && acc.nickname === note.authorName && note.authorAccountId === acc.id) return true;
    }
  }
  return false;
}

export function isCommentBlockedBySet(
  comment: XiaohongshuComment,
  blockedSet: Set<string>,
  accountsBucket?: XhsAccountsBucket,
): boolean {
  if (blockedSet.size === 0) return false;
  if (comment.authorAccountId && blockedSet.has(comment.authorAccountId)) return true;
  if (comment.authorId && blockedSet.has(comment.authorId)) return true;
  if (comment.authorType === "character" && blockedSet.has(`char_${comment.authorId}_main`)) return true;
  if (accountsBucket) {
    for (const blockedId of blockedSet) {
      const acc = accountsBucket.accounts[blockedId];
      if (!acc) continue;
      if (acc.kind === "npc" && comment.authorType === "npc" && acc.nickname === comment.authorName) return true;
    }
  }
  return false;
}

export function isXhsAccountBlocked(ownerUserId: string, accountId: string): boolean {
  if (!accountId) return false;
  const social = loadXhsSocialBucket(ownerUserId);
  return (social.blockedAccountIds ?? []).includes(accountId);
}

export function listBlockedXhsAccounts(ownerUserId: string): Array<{ account: XhsAccountProfile; blockedAt: string }> {
  const social = loadXhsSocialBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const ids = social.blockedAccountIds ?? [];
  const result: Array<{ account: XhsAccountProfile; blockedAt: string }> = [];
  for (const id of ids) {
    const acc = accounts.accounts[id];
    if (!acc) continue;
    result.push({
      account: acc,
      blockedAt: social.blockedAtById?.[id] || social.updatedAt,
    });
  }
  return result.sort((a, b) => b.blockedAt.localeCompare(a.blockedAt));
}

export function blockXhsAccount(ownerUserId: string, accountId: string): { ok: boolean; error?: string } {
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const target = accounts.accounts[accountId];
  if (!target) return { ok: false, error: "找不到该小红书账号。" };
  if (isOwnXhsAccountForUser(target, ownerUserId)) {
    return { ok: false, error: "不能拉黑自己的账号。" };
  }

  const social = loadXhsSocialBucket(ownerUserId);
  const now = new Date().toISOString();
  const nextBlocked = Array.from(new Set([accountId, ...(social.blockedAccountIds ?? [])]));
  const nextBlockedAt = { ...(social.blockedAtById ?? {}), [accountId]: now };

  // 自动取消关注该账号（兼容 characterId 与 accountId 两种形式）
  const nextFollowing = social.socialGraph.following.filter((item) => {
    if (item.id === accountId) return false;
    if (target.kind === "character_main" && target.linkedCharacterId && item.type === "character" && item.id === target.linkedCharacterId) {
      return false;
    }
    if (target.kind === "npc" && item.type === "npc" && item.name === target.nickname) return false;
    return true;
  });

  saveXhsSocialBucket(ownerUserId, {
    ...social,
    socialGraph: {
      ...social.socialGraph,
      following: nextFollowing,
    },
    blockedAccountIds: nextBlocked,
    blockedAtById: nextBlockedAt,
  });

  // 仅当被拉黑的是已公开或已对当前 user 掉马的角色账号时，写入跨 APP 共享记忆（严禁未掉马时泄密，也不改动聊天 APP 黑名单）
  if (target.linkedCharacterId && !isXhsAccountHiddenMask(target, ownerUserId)) {
    const character = loadCharacters().find(c => c.id === target.linkedCharacterId);
    if (character) {
      recordXiaohongshuBlockEvent({
        characterId: character.id,
        characterName: character.name,
        accountNickname: target.nickname,
        blocked: true,
        ownerUserId,
      });
    }
  }
  return { ok: true };
}

export function unblockXhsAccount(ownerUserId: string, accountId: string): { ok: boolean } {
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const target = accounts.accounts[accountId];
  const social = loadXhsSocialBucket(ownerUserId);
  const nextBlocked = (social.blockedAccountIds ?? []).filter(id => id !== accountId);
  const nextBlockedAt = { ...(social.blockedAtById ?? {}) };
  delete nextBlockedAt[accountId];
  saveXhsSocialBucket(ownerUserId, {
    ...social,
    blockedAccountIds: nextBlocked,
    blockedAtById: nextBlockedAt,
  });

  if (target?.linkedCharacterId && !isXhsAccountHiddenMask(target, ownerUserId)) {
    const character = loadCharacters().find(c => c.id === target.linkedCharacterId);
    if (character) {
      recordXiaohongshuBlockEvent({
        characterId: character.id,
        characterName: character.name,
        accountNickname: target.nickname,
        blocked: false,
        ownerUserId,
      });
    }
  }
  return { ok: true };
}

// ── 同名角色重复克隆 NPC 检测、无损去重迁移与防复发拦截 ──────────────────────

function normalizeXhsMatchName(raw: unknown): string {
  return String(raw ?? "").trim().toLowerCase();
}

export type XhsCloneCleanupResult = {
  removedAccountCount: number;
  removedAccountNames: string[];
  mergedFollowCount: number;
  removedNoteCount: number;
  removedFanGroupCount: number;
  updatedDmCount: number;
  changed: boolean;
  accountsBucket?: XhsAccountsBucket;
};

/**
 * 检索指定 actor（点击头像/昵称/关注/通知/旧笔记）是否命中现有真实角色（真名或已公开/已掉马角色账号）：
 * - 严格忽略未掉马的隐藏马甲（character_alt / hidden_mask_only），绝不造成剧透或误伤！
 */
export function findMatchingCharacterForXhsActor(
  ownerUserId: string,
  params: {
    accountId?: string;
    authorType?: "user" | "character" | "npc";
    authorId?: string;
    authorName?: string;
  },
  accountsBucket = loadXhsAccountsBucket(ownerUserId),
  charactersList = loadCharacters(),
): {
  character: ReturnType<typeof loadCharacters>[number];
  publicAccount: XhsAccountProfile | null;
} | null {
  if (!Array.isArray(charactersList) || charactersList.length === 0) return null;

  // 若精确 accountId 已命中一个未掉马的隐藏马甲，或命中关系网重要 NPC 轻量账号，绝不重定向回角色大号
  if (params.accountId) {
    const directAcc = accountsBucket.accounts[params.accountId];
    if (directAcc && (isXhsAccountHiddenMask(directAcc) || directAcc.linkedNpcCharacterId || directAcc.id.startsWith("xhs_rel_npc_"))) {
      return null;
    }
    if (directAcc?.linkedCharacterId) {
      const linked = charactersList.find(c => c.id === directAcc.linkedCharacterId);
      if (linked) {
        const roster = getCharacterXhsRosterEntry(ownerUserId, linked.id, accountsBucket);
        return { character: linked, publicAccount: roster.publicAccount };
      }
    }
    const charIdFromMain = /^char_(.+)_main$/.exec(params.accountId)?.[1];
    if (charIdFromMain) {
      const linked = charactersList.find(c => c.id === charIdFromMain);
      if (linked) {
        const roster = getCharacterXhsRosterEntry(ownerUserId, linked.id, accountsBucket);
        return { character: linked, publicAccount: roster.publicAccount };
      }
    }
  }

  if (params.authorId) {
    const byId = charactersList.find(c => c.id === params.authorId);
    if (byId) {
      const roster = getCharacterXhsRosterEntry(ownerUserId, byId.id, accountsBucket);
      return { character: byId, publicAccount: roster.publicAccount };
    }
  }

  const cleanNameKey = normalizeXhsMatchName(params.authorName);
  if (!cleanNameKey) return null;

  // 若该昵称恰好命中已存在的未掉马隐藏马甲，保持马甲身份不剧透
  const hiddenMaskByName = Object.values(accountsBucket.accounts).find(
    acc => isXhsAccountHiddenMask(acc) && normalizeXhsMatchName(acc.nickname) === cleanNameKey,
  );
  if (hiddenMaskByName) return null;

  for (const character of charactersList) {
    const roster = getCharacterXhsRosterEntry(ownerUserId, character.id, accountsBucket);
    const publicNames = new Set<string>();
    const realNameKey = normalizeXhsMatchName(character.name);
    if (realNameKey) publicNames.add(realNameKey);
    if (roster.publicAccount?.nickname) {
      publicNames.add(normalizeXhsMatchName(roster.publicAccount.nickname));
    }
    for (const exposed of roster.exposedAltAccounts) {
      if (exposed.nickname) publicNames.add(normalizeXhsMatchName(exposed.nickname));
    }
    if (publicNames.has(cleanNameKey)) {
      return { character, publicAccount: roster.publicAccount };
    }
  }

  return null;
}

/**
 * 一次性幂等清理/无损合并历史遗留的同名角色假 NPC 克隆号：
 * - 仅扫描 kind === "npc" 且昵称命中现有角色真名（或角色公开/已掉马昵称）的孤儿克隆号；
 * - 严禁触碰未掉马的合法角色隐藏马甲（character_alt / hidden_mask_only）；
 * - 将关注/粉丝关系无损合并至对应真实角色条目，并清理该假克隆号、其遗留笔记、不合门槛的粉丝群及坏私信引用。
 */
export function cleanupDuplicateCharacterCloneNpcs(
  ownerUserId = resolveCurrentXhsOwnerUserId(),
  options?: {
    accountsBucket?: XhsAccountsBucket;
    silent?: boolean;
  },
): XhsCloneCleanupResult {
  const empty: XhsCloneCleanupResult = {
    removedAccountCount: 0,
    removedAccountNames: [],
    mergedFollowCount: 0,
    removedNoteCount: 0,
    removedFanGroupCount: 0,
    updatedDmCount: 0,
    changed: false,
  };
  if (typeof window === "undefined") return empty;
  if (dedupingXhsOwners.has(ownerUserId)) return empty;

  dedupingXhsOwners.add(ownerUserId);
  try {
    const charactersList = loadCharacters();
    if (!Array.isArray(charactersList) || charactersList.length === 0) return empty;

    const accountsBucket = options?.accountsBucket
      ? {
          ...options.accountsBucket,
          accounts: { ...options.accountsBucket.accounts },
        }
      : readXhsAccountsBucketRaw(ownerUserId);

    // 建立「角色真名 / 角色已公开或已掉马昵称 -> 角色」索引（严禁包含未掉马隐藏马甲昵称）
    const nameToCharacter = new Map<
      string,
      { character: (typeof charactersList)[number]; publicAccount: XhsAccountProfile | null }
    >();
    for (const character of charactersList) {
      const roster = getCharacterXhsRosterEntry(ownerUserId, character.id, accountsBucket);
      const entry = { character, publicAccount: roster.publicAccount };
      const realKey = normalizeXhsMatchName(character.name);
      if (realKey && !nameToCharacter.has(realKey)) {
        nameToCharacter.set(realKey, entry);
      }
      if (roster.publicAccount?.nickname) {
        const pubKey = normalizeXhsMatchName(roster.publicAccount.nickname);
        if (pubKey && !nameToCharacter.has(pubKey)) {
          nameToCharacter.set(pubKey, entry);
        }
      }
      for (const exposed of roster.exposedAltAccounts) {
        const expKey = normalizeXhsMatchName(exposed.nickname);
        if (expKey && !nameToCharacter.has(expKey)) {
          nameToCharacter.set(expKey, entry);
        }
      }
    }

    // 扫描所有 kind === "npc" 的孤儿重复克隆号（严格放过非 npc 与合法隐藏马甲）
    const clonesByAccountId = new Map<
      string,
      {
        clone: XhsAccountProfile;
        character: (typeof charactersList)[number];
        publicAccount: XhsAccountProfile | null;
      }
    >();
    for (const acc of Object.values(accountsBucket.accounts)) {
      if (acc.kind !== "npc") continue;
      if (acc.linkedCharacterId) continue;
      if (acc.linkedNpcCharacterId || acc.id.startsWith("xhs_rel_npc_")) continue;
      if (isXhsAccountHiddenMask(acc)) continue;
      const matched = nameToCharacter.get(normalizeXhsMatchName(acc.nickname));
      if (!matched) continue;
      clonesByAccountId.set(acc.id, {
        clone: acc,
        character: matched.character,
        publicAccount: matched.publicAccount,
      });
    }

    const socialBucket = loadXhsSocialBucket(ownerUserId);
    const contentBucket = loadXhsContentBucket(ownerUserId);

    const cloneIds = new Set(clonesByAccountId.keys());
    const cloneNameToTarget = new Map<
      string,
      { character: (typeof charactersList)[number]; publicAccount: XhsAccountProfile | null }
    >();
    clonesByAccountId.forEach(({ clone, character, publicAccount }) => {
      cloneNameToTarget.set(normalizeXhsMatchName(clone.nickname), { character, publicAccount });
    });

    // 同步检查关注/粉丝列表里有没有把真实角色错写成 type==="npc" 的条目（即便尚未在 accounts 里落盘）
    const mergeSocialList = (
      list: XhsSocialBucket["socialGraph"]["following"],
    ): { next: typeof list; mergedCount: number } => {
      let mergedCount = 0;
      const seenKeys = new Set<string>();
      const result: typeof list = [];

      for (const item of list) {
        const directClone = clonesByAccountId.get(item.id);
        const byCloneName = item.type === "npc" ? cloneNameToTarget.get(normalizeXhsMatchName(item.name)) : undefined;
        const byCharName =
          item.type === "npc" && !directClone && !byCloneName
            ? nameToCharacter.get(normalizeXhsMatchName(item.name))
            : undefined;
        const target = directClone ?? byCloneName ?? byCharName;

        let normalizedItem = item;
        if (target) {
          const preferredName = target.publicAccount?.nickname || target.character.name;
          const preferredAvatar =
            sanitizeAvatarSrc(target.character.avatar)
            || sanitizeAvatarSrc(target.publicAccount?.avatar)
            || item.avatar;
          normalizedItem = {
            type: "character",
            id: target.character.id,
            name: preferredName,
            avatar: preferredAvatar || undefined,
            followedAt: item.followedAt,
          };
          mergedCount += 1;
        } else if (item.type === "character") {
          const charObj = charactersList.find(c => c.id === item.id);
          if (charObj) {
            const roster = getCharacterXhsRosterEntry(ownerUserId, charObj.id, accountsBucket);
            if (roster.publicAccount && item.name !== roster.publicAccount.nickname) {
              normalizedItem = {
                ...item,
                name: roster.publicAccount.nickname,
                avatar: sanitizeAvatarSrc(charObj.avatar) || sanitizeAvatarSrc(roster.publicAccount.avatar) || item.avatar,
              };
            }
          }
        }

        const dedupeKey = `${normalizedItem.type}:${normalizedItem.id}`;
        if (seenKeys.has(dedupeKey)) {
          if (!target) mergedCount += 1;
          continue;
        }
        seenKeys.add(dedupeKey);
        result.push(normalizedItem);
      }
      return { next: result, mergedCount };
    };

    const followingMerged = mergeSocialList(socialBucket.socialGraph.following);
    const followersMerged = mergeSocialList(socialBucket.socialGraph.followers);
    const mergedFollowCount = followingMerged.mergedCount + followersMerged.mergedCount;

    // 若没有任何假克隆号且关注/粉丝列表也没有需要规整的条目，零写入直接返回
    if (cloneIds.size === 0 && mergedFollowCount === 0) {
      return empty;
    }

    const removedAccountNames: string[] = [];
    for (const id of cloneIds) {
      const info = clonesByAccountId.get(id);
      if (info) removedAccountNames.push(`${info.clone.nickname}(${info.clone.xhsId})`);
      delete accountsBucket.accounts[id];
    }

    // 清理克隆号遗留笔记
    const removedNoteIds = new Set<string>();
    const nextNotes = contentBucket.notes.filter((note) => {
      const isCloneNote =
        (note.authorAccountId && cloneIds.has(note.authorAccountId))
        || (note.source === "npc" && (cloneIds.has(note.authorId) || cloneNameToTarget.has(normalizeXhsMatchName(note.authorName))));
      if (isCloneNote) {
        removedNoteIds.add(note.id);
        return false;
      }
      return true;
    });

    // 清理克隆号遗留粉丝群（克隆号已删除，其名下粉丝群为伪造/不合门槛的孤儿群），并同步清除群成员脏引用
    let removedFanGroupCount = 0;
    let cleanedFanGroupMembers = false;
    const nextFanGroups = socialBucket.fanGroups
      .filter((group) => {
        if (cloneIds.has(group.ownerAccountId)) {
          removedFanGroupCount += 1;
          return false;
        }
        return true;
      })
      .map((group) => {
        const hasCloneMember = group.memberAccountIds.some(mid => cloneIds.has(mid));
        if (!hasCloneMember) return group;
        cleanedFanGroupMembers = true;
        return {
          ...group,
          memberAccountIds: group.memberAccountIds.filter(mid => !cloneIds.has(mid)),
        };
      });

    // 处理克隆号遗留私信会话：有消息且目标角色已有公开号则无损迁移，否则移除脏引用
    let updatedDmCount = 0;
    const existingDmPeerKeys = new Set(
      socialBucket.dmThreads
        .filter(t => !cloneIds.has(t.peerAccountId))
        .map(t => `${t.ownerAccountId}::${t.peerAccountId}`),
    );
    const nextDmThreads: XhsDmThreadV2[] = [];
    for (const thread of socialBucket.dmThreads) {
      const cloneInfo = clonesByAccountId.get(thread.peerAccountId);
      if (!cloneInfo) {
        nextDmThreads.push(thread);
        continue;
      }
      updatedDmCount += 1;
      const targetAcc = cloneInfo.publicAccount;
      const targetKey = targetAcc ? `${thread.ownerAccountId}::${targetAcc.id}` : "";
      if (targetAcc && thread.messages.length > 0 && !existingDmPeerKeys.has(targetKey)) {
        existingDmPeerKeys.add(targetKey);
        nextDmThreads.push({
          ...thread,
          peerAccountId: targetAcc.id,
          messages: thread.messages.map(m =>
            m.senderAccountId === cloneInfo.clone.id ? { ...m, senderAccountId: targetAcc.id } : m,
          ),
          updatedAt: new Date().toISOString(),
        });
      }
    }

    // 同步清理黑名单脏引用
    const nextBlockedIds = (socialBucket.blockedAccountIds ?? []).filter(id => !cloneIds.has(id));
    const nextBlockedAt: Record<string, string> = { ...(socialBucket.blockedAtById ?? {}) };
    for (const id of cloneIds) {
      delete nextBlockedAt[id];
    }

    const savedAccounts = rebuildAccountIndexes({
      ...accountsBucket,
      updatedAt: new Date().toISOString(),
    });
    if (cloneIds.size > 0) {
      saveXhsAccountsBucket(ownerUserId, savedAccounts);
      if (!options?.silent) emitXhsV2Updated(ownerUserId, "accounts", { scope: "world", worldviewId: resolveXhsWorldviewIdForOwner(ownerUserId) });
    }

    if (
      mergedFollowCount > 0
      || removedFanGroupCount > 0
      || cleanedFanGroupMembers
      || updatedDmCount > 0
      || nextBlockedIds.length !== (socialBucket.blockedAccountIds ?? []).length
    ) {
      saveXhsSocialBucket(ownerUserId, {
        ...socialBucket,
        socialGraph: {
          following: followingMerged.next,
          followers: followersMerged.next,
        },
        fanGroups: nextFanGroups,
        dmThreads: nextDmThreads,
        blockedAccountIds: nextBlockedIds,
        blockedAtById: nextBlockedAt,
        updatedAt: new Date().toISOString(),
      });
    }

    if (removedNoteIds.size > 0) {
      saveXhsContentBucket(ownerUserId, {
        ...contentBucket,
        notes: nextNotes,
        feedHiddenNoteIds: contentBucket.feedHiddenNoteIds.filter(id => !removedNoteIds.has(id)),
        userInteractions: {
          likedNoteIds: contentBucket.userInteractions.likedNoteIds.filter(id => !removedNoteIds.has(id)),
          savedNoteIds: contentBucket.userInteractions.savedNoteIds.filter(id => !removedNoteIds.has(id)),
          commentedNoteIds: contentBucket.userInteractions.commentedNoteIds.filter(id => !removedNoteIds.has(id)),
        },
        updatedAt: new Date().toISOString(),
      });
    }

    return {
      removedAccountCount: cloneIds.size,
      removedAccountNames,
      mergedFollowCount,
      removedNoteCount: removedNoteIds.size,
      removedFanGroupCount,
      updatedDmCount,
      changed: true,
      accountsBucket: savedAccounts,
    };
  } finally {
    dedupingXhsOwners.delete(ownerUserId);
  }
}

// ── 任意 NPC 持久化落盘与查找 ────────────────────────────────────────────────

export function findXhsAccountForActor(
  ownerUserId: string,
  params: {
    accountId?: string;
    authorType?: "user" | "character" | "npc";
    authorId?: string;
    authorName?: string;
  },
  accountsBucket = loadXhsAccountsBucket(ownerUserId),
): XhsAccountProfile | null {
  if (params.accountId && accountsBucket.accounts[params.accountId]) {
    const direct = accountsBucket.accounts[params.accountId];
    // 隐藏马甲与关系网重要 NPC 轻量账号直接返回原账号，绝不穿透；若不小心命中历史假克隆 NPC，交由下方角色匹配拦截
    if (direct.kind !== "npc" || direct.linkedNpcCharacterId || direct.id.startsWith("xhs_rel_npc_")) return direct;
    const matchedCharForNpc = findMatchingCharacterForXhsActor(
      ownerUserId,
      { authorName: direct.nickname },
      accountsBucket,
    );
    if (matchedCharForNpc?.publicAccount) return matchedCharForNpc.publicAccount;
    if (!matchedCharForNpc) return direct;
  }
  if (params.authorType === "user") {
    return getActiveXhsUserAccount(ownerUserId);
  }
  if (params.authorId && accountsBucket.accounts[params.authorId]) {
    const byAuthId = accountsBucket.accounts[params.authorId];
    if (byAuthId.kind !== "npc" || byAuthId.linkedNpcCharacterId || byAuthId.id.startsWith("xhs_rel_npc_")) return byAuthId;
    const matchedChar = findMatchingCharacterForXhsActor(
      ownerUserId,
      { authorName: byAuthId.nickname },
      accountsBucket,
    );
    if (matchedChar?.publicAccount) return matchedChar.publicAccount;
    if (!matchedChar) return byAuthId;
  }
  if (params.authorType === "character" && params.authorId) {
    const roster = getCharacterXhsRosterEntry(ownerUserId, params.authorId, accountsBucket);
    if (roster.publicAccount) return roster.publicAccount;
  }
  // 先检索是否命中现有角色真名或已公开角色账号，防止误落到同名假 NPC
  const matchedChar = findMatchingCharacterForXhsActor(ownerUserId, params, accountsBucket);
  if (matchedChar) {
    return matchedChar.publicAccount;
  }
  const cleanName = cleanText(params.authorName, 60);
  if (cleanName) {
    const byNick = Object.values(accountsBucket.accounts).find(acc => acc.nickname === cleanName);
    if (byNick) return byNick;
  }
  return null;
}

export function upsertGeneratedNpcAccountAndNotes(
  ownerUserId: string,
  params: {
    account: XhsAccountProfile;
    notes: XhsNoteV2[];
  },
): { account: XhsAccountProfile; accounts: XhsAccountsBucket; content: XhsContentBucket } {
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const contentBucket = loadXhsContentBucket(ownerUserId);
  const now = new Date().toISOString();

  const uniqueXhsId = generateUniqueXhsId(
    accountsBucket,
    params.account.xhsId,
    `npc:${params.account.id}:${params.account.nickname}`,
    params.account.id,
  );
  const finalizedAccount: XhsAccountProfile = {
    ...params.account,
    kind: "npc",
    ownerUserId,
    xhsId: uniqueXhsId,
    generationState: "generated",
    updatedAt: now,
  };
  accountsBucket.accounts[finalizedAccount.id] = finalizedAccount;

  // 回填已有笔记与评论中该 NPC 的 authorAccountId 与 authorXhsId，确保后续点击秒开
  const backfilledNotes: XhsNoteV2[] = contentBucket.notes.map((note) => {
    const isAuthorMatch =
      note.source === "npc"
      && (note.authorAccountId === finalizedAccount.id || note.authorId === finalizedAccount.id || note.authorName === finalizedAccount.nickname);
    let commentsChanged = false;
    const nextComments = note.comments.map((comment) => {
      if (
        comment.authorType === "npc"
        && !comment.authorAccountId
        && (comment.authorId === finalizedAccount.id || comment.authorName === finalizedAccount.nickname)
      ) {
        commentsChanged = true;
        return { ...comment, authorAccountId: finalizedAccount.id };
      }
      return comment;
    });
    if (!isAuthorMatch && !commentsChanged) return note;
    return {
      ...note,
      ...(isAuthorMatch ? { authorAccountId: finalizedAccount.id, authorXhsId: finalizedAccount.xhsId } : {}),
      comments: nextComments,
    };
  });

  const existingNoteIds = new Set(backfilledNotes.map(n => n.id));
  const finalizedNewNotes: XhsNoteV2[] = params.notes
    .filter(n => !existingNoteIds.has(n.id))
    .map(n => ({
      ...n,
      authorId: finalizedAccount.id,
      authorAccountId: finalizedAccount.id,
      authorXhsId: finalizedAccount.xhsId,
      authorName: finalizedAccount.nickname,
    }));

  contentBucket.notes = [...finalizedNewNotes, ...backfilledNotes];

  const savedAccounts = saveXhsAccountsBucket(ownerUserId, accountsBucket);
  const savedContent = saveXhsContentBucket(ownerUserId, contentBucket);
  return { account: finalizedAccount, accounts: savedAccounts, content: savedContent };
}

// ── 关注/互关/粉丝辅助判断 ───────────────────────────────────────────────────

export function doesUserFollowPeerAccount(
  social: XhsSocialBucket,
  peer: XhsAccountProfile,
): boolean {
  return social.socialGraph.following.some((item) => {
    if (item.id === peer.id) return true;
    if (peer.kind === "character_main" && peer.linkedCharacterId && item.type === "character" && item.id === peer.linkedCharacterId) {
      return true;
    }
    if (peer.kind === "npc" && item.type === "npc" && item.name === peer.nickname) return true;
    return false;
  });
}

export function doesPeerFollowUserAccount(
  social: XhsSocialBucket,
  peer: XhsAccountProfile,
): boolean {
  return social.socialGraph.followers.some((item) => {
    if (item.id === peer.id) return true;
    if (peer.kind === "character_main" && peer.linkedCharacterId && item.type === "character" && item.id === peer.linkedCharacterId) {
      return true;
    }
    if (peer.kind === "npc" && item.type === "npc" && item.name === peer.nickname) return true;
    return false;
  });
}

export function addPeerFollowerToSocialBucket(
  ownerUserId: string,
  peer: XhsAccountProfile,
): XhsSocialBucket {
  const social = loadXhsSocialBucket(ownerUserId);
  if (doesPeerFollowUserAccount(social, peer)) return social;
  const entry = {
    type:
      peer.kind === "character_main"
        ? ("character" as const)
        : peer.kind === "user_main" || peer.kind === "user_alt"
          ? ("user" as const)
          : ("npc" as const),
    id: peer.kind === "character_main" && peer.linkedCharacterId ? peer.linkedCharacterId : peer.id,
    name: peer.nickname,
    avatar: peer.avatar,
    followedAt: new Date().toISOString(),
  };
  return saveXhsSocialBucket(ownerUserId, {
    ...social,
    socialGraph: {
      ...social.socialGraph,
      followers: [entry, ...social.socialGraph.followers],
    },
  });
}

/**
 * 跨 user / 全站统一关注与取关：
 * - 在世界共享池写入/移除有向关注边（activeUserAccount -> targetAccount）；
 * - 若目标账号属于同世界下另一真实 user（ownerUserId !== currentOwnerUserId），
 *   定向给对方私有通知桶写入「关注了你」未读通知并派发 { scope: "user", ownerUserId: target.ownerUserId }。
 */
export function toggleFollowXhsAccountV2(
  ownerUserId: string,
  targetAccount: XhsAccountProfile,
): { following: boolean; social: XhsSocialBucket } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const activeUser = getActiveXhsUserAccount(ownerUserId);
  const activeAccId = activeUser?.id || `u_${ownerUserId}_main`;
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const targetEdgeId =
    targetAccount.kind === "character_main" && targetAccount.linkedCharacterId && !accountsBucket.accounts[targetAccount.id]
      ? `char_ref:${targetAccount.linkedCharacterId}`
      : targetAccount.id;

  const altTargetIds = new Set<string>([targetAccount.id, targetEdgeId]);
  if (targetAccount.kind === "character_main" && targetAccount.linkedCharacterId) {
    altTargetIds.add(`char_ref:${targetAccount.linkedCharacterId}`);
    altTargetIds.add(`char_${targetAccount.linkedCharacterId}_main`);
  }

  const alreadyFollowing = worldSocial.followEdges.some(
    e => e.followerAccountId === activeAccId && altTargetIds.has(e.followeeAccountId),
  );

  const now = new Date().toISOString();
  const nextEdges = alreadyFollowing
    ? worldSocial.followEdges.filter(
        e => !(e.followerAccountId === activeAccId && altTargetIds.has(e.followeeAccountId)),
      )
    : [
        { followerAccountId: activeAccId, followeeAccountId: targetAccount.id, createdAt: now },
        ...worldSocial.followEdges,
      ];

  saveXhsWorldSocialRaw(worldviewId, {
    ...worldSocial,
    followEdges: nextEdges,
    updatedAt: now,
  });

  // 同步更新目标账号在世界池中的 followerCount（跨 user 主页实时可见）
  if (accountsBucket.accounts[targetAccount.id]) {
    const acc = accountsBucket.accounts[targetAccount.id];
    accountsBucket.accounts[targetAccount.id] = {
      ...acc,
      followerCount: Math.max(0, (acc.followerCount || 0) + (alreadyFollowing ? -1 : 1)),
      updatedAt: now,
    };
    saveXhsAccountsBucket(ownerUserId, accountsBucket);
  }

  // 若关注了同世界下的另一个真实 user 账号，定向写入对方私有通知桶并广播
  if (!alreadyFollowing && isOtherUserXhsAccount(targetAccount, ownerUserId) && targetAccount.ownerUserId) {
    const actorName = activeUser?.nickname || "小红薯用户";
    pushNotificationToOwnerPrivateBucket(targetAccount.ownerUserId, {
      id: makeId("xhs_notice_follow"),
      type: "follow",
      actorName,
      text: `${actorName} 关注了你`,
      unread: true,
      createdAt: now,
    });
  }

  return {
    following: !alreadyFollowing,
    social: loadXhsSocialBucket(ownerUserId),
  };
}

/** 跨 user 评论/点赞/收藏定向通知投递（仅当笔记作者是另一真实 user 时写入对方私有桶） */
export function notifyOtherUserAccountOwnerIfNeeded(
  actorOwnerUserId: string,
  targetAccountId: string | undefined,
  notification: Omit<XiaohongshuNotification, "id" | "createdAt">,
): void {
  if (!targetAccountId) return;
  const accountsBucket = loadXhsAccountsBucket(actorOwnerUserId);
  const targetAcc = accountsBucket.accounts[targetAccountId];
  if (!targetAcc || !isOtherUserXhsAccount(targetAcc, actorOwnerUserId) || !targetAcc.ownerUserId) return;
  pushNotificationToOwnerPrivateBucket(targetAcc.ownerUserId, {
    ...notification,
    id: makeId("xhs_notice_xuser"),
    createdAt: new Date().toISOString(),
  });
}

// ── 独立私信系统（含未回限 1 条铁律 & 2 分钟物理撤回） ────────────────────────

export function getOrCreateDmThreadV2(
  ownerUserId: string,
  peerAccountId: string,
  ownerAccountId?: string,
): XhsDmThreadV2 {
  const activeOwnerAccId = ownerAccountId || getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const existing = worldSocial.dmThreads.find(t => dmThreadMatchesPair(t, activeOwnerAccId, peerAccountId));
  if (existing) {
    if (existing.deletedForAccountIds?.includes(activeOwnerAccId)) {
      const restored: XhsDmThreadV2 = {
        ...existing,
        deletedForAccountIds: existing.deletedForAccountIds.filter(id => id !== activeOwnerAccId),
        updatedAt: new Date().toISOString(),
      };
      saveXhsWorldSocialRaw(worldviewId, {
        ...worldSocial,
        dmThreads: [restored, ...worldSocial.dmThreads.filter(t => t.id !== existing.id)],
      });
      return projectDmThreadForAccount(restored, activeOwnerAccId) ?? restored;
    }
    return projectDmThreadForAccount(existing, activeOwnerAccId) ?? existing;
  }

  const now = new Date().toISOString();
  const pair = makeCanonicalDmPair(activeOwnerAccId, peerAccountId);
  const thread: XhsDmThreadV2 = {
    id: makeId("xhs_dm"),
    ownerAccountId: activeOwnerAccId,
    peerAccountId,
    participantAccountIds: pair,
    peerHasReplied: false,
    userSentBeforeReplyCount: 0,
    messages: [],
    unreadCount: 0,
    unreadByAccountId: { [activeOwnerAccId]: 0, [peerAccountId]: 0 },
    allowAiAutoReply: false,
    updatedAt: now,
  };
  saveXhsWorldSocialRaw(worldviewId, {
    ...worldSocial,
    dmThreads: [thread, ...worldSocial.dmThreads],
  });
  return projectDmThreadForAccount(thread, activeOwnerAccId) ?? thread;
}

export function setDmThreadAllowAiAutoReplyV2(
  ownerUserId: string,
  threadId: string,
  allow: boolean,
): XhsDmThreadV2 | null {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const activeAccId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  let updatedRaw: XhsDmThreadV2 | null = null;
  const nextThreads = worldSocial.dmThreads.map((t) => {
    if (t.id !== threadId) return t;
    updatedRaw = { ...t, allowAiAutoReply: allow };
    return updatedRaw;
  });
  if (!updatedRaw) return null;
  saveXhsWorldSocialRaw(worldviewId, { ...worldSocial, dmThreads: nextThreads });
  return projectDmThreadForAccount(updatedRaw, activeAccId) ?? updatedRaw;
}

export function evaluateDmSendPermission(
  ownerUserId: string,
  thread: XhsDmThreadV2,
  peerAccount: XhsAccountProfile | null,
): {
  canSend: boolean;
  reason?: "blocked" | "limit_one_before_reply";
  hintText?: string;
} {
  if (isXhsAccountBlocked(ownerUserId, thread.peerAccountId)) {
    return {
      canSend: false,
      reason: "blocked",
      hintText: "你已拉黑该用户，解除拉黑后才能继续私信。",
    };
  }
  const activeOwnerAccId = getActiveXhsUserAccount(ownerUserId)?.id || thread.ownerAccountId;
  // 双向黑名单硬拦截：若对方（另一真实用户或角色）在自己的私有桶中拉黑了当前账号，禁止继续发私信
  if (peerAccount) {
    if (isOtherUserXhsAccount(peerAccount, ownerUserId) && peerAccount.ownerUserId) {
      const peerPriv = loadXhsUserPrivateBucket(peerAccount.ownerUserId);
      const peerBlocked = new Set(peerPriv.blockedAccountIds ?? []);
      if (peerBlocked.has(activeOwnerAccId) || peerBlocked.has(`u_${ownerUserId}_main`)) {
        return {
          canSend: false,
          reason: "blocked",
          hintText: "对方已将你拉黑，无法发送私信。",
        };
      }
    }
    if (peerAccount.linkedCharacterId) {
      const charPriv = loadXhsCharacterPrivateBucket(peerAccount.linkedCharacterId);
      const charBlocked = new Set(charPriv.blockedAccountIds ?? []);
      if (charBlocked.has(activeOwnerAccId) || charBlocked.has(`u_${ownerUserId}_main`)) {
        return {
          canSend: false,
          reason: "blocked",
          hintText: "对方已将你拉黑，无法发送私信。",
        };
      }
    }
  }
  const social = loadXhsSocialBucket(ownerUserId);
  const peerFollowsMe = peerAccount ? doesPeerFollowUserAccount(social, peerAccount) : false;
  const isMutual = peerAccount ? (peerFollowsMe && doesUserFollowPeerAccount(social, peerAccount)) : false;
  if (isMutual || peerFollowsMe || thread.peerHasReplied) {
    return { canSend: true };
  }
  if (thread.userSentBeforeReplyCount >= 1) {
    return {
      canSend: false,
      reason: "limit_one_before_reply",
      hintText: "对方回复或回关你之前，最多只能发送 1 条消息",
    };
  }
  return { canSend: true };
}

export function appendDmMessageV2(
  ownerUserId: string,
  threadId: string,
  input: {
    senderAccountId: string;
    isFromUser: boolean;
    text: string;
    stickerName?: string;
    stickerUrl?: string;
    markUnread?: boolean;
  },
): { thread: XhsDmThreadV2 | null; message: XhsDmMessageV2 | null } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ownerUserId, worldviewId);
  const idx = worldSocial.dmThreads.findIndex(t => t.id === threadId);
  if (idx < 0) return { thread: null, message: null };
  const target = worldSocial.dmThreads[idx];
  const participants = target.participantAccountIds ?? makeCanonicalDmPair(target.ownerAccountId, target.peerAccountId);
  const recipientAccountId = participants[0] === input.senderAccountId ? participants[1] : participants[0];
  const recipientAccount = accountsBucket.accounts[recipientAccountId];
  const senderAccount = accountsBucket.accounts[input.senderAccountId];
  const activeOwnerAccId = getActiveXhsUserAccount(ownerUserId)?.id || target.ownerAccountId;

  const now = new Date().toISOString();
  const msg: XhsDmMessageV2 = {
    id: makeId("xhs_dm_msg"),
    senderAccountId: input.senderAccountId,
    text: cleanMultiline(input.text, 800),
    ...(input.stickerName ? { stickerName: cleanText(input.stickerName, 40) } : {}),
    ...(input.stickerUrl ? { stickerUrl: cleanText(input.stickerUrl, 1200) } : {}),
    createdAt: now,
    read: input.isFromUser ? true : input.markUnread !== true,
  };

  const prevUnreadMap: Record<string, number> = {
    ...(target.unreadByAccountId ?? {}),
  };
  // 跨 user 发私信时，始终给接收方账号累积未读红点；AI 回复给当前用户时，按 markUnread 决定
  const isRecipientAnotherUser = Boolean(recipientAccount && isOtherUserXhsAccount(recipientAccount, ownerUserId));
  if (isRecipientAnotherUser) {
    prevUnreadMap[recipientAccountId] = (prevUnreadMap[recipientAccountId] ?? 0) + 1;
  } else if (!input.isFromUser && input.markUnread) {
    prevUnreadMap[recipientAccountId] = (prevUnreadMap[recipientAccountId] ?? 0) + 1;
  }

  // 双方任意一方发来新消息时，自动解除该会话的整会话隐藏墓碑，使新消息在对方/己方列表重新可见（保留各自的 clearedBeforeByAccountId 不回流旧历史）
  const nextDeletedFor = (target.deletedForAccountIds ?? []).filter(
    id => id !== input.senderAccountId && id !== recipientAccountId,
  );

  const nextRawThread: XhsDmThreadV2 = {
    ...target,
    participantAccountIds: participants,
    peerHasReplied: target.peerHasReplied || !input.isFromUser,
    userSentBeforeReplyCount: input.isFromUser
      ? (target.peerHasReplied ? target.userSentBeforeReplyCount : target.userSentBeforeReplyCount + 1)
      : target.userSentBeforeReplyCount,
    messages: [...target.messages, msg],
    unreadCount: prevUnreadMap[target.ownerAccountId] ?? target.unreadCount,
    unreadByAccountId: prevUnreadMap,
    ...(nextDeletedFor.length > 0 ? { deletedForAccountIds: nextDeletedFor } : { deletedForAccountIds: undefined }),
    updatedAt: now,
  };

  const nextThreads = [nextRawThread, ...worldSocial.dmThreads.filter(t => t.id !== threadId)];
  saveXhsWorldSocialRaw(worldviewId, { ...worldSocial, dmThreads: nextThreads });

  // 跨 user 私信：显式向接收方 ownerUserId 派发定向 user 级刷新事件，确保切回该 user 立即看到未读红点
  if (isRecipientAnotherUser && recipientAccount?.ownerUserId) {
    emitXhsV2Updated(recipientAccount.ownerUserId, "social", {
      scope: "user",
      worldviewId,
    });
    // 同时保留 senderAccount 引用防未使用
    void senderAccount;
  }

  return {
    thread: projectDmThreadForAccount(nextRawThread, activeOwnerAccId) ?? nextRawThread,
    message: msg,
  };
}

export function markDmThreadReadV2(ownerUserId: string, threadId: string): void {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const activeAccId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  let changed = false;
  const nextThreads = worldSocial.dmThreads.map((t) => {
    if (t.id !== threadId) return t;
    const currUnread = t.unreadByAccountId?.[activeAccId] ?? (t.ownerAccountId === activeAccId ? t.unreadCount : 0);
    if (currUnread === 0 && t.messages.every(m => m.read || m.senderAccountId === activeAccId)) return t;
    changed = true;
    return {
      ...t,
      unreadCount: t.ownerAccountId === activeAccId ? 0 : t.unreadCount,
      unreadByAccountId: {
        ...(t.unreadByAccountId ?? {}),
        [activeAccId]: 0,
      },
      messages: t.messages.map(m => (m.senderAccountId !== activeAccId && !m.read ? { ...m, read: true } : m)),
    };
  });
  if (changed) saveXhsWorldSocialRaw(worldviewId, { ...worldSocial, dmThreads: nextThreads });
}

export function recallDmMessageV2(
  ownerUserId: string,
  threadId: string,
  messageId: string,
  by: "user" | "peer",
  options?: { bypassWindowCheck?: boolean },
): { ok: boolean; error?: string; thread?: XhsDmThreadV2 } {
  const social = loadXhsSocialBucket(ownerUserId);
  const target = social.dmThreads.find(t => t.id === threadId);
  if (!target) return { ok: false, error: "私信会话不存在。" };
  const msg = target.messages.find(m => m.id === messageId);
  if (!msg) return { ok: false, error: "消息不存在。" };
  if (msg.recalled) return { ok: false, error: "该消息已撤回。" };
  if (!options?.bypassWindowCheck && !canRecallMessageWithinWindow(msg.createdAt)) {
    return { ok: false, error: "发送已超过 2 分钟，无法撤回。" };
  }

  const now = new Date().toISOString();
  const nextMessages = target.messages.map(m =>
    m.id === messageId
      ? { ...m, recalled: true, recalledAt: now, recalledBy: by, text: "", stickerName: undefined, stickerUrl: undefined }
      : m,
  );
  // 若用户在对方未回复前撤回了刚发的第 1 条消息，恢复发送配额避免状态机卡死
  const nextUserSentCount =
    by === "user" && !target.peerHasReplied
      ? Math.max(0, target.userSentBeforeReplyCount - 1)
      : target.userSentBeforeReplyCount;

  const nextThread: XhsDmThreadV2 = {
    ...target,
    userSentBeforeReplyCount: nextUserSentCount,
    messages: nextMessages,
    updatedAt: now,
  };
  saveXhsSocialBucket(ownerUserId, {
    ...social,
    dmThreads: social.dmThreads.map(t => (t.id === threadId ? nextThread : t)),
  });
  return { ok: true, thread: nextThread };
}

/**
 * 批次 4A：单条私信消息删除（采用单侧视角墓碑 deletedForAccountIds，跨 user 不影响对方侧历史记录）
 */
export function deleteDmMessageV2(
  ownerUserId: string,
  threadId: string,
  messageId: string,
): { ok: boolean; error?: string; thread?: XhsDmThreadV2 } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const activeAccId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const target = worldSocial.dmThreads.find(t => t.id === threadId);
  if (!target) return { ok: false, error: "私信会话不存在。" };
  const msgExists = target.messages.some(m => m.id === messageId);
  if (!msgExists) return { ok: false, error: "消息不存在。" };

  const nextMessages = target.messages.map((m) => {
    if (m.id !== messageId) return m;
    const nextDeleted = Array.from(new Set([...(m.deletedForAccountIds ?? []), activeAccId]));
    return { ...m, deletedForAccountIds: nextDeleted };
  });

  const nextRawThread: XhsDmThreadV2 = {
    ...target,
    messages: nextMessages,
  };
  saveXhsWorldSocialRaw(worldviewId, {
    ...worldSocial,
    dmThreads: worldSocial.dmThreads.map(t => (t.id === threadId ? nextRawThread : t)),
  });
  return {
    ok: true,
    thread: projectDmThreadForAccount(nextRawThread, activeAccId) ?? undefined,
  };
}

/**
 * 批次 4A：删除整条私信会话（采用单侧视角墓碑 deletedForAccountIds + clearedBeforeByAccountId，跨 user 不影响对方历史）
 */
export function deleteDmThreadV2(
  ownerUserId: string,
  threadId: string,
): { ok: boolean; error?: string } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const activeAccId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const target = worldSocial.dmThreads.find(t => t.id === threadId);
  if (!target) return { ok: false, error: "私信会话不存在。" };

  const now = new Date().toISOString();
  const nextDeletedFor = Array.from(new Set([...(target.deletedForAccountIds ?? []), activeAccId]));
  const nextClearedBefore = {
    ...(target.clearedBeforeByAccountId ?? {}),
    [activeAccId]: now,
  };
  const nextUnreadMap = {
    ...(target.unreadByAccountId ?? {}),
    [activeAccId]: 0,
  };
  const nextRawThread: XhsDmThreadV2 = {
    ...target,
    deletedForAccountIds: nextDeletedFor,
    clearedBeforeByAccountId: nextClearedBefore,
    unreadCount: target.ownerAccountId === activeAccId ? 0 : target.unreadCount,
    unreadByAccountId: nextUnreadMap,
  };

  saveXhsWorldSocialRaw(worldviewId, {
    ...worldSocial,
    dmThreads: worldSocial.dmThreads.map(t => (t.id === threadId ? nextRawThread : t)),
  });
  return { ok: true };
}

// ── 粉丝群（创建 / 入群 / 发言 / 2 分钟撤回 / 退群 / 解散） ────────────────────

export function createFanGroupV2(
  ownerUserId: string,
  input: {
    ownerAccountId: string;
    name: string;
    announcement?: string;
    avatar?: string;
    joinRule?: XhsFanGroupV2["joinRule"];
    minWealthLevel?: number;
    initialMemberIds?: string[];
    joined?: boolean;
  },
): XhsFanGroupV2 {
  const social = loadXhsSocialBucket(ownerUserId);
  const activeUserAccId = getActiveXhsUserAccount(ownerUserId)?.id;
  const now = new Date().toISOString();
  const members = Array.from(
    new Set([
      input.ownerAccountId,
      ...(input.joined !== false && activeUserAccId ? [activeUserAccId] : []),
      ...(input.initialMemberIds ?? []),
    ].filter(Boolean)),
  );
  const group: XhsFanGroupV2 = {
    id: makeId("xhs_fg"),
    ownerAccountId: input.ownerAccountId,
    name: cleanText(input.name, 36) || "小红薯粉丝群",
    announcement: cleanMultiline(input.announcement, 240) || "欢迎进群一起唠嗑、蹲更新，文明冲浪～",
    avatar: cleanText(input.avatar, 500) || pickXhsDefaultAvatar(`fg:${input.name}`),
    joinRule: input.joinRule || "open",
    minWealthLevel: input.joinRule === "wealth_level_min" ? Math.max(1, Math.min(60, input.minWealthLevel ?? 5)) : undefined,
    memberAccountIds: members,
    messages: [],
    joined: input.joined !== false,
    updatedAt: now,
  };
  saveXhsSocialBucket(ownerUserId, {
    ...social,
    fanGroups: [group, ...social.fanGroups],
  });
  return group;
}

export function joinFanGroupV2(
  ownerUserId: string,
  groupId: string,
): { ok: boolean; error?: string; group?: XhsFanGroupV2 } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const social = loadXhsSocialBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const economy = loadXhsEconomyBucket(ownerUserId);
  const activeUser = getActiveXhsUserAccount(ownerUserId);
  const activeAccId = activeUser?.id || `u_${ownerUserId}_main`;
  const group = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!group || group.dissolved) return { ok: false, error: "该粉丝群不存在或已被群主解散。" };
  const alreadyJoined = group.memberAccountIds.includes(activeAccId) || group.ownerAccountId === activeAccId;
  if (alreadyJoined) {
    // 若先前在 leftFanGroupIds 里，确保清除
    const priv = loadXhsUserPrivateBucket(ownerUserId);
    if (priv.leftFanGroupIds?.includes(groupId)) {
      saveXhsUserPrivateBucket(ownerUserId, {
        ...priv,
        leftFanGroupIds: priv.leftFanGroupIds.filter(id => id !== groupId),
      });
    }
    return { ok: true, group: { ...group, joined: true } };
  }

  const ownerAcc = accounts.accounts[group.ownerAccountId];
  if (ownerAcc && isXhsAccountBlocked(ownerUserId, ownerAcc.id)) {
    return { ok: false, error: "已拉黑群主，无法加入该粉丝群。" };
  }
  if (group.joinRule === "follow_required" && ownerAcc && !isOwnXhsAccountForUser(ownerAcc, ownerUserId)) {
    if (!doesUserFollowPeerAccount(social, ownerAcc)) {
      return { ok: false, error: `需先关注群主「${ownerAcc.nickname}」才能入群。` };
    }
  }
  if (group.joinRule === "wealth_level_min" && (group.minWealthLevel ?? 1) > economy.wealthLevel) {
    return { ok: false, error: `入群门槛为财富等级 Lv.${group.minWealthLevel}，当前 Lv.${economy.wealthLevel}。` };
  }

  const nextGroup: XhsFanGroupV2 = {
    ...group,
    joined: true,
    memberAccountIds: Array.from(new Set([...group.memberAccountIds, activeAccId])),
    updatedAt: new Date().toISOString(),
  };
  saveXhsWorldSocialRaw(worldviewId, {
    ...worldSocial,
    fanGroups: worldSocial.fanGroups.map(g => (g.id === groupId ? nextGroup : g)),
  });
  const priv = loadXhsUserPrivateBucket(ownerUserId);
  if (priv.leftFanGroupIds?.includes(groupId)) {
    saveXhsUserPrivateBucket(ownerUserId, {
      ...priv,
      leftFanGroupIds: priv.leftFanGroupIds.filter(id => id !== groupId),
    });
  }
  return { ok: true, group: nextGroup };
}

/** 批次 4A：退出群聊（从当前用户群列表移除，停止接收该群新消息推送） */
export function leaveFanGroupV2(ownerUserId: string, groupId: string): { ok: boolean; error?: string } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const activeUser = getActiveXhsUserAccount(ownerUserId);
  const activeAccId = activeUser?.id || `u_${ownerUserId}_main`;
  const target = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!target || target.dissolved) return { ok: false, error: "粉丝群不存在。" };
  if (target.ownerAccountId === activeAccId) {
    return { ok: false, error: "你是群主，请选择「解散群聊」。" };
  }
  const nextGroups = worldSocial.fanGroups.map((g) => {
    if (g.id !== groupId) return g;
    return {
      ...g,
      joined: false,
      memberAccountIds: g.memberAccountIds.filter(id => id !== activeAccId),
      updatedAt: new Date().toISOString(),
    };
  });
  saveXhsWorldSocialRaw(worldviewId, { ...worldSocial, fanGroups: nextGroups });
  const priv = loadXhsUserPrivateBucket(ownerUserId);
  saveXhsUserPrivateBucket(ownerUserId, {
    ...priv,
    leftFanGroupIds: Array.from(new Set([...(priv.leftFanGroupIds ?? []), groupId])),
  });
  return { ok: true };
}

/** 批次 4A：解散群聊（仅群主/当前用户自建群可操作；解散后全站移除并停止新消息推送） */
export function dissolveFanGroupV2(ownerUserId: string, groupId: string): { ok: boolean; error?: string } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const activeUser = getActiveXhsUserAccount(ownerUserId);
  const activeAccId = activeUser?.id || `u_${ownerUserId}_main`;
  const target = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!target || target.dissolved) return { ok: false, error: "粉丝群不存在或已解散。" };
  const ownerAcc = accounts.accounts[target.ownerAccountId];
  const isOwner =
    target.ownerAccountId === activeAccId
    || (ownerAcc ? isOwnXhsAccountForUser(ownerAcc, ownerUserId) : false);
  if (!isOwner) {
    return { ok: false, error: "仅群主可解散该群聊。" };
  }
  const now = new Date().toISOString();
  const nextGroups = worldSocial.fanGroups.map((g) =>
    g.id === groupId
      ? {
          ...g,
          joined: false,
          dissolved: true,
          dissolvedAt: now,
          memberAccountIds: [],
          updatedAt: now,
        }
      : g,
  );
  saveXhsWorldSocialRaw(worldviewId, { ...worldSocial, fanGroups: nextGroups });
  return { ok: true };
}

/** 判断某用户当前是否仍处于指定粉丝群内且群未解散 */
export function isFanGroupActiveForUserV2(ownerUserId: string, groupId: string): boolean {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const activeAccId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const group = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!group || group.dissolved) return false;
  return group.ownerAccountId === activeAccId || group.memberAccountIds.includes(activeAccId);
}

/** 查询某账号名下未解散的粉丝群（用于主页重新入群，忽略左退标记但过滤已解散群） */
export function findActiveOwnedFanGroupV2(ownerUserId: string, ownerAccountId: string): XhsFanGroupV2 | null {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const activeAccId = getActiveXhsUserAccount(ownerUserId)?.id || `u_${ownerUserId}_main`;
  const found = worldSocial.fanGroups.find(g => g.ownerAccountId === ownerAccountId && !g.dissolved);
  if (!found) return null;
  return {
    ...found,
    joined: found.memberAccountIds.includes(activeAccId) || found.ownerAccountId === activeAccId,
  };
}

export function appendFanGroupMessagesV2(
  ownerUserId: string,
  groupId: string,
  items: Array<{
    senderAccountId: string;
    senderName: string;
    text: string;
    stickerName?: string;
    stickerUrl?: string;
    activityKind?: "chain" | "poll";
    activityId?: string;
    groupChain?: import("./group-activity").GroupChainRecord;
    groupPoll?: import("./group-activity").GroupPollRecord;
    recalled?: boolean;
    recalledBy?: "user" | "other";
  }>,
): { group: XhsFanGroupV2 | null; added: XhsFanGroupMessageV2[] } {
  const social = loadXhsSocialBucket(ownerUserId);
  const group = social.fanGroups.find(g => g.id === groupId);
  if (!group || group.dissolved || !group.joined || items.length === 0) {
    return { group: group ?? null, added: [] };
  }
  const baseTs = Date.now();
  const added: XhsFanGroupMessageV2[] = items.map((item, idx) => {
    const createdAt = new Date(baseTs + idx * 120).toISOString();
    return {
      id: makeId("xhs_fg_msg"),
      senderAccountId: item.senderAccountId,
      senderName: cleanText(item.senderName, 50) || "群友",
      text: cleanMultiline(item.text, 600),
      ...(item.stickerName ? { stickerName: cleanText(item.stickerName, 40) } : {}),
      ...(item.stickerUrl ? { stickerUrl: cleanText(item.stickerUrl, 1200) } : {}),
      ...(item.activityKind ? { activityKind: item.activityKind } : {}),
      ...(item.activityId ? { activityId: cleanText(item.activityId, 80) } : {}),
      ...(item.groupChain ? { groupChain: item.groupChain } : {}),
      ...(item.groupPoll ? { groupPoll: item.groupPoll } : {}),
      ...(item.recalled ? { recalled: true, recalledAt: createdAt, recalledBy: item.recalledBy || "other" } : {}),
      createdAt,
    };
  });

  const newMembers = Array.from(
    new Set([...group.memberAccountIds, ...added.map(m => m.senderAccountId).filter(Boolean)]),
  );
  const nextGroup: XhsFanGroupV2 = {
    ...group,
    memberAccountIds: newMembers,
    messages: [...group.messages, ...added].slice(-180),
    updatedAt: new Date().toISOString(),
  };
  saveXhsSocialBucket(ownerUserId, {
    ...social,
    fanGroups: [nextGroup, ...social.fanGroups.filter(g => g.id !== groupId)],
  });
  return { group: nextGroup, added };
}

/** 同步更新粉丝群消息流中对应群接龙/群投票卡片快照 */
export function syncFanGroupActivitySnapshotV2(
  ownerUserId: string,
  groupId: string,
  activityKind: "chain" | "poll",
  record: import("./group-activity").GroupChainRecord | import("./group-activity").GroupPollRecord,
): XhsFanGroupV2 | null {
  const social = loadXhsSocialBucket(ownerUserId);
  const group = social.fanGroups.find(g => g.id === groupId);
  if (!group) return null;
  let matched = false;
  const nextMessages = group.messages.map((msg) => {
    if (msg.activityKind !== activityKind) return msg;
    const msgActId = msg.activityId || (activityKind === "chain" ? msg.groupChain?.id : msg.groupPoll?.id);
    if (msgActId !== record.id) return msg;
    matched = true;
    return {
      ...msg,
      activityId: record.id,
      ...(activityKind === "chain"
        ? { groupChain: record as import("./group-activity").GroupChainRecord }
        : { groupPoll: record as import("./group-activity").GroupPollRecord }),
    };
  });
  if (!matched) return group;
  const nextGroup: XhsFanGroupV2 = {
    ...group,
    messages: nextMessages,
    updatedAt: new Date().toISOString(),
  };
  saveXhsSocialBucket(ownerUserId, {
    ...social,
    fanGroups: social.fanGroups.map(g => (g.id === groupId ? nextGroup : g)),
  });
  return nextGroup;
}

export function recallFanGroupMessageV2(
  ownerUserId: string,
  groupId: string,
  messageId: string,
  by: "user" | "other",
  options?: { bypassWindowCheck?: boolean },
): { ok: boolean; error?: string; group?: XhsFanGroupV2 } {
  const social = loadXhsSocialBucket(ownerUserId);
  const group = social.fanGroups.find(g => g.id === groupId);
  if (!group) return { ok: false, error: "粉丝群不存在。" };
  const msg = group.messages.find(m => m.id === messageId);
  if (!msg) return { ok: false, error: "消息不存在。" };
  if (msg.recalled) return { ok: false, error: "该消息已撤回。" };
  if (!options?.bypassWindowCheck && !canRecallMessageWithinWindow(msg.createdAt)) {
    return { ok: false, error: "发送已超过 2 分钟，无法撤回。" };
  }

  const now = new Date().toISOString();
  const nextGroup: XhsFanGroupV2 = {
    ...group,
    messages: group.messages.map(m =>
      m.id === messageId
        ? { ...m, recalled: true, recalledAt: now, recalledBy: by, text: "", stickerName: undefined, stickerUrl: undefined }
        : m,
    ),
    updatedAt: now,
  };
  saveXhsSocialBucket(ownerUserId, {
    ...social,
    fanGroups: social.fanGroups.map(g => (g.id === groupId ? nextGroup : g)),
  });
  return { ok: true, group: nextGroup };
}

// ── Phase 4：实时直播间 CRUD、实时贡献榜合并与热搜名场面沉淀 ────────────────────

/** 将 NPC 主播人设持久化写回 XhsAccountProfile（不覆盖真实角色账号，严格按 ownerUserId 隔离） */
export function upsertNpcAccountLivePersona(
  ownerUserId: string,
  accountId: string,
  livePersona: XhsNpcLivePersona,
  meta?: {
    nickname?: string;
    avatar?: string;
    bio?: string;
    tags?: string[];
  },
): XhsAccountProfile | null {
  const cleanAccId = cleanText(accountId, 120);
  if (!cleanAccId) return null;
  const normalizedPersona: XhsNpcLivePersona = {
    personality: cleanText(livePersona.personality, 240) || "真实随和、爱接梗的站内主播",
    appearancePrompt: cleanText(livePersona.appearancePrompt, 360) || "natural candid portrait, soft indoor warm lighting, casual stylish daily outfit",
    voiceStyle: cleanText(livePersona.voiceStyle, 140) || "自然松弛的日常聊天声线",
    catchphrase: cleanText(livePersona.catchphrase, 60) || "宝子们今天过得怎么样",
    liveTags: Array.isArray(livePersona.liveTags)
      ? Array.from(new Set(livePersona.liveTags.map(t => cleanText(t, 18)).filter(Boolean))).slice(0, 6)
      : [],
    generatedAt: livePersona.generatedAt || new Date().toISOString(),
  };

  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const existing = accountsBucket.accounts[cleanAccId];
  const now = new Date().toISOString();

  // 绝不把真实角色账号或用户账号改写成 NPC 直播人设
  if (existing && existing.kind !== "npc") {
    return existing;
  }

  let saved: XhsAccountProfile;
  if (existing) {
    saved = {
      ...existing,
      livePersona: normalizedPersona,
      tags: existing.tags.length > 0 ? existing.tags : normalizedPersona.liveTags.slice(0, 4),
      updatedAt: now,
    };
  } else {
    const nickname = cleanText(meta?.nickname, 40) || "小红薯主播";
    // 防同名克隆保护：若命中现有真实角色真名/公开账号，绝不新建 NPC 克隆号
    const matchedChar = findMatchingCharacterForXhsActor(
      ownerUserId,
      { accountId: cleanAccId, authorType: "npc", authorName: nickname },
      accountsBucket,
    );
    if (matchedChar) {
      return matchedChar.publicAccount;
    }
    const xhsId = generateUniqueXhsId(accountsBucket, undefined, `npc_live:${cleanAccId}:${nickname}`, cleanAccId);
    saved = {
      id: cleanAccId,
      xhsId,
      kind: "npc",
      ownerUserId,
      nickname,
      avatar: sanitizeAvatarSrc(meta?.avatar) || pickXhsDefaultAvatar(`npc:${nickname}`),
      bio: cleanMultiline(meta?.bio, 160) || `${normalizedPersona.personality.slice(0, 60)}`,
      gender: "♀",
      ipLocation: "上海",
      tags: (meta?.tags && meta.tags.length > 0 ? meta.tags : normalizedPersona.liveTags).slice(0, 4),
      followerCount: 1200 + Math.floor(Math.random() * 4800),
      followingCount: 40 + Math.floor(Math.random() * 120),
      likedAndSavedCount: 3800 + Math.floor(Math.random() * 15000),
      wealthLevel: 12 + Math.floor(Math.random() * 20),
      livePersona: normalizedPersona,
      generationState: "pending",
      createdAt: now,
      updatedAt: now,
    };
  }

  accountsBucket.accounts[cleanAccId] = saved;
  saveXhsAccountsBucket(ownerUserId, accountsBucket);
  return saved;
}

export function createUserHostLiveRoomV2(
  ownerUserId: string,
  params: {
    title: string;
    category: string;
    themePrompt: string;
    allowMic: boolean;
    broadcastType?: XhsLiveBroadcastType;
    stageImageAssetId?: string;
    stageCaption?: string;
  },
): XhsLiveRoomV2 {
  const userAcc = getActiveXhsUserAccount(ownerUserId);
  const now = new Date().toISOString();
  const hostNickname = userAcc?.nickname || "我";
  const hostAvatar = userAcc?.avatar || pickXhsDefaultAvatar(`user:${ownerUserId}`);
  const hostAccountId = userAcc?.id || `u_${ownerUserId}`;
  const title = cleanText(params.title, 44) || `${hostNickname}的实时直播间`;
  const category = cleanText(params.category, 14) || "闲聊";
  const themePrompt = cleanText(params.themePrompt, 160) || "轻松唠嗑互动";
  const broadcastType: XhsLiveBroadcastType = params.broadcastType === "audio" ? "audio" : "video";
  const stageImageAssetId = params.stageImageAssetId ? cleanText(params.stageImageAssetId, 160) : undefined;
  const stageCaption = params.stageCaption
    ? cleanText(params.stageCaption, 120)
    : broadcastType === "audio"
      ? "声控电台已开麦，调好收音等大家进房"
      : "镜头已就位，暖光打在桌前准备开聊";

  const room: XhsLiveRoomV2 = {
    id: makeId("xhs_live"),
    mode: "user_host",
    broadcastType,
    hostAccountId,
    hostNickname,
    hostAvatar,
    title,
    category,
    themePrompt,
    allowMic: params.allowMic,
    status: "live",
    viewerCount: 16 + Math.floor(Math.random() * 24),
    peakViewerCount: 40,
    likeCount: 0,
    earnedBeans: 0,
    newFollowersCount: 0,
    ...(stageImageAssetId ? { stageImageAssetId } : {}),
    stageCaption,
    stageSceneChangedCount: 0,
    danmaku: [
      {
        id: makeId("dmk"),
        kind: "system",
        senderName: "直播助手",
        text: broadcastType === "audio"
          ? `语音电台已开播！本场分区「${category}」，开麦跟大家打个招呼吧～`
          : `视频直播已开启！本场分区「${category}」，快对着镜头说句开场白热场吧～`,
        createdAt: now,
      },
    ],
    contributors: [],
    micSlots: [],
    startedAt: now,
  };

  const liveBucket = loadXhsLiveBucket(ownerUserId);
  saveXhsLiveBucket(ownerUserId, {
    ...liveBucket,
    activeRoomId: room.id,
    rooms: [room, ...liveBucket.rooms.filter(r => r.id !== room.id)].slice(0, 24),
  });
  return room;
}

export function getLiveRoomByIdV2(
  ownerUserId: string,
  roomId: string,
): XhsLiveRoomV2 | null {
  const liveBucket = loadXhsLiveBucket(ownerUserId);
  return liveBucket.rooms.find(r => r.id === roomId) ?? null;
}

export function upsertLiveRoomV2(
  ownerUserId: string,
  room: XhsLiveRoomV2,
  options?: { setActive?: boolean; clearActive?: boolean },
): XhsLiveRoomV2 {
  const liveBucket = loadXhsLiveBucket(ownerUserId);
  const trimmedRoom: XhsLiveRoomV2 = {
    ...room,
    danmaku: room.danmaku.slice(-140),
    contributors: [...room.contributors]
      .sort((a, b) => b.totalCoins - a.totalCoins)
      .slice(0, 20),
  };
  const nextActiveId: string | null = options?.clearActive
    ? null
    : options?.setActive
      ? trimmedRoom.id
      : liveBucket.activeRoomId;
  saveXhsLiveBucket(ownerUserId, {
    ...liveBucket,
    activeRoomId: nextActiveId,
    rooms: [trimmedRoom, ...liveBucket.rooms.filter(r => r.id !== trimmedRoom.id)].slice(0, 24),
  });
  return trimmedRoom;
}

export function mergeLiveContributorsV2(
  existing: XhsLiveContributor[],
  additions: Array<{
    accountId: string;
    nickname: string;
    avatar: string;
    wealthLevel: number;
    coins: number;
  }>,
): XhsLiveContributor[] {
  const map = new Map<string, XhsLiveContributor>();
  for (const item of existing) {
    map.set(item.accountId, { ...item });
  }
  for (const add of additions) {
    if (!add.accountId || add.coins <= 0) continue;
    const prev = map.get(add.accountId);
    if (prev) {
      map.set(add.accountId, {
        ...prev,
        nickname: add.nickname || prev.nickname,
        avatar: add.avatar || prev.avatar,
        wealthLevel: Math.max(prev.wealthLevel, add.wealthLevel || 1),
        totalCoins: prev.totalCoins + add.coins,
      });
    } else {
      map.set(add.accountId, {
        accountId: add.accountId,
        nickname: add.nickname || "神秘大佬",
        avatar: add.avatar || pickXhsDefaultAvatar(add.accountId),
        wealthLevel: Math.max(1, add.wealthLevel || 1),
        totalCoins: add.coins,
      });
    }
  }
  return Array.from(map.values())
    .sort((a, b) => b.totalCoins - a.totalCoins)
    .slice(0, 20);
}

export function appendLiveHighlightAsHotTrendV2(
  ownerUserId: string,
  params: {
    keyword: string;
    summary: string;
    heatValue?: number;
    relatedAccountIds?: string[];
  },
): XhsHotTrend | null {
  const keyword = cleanText(params.keyword, 32);
  if (!keyword) return null;
  const content = loadXhsContentBucket(ownerUserId);
  const now = new Date().toISOString();
  const newTrend: XhsHotTrend = {
    id: makeId("xhs_trend_live"),
    rank: 1,
    keyword,
    badge: "沸",
    heatValue: Math.max(120000, Math.round(params.heatValue || 268000)),
    category: "live_clip",
    summary: cleanText(params.summary, 140) || `直播间名场面引发全站热议：${keyword}`,
    relatedAccountIds: params.relatedAccountIds?.filter(Boolean),
    relatedNoteIds: [],
    updatedAt: now,
  };
  const deduped = [
    newTrend,
    ...content.hotTrends.filter(t => t.keyword !== keyword),
  ]
    .slice(0, 12)
    .map((item, idx) => ({ ...item, rank: idx + 1 }));

  saveXhsContentBucket(ownerUserId, {
    ...content,
    hotTrends: deduped,
  });
  return newTrend;
}

// ── 统一头像解析与粉丝群真实化门槛 ─────────────────────────────────────────────

export const XHS_USER_FAN_GROUP_MIN_FOLLOWERS = 500;
export const XHS_CREATOR_FAN_GROUP_MIN_FOLLOWERS = 1000;

/** 校验并清洗头像地址：过滤被旧逻辑 500 字截断的坏 data URL，绝不返回导致空白圆的残缺字符串 */
export function sanitizeAvatarSrc(raw: unknown): string {
  const value = String(raw ?? "").replace(/\u0000/g, "").trim();
  if (!value) return "";
  if (value.startsWith("data:image/")) {
    // 历史 cleanText(..., 500) 截断的残缺 data URL 长度正好在 500 左右且缺少完整 base64 尾，丢弃回退
    if (value.length <= 512 && !value.includes("svg+xml")) return "";
    return value;
  }
  if (
    value.startsWith("/")
    || value.startsWith("http://")
    || value.startsWith("https://")
    || value.startsWith("blob:")
  ) {
    return value;
  }
  return "";
}

/**
 * 全站统一小红书账号头像解析：
 * - 已公开或已掉马的角色账号：实时优先跟随最新角色卡头像（characters），再回退 account.avatar；
 * - 未掉马隐藏马甲账号：严格只用独立伪装头像（绝不读取 character.avatar，零剧透）；
 * - 用户大小号：优先已上传 IndexedDB 资产（imageMap[avatarAssetId]）→ 合法 account.avatar → 主号聊天头像 → 默认图；
 * - 永不返回空字符串或坏 data URL，彻底消灭空白圆与假图回退。
 */
export function resolveXhsAccountAvatar(
  account: XhsAccountProfile | null | undefined,
  characters: Array<{ id: string; name?: string; avatar?: string }>,
  options?: {
    imageMap?: Record<string, string>;
    chatUserAvatarUrl?: string;
    fallbackSeed?: string;
  },
): string {
  const imageMap = options?.imageMap;
  if (!account) {
    return pickXhsDefaultAvatar(options?.fallbackSeed || "xhs_fallback");
  }

  // 1. 用户大小号
  if (account.kind === "user_main" || account.kind === "user_alt") {
    if (account.avatarAssetId && imageMap?.[account.avatarAssetId]) {
      return imageMap[account.avatarAssetId];
    }
    const cleanAccAvatar = sanitizeAvatarSrc(account.avatar);
    const isDefaultStatic = (XHS_V2_DEFAULT_AVATARS as readonly string[]).includes(cleanAccAvatar);
    if (cleanAccAvatar && !isDefaultStatic) {
      return cleanAccAvatar;
    }
    if (account.kind === "user_main") {
      const chatAv = sanitizeAvatarSrc(options?.chatUserAvatarUrl);
      if (chatAv) return chatAv;
    }
    return cleanAccAvatar || pickXhsDefaultAvatar(`user:${account.id}`);
  }

  // 2. 角色账号（区分隐藏马甲 vs 公开/已掉马）
  if (account.linkedCharacterId) {
    const hiddenMask = isXhsAccountHiddenMask(account);
    if (!hiddenMask) {
      const linkedChar = characters.find(c => c.id === account.linkedCharacterId);
      const charAv = sanitizeAvatarSrc(linkedChar?.avatar);
      if (charAv) return charAv;
    }
    if (account.avatarAssetId && imageMap?.[account.avatarAssetId]) {
      return imageMap[account.avatarAssetId];
    }
    const cleanAccAvatar = sanitizeAvatarSrc(account.avatar);
    if (cleanAccAvatar) return cleanAccAvatar;
    return pickXhsDefaultAvatar(hiddenMask ? `mask:${account.id}` : `char:${account.linkedCharacterId}`);
  }

  // 3. 普通 NPC 账号
  if (account.avatarAssetId && imageMap?.[account.avatarAssetId]) {
    return imageMap[account.avatarAssetId];
  }
  const cleanNpcAv = sanitizeAvatarSrc(account.avatar);
  return cleanNpcAv || pickXhsDefaultAvatar(`npc:${account.nickname || account.id}`);
}

/**
 * 为关注列表、粉丝列表、黑名单、私信、评论、粉丝群、直播弹幕等任意条目解析真实最新头像
 */
export function resolveXhsActorAvatar(
  actor: {
    type?: string;
    id?: string;
    accountId?: string;
    name?: string;
    avatar?: string;
  },
  accountsBucket: XhsAccountsBucket,
  characters: Array<{ id: string; name?: string; avatar?: string }>,
  options?: {
    imageMap?: Record<string, string>;
    chatUserAvatarUrl?: string;
  },
): string {
  // 优先精确命中账号表
  const directAccount =
    (actor.accountId ? accountsBucket.accounts[actor.accountId] : undefined)
    ?? (actor.id ? accountsBucket.accounts[actor.id] : undefined)
    ?? (actor.type === "character" && actor.id ? accountsBucket.accounts[`char_${actor.id}_main`] : undefined)
    ?? (actor.name
      ? Object.values(accountsBucket.accounts).find(
          a => a.nickname === actor.name && !isXhsAccountHiddenMask(a),
        )
      : undefined);

  if (directAccount) {
    return resolveXhsAccountAvatar(directAccount, characters, {
      ...options,
      fallbackSeed: actor.id || actor.name,
    });
  }

  // 若是尚未建小红书档案的角色关注条目，直接实时跟随角色卡最新头像
  if (actor.type === "character" && actor.id) {
    const matchedChar = characters.find(c => c.id === actor.id);
    const charAv = sanitizeAvatarSrc(matchedChar?.avatar);
    if (charAv) return charAv;
  }
  if (actor.name) {
    const byNameChar = characters.find(c => c.name === actor.name);
    if (byNameChar && actor.type !== "npc") {
      const charAv = sanitizeAvatarSrc(byNameChar.avatar);
      if (charAv) return charAv;
    }
  }

  const cleanProvided = sanitizeAvatarSrc(actor.avatar);
  if (cleanProvided) return cleanProvided;
  return pickXhsDefaultAvatar(`actor:${actor.id || actor.name || "default"}`);
}

export function canUserCreateFanGroup(followerCount: number): boolean {
  return Math.max(0, Math.round(Number(followerCount) || 0)) >= XHS_USER_FAN_GROUP_MIN_FOLLOWERS;
}

/** 角色 / NPC 账号是否具备粉丝群（必须满足粉丝量级 ≥ 1000 且人设有营业意愿 hasFanGroup === true，或已存在粉丝群） */
export function canAccountHaveFanGroup(
  account: XhsAccountProfile | null | undefined,
  hasExistingGroup: boolean,
): boolean {
  if (hasExistingGroup) return true;
  if (!account) return false;
  if (account.kind === "user_main" || account.kind === "user_alt") {
    return canUserCreateFanGroup(account.followerCount);
  }
  return Boolean(
    account.hasFanGroup === true && account.followerCount >= XHS_CREATOR_FAN_GROUP_MIN_FOLLOWERS,
  );
}

// ── 批次 4B：帖子与评论精细权限（双端统一鉴权 + 删帖 / 删评 / 改权限） ────────────

export type XhsNoteViewerSpec = {
  /** 当前查看/评论者的主用户 ID（真实 user 场景） */
  ownerUserId?: string;
  /** 查看/评论者的具体小红书账号 ID */
  accountId?: string;
  /** 查看/评论者的真实角色卡 ID（AI 角色场景） */
  characterId?: string;
  /** 是否为站内匿名路人 NPC */
  isNpc?: boolean;
};

function expandAccountIdsForMatching(
  ids: Iterable<string>,
  accountsBucket: XhsAccountsBucket,
): Set<string> {
  const expanded = new Set<string>();
  for (const raw of ids) {
    const id = String(raw || "").trim();
    if (!id) continue;
    expanded.add(id);
    const acc = accountsBucket.accounts[id];
    if (acc?.linkedCharacterId) {
      expanded.add(acc.linkedCharacterId);
      expanded.add(`char_${acc.linkedCharacterId}_main`);
      expanded.add(`char_ref:${acc.linkedCharacterId}`);
    }
    const charMatch = /^char_(.+)_main$/.exec(id) || /^char_ref:(.+)$/.exec(id);
    if (charMatch?.[1]) {
      const charId = charMatch[1];
      expanded.add(charId);
      expanded.add(`char_${charId}_main`);
      expanded.add(`char_ref:${charId}`);
      for (const accId of accountsBucket.characterAccountIds[charId] ?? []) {
        expanded.add(accId);
      }
    }
    if (accountsBucket.characterAccountIds[id]) {
      expanded.add(`char_${id}_main`);
      expanded.add(`char_ref:${id}`);
      for (const accId of accountsBucket.characterAccountIds[id]) {
        expanded.add(accId);
      }
    }
  }
  return expanded;
}

function resolveAuthorIdentityForNote(
  note: XhsNoteV2 | XiaohongshuNote,
  accountsBucket: XhsAccountsBucket,
): {
  authorAccountIds: Set<string>;
  authorOwnerUserId?: string;
  authorCharacterId?: string;
  primaryAccount?: XhsAccountProfile;
} {
  const v2 = note as XhsNoteV2;
  const seedIds: string[] = [];
  if (v2.authorAccountId) seedIds.push(v2.authorAccountId);
  if (note.source === "character" && note.authorId) {
    seedIds.push(note.authorId, `char_${note.authorId}_main`, `char_ref:${note.authorId}`);
  } else if (note.authorId) {
    seedIds.push(note.authorId);
  }
  if (v2.hiddenCharacterId) {
    seedIds.push(v2.hiddenCharacterId);
  }

  const primaryAccount =
    (v2.authorAccountId ? accountsBucket.accounts[v2.authorAccountId] : undefined)
    ?? (note.authorId ? accountsBucket.accounts[note.authorId] : undefined)
    ?? (note.source === "character" && note.authorId ? accountsBucket.accounts[`char_${note.authorId}_main`] : undefined);

  let authorOwnerUserId: string | undefined;
  if (primaryAccount && (primaryAccount.kind === "user_main" || primaryAccount.kind === "user_alt")) {
    authorOwnerUserId = primaryAccount.ownerUserId;
  } else if (note.source === "user" && note.authorId) {
    const matchU = /^u_(.+)_main$/.exec(note.authorId) || /^ualt_(.+?)_/.exec(note.authorId);
    if (matchU?.[1]) authorOwnerUserId = matchU[1];
  }

  // 若作者是真实 user，展开该 user 账号集合（注意：仅用于归属判定，跨小号各自独立）
  const authorCharacterId =
    primaryAccount?.linkedCharacterId
    || (note.source === "character" ? note.authorId : undefined)
    || v2.hiddenCharacterId;

  return {
    authorAccountIds: expandAccountIdsForMatching(seedIds, accountsBucket),
    authorOwnerUserId,
    authorCharacterId,
    primaryAccount,
  };
}

function resolveViewerIdentitySet(
  viewer: XhsNoteViewerSpec,
  accountsBucket: XhsAccountsBucket,
): {
  viewerIds: Set<string>;
  viewerOwnerUserId?: string;
  viewerCharacterId?: string;
  isNpc: boolean;
} {
  const seeds: string[] = [];
  if (viewer.accountId) seeds.push(viewer.accountId);
  if (viewer.characterId) {
    seeds.push(viewer.characterId, `char_${viewer.characterId}_main`, `char_ref:${viewer.characterId}`);
    for (const accId of accountsBucket.characterAccountIds[viewer.characterId] ?? []) {
      seeds.push(accId);
    }
  }
  if (viewer.ownerUserId && !viewer.accountId) {
    const activeAcc = getActiveXhsUserAccount(viewer.ownerUserId);
    if (activeAcc) seeds.push(activeAcc.id);
    seeds.push(`u_${viewer.ownerUserId}_main`);
  }
  const accById = viewer.accountId ? accountsBucket.accounts[viewer.accountId] : undefined;
  const viewerOwnerUserId =
    viewer.ownerUserId
    ?? (accById && (accById.kind === "user_main" || accById.kind === "user_alt") ? accById.ownerUserId : undefined);
  const viewerCharacterId = viewer.characterId ?? accById?.linkedCharacterId;

  return {
    viewerIds: expandAccountIdsForMatching(seeds, accountsBucket),
    viewerOwnerUserId,
    viewerCharacterId,
    isNpc: viewer.isNpc === true,
  };
}

function hasFollowEdgeBetweenSets(
  followEdges: Array<{ followerAccountId: string; followeeAccountId: string }>,
  fromIds: Set<string>,
  toIds: Set<string>,
): boolean {
  if (fromIds.size === 0 || toIds.size === 0) return false;
  return followEdges.some(e => fromIds.has(e.followerAccountId) && toIds.has(e.followeeAccountId));
}

function isViewerBlockedByOrBlockingAuthor(
  note: XhsNoteV2 | XiaohongshuNote,
  author: ReturnType<typeof resolveAuthorIdentityForNote>,
  viewer: ReturnType<typeof resolveViewerIdentitySet>,
  accountsBucket: XhsAccountsBucket,
): boolean {
  // 1) viewer 作为真实用户拉黑了作者
  if (viewer.viewerOwnerUserId) {
    const viewerPriv = loadXhsUserPrivateBucket(viewer.viewerOwnerUserId);
    const blockedSet = new Set(viewerPriv.blockedAccountIds ?? []);
    if (blockedSet.size > 0 && isNoteBlockedBySet(note as XhsNoteV2, blockedSet, accountsBucket)) {
      return true;
    }
  }
  // 2) viewer 作为角色（含查角色手机与后台自动刷帖）在其独立私有桶中拉黑了作者
  if (viewer.viewerCharacterId) {
    const charPriv = loadXhsCharacterPrivateBucket(viewer.viewerCharacterId);
    const charBlockedSet = new Set(charPriv.blockedAccountIds ?? []);
    if (charBlockedSet.size > 0 && isNoteBlockedBySet(note as XhsNoteV2, charBlockedSet, accountsBucket)) {
      return true;
    }
  }
  // 3) 作者作为真实用户拉黑了 viewer（拉黑对方后，对方在引擎/跨 user/角色视角也看不到作者的笔记与评论）
  if (author.authorOwnerUserId && author.authorOwnerUserId !== viewer.viewerOwnerUserId) {
    const authorPriv = loadXhsUserPrivateBucket(author.authorOwnerUserId);
    const authorBlockedSet = new Set(authorPriv.blockedAccountIds ?? []);
    if (authorBlockedSet.size > 0) {
      for (const vid of viewer.viewerIds) {
        if (authorBlockedSet.has(vid)) return true;
      }
      if (viewer.viewerCharacterId && authorBlockedSet.has(`char_${viewer.viewerCharacterId}_main`)) {
        return true;
      }
    }
  }
  // 4) 作者作为角色在其独立私有桶中拉黑了 viewer（角色拉黑某用户/其他角色后，被拉黑方也看不到该角色的笔记）
  if (author.authorCharacterId && author.authorCharacterId !== viewer.viewerCharacterId) {
    const authorCharPriv = loadXhsCharacterPrivateBucket(author.authorCharacterId);
    const authorCharBlockedSet = new Set(authorCharPriv.blockedAccountIds ?? []);
    if (authorCharBlockedSet.size > 0) {
      for (const vid of viewer.viewerIds) {
        if (authorCharBlockedSet.has(vid)) return true;
      }
      if (viewer.viewerOwnerUserId && authorCharBlockedSet.has(`u_${viewer.viewerOwnerUserId}_main`)) {
        return true;
      }
      if (viewer.viewerCharacterId && authorCharBlockedSet.has(`char_${viewer.viewerCharacterId}_main`)) {
        return true;
      }
    }
  }
  return false;
}

function isSameAuthorAsViewer(
  note: XhsNoteV2 | XiaohongshuNote,
  author: ReturnType<typeof resolveAuthorIdentityForNote>,
  viewer: ReturnType<typeof resolveViewerIdentitySet>,
): boolean {
  if (viewer.isNpc) return false;
  // 同一真实 user（含其大小号）视为作者本人，便于自己在「我的」页与切换大小号管理
  if (viewer.viewerOwnerUserId && author.authorOwnerUserId && viewer.viewerOwnerUserId === author.authorOwnerUserId) {
    return true;
  }
  if (note.source === "user" && !author.authorOwnerUserId && viewer.viewerOwnerUserId) {
    // 兼容无 authorAccountId 的旧单用户历史帖
    return true;
  }
  if (viewer.viewerCharacterId && author.authorCharacterId && viewer.viewerCharacterId === author.authorCharacterId) {
    return true;
  }
  for (const vid of viewer.viewerIds) {
    if (author.authorAccountIds.has(vid)) return true;
  }
  return false;
}

/**
 * 批次 4B 统一可见性鉴权（双端共用：前端主页/搜索/热搜/瀑布流 + AI 引擎/后台任务/自动刷帖）：
 * - 校验作者本人、世界角色白名单、双向黑名单以及 7 档 visibility 权限。
 */
export function canAccountViewNote(
  worldviewId: string,
  note: XhsNoteV2 | XiaohongshuNote,
  viewer: XhsNoteViewerSpec,
): boolean {
  if (!note) return false;
  const safeWorldId = normalizeWorldviewId(worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(viewer.ownerUserId || resolveCurrentXhsOwnerUserId(), safeWorldId);
  const author = resolveAuthorIdentityForNote(note, accountsBucket);
  const resolvedViewer = resolveViewerIdentitySet(viewer, accountsBucket);

  // 世界角色白名单拦截
  if (resolvedViewer.viewerCharacterId && !isCharacterInXhsWorld(safeWorldId, resolvedViewer.viewerCharacterId)) {
    return false;
  }
  if (author.authorCharacterId && !isCharacterInXhsWorld(safeWorldId, author.authorCharacterId)) {
    return false;
  }

  // 作者本人始终可见
  if (isSameAuthorAsViewer(note, author, resolvedViewer)) {
    return true;
  }

  // 双向黑名单硬拦截
  if (isViewerBlockedByOrBlockingAuthor(note, author, resolvedViewer, accountsBucket)) {
    return false;
  }

  const visibility = (note as XhsNoteV2).visibility;
  const mode: XhsNoteVisibilityMode = visibility?.mode ?? "public";

  if (mode === "public") return true;
  if (mode === "private") return false;

  // 匿名路人 NPC：仅 public 与 deny_list 可见；任何受限名单/粉丝/关注/互关/私密均不可见，防穿帮抢答
  if (resolvedViewer.isNpc) {
    return mode === "deny_list";
  }

  if (mode === "allow_list" || mode === "deny_list") {
    const listIds = expandAccountIdsForMatching(visibility?.accountIds ?? [], accountsBucket);
    let matched = false;
    for (const vid of resolvedViewer.viewerIds) {
      if (listIds.has(vid)) {
        matched = true;
        break;
      }
    }
    return mode === "allow_list" ? matched : !matched;
  }

  const worldSocial = loadXhsWorldSocialRaw(safeWorldId);
  const viewerFollowsAuthor = hasFollowEdgeBetweenSets(
    worldSocial.followEdges,
    resolvedViewer.viewerIds,
    author.authorAccountIds,
  );
  const authorFollowsViewer = hasFollowEdgeBetweenSets(
    worldSocial.followEdges,
    author.authorAccountIds,
    resolvedViewer.viewerIds,
  );

  if (mode === "followers") return viewerFollowsAuthor;
  if (mode === "following") return authorFollowsViewer;
  if (mode === "mutual") return viewerFollowsAuthor && authorFollowsViewer;
  return true;
}

/**
 * 返回某观察者不能评论该篇笔记的原因文案；返回 null 表示允许评论。
 */
export function getNoteCommentBlockReason(
  worldviewId: string,
  note: XhsNoteV2 | XiaohongshuNote,
  commenter: XhsNoteViewerSpec,
): string | null {
  if (!canAccountViewNote(worldviewId, note, commenter)) {
    return "你暂无权限查看该笔记";
  }
  const safeWorldId = normalizeWorldviewId(worldviewId);
  const perm: XhsNoteCommentPermission = (note as XhsNoteV2).commentPermission ?? "everyone";
  if (perm === "closed") {
    return "作者已关闭评论区";
  }

  const accountsBucket = readXhsAccountsBucketRaw(commenter.ownerUserId || resolveCurrentXhsOwnerUserId(), safeWorldId);
  const author = resolveAuthorIdentityForNote(note, accountsBucket);
  const resolvedCommenter = resolveViewerIdentitySet(commenter, accountsBucket);

  // 作者本人（在评论区未关闭的前提下）始终可评论/回复
  if (isSameAuthorAsViewer(note, author, resolvedCommenter)) {
    return null;
  }

  if (perm === "everyone") return null;

  // 匿名路人 NPC：非 everyone 评论权限一律拦住，防止陌生网友乱入
  if (resolvedCommenter.isNpc) {
    return "当前笔记评论区已开启权限限制";
  }

  const worldSocial = loadXhsWorldSocialRaw(safeWorldId);
  const commenterFollowsAuthor = hasFollowEdgeBetweenSets(
    worldSocial.followEdges,
    resolvedCommenter.viewerIds,
    author.authorAccountIds,
  );
  const authorFollowsCommenter = hasFollowEdgeBetweenSets(
    worldSocial.followEdges,
    author.authorAccountIds,
    resolvedCommenter.viewerIds,
  );

  if (perm === "followers") {
    return commenterFollowsAuthor ? null : "作者设置了「仅粉丝可评论」";
  }
  if (perm === "following") {
    return authorFollowsCommenter ? null : "作者设置了「仅作者关注的人可评论」";
  }
  if (perm === "mutual") {
    return commenterFollowsAuthor && authorFollowsCommenter ? null : "作者设置了「仅互关好友可评论」";
  }
  return null;
}

/**
 * 批次 4B 统一评论权限鉴权（双端共用：UI 评论框 + 引擎/后台任务硬拦截）
 */
export function canAccountCommentNote(
  worldviewId: string,
  note: XhsNoteV2 | XiaohongshuNote,
  commenter: XhsNoteViewerSpec,
): boolean {
  return getNoteCommentBlockReason(worldviewId, note, commenter) === null;
}

export function canUserDeleteNoteV2(ownerUserId: string, note: XhsNoteV2 | XiaohongshuNote): boolean {
  if (!note || note.source !== "user") return false;
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);
  const ownIds = getOwnerAccountIdSet(ownerUserId, accountsBucket);
  const accId = (note as XhsNoteV2).authorAccountId;
  if (!accId) return true; // 兼容老存档无 authorAccountId 的自己笔记
  if (ownIds.has(accId)) return true;
  const acc = accountsBucket.accounts[accId];
  return Boolean(acc && isOwnXhsAccountForUser(acc, ownerUserId));
}

export function canUserDeleteCommentV2(
  ownerUserId: string,
  note: XhsNoteV2 | XiaohongshuNote,
  comment: XiaohongshuComment,
): boolean {
  if (!comment) return false;
  // 1) 作为笔记作者，可删自己帖子下的任意评论
  if (canUserDeleteNoteV2(ownerUserId, note)) return true;
  // 2) 用户可删自己发出的评论
  if (comment.authorType === "user") {
    if (!comment.authorAccountId) return true;
    const accountsBucket = loadXhsAccountsBucket(ownerUserId);
    const ownIds = getOwnerAccountIdSet(ownerUserId, accountsBucket);
    if (ownIds.has(comment.authorAccountId)) return true;
    const acc = accountsBucket.accounts[comment.authorAccountId];
    return Boolean(acc && isOwnXhsAccountForUser(acc, ownerUserId));
  }
  return false;
}

export function updateXhsNotePermissionsV2(
  ownerUserId: string,
  noteId: string,
  patch: {
    visibility?: XhsNoteVisibility;
    commentPermission?: XhsNoteCommentPermission;
  },
): { ok: boolean; error?: string; note?: XhsNoteV2 } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldContent = readWorldContentRaw(worldviewId);
  const target = worldContent.notes.find(n => n.id === noteId);
  if (!target) return { ok: false, error: "找不到该篇笔记。" };
  if (!canUserDeleteNoteV2(ownerUserId, target)) {
    return { ok: false, error: "仅博主本人可修改笔记权限。" };
  }
  const now = new Date().toISOString();
  const nextVisibility: XhsNoteVisibility | undefined = patch.visibility
    ? {
        mode: patch.visibility.mode,
        ...(patch.visibility.mode === "allow_list" || patch.visibility.mode === "deny_list"
          ? { accountIds: Array.from(new Set((patch.visibility.accountIds ?? []).filter(Boolean))) }
          : {}),
      }
    : target.visibility;
  const updated: XhsNoteV2 = {
    ...target,
    ...(nextVisibility ? { visibility: nextVisibility } : {}),
    ...(patch.commentPermission ? { commentPermission: patch.commentPermission } : {}),
    updatedAt: now,
  };
  const nextNotes = worldContent.notes.map(n => (n.id === noteId ? updated : n));
  if (typeof window !== "undefined") {
    kvSet(
      worldBucketKey(worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: nextNotes,
        updatedAt: now,
      }),
    );
    emitXhsV2Updated(ownerUserId, "content", { scope: "world", worldviewId });
  }
  return { ok: true, note: updated };
}

/**
 * 批次 4B：删除笔记（仅博主本人可删；同步清理世界池笔记、热搜关联、个人通知/互动与角色短期记忆投影）
 */
export function deleteXhsNoteV2(
  ownerUserId: string,
  noteId: string,
): { ok: boolean; error?: string } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldContent = readWorldContentRaw(worldviewId);
  const target = worldContent.notes.find(n => n.id === noteId);
  if (!target) return { ok: false, error: "找不到该篇笔记。" };
  if (!canUserDeleteNoteV2(ownerUserId, target)) {
    return { ok: false, error: "仅博主本人可删除该篇笔记。" };
  }

  deleteXiaohongshuProjectionEventsForNote(noteId);

  const now = new Date().toISOString();
  const nextNotes = worldContent.notes.filter(n => n.id !== noteId);
  const nextTrends = worldContent.hotTrends.map(t => ({
    ...t,
    relatedNoteIds: t.relatedNoteIds.filter(id => id !== noteId),
  }));

  if (typeof window !== "undefined") {
    kvSet(
      worldBucketKey(worldviewId, "content"),
      JSON.stringify({
        notes: nextNotes,
        hotTrends: nextTrends,
        updatedAt: now,
      }),
    );
    const priv = loadXhsUserPrivateBucket(ownerUserId);
    saveXhsUserPrivateBucket(ownerUserId, {
      ...priv,
      feedHiddenNoteIds: priv.feedHiddenNoteIds.filter(id => id !== noteId),
      notifications: priv.notifications.filter(n => n.noteId !== noteId),
      userInteractions: {
        ...priv.userInteractions,
        likedNoteIds: priv.userInteractions.likedNoteIds.filter(id => id !== noteId),
        savedNoteIds: priv.userInteractions.savedNoteIds.filter(id => id !== noteId),
        commentedNoteIds: priv.userInteractions.commentedNoteIds.filter(id => id !== noteId),
      },
    });
    emitXhsV2Updated(ownerUserId, "content", { scope: "world", worldviewId });
  }
  return { ok: true };
}

function collectCommentSubtreeIds(comments: XiaohongshuComment[], rootId: string): Set<string> {
  const ids = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of comments) {
      if (c.replyToCommentId && ids.has(c.replyToCommentId) && !ids.has(c.id)) {
        ids.add(c.id);
        changed = true;
      }
    }
  }
  return ids;
}

/**
 * 批次 4B：删除评论（用户可删自己发出的评论；作为作者可删自己帖子下的任意评论；同步清理关联记忆投影）
 */
export function deleteXhsCommentV2(
  ownerUserId: string,
  noteId: string,
  commentId: string,
): { ok: boolean; error?: string; deletedIds?: string[] } {
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldContent = readWorldContentRaw(worldviewId);
  const targetNote = worldContent.notes.find(n => n.id === noteId);
  if (!targetNote) return { ok: false, error: "找不到对应笔记。" };
  const targetComment = targetNote.comments.find(c => c.id === commentId);
  if (!targetComment) return { ok: false, error: "找不到该条评论。" };
  if (!canUserDeleteCommentV2(ownerUserId, targetNote, targetComment)) {
    return { ok: false, error: "仅评论本人或笔记作者可删除该条评论。" };
  }

  const deletedSet = collectCommentSubtreeIds(targetNote.comments, commentId);
  deletedSet.forEach(id => deleteXiaohongshuProjectionEventForComment(id));

  const now = new Date().toISOString();
  const remainingComments = targetNote.comments.filter(c => !deletedSet.has(c.id));
  const updatedNote: XhsNoteV2 = {
    ...targetNote,
    comments: remainingComments,
    commentCount: Math.max(0, targetNote.commentCount - deletedSet.size),
    updatedAt: now,
  };

  if (typeof window !== "undefined") {
    kvSet(
      worldBucketKey(worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: worldContent.notes.map(n => (n.id === noteId ? updatedNote : n)),
        updatedAt: now,
      }),
    );
    const accountsBucket = readXhsAccountsBucketRaw(ownerUserId, worldviewId);
    const ownIds = getOwnerAccountIdSet(ownerUserId, accountsBucket);
    const stillHasMyComment = remainingComments.some(
      c => c.authorType === "user" && (!c.authorAccountId || ownIds.has(c.authorAccountId)),
    );
    if (!stillHasMyComment) {
      const priv = loadXhsUserPrivateBucket(ownerUserId);
      if (priv.userInteractions.commentedNoteIds.includes(noteId)) {
        saveXhsUserPrivateBucket(ownerUserId, {
          ...priv,
          userInteractions: {
            ...priv.userInteractions,
            commentedNoteIds: priv.userInteractions.commentedNoteIds.filter(id => id !== noteId),
          },
        });
      }
    }
    emitXhsV2Updated(ownerUserId, "content", { scope: "world", worldviewId });
  }
  return { ok: true, deletedIds: Array.from(deletedSet) };
}

export function formatNoteVisibilityLabel(visibility?: XhsNoteVisibility): string {
  const mode = visibility?.mode ?? "public";
  const count = visibility?.accountIds?.length ?? 0;
  if (mode === "public") return "公开";
  if (mode === "followers") return "仅粉丝可见";
  if (mode === "following") return "仅我关注可见";
  if (mode === "mutual") return "仅互关可见";
  if (mode === "allow_list") return count > 0 ? `仅 ${count} 人可见` : "仅指定人可见";
  if (mode === "deny_list") return count > 0 ? `屏蔽 ${count} 人` : "屏蔽指定人";
  return "仅自己可见";
}

export function formatNoteCommentPermissionLabel(perm?: XhsNoteCommentPermission): string {
  const mode = perm ?? "everyone";
  if (mode === "everyone") return "所有人可评论";
  if (mode === "followers") return "仅粉丝可评论";
  if (mode === "following") return "仅我关注可评论";
  if (mode === "mutual") return "仅互关可评论";
  return "已关闭评论区";
}
