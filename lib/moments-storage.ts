// lib/moments-storage.ts
// KV-DB persistence for Moments (朋友圈) feature.

import type { MomentPost, MomentComment, AIMomentSchedule, PendingReaction } from "./moments-types";
import { loadCharacters } from "./character-storage";
import { kvGet, kvRemove, kvSet, registerDynamicPrefix, registerKvMigration } from "./kv-db";
import { getDefaultBoundUserIdForAccountAlias, getLockedLegacyAccountAliasOwnerId } from "./account-storage";
import { DEFAULT_MOMENTS_BILINGUAL_PROMPT } from "./bilingual-prompt-defaults";
import { canCharacterSeeMomentPost, getVisibleMomentCommentsForCharacter, getVisibleMomentLikesForCharacter } from "./character-world-storage";
import { preserveMomentPostToShortTermMemory } from "./short-term-memory-preserve";
import {
    initMomentsDb,
    dbPutPost,
    dbDeletePost,
    dbReplacePosts,
    dbPutComment,
    dbDeleteComment,
    dbDeleteCommentsByPost,
} from "./moments-db";

const AI_SCHEDULE_KEY = "ai_phone_moments_ai_schedule_v1";
const PENDING_REACTIONS_KEY = "ai_phone_moments_pending_reactions_v1";

registerKvMigration(AI_SCHEDULE_KEY);
registerKvMigration(PENDING_REACTIONS_KEY);

// ── In-memory cache (source of truth for sync reads; mirrored to AiPhoneMomentsDB) ──
// Posts & comments live in IndexedDB as individual rows (no more monolithic kv
// JSON blob). The caches are hydrated once at startup via hydrateMomentsStorage();
// reads before hydration return empty (services/UI start after hydration).
let _postsCache: MomentPost[] | null = null;
export function refreshMomentImageRecord(row: MomentPost) {
    if (_postsCache) _postsCache = _postsCache.map(post => post.id === row.id ? { ...post, photoUrl:row.photoUrl } : post);
}
let _commentsCache: MomentComment[] | null = null;
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;

export function hydrateMomentsStorage(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = initMomentsDb().then(data => {
        _postsCache = data.posts;
        _commentsCache = data.comments;
        _hydrated = true;
    }).catch(err => {
        console.warn("[MomentsStorage] hydration failed, will retry on next call:", err);
        _hydratePromise = null;
    });
    return _hydratePromise;
}

// ── Helpers ──

function isBrowser(): boolean {
    return typeof window !== "undefined";
}

