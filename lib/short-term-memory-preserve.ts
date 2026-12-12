// lib/short-term-memory-preserve.ts
// Zero-cycle helpers for preserving lightweight plain-text short-term memory
// snapshots right before native app records are deleted.

import { loadCharacters } from "./character-storage";
import { resolveUserIdentity } from "./settings-storage";
import { stripStateAndInnerForPrompt } from "./prompt-sanitizer";
import { formatXiaohongshuShareForPrompt } from "./chat-share";
import { formatShoppingPaymentRequestHistory } from "./shopping-payment-request";
import { buildTwoLevelMomentThreads } from "./moments-comment-threading";
import { isNativeMemorySourceDeleted } from "./memory-source-deletions";
import { renderUserNameMacro } from "./user-macro";
import { kvGet } from "./kv-db";
import { isShortTermMemoryIndependentEnabled, preserveShortMemories } from "./short-term-memory-records";

const LAST_SUMMARY_TS_PREFIX = "ai_phone_mem_last_sum_";

function getCharacterLastSummarizedAt(characterId: string): string | null {
  if (typeof window === "undefined" || !characterId) return null;
  return kvGet(LAST_SUMMARY_TS_PREFIX + characterId) || null;
}
import type { ChatMessage, ChatSession } from "./chat-storage";
import type { ChatOfflineTurn } from "./chat-offline-storage";
import type { MomentComment, MomentLike, MomentPost } from "./moments-types";
import type { DiaryEntry, DiaryEntryBlock } from "./diary-entry-types";
import type { StoryMessage, StorySession } from "./story-storage";
import type { XiaohongshuProjectionEntry } from "./xiaohongshu-memory";
import type { NoteWallProjectionEntry } from "./notewall-memory";
import type { CoCreateProjectionEntry } from "./cocreate-memory";
import type { InterviewMagazineProjectionEntry } from "./interview-magazine-memory";
import type { NativeMomentComment, NativeTimelineEntry } from "./short-term-assembler";

const HIDDEN_SYSTEM_INSTRUCTION_RE = /<hidden-system>([\s\S]*?)<\/hidden-system>/gi;

function formatTimestamp(isoStr: string): string {
  const date = new Date(isoStr);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `(${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())})`;
}

function formatEventLabel(label: string, timestamp: string): string {
  const ts = formatTimestamp(timestamp);
  return ts ? `[${label} ${ts}]` : `[${label}]`;
}

