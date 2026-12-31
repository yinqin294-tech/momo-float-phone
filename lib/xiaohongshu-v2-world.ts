// lib/xiaohongshu-v2-world.ts
// 小红书 v2 跨用户「共享世界」双层存储底座：
// 1. 世界共享池：xhs:v2:world:<worldviewId>:{config,accounts,content,social,live}
//    - 同一 worldviewId 下的所有 user 共享角色账号、NPC 账号、公开用户大小号、笔记、评论、热搜、直播、粉丝群与跨 user 私聊；
// 2. 个人私有桶：xhs:v2:<ownerUserId>:{core,private,economy}
//    - 严格按 ownerUserId 隔离钱包/流水/礼物工坊、个人点赞收藏、通知未读、黑名单、搜索历史、隐藏笔记与直播偏好；
// 3. 隐藏马甲双态掉马：区分 exposedPublicly（公开自爆）与 exposedToUserIds（私下对特定 viewerUserId 掉马，绝不跨 user 剧透）；
// 4. 老存档幂等无损迁移：扫描全部旧 xhs:v2:<ownerUserId>:* 桶合并入世界池，保留旧键只读不删，支持导入旧备份自动再迁移。

import { isKvHydrated, kvGet, kvKeysWithPrefix, kvSet, registerDynamicPrefix } from "./kv-db";
import type { XiaohongshuNotification } from "./xiaohongshu-types";
import {
  DEFAULT_XHS_AUTO_ACTIVITY_CONFIG,
  DEFAULT_XHS_LIVE_PREFERENCES,
  XHS_DEFAULT_WORLDVIEW_ID,
  type XhsAccountProfile,
  type XhsAccountsBucket,
  type XhsAutoActivityConfig,
  type XhsCharacterLiveOverride,
  type XhsCharacterPrivateBucket,
  type XhsContentBucket,
  type XhsCoreBucket,
  type XhsCustomWorldview,
  type XhsDmThreadV2,
  type XhsFanGroupV2,
  type XhsFollowEdge,
  type XhsHotTrend,
  type XhsLiveBucket,
  type XhsLiveRoomRecord,
  type XhsNoteV2,
  type XhsSocialBucket,
  type XhsUserPrivateBucket,
  type XhsV2UpdateEventDetail,
  type XhsWorldConfigBucket,
  type XhsWorldRegistry,
  type XhsWorldScheduleBucket,
  type XhsWorldviewConfig,
} from "./xiaohongshu-v2-types";

export const XHS_V2_WORLD_PREFIX = "xhs:v2:world:";
export const XHS_V2_CHAR_PREFIX = "xhs:v2:char:";
export const XHS_V2_WORLD_REGISTRY_KEY = "xhs:v2:world:registry";
export const XHS_V2_UPDATED_EVENT_NAME = "xiaohongshu-v2-updated";

registerDynamicPrefix(XHS_V2_WORLD_PREFIX);
registerDynamicPrefix(XHS_V2_CHAR_PREFIX);

export type XhsWorldBucketName = "config" | "accounts" | "content" | "social" | "live" | "schedule";

export function worldBucketKey(worldviewId: string, bucket: XhsWorldBucketName): string {
  const safeId = normalizeWorldviewId(worldviewId);
  return `${XHS_V2_WORLD_PREFIX}${safeId}:${bucket}`;
}

export function userPrivateBucketKey(ownerUserId: string): string {
  return `xhs:v2:${ownerUserId}:private`;
}

export function characterPrivateBucketKey(characterId: string): string {
  return `${XHS_V2_CHAR_PREFIX}${characterId}:private`;
}

export function normalizeWorldviewId(raw?: string | null): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);
  return cleaned || XHS_DEFAULT_WORLDVIEW_ID;
}

function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function deriveWorldviewIdFromConfig(worldview?: XhsWorldviewConfig | null): string {
  if (!worldview || worldview.mode !== "custom") return XHS_DEFAULT_WORLDVIEW_ID;
  if (worldview.activeSavedId?.trim()) {
    return normalizeWorldviewId(worldview.activeSavedId);
  }
  const cw = worldview.customWorld;
  if (!cw) return XHS_DEFAULT_WORLDVIEW_ID;
  const payload = [
    cw.name || "",
    cw.eraAndSetting || "",
    cw.platformCulture || "",
    cw.npcArchetypes || "",
    cw.tabooOrRules || "",
  ].join("|");
  return `wv_${hashSeed(payload).toString(36)}`;
}

export function emitXhsV2ScopedUpdate(detail: XhsV2UpdateEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(XHS_V2_UPDATED_EVENT_NAME, { detail }));
}

// ── 隐藏马甲双态掉马判断（严守零剧透） ─────────────────────────────────────────

export function isAccountHiddenMaskForViewer(
  account: XhsAccountProfile | null | undefined,
  viewerUserId?: string,
): boolean {
  if (!account?.identityMask?.isHidden) return false;
  if (account.identityMask.exposedPublicly === true) return false;
  if (viewerUserId) {
    if (account.identityMask.exposedToUserIds?.includes(viewerUserId)) {
      return false;
    }
    // 兼容未写入 exposedToUserIds 的旧单用户数据：仅对原归属 ownerUserId 生效
    if (
      account.identityMask.exposedToUser === true
      && (!account.identityMask.exposedToUserIds || account.identityMask.exposedToUserIds.length === 0)
      && account.ownerUserId === viewerUserId
    ) {
      return false;
    }
    return true;
  }
  // 无 viewerUserId 时，只要未公开自爆且未旧版掉马即视为隐藏
  return !account.identityMask.exposedToUser;
}

export function isOwnXhsAccountForUser(
  account: Pick<XhsAccountProfile, "kind" | "ownerUserId"> | null | undefined,
  ownerUserId: string,
): boolean {
  if (!account || !ownerUserId) return false;
  return (account.kind === "user_main" || account.kind === "user_alt") && account.ownerUserId === ownerUserId;
}

export function isOtherUserXhsAccount(
  account: Pick<XhsAccountProfile, "kind" | "ownerUserId"> | null | undefined,
  viewerOwnerUserId: string,
): boolean {
  if (!account) return false;
  return (account.kind === "user_main" || account.kind === "user_alt") && account.ownerUserId !== viewerOwnerUserId;
}

// ── 世界注册表与世界配置（含角色白名单） ───────────────────────────────────────

export function createDefaultWorldRegistry(): XhsWorldRegistry {
  const now = new Date().toISOString();
  return {
    version: 1,
    worlds: {
      [XHS_DEFAULT_WORLDVIEW_ID]: {
        id: XHS_DEFAULT_WORLDVIEW_ID,
        name: "默认现实生态",
        mode: "default",
        updatedAt: now,
      },
    },
    migratedOwnerUserIds: [],
    updatedAt: now,
  };
}

export function loadXhsWorldRegistry(): XhsWorldRegistry {
  if (typeof window === "undefined") return createDefaultWorldRegistry();
  try {
    const raw = kvGet(XHS_V2_WORLD_REGISTRY_KEY);
    if (!raw) return createDefaultWorldRegistry();
    const parsed = JSON.parse(raw) as Partial<XhsWorldRegistry>;
    const defaults = createDefaultWorldRegistry();
    return {
      version: 1,
      worlds: {
        ...defaults.worlds,
        ...(parsed.worlds && typeof parsed.worlds === "object" ? parsed.worlds : {}),
      },
      migratedOwnerUserIds: Array.isArray(parsed.migratedOwnerUserIds)
        ? Array.from(new Set(parsed.migratedOwnerUserIds.map(String).filter(Boolean)))
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : defaults.updatedAt,
    };
  } catch {
    return createDefaultWorldRegistry();
  }
}

export function saveXhsWorldRegistry(registry: XhsWorldRegistry): XhsWorldRegistry {
  const next: XhsWorldRegistry = {
    ...registry,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(XHS_V2_WORLD_REGISTRY_KEY, JSON.stringify(next));
  }
  return next;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeXhsAutoActivityConfig(raw?: unknown): XhsAutoActivityConfig {
  const rec = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const d = DEFAULT_XHS_AUTO_ACTIVITY_CONFIG;
  const minMin = clampInt(rec.postIntervalMinMinutes, 5, 2880, d.postIntervalMinMinutes);
  const maxMin = Math.max(minMin, clampInt(rec.postIntervalMaxMinutes, 10, 4320, d.postIntervalMaxMinutes));
  return {
    enabled: rec.enabled === true,
    autoPostCharacterIds: Array.isArray(rec.autoPostCharacterIds)
      ? Array.from(new Set(rec.autoPostCharacterIds.map(String).filter(Boolean)))
      : [],
    autoBrowseCharacterIds: Array.isArray(rec.autoBrowseCharacterIds)
      ? Array.from(new Set(rec.autoBrowseCharacterIds.map(String).filter(Boolean)))
      : [],
    postIntervalMinMinutes: minMin,
    postIntervalMaxMinutes: maxMin,
    browseIntervalMinutes: clampInt(rec.browseIntervalMinutes, 2, 360, d.browseIntervalMinutes),
    firstCommentDelaySec: clampInt(rec.firstCommentDelaySec, 5, 600, d.firstCommentDelaySec),
    commentGapSec: clampInt(rec.commentGapSec, 5, 300, d.commentGapSec),
    npcReactionDelayMin: clampInt(rec.npcReactionDelayMin, 1, 60, d.npcReactionDelayMin),
    replyDelaySec: clampInt(rec.replyDelaySec, 1, 60, d.replyDelaySec),
    seePostProb: clampInt(rec.seePostProb, 0, 100, d.seePostProb),
    likeProb: clampInt(rec.likeProb, 0, 100, d.likeProb),
    commentProb: clampInt(rec.commentProb, 0, 100, d.commentProb),
    authorReplyProb: clampInt(rec.authorReplyProb, 0, 100, d.authorReplyProb),
    npcCommentProb: clampInt(rec.npcCommentProb, 0, 100, d.npcCommentProb),
    liveWatchProb: clampInt(rec.liveWatchProb, 0, 100, d.liveWatchProb),
    prioritizeRelationNetwork: rec.prioritizeRelationNetwork !== false,
  };
}

export function createDefaultWorldConfigBucket(
  worldviewId: string,
  customWorld?: XhsCustomWorldview,
): XhsWorldConfigBucket {
  const safeId = normalizeWorldviewId(worldviewId);
  const isDefault = safeId === XHS_DEFAULT_WORLDVIEW_ID;
  return {
    worldviewId: safeId,
    name: isDefault ? "默认现实生态" : (customWorld?.name || "专属世界观"),
    mode: isDefault ? "default" : "custom",
    ...(customWorld && !isDefault ? { customWorld } : {}),
    excludedCharacterIds: [],
    autoActivity: { ...DEFAULT_XHS_AUTO_ACTIVITY_CONFIG },
    characterLiveOverride: {},
    updatedAt: new Date().toISOString(),
  };
}

function normalizeCharacterLiveOverrideMap(raw: unknown): Record<string, XhsCharacterLiveOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, XhsCharacterLiveOverride> = {};
  for (const [charId, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!charId) continue;
    if (val === "allow" || val === "never" || val === "auto") {
      result[charId] = val;
    }
  }
  return result;
}

