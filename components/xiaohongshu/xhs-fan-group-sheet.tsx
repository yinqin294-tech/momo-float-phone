"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BarChart3, ChevronLeft, Crown, ListOrdered, Loader2, Lock, LogOut, Plus, PlusCircle, RotateCcw, Send, Smile, Sparkles, Trash2, Users } from "lucide-react";
import type { Character } from "@/lib/character-types";
import {
  createGroupChain,
  createGroupPoll,
  formatGroupChainForHistory,
  formatGroupPollForHistory,
  stripGroupActivityProtocols,
} from "@/lib/group-activity";
import {
  CreateGroupChainModal,
  CreateGroupPollModal,
  GroupChainCard,
  GroupPollCard,
  type GroupActivityActorInfo,
  type GroupActivityAvatarResolver,
} from "@/components/shared/group-activity-ui";
import {
  startXhsFanGroupReplyTask,
  useXhsBgTask,
  xhsBgFanGroupKey,
} from "@/lib/xiaohongshu-bg-tasks";
import {
  XHS_USER_FAN_GROUP_MIN_FOLLOWERS,
  appendFanGroupMessagesV2,
  canRecallMessageWithinWindow,
  canUserCreateFanGroup,
  createFanGroupV2,
  dissolveFanGroupV2,
  isOwnXhsAccountForUser,
  joinFanGroupV2,
  leaveFanGroupV2,
  recallFanGroupMessageV2,
  resolveXhsAccountAvatar,
  resolveXhsActorAvatar,
  syncFanGroupActivitySnapshotV2,
} from "@/lib/xiaohongshu-v2-storage";
import {
  dissolveFanGroupForPerspective,
  joinFanGroupForPerspective,
  leaveFanGroupForPerspective,
  sendFanGroupMessageForPerspective,
  type XhsProxyActionEvent,
} from "@/lib/xiaohongshu-perspective";
import type { XhsAccountProfile, XhsAccountsBucket, XhsActorPerspective, XhsFanGroupV2, XhsSocialBucket } from "@/lib/xiaohongshu-v2-types";
import { XhsStickerMessageBody, XhsStickerPicker } from "./xhs-sticker-picker";

