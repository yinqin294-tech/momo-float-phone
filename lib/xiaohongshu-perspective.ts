// lib/xiaohongshu-perspective.ts
// 小红书 V2 统一双视角（user / character）适配与落盘层：
// 1. 支持主小红书（user）、反查用户手机（锁定 ownerUserId 的 user）、查角色手机（character）三端共享一套数据协议；
// 2. 严格区分世界共享池（xhs:v2:world:<worldviewId>:*）与私有桶（user -> xhs:v2:<ownerUserId>:private；character -> xhs:v2:char:<characterId>:private）；
// 3. 角色切换大号/隐藏马甲仅修改角色私有桶 activeAccountId，严禁写入 exposedToUserIds / exposedPublicly 触发掉马；
// 4. 完整覆盖 6 大类真实写操作：编辑资料、发图文/视频笔记、赞藏/评论/删评/删帖/改权限、私聊发/删单条/删会话、粉丝群发言/退群/解散、关注/取关/拉黑/取消拉黑；
// 5. 全部写操作严格校验世界角色白名单（excludedCharacterIds）、双端帖子权限（canAccountViewNote / canAccountCommentNote）与双向黑名单硬拦截。

import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { kvSet } from "./kv-db";
import { resolveCharacterXiaohongshuDisplayName } from "./xiaohongshu-character-profile";
import {
  deleteXiaohongshuProjectionEventForComment,
  deleteXiaohongshuProjectionEventsForNote,
  recordXiaohongshuBlockEvent,
} from "./xiaohongshu-memory";
import type {
  XiaohongshuAccount,
  XiaohongshuAuthorType,
  XiaohongshuComment,
  XiaohongshuNote,
  XiaohongshuNotification,
  XiaohongshuSocialGraph,
  XiaohongshuTone,
  XiaohongshuUserInteractions,
  XiaohongshuUserPostInput,
} from "./xiaohongshu-types";
import {
  dmThreadMatchesPair,
  isCharacterInXhsWorld,
  isOtherUserXhsAccount,
  isOwnXhsAccountForUser,
  loadXhsCharacterPrivateBucket,
  loadXhsUserPrivateBucket,
  loadXhsWorldConfig,
  loadXhsWorldSocialRaw,
  makeCanonicalDmPair,
  normalizeWorldviewId,
  projectDmThreadForAccount,
  pushNotificationToCharacterPrivateBucket,
  pushNotificationToOwnerPrivateBucket,
  recordCharacterXhsBrowseActivity,
  saveXhsCharacterPrivateBucket,
  saveXhsUserPrivateBucket,
  saveXhsWorldSocialRaw,
  worldBucketKey,
} from "./xiaohongshu-v2-world";
import {
  canAccountViewNote,
  emitXhsV2Updated,
  generateUniqueXhsId,
  getActiveXhsUserAccount,
  getNoteCommentBlockReason,
  isCommentBlockedBySet,
  isNoteBlockedBySet,
  isValidXhsId,
  isXhsAccountHiddenMask,
  listXhsUserAccounts,
  loadXhsAccountsBucket,
  loadXhsCoreBucket,
  normalizeXhsIdInput,
  pickXhsDefaultAvatar,
  readWorldContentRaw,
  readXhsAccountsBucketRaw,
  resolveXhsWorldviewIdForOwner,
  saveXhsAccountsBucketForWorld,
  switchActiveXhsUserAccount,
  updateXhsUserAccountProfile,
  type XhsNoteViewerSpec,
} from "./xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsAccountsBucket,
  XhsActorPerspective,
  XhsCharacterPrivateBucket,
  XhsContentBucket,
  XhsDmMessageV2,
  XhsDmThreadV2,
  XhsFanGroupMessageV2,
  XhsFanGroupV2,
  XhsNoteCommentPermission,
  XhsNoteV2,
  XhsNoteVisibility,
  XhsSocialBucket,
  XhsTextVideoScript,
  XhsUserPrivateBucket,
  XhsWorldConfigBucket,
} from "./xiaohongshu-v2-types";

// ── 内部基础工具 ─────────────────────────────────────────────────────────────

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

function sanitizeAvatarSrc(src?: string | null): string {
  const s = String(src ?? "").trim();
  if (!s) return "";
  if (s.startsWith("data:") || s.startsWith("blob:") || s.startsWith("http://") || s.startsWith("https://") || s.startsWith("/")) {
    return s;
  }
  return "";
}

function isRealWindow(): boolean {
  return typeof window !== "undefined";
}

// ── 视角上下文解析 ────────────────────────────────────────────────────────────

export type ResolvedXhsPerspectiveContext = {
  perspective: XhsActorPerspective;
  kind: "user" | "character";
  /** 所在共享世界 ID */
  worldviewId: string;
  /** 用户视角为该用户 ID；角色视角为 observerOwnerUserId（仅用于世界解析，绝不读取观察者私有桶） */
  contextOwnerUserId: string;
  /** 仅角色视角存在 */
  characterId?: string;
  character?: Character | null;
  /** 该视角下拥有的全部小红书账号（用户为主/小号；角色为大号 + 隐藏马甲） */
  actorAccounts: XhsAccountProfile[];
  /** 当前激活的小红书账号（角色尚未建档时可能为 null） */
  activeAccount: XhsAccountProfile | null;
  /** 当前激活账号 ID（未建档角色回退为 `char_<id>_main` 以便权限判定一致） */
  activeAccountId: string;
  /** 该视角名下全部账号 ID 集合 */
  ownAccountIds: Set<string>;
  /** 角色是否被当前世界排除（仅 character 视角可能为 true） */
  isCharacterExcluded: boolean;
  /** 用于 canAccountViewNote / getNoteCommentBlockReason 的观察者规格 */
  viewerSpec: XhsNoteViewerSpec;
};

export function resolvePerspectiveWorldviewId(perspective: XhsActorPerspective): string {
  if (perspective.worldviewId?.trim()) {
    return normalizeWorldviewId(perspective.worldviewId);
  }
  const ownerId = perspective.kind === "user" ? perspective.ownerUserId : perspective.observerOwnerUserId;
  return resolveXhsWorldviewIdForOwner(ownerId);
}

/** 获取某角色在指定世界池内的全部小红书账号（大号优先，其次马甲） */
export function listCharacterAccountsInWorld(
  worldviewId: string,
  characterId: string,
  accountsBucket?: XhsAccountsBucket,
): XhsAccountProfile[] {
  if (!characterId) return [];
  const bucket = accountsBucket ?? readXhsAccountsBucketRaw("", worldviewId);
  const idList = new Set<string>(bucket.characterAccountIds[characterId] ?? []);
  const mainId = `char_${characterId}_main`;
  if (bucket.accounts[mainId]) idList.add(mainId);

  const list: XhsAccountProfile[] = [];
  for (const acc of Object.values(bucket.accounts)) {
    if (!acc) continue;
    if (
      (acc.kind === "character_main" || acc.kind === "character_alt")
      && (acc.linkedCharacterId === characterId || idList.has(acc.id))
    ) {
      list.push(acc);
    }
  }
  return list.sort((a, b) => {
    if (a.kind === "character_main" && b.kind !== "character_main") return -1;
    if (b.kind === "character_main" && a.kind !== "character_main") return 1;
    return (a.createdAt || "").localeCompare(b.createdAt || "");
  });
}

export function resolveXhsPerspectiveContext(
  perspective: XhsActorPerspective,
  options?: { characters?: Character[]; accountsBucket?: XhsAccountsBucket },
): ResolvedXhsPerspectiveContext {
  const worldviewId = resolvePerspectiveWorldviewId(perspective);
  const contextOwnerUserId = perspective.kind === "user" ? perspective.ownerUserId : perspective.observerOwnerUserId;
  const accountsBucket =
    options?.accountsBucket
    ?? (perspective.kind === "user"
      ? loadXhsAccountsBucket(perspective.ownerUserId)
      : readXhsAccountsBucketRaw(contextOwnerUserId, worldviewId));

  if (perspective.kind === "user") {
    const core = loadXhsCoreBucket(perspective.ownerUserId);
    const userAccounts = listXhsUserAccounts(perspective.ownerUserId);
    const ownAccountIds = new Set<string>(core.userAccountIds);
    if (core.activeUserAccountId) ownAccountIds.add(core.activeUserAccountId);
    for (const acc of Object.values(accountsBucket.accounts)) {
      if (isOwnXhsAccountForUser(acc, perspective.ownerUserId)) {
        ownAccountIds.add(acc.id);
      }
    }
    const requestedAcc = perspective.accountId ? accountsBucket.accounts[perspective.accountId] ?? null : null;
    const activeAccount =
      (requestedAcc && isOwnXhsAccountForUser(requestedAcc, perspective.ownerUserId) ? requestedAcc : null)
      ?? getActiveXhsUserAccount(perspective.ownerUserId)
      ?? userAccounts[0]
      ?? null;
    const activeAccountId = activeAccount?.id || core.activeUserAccountId || `u_${perspective.ownerUserId}_main`;
    return {
      perspective,
      kind: "user",
      worldviewId,
      contextOwnerUserId,
      actorAccounts: userAccounts,
      activeAccount,
      activeAccountId,
      ownAccountIds,
      isCharacterExcluded: false,
      viewerSpec: {
        ownerUserId: perspective.ownerUserId,
        accountId: activeAccountId,
      },
    };
  }

  const chars = options?.characters ?? loadCharacters();
  const character = chars.find(c => c.id === perspective.characterId) ?? null;
  const isCharacterExcluded = !isCharacterInXhsWorld(worldviewId, perspective.characterId);
  const charAccounts = listCharacterAccountsInWorld(worldviewId, perspective.characterId, accountsBucket);
  const ownAccountIds = new Set<string>(charAccounts.map(a => a.id));
  ownAccountIds.add(`char_${perspective.characterId}_main`);
  ownAccountIds.add(`char_ref:${perspective.characterId}`);
  ownAccountIds.add(perspective.characterId);

  const charPriv = loadXhsCharacterPrivateBucket(perspective.characterId);
  const preferredAccId = perspective.accountId ?? charPriv.activeAccountId ?? null;
  const activeAccount =
    (preferredAccId ? charAccounts.find(a => a.id === preferredAccId) ?? null : null)
    ?? charAccounts.find(a => a.kind === "character_main")
    ?? charAccounts[0]
    ?? null;
  const activeAccountId = activeAccount?.id || `char_${perspective.characterId}_main`;

  return {
    perspective,
    kind: "character",
    worldviewId,
    contextOwnerUserId,
    characterId: perspective.characterId,
    character,
    actorAccounts: charAccounts,
    activeAccount,
    activeAccountId,
    ownAccountIds,
    isCharacterExcluded,
    viewerSpec: {
      characterId: perspective.characterId,
      accountId: activeAccountId,
    },
  };
}

/**
 * 切换当前视角激活账号：
 * - user 视角：调用 switchActiveXhsUserAccount；
 * - character 视角：仅更新 xhs:v2:char:<characterId>:private.activeAccountId，严禁写入任何掉马字段（exposedToUserIds / exposedPublicly）。
 */
export function switchActorAccountForPerspective(
  perspective: XhsActorPerspective,
  accountId: string,
): { ok: boolean; account?: XhsAccountProfile; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const target = ctx.actorAccounts.find(a => a.id === accountId);
  if (!target) {
    return { ok: false, error: "找不到可切换的账号。" };
  }
  if (perspective.kind === "user") {
    switchActiveXhsUserAccount(perspective.ownerUserId, accountId);
    return { ok: true, account: target };
  }
  const priv = loadXhsCharacterPrivateBucket(perspective.characterId);
  saveXhsCharacterPrivateBucket(perspective.characterId, {
    ...priv,
    activeAccountId: accountId,
  });
  return { ok: true, account: target };
}

