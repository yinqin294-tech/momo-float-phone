import { getActiveUserEntityId } from "./chat-scope-storage";
import { dedupeEntityIds, makeCharEntityId, makeUserEntityId } from "./entity-id";
import { kvGet, kvKeysWithPrefix, kvRemove, kvSet, registerDynamicPrefix } from "./kv-db";
import { formatChatTimestamp } from "./llm-prompt-assembler";
import { preserveXiaohongshuEventsToShortTermMemory } from "./short-term-memory-preserve";
import type { XiaohongshuComment, XiaohongshuNote } from "./xiaohongshu-types";

const XIAOHONGSHU_EVENT_PREFIX = "ai_phone_xiaohongshu_events_";
const MAX_EVENTS_PER_CHARACTER = 120;

registerDynamicPrefix(XIAOHONGSHU_EVENT_PREFIX);

export type XiaohongshuProjectionEntry = {
  id: string;
  timestamp: string;
  content: string;
  noteId?: string;
  commentId?: string;
  /** 严格多用户隔离字段：绑定 "user:<id>" */
  ownerUserId?: string;
  /** 全部参与方规范实体 ID（如 ["char:c1", "user:u1"]） */
  participantIds?: string[];
};

function resolveOwnershipForXhsMemory(characterId: string, explicitOwnerUserId?: string): {
  ownerUserId?: string;
  participantIds: string[];
} {
  const ownerEntity = explicitOwnerUserId
    ? makeUserEntityId(explicitOwnerUserId)
    : (typeof window !== "undefined" ? getActiveUserEntityId() || undefined : undefined);
  const participantIds = dedupeEntityIds([makeCharEntityId(characterId), ownerEntity]);
  return {
    ...(ownerEntity ? { ownerUserId: ownerEntity } : {}),
    participantIds,
  };
}

type RecordXiaohongshuPostEventInput = {
  characterId: string;
  characterName: string;
  note: XiaohongshuNote;
};

type RecordXiaohongshuCommentEventInput = {
  characterId: string;
  characterName: string;
  note: XiaohongshuNote;
  comment: XiaohongshuComment;
  liked?: boolean;
  saved?: boolean;
};

type RecordXiaohongshuReplyEventInput = {
  characterId: string;
  characterName: string;
  note: XiaohongshuNote;
  comment: XiaohongshuComment;
  targetComment?: XiaohongshuComment;
};

type RecordXiaohongshuFollowUserEventInput = {
  characterId: string;
  characterName: string;
  userDisplayName: string;
  timestamp?: string;
};

function storageKey(characterId: string): string {
  return `${XIAOHONGSHU_EVENT_PREFIX}${characterId}`;
}

function cleanEventText(value: unknown, maxLength: number): string {
  const text = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function formatAuthorLabel(
  authorType: XiaohongshuNote["source"] | XiaohongshuComment["authorType"] | undefined,
  value: unknown,
  fallback: string,
): string {
  const name = cleanEventText(value, 80) || fallback;
  return authorType === "user" ? `“${name}”（用户的小红书账号）` : `“${name}”`;
}

function loadEventsByKey(key: string): XiaohongshuProjectionEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = kvGet(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is XiaohongshuProjectionEntry =>
        entry
        && typeof entry.id === "string"
        && typeof entry.timestamp === "string"
        && typeof entry.content === "string"
      )
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  } catch {
    return [];
  }
}

function loadEvents(characterId: string): XiaohongshuProjectionEntry[] {
  return loadEventsByKey(storageKey(characterId));
}

function saveEventsByKey(key: string, events: XiaohongshuProjectionEntry[]): void {
  if (typeof window === "undefined") return;
  const compacted = [...events]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .slice(-MAX_EVENTS_PER_CHARACTER);
  kvSet(key, JSON.stringify(compacted));
}

function saveEvents(characterId: string, events: XiaohongshuProjectionEntry[]): void {
  saveEventsByKey(storageKey(characterId), events);
}

function upsertEvent(characterId: string, entry: XiaohongshuProjectionEntry): void {
  const events = loadEvents(characterId);
  const next = events.filter(item => item.id !== entry.id);
  next.push(entry);
  saveEvents(characterId, next);
}

function noteTitle(note: XiaohongshuNote): string {
  return cleanEventText(note.title || note.body.slice(0, 24) || "未命名笔记", 80);
}

function imageText(note: XiaohongshuNote): string {
  if (note.imageDescription?.trim()) return cleanEventText(note.imageDescription, 160);
  if (note.imageAssetId) return "真实图片";
  if (note.videoDescription?.trim()) return cleanEventText(note.videoDescription, 160);
  return "无";
}

function belongsToNote(entry: XiaohongshuProjectionEntry, noteId: string): boolean {
  return entry.noteId === noteId
    || entry.id === `xiaohongshu_post_${noteId}`
    || entry.content.includes(`noteId：${noteId}`)
    || entry.content.includes(`noteId:${noteId}`);
}

