// lib/novel-chat-share.ts
// 同人文与小说「发给角色一起看」聊天分享协议：
// 1. 构建 NovelShareSnapshot（书名、笔名、标签、参演角色、简介、当前章节结构化摘要）；
// 2. 严格多用户隔离列举可见私聊、群聊（排除围观群）与角色好友；
// 3. 发送前二次校验 expectedActorEntityId 严防跨用户串号，写入 mediaType: "novel_share"。

import { loadCharacters } from "./character-storage";
import {
  createOrGetSession,
  loadChatContacts,
  loadChatSessions,
  pushChatMessage,
  type ChatSession,
} from "./chat-storage";
import {
  getActiveChatActor,
  loadChatScope,
  resolveDefaultUserIdForCharacter,
} from "./chat-scope-storage";
import { filterSessionsForObserver, getActiveUserObserver } from "./data-access";
import { extractRawUserId, makeUserEntityId } from "./entity-id";
import type {
  NovelBook,
  NovelChapter,
  NovelChapterSummary,
  NovelShareSnapshot,
} from "./novel-types";

function formatSummaryForShare(summary: NovelChapterSummary): string {
  const parts: string[] = [];
  if (summary.timeLocation?.trim()) parts.push(`时间/地点：${summary.timeLocation.trim()}`);
  if (summary.characters?.length) parts.push(`登场人物：${summary.characters.join("、")}`);
  if (summary.coreEvents?.trim()) parts.push(`核心事件：${summary.coreEvents.trim()}`);
  if (summary.keyActions?.trim()) parts.push(`关键行为：${summary.keyActions.trim()}`);
  if (summary.relationChanges?.trim()) parts.push(`情绪/关系变化：${summary.relationChanges.trim()}`);
  if (summary.foreshadowing?.trim()) parts.push(`未解伏笔：${summary.foreshadowing.trim()}`);
  return parts.join("\n");
}
import { loadUserIdentities } from "./settings-storage";

export type NovelShareMode = "book" | "chapter";

export type NovelShareTargetKind = "session" | "contact";

export type NovelShareTarget = {
  key: string;
  kind: NovelShareTargetKind;
  group: "recent" | "contacts";
  title: string;
  subtitle: string;
  avatar?: string;
  isGroup?: boolean;
  sessionId?: string;
  characterId?: string;
  updatedAt?: string;
};

export function buildNovelShareSnapshot(
  book: NovelBook,
  chapter?: NovelChapter | null,
  mode: NovelShareMode = chapter ? "chapter" : "book",
): NovelShareSnapshot {
  const includeChapter = mode === "chapter" && Boolean(chapter);
  const summaryText =
    includeChapter && chapter
      ? formatSummaryForShare(chapter.summary) ||
        chapter.paragraphs.slice(0, 2).join(" ").slice(0, 220)
      : undefined;

  return {
    novelId: book.id,
    ownerUserId: book.ownerUserId,
    title: book.title,
    authorPenName: book.authorPenName,
    coverTheme: book.coverTheme,
    status: book.status,
    tags: [...(book.tags || [])].slice(0, 6),
    castNames: (book.castMembers || []).map(m => m.name).filter(Boolean),
    summary: book.summary,
    chapterIndex: includeChapter && chapter ? chapter.index : undefined,
    chapterTitle: includeChapter && chapter ? chapter.title : undefined,
    chapterSummaryText: summaryText,
    sharedAt: new Date().toISOString(),
  };
}