/**
 * 直接用角色卡基础资料在当前世界池建立角色公开主号（零 LLM 开销，不覆写已有档案）：
 * 供查角色手机时「角色尚未初始化小红书档案」的一键基础建档入口使用。
 */
export function ensureBasicCharacterAccountInWorld(params: {
  character: Character;
  worldviewId: string;
  observerOwnerUserId?: string;
}): { account: XhsAccountProfile; created: boolean } {
  const safeWorldId = normalizeWorldviewId(params.worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(params.observerOwnerUserId || "", safeWorldId);
  const existing = listCharacterAccountsInWorld(safeWorldId, params.character.id, accountsBucket);
  const mainExisting = existing.find(a => a.kind === "character_main") ?? existing[0];
  if (mainExisting) {
    return { account: mainExisting, created: false };
  }

  const now = new Date().toISOString();
  const id = `char_${params.character.id}_main`;
  const displayName = resolveCharacterXiaohongshuDisplayName(params.character) || params.character.name || "角色";
  const xhsId = generateUniqueXhsId(accountsBucket, undefined, `char:${params.character.id}:${displayName}`, id);
  const bioSeed = cleanMultiline(params.character.personality || params.character.persona, 80) || "记录一点日常。";
  const account: XhsAccountProfile = {
    id,
    xhsId,
    kind: "character_main",
    ownerUserId: params.observerOwnerUserId || "world",
    linkedCharacterId: params.character.id,
    nickname: cleanText(displayName, 40) || "角色",
    avatar: sanitizeAvatarSrc(params.character.avatar) || pickXhsDefaultAvatar(`char:${params.character.id}`),
    bio: bioSeed,
    gender: "未知",
    ipLocation: "未知",
    tags: [],
    followerCount: 120,
    followingCount: 18,
    likedAndSavedCount: 360,
    wealthLevel: 8,
    generationState: "manual",
    identityStrategy: "public_only",
    createdAt: now,
    updatedAt: now,
  };
  accountsBucket.accounts[id] = account;
  saveXhsAccountsBucketForWorld(safeWorldId, accountsBucket, {
    ownerUserId: params.observerOwnerUserId,
    characterId: params.character.id,
  });

  const priv = loadXhsCharacterPrivateBucket(params.character.id);
  if (!priv.activeAccountId) {
    saveXhsCharacterPrivateBucket(params.character.id, {
      ...priv,
      activeAccountId: id,
    });
  }
  return { account, created: true };
}

// ── 私有桶读写统一适配 ────────────────────────────────────────────────────────

type CommonPrivateFields = {
  feedHiddenNoteIds: string[];
  notifications: XiaohongshuNotification[];
  userInteractions: XiaohongshuUserInteractions & {
    likedCommentIds?: string[];
    dislikedCommentIds?: string[];
  };
  searchHistory?: string[];
  blockedAccountIds?: string[];
  blockedAtById?: Record<string, string>;
  leftFanGroupIds?: string[];
  viewedNoteIds?: string[];
  updatedAt: string;
};

function loadPrivateFields(ctx: ResolvedXhsPerspectiveContext): CommonPrivateFields {
  if (ctx.kind === "user" && ctx.perspective.kind === "user") {
    return loadXhsUserPrivateBucket(ctx.perspective.ownerUserId);
  }
  return loadXhsCharacterPrivateBucket(ctx.characterId!);
}

function updatePrivateFields(
  ctx: ResolvedXhsPerspectiveContext,
  updater: (prev: CommonPrivateFields) => CommonPrivateFields,
): CommonPrivateFields {
  if (ctx.kind === "user" && ctx.perspective.kind === "user") {
    const prev = loadXhsUserPrivateBucket(ctx.perspective.ownerUserId);
    const next = updater(prev) as XhsUserPrivateBucket;
    return saveXhsUserPrivateBucket(ctx.perspective.ownerUserId, {
      ...prev,
      ...next,
      ownerUserId: ctx.perspective.ownerUserId,
    });
  }
  const prev = loadXhsCharacterPrivateBucket(ctx.characterId!);
  const next = updater(prev) as XhsCharacterPrivateBucket;
  return saveXhsCharacterPrivateBucket(ctx.characterId!, {
    ...prev,
    ...next,
    characterId: ctx.characterId!,
  });
}

/** 向某个目标账号所属私有桶（真实用户或角色）定向投递通知 */
function pushNotificationToTargetAccount(
  accountsBucket: XhsAccountsBucket,
  targetAccountId: string | undefined,
  notification: XiaohongshuNotification,
  excludeActor?: { ownerUserId?: string; characterId?: string },
): void {
  if (!targetAccountId || !isRealWindow()) return;
  const targetAcc = accountsBucket.accounts[targetAccountId];
  if (targetAcc) {
    if ((targetAcc.kind === "user_main" || targetAcc.kind === "user_alt") && targetAcc.ownerUserId) {
      if (excludeActor?.ownerUserId && targetAcc.ownerUserId === excludeActor.ownerUserId) return;
      pushNotificationToOwnerPrivateBucket(targetAcc.ownerUserId, notification);
      return;
    }
    if (targetAcc.linkedCharacterId) {
      if (excludeActor?.characterId && targetAcc.linkedCharacterId === excludeActor.characterId) return;
      pushNotificationToCharacterPrivateBucket(targetAcc.linkedCharacterId, notification);
      return;
    }
  }
  const charMatch = /^char_(.+)_main$/.exec(targetAccountId) || /^char_ref:(.+)$/.exec(targetAccountId);
  if (charMatch?.[1]) {
    if (excludeActor?.characterId && charMatch[1] === excludeActor.characterId) return;
    pushNotificationToCharacterPrivateBucket(charMatch[1], notification);
  }
}

/** 通用判断：某目标账号是否拉黑了当前视角账号 */
function isPeerBlockingCurrentActor(
  ctx: ResolvedXhsPerspectiveContext,
  peerAccount: XhsAccountProfile | null | undefined,
): boolean {
  if (!peerAccount) return false;
  const actorCandidateIds = new Set<string>([ctx.activeAccountId, ...ctx.ownAccountIds]);
  if (ctx.kind === "user" && ctx.perspective.kind === "user") {
    actorCandidateIds.add(`u_${ctx.perspective.ownerUserId}_main`);
  }
  if (ctx.characterId) {
    actorCandidateIds.add(ctx.characterId);
    actorCandidateIds.add(`char_${ctx.characterId}_main`);
    actorCandidateIds.add(`char_ref:${ctx.characterId}`);
  }

  if ((peerAccount.kind === "user_main" || peerAccount.kind === "user_alt") && peerAccount.ownerUserId) {
    if (ctx.kind === "user" && ctx.perspective.kind === "user" && peerAccount.ownerUserId === ctx.perspective.ownerUserId) {
      return false;
    }
    const peerPriv = loadXhsUserPrivateBucket(peerAccount.ownerUserId);
    const blocked = new Set(peerPriv.blockedAccountIds ?? []);
    for (const id of actorCandidateIds) {
      if (blocked.has(id)) return true;
    }
  }
  if (peerAccount.linkedCharacterId) {
    if (ctx.characterId && peerAccount.linkedCharacterId === ctx.characterId) return false;
    const peerCharPriv = loadXhsCharacterPrivateBucket(peerAccount.linkedCharacterId);
    const blocked = new Set(peerCharPriv.blockedAccountIds ?? []);
    for (const id of actorCandidateIds) {
      if (blocked.has(id)) return true;
    }
  }
  return false;
}

// ── 视角化快照读取（供 UI / 查手机 / 反查手机统一渲染） ───────────────────────

function resolveAccountIdToLegacySocialEntry(
  accountId: string,
  followedAt: string,
  accountsBucket: XhsAccountsBucket,
  charactersList: Character[],
): XiaohongshuAccount | null {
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

export type XhsPerspectiveSnapshot = {
  context: ResolvedXhsPerspectiveContext;
  worldConfig: XhsWorldConfigBucket;
  accountsBucket: XhsAccountsBucket;
  contentBucket: XhsContentBucket;
  socialBucket: XhsSocialBucket;
  /** 角色浏览足迹（仅 character 视角有效，按最近浏览倒序） */
  viewedNoteIds: string[];
  /** 经过黑名单与帖子可见性双重过滤后的当前视角可见笔记 */
  visibleNotes: XhsNoteV2[];
  /** 当前视角（当前账号所属主体）发布的笔记 */
  ownNotes: XhsNoteV2[];
};

export function loadXhsPerspectiveSnapshot(
  perspective: XhsActorPerspective,
  options?: { characters?: Character[] },
): XhsPerspectiveSnapshot {
  const characters = options?.characters ?? loadCharacters();
  const worldviewId = resolvePerspectiveWorldviewId(perspective);
  const contextOwnerUserId = perspective.kind === "user" ? perspective.ownerUserId : perspective.observerOwnerUserId;
  const accountsBucket =
    perspective.kind === "user"
      ? loadXhsAccountsBucket(perspective.ownerUserId)
      : readXhsAccountsBucketRaw(contextOwnerUserId, worldviewId);
  const ctx = resolveXhsPerspectiveContext(perspective, { characters, accountsBucket });
  const worldConfig = loadXhsWorldConfig(worldviewId);
  const excludedCharSet = new Set(worldConfig.excludedCharacterIds);
  const priv = loadPrivateFields(ctx);

  // 1) 内容桶投影（按当前视角私有桶叠加赞/藏/评论赞踩态）
  const worldContent = readWorldContentRaw(worldviewId);
  const likedNoteSet = new Set(priv.userInteractions.likedNoteIds);
  const savedNoteSet = new Set(priv.userInteractions.savedNoteIds);
  const likedCommentSet = new Set(priv.userInteractions.likedCommentIds ?? []);
  const dislikedCommentSet = new Set(priv.userInteractions.dislikedCommentIds ?? []);
  const blockedSet = new Set(priv.blockedAccountIds ?? []);

  const projectedNotes: XhsNoteV2[] = worldContent.notes
    .filter((note) => {
      if (excludedCharSet.size === 0) return true;
      // 角色在排除名单内进入查手机时仍保留自己的帖子引用，他人被排除角色继续过滤
      const isSelfCharNote = ctx.characterId && (note.source === "character" && note.authorId === ctx.characterId || note.hiddenCharacterId === ctx.characterId);
      if (isSelfCharNote) return true;
      if (note.source === "character" && excludedCharSet.has(note.authorId)) return false;
      if (note.hiddenCharacterId && excludedCharSet.has(note.hiddenCharacterId)) return false;
      return true;
    })
    .map((note) => ({
      ...note,
      liked: likedNoteSet.has(note.id),
      saved: savedNoteSet.has(note.id),
      comments: (note.comments ?? [])
        .filter((c) => {
          if (excludedCharSet.size > 0 && c.authorType === "character" && excludedCharSet.has(c.authorId)) {
            if (!ctx.characterId || c.authorId !== ctx.characterId) return false;
          }
          return !isCommentBlockedBySet(c, blockedSet, accountsBucket);
        })
        .map((c) => ({
          ...c,
          liked: likedCommentSet.has(c.id),
          disliked: dislikedCommentSet.has(c.id),
        })),
    }));

  const contentBucket: XhsContentBucket = {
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
    updatedAt: worldContent.updatedAt > priv.updatedAt ? worldContent.updatedAt : priv.updatedAt,
  };

  // 2) 社交桶投影（关注边、私聊、粉丝群、黑名单全部按当前 activeAccountId 投影）
  const worldSocial = loadXhsWorldSocialRaw(worldviewId);
  const actorMatchIds = new Set<string>([ctx.activeAccountId]);
  if (ctx.kind === "character" && ctx.characterId && ctx.activeAccount?.kind !== "character_alt") {
    actorMatchIds.add(`char_${ctx.characterId}_main`);
    actorMatchIds.add(`char_ref:${ctx.characterId}`);
    actorMatchIds.add(ctx.characterId);
  }

  const following: XiaohongshuAccount[] = [];
  const followers: XiaohongshuAccount[] = [];
  const seenFollowing = new Set<string>();
  const seenFollowers = new Set<string>();

  for (const edge of worldSocial.followEdges) {
    if (actorMatchIds.has(edge.followerAccountId)) {
      const entry = resolveAccountIdToLegacySocialEntry(edge.followeeAccountId, edge.createdAt, accountsBucket, characters);
      if (!entry) continue;
      if (entry.type === "character" && excludedCharSet.has(entry.id)) continue;
      const key = `${entry.type}:${entry.id}`;
      if (!seenFollowing.has(key)) {
        seenFollowing.add(key);
        following.push(entry);
      }
    }
    if (actorMatchIds.has(edge.followeeAccountId)) {
      const entry = resolveAccountIdToLegacySocialEntry(edge.followerAccountId, edge.createdAt, accountsBucket, characters);
      if (!entry) continue;
      if (entry.type === "character" && excludedCharSet.has(entry.id)) continue;
      const key = `${entry.type}:${entry.id}`;
      if (!seenFollowers.has(key)) {
        seenFollowers.add(key);
        followers.push(entry);
      }
    }
  }

  const dmThreads: XhsDmThreadV2[] = [];
  for (const thread of worldSocial.dmThreads) {
    const participants = thread.participantAccountIds ?? [thread.ownerAccountId, thread.peerAccountId];
    const myParticipant =
      participants.find(id => id === ctx.activeAccountId)
      ?? participants.find(id => ctx.ownAccountIds.has(id));
    if (!myParticipant) continue;
    const projected = projectDmThreadForAccount(thread, myParticipant);
    if (!projected) continue;
    const peerAcc = accountsBucket.accounts[projected.peerAccountId];
    if (peerAcc?.linkedCharacterId && excludedCharSet.has(peerAcc.linkedCharacterId) && peerAcc.linkedCharacterId !== ctx.characterId) {
      continue;
    }
    dmThreads.push(projected);
  }
  dmThreads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const leftFanGroupSet = new Set(priv.leftFanGroupIds ?? []);
  const fanGroups: XhsFanGroupV2[] = worldSocial.fanGroups
    .filter((g) => {
      if (g.dissolved) return false;
      const ownerAcc = accountsBucket.accounts[g.ownerAccountId];
      if (ownerAcc?.linkedCharacterId && excludedCharSet.has(ownerAcc.linkedCharacterId) && ownerAcc.linkedCharacterId !== ctx.characterId) {
        return false;
      }
      const isMember =
        g.memberAccountIds.includes(ctx.activeAccountId)
        || g.ownerAccountId === ctx.activeAccountId
        || g.memberAccountIds.some(id => actorMatchIds.has(id))
        || actorMatchIds.has(g.ownerAccountId);
      if (leftFanGroupSet.has(g.id) && !isMember) return false;
      return true;
    })
    .map((g) => ({
      ...g,
      joined:
        g.memberAccountIds.includes(ctx.activeAccountId)
        || g.ownerAccountId === ctx.activeAccountId
        || g.memberAccountIds.some(id => actorMatchIds.has(id))
        || actorMatchIds.has(g.ownerAccountId),
    }));

  const socialBucket: XhsSocialBucket = {
    socialGraph: { following, followers } as XiaohongshuSocialGraph,
    dmThreads,
    fanGroups,
    blockedAccountIds: priv.blockedAccountIds ?? [],
    blockedAtById: priv.blockedAtById ?? {},
    updatedAt: worldSocial.updatedAt > priv.updatedAt ? worldSocial.updatedAt : priv.updatedAt,
  };

  // 3) 过滤当前视角可见笔记与自己发布的笔记
  const visibleNotes = projectedNotes.filter(
    note =>
      !isNoteBlockedBySet(note, blockedSet, accountsBucket)
      && canAccountViewNote(worldviewId, note, ctx.viewerSpec),
  );

  const ownNotes = projectedNotes
    .filter(note => isNoteAuthoredByPerspective(ctx, note, accountsBucket))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    context: ctx,
    worldConfig,
    accountsBucket,
    contentBucket,
    socialBucket,
    viewedNoteIds: priv.viewedNoteIds ?? [],
    visibleNotes,
    ownNotes,
  };
}

// ── 归属与删帖/删评鉴权（双视角统一） ─────────────────────────────────────────

export function isNoteAuthoredByPerspective(
  ctx: ResolvedXhsPerspectiveContext,
  note: XhsNoteV2 | XiaohongshuNote,
  accountsBucket?: XhsAccountsBucket,
): boolean {
  if (!note) return false;
  const v2 = note as XhsNoteV2;
  if (ctx.kind === "user" && ctx.perspective.kind === "user") {
    if (note.source !== "user") return false;
    const accId = v2.authorAccountId;
    if (!accId) return true;
    if (ctx.ownAccountIds.has(accId)) return true;
    const acc = accountsBucket?.accounts[accId];
    return Boolean(acc && isOwnXhsAccountForUser(acc, ctx.perspective.ownerUserId));
  }
  if (ctx.characterId) {
    if (v2.authorAccountId && ctx.ownAccountIds.has(v2.authorAccountId)) return true;
    if (note.source === "character" && note.authorId === ctx.characterId) return true;
    if (v2.hiddenCharacterId && v2.hiddenCharacterId === ctx.characterId) return true;
  }
  return false;
}

export function isCommentAuthoredByPerspective(
  ctx: ResolvedXhsPerspectiveContext,
  comment: XiaohongshuComment,
  accountsBucket?: XhsAccountsBucket,
): boolean {
  if (!comment) return false;
  if (ctx.kind === "user" && ctx.perspective.kind === "user") {
    if (comment.authorType !== "user") return false;
    if (!comment.authorAccountId) return true;
    if (ctx.ownAccountIds.has(comment.authorAccountId)) return true;
    const acc = accountsBucket?.accounts[comment.authorAccountId];
    return Boolean(acc && isOwnXhsAccountForUser(acc, ctx.perspective.ownerUserId));
  }
  if (ctx.characterId) {
    if (comment.authorAccountId && ctx.ownAccountIds.has(comment.authorAccountId)) return true;
    if (comment.authorType === "character" && comment.authorId === ctx.characterId) return true;
  }
  return false;
}

export function canActorDeleteNoteForPerspective(
  perspective: XhsActorPerspective,
  note: XhsNoteV2 | XiaohongshuNote,
): boolean {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  return isNoteAuthoredByPerspective(ctx, note, accountsBucket);
}

export function canActorDeleteCommentForPerspective(
  perspective: XhsActorPerspective,
  note: XhsNoteV2 | XiaohongshuNote,
  comment: XiaohongshuComment,
): boolean {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  // 1) 作为笔记作者可删自己帖子下任意评论
  if (isNoteAuthoredByPerspective(ctx, note, accountsBucket)) return true;
  // 2) 本人可删自己发出的评论
  return isCommentAuthoredByPerspective(ctx, comment, accountsBucket);
}

// ── 写操作 1：手动编辑资料（用户/角色通用，支持大号与马甲，绝非仅一键重生） ─────

export type XhsAccountProfileEditPatch = Partial<
  Pick<
    XhsAccountProfile,
    "nickname" | "xhsId" | "avatar" | "avatarAssetId" | "coverImageAssetId" | "bio" | "gender" | "ipLocation"
  >
>;

export function updateActorAccountProfileForPerspective(
  perspective: XhsActorPerspective,
  patch: XhsAccountProfileEditPatch,
  explicitAccountId?: string,
): { ok: boolean; account?: XhsAccountProfile; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const targetAccountId = explicitAccountId || ctx.activeAccountId;

  if (ctx.kind === "user" && ctx.perspective.kind === "user") {
    return updateXhsUserAccountProfile(ctx.perspective.ownerUserId, targetAccountId, patch);
  }

  if (ctx.isCharacterExcluded) {
    return { ok: false, error: "该角色当前未参与本世界，请先将其加入当前世界。" };
  }

  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const current = accountsBucket.accounts[targetAccountId];
  if (!current || current.linkedCharacterId !== ctx.characterId) {
    return { ok: false, error: "角色尚未建立该小红书账号，请先初始化档案。" };
  }

  let nextXhsId = current.xhsId;
  if (patch.xhsId !== undefined && patch.xhsId.trim() !== current.xhsId) {
    const cleaned = normalizeXhsIdInput(patch.xhsId);
    if (!isValidXhsId(cleaned)) {
      return { ok: false, error: "小红书号需为 4~24 位字母、数字或下划线。" };
    }
    const existingOwner = accountsBucket.xhsIdIndex[cleaned.toLowerCase()];
    if (existingOwner && existingOwner !== targetAccountId) {
      return { ok: false, error: `小红书号「${cleaned}」已被占用，请换一个。` };
    }
    nextXhsId = cleaned;
  }

  const nextAvatar =
    patch.avatar !== undefined ? (sanitizeAvatarSrc(patch.avatar) || current.avatar) : current.avatar;
  const nextAvatarAssetId =
    patch.avatarAssetId !== undefined
      ? (cleanText(patch.avatarAssetId, 160) || undefined)
      : current.avatarAssetId;
  const nextCoverAssetId =
    patch.coverImageAssetId !== undefined
      ? (cleanText(patch.coverImageAssetId, 160) || undefined)
      : current.coverImageAssetId;

  const updated: XhsAccountProfile = {
    ...current,
    nickname: patch.nickname !== undefined ? (cleanText(patch.nickname, 40) || current.nickname) : current.nickname,
    xhsId: nextXhsId,
    avatar: nextAvatar,
    avatarAssetId: nextAvatarAssetId,
    coverImageAssetId: nextCoverAssetId,
    bio: patch.bio !== undefined ? cleanMultiline(patch.bio, 160) : current.bio,
    gender: patch.gender !== undefined ? (cleanText(patch.gender, 16) || current.gender) : current.gender,
    ipLocation: patch.ipLocation !== undefined ? (cleanText(patch.ipLocation, 30) || current.ipLocation) : current.ipLocation,
    updatedAt: new Date().toISOString(),
  };

  accountsBucket.accounts[targetAccountId] = updated;
  saveXhsAccountsBucketForWorld(ctx.worldviewId, accountsBucket, {
    ownerUserId: ctx.contextOwnerUserId,
    characterId: ctx.characterId,
  });

  // 同步更新该账号已发笔记上的 authorName / authorXhsId，保持全站展示一致
  if (updated.nickname !== current.nickname || updated.xhsId !== current.xhsId) {
    const worldContent = readWorldContentRaw(ctx.worldviewId);
    let notesDirty = false;
    const nextNotes = worldContent.notes.map((n) => {
      if (n.authorAccountId !== targetAccountId) return n;
      notesDirty = true;
      return {
        ...n,
        authorName: updated.nickname,
        authorXhsId: updated.xhsId,
      };
    });
    if (notesDirty && isRealWindow()) {
      kvSet(
        worldBucketKey(ctx.worldviewId, "content"),
        JSON.stringify({
          ...worldContent,
          notes: nextNotes,
          updatedAt: updated.updatedAt,
        }),
      );
      emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
        scope: "world",
        worldviewId: ctx.worldviewId,
        characterId: ctx.characterId,
      });
    }
  }

  return { ok: true, account: updated };
}