export function recordXiaohongshuPostEvent(input: RecordXiaohongshuPostEventInput): void {
  const timestamp = input.note.createdAt || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const title = noteTitle(input.note);
  const body = cleanEventText(input.note.body, 500);
  const image = imageText(input.note);

  upsertEvent(input.characterId, {
    id: `xiaohongshu_post_${input.note.id}`,
    noteId: input.note.id,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId),
    content: `[小红书 ${time}] ${characterName}在小红书发布了一篇笔记，标题：“${title}”。正文：“${body}”。图片：“${image}”。`,
  });
}

export function recordXiaohongshuCommentEvent(input: RecordXiaohongshuCommentEventInput): void {
  if (!input.comment.text.trim()) return;
  const timestamp = input.comment.createdAt || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const authorLabel = formatAuthorLabel(input.note.source, input.note.authorName, "小红书用户");
  const title = noteTitle(input.note);
  const body = cleanEventText(input.comment.text, 360);

  upsertEvent(input.characterId, {
    id: `xiaohongshu_comment_${input.comment.id}`,
    noteId: input.note.id,
    commentId: input.comment.id,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId),
    content: `[小红书 ${time}] ${characterName}在小红书评论了${authorLabel}的笔记《${title}》，评论：“${body}”。点赞：${input.liked ? "是" : "否"}，收藏：${input.saved ? "是" : "否"}。`,
  });
}

export function recordXiaohongshuReplyEvent(input: RecordXiaohongshuReplyEventInput): void {
  if (!input.comment.text.trim()) return;
  const timestamp = input.comment.createdAt || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const targetLabel = input.targetComment
    ? formatAuthorLabel(input.targetComment.authorType, input.targetComment.authorName, "某人")
    : formatAuthorLabel(undefined, input.comment.replyTo, "某人");
  const title = noteTitle(input.note);
  const targetBody = cleanEventText(input.targetComment?.text, 360);
  const body = cleanEventText(input.comment.text, 360);

  upsertEvent(input.characterId, {
    id: `xiaohongshu_reply_${input.comment.id}`,
    noteId: input.note.id,
    commentId: input.comment.id,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId),
    content: `[小红书 ${time}] ${characterName}在小红书回复了${targetLabel}在笔记《${title}》下的评论${targetBody ? `，${targetLabel}评论：“${targetBody}”` : ""}，回复：“${body}”。`,
  });
}

export function recordXiaohongshuFollowUserEvent(input: RecordXiaohongshuFollowUserEventInput): void {
  const timestamp = input.timestamp || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const userDisplayName = cleanEventText(input.userDisplayName, 80) || "小红书用户";

  upsertEvent(input.characterId, {
    id: "xiaohongshu_follow_user",
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId),
    content: `[小红书 ${time}] ${characterName}关注了“${userDisplayName}”（用户的小红书账号）。`,
  });
}

export function recordXiaohongshuMaskExposedEvent(input: {
  characterId: string;
  characterName: string;
  maskNickname: string;
  clue?: string;
  ownerUserId?: string;
  timestamp?: string;
}): void {
  const timestamp = input.timestamp || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const maskName = cleanEventText(input.maskNickname, 60) || "小号";
  const clue = cleanEventText(input.clue, 180);

  upsertEvent(input.characterId, {
    id: `xiaohongshu_mask_exposed_${Date.now()}`,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId, input.ownerUserId),
    content: `[小红书 ${time}] ${characterName}在小红书披着马甲“${maskName}”冲浪的身份已经被用户识破掉马${clue ? `（经过：${clue}）` : ""}。`,
  });
}

export function recordXiaohongshuDmEvent(input: {
  characterId: string;
  characterName: string;
  accountNickname: string;
  isHiddenMask?: boolean;
  userDisplayName: string;
  userMessage: string;
  characterReply: string;
  ownerUserId?: string;
  timestamp?: string;
}): void {
  const timestamp = input.timestamp || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const accountLabel = input.isHiddenMask
    ? `披着马甲“${cleanEventText(input.accountNickname, 60)}”`
    : `用小红书账号“${cleanEventText(input.accountNickname, 60)}”`;
  const userName = cleanEventText(input.userDisplayName, 60) || "用户";
  const userText = cleanEventText(input.userMessage, 220);
  const replyText = cleanEventText(input.characterReply, 260);

  upsertEvent(input.characterId, {
    id: `xiaohongshu_dm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId, input.ownerUserId),
    content: `[小红书私信 ${time}] ${characterName}${accountLabel}和“${userName}”互发了小红书私信。对方说：“${userText}”；${characterName}回复：“${replyText}”。`,
  });
}

export function recordXiaohongshuFanGroupEvent(input: {
  characterId: string;
  characterName: string;
  groupName: string;
  summary: string;
  ownerUserId?: string;
  timestamp?: string;
}): void {
  const timestamp = input.timestamp || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const groupName = cleanEventText(input.groupName, 60) || "粉丝群";
  const summary = cleanEventText(input.summary, 320);

  upsertEvent(input.characterId, {
    id: `xiaohongshu_fangroup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId, input.ownerUserId),
    content: `[小红书粉丝群 ${time}] ${characterName}在小红书粉丝群「${groupName}」里参与了群聊互动：${summary}`,
  });
}

