"use client";

// lib/xiaohongshu-bg-tasks.ts
// 小红书全链路非直播「后台静默生成任务中心」（完全脱离 React 组件生命周期）：
// 1. 严守边界：仅覆盖小红书非直播一次性生成任务；直播间内实时弹幕拉取/连麦/PK 严禁进入此中心；
// 2. 启动瞬间冻结 ownerUserId 与 activeUserAccountId，落盘前重读最新 KV 并严格写入原归属用户桶，杜绝串档与覆盖；
// 3. 按 taskKey 自动去重，组件卸载后继续闭环执行，重新进入同一页面/弹窗无缝接管运行态；
// 4. 完成后静默广播 XHS_V2_UPDATED_EVENT 并在小红书顶栏提供克制轻提示，绝不强行抢焦点跳屏。

import { useMemo, useSyncExternalStore } from "react";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { incrementEventCounter } from "./memory-storage";
import { maybeRunSummarization } from "./memory-summarizer";
import { resolveCharacterXiaohongshuDisplayName } from "./xiaohongshu-character-profile";
import {
  applyCharacterActivityComment,
  applyCharacterCommentReply,
  applyCharacterMentionReply,
  applyCharacterReaction,
  applyNpcCommentReply,
  applyNpcMoreComments,
  applyNpcReaction,
  generateXiaohongshuCharacterActivity,
  generateXiaohongshuCharacterMentionReply,
  generateXiaohongshuCharacterReactionToUserPost,
  generateXiaohongshuCharacterReplyToUserComment,
  generateXiaohongshuNpcDmReply,
  generateXiaohongshuNpcFeed,
  generateXiaohongshuNpcMoreComments,
  generateXiaohongshuNpcReactionForUserPost,
  generateXiaohongshuNpcReplyToUserComment,
  XiaohongshuGenerationError,
} from "./xiaohongshu-engine";
import {
  generateLivePlazaRoomsWithAI,
  notifyFollowersOnUserLiveStartWithAI,
  type XhsUserLiveNotifyFollowersResult,
} from "./xiaohongshu-live-engine";
import {
  recordXiaohongshuCommentEvent,
  recordXiaohongshuFollowUserEvent,
  recordXiaohongshuPostEvent,
  recordXiaohongshuReplyEvent,
} from "./xiaohongshu-memory";
import {
  loadXiaohongshuState,
  makeXiaohongshuComment,
  makeXiaohongshuNotification,
  makeXiaohongshuNpcId,
  saveXiaohongshuState,
} from "./xiaohongshu-storage";
import type {
  ParsedXiaohongshuCharacterActivity,
  XiaohongshuAccount,
  XiaohongshuComment,
  XiaohongshuNote,
  XiaohongshuNotification,
  XiaohongshuSettings,
  XiaohongshuState,
} from "./xiaohongshu-types";
import {
  ensureNpcAccountProfileOnDemand,
  generateCharacterXhsProfileOnDemand,
  generateImportantNpcCommentsForCharacterPost,
  generateXhsDmReplyV2,
  generateXhsFanGroupRepliesV2,
  generateUserVideoScriptWithAI,
  generateXhsHotTrendsWithAI,
  generateXhsTrendTopicNotesWithAI,
  generateXhsWorldviewWithAI,
  type GenerateCharacterXhsProfileResult,
  type XhsDmReplyResult,
  type XhsGeneratedUserVideoDraft,
} from "./xiaohongshu-v2-engine";
import {
  canAccountCommentNote,
  canAccountViewNote,
  emitXhsV2Updated,
  isCharacterInOwnerXhsWorld,
  loadXhsAutoActivityConfig,
  loadXhsCoreBucket,
  pushNotificationToCharacterPrivateBucket,
  readXhsAccountsBucketRaw,
  recordCharacterXhsBrowseActivity,
  resolveCurrentXhsOwnerUserId,
  resolveXhsWorldviewIdForOwner,
} from "./xiaohongshu-v2-storage";
import { pickXhsBrowseNoteWithRelationBoost } from "./xiaohongshu-relation-bridge";
import type {
  XhsAccountProfile,
  XhsCustomWorldview,
  XhsHotTrend,
  XhsLiveRoomV2,
  XhsNoteV2,
} from "./xiaohongshu-v2-types";

export type XhsBgTaskKind =
  | "feed_refresh"
  | "post_reaction"
  | "comment_reply"
  | "comment_more"
  | "profile_char"
  | "profile_npc"
  | "trends_refresh"
  | "trends_notes"
  | "worldview_gen"
  | "dm_v2"
  | "dm_legacy"
  | "fan_group"
  | "live_plaza"
  | "live_notify_followers"
  | "auto_post"
  | "auto_browse"
  | "video_script_gen";

export type XhsBgTaskStatus = "running" | "success" | "error";

export type XhsBgTaskRecord<T = unknown> = {
  readonly key: string;
  readonly kind: XhsBgTaskKind;
  readonly ownerUserId: string;
  readonly activeUserAccountId: string | null;
  readonly label: string;
  readonly status: XhsBgTaskStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly summary?: string;
  readonly errorMessage?: string;
  readonly errorRawOutput?: string;
  readonly errorParseError?: string;
  readonly result?: T;
  readonly consumed?: boolean;
};

export type XhsBgBannerNotice = {
  readonly id: string;
  readonly ownerUserId: string;
  readonly kind: XhsBgTaskKind;
  readonly taskKey: string;
  readonly tone: "success" | "error";
  readonly text: string;
  readonly createdAt: number;
};

export type XhsBgStoreSnapshot = {
  readonly tasksByKey: Readonly<Record<string, XhsBgTaskRecord>>;
  readonly latestNoticeByOwner: Readonly<Record<string, XhsBgBannerNotice | null>>;
  readonly version: number;
};

export type XhsBgFrozenContext = {
  readonly ownerUserId: string;
  readonly activeUserAccountId: string | null;
  readonly worldviewId: string;
};

// ── 模块级持久化运行态（脱离 React 生命周期） ────────────────────────────────

const inFlightPromises = new Map<string, Promise<unknown>>();
const listeners = new Set<() => void>();
const noticeTimers = new Map<string, number>();

let storeTasks: Record<string, XhsBgTaskRecord> = {};
let storeNotices: Record<string, XhsBgBannerNotice | null> = {};
let storeVersion = 0;

let cachedSnapshot: XhsBgStoreSnapshot = {
  tasksByKey: storeTasks,
  latestNoticeByOwner: storeNotices,
  version: storeVersion,
};

const SERVER_SNAPSHOT: XhsBgStoreSnapshot = {
  tasksByKey: {},
  latestNoticeByOwner: {},
  version: 0,
};

const FINISHED_TASK_TTL_MS = 1000 * 60 * 5;
const NOTICE_AUTO_DISMISS_MS = 4800;

function emitStoreChange(): void {
  storeVersion += 1;
  cachedSnapshot = {
    tasksByKey: { ...storeTasks },
    latestNoticeByOwner: { ...storeNotices },
    version: storeVersion,
  };
  listeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // ignore subscriber errors
    }
  });
}

function pruneStaleFinishedTasks(): void {
  const now = Date.now();
  let mutated = false;
  for (const [key, rec] of Object.entries(storeTasks)) {
    if (rec.status === "running") continue;
    // 世界观/视频分镜生成草稿保留至被消费或下次重新生成，避免用户关窗切走再开丢草稿
    if ((rec.kind === "worldview_gen" || rec.kind === "video_script_gen") && rec.status === "success" && !rec.consumed) continue;
    if (rec.finishedAt && now - rec.finishedAt > FINISHED_TASK_TTL_MS) {
      delete storeTasks[key];
      mutated = true;
    }
  }
  if (mutated) {
    cachedSnapshot = {
      tasksByKey: { ...storeTasks },
      latestNoticeByOwner: { ...storeNotices },
      version: storeVersion,
    };
  }
}

function pushOwnerNotice(notice: XhsBgBannerNotice): void {
  const uid = notice.ownerUserId;
  storeNotices = { ...storeNotices, [uid]: notice };
  if (typeof window !== "undefined") {
    const prevTimer = noticeTimers.get(uid);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
    }
    const timer = window.setTimeout(() => {
      if (storeNotices[uid]?.id === notice.id) {
        storeNotices = { ...storeNotices, [uid]: null };
        emitStoreChange();
      }
      noticeTimers.delete(uid);
    }, NOTICE_AUTO_DISMISS_MS);
    noticeTimers.set(uid, timer);
  }
}

export function dismissXhsBgNotice(ownerUserId: string): void {
  if (!ownerUserId || !storeNotices[ownerUserId]) return;
  if (typeof window !== "undefined") {
    const prevTimer = noticeTimers.get(ownerUserId);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      noticeTimers.delete(ownerUserId);
    }
  }
  storeNotices = { ...storeNotices, [ownerUserId]: null };
  emitStoreChange();
}