export function loadXhsWorldConfig(worldviewId: string): XhsWorldConfigBucket {
  const safeId = normalizeWorldviewId(worldviewId);
  if (typeof window === "undefined") return createDefaultWorldConfigBucket(safeId);
  try {
    const raw = kvGet(worldBucketKey(safeId, "config"));
    if (!raw) return createDefaultWorldConfigBucket(safeId);
    const parsed = JSON.parse(raw) as Partial<XhsWorldConfigBucket>;
    const defaults = createDefaultWorldConfigBucket(safeId);
    return {
      worldviewId: safeId,
      name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name : defaults.name,
      mode: parsed.mode === "custom" ? "custom" : defaults.mode,
      ...(parsed.customWorld ? { customWorld: parsed.customWorld } : {}),
      excludedCharacterIds: Array.isArray(parsed.excludedCharacterIds)
        ? Array.from(new Set(parsed.excludedCharacterIds.map(String).filter(Boolean)))
        : [],
      autoActivity: normalizeXhsAutoActivityConfig(parsed.autoActivity),
      characterLiveOverride: normalizeCharacterLiveOverrideMap(parsed.characterLiveOverride),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : defaults.updatedAt,
    };
  } catch {
    return createDefaultWorldConfigBucket(safeId);
  }
}

export function saveXhsWorldConfig(
  worldviewId: string,
  config: XhsWorldConfigBucket,
): XhsWorldConfigBucket {
  const safeId = normalizeWorldviewId(worldviewId);
  const next: XhsWorldConfigBucket = {
    ...config,
    worldviewId: safeId,
    excludedCharacterIds: Array.from(new Set((config.excludedCharacterIds ?? []).filter(Boolean))),
    autoActivity: normalizeXhsAutoActivityConfig(config.autoActivity),
    characterLiveOverride: normalizeCharacterLiveOverrideMap(config.characterLiveOverride),
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(worldBucketKey(safeId, "config"), JSON.stringify(next));
    const reg = loadXhsWorldRegistry();
    reg.worlds[safeId] = {
      id: safeId,
      name: next.name,
      mode: next.mode,
      ...(next.customWorld ? { customWorld: next.customWorld } : {}),
      updatedAt: next.updatedAt,
    };
    saveXhsWorldRegistry(reg);
    emitXhsV2ScopedUpdate({ scope: "world", worldviewId: safeId, bucket: "config" });
  }
  return next;
}

export function loadXhsAutoActivityConfig(worldviewId: string): XhsAutoActivityConfig {
  return normalizeXhsAutoActivityConfig(loadXhsWorldConfig(worldviewId).autoActivity);
}

export function saveXhsAutoActivityConfig(
  worldviewId: string,
  patch: Partial<XhsAutoActivityConfig>,
): XhsAutoActivityConfig {
  const cfg = loadXhsWorldConfig(worldviewId);
  const merged = normalizeXhsAutoActivityConfig({
    ...normalizeXhsAutoActivityConfig(cfg.autoActivity),
    ...patch,
  });
  saveXhsWorldConfig(worldviewId, {
    ...cfg,
    autoActivity: merged,
  });
  return merged;
}

