"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  Globe2,
  History,
  Loader2,
  Sparkles,
  UserPlus,
  X,
} from "lucide-react";
import { CheckPhoneBilingualText } from "@/components/checkphone/checkphone-bilingual-text";
import { XiaohongshuApp } from "@/components/xiaohongshu/xiaohongshu-app";
import type { Character } from "@/lib/character-types";
import type {
  CheckPhoneSnapshot,
  CheckPhoneXiaohongshuPayload,
} from "@/lib/checkphone-config";
import {
  loadPhoneSnapshot,
  recordCheckPhoneXiaohongshuPeekEvent,
  recordCheckPhoneXiaohongshuProxyAction,
} from "@/lib/checkphone-storage";
import {
  startXhsCharProfileTask,
  useXhsBgTask,
  xhsBgCharProfileKey,
} from "@/lib/xiaohongshu-bg-tasks";
import {
  ensureBasicCharacterAccountInWorld,
  listCharacterAccountsInWorld,
  type XhsProxyActionEvent,
} from "@/lib/xiaohongshu-perspective";
import { resolveStrictCharacterBoundUserId } from "@/lib/chat-scope-storage";
import {
  XHS_V2_UPDATED_EVENT,
  loadXhsWorldConfig,
  resolveCurrentXhsOwnerUserId,
  resolveXhsWorldviewIdForOwner,
  setCharacterParticipationInXhsWorld,
} from "@/lib/xiaohongshu-v2-storage";
import type { XhsActorPerspective } from "@/lib/xiaohongshu-v2-types";

type CheckPhoneXiaohongshuPageProps = {
  character: Character;
  onBack: () => void;
};

function formatProxyActionSummary(action: XhsProxyActionEvent): string {
  switch (action.kind) {
    case "edit_profile":
      return `修改了账号「${action.accountNickname}」的个人资料（${action.summary}）`;
    case "publish_note":
      return `以「${action.accountNickname}」发布了${action.noteType === "video" ? "视频" : "图文"}笔记《${action.title || "无题"}》`;
    case "delete_note":
      return `删除了笔记《${action.title || "无题"}》`;
    case "toggle_like":
      return `${action.liked ? "点赞" : "取消点赞"}了笔记《${action.title || "无题"}》`;
    case "toggle_save":
      return `${action.saved ? "收藏" : "取消收藏"}了笔记《${action.title || "无题"}》`;
    case "add_comment":
      return action.replyTo
        ? `在笔记《${action.title || "无题"}》下回复了 ${action.replyTo}：“${action.text.slice(0, 80)}”`
        : `在笔记《${action.title || "无题"}》下发表评论：“${action.text.slice(0, 80)}”`;
    case "delete_comment":
      return `删除了笔记《${action.title || "无题"}》下的一条评论（“${action.text.slice(0, 60)}”）`;
    case "send_dm":
      return `给「${action.peerName}」发送了私信：“${action.text.slice(0, 80)}”`;
    case "delete_dm_message":
      return `删除了与「${action.peerName}」私信中的一条消息`;
    case "delete_dm_thread":
      return `删除了与「${action.peerName}」的私信会话`;
    case "send_fan_group_message":
      return `在粉丝群「${action.groupName}」发言：“${action.text.slice(0, 80)}”`;
    case "leave_fan_group":
      return `退出了粉丝群「${action.groupName}」`;
    case "dissolve_fan_group":
      return `解散了粉丝群「${action.groupName}」`;
    case "toggle_follow":
      return `${action.following ? "关注" : "取消关注"}了「${action.targetName}」`;
    case "toggle_block":
      return `${action.blocked ? "拉黑" : "取消拉黑"}了「${action.targetName}」`;
    case "update_note_permissions":
      return `修改了笔记《${action.title || "无题"}》的权限（${action.summary}）`;
    default:
      return "操作了小红书内容";
  }
}