// ── 写操作 2：发布图文笔记或视频笔记（含逐帧与 AI 分镜 + 精细权限） ───────────

export type PublishNoteForPerspectiveInput = {
  type?: "post" | "video";
  title: string;
  body: string;
  tags?: string[];
  postInput?: XiaohongshuUserPostInput;
  videoScript?: XhsTextVideoScript;
  videoDescription?: string;
  coverImageAssetId?: string;
  coverIcon?: string;
  tone?: XiaohongshuTone;
  feedScope?: "discover" | "nearby";
  visibility?: XhsNoteVisibility;
  commentPermission?: XhsNoteCommentPermission;
};

export function publishNoteForPerspective(
  perspective: XhsActorPerspective,
  input: PublishNoteForPerspectiveInput,
): { ok: boolean; note?: XhsNoteV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) {
    return { ok: false, error: "该角色当前未参与本世界，无法在共享世界发帖。" };
  }
  const activeAcc = ctx.activeAccount;
  if (!activeAcc) {
    return { ok: false, error: ctx.kind === "character" ? "角色尚未建立小红书账号，请先初始化档案。" : "请先注册小红书账号。" };
  }

  const noteType = input.type === "video" || input.videoScript ? "video" : "post";
  const cleanTitle = cleanText(input.title, 60);
  const cleanBody = cleanMultiline(input.body, 2000);
  if (!cleanTitle && !cleanBody && !input.videoScript) {
    return { ok: false, error: "请输入笔记标题或正文内容。" };
  }

  const now = new Date().toISOString();
  const isMaskedAlt = Boolean(ctx.kind === "character" && activeAcc.kind === "character_alt");
  const source: XiaohongshuAuthorType =
    ctx.kind === "user"
      ? "user"
      : isMaskedAlt
        ? "npc"
        : "character";
  const authorId =
    ctx.kind === "user"
      ? activeAcc.id
      : isMaskedAlt
        ? activeAcc.id
        : ctx.characterId!;

  const rawImages = input.postInput?.images ?? (input.postInput?.image?.assetId ? [input.postInput.image] : []);
  const imageAssetIds = rawImages.map(img => img.assetId).filter((id): id is string => Boolean(id));
  const primaryImage = rawImages[0] ?? input.postInput?.image;
  const coverAssetId = input.coverImageAssetId || primaryImage?.assetId;
  const tags = Array.from(
    new Set((input.tags ?? input.postInput?.tags ?? []).map(t => cleanText(t.replace(/^#+/, ""), 18)).filter(Boolean)),
  ).slice(0, 6);

  const normalizedVisibility: XhsNoteVisibility | undefined = input.visibility
    ? {
        mode: input.visibility.mode,
        ...(input.visibility.mode === "allow_list" || input.visibility.mode === "deny_list"
          ? { accountIds: Array.from(new Set((input.visibility.accountIds ?? []).filter(Boolean))) }
          : {}),
      }
    : undefined;

  const videoDesc =
    cleanMultiline(
      input.videoDescription
      || (input.videoScript?.scenes?.length
        ? input.videoScript.scenes.map(s => s.visualDesc || s.subtitle).filter(Boolean).join(" / ")
        : ""),
      400,
    ) || undefined;

  const note: XhsNoteV2 = {
    id: makeId(ctx.kind === "user" ? "xhs_user_note" : `xhs_char_note_${ctx.characterId}`),
    type: noteType,
    feedScope: input.feedScope ?? "discover",
    source,
    authorId,
    authorAccountId: activeAcc.id,
    authorXhsId: activeAcc.xhsId,
    ...(isMaskedAlt && ctx.characterId ? { hiddenCharacterId: ctx.characterId } : {}),
    authorName: activeAcc.nickname,
    title: cleanTitle || cleanBody.slice(0, 24) || (noteType === "video" ? "新的视频笔记" : "新的笔记"),
    body: cleanBody,
    ...(noteType === "video" && videoDesc ? { videoDescription: videoDesc } : {}),
    ...(noteType === "video" && input.videoScript ? { videoScript: input.videoScript } : {}),
    coverIcon: input.coverIcon || (noteType === "video" ? "▶" : "✦"),
    tone: input.tone || "ivory",
    tags,
    likeCount: 0,
    saveCount: 0,
    commentCount: 0,
    liked: false,
    saved: false,
    recentLikeNames: [],
    recentSaveNames: [],
    comments: [],
    ...(coverAssetId ? { imageAssetId: coverAssetId } : {}),
    ...(imageAssetIds.length > 0 ? { imageAssetIds } : {}),
    ...(primaryImage?.description ? { imageDescription: cleanMultiline(primaryImage.description, 320) } : {}),
    ...(primaryImage?.width ? { imageWidth: primaryImage.width } : {}),
    ...(primaryImage?.height ? { imageHeight: primaryImage.height } : {}),
    ...(normalizedVisibility ? { visibility: normalizedVisibility } : {}),
    ...(input.commentPermission ? { commentPermission: input.commentPermission } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const worldContent = readWorldContentRaw(ctx.worldviewId);
  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: [note, ...worldContent.notes],
        updatedAt: now,
      }),
    );
    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }

  return { ok: true, note };
}

// ── 写操作 3：赞/藏、评论、删评、删帖、改帖权限 ──────────────────────────────

export function toggleNoteLikeForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
): { ok: boolean; liked: boolean; likeCount: number; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, liked: false, likeCount: 0, error: "该角色当前未参与本世界。" };

  const worldContent = readWorldContentRaw(ctx.worldviewId);
  const target = worldContent.notes.find(n => n.id === noteId);
  if (!target) return { ok: false, liked: false, likeCount: 0, error: "找不到该篇笔记。" };
  if (!canAccountViewNote(ctx.worldviewId, target, ctx.viewerSpec)) {
    return { ok: false, liked: false, likeCount: 0, error: "你暂无权限查看该笔记。" };
  }

  const priv = loadPrivateFields(ctx);
  const wasLiked = priv.userInteractions.likedNoteIds.includes(noteId);
  const nextLiked = !wasLiked;
  const actorName = ctx.activeAccount?.nickname || ctx.character?.name || "小红薯用户";
  const nextCount = Math.max(0, (target.likeCount || 0) + (nextLiked ? 1 : -1));
  const nextRecent = nextLiked
    ? Array.from(new Set([actorName, ...(target.recentLikeNames ?? [])])).slice(0, 2)
    : (target.recentLikeNames ?? []).filter(name => name !== actorName);
  const now = new Date().toISOString();

  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: worldContent.notes.map(n =>
          n.id === noteId ? { ...n, likeCount: nextCount, recentLikeNames: nextRecent, updatedAt: now } : n,
        ),
        updatedAt: now,
      }),
    );
    updatePrivateFields(ctx, prev => ({
      ...prev,
      ...(ctx.kind === "character"
        ? { viewedNoteIds: [noteId, ...(prev.viewedNoteIds ?? []).filter(id => id !== noteId)].slice(0, 120) }
        : {}),
      userInteractions: {
        ...prev.userInteractions,
        likedNoteIds: nextLiked
          ? [noteId, ...prev.userInteractions.likedNoteIds.filter(id => id !== noteId)]
          : prev.userInteractions.likedNoteIds.filter(id => id !== noteId),
      },
    }));

    if (nextLiked) {
      const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
      const targetAuthorAccId = target.authorAccountId || (target.source === "character" ? `char_${target.authorId}_main` : target.authorId);
      pushNotificationToTargetAccount(
        accountsBucket,
        targetAuthorAccId,
        {
          id: makeId("xhs_notice_like"),
          type: "like",
          noteId: target.id,
          actorAccountId: ctx.activeAccountId,
          actorName,
          text: `${actorName} 赞了你的笔记`,
          count: 1,
          thumbnailText: target.title,
          unread: true,
          createdAt: now,
        },
        {
          ownerUserId: ctx.kind === "user" && ctx.perspective.kind === "user" ? ctx.perspective.ownerUserId : undefined,
          characterId: ctx.characterId,
        },
      );
    }

    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }

  return { ok: true, liked: nextLiked, likeCount: nextCount };
}