function clipText(value: string, maxLength: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

function compactPlainText(text: string, maxLen: number): string {
  const plain = text
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/[#>*_`-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  return plain.length > maxLen ? `${plain.slice(0, maxLen)}...` : plain;
}

function formatMuteDuration(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}天`;
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60}小时`;
  return `${minutes}分钟`;
}

function formatGroupAdminBracket(
  action: NonNullable<NonNullable<ChatMessage["mediaData"]>["adminAction"]>,
  actorName: string,
  targetName: string,
  muteMinutes?: number,
): string {
  switch (action) {
    case "transfer_owner":
      return actorName === targetName
        ? `[${actorName}收回了群主身份]`
        : `[${actorName}将群主转让给了${targetName}]`;
    case "set_admin": return `[${actorName}将${targetName}设为了管理员]`;
    case "unset_admin": return `[${actorName}取消了${targetName}的管理员]`;
    case "kick": return `[${actorName}将${targetName}移出了群聊]`;
    case "invite": return `[${actorName}邀请${targetName}加入了群聊]`;
    case "mute": return `[${actorName}禁言了${targetName}:${formatMuteDuration(muteMinutes || 10)}]`;
    case "unmute": return `[${actorName}解除了${targetName}的禁言]`;
  }
}

function isHiddenPromptMessage(msg: Pick<ChatMessage, "mediaType" | "nativeToolResult" | "nativeToolCalls">): boolean {
  return Boolean(msg.nativeToolCalls?.length)
    || (msg.mediaType === "tool_result" && !!msg.nativeToolResult)
    || msg.mediaType === "tool_notice"
    || msg.mediaType === "memory_write_request";
}

function getSystemInstructionPromptText(content: string): string {
  const hidden: string[] = [];
  content.replace(HIDDEN_SYSTEM_INSTRUCTION_RE, (_full, body: string) => {
    const normalized = body.trim();
    if (normalized) hidden.push(normalized);
    return "";
  });
  return hidden.length > 0 ? hidden.join("\n") : content.trim();
}

function formatPhotoDirective(msg: ChatMessage): string {
  const description = msg.mediaData?.label?.trim() || "图片";
  const mode = msg.mediaData?.useReferenceImage === true ? "使用参考图" : "不使用参考图";
  return `[照片:${mode}:${description}]`;
}

export function shouldPreserveShortTermMemory(override?: boolean): boolean {
  if (typeof override === "boolean") return override;
  return isShortTermMemoryIndependentEnabled();
}

/**
 * 在删除聊天记录（单条/批量/清空/删会话）前，将纯文本短期记忆留存在独立短期记忆库。
 */
export function preserveChatMessagesToShortTermMemory(
  session: ChatSession | undefined,
  messages: ChatMessage[],
  options?: {
    preserve?: boolean;
    /** 仅保留尚未总结进长期记忆的条目（跳过 timestamp <= lastSummarizedAt 的旧记录） */
    onlyUnsummarized?: boolean;
    resolveUserName?: (characterId?: string) => string | undefined;
  },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !session || messages.length === 0) return 0;

  const chars = loadCharacters();
  const charNameById = new Map(chars.map(char => [char.id, char.name]));
  let totalSaved = 0;

  if (session.isGroup) {
    const participants = [...new Set((session.participantIds || []).filter(Boolean))];
    if (participants.length === 0) return 0;

    const sessionUserName = options?.resolveUserName?.(undefined)
      || session.userNickname
      || resolveUserIdentity(undefined, "group_chat")?.name
      || "用户";
    const groupName = session.groupName || "群聊";
    const entries: NativeTimelineEntry[] = [];

    for (const msg of messages) {
      if (msg.isRetracted || isHiddenPromptMessage(msg)) continue;

      let sender: string;
      if (msg.role === "user") sender = msg.senderName || sessionUserName;
      else if (msg.role === "tool") sender = "工具";
      else if (msg.role === "system" && msg.mediaType === "system_instruction") sender = "系统指令";
      else if (msg.role === "system") continue;
      else sender = msg.senderName || "未知";

      const msgLabel = formatEventLabel(`群聊「${groupName}」`, msg.createdAt);
      let content = stripStateAndInnerForPrompt(msg.content || "");

      if (msg.mediaType === "accept_red_packet") content = `[${msg.mediaData?.claimer || ""}领取了${msg.mediaData?.owner || ""}的红包]`;
      else if (msg.mediaType === "decline_red_packet") content = `[${msg.mediaData?.claimer || ""}退回了${msg.mediaData?.owner || ""}的红包]`;
      else if (msg.mediaType === "accept_transfer") content = `[${msg.mediaData?.claimer || ""}领取了${msg.mediaData?.owner || ""}的转账]`;
      else if (msg.mediaType === "decline_transfer") content = `[${msg.mediaData?.claimer || ""}退回了${msg.mediaData?.owner || ""}的转账]`;
      else if (msg.mediaType === "accept_payment_request") content = `[${msg.mediaData?.claimer || ""}接受了${msg.mediaData?.owner || ""}的代付]`;
      else if (msg.mediaType === "decline_payment_request") content = `[${msg.mediaData?.claimer || ""}拒绝了${msg.mediaData?.owner || ""}的代付]`;
      else if (msg.mediaType === "poke") content = `[${msg.mediaData?.pokeSender || ""}拍了拍${msg.mediaData?.pokeTarget || ""}]`;
      else if (msg.mediaType === "group_admin_notice" && msg.mediaData?.adminAction) {
        content = formatGroupAdminBracket(
          msg.mediaData.adminAction,
          msg.mediaData.adminActorName || "",
          msg.mediaData.adminTargetName || "",
          msg.mediaData.adminMuteMinutes,
        );
      } else if (!content && msg.mediaType) {
        if (msg.mediaType === "sticker") content = `[表情包:${msg.mediaData?.label || "贴纸"}]`;
        else if (msg.mediaType === "audio") content = `[语音条:${msg.mediaData?.label || "语音消息"}]`;
        else if (msg.mediaType === "image") content = formatPhotoDirective(msg);
        else if (msg.mediaType === "red_packet") {
          const cnt = msg.mediaData?.count;
          content = cnt && cnt > 1
            ? `[红包:${msg.mediaData?.amount ?? 0}:${cnt}:${msg.mediaData?.label || "恭喜发财"}]`
            : `[红包:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "恭喜发财"}]`;
        } else if (msg.mediaType === "transfer") {
          const sn = msg.mediaData?.senderName;
          const rn = msg.mediaData?.recipientName;
          content = sn && rn
            ? `[转账:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "转账"}:${sn}:${rn}]`
            : `[转账:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "转账"}]`;
        } else if (msg.mediaType === "contact_card") {
          content = `[名片:${msg.mediaData?.contactCardName || msg.mediaData?.label || "联系人"}]`;
        } else if (msg.mediaType === "gift") {
          const giftName = msg.mediaData?.giftName || msg.mediaData?.label || "礼物";
          content = msg.mediaData?.recipientName
            ? `[礼物:${giftName}:${msg.mediaData.recipientName}]`
            : `[礼物:${giftName}]`;
        } else if (msg.mediaType === "payment_request") {
          content = formatShoppingPaymentRequestHistory({
            amount: msg.mediaData?.amount,
            amountLabel: msg.mediaData?.paymentRequestAmountLabel,
            items: msg.mediaData?.paymentRequestItems,
            itemsText: msg.mediaData?.paymentRequestItemsText,
          });
        } else if (msg.mediaType === "music_share") content = `[音乐分享:${msg.mediaData?.musicTitle || ""}]`;
        else if (msg.mediaType === "xiaohongshu_note_share") {
          content = formatXiaohongshuShareForPrompt({
            author: msg.mediaData?.xiaohongshuAuthor,
            title: msg.mediaData?.xiaohongshuTitle,
            body: msg.mediaData?.xiaohongshuBody,
            description: msg.mediaData?.xiaohongshuDescription,
          });
        } else if (msg.mediaType === "location") content = `[位置:${msg.mediaData?.label || ""}]`;
      }

      if (!content.trim()) continue;
      entries.push({
        id: msg.id,
        sourceApp: "chat",
        sourceDetail: "group",
        authorType: msg.role === "user" ? "user" : "character",
        chatAccountId: session.chatAccountId,
        userNickname: sessionUserName,
        groupSessionId: session.id,
        groupName,
        timestamp: msg.createdAt,
        content: `${msgLabel} ${sender}: ${content}`,
      });
    }

    for (const characterId of participants) {
      totalSaved += preserveShortMemories(
        characterId,
        entries,
        options?.onlyUnsummarized ? { skipBeforeOrAtTimestamp: getCharacterLastSummarizedAt(characterId) } : undefined,
      );
    }
    return totalSaved;
  }

  const characterId = session.contactId;
  if (!characterId) return 0;

  const charName = charNameById.get(characterId) ?? "角色";
  const sessionUserName = options?.resolveUserName?.(characterId)
    || session.userNickname
    || resolveUserIdentity(characterId, "chat")?.name
    || "用户";
  const entries: NativeTimelineEntry[] = [];

  for (const msg of messages) {
    if (msg.isRetracted || isHiddenPromptMessage(msg)) continue;
    if (msg.mediaData?.personalNoteReactionId && isNativeMemorySourceDeleted(characterId, {
      sourceApp: "diary",
      id: `personal_note_reaction_${msg.mediaData.personalNoteReactionId}`,
    })) continue;

    const msgLabel = formatEventLabel("私聊", msg.createdAt);

    if (msg.role === "system") {
      if (msg.mediaType === "music_notify" || msg.mediaType === "tool_notice" || msg.mediaType === "memory_write_request") continue;
      if (msg.mediaType === "system_instruction") {
        const instructionContent = getSystemInstructionPromptText(msg.content || "");
        if (!instructionContent) continue;
        entries.push({
          id: msg.id,
          sourceApp: "chat",
          sourceDetail: msg.mediaData?.shortTermMemoryEvent ? "direct" : "system",
          timestamp: msg.createdAt,
          content: `${msgLabel} ${msg.mediaData?.shortTermMemoryEvent ? "[私聊事件]" : "[系统指令]"} ${instructionContent}`,
        });
        continue;
      }
      if (msg.mediaType === "music_not_found") {
        const mTitle = msg.mediaData?.musicTitle || "未知歌曲";
        entries.push({
          id: msg.id,
          sourceApp: "chat",
          sourceDetail: "system",
          timestamp: msg.createdAt,
          content: `${msgLabel} ${mTitle}未被检索到，播放失败`,
        });
        continue;
      }
      if (!(msg.content || "").trim()) continue;
      entries.push({
        id: msg.id,
        sourceApp: "chat",
        sourceDetail: "system",
        timestamp: msg.createdAt,
        content: `${msgLabel} ${msg.content || ""}`,
      });
      continue;
    }

    const sender = msg.role === "user" ? (msg.senderName || sessionUserName) : msg.role === "tool" ? "工具" : `${charName}（对${sessionUserName}）`;
    let content = stripStateAndInnerForPrompt(msg.content || "");

    if (msg.mediaType === "accept_red_packet") content = "[领取红包]";
    else if (msg.mediaType === "decline_red_packet") content = "[拒收红包]";
    else if (msg.mediaType === "accept_transfer") content = "[领取转账]";
    else if (msg.mediaType === "decline_transfer") content = "[拒收转账]";
    else if (msg.mediaType === "accept_payment_request") content = "[接受代付]";
    else if (msg.mediaType === "decline_payment_request") content = "[拒绝代付]";
    else if (msg.mediaType === "poke") content = `[我拍了拍${msg.mediaData?.pokeTarget || ""}]`;
    else if (!content && msg.mediaType) {
      if (msg.mediaType === "sticker") content = `[表情包:${msg.mediaData?.label || "贴纸"}]`;
      else if (msg.mediaType === "audio") content = `[语音条:${msg.mediaData?.label || "语音消息"}]`;
      else if (msg.mediaType === "image") content = formatPhotoDirective(msg);
      else if (msg.mediaType === "red_packet") content = `[红包:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "恭喜发财"}]`;
      else if (msg.mediaType === "transfer") content = `[转账:${msg.mediaData?.amount ?? 0}:${msg.mediaData?.label || "转账"}]`;
      else if (msg.mediaType === "contact_card") content = `[名片:${msg.mediaData?.contactCardName || msg.mediaData?.label || "联系人"}]`;
      else if (msg.mediaType === "gift") {
        const giftName = msg.mediaData?.giftName || msg.mediaData?.label || "礼物";
        content = msg.mediaData?.recipientName ? `[礼物:${giftName}:${msg.mediaData.recipientName}]` : `[礼物:${giftName}]`;
      } else if (msg.mediaType === "payment_request") {
        content = formatShoppingPaymentRequestHistory({
          amount: msg.mediaData?.amount,
          amountLabel: msg.mediaData?.paymentRequestAmountLabel,
          items: msg.mediaData?.paymentRequestItems,
          itemsText: msg.mediaData?.paymentRequestItemsText,
        });
      } else if (msg.mediaType === "app_card") {
        const appName = msg.mediaData?.appName || "APP";
        const title = msg.mediaData?.appCardTitle || msg.mediaData?.label || "应用卡片";
        const body = msg.mediaData?.appCardBody || msg.mediaData?.appCardSummary || msg.content;
        content = body ? `[${appName}卡片:${title}]${body}` : `[${appName}卡片:${title}]`;
      } else if (msg.mediaType === "voice_call" || msg.mediaType === "video_call") {
        content = `[我发起了${msg.mediaType === "voice_call" ? "语音" : "视频"}通话]`;
      } else if (msg.mediaType === "location") content = `[位置:${msg.mediaData?.label || ""}]`;
      else if (msg.mediaType === "music_share") content = `[音乐分享:${msg.mediaData?.musicTitle || ""}]`;
      else if (msg.mediaType === "xiaohongshu_note_share") {
        content = formatXiaohongshuShareForPrompt({
          author: msg.mediaData?.xiaohongshuAuthor,
          title: msg.mediaData?.xiaohongshuTitle,
          body: msg.mediaData?.xiaohongshuBody,
          description: msg.mediaData?.xiaohongshuDescription,
        });
      } else if (msg.mediaType === "media_file") {
        const ft = msg.mediaData?.fileType;
        const label = msg.mediaData?.fileName || "文件";
        if (ft === "image") content = `[工具生成的图片:${label}]`;
        else if (ft === "audio") content = `[工具生成的音频:${label}]`;
        else if (ft === "video") content = `[工具生成的视频:${label}]`;
        else content = `[工具生成的文件:${label}]`;
      }
    }

    if (!content.trim()) continue;
    entries.push({
      id: msg.id,
      sourceApp: "chat",
      sourceDetail: "direct",
      sessionId: session.id,
      chatAccountId: session.chatAccountId,
      userNickname: sessionUserName,
      authorType: msg.role === "user" ? "user" : "character",
      timestamp: msg.createdAt,
      content: `${msgLabel} ${sender}: ${content}`,
    });
  }

  return preserveShortMemories(
    characterId,
    entries,
    options?.onlyUnsummarized ? { skipBeforeOrAtTimestamp: getCharacterLastSummarizedAt(characterId) } : undefined,
  );
}

