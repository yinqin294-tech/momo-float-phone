// lib/reverse-phone-xhs-actions.ts
// 反查手机 · 小红书 V2 精简摘要提取、白名单防幻觉校验、幂等去重与 6 大类真实写操作落盘层：
// 1. 严格多用户隔离：强校验 assertReverseScope + strictBinding（boundUserId === scope.identityId），绝不退化默认用户；
// 2. 隐藏马甲零剧透：摘要中严禁输出未掉马隐藏马甲的真实角色归属（hiddenCharacterId / linkedCharacterId 隐身态）；
// 3. 资金守恒红线：严禁任何薯币充值、提现或刷礼消费动作；
// 4. 全部 6 大类写操作经 lib/xiaohongshu-perspective.ts 真实落盘当前世界共享池与用户私有桶，并带 operationId 持久化幂等防重。

import type { Character } from "./character-types";
import { kvGet, kvUpdatePersisted } from "./kv-db";
import {
  REVERSE_PREFIX,
  assertReverseScope,
  checkReverseCharacterBinding,
  readReverseJson,
  resolveReversePermissions,
} from "./reverse-phone-storage";
import type {
  ReverseScope,
  ReverseXiaohongshuActionProposal,
  ReverseXiaohongshuPermissions,
} from "./reverse-phone-types";
import {
  addCommentForPerspective,
  canActorDeleteCommentForPerspective,
  deleteCommentForPerspective,
  deleteDmMessageForPerspective,
  deleteDmThreadForPerspective,
  dissolveFanGroupForPerspective,
  getOrCreateDmThreadForPerspective,
  leaveFanGroupForPerspective,
  loadXhsPerspectiveSnapshot,
  publishNoteForPerspective,
  sendDmMessageForPerspective,
  sendFanGroupMessageForPerspective,
  toggleBlockAccountForPerspective,
  toggleFollowAccountForPerspective,
  toggleNoteLikeForPerspective,
  toggleNoteSaveForPerspective,
  updateActorAccountProfileForPerspective,
  type XhsControlledView,
} from "./xiaohongshu-perspective";
import {
  loadXhsCoreBucket,
  resolveXhsWorldviewIdForOwner,
} from "./xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsActorPerspective,
  XhsTextVideoScript,
} from "./xiaohongshu-v2-types";

export const MAX_REVERSE_XHS_WRITE_ACTIONS = 4;

export type ReverseXhsCommentDigest = {
  id: string;
  authorName: string;
  text: string;
  replyTo?: string;
  canDelete: boolean;
};

export type ReverseXhsNoteDigest = {
  id: string;
  type: "post" | "video";
  authorName: string;
  authorAccountId?: string;
  title: string;
  body: string;
  liked: boolean;
  saved: boolean;
  likeCount: number;
  commentCount: number;
  comments: ReverseXhsCommentDigest[];
};

export type ReverseXhsDmThreadDigest = {
  id: string;
  peerAccountId: string;
  peerName: string;
  unreadCount: number;
  recentMessages: Array<{
    id: string;
    senderName: string;
    isFromUser: boolean;
    text: string;
  }>;
};

export type ReverseXhsFanGroupDigest = {
  id: string;
  name: string;
  isOwner: boolean;
  announcement: string;
  recentMessages: Array<{
    senderName: string;
    text: string;
  }>;
};

export type ReverseXhsAccountDigest = {
  id: string;
  kind: "user_main" | "user_alt";
  nickname: string;
  xhsId: string;
  bio: string;
  ipLocation: string;
  gender: string;
  followerCount: number;
  followingCount: number;
  isActive: boolean;
};

export type ReverseXhsWhitelist = {
  ownAccountIds: Set<string>;
  noteIds: Set<string>;
  commentIdsByNoteId: Map<string, Set<string>>;
  deletableCommentIdsByNoteId: Map<string, Set<string>>;
  dmThreadIds: Set<string>;
  dmMessageIdsByThreadId: Map<string, Set<string>>;
  fanGroupIds: Set<string>;
  ownedFanGroupIds: Set<string>;
  accountIds: Set<string>;
  accountById: Map<string, XhsAccountProfile>;
  noteTitleById: Map<string, string>;
  dmPeerNameByThreadId: Map<string, string>;
  fanGroupNameById: Map<string, string>;
};

export type ReverseUserXhsSummary = {
  registered: boolean;
  ownerUserId: string;
  worldviewId: string;
  activeAccountId: string;
  accounts: ReverseXhsAccountDigest[];
  ownNotes: ReverseXhsNoteDigest[];
  feedNotes: ReverseXhsNoteDigest[];
  dmThreads: ReverseXhsDmThreadDigest[];
  fanGroups: ReverseXhsFanGroupDigest[];
  following: Array<{ accountId: string; name: string }>;
  blocked: Array<{ accountId: string; name: string }>;
  whitelist: ReverseXhsWhitelist;
};