export function toggleNoteSaveForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
): { ok: boolean; saved: boolean; saveCount: number; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, saved: false, saveCount: 0, error: "该角色当前未参与本世界。" };

  const worldContent = readWorldContentRaw(ctx.worldviewId);
  const target = worldContent.notes.find(n => n.id === noteId);
  if (!target) return { ok: false, saved: false, saveCount: 0, error: "找不到该篇笔记。" };
  if (!canAccountViewNote(ctx.worldviewId, target, ctx.viewerSpec)) {
    return { ok: false, saved: false, saveCount: 0, error: "你暂无权限查看该笔记。" };
  }

  const priv = loadPrivateFields(ctx);
  const wasSaved = priv.userInteractions.savedNoteIds.includes(noteId);
  const nextSaved = !wasSaved;
  const actorName = ctx.activeAccount?.nickname || ctx.character?.name || "小红薯用户";
  const nextCount = Math.max(0, (target.saveCount || 0) + (nextSaved ? 1 : -1));
  const nextRecent = nextSaved
    ? Array.from(new Set([actorName, ...(target.recentSaveNames ?? [])])).slice(0, 2)
    : (target.recentSaveNames ?? []).filter(name => name !== actorName);
  const now = new Date().toISOString();

  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: worldContent.notes.map(n =>
          n.id === noteId ? { ...n, saveCount: nextCount, recentSaveNames: nextRecent, updatedAt: now } : n,
        ),
        updatedAt: now,
      }),
    );
    updatePrivateFields(ctx, prev => ({
      ...prev,
      ...(ctx.kind === "character"
        ? { viewedNoteIds: [noteId, ...(prev.viewedNoteIds ?? []).filter(id => id !== noteId)].slice(0, 120) }
        : {}),
      userInteractions: {
        ...prev.userInteractions,
        savedNoteIds: nextSaved
          ? [noteId, ...prev.userInteractions.savedNoteIds.filter(id => id !== noteId)]
          : prev.userInteractions.savedNoteIds.filter(id => id !== noteId),
      },
    }));

    if (nextSaved) {
      const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
      const targetAuthorAccId = target.authorAccountId || (target.source === "character" ? `char_${target.authorId}_main` : target.authorId);
      pushNotificationToTargetAccount(
        accountsBucket,
        targetAuthorAccId,
        {
          id: makeId("xhs_notice_save"),
          type: "save",
          noteId: target.id,
          actorAccountId: ctx.activeAccountId,
          actorName,
          text: `${actorName} 收藏了你的笔记`,
          count: 1,
          thumbnailText: target.title,
          unread: true,
          createdAt: now,
        },
        {
          ownerUserId: ctx.kind === "user" && ctx.perspective.kind === "user" ? ctx.perspective.ownerUserId : undefined,
          characterId: ctx.characterId,
        },
      );
    }

    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }

  return { ok: true, saved: nextSaved, saveCount: nextCount };
}