/**
 * 在删除聊天线下记录前，将线下回合摘要留存到独立短期记忆库。
 */
export function preserveChatOfflineTurnsToShortTermMemory(
  session: ChatSession | undefined,
  turns: ChatOfflineTurn[],
  options?: { preserve?: boolean; onlyUnsummarized?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !session || turns.length === 0) return 0;

  const characterIds = session.isGroup
    ? [...new Set((session.participantIds || []).filter(Boolean))]
    : session.contactId ? [session.contactId] : [];
  if (characterIds.length === 0) return 0;

  const entries: NativeTimelineEntry[] = [];
  for (const turn of turns) {
    const summaryText = compactPlainText(turn.summary || "", 500);
    if (!summaryText) continue;
    entries.push({
      id: `chat_offline_projection_${turn.id}`,
      sourceApp: "chat",
      sourceDetail: "chat_offline",
      sessionId: session.id,
      ...(session.isGroup ? { groupSessionId: session.id } : {}),
      timestamp: turn.createdAt,
      content: `${formatEventLabel("事件", turn.createdAt)} ${summaryText}`,
    });
  }
  if (entries.length === 0) return 0;

  let total = 0;
  for (const characterId of characterIds) {
    total += preserveShortMemories(
      characterId,
      entries,
      options?.onlyUnsummarized ? { skipBeforeOrAtTimestamp: getCharacterLastSummarizedAt(characterId) } : undefined,
    );
  }
  return total;
}

