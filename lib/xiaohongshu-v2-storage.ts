// lib/xiaohongshu-v2-storage.ts
// 小红书 v2 6 桶 KV 持久化层：
// 1. 全部键统一归口前缀 "xhs:v2:<ownerUserId>:<bucket>"，严格按主用户隔离；
// 2. 历史旧键 ai_phone_xiaohongshu_state_v1 仅对默认/历史归属主用户只读无损迁移，原旧键保持不动；
// 3. 维护全局唯一小红书号索引、用户多小号切换、角色公开/藏马甲（方案 A 强拟真）与掉马翻转。

import type { UserIdentity } from "@/components/settings/user-identity";
import { getDefaultBoundUserIdForAccountAlias } from "./account-storage";
import { getActiveChatActor, getActiveUserId } from "./chat-scope-storage";
import { kvGet, kvSet, registerDynamicPrefix } from "./kv-db";
import { loadUserIdentities } from "./settings-storage";
import {
  DEFAULT_XIAOHONGSHU_PROFILE,
  DEFAULT_XIAOHONGSHU_SETTINGS,
  type XiaohongshuNote,
  type XiaohongshuNotification,
  type XiaohongshuSettings,
  type XiaohongshuSocialGraph,
  type XiaohongshuUserInteractions,
  type XiaohongshuUserProfile,
} from "./xiaohongshu-types";
import {
  DEFAULT_XHS_CUSTOM_WORLDVIEW,
  DEFAULT_XHS_WORLDVIEW_CONFIG,
  XHS_V2_DEFAULT_AVATARS,
  type XhsAccountKind,
  type XhsAccountProfile,
  type XhsAccountsBucket,
  type XhsCharacterIdentityStrategy,
  type XhsCharacterRosterEntry,
  type XhsContentBucket,
  type XhsCoreBucket,
  type XhsCustomWorldview,
  type XhsEconomyBucket,
  type XhsLiveBucket,
  type XhsNoteV2,
  type XhsComprehensiveSearchResult,
  type XhsHotTrend,
  type XhsSavedWorldview,
  type XhsSearchAccountHit,
  type XhsSearchTopicHit,
  type XhsSocialBucket,
  type XhsWorldviewConfig,
} from "./xiaohongshu-v2-types";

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

export function emitXhsV2Updated(ownerUserId: string, bucket?: XhsBucketName): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(XHS_V2_UPDATED_EVENT, { detail: { ownerUserId, bucket } }));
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
    updatedAt: new Date().toISOString(),
  };
}

export function createDefaultXhsLiveBucket(): XhsLiveBucket {
  return {
    activeRoomId: null,
    rooms: [],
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
}

// ── 6 桶读写 API ─────────────────────────────────────────────────────────────

export function loadXhsCoreBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsCoreBucket {
  if (typeof window === "undefined") return createDefaultXhsCoreBucket(ownerUserId);
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "core"));
    if (!raw) return createDefaultXhsCoreBucket(ownerUserId);
    const parsed = JSON.parse(raw) as Partial<XhsCoreBucket>;
    const defaults = createDefaultXhsCoreBucket(ownerUserId);
    return {
      version: 2,
      ownerUserId,
      registered: parsed.registered === true,
      activeUserAccountId: typeof parsed.activeUserAccountId === "string" ? parsed.activeUserAccountId : null,
      userAccountIds: Array.isArray(parsed.userAccountIds)
        ? Array.from(new Set(parsed.userAccountIds.map(id => cleanText(id, 120)).filter(Boolean)))
        : [],
      worldview: normalizeWorldviewConfig(parsed.worldview),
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
  const next: XhsCoreBucket = {
    ...bucket,
    version: 2,
    ownerUserId,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(bucketKey(ownerUserId, "core"), JSON.stringify(next));
    emitXhsV2Updated(ownerUserId, "core");
  }
  return next;
}

export function loadXhsAccountsBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsAccountsBucket {
  if (typeof window === "undefined") return createDefaultXhsAccountsBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "accounts"));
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