export function createDefaultWorldScheduleBucket(worldviewId: string): XhsWorldScheduleBucket {
  return {
    worldviewId: normalizeWorldviewId(worldviewId),
    postSchedules: {},
    lastBrowseAtByCharId: {},
    lastGlobalAutoRunAt: 0,
    pendingTasks: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadXhsWorldSchedule(worldviewId: string): XhsWorldScheduleBucket {
  const safeId = normalizeWorldviewId(worldviewId);
  if (typeof window === "undefined") return createDefaultWorldScheduleBucket(safeId);
  try {
    const raw = kvGet(worldBucketKey(safeId, "schedule"));
    if (!raw) return createDefaultWorldScheduleBucket(safeId);
    const parsed = JSON.parse(raw) as Partial<XhsWorldScheduleBucket>;
    return {
      worldviewId: safeId,
      postSchedules: parsed.postSchedules && typeof parsed.postSchedules === "object" ? parsed.postSchedules : {},
      lastBrowseAtByCharId:
        parsed.lastBrowseAtByCharId && typeof parsed.lastBrowseAtByCharId === "object"
          ? parsed.lastBrowseAtByCharId
          : {},
      lastGlobalAutoRunAt: typeof parsed.lastGlobalAutoRunAt === "number" ? parsed.lastGlobalAutoRunAt : 0,
      pendingTasks: Array.isArray(parsed.pendingTasks) ? parsed.pendingTasks : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultWorldScheduleBucket(safeId);
  }
}

export function saveXhsWorldSchedule(
  worldviewId: string,
  schedule: XhsWorldScheduleBucket,
): XhsWorldScheduleBucket {
  const safeId = normalizeWorldviewId(worldviewId);
  const next: XhsWorldScheduleBucket = {
    ...schedule,
    worldviewId: safeId,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(worldBucketKey(safeId, "schedule"), JSON.stringify(next));
  }
  return next;
}

/** 读取/写入单个角色在当前世界的开播手动覆盖（auto / allow / never） */
export function getCharacterLiveOverrideInWorld(
  worldviewId: string,
  characterId: string,
): XhsCharacterLiveOverride {
  const cfg = loadXhsWorldConfig(worldviewId);
  return cfg.characterLiveOverride?.[characterId] ?? "auto";
}

export function setCharacterLiveOverrideInWorld(
  worldviewId: string,
  characterId: string,
  override: XhsCharacterLiveOverride,
): XhsWorldConfigBucket {
  const cfg = loadXhsWorldConfig(worldviewId);
  const nextMap: Record<string, XhsCharacterLiveOverride> = { ...(cfg.characterLiveOverride ?? {}) };
  if (override === "auto") delete nextMap[characterId];
  else nextMap[characterId] = override;
  return saveXhsWorldConfig(worldviewId, {
    ...cfg,
    characterLiveOverride: nextMap,
  });
}

/**
 * 启发式兜底推断老存档角色的开播意愿：
 * - 显式带有社恐、低调、厌镜头、不爱露面、神秘、内向、高冷、古风/修仙隐世等关键词 → "never"；
 * - 显式带有主播、网红、艺人、歌手、偶像、爱分享、外向、话痨、博主等关键词 → "willing"；
 * - 其余默认 → "rare"。
 */
export function inferCharacterLiveWillingnessFallback(params: {
  personality?: string;
  persona?: string;
  bio?: string;
  tags?: string[];
  verifiedTitle?: string;
}): "willing" | "rare" | "never" {
  const text = [
    params.personality || "",
    params.persona || "",
    params.bio || "",
    params.verifiedTitle || "",
    ...(params.tags ?? []),
  ].join(" ");
  if (/社恐|极度低调|低调|厌镜头|不露脸|不爱社交|孤僻|寡言|高冷|生人勿近|注重隐私|保密|卧底|特工|暗杀|杀手|隐世|闭关|冷漠|厌世/.test(text)) {
    return "never";
  }
  if (/主播|网红|博主|偶像|爱豆|歌手|艺人|明星|乐队|DJ|电台|外向|话痨|社牛|自来熟|爱分享|脱口秀|coser|穿搭/.test(text)) {
    return "willing";
  }
  return "rare";
}

/** 综合判定某角色在当前世界是否可以出现在直播广场开播 */
export function canCharacterHostLiveInWorld(
  worldviewId: string,
  character: { id: string; personality?: string; persona?: string },
  publicAccount: XhsAccountProfile | null | undefined,
): boolean {
  if (!isCharacterInXhsWorld(worldviewId, character.id)) return false;
  if (!publicAccount) return false;
  const override = getCharacterLiveOverrideInWorld(worldviewId, character.id);
  if (override === "never") return false;
  if (override === "allow") return true;
  const effectiveWillingness =
    publicAccount.liveWillingness
    ?? inferCharacterLiveWillingnessFallback({
      personality: character.personality,
      persona: character.persona,
      bio: publicAccount.bio,
      tags: publicAccount.tags,
      verifiedTitle: publicAccount.verifiedTitle,
    });
  return effectiveWillingness !== "never";
}

/** 广播主播开播提醒给同世界下所有关注了该主播账号的真实 user 私有桶（非打断式卡片） */
export function notifyFollowersOfLiveStart(params: {
  worldviewId: string;
  room: XhsLiveRoomRecord;
  hostAccountId: string;
  hostCharacterId?: string;
  excludeOwnerUserId?: string;
}): number {
  if (typeof window === "undefined") return 0;
  const safeWorldId = normalizeWorldviewId(params.worldviewId);
  const worldSocial = loadXhsWorldSocialRaw(safeWorldId);
  let accounts: Record<string, XhsAccountProfile> = {};
  try {
    const rawAcc = kvGet(worldBucketKey(safeWorldId, "accounts"));
    if (rawAcc) accounts = (JSON.parse(rawAcc) as Partial<XhsAccountsBucket>).accounts ?? {};
  } catch { /* ignore */ }

  const matchTargetIds = new Set<string>([params.hostAccountId]);
  if (params.hostCharacterId) {
    matchTargetIds.add(`char_${params.hostCharacterId}_main`);
    matchTargetIds.add(`char_ref:${params.hostCharacterId}`);
    matchTargetIds.add(params.hostCharacterId);
  }

  const targetOwnerIds = new Set<string>();
  for (const edge of worldSocial.followEdges) {
    if (!matchTargetIds.has(edge.followeeAccountId)) continue;
    const followerAcc = accounts[edge.followerAccountId];
    if (!followerAcc || (followerAcc.kind !== "user_main" && followerAcc.kind !== "user_alt")) continue;
    if (!followerAcc.ownerUserId || followerAcc.ownerUserId === params.excludeOwnerUserId) continue;
    targetOwnerIds.add(followerAcc.ownerUserId);
  }

  const now = new Date().toISOString();
  let sentCount = 0;
  for (const targetOwnerId of targetOwnerIds) {
    pushNotificationToOwnerPrivateBucket(targetOwnerId, {
      id: `xhs_live_start_${params.room.id}_${targetOwnerId}`,
      type: "live_start",
      roomId: params.room.id,
      actorAccountId: params.hostAccountId,
      actorName: params.room.hostNickname,
      text: `正在${params.room.broadcastType === "audio" ? "语音电台" : "视频"}直播：《${params.room.title}》`,
      thumbnailText: params.room.category || "LIVE",
      unread: true,
      createdAt: now,
    });
    sentCount += 1;
  }
  return sentCount;
}

/** 查询在当前世界中关注了某个用户账号的「参与世界 + 公开」角色 ID 列表 */
export function listFollowerCharacterIdsForUserAccount(
  worldviewId: string,
  userAccountId: string,
): string[] {
  const safeWorldId = normalizeWorldviewId(worldviewId);
  const worldSocial = loadXhsWorldSocialRaw(safeWorldId);
  let accounts: Record<string, XhsAccountProfile> = {};
  try {
    const rawAcc = kvGet(worldBucketKey(safeWorldId, "accounts"));
    if (rawAcc) accounts = (JSON.parse(rawAcc) as Partial<XhsAccountsBucket>).accounts ?? {};
  } catch { /* ignore */ }

  const charIds = new Set<string>();
  for (const edge of worldSocial.followEdges) {
    if (edge.followeeAccountId !== userAccountId) continue;
    const src = edge.followerAccountId;
    if (src.startsWith("char_ref:")) {
      const cid = src.slice("char_ref:".length);
      if (cid && isCharacterInXhsWorld(safeWorldId, cid)) charIds.add(cid);
      continue;
    }
    const acc = accounts[src];
    if (acc?.linkedCharacterId && isCharacterInXhsWorld(safeWorldId, acc.linkedCharacterId)) {
      charIds.add(acc.linkedCharacterId);
    }
  }
  return Array.from(charIds);
}

/**
 * 自动扫描并结算当前世界下已到期的 watch_host 直播间：
 * - 不调用 LLM（零额外额度消耗），基于热度峰值、榜一与最近弹幕轻量生成 endSummary 与 summaryReport；
 * - 严格跳过用户当前正在围观的房间（activeViewingRoomId），绝不强行踢出；
 * - 若有房间被结算，写入世界 live 桶并派发 world 级更新事件。
 */
export function settleExpiredLiveRooms(
  worldviewId: string,
  activeViewingRoomId?: string | null,
): { settledCount: number; rooms: XhsLiveRoomRecord[] } {
  const safeWorldId = normalizeWorldviewId(worldviewId);
  if (typeof window === "undefined") return { settledCount: 0, rooms: [] };
  let rawBucket: { activeRoomId: string | null; rooms: XhsLiveRoomRecord[]; updatedAt: string } = {
    activeRoomId: null,
    rooms: [],
    updatedAt: new Date().toISOString(),
  };
  try {
    const raw = kvGet(worldBucketKey(safeWorldId, "live"));
    if (raw) rawBucket = { ...rawBucket, ...JSON.parse(raw) };
  } catch { /* ignore */ }

  if (!Array.isArray(rawBucket.rooms) || rawBucket.rooms.length === 0) {
    return { settledCount: 0, rooms: [] };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let settledCount = 0;

  const nextRooms = rawBucket.rooms.map((room) => {
    if (room.status !== "live") return room;
    // 用户自播由用户手动下播；正在围观的房间绝不强行踢出
    if (room.mode === "user_host") return room;
    if (activeViewingRoomId && room.id === activeViewingRoomId) return room;

    const startedMs = Date.parse(room.startedAt);
    const plannedMin =
      typeof room.plannedDurationMin === "number" && Number.isFinite(room.plannedDurationMin)
        ? Math.max(15, Math.min(240, room.plannedDurationMin))
        : 45;
    if (!Number.isFinite(startedMs) || nowMs - startedMs < plannedMin * 60_000) {
      return room;
    }

    settledCount += 1;
    const durationSec = Math.max(60, Math.round((nowMs - startedMs) / 1000));
    const top1 = [...(room.contributors ?? [])].sort((a, b) => b.totalCoins - a.totalCoins)[0];
    const peak = Math.max(room.peakViewerCount || 0, room.viewerCount || 0);
    const recentHighlightLine = [...(room.danmaku ?? [])]
      .reverse()
      .find(d => d.kind === "host_speech" || d.kind === "chat")?.text;
    const endSummary =
      room.endSummary
      || `本场「${room.category}」直播共持续 ${Math.max(1, Math.round(durationSec / 60))} 分钟，最高 ${peak} 人在线${top1 ? `，榜一大佬「${top1.nickname}」贡献 ${top1.totalCoins} 薯币` : ""}${recentHighlightLine ? `；临下播聊到「${recentHighlightLine.slice(0, 24)}」` : ""}。`;

    return {
      ...room,
      status: "ended" as const,
      endedAt: nowIso,
      endedReason: "expired" as const,
      endSummary,
      summaryReport: room.summaryReport ?? {
        durationSec,
        peakViewerCount: peak,
        totalLikes: room.likeCount || 0,
        earnedBeans: room.earnedBeans || 0,
        withdrawableCny: Math.round(((room.earnedBeans || 0) * 0.5) / 10 * 100) / 100,
        newFollowersCount: room.newFollowersCount || 0,
        ...(top1
          ? {
              topContributor: {
                accountId: top1.accountId,
                nickname: top1.nickname,
                totalCoins: top1.totalCoins,
                wealthLevel: top1.wealthLevel,
              },
            }
          : {}),
        highlightHeadline: `${room.hostNickname}下播回顾`,
        highlightSummary: endSummary,
        involvedCharacterIds: room.hostCharacterId ? [room.hostCharacterId] : [],
        endedAt: nowIso,
      },
    };
  });

  if (settledCount > 0) {
    kvSet(
      worldBucketKey(safeWorldId, "live"),
      JSON.stringify({
        ...rawBucket,
        rooms: nextRooms,
        updatedAt: nowIso,
      }),
    );
    emitXhsV2ScopedUpdate({ scope: "world", worldviewId: safeWorldId, bucket: "live" });
  }

  return { settledCount, rooms: nextRooms };
}

/** 判定某角色是否参与指定小红书世界（默认全参与，仅当在 excludedCharacterIds 中时被隔离） */
export function isCharacterInXhsWorld(worldviewId: string, characterId: string): boolean {
  if (!characterId) return false;
  const cfg = loadXhsWorldConfig(worldviewId);
  return !cfg.excludedCharacterIds.includes(characterId);
}

/** 读取指定小红书共享世界内容桶中的热搜词条（按热度降序、排名升序） */
export function loadXhsWorldHotTrends(worldviewId: string): XhsHotTrend[] {
  if (typeof window === "undefined") return [];
  const safeId = normalizeWorldviewId(worldviewId);
  try {
    const raw = kvGet(worldBucketKey(safeId, "content"));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { hotTrends?: unknown };
    if (!Array.isArray(parsed.hotTrends) || parsed.hotTrends.length === 0) return [];
    return (parsed.hotTrends as XhsHotTrend[])
      .filter((t): t is XhsHotTrend => Boolean(t && typeof t === "object" && typeof t.keyword === "string" && t.keyword.trim()))
      .slice()
      .sort((a, b) => {
        const heatDiff = (Number(b.heatValue) || 0) - (Number(a.heatValue) || 0);
        if (heatDiff !== 0) return heatDiff;
        return (Number(a.rank) || 999) - (Number(b.rank) || 999);
      });
  } catch {
    return [];
  }
}

export type XhsHotTrendsPromptBlockOptions = {
  /** 注入词条上限：小红书站内默认 6（建议 5~8），聊天室背景默认 5 */
  limit?: number;
  /** xhs_internal=小红书站内精简榜（排名+词条+标签+短导语）；chat_background=聊天室超精简背景词条 */
  mode?: "xhs_internal" | "chat_background";
};

/**
 * 构造当前世界「小红书实时热搜」轻量提示词块：
 * - 无热搜时返回空字符串，绝不注入空块；
 * - chat_background 模式仅输出 Top 5 极简词条标题，并明确声明为背景环境参考，避免角色生硬播报热搜。
 */
export function buildXhsHotTrendsPromptBlock(
  worldviewId: string,
  options?: XhsHotTrendsPromptBlockOptions,
): string {
  const mode = options?.mode ?? "xhs_internal";
  const defaultLimit = mode === "chat_background" ? 5 : 6;
  const limit = Math.max(1, Math.min(10, Math.round(options?.limit ?? defaultLimit)));
  const trends = loadXhsWorldHotTrends(worldviewId).slice(0, limit);
  if (trends.length === 0) return "";

  if (mode === "chat_background") {
    const lines = trends.map((t, idx) => {
      const kw = t.keyword.trim().replace(/^#+|#+$/g, "").slice(0, 28);
      return `${idx + 1}. ${kw}`;
    });
    return [
      "<xhs_hot_trends_background>",
      "当前世界小红书热搜（仅作公共背景环境信息：只有当用户主动提起相关话题或对话自然契合时才顺带提及，切勿生硬播报或无端背诵热搜榜）：",
      ...lines,
      "</xhs_hot_trends_background>",
    ].join("\n");
  }

  const lines = trends.map((t, idx) => {
    const kw = t.keyword.trim().replace(/^#+|#+$/g, "").slice(0, 28);
    const badge = t.badge ? ` [${t.badge}]` : "";
    const summary = typeof t.summary === "string" && t.summary.trim()
      ? ` — ${t.summary.trim().replace(/\s+/g, " ").slice(0, 34)}`
      : "";
    return `${idx + 1}. #${kw}#${badge}${summary}`;
  });
  return [
    "<xhs_hot_trends>",
    "当前世界小红书实时热搜榜（可作为冲浪语境、吃瓜玩梗或话题灵感，贴合人设自然提及即可，不必强行硬蹭）：",
    ...lines,
    "</xhs_hot_trends>",
  ].join("\n");
}

export function setCharacterParticipationInXhsWorld(
  worldviewId: string,
  characterId: string,
  participating: boolean,
): XhsWorldConfigBucket {
  const cfg = loadXhsWorldConfig(worldviewId);
  const set = new Set(cfg.excludedCharacterIds);
  if (participating) set.delete(characterId);
  else set.add(characterId);
  return saveXhsWorldConfig(worldviewId, {
    ...cfg,
    excludedCharacterIds: Array.from(set),
  });
}

export function setAllCharactersParticipationInXhsWorld(
  worldviewId: string,
  allCharacterIds: string[],
  participating: boolean,
): XhsWorldConfigBucket {
  const cfg = loadXhsWorldConfig(worldviewId);
  return saveXhsWorldConfig(worldviewId, {
    ...cfg,
    excludedCharacterIds: participating ? [] : Array.from(new Set(allCharacterIds.filter(Boolean))),
  });
}

// ── 个人私有桶读写 ─────────────────────────────────────────────────────────────

export function createDefaultUserPrivateBucket(ownerUserId: string): XhsUserPrivateBucket {
  return {
    ownerUserId,
    feedHiddenNoteIds: [],
    notifications: [],
    userInteractions: {
      likedNoteIds: [],
      savedNoteIds: [],
      commentedNoteIds: [],
      likedCommentIds: [],
      dislikedCommentIds: [],
    },
    searchHistory: [],
    blockedAccountIds: [],
    blockedAtById: {},
    leftFanGroupIds: [],
    livePreferences: { ...DEFAULT_XHS_LIVE_PREFERENCES },
    updatedAt: new Date().toISOString(),
  };
}

export function loadXhsUserPrivateBucket(ownerUserId: string): XhsUserPrivateBucket {
  if (typeof window === "undefined") return createDefaultUserPrivateBucket(ownerUserId);
  try {
    const raw = kvGet(userPrivateBucketKey(ownerUserId));
    if (!raw) return createDefaultUserPrivateBucket(ownerUserId);
    const parsed = JSON.parse(raw) as Partial<XhsUserPrivateBucket>;
    return {
      ownerUserId,
      feedHiddenNoteIds: Array.isArray(parsed.feedHiddenNoteIds) ? parsed.feedHiddenNoteIds.map(String) : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
      userInteractions: {
        likedNoteIds: Array.isArray(parsed.userInteractions?.likedNoteIds)
          ? parsed.userInteractions!.likedNoteIds.map(String)
          : [],
        savedNoteIds: Array.isArray(parsed.userInteractions?.savedNoteIds)
          ? parsed.userInteractions!.savedNoteIds.map(String)
          : [],
        commentedNoteIds: Array.isArray(parsed.userInteractions?.commentedNoteIds)
          ? parsed.userInteractions!.commentedNoteIds.map(String)
          : [],
        likedCommentIds: Array.isArray(parsed.userInteractions?.likedCommentIds)
          ? parsed.userInteractions!.likedCommentIds.map(String)
          : [],
        dislikedCommentIds: Array.isArray(parsed.userInteractions?.dislikedCommentIds)
          ? parsed.userInteractions!.dislikedCommentIds.map(String)
          : [],
      },
      searchHistory: Array.isArray(parsed.searchHistory) ? parsed.searchHistory.map(String).slice(0, 16) : [],
      blockedAccountIds: Array.isArray(parsed.blockedAccountIds)
        ? Array.from(new Set(parsed.blockedAccountIds.map(String).filter(Boolean)))
        : [],
      blockedAtById:
        parsed.blockedAtById && typeof parsed.blockedAtById === "object"
          ? (parsed.blockedAtById as Record<string, string>)
          : {},
      leftFanGroupIds: Array.isArray(parsed.leftFanGroupIds)
        ? Array.from(new Set(parsed.leftFanGroupIds.map(String).filter(Boolean)))
        : [],
      livePreferences: parsed.livePreferences
        ? { ...DEFAULT_XHS_LIVE_PREFERENCES, ...parsed.livePreferences }
        : { ...DEFAULT_XHS_LIVE_PREFERENCES },
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultUserPrivateBucket(ownerUserId);
  }
}

export function saveXhsUserPrivateBucket(
  ownerUserId: string,
  bucket: XhsUserPrivateBucket,
): XhsUserPrivateBucket {
  const next: XhsUserPrivateBucket = {
    ...bucket,
    ownerUserId,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(userPrivateBucketKey(ownerUserId), JSON.stringify(next));
    emitXhsV2ScopedUpdate({ scope: "user", ownerUserId, bucket: "private" });
  }
  return next;
}

/** 向指定目标 ownerUserId 的私有桶定向投递通知（跨 user 关注/评论/私信使用） */
export function pushNotificationToOwnerPrivateBucket(
  targetOwnerUserId: string,
  notification: XiaohongshuNotification,
): void {
  if (!targetOwnerUserId || typeof window === "undefined") return;
  const priv = loadXhsUserPrivateBucket(targetOwnerUserId);
  const exists = priv.notifications.some(n => n.id === notification.id);
  if (exists) return;
  saveXhsUserPrivateBucket(targetOwnerUserId, {
    ...priv,
    notifications: [notification, ...priv.notifications].slice(0, 200),
  });
}

// ── 角色独立私有桶读写（xhs:v2:char:<characterId>:private） ────────────────────

const MAX_CHAR_VIEWED_NOTES = 120;
const MAX_CHAR_INTERACTION_IDS = 300;
const MAX_CHAR_NOTIFICATIONS = 200;

export function createDefaultCharacterPrivateBucket(characterId: string): XhsCharacterPrivateBucket {
  return {
    characterId,
    activeAccountId: null,
    viewedNoteIds: [],
    feedHiddenNoteIds: [],
    notifications: [],
    userInteractions: {
      likedNoteIds: [],
      savedNoteIds: [],
      commentedNoteIds: [],
      likedCommentIds: [],
      dislikedCommentIds: [],
    },
    searchHistory: [],
    blockedAccountIds: [],
    blockedAtById: {},
    leftFanGroupIds: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadXhsCharacterPrivateBucket(characterId: string): XhsCharacterPrivateBucket {
  if (typeof window === "undefined" || !characterId) {
    return createDefaultCharacterPrivateBucket(characterId || "");
  }
  try {
    const raw = kvGet(characterPrivateBucketKey(characterId));
    if (!raw) return createDefaultCharacterPrivateBucket(characterId);
    const parsed = JSON.parse(raw) as Partial<XhsCharacterPrivateBucket>;
    return {
      characterId,
      activeAccountId: typeof parsed.activeAccountId === "string" && parsed.activeAccountId.trim()
        ? parsed.activeAccountId.trim()
        : null,
      viewedNoteIds: Array.isArray(parsed.viewedNoteIds)
        ? Array.from(new Set(parsed.viewedNoteIds.map(String).filter(Boolean))).slice(0, MAX_CHAR_VIEWED_NOTES)
        : [],
      feedHiddenNoteIds: Array.isArray(parsed.feedHiddenNoteIds)
        ? Array.from(new Set(parsed.feedHiddenNoteIds.map(String).filter(Boolean)))
        : [],
      notifications: Array.isArray(parsed.notifications) ? parsed.notifications.slice(0, MAX_CHAR_NOTIFICATIONS) : [],
      userInteractions: {
        likedNoteIds: Array.isArray(parsed.userInteractions?.likedNoteIds)
          ? Array.from(new Set(parsed.userInteractions!.likedNoteIds.map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS)
          : [],
        savedNoteIds: Array.isArray(parsed.userInteractions?.savedNoteIds)
          ? Array.from(new Set(parsed.userInteractions!.savedNoteIds.map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS)
          : [],
        commentedNoteIds: Array.isArray(parsed.userInteractions?.commentedNoteIds)
          ? Array.from(new Set(parsed.userInteractions!.commentedNoteIds.map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS)
          : [],
        likedCommentIds: Array.isArray(parsed.userInteractions?.likedCommentIds)
          ? Array.from(new Set(parsed.userInteractions!.likedCommentIds.map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS)
          : [],
        dislikedCommentIds: Array.isArray(parsed.userInteractions?.dislikedCommentIds)
          ? Array.from(new Set(parsed.userInteractions!.dislikedCommentIds.map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS)
          : [],
      },
      searchHistory: Array.isArray(parsed.searchHistory)
        ? Array.from(new Set(parsed.searchHistory.map(String).filter(Boolean))).slice(0, 16)
        : [],
      blockedAccountIds: Array.isArray(parsed.blockedAccountIds)
        ? Array.from(new Set(parsed.blockedAccountIds.map(String).filter(Boolean)))
        : [],
      blockedAtById:
        parsed.blockedAtById && typeof parsed.blockedAtById === "object"
          ? (parsed.blockedAtById as Record<string, string>)
          : {},
      leftFanGroupIds: Array.isArray(parsed.leftFanGroupIds)
        ? Array.from(new Set(parsed.leftFanGroupIds.map(String).filter(Boolean)))
        : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultCharacterPrivateBucket(characterId);
  }
}

export function saveXhsCharacterPrivateBucket(
  characterId: string,
  bucket: XhsCharacterPrivateBucket,
): XhsCharacterPrivateBucket {
  const next: XhsCharacterPrivateBucket = {
    ...bucket,
    characterId,
    viewedNoteIds: Array.from(new Set((bucket.viewedNoteIds ?? []).map(String).filter(Boolean))).slice(0, MAX_CHAR_VIEWED_NOTES),
    feedHiddenNoteIds: Array.from(new Set((bucket.feedHiddenNoteIds ?? []).map(String).filter(Boolean))),
    notifications: Array.isArray(bucket.notifications) ? bucket.notifications.slice(0, MAX_CHAR_NOTIFICATIONS) : [],
    userInteractions: {
      likedNoteIds: Array.from(new Set((bucket.userInteractions?.likedNoteIds ?? []).map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS),
      savedNoteIds: Array.from(new Set((bucket.userInteractions?.savedNoteIds ?? []).map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS),
      commentedNoteIds: Array.from(new Set((bucket.userInteractions?.commentedNoteIds ?? []).map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS),
      likedCommentIds: Array.from(new Set((bucket.userInteractions?.likedCommentIds ?? []).map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS),
      dislikedCommentIds: Array.from(new Set((bucket.userInteractions?.dislikedCommentIds ?? []).map(String).filter(Boolean))).slice(0, MAX_CHAR_INTERACTION_IDS),
    },
    searchHistory: Array.from(new Set((bucket.searchHistory ?? []).map(String).filter(Boolean))).slice(0, 16),
    blockedAccountIds: Array.from(new Set((bucket.blockedAccountIds ?? []).map(String).filter(Boolean))),
    blockedAtById: bucket.blockedAtById ?? {},
    leftFanGroupIds: Array.from(new Set((bucket.leftFanGroupIds ?? []).map(String).filter(Boolean))),
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined" && characterId) {
    kvSet(characterPrivateBucketKey(characterId), JSON.stringify(next));
    emitXhsV2ScopedUpdate({ scope: "character", characterId, bucket: "private" });
  }
  return next;
}

/** 向指定角色的独立私有桶定向投递小红书通知（供后台自动活跃与站内互动使用） */
export function pushNotificationToCharacterPrivateBucket(
  characterId: string,
  notification: XiaohongshuNotification,
): void {
  if (!characterId || typeof window === "undefined") return;
  const priv = loadXhsCharacterPrivateBucket(characterId);
  if (priv.notifications.some(n => n.id === notification.id)) return;
  saveXhsCharacterPrivateBucket(characterId, {
    ...priv,
    notifications: [notification, ...priv.notifications].slice(0, MAX_CHAR_NOTIFICATIONS),
  });
}

/**
 * 沉淀角色后台自动刷小红书 / 站内浏览与互动痕迹到 `xhs:v2:char:<characterId>:private`：
 * - 浏览足迹按最新置顶去重；
 * - 点赞 / 收藏 / 评论分别写入角色私有 userInteractions，查角色手机时可直接看到真实赞过、收藏、评论与足迹。
 */
export function recordCharacterXhsBrowseActivity(params: {
  characterId: string;
  noteId: string;
  viewed?: boolean;
  liked?: boolean;
  saved?: boolean;
  commented?: boolean;
}): XhsCharacterPrivateBucket | null {
  if (!params.characterId || !params.noteId || typeof window === "undefined") return null;
  const priv = loadXhsCharacterPrivateBucket(params.characterId);
  const nextViewed = params.viewed !== false
    ? [params.noteId, ...priv.viewedNoteIds.filter(id => id !== params.noteId)].slice(0, MAX_CHAR_VIEWED_NOTES)
    : priv.viewedNoteIds;
  const nextLiked = params.liked
    ? [params.noteId, ...priv.userInteractions.likedNoteIds.filter(id => id !== params.noteId)]
    : priv.userInteractions.likedNoteIds;
  const nextSaved = params.saved
    ? [params.noteId, ...priv.userInteractions.savedNoteIds.filter(id => id !== params.noteId)]
    : priv.userInteractions.savedNoteIds;
  const nextCommented = params.commented
    ? [params.noteId, ...priv.userInteractions.commentedNoteIds.filter(id => id !== params.noteId)]
    : priv.userInteractions.commentedNoteIds;
  return saveXhsCharacterPrivateBucket(params.characterId, {
    ...priv,
    viewedNoteIds: nextViewed,
    userInteractions: {
      ...priv.userInteractions,
      likedNoteIds: nextLiked,
      savedNoteIds: nextSaved,
      commentedNoteIds: nextCommented,
    },
  });
}

// ── 世界共享池社交扩展（关注边 + 共享私聊 + 共享粉丝群） ───────────────────────

export type XhsWorldSocialRaw = {
  followEdges: XhsFollowEdge[];
  dmThreads: XhsDmThreadV2[];
  fanGroups: XhsFanGroupV2[];
  updatedAt: string;
};

export function createDefaultWorldSocialRaw(): XhsWorldSocialRaw {
  return {
    followEdges: [],
    dmThreads: [],
    fanGroups: [],
    updatedAt: new Date().toISOString(),
  };
}

export function loadXhsWorldSocialRaw(worldviewId: string): XhsWorldSocialRaw {
  const safeId = normalizeWorldviewId(worldviewId);
  if (typeof window === "undefined") return createDefaultWorldSocialRaw();
  try {
    const raw = kvGet(worldBucketKey(safeId, "social"));
    if (!raw) return createDefaultWorldSocialRaw();
    const parsed = JSON.parse(raw) as Partial<XhsWorldSocialRaw>;
    return {
      followEdges: Array.isArray(parsed.followEdges) ? parsed.followEdges : [],
      dmThreads: Array.isArray(parsed.dmThreads) ? parsed.dmThreads : [],
      fanGroups: Array.isArray(parsed.fanGroups) ? parsed.fanGroups : [],
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    };
  } catch {
    return createDefaultWorldSocialRaw();
  }
}

export function saveXhsWorldSocialRaw(worldviewId: string, social: XhsWorldSocialRaw): XhsWorldSocialRaw {
  const safeId = normalizeWorldviewId(worldviewId);
  const next: XhsWorldSocialRaw = {
    ...social,
    updatedAt: new Date().toISOString(),
  };
  if (typeof window !== "undefined") {
    kvSet(worldBucketKey(safeId, "social"), JSON.stringify(next));
    emitXhsV2ScopedUpdate({ scope: "world", worldviewId: safeId, bucket: "social" });
  }
  return next;
}

export function makeCanonicalDmPair(a: string, b: string): [string, string] {
  return a <= b ? [a, b] : [b, a];
}

export function dmThreadMatchesPair(thread: XhsDmThreadV2, accA: string, accB: string): boolean {
  if (thread.participantAccountIds) {
    const [p1, p2] = makeCanonicalDmPair(accA, accB);
    return thread.participantAccountIds[0] === p1 && thread.participantAccountIds[1] === p2;
  }
  return (
    (thread.ownerAccountId === accA && thread.peerAccountId === accB)
    || (thread.ownerAccountId === accB && thread.peerAccountId === accA)
  );
}

/** 将共享私聊会话按当前 viewerAccountId 视角投影为标准 XhsDmThreadV2（peerAccountId 始终指向对方；严格应用单侧删除墓碑） */
export function projectDmThreadForAccount(
  thread: XhsDmThreadV2,
  viewerAccountId: string,
): XhsDmThreadV2 | null {
  const participants = thread.participantAccountIds ?? [thread.ownerAccountId, thread.peerAccountId];
  if (!participants.includes(viewerAccountId)) return null;
  if (thread.deletedForAccountIds?.includes(viewerAccountId)) return null;
  const peerAccountId = participants[0] === viewerAccountId ? participants[1] : participants[0];
  const clearedBefore = thread.clearedBeforeByAccountId?.[viewerAccountId];
  const visibleMessages = thread.messages.filter((m) => {
    if (m.deletedForAccountIds?.includes(viewerAccountId)) return false;
    if (clearedBefore && m.createdAt <= clearedBefore) return false;
    return true;
  });
  const unreadCount =
    thread.unreadByAccountId && typeof thread.unreadByAccountId[viewerAccountId] === "number"
      ? thread.unreadByAccountId[viewerAccountId]
      : thread.ownerAccountId === viewerAccountId
        ? thread.unreadCount
        : 0;
  const peerHasReplied =
    thread.peerHasReplied
    || visibleMessages.some(m => !m.recalled && m.senderAccountId === peerAccountId);
  return {
    ...thread,
    ownerAccountId: viewerAccountId,
    peerAccountId,
    participantAccountIds: makeCanonicalDmPair(viewerAccountId, peerAccountId),
    messages: visibleMessages,
    peerHasReplied,
    unreadCount,
  };
}

// ── 老存档幂等无损迁移：将全部旧 xhs:v2:<ownerUserId>:* 合并入世界共享池 ──────

let migrationRunning = false;

function scoreAccountCompleteness(acc: XhsAccountProfile): number {
  let score = 0;
  if (acc.generationState === "generated") score += 50;
  if (acc.bio && acc.bio !== "暂无简介") score += 10;
  if (acc.livePersona?.personality) score += 20;
  if (acc.tags?.length) score += acc.tags.length * 2;
  if (acc.followerCount > 0) score += 5;
  return score;
}

function mergeIdentityMasks(
  base: XhsAccountProfile["identityMask"],
  incoming: XhsAccountProfile["identityMask"],
  baseOwnerId: string,
  incomingOwnerId: string,
): XhsAccountProfile["identityMask"] {
  if (!base && !incoming) return undefined;
  const isHidden = Boolean(base?.isHidden ?? incoming?.isHidden);
  const exposedPublicly = Boolean(base?.exposedPublicly || incoming?.exposedPublicly);
  const userIds = new Set<string>([
    ...(base?.exposedToUserIds ?? []),
    ...(incoming?.exposedToUserIds ?? []),
  ]);
  // 严守零剧透：旧单用户 exposedToUser: true 只授予原 ownerUserId，绝不升级为 exposedPublicly
  if (base?.exposedToUser && baseOwnerId && (!base.exposedToUserIds || base.exposedToUserIds.length === 0)) {
    userIds.add(baseOwnerId);
  }
  if (incoming?.exposedToUser && incomingOwnerId && (!incoming.exposedToUserIds || incoming.exposedToUserIds.length === 0)) {
    userIds.add(incomingOwnerId);
  }
  const clues: Record<string, { at: string; clue?: string }> = {
    ...(base?.exposedCluesByUserId ?? {}),
    ...(incoming?.exposedCluesByUserId ?? {}),
  };
  if (base?.exposedToUser && baseOwnerId && !clues[baseOwnerId]) {
    clues[baseOwnerId] = { at: base.exposedAt || new Date().toISOString(), clue: base.exposedClue };
  }
  if (incoming?.exposedToUser && incomingOwnerId && !clues[incomingOwnerId]) {
    clues[incomingOwnerId] = { at: incoming.exposedAt || new Date().toISOString(), clue: incoming.exposedClue };
  }
  return {
    isHidden,
    maskReason: base?.maskReason || incoming?.maskReason,
    exposedToUser: exposedPublicly,
    ...(exposedPublicly ? { exposedPublicly: true } : {}),
    ...(userIds.size > 0 ? { exposedToUserIds: Array.from(userIds) } : {}),
    ...(Object.keys(clues).length > 0 ? { exposedCluesByUserId: clues } : {}),
    exposedAt: base?.exposedAt || incoming?.exposedAt,
    exposedClue: base?.exposedClue || incoming?.exposedClue,
  };
}

/**
 * 扫描所有尚未迁移的旧 ownerUserId 桶，幂等无损合并到对应 worldviewId 的世界共享池。
 * - 旧键 xhs:v2:<ownerUserId>:{accounts,content,social,live} 保持只读不删作为回滚基线；
 * - 若导入了旧备份（其中不存在 world:registry 或存在新的未迁移 ownerUserId），会自动触发补迁移。
 */
export type XhsLegacyRepairReport = {
  scannedOwners: number;
  recoveredAccounts: number;
  recoveredCharacters: number;
  recoveredNotes: number;
  repairedCores: number;
};

/**
 * 扫描所有旧 ownerUserId 桶以及各世界池，按真实数据完整性幂等无损合入目标世界池：
 * 1. 严禁在 KV 未 hydrate 完成前执行或写 migratedOwnerUserIds（根治抢跑空迁移）；
 * 2. 即便某 ownerUserId 已被标记为 migrated，若检测到其目标世界池缺失该 owner 的账号或已生成角色档案，
 *    自动触发无损补迁（支持 forceRescan=true 手动全量自愈）；
 * 3. 严禁删除任何旧键 xhs:v2:<ownerUserId>:*。
 */
export function ensureLegacyOwnersMigratedToWorldPool(options?: {
  forceRescan?: boolean;
  targetOwnerUserId?: string;
}): XhsLegacyRepairReport {
  const report: XhsLegacyRepairReport = {
    scannedOwners: 0,
    recoveredAccounts: 0,
    recoveredCharacters: 0,
    recoveredNotes: 0,
    repairedCores: 0,
  };
  if (typeof window === "undefined" || migrationRunning) return report;
  if (!isKvHydrated()) return report;

  const allKeys = kvKeysWithPrefix("xhs:v2:");
  if (allKeys.length === 0) return report;

  // 提取所有旧 ownerUserId（显式排除 world:* 与 char:* 角色独立私有桶，杜绝把 char 误判为旧 ownerUserId）
  const ownerIds = new Set<string>();
  for (const key of allKeys) {
    if (key.startsWith(XHS_V2_WORLD_PREFIX) || key.startsWith(XHS_V2_CHAR_PREFIX)) continue;
    const rest = key.slice("xhs:v2:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) continue;
    const ownerId = rest.slice(0, sep);
    const bucket = rest.slice(sep + 1);
    if (
      ownerId
      && ownerId !== "world"
      && ownerId !== "char"
      && (bucket === "core" || bucket === "accounts" || bucket === "content" || bucket === "social" || bucket === "live")
    ) {
      ownerIds.add(ownerId);
    }
  }
  if (ownerIds.size === 0) return report;

  const registry = loadXhsWorldRegistry();
  const migratedSet = new Set(registry.migratedOwnerUserIds);

  // 不仅看一次性 migratedOwnerUserIds 标记，还按真实数据完整性检查是否漏迁/错位落桶
  const pendingOwners: string[] = [];
  for (const ownerId of Array.from(ownerIds)) {
    if (options?.forceRescan || !migratedSet.has(ownerId)) {
      pendingOwners.push(ownerId);
      continue;
    }
    // 轻量完整性探测：若旧 accounts 桶里存在账号，而当前 worldviewId 的世界池缺少任一旧 user/角色账号，则自动补迁
    try {
      const oldAccRaw = kvGet(`xhs:v2:${ownerId}:accounts`);
      if (!oldAccRaw) continue;
      const oldAccParsed = JSON.parse(oldAccRaw) as Partial<XhsAccountsBucket>;
      const oldAccountsObj = oldAccParsed.accounts && typeof oldAccParsed.accounts === "object" ? oldAccParsed.accounts : null;
      if (!oldAccountsObj || Object.keys(oldAccountsObj).length === 0) continue;

      let core: Partial<XhsCoreBucket> | null = null;
      const coreRaw = kvGet(`xhs:v2:${ownerId}:core`);
      if (coreRaw) core = JSON.parse(coreRaw);
      const wvId = core?.activeWorldviewId
        ? normalizeWorldviewId(core.activeWorldviewId)
        : deriveWorldviewIdFromConfig(core?.worldview);

      const worldAccRaw = kvGet(worldBucketKey(wvId, "accounts"));
      if (!worldAccRaw) {
        pendingOwners.push(ownerId);
        continue;
      }
      const worldAccParsed = JSON.parse(worldAccRaw) as Partial<XhsAccountsBucket>;
      const worldAccountsObj = worldAccParsed.accounts && typeof worldAccParsed.accounts === "object" ? worldAccParsed.accounts : {};
      const missingAny = Object.values(oldAccountsObj).some((acc) => {
        if (!acc || !acc.id) return false;
        if (acc.kind === "user_main" || acc.kind === "user_alt") {
          return !worldAccountsObj[acc.id];
        }
        if (acc.linkedCharacterId && (acc.kind === "character_main" || acc.kind === "character_alt")) {
          const hasById = Boolean(worldAccountsObj[acc.id]);
          const hasSameChar = Object.values(worldAccountsObj).some(
            w => w.kind === acc.kind && w.linkedCharacterId === acc.linkedCharacterId,
          );
          return !hasById && !hasSameChar;
        }
        return false;
      });
      if (missingAny) {
        pendingOwners.push(ownerId);
      }
    } catch {
      // ignore probe errors
    }
  }
  if (pendingOwners.length === 0) return report;
  report.scannedOwners = pendingOwners.length;

  migrationRunning = true;
  try {
    const now = new Date().toISOString();
    for (const ownerId of pendingOwners) {
      let core: Partial<XhsCoreBucket> | null = null;
      let oldAccounts: Partial<XhsAccountsBucket> | null = null;
      let oldContent: Partial<XhsContentBucket> | null = null;
      let oldSocial: Partial<XhsSocialBucket> | null = null;
      let oldLive: Partial<XhsLiveBucket> | null = null;

      try { const r = kvGet(`xhs:v2:${ownerId}:core`); if (r) core = JSON.parse(r); } catch { /* ignore */ }
      try { const r = kvGet(`xhs:v2:${ownerId}:accounts`); if (r) oldAccounts = JSON.parse(r); } catch { /* ignore */ }
      try { const r = kvGet(`xhs:v2:${ownerId}:content`); if (r) oldContent = JSON.parse(r); } catch { /* ignore */ }
      try { const r = kvGet(`xhs:v2:${ownerId}:social`); if (r) oldSocial = JSON.parse(r); } catch { /* ignore */ }
      try { const r = kvGet(`xhs:v2:${ownerId}:live`); if (r) oldLive = JSON.parse(r); } catch { /* ignore */ }

      const worldviewId = core?.activeWorldviewId
        ? normalizeWorldviewId(core.activeWorldviewId)
        : deriveWorldviewIdFromConfig(core?.worldview);

      // 1) 确保世界配置存在
      const existingWorldCfgRaw = kvGet(worldBucketKey(worldviewId, "config"));
      if (!existingWorldCfgRaw) {
        const wCfg = createDefaultWorldConfigBucket(
          worldviewId,
          core?.worldview?.mode === "custom" ? core.worldview.customWorld : undefined,
        );
        kvSet(worldBucketKey(worldviewId, "config"), JSON.stringify(wCfg));
        registry.worlds[worldviewId] = {
          id: worldviewId,
          name: wCfg.name,
          mode: wCfg.mode,
          ...(wCfg.customWorld ? { customWorld: wCfg.customWorld } : {}),
          updatedAt: now,
        };
      }

      // 2) 合并账号桶（user 账号保留各自 ownerUserId；角色账号智能合并防重复；NPC 按 ID/昵称合并）
      let worldAccounts: XhsAccountsBucket = {
        accounts: {},
        xhsIdIndex: {},
        characterAccountIds: {},
        characterGeneratedAt: {},
        updatedAt: now,
      };
      try {
        const raw = kvGet(worldBucketKey(worldviewId, "accounts"));
        if (raw) worldAccounts = { ...worldAccounts, ...JSON.parse(raw) };
      } catch { /* ignore */ }

      const remappedAccountIds = new Map<string, string>();
      const incomingAccounts = oldAccounts?.accounts ? Object.values(oldAccounts.accounts) : [];

      for (const acc of incomingAccounts) {
        if (!acc || !acc.id) continue;
        // 规范化单用户掉马标记到双态模型（绝不升级为 exposedPublicly）
        const normalizedAcc: XhsAccountProfile = acc.identityMask?.isHidden
          ? {
              ...acc,
              identityMask: mergeIdentityMasks(undefined, acc.identityMask, ownerId, ownerId),
            }
          : acc;

        let targetId = normalizedAcc.id;
        const existingById = worldAccounts.accounts[targetId];

        if (normalizedAcc.kind === "character_main" || normalizedAcc.kind === "character_alt") {
          const existingSameChar = existingById ?? Object.values(worldAccounts.accounts).find(
            a => a.kind === normalizedAcc.kind && a.linkedCharacterId && a.linkedCharacterId === normalizedAcc.linkedCharacterId,
          );
          if (existingSameChar) {
            targetId = existingSameChar.id;
            remappedAccountIds.set(normalizedAcc.id, targetId);
            const keepExisting = scoreAccountCompleteness(existingSameChar) >= scoreAccountCompleteness(normalizedAcc);
            const winner = keepExisting ? existingSameChar : { ...normalizedAcc, id: targetId };
            const loser = keepExisting ? normalizedAcc : existingSameChar;
            worldAccounts.accounts[targetId] = {
              ...winner,
              identityMask: mergeIdentityMasks(
                existingSameChar.identityMask,
                normalizedAcc.identityMask,
                existingSameChar.ownerUserId,
                ownerId,
              ),
              followerCount: Math.max(winner.followerCount || 0, loser.followerCount || 0),
              likedAndSavedCount: Math.max(winner.likedAndSavedCount || 0, loser.likedAndSavedCount || 0),
            };
          } else {
            worldAccounts.accounts[targetId] = normalizedAcc;
            report.recoveredAccounts += 1;
            report.recoveredCharacters += 1;
          }
        } else if (normalizedAcc.kind === "npc") {
          const existingNpc = existingById ?? Object.values(worldAccounts.accounts).find(
            a => a.kind === "npc" && a.nickname === normalizedAcc.nickname,
          );
          if (existingNpc) {
            targetId = existingNpc.id;
            remappedAccountIds.set(normalizedAcc.id, targetId);
            const keepExisting = scoreAccountCompleteness(existingNpc) >= scoreAccountCompleteness(normalizedAcc);
            const winner = keepExisting ? existingNpc : { ...normalizedAcc, id: targetId };
            worldAccounts.accounts[targetId] = {
              ...winner,
              livePersona: existingNpc.livePersona ?? normalizedAcc.livePersona,
            };
          } else {
            worldAccounts.accounts[targetId] = normalizedAcc;
          }
        } else {
          // user_main / user_alt：保留原 ownerUserId；若撞 xhsId 则给后合入者分配新号
          const xhsKey = (normalizedAcc.xhsId || "").toLowerCase();
          const occupiedBy = xhsKey ? worldAccounts.xhsIdIndex[xhsKey] : undefined;
          const finalAcc: XhsAccountProfile =
            occupiedBy && occupiedBy !== normalizedAcc.id
              ? { ...normalizedAcc, xhsId: `${normalizedAcc.xhsId.slice(0, 18)}_${ownerId.slice(-4)}` }
              : normalizedAcc;
          if (!worldAccounts.accounts[finalAcc.id]) {
            report.recoveredAccounts += 1;
          }
          worldAccounts.accounts[finalAcc.id] = finalAcc;
        }
      }

      // 同步修复 core.activeUserAccountId / userAccountIds 与 activeWorldviewId 的指向一致性
      if (core) {
        const ownUserAccIds = Object.values(worldAccounts.accounts)
          .filter(a => (a.kind === "user_main" || a.kind === "user_alt") && a.ownerUserId === ownerId)
          .map(a => a.id);
        const mergedUserIds = Array.from(new Set([...(core.userAccountIds ?? []), ...ownUserAccIds]));
        const nextActiveId =
          core.activeUserAccountId && worldAccounts.accounts[core.activeUserAccountId]
            ? core.activeUserAccountId
            : (ownUserAccIds[0] ?? core.activeUserAccountId ?? null);
        const coreNeedsRepair =
          core.activeWorldviewId !== worldviewId
          || nextActiveId !== core.activeUserAccountId
          || mergedUserIds.length !== (core.userAccountIds?.length ?? 0)
          || (!core.registered && ownUserAccIds.length > 0);
        if (coreNeedsRepair) {
          const repairedCore: Partial<XhsCoreBucket> = {
            ...core,
            registered: core.registered || ownUserAccIds.length > 0,
            activeWorldviewId: worldviewId,
            activeUserAccountId: nextActiveId,
            userAccountIds: mergedUserIds,
            updatedAt: now,
          };
          kvSet(`xhs:v2:${ownerId}:core`, JSON.stringify(repairedCore));
          report.repairedCores += 1;
        }
      }

      if (oldAccounts?.characterGeneratedAt) {
        for (const [charId, ts] of Object.entries(oldAccounts.characterGeneratedAt)) {
          if (!worldAccounts.characterGeneratedAt[charId]) {
            worldAccounts.characterGeneratedAt[charId] = ts;
          }
        }
      }

      // 重建全服唯一索引
      const xhsIdIndex: Record<string, string> = {};
      const characterAccountIds: Record<string, string[]> = {};
      for (const acc of Object.values(worldAccounts.accounts)) {
        if (acc.xhsId) xhsIdIndex[acc.xhsId.toLowerCase()] = acc.id;
        if (acc.linkedCharacterId && (acc.kind === "character_main" || acc.kind === "character_alt")) {
          const list = characterAccountIds[acc.linkedCharacterId] ?? [];
          if (!list.includes(acc.id)) list.push(acc.id);
          characterAccountIds[acc.linkedCharacterId] = list;
        }
      }
      worldAccounts.xhsIdIndex = xhsIdIndex;
      worldAccounts.characterAccountIds = characterAccountIds;
      worldAccounts.updatedAt = now;
      kvSet(worldBucketKey(worldviewId, "accounts"), JSON.stringify(worldAccounts));

      // 3) 合并内容桶 + 剥离个人私有互动与通知到 xhs:v2:<ownerId>:private
      let worldContent: { notes: XhsNoteV2[]; hotTrends: XhsHotTrend[]; updatedAt: string } = {
        notes: [],
        hotTrends: [],
        updatedAt: now,
      };
      try {
        const raw = kvGet(worldBucketKey(worldviewId, "content"));
        if (raw) worldContent = { ...worldContent, ...JSON.parse(raw) };
      } catch { /* ignore */ }

      const existingPriv = loadXhsUserPrivateBucket(ownerId);
      const likedNoteIds = new Set(existingPriv.userInteractions.likedNoteIds);
      const savedNoteIds = new Set(existingPriv.userInteractions.savedNoteIds);
      const commentedNoteIds = new Set(existingPriv.userInteractions.commentedNoteIds);
      const likedCommentIds = new Set(existingPriv.userInteractions.likedCommentIds ?? []);
      const dislikedCommentIds = new Set(existingPriv.userInteractions.dislikedCommentIds ?? []);

      if (oldContent?.userInteractions) {
        oldContent.userInteractions.likedNoteIds?.forEach(id => likedNoteIds.add(id));
        oldContent.userInteractions.savedNoteIds?.forEach(id => savedNoteIds.add(id));
        oldContent.userInteractions.commentedNoteIds?.forEach(id => commentedNoteIds.add(id));
      }

      const noteById = new Map<string, XhsNoteV2>(worldContent.notes.map(n => [n.id, n]));
      for (const note of oldContent?.notes ?? []) {
        if (!note || !note.id) continue;
        if (note.liked) likedNoteIds.add(note.id);
        if (note.saved) savedNoteIds.add(note.id);
        for (const c of note.comments ?? []) {
          if (c.liked) likedCommentIds.add(c.id);
          if (c.disliked) dislikedCommentIds.add(c.id);
        }
        const mappedAuthorAccId = note.authorAccountId
          ? (remappedAccountIds.get(note.authorAccountId) ?? note.authorAccountId)
          : note.authorAccountId;
        const cleanNote: XhsNoteV2 = {
          ...note,
          authorAccountId: mappedAuthorAccId,
          liked: false,
          saved: false,
          comments: (note.comments ?? []).map(c => ({ ...c, liked: false, disliked: false })),
        };
        const prev = noteById.get(note.id);
        if (!prev) {
          noteById.set(note.id, cleanNote);
          report.recoveredNotes += 1;
        } else {
          // 合并评论去重
          const seenCommentIds = new Set(prev.comments.map(c => c.id));
          const extraComments = cleanNote.comments.filter(c => !seenCommentIds.has(c.id));
          if (extraComments.length > 0) {
            noteById.set(note.id, {
              ...prev,
              comments: [...prev.comments, ...extraComments],
              commentCount: Math.max(prev.commentCount, prev.comments.length + extraComments.length),
            });
          }
        }
      }
      worldContent.notes = Array.from(noteById.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

      if (Array.isArray(oldContent?.hotTrends) && worldContent.hotTrends.length === 0) {
        worldContent.hotTrends = oldContent.hotTrends;
      }
      worldContent.updatedAt = now;
      kvSet(worldBucketKey(worldviewId, "content"), JSON.stringify(worldContent));

      // 4) 合并社交桶（关注边、共享私聊、粉丝群）
      const worldSocial = loadXhsWorldSocialRaw(worldviewId);
      const activeAccId = core?.activeUserAccountId || core?.userAccountIds?.[0] || `u_${ownerId}_main`;
      const edgeKeySet = new Set(worldSocial.followEdges.map(e => `${e.followerAccountId}->${e.followeeAccountId}`));

      const resolveGraphTargetAccountId = (entry: { type: string; id: string; name: string }): string => {
        if (worldAccounts.accounts[entry.id]) return entry.id;
        if (entry.type === "character") {
          const charMain = `char_${entry.id}_main`;
          if (worldAccounts.accounts[charMain]) return charMain;
          return `char_ref:${entry.id}`;
        }
        return entry.id;
      };

      for (const f of oldSocial?.socialGraph?.following ?? []) {
        const targetId = resolveGraphTargetAccountId(f);
        const k = `${activeAccId}->${targetId}`;
        if (!edgeKeySet.has(k)) {
          edgeKeySet.add(k);
          worldSocial.followEdges.push({
            followerAccountId: activeAccId,
            followeeAccountId: targetId,
            createdAt: f.followedAt || now,
          });
        }
      }
      for (const f of oldSocial?.socialGraph?.followers ?? []) {
        const sourceId = resolveGraphTargetAccountId(f);
        const k = `${sourceId}->${activeAccId}`;
        if (!edgeKeySet.has(k)) {
          edgeKeySet.add(k);
          worldSocial.followEdges.push({
            followerAccountId: sourceId,
            followeeAccountId: activeAccId,
            createdAt: f.followedAt || now,
          });
        }
      }

      // 合并私聊会话
      for (const thread of oldSocial?.dmThreads ?? []) {
        if (!thread || !thread.id) continue;
        const mappedPeer = remappedAccountIds.get(thread.peerAccountId) ?? thread.peerAccountId;
        const pair = makeCanonicalDmPair(thread.ownerAccountId, mappedPeer);
        const existing = worldSocial.dmThreads.find(t => dmThreadMatchesPair(t, pair[0], pair[1]));
        if (!existing) {
          worldSocial.dmThreads.push({
            ...thread,
            peerAccountId: mappedPeer,
            participantAccountIds: pair,
            unreadByAccountId: {
              [thread.ownerAccountId]: thread.unreadCount || 0,
            },
          });
        }
      }

      // 合并粉丝群
      const existingGroupIds = new Set(worldSocial.fanGroups.map(g => g.id));
      for (const group of oldSocial?.fanGroups ?? []) {
        if (!group || !group.id || existingGroupIds.has(group.id)) continue;
        existingGroupIds.add(group.id);
        worldSocial.fanGroups.push({
          ...group,
          ownerAccountId: remappedAccountIds.get(group.ownerAccountId) ?? group.ownerAccountId,
        });
      }
      kvSet(worldBucketKey(worldviewId, "social"), JSON.stringify({ ...worldSocial, updatedAt: now }));

      // 5) 合并直播间
      let worldLive: { activeRoomId: string | null; rooms: XhsLiveRoomRecord[]; updatedAt: string } = {
        activeRoomId: null,
        rooms: [],
        updatedAt: now,
      };
      try {
        const raw = kvGet(worldBucketKey(worldviewId, "live"));
        if (raw) worldLive = { ...worldLive, ...JSON.parse(raw) };
      } catch { /* ignore */ }
      const existingRoomIds = new Set(worldLive.rooms.map(r => r.id));
      for (const room of oldLive?.rooms ?? []) {
        if (!room || !room.id || existingRoomIds.has(room.id)) continue;
        existingRoomIds.add(room.id);
        worldLive.rooms.push(room);
      }
      worldLive.rooms = worldLive.rooms.slice(0, 32);
      kvSet(worldBucketKey(worldviewId, "live"), JSON.stringify({ ...worldLive, updatedAt: now }));

      // 6) 写入个人私有桶（不覆盖已有私有桶的新数据）
      const mergedPriv: XhsUserPrivateBucket = {
        ...existingPriv,
        feedHiddenNoteIds: Array.from(new Set([...existingPriv.feedHiddenNoteIds, ...(oldContent?.feedHiddenNoteIds ?? [])])),
        notifications: existingPriv.notifications.length > 0
          ? existingPriv.notifications
          : (oldContent?.notifications ?? []),
        userInteractions: {
          likedNoteIds: Array.from(likedNoteIds),
          savedNoteIds: Array.from(savedNoteIds),
          commentedNoteIds: Array.from(commentedNoteIds),
          likedCommentIds: Array.from(likedCommentIds),
          dislikedCommentIds: Array.from(dislikedCommentIds),
        },
        searchHistory: Array.from(new Set([...(existingPriv.searchHistory ?? []), ...(oldContent?.searchHistory ?? [])])).slice(0, 16),
        blockedAccountIds: Array.from(new Set([...(existingPriv.blockedAccountIds ?? []), ...(oldSocial?.blockedAccountIds ?? [])])),
        blockedAtById: { ...(oldSocial?.blockedAtById ?? {}), ...(existingPriv.blockedAtById ?? {}) },
        livePreferences: oldLive?.preferences
          ? { ...DEFAULT_XHS_LIVE_PREFERENCES, ...oldLive.preferences }
          : existingPriv.livePreferences,
        updatedAt: now,
      };
      kvSet(userPrivateBucketKey(ownerId), JSON.stringify(mergedPriv));

      migratedSet.add(ownerId);
    }

    registry.migratedOwnerUserIds = Array.from(migratedSet);
    saveXhsWorldRegistry(registry);
  } finally {
    migrationRunning = false;
  }
  return report;
}

/**
 * 跨世界观自动补建/同步当前用户账号：
 * 当用户切换世界观或进入任意 worldviewId 时，若当前世界池缺少该用户的 activeUserAccountId，
 * 自动从其他世界池或旧 xhs:v2:<ownerUserId>:accounts 桶无损同步一份账号资料到当前世界池，
 * 彻底杜绝编辑资料掉回 rednote_user 占位或保存报「账号不存在。」。
 */
export function ensureOwnerUserAccountsInWorldPool(
  ownerUserId: string,
  targetWorldviewId: string,
): { synced: boolean; accountsBucket: XhsAccountsBucket } {
  const safeWorldId = normalizeWorldviewId(targetWorldviewId);
  let targetBucket: XhsAccountsBucket = {
    accounts: {},
    xhsIdIndex: {},
    characterAccountIds: {},
    characterGeneratedAt: {},
    updatedAt: new Date().toISOString(),
  };
  try {
    const raw = kvGet(worldBucketKey(safeWorldId, "accounts"));
    if (raw) targetBucket = { ...targetBucket, ...JSON.parse(raw) };
  } catch { /* ignore */ }

  if (typeof window === "undefined" || !isKvHydrated() || !ownerUserId) {
    return { synced: false, accountsBucket: targetBucket };
  }

  let core: Partial<XhsCoreBucket> | null = null;
  try {
    const rawCore = kvGet(`xhs:v2:${ownerUserId}:core`);
    if (rawCore) core = JSON.parse(rawCore);
  } catch { /* ignore */ }

  if (!core?.registered) {
    return { synced: false, accountsBucket: targetBucket };
  }

  const wantedIds = Array.from(
    new Set([
      ...(core.activeUserAccountId ? [core.activeUserAccountId] : []),
      ...(Array.isArray(core.userAccountIds) ? core.userAccountIds : []),
    ].filter(Boolean)),
  );
  const missingIds = wantedIds.filter(id => !targetBucket.accounts[id]);
  if (missingIds.length === 0 && wantedIds.length > 0) {
    return { synced: false, accountsBucket: targetBucket };
  }

  // 从旧桶 + 所有其他世界池中搜集该 ownerUserId 的已有用户账号
  const foundUserAccounts = new Map<string, XhsAccountProfile>();
  const scanBucketRaw = (raw: string | null) => {
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<XhsAccountsBucket>;
      if (!parsed.accounts || typeof parsed.accounts !== "object") return;
      for (const acc of Object.values(parsed.accounts)) {
        if (!acc || !acc.id) continue;
        if ((acc.kind === "user_main" || acc.kind === "user_alt") && acc.ownerUserId === ownerUserId) {
          const prev = foundUserAccounts.get(acc.id);
          if (!prev || (acc.updatedAt || "") > (prev.updatedAt || "")) {
            foundUserAccounts.set(acc.id, acc);
          }
        }
      }
    } catch { /* ignore */ }
  };

  scanBucketRaw(kvGet(`xhs:v2:${ownerUserId}:accounts`));
  for (const key of kvKeysWithPrefix(XHS_V2_WORLD_PREFIX)) {
    if (key.endsWith(":accounts") && key !== worldBucketKey(safeWorldId, "accounts")) {
      scanBucketRaw(kvGet(key));
    }
  }

  let changed = false;
  for (const acc of Array.from(foundUserAccounts.values())) {
    if (!targetBucket.accounts[acc.id]) {
      targetBucket.accounts[acc.id] = acc;
      changed = true;
    }
  }

  if (changed) {
    const xhsIdIndex: Record<string, string> = {};
    const characterAccountIds: Record<string, string[]> = {};
    for (const acc of Object.values(targetBucket.accounts)) {
      if (acc.xhsId) xhsIdIndex[acc.xhsId.toLowerCase()] = acc.id;
      if (acc.linkedCharacterId && (acc.kind === "character_main" || acc.kind === "character_alt")) {
        const list = characterAccountIds[acc.linkedCharacterId] ?? [];
        if (!list.includes(acc.id)) list.push(acc.id);
        characterAccountIds[acc.linkedCharacterId] = list;
      }
    }
    targetBucket = {
      ...targetBucket,
      xhsIdIndex,
      characterAccountIds,
      updatedAt: new Date().toISOString(),
    };
    kvSet(worldBucketKey(safeWorldId, "accounts"), JSON.stringify(targetBucket));
  }

  return { synced: changed, accountsBucket: targetBucket };
}