/**
 * 在删除朋友圈动态前，将纯文字动态与互动评论留存到可见且相关角色的独立短期记忆库。
 */
export function preserveMomentPostToShortTermMemory(
  post: MomentPost | undefined,
  allComments: MomentComment[],
  visibility: {
    canSee: (post: MomentPost, characterId: string) => boolean;
    visibleComments: (post: MomentPost, characterId: string, comments: MomentComment[]) => MomentComment[];
    visibleLikes: (post: MomentPost, characterId: string, likes: MomentLike[]) => MomentLike[];
  },
  options?: { preserve?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !post) return 0;

  const chars = loadCharacters();
  let totalSaved = 0;

  for (const char of chars) {
    const characterId = char.id;
    if (!visibility.canSee(post, characterId)) continue;
    const isCharPost = post.authorId === characterId;
    const isUserPost = post.authorType === "user";
    const comments = visibility.visibleComments(post, characterId, allComments);
    const likes = visibility.visibleLikes(post, characterId, post.likes);
    const didCharacterLike = likes.some(like => like.authorType === "character" && like.authorId === characterId);
    const didCharacterComment = comments.some(comment => comment.authorType === "character" && comment.authorId === characterId);
    const wasCharacterRepliedTo = comments.some(comment => comment.replyToAuthorType === "character" && comment.replyToAuthorId === characterId);
    if (!isCharPost && !isUserPost && !didCharacterLike && !didCharacterComment && !wasCharacterRepliedTo) continue;

    const userName = resolveUserIdentity(characterId, "moments")?.name || "用户";
    const charName = char.name || "角色";
    const postAuthor = post.authorType === "character" ? chars.find(ch => ch.id === post.authorId) : undefined;
    const authorName = isUserPost ? userName : (post.authorId === characterId ? charName : (postAuthor?.name ?? "某人"));
    const postAuthorType = isUserPost ? ("user" as const) : ("character" as const);
    const eventTimestamps = [post.createdAt, ...comments.map(c => c.createdAt), ...likes.map(l => l.createdAt)]
      .filter(Boolean)
      .sort();
    const eventTimestamp = eventTimestamps[eventTimestamps.length - 1] || post.createdAt;

    const postLabel = formatEventLabel("朋友圈", post.createdAt);
    const locationPart = post.location ? ` 📍${post.location}` : "";
    const photoMode = post.photoUseReferenceImage === true ? "使用参考图" : "不使用参考图";
    const photoPart = post.photoDescription ? `，[照片:${photoMode}:${post.photoDescription}]` : "";
    const lines: string[] = [
      `${postLabel} ${authorName}发了一条动态："${post.content}"${photoPart}${locationPart}`,
    ];

    const resolveLikeName = (like: MomentLike): string => {
      if (like.authorType === "user") return userName;
      if (like.authorId === characterId) return charName;
      if (like.authorType === "npc") return like.authorName || "未知";
      return chars.find(ch => ch.id === like.authorId)?.name ?? "未知";
    };
    const likeNames = likes.map(resolveLikeName).filter(Boolean);
    if (likeNames.length > 0) lines.push(`♡ 点赞：${likeNames.join("，")}`);

    const resolveCommentName = (c: MomentComment): string => {
      if (c.authorType === "user") return userName;
      if (c.authorId === characterId) return charName;
      if (c.authorType === "npc") return c.authorName || "未知";
      return chars.find(ch => ch.id === c.authorId)?.name ?? "未知";
    };
    const resolveReplyTarget = (c: MomentComment): string | undefined => {
      if (!c.replyToAuthorId) return undefined;
      if (c.replyToAuthorName) return c.replyToAuthorName;
      if (c.replyToAuthorType === "user") return userName;
      if (c.replyToAuthorId === characterId) return charName;
      if (c.replyToAuthorType === "npc") {
        const targetComment = comments.find(fc => fc.id === c.replyToCommentId);
        return targetComment?.authorName ?? c.replyToAuthorId;
      }
      return chars.find(ch => ch.id === c.replyToAuthorId)?.name ?? "未知";
    };

    const threads = buildTwoLevelMomentThreads(comments);
    for (const thread of threads) {
      const rootName = resolveCommentName(thread.root);
      const rootTs = formatTimestamp(thread.root.createdAt);
      lines.push(`💬 ${rootTs ? `${rootTs} ` : ""}${rootName}评论："${thread.root.content}"`);
      for (const reply of thread.replies) {
        const replyName = resolveCommentName(reply);
        const replyTarget = resolveReplyTarget(reply);
        const replyTs = formatTimestamp(reply.createdAt);
        lines.push(`  ↳ ${replyTs ? `${replyTs} ` : ""}${replyName}→${replyTarget || rootName}："${reply.content}"`);
      }
    }

    const structuredComments: NativeMomentComment[] = comments.map(comment => ({
      id: comment.id,
      author: resolveCommentName(comment),
      content: comment.content,
      createdAt: comment.createdAt,
      time: formatTimestamp(comment.createdAt),
      replyToCommentId: comment.replyToCommentId,
      replyToAuthorName: resolveReplyTarget(comment),
    }));

    totalSaved += preserveShortMemories(characterId, [{
      id: post.id,
      sourceApp: "moments",
      authorType: postAuthorType,
      postAuthorType,
      timestamp: eventTimestamp,
      content: lines.join("\n"),
      momentsMeta: {
        author: authorName,
        content: post.content,
        location: post.location,
        photoDescription: post.photoDescription,
        comments: structuredComments,
      },
    }]);
  }

  return totalSaved;
}