export function CheckPhoneXiaohongshuPage({
  character,
  onBack,
}: CheckPhoneXiaohongshuPageProps) {
  const [refreshTick, setRefreshTick] = useState(0);
  // 严格优先锁定该角色显式绑定用户，避免前台切换主用户时角色手机小红书串到其他用户世界
  const observerOwnerUserId = useMemo(() => {
    void refreshTick;
    return resolveStrictCharacterBoundUserId(character.id, "chat") || resolveCurrentXhsOwnerUserId();
  }, [character.id, refreshTick]);
  const worldviewId = useMemo(
    () => resolveXhsWorldviewIdForOwner(observerOwnerUserId),
    [observerOwnerUserId],
  );
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [legacySnapshot, setLegacySnapshot] = useState<CheckPhoneSnapshot<CheckPhoneXiaohongshuPayload> | null>(null);
  const [legacyModalOpen, setLegacyModalOpen] = useState(false);

  // 会话级留痕控制：若本会话内发生过任何实质写操作，则不再写入纯翻看留痕；否则在退出/卸载时最多记 1 条笼统翻看留痕
  const sessionKeyRef = useRef<string>(`${character.id}_${Date.now().toString(36)}`);
  const hasProxyActionRef = useRef(false);
  const enteredReadyAppRef = useRef(false);

  const worldConfig = useMemo(() => {
    void refreshTick;
    return loadXhsWorldConfig(worldviewId);
  }, [worldviewId, refreshTick]);

  const isExcluded = worldConfig.excludedCharacterIds.includes(character.id);

  const charAccounts = useMemo(() => {
    void refreshTick;
    return listCharacterAccountsInWorld(worldviewId, character.id);
  }, [worldviewId, character.id, refreshTick]);

  const hasAccount = charAccounts.length > 0;
  const isReadyToRenderApp = !isExcluded && hasAccount;

  const charProfileTask = useXhsBgTask(xhsBgCharProfileKey(observerOwnerUserId, character.id));
  const aiGeneratingProfile = charProfileTask?.status === "running";

  const perspective = useMemo<XhsActorPerspective>(
    () => ({
      kind: "character",
      characterId: character.id,
      worldviewId,
      observerOwnerUserId,
    }),
    [character.id, worldviewId, observerOwnerUserId],
  );

  // 订阅世界池、角色私有桶与绑定配置刷新，确保建档/加世界/改绑定后自动同步
  useEffect(() => {
    const onUpdated = () => setRefreshTick(t => t + 1);
    window.addEventListener(XHS_V2_UPDATED_EVENT, onUpdated);
    window.addEventListener("settings-bindings-updated", onUpdated);
    window.addEventListener("user-identities-updated", onUpdated);
    return () => {
      window.removeEventListener(XHS_V2_UPDATED_EVENT, onUpdated);
      window.removeEventListener("settings-bindings-updated", onUpdated);
      window.removeEventListener("user-identities-updated", onUpdated);
    };
  }, []);

  // 读取该角色是否存在历史旧版静态快照（仅用于顶部 ⋯ 菜单挂出只读回顾入口）
  useEffect(() => {
    let active = true;
    void loadPhoneSnapshot<CheckPhoneXiaohongshuPayload>(character.id, "xiaohongshu")
      .then((snap) => {
        if (!active) return;
        const hasAnyLegacy = Boolean(
          snap?.payload
          && (
            (snap.payload.notes && snap.payload.notes.length > 0)
            || (snap.payload.threads && snap.payload.threads.length > 0)
            || Boolean(snap.payload.profile?.nickname)
          ),
        );
        setLegacySnapshot(hasAnyLegacy ? snap : null);
      })
      .catch(() => {
        if (active) setLegacySnapshot(null);
      });
    return () => {
      active = false;
    };
  }, [character.id]);

  // 标记已真实进入角色小红书界面
  useEffect(() => {
    if (isReadyToRenderApp) {
      enteredReadyAppRef.current = true;
    }
  }, [isReadyToRenderApp]);

  // 角色切换或离开页面时：若进入过小红书但未做任何实质代操作，仅记录 1 条笼统翻看留痕（严禁提及隐藏马甲）
  useEffect(() => {
    const charId = character.id;
    const sessionKey = `${charId}_${Date.now().toString(36)}`;
    sessionKeyRef.current = sessionKey;
    hasProxyActionRef.current = false;
    enteredReadyAppRef.current = false;
    return () => {
      if (enteredReadyAppRef.current && !hasProxyActionRef.current) {
        recordCheckPhoneXiaohongshuPeekEvent(charId, sessionKey);
      }
    };
  }, [character.id]);

  const showNotice = useCallback((msg: string) => {
    setNoticeText(msg);
  }, []);

  useEffect(() => {
    if (!noticeText) return;
    const timer = window.setTimeout(() => setNoticeText(null), 2600);
    return () => window.clearTimeout(timer);
  }, [noticeText]);

  const handleProxyAction = useCallback(
    (action: XhsProxyActionEvent) => {
      hasProxyActionRef.current = true;
      const summary = formatProxyActionSummary(action);
      recordCheckPhoneXiaohongshuProxyAction(character.id, summary);
    },
    [character.id],
  );

  const handleIncludeInWorld = useCallback(() => {
    setCharacterParticipationInXhsWorld(worldviewId, character.id, true);
    setRefreshTick(t => t + 1);
    showNotice(`已将 ${character.name} 加入当前世界「${worldConfig.name}」`);
  }, [worldviewId, character.id, character.name, worldConfig.name, showNotice]);

  const handleCreateBasicAccount = useCallback(() => {
    const res = ensureBasicCharacterAccountInWorld({
      character,
      worldviewId,
      observerOwnerUserId,
    });
    setRefreshTick(t => t + 1);
    showNotice(res.created ? `已为 ${character.name} 建立小红书基础号` : "已进入小红书");
  }, [character, worldviewId, observerOwnerUserId, showNotice]);

  const handleGenerateAiProfile = useCallback(async () => {
    if (aiGeneratingProfile) return;
    try {
      await startXhsCharProfileTask({
        ownerUserId: observerOwnerUserId,
        characterId: character.id,
        characterName: character.name,
      });
      setRefreshTick(t => t + 1);
      showNotice(`${character.name} 的小红书档案已生成`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "生成小红书档案失败";
      showNotice(msg);
    }
  }, [aiGeneratingProfile, observerOwnerUserId, character.id, character.name, showNotice]);

  const extraHeaderMenuAction = useMemo(() => {
    if (!legacySnapshot) return undefined;
    return {
      label: "查看历史旧快照（只读）",
      subLabel: "旧版存档",
      onClick: () => setLegacyModalOpen(true),
    };
  }, [legacySnapshot]);

  // ── 边界态 1：角色在当前世界排除名单中 ──
  if (isExcluded) {
    return (
      <section className="cp-xhs-gate-shell" aria-label="小红书世界隔离态">
        <header className="cp-xhs-gate-header">
          <button type="button" className="cp-float-back" onClick={onBack} aria-label="返回查手机桌面">
            <ChevronLeft size={24} strokeWidth={2} />
          </button>
          <strong>小红书</strong>
          <span className="cp-xhs-gate-header-spacer" aria-hidden="true" />
        </header>
        <div className="cp-xhs-gate-body">
          <div className="cp-xhs-gate-card">
            <div className="cp-xhs-gate-icon">
              <Globe2 size={28} strokeWidth={1.8} />
            </div>
            <h3>{character.name} 尚未加入当前世界</h3>
            <p>
              当前小红书生态处于「{worldConfig.name}」，{character.name} 目前在排除名单中。
              未加入前不会在共享世界池中出现或产生互动。
            </p>
            <div className="cp-xhs-gate-actions">
              <button type="button" className="cp-xhs-gate-btn is-primary" onClick={handleIncludeInWorld}>
                <UserPlus size={16} />
                <span>一键将 TA 加入当前世界</span>
              </button>
              {legacySnapshot ? (
                <button
                  type="button"
                  className="cp-xhs-gate-btn is-ghost"
                  onClick={() => setLegacyModalOpen(true)}
                >
                  <History size={15} />
                  <span>查看历史旧快照（只读）</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
        {legacyModalOpen && legacySnapshot ? (
          <LegacySnapshotReadonlyModal
            character={character}
            snapshot={legacySnapshot}
            onClose={() => setLegacyModalOpen(false)}
          />
        ) : null}
        {noticeText ? <div className="cp-xhs-gate-toast" role="status">{noticeText}</div> : null}
      </section>
    );
  }

  // ── 边界态 2：角色在当前世界尚未建档 ──
  if (!hasAccount) {
    return (
      <section className="cp-xhs-gate-shell" aria-label="小红书建档引导">
        <header className="cp-xhs-gate-header">
          <button type="button" className="cp-float-back" onClick={onBack} aria-label="返回查手机桌面">
            <ChevronLeft size={24} strokeWidth={2} />
          </button>
          <strong>小红书</strong>
          <span className="cp-xhs-gate-header-spacer" aria-hidden="true" />
        </header>
        <div className="cp-xhs-gate-body">
          <div className="cp-xhs-gate-card">
            <div className="cp-xhs-gate-avatar">
              {character.avatar ? (
                <img src={character.avatar} alt={character.name} />
              ) : (
                <span>{character.name.slice(0, 1)}</span>
              )}
            </div>
            <h3>{character.name} 还没有小红书档案</h3>
            <p>
              当前世界「{worldConfig.name}」里还没有检测到 {character.name} 的账号。
              你可以让 AI 按人设与世界观生成完整档案（含大号与可能存在的马甲），或直接用角色卡快速建号。
            </p>
            <div className="cp-xhs-gate-actions">
              <button
                type="button"
                className="cp-xhs-gate-btn is-primary"
                onClick={() => void handleGenerateAiProfile()}
                disabled={aiGeneratingProfile}
              >
                {aiGeneratingProfile ? (
                  <>
                    <Loader2 size={16} className="cp-spin" />
                    <span>正在按世界观生成档案...</span>
                  </>
                ) : (
                  <>
                    <Sparkles size={16} />
                    <span>AI 生成完整档案（含大号/马甲）</span>
                  </>
                )}
              </button>
              <button
                type="button"
                className="cp-xhs-gate-btn is-secondary"
                onClick={handleCreateBasicAccount}
                disabled={aiGeneratingProfile}
              >
                <UserPlus size={16} />
                <span>用角色卡资料快速建立基础号</span>
              </button>
              {legacySnapshot ? (
                <button
                  type="button"
                  className="cp-xhs-gate-btn is-ghost"
                  onClick={() => setLegacyModalOpen(true)}
                >
                  <History size={15} />
                  <span>查看历史旧快照（只读）</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
        {legacyModalOpen && legacySnapshot ? (
          <LegacySnapshotReadonlyModal
            character={character}
            snapshot={legacySnapshot}
            onClose={() => setLegacyModalOpen(false)}
          />
        ) : null}
        {noticeText ? <div className="cp-xhs-gate-toast" role="status">{noticeText}</div> : null}
      </section>
    );
  }

  // ── 正常态：直接复用视角化 XiaohongshuApp ──
  return (
    <div className="cp-xhs-embedded-host">
      <XiaohongshuApp
        perspective={perspective}
        embedded="checkphone"
        onClose={onBack}
        onNotice={showNotice}
        onProxyAction={handleProxyAction}
        extraHeaderMenuAction={extraHeaderMenuAction}
      />
      {legacyModalOpen && legacySnapshot ? (
        <LegacySnapshotReadonlyModal
          character={character}
          snapshot={legacySnapshot}
          onClose={() => setLegacyModalOpen(false)}
        />
      ) : null}
      {noticeText ? <div className="cp-xhs-gate-toast" role="status">{noticeText}</div> : null}
    </div>
  );
}

function LegacySnapshotReadonlyModal({
  character,
  snapshot,
  onClose,
}: {
  character: Character;
  snapshot: CheckPhoneSnapshot<CheckPhoneXiaohongshuPayload>;
  onClose: () => void;
}) {
  const payload = snapshot.payload;
  const notes = payload?.notes ?? [];
  const threads = payload?.threads ?? [];

  return (
    <div className="cp-xhs-legacy-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="历史旧快照只读回顾">
      <section className="cp-xhs-legacy-sheet" onClick={e => e.stopPropagation()}>
        <header className="cp-xhs-legacy-head">
          <div>
            <strong>历史旧快照（只读）</strong>
            <span>{character.name} · 旧版静态存档</span>
          </div>
          <button type="button" className="cp-xhs-legacy-close" onClick={onClose} aria-label="关闭">
            <X size={18} />
          </button>
        </header>
        <div className="cp-xhs-legacy-body">
          {payload?.profile ? (
            <div className="cp-xhs-legacy-profile">
              <strong>{payload.profile.nickname || character.name}</strong>
              {payload.profile.handle ? <span>小红书号：{payload.profile.handle}</span> : null}
              {payload.profile.signature ? <p>{payload.profile.signature}</p> : null}
            </div>
          ) : null}

          <div className="cp-xhs-legacy-section">
            <h4>旧版笔记（{notes.length}）</h4>
            {notes.length === 0 ? (
              <p className="cp-xhs-legacy-empty">无旧版笔记记录</p>
            ) : (
              notes.map(note => (
                <article key={note.id} className="cp-xhs-legacy-item">
                  <strong>
                    <CheckPhoneBilingualText text={note.title || "无题"} tone="xiaohongshu" collapseBilingualTranslation />
                  </strong>
                  <p>
                    <CheckPhoneBilingualText text={note.body || ""} tone="xiaohongshu" collapseBilingualTranslation />
                  </p>
                  <small>{note.authorName} · 赞 {note.likeCount} · 评 {note.commentCount}</small>
                </article>
              ))
            )}
          </div>

          <div className="cp-xhs-legacy-section">
            <h4>旧版私信（{threads.length}）</h4>
            {threads.length === 0 ? (
              <p className="cp-xhs-legacy-empty">无旧版私信记录</p>
            ) : (
              threads.map(thread => (
                <article key={thread.id} className="cp-xhs-legacy-item">
                  <strong>{thread.name}</strong>
                  {thread.messages.slice(-4).map(msg => (
                    <p key={msg.id}>
                      <em>{msg.direction === "outgoing" ? "TA：" : `${thread.name}：`}</em>
                      <CheckPhoneBilingualText text={msg.text} tone="xiaohongshu" collapseBilingualTranslation />
                    </p>
                  ))}
                </article>
              ))
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