export function recordXiaohongshuBlockEvent(input: {
  characterId: string;
  characterName: string;
  accountNickname: string;
  blocked: boolean;
  ownerUserId?: string;
  timestamp?: string;
}): void {
  const timestamp = input.timestamp || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const accName = cleanEventText(input.accountNickname, 60) || characterName;
  const action = input.blocked ? "拉黑了" : "解除拉黑了";

  upsertEvent(input.characterId, {
    id: `xiaohongshu_block_${input.characterId}_${Date.now()}`,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId, input.ownerUserId),
    content: `[小红书 ${time}] 用户在小红书里${action}${characterName}的小红书账号“${accName}”（仅限小红书站内，不影响微信聊天）。`,
  });
}

export function recordXiaohongshuLiveHighlightEvent(input: {
  characterId: string;
  characterName: string;
  roomTitle: string;
  summary: string;
  ownerUserId?: string;
  timestamp?: string;
}): void {
  const timestamp = input.timestamp || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const roomTitle = cleanEventText(input.roomTitle, 60) || "小红书直播间";
  const summary = cleanEventText(input.summary, 360);

  upsertEvent(input.characterId, {
    id: `xiaohongshu_live_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId, input.ownerUserId),
    content: `[小红书直播 ${time}] 在小红书直播间《${roomTitle}》中，${characterName}经历了名场面：${summary}`,
  });
}

export function deleteXiaohongshuProjectionEventsForNote(noteId: string): void {
  if (!noteId || typeof window === "undefined") return;
  for (const key of kvKeysWithPrefix(XIAOHONGSHU_EVENT_PREFIX)) {
    const characterId = key.slice(XIAOHONGSHU_EVENT_PREFIX.length);
    const events = loadEventsByKey(key);
    const removed = events.filter(entry => belongsToNote(entry, noteId));
    if (removed.length > 0) {
      preserveXiaohongshuEventsToShortTermMemory(characterId, removed);
      const next = events.filter(entry => !belongsToNote(entry, noteId));
      saveEventsByKey(key, next);
    }
  }
}

export function deleteXiaohongshuProjectionEventForComment(commentId: string): void {
  if (!commentId || typeof window === "undefined") return;
  for (const key of kvKeysWithPrefix(XIAOHONGSHU_EVENT_PREFIX)) {
    const characterId = key.slice(XIAOHONGSHU_EVENT_PREFIX.length);
    const events = loadEventsByKey(key);
    const isTarget = (entry: XiaohongshuProjectionEntry) =>
      entry.commentId === commentId
      || entry.id === `xiaohongshu_comment_${commentId}`
      || entry.id === `xiaohongshu_reply_${commentId}`;
    const removed = events.filter(isTarget);
    if (removed.length > 0) {
      preserveXiaohongshuEventsToShortTermMemory(characterId, removed);
      saveEventsByKey(key, events.filter(entry => !isTarget(entry)));
    }
  }
}

export function clearXiaohongshuProjectionEvents(): void {
  if (typeof window === "undefined") return;
  for (const key of kvKeysWithPrefix(XIAOHONGSHU_EVENT_PREFIX)) {
    const characterId = key.slice(XIAOHONGSHU_EVENT_PREFIX.length);
    const events = loadEventsByKey(key);
    if (events.length > 0) {
      preserveXiaohongshuEventsToShortTermMemory(characterId, events);
    }
    kvRemove(key);
  }
}

export function recordXiaohongshuLiveWatchDecisionEvent(input: {
  characterId: string;
  characterName: string;
  hostNickname: string;
  roomTitle: string;
  decision: "watch" | "skip";
  reason?: string;
  ownerUserId?: string;
  timestamp?: string;
}): void {
  const timestamp = input.timestamp || new Date().toISOString();
  const time = formatChatTimestamp(timestamp);
  const characterName = cleanEventText(input.characterName, 80) || "角色";
  const hostNickname = cleanEventText(input.hostNickname, 60) || "对方";
  const roomTitle = cleanEventText(input.roomTitle, 80) || "直播间";
  const reason = cleanEventText(input.reason, 180);
  const actionText =
    input.decision === "watch"
      ? `收到“${hostNickname}”的小红书开播提醒后，决定点进直播间《${roomTitle}》围观互动`
      : `收到“${hostNickname}”的小红书开播提醒《${roomTitle}》，但当时选择暂不观看`;

  upsertEvent(input.characterId, {
    id: `xiaohongshu_live_watch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    timestamp,
    ...resolveOwnershipForXhsMemory(input.characterId, input.ownerUserId),
    content: `[小红书 ${time}] ${characterName}${actionText}${reason ? `（原因：${reason}）` : ""}。`,
  });
}

export function loadXiaohongshuProjectionEntries(
  characterId: string,
  options?: { afterTimestamp?: string },
): XiaohongshuProjectionEntry[] {
  const events = loadEvents(characterId);
  if (!options?.afterTimestamp) return events;
  return events.filter(entry => entry.timestamp > options.afterTimestamp!);
}