export function saveXhsAccountsBucket(ownerUserId: string, bucket: XhsAccountsBucket): XhsAccountsBucket {
  const next = rebuildAccountIndexes({
    ...bucket,
    updatedAt: new Date().toISOString(),
  });
  if (typeof window !== "undefined") {
    kvSet(bucketKey(ownerUserId, "accounts"), JSON.stringify(next));
    emitXhsV2Updated(ownerUserId, "accounts");
  }
  return next;
}

export function loadXhsContentBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsContentBucket {
  if (typeof window === "undefined") return createDefaultXhsContentBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "content"));
    if (!raw) return createDefaultXhsContentBucket();
    const parsed = JSON.parse(raw) as Partial<XhsContentBucket>;
    return {
      notes: Array.isArray(parsed.notes) ? parsed.notes : [],
      feedHiddenNoteIds: Array.isArray(parsed.feedHiddenNoteIds) ? parsed.feedHiddenNoteIds.map(String) : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
      userInteractions: {
        likedNoteIds: Array.isArray(parsed.userInteractions?.likedNoteIds) ? parsed.userInteractions.likedNoteIds.map(String) : [],
        savedNoteIds: Array.isArray(parsed.userInteractions?.savedNoteIds) ? parsed.userInteractions.savedNoteIds.map(String) : [],
        commentedNoteIds: Array.isArray(parsed.userInteractions?.commentedNoteIds) ? parsed.userInteractions.commentedNoteIds.map(String) : [],
      },
      hotTrends: Array.isArray(parsed.hotTrends) ? parsed.hotTrends : [],
      searchHistory: Array.isArray(parsed.searchHistory)
        ? Array.from(new Set(parsed.searchHistory.map(item => cleanText(item, 48)).filter(Boolean))).slice(0, 16)
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultXhsContentBucket();
  }
}

export function saveXhsContentBucket(ownerUserId: string, bucket: XhsContentBucket): XhsContentBucket {
  const next: XhsContentBucket = {
    ...bucket,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(bucketKey(ownerUserId, "content"), JSON.stringify(next));
    emitXhsV2Updated(ownerUserId, "content");
  }
  return next;
}

export function loadXhsSocialBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsSocialBucket {
  if (typeof window === "undefined") return createDefaultXhsSocialBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "social"));
    if (!raw) return createDefaultXhsSocialBucket();
    const parsed = JSON.parse(raw) as Partial<XhsSocialBucket>;
    return {
      socialGraph: {
        following: Array.isArray(parsed.socialGraph?.following) ? parsed.socialGraph.following : [],
        followers: Array.isArray(parsed.socialGraph?.followers) ? parsed.socialGraph.followers : [],
      },
      dmThreads: Array.isArray(parsed.dmThreads) ? parsed.dmThreads : [],
      fanGroups: Array.isArray(parsed.fanGroups) ? parsed.fanGroups : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultXhsSocialBucket();
  }
}

export function saveXhsSocialBucket(ownerUserId: string, bucket: XhsSocialBucket): XhsSocialBucket {
  const next: XhsSocialBucket = {
    ...bucket,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(bucketKey(ownerUserId, "social"), JSON.stringify(next));
    emitXhsV2Updated(ownerUserId, "social");
  }
  return next;
}

export function loadXhsLiveBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsLiveBucket {
  if (typeof window === "undefined") return createDefaultXhsLiveBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "live"));
    if (!raw) return createDefaultXhsLiveBucket();
    const parsed = JSON.parse(raw) as Partial<XhsLiveBucket>;
    return {
      activeRoomId: typeof parsed.activeRoomId === "string" ? parsed.activeRoomId : null,
      rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultXhsLiveBucket();
  }
}

export function saveXhsLiveBucket(ownerUserId: string, bucket: XhsLiveBucket): XhsLiveBucket {
  const next: XhsLiveBucket = {
    ...bucket,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(bucketKey(ownerUserId, "live"), JSON.stringify(next));
    emitXhsV2Updated(ownerUserId, "live");
  }
  return next;
}

