"use client";

import { useMemo, useState } from "react";
import { Check, Eye, Lock, MessageSquare, Shield, Trash2, Users } from "lucide-react";
import type { Character } from "@/lib/character-types";
import {
  isCharacterInXhsWorld,
  isOwnXhsAccountForUser,
  isXhsAccountHiddenMask,
  loadXhsAccountsBucket,
  resolveXhsAccountAvatar,
  resolveXhsWorldviewIdForOwner,
} from "@/lib/xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsNoteCommentPermission,
  XhsNoteVisibility,
  XhsNoteVisibilityMode,
} from "@/lib/xiaohongshu-v2-types";

type XhsNotePermissionSheetProps = {
  ownerUserId: string;
  characters: Character[];
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  initialVisibility?: XhsNoteVisibility;
  initialCommentPermission?: XhsNoteCommentPermission;
  /** 帖子详情管理模式下提供删除按钮；发布页发前设置模式不传 */
  showDeleteAction?: boolean;
  title?: string;
  onSave: (result: {
    visibility: XhsNoteVisibility;
    commentPermission: XhsNoteCommentPermission;
  }) => void;
  onRequestDelete?: () => void;
  onClose: () => void;
};

const VISIBILITY_OPTIONS: Array<{
  mode: XhsNoteVisibilityMode;
  label: string;
  desc: string;
}> = [
  { mode: "public", label: "公开", desc: "所有人与站内路人均可浏览" },
  { mode: "followers", label: "仅粉丝可见", desc: "仅关注了你的账号可见" },
  { mode: "following", label: "仅我关注可见", desc: "仅你已关注的账号可见" },
  { mode: "mutual", label: "仅互关可见", desc: "仅双向互相关注的好友可见" },
  { mode: "allow_list", label: "仅指定人可见", desc: "仅下列勾选的账号可看到这篇笔记" },
  { mode: "deny_list", label: "屏蔽指定人", desc: "除勾选账号外其他人正常可见" },
  { mode: "private", label: "仅自己可见（私密）", desc: "完全私密隐藏，他人与 AI 均不可见" },
];

const COMMENT_PERMISSION_OPTIONS: Array<{
  value: XhsNoteCommentPermission;
  label: string;
  desc: string;
}> = [
  { value: "everyone", label: "所有人可评论", desc: "所有能看到这篇笔记的人都可留言" },
  { value: "followers", label: "仅粉丝可评论", desc: "仅关注了你的账号可评论" },
  { value: "following", label: "仅我关注可评论", desc: "仅你关注的账号可评论" },
  { value: "mutual", label: "仅互关可评论", desc: "仅双向互关好友可评论" },
  { value: "closed", label: "关闭评论区", desc: "所有人（含路人与角色）均不可新增评论" },
];