function formatDiaryBlock(block: DiaryEntryBlock): string {
  if (block.type === "paragraph" || block.type === "quote") return block.text;
  if (block.type === "correction") return block.replacement || block.text;
  if (block.type === "image") return block.caption || block.description;
  if (block.type === "todo") {
    return [
      block.title,
      block.items.map(item => `${item.done ? "完成" : "待办"}:${item.text}`).join(" / "),
    ].filter(Boolean).join(" ");
  }
  return "";
}

/**
 * 在删除角色日记前，将其纯文本摘要留存到独立短期记忆库。
 */
export function preserveDiaryEntryToShortTermMemory(
  entry: DiaryEntry | undefined,
  options?: { preserve?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !entry || !entry.characterId) return 0;

  const body = entry.blocks.map(formatDiaryBlock).filter(Boolean).join(" ") || entry.body;
  const markers = Array.from(new Set([entry.mood, entry.weather, ...entry.tags].map(item => item.trim()).filter(Boolean))).slice(0, 4);
  const markerText = markers.length > 0 ? `（${markers.join(" / ")}）` : "";
  const title = entry.title.trim() || "未命名日记";
  const text = clipText(body || title, 900);
  const content = `${formatEventLabel("日记", entry.createdAt)} ${entry.characterName}写了一篇日记《${title}》${markerText}：${text}`;

  return preserveShortMemories(entry.characterId, [{
    id: entry.id,
    sourceApp: "diary",
    sourceDetail: "diary_entry",
    authorType: "character",
    timestamp: entry.createdAt,
    content,
  }]);
}

