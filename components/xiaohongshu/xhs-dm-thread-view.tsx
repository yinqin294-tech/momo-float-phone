"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, Loader2, Lock, RotateCcw, Send, ShieldBan, Smile, Sparkles, Trash2 } from "lucide-react";
import type { Character } from "@/lib/character-types";
import {
  registerOpenXhsDmV2Thread,
  startXhsDmV2ReplyTask,
  useXhsBgTask,
  xhsBgDmV2Key,
} from "@/lib/xiaohongshu-bg-tasks";
import {
  appendDmMessageV2,
  canRecallMessageWithinWindow,
  deleteDmMessageV2,
  deleteDmThreadV2,
  evaluateDmSendPermission,
  isOtherUserXhsAccount,
  markDmThreadReadV2,
  recallDmMessageV2,
  resolveXhsAccountAvatar,
  setDmThreadAllowAiAutoReplyV2,
} from "@/lib/xiaohongshu-v2-storage";
import {
  deleteDmMessageForPerspective,
  deleteDmThreadForPerspective,
  evaluateDmSendPermissionForPerspective,
  markDmThreadReadForPerspective,
  sendDmMessageForPerspective,
  type XhsProxyActionEvent,
} from "@/lib/xiaohongshu-perspective";
import type { XhsAccountProfile, XhsActorPerspective, XhsDmThreadV2 } from "@/lib/xiaohongshu-v2-types";
import { XhsStickerMessageBody, XhsStickerPicker } from "./xhs-sticker-picker";

type XhsDmThreadViewProps = {
  ownerUserId: string;
  perspective?: XhsActorPerspective;
  thread: XhsDmThreadV2;
  peerAccount: XhsAccountProfile;
  userAccount: XhsAccountProfile;
  characters?: Character[];
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  stickerUrlMap: Record<string, string>;
  collapseBilingualTranslation: boolean;
  onOpenPeerProfile: (account: XhsAccountProfile) => void;
  onStickerCatalogUpdated: () => void;
  onDataChanged: () => void;
  onProxyAction?: (action: XhsProxyActionEvent) => void;
  onBack: () => void;
  onNotice?: (message: string) => void;
};

function formatMsgTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function XhsDmThreadView({
  ownerUserId,
  perspective,
  thread,
  peerAccount,
  userAccount,
  characters = [],
  imageMap,
  chatUserAvatarUrl,
  stickerUrlMap,
  collapseBilingualTranslation,
  onOpenPeerProfile,
  onStickerCatalogUpdated,
  onDataChanged,
  onProxyAction,
  onBack,
  onNotice,
}: XhsDmThreadViewProps) {
  const isCharacterPerspective = perspective?.kind === "character";
  const peerAvatar = useMemo(
    () => resolveXhsAccountAvatar(peerAccount, characters, { imageMap, chatUserAvatarUrl }),
    [peerAccount, characters, imageMap, chatUserAvatarUrl],
  );
  const myAvatar = useMemo(
    () => resolveXhsAccountAvatar(userAccount, characters, { imageMap, chatUserAvatarUrl }),
    [userAccount, characters, imageMap, chatUserAvatarUrl],
  );
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedMsgIdForAction, setSelectedMsgIdForAction] = useState<string | null>(null);
  const [confirmDeleteThreadOpen, setConfirmDeleteThreadOpen] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const dmTask = useXhsBgTask(xhsBgDmV2Key(ownerUserId, thread.id));
  const generating = dmTask?.status === "running";

  useEffect(() => {
    mountedRef.current = true;
    const unregister = registerOpenXhsDmV2Thread(ownerUserId, thread.id);
    if (perspective) markDmThreadReadForPerspective(perspective, thread.id);
    else markDmThreadReadV2(ownerUserId, thread.id);
    onDataChanged();
    return () => {
      mountedRef.current = false;
      unregister();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerUserId, thread.id, perspective?.kind, perspective?.kind === "character" ? perspective.characterId : ""]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [thread.messages.length]);

  const isCrossUserPeer = !isCharacterPerspective && isOtherUserXhsAccount(peerAccount, ownerUserId);
  const allowAiAutoReply = thread.allowAiAutoReply === true;

  const permission = useMemo(
    () =>
      perspective
        ? evaluateDmSendPermissionForPerspective(perspective, thread, peerAccount)
        : evaluateDmSendPermission(ownerUserId, thread, peerAccount),
    [perspective, ownerUserId, thread, peerAccount],
  );

  function handleToggleAllowAiReply() {
    const next = !allowAiAutoReply;
    setDmThreadAllowAiAutoReplyV2(ownerUserId, thread.id, next);
    onDataChanged();
    onNotice?.(next ? `已开启「${peerAccount.nickname}」AI 代回` : "已关闭 AI 代回（可随时切换身份亲自回复或手动触发）");
  }

  function handleSend(override?: { text?: string; stickerName?: string; stickerUrl?: string }) {
    if (!permission.canSend) {
      if (permission.hintText) onNotice?.(permission.hintText);
      return;
    }
    const text = (override?.text !== undefined ? override.text : draft).trim();
    const stickerName = override?.stickerName;
    const stickerUrl = override?.stickerUrl;
    if (!text && !stickerName) return;

    if (perspective) {
      const res = sendDmMessageForPerspective(perspective, thread.id, {
        text,
        stickerName,
        stickerUrl,
      });
      if (!res.ok) {
        onNotice?.(res.error || "发送私信失败");
        return;
      }
      onProxyAction?.({
        kind: "send_dm",
        threadId: thread.id,
        peerAccountId: peerAccount.id,
        peerName: peerAccount.nickname,
        text: text || (stickerName ? `[表情:${stickerName}]` : ""),
      });
    } else {
      appendDmMessageV2(ownerUserId, thread.id, {
        senderAccountId: userAccount.id,
        isFromUser: true,
        text,
        stickerName,
        stickerUrl,
      });
    }
    if (override?.text === undefined) setDraft("");
    setPickerOpen(false);
    setSelectedMsgIdForAction(null);
    onDataChanged();
    // 跨用户私信：仅当用户显式开启了「允许 AI 代回」开关时才自动触发后台 AI 代回；默认关闭不抢答
    if (isCrossUserPeer && allowAiAutoReply && !generating) {
      void handleTriggerReply();
    }
  }

  async function handleTriggerReply() {
    if (generating) return;
    if (permission.reason === "blocked") {
      onNotice?.("你已拉黑对方，无法接收回复");
      return;
    }
    setPickerOpen(false);
    try {
      const res = await startXhsDmV2ReplyTask({
        ownerUserId,
        activeUserAccountId: userAccount.id,
        threadId: thread.id,
        peerNickname: peerAccount.nickname,
      });
      if (!mountedRef.current) return;
      onDataChanged();
      if (res.maskExposed) {
        onNotice?.("对方的小红书马甲已被你识破掉马！");
      } else if (res.followedBack) {
        onNotice?.(`${peerAccount.nickname} 回关了你，已解锁畅聊`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      onNotice?.(err instanceof Error ? err.message : "生成私信回复失败");
    }
  }

  function handleRecallUserMessage(messageId: string) {
    const res = recallDmMessageV2(ownerUserId, thread.id, messageId, "user");
    setSelectedMsgIdForAction(null);
    if (!res.ok) {
      onNotice?.(res.error || "无法撤回该消息");
      return;
    }
    onDataChanged();
    onNotice?.("已撤回一条消息");
  }

  function handleDeleteMessage(messageId: string) {
    const res = perspective
      ? deleteDmMessageForPerspective(perspective, thread.id, messageId)
      : deleteDmMessageV2(ownerUserId, thread.id, messageId);
    setSelectedMsgIdForAction(null);
    if (!res.ok) {
      onNotice?.(res.error || "无法删除该消息");
      return;
    }
    onProxyAction?.({
      kind: "delete_dm_message",
      threadId: thread.id,
      peerName: peerAccount.nickname,
      messageId,
    });
    onDataChanged();
    onNotice?.(isCrossUserPeer ? "已删除该条消息（仅对你自己隐藏）" : "已删除一条消息");
  }

  function handleConfirmDeleteThread() {
    const res = perspective
      ? deleteDmThreadForPerspective(perspective, thread.id)
      : deleteDmThreadV2(ownerUserId, thread.id);
    setConfirmDeleteThreadOpen(false);
    if (!res.ok) {
      onNotice?.(res.error || "删除会话失败");
      return;
    }
    onProxyAction?.({
      kind: "delete_dm_thread",
      threadId: thread.id,
      peerName: peerAccount.nickname,
    });
    onDataChanged();
    onNotice?.(isCrossUserPeer ? "已删除该私信会话（不影响对方历史记录）" : "已删除私信会话");
    onBack();
  }

  return (
    <div className="cp-xhs-thread-screen xhs-dm-thread-screen xhs-v3-dm-screen">
      <header className="cp-xhs-thread-appbar">
        <button type="button" className="cp-xhs-thread-nav-button" onClick={onBack} aria-label="返回私信列表">
          <ChevronLeft size={25} strokeWidth={2.2} />
        </button>
        <button
          type="button"
          className="cp-xhs-thread-title-block xhs-v3-header-peer-btn"
          onClick={() => onOpenPeerProfile(peerAccount)}
        >
          <img src={peerAvatar} alt="" className="xhs-v3-header-peer-avatar" />
          <div className="xhs-v3-header-peer-copy">
            <strong>{peerAccount.nickname}</strong>
            <span>小红书号：{peerAccount.xhsId}</span>
          </div>
        </button>
        <div className="xhs-v3-dm-head-ops">
          <button
            type="button"
            className="cp-xhs-thread-nav-button"
            onClick={() => void handleTriggerReply()}
            disabled={generating || permission.reason === "blocked"}
            aria-label="等待对方回复"
            title="让对方回复私信"
          >
            {generating ? <Loader2 size={19} className="cp-spin" /> : <Sparkles size={19} />}
          </button>
          <button
            type="button"
            className="cp-xhs-thread-nav-button xhs-v3-dm-del-head-btn"
            onClick={() => setConfirmDeleteThreadOpen(true)}
            aria-label="删除会话"
            title="删除该私信会话"
          >
            <Trash2 size={17} />
          </button>
        </div>
      </header>

      {isCrossUserPeer ? (
        <div className="xhs-v3-cross-user-bar">
          <span>跨用户私信 · 切到对方身份可亲自回复</span>
          <div className="xhs-v3-cross-user-ops">
            <button
              type="button"
              className={`xhs-v3-cross-user-toggle ${allowAiAutoReply ? "is-on" : ""}`}
              onClick={handleToggleAllowAiReply}
            >
              {allowAiAutoReply ? "允许 AI 代回：开" : "允许 AI 代回：关"}
            </button>
            <button
              type="button"
              className="xhs-v3-cross-user-ai-btn"
              onClick={() => void handleTriggerReply()}
              disabled={generating || permission.reason === "blocked"}
            >
              {generating ? <Loader2 size={12} className="cp-spin" /> : <Sparkles size={12} />}
              让 TA（AI）回复
            </button>
          </div>
        </div>
      ) : null}

      <div ref={listRef} className="cp-xhs-thread-messages xhs-v3-dm-messages">
        <div className="cp-xhs-chat-stack">
          {thread.messages.length === 0 ? (
            <div className="xhs-v3-dm-empty-tip">
              你们还没有聊过天，发一条私信打个招呼吧～
            </div>
          ) : null}

          {thread.messages.map((msg) => {
            const isOutgoing = msg.senderAccountId === userAccount.id;
            if (msg.recalled) {
              return (
                <div key={msg.id} className="xhs-v3-recall-pill">
                  {msg.recalledBy === "user" ? "你撤回了一条消息" : `${peerAccount.nickname} 撤回了一条消息`}
                </div>
              );
            }
            const canRecall = isOutgoing && canRecallMessageWithinWindow(msg.createdAt);
            const showActionMenu = selectedMsgIdForAction === msg.id;
            return (
              <div key={msg.id} className="cp-xhs-chat-message-block">
                <div className={`cp-xhs-chat-row ${isOutgoing ? "is-outgoing" : "is-incoming"}`}>
                  {!isOutgoing ? (
                    <button
                      type="button"
                      className="xhs-v3-chat-avatar-btn"
                      onClick={() => onOpenPeerProfile(peerAccount)}
                    >
                      <img src={peerAvatar} alt="" className="cp-xhs-chat-avatar" />
                    </button>
                  ) : null}
                  <div className="xhs-v3-bubble-wrap">
                    <div
                      className="cp-xhs-chat-content xhs-v3-chat-bubble"
                      onClick={() => {
                        setSelectedMsgIdForAction(prev => (prev === msg.id ? null : msg.id));
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setSelectedMsgIdForAction(msg.id);
                      }}
                    >
                      <XhsStickerMessageBody
                        text={msg.text}
                        stickerName={msg.stickerName}
                        stickerUrl={msg.stickerUrl}
                        stickerUrlMap={stickerUrlMap}
                        collapseBilingualTranslation={collapseBilingualTranslation}
                      />
                    </div>
                    <div className={`xhs-v3-msg-meta ${isOutgoing ? "is-out" : ""}`}>
                      <span>{formatMsgTime(msg.createdAt)}</span>
                      {showActionMenu ? (
                        <span className="xhs-v3-msg-action-bar">
                          {canRecall ? (
                            <button
                              type="button"
                              className="xhs-v3-recall-btn"
                              onClick={() => handleRecallUserMessage(msg.id)}
                            >
                              <RotateCcw size={11} />
                              撤回
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="xhs-v3-recall-btn is-danger"
                            onClick={() => handleDeleteMessage(msg.id)}
                          >
                            <Trash2 size={11} />
                            删除
                          </button>
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {isOutgoing ? (
                    <img src={myAvatar} alt="" className="cp-xhs-chat-avatar cp-xhs-chat-avatar--me" />
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="cp-xhs-thread-composer">
        {!permission.canSend ? (
          <div className="xhs-v3-dm-lock-bar">
            {permission.reason === "blocked" ? <ShieldBan size={15} /> : <Lock size={15} />}
            <span>{permission.hintText}</span>
            {permission.reason === "limit_one_before_reply" ? (
              <button
                type="button"
                className="xhs-v3-dm-wait-btn"
                onClick={() => void handleTriggerReply()}
                disabled={generating}
              >
                {generating ? <Loader2 size={13} className="cp-spin" /> : <Sparkles size={13} />}
                {generating ? "对方输入中..." : "等对方回复"}
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {pickerOpen ? (
              <XhsStickerPicker
                onPickEmoji={emoji => setDraft(prev => `${prev}${emoji}`)}
                onPickSticker={st => handleSend({ text: "", stickerName: st.name, stickerUrl: st.url })}
                onStickerCatalogUpdated={onStickerCatalogUpdated}
                onNotice={onNotice}
              />
            ) : null}
            <div className="cp-xhs-thread-inputbar">
              <button
                type="button"
                aria-label="表情与表情包"
                className={pickerOpen ? "is-active" : ""}
                onClick={() => setPickerOpen(prev => !prev)}
              >
                <Smile size={23} strokeWidth={1.8} />
              </button>
              <input
                className="cp-xhs-thread-input-field"
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSend();
                  }
                }}
                placeholder="发私信..."
              />
              <button
                type="button"
                className="xhs-dm-generate-btn"
                aria-label="生成对方回复"
                disabled={generating}
                onClick={() => void handleTriggerReply()}
              >
                {generating ? <Loader2 className="cp-spin" size={20} /> : <Sparkles size={20} strokeWidth={1.8} />}
              </button>
              <button
                type="button"
                aria-label="发送"
                disabled={generating || !draft.trim()}
                onClick={() => handleSend()}
              >
                <Send size={20} strokeWidth={1.8} />
              </button>
            </div>
          </>
        )}
      </div>

      {confirmDeleteThreadOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setConfirmDeleteThreadOpen(false)}>
          <section
            className="xhs-confirm-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="确认删除私信会话"
          >
            <header>
              <strong>删除与「{peerAccount.nickname}」的私信？</strong>
              <button
                type="button"
                className="xhs-sheet-close-btn"
                onClick={() => setConfirmDeleteThreadOpen(false)}
                aria-label="关闭"
              >
                ×
              </button>
            </header>
            <p>
              {isCrossUserPeer
                ? "仅会清空并从你的私信列表移除该会话，不会影响对方侧的聊天记录。"
                : "将清空当前聊天记录并从私信列表移除该会话。"}
            </p>
            <div className="xhs-confirm-actions">
              <button type="button" onClick={() => setConfirmDeleteThreadOpen(false)}>取消</button>
              <button type="button" className="xhs-confirm-delete-btn" onClick={handleConfirmDeleteThread}>
                确认删除
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
