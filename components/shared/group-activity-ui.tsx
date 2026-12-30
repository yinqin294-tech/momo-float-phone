"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  BarChart3,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  EyeOff,
  ListOrdered,
  Lock,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import {
  GROUP_ACTIVITY_UPDATED_EVENT,
  castGroupPollVote,
  closeGroupChain,
  closeGroupPoll,
  getGroupChainById,
  getGroupPollById,
  isGroupPollEnded,
  upsertGroupChainEntry,
  type GroupActivityActorKind,
  type GroupChainRecord,
  type GroupPollRecord,
} from "@/lib/group-activity";

export type GroupActivityActorInfo = {
  actorId: string;
  actorName: string;
  actorAvatar?: string;
  actorKind: GroupActivityActorKind;
};

export type GroupActivityAvatarResolver = (actor: GroupActivityActorInfo) => string;

function renderAvatarCircle(src: string | undefined, name: string, className: string) {
  const initial = (name || "?").trim().slice(0, 1).toUpperCase();
  if (src) {
    return (
      <span className={className}>
        <img src={src} alt="" decoding="async" />
      </span>
    );
  }
  return <span className={className}>{initial}</span>;
}

function formatDeadlineLabel(deadlineAt?: string): string {
  if (!deadlineAt) return "";
  const d = new Date(deadlineAt);
  if (Number.isNaN(d.getTime())) return "";
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (d.toDateString() === now.toDateString()) {
    return `今天 ${hh}:${mm} 截止`;
  }
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${m}/${day} ${hh}:${mm} 截止`;
}

// ── 1. 发起群接龙弹窗 ───────────────────────────────────────────────────────

export type CreateGroupChainPayload = {
  title: string;
  description?: string;
  exampleItem?: string;
  includeCreatorFirstEntry: boolean;
};

export function CreateGroupChainModal({
  themeVariant = "chat",
  onSubmit,
  onClose,
}: {
  themeVariant?: "chat" | "xhs";
  onSubmit: (payload: CreateGroupChainPayload) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [exampleItem, setExampleItem] = useState("");
  const [includeFirst, setIncludeFirst] = useState(true);

  const canSubmit = title.trim().length > 0;

  const modalNode = (
    <div
      className="ga-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="发起群接龙"
      onClick={onClose}
    >
      <div
        className={`ga-modal-dialog ${themeVariant === "xhs" ? "is-xhs" : ""}`}
        onClick={e => e.stopPropagation()}
      >
        <header className="ga-modal-head">
          <strong>
            <ListOrdered size={17} />
            发起群接龙
          </strong>
          <button type="button" className="ga-modal-close" onClick={onClose} aria-label="关闭">
            <X size={15} />
          </button>
        </header>

        <div className="ga-modal-body">
          <div className="ga-field">
            <label className="ga-field-label">接龙主题（必填）</label>
            <input
              autoFocus
              className="ga-input"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="例如：周五聚餐点菜接龙 / 深夜熬夜签到"
              maxLength={60}
            />
          </div>

          <div className="ga-field">
            <label className="ga-field-label">补充说明（可选）</label>
            <textarea
              className="ga-textarea"
              value={description}
              onChange={e => setDescription(e.target.value)}
              placeholder="写明格式要求、时间或备注，群成员和角色都会读懂"
              maxLength={200}
            />
          </div>

          <div className="ga-field">
            <label className="ga-field-label">第 1 条示例（可选）</label>
            <input
              className="ga-input"
              value={exampleItem}
              onChange={e => setExampleItem(e.target.value)}
              placeholder="例如：毛肚 + 冰粉，微辣"
              maxLength={120}
            />
          </div>

          {exampleItem.trim() ? (
            <label className="ga-checkbox-row">
              <input
                type="checkbox"
                checked={includeFirst}
                onChange={e => setIncludeFirst(e.target.checked)}
              />
              <span>顺便把第 1 条示例直接记为我的接龙条目</span>
            </label>
          ) : null}
        </div>

        <footer className="ga-modal-foot">
          <button type="button" className="ga-btn-ghost" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="ga-btn-primary"
            disabled={!canSubmit}
            onClick={() => {
              if (!canSubmit) return;
              onSubmit({
                title: title.trim(),
                description: description.trim() || undefined,
                exampleItem: exampleItem.trim() || undefined,
                includeCreatorFirstEntry: Boolean(exampleItem.trim() && includeFirst),
              });
            }}
          >
            发起接龙
          </button>
        </footer>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}

// ── 2. 发起群投票弹窗 ───────────────────────────────────────────────────────

export type CreateGroupPollPayload = {
  title: string;
  options: string[];
  multiSelect: boolean;
  anonymous: boolean;
  deadlineAt?: string;
};

type DeadlinePreset = "none" | "30m" | "2h" | "24h";

export function CreateGroupPollModal({
  themeVariant = "chat",
  onSubmit,
  onClose,
}: {
  themeVariant?: "chat" | "xhs";
  onSubmit: (payload: CreateGroupPollPayload) => void;
  onClose: () => void;
}) {
  const [title, setTitle] = useState("");
  const [options, setOptions] = useState<string[]>(["", ""]);
  const [multiSelect, setMultiSelect] = useState(false);
  const [anonymous, setAnonymous] = useState(false);
  const [deadlinePreset, setDeadlinePreset] = useState<DeadlinePreset>("none");

  const validOptions = options.map(o => o.trim()).filter(Boolean);
  const canSubmit = title.trim().length > 0 && validOptions.length >= 2;

  function resolveDeadlineIso(): string | undefined {
    const now = Date.now();
    if (deadlinePreset === "30m") return new Date(now + 30 * 60_000).toISOString();
    if (deadlinePreset === "2h") return new Date(now + 2 * 60 * 60_000).toISOString();
    if (deadlinePreset === "24h") return new Date(now + 24 * 60 * 60_000).toISOString();
    return undefined;
  }

  const modalNode = (
    <div
      className="ga-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="发起群投票"
      onClick={onClose}
    >
      <div
        className={`ga-modal-dialog ${themeVariant === "xhs" ? "is-xhs" : ""}`}
        onClick={e => e.stopPropagation()}
      >
        <header className="ga-modal-head">
          <strong>
            <BarChart3 size={17} />
            发起群投票
          </strong>
          <button type="button" className="ga-modal-close" onClick={onClose} aria-label="关闭">
            <X size={15} />
          </button>
        </header>

        <div className="ga-modal-body">
          <div className="ga-field">
            <label className="ga-field-label">投票标题（必填）</label>
            <input
              autoFocus
              className="ga-input"
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="例如：周末去哪儿玩？/ 下次直播想看什么主题？"
              maxLength={80}
            />
          </div>

          <div className="ga-field">
            <label className="ga-field-label">
              <span>投票选项（2~6 项）</span>
              <span>{validOptions.length}/6</span>
            </label>
            {options.map((opt, idx) => (
              <div key={idx} className="ga-option-edit-row">
                <span className="ga-option-idx">{idx + 1}</span>
                <input
                  className="ga-input"
                  value={opt}
                  onChange={e => {
                    const next = [...options];
                    next[idx] = e.target.value;
                    setOptions(next);
                  }}
                  placeholder={`选项 ${idx + 1}`}
                  maxLength={60}
                />
                {options.length > 2 ? (
                  <button
                    type="button"
                    className="ga-icon-del"
                    aria-label="删除选项"
                    onClick={() => setOptions(prev => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={14} />
                  </button>
                ) : null}
              </div>
            ))}
            {options.length < 6 ? (
              <button
                type="button"
                className="ga-btn-ghost"
                onClick={() => setOptions(prev => [...prev, ""])}
              >
                <Plus size={14} />
                添加选项
              </button>
            ) : null}
          </div>

          <div className="ga-field">
            <label className="ga-field-label">选择模式</label>
            <div className="ga-seg-grid">
              <button
                type="button"
                className={`ga-seg-btn ${!multiSelect ? "is-active" : ""}`}
                onClick={() => setMultiSelect(false)}
              >
                单选
              </button>
              <button
                type="button"
                className={`ga-seg-btn ${multiSelect ? "is-active" : ""}`}
                onClick={() => setMultiSelect(true)}
              >
                多选
              </button>
            </div>
          </div>

          <div className="ga-field">
            <label className="ga-field-label">投票公开度</label>
            <div className="ga-seg-grid">
              <button
                type="button"
                className={`ga-seg-btn ${!anonymous ? "is-active" : ""}`}
                onClick={() => setAnonymous(false)}
              >
                公开票选人
              </button>
              <button
                type="button"
                className={`ga-seg-btn ${anonymous ? "is-active" : ""}`}
                onClick={() => setAnonymous(true)}
              >
                匿名投票
              </button>
            </div>
          </div>

          <div className="ga-field">
            <label className="ga-field-label">截止时间（也可随时手动结束）</label>
            <div className="ga-seg-grid is-4">
              {([
                { id: "none", label: "不限时" },
                { id: "30m", label: "30分钟" },
                { id: "2h", label: "2小时" },
                { id: "24h", label: "24小时" },
              ] as const).map(item => (
                <button
                  key={item.id}
                  type="button"
                  className={`ga-seg-btn ${deadlinePreset === item.id ? "is-active" : ""}`}
                  onClick={() => setDeadlinePreset(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <footer className="ga-modal-foot">
          <button type="button" className="ga-btn-ghost" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="ga-btn-primary"
            disabled={!canSubmit}
            onClick={() => {
              if (!canSubmit) return;
              onSubmit({
                title: title.trim(),
                options: validOptions,
                multiSelect,
                anonymous,
                deadlineAt: resolveDeadlineIso(),
              });
            }}
          >
            发起投票
          </button>
        </footer>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}

// ── 3. 消息流内拟真「群接龙」卡片 ──────────────────────────────────────────

export function GroupChainCard({
  ownerUserId,
  chainId,
  fallbackChain,
  currentActor,
  resolveParticipantAvatar,
  themeVariant = "chat",
  disabled = false,
  onChanged,
  onNotice,
}: {
  ownerUserId?: string | null;
  chainId?: string;
  fallbackChain?: GroupChainRecord;
  currentActor: GroupActivityActorInfo;
  resolveParticipantAvatar?: GroupActivityAvatarResolver;
  themeVariant?: "chat" | "xhs";
  disabled?: boolean;
  onChanged?: (updated: GroupChainRecord) => void;
  onNotice?: (message: string) => void;
}) {
  const effectiveId = chainId || fallbackChain?.id || "";
  const [rev, setRev] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [expandedAll, setExpandedAll] = useState(false);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ activityId?: string; activityKind?: string }>).detail;
      if (!detail?.activityId || detail.activityId === effectiveId) {
        setRev(v => v + 1);
      }
    };
    window.addEventListener(GROUP_ACTIVITY_UPDATED_EVENT, handler);
    return () => window.removeEventListener(GROUP_ACTIVITY_UPDATED_EVENT, handler);
  }, [effectiveId]);

  const chain = useMemo(() => {
    void rev;
    return (effectiveId ? getGroupChainById(ownerUserId, effectiveId) : null) ?? fallbackChain ?? null;
  }, [ownerUserId, effectiveId, fallbackChain, rev]);

  if (!chain) {
    return (
      <div className={`ga-card ${themeVariant === "xhs" ? "is-xhs" : ""}`} onClick={e => e.stopPropagation()}>
        <div className="ga-card-body">
          <div className="ga-chain-empty">接龙内容不可用</div>
        </div>
      </div>
    );
  }

  const isClosed = chain.status === "closed";
  const myEntry = chain.entries.find(e => e.actorId === currentActor.actorId);
  const isCreator = chain.creatorId === currentActor.actorId;
  const visibleEntries = expandedAll || chain.entries.length <= 6 ? chain.entries : chain.entries.slice(0, 6);
  const hiddenCount = Math.max(0, chain.entries.length - visibleEntries.length);

  function openEditor() {
    if (disabled || isClosed) return;
    setDraft(myEntry?.content || "");
    setEditing(true);
  }

  function handleSubmitEntry() {
    if (!chain || disabled || isClosed) return;
    const text = draft.trim();
    if (!text) {
      onNotice?.("请先输入接龙内容");
      return;
    }
    const res = upsertGroupChainEntry({
      ownerUserId: chain.ownerUserId || ownerUserId,
      chainId: chain.id,
      actorId: currentActor.actorId,
      actorName: currentActor.actorName,
      actorAvatar: currentActor.actorAvatar,
      actorKind: currentActor.actorKind,
      content: text,
    });
    if (!res.ok || !res.chain) {
      onNotice?.(res.error || "参与接龙失败");
      return;
    }
    setEditing(false);
    setDraft("");
    setRev(v => v + 1);
    onChanged?.(res.chain);
    onNotice?.(res.updatedExisting ? "已更新你的接龙内容" : "已参与接龙");
  }

  function handleCloseChain() {
    if (!chain || isClosed) return;
    const updated = closeGroupChain(chain.ownerUserId || ownerUserId, chain.id);
    if (updated) {
      setEditing(false);
      setRev(v => v + 1);
      onChanged?.(updated);
      onNotice?.("已结束该群接龙");
    }
  }

  return (
    <div
      className={`ga-card ${themeVariant === "xhs" ? "is-xhs" : ""}`}
      onClick={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()}
    >
      <div className="ga-card-head">
        <span className="ga-card-kind">
          <ListOrdered size={14} />
          群接龙
        </span>
        <div className="ga-card-badges">
          <span className={`ga-pill ${isClosed ? "is-closed" : ""}`}>
            {isClosed ? "已结束" : `${chain.entries.length} 人参与`}
          </span>
        </div>
      </div>

      <div className="ga-card-body">
        <h4 className="ga-card-title">{chain.title}</h4>
        {chain.description ? <p className="ga-card-desc">{chain.description}</p> : null}
        {chain.exampleItem && chain.entries.length === 0 ? (
          <div className="ga-card-meta-row">
            <span>示例：{chain.exampleItem}</span>
          </div>
        ) : null}

        <div className="ga-chain-list">
          {chain.entries.length === 0 ? (
            <div className="ga-chain-empty">暂无接龙，点击下方抢占第 1 位</div>
          ) : (
            visibleEntries.map((entry, idx) => {
              const isMine = entry.actorId === currentActor.actorId;
              const avatarUrl = resolveParticipantAvatar
                ? resolveParticipantAvatar({
                    actorId: entry.actorId,
                    actorName: entry.actorName,
                    actorAvatar: entry.actorAvatar,
                    actorKind: entry.actorKind,
                  })
                : entry.actorAvatar;
              return (
                <div
                  key={entry.id}
                  className={`ga-chain-row ${isMine ? "is-mine" : ""}`}
                  onClick={() => {
                    if (isMine && !isClosed && !disabled) openEditor();
                  }}
                >
                  <span className="ga-chain-num">{idx + 1}.</span>
                  {renderAvatarCircle(avatarUrl, entry.actorName, "ga-chain-avatar")}
                  <div className="ga-chain-copy">
                    <span className="ga-chain-actor">
                      {entry.actorName}
                      {isMine ? <em>我</em> : null}
                    </span>
                    <span className="ga-chain-text">{entry.content}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {hiddenCount > 0 ? (
          <button
            type="button"
            className="ga-link-btn"
            onClick={() => setExpandedAll(true)}
          >
            <ChevronDown size={13} />
            展开其余 {hiddenCount} 条接龙
          </button>
        ) : chain.entries.length > 6 && expandedAll ? (
          <button
            type="button"
            className="ga-link-btn"
            onClick={() => setExpandedAll(false)}
          >
            <ChevronUp size={13} />
            收起部分条目
          </button>
        ) : null}

        {editing && !isClosed ? (
          <div className="ga-inline-form">
            <input
              autoFocus
              className="ga-inline-input"
              value={draft}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleSubmitEntry();
                }
              }}
              placeholder={chain.exampleItem ? `示例：${chain.exampleItem}` : "输入你的接龙内容..."}
              maxLength={160}
            />
            <div className="ga-inline-form-btns">
              <button
                type="button"
                className="ga-btn-ghost"
                onClick={() => setEditing(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="ga-btn-primary"
                disabled={!draft.trim()}
                onClick={handleSubmitEntry}
              >
                {myEntry ? "保存修改" : `提交第 ${chain.entries.length + 1} 条`}
              </button>
            </div>
          </div>
        ) : null}

        {!isClosed && !disabled && !editing ? (
          <div className="ga-card-foot">
            <button type="button" className="ga-btn-primary" onClick={openEditor}>
              {myEntry ? "修改我的接龙" : "参与接龙"}
            </button>
            {isCreator ? (
              <button type="button" className="ga-btn-ghost" onClick={handleCloseChain}>
                结束
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ── 4. 消息流内实时「群投票」卡片 ──────────────────────────────────────────

export function GroupPollCard({
  ownerUserId,
  pollId,
  fallbackPoll,
  currentActor,
  resolveParticipantAvatar,
  themeVariant = "chat",
  disabled = false,
  onChanged,
  onNotice,
}: {
  ownerUserId?: string | null;
  pollId?: string;
  fallbackPoll?: GroupPollRecord;
  currentActor: GroupActivityActorInfo;
  resolveParticipantAvatar?: GroupActivityAvatarResolver;
  themeVariant?: "chat" | "xhs";
  disabled?: boolean;
  onChanged?: (updated: GroupPollRecord) => void;
  onNotice?: (message: string) => void;
}) {
  const effectiveId = pollId || fallbackPoll?.id || "";
  const [rev, setRev] = useState(0);
  const [draftMultiIndices, setDraftMultiIndices] = useState<number[] | null>(null);
  const [showVotersDetail, setShowVotersDetail] = useState(false);

  useEffect(() => {
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ activityId?: string; activityKind?: string }>).detail;
      if (!detail?.activityId || detail.activityId === effectiveId) {
        setRev(v => v + 1);
      }
    };
    window.addEventListener(GROUP_ACTIVITY_UPDATED_EVENT, handler);
    return () => window.removeEventListener(GROUP_ACTIVITY_UPDATED_EVENT, handler);
  }, [effectiveId]);

  const poll = useMemo(() => {
    void rev;
    return (effectiveId ? getGroupPollById(ownerUserId, effectiveId) : null) ?? fallbackPoll ?? null;
  }, [ownerUserId, effectiveId, fallbackPoll, rev]);

  if (!poll) {
    return (
      <div className={`ga-card ${themeVariant === "xhs" ? "is-xhs" : ""}`} onClick={e => e.stopPropagation()}>
        <div className="ga-card-body">
          <div className="ga-chain-empty">投票内容不可用</div>
        </div>
      </div>
    );
  }

  const ended = isGroupPollEnded(poll);
  const isCreator = poll.creatorId === currentActor.actorId;
  const totalVotes = poll.options.reduce((sum, opt) => sum + opt.voters.length, 0);
  const uniqueVoters = new Set(poll.options.flatMap(opt => opt.voters.map(v => v.actorId))).size;
  const myCommittedIndices = poll.options
    .filter(opt => opt.voters.some(v => v.actorId === currentActor.actorId))
    .map(opt => opt.index);
  const activeSelectedIndices = poll.multiSelect && draftMultiIndices !== null
    ? draftMultiIndices
    : myCommittedIndices;
  const hasUnsavedMultiChange =
    poll.multiSelect
    && draftMultiIndices !== null
    && (draftMultiIndices.length !== myCommittedIndices.length
      || draftMultiIndices.some(i => !myCommittedIndices.includes(i)));

  function submitVote(indices: number[]) {
    if (!poll || disabled || ended) return;
    const res = castGroupPollVote({
      ownerUserId: poll.ownerUserId || ownerUserId,
      pollId: poll.id,
      actorId: currentActor.actorId,
      actorName: currentActor.actorName,
      actorAvatar: currentActor.actorAvatar,
      actorKind: currentActor.actorKind,
      optionIndices: indices,
    });
    if (!res.ok || !res.poll) {
      onNotice?.(res.error || "投票失败");
      return;
    }
    setDraftMultiIndices(null);
    setRev(v => v + 1);
    onChanged?.(res.poll);
    if (res.changed) {
      onNotice?.(myCommittedIndices.length > 0 ? "已更新你的投票" : "投票成功");
    }
  }

  function handleOptionClick(optionIndex: number) {
    if (disabled || ended) return;
    if (!poll?.multiSelect) {
      submitVote([optionIndex]);
      return;
    }
    const base = draftMultiIndices !== null ? draftMultiIndices : myCommittedIndices;
    const next = base.includes(optionIndex)
      ? base.filter(i => i !== optionIndex)
      : [...base, optionIndex].sort((a, b) => a - b);
    setDraftMultiIndices(next);
  }

  function handleClosePoll() {
    if (!poll || ended) return;
    const updated = closeGroupPoll(poll.ownerUserId || ownerUserId, poll.id);
    if (updated) {
      setDraftMultiIndices(null);
      setRev(v => v + 1);
      onChanged?.(updated);
      onNotice?.("已结束该群投票");
    }
  }

  const deadlineText = formatDeadlineLabel(poll.deadlineAt);

  return (
    <div
      className={`ga-card ${themeVariant === "xhs" ? "is-xhs" : ""}`}
      onClick={e => e.stopPropagation()}
      onPointerDown={e => e.stopPropagation()}
    >
      <div className="ga-card-head">
        <span className="ga-card-kind">
          <BarChart3 size={14} />
          群投票
        </span>
        <div className="ga-card-badges">
          <span className="ga-pill is-muted">{poll.multiSelect ? "多选" : "单选"}</span>
          <span className={`ga-pill ${ended ? "is-closed" : ""}`}>
            {ended ? "已截止" : `${uniqueVoters} 人已投`}
          </span>
        </div>
      </div>

      <div className="ga-card-body">
        <h4 className="ga-card-title">{poll.title}</h4>

        <div className="ga-card-meta-row">
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            {poll.anonymous ? <EyeOff size={11} /> : <Eye size={11} />}
            {poll.anonymous ? "匿名投票" : "公开票选人"}
            <span>· 共 {totalVotes} 票</span>
          </span>
          {deadlineText ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
              <Clock size={11} />
              {ended ? "已截止" : deadlineText}
            </span>
          ) : null}
        </div>

        <div className="ga-poll-options">
          {poll.options.map((opt) => {
            const count = opt.voters.length;
            const pct = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
            const isSelected = activeSelectedIndices.includes(opt.index);
            return (
              <button
                key={opt.id}
                type="button"
                disabled={disabled || ended}
                className={`ga-poll-option ${isSelected ? "is-selected" : ""}`}
                onClick={() => handleOptionClick(opt.index)}
              >
                <div className="ga-poll-option-bar" style={{ width: `${pct}%` }} />
                <div className="ga-poll-option-top">
                  <span className="ga-poll-option-left">
                    <span className={`ga-poll-check ${poll.multiSelect ? "is-multi" : ""}`}>
                      {isSelected ? <Check size={11} strokeWidth={3} /> : null}
                    </span>
                    <span className="ga-poll-option-label">
                      {opt.index}. {opt.label}
                    </span>
                  </span>
                  <span className="ga-poll-option-stat">
                    {count}票 · {pct}%
                  </span>
                </div>

                {!poll.anonymous && count > 0 ? (
                  <div className="ga-poll-voters-mini">
                    <span className="ga-poll-avatar-stack">
                      {opt.voters.slice(0, 4).map((voter) => {
                        const av = resolveParticipantAvatar
                          ? resolveParticipantAvatar({
                              actorId: voter.actorId,
                              actorName: voter.actorName,
                              actorAvatar: voter.actorAvatar,
                              actorKind: voter.actorKind,
                            })
                          : voter.actorAvatar;
                        return (
                          <span key={voter.actorId} className="ga-poll-mini-av" title={voter.actorName}>
                            {av ? <img src={av} alt="" decoding="async" /> : voter.actorName.slice(0, 1)}
                          </span>
                        );
                      })}
                    </span>
                    <span className="ga-poll-voter-names">
                      {opt.voters.slice(0, 3).map(v => v.actorName).join("、")}
                      {opt.voters.length > 3 ? ` 等${opt.voters.length}人` : ""}
                    </span>
                  </div>
                ) : null}
              </button>
            );
          })}
        </div>

        {!poll.anonymous && totalVotes > 0 ? (
          <>
            <button
              type="button"
              className="ga-link-btn"
              onClick={() => setShowVotersDetail(prev => !prev)}
            >
              {showVotersDetail ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              {showVotersDetail ? "收起投票明细" : "查看谁投了哪项"}
            </button>
            {showVotersDetail ? (
              <div className="ga-poll-detail-box">
                {poll.options.map((opt) => (
                  <div key={opt.id} className="ga-poll-detail-group">
                    <span className="ga-poll-detail-title">
                      {opt.index}. {opt.label}（{opt.voters.length} 票）
                    </span>
                    {opt.voters.length === 0 ? (
                      <span className="ga-poll-voter-names">暂无人投票</span>
                    ) : (
                      <div className="ga-poll-detail-chips">
                        {opt.voters.map((voter) => {
                          const av = resolveParticipantAvatar
                            ? resolveParticipantAvatar({
                                actorId: voter.actorId,
                                actorName: voter.actorName,
                                actorAvatar: voter.actorAvatar,
                                actorKind: voter.actorKind,
                              })
                            : voter.actorAvatar;
                          return (
                            <span key={voter.actorId} className="ga-poll-detail-chip">
                              {av ? (
                                <img src={av} alt="" decoding="async" />
                              ) : (
                                <span className="ga-chip-fallback">{voter.actorName.slice(0, 1)}</span>
                              )}
                              <span>{voter.actorName}</span>
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : poll.anonymous ? (
          <div className="ga-card-meta-row">
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Lock size={11} />
              匿名投票已隐藏所有票选人身份
            </span>
          </div>
        ) : null}

        {!ended && !disabled ? (
          <div className="ga-card-foot">
            {poll.multiSelect && hasUnsavedMultiChange ? (
              <button
                type="button"
                className="ga-btn-primary"
                disabled={!draftMultiIndices || draftMultiIndices.length === 0}
                onClick={() => draftMultiIndices && submitVote(draftMultiIndices)}
              >
                {myCommittedIndices.length > 0 ? "更新投票" : "确认投票"}
              </button>
            ) : null}
            {isCreator ? (
              <button type="button" className="ga-btn-ghost" onClick={handleClosePoll}>
                结束投票
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