export function XhsNotePermissionSheet({
  ownerUserId,
  characters,
  imageMap,
  chatUserAvatarUrl,
  initialVisibility,
  initialCommentPermission,
  showDeleteAction = false,
  title = "帖子权限管理",
  onSave,
  onRequestDelete,
  onClose,
}: XhsNotePermissionSheetProps) {
  const [visMode, setVisMode] = useState<XhsNoteVisibilityMode>(initialVisibility?.mode ?? "public");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(initialVisibility?.accountIds ?? []),
  );
  const [commentPerm, setCommentPerm] = useState<XhsNoteCommentPermission>(
    initialCommentPermission ?? "everyone",
  );
  const [searchKeyword, setSearchKeyword] = useState("");

  const candidateAccounts = useMemo(() => {
    const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
    const accountsBucket = loadXhsAccountsBucket(ownerUserId);
    const result: Array<{
      id: string;
      nickname: string;
      subLabel: string;
      avatar: string;
      account?: XhsAccountProfile;
    }> = [];
    const coveredCharIds = new Set<string>();

    // 1) 全服可见账号（排除自己本人账号、未参与当前世界角色、未掉马隐藏马甲绝不显示角色真名）
    for (const acc of Object.values(accountsBucket.accounts)) {
      if (isOwnXhsAccountForUser(acc, ownerUserId)) continue;
      if (acc.linkedCharacterId && !isCharacterInXhsWorld(worldviewId, acc.linkedCharacterId)) continue;
      const hiddenMask = isXhsAccountHiddenMask(acc, ownerUserId);
      if (acc.linkedCharacterId && !hiddenMask) {
        coveredCharIds.add(acc.linkedCharacterId);
      }
      const kindTag =
        acc.kind === "user_main" || acc.kind === "user_alt"
          ? "同服用户"
          : acc.linkedCharacterId && !hiddenMask
            ? "角色"
            : "站内账号";
      result.push({
        id: acc.id,
        nickname: acc.nickname,
        subLabel: `${kindTag} · @${acc.xhsId}`,
        avatar: resolveXhsAccountAvatar(acc, characters, { imageMap, chatUserAvatarUrl }),
        account: acc,
      });
    }

    // 2) 尚未在小红书建号但参与当前世界的角色（便于发帖前提前勾选）
    for (const ch of characters) {
      if (!isCharacterInXhsWorld(worldviewId, ch.id)) continue;
      if (coveredCharIds.has(ch.id)) continue;
      result.push({
        id: `char_${ch.id}_main`,
        nickname: ch.name,
        subLabel: "角色（未建公开号也生效）",
        avatar: ch.avatar || "",
      });
    }

    const kw = searchKeyword.trim().toLowerCase();
    if (!kw) return result;
    return result.filter(
      item =>
        item.nickname.toLowerCase().includes(kw)
        || item.subLabel.toLowerCase().includes(kw),
    );
  }, [ownerUserId, characters, imageMap, chatUserAvatarUrl, searchKeyword]);

  const needsAccountPicker = visMode === "allow_list" || visMode === "deny_list";

  function toggleAccount(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleSave() {
    onSave({
      visibility: {
        mode: visMode,
        ...(needsAccountPicker ? { accountIds: Array.from(selectedIds) } : {}),
      },
      commentPermission: commentPerm,
    });
  }

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet xhs-perm-sheet"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="xhs-profile-edit-header">
          <div className="xhs-v2-sheet-title-wrap">
            <Shield size={16} />
            <strong>{title}</strong>
          </div>
          <button type="button" className="xhs-sheet-close-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>

        <div className="xhs-profile-edit-body xhs-perm-body">
          <div className="xhs-perm-section">
            <div className="xhs-perm-section-head">
              <Eye size={14} />
              <span>谁可以看</span>
            </div>
            <div className="xhs-perm-option-list">
              {VISIBILITY_OPTIONS.map((opt) => {
                const active = visMode === opt.mode;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    className={`xhs-perm-option-row ${active ? "is-active" : ""}`}
                    onClick={() => setVisMode(opt.mode)}
                  >
                    <div className="xhs-perm-option-copy">
                      <strong>{opt.label}</strong>
                      <span>{opt.desc}</span>
                    </div>
                    <span className={`xhs-perm-radio ${active ? "is-active" : ""}`}>
                      {active ? <Check size={12} strokeWidth={3} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {needsAccountPicker ? (
            <div className="xhs-perm-section">
              <div className="xhs-perm-section-head">
                <Users size={14} />
                <span>
                  {visMode === "allow_list" ? "选择允许查看的账号" : "选择要屏蔽的账号"}（已选 {selectedIds.size}）
                </span>
              </div>
              <input
                className="xhs-profile-edit-pill xhs-perm-search"
                value={searchKeyword}
                onChange={e => setSearchKeyword(e.target.value)}
                placeholder="筛选昵称或小红书号..."
              />
              <div className="xhs-perm-account-list">
                {candidateAccounts.length === 0 ? (
                  <div className="xhs-v2-empty-hint">暂无可选账号</div>
                ) : (
                  candidateAccounts.map((item) => {
                    const checked = selectedIds.has(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`xhs-perm-account-row ${checked ? "is-selected" : ""}`}
                        onClick={() => toggleAccount(item.id)}
                      >
                        <div className="xhs-perm-account-avatar">
                          {item.avatar ? <img src={item.avatar} alt="" /> : <span>{item.nickname.slice(0, 1)}</span>}
                        </div>
                        <div className="xhs-perm-account-copy">
                          <strong>{item.nickname}</strong>
                          <span>{item.subLabel}</span>
                        </div>
                        <span className={`xhs-perm-check ${checked ? "is-active" : ""}`}>
                          {checked ? <Check size={12} strokeWidth={3} /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          ) : null}

          <div className="xhs-perm-section">
            <div className="xhs-perm-section-head">
              <MessageSquare size={14} />
              <span>谁可以评论</span>
            </div>
            <div className="xhs-perm-option-list">
              {COMMENT_PERMISSION_OPTIONS.map((opt) => {
                const active = commentPerm === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`xhs-perm-option-row ${active ? "is-active" : ""}`}
                    onClick={() => setCommentPerm(opt.value)}
                  >
                    <div className="xhs-perm-option-copy">
                      <strong>{opt.label}</strong>
                      <span>{opt.desc}</span>
                    </div>
                    <span className={`xhs-perm-radio ${active ? "is-active" : ""}`}>
                      {active ? <Check size={12} strokeWidth={3} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {showDeleteAction && onRequestDelete ? (
            <div className="xhs-perm-danger-zone">
              <button
                type="button"
                className="xhs-v2-ghost-btn xhs-perm-delete-btn"
                onClick={onRequestDelete}
              >
                <Trash2 size={14} />
                删除这篇笔记
              </button>
              <span className="xhs-perm-danger-tip">
                <Lock size={11} />
                删除后将同步清理该笔记的评论与角色短期记忆投影
              </span>
            </div>
          ) : null}
        </div>

        <footer className="xhs-profile-edit-footer">
          <button type="button" className="xhs-v2-ghost-btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="xhs-v2-primary-btn" onClick={handleSave}>
            保存权限
          </button>
        </footer>
      </section>
    </div>
  );
}