/** 格式化为模型可读的聊天上下文，让角色真正读懂这篇文并符合人设做出反应 */
export function formatNovelShareForPrompt(
  snapshot: NovelShareSnapshot,
  extraNote?: string,
): string {
  const statusLabel = snapshot.status === "completed" ? "已完结" : "连载中";
  const tagsText = snapshot.tags.length > 0 ? snapshot.tags.map(t => `#${t}`).join(" ") : "无";
  const castText =
    snapshot.castNames.length > 0 ? snapshot.castNames.join(" × ") : "纯原创角色";

  const lines = [
    `[分享同人文/小说] 《${snapshot.title}》（作者：${snapshot.authorPenName}｜${statusLabel}）`,
    `标签：${tagsText}`,
    `参演角色：${castText}`,
    `作品简介：${snapshot.summary}`,
  ];

  if (typeof snapshot.chapterIndex === "number" && snapshot.chapterTitle) {
    lines.push(`当前共读章节：第 ${snapshot.chapterIndex + 1} 章《${snapshot.chapterTitle}》`);
  }
  if (snapshot.chapterSummaryText?.trim()) {
    lines.push(`本章剧情摘要：\n${snapshot.chapterSummaryText.trim()}`);
  }
  if (extraNote?.trim()) {
    lines.push(`附言：${extraNote.trim()}`);
  }
  return lines.join("\n");
}

function resolveCharacterOwnerEntity(
  contactOwnerUserId: string | undefined,
  characterId: string,
): string | null {
  if (contactOwnerUserId) return makeUserEntityId(contactOwnerUserId);
  const fallback = resolveDefaultUserIdForCharacter(characterId, "chat");
  return fallback ? makeUserEntityId(fallback) : null;
}

/**
 * 列出当前激活用户可见的分享目标（严格多用户隔离）：
 * 1. 最近聊天：当前作用域下 observer 可见的私聊与群聊（自动排除围观群 isSpectator 与用户间私聊）；
 * 2. 角色好友：当前身份归属下尚未出现在最近聊天的角色联系人。
 */
export function listNovelShareTargets(): {
  actorEntityId: string | null;
  actorLabel: string;
  targets: NovelShareTarget[];
} {
  const actor = getActiveChatActor();
  const scope = loadChatScope();
  const observer = getActiveUserObserver();
  const characters = loadCharacters();
  const charById = new Map(characters.map(c => [c.id, c]));
  const users = loadUserIdentities();
  const userById = new Map(users.map(u => [u.id, u]));

  const allSessions = loadChatSessions();
  const scopeAccount = scope.chatAccountId || undefined;
  const visibleSessions: ChatSession[] = (
    observer
      ? filterSessionsForObserver(allSessions, observer)
          .filter(entry => entry.decision.level !== "fuzzy")
          .map(entry => entry.session)
      : allSessions
  )
    .filter(s => {
      if (!s || s.isSpectator) return false;
      if ((s.chatAccountId || undefined) !== scopeAccount) return false;
      return true;
    })
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  const targets: NovelShareTarget[] = [];
  const coveredCharIds = new Set<string>();

  for (const session of visibleSessions) {
    if (session.isGroup) {
      const memberCount = (session.participantIds?.length ?? 0) + 1;
      targets.push({
        key: `sess:${session.id}`,
        kind: "session",
        group: "recent",
        title: session.groupName?.trim() || "群聊",
        subtitle: `群聊 · ${memberCount} 人`,
        isGroup: true,
        sessionId: session.id,
        updatedAt: session.updatedAt,
      });
      continue;
    }

    const contactId = String(session.contactId || "");
    const isPeerUser = session.peerKind === "user" || contactId.startsWith("user:");
    if (isPeerUser) continue;

    const ch = charById.get(session.contactId);
    if (!ch) continue;
    coveredCharIds.add(ch.id);
    targets.push({
      key: `sess:${session.id}`,
      kind: "session",
      group: "recent",
      title: session.alias?.trim() || ch.name,
      subtitle: session.lastMessagePreview?.slice(0, 24) || "私聊",
      avatar: session.characterAvatarOverride || ch.avatar || undefined,
      sessionId: session.id,
      characterId: ch.id,
      updatedAt: session.updatedAt,
    });
  }

  const activeOwnerEntity = actor.ownerUserEntityId;
  const contacts = loadChatContacts();
  for (const contact of contacts) {
    if (coveredCharIds.has(contact.characterId)) continue;
    const ch = charById.get(contact.characterId);
    if (!ch) continue;
    if (!scope.chatAccountId && activeOwnerEntity) {
      const ownerEntity = resolveCharacterOwnerEntity(contact.ownerUserId, contact.characterId);
      if (ownerEntity && ownerEntity !== activeOwnerEntity) continue;
    }
    coveredCharIds.add(ch.id);
    targets.push({
      key: `contact:${ch.id}`,
      kind: "contact",
      group: "contacts",
      title: contact.nickname?.trim() || ch.name,
      subtitle: "角色好友",
      avatar: ch.avatar || undefined,
      characterId: ch.id,
    });
  }

  const activeUser = activeOwnerEntity
    ? userById.get(extractRawUserId(activeOwnerEntity) || "")
    : undefined;
  const actorLabel = scope.chatAccountId
    ? "当前小号"
    : activeUser?.name || "当前用户";

  return {
    actorEntityId: actor.ownerUserEntityId,
    actorLabel,
    targets,
  };
}