export function loadXhsEconomyBucket(ownerUserId = resolveCurrentXhsOwnerUserId()): XhsEconomyBucket {
  if (typeof window === "undefined") return createDefaultXhsEconomyBucket();
  ensureXhsV2InitializedForOwner(ownerUserId);
  try {
    const raw = kvGet(bucketKey(ownerUserId, "economy"));
    if (!raw) return createDefaultXhsEconomyBucket();
    const parsed = JSON.parse(raw) as Partial<XhsEconomyBucket>;
    return {
      coins: Math.max(0, Math.round(Number(parsed.coins) || 0)),
      withdrawableBeans: Math.max(0, Math.round(Number(parsed.withdrawableBeans) || 0)),
      totalSpentCoins: Math.max(0, Math.round(Number(parsed.totalSpentCoins) || 0)),
      wealthLevel: Math.max(1, Math.min(60, Math.round(Number(parsed.wealthLevel) || 1))),
      ledger: Array.isArray(parsed.ledger) ? parsed.ledger : [],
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
    avatar: cleanText(input.avatar, 500) || pickXhsDefaultAvatar(`user:${ownerUserId}`),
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
    avatar: cleanText(input.avatar, 500) || pickXhsDefaultAvatar(id),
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
  patch: Partial<Pick<XhsAccountProfile, "nickname" | "xhsId" | "avatar" | "coverImageAssetId" | "bio" | "gender" | "ipLocation">>,
): { ok: boolean; account?: XhsAccountProfile; error?: string } {
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const current = accounts.accounts[accountId];
  if (!current) return { ok: false, error: "账号不存在。" };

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

  const updated: XhsAccountProfile = {
    ...current,
    nickname: patch.nickname !== undefined ? (cleanText(patch.nickname, 40) || current.nickname) : current.nickname,
    xhsId: nextXhsId,
    avatar: patch.avatar !== undefined ? (cleanText(patch.avatar, 500) || current.avatar) : current.avatar,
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
  saveXhsCoreBucket(ownerUserId, { ...core, worldview: nextWorldview });
  return nextWorldview;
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

export function isXhsAccountHiddenMask(account: XhsAccountProfile | null | undefined): boolean {
  if (!account) return false;
  return Boolean(account.identityMask?.isHidden && !account.identityMask.exposedToUser);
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

  const hiddenAccounts = all.filter(a => isXhsAccountHiddenMask(a));
  const exposedAltAccounts = altAccounts.filter(a => !isXhsAccountHiddenMask(a));

  // 方案 A 细化规则：
  // 1) 有公开大号（非隐藏）-> 直接返回公开大号（隐身小号继续藏匿）
  // 2) 只用马甲冲浪且未掉马 -> 返回 null（角色入口显示“暂未公开小红书账号”）
  // 3) 掉马后 -> 解锁返回已掉马的账号
  let publicAccount: XhsAccountProfile | null = null;
  if (mainAccount && !isXhsAccountHiddenMask(mainAccount)) {
    publicAccount = mainAccount;
  } else if (mainAccount && mainAccount.identityMask?.exposedToUser) {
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
): XhsAccountProfile | null {
  const bucket = loadXhsAccountsBucket(ownerUserId);
  const target = bucket.accounts[accountId];
  if (!target || !target.identityMask) return null;
  const updated: XhsAccountProfile = {
    ...target,
    identityMask: {
      ...target.identityMask,
      exposedToUser: true,
      exposedAt: new Date().toISOString(),
      exposedClue: cleanText(clue, 200) || target.identityMask.exposedClue,
    },
    updatedAt: new Date().toISOString(),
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
  const hits: XhsSearchAccountHit[] = [];

  for (const account of Object.values(bucket.accounts)) {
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
  return content.notes
    .filter((note) => {
      if (note.authorAccountId === accountId) return true;
      if (
        account
        && account.kind === "character_main"
        && account.linkedCharacterId
        && !note.authorAccountId
        && note.source === "character"
        && note.authorId === account.linkedCharacterId
      ) {
        return true;
      }
      return false;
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

  const notes = content.notes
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
  for (const note of content.notes) {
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
  const idSet = new Set(trend.relatedNoteIds);
  const cleanKw = trend.keyword.replace(/^#+/, "").toLowerCase();
  const matched = content.notes.filter((note) => {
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
  const cleanTag = tag.replace(/^#+/, "").toLowerCase();
  if (!cleanTag) return [];
  return content.notes
    .filter(
      note =>
        note.tags.some(t => t.toLowerCase().includes(cleanTag))
        || note.title.toLowerCase().includes(cleanTag)
        || note.body.toLowerCase().includes(cleanTag),
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