export function toggleCommentVoteForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
  commentId: string,
  vote: "like" | "dislike",
): { ok: boolean; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldContent = readWorldContentRaw(ctx.worldviewId);
  const targetNote = worldContent.notes.find(n => n.id === noteId);
  if (!targetNote) return { ok: false, error: "找不到该篇笔记。" };
  const targetComment = targetNote.comments.find(c => c.id === commentId);
  if (!targetComment) return { ok: false, error: "找不到该条评论。" };

  const priv = loadPrivateFields(ctx);
  const likedSet = new Set(priv.userInteractions.likedCommentIds ?? []);
  const dislikedSet = new Set(priv.userInteractions.dislikedCommentIds ?? []);
  const wasLiked = likedSet.has(commentId);
  const wasDisliked = dislikedSet.has(commentId);

  let likeDelta = 0;
  let dislikeDelta = 0;
  if (vote === "like") {
    if (wasLiked) {
      likedSet.delete(commentId);
      likeDelta = -1;
    } else {
      likedSet.add(commentId);
      likeDelta = 1;
      if (wasDisliked) {
        dislikedSet.delete(commentId);
        dislikeDelta = -1;
      }
    }
  } else {
    if (wasDisliked) {
      dislikedSet.delete(commentId);
      dislikeDelta = -1;
    } else {
      dislikedSet.add(commentId);
      dislikeDelta = 1;
      if (wasLiked) {
        likedSet.delete(commentId);
        likeDelta = -1;
      }
    }
  }

  const now = new Date().toISOString();
  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: worldContent.notes.map((n) => {
          if (n.id !== noteId) return n;
          return {
            ...n,
            comments: n.comments.map(c =>
              c.id === commentId
                ? {
                    ...c,
                    likeCount: Math.max(0, (c.likeCount || 0) + likeDelta),
                    dislikeCount: Math.max(0, (c.dislikeCount || 0) + dislikeDelta),
                  }
                : c,
            ),
          };
        }),
        updatedAt: now,
      }),
    );
    updatePrivateFields(ctx, prev => ({
      ...prev,
      userInteractions: {
        ...prev.userInteractions,
        likedCommentIds: Array.from(likedSet),
        dislikedCommentIds: Array.from(dislikedSet),
      },
    }));
    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }
  return { ok: true };
}

export function addCommentForPerspective(
  perspective: XhsActorPerspective,
  input: {
    noteId: string;
    text: string;
    stickerName?: string;
    stickerUrl?: string;
    replyTo?: string;
    replyToCommentId?: string;
  },
): { ok: boolean; comment?: XiaohongshuComment; note?: XhsNoteV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, error: "该角色当前未参与本世界。" };
  const activeAcc = ctx.activeAccount;
  if (!activeAcc) return { ok: false, error: "当前视角尚未建立小红书账号。" };

  const cleanBody = cleanMultiline(input.text, 600);
  if (!cleanBody && !input.stickerName && !input.stickerUrl) {
    return { ok: false, error: "评论内容不能为空。" };
  }

  const worldContent = readWorldContentRaw(ctx.worldviewId);
  const targetNote = worldContent.notes.find(n => n.id === input.noteId);
  if (!targetNote) return { ok: false, error: "找不到对应笔记。" };

  // 双端帖子与评论权限硬拦截
  const blockReason = getNoteCommentBlockReason(ctx.worldviewId, targetNote, ctx.viewerSpec);
  if (blockReason) return { ok: false, error: blockReason };

  const now = new Date().toISOString();
  const isMaskedAlt = Boolean(ctx.kind === "character" && activeAcc.kind === "character_alt");
  const authorType: XiaohongshuAuthorType =
    ctx.kind === "user"
      ? "user"
      : isMaskedAlt
        ? "npc"
        : "character";
  const authorId =
    ctx.kind === "user"
      ? activeAcc.id
      : isMaskedAlt
        ? activeAcc.id
        : ctx.characterId!;

  const replyTargetComment = input.replyToCommentId
    ? targetNote.comments.find(c => c.id === input.replyToCommentId) ?? null
    : null;

  const comment: XiaohongshuComment = {
    id: makeId("xhs_comment"),
    noteId: targetNote.id,
    authorType,
    authorId,
    authorAccountId: activeAcc.id,
    authorName: activeAcc.nickname,
    text: cleanBody,
    ...(input.stickerName ? { stickerName: cleanText(input.stickerName, 40) } : {}),
    ...(input.stickerUrl ? { stickerUrl: cleanText(input.stickerUrl, 1200) } : {}),
    ...(input.replyTo || replyTargetComment?.authorName
      ? { replyTo: cleanText(input.replyTo || replyTargetComment?.authorName, 60) }
      : {}),
    ...(input.replyToCommentId ? { replyToCommentId: input.replyToCommentId } : {}),
    likeCount: 0,
    dislikeCount: 0,
    liked: false,
    disliked: false,
    createdAt: now,
  };

  const updatedNote: XhsNoteV2 = {
    ...targetNote,
    comments: [...targetNote.comments, comment],
    commentCount: (targetNote.commentCount || 0) + 1,
    updatedAt: now,
  };

  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: worldContent.notes.map(n => (n.id === targetNote.id ? updatedNote : n)),
        updatedAt: now,
      }),
    );
    updatePrivateFields(ctx, prev => ({
      ...prev,
      ...(ctx.kind === "character"
        ? { viewedNoteIds: [targetNote.id, ...(prev.viewedNoteIds ?? []).filter(id => id !== targetNote.id)].slice(0, 120) }
        : {}),
      userInteractions: {
        ...prev.userInteractions,
        commentedNoteIds: [
          targetNote.id,
          ...prev.userInteractions.commentedNoteIds.filter(id => id !== targetNote.id),
        ],
      },
    }));

    const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
    const excludeActor = {
      ownerUserId: ctx.kind === "user" && ctx.perspective.kind === "user" ? ctx.perspective.ownerUserId : undefined,
      characterId: ctx.characterId,
    };
    // 通知笔记作者
    const targetNoteAuthorAccId =
      targetNote.authorAccountId
      || (targetNote.source === "character" ? `char_${targetNote.authorId}_main` : targetNote.authorId);
    pushNotificationToTargetAccount(
      accountsBucket,
      targetNoteAuthorAccId,
      {
        id: makeId("xhs_notice_comment"),
        type: "comment",
        noteId: targetNote.id,
        actorAccountId: activeAcc.id,
        actorName: activeAcc.nickname,
        text: cleanBody || `[表情 ${input.stickerName || ""}]`,
        thumbnailText: targetNote.title,
        unread: true,
        createdAt: now,
      },
      excludeActor,
    );
    // 若回复了另一位评论者，同时通知被回复者
    if (replyTargetComment) {
      const replyTargetAccId =
        replyTargetComment.authorAccountId
        || (replyTargetComment.authorType === "character" ? `char_${replyTargetComment.authorId}_main` : replyTargetComment.authorId);
      if (replyTargetAccId && replyTargetAccId !== targetNoteAuthorAccId) {
        pushNotificationToTargetAccount(
          accountsBucket,
          replyTargetAccId,
          {
            id: makeId("xhs_notice_reply"),
            type: "comment",
            noteId: targetNote.id,
            actorAccountId: activeAcc.id,
            actorName: activeAcc.nickname,
            text: `回复了你：${cleanBody || `[表情 ${input.stickerName || ""}]`}`,
            thumbnailText: targetNote.title,
            unread: true,
            createdAt: now,
          },
          excludeActor,
        );
      }
    }

    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }

  return { ok: true, comment, note: updatedNote };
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

export function deleteCommentForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
  commentId: string,
): { ok: boolean; deletedIds?: string[]; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldContent = readWorldContentRaw(ctx.worldviewId);
  const targetNote = worldContent.notes.find(n => n.id === noteId);
  if (!targetNote) return { ok: false, error: "找不到对应笔记。" };
  const targetComment = targetNote.comments.find(c => c.id === commentId);
  if (!targetComment) return { ok: false, error: "找不到该条评论。" };

  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const canDelete =
    isNoteAuthoredByPerspective(ctx, targetNote, accountsBucket)
    || isCommentAuthoredByPerspective(ctx, targetComment, accountsBucket);
  if (!canDelete) {
    return { ok: false, error: "仅评论本人或笔记作者可删除该条评论。" };
  }

  const deletedSet = collectCommentSubtreeIds(targetNote.comments, commentId);
  deletedSet.forEach(id => deleteXiaohongshuProjectionEventForComment(id));

  const now = new Date().toISOString();
  const remainingComments = targetNote.comments.filter(c => !deletedSet.has(c.id));
  const updatedNote: XhsNoteV2 = {
    ...targetNote,
    comments: remainingComments,
    commentCount: Math.max(0, (targetNote.commentCount || 0) - deletedSet.size),
    updatedAt: now,
  };

  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: worldContent.notes.map(n => (n.id === noteId ? updatedNote : n)),
        updatedAt: now,
      }),
    );
    const stillHasMyComment = remainingComments.some(c => isCommentAuthoredByPerspective(ctx, c, accountsBucket));
    if (!stillHasMyComment) {
      updatePrivateFields(ctx, prev => ({
        ...prev,
        userInteractions: {
          ...prev.userInteractions,
          commentedNoteIds: prev.userInteractions.commentedNoteIds.filter(id => id !== noteId),
        },
      }));
    }
    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }

  return { ok: true, deletedIds: Array.from(deletedSet) };
}

export function deleteNoteForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
): { ok: boolean; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldContent = readWorldContentRaw(ctx.worldviewId);
  const targetNote = worldContent.notes.find(n => n.id === noteId);
  if (!targetNote) return { ok: false, error: "找不到该篇笔记。" };
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  if (!isNoteAuthoredByPerspective(ctx, targetNote, accountsBucket)) {
    return { ok: false, error: "仅博主本人可删除该篇笔记。" };
  }

  deleteXiaohongshuProjectionEventsForNote(noteId);

  const now = new Date().toISOString();
  const nextNotes = worldContent.notes.filter(n => n.id !== noteId);
  const nextTrends = worldContent.hotTrends.map(t => ({
    ...t,
    relatedNoteIds: t.relatedNoteIds.filter(id => id !== noteId),
  }));

  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        notes: nextNotes,
        hotTrends: nextTrends,
        updatedAt: now,
      }),
    );
    updatePrivateFields(ctx, prev => ({
      ...prev,
      feedHiddenNoteIds: prev.feedHiddenNoteIds.filter(id => id !== noteId),
      notifications: prev.notifications.filter(n => n.noteId !== noteId),
      viewedNoteIds: (prev.viewedNoteIds ?? []).filter(id => id !== noteId),
      userInteractions: {
        ...prev.userInteractions,
        likedNoteIds: prev.userInteractions.likedNoteIds.filter(id => id !== noteId),
        savedNoteIds: prev.userInteractions.savedNoteIds.filter(id => id !== noteId),
        commentedNoteIds: prev.userInteractions.commentedNoteIds.filter(id => id !== noteId),
      },
    }));
    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }

  return { ok: true };
}