export function subscribeXhsBgTasks(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getXhsBgSnapshot(): XhsBgStoreSnapshot {
  return cachedSnapshot;
}

export function getXhsBgServerSnapshot(): XhsBgStoreSnapshot {
  return SERVER_SNAPSHOT;
}

export function getXhsBgTaskRecord<T = unknown>(taskKey: string | null | undefined): XhsBgTaskRecord<T> | null {
  if (!taskKey) return null;
  return (storeTasks[taskKey] as XhsBgTaskRecord<T> | undefined) ?? null;
}

export function isXhsBgTaskRunning(taskKey: string | null | undefined): boolean {
  if (!taskKey) return false;
  return storeTasks[taskKey]?.status === "running";
}

export function hasAnyRunningXhsBgTasks(ownerUserId?: string): boolean {
  return Object.values(storeTasks).some(
    rec => rec.status === "running" && (!ownerUserId || rec.ownerUserId === ownerUserId),
  );
}

// ── 统一规范化 taskKey 构造（确保跨页面/弹窗重开精准去重与无缝接管） ──────────

export function xhsBgFeedRefreshKey(ownerUserId: string): string {
  return `${ownerUserId}:feed:refresh`;
}

export function xhsBgPostReactionKey(ownerUserId: string, noteId: string): string {
  return `${ownerUserId}:post:react:${noteId}`;
}

export function xhsBgCommentReplyKey(ownerUserId: string, noteId: string): string {
  return `${ownerUserId}:comment:reply:${noteId}`;
}

export function xhsBgCommentMoreKey(ownerUserId: string, noteId: string): string {
  return `${ownerUserId}:comment:more:${noteId}`;
}

export function xhsBgCharProfileKey(ownerUserId: string, characterId: string): string {
  return `${ownerUserId}:profile:char:${characterId}`;
}

export function xhsBgNpcProfileKey(ownerUserId: string, nickname: string, hintAccountId?: string): string {
  const token = (hintAccountId || nickname || "npc").trim().toLowerCase();
  return `${ownerUserId}:profile:npc:${token}`;
}

export function xhsBgHotTrendsKey(ownerUserId: string): string {
  return `${ownerUserId}:trends:refresh`;
}

export function xhsBgTrendNotesKey(ownerUserId: string, trendId: string): string {
  return `${ownerUserId}:trends:notes:${trendId}`;
}

export function xhsBgWorldviewGenKey(ownerUserId: string): string {
  return `${ownerUserId}:worldview:gen`;
}

export function xhsBgVideoScriptGenKey(ownerUserId: string): string {
  return `${ownerUserId}:video:script:gen`;
}

export function xhsBgDmV2Key(ownerUserId: string, threadId: string): string {
  return `${ownerUserId}:dm:v2:${threadId}`;
}

export function xhsBgDmLegacyKey(ownerUserId: string, threadId: string): string {
  return `${ownerUserId}:dm:legacy:${threadId}`;
}

export function xhsBgFanGroupKey(ownerUserId: string, groupId: string): string {
  return `${ownerUserId}:fangroup:${groupId}`;
}

export function xhsBgLivePlazaKey(ownerUserId: string): string {
  return `${ownerUserId}:live:plaza:refresh`;
}

export function xhsBgUserLiveNotifyKey(worldviewId: string, roomId: string): string {
  return `world:${worldviewId}:live:notify:${roomId}`;
}

export function xhsBgAutoPostKey(worldviewId: string, characterId: string): string {
  return `world:${worldviewId}:auto:post:${characterId}`;
}

export function xhsBgAutoBrowseKey(worldviewId: string, characterId: string): string {
  return `world:${worldviewId}:auto:browse:${characterId}`;
}

// ── React Hooks（基于 useSyncExternalStore 不可变快照） ──────────────────────

export function useXhsBgStore(): XhsBgStoreSnapshot {
  return useSyncExternalStore(subscribeXhsBgTasks, getXhsBgSnapshot, getXhsBgServerSnapshot);
}

export function useXhsBgTask<T = unknown>(taskKey: string | null | undefined): XhsBgTaskRecord<T> | null {
  const snapshot = useXhsBgStore();
  if (!taskKey) return null;
  return (snapshot.tasksByKey[taskKey] as XhsBgTaskRecord<T> | undefined) ?? null;
}

export function useXhsBgOwnerSummary(ownerUserId: string): {
  runningTasks: XhsBgTaskRecord[];
  runningCount: number;
  latestNotice: XhsBgBannerNotice | null;
} {
  const snapshot = useXhsBgStore();
  return useMemo(() => {
    const runningTasks = Object.values(snapshot.tasksByKey)
      .filter(rec => rec.ownerUserId === ownerUserId && rec.status === "running")
      .sort((a, b) => b.startedAt - a.startedAt);
    return {
      runningTasks,
      runningCount: runningTasks.length,
      latestNotice: snapshot.latestNoticeByOwner[ownerUserId] ?? null,
    };
  }, [snapshot, ownerUserId]);
}

// ── 通用去重后台执行器（启动瞬间冻结上下文） ────────────────────────────────

type RunXhsBgTaskOptions<T> = {
  taskKey: string;
  kind: XhsBgTaskKind;
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  label: string;
  formatSuccessSummary?: (result: T) => string | undefined;
  silentSuccessNotice?: boolean;
  executor: (ctx: XhsBgFrozenContext) => Promise<T>;
};

export function runXhsBgTask<T>(options: RunXhsBgTaskOptions<T>): Promise<T> {
  const existing = inFlightPromises.get(options.taskKey);
  if (existing) {
    return existing as Promise<T>;
  }

  pruneStaleFinishedTasks();

  // 启动瞬间冻结身份与世界上下文，后续落盘严禁回查当前活跃用户
  const frozenOwnerUserId = options.ownerUserId || resolveCurrentXhsOwnerUserId();
  const frozenActiveUserAccountId =
    options.activeUserAccountId !== undefined
      ? options.activeUserAccountId
      : loadXhsCoreBucket(frozenOwnerUserId).activeUserAccountId;
  const frozenWorldviewId = resolveXhsWorldviewIdForOwner(frozenOwnerUserId);

  const ctx: XhsBgFrozenContext = {
    ownerUserId: frozenOwnerUserId,
    activeUserAccountId: frozenActiveUserAccountId,
    worldviewId: frozenWorldviewId,
  };

  const startedAt = Date.now();
  storeTasks[options.taskKey] = {
    key: options.taskKey,
    kind: options.kind,
    ownerUserId: frozenOwnerUserId,
    activeUserAccountId: frozenActiveUserAccountId,
    label: options.label,
    status: "running",
    startedAt,
  };
  emitStoreChange();

  const promise = (async (): Promise<T> => {
    try {
      const result = await options.executor(ctx);
      const finishedAt = Date.now();
      const summary = options.formatSuccessSummary?.(result);
      storeTasks[options.taskKey] = {
        key: options.taskKey,
        kind: options.kind,
        ownerUserId: frozenOwnerUserId,
        activeUserAccountId: frozenActiveUserAccountId,
        label: options.label,
        status: "success",
        startedAt,
        finishedAt,
        summary,
        result,
        consumed: false,
      };
      if (summary && !options.silentSuccessNotice) {
        pushOwnerNotice({
          id: `xhs_bg_ok_${finishedAt}_${Math.random().toString(36).slice(2, 6)}`,
          ownerUserId: frozenOwnerUserId,
          kind: options.kind,
          taskKey: options.taskKey,
          tone: "success",
          text: summary,
          createdAt: finishedAt,
        });
      }
      emitStoreChange();
      // 兜底广播刷新，确保同世界下仍在打开的小红书页面/重新进入时同步最新数据
      emitXhsV2Updated(frozenOwnerUserId, undefined, { scope: "world", worldviewId: frozenWorldviewId });
      return result;
    } catch (err) {
      const finishedAt = Date.now();
      const message = err instanceof Error ? err.message : String(err);
      const isGenErr = err instanceof XiaohongshuGenerationError;
      storeTasks[options.taskKey] = {
        key: options.taskKey,
        kind: options.kind,
        ownerUserId: frozenOwnerUserId,
        activeUserAccountId: frozenActiveUserAccountId,
        label: options.label,
        status: "error",
        startedAt,
        finishedAt,
        errorMessage: message,
        errorRawOutput: isGenErr ? err.rawOutput : undefined,
        errorParseError: isGenErr ? err.parseError : message,
      };
      pushOwnerNotice({
        id: `xhs_bg_err_${finishedAt}_${Math.random().toString(36).slice(2, 6)}`,
        ownerUserId: frozenOwnerUserId,
        kind: options.kind,
        taskKey: options.taskKey,
        tone: "error",
        text: `${options.label}失败：${message.slice(0, 48)}`,
        createdAt: finishedAt,
      });
      emitStoreChange();
      throw err;
    } finally {
      inFlightPromises.delete(options.taskKey);
    }
  })();

  inFlightPromises.set(options.taskKey, promise);
  return promise;
}

export function updateXhsBgTaskLabel(taskKey: string, label: string): void {
  const curr = storeTasks[taskKey];
  if (!curr || curr.status !== "running" || curr.label === label) return;
  storeTasks[taskKey] = { ...curr, label };
  emitStoreChange();
}

export function markXhsBgTaskConsumed(taskKey: string): void {
  const curr = storeTasks[taskKey];
  if (!curr || curr.consumed) return;
  storeTasks[taskKey] = { ...curr, consumed: true };
  emitStoreChange();
}

// ── 内部共享辅助（严格按 frozenOwnerUserId 增量落盘，杜绝覆盖） ──────────────

function accountKey(account: Pick<XiaohongshuAccount, "type" | "id">): string {
  return `${account.type}:${account.id}`;
}

function dedupeAccounts(accounts: XiaohongshuAccount[]): XiaohongshuAccount[] {
  const seen = new Set<string>();
  return accounts.filter((account) => {
    const key = accountKey(account);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function makeNpcAccount(name: string): XiaohongshuAccount {
  const cleanName = name.trim();
  return {
    type: "npc",
    id: makeXiaohongshuNpcId(cleanName),
    name: cleanName,
    followedAt: new Date().toISOString(),
  };
}

function makeCharacterAccount(character: Character): XiaohongshuAccount {
  return {
    type: "character",
    id: character.id,
    name: resolveCharacterXiaohongshuDisplayName(character),
    avatar: character.avatar || undefined,
    followedAt: new Date().toISOString(),
  };
}

function addFollowersToState(
  current: XiaohongshuState,
  accounts: XiaohongshuAccount[],
  note?: XiaohongshuNote,
): { next: XiaohongshuState; added: XiaohongshuAccount[] } {
  const existing = new Set(current.socialGraph.followers.map(accountKey));
  const added = dedupeAccounts(accounts.filter(account => account.name.trim()))
    .filter(account => !existing.has(accountKey(account)))
    .map(account => ({ ...account, followedAt: account.followedAt || new Date().toISOString() }));
  if (added.length === 0) return { next: current, added };
  const notifications = added.map(account =>
    makeXiaohongshuNotification({
      type: "follow" as const,
      noteId: note?.id,
      actorName: account.name,
      text: `${account.name} 关注了你`,
      thumbnailText: note?.title,
      unread: true,
    }),
  );
  return {
    added,
    next: {
      ...current,
      profile: {
        ...current.profile,
        followerCount: current.socialGraph.followers.length + added.length,
      },
      socialGraph: {
        ...current.socialGraph,
        followers: [...added, ...current.socialGraph.followers],
      },
      notifications: [...notifications, ...current.notifications],
    },
  };
}

function isCharacterXiaohongshuAuthor(authorName: string, character: Character, displayName: string): boolean {
  const normalized = authorName.trim();
  if (!normalized) return false;
  return [displayName.trim(), character.name.trim()].filter(Boolean).includes(normalized);
}

function pickCharacterAccountForAutoPost(
  worldviewId: string,
  ownerUserId: string,
  characterId: string,
): XhsAccountProfile | null {
  const accountsBucket = readXhsAccountsBucketRaw(ownerUserId, worldviewId);
  const candidates = Object.values(accountsBucket.accounts).filter(
    acc => (acc.kind === "character_main" || acc.kind === "character_alt") && acc.linkedCharacterId === characterId,
  );
  if (candidates.length === 0) return null;
  return candidates.find(acc => acc.kind === "character_main") ?? candidates[0] ?? null;
}

function createCharacterPostFromActivity(
  character: Character,
  activity: ParsedXiaohongshuCharacterActivity,
  charAccount?: XhsAccountProfile | null,
): XhsNoteV2 | null {
  if (!activity.post) return null;
  const now = new Date().toISOString();
  const isMaskedAlt = Boolean(charAccount && charAccount.kind === "character_alt");
  const displayName = charAccount?.nickname || resolveCharacterXiaohongshuDisplayName(character);
  const noteId = `xhs_char_note_${character.id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const comments = activity.post.comments
    .filter(comment => comment.text)
    .map((comment, index) => {
      const parsedReplyIndex = /^.*_comment_(\d+)$/.exec(comment.replyToCommentId || "")?.[1];
      const isCharacterAuthor = isCharacterXiaohongshuAuthor(comment.authorName, character, displayName);
      return {
        ...makeXiaohongshuComment({
          noteId,
          authorType: isCharacterAuthor ? (isMaskedAlt ? "npc" : "character") : "npc",
          authorId: isCharacterAuthor
            ? (isMaskedAlt && charAccount ? charAccount.id : character.id)
            : makeXiaohongshuNpcId(comment.authorName),
          ...(isCharacterAuthor && charAccount ? { authorAccountId: charAccount.id } : {}),
          authorName: isCharacterAuthor ? displayName : comment.authorName,
          text: comment.text,
          replyTo: comment.replyTo,
          replyToCommentId: parsedReplyIndex ? `${noteId}_comment_${Number(parsedReplyIndex)}` : comment.replyToCommentId,
        }),
        id: `${noteId}_comment_${index + 1}`,
      };
    });
  return {
    id: noteId,
    type: activity.post.type,
    source: isMaskedAlt ? "npc" : "character",
    authorId: isMaskedAlt && charAccount ? charAccount.id : character.id,
    ...(charAccount ? { authorAccountId: charAccount.id, authorXhsId: charAccount.xhsId } : {}),
    ...(isMaskedAlt ? { hiddenCharacterId: character.id } : {}),
    authorName: displayName,
    title: activity.post.title || activity.post.body.slice(0, 24) || "新的笔记",
    body: activity.post.body,
    videoDescription: activity.post.videoDescription,
    coverIcon: activity.post.coverIcon || (activity.post.type === "video" ? "▶" : "✦"),
    tone: "blush",
    tags: activity.post.tags,
    likeCount: activity.post.likeCount,
    saveCount: activity.post.saveCount,
    commentCount: activity.post.commentCount,
    liked: false,
    saved: false,
    recentLikeNames: activity.post.recentLikeNames,
    recentSaveNames: activity.post.recentSaveNames,
    comments,
    imageDescription: activity.post.type === "post" ? activity.post.imageDescription : undefined,
    createdAt: now,
    updatedAt: now,
  };
}

function findAddedCharacterComment(
  before: XiaohongshuNote,
  after: XiaohongshuNote,
  character: Character,
): XiaohongshuComment | null {
  const beforeIds = new Set(before.comments.map(comment => comment.id));
  return (
    after.comments.find(
      comment =>
        !beforeIds.has(comment.id)
        && comment.authorType === "character"
        && comment.authorId === character.id,
    ) ?? null
  );
}

function touchCharacterMemory(character: Character): void {
  incrementEventCounter(character.id);
  maybeRunSummarization(character.id, character.name).catch(err =>
    console.warn("[XiaohongshuBg] Summarization check failed:", err),
  );
}

function recordCharacterThreadCommentEvents(
  character: Character,
  sourceNote: XiaohongshuNote,
  appliedNote: XiaohongshuNote,
  threadComments: XiaohongshuComment[],
): void {
  threadComments
    .filter(
      comment =>
        comment.authorType === "character"
        && comment.authorId === character.id
        && comment.text.trim()
        && (comment.replyToCommentId || comment.replyTo),
    )
    .forEach((comment) => {
      const targetComment = comment.replyToCommentId
        ? appliedNote.comments.find(item => item.id === comment.replyToCommentId)
        : undefined;
      recordXiaohongshuReplyEvent({
        characterId: character.id,
        characterName: character.name,
        note: sourceNote,
        comment,
        targetComment,
      });
    });
}

// ── 1. 刷新发现 / 关注 / 附近信息流（NPC 笔记 + 参与角色动态） ────────────────

export function startXhsFeedRefreshTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  settings?: XiaohongshuSettings;
}): Promise<{ npcCount: number; characterSuccessCount: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgFeedRefreshKey(ownerUserId);

  return runXhsBgTask({
    taskKey,
    kind: "feed_refresh",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "刷新信息流",
    formatSuccessSummary: res =>
      res.characterSuccessCount > 0
        ? `信息流已刷新（+${res.npcCount} 篇笔记与角色动态）`
        : `信息流已刷新（+${res.npcCount} 篇新笔记）`,
    executor: async (ctx) => {
      const initial = loadXiaohongshuState(ctx.ownerUserId);
      const activeSettings = params.settings ?? initial.settings;

      const generated = await generateXiaohongshuNpcFeed(
        activeSettings,
        initial.socialGraph.following.filter(account => account.type === "npc"),
        initial.profile.ipLocation,
        initial.profile.nickname,
      );
      if (generated.length === 0) throw new Error("没有解析到小红书笔记。");

      // 重读最新桶增量合并，严防覆盖期间操作或串档
      const latestAfterNpc = loadXiaohongshuState(ctx.ownerUserId);
      const existingIds = new Set(latestAfterNpc.notes.map(n => n.id));
      const uniqueGenerated = generated.filter(n => !existingIds.has(n.id));
      saveXiaohongshuState(
        {
          ...latestAfterNpc,
          notes: [...uniqueGenerated, ...latestAfterNpc.notes],
        },
        ctx.ownerUserId,
      );

      let characterSuccessCount = 0;
      const participantIds = activeSettings.participantCharacterIds.filter(
        characterId => isCharacterInOwnerXhsWorld(ctx.ownerUserId, characterId),
      );
      if (participantIds.length > 0) {
        updateXhsBgTaskLabel(taskKey, "生成角色动态");
        const allChars = loadCharacters();
        const participants = participantIds
          .map(characterId => allChars.find(item => item.id === characterId))
          .filter((character): character is Character => Boolean(character));

        let firstError: unknown = null;
        for (const character of participants) {
          const snapshotBeforeChar = loadXiaohongshuState(ctx.ownerUserId);
          const visibleForChar = snapshotBeforeChar.notes
            .filter(n => canAccountViewNote(ctx.worldviewId, n, { characterId: character.id }))
            .slice(0, 30);
          let activity: ParsedXiaohongshuCharacterActivity | null = null;
          try {
            activity = await generateXiaohongshuCharacterActivity(
              character.id,
              visibleForChar,
              activeSettings,
            );
          } catch (err) {
            firstError ??= err;
            console.warn("[XiaohongshuBg] Character activity failed:", character.name, err);
            continue;
          }
          if (!activity) continue;
          characterSuccessCount += 1;

          // 再次重读最新桶增量应用该角色动态（评论前再过一次评论权限硬拦截）
          const fresh = loadXiaohongshuState(ctx.ownerUserId);
          const collectedNotifications: XiaohongshuState["notifications"] = [];
          const updatedNotes = fresh.notes.map((note) => {
            if (!canAccountCommentNote(ctx.worldviewId, note, { characterId: character.id })) return note;
            const related = activity.comments.filter(comment => comment.noteId === note.id);
            if (related.length === 0) return note;
            let nextNote = note;
            for (const parsed of related) {
              if (!parsed.text.trim()) continue;
              const result = applyCharacterActivityComment({
                note: nextNote,
                character,
                text: parsed.text,
                liked: parsed.liked,
                saved: parsed.saved,
                thread: parsed.thread,
              });
              nextNote = result.note;
              collectedNotifications.push(...result.notifications);
              recordXiaohongshuCommentEvent({
                characterId: character.id,
                characterName: character.name,
                note,
                comment: result.mainComment,
                liked: parsed.liked,
                saved: parsed.saved,
              });
              recordCharacterThreadCommentEvents(character, note, result.note, result.threadComments);
              touchCharacterMemory(character);
            }
            return nextNote;
          });
          const characterPost = createCharacterPostFromActivity(character, activity);
          if (characterPost) {
            recordXiaohongshuPostEvent({
              characterId: character.id,
              characterName: character.name,
              note: characterPost,
            });
            recordCharacterThreadCommentEvents(character, characterPost, characterPost, characterPost.comments);
            touchCharacterMemory(character);
          }
          saveXiaohongshuState(
            {
              ...fresh,
              notes: characterPost ? [characterPost, ...updatedNotes] : updatedNotes,
              notifications:
                collectedNotifications.length > 0
                  ? [...collectedNotifications, ...fresh.notifications]
                  : fresh.notifications,
            },
            ctx.ownerUserId,
          );
        }

        if (characterSuccessCount === 0 && firstError) {
          throw firstError instanceof Error ? firstError : new Error(String(firstError));
        }
      }

      return { npcCount: uniqueGenerated.length, characterSuccessCount };
    },
  });
}

// ── 2. 发布笔记后的路人 & 角色评论反应（笔记发布同步落盘，反应后台静默执行） ──

export function startXhsPostReactionTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  note: XiaohongshuNote;
  settings?: XiaohongshuSettings;
}): Promise<{ noteId: string; npcComments: number; charReplies: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgPostReactionKey(ownerUserId, params.note.id);

  return runXhsBgTask({
    taskKey,
    kind: "post_reaction",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "生成新笔记互动",
    formatSuccessSummary: res =>
      res.charReplies > 0
        ? `新笔记收到评论与 ${res.charReplies} 位角色互动`
        : "新笔记已收到网友互动",
    executor: async (ctx) => {
      const initial = loadXiaohongshuState(ctx.ownerUserId);
      const activeSettings = params.settings ?? initial.settings;

      // 1. NPC 评论与点赞/关注反应（仅当笔记对匿名路人可见且评论区允许路人评论时触发，严防私密/受限帖穿帮）
      let npcComments = 0;
      const npcCanInteract =
        canAccountViewNote(ctx.worldviewId, params.note, { isNpc: true })
        && canAccountCommentNote(ctx.worldviewId, params.note, { isNpc: true });
      if (npcCanInteract) {
        const npcReaction = await generateXiaohongshuNpcReactionForUserPost(params.note, activeSettings);
        const freshAfterNpc = loadXiaohongshuState(ctx.ownerUserId);
        const targetNoteForNpc = freshAfterNpc.notes.find(n => n.id === params.note.id);
        if (targetNoteForNpc && canAccountCommentNote(ctx.worldviewId, targetNoteForNpc, { isNpc: true })) {
          const npcApplied = applyNpcReaction(targetNoteForNpc, npcReaction);
          npcComments = Math.max(0, npcApplied.note.comments.length - targetNoteForNpc.comments.length);
          const npcFollowerAccounts = npcReaction.followerNames.map(makeNpcAccount);
          let nextAfterNpc: XiaohongshuState = {
            ...freshAfterNpc,
            notes: freshAfterNpc.notes.map(n => (n.id === targetNoteForNpc.id ? npcApplied.note : n)),
            notifications: [...npcApplied.notifications, ...freshAfterNpc.notifications],
          };
          nextAfterNpc = addFollowersToState(nextAfterNpc, npcFollowerAccounts, targetNoteForNpc).next;
          saveXiaohongshuState(nextAfterNpc, ctx.ownerUserId);
        }
      }

      // 2. 参与角色评论反应（逐个校验可见性与评论权限硬拦截）
      let charReplies = 0;
      const allChars = loadCharacters();
      if (activeSettings.participantCharacterIds.length > 0) {
        updateXhsBgTaskLabel(taskKey, "等待角色互动");
      }
      for (const characterId of activeSettings.participantCharacterIds) {
        if (!isCharacterInOwnerXhsWorld(ctx.ownerUserId, characterId)) continue;
        if (Math.random() * 100 > activeSettings.sendToCharacterProbability) continue;
        const character = allChars.find(item => item.id === characterId);
        if (!character) continue;

        const beforeCharState = loadXiaohongshuState(ctx.ownerUserId);
        const latestNote = beforeCharState.notes.find(n => n.id === params.note.id);
        if (!latestNote) break;
        if (
          !canAccountViewNote(ctx.worldviewId, latestNote, { characterId })
          || !canAccountCommentNote(ctx.worldviewId, latestNote, { characterId })
        ) {
          continue;
        }

        const reaction = await generateXiaohongshuCharacterReactionToUserPost(
          characterId,
          latestNote,
          activeSettings,
        );
        if (!reaction?.comment.trim()) continue;

        const freshForChar = loadXiaohongshuState(ctx.ownerUserId);
        const liveNote = freshForChar.notes.find(n => n.id === params.note.id);
        if (!liveNote) break;

        const applied = applyCharacterReaction(liveNote, character, reaction);
        const addedComment = findAddedCharacterComment(liveNote, applied.note, character);
        let nextAfterCharacter: XiaohongshuState = {
          ...freshForChar,
          notes: freshForChar.notes.map(n => (n.id === liveNote.id ? applied.note : n)),
          notifications: [...applied.notifications, ...freshForChar.notifications],
        };
        if (addedComment) {
          charReplies += 1;
          recordXiaohongshuCommentEvent({
            characterId: character.id,
            characterName: character.name,
            note: liveNote,
            comment: addedComment,
            liked: reaction.liked,
            saved: reaction.saved,
          });
          recordCharacterThreadCommentEvents(character, liveNote, applied.note, applied.threadComments);
          touchCharacterMemory(character);
        }
        if (reaction.followedAuthor) {
          const followerResult = addFollowersToState(
            nextAfterCharacter,
            [makeCharacterAccount(character)],
            liveNote,
          );
          nextAfterCharacter = followerResult.next;
          if (followerResult.added.length > 0) {
            recordXiaohongshuFollowUserEvent({
              characterId: character.id,
              characterName: character.name,
              userDisplayName: liveNote.authorName,
            });
            touchCharacterMemory(character);
          }
        }
        saveXiaohongshuState(nextAfterCharacter, ctx.ownerUserId);
      }

      return { noteId: params.note.id, npcComments, charReplies };
    },
  });
}

// ── 3. 评论区回复（含 @角色回复、角色作者回复、路人回复） ───────────────────

export function startXhsCommentReplyTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  noteId: string;
  userComment: XiaohongshuComment;
  commentForEngine: XiaohongshuComment;
  replyTarget?: XiaohongshuComment;
  mentionCharacterId?: string;
  settings?: XiaohongshuSettings;
}): Promise<{ noteId: string; repliedCount: number; noConfigHint?: string }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgCommentReplyKey(ownerUserId, params.noteId);

  return runXhsBgTask({
    taskKey,
    kind: "comment_reply",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: params.mentionCharacterId ? "生成 @角色回复" : "生成评论区回复",
    formatSuccessSummary: res =>
      res.noConfigHint
        ? undefined
        : res.repliedCount > 0
          ? `评论区收到 ${res.repliedCount} 条新回复`
          : undefined,
    executor: async (ctx) => {
      const initial = loadXiaohongshuState(ctx.ownerUserId);
      const activeSettings = params.settings ?? initial.settings;
      const allChars = loadCharacters();
      let repliedCount = 0;

      // A. @指定角色（必须先校验对方可见性与评论权限）
      if (params.mentionCharacterId) {
        const mentionCharacter = allChars.find(c => c.id === params.mentionCharacterId);
        const latestNote = initial.notes.find(n => n.id === params.noteId);
        if (!mentionCharacter || !latestNote) {
          return { noteId: params.noteId, repliedCount: 0 };
        }
        if (
          !canAccountViewNote(ctx.worldviewId, latestNote, { characterId: mentionCharacter.id })
          || !canAccountCommentNote(ctx.worldviewId, latestNote, { characterId: mentionCharacter.id })
        ) {
          return {
            noteId: params.noteId,
            repliedCount: 0,
            noConfigHint: `受当前笔记权限或黑名单限制，${mentionCharacter.name} 无法查看或回复此评论`,
          };
        }
        const reaction = await generateXiaohongshuCharacterMentionReply(
          mentionCharacter.id,
          latestNote,
          params.commentForEngine,
          params.replyTarget,
          activeSettings,
        );
        if (!reaction) {
          return { noteId: params.noteId, repliedCount: 0, noConfigHint: "该角色暂时没有可用的小红书回复配置" };
        }
        if (reaction.comment.trim()) {
          const fresh = loadXiaohongshuState(ctx.ownerUserId);
          const liveNote = fresh.notes.find(n => n.id === params.noteId);
          if (liveNote) {
            const applied = applyCharacterMentionReply(liveNote, mentionCharacter, reaction, params.userComment.id);
            const addedComment = findAddedCharacterComment(liveNote, applied.note, mentionCharacter);
            if (addedComment) {
              repliedCount += Math.max(1, applied.note.comments.length - liveNote.comments.length);
              recordXiaohongshuReplyEvent({
                characterId: mentionCharacter.id,
                characterName: mentionCharacter.name,
                note: liveNote,
                comment: addedComment,
                targetComment: params.userComment,
              });
              recordCharacterThreadCommentEvents(mentionCharacter, liveNote, applied.note, applied.threadComments);
              touchCharacterMemory(mentionCharacter);
            }
            saveXiaohongshuState(
              {
                ...fresh,
                notes: fresh.notes.map(n => (n.id === liveNote.id ? applied.note : n)),
                notifications: [...applied.notifications, ...fresh.notifications],
              },
              ctx.ownerUserId,
            );
          }
        }
        return { noteId: params.noteId, repliedCount };
      }

      // B. 若评论在角色帖子下或回复角色评论，先触发角色回复
      const noteBefore = initial.notes.find(n => n.id === params.noteId);
      if (!noteBefore) return { noteId: params.noteId, repliedCount: 0 };

      const roleCharacterId =
        params.replyTarget?.authorType === "character"
          ? params.replyTarget.authorId
          : noteBefore.source === "character"
            ? noteBefore.authorId
            : "";
      const character = roleCharacterId ? allChars.find(item => item.id === roleCharacterId) : undefined;
      if (
        character
        && canAccountViewNote(ctx.worldviewId, noteBefore, { characterId: character.id })
        && canAccountCommentNote(ctx.worldviewId, noteBefore, { characterId: character.id })
      ) {
        try {
          const reaction = await generateXiaohongshuCharacterReplyToUserComment(
            character.id,
            noteBefore,
            params.commentForEngine,
            params.replyTarget,
            activeSettings,
          );
          if (reaction?.comment.trim()) {
            const fresh = loadXiaohongshuState(ctx.ownerUserId);
            const liveNote = fresh.notes.find(n => n.id === params.noteId);
            if (liveNote) {
              const applied = applyCharacterCommentReply(liveNote, character, reaction, params.userComment.id);
              const addedComment = findAddedCharacterComment(liveNote, applied.note, character);
              if (addedComment) {
                repliedCount += Math.max(1, applied.note.comments.length - liveNote.comments.length);
                recordXiaohongshuReplyEvent({
                  characterId: character.id,
                  characterName: character.name,
                  note: liveNote,
                  comment: addedComment,
                  targetComment: params.userComment,
                });
                recordCharacterThreadCommentEvents(character, liveNote, applied.note, applied.threadComments);
                touchCharacterMemory(character);
              }
              saveXiaohongshuState(
                {
                  ...fresh,
                  notes: fresh.notes.map(n => (n.id === liveNote.id ? applied.note : n)),
                  notifications: [...applied.notifications, ...fresh.notifications],
                },
                ctx.ownerUserId,
              );
            }
          }
        } catch (err) {
          console.warn("[XiaohongshuBg] Character comment reply failed:", err);
        }
      }

      // C. 路人 NPC 回复（先校验匿名 NPC 可见与可评权限）
      const beforeNpcState = loadXiaohongshuState(ctx.ownerUserId);
      const noteForNpc = beforeNpcState.notes.find(n => n.id === params.noteId);
      if (
        !noteForNpc
        || !canAccountViewNote(ctx.worldviewId, noteForNpc, { isNpc: true })
        || !canAccountCommentNote(ctx.worldviewId, noteForNpc, { isNpc: true })
      ) {
        return { noteId: params.noteId, repliedCount };
      }

      const npcReply = await generateXiaohongshuNpcReplyToUserComment(
        noteForNpc,
        params.commentForEngine,
        activeSettings,
        params.replyTarget,
      );
      const freshAfterNpc = loadXiaohongshuState(ctx.ownerUserId);
      const liveNoteForNpc = freshAfterNpc.notes.find(n => n.id === params.noteId);
      if (liveNoteForNpc) {
        const npcApplied = applyNpcCommentReply(liveNoteForNpc, npcReply, params.userComment.id);
        repliedCount += Math.max(0, npcApplied.note.comments.length - liveNoteForNpc.comments.length);
        saveXiaohongshuState(
          {
            ...freshAfterNpc,
            notes: freshAfterNpc.notes.map(n => (n.id === liveNoteForNpc.id ? npcApplied.note : n)),
            notifications: [...npcApplied.notifications, ...freshAfterNpc.notifications],
          },
          ctx.ownerUserId,
        );
      }

      return { noteId: params.noteId, repliedCount };
    },
  });
}

// ── 4. 评论区「加载更多评论」 ────────────────────────────────────────────────

export function startXhsMoreCommentsTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  noteId: string;
  settings?: XiaohongshuSettings;
}): Promise<{ noteId: string; addedCount: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgCommentMoreKey(ownerUserId, params.noteId);

  return runXhsBgTask({
    taskKey,
    kind: "comment_more",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "加载更多评论",
    formatSuccessSummary: res => `已加载 ${res.addedCount} 条新评论`,
    executor: async (ctx) => {
      const initial = loadXiaohongshuState(ctx.ownerUserId);
      const activeSettings = params.settings ?? initial.settings;
      const sourceNote = initial.notes.find(n => n.id === params.noteId);
      if (!sourceNote) throw new Error("找不到该篇笔记。");
      if (
        !canAccountViewNote(ctx.worldviewId, sourceNote, { isNpc: true })
        || !canAccountCommentNote(ctx.worldviewId, sourceNote, { isNpc: true })
      ) {
        throw new Error("当前笔记未开放陌生人评论，无法加载更多路人评论。");
      }

      const reaction = await generateXiaohongshuNpcMoreComments(sourceNote, activeSettings);
      const addedCount = reaction.comments.filter(comment => comment.text).length;
      if (addedCount === 0) throw new Error("没有解析到新的小红书评论。");

      const fresh = loadXiaohongshuState(ctx.ownerUserId);
      const liveNote = fresh.notes.find(n => n.id === params.noteId);
      if (liveNote) {
        const updatedNote = applyNpcMoreComments(liveNote, reaction);
        saveXiaohongshuState(
          {
            ...fresh,
            notes: fresh.notes.map(item => (item.id === liveNote.id ? updatedNote : item)),
          },
          ctx.ownerUserId,
        );
      }
      return { noteId: params.noteId, addedCount };
    },
  });
}

// ── 5. 角色首次点击按需生成账号与初始笔记（含强制重生成） ───────────────────

export function startXhsCharProfileTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  characterId: string;
  characterName?: string;
  forceRegenerate?: boolean;
}): Promise<GenerateCharacterXhsProfileResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgCharProfileKey(ownerUserId, params.characterId);
  const displayName = params.characterName || "角色";

  return runXhsBgTask({
    taskKey,
    kind: "profile_char",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: params.forceRegenerate ? `重建「${displayName}」主页` : `加载「${displayName}」主页`,
    formatSuccessSummary: res =>
      res.publicAccount
        ? `「${res.publicAccount.nickname}」小红书主页已就绪`
        : `${displayName}未公开小红书大号`,
    executor: async (ctx) =>
      generateCharacterXhsProfileOnDemand({
        characterId: params.characterId,
        ownerUserId: ctx.ownerUserId,
        forceRegenerate: params.forceRegenerate,
      }),
  });
}

// ── 6. 任意 NPC 主页懒加载 ──────────────────────────────────────────────────

export function startXhsNpcProfileTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  nickname: string;
  hintAccountId?: string;
  contextSnippet?: string;
}): Promise<XhsAccountProfile> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgNpcProfileKey(ownerUserId, params.nickname, params.hintAccountId);

  return runXhsBgTask({
    taskKey,
    kind: "profile_npc",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: `加载「${params.nickname}」主页`,
    formatSuccessSummary: acc => `「${acc.nickname}」小红书主页已就绪`,
    executor: async (ctx) =>
      ensureNpcAccountProfileOnDemand({
        ownerUserId: ctx.ownerUserId,
        nickname: params.nickname,
        hintAccountId: params.hintAccountId,
        contextSnippet: params.contextSnippet,
      }),
  });
}

// ── 7. 刷新实时热搜榜 ───────────────────────────────────────────────────────

export function startXhsHotTrendsTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
} = {}): Promise<XhsHotTrend[]> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgHotTrendsKey(ownerUserId);

  return runXhsBgTask({
    taskKey,
    kind: "trends_refresh",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "刷新实时热搜",
    formatSuccessSummary: trends => `已刷新 ${trends.length} 条实时热搜`,
    executor: async ctx => generateXhsHotTrendsWithAI(ctx.ownerUserId),
  });
}

// ── 8. 热搜词条讨论流补全 ───────────────────────────────────────────────────

export function startXhsTrendNotesTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  trend: XhsHotTrend;
}): Promise<XhsNoteV2[]> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgTrendNotesKey(ownerUserId, params.trend.id);

  return runXhsBgTask({
    taskKey,
    kind: "trends_notes",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: `补全「${params.trend.keyword.slice(0, 12)}」讨论`,
    formatSuccessSummary: added =>
      added.length > 0 ? `热搜「${params.trend.keyword.slice(0, 12)}」已补全 ${added.length} 篇讨论` : undefined,
    executor: async ctx => generateXhsTrendTopicNotesWithAI(params.trend, ctx.ownerUserId),
  });
}

// ── 9. AI 一键生成小红书世界观（结果持久化缓存于任务记录，关窗再开可无损回填） ─

export function startXhsWorldviewGenTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  keywords: string[];
  seedDescription?: string;
}): Promise<XhsCustomWorldview> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgWorldviewGenKey(ownerUserId);

  return runXhsBgTask({
    taskKey,
    kind: "worldview_gen",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "构筑世界观生态",
    formatSuccessSummary: wv => `世界观「${wv.name}」已生成，打开世界观设置即可应用`,
    executor: async () =>
      generateXhsWorldviewWithAI({
        keywords: params.keywords,
        seedDescription: params.seedDescription,
      }),
  });
}

// ── 9b. 批次 4C：AI 一键生成用户视频笔记分镜（脱离弹窗运行，关窗再开可回填草稿） ─

export function startXhsVideoScriptGenTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  idea: string;
  aspectMood?: string;
  sceneCount?: number;
}): Promise<XhsGeneratedUserVideoDraft> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgVideoScriptGenKey(ownerUserId);

  return runXhsBgTask({
    taskKey,
    kind: "video_script_gen",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "生成视频分镜脚本",
    formatSuccessSummary: draft => `视频分镜《${draft.title}》（${draft.scenes.length} 帧）已就绪，打开发布页即可微调`,
    executor: async (ctx) =>
      generateUserVideoScriptWithAI({
        ownerUserId: ctx.ownerUserId,
        idea: params.idea,
        aspectMood: params.aspectMood,
        sceneCount: params.sceneCount,
      }),
  });
}

// ── 10. 小红书 v2 私信回复 ──────────────────────────────────────────────────

// 追踪当前处于前台的 v2 私信会话（退出会话后再收到后台回复自动标未读红点）
const activeOpenDmV2Threads = new Set<string>();

export function registerOpenXhsDmV2Thread(ownerUserId: string, threadId: string): () => void {
  const token = `${ownerUserId}:${threadId}`;
  activeOpenDmV2Threads.add(token);
  return () => {
    activeOpenDmV2Threads.delete(token);
  };
}

export function startXhsDmV2ReplyTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  threadId: string;
  peerNickname?: string;
}): Promise<XhsDmReplyResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgDmV2Key(ownerUserId, params.threadId);
  const peerLabel = params.peerNickname || "对方";

  return runXhsBgTask({
    taskKey,
    kind: "dm_v2",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: `等待「${peerLabel}」私信回复`,
    formatSuccessSummary: res => {
      if (res.maskExposed) return `「${peerLabel}」的小红书马甲已掉马！`;
      if (res.followedBack) return `「${peerLabel}」回复了私信并回关了你`;
      return `「${peerLabel}」发来 ${res.repliedCount} 条新私信`;
    },
    executor: async ctx =>
      generateXhsDmReplyV2({
        ownerUserId: ctx.ownerUserId,
        threadId: params.threadId,
        shouldMarkUnread: () => !activeOpenDmV2Threads.has(`${ctx.ownerUserId}:${params.threadId}`),
      }),
  });
}

// ── 10b. 旧版私信回复（向后兼容历史通知流私信） ─────────────────────────────

export function startXhsLegacyDmReplyTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  threadId: string;
  threadName: string;
  userName: string;
  messages: XiaohongshuNotification[];
  latestUserText: string;
  settings?: XiaohongshuSettings;
  isThreadCurrentlyOpen?: () => boolean;
}): Promise<{ repliedCount: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgDmLegacyKey(ownerUserId, params.threadId);

  return runXhsBgTask({
    taskKey,
    kind: "dm_legacy",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: `等待「${params.threadName}」私信回复`,
    formatSuccessSummary: res =>
      res.repliedCount > 0 ? `「${params.threadName}」发来 ${res.repliedCount} 条新私信` : undefined,
    executor: async (ctx) => {
      const initial = loadXiaohongshuState(ctx.ownerUserId);
      const activeSettings = params.settings ?? initial.settings;
      const reply = await generateXiaohongshuNpcDmReply({
        threadName: params.threadName,
        userName: params.userName,
        messages: params.messages,
        latestUserText: params.latestUserText,
        settings: activeSettings,
      });

      const isOpen = Boolean(params.isThreadCurrentlyOpen?.());
      const replies = reply.messages
        .filter(Boolean)
        .map((message, index) => ({
          ...makeXiaohongshuNotification({
            type: "dm" as const,
            actorName: params.threadName,
            text: message,
            thumbnailText: "私信",
            direction: "incoming" as const,
            threadId: params.threadId,
            threadName: params.threadName,
            unread: !isOpen,
          }),
          createdAt: new Date(Date.now() + index + 1).toISOString(),
        }));

      if (replies.length > 0) {
        const fresh = loadXiaohongshuState(ctx.ownerUserId);
        saveXiaohongshuState(
          {
            ...fresh,
            notifications: [...replies, ...fresh.notifications],
          },
          ctx.ownerUserId,
        );
      }
      return { repliedCount: replies.length };
    },
  });
}

// ── 11. 粉丝群群聊 / 接龙 / 投票回复 ───────────────────────────────────────

export function startXhsFanGroupReplyTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  groupId: string;
  groupName?: string;
}): Promise<{ addedCount: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgFanGroupKey(ownerUserId, params.groupId);
  const groupLabel = params.groupName || "粉丝群";

  return runXhsBgTask({
    taskKey,
    kind: "fan_group",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: `生成「${groupLabel}」互动`,
    formatSuccessSummary: res =>
      res.addedCount > 0 ? `「${groupLabel}」收到 ${res.addedCount} 条新消息` : undefined,
    executor: async ctx =>
      generateXhsFanGroupRepliesV2({
        ownerUserId: ctx.ownerUserId,
        groupId: params.groupId,
      }),
  });
}

// ── 12. 直播广场一次性「刷一批在线直播间」（房间内弹幕拉取严禁接入此中心） ─

export function startXhsLivePlazaRefreshTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
} = {}): Promise<XhsLiveRoomV2[]> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const taskKey = xhsBgLivePlazaKey(ownerUserId);

  return runXhsBgTask({
    taskKey,
    kind: "live_plaza",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "刷新直播广场",
    formatSuccessSummary: rooms => `已刷新 ${rooms.length} 个正在热播的直播间`,
    executor: async ctx => generateLivePlazaRoomsWithAI(ctx.ownerUserId),
  });
}

// ── 12b. 用户开播一次性「通知关注角色 & 观看决策」（弹幕实时轮询仍严禁接入此中心） ─

export function startXhsUserLiveNotifyFollowersTask(params: {
  ownerUserId?: string;
  activeUserAccountId?: string | null;
  roomId: string;
}): Promise<XhsUserLiveNotifyFollowersResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const taskKey = xhsBgUserLiveNotifyKey(worldviewId, params.roomId);

  return runXhsBgTask({
    taskKey,
    kind: "live_notify_followers",
    ownerUserId,
    activeUserAccountId: params.activeUserAccountId,
    label: "推送开播提醒给关注角色",
    silentSuccessNotice: true,
    formatSuccessSummary: res =>
      res.watchedCount > 0 ? `${res.watchedCount} 位关注你的角色已进入直播间` : undefined,
    executor: async ctx =>
      notifyFollowersOnUserLiveStartWithAI({
        ownerUserId: ctx.ownerUserId,
        worldviewId: ctx.worldviewId,
        roomId: params.roomId,
      }),
  });
}

// ── 13. 批次 2：角色定时 / 立即发小红书笔记 & 自动刷小红书互动任务 ─────────────

export function startXhsCharacterPostTask(params: {
  ownerUserId?: string;
  worldviewId?: string;
  characterId: string;
  characterName?: string;
  isImmediate?: boolean;
  /** 批次 4 权限与黑名单校验钩子 */
  canCharacterSeeNote?: (note: XiaohongshuNote, characterId: string) => boolean;
}): Promise<{ posted: boolean; noteId?: string; commentCount: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const worldviewId = params.worldviewId || resolveXhsWorldviewIdForOwner(ownerUserId);
  const taskKey = xhsBgAutoPostKey(worldviewId, params.characterId);
  const labelName = params.characterName || "角色";

  return runXhsBgTask({
    taskKey,
    kind: "auto_post",
    ownerUserId,
    label: params.isImmediate ? `${labelName}立即发笔记` : `${labelName}发布小红书`,
    silentSuccessNotice: !params.isImmediate,
    formatSuccessSummary: res => (res.posted ? `「${labelName}」发了一条新小红书笔记` : undefined),
    executor: async (ctx) => {
      if (!isCharacterInOwnerXhsWorld(ctx.ownerUserId, params.characterId)) {
        return { posted: false, commentCount: 0 };
      }
      const character = loadCharacters().find(c => c.id === params.characterId);
      if (!character) return { posted: false, commentCount: 0 };

      const snapshot = loadXiaohongshuState(ctx.ownerUserId);
      const visibleNotes = snapshot.notes.filter(
        n =>
          canAccountViewNote(ctx.worldviewId, n, { characterId: character.id })
          && (!params.canCharacterSeeNote || params.canCharacterSeeNote(n, character.id)),
      );

      const activity = await generateXiaohongshuCharacterActivity(
        character.id,
        visibleNotes.slice(0, 24),
        snapshot.settings,
      );
      if (!activity) return { posted: false, commentCount: 0 };

      const fresh = loadXiaohongshuState(ctx.ownerUserId);
      const charAccount = pickCharacterAccountForAutoPost(ctx.worldviewId, ctx.ownerUserId, character.id);
      const characterPost = createCharacterPostFromActivity(character, activity, charAccount);
      if (!characterPost) {
        return { posted: false, commentCount: 0 };
      }

      recordXiaohongshuPostEvent({
        characterId: character.id,
        characterName: character.name,
        note: characterPost,
      });
      recordCharacterThreadCommentEvents(character, characterPost, characterPost, characterPost.comments);
      touchCharacterMemory(character);

      saveXiaohongshuState(
        {
          ...fresh,
          notes: [characterPost, ...fresh.notes],
        },
        ctx.ownerUserId,
      );

      // 将新帖下他人的初始评论沉淀到发帖角色的独立私有桶通知中
      for (const c of characterPost.comments) {
        const isSelfComment =
          (c.authorType === "character" && c.authorId === character.id)
          || (charAccount && c.authorAccountId === charAccount.id);
        if (isSelfComment) continue;
        pushNotificationToCharacterPrivateBucket(character.id, {
          id: `xhs_char_init_cmt_${c.id}`,
          type: "comment",
          noteId: characterPost.id,
          actorAccountId: c.authorAccountId,
          actorName: c.authorName,
          text: c.text,
          thumbnailText: characterPost.title,
          unread: true,
          createdAt: c.createdAt,
        });
      }

      // 关系网重要 NPC 优先现身主要角色帖子评论区（严格受开关、权限与合理概率控制）
      let extraImportantNpcComments = 0;
      const autoCfg = loadXhsAutoActivityConfig(ctx.worldviewId);
      const triggerProb = params.isImmediate
        ? 75
        : Math.min(85, Math.max(45, autoCfg.npcCommentProb + 15));
      if (autoCfg.prioritizeRelationNetwork !== false && Math.random() * 100 < triggerProb) {
        try {
          const npcComments = await generateImportantNpcCommentsForCharacterPost({
            ownerUserId: ctx.ownerUserId,
            worldviewId: ctx.worldviewId,
            authorCharacter: character,
            note: characterPost,
            maxCount: 2,
          });
          if (npcComments.length > 0) {
            const latestAfterPost = loadXiaohongshuState(ctx.ownerUserId);
            const livePost = latestAfterPost.notes.find(n => n.id === characterPost.id);
            if (livePost) {
              const existingIds = new Set(livePost.comments.map(c => c.id));
              const appended = npcComments.filter(c => !existingIds.has(c.id));
              if (appended.length > 0) {
                extraImportantNpcComments = appended.length;
                const updatedPost: XiaohongshuNote = {
                  ...livePost,
                  comments: [...livePost.comments, ...appended],
                  commentCount: livePost.commentCount + appended.length,
                  updatedAt: new Date().toISOString(),
                };
                saveXiaohongshuState(
                  {
                    ...latestAfterPost,
                    notes: latestAfterPost.notes.map(n => (n.id === livePost.id ? updatedPost : n)),
                  },
                  ctx.ownerUserId,
                );
                for (const c of appended) {
                  pushNotificationToCharacterPrivateBucket(character.id, {
                    id: `xhs_char_rel_cmt_${c.id}`,
                    type: "comment",
                    noteId: livePost.id,
                    actorAccountId: c.authorAccountId,
                    actorName: c.authorName,
                    text: c.text,
                    thumbnailText: livePost.title,
                    unread: true,
                    createdAt: c.createdAt,
                  });
                }
              }
            }
          }
        } catch (err) {
          console.warn("[XiaohongshuBg] Important NPC post comments skipped:", err);
        }
      }

      return {
        posted: true,
        noteId: characterPost.id,
        commentCount: characterPost.comments.length + extraImportantNpcComments,
      };
    },
  });
}

export function startXhsCharacterBrowseTask(params: {
  ownerUserId?: string;
  worldviewId?: string;
  characterId: string;
  characterName?: string;
  likeProb: number;
  commentProb: number;
  seePostProb: number;
  authorReplyProb: number;
  npcCommentProb: number;
  prioritizeRelationNetwork?: boolean;
  /** 批次 4 权限与黑名单校验钩子（预留硬拦截入口） */
  canCharacterSeeNote?: (note: XiaohongshuNote, characterId: string) => boolean;
  canCharacterCommentNote?: (note: XiaohongshuNote, characterId: string) => boolean;
}): Promise<{ likedCount: number; commentedCount: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const worldviewId = params.worldviewId || resolveXhsWorldviewIdForOwner(ownerUserId);
  const taskKey = xhsBgAutoBrowseKey(worldviewId, params.characterId);
  const labelName = params.characterName || "角色";

  return runXhsBgTask({
    taskKey,
    kind: "auto_browse",
    ownerUserId,
    label: `${labelName}正在刷小红书`,
    silentSuccessNotice: true,
    executor: async (ctx) => {
      if (!isCharacterInOwnerXhsWorld(ctx.ownerUserId, params.characterId)) {
        return { likedCount: 0, commentedCount: 0 };
      }
      const character = loadCharacters().find(c => c.id === params.characterId);
      if (!character) return { likedCount: 0, commentedCount: 0 };

      const snapshot = loadXiaohongshuState(ctx.ownerUserId);
      const recentCandidates = snapshot.notes
        .slice(0, 20)
        .filter((note) => {
          if (!canAccountViewNote(ctx.worldviewId, note, { characterId: character.id })) {
            return false;
          }
          if (params.canCharacterSeeNote && !params.canCharacterSeeNote(note, character.id)) {
            return false;
          }
          // 已经评论过的笔记跳过，防止刷屏重复评论
          const alreadyCommented = note.comments.some(
            c => c.authorType === "character" && c.authorId === character.id,
          );
          if (alreadyCommented) return false;
          // 自己发的笔记留给作者回评逻辑，不作为「其他角色刷到」
          if (note.source === "character" && note.authorId === character.id) {
            return false;
          }
          return true;
        });

      // 按「刷到帖子概率 + 角色关系网优先权重」抽选本次可见的目标笔记
      const prioritizeRelation =
        params.prioritizeRelationNetwork !== undefined
          ? params.prioritizeRelationNetwork
          : loadXhsAutoActivityConfig(ctx.worldviewId).prioritizeRelationNetwork !== false;
      const picked = pickXhsBrowseNoteWithRelationBoost({
        viewerCharId: character.id,
        candidates: recentCandidates,
        baseSeePostProb: params.seePostProb,
        prioritizeRelation,
      });
      if (!picked) return { likedCount: 0, commentedCount: 0 };

      let likedCount = 0;
      let commentedCount = 0;
      const targetNote = picked.note;
      const targetNoteAuthorCharId =
        targetNote.source === "character"
          ? targetNote.authorId
          : (targetNote as XhsNoteV2).hiddenCharacterId;

      // 只要刷到该笔记，立即沉淀真实浏览足迹到角色独立私有桶 xhs:v2:char:<characterId>:private
      recordCharacterXhsBrowseActivity({
        characterId: character.id,
        noteId: targetNote.id,
        viewed: true,
      });

      // 判断是否达到评论概率与评论权限（硬拦截）
      const canComment =
        canAccountCommentNote(ctx.worldviewId, targetNote, { characterId: character.id })
        && (!params.canCharacterCommentNote || params.canCharacterCommentNote(targetNote, character.id));
      const willComment = canComment && Math.random() * 100 < params.commentProb;
      const willLike = Math.random() * 100 < params.likeProb;

      if (!willComment && !willLike) {
        return { likedCount: 0, commentedCount: 0 };
      }

      if (willComment) {
        const reaction = await generateXiaohongshuCharacterReactionToUserPost(
          character.id,
          targetNote,
          snapshot.settings,
        );
        if (reaction?.comment?.trim()) {
          const fresh = loadXiaohongshuState(ctx.ownerUserId);
          const liveNote = fresh.notes.find(n => n.id === targetNote.id);
          if (liveNote) {
            const didLike = Boolean(willLike || reaction.liked);
            const didSave = Boolean(reaction.saved);
            const applied = applyCharacterReaction(liveNote, character, {
              ...reaction,
              liked: didLike,
            });
            const addedComment = findAddedCharacterComment(liveNote, applied.note, character);
            if (addedComment) {
              commentedCount += 1;
              if (didLike) likedCount += 1;
              recordXiaohongshuCommentEvent({
                characterId: character.id,
                characterName: character.name,
                note: liveNote,
                comment: addedComment,
                liked: didLike,
                saved: didSave,
              });
              recordCharacterThreadCommentEvents(character, liveNote, applied.note, applied.threadComments);
              touchCharacterMemory(character);
              // 沉淀该角色的浏览/赞/藏/评到其独立私有桶
              recordCharacterXhsBrowseActivity({
                characterId: character.id,
                noteId: liveNote.id,
                viewed: true,
                liked: didLike,
                saved: didSave,
                commented: true,
              });
              // 若原帖作者是另一位角色，同步把收到的评论/赞通知投递到对方角色私有桶
              if (targetNoteAuthorCharId && targetNoteAuthorCharId !== character.id) {
                const actorDisplayName = resolveCharacterXiaohongshuDisplayName(character);
                pushNotificationToCharacterPrivateBucket(targetNoteAuthorCharId, {
                  id: `xhs_char_browse_cmt_${addedComment.id}`,
                  type: "comment",
                  noteId: liveNote.id,
                  actorAccountId: `char_${character.id}_main`,
                  actorName: actorDisplayName,
                  text: addedComment.text,
                  thumbnailText: liveNote.title,
                  unread: true,
                  createdAt: addedComment.createdAt,
                });
                if (didLike) {
                  pushNotificationToCharacterPrivateBucket(targetNoteAuthorCharId, {
                    id: `xhs_char_browse_like_${liveNote.id}_${character.id}`,
                    type: "like",
                    noteId: liveNote.id,
                    actorAccountId: `char_${character.id}_main`,
                    actorName: actorDisplayName,
                    text: `${actorDisplayName} 赞了你的笔记`,
                    count: 1,
                    thumbnailText: liveNote.title,
                    unread: true,
                    createdAt: addedComment.createdAt,
                  });
                }
              }
            }
            saveXiaohongshuState(
              {
                ...fresh,
                notes: fresh.notes.map(n => (n.id === liveNote.id ? applied.note : n)),
                notifications: [...applied.notifications, ...fresh.notifications],
              },
              ctx.ownerUserId,
            );
          }
        }
      } else if (willLike) {
        // 仅点赞：零 LLM 开销直接增量落盘并写通知 + 沉淀到角色私有桶
        const fresh = loadXiaohongshuState(ctx.ownerUserId);
        const liveNote = fresh.notes.find(n => n.id === targetNote.id);
        if (liveNote) {
          const displayName = resolveCharacterXiaohongshuDisplayName(character);
          const nowIso = new Date().toISOString();
          const nextNote: XiaohongshuNote = {
            ...liveNote,
            likeCount: liveNote.likeCount + 1,
            recentLikeNames: Array.from(new Set([displayName, ...liveNote.recentLikeNames])).slice(0, 2),
            updatedAt: nowIso,
          };
          const notice = liveNote.source === "user"
            ? makeXiaohongshuNotification({
                type: "like",
                noteId: liveNote.id,
                actorName: displayName,
                text: `${displayName} 赞了你的笔记`,
                count: 1,
                thumbnailText: liveNote.title,
                unread: true,
              })
            : null;
          saveXiaohongshuState(
            {
              ...fresh,
              notes: fresh.notes.map(n => (n.id === liveNote.id ? nextNote : n)),
              notifications: notice ? [notice, ...fresh.notifications] : fresh.notifications,
            },
            ctx.ownerUserId,
          );
          recordCharacterXhsBrowseActivity({
            characterId: character.id,
            noteId: liveNote.id,
            viewed: true,
            liked: true,
          });
          if (targetNoteAuthorCharId && targetNoteAuthorCharId !== character.id) {
            pushNotificationToCharacterPrivateBucket(targetNoteAuthorCharId, {
              id: `xhs_char_onlylike_${liveNote.id}_${character.id}`,
              type: "like",
              noteId: liveNote.id,
              actorAccountId: `char_${character.id}_main`,
              actorName: displayName,
              text: `${displayName} 赞了你的笔记`,
              count: 1,
              thumbnailText: liveNote.title,
              unread: true,
              createdAt: nowIso,
            });
          }
          likedCount += 1;
        }
      }

      // 原帖作者回评或路人 NPC 补评（遵循 authorReplyProb / npcCommentProb）
      if (commentedCount > 0 && targetNote.source === "character" && targetNote.authorId !== character.id) {
        const postAuthor = loadCharacters().find(c => c.id === targetNote.authorId);
        if (
          postAuthor
          && isCharacterInOwnerXhsWorld(ctx.ownerUserId, postAuthor.id)
          && Math.random() * 100 < params.authorReplyProb
        ) {
          const fresh2 = loadXiaohongshuState(ctx.ownerUserId);
          const liveNote2 = fresh2.notes.find(n => n.id === targetNote.id);
          const latestComment = liveNote2?.comments[liveNote2.comments.length - 1];
          if (liveNote2 && latestComment) {
            try {
              const replyRes = await generateXiaohongshuCharacterReplyToUserComment(
                postAuthor.id,
                liveNote2,
                latestComment,
                undefined,
                fresh2.settings,
              );
              if (replyRes?.comment?.trim()) {
                const fresh3 = loadXiaohongshuState(ctx.ownerUserId);
                const liveNote3 = fresh3.notes.find(n => n.id === targetNote.id);
                if (liveNote3) {
                  const appliedReply = applyCharacterCommentReply(liveNote3, postAuthor, replyRes, latestComment.id);
                  saveXiaohongshuState(
                    {
                      ...fresh3,
                      notes: fresh3.notes.map(n => (n.id === liveNote3.id ? appliedReply.note : n)),
                      notifications: [...appliedReply.notifications, ...fresh3.notifications],
                    },
                    ctx.ownerUserId,
                  );
                  recordCharacterXhsBrowseActivity({
                    characterId: postAuthor.id,
                    noteId: liveNote3.id,
                    viewed: true,
                    commented: true,
                  });
                  const replyAuthorName = resolveCharacterXiaohongshuDisplayName(postAuthor);
                  pushNotificationToCharacterPrivateBucket(character.id, {
                    id: `xhs_char_reply_${liveNote3.id}_${postAuthor.id}_${Date.now()}`,
                    type: "comment",
                    noteId: liveNote3.id,
                    actorAccountId: `char_${postAuthor.id}_main`,
                    actorName: replyAuthorName,
                    text: `回复了你：${replyRes.comment.trim()}`,
                    thumbnailText: liveNote3.title,
                    unread: true,
                    createdAt: new Date().toISOString(),
                  });
                }
              }
            } catch (err) {
              console.warn("[XiaohongshuAuto] Author reply skipped:", err);
            }
          }
        }
      } else if (commentedCount > 0 && Math.random() * 100 < params.npcCommentProb) {
        const freshNpc = loadXiaohongshuState(ctx.ownerUserId);
        const liveNoteNpc = freshNpc.notes.find(n => n.id === targetNote.id);
        const latestComment = liveNoteNpc?.comments[liveNoteNpc.comments.length - 1];
        if (
          liveNoteNpc
          && latestComment
          && canAccountViewNote(ctx.worldviewId, liveNoteNpc, { isNpc: true })
          && canAccountCommentNote(ctx.worldviewId, liveNoteNpc, { isNpc: true })
        ) {
          try {
            const npcReply = await generateXiaohongshuNpcReplyToUserComment(
              liveNoteNpc,
              latestComment,
              freshNpc.settings,
            );
            const freshAfterNpc = loadXiaohongshuState(ctx.ownerUserId);
            const targetAfterNpc = freshAfterNpc.notes.find(n => n.id === targetNote.id);
            if (targetAfterNpc) {
              const appliedNpc = applyNpcCommentReply(targetAfterNpc, npcReply, latestComment.id);
              saveXiaohongshuState(
                {
                  ...freshAfterNpc,
                  notes: freshAfterNpc.notes.map(n => (n.id === targetAfterNpc.id ? appliedNpc.note : n)),
                  notifications: [...appliedNpc.notifications, ...freshAfterNpc.notifications],
                },
                ctx.ownerUserId,
              );
            }
          } catch (err) {
            console.warn("[XiaohongshuAuto] NPC follow-up comment skipped:", err);
          }
        }
      }

      return { likedCount, commentedCount };
    },
  });
}
