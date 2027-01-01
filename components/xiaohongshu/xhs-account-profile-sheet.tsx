"use client";

import { useMemo, useState } from "react";
import {
  Award,
  Check,
  ChevronLeft,
  Copy,
  Eye,
  Heart,
  Loader2,
  Mail,
  MoreHorizontal,
  RefreshCw,
  ShieldAlert,
  ShieldBan,
  Users,
} from "lucide-react";
import type { Character } from "@/lib/character-types";
import { recordXiaohongshuMaskExposedEvent } from "@/lib/xiaohongshu-memory";
import {
  blockXhsAccount,
  canAccountHaveFanGroup,
  createFanGroupV2,
  findActiveOwnedFanGroupV2,
  getCharacterLiveOverrideInWorld,
  inferCharacterLiveWillingnessFallback,
  isXhsAccountBlocked,
  isXhsAccountHiddenMask,
  listNotesByAccountId,
  markXhsAccountMaskExposed,
  resolveXhsAccountAvatar,
  resolveXhsWorldviewIdForOwner,
  setCharacterLiveOverrideInWorld,
  unblockXhsAccount,
} from "@/lib/xiaohongshu-v2-storage";
import {
  isAccountBlockedForPerspective,
  toggleBlockAccountForPerspective,
  type XhsProxyActionEvent,
} from "@/lib/xiaohongshu-perspective";
import type { XhsAccountProfile, XhsActorPerspective, XhsCharacterLiveOverride, XhsNoteV2 } from "@/lib/xiaohongshu-v2-types";
import { XhsGenderPill } from "./xhs-gender-badge";

