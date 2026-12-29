"use client";

import { useMemo } from "react";
import { Award, Check, Copy, Eye, Heart, Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import type { Character } from "@/lib/character-types";
import { recordXiaohongshuMaskExposedEvent } from "@/lib/xiaohongshu-memory";
import {
  isXhsAccountHiddenMask,
  listNotesByAccountId,
  markXhsAccountMaskExposed,
} from "@/lib/xiaohongshu-v2-storage";
import type { XhsAccountProfile, XhsNoteV2 } from "@/lib/xiaohongshu-v2-types";

type XhsAccountProfileSheetProps = {
  ownerUserId: string;
  account: XhsAccountProfile;
  characters: Character[];
  isFollowing: boolean;
  isOwnAccount: boolean;
  debugRevealMasks: boolean;
  regenerating?: boolean;
  onToggleFollow: (account: XhsAccountProfile) => void;
  onOpenNote: (noteId: string) => void;
  onRegenerateCharacter?: (characterId: string) => void;
  onAccountUpdated?: () => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

function formatCompact(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1).replace(/\.0$/, "")}万`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(value)));
}

export function XhsAccountProfileSheet({
  ownerUserId,
  account,
  characters,
  isFollowing,
  isOwnAccount,
  debugRevealMasks,
  regenerating = false,
  onToggleFollow,
  onOpenNote,
  onRegenerateCharacter,
  onAccountUpdated,
  onClose,
  onNotice,
}: XhsAccountProfileSheetProps) {
  const hiddenMask = isXhsAccountHiddenMask(account);
  const linkedCharacter = useMemo(
    () => (account.linkedCharacterId ? characters.find(c => c.id === account.linkedCharacterId) ?? null : null),
    [account.linkedCharacterId, characters],
  );
  const accountNotes = useMemo<XhsNoteV2[]>(
    () => listNotesByAccountId(ownerUserId, account.id),
    [ownerUserId, account.id],
  );

  // 严禁对未掉马的隐藏马甲展示「重新生成」或真实角色归属，彻底杜绝穿帮剧透
  const canShowRegenerate = Boolean(
    linkedCharacter && !hiddenMask && onRegenerateCharacter,
  );

  async function handleCopyXhsId() {
    try {
      await navigator.clipboard.writeText(account.xhsId);
      onNotice?.(`已复制小红书号：${account.xhsId}`);
    } catch {
      onNotice?.(`小红书号：${account.xhsId}`);
    }
  }

  function handleDebugExposeMask() {
    if (!linkedCharacter) return;
    const updated = markXhsAccountMaskExposed(ownerUserId, account.id, "用户在小红书识破了马甲身份");
    if (updated) {
      recordXiaohongshuMaskExposedEvent({
        characterId: linkedCharacter.id,
        characterName: linkedCharacter.name,
        maskNickname: account.nickname,
        clue: "调试模式手动触发掉马",
        ownerUserId,
      });
      onAccountUpdated?.();
      onNotice?.(`已翻转掉马状态：${account.nickname} → ${linkedCharacter.name}`);
    }
  }

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet xhs-v2-profile-sheet"
        onClick={event => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`${account.nickname}的小红书主页`}
      >
        <header className="xhs-profile-edit-header">
          <strong>TA 的主页</strong>
          <div className="xhs-v2-sheet-head-actions">
            {canShowRegenerate && linkedCharacter ? (
              <button
                type="button"
                className="xhs-v2-mini-icon-btn"
                onClick={() => onRegenerateCharacter?.(linkedCharacter.id)}
                disabled={regenerating}
                title="重新按当前预设与世界观生成档案"
                aria-label="重新生成档案"
              >
                {regenerating ? <Loader2 size={15} className="cp-spin" /> : <RefreshCw size={15} />}
              </button>
            ) : null}
            <button type="button" className="xhs-sheet-close-btn" onClick={onClose} aria-label="关闭">×</button>
          </div>
        </header>

        <div className="xhs-profile-edit-body xhs-v2-profile-body">
          {debugRevealMasks && hiddenMask && linkedCharacter ? (
            <div className="xhs-v2-debug-banner">
              <div className="xhs-v2-debug-banner-copy">
                <ShieldAlert size={14} />
                <span>
                  [调试透视] 隐藏马甲 · 实际角色：<b>{linkedCharacter.name}</b>
                  {account.identityMask?.maskReason ? `（${account.identityMask.maskReason}）` : ""}
                </span>
              </div>
              <button type="button" onClick={handleDebugExposeMask}>
                <Eye size={12} />
                触发掉马
              </button>
            </div>
          ) : null}

          <div className="xhs-v2-profile-hero">
            <div className="xhs-v2-profile-top">
              <img src={account.avatar} alt="" className="xhs-v2-profile-avatar" />
              <div className="xhs-v2-profile-identity">
                <div className="xhs-v2-profile-name-row">
                  <h3>{account.nickname}</h3>
                  <span className="xhs-v2-wealth-badge">Lv.{account.wealthLevel}</span>
                </div>
                {account.verifiedTitle && !hiddenMask ? (
                  <div className="xhs-v2-verified-line">
                    <Award size={12} />
                    <span>{account.verifiedTitle}</span>
                  </div>
                ) : null}
                <button type="button" className="xhs-v2-xhs-id-btn" onClick={() => void handleCopyXhsId()}>
                  <span>小红书号：{account.xhsId}</span>
                  <Copy size={11} />
                </button>
                <div className="xhs-v2-profile-sub">
                  <span>{account.gender || "♀"}</span>
                  <span>IP 属地：{account.ipLocation || "未知"}</span>
                </div>
              </div>
            </div>

            <p className="xhs-v2-profile-bio">{account.bio || "还没有填写简介"}</p>

            {account.tags.length > 0 ? (
              <div className="xhs-v2-profile-tags">
                {account.tags.map(tag => (
                  <span key={tag}>#{tag}</span>
                ))}
              </div>
            ) : null}

            <div className="xhs-v2-profile-stats-row">
              <div className="xhs-v2-profile-stats">
                <div><strong>{formatCompact(account.followingCount)}</strong><span>关注</span></div>
                <div><strong>{formatCompact(account.followerCount)}</strong><span>粉丝</span></div>
                <div><strong>{formatCompact(account.likedAndSavedCount)}</strong><span>获赞与收藏</span></div>
              </div>
              {!isOwnAccount ? (
                <button
                  type="button"
                  className={`xhs-v2-follow-btn ${isFollowing ? "is-following" : ""}`}
                  onClick={() => onToggleFollow(account)}
                >
                  {isFollowing ? <><Check size={14} />已关注</> : "关注"}
                </button>
              ) : null}
            </div>
          </div>

          <div className="xhs-v2-profile-notes-section">
            <div className="xhs-v2-section-bar">
              <strong>笔记</strong>
              <span>{accountNotes.length} 篇</span>
            </div>
            {accountNotes.length === 0 ? (
              <div className="xhs-v2-empty-hint">TA 还没有公开发布过笔记</div>
            ) : (
              <div className="xhs-v2-profile-notes-grid">
                {accountNotes.map((note) => (
                  <button
                    key={note.id}
                    type="button"
                    className="xhs-v2-mini-note-card"
                    onClick={() => {
                      onClose();
                      onOpenNote(note.id);
                    }}
                  >
                    <div className={`xhs-v2-mini-note-cover cp-xhs-cover--${note.tone}`}>
                      <span>{note.coverIcon || (note.type === "video" ? "▶" : "✦")}</span>
                      {note.type === "video" ? <em>视频</em> : null}
                    </div>
                    <div className="xhs-v2-mini-note-meta">
                      <strong>{note.title}</strong>
                      <div>
                        <span>{note.body.slice(0, 26)}</span>
                        <em><Heart size={11} />{formatCompact(note.likeCount)}</em>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
