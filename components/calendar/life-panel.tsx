"use client";

import { useState } from "react";
import {
  Activity,
  Check,
  ChevronLeft,
  Compass,
  Link2,
  MapPin,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import { Input } from "../ui/form";
import type { CalendarConfig } from "@/lib/calendar-storage";
import { getRealCalendarDayContext } from "@/lib/calendar-china";
import { formatIsoDate } from "@/lib/calendar-utils";
import type { CharacterLifeState, LifeCommitmentKind } from "@/lib/life-engine-types";
import {
  applyMoodDecay,
  formatAvailabilityLabel,
  isSchoolBreakEffectiveForCharacter,
  recoverFromUnreachableNow,
  removeLifeCommitment,
  resolveEffectiveCurrentStatus,
  saveCharacterLifeState,
  updatePlacePoolTag,
  upsertLifeCommitment,
} from "@/lib/life-engine-storage";

const MOOD_AXES: Array<{ key: keyof ReturnType<typeof applyMoodDecay>; label: string; neg: string; pos: string }> = [
  { key: "pleasure", label: "愉悦度", neg: "低落", pos: "舒展" },
  { key: "energy", label: "活力", neg: "疲惫", pos: "充沛" },
  { key: "stability", label: "安定度", neg: "焦灼", pos: "踏实" },
  { key: "connection", label: "连接感", neg: "疏离", pos: "亲近" },
];

const WEALTH_LABELS: Record<CharacterLifeState["profile"]["wealthTier"], string> = {
  tight: "拮据精打细算",
  modest: "普通节俭",
  comfortable: "小康宽裕",
  affluent: "富裕讲究",
  wealthy: "优渥顶级",
};

const COMMITMENT_KIND_LABELS: Record<LifeCommitmentKind, string> = {
  once: "一次性约定",
  habit: "长期习惯/目标",
  restraint: "在意用户的克制",
};

function formatLastSync(iso: string | null): string {
  if (!iso) return "尚未补全";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "尚未补全";
  const now = new Date();
  const diffMin = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60_000));
  if (diffMin < 1) return "刚刚同步";
  if (diffMin < 60) return `${diffMin}分钟前`;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (formatIsoDate(d) === formatIsoDate(now)) return `今天 ${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

export function CalendarLifeStatusBar({
  characterName,
  state,
  linkedToApps,
  syncing,
  onSyncNow,
  onOpenDrawer,
  onToggleLink,
}: {
  characterName: string;
  state: CharacterLifeState;
  linkedToApps: boolean;
  syncing: boolean;
  onSyncNow: () => void;
  onOpenDrawer: () => void;
  onToggleLink: () => void;
}) {
  const { status } = resolveEffectiveCurrentStatus(state);
  const availability = status?.availability ?? "available";

  return (
    <div className="calendar-life-bar">
      <button type="button" className="calendar-life-bar-main" onClick={onOpenDrawer}>
        <i className="calendar-life-dot" data-availability={status ? availability : "idle"} aria-hidden="true" />
        <div className="calendar-life-bar-copy">
          <strong>
            {status
              ? `${status.emoji ? `${status.emoji} ` : ""}${status.activity}${status.location ? ` · ${status.location}` : ""}`
              : `${characterName} · 点右侧补全到现在`}
          </strong>
          <span>
            {status ? `${formatAvailabilityLabel(availability)} · ` : ""}
            {state.ongoingEvent?.status === "active"
              ? `⚡ ${state.ongoingEvent.title}`
              : state.mood.description || formatLastSync(state.lastSimulatedAt)}
          </span>
        </div>
      </button>

      <div className="calendar-life-bar-actions">
        <button
          type="button"
          className="calendar-mini-btn calendar-life-link-chip"
          data-variant={linkedToApps ? "primary" : "ghost"}
          onClick={onToggleLink}
          title={linkedToApps ? "已联动日程到聊天/朋友圈/日记/剧情等所有 APP，点击关闭" : "已关闭联动，其他 APP 不会读取日历日程"}
        >
          <Link2 size={12} />
          {linkedToApps ? "已联动" : "未联动"}
        </button>
        <button
          type="button"
          className="calendar-mini-btn"
          data-variant="primary"
          disabled={syncing}
          onClick={onSyncNow}
          title="仅回顾补全从上次记录到现在，不预告未来"
        >
          <RefreshCw size={12} className={syncing ? "animate-spin" : undefined} />
          {syncing ? "补全中" : "补全"}
        </button>
        <button
          type="button"
          className="calendar-mini-btn"
          data-variant="ghost"
          onClick={onOpenDrawer}
          aria-label="打开生活档案"
        >
          <SlidersHorizontal size={12} />
          档案
        </button>
      </div>
    </div>
  );
}

export function CalendarLifeDrawer({
  characterName,
  state,
  config,
  syncing,
  onChangeState,
  onChangeConfig,
  onSyncNow,
  onClose,
  onNotice,
}: {
  characterName: string;
  state: CharacterLifeState;
  config: CalendarConfig;
  syncing: boolean;
  onChangeState: (next: CharacterLifeState) => void;
  onChangeConfig: (next: CalendarConfig) => void;
  onSyncNow: () => void;
  onClose: () => void;
  onNotice?: (text: string) => void;
}) {
  const [newPlace, setNewPlace] = useState("");
  const [newCommitKind, setNewCommitKind] = useState<LifeCommitmentKind>("once");
  const [newCommitTitle, setNewCommitTitle] = useState("");
  const [newCommitDate, setNewCommitDate] = useState("");

  const { status } = resolveEffectiveCurrentStatus(state);
  const axes = applyMoodDecay(state.mood);
  const todayIso = formatIsoDate(new Date());
  const dayCtx = getRealCalendarDayContext(todayIso, {
    includeSchoolBreak: isSchoolBreakEffectiveForCharacter(state),
    schoolBreakRange: state.profile.schoolBreakRange,
  });

  const commitState = (updater: (cur: CharacterLifeState) => CharacterLifeState) => {
    const saved = saveCharacterLifeState(updater(state));
    onChangeState(saved);
  };

  const handleAddPlace = () => {
    const name = newPlace.trim();
    if (!name) return;
    const saved = updatePlacePoolTag(state.characterId, { type: "add", name });
    onChangeState(saved);
    setNewPlace("");
    onNotice?.(`已添加常去地点「${name}」`);
  };

  const handleAddCommitment = () => {
    const title = newCommitTitle.trim();
    if (!title) return;
    const saved = upsertLifeCommitment(state.characterId, {
      kind: newCommitKind,
      title,
      targetDate: newCommitKind === "once" && newCommitDate ? newCommitDate : undefined,
    });
    onChangeState(saved);
    setNewCommitTitle("");
    setNewCommitDate("");
    onNotice?.("已记录到生活档案");
  };

  return (
    <div className="modal-overlay calendar-edit-modal-overlay" onClick={onClose}>
      <div className="calendar-edit-modal calendar-life-modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header" data-ui="modal-header">
          <button onClick={onClose} className="modal-header-btn modal-header-btn-muted" aria-label="返回">
            <ChevronLeft size={18} />
          </button>
          <span className="modal-header-title">{characterName} · 真实生活档案</span>
          <button
            type="button"
            disabled={syncing}
            onClick={onSyncNow}
            className="modal-header-btn modal-header-btn-action"
            aria-label="补全到现在"
            title="补全到现在（只回顾不预告未来）"
          >
            <RefreshCw size={16} className={syncing ? "animate-spin" : undefined} />
          </button>
        </div>

        <div className="modal-body hide-scrollbar flex flex-col gap-3 pb-10" data-ui="modal-body">
          {/* 1. 跨 APP 联动与运行开关 */}
          <div className="calendar-life-card">
            <div className="calendar-life-card-title">
              <Link2 size={14} />
              联动与运行开关
            </div>

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={config.linkCalendarToApps !== false ? "true" : undefined}
              onClick={() => {
                const next = { ...config, linkCalendarToApps: config.linkCalendarToApps === false };
                onChangeConfig(next);
                onNotice?.(next.linkCalendarToApps ? "已开启日历与其他 APP 联动" : "已关闭日历联动，其他 APP 不再读取日程");
              }}
            >
              <div>
                <strong>联动日程（日历）到其他 APP</strong>
                <span>开启后聊天、朋友圈、日记、剧情、小红书、访谈等都会感知角色此刻状态与已发生生活轨迹</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={config.lifeEngineAutoSync !== false ? "true" : undefined}
              onClick={() => {
                const next = { ...config, lifeEngineAutoSync: config.lifeEngineAutoSync === false };
                onChangeConfig(next);
              }}
            >
              <div>
                <strong>懒加载自动回顾补全</strong>
                <span>进入角色日历或私聊且距上次同步 ≥ 60 分钟时自动补全到现在</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={state.enabled ? "true" : undefined}
              onClick={() => commitState(cur => ({ ...cur, enabled: !cur.enabled }))}
            >
              <div>
                <strong>启用 {characterName} 的生活轨迹引擎</strong>
                <span>仅回顾已发生时段，永不预告未来；上次同步：{formatLastSync(state.lastSimulatedAt)}</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={state.blockReplyWhenUnreachable ? "true" : undefined}
              onClick={() => commitState(cur => ({ ...cur, blockReplyWhenUnreachable: !cur.blockReplyWhenUnreachable }))}
            >
              <div>
                <strong>不可触达时暂缓聊天回复</strong>
                <span>角色在开会/睡觉/无信号时先记下消息，恢复后带着「刚才在忙没看到」语境回复（聊天里可随时跳过等待）</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>
          </div>

          {/* 2. 此刻状态 & 四轴心情 */}
          <div className="calendar-life-card">
            <div className="calendar-life-card-title">
              <Activity size={14} />
              此刻状态与四轴心情
            </div>
            {status ? (
              <div className="calendar-life-status-box">
                <div className="calendar-life-status-head">
                  <i className="calendar-life-dot" data-availability={status.availability} />
                  <strong>{status.emoji ? `${status.emoji} ` : ""}{status.activity}</strong>
                  <span>{formatAvailabilityLabel(status.availability)}</span>
                </div>
                <div className="calendar-life-status-sub">
                  {status.location ? `@${status.location}` : "地点未定"}
                  {status.reason && status.reason !== status.activity ? ` · ${status.reason}` : ""}
                </div>
                {status.availability === "unreachable" ? (
                  <button
                    type="button"
                    className="calendar-mini-btn"
                    data-variant="primary"
                    style={{ alignSelf: "flex-start", marginTop: "4px" }}
                    onClick={() => {
                      const updated = recoverFromUnreachableNow(state.characterId);
                      onChangeState(updated);
                      onNotice?.("已将状态恢复为在线可聊");
                    }}
                  >
                    立刻恢复可触达
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="calendar-life-empty">点击右上角刷新按钮，即可根据人设与现实日历回顾补全到此刻。</div>
            )}

            <div className="calendar-life-mood-desc">{state.mood.description}</div>
            <div className="calendar-life-mood-grid">
              {MOOD_AXES.map(axis => {
                const val = axes[axis.key];
                const pct = Math.max(0, Math.min(100, (val + 100) / 2));
                return (
                  <div key={axis.key} className="calendar-life-mood-row">
                    <span className="calendar-life-mood-label">{axis.label}</span>
                    <div className="calendar-life-mood-track">
                      <i className="calendar-life-mood-mid" aria-hidden="true" />
                      <i
                        className="calendar-life-mood-fill"
                        data-sign={val >= 0 ? "pos" : "neg"}
                        style={{
                          left: val >= 0 ? "50%" : `${pct}%`,
                          width: `${Math.abs(val) / 2}%`,
                        }}
                      />
                    </div>
                    <span className="calendar-life-mood-val">{val > 0 ? `+${val}` : val}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 3. 进行中的突发事件拖尾 */}
          {state.ongoingEvent && state.ongoingEvent.status === "active" ? (
            <div className="calendar-life-card calendar-life-card-event">
              <div className="calendar-life-card-title">
                <Zap size={14} />
                进行中的突发事件（下次补全将优先延续）
              </div>
              <div className="calendar-life-event-title">{state.ongoingEvent.title}</div>
              <div className="calendar-life-event-body">{state.ongoingEvent.summary}</div>
              <div className="calendar-life-event-thread">悬念/待续：{state.ongoingEvent.pendingThread}</div>
              <button
                type="button"
                className="calendar-mini-btn"
                data-variant="ghost"
                style={{ alignSelf: "flex-start" }}
                onClick={() => {
                  commitState(cur => ({ ...cur, ongoingEvent: null }));
                  onNotice?.("已手动结束该事件拖尾");
                }}
              >
                标记已解决
              </button>
            </div>
          ) : null}

          {/* 4. 现实日历、寒暑假与生活底色 */}
          <div className="calendar-life-card">
            <div className="calendar-life-card-title">
              <Compass size={14} />
              现实日历与生活底色
            </div>
            <div className="calendar-life-realday">今日现实日历：{dayCtx.summaryText}</div>
            {state.profile.inferred ? (
              <div className="calendar-life-profile-note">
                <div><strong>AI 推导身份：</strong>{state.profile.roleSummary || "未定"}（{WEALTH_LABELS[state.profile.wealthTier]}）</div>
                {state.profile.rhythmHint ? <div><strong>作息倾向：</strong>{state.profile.rhythmHint}</div> : null}
              </div>
            ) : (
              <div className="calendar-life-empty">首次补全时 AI 会自动读人设推导职业、作息倾向与经济层级，无需手动填写参数。</div>
            )}

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={state.profile.cohabiting ? "true" : undefined}
              onClick={() => commitState(cur => ({
                ...cur,
                profile: { ...cur.profile, cohabiting: !cur.profile.cohabiting },
              }))}
            >
              <div>
                <strong>与用户同居</strong>
                <span>开启后居家时段用户自然作为生活环境的一部分出现</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>

            <div className="calendar-life-segment-wrap">
              <span className="menu-desc">寒暑假影响（学生/教师等）</span>
              <div className="calendar-period-care-lead-row">
                {([
                  ["auto", "按人设自动"],
                  ["on", "适用寒暑假"],
                  ["off", "不受影响"],
                ] as const).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className="calendar-period-care-lead"
                    data-active={state.profile.schoolBreakMode === mode ? "true" : undefined}
                    onClick={() => commitState(cur => ({
                      ...cur,
                      profile: { ...cur.profile, schoolBreakMode: mode },
                    }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* 5. 地点标签池 */}
          <div className="calendar-life-card">
            <div className="calendar-life-card-title">
              <MapPin size={14} />
              地点标签库（纯文字，按权重轮换）
            </div>

            {state.temporaryTrip ? (
              <div className="calendar-life-trip-box">
                <div>
                  <strong>临时出行池（Tier {state.temporaryTrip.tier}）：{state.temporaryTrip.destination}</strong>
                  <span>{state.temporaryTrip.reason}{state.temporaryTrip.expectedReturnDate ? ` · 预计 ${state.temporaryTrip.expectedReturnDate} 返程` : ""}</span>
                </div>
                <button
                  type="button"
                  className="calendar-mini-btn"
                  data-variant="ghost"
                  onClick={() => {
                    commitState(cur => ({ ...cur, temporaryTrip: null }));
                    onNotice?.("已结束临时出行，切回日常常去地点池");
                  }}
                >
                  结束出行
                </button>
              </div>
            ) : null}

            <div className="calendar-life-tags">
              {state.placePool.length > 0 ? state.placePool.map(place => (
                <span key={place.name} className="calendar-life-tag">
                  <span>{place.name}</span>
                  <em>×{place.visitCount}</em>
                  <button
                    type="button"
                    aria-label={`移除 ${place.name}`}
                    onClick={() => onChangeState(updatePlacePoolTag(state.characterId, { type: "remove", name: place.name }))}
                  >
                    ×
                  </button>
                </span>
              )) : (
                <span className="calendar-life-empty">首次补全后会自动生成角色常去地点池，也可手动添加。</span>
              )}
            </div>

            <div className="calendar-life-inline-form">
              <Input
                value={newPlace}
                onChange={e => setNewPlace(e.target.value)}
                placeholder="手动添加常去地点标签（如：楼下猫咖）"
                onKeyDown={e => { if (e.key === "Enter") handleAddPlace(); }}
              />
              <button type="button" className="calendar-mini-btn" data-variant="primary" onClick={handleAddPlace}>
                <Plus size={13} />
                添加
              </button>
            </div>

            {state.dislikedPlaces.length > 0 ? (
              <div className="calendar-life-disliked">
                <span>已拉黑（不再主动去）：</span>
                {state.dislikedPlaces.map(name => (
                  <button
                    key={name}
                    type="button"
                    className="calendar-life-disliked-chip"
                    onClick={() => onChangeState(updatePlacePoolTag(state.characterId, { type: "undislike", name }))}
                    title="点击取消拉黑"
                  >
                    {name} ×
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {/* 6. 约定、长期习惯与克制 */}
          <div className="calendar-life-card">
            <div className="calendar-life-card-title">
              <Sparkles size={14} />
              挂在心上的约定、习惯与克制
            </div>

            {state.commitments.length > 0 ? (
              <div className="calendar-life-commit-list">
                {state.commitments.map(item => (
                  <div key={item.id} className="calendar-life-commit-item" data-done={item.status === "completed" ? "true" : undefined}>
                    <div className="calendar-life-commit-copy">
                      <div className="calendar-life-commit-head">
                        <span className="calendar-life-commit-badge" data-kind={item.kind}>
                          {COMMITMENT_KIND_LABELS[item.kind]}
                        </span>
                        <strong>{item.title}</strong>
                        {item.targetDate ? <em>{item.targetDate}</em> : null}
                      </div>
                      {item.lastFrictionNote ? (
                        <div className="calendar-life-commit-friction">痕迹：{item.lastFrictionNote}</div>
                      ) : null}
                    </div>
                    <div className="calendar-life-commit-ops">
                      <button
                        type="button"
                        className="calendar-menstrual-modal-delete"
                        title={item.status === "completed" ? "重新激活" : "标记完成"}
                        onClick={() => {
                          const saved = upsertLifeCommitment(state.characterId, {
                            id: item.id,
                            kind: item.kind,
                            title: item.title,
                            status: item.status === "completed" ? "active" : "completed",
                          });
                          onChangeState(saved);
                        }}
                      >
                        <Check size={14} />
                      </button>
                      <button
                        type="button"
                        className="calendar-menstrual-modal-delete"
                        title="删除"
                        onClick={() => onChangeState(removeLifeCommitment(state.characterId, item.id))}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="calendar-life-empty">聊天中达成的约定、长期目标或因在意你而克制的事会自动沉淀在这里，也可以手动添加。</div>
            )}

            <div className="calendar-period-care-lead-row">
              {(["once", "habit", "restraint"] as const).map(kind => (
                <button
                  key={kind}
                  type="button"
                  className="calendar-period-care-lead"
                  data-active={newCommitKind === kind ? "true" : undefined}
                  onClick={() => setNewCommitKind(kind)}
                >
                  {COMMITMENT_KIND_LABELS[kind]}
                </button>
              ))}
            </div>
            <div className="calendar-life-inline-form">
              <Input
                value={newCommitTitle}
                onChange={e => setNewCommitTitle(e.target.value)}
                placeholder={
                  newCommitKind === "restraint"
                    ? "例：用户不喜欢闻烟味，尽量少抽烟"
                    : newCommitKind === "habit"
                      ? "例：尽量 12 点前睡 / 每周跑两次步"
                      : "例：周六一起去看展"
                }
                onKeyDown={e => { if (e.key === "Enter") handleAddCommitment(); }}
              />
              {newCommitKind === "once" ? (
                <Input
                  type="date"
                  value={newCommitDate}
                  onChange={e => setNewCommitDate(e.target.value)}
                  style={{ width: "124px", flex: "none" }}
                />
              ) : null}
              <button type="button" className="calendar-mini-btn" data-variant="primary" onClick={handleAddCommitment}>
                <Plus size={13} />
                记下
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