export function updateNotePermissionsForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
  patch: { visibility?: XhsNoteVisibility; commentPermission?: XhsNoteCommentPermission },
): { ok: boolean; note?: XhsNoteV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldContent = readWorldContentRaw(ctx.worldviewId);
  const targetNote = worldContent.notes.find(n => n.id === noteId);
  if (!targetNote) return { ok: false, error: "找不到该篇笔记。" };
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  if (!isNoteAuthoredByPerspective(ctx, targetNote, accountsBucket)) {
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
    : targetNote.visibility;
  const updated: XhsNoteV2 = {
    ...targetNote,
    ...(nextVisibility ? { visibility: nextVisibility } : {}),
    ...(patch.commentPermission ? { commentPermission: patch.commentPermission } : {}),
    updatedAt: now,
  };
  if (isRealWindow()) {
    kvSet(
      worldBucketKey(ctx.worldviewId, "content"),
      JSON.stringify({
        ...worldContent,
        notes: worldContent.notes.map(n => (n.id === noteId ? updated : n)),
        updatedAt: now,
      }),
    );
    emitXhsV2Updated(ctx.contextOwnerUserId, "content", {
      scope: "world",
      worldviewId: ctx.worldviewId,
      characterId: ctx.characterId,
    });
  }
  return { ok: true, note: updated };
}

// ── 写操作 4：私聊（创建/发消息/标已读/删单条/删整条会话） ────────────────────

export function getOrCreateDmThreadForPerspective(
  perspective: XhsActorPerspective,
  peerAccountId: string,
): { ok: boolean; thread?: XhsDmThreadV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, error: "该角色当前未参与本世界。" };
  const activeAccId = ctx.activeAccountId;
  if (!peerAccountId || peerAccountId === activeAccId) {
    return { ok: false, error: "不能给自己发送私信。" };
  }

  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const existing = worldSocial.dmThreads.find(t => dmThreadMatchesPair(t, activeAccId, peerAccountId));
  if (existing) {
    if (existing.deletedForAccountIds?.includes(activeAccId)) {
      const restored: XhsDmThreadV2 = {
        ...existing,
        deletedForAccountIds: existing.deletedForAccountIds.filter(id => id !== activeAccId),
        updatedAt: new Date().toISOString(),
      };
      saveXhsWorldSocialRaw(ctx.worldviewId, {
        ...worldSocial,
        dmThreads: [restored, ...worldSocial.dmThreads.filter(t => t.id !== existing.id)],
      });
      return { ok: true, thread: projectDmThreadForAccount(restored, activeAccId) ?? restored };
    }
    return { ok: true, thread: projectDmThreadForAccount(existing, activeAccId) ?? existing };
  }

  const now = new Date().toISOString();
  const pair = makeCanonicalDmPair(activeAccId, peerAccountId);
  const thread: XhsDmThreadV2 = {
    id: makeId("xhs_dm"),
    ownerAccountId: activeAccId,
    peerAccountId,
    participantAccountIds: pair,
    peerHasReplied: false,
    userSentBeforeReplyCount: 0,
    messages: [],
    unreadCount: 0,
    unreadByAccountId: { [activeAccId]: 0, [peerAccountId]: 0 },
    allowAiAutoReply: false,
    updatedAt: now,
  };
  saveXhsWorldSocialRaw(ctx.worldviewId, {
    ...worldSocial,
    dmThreads: [thread, ...worldSocial.dmThreads],
  });
  return { ok: true, thread: projectDmThreadForAccount(thread, activeAccId) ?? thread };
}

export function evaluateDmSendPermissionForPerspective(
  perspective: XhsActorPerspective,
  thread: XhsDmThreadV2,
  peerAccount: XhsAccountProfile | null,
): {
  canSend: boolean;
  reason?: "blocked" | "limit_one_before_reply";
  hintText?: string;
} {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const priv = loadPrivateFields(ctx);
  if ((priv.blockedAccountIds ?? []).includes(thread.peerAccountId)) {
    return {
      canSend: false,
      reason: "blocked",
      hintText: "已拉黑该用户，解除拉黑后才能继续私信。",
    };
  }
  if (isPeerBlockingCurrentActor(ctx, peerAccount)) {
    return {
      canSend: false,
      reason: "blocked",
      hintText: "对方已将当前账号拉黑，无法发送私信。",
    };
  }

  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const actorIds = new Set<string>([ctx.activeAccountId]);
  if (ctx.characterId && ctx.activeAccount?.kind !== "character_alt") {
    actorIds.add(`char_${ctx.characterId}_main`);
    actorIds.add(`char_ref:${ctx.characterId}`);
  }
  const peerIds = new Set<string>([thread.peerAccountId]);
  if (peerAccount?.linkedCharacterId && peerAccount.kind === "character_main") {
    peerIds.add(`char_${peerAccount.linkedCharacterId}_main`);
    peerIds.add(`char_ref:${peerAccount.linkedCharacterId}`);
  }
  const peerFollowsActor = worldSocial.followEdges.some(
    e => peerIds.has(e.followerAccountId) && actorIds.has(e.followeeAccountId),
  );
  const actorFollowsPeer = worldSocial.followEdges.some(
    e => actorIds.has(e.followerAccountId) && peerIds.has(e.followeeAccountId),
  );

  if (peerFollowsActor || (peerFollowsActor && actorFollowsPeer) || thread.peerHasReplied) {
    return { canSend: true };
  }
  // 如果当前视角不是单方首次搭讪（已有对方消息），直接放行
  if (thread.messages.some(m => !m.recalled && m.senderAccountId !== ctx.activeAccountId)) {
    return { canSend: true };
  }
  const ownSentCount = thread.messages.filter(m => !m.recalled && m.senderAccountId === ctx.activeAccountId).length;
  if (ownSentCount >= 1) {
    return {
      canSend: false,
      reason: "limit_one_before_reply",
      hintText: "对方回复或回关前，最多只能发送 1 条消息。",
    };
  }
  return { canSend: true };
}

export function markDmThreadReadForPerspective(
  perspective: XhsActorPerspective,
  threadId: string,
): void {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const activeAccId = ctx.activeAccountId;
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
  if (changed) {
    saveXhsWorldSocialRaw(ctx.worldviewId, { ...worldSocial, dmThreads: nextThreads });
  }
}

export function sendDmMessageForPerspective(
  perspective: XhsActorPerspective,
  threadId: string,
  input: {
    text: string;
    stickerName?: string;
    stickerUrl?: string;
    bypassPermissionCheck?: boolean;
  },
): { ok: boolean; thread?: XhsDmThreadV2; message?: XhsDmMessageV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, error: "该角色当前未参与本世界。" };

  const cleanBody = cleanMultiline(input.text, 800);
  if (!cleanBody && !input.stickerName && !input.stickerUrl) {
    return { ok: false, error: "私信内容不能为空。" };
  }

  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const idx = worldSocial.dmThreads.findIndex(t => t.id === threadId);
  if (idx < 0) return { ok: false, error: "私信会话不存在。" };

  const target = worldSocial.dmThreads[idx];
  const participants = target.participantAccountIds ?? makeCanonicalDmPair(target.ownerAccountId, target.peerAccountId);
  const senderAccountId =
    participants.includes(ctx.activeAccountId)
      ? ctx.activeAccountId
      : participants.find(id => ctx.ownAccountIds.has(id)) || ctx.activeAccountId;
  const recipientAccountId = participants[0] === senderAccountId ? participants[1] : participants[0];
  const recipientAccount = accountsBucket.accounts[recipientAccountId] ?? null;

  const projectedBefore = projectDmThreadForAccount(target, senderAccountId) ?? target;
  if (!input.bypassPermissionCheck) {
    const perm = evaluateDmSendPermissionForPerspective(perspective, projectedBefore, recipientAccount);
    if (!perm.canSend) {
      return { ok: false, error: perm.hintText || "当前无法发送私信。" };
    }
  }

  const now = new Date().toISOString();
  const msg: XhsDmMessageV2 = {
    id: makeId("xhs_dm_msg"),
    senderAccountId,
    text: cleanBody,
    ...(input.stickerName ? { stickerName: cleanText(input.stickerName, 40) } : {}),
    ...(input.stickerUrl ? { stickerUrl: cleanText(input.stickerUrl, 1200) } : {}),
    createdAt: now,
    read: false,
  };

  const nextUnreadMap: Record<string, number> = {
    ...(target.unreadByAccountId ?? {}),
    [senderAccountId]: 0,
    [recipientAccountId]: (target.unreadByAccountId?.[recipientAccountId] ?? 0) + 1,
  };
  const nextDeletedFor = (target.deletedForAccountIds ?? []).filter(
    id => id !== senderAccountId && id !== recipientAccountId,
  );
  const isOriginalOwner = target.ownerAccountId === senderAccountId;
  const nextPeerHasReplied = target.peerHasReplied || !isOriginalOwner;

  const nextRawThread: XhsDmThreadV2 = {
    ...target,
    participantAccountIds: participants,
    peerHasReplied: nextPeerHasReplied,
    userSentBeforeReplyCount: isOriginalOwner
      ? (target.peerHasReplied ? target.userSentBeforeReplyCount : target.userSentBeforeReplyCount + 1)
      : target.userSentBeforeReplyCount,
    messages: [...target.messages, msg],
    unreadCount: nextUnreadMap[target.ownerAccountId] ?? target.unreadCount,
    unreadByAccountId: nextUnreadMap,
    ...(nextDeletedFor.length > 0 ? { deletedForAccountIds: nextDeletedFor } : { deletedForAccountIds: undefined }),
    updatedAt: now,
  };

  saveXhsWorldSocialRaw(ctx.worldviewId, {
    ...worldSocial,
    dmThreads: [nextRawThread, ...worldSocial.dmThreads.filter(t => t.id !== threadId)],
  });

  // 定向派发接收方刷新事件（支持跨 user 与角色双向同步未读红点）
  if (recipientAccount) {
    if ((recipientAccount.kind === "user_main" || recipientAccount.kind === "user_alt") && recipientAccount.ownerUserId) {
      emitXhsV2Updated(recipientAccount.ownerUserId, "social", {
        scope: "user",
        worldviewId: ctx.worldviewId,
      });
    } else if (recipientAccount.linkedCharacterId) {
      emitXhsV2Updated(ctx.contextOwnerUserId, "social", {
        scope: "character",
        characterId: recipientAccount.linkedCharacterId,
        worldviewId: ctx.worldviewId,
      });
    }
  }

  return {
    ok: true,
    thread: projectDmThreadForAccount(nextRawThread, senderAccountId) ?? nextRawThread,
    message: msg,
  };
}

export function deleteDmMessageForPerspective(
  perspective: XhsActorPerspective,
  threadId: string,
  messageId: string,
): { ok: boolean; thread?: XhsDmThreadV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const target = worldSocial.dmThreads.find(t => t.id === threadId);
  if (!target) return { ok: false, error: "私信会话不存在。" };
  if (!target.messages.some(m => m.id === messageId)) {
    return { ok: false, error: "消息不存在。" };
  }

  const participants = target.participantAccountIds ?? [target.ownerAccountId, target.peerAccountId];
  const viewerAccId =
    participants.includes(ctx.activeAccountId)
      ? ctx.activeAccountId
      : participants.find(id => ctx.ownAccountIds.has(id)) || ctx.activeAccountId;

  const nextRawThread: XhsDmThreadV2 = {
    ...target,
    messages: target.messages.map((m) => {
      if (m.id !== messageId) return m;
      return {
        ...m,
        deletedForAccountIds: Array.from(new Set([...(m.deletedForAccountIds ?? []), viewerAccId])),
      };
    }),
  };

  saveXhsWorldSocialRaw(ctx.worldviewId, {
    ...worldSocial,
    dmThreads: worldSocial.dmThreads.map(t => (t.id === threadId ? nextRawThread : t)),
  });

  return {
    ok: true,
    thread: projectDmThreadForAccount(nextRawThread, viewerAccId) ?? undefined,
  };
}