/**
 * 在删除剧情会话或剧情消息前，将带摘要的剧情事件留存到参与角色的独立短期记忆库。
 */
export function preserveStoryMessagesToShortTermMemory(
  sessions: StorySession[],
  messages: StoryMessage[],
  options?: { preserve?: boolean; onlyUnsummarized?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || sessions.length === 0 || messages.length === 0) return 0;

  const sessionMap = new Map(sessions.map(session => [session.id, session]));
  const byCharacter = new Map<string, NativeTimelineEntry[]>();

  for (const message of messages) {
    if (message.role !== "assistant" || !message.storySummary) continue;
    const session = sessionMap.get(message.sessionId);
    if (!session) continue;
    const isMain = (session.branchId || "main") === "main";
    const allowedInMemory = isMain
      || (session.independentStory ? Boolean(session.includedInMemoryAt) : (session.inheritRecentMemory === true || Boolean(session.includedInMemoryAt)));
    if (!allowedInMemory) continue;

    const summaryText = compactPlainText(message.storySummary, 500);
    if (!summaryText) continue;

    const entry: NativeTimelineEntry = {
      id: `story_projection_${message.id}`,
      sourceApp: "story",
      sourceDetail: "story",
      timestamp: message.createdAt,
      content: `${formatEventLabel("事件", message.createdAt)} ${summaryText}`,
    };
    const participants = [...new Set((session.participantIds?.length ? session.participantIds : [session.characterId]).filter(Boolean))];
    for (const characterId of participants) {
      const list = byCharacter.get(characterId) ?? [];
      list.push(entry);
      byCharacter.set(characterId, list);
    }
  }

  let total = 0;
  for (const [characterId, entries] of byCharacter) {
    total += preserveShortMemories(
      characterId,
      entries,
      options?.onlyUnsummarized ? { skipBeforeOrAtTimestamp: getCharacterLastSummarizedAt(characterId) } : undefined,
    );
  }
  return total;
}