function generateId(prefix: string): string {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

// ── Posts CRUD ──

export function loadMomentPosts(): MomentPost[] {
    return _postsCache ?? [];
}

export function saveMomentPosts(posts: MomentPost[]): void {
    if (!isBrowser()) return;
    _postsCache = posts;
    dbReplacePosts(posts);
}

// ── 朋友圈内容去重 ──
// 同一条 AI 回复里的 [朋友圈] 块可能被多条路径重复派发（工具多轮循环复读、
// 评论/回复/NPC 反应生成时回显原帖、离线推送后重放等），这里按
// "作者 + 归一化文本 + 图片描述" 在时间窗口内判重，兜住所有入库来源。
// 用户手动发帖（authorType === "user"）不做去重。
const DUPLICATE_POST_WINDOW_MS = 24 * 60 * 60 * 1000;

function normalizeMomentText(value: string | undefined): string {
    return (value ?? "").replace(/\s+/g, "");
}

export function findRecentDuplicateMomentPost(
    candidate: Pick<MomentPost, "authorType" | "authorId" | "content"> & { photoDescription?: string },
): MomentPost | null {
    if (candidate.authorType !== "character") return null;
    const content = normalizeMomentText(candidate.content);
    const photoDescription = normalizeMomentText(candidate.photoDescription);
    if (!content && !photoDescription) return null;
    const cutoff = Date.now() - DUPLICATE_POST_WINDOW_MS;
    for (const existing of loadMomentPosts()) { // newest first
        const createdAt = Date.parse(existing.createdAt);
        if (Number.isFinite(createdAt) && createdAt < cutoff) break;
        if (existing.authorType !== "character" || existing.authorId !== candidate.authorId) continue;
        if (normalizeMomentText(existing.content) === content
            && normalizeMomentText(existing.photoDescription) === photoDescription) {
            return existing;
        }
    }
    return null;
}

/** 新增一条朋友圈；角色帖命中内容去重时丢弃并返回 null。 */
export function addMomentPost(post: Omit<MomentPost, "id" | "likes" | "createdAt">): MomentPost | null {
    const duplicate = findRecentDuplicateMomentPost(post);
    if (duplicate) {
        console.warn(`[MomentsStorage] SKIP duplicate moment post from ${post.authorId} (existing ${duplicate.id})`);
        return null;
    }
    const newPost: MomentPost = {
        ...post,
        id: generateId("moment"),
        likes: [],
        createdAt: new Date().toISOString(),
    };
    _postsCache = [newPost, ...loadMomentPosts()]; // newest first
    dbPutPost(newPost);
    return newPost;
}

export function updateMomentPost(postId: string, patch: Partial<MomentPost>): MomentPost | null {
    const posts = loadMomentPosts();
    const idx = posts.findIndex(p => p.id === postId);
    if (idx === -1) return null;

    const updated: MomentPost = { ...posts[idx], ...patch, id: posts[idx].id };
    _postsCache = [...posts];
    _postsCache[idx] = updated;
    dbPutPost(updated);
    return updated;
}

export function deleteMomentPost(postId: string, options?: { preserveShortTermMemory?: boolean }): void {
    const targetPost = loadMomentPosts().find(p => p.id === postId);
    if (targetPost) {
        preserveMomentPostToShortTermMemory(
            targetPost,
            loadMomentComments(postId),
            {
                canSee: canCharacterSeeMomentPost,
                visibleComments: getVisibleMomentCommentsForCharacter,
                visibleLikes: getVisibleMomentLikesForCharacter,
            },
            { preserve: options?.preserveShortTermMemory },
        );
    }
    _postsCache = loadMomentPosts().filter(p => p.id !== postId);
    dbDeletePost(postId);
    // Also delete all comments for this post
    _commentsCache = loadAllMomentComments().filter(c => c.postId !== postId);
    dbDeleteCommentsByPost(postId);
}

// ── Comments CRUD ──

export function loadAllMomentComments(): MomentComment[] {
    return _commentsCache ?? [];
}

export function loadMomentComments(postId: string): MomentComment[] {
    return loadAllMomentComments()
        .filter(c => c.postId === postId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function addMomentComment(comment: Omit<MomentComment, "id" | "createdAt"> & { createdAt?: string }): MomentComment {
    const newComment: MomentComment = {
        ...comment,
        id: generateId("mc"),
        createdAt: comment.createdAt ?? new Date().toISOString(),
    };
    _commentsCache = [...loadAllMomentComments(), newComment];
    dbPutComment(newComment);
    return newComment;
}

export function updateMomentComment(commentId: string, patch: Partial<MomentComment>): MomentComment | null {
    const comments = loadAllMomentComments();
    const idx = comments.findIndex(c => c.id === commentId);
    if (idx === -1) return null;

    const original = comments[idx];
    const updated: MomentComment = {
        ...original,
        ...patch,
        id: original.id,
        postId: original.postId,
        createdAt: original.createdAt,
    };
    _commentsCache = [...comments];
    _commentsCache[idx] = updated;
    dbPutComment(updated);
    return updated;
}

export function deleteMomentComment(commentId: string): void {
    _commentsCache = loadAllMomentComments().filter(c => c.id !== commentId);
    dbDeleteComment(commentId);
}

export function deleteMomentCommentThread(commentId: string): string[] {
    const comments = loadAllMomentComments();
    const deleteIds = new Set<string>([commentId]);
    let changed = true;
    while (changed) {
        changed = false;
        for (const comment of comments) {
            if (comment.replyToCommentId && deleteIds.has(comment.replyToCommentId) && !deleteIds.has(comment.id)) {
                deleteIds.add(comment.id);
                changed = true;
            }
        }
    }

    _commentsCache = comments.filter(c => !deleteIds.has(c.id));
    deleteIds.forEach(id => dbDeleteComment(id));
    return Array.from(deleteIds);
}

// ── Likes ──

export function resolveMomentRecordOwnerId(record?: { userIdentityId?: string | null } | null): string | null {
    const explicit = record?.userIdentityId?.trim();
    if (explicit) return explicit;
    return getLockedLegacyAccountAliasOwnerId();
}

export function isUserMomentLikeMatch(
    like: Pick<MomentPost["likes"][number], "authorType" | "authorId" | "chatAccountId" | "userIdentityId">,
    options: { chatAccountId?: string | null; userIdentityId?: string | null },
): boolean {
    if (like.authorType !== "user") return false;
    const likeAlt = like.chatAccountId || undefined;
    const targetAlt = options.chatAccountId || undefined;
    if (likeAlt !== targetAlt) return false;
    if (targetAlt) return true;
    const targetUid = options.userIdentityId?.trim() || null;
    if (!targetUid) return true;
    const likeOwnerId = resolveMomentRecordOwnerId(like);
    return likeOwnerId === targetUid;
}

export function toggleMomentLike(
    postId: string,
    authorType: "user" | "character",
    authorId: string,
    chatAccountId?: string,
    userIdentityId?: string,
): boolean {
    const posts = loadMomentPosts();
    const post = posts.find(p => p.id === postId);
    if (!post) return false;

    const existingIdx = post.likes.findIndex(l => {
        if (l.authorType !== authorType) return false;
        if (authorType === "user") {
            return isUserMomentLikeMatch(l, { chatAccountId, userIdentityId });
        }
        return l.authorId === authorId;
    });

    if (existingIdx >= 0) {
        post.likes.splice(existingIdx, 1);
        dbPutPost(post); // post is a live ref into the cache; persist just this row
        return false; // unliked
    } else {
        post.likes.push({
            authorType,
            authorId,
            ...(authorType === "user" && userIdentityId ? { userIdentityId } : {}),
            ...(authorType === "user" && chatAccountId ? { chatAccountId } : {}),
            createdAt: new Date().toISOString(),
        });
        dbPutPost(post);
        return true; // liked
    }
}

// ── Visibility Queries ──

/** Get posts visible to a specific character. */
export function getVisiblePosts(characterId: string): MomentPost[] {
    return loadMomentPosts().filter(post => canCharacterSeeMomentPost(post, characterId));
}

/** Get all posts (user sees everything). */
export function getAllPosts(): MomentPost[] {
    return loadMomentPosts();
}

/**
 * Get comments visible to a specific character for a given post.
 * A comment is visible if:
 * - The viewer is the post author, OR
 * - The viewer is the comment author, OR
 * - Both the commenter and viewer are in the post's visibility list (or one is the post author)
 */
export function getVisibleComments(postId: string, viewerCharId: string): MomentComment[] {
    const posts = loadMomentPosts();
    const post = posts.find(p => p.id === postId);
    if (!post) return [];

    return getVisibleMomentCommentsForCharacter(post, viewerCharId, loadMomentComments(postId));
}

// ── AI Schedule ──

export function loadAIMomentSchedule(): AIMomentSchedule[] {
    if (!isBrowser()) return [];
    try {
        const raw = kvGet(AI_SCHEDULE_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch {
        return [];
    }
}

export function saveAIMomentSchedule(schedules: AIMomentSchedule[]): void {
    if (!isBrowser()) return;
    kvSet(AI_SCHEDULE_KEY, JSON.stringify(schedules));
}

export function getOrCreateSchedule(characterId: string): AIMomentSchedule {
    const schedules = loadAIMomentSchedule();
    let entry = schedules.find(s => s.characterId === characterId);
    if (!entry) {
        // First time: set nextPostAfter to a random time based on config
        const cfg = loadMomentsConfig();
        const delayMs = (cfg.postIntervalMinHours * 0.02 + Math.random() * cfg.postIntervalMinHours * 0.08) * 60 * 60 * 1000;
        entry = {
            characterId,
            lastPostTime: 0,
            nextPostAfter: Date.now() + delayMs,
        };
        schedules.push(entry);
        saveAIMomentSchedule(schedules);
    }
    return entry;
}

export function updateScheduleAfterPost(characterId: string): void {
    const schedules = loadAIMomentSchedule();
    const entry = schedules.find(s => s.characterId === characterId);
    if (entry) {
        const cfg = loadMomentsConfig();
        entry.lastPostTime = Date.now();
        const range = cfg.postIntervalMaxHours - cfg.postIntervalMinHours;
        const delayMs = (cfg.postIntervalMinHours + Math.random() * range) * 60 * 60 * 1000;
        entry.nextPostAfter = Date.now() + delayMs;
        saveAIMomentSchedule(schedules);
    }
}

// ── Pending Reactions ──

export function loadPendingReactions(): PendingReaction[] {
    if (!isBrowser()) return [];
    try {
        const raw = kvGet(PENDING_REACTIONS_KEY);
        return raw ? JSON.parse(raw) : [];
    } catch {
        return [];
    }
}

export function savePendingReactions(tasks: PendingReaction[]): void {
    if (!isBrowser()) return;
    kvSet(PENDING_REACTIONS_KEY, JSON.stringify(tasks));
}

export function addPendingReaction(task: Omit<PendingReaction, "id">): void {
    const tasks = loadPendingReactions();
    tasks.push({ ...task, id: generateId("pr") });
    savePendingReactions(tasks);
}

export function removePendingReaction(taskId: string): void {
    const tasks = loadPendingReactions().filter(t => t.id !== taskId);
    savePendingReactions(tasks);
}

// ── Moments Interaction Config ──────────

const MOMENTS_CONFIG_KEY = "ai_phone_moments_config_v1";
registerKvMigration(MOMENTS_CONFIG_KEY);

export type MomentsInteractionConfig = {
    postIntervalMinHours: number;   // 发帖间隔最小（小时）
    postIntervalMaxHours: number;   // 发帖间隔最大（小时）
    firstCommentDelaySec: number;   // 首条评论延迟（秒）
    commentGapSec: number;          // 后续评论间隔（秒）
    npcReactionDelayMin: number;    // NPC互动延迟（分钟）
    replyDelaySec: number;          // 回复评论延迟（秒）
    commentProb: number;            // 评论概率 0-1
    likeProb: number;               // 点赞概率 0-1
    bilingualTranslationEnabled: boolean;   // 朋友圈外语正文自动附简中译文
    collapseBilingualTranslation: boolean;  // 默认折叠中文译文
    bilingualTranslationPrompt: string;
    // 禁止自动发帖的角色（只关调度发帖；评论/点赞/手动立即发帖不受影响）
    autoPostDisabledCharacterIds: string[];
};

export const DEFAULT_MOMENTS_CONFIG: MomentsInteractionConfig = {
    postIntervalMinHours: 24,
    postIntervalMaxHours: 48,
    firstCommentDelaySec: 120,
    commentGapSec: 60,
    npcReactionDelayMin: 20,
    replyDelaySec: 3,
    commentProb: 0.5,
    likeProb: 0.75,
    bilingualTranslationEnabled: true,
    collapseBilingualTranslation: true,
    bilingualTranslationPrompt: DEFAULT_MOMENTS_BILINGUAL_PROMPT,
    autoPostDisabledCharacterIds: [],
};

export function loadMomentsConfig(): MomentsInteractionConfig {
    if (typeof window === "undefined") return DEFAULT_MOMENTS_CONFIG;
    try {
        const raw = kvGet(MOMENTS_CONFIG_KEY);
        if (!raw) return DEFAULT_MOMENTS_CONFIG;
        const merged = { ...DEFAULT_MOMENTS_CONFIG, ...JSON.parse(raw) };
        if (!Array.isArray(merged.autoPostDisabledCharacterIds)) merged.autoPostDisabledCharacterIds = [];
        return merged;
    } catch { return DEFAULT_MOMENTS_CONFIG; }
}

export function saveMomentsConfig(config: MomentsInteractionConfig): void {
    if (typeof window === "undefined") return;
    kvSet(MOMENTS_CONFIG_KEY, JSON.stringify(config));
}

// ── Moments Notification (unread comments/replies, per-user isolated) ──────────

const MOMENTS_LAST_SEEN_KEY = "ai_phone_moments_last_seen_v1";
const MOMENTS_LAST_SEEN_PREFIX = `${MOMENTS_LAST_SEEN_KEY}:`;
registerKvMigration(MOMENTS_LAST_SEEN_KEY);
registerDynamicPrefix(MOMENTS_LAST_SEEN_PREFIX);

export const MOMENTS_LEGACY_COVER_KEY = "moments_cover_asset_id";
export const MOMENTS_LEGACY_SIGNATURE_KEY = "moments_signature";
export const MOMENTS_IDENTITY_PROFILE_KEY = "moments_identity_profiles_v1";

function resolveMomentsLastSeenKey(ownerUserId?: string | null): string {
    const clean = ownerUserId?.trim();
    return clean ? `${MOMENTS_LAST_SEEN_PREFIX}${clean}` : MOMENTS_LAST_SEEN_KEY;
}

export function loadMomentsLastSeen(ownerUserId?: string | null): number {
    if (typeof window === "undefined") return Date.now();
    const scoped = kvGet(resolveMomentsLastSeenKey(ownerUserId));
    if (scoped !== null) return Number(scoped) || 0;
    // 仅旧默认用户兼容回退全局旧水位键，其他新用户不串读
    const legacyOwnerId = getLockedLegacyAccountAliasOwnerId();
    if (!ownerUserId || (legacyOwnerId && ownerUserId === legacyOwnerId)) {
        return Number(kvGet(MOMENTS_LAST_SEEN_KEY)) || 0;
    }
    return 0;
}

export function saveMomentsLastSeen(ownerUserId?: string | null): void {
    if (typeof window === "undefined") return;
    kvSet(resolveMomentsLastSeenKey(ownerUserId), String(Date.now()));
}

/** Get all comments/replies targeting the specified user (strictly isolated by ownerUserId) that are newer than lastSeen. */
export function getUnreadMomentsNotifications(
    ownerUserId?: string | null,
    chatAccountId?: string | null,
): { authorName: string; content: string; type: "comment" | "reply" | "like"; createdAt: string }[] {
    const cleanOwnerId = ownerUserId?.trim() || null;
    const cleanAltId = chatAccountId?.trim() || null;
    const lastSeen = loadMomentsLastSeen(cleanOwnerId);
    const posts = loadMomentPosts();
    const matchesCurrentUserPost = (p: MomentPost): boolean => {
        if (p.authorType !== "user") return false;
        if ((p.chatAccountId || null) !== cleanAltId) return false;
        if (cleanAltId) return true;
        if (!cleanOwnerId) return true;
        return resolveMomentRecordOwnerId(p) === cleanOwnerId;
    };
    const userPostIds = new Set(posts.filter(matchesCurrentUserPost).map(p => p.id));
    const results: { authorName: string; content: string; type: "comment" | "reply" | "like"; createdAt: string }[] = [];

    const chars = loadCharacters();
    const resolveAuthorName = (c: { authorType: string; authorId: string; authorName?: string }) => {
        if (c.authorName) return c.authorName;
        if (c.authorType === "character") return chars.find(ch => ch.id === c.authorId)?.name || c.authorId;
        return c.authorId;
    };

    for (const post of posts) {
        // Likes on current user's posts
        if (userPostIds.has(post.id)) {
            for (const like of post.likes) {
                if (like.authorType === "user") continue;
                const ts = new Date(like.createdAt).getTime();
                if (ts <= lastSeen) continue;
                results.push({ authorName: resolveAuthorName(like), content: "", type: "like", createdAt: like.createdAt });
            }
        }

        // Comments and replies
        const comments = loadMomentComments(post.id);
        const commentById = new Map(comments.map(item => [item.id, item]));
        for (const c of comments) {
            if (c.authorType === "user") continue;
            const ts = new Date(c.createdAt).getTime();
            if (ts <= lastSeen) continue;

            const name = resolveAuthorName(c);

            // Comment on current user's post
            if (userPostIds.has(post.id) && !c.replyToAuthorId) {
                results.push({ authorName: name, content: c.content, type: "comment", createdAt: c.createdAt });
            }
            // Reply to current user's comment
            if (c.replyToAuthorType === "user") {
                const parent = c.replyToCommentId ? commentById.get(c.replyToCommentId) : undefined;
                if (parent && parent.authorType === "user") {
                    if ((parent.chatAccountId || null) !== cleanAltId) continue;
                    if (!cleanAltId && cleanOwnerId && resolveMomentRecordOwnerId(parent) !== cleanOwnerId) continue;
                } else if (!userPostIds.has(post.id)) {
                    // 无法定位父评论且帖子不属于当前用户时，仅旧默认用户兼容
                    const legacyOwnerId = getLockedLegacyAccountAliasOwnerId();
                    if (cleanOwnerId && legacyOwnerId && cleanOwnerId !== legacyOwnerId) continue;
                }
                results.push({ authorName: name, content: c.content, type: "reply", createdAt: c.createdAt });
            }
        }
    }

    return results.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

// ── 历史/默认用户朋友圈数据统计、认领迁移与清理 ──────────

type MomentsIdentityProfileEntry = { coverAssetId?: string; signature?: string };

function readMomentsIdentityProfilesMap(): Record<string, MomentsIdentityProfileEntry> {
    if (!isBrowser()) return {};
    try {
        const raw = kvGet(MOMENTS_IDENTITY_PROFILE_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed as Record<string, MomentsIdentityProfileEntry>
            : {};
    } catch {
        return {};
    }
}

export function countUnassignedLegacyMoments(): {
    posts: number;
    comments: number;
    likes: number;
    hasLegacyProfile: boolean;
} {
    const posts = loadMomentPosts();
    const comments = loadAllMomentComments();
    let unassignedPosts = 0;
    let unassignedLikes = 0;
    for (const post of posts) {
        if (post.authorType === "user" && !post.chatAccountId && !post.userIdentityId) {
            unassignedPosts += 1;
        }
        for (const like of post.likes) {
            if (like.authorType === "user" && !like.chatAccountId && !like.userIdentityId) {
                unassignedLikes += 1;
            }
        }
    }
    const unassignedComments = comments.filter(
        c => c.authorType === "user" && !c.chatAccountId && !c.userIdentityId,
    ).length;
    const hasLegacyProfile = isBrowser() && Boolean(
        kvGet(MOMENTS_LEGACY_COVER_KEY) || kvGet(MOMENTS_LEGACY_SIGNATURE_KEY),
    );
    return {
        posts: unassignedPosts,
        comments: unassignedComments,
        likes: unassignedLikes,
        hasLegacyProfile,
    };
}

export function countMomentsForUserIdentity(
    identityId: string,
    options?: { includeUnassignedLegacy?: boolean },
): { ownPosts: number; unassignedLegacyPosts: number; totalPosts: number; comments: number; likes: number; hasProfile: boolean } {
    const posts = loadMomentPosts();
    const comments = loadAllMomentComments();
    const includeUnassigned = options?.includeUnassignedLegacy === true;
    let ownPosts = 0;
    let unassignedLegacyPosts = 0;
    let likes = 0;
    for (const post of posts) {
        if (post.authorType === "user" && !post.chatAccountId) {
            if (post.userIdentityId === identityId) ownPosts += 1;
            else if (includeUnassigned && !post.userIdentityId) unassignedLegacyPosts += 1;
        }
        for (const like of post.likes) {
            if (like.authorType !== "user" || like.chatAccountId) continue;
            if (like.userIdentityId === identityId || (includeUnassigned && !like.userIdentityId)) {
                likes += 1;
            }
        }
    }
    const commentCount = comments.filter(c => (
        c.authorType === "user"
        && !c.chatAccountId
        && (c.userIdentityId === identityId || (includeUnassigned && !c.userIdentityId))
    )).length;
    const profiles = readMomentsIdentityProfilesMap();
    const ownProfile = profiles[identityId];
    const hasProfile = Boolean(
        ownProfile?.coverAssetId
        || ownProfile?.signature
        || (includeUnassigned && isBrowser() && (kvGet(MOMENTS_LEGACY_COVER_KEY) || kvGet(MOMENTS_LEGACY_SIGNATURE_KEY))),
    );
    return {
        ownPosts,
        unassignedLegacyPosts,
        totalPosts: ownPosts + unassignedLegacyPosts,
        comments: commentCount,
        likes,
        hasProfile,
    };
}

/**
 * 将未归属历史旧朋友圈动态（和/或指定来源用户的朋友圈动态、点赞、评论与封面/签名）无损迁移到目标用户身份。
 */
export function migrateMomentsToUserIdentity(
    targetIdentityId: string,
    options?: {
        fromIdentityId?: string | null;
        includeUnassignedLegacy?: boolean;
        migrateProfileIfEmpty?: boolean;
    },
): { posts: number; comments: number; likes: number; profileMigrated: boolean } {
    const targetId = targetIdentityId.trim();
    if (!targetId) return { posts: 0, comments: 0, likes: 0, profileMigrated: false };
    const fromId = options?.fromIdentityId?.trim() || null;
    const includeUnassigned = options?.includeUnassignedLegacy !== false;

    const shouldMigrate = (userIdentityId?: string): boolean => {
        if (fromId && userIdentityId === fromId) return true;
        if (includeUnassigned && !userIdentityId) return true;
        return false;
    };

    const posts = loadMomentPosts();
    let migratedPosts = 0;
    let migratedLikes = 0;
    const nextPosts = posts.map(post => {
        let changed = false;
        let nextUserIdentityId = post.userIdentityId;
        if (post.authorType === "user" && !post.chatAccountId && shouldMigrate(post.userIdentityId)) {
            nextUserIdentityId = targetId;
            migratedPosts += 1;
            changed = true;
        }
        let likesChanged = false;
        const nextLikes = post.likes.map(like => {
            if (like.authorType === "user" && !like.chatAccountId && shouldMigrate(like.userIdentityId)) {
                migratedLikes += 1;
                likesChanged = true;
                return { ...like, userIdentityId: targetId };
            }
            return like;
        });
        if (!changed && !likesChanged) return post;
        // 若同一用户重复点赞，去重保留最早一条
        const dedupedLikes = likesChanged
            ? nextLikes.filter((like, idx, arr) => {
                if (like.authorType !== "user" || like.chatAccountId) return true;
                return arr.findIndex(other => other.authorType === "user" && !other.chatAccountId && other.userIdentityId === like.userIdentityId) === idx;
            })
            : post.likes;
        const updated: MomentPost = {
            ...post,
            userIdentityId: nextUserIdentityId,
            likes: dedupedLikes,
        };
        dbPutPost(updated);
        return updated;
    });
    if (migratedPosts > 0 || migratedLikes > 0) {
        _postsCache = nextPosts;
    }

    const comments = loadAllMomentComments();
    let migratedComments = 0;
    const nextComments = comments.map(comment => {
        if (comment.authorType === "user" && !comment.chatAccountId && shouldMigrate(comment.userIdentityId)) {
            migratedComments += 1;
            const updated: MomentComment = { ...comment, userIdentityId: targetId };
            dbPutComment(updated);
            return updated;
        }
        return comment;
    });
    if (migratedComments > 0) {
        _commentsCache = nextComments;
    }

    let profileMigrated = false;
    if (options?.migrateProfileIfEmpty !== false && isBrowser()) {
        const profiles = readMomentsIdentityProfilesMap();
        const fromProfile = fromId ? profiles[fromId] : undefined;
        const legacyCover = includeUnassigned ? kvGet(MOMENTS_LEGACY_COVER_KEY) || undefined : undefined;
        const legacySig = includeUnassigned ? kvGet(MOMENTS_LEGACY_SIGNATURE_KEY) || undefined : undefined;
        const sourceCover = fromProfile?.coverAssetId || legacyCover;
        const sourceSig = fromProfile?.signature || legacySig;
        const existingTarget = profiles[targetId] || {};
        const nextTarget: MomentsIdentityProfileEntry = {
            ...existingTarget,
            ...(!existingTarget.coverAssetId && sourceCover ? { coverAssetId: sourceCover } : {}),
            ...(!existingTarget.signature && sourceSig ? { signature: sourceSig } : {}),
        };
        if (nextTarget.coverAssetId !== existingTarget.coverAssetId || nextTarget.signature !== existingTarget.signature) {
            kvSet(MOMENTS_IDENTITY_PROFILE_KEY, JSON.stringify({ ...profiles, [targetId]: nextTarget }));
            profileMigrated = true;
        }
        if (includeUnassigned && (legacyCover || legacySig)) {
            if (legacyCover) kvRemove(MOMENTS_LEGACY_COVER_KEY);
            if (legacySig) kvRemove(MOMENTS_LEGACY_SIGNATURE_KEY);
        }
    }

    if (isBrowser() && (migratedPosts > 0 || migratedComments > 0 || migratedLikes > 0 || profileMigrated)) {
        window.dispatchEvent(new CustomEvent("moments-updated"));
    }
    return {
        posts: migratedPosts,
        comments: migratedComments,
        likes: migratedLikes,
        profileMigrated,
    };
}

/** 清理已删除用户身份的朋友圈个人封面/签名与未读水位残留 KV。 */
export function cleanupMomentsResidualForUser(
    identityId: string,
    options?: { clearLegacyGlobalKeys?: boolean },
): void {
    if (!isBrowser()) return;
    const profiles = readMomentsIdentityProfilesMap();
    if (identityId in profiles) {
        const next = { ...profiles };
        delete next[identityId];
        kvSet(MOMENTS_IDENTITY_PROFILE_KEY, JSON.stringify(next));
    }
    kvRemove(`${MOMENTS_LAST_SEEN_PREFIX}${identityId}`);
    if (options?.clearLegacyGlobalKeys) {
        kvRemove(MOMENTS_LEGACY_COVER_KEY);
        kvRemove(MOMENTS_LEGACY_SIGNATURE_KEY);
        kvRemove(MOMENTS_LAST_SEEN_KEY);
    }
    void getDefaultBoundUserIdForAccountAlias;
}