export function deleteDmThreadForPerspective(
  perspective: XhsActorPerspective,
  threadId: string,
): { ok: boolean; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const target = worldSocial.dmThreads.find(t => t.id === threadId);
  if (!target) return { ok: false, error: "私信会话不存在。" };

  const participants = target.participantAccountIds ?? [target.ownerAccountId, target.peerAccountId];
  const viewerAccId =
    participants.includes(ctx.activeAccountId)
      ? ctx.activeAccountId
      : participants.find(id => ctx.ownAccountIds.has(id)) || ctx.activeAccountId;

  const now = new Date().toISOString();
  const nextRawThread: XhsDmThreadV2 = {
    ...target,
    deletedForAccountIds: Array.from(new Set([...(target.deletedForAccountIds ?? []), viewerAccId])),
    clearedBeforeByAccountId: {
      ...(target.clearedBeforeByAccountId ?? {}),
      [viewerAccId]: now,
    },
    unreadCount: target.ownerAccountId === viewerAccId ? 0 : target.unreadCount,
    unreadByAccountId: {
      ...(target.unreadByAccountId ?? {}),
      [viewerAccId]: 0,
    },
  };

  saveXhsWorldSocialRaw(ctx.worldviewId, {
    ...worldSocial,
    dmThreads: worldSocial.dmThreads.map(t => (t.id === threadId ? nextRawThread : t)),
  });

  return { ok: true };
}

// ── 写操作 5：粉丝群 / 群聊（入群 / 发言 / 退群 / 解散） ──────────────────────

function isActorGroupOwner(
  ctx: ResolvedXhsPerspectiveContext,
  group: XhsFanGroupV2,
  accountsBucket: XhsAccountsBucket,
): boolean {
  if (group.ownerAccountId === ctx.activeAccountId || ctx.ownAccountIds.has(group.ownerAccountId)) {
    return true;
  }
  const ownerAcc = accountsBucket.accounts[group.ownerAccountId];
  if (!ownerAcc) return false;
  if (ctx.kind === "user" && ctx.perspective.kind === "user") {
    return isOwnXhsAccountForUser(ownerAcc, ctx.perspective.ownerUserId);
  }
  return Boolean(ctx.characterId && ownerAcc.linkedCharacterId === ctx.characterId);
}

export function joinFanGroupForPerspective(
  perspective: XhsActorPerspective,
  groupId: string,
): { ok: boolean; group?: XhsFanGroupV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, error: "该角色当前未参与本世界。" };
  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const group = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!group || group.dissolved) return { ok: false, error: "该粉丝群不存在或已被群主解散。" };

  const activeAccId = ctx.activeAccountId;
  const alreadyJoined =
    group.memberAccountIds.includes(activeAccId) || isActorGroupOwner(ctx, group, accountsBucket);
  if (alreadyJoined) {
    updatePrivateFields(ctx, prev => ({
      ...prev,
      leftFanGroupIds: (prev.leftFanGroupIds ?? []).filter(id => id !== groupId),
    }));
    return { ok: true, group: { ...group, joined: true } };
  }

  const priv = loadPrivateFields(ctx);
  const ownerAcc = accountsBucket.accounts[group.ownerAccountId];
  if (ownerAcc && ((priv.blockedAccountIds ?? []).includes(ownerAcc.id) || isPeerBlockingCurrentActor(ctx, ownerAcc))) {
    return { ok: false, error: "因黑名单限制，无法加入该粉丝群。" };
  }

  if (group.joinRule === "follow_required" && ownerAcc && !isActorGroupOwner(ctx, group, accountsBucket)) {
    const followsOwner = worldSocial.followEdges.some(
      e => (e.followerAccountId === activeAccId || ctx.ownAccountIds.has(e.followerAccountId))
        && (e.followeeAccountId === ownerAcc.id
          || (ownerAcc.linkedCharacterId && e.followeeAccountId === `char_ref:${ownerAcc.linkedCharacterId}`)),
    );
    if (!followsOwner) {
      return { ok: false, error: `需先关注群主「${ownerAcc.nickname}」才能入群。` };
    }
  }

  if (group.joinRule === "wealth_level_min") {
    const myWealth = ctx.activeAccount?.wealthLevel ?? 1;
    if ((group.minWealthLevel ?? 1) > myWealth) {
      return { ok: false, error: `入群门槛为财富等级 Lv.${group.minWealthLevel}，当前 Lv.${myWealth}。` };
    }
  }

  const nextGroup: XhsFanGroupV2 = {
    ...group,
    joined: true,
    memberAccountIds: Array.from(new Set([...group.memberAccountIds, activeAccId])),
    updatedAt: new Date().toISOString(),
  };
  saveXhsWorldSocialRaw(ctx.worldviewId, {
    ...worldSocial,
    fanGroups: worldSocial.fanGroups.map(g => (g.id === groupId ? nextGroup : g)),
  });
  updatePrivateFields(ctx, prev => ({
    ...prev,
    leftFanGroupIds: (prev.leftFanGroupIds ?? []).filter(id => id !== groupId),
  }));
  return { ok: true, group: nextGroup };
}

export function sendFanGroupMessageForPerspective(
  perspective: XhsActorPerspective,
  groupId: string,
  input: {
    text: string;
    stickerName?: string;
    stickerUrl?: string;
  },
): { ok: boolean; group?: XhsFanGroupV2; message?: XhsFanGroupMessageV2; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, error: "该角色当前未参与本世界。" };
  const activeAcc = ctx.activeAccount;
  if (!activeAcc) return { ok: false, error: "当前视角尚未建立小红书账号。" };

  const cleanBody = cleanMultiline(input.text, 600);
  if (!cleanBody && !input.stickerName && !input.stickerUrl) {
    return { ok: false, error: "群消息内容不能为空。" };
  }

  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const group = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!group || group.dissolved) return { ok: false, error: "该粉丝群不存在或已被解散。" };

  const isMember =
    group.memberAccountIds.includes(activeAcc.id)
    || group.memberAccountIds.some(id => ctx.ownAccountIds.has(id))
    || isActorGroupOwner(ctx, group, accountsBucket);
  if (!isMember) {
    return { ok: false, error: "尚未加入该群聊，请先入群再发言。" };
  }

  const now = new Date().toISOString();
  const msg: XhsFanGroupMessageV2 = {
    id: makeId("xhs_fg_msg"),
    senderAccountId: activeAcc.id,
    senderName: activeAcc.nickname,
    text: cleanBody,
    ...(input.stickerName ? { stickerName: cleanText(input.stickerName, 40) } : {}),
    ...(input.stickerUrl ? { stickerUrl: cleanText(input.stickerUrl, 1200) } : {}),
    createdAt: now,
  };

  const nextGroup: XhsFanGroupV2 = {
    ...group,
    memberAccountIds: Array.from(new Set([...group.memberAccountIds, activeAcc.id])),
    messages: [...group.messages, msg].slice(-180),
    updatedAt: now,
  };

  saveXhsWorldSocialRaw(ctx.worldviewId, {
    ...worldSocial,
    fanGroups: [nextGroup, ...worldSocial.fanGroups.filter(g => g.id !== groupId)],
  });

  return { ok: true, group: { ...nextGroup, joined: true }, message: msg };
}

export function leaveFanGroupForPerspective(
  perspective: XhsActorPerspective,
  groupId: string,
): { ok: boolean; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const target = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!target || target.dissolved) return { ok: false, error: "粉丝群不存在。" };
  if (isActorGroupOwner(ctx, target, accountsBucket)) {
    return { ok: false, error: "当前账号为群主，请选择「解散群聊」。" };
  }

  const now = new Date().toISOString();
  const nextGroups = worldSocial.fanGroups.map((g) => {
    if (g.id !== groupId) return g;
    return {
      ...g,
      joined: false,
      memberAccountIds: g.memberAccountIds.filter(id => id !== ctx.activeAccountId && !ctx.ownAccountIds.has(id)),
      updatedAt: now,
    };
  });
  saveXhsWorldSocialRaw(ctx.worldviewId, { ...worldSocial, fanGroups: nextGroups });

  updatePrivateFields(ctx, prev => ({
    ...prev,
    leftFanGroupIds: Array.from(new Set([...(prev.leftFanGroupIds ?? []), groupId])),
  }));

  return { ok: true };
}