type XhsAccountProfileSheetProps = {
  ownerUserId: string;
  perspective?: XhsActorPerspective;
  account: XhsAccountProfile;
  characters: Character[];
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  isFollowing: boolean;
  isOwnAccount: boolean;
  debugRevealMasks: boolean;
  regenerating?: boolean;
  onToggleFollow: (account: XhsAccountProfile) => void;
  onStartDm?: (account: XhsAccountProfile) => void;
  onOpenFanGroup?: (groupId: string) => void;
  onOpenNote: (noteId: string) => void;
  onRegenerateCharacter?: (characterId: string) => void;
  onAccountUpdated?: () => void;
  onProxyAction?: (action: XhsProxyActionEvent) => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

type ProfileSubTab = "notes" | "saved" | "liked";

function formatCompact(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1).replace(/\.0$/, "")}万`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(value)));
}

export function XhsAccountProfileSheet({
  ownerUserId,
  perspective,
  account,
  characters,
  imageMap,
  chatUserAvatarUrl,
  isFollowing,
  isOwnAccount,
  debugRevealMasks,
  regenerating = false,
  onToggleFollow,
  onStartDm,
  onOpenFanGroup,
  onOpenNote,
  onRegenerateCharacter,
  onAccountUpdated,
  onProxyAction,
  onClose,
  onNotice,
}: XhsAccountProfileSheetProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ProfileSubTab>("notes");
  const isCharacterPerspective = perspective?.kind === "character";
  const hiddenMask = isXhsAccountHiddenMask(account, ownerUserId);
  const isBlocked = perspective
    ? isAccountBlockedForPerspective(perspective, account.id)
    : isXhsAccountBlocked(ownerUserId, account.id);
  const ownedFanGroup = useMemo(
    () => findActiveOwnedFanGroupV2(ownerUserId, account.id),
    [ownerUserId, account.id],
  );
  const linkedCharacter = useMemo(
    () => (account.linkedCharacterId ? characters.find(c => c.id === account.linkedCharacterId) ?? null : null),
    [account.linkedCharacterId, characters],
  );
  const accountNotes = useMemo<XhsNoteV2[]>(
    () => listNotesByAccountId(ownerUserId, account.id),
    [ownerUserId, account.id],
  );

  const resolvedAvatar = useMemo(
    () => resolveXhsAccountAvatar(account, characters, { imageMap, chatUserAvatarUrl }),
    [account, characters, imageMap, chatUserAvatarUrl],
  );

  const coverUrl = account.coverImageAssetId ? imageMap?.[account.coverImageAssetId] : undefined;

  // 严禁对未掉马的隐藏马甲展示「重新生成」或真实角色归属，彻底杜绝穿帮剧透；角色视角下同时隐藏调试掉马按钮
  const canShowRegenerate = Boolean(!isCharacterPerspective && linkedCharacter && !hiddenMask && onRegenerateCharacter);
  const canShowDebugExpose = Boolean(!isCharacterPerspective && debugRevealMasks && hiddenMask && linkedCharacter);
  const canConfigureLiveWillingness = Boolean(!isCharacterPerspective && linkedCharacter && !hiddenMask);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const [liveOverride, setLiveOverride] = useState<XhsCharacterLiveOverride>(() =>
    linkedCharacter ? getCharacterLiveOverrideInWorld(worldviewId, linkedCharacter.id) : "auto",
  );
  const effectiveInferredWillingness = useMemo(() => {
    if (!linkedCharacter) return "rare" as const;
    return (
      account.liveWillingness
      ?? inferCharacterLiveWillingnessFallback({
        personality: linkedCharacter.personality,
        persona: linkedCharacter.persona,
        bio: account.bio,
        tags: account.tags,
        verifiedTitle: account.verifiedTitle,
      })
    );
  }, [linkedCharacter, account.liveWillingness, account.bio, account.tags, account.verifiedTitle]);

  function handleCycleLiveOverride() {
    if (!linkedCharacter) return;
    const order: XhsCharacterLiveOverride[] = ["auto", "allow", "never"];
    const next = order[(order.indexOf(liveOverride) + 1) % order.length];
    setCharacterLiveOverrideInWorld(worldviewId, linkedCharacter.id, next);
    setLiveOverride(next);
    onAccountUpdated?.();
    const label =
      next === "auto"
        ? `跟随人设（${effectiveInferredWillingness === "never" ? "不开播" : effectiveInferredWillingness === "willing" ? "愿意开播" : "偶尔开播"}）`
        : next === "allow"
          ? "允许开播"
          : "永不开播";
    onNotice?.(`已将「${linkedCharacter.name}」的直播设置调整为：${label}`);
  }
  const showFanGroupEntry = Boolean(
    !isOwnAccount
    && !isBlocked
    && onOpenFanGroup
    && canAccountHaveFanGroup(account, Boolean(ownedFanGroup)),
  );

  function handleToggleBlock() {
    if (perspective) {
      const res = toggleBlockAccountForPerspective(perspective, account.id);
      if (!res.ok) {
        onNotice?.(res.error || "操作失败");
        return;
      }
      onProxyAction?.({
        kind: "toggle_block",
        targetAccountId: account.id,
        targetName: account.nickname,
        blocked: res.blocked,
      });
      onNotice?.(res.blocked ? "已拉黑该用户" : "已解除拉黑");
      onAccountUpdated?.();
      if (res.blocked) onClose();
      return;
    }
    if (isXhsAccountBlocked(ownerUserId, account.id)) {
      unblockXhsAccount(ownerUserId, account.id);
      onNotice?.("已解除拉黑");
    } else {
      const res = blockXhsAccount(ownerUserId, account.id);
      if (res.ok) {
        onNotice?.("已拉黑该用户");
        onClose();
      } else {
        onNotice?.(res.error || "操作失败");
      }
    }
    onAccountUpdated?.();
  }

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
    <section
      className="xhs-fullscreen-profile"
      role="dialog"
      aria-modal="true"
      aria-label={`${account.nickname}的小红书主页`}
    >
      {/* 顶部固定透明导航条：< 返回 + 右上角 ⋯ 菜单 */}
      <header className="xhs-fsp-topbar">
        <button type="button" className="xhs-fsp-nav-btn" onClick={onClose} aria-label="返回">
          <ChevronLeft size={23} strokeWidth={2.3} />
        </button>
        <div className="xhs-fsp-topbar-right">
          {!isOwnAccount || canShowRegenerate || canShowDebugExpose ? (
            <div className="xhs-v3-more-wrap">
              <button
                type="button"
                className="xhs-fsp-nav-btn"
                onClick={() => setMenuOpen(prev => !prev)}
                aria-label="更多操作"
              >
                <MoreHorizontal size={21} strokeWidth={2} />
              </button>
              {menuOpen ? (
                <>
                  <div
                    className="xhs-header-more-backdrop"
                    onClick={() => setMenuOpen(false)}
                    aria-hidden="true"
                  />
                  <div className="xhs-v3-more-menu xhs-fsp-more-menu">
                    {canConfigureLiveWillingness && linkedCharacter ? (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          handleCycleLiveOverride();
                        }}
                      >
                        <Users size={13} />
                        直播意愿：
                        {liveOverride === "auto"
                          ? `跟随人设(${effectiveInferredWillingness === "never" ? "不开" : effectiveInferredWillingness === "willing" ? "会播" : "偶尔"})`
                          : liveOverride === "allow"
                            ? "允许开播"
                            : "永不开播"}
                      </button>
                    ) : null}
                    {canShowRegenerate && linkedCharacter ? (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          onRegenerateCharacter?.(linkedCharacter.id);
                        }}
                        disabled={regenerating}
                      >
                        {regenerating ? <Loader2 size={13} className="cp-spin" /> : <RefreshCw size={13} />}
                        重新生成档案
                      </button>
                    ) : null}
                    {canShowDebugExpose && linkedCharacter ? (
                      <button
                        type="button"
                        onClick={() => {
                          setMenuOpen(false);
                          handleDebugExposeMask();
                        }}
                      >
                        <Eye size={13} />
                        调试透视：{linkedCharacter.name}（触发掉马）
                      </button>
                    ) : null}
                    {!isOwnAccount ? (
                      <button
                        type="button"
                        className={isBlocked ? "" : "is-danger"}
                        onClick={() => {
                          setMenuOpen(false);
                          handleToggleBlock();
                        }}
                      >
                        <ShieldBan size={13} />
                        {isBlocked ? "解除拉黑" : "拉黑该用户"}
                      </button>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {/* 全屏可滚动主体（完全对齐「我的」页真实小红书结构） */}
      <div className="xhs-fsp-scroll">
        <div
          className="xhs-fsp-hero"
          style={
            coverUrl
              ? {
                  backgroundImage: `linear-gradient(180deg, rgba(16,18,26,0.42), rgba(16,18,26,0.72)), url(${coverUrl})`,
                  backgroundSize: "cover",
                  backgroundPosition: "center",
                }
              : undefined
          }
        >
          {canShowDebugExpose && linkedCharacter ? (
            <div className="xhs-fsp-debug-pill">
              <ShieldAlert size={12} />
              <span>[调试透视] 隐藏马甲 · {linkedCharacter.name}</span>
            </div>
          ) : null}

          <div className="xhs-fsp-main">
            <img src={resolvedAvatar} alt={account.nickname} className="xhs-fsp-avatar" />
            <div className="xhs-fsp-meta">
              <h3>{account.nickname}</h3>
              {account.verifiedTitle && !hiddenMask ? (
                <div className="xhs-fsp-verified">
                  <Award size={12} />
                  <span>{account.verifiedTitle}</span>
                </div>
              ) : null}
              <button type="button" className="xhs-fsp-id-btn" onClick={() => void handleCopyXhsId()}>
                <span>小红书号：{account.xhsId}</span>
                <Copy size={11} />
              </button>
              <span className="xhs-fsp-ip">IP 属地：{account.ipLocation || "未知"}</span>
            </div>
          </div>

          <div className="xhs-fsp-bio">
            <p>{account.bio || "还没有填写简介"}</p>
            <div className="xhs-fsp-chips-row">
              <XhsGenderPill gender={account.gender} />
              {account.tags.slice(0, 4).map(tag => (
                <span key={tag} className="xhs-fsp-tag-pill">#{tag}</span>
              ))}
            </div>
          </div>

          <div className="xhs-fsp-actions-row">
            <div className="xhs-fsp-stats">
              <div><strong>{formatCompact(account.followingCount)}</strong><span>关注</span></div>
              <div><strong>{formatCompact(account.followerCount)}</strong><span>粉丝</span></div>
              <div><strong>{formatCompact(account.likedAndSavedCount)}</strong><span>获赞与收藏</span></div>
            </div>

            {!isOwnAccount ? (
              <div className="xhs-fsp-cta-group">
                <button
                  type="button"
                  className={`xhs-fsp-follow-btn ${isFollowing ? "is-following" : ""}`}
                  onClick={() => onToggleFollow(account)}
                  disabled={isBlocked}
                >
                  {isBlocked ? "已拉黑" : isFollowing ? <><Check size={14} />已关注</> : "关注"}
                </button>
                {onStartDm && !isBlocked ? (
                  <button
                    type="button"
                    className="xhs-fsp-dm-btn"
                    onClick={() => {
                      onClose();
                      onStartDm(account);
                    }}
                  >
                    <Mail size={14} />
                    私信
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {showFanGroupEntry ? (
            <button
              type="button"
              className="xhs-fsp-fg-entry"
              onClick={() => {
                const targetGroup =
                  ownedFanGroup
                  ?? createFanGroupV2(ownerUserId, {
                    ownerAccountId: account.id,
                    name: `${account.nickname}的粉丝群`,
                    announcement: `欢迎来到 ${account.nickname} 的小红书粉丝群，日常冒泡聊天～`,
                    avatar: resolvedAvatar,
                    joinRule: account.followerCount >= 2000 ? "follow_required" : "open",
                    joined: false,
                  });
                onAccountUpdated?.();
                onClose();
                onOpenFanGroup?.(targetGroup.id);
              }}
            >
              <Users size={14} />
              <span>
                {ownedFanGroup
                  ? `${ownedFanGroup.name}（${ownedFanGroup.memberAccountIds.length}人 · ${ownedFanGroup.joined ? "已加入" : "点击查看"}）`
                  : `加入 ${account.nickname} 的粉丝群`}
              </span>
            </button>
          ) : null}
        </div>

        {/* 下方白色圆角内容区：笔记 / 收藏 / 赞过 */}
        <div className="xhs-fsp-content">
          <div className="xhs-fsp-tabs">
            <button
              type="button"
              className={activeTab === "notes" ? "is-active" : ""}
              onClick={() => setActiveTab("notes")}
            >
              笔记 {accountNotes.length > 0 ? accountNotes.length : ""}
            </button>
            <button
              type="button"
              className={activeTab === "saved" ? "is-active" : ""}
              onClick={() => setActiveTab("saved")}
            >
              收藏
            </button>
            <button
              type="button"
              className={activeTab === "liked" ? "is-active" : ""}
              onClick={() => setActiveTab("liked")}
            >
              赞过
            </button>
          </div>

          <div className="xhs-fsp-tab-body">
            {activeTab === "notes" ? (
              accountNotes.length === 0 ? (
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
              )
            ) : (
              <div className="xhs-v2-empty-hint">
                {activeTab === "saved" ? "TA 的收藏列表已设为私密" : "TA 的赞过列表已设为私密"}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