export function preserveXiaohongshuEventsToShortTermMemory(
  characterId: string,
  events: XiaohongshuProjectionEntry[],
  options?: { preserve?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !characterId || events.length === 0) return 0;
  return preserveShortMemories(characterId, events.map(event => ({
    id: event.id,
    sourceApp: "xiaohongshu",
    sourceDetail: "xiaohongshu",
    authorType: "character",
    timestamp: event.timestamp,
    content: event.content,
  })));
}

export function preserveNoteWallEventsToShortTermMemory(
  characterId: string,
  events: NoteWallProjectionEntry[],
  options?: { preserve?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !characterId || events.length === 0) return 0;
  return preserveShortMemories(characterId, events.map(event => ({
    id: event.id,
    sourceApp: "diary",
    sourceDetail: "notewall",
    authorType: "character",
    timestamp: event.timestamp,
    content: event.content,
  })));
}

export function preserveCoCreateEventsToShortTermMemory(
  characterId: string,
  events: CoCreateProjectionEntry[],
  options?: { preserve?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !characterId || events.length === 0) return 0;
  return preserveShortMemories(characterId, events.map(event => ({
    id: event.id,
    sourceApp: "cocreate",
    sourceDetail: "cocreate_project",
    authorType: "character",
    sessionId: event.sessionId,
    timestamp: event.timestamp,
    content: event.content,
  })));
}

export function preserveInterviewEventsToShortTermMemory(
  characterId: string,
  events: InterviewMagazineProjectionEntry[],
  options?: { preserve?: boolean },
): number {
  if (!shouldPreserveShortTermMemory(options?.preserve) || !characterId || events.length === 0) return 0;
  const userName = resolveUserIdentity(characterId, "interview_magazine")?.name || "用户";
  return preserveShortMemories(characterId, events.map(event => ({
    id: event.id,
    sourceApp: "interview_magazine",
    sourceDetail: event.shared ? "interview_shared_issue" : "interview_issue",
    authorType: "character",
    timestamp: event.timestamp,
    content: renderUserNameMacro(event.content, userName),
  })));
}