export function dissolveFanGroupForPerspective(
  perspective: XhsActorPerspective,
  groupId: string,
): { ok: boolean; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const target = worldSocial.fanGroups.find(g => g.id === groupId);
  if (!target || target.dissolved) return { ok: false, error: "粉丝群不存在或已解散。" };
  if (!isActorGroupOwner(ctx, target, accountsBucket)) {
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
  saveXhsWorldSocialRaw(ctx.worldviewId, { ...worldSocial, fanGroups: nextGroups });
  return { ok: true };
}

// ── 写操作 6：关注 / 取关 & 拉黑 / 取消拉黑 ──────────────────────────────────

export function toggleFollowAccountForPerspective(
  perspective: XhsActorPerspective,
  targetAccount: XhsAccountProfile,
  explicitFollowing?: boolean,
): { ok: boolean; following: boolean; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  if (ctx.isCharacterExcluded) return { ok: false, following: false, error: "该角色当前未参与本世界。" };
  if (ctx.ownAccountIds.has(targetAccount.id)) {
    return { ok: false, following: false, error: "不能关注自己的账号。" };
  }

  const priv = loadPrivateFields(ctx);
  const isBlocked = (priv.blockedAccountIds ?? []).includes(targetAccount.id);
  const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const activeAccId = ctx.activeAccountId;

  const altTargetIds = new Set<string>([targetAccount.id]);
  if (targetAccount.kind === "character_main" && targetAccount.linkedCharacterId) {
    altTargetIds.add(`char_ref:${targetAccount.linkedCharacterId}`);
    altTargetIds.add(`char_${targetAccount.linkedCharacterId}_main`);
  }

  const alreadyFollowing = worldSocial.followEdges.some(
    e => e.followerAccountId === activeAccId && altTargetIds.has(e.followeeAccountId),
  );
  const wantFollow = explicitFollowing !== undefined ? explicitFollowing : !alreadyFollowing;

  if (wantFollow && (isBlocked || isPeerBlockingCurrentActor(ctx, targetAccount))) {
    return { ok: false, following: false, error: "因黑名单限制，无法关注该账号。" };
  }
  if (wantFollow === alreadyFollowing) {
    return { ok: true, following: alreadyFollowing };
  }

  const now = new Date().toISOString();
  const nextEdges = wantFollow
    ? [{ followerAccountId: activeAccId, followeeAccountId: targetAccount.id, createdAt: now }, ...worldSocial.followEdges]
    : worldSocial.followEdges.filter(
        e => !(e.followerAccountId === activeAccId && altTargetIds.has(e.followeeAccountId)),
      );

  saveXhsWorldSocialRaw(ctx.worldviewId, {
    ...worldSocial,
    followEdges: nextEdges,
    updatedAt: now,
  });

  // 同步更新双方账号 followerCount / followingCount
  let accountsDirty = false;
  if (accountsBucket.accounts[targetAccount.id]) {
    const tAcc = accountsBucket.accounts[targetAccount.id];
    accountsBucket.accounts[targetAccount.id] = {
      ...tAcc,
      followerCount: Math.max(0, (tAcc.followerCount || 0) + (wantFollow ? 1 : -1)),
      updatedAt: now,
    };
    accountsDirty = true;
  }
  if (accountsBucket.accounts[activeAccId]) {
    const aAcc = accountsBucket.accounts[activeAccId];
    accountsBucket.accounts[activeAccId] = {
      ...aAcc,
      followingCount: Math.max(0, (aAcc.followingCount || 0) + (wantFollow ? 1 : -1)),
      updatedAt: now,
    };
    accountsDirty = true;
  }
  if (accountsDirty) {
    saveXhsAccountsBucketForWorld(ctx.worldviewId, accountsBucket, {
      ownerUserId: ctx.contextOwnerUserId,
      characterId: ctx.characterId,
    });
  }

  if (wantFollow) {
    const actorName = ctx.activeAccount?.nickname || ctx.character?.name || "小红薯用户";
    pushNotificationToTargetAccount(
      accountsBucket,
      targetAccount.id,
      {
        id: makeId("xhs_notice_follow"),
        type: "follow",
        actorAccountId: activeAccId,
        actorName,
        text: `${actorName} 关注了你`,
        unread: true,
        createdAt: now,
      },
      {
        ownerUserId: ctx.kind === "user" && ctx.perspective.kind === "user" ? ctx.perspective.ownerUserId : undefined,
        characterId: ctx.characterId,
      },
    );
  }

  return { ok: true, following: wantFollow };
}

export function isAccountBlockedForPerspective(
  perspective: XhsActorPerspective,
  accountId: string,
): boolean {
  if (!accountId) return false;
  const ctx = resolveXhsPerspectiveContext(perspective);
  const priv = loadPrivateFields(ctx);
  return (priv.blockedAccountIds ?? []).includes(accountId);
}

export function listBlockedAccountsForPerspective(
  perspective: XhsActorPerspective,
): Array<{ account: XhsAccountProfile; blockedAt: string }> {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const priv = loadPrivateFields(ctx);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const result: Array<{ account: XhsAccountProfile; blockedAt: string }> = [];
  for (const id of priv.blockedAccountIds ?? []) {
    const acc = accountsBucket.accounts[id];
    if (!acc) continue;
    result.push({
      account: acc,
      blockedAt: priv.blockedAtById?.[id] || priv.updatedAt,
    });
  }
  return result.sort((a, b) => b.blockedAt.localeCompare(a.blockedAt));
}

export function toggleBlockAccountForPerspective(
  perspective: XhsActorPerspective,
  accountId: string,
  explicitBlocked?: boolean,
): { ok: boolean; blocked: boolean; error?: string } {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const accountsBucket = readXhsAccountsBucketRaw(ctx.contextOwnerUserId, ctx.worldviewId);
  const target = accountsBucket.accounts[accountId];
  if (!target) return { ok: false, blocked: false, error: "找不到该小红书账号。" };

  if (ctx.ownAccountIds.has(accountId)) {
    return { ok: false, blocked: false, error: "不能拉黑自己的账号。" };
  }
  if (ctx.kind === "user" && ctx.perspective.kind === "user" && isOwnXhsAccountForUser(target, ctx.perspective.ownerUserId)) {
    return { ok: false, blocked: false, error: "不能拉黑自己的账号。" };
  }
  if (ctx.characterId && target.linkedCharacterId === ctx.characterId) {
    return { ok: false, blocked: false, error: "不能拉黑自己的账号。" };
  }

  const priv = loadPrivateFields(ctx);
  const wasBlocked = (priv.blockedAccountIds ?? []).includes(accountId);
  const wantBlock = explicitBlocked !== undefined ? explicitBlocked : !wasBlocked;
  if (wantBlock === wasBlocked) {
    return { ok: true, blocked: wasBlocked };
  }

  const now = new Date().toISOString();
  if (wantBlock) {
    // 1) 写入当前视角私有桶黑名单
    updatePrivateFields(ctx, prev => ({
      ...prev,
      blockedAccountIds: Array.from(new Set([accountId, ...(prev.blockedAccountIds ?? [])])),
      blockedAtById: { ...(prev.blockedAtById ?? {}), [accountId]: now },
    }));
    // 2) 自动解除关注边（单向或双向取关当前视角对目标的关注）
    const worldSocial = loadXhsWorldSocialRaw(ctx.worldviewId);
    const altTargetIds = new Set<string>([accountId]);
    if (target.kind === "character_main" && target.linkedCharacterId) {
      altTargetIds.add(`char_ref:${target.linkedCharacterId}`);
      altTargetIds.add(`char_${target.linkedCharacterId}_main`);
    }
    const nextEdges = worldSocial.followEdges.filter(
      e => !(e.followerAccountId === ctx.activeAccountId && altTargetIds.has(e.followeeAccountId)),
    );
    if (nextEdges.length !== worldSocial.followEdges.length) {
      saveXhsWorldSocialRaw(ctx.worldviewId, { ...worldSocial, followEdges: nextEdges, updatedAt: now });
    }
  } else {
    updatePrivateFields(ctx, (prev) => {
      const nextMap = { ...(prev.blockedAtById ?? {}) };
      delete nextMap[accountId];
      return {
        ...prev,
        blockedAccountIds: (prev.blockedAccountIds ?? []).filter(id => id !== accountId),
        blockedAtById: nextMap,
      };
    });
  }

  // 用户视角拉黑已公开/已掉马角色时，沿用原有跨 APP 记忆事件（未掉马严禁泄密）
  if (
    ctx.kind === "user"
    && ctx.perspective.kind === "user"
    && target.linkedCharacterId
    && !isXhsAccountHiddenMask(target, ctx.perspective.ownerUserId)
  ) {
    const character = loadCharacters().find(c => c.id === target.linkedCharacterId);
    if (character) {
      recordXiaohongshuBlockEvent({
        characterId: character.id,
        characterName: character.name,
        accountNickname: target.nickname,
        blocked: wantBlock,
        ownerUserId: ctx.perspective.ownerUserId,
      });
    }
  }

  // 广播世界级刷新，确保对方及当前界面立即执行双向黑名单硬拦截
  emitXhsV2Updated(ctx.contextOwnerUserId, "social", {
    scope: "world",
    worldviewId: ctx.worldviewId,
    characterId: ctx.characterId,
  });

  return { ok: true, blocked: wantBlock };
}

// ── 私有桶日常状态辅助（浏览足迹 / 搜索历史 / 隐藏笔记 / 已读通知） ──────────

export function recordViewedNoteForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
): void {
  if (!noteId || perspective.kind !== "character") return;
  recordCharacterXhsBrowseActivity({
    characterId: perspective.characterId,
    noteId,
    viewed: true,
  });
}

export function addSearchHistoryForPerspective(
  perspective: XhsActorPerspective,
  query: string,
): string[] {
  const clean = cleanText(query, 48);
  if (!clean) return [];
  const ctx = resolveXhsPerspectiveContext(perspective);
  const updated = updatePrivateFields(ctx, prev => ({
    ...prev,
    searchHistory: [clean, ...(prev.searchHistory ?? []).filter(item => item !== clean)].slice(0, 16),
  }));
  return updated.searchHistory ?? [];
}

export function removeSearchHistoryForPerspective(
  perspective: XhsActorPerspective,
  query: string,
): string[] {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const updated = updatePrivateFields(ctx, prev => ({
    ...prev,
    searchHistory: (prev.searchHistory ?? []).filter(item => item !== query),
  }));
  return updated.searchHistory ?? [];
}

export function clearSearchHistoryForPerspective(perspective: XhsActorPerspective): void {
  const ctx = resolveXhsPerspectiveContext(perspective);
  updatePrivateFields(ctx, prev => ({
    ...prev,
    searchHistory: [],
  }));
}

export function hideFeedNoteForPerspective(
  perspective: XhsActorPerspective,
  noteId: string,
): void {
  if (!noteId) return;
  const ctx = resolveXhsPerspectiveContext(perspective);
  updatePrivateFields(ctx, prev => ({
    ...prev,
    feedHiddenNoteIds: Array.from(new Set([noteId, ...prev.feedHiddenNoteIds])),
  }));
}

export function markNotificationsReadForPerspective(
  perspective: XhsActorPerspective,
  types?: XiaohongshuNotification["type"][],
): void {
  const ctx = resolveXhsPerspectiveContext(perspective);
  const typeSet = types ? new Set(types) : null;
  updatePrivateFields(ctx, prev => ({
    ...prev,
    notifications: prev.notifications.map(n =>
      n.unread && (!typeSet || typeSet.has(n.type)) ? { ...n, unread: false } : n,
    ),
  }));
}

// ── 查手机留痕回调事件 & 反查手机受控导航协议 ────────────────────────────────

/**
 * 查角色手机时由用户代角色执行的实质写操作事件：
 * - 仅在真实落盘修改世界共享池或角色私有桶后触发；
 * - 单纯浏览、切换大号或查看隐藏马甲严禁触发此回调。
 */
export type XhsProxyActionEvent =
  | { kind: "edit_profile"; accountId: string; accountNickname: string; summary: string }
  | { kind: "publish_note"; noteId: string; noteType: "post" | "video"; title: string; accountNickname: string }
  | { kind: "delete_note"; noteId: string; title: string }
  | { kind: "toggle_like"; noteId: string; title: string; liked: boolean }
  | { kind: "toggle_save"; noteId: string; title: string; saved: boolean }
  | { kind: "add_comment"; noteId: string; title: string; commentId: string; text: string; replyTo?: string }
  | { kind: "delete_comment"; noteId: string; title: string; commentId: string; text: string }
  | { kind: "send_dm"; threadId: string; peerAccountId: string; peerName: string; text: string }
  | { kind: "delete_dm_message"; threadId: string; peerName: string; messageId: string }
  | { kind: "delete_dm_thread"; threadId: string; peerName: string }
  | { kind: "send_fan_group_message"; groupId: string; groupName: string; text: string }
  | { kind: "leave_fan_group"; groupId: string; groupName: string }
  | { kind: "dissolve_fan_group"; groupId: string; groupName: string }
  | { kind: "toggle_follow"; targetAccountId: string; targetName: string; following: boolean }
  | { kind: "toggle_block"; targetAccountId: string; targetName: string; blocked: boolean }
  | { kind: "update_note_permissions"; noteId: string; title: string; summary: string };

/**
 * 反查手机受控视图状态（由外层 AI 执行引擎实时驱动小红书界面回显）：
 * - 每次 `seq` 变化（或受控字段变更）同步切换对应页面与高亮聚焦项。
 */
export type XhsControlledView = {
  seq?: number;
  tab?: "home" | "video" | "messages" | "profile";
  homeFeedTab?: "follow" | "discover" | "video" | "live";
  profileTab?: "notes" | "comments" | "saved" | "liked";
  noteId?: string | null;
  dmThreadId?: string | null;
  fanGroupId?: string | null;
  viewingAccountId?: string | null;
  socialGraphTab?: "following" | "followers" | "mutual" | "blocked" | null;
  searchQuery?: string | null;
  activeAccountId?: string | null;
};

// ── 对外复导出便于单点引入 ───────────────────────────────────────────────────

export { canUserCreateFanGroup } from "./xiaohongshu-v2-storage";
export { isOtherUserXhsAccount } from "./xiaohongshu-v2-world";