type XhsFanGroupSheetProps = {
  ownerUserId: string;
  perspective?: XhsActorPerspective;
  socialBucket: XhsSocialBucket;
  accountsBucket: XhsAccountsBucket;
  activeUserAccount: XhsAccountProfile;
  userFollowerCount?: number;
  characters?: Character[];
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  stickerUrlMap: Record<string, string>;
  collapseBilingualTranslation: boolean;
  initialGroupId?: string | null;
  onOpenAccountProfile: (account: XhsAccountProfile) => void;
  onOpenNpcByName: (name: string, accountId?: string, contextSnippet?: string) => void;
  onStickerCatalogUpdated: () => void;
  onDataChanged: () => void;
  onProxyAction?: (action: XhsProxyActionEvent) => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

export function XhsFanGroupSheet({
  ownerUserId,
  perspective,
  socialBucket,
  accountsBucket,
  activeUserAccount,
  userFollowerCount,
  characters = [],
  imageMap,
  chatUserAvatarUrl,
  stickerUrlMap,
  collapseBilingualTranslation,
  initialGroupId = null,
  onOpenAccountProfile,
  onOpenNpcByName,
  onStickerCatalogUpdated,
  onDataChanged,
  onProxyAction,
  onClose,
  onNotice,
}: XhsFanGroupSheetProps) {
  const [activeGroupId, setActiveGroupId] = useState<string | null>(initialGroupId);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newAnnouncement, setNewAnnouncement] = useState("");
  const [newJoinRule, setNewJoinRule] = useState<XhsFanGroupV2["joinRule"]>("open");
  const [newMinLevel, setNewMinLevel] = useState(5);
  const [draft, setDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [activityModal, setActivityModal] = useState<"chain" | "poll" | null>(null);
  const [selectedMsgIdForRecall, setSelectedMsgIdForRecall] = useState<string | null>(null);
  const [pendingGroupAction, setPendingGroupAction] = useState<"leave" | "dissolve" | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeGroup = useMemo(
    () => (activeGroupId ? socialBucket.fanGroups.find(g => g.id === activeGroupId) ?? null : null),
    [activeGroupId, socialBucket.fanGroups],
  );
  const isActiveGroupOwner = useMemo(() => {
    if (!activeGroup) return false;
    if (activeGroup.ownerAccountId === activeUserAccount.id) return true;
    const ownerAcc = accountsBucket.accounts[activeGroup.ownerAccountId];
    if (!ownerAcc) return false;
    if (perspective?.kind === "character") {
      return ownerAcc.linkedCharacterId === perspective.characterId;
    }
    return isOwnXhsAccountForUser(ownerAcc, ownerUserId);
  }, [activeGroup, activeUserAccount.id, accountsBucket.accounts, ownerUserId, perspective]);
  const fanGroupTask = useXhsBgTask(activeGroup ? xhsBgFanGroupKey(ownerUserId, activeGroup.id) : null);
  const generating = fanGroupTask?.status === "running";

  const activeUserResolvedAvatar = useMemo(
    () => resolveXhsAccountAvatar(activeUserAccount, characters, { imageMap, chatUserAvatarUrl }),
    [activeUserAccount, characters, imageMap, chatUserAvatarUrl],
  );

  const currentFanGroupActor = useMemo<GroupActivityActorInfo>(
    () => ({
      actorId: activeUserAccount.id,
      actorName: activeUserAccount.nickname,
      actorAvatar: activeUserResolvedAvatar,
      actorKind: "user",
    }),
    [activeUserAccount.id, activeUserAccount.nickname, activeUserResolvedAvatar],
  );

  // 严格复用小红书统一头像解析：未掉马的隐藏马甲仅返回伪装头像，绝不剧透角色真头像
  const resolveFanGroupParticipantAvatar = useCallback<GroupActivityAvatarResolver>(
    (actor) => {
      const matchedAcc = accountsBucket.accounts[actor.actorId];
      if (matchedAcc) {
        return resolveXhsAccountAvatar(matchedAcc, characters, { imageMap, chatUserAvatarUrl });
      }
      return resolveXhsActorAvatar(
        {
          id: actor.actorId,
          accountId: actor.actorId,
          name: actor.actorName,
          avatar: actor.actorAvatar,
          type: actor.actorKind === "npc" ? "npc" : undefined,
        },
        accountsBucket,
        characters,
        { imageMap, chatUserAvatarUrl },
      );
    },
    [accountsBucket, characters, imageMap, chatUserAvatarUrl],
  );

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [activeGroup?.messages.length]);

  const effectiveFollowers = Math.max(
    activeUserAccount.followerCount || 0,
    userFollowerCount ?? 0,
    socialBucket.socialGraph.followers.length,
  );
  const canCreateOwnGroup = canUserCreateFanGroup(effectiveFollowers);

  function handleCreateMyGroup() {
    if (!canCreateOwnGroup) {
      onNotice?.(`粉丝数达到 ${XHS_USER_FAN_GROUP_MIN_FOLLOWERS} 人后才可创建个人粉丝群（当前 ${effectiveFollowers} 粉）`);
      return;
    }
    const cleanName = newName.trim();
    if (!cleanName) {
      onNotice?.("请填写粉丝群名称");
      return;
    }
    const group = createFanGroupV2(ownerUserId, {
      ownerAccountId: activeUserAccount.id,
      name: cleanName,
      announcement: newAnnouncement.trim() || undefined,
      avatar: resolveXhsAccountAvatar(activeUserAccount, characters, { imageMap, chatUserAvatarUrl }),
      joinRule: newJoinRule,
      minWealthLevel: newJoinRule === "wealth_level_min" ? newMinLevel : undefined,
      joined: true,
    });
    setCreating(false);
    setNewName("");
    setNewAnnouncement("");
    setActiveGroupId(group.id);
    onDataChanged();
    onNotice?.(`粉丝群「${group.name}」已创建`);
  }

  function handleSendGroupMessage(override?: { text?: string; stickerName?: string; stickerUrl?: string }) {
    if (!activeGroup || !activeGroup.joined) return;
    const text = (override?.text !== undefined ? override.text : draft).trim();
    const stickerName = override?.stickerName;
    const stickerUrl = override?.stickerUrl;
    if (!text && !stickerName) return;

    if (perspective) {
      const res = sendFanGroupMessageForPerspective(perspective, activeGroup.id, {
        text,
        stickerName,
        stickerUrl,
      });
      if (!res.ok) {
        onNotice?.(res.error || "发送群消息失败");
        return;
      }
      onProxyAction?.({
        kind: "send_fan_group_message",
        groupId: activeGroup.id,
        groupName: activeGroup.name,
        text: text || (stickerName ? `[表情:${stickerName}]` : ""),
      });
    } else {
      appendFanGroupMessagesV2(ownerUserId, activeGroup.id, [
        {
          senderAccountId: activeUserAccount.id,
          senderName: activeUserAccount.nickname,
          text,
          stickerName,
          stickerUrl,
        },
      ]);
    }
    if (override?.text === undefined) setDraft("");
    setPickerOpen(false);
    setPlusOpen(false);
    setSelectedMsgIdForRecall(null);
    onDataChanged();
  }

  async function handleTriggerGroupChat() {
    if (!activeGroup || generating) return;
    setPickerOpen(false);
    setPlusOpen(false);
    try {
      const res = await startXhsFanGroupReplyTask({
        ownerUserId,
        activeUserAccountId: activeUserAccount.id,
        groupId: activeGroup.id,
        groupName: activeGroup.name,
      });
      if (!mountedRef.current) return;
      onDataChanged();
      if (res.addedCount === 0) onNotice?.("群里暂时安静了一下");
    } catch (err) {
      if (!mountedRef.current) return;
      onNotice?.(err instanceof Error ? err.message : "生成粉丝群互动失败");
    }
  }

  function handleRecallMsg(messageId: string) {
    if (!activeGroup) return;
    const res = recallFanGroupMessageV2(ownerUserId, activeGroup.id, messageId, "user");
    setSelectedMsgIdForRecall(null);
    if (!res.ok) {
      onNotice?.(res.error || "无法撤回");
      return;
    }
    onDataChanged();
    onNotice?.("已撤回一条群消息");
  }

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet xhs-v3-fangroup-sheet"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="小红书粉丝群"
      >
        <header className="xhs-profile-edit-header">
          {activeGroup ? (
            <button
              type="button"
              className="xhs-v2-mini-icon-btn"
              onClick={() => setActiveGroupId(null)}
              aria-label="返回粉丝群列表"
            >
              <ChevronLeft size={16} />
            </button>
          ) : null}
          <strong>{activeGroup ? `${activeGroup.name} (${activeGroup.memberAccountIds.length})` : "小红书粉丝群"}</strong>
          <div className="xhs-v2-sheet-head-actions">
            {activeGroup && isActiveGroupOwner ? (
              <button
                type="button"
                className="xhs-v2-mini-icon-btn is-danger"
                onClick={() => setPendingGroupAction("dissolve")}
                title="解散群聊"
                aria-label="解散群聊"
              >
                <Trash2 size={14} />
              </button>
            ) : activeGroup && activeGroup.joined ? (
              <button
                type="button"
                className="xhs-v2-mini-icon-btn"
                onClick={() => setPendingGroupAction("leave")}
                title="退出群聊"
                aria-label="退出群聊"
              >
                <LogOut size={14} />
              </button>
            ) : null}
            <button type="button" className="xhs-sheet-close-btn" onClick={onClose} aria-label="关闭">×</button>
          </div>
        </header>

        {activeGroup ? (
          <div className="xhs-v3-fg-chat-wrap">
            <div className="xhs-v3-fg-announcement">
              <Crown size={13} />
              <span>群公告：{activeGroup.announcement}</span>
            </div>

            <div ref={listRef} className="xhs-v3-fg-messages">
              {activeGroup.messages.length === 0 ? (
                <div className="xhs-v3-dm-empty-tip">
                  群里刚开张，发条消息或点右下角 ✨ 让大家热闹起来～
                </div>
              ) : null}

              {activeGroup.messages.map((msg) => {
                const isMine = msg.senderAccountId === activeUserAccount.id;
                if (msg.recalled) {
                  return (
                    <div key={msg.id} className="xhs-v3-recall-pill">
                      {msg.recalledBy === "user" ? "你撤回了一条消息" : `${msg.senderName} 撤回了一条消息`}
                    </div>
                  );
                }
                const senderAcc = accountsBucket.accounts[msg.senderAccountId];
                const canRecall = isMine && canRecallMessageWithinWindow(msg.createdAt);
                const showRecall = selectedMsgIdForRecall === msg.id && canRecall;
                return (
                  <div key={msg.id} className={`xhs-v3-fg-msg-row ${isMine ? "is-mine" : ""}`}>
                    {!isMine ? (
                      <button
                        type="button"
                        className="xhs-v3-fg-avatar-btn"
                        onClick={() => {
                          if (senderAcc) onOpenAccountProfile(senderAcc);
                          else onOpenNpcByName(msg.senderName, msg.senderAccountId, `在粉丝群「${activeGroup.name}」说：${msg.text}`);
                        }}
                      >
                        <img
                          src={
                            senderAcc
                              ? resolveXhsAccountAvatar(senderAcc, characters, { imageMap, chatUserAvatarUrl })
                              : resolveXhsActorAvatar(
                                  { id: msg.senderAccountId, name: msg.senderName, avatar: activeGroup.avatar },
                                  accountsBucket,
                                  characters,
                                  { imageMap, chatUserAvatarUrl },
                                )
                          }
                          alt=""
                        />
                      </button>
                    ) : null}
                    <div className="xhs-v3-fg-msg-col">
                      {!isMine ? (
                        <button
                          type="button"
                          className="xhs-v3-fg-sender-name"
                          onClick={() => {
                            if (senderAcc) onOpenAccountProfile(senderAcc);
                            else onOpenNpcByName(msg.senderName, msg.senderAccountId, `在粉丝群「${activeGroup.name}」说：${msg.text}`);
                          }}
                        >
                          {msg.senderName}
                          {msg.senderAccountId === activeGroup.ownerAccountId ? <em>群主</em> : null}
                        </button>
                      ) : null}
                      {msg.activityKind === "chain" ? (
                        <GroupChainCard
                          ownerUserId={ownerUserId}
                          chainId={msg.activityId || msg.groupChain?.id}
                          fallbackChain={msg.groupChain}
                          currentActor={currentFanGroupActor}
                          resolveParticipantAvatar={resolveFanGroupParticipantAvatar}
                          themeVariant="xhs"
                          disabled={!activeGroup.joined}
                          onChanged={(updated) => {
                            syncFanGroupActivitySnapshotV2(ownerUserId, activeGroup.id, "chain", updated);
                            onDataChanged();
                          }}
                          onNotice={onNotice}
                        />
                      ) : msg.activityKind === "poll" ? (
                        <GroupPollCard
                          ownerUserId={ownerUserId}
                          pollId={msg.activityId || msg.groupPoll?.id}
                          fallbackPoll={msg.groupPoll}
                          currentActor={currentFanGroupActor}
                          resolveParticipantAvatar={resolveFanGroupParticipantAvatar}
                          themeVariant="xhs"
                          disabled={!activeGroup.joined}
                          onChanged={(updated) => {
                            syncFanGroupActivitySnapshotV2(ownerUserId, activeGroup.id, "poll", updated);
                            onDataChanged();
                          }}
                          onNotice={onNotice}
                        />
                      ) : (
                        <div
                          className={`xhs-v3-fg-bubble ${isMine ? "is-mine" : ""}`}
                          onClick={() => {
                            if (canRecall) setSelectedMsgIdForRecall(prev => (prev === msg.id ? null : msg.id));
                          }}
                        >
                          <XhsStickerMessageBody
                            text={stripGroupActivityProtocols(msg.text)}
                            stickerName={msg.stickerName}
                            stickerUrl={msg.stickerUrl}
                            stickerUrlMap={stickerUrlMap}
                            tone={isMine ? "light" : "xiaohongshu"}
                            collapseBilingualTranslation={collapseBilingualTranslation}
                          />
                        </div>
                      )}
                      {showRecall ? (
                        <button
                          type="button"
                          className="xhs-v3-recall-btn"
                          onClick={() => handleRecallMsg(msg.id)}
                        >
                          <RotateCcw size={11} />
                          撤回
                        </button>
                      ) : null}
                    </div>
                    {isMine ? (
                      <div className="xhs-v3-fg-avatar-btn is-mine" aria-hidden="true">
                        <img src={activeUserResolvedAvatar} alt="" />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            {activeGroup.joined ? (
              <div className="xhs-v3-fg-composer">
                {pickerOpen ? (
                  <XhsStickerPicker
                    onPickEmoji={emoji => setDraft(prev => `${prev}${emoji}`)}
                    onPickSticker={st => handleSendGroupMessage({ text: "", stickerName: st.name, stickerUrl: st.url })}
                    onStickerCatalogUpdated={onStickerCatalogUpdated}
                    onNotice={onNotice}
                  />
                ) : null}
                {plusOpen ? (
                  <div className="xhs-v3-fg-plus-panel">
                    <button
                      type="button"
                      className="xhs-v3-fg-plus-btn"
                      onClick={() => {
                        setPlusOpen(false);
                        setActivityModal("chain");
                      }}
                    >
                      <span className="xhs-v3-fg-plus-icon">
                        <ListOrdered size={17} />
                      </span>
                      <span className="xhs-v3-fg-plus-copy">
                        <strong>群接龙</strong>
                        <span>编号接龙，群友互动</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="xhs-v3-fg-plus-btn"
                      onClick={() => {
                        setPlusOpen(false);
                        setActivityModal("poll");
                      }}
                    >
                      <span className="xhs-v3-fg-plus-icon">
                        <BarChart3 size={17} />
                      </span>
                      <span className="xhs-v3-fg-plus-copy">
                        <strong>群投票</strong>
                        <span>单选多选，实时计票</span>
                      </span>
                    </button>
                  </div>
                ) : null}
                <div className="cp-xhs-thread-inputbar">
                  <button
                    type="button"
                    aria-label="更多群互动"
                    className={plusOpen ? "is-active" : ""}
                    onClick={() => {
                      setPlusOpen(prev => !prev);
                      setPickerOpen(false);
                    }}
                  >
                    <PlusCircle size={22} strokeWidth={1.8} />
                  </button>
                  <button
                    type="button"
                    aria-label="表情与表情包"
                    className={pickerOpen ? "is-active" : ""}
                    onClick={() => {
                      setPickerOpen(prev => !prev);
                      setPlusOpen(false);
                    }}
                  >
                    <Smile size={22} strokeWidth={1.8} />
                  </button>
                  <input
                    className="cp-xhs-thread-input-field"
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        handleSendGroupMessage();
                      }
                    }}
                    placeholder="在粉丝群里说点什么..."
                  />
                  <button
                    type="button"
                    className="xhs-dm-generate-btn"
                    aria-label="让群友和角色接话"
                    disabled={generating}
                    onClick={() => void handleTriggerGroupChat()}
                  >
                    {generating ? <Loader2 size={19} className="cp-spin" /> : <Sparkles size={19} />}
                  </button>
                  <button
                    type="button"
                    aria-label="发送"
                    disabled={generating || !draft.trim()}
                    onClick={() => handleSendGroupMessage()}
                  >
                    <Send size={19} />
                  </button>
                </div>
              </div>
            ) : (
              <div className="xhs-v3-fg-join-bar">
                <button
                  type="button"
                  className="xhs-onboarding-primary-btn"
                  onClick={() => {
                    const res = perspective
                      ? joinFanGroupForPerspective(perspective, activeGroup.id)
                      : joinFanGroupV2(ownerUserId, activeGroup.id);
                    if (!res.ok) {
                      onNotice?.(res.error || "入群失败");
                      return;
                    }
                    onDataChanged();
                    onNotice?.(`已加入粉丝群「${activeGroup.name}」`);
                  }}
                >
                  申请 / 一键加入粉丝群
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="xhs-profile-edit-body">
            {!creating ? (
              canCreateOwnGroup ? (
                <button type="button" className="xhs-v2-ghost-btn" onClick={() => setCreating(true)}>
                  <Plus size={15} />
                  创建我的粉丝群
                </button>
              ) : (
                <div className="xhs-v3-fg-threshold-tip">
                  <Lock size={14} />
                  <span>
                    创建个人粉丝群需粉丝数 ≥ {XHS_USER_FAN_GROUP_MIN_FOLLOWERS}（当前 {effectiveFollowers} 粉）
                  </span>
                </div>
              )
            ) : (
              <div className="xhs-v2-ai-box">
                <span className="xhs-profile-edit-section-title">NEW FAN GROUP <em>新建粉丝群</em></span>
                <input
                  className="xhs-profile-edit-pill"
                  value={newName}
                  onChange={e => setNewName(e.target.value)}
                  placeholder="群名，如：熬夜薯片分享群"
                  maxLength={36}
                />
                <input
                  className="xhs-profile-edit-pill"
                  value={newAnnouncement}
                  onChange={e => setNewAnnouncement(e.target.value)}
                  placeholder="群公告（可选）"
                  maxLength={200}
                />
                <div className="xhs-v3-rule-row">
                  {([
                    { id: "open", label: "自由加入" },
                    { id: "follow_required", label: "需先关注" },
                    { id: "wealth_level_min", label: "财富等级门槛" },
                  ] as const).map(rule => (
                    <button
                      key={rule.id}
                      type="button"
                      className={newJoinRule === rule.id ? "is-active" : ""}
                      onClick={() => setNewJoinRule(rule.id)}
                    >
                      {rule.label}
                    </button>
                  ))}
                </div>
                {newJoinRule === "wealth_level_min" ? (
                  <input
                    type="number"
                    min={1}
                    max={60}
                    className="xhs-profile-edit-pill"
                    value={newMinLevel}
                    onChange={e => setNewMinLevel(Math.max(1, Math.min(60, Number(e.target.value) || 1)))}
                    placeholder="最低财富等级 (1~60)"
                  />
                ) : null}
                <div className="xhs-v2-inline-actions">
                  <button type="button" className="xhs-profile-edit-footer-cancel" onClick={() => setCreating(false)}>
                    取消
                  </button>
                  <button type="button" className="xhs-profile-edit-footer-save" onClick={handleCreateMyGroup}>
                    创建粉丝群
                  </button>
                </div>
              </div>
            )}

            <div className="xhs-v2-account-list" style={{ marginTop: 12 }}>
              {socialBucket.fanGroups.length === 0 ? (
                <div className="xhs-v2-empty-hint">
                  <Users size={22} style={{ margin: "0 auto 6px", opacity: 0.45 }} />
                  <div>还没有粉丝群，可以自己建群，或在大 V 角色/NPC 的主页创建并加入 TA 的粉丝群</div>
                </div>
              ) : (
                socialBucket.fanGroups.map((group) => {
                  const ownerAcc = accountsBucket.accounts[group.ownerAccountId];
                  return (
                    <button
                      key={group.id}
                      type="button"
                      className="xhs-v2-account-row xhs-v2-account-pick"
                      onClick={() => setActiveGroupId(group.id)}
                    >
                      <img
                        src={
                          ownerAcc
                            ? resolveXhsAccountAvatar(ownerAcc, characters, { imageMap, chatUserAvatarUrl })
                            : group.avatar
                        }
                        alt=""
                        className="xhs-v2-account-avatar"
                      />
                      <div className="xhs-v2-account-meta">
                        <div>
                          <strong>{group.name}</strong>
                          <span className={`xhs-v2-kind-pill ${group.joined ? "is-exact" : ""}`}>
                            {group.joined ? "已加入" : "未加入"}
                          </span>
                        </div>
                        <em>
                          群主：{ownerAcc?.nickname || "群主"} · {group.memberAccountIds.length} 人
                        </em>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}
      </section>

      {activityModal === "chain" && activeGroup ? (
        <CreateGroupChainModal
          themeVariant="xhs"
          onSubmit={(payload) => {
            const record = createGroupChain({
              ownerUserId,
              scopeKind: "xhs_fan_group",
              scopeId: activeGroup.id,
              title: payload.title,
              description: payload.description,
              exampleItem: payload.exampleItem,
              includeCreatorFirstEntry: payload.includeCreatorFirstEntry,
              creatorId: currentFanGroupActor.actorId,
              creatorName: currentFanGroupActor.actorName,
              creatorAvatar: currentFanGroupActor.actorAvatar,
              creatorKind: "user",
            });
            appendFanGroupMessagesV2(ownerUserId, activeGroup.id, [
              {
                senderAccountId: activeUserAccount.id,
                senderName: activeUserAccount.nickname,
                text: formatGroupChainForHistory(record),
                activityKind: "chain",
                activityId: record.id,
                groupChain: record,
              },
            ]);
            setActivityModal(null);
            onDataChanged();
          }}
          onClose={() => setActivityModal(null)}
        />
      ) : null}

      {activityModal === "poll" && activeGroup ? (
        <CreateGroupPollModal
          themeVariant="xhs"
          onSubmit={(payload) => {
            const record = createGroupPoll({
              ownerUserId,
              scopeKind: "xhs_fan_group",
              scopeId: activeGroup.id,
              title: payload.title,
              options: payload.options,
              multiSelect: payload.multiSelect,
              anonymous: payload.anonymous,
              deadlineAt: payload.deadlineAt,
              creatorId: currentFanGroupActor.actorId,
              creatorName: currentFanGroupActor.actorName,
            });
            appendFanGroupMessagesV2(ownerUserId, activeGroup.id, [
              {
                senderAccountId: activeUserAccount.id,
                senderName: activeUserAccount.nickname,
                text: formatGroupPollForHistory(record),
                activityKind: "poll",
                activityId: record.id,
                groupPoll: record,
              },
            ]);
            setActivityModal(null);
            onDataChanged();
          }}
          onClose={() => setActivityModal(null)}
        />
      ) : null}

      {pendingGroupAction && activeGroup ? (
        <div className="xhs-modal-backdrop" onClick={() => setPendingGroupAction(null)}>
          <section
            className="xhs-confirm-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={pendingGroupAction === "dissolve" ? "确认解散群聊" : "确认退出群聊"}
          >
            <header>
              <strong>{pendingGroupAction === "dissolve" ? "解散这个粉丝群？" : "退出这个粉丝群？"}</strong>
              <button
                type="button"
                className="xhs-sheet-close-btn"
                onClick={() => setPendingGroupAction(null)}
                aria-label="关闭"
              >
                ×
              </button>
            </header>
            <p>
              {pendingGroupAction === "dissolve"
                ? `解散「${activeGroup.name}」后，该群将从全站群列表移除并停止接收任何新消息，此操作不可恢复。`
                : `退出「${activeGroup.name}」后，将从你的粉丝群列表移除并停止接收该群新消息推送（后续仍可从群主主页重新加入）。`}
            </p>
            <div className="xhs-confirm-actions">
              <button type="button" onClick={() => setPendingGroupAction(null)}>取消</button>
              <button
                type="button"
                className="xhs-confirm-delete-btn"
                onClick={() => {
                  const groupName = activeGroup.name;
                  if (pendingGroupAction === "dissolve") {
                    const res = perspective
                      ? dissolveFanGroupForPerspective(perspective, activeGroup.id)
                      : dissolveFanGroupV2(ownerUserId, activeGroup.id);
                    setPendingGroupAction(null);
                    if (!res.ok) {
                      onNotice?.(res.error || "解散失败");
                      return;
                    }
                    onProxyAction?.({
                      kind: "dissolve_fan_group",
                      groupId: activeGroup.id,
                      groupName,
                    });
                    setActiveGroupId(null);
                    onDataChanged();
                    onNotice?.(`已解散粉丝群「${groupName}」`);
                  } else {
                    const res = perspective
                      ? leaveFanGroupForPerspective(perspective, activeGroup.id)
                      : leaveFanGroupV2(ownerUserId, activeGroup.id);
                    setPendingGroupAction(null);
                    if (!res.ok) {
                      onNotice?.(res.error || "退群失败");
                      return;
                    }
                    onProxyAction?.({
                      kind: "leave_fan_group",
                      groupId: activeGroup.id,
                      groupName,
                    });
                    setActiveGroupId(null);
                    onDataChanged();
                    onNotice?.(`已退出「${groupName}」`);
                  }
                }}
              >
                {pendingGroupAction === "dissolve" ? "确认解散" : "确认退出"}
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