type ReverseXhsOperationReceipt = {
  operationId: string;
  summaryText: string;
  controlledViewPatch?: Omit<XhsControlledView, "seq">;
  at: string;
};

function xhsOperationReceiptKey(operationId: string): string {
  return `${REVERSE_PREFIX}xhs_op:${operationId}`;
}

function cleanSnippet(value: unknown, maxLen: number): string {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

/**
 * 强校验反查小红书的多用户绑定与作用域锁死：
 * 绝不回退 resolveCurrentXhsOwnerUserId()，必须命中 boundUserId === scope.identityId。
 */
export function assertReverseXhsBinding(
  characterId: string,
  scope: ReverseScope,
  background = false,
): { ownerUserId: string; worldviewId: string } {
  assertReverseScope(scope, { background, characterId, strictBinding: true });
  const check = checkReverseCharacterBinding(characterId, scope);
  if (!check.ok || !check.boundUserId) {
    throw new Error(check.reason || "该角色未绑定到当前用户，无法访问小红书。");
  }
  const ownerUserId = check.boundUserId;
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  return { ownerUserId, worldviewId };
}

/**
 * 严格按绑定用户提取精简小红书摘要与当次白名单（控制 Token，杜绝隐藏马甲剧透与 ID 幻觉）。
 */
export function loadReverseUserXhsSummaryForScope(
  characterId: string,
  scope: ReverseScope,
  options?: { background?: boolean },
): ReverseUserXhsSummary {
  const { ownerUserId, worldviewId } = assertReverseXhsBinding(characterId, scope, Boolean(options?.background));
  const core = loadXhsCoreBucket(ownerUserId);

  const emptyWhitelist: ReverseXhsWhitelist = {
    ownAccountIds: new Set(),
    noteIds: new Set(),
    commentIdsByNoteId: new Map(),
    deletableCommentIdsByNoteId: new Map(),
    dmThreadIds: new Set(),
    dmMessageIdsByThreadId: new Map(),
    fanGroupIds: new Set(),
    ownedFanGroupIds: new Set(),
    accountIds: new Set(),
    accountById: new Map(),
    noteTitleById: new Map(),
    dmPeerNameByThreadId: new Map(),
    fanGroupNameById: new Map(),
  };

  if (!core.registered) {
    return {
      registered: false,
      ownerUserId,
      worldviewId,
      activeAccountId: "",
      accounts: [],
      ownNotes: [],
      feedNotes: [],
      dmThreads: [],
      fanGroups: [],
      following: [],
      blocked: [],
      whitelist: emptyWhitelist,
    };
  }

  const perspective: XhsActorPerspective = {
    kind: "user",
    ownerUserId,
    worldviewId,
    accountId: core.activeUserAccountId || undefined,
  };
  const snap = loadXhsPerspectiveSnapshot(perspective);
  const activeAccountId = snap.context.activeAccountId;
  const ownAccountIds = new Set<string>(snap.context.ownAccountIds);
  const accountById = new Map<string, XhsAccountProfile>();
  const accountIds = new Set<string>();

  const registerAccountCandidate = (acc: XhsAccountProfile | undefined | null) => {
    if (!acc) return;
    accountById.set(acc.id, acc);
    accountIds.add(acc.id);
  };

  // 1) 主/小号资料
  const accounts: ReverseXhsAccountDigest[] = snap.context.actorAccounts.slice(0, 6).map((acc) => {
    ownAccountIds.add(acc.id);
    registerAccountCandidate(acc);
    return {
      id: acc.id,
      kind: acc.kind === "user_alt" ? "user_alt" : "user_main",
      nickname: cleanSnippet(acc.nickname, 32),
      xhsId: acc.xhsId,
      bio: cleanSnippet(acc.bio, 100),
      ipLocation: cleanSnippet(acc.ipLocation, 24),
      gender: cleanSnippet(acc.gender, 12),
      followerCount: acc.followerCount || 0,
      followingCount: acc.followingCount || 0,
      isActive: acc.id === activeAccountId,
    };
  });

  const noteIds = new Set<string>();
  const noteTitleById = new Map<string, string>();
  const commentIdsByNoteId = new Map<string, Set<string>>();
  const deletableCommentIdsByNoteId = new Map<string, Set<string>>();

  const mapNoteDigest = (
    note: (typeof snap.visibleNotes)[number],
    maxBodyLen: number,
    maxComments: number,
  ): ReverseXhsNoteDigest => {
    noteIds.add(note.id);
    const title = cleanSnippet(note.title || note.body.slice(0, 24) || "无题", 50);
    noteTitleById.set(note.id, title);

    const authorAcc = note.authorAccountId ? snap.accountsBucket.accounts[note.authorAccountId] : undefined;
    if (authorAcc) registerAccountCandidate(authorAcc);

    const cIds = new Set<string>();
    const delIds = new Set<string>();
    const comments: ReverseXhsCommentDigest[] = (note.comments ?? []).slice(-maxComments).map((c) => {
      const canDelete = canActorDeleteCommentForPerspective(perspective, note, c);
      cIds.add(c.id);
      if (canDelete) delIds.add(c.id);
      if (c.authorAccountId && snap.accountsBucket.accounts[c.authorAccountId]) {
        registerAccountCandidate(snap.accountsBucket.accounts[c.authorAccountId]);
      }
      return {
        id: c.id,
        authorName: cleanSnippet(c.authorName, 28),
        text: cleanSnippet(c.text || (c.stickerName ? `[表情:${c.stickerName}]` : ""), 80),
        ...(c.replyTo ? { replyTo: cleanSnippet(c.replyTo, 28) } : {}),
        canDelete,
      };
    });
    commentIdsByNoteId.set(note.id, cIds);
    deletableCommentIdsByNoteId.set(note.id, delIds);

    return {
      id: note.id,
      type: note.type === "video" ? "video" : "post",
      authorName: cleanSnippet(note.authorName, 28),
      ...(authorAcc ? { authorAccountId: authorAcc.id } : {}),
      title,
      body: cleanSnippet(note.body, maxBodyLen),
      liked: Boolean(note.liked),
      saved: Boolean(note.saved),
      likeCount: note.likeCount || 0,
      commentCount: note.commentCount || 0,
      comments,
    };
  };

  // 2) 用户近期自己发布的笔记（最多 6 篇）
  const ownNoteIdSet = new Set<string>();
  const ownNotes = snap.ownNotes.slice(0, 6).map((note) => {
    ownNoteIdSet.add(note.id);
    return mapNoteDigest(note, 120, 6);
  });

  // 3) 近期信息流/互动过的他人笔记（最多 6 篇，优先用户点过赞/藏/评的，其次最新）
  const interactedSet = new Set<string>([
    ...snap.contentBucket.userInteractions.likedNoteIds,
    ...snap.contentBucket.userInteractions.savedNoteIds,
    ...snap.contentBucket.userInteractions.commentedNoteIds,
  ]);
  const otherNotes = snap.visibleNotes
    .filter(n => !ownNoteIdSet.has(n.id))
    .sort((a, b) => {
      const aHot = interactedSet.has(a.id) ? 1 : 0;
      const bHot = interactedSet.has(b.id) ? 1 : 0;
      if (aHot !== bHot) return bHot - aHot;
      return (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt);
    })
    .slice(0, 6);
  const feedNotes = otherNotes.map(note => mapNoteDigest(note, 100, 4));

  // 4) 近期私信会话（最多 6 条）
  const dmThreadIds = new Set<string>();
  const dmMessageIdsByThreadId = new Map<string, Set<string>>();
  const dmPeerNameByThreadId = new Map<string, string>();
  const dmThreads: ReverseXhsDmThreadDigest[] = snap.socialBucket.dmThreads.slice(0, 6).map((thread) => {
    const peerAcc = snap.accountsBucket.accounts[thread.peerAccountId];
    if (peerAcc) registerAccountCandidate(peerAcc);
    const peerName = cleanSnippet(peerAcc?.nickname || thread.peerAccountId, 30);
    dmThreadIds.add(thread.id);
    dmPeerNameByThreadId.set(thread.id, peerName);
    const msgIds = new Set<string>();
    const recentMessages = thread.messages
      .filter(m => !m.recalled)
      .slice(-4)
      .map((m) => {
        msgIds.add(m.id);
        const isFromUser = ownAccountIds.has(m.senderAccountId) || m.senderAccountId === activeAccountId;
        const senderAcc = snap.accountsBucket.accounts[m.senderAccountId];
        return {
          id: m.id,
          senderName: isFromUser
            ? cleanSnippet(snap.context.activeAccount?.nickname || scope.userName, 24)
            : cleanSnippet(senderAcc?.nickname || peerName, 24),
          isFromUser,
          text: cleanSnippet(m.text || (m.stickerName ? `[表情:${m.stickerName}]` : ""), 80),
        };
      });
    dmMessageIdsByThreadId.set(thread.id, msgIds);
    return {
      id: thread.id,
      peerAccountId: thread.peerAccountId,
      peerName,
      unreadCount: thread.unreadCount || 0,
      recentMessages,
    };
  });

  // 5) 已加入或自建粉丝群（最多 5 个）
  const fanGroupIds = new Set<string>();
  const ownedFanGroupIds = new Set<string>();
  const fanGroupNameById = new Map<string, string>();
  const fanGroups: ReverseXhsFanGroupDigest[] = snap.socialBucket.fanGroups
    .filter(g => g.joined && !g.dissolved)
    .slice(0, 5)
    .map((g) => {
      const isOwner = ownAccountIds.has(g.ownerAccountId) || g.ownerAccountId === activeAccountId;
      fanGroupIds.add(g.id);
      if (isOwner) ownedFanGroupIds.add(g.id);
      const name = cleanSnippet(g.name, 32);
      fanGroupNameById.set(g.id, name);
      if (snap.accountsBucket.accounts[g.ownerAccountId]) {
        registerAccountCandidate(snap.accountsBucket.accounts[g.ownerAccountId]);
      }
      return {
        id: g.id,
        name,
        isOwner,
        announcement: cleanSnippet(g.announcement, 60),
        recentMessages: g.messages
          .filter(m => !m.recalled)
          .slice(-4)
          .map(m => ({
            senderName: cleanSnippet(m.senderName, 24),
            text: cleanSnippet(m.text || (m.stickerName ? `[表情:${m.stickerName}]` : ""), 80),
          })),
      };
    });

  // 6) 关注列表与黑名单摘要
  const following: Array<{ accountId: string; name: string }> = [];
  for (const entry of snap.socialBucket.socialGraph.following.slice(0, 12)) {
    const acc =
      snap.accountsBucket.accounts[entry.id]
      ?? (entry.type === "character" ? snap.accountsBucket.accounts[`char_${entry.id}_main`] : undefined)
      ?? Object.values(snap.accountsBucket.accounts).find(a => a.nickname === entry.name);
    if (!acc) continue;
    registerAccountCandidate(acc);
    if (!following.some(item => item.accountId === acc.id)) {
      following.push({ accountId: acc.id, name: cleanSnippet(acc.nickname, 28) });
    }
  }

  const blocked: Array<{ accountId: string; name: string }> = [];
  for (const bid of (snap.socialBucket.blockedAccountIds ?? []).slice(0, 10)) {
    const acc = snap.accountsBucket.accounts[bid];
    if (!acc) continue;
    registerAccountCandidate(acc);
    blocked.push({ accountId: acc.id, name: cleanSnippet(acc.nickname, 28) });
  }

  return {
    registered: true,
    ownerUserId,
    worldviewId,
    activeAccountId,
    accounts,
    ownNotes,
    feedNotes,
    dmThreads,
    fanGroups,
    following,
    blocked,
    whitelist: {
      ownAccountIds,
      noteIds,
      commentIdsByNoteId,
      deletableCommentIdsByNoteId,
      dmThreadIds,
      dmMessageIdsByThreadId,
      fanGroupIds,
      ownedFanGroupIds,
      accountIds,
      accountById,
      noteTitleById,
      dmPeerNameByThreadId,
      fanGroupNameById,
    },
  };
}

/** 根据待执行动作解析跳转预览视图，用于执行前把嵌入式小红书翻到对应页面 */
export function resolveControlledViewForXhsAction(
  action: ReverseXiaohongshuActionProposal,
  summary: ReverseUserXhsSummary,
): Omit<XhsControlledView, "seq"> {
  switch (action.kind) {
    case "edit_profile":
      return {
        tab: "profile",
        profileTab: "notes",
        noteId: null,
        dmThreadId: null,
        fanGroupId: null,
        viewingAccountId: null,
        socialGraphTab: null,
        ...(action.accountId && summary.whitelist.ownAccountIds.has(action.accountId)
          ? { activeAccountId: action.accountId }
          : {}),
      };
    case "publish_note":
      return {
        tab: "profile",
        profileTab: "notes",
        noteId: null,
        dmThreadId: null,
        fanGroupId: null,
        viewingAccountId: null,
        socialGraphTab: null,
      };
    case "toggle_like":
    case "toggle_save":
    case "add_comment":
    case "delete_comment":
      return {
        tab: "home",
        noteId: action.noteId,
        dmThreadId: null,
        fanGroupId: null,
        viewingAccountId: null,
        socialGraphTab: null,
      };
    case "toggle_follow":
    case "toggle_block":
      return {
        tab: "profile",
        noteId: null,
        dmThreadId: null,
        fanGroupId: null,
        viewingAccountId: action.accountId,
        socialGraphTab: null,
      };
    case "send_dm":
    case "delete_dm_message":
    case "delete_dm_thread":
      return {
        tab: "messages",
        noteId: null,
        dmThreadId: "threadId" in action ? (action.threadId || null) : null,
        fanGroupId: null,
        viewingAccountId: null,
        socialGraphTab: null,
      };
    case "send_fan_group_message":
    case "leave_fan_group":
    case "dissolve_fan_group":
      return {
        tab: "messages",
        noteId: null,
        dmThreadId: null,
        fanGroupId: action.groupId,
        viewingAccountId: null,
        socialGraphTab: null,
      };
  }
}

export type ExecuteReverseXhsActionResult = {
  ok: boolean;
  duplicate?: boolean;
  denied?: boolean;
  summaryText: string;
  controlledViewPatch?: Omit<XhsControlledView, "seq">;
  error?: string;
};

function checkXhsActionPermission(
  action: ReverseXiaohongshuActionProposal,
  perms: ReverseXiaohongshuPermissions,
): { allowed: boolean; deniedLabel?: string } {
  switch (action.kind) {
    case "edit_profile":
      return perms.editProfile ? { allowed: true } : { allowed: false, deniedLabel: "修改资料" };
    case "publish_note":
      return perms.publishNote ? { allowed: true } : { allowed: false, deniedLabel: "发布笔记" };
    case "toggle_like":
    case "toggle_save":
      return { allowed: true };
    case "add_comment":
      return perms.comment ? { allowed: true } : { allowed: false, deniedLabel: "发表评论/回复" };
    case "delete_comment":
      return perms.dangerous ? { allowed: true } : { allowed: false, deniedLabel: "删除评论（高危操作）" };
    case "toggle_follow":
      return perms.follow ? { allowed: true } : { allowed: false, deniedLabel: "关注/取关" };
    case "toggle_block":
      return perms.dangerous ? { allowed: true } : { allowed: false, deniedLabel: "拉黑/取消拉黑（高危操作）" };
    case "send_dm":
    case "send_fan_group_message":
      return perms.message ? { allowed: true } : { allowed: false, deniedLabel: "回复私聊/群聊" };
    case "delete_dm_message":
    case "delete_dm_thread":
      return perms.dangerous ? { allowed: true } : { allowed: false, deniedLabel: "删除私聊（高危操作）" };
    case "leave_fan_group":
    case "dissolve_fan_group":
      return perms.dangerous ? { allowed: true } : { allowed: false, deniedLabel: "退出/解散群聊（高危操作）" };
  }
}

/**
 * 幂等执行单条反查手机小红书真实写操作：
 * - 先过严格多用户绑定校验与 6 项细分权限校验；
 * - 再过当次摘要白名单防幻觉校验；
 * - 全部落盘走 lib/xiaohongshu-perspective.ts；
 * - 持久化记录 operationId 收据，断点续跑绝不重复落盘。
 */
export async function executeReverseXhsAction(params: {
  character: Character;
  scope: ReverseScope;
  summary: ReverseUserXhsSummary;
  action: ReverseXiaohongshuActionProposal;
  operationId: string;
  background?: boolean;
}): Promise<ExecuteReverseXhsActionResult> {
  const { character, scope, summary, action, operationId, background = false } = params;

  // 1) 幂等收据命中则直接返回，绝不重复落盘
  const receiptKey = xhsOperationReceiptKey(operationId);
  const existing = readReverseJson<ReverseXhsOperationReceipt | null>(kvGet(receiptKey), null);
  if (existing && existing.operationId === operationId) {
    return {
      ok: true,
      duplicate: true,
      summaryText: existing.summaryText,
      controlledViewPatch: existing.controlledViewPatch,
    };
  }

  // 2) 严格多用户隔离与绑定锁死
  const { ownerUserId, worldviewId } = assertReverseXhsBinding(character.id, scope, background);
  if (ownerUserId !== summary.ownerUserId) {
    return { ok: false, error: "绑定用户已变更，操作已拦截。", summaryText: "" };
  }

  // 3) 权限校验
  const fullPerms = resolveReversePermissions(character.id, scope);
  if (fullPerms.modes.xiaohongshu !== "open") {
    return { ok: false, denied: true, error: "小红书查岗权限已关闭。", summaryText: "" };
  }
  const permCheck = checkXhsActionPermission(action, fullPerms.xiaohongshu);
  if (!permCheck.allowed) {
    return {
      ok: false,
      denied: true,
      error: `「${permCheck.deniedLabel}」权限已关闭`,
      summaryText: "",
    };
  }

  const perspective: XhsActorPerspective = {
    kind: "user",
    ownerUserId,
    worldviewId,
    accountId: summary.activeAccountId || undefined,
  };
  const wl = summary.whitelist;
  let summaryText = "";
  let controlledViewPatch: Omit<XhsControlledView, "seq"> | undefined;

  switch (action.kind) {
    case "edit_profile": {
      const targetAccId =
        action.accountId && wl.ownAccountIds.has(action.accountId)
          ? action.accountId
          : summary.activeAccountId;
      if (!targetAccId || !wl.ownAccountIds.has(targetAccId)) {
        return { ok: false, error: "目标账号不在当前用户的账号白名单中。", summaryText: "" };
      }
      const patch: { nickname?: string; bio?: string; ipLocation?: string; gender?: string } = {};
      const parts: string[] = [];
      if (action.nickname?.trim()) {
        patch.nickname = action.nickname.trim().slice(0, 40);
        parts.push(`昵称改为「${patch.nickname}」`);
      }
      if (action.bio !== undefined && action.bio.trim()) {
        patch.bio = action.bio.trim().slice(0, 160);
        parts.push(`签名改为「${patch.bio.slice(0, 50)}」`);
      }
      if (action.ipLocation?.trim()) {
        patch.ipLocation = action.ipLocation.trim().slice(0, 24);
        parts.push(`IP属地改为「${patch.ipLocation}」`);
      }
      if (action.gender?.trim()) {
        patch.gender = action.gender.trim().slice(0, 12);
        parts.push(`性别改为「${patch.gender}」`);
      }
      if (parts.length === 0) {
        return { ok: false, error: "没有提供有效的资料修改项。", summaryText: "" };
      }
      const res = updateActorAccountProfileForPerspective(perspective, patch, targetAccId);
      if (!res.ok) return { ok: false, error: res.error || "修改资料失败", summaryText: "" };
      summaryText = `[小红书代操作] 我修改了${scope.userName}的小红书资料：${parts.join("，")}。`;
      controlledViewPatch = { tab: "profile", profileTab: "notes", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "publish_note": {
      const title = cleanSnippet(action.title, 60);
      const body = String(action.body ?? "").trim().slice(0, 1800);
      if (!title && !body) {
        return { ok: false, error: "发布笔记的标题和正文不能同时为空。", summaryText: "" };
      }
      const isVideo = action.noteType === "video";
      let videoScript: XhsTextVideoScript | undefined;
      if (isVideo) {
        const rawScenes = Array.isArray(action.videoScenes) && action.videoScenes.length > 0
          ? action.videoScenes.slice(0, 5)
          : [
              {
                visualDesc: body.slice(0, 80) || title,
                subtitle: title || body.slice(0, 40),
                cameraAction: "手持近景慢推",
              },
            ];
        let cursor = 0;
        const scenes = rawScenes.map((s, idx) => {
          const atSec = cursor;
          cursor += 4;
          return {
            id: `rp_sc_${idx + 1}`,
            atSec,
            durationSec: 4,
            visualDesc: cleanSnippet(s.visualDesc || body || title, 120),
            cameraAction: cleanSnippet(s.cameraAction || "自然跟拍", 40),
            subtitle: cleanSnippet(s.subtitle || title, 80),
          };
        });
        videoScript = {
          durationSec: Math.max(8, cursor),
          bgmTitle: cleanSnippet(action.bgmTitle || "日常轻快 BGM", 40),
          aspectMood: "日常随拍",
          scenes,
        };
      }
      const tags = Array.isArray(action.tags)
        ? action.tags.map(t => cleanSnippet(String(t).replace(/^#+/, ""), 18)).filter(Boolean).slice(0, 5)
        : [];
      const res = publishNoteForPerspective(perspective, {
        type: isVideo ? "video" : "post",
        title: title || body.slice(0, 24),
        body,
        tags,
        ...(videoScript ? { videoScript, videoDescription: videoScript.scenes.map(s => s.visualDesc).join(" / ") } : {}),
      });
      if (!res.ok || !res.note) {
        return { ok: false, error: res.error || "发布笔记失败", summaryText: "" };
      }
      summaryText = `[小红书代操作] 我用${scope.userName}的账号发布了${isVideo ? "视频" : "图文"}笔记《${res.note.title}》：“${cleanSnippet(res.note.body, 120)}”。`;
      controlledViewPatch = { tab: "profile", profileTab: "notes", noteId: res.note.id, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "toggle_like": {
      if (!wl.noteIds.has(action.noteId)) {
        return { ok: false, error: "目标笔记不在当次摘要白名单中。", summaryText: "" };
      }
      const res = toggleNoteLikeForPerspective(perspective, action.noteId);
      if (!res.ok) return { ok: false, error: res.error || "点赞操作失败", summaryText: "" };
      const title = wl.noteTitleById.get(action.noteId) || "该笔记";
      summaryText = `[小红书代操作] 我替${scope.userName}${res.liked ? "点赞" : "取消点赞"}了笔记《${title}》。`;
      controlledViewPatch = { tab: "home", noteId: action.noteId, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "toggle_save": {
      if (!wl.noteIds.has(action.noteId)) {
        return { ok: false, error: "目标笔记不在当次摘要白名单中。", summaryText: "" };
      }
      const res = toggleNoteSaveForPerspective(perspective, action.noteId);
      if (!res.ok) return { ok: false, error: res.error || "收藏操作失败", summaryText: "" };
      const title = wl.noteTitleById.get(action.noteId) || "该笔记";
      summaryText = `[小红书代操作] 我替${scope.userName}${res.saved ? "收藏" : "取消收藏"}了笔记《${title}》。`;
      controlledViewPatch = { tab: "home", noteId: action.noteId, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "add_comment": {
      if (!wl.noteIds.has(action.noteId)) {
        return { ok: false, error: "目标笔记不在当次摘要白名单中。", summaryText: "" };
      }
      const text = String(action.text ?? "").trim().slice(0, 500);
      if (!text) return { ok: false, error: "评论内容不能为空。", summaryText: "" };
      const validReplyId =
        action.replyToCommentId && wl.commentIdsByNoteId.get(action.noteId)?.has(action.replyToCommentId)
          ? action.replyToCommentId
          : undefined;
      const res = addCommentForPerspective(perspective, {
        noteId: action.noteId,
        text,
        ...(validReplyId ? { replyToCommentId: validReplyId } : {}),
      });
      if (!res.ok) return { ok: false, error: res.error || "发表评论失败", summaryText: "" };
      const title = wl.noteTitleById.get(action.noteId) || "该笔记";
      summaryText = `[小红书代操作] 我替${scope.userName}在笔记《${title}》下发表了评论：“${cleanSnippet(text, 120)}”。`;
      controlledViewPatch = { tab: "home", noteId: action.noteId, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "delete_comment": {
      if (!wl.noteIds.has(action.noteId)) {
        return { ok: false, error: "目标笔记不在当次摘要白名单中。", summaryText: "" };
      }
      if (!wl.deletableCommentIdsByNoteId.get(action.noteId)?.has(action.commentId)) {
        return { ok: false, error: "该评论不在可删除白名单中。", summaryText: "" };
      }
      const res = deleteCommentForPerspective(perspective, action.noteId, action.commentId);
      if (!res.ok) return { ok: false, error: res.error || "删除评论失败", summaryText: "" };
      const title = wl.noteTitleById.get(action.noteId) || "该笔记";
      summaryText = `[小红书代操作] 我删除了笔记《${title}》下的一条评论。`;
      controlledViewPatch = { tab: "home", noteId: action.noteId, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "toggle_follow": {
      const targetAcc = wl.accountById.get(action.accountId);
      if (!targetAcc || wl.ownAccountIds.has(action.accountId)) {
        return { ok: false, error: "目标账号不在白名单中或为本人账号。", summaryText: "" };
      }
      const res = toggleFollowAccountForPerspective(perspective, targetAcc, Boolean(action.follow));
      if (!res.ok) return { ok: false, error: res.error || "关注/取关失败", summaryText: "" };
      summaryText = `[小红书代操作] 我替${scope.userName}${res.following ? "关注" : "取消关注"}了「${targetAcc.nickname}」。`;
      controlledViewPatch = { tab: "profile", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: targetAcc.id };
      break;
    }

    case "toggle_block": {
      const targetAcc = wl.accountById.get(action.accountId);
      if (!targetAcc || wl.ownAccountIds.has(action.accountId)) {
        return { ok: false, error: "目标账号不在白名单中或为本人账号。", summaryText: "" };
      }
      const res = toggleBlockAccountForPerspective(perspective, targetAcc.id, Boolean(action.block));
      if (!res.ok) return { ok: false, error: res.error || "拉黑/取消拉黑失败", summaryText: "" };
      summaryText = `[小红书代操作] 我替${scope.userName}${res.blocked ? "拉黑" : "取消拉黑"}了「${targetAcc.nickname}」。`;
      controlledViewPatch = {
        tab: "profile",
        noteId: null,
        dmThreadId: null,
        fanGroupId: null,
        viewingAccountId: null,
        socialGraphTab: "blocked",
      };
      break;
    }

    case "send_dm": {
      const text = String(action.text ?? "").trim().slice(0, 600);
      if (!text) return { ok: false, error: "私信内容不能为空。", summaryText: "" };
      let targetThreadId = action.threadId && wl.dmThreadIds.has(action.threadId) ? action.threadId : "";
      let peerName = targetThreadId ? (wl.dmPeerNameByThreadId.get(targetThreadId) || "对方") : "";
      if (!targetThreadId && action.peerAccountId && wl.accountIds.has(action.peerAccountId) && !wl.ownAccountIds.has(action.peerAccountId)) {
        const created = getOrCreateDmThreadForPerspective(perspective, action.peerAccountId);
        if (!created.ok || !created.thread) {
          return { ok: false, error: created.error || "无法创建私信会话", summaryText: "" };
        }
        targetThreadId = created.thread.id;
        peerName = wl.accountById.get(action.peerAccountId)?.nickname || "对方";
      }
      if (!targetThreadId) {
        return { ok: false, error: "私信目标不在当次摘要白名单中。", summaryText: "" };
      }
      const res = sendDmMessageForPerspective(perspective, targetThreadId, { text });
      if (!res.ok) return { ok: false, error: res.error || "发送私信失败", summaryText: "" };
      summaryText = `[小红书代操作] 我替${scope.userName}给「${peerName}」回复了私信：“${cleanSnippet(text, 120)}”。`;
      controlledViewPatch = { tab: "messages", noteId: null, dmThreadId: targetThreadId, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "delete_dm_message": {
      if (!wl.dmThreadIds.has(action.threadId)) {
        return { ok: false, error: "目标私信会话不在当次白名单中。", summaryText: "" };
      }
      if (!wl.dmMessageIdsByThreadId.get(action.threadId)?.has(action.messageId)) {
        return { ok: false, error: "目标私信消息不在当次白名单中。", summaryText: "" };
      }
      const res = deleteDmMessageForPerspective(perspective, action.threadId, action.messageId);
      if (!res.ok) return { ok: false, error: res.error || "删除私信消息失败", summaryText: "" };
      const peerName = wl.dmPeerNameByThreadId.get(action.threadId) || "对方";
      summaryText = `[小红书代操作] 我删除了${scope.userName}与「${peerName}」私信中的一条消息。`;
      controlledViewPatch = { tab: "messages", noteId: null, dmThreadId: action.threadId, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "delete_dm_thread": {
      if (!wl.dmThreadIds.has(action.threadId)) {
        return { ok: false, error: "目标私信会话不在当次白名单中。", summaryText: "" };
      }
      const res = deleteDmThreadForPerspective(perspective, action.threadId);
      if (!res.ok) return { ok: false, error: res.error || "删除私信会话失败", summaryText: "" };
      const peerName = wl.dmPeerNameByThreadId.get(action.threadId) || "对方";
      summaryText = `[小红书代操作] 我删除了${scope.userName}与「${peerName}」的私信会话。`;
      controlledViewPatch = { tab: "messages", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "send_fan_group_message": {
      if (!wl.fanGroupIds.has(action.groupId)) {
        return { ok: false, error: "目标粉丝群不在当次白名单中。", summaryText: "" };
      }
      const text = String(action.text ?? "").trim().slice(0, 500);
      if (!text) return { ok: false, error: "群消息内容不能为空。", summaryText: "" };
      const res = sendFanGroupMessageForPerspective(perspective, action.groupId, { text });
      if (!res.ok) return { ok: false, error: res.error || "发送群消息失败", summaryText: "" };
      const groupName = wl.fanGroupNameById.get(action.groupId) || "粉丝群";
      summaryText = `[小红书代操作] 我替${scope.userName}在粉丝群「${groupName}」发了消息：“${cleanSnippet(text, 120)}”。`;
      controlledViewPatch = { tab: "messages", noteId: null, dmThreadId: null, fanGroupId: action.groupId, viewingAccountId: null };
      break;
    }

    case "leave_fan_group": {
      if (!wl.fanGroupIds.has(action.groupId)) {
        return { ok: false, error: "目标粉丝群不在当次白名单中。", summaryText: "" };
      }
      const res = leaveFanGroupForPerspective(perspective, action.groupId);
      if (!res.ok) return { ok: false, error: res.error || "退出粉丝群失败", summaryText: "" };
      const groupName = wl.fanGroupNameById.get(action.groupId) || "粉丝群";
      summaryText = `[小红书代操作] 我替${scope.userName}退出了粉丝群「${groupName}」。`;
      controlledViewPatch = { tab: "messages", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }

    case "dissolve_fan_group": {
      if (!wl.ownedFanGroupIds.has(action.groupId)) {
        return { ok: false, error: "仅用户自建粉丝群可解散。", summaryText: "" };
      }
      const res = dissolveFanGroupForPerspective(perspective, action.groupId);
      if (!res.ok) return { ok: false, error: res.error || "解散粉丝群失败", summaryText: "" };
      const groupName = wl.fanGroupNameById.get(action.groupId) || "粉丝群";
      summaryText = `[小红书代操作] 我替${scope.userName}解散了粉丝群「${groupName}」。`;
      controlledViewPatch = { tab: "messages", noteId: null, dmThreadId: null, fanGroupId: null, viewingAccountId: null };
      break;
    }
  }

  // 持久化幂等收据
  const receipt: ReverseXhsOperationReceipt = {
    operationId,
    summaryText,
    controlledViewPatch,
    at: new Date().toISOString(),
  };
  await kvUpdatePersisted(receiptKey, old => old ?? JSON.stringify(receipt));

  return {
    ok: true,
    summaryText,
    controlledViewPatch,
  };
}