export type ShareNovelResult =
  | { ok: true; sessionId: string; messageId: string; snapshot: NovelShareSnapshot }
  | { ok: false; error: string };

/**
 * 将同人文分享卡片写入目标私聊/群聊会话：
 * - 二次校验 expectedActorEntityId 严防跨用户串号；
 * - 写入 mediaType: "novel_share" 富文本卡片；若有附言则紧随发送一条文本消息；
 * - 派发 chat-messages-updated 通知聊天室即时刷新。
 */
export function shareNovelToTarget(params: {
  book: NovelBook;
  chapter?: NovelChapter | null;
  mode?: NovelShareMode;
  target: NovelShareTarget;
  note?: string;
  expectedActorEntityId?: string | null;
}): ShareNovelResult {
  const actor = getActiveChatActor();
  if (
    params.expectedActorEntityId !== undefined &&
    actor.ownerUserEntityId !== params.expectedActorEntityId
  ) {
    return { ok: false, error: "当前聊天身份已切换，请重新打开分享窗口" };
  }

  const scope = loadChatScope();
  const observer = getActiveUserObserver();
  let session: ChatSession | undefined;

  if (params.target.kind === "session" && params.target.sessionId) {
    const allSessions = loadChatSessions();
    const visibleSessions = observer
      ? filterSessionsForObserver(allSessions, observer)
          .filter(entry => entry.decision.level !== "fuzzy")
          .map(entry => entry.session)
      : allSessions;
    session = visibleSessions.find(s => s.id === params.target.sessionId && !s.isSpectator);
    if (!session) {
      return { ok: false, error: "当前身份无权向该会话发送消息" };
    }
  } else if (params.target.kind === "contact" && params.target.characterId) {
    session = createOrGetSession(
      params.target.characterId,
      scope.chatAccountId,
      !scope.chatAccountId && actor.ownerUserEntityId
        ? { ownerUserId: actor.ownerUserEntityId }
        : undefined,
    );
  }

  if (!session) {
    return { ok: false, error: "未找到有效的分享目标" };
  }

  const snapshot = buildNovelShareSnapshot(
    params.book,
    params.chapter,
    params.mode ?? (params.chapter ? "chapter" : "book"),
  );

  const cardMsg = pushChatMessage({
    sessionId: session.id,
    role: "user",
    content: formatNovelShareForPrompt(snapshot),
    mediaType: "novel_share",
    mediaData: {
      novelShare: snapshot,
      label: snapshot.title,
    },
  });

  const cleanNote = (params.note || "").trim();
  if (cleanNote) {
    pushChatMessage({
      sessionId: session.id,
      role: "user",
      content: cleanNote,
    });
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }),
    );
  }

  return {
    ok: true,
    sessionId: session.id,
    messageId: cardMsg.id,
    snapshot,
  };
}
