"use client";

import { useState } from "react";
import {
  Activity,
  Brain,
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
  Trophy,
  Zap,
} from "lucide-react";
import { Input } from "../ui/form";
import { Avatar } from "../ui/primitives";
import { CalendarAutoScrollBox } from "./auto-scroll-box";
import { loadCharacters } from "@/lib/character-storage";
import {
  resolveSelectedAutoCharacterIds,
  type CalendarConfig,
} from "@/lib/calendar-storage";
import { getRealCalendarDayContext } from "@/lib/calendar-china";
import { formatIsoDate } from "@/lib/calendar-utils";
import type {
  CharacterLifeState,
  LifeCommitmentKind,
  LifeMilestoneCategory,
  LifeMilestoneTier,
} from "@/lib/life-engine-types";
import {
  applyMoodDecay,
  formatAvailabilityLabel,
  isSchoolBreakEffectiveForCharacter,
  recoverFromUnreachableNow,
  removeLifeCommitment,
  removeLifeMilestone,
  resolveEffectiveCurrentStatus,
  runLifeRoutinePruneNow,
  saveCharacterLifeState,
  updatePlacePoolTag,
  upsertLifeCommitment,
  upsertLifeMilestone,
} from "@/lib/life-engine-storage";
import { promoteLifeEventToNativeMemory } from "@/lib/life-memory-bridge";
import { getFacingMapContextForLifeEngine, syncCalendarLocationsToFacingMap } from "@/lib/facing-calendar-map-bridge";
import {
  addOrUpdateLifeImprint,
  removeLifeImprint,
  resolveEffectiveSuddenEventConfig,
  ensureSuddenEventState,
} from "@/lib/sudden-event-engine";
import { getSuddenEventPresetPatch } from "@/lib/world-schedule-settings";
import type { SuddenEventIntensityPreset } from "@/lib/life-engine-types";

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

const MILESTONE_CATEGORY_META: Record<LifeMilestoneCategory, { label: string; emoji: string }> = {
  relationship: { label: "关系纪念", emoji: "💫" },
  growth: { label: "个人突破", emoji: "🏆" },
  habit: { label: "习惯克制", emoji: "🌿" },
  footprint: { label: "足迹探索", emoji: "🗺️" },
};

const MILESTONE_TIER_LABELS: Record<LifeMilestoneTier, string> = {
  moment: "纪念时刻",
  milestone: "珍贵里程碑",
  imprint: "人生印记",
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
  onOpenMilestones,
  onToggleLink,
}: {
  characterName: string;
  state: CharacterLifeState;
  linkedToApps: boolean;
  syncing: boolean;
  onSyncNow: () => void;
  onOpenDrawer: () => void;
  onOpenMilestones?: () => void;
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
        {onOpenMilestones ? (
          <button
            type="button"
            className="calendar-mini-btn"
            data-variant="ghost"
            onClick={onOpenMilestones}
            title="查看永久留存的里程碑成就墙"
            aria-label="里程碑成就墙"
          >
            <Trophy size={12} />
            {state.milestones.length > 0 ? state.milestones.length : "成就"}
          </button>
        ) : null}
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
  initialTab = "overview",
  syncing,
  onChangeState,
  onChangeConfig,
  onPlansChanged,
  onSyncNow,
  onClose,
  onNotice,
}: {
  characterName: string;
  state: CharacterLifeState;
  config: CalendarConfig;
  initialTab?: "overview" | "milestones";
  syncing: boolean;
  onChangeState: (next: CharacterLifeState) => void;
  onChangeConfig: (next: CalendarConfig) => void;
  onPlansChanged?: () => void;
  onSyncNow: () => void;
  onClose: () => void;
  onNotice?: (text: string) => void;
}) {
  const [activeTab, setActiveTab] = useState<"overview" | "milestones">(initialTab);
  const [msFilter, setMsFilter] = useState<"all" | LifeMilestoneCategory>("all");
  const [newPlace, setNewPlace] = useState("");
  const [newCommitKind, setNewCommitKind] = useState<LifeCommitmentKind>("once");
  const [newCommitTitle, setNewCommitTitle] = useState("");
  const [newCommitDate, setNewCommitDate] = useState("");
  const [msCategory, setMsCategory] = useState<LifeMilestoneCategory>("relationship");
  const [msTier, setMsTier] = useState<LifeMilestoneTier>("milestone");
  const [msTitle, setMsTitle] = useState("");
  const [msDate, setMsDate] = useState(() => formatIsoDate(new Date()));
  const [msSummary, setMsSummary] = useState("");
  const [msQuote, setMsQuote] = useState("");
  const [msSyncToMemory, setMsSyncToMemory] = useState(true);
  const [savingMs, setSavingMs] = useState(false);
  const [newImprintText, setNewImprintText] = useState("");
  const [editingImprintId, setEditingImprintId] = useState<string | null>(null);
  const [editingImprintText, setEditingImprintText] = useState("");

  const effectiveSuddenCfg = resolveEffectiveSuddenEventConfig(state.characterId);
  const suddenState = ensureSuddenEventState(state, effectiveSuddenCfg, new Date());
  const imprints = state.lifeImprints ?? [];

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
    void syncCalendarLocationsToFacingMap(state.characterId, {
      locations: [{ name, note: "手动添加的常去地点" }],
    }).then(res => {
      if (res.triggeredForeignRegions.length > 0) {
        onNotice?.(`已添加「${name}」，正在后台为「${res.triggeredForeignRegions.join("、")}」生成国外面对面地图`);
      } else if (res.addedLocalPlaces.length > 0 || res.addedForeignPlaces.length > 0) {
        onNotice?.(`已添加「${name}」并同步到面对面地图`);
      } else {
        onNotice?.(`已添加常去地点「${name}」`);
      }
    }).catch(() => {
      onNotice?.(`已添加常去地点「${name}」`);
    });
  };

  const facingMapSummary = getFacingMapContextForLifeEngine(state.characterId);
  const handleSyncPoolToFacingMap = () => {
    void syncCalendarLocationsToFacingMap(state.characterId, {
      locations: state.placePool.map(p => ({ name: p.name, tier: p.tier, note: p.note })),
      temporaryTrip: state.temporaryTrip,
    }).then(res => {
      const added = res.addedLocalPlaces.length + res.addedForeignPlaces.length;
      if (res.triggeredForeignRegions.length > 0) {
        onNotice?.(`已同步 ${added} 个地点，并正在后台生成国外地图：${res.triggeredForeignRegions.join("、")}`);
      } else if (added > 0) {
        onNotice?.(`已将 ${added} 个新地点同步至面对面地图`);
      } else {
        onNotice?.("当前所有日程地点均已在面对面地图中");
      }
    }).catch(() => {
      onNotice?.("同步到面对面地图失败，请稍后重试");
    });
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

  const handleManualPrune = () => {
    const res = runLifeRoutinePruneNow(state.characterId);
    onChangeState(res.state);
    onPlansChanged?.();
    onNotice?.(res.removedCount > 0 ? `已清理 ${res.removedCount} 条 7 天前的日常小事，释放存储空间` : "暂无满 7 天可清理的日常小事");
  };

  const handleAddMilestone = async () => {
    const title = msTitle.trim();
    const summary = msSummary.trim();
    if (!title || !summary || savingMs) {
      if (!title || !summary) onNotice?.("请填写里程碑标题和纪念经过");
      return;
    }
    setSavingMs(true);
    try {
      let promoted: "long_term" | "core" | undefined;
      if (msSyncToMemory) {
        const res = await promoteLifeEventToNativeMemory({
          characterId: state.characterId,
          title: `里程碑：${title}`,
          summary: `${summary}${msQuote.trim() ? `（${characterName}：“${msQuote.trim()}”）` : ""}`,
          date: msDate || todayIso,
          importance: msTier === "imprint" ? 0.92 : msTier === "milestone" ? 0.78 : 0.68,
          forceType: msTier === "imprint" ? "core" : "long_term",
          sourceKey: `milestone:${msDate || todayIso}:${title}`,
          category: `milestone_${msCategory}`,
        });
        if (res.promoted) promoted = res.promoted;
      }
      const saved = upsertLifeMilestone(state.characterId, {
        title,
        category: msCategory,
        tier: msTier,
        emoji: MILESTONE_CATEGORY_META[msCategory].emoji,
        date: msDate || todayIso,
        summary,
        characterQuote: msQuote.trim() || undefined,
        memoryPromoted: promoted,
        source: "manual",
      });
      onChangeState(saved);
      setMsTitle("");
      setMsSummary("");
      setMsQuote("");
      onNotice?.(promoted ? `已刻录里程碑并同步至${promoted === "core" ? "核心记忆" : "长期记忆"}` : "已刻录到里程碑成就墙");
    } finally {
      setSavingMs(false);
    }
  };

  const filteredMilestones = msFilter === "all"
    ? state.milestones
    : state.milestones.filter(m => m.category === msFilter);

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

        <div className="calendar-life-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "overview"}
            className="calendar-life-tab"
            data-active={activeTab === "overview" ? "true" : undefined}
            onClick={() => setActiveTab("overview")}
          >
            <SlidersHorizontal size={13} />
            此刻与记忆设定
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "milestones"}
            className="calendar-life-tab"
            data-active={activeTab === "milestones" ? "true" : undefined}
            onClick={() => setActiveTab("milestones")}
          >
            <Trophy size={13} />
            里程碑成就墙 ({state.milestones.length})
          </button>
        </div>

        <div className="modal-body hide-scrollbar flex flex-col gap-3 pb-10" data-ui="modal-body">
          {activeTab === "milestones" ? (
            <>
              <div className="calendar-life-card">
                <div className="calendar-life-card-title">
                  <Trophy size={14} />
                  {characterName} 的里程碑成就墙（永久留存，不随日常遗忘清理）
                </div>
                <div className="calendar-life-ms-filters">
                  <button
                    type="button"
                    className="calendar-life-ms-filter"
                    data-active={msFilter === "all" ? "true" : undefined}
                    onClick={() => setMsFilter("all")}
                  >
                    全部 ({state.milestones.length})
                  </button>
                  {(Object.keys(MILESTONE_CATEGORY_META) as LifeMilestoneCategory[]).map(cat => {
                    const count = state.milestones.filter(m => m.category === cat).length;
                    return (
                      <button
                        key={cat}
                        type="button"
                        className="calendar-life-ms-filter"
                        data-active={msFilter === cat ? "true" : undefined}
                        onClick={() => setMsFilter(cat)}
                      >
                        {MILESTONE_CATEGORY_META[cat].emoji} {MILESTONE_CATEGORY_META[cat].label} ({count})
                      </button>
                    );
                  })}
                </div>

                {filteredMilestones.length > 0 ? (
                  <div className="calendar-life-ms-list">
                    {filteredMilestones.map(ms => (
                      <div key={ms.id} className="calendar-life-ms-card" data-tier={ms.tier}>
                        <div className="calendar-life-ms-head">
                          <span className="calendar-life-ms-emoji">{ms.emoji}</span>
                          <div className="calendar-life-ms-meta">
                            <strong>{ms.title}</strong>
                            <span>
                              {ms.date} · {MILESTONE_CATEGORY_META[ms.category].label} · {MILESTONE_TIER_LABELS[ms.tier]}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="calendar-menstrual-modal-delete"
                            title="删除该里程碑"
                            onClick={() => {
                              onChangeState(removeLifeMilestone(state.characterId, ms.id));
                              onNotice?.("已删除里程碑");
                            }}
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                        <div className="calendar-life-ms-summary">{ms.summary}</div>
                        {ms.characterQuote ? (
                          <blockquote className="calendar-life-ms-quote">“{ms.characterQuote}”</blockquote>
                        ) : null}
                        {ms.memoryPromoted ? (
                          <div className="calendar-life-ms-foot">
                            <span className="calendar-life-avail-badge" data-memory={ms.memoryPromoted}>
                              {ms.memoryPromoted === "core" ? "💎 已入核心记忆" : "🧠 已入长期记忆"}
                            </span>
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="calendar-life-empty">
                    还没有解锁的里程碑。当角色经历真正重要的人生突破、关系纪念、习惯克制或难忘旅途时，AI 会克制地为你解锁徽章；你也可以在下方手动刻录一枚。
                  </div>
                )}
              </div>

              <div className="calendar-life-card">
                <div className="calendar-life-card-title">
                  <Plus size={14} />
                  手动刻录新里程碑
                </div>
                <div className="calendar-life-ms-filters">
                  {(Object.keys(MILESTONE_CATEGORY_META) as LifeMilestoneCategory[]).map(cat => (
                    <button
                      key={cat}
                      type="button"
                      className="calendar-life-ms-filter"
                      data-active={msCategory === cat ? "true" : undefined}
                      onClick={() => setMsCategory(cat)}
                    >
                      {MILESTONE_CATEGORY_META[cat].emoji} {MILESTONE_CATEGORY_META[cat].label}
                    </button>
                  ))}
                </div>
                <div className="calendar-period-care-lead-row">
                  {(["moment", "milestone", "imprint"] as const).map(tier => (
                    <button
                      key={tier}
                      type="button"
                      className="calendar-period-care-lead"
                      data-active={msTier === tier ? "true" : undefined}
                      onClick={() => setMsTier(tier)}
                    >
                      {MILESTONE_TIER_LABELS[tier]}
                    </button>
                  ))}
                </div>
                <div className="calendar-life-inline-form">
                  <Input
                    value={msTitle}
                    onChange={e => setMsTitle(e.target.value)}
                    placeholder="徽章标题（如：一起度过第一个跨年）"
                  />
                  <Input
                    type="date"
                    value={msDate}
                    onChange={e => setMsDate(e.target.value)}
                    style={{ width: "128px", flex: "none" }}
                  />
                </div>
                <Input
                  value={msSummary}
                  onChange={e => setMsSummary(e.target.value)}
                  placeholder="简要记录发生经过（将同步展示与沉淀记忆）"
                />
                <Input
                  value={msQuote}
                  onChange={e => setMsQuote(e.target.value)}
                  placeholder="可选：角色当时的一句纪念语"
                />
                <button
                  type="button"
                  className="calendar-life-toggle-row"
                  data-active={msSyncToMemory ? "true" : undefined}
                  onClick={() => setMsSyncToMemory(v => !v)}
                >
                  <div>
                    <strong>同步沉淀至原生记忆库</strong>
                    <span>「人生印记」写入核心记忆，「珍贵里程碑 / 纪念时刻」写入长期记忆</span>
                  </div>
                  <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                    <span className="calendar-menstrual-pill-switch-thumb" />
                  </span>
                </button>
                <button
                  type="button"
                  disabled={savingMs}
                  className="calendar-block-btn"
                  data-variant="primary"
                  onClick={() => { void handleAddMilestone(); }}
                >
                  {savingMs ? "刻录中…" : "刻录到成就墙"}
                </button>
              </div>
            </>
          ) : (
            <>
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

            {(() => {
              const allChars = loadCharacters();
              const allIds = allChars.map(c => c.id);
              const selectedLifeIds = resolveSelectedAutoCharacterIds(config.lifeEngineAutoSyncCharacterIds, allIds);
              const selectedWeeklyIds = resolveSelectedAutoCharacterIds(config.autoGenerateCharacterIds, allIds);
              const toggleLifeChar = (cid: string) => {
                const set = new Set(selectedLifeIds);
                if (set.has(cid)) set.delete(cid);
                else set.add(cid);
                onChangeConfig({ ...config, lifeEngineAutoSyncCharacterIds: Array.from(set) });
              };
              const toggleWeeklyChar = (cid: string) => {
                const set = new Set(selectedWeeklyIds);
                if (set.has(cid)) set.delete(cid);
                else set.add(cid);
                onChangeConfig({ ...config, autoGenerateCharacterIds: Array.from(set) });
              };
              return (
                <>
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
                      <strong>新版：日程自动生成 / 懒加载补全</strong>
                      <span>
                        {config.lifeEngineAutoSync !== false
                          ? `已选 ${selectedLifeIds.length}/${allChars.length} 位角色（进入日历或私聊 ≥ 60 分钟自动补全）`
                          : "已关闭自动回顾补全"}
                      </span>
                    </div>
                    <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                      <span className="calendar-menstrual-pill-switch-thumb" />
                    </span>
                  </button>

                  {config.lifeEngineAutoSync !== false && allChars.length > 0 && (
                    <div className="calendar-menstrual-care-body calendar-auto-panel-body" style={{ padding: "6px 4px 8px" }}>
                      <div className="calendar-auto-toolbar">
                        <span className="menu-desc">选择允许自动生成日程的角色</span>
                        <div className="calendar-auto-toolbar-actions">
                          <button
                            type="button"
                            className="calendar-mini-btn"
                            data-variant="ghost"
                            onClick={() => onChangeConfig({ ...config, lifeEngineAutoSyncCharacterIds: allIds })}
                          >全选</button>
                          <button
                            type="button"
                            className="calendar-mini-btn"
                            data-variant="ghost"
                            onClick={() => onChangeConfig({ ...config, lifeEngineAutoSyncCharacterIds: [state.characterId] })}
                          >仅当前</button>
                          <button
                            type="button"
                            className="calendar-mini-btn"
                            data-variant="ghost"
                            onClick={() => onChangeConfig({ ...config, lifeEngineAutoSyncCharacterIds: [] })}
                          >清空</button>
                        </div>
                      </div>
                      <CalendarAutoScrollBox
                        maxHeight={208}
                        contentClassName="calendar-period-care-avatars"
                        watchKey={allChars.length}
                        hintText="下滑查看更多角色"
                      >
                        {allChars.map(char => {
                          const active = selectedLifeIds.includes(char.id);
                          return (
                            <button
                              key={char.id}
                              type="button"
                              className="calendar-period-care-avatar"
                              data-active={active ? "true" : undefined}
                              onClick={() => toggleLifeChar(char.id)}
                            >
                              <Avatar src={char.avatar || undefined} name={char.name} size="md" />
                              <span>{char.name}</span>
                            </button>
                          );
                        })}
                      </CalendarAutoScrollBox>
                    </div>
                  )}

                  <button
                    type="button"
                    className="calendar-life-toggle-row"
                    data-active={config.autoGenerateEnabled ? "true" : undefined}
                    onClick={() => {
                      const nextEnabled = !config.autoGenerateEnabled;
                      onChangeConfig({
                        ...config,
                        autoGenerateEnabled: nextEnabled,
                        ...(nextEnabled && config.autoGenerateCharacterIds === undefined
                          ? { autoGenerateCharacterIds: [state.characterId] }
                          : {}),
                      });
                    }}
                  >
                    <div>
                      <strong>旧版：每周自动生成周日程</strong>
                      <span>
                        {config.autoGenerateEnabled
                          ? `已选 ${selectedWeeklyIds.length}/${allChars.length} 位角色（切到新一周空白时自动生成）`
                          : "关闭后不会自动生成旧版整周日程"}
                      </span>
                    </div>
                    <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                      <span className="calendar-menstrual-pill-switch-thumb" />
                    </span>
                  </button>

                  {config.autoGenerateEnabled && allChars.length > 0 && (
                    <div className="calendar-menstrual-care-body calendar-auto-panel-body" style={{ padding: "6px 4px 8px" }}>
                      <div className="calendar-auto-toolbar">
                        <span className="menu-desc">选择旧版每周自动生成的角色</span>
                        <div className="calendar-auto-toolbar-actions">
                          <button
                            type="button"
                            className="calendar-mini-btn"
                            data-variant="ghost"
                            onClick={() => onChangeConfig({ ...config, autoGenerateCharacterIds: allIds })}
                          >全选</button>
                          <button
                            type="button"
                            className="calendar-mini-btn"
                            data-variant="ghost"
                            onClick={() => onChangeConfig({ ...config, autoGenerateCharacterIds: [state.characterId] })}
                          >仅当前</button>
                          <button
                            type="button"
                            className="calendar-mini-btn"
                            data-variant="ghost"
                            onClick={() => onChangeConfig({ ...config, autoGenerateCharacterIds: [] })}
                          >清空</button>
                        </div>
                      </div>
                      <CalendarAutoScrollBox
                        maxHeight={208}
                        contentClassName="calendar-period-care-avatars"
                        watchKey={allChars.length}
                        hintText="下滑查看更多角色"
                      >
                        {allChars.map(char => {
                          const active = selectedWeeklyIds.includes(char.id);
                          return (
                            <button
                              key={char.id}
                              type="button"
                              className="calendar-period-care-avatar"
                              data-active={active ? "true" : undefined}
                              onClick={() => toggleWeeklyChar(char.id)}
                            >
                              <Avatar src={char.avatar || undefined} name={char.name} size="md" />
                              <span>{char.name}</span>
                            </button>
                          );
                        })}
                      </CalendarAutoScrollBox>
                    </div>
                  )}
                </>
              );
            })()}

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

          {/* 1.5 记忆沉淀与 7 天艾宾浩斯遗忘曲线 */}
          <div className="calendar-life-card">
            <div className="calendar-life-card-title">
              <Brain size={14} />
              记忆曲线与自动沉淀
            </div>

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={state.autoPromoteMajorToMemory !== false ? "true" : undefined}
              onClick={() => commitState(cur => ({ ...cur, autoPromoteMajorToMemory: cur.autoPromoteMajorToMemory === false }))}
            >
              <div>
                <strong>重大事项自动注入长期 / 核心记忆</strong>
                <span>重大事件与突发事件完结后自动总结沉淀进原生记忆库（重要度 ≥0.85 进核心记忆，0.65+ 进长期记忆）</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={state.autoForgetRoutineAfter7Days !== false ? "true" : undefined}
              onClick={() => commitState(cur => ({ ...cur, autoForgetRoutineAfter7Days: cur.autoForgetRoutineAfter7Days === false }))}
            >
              <div>
                <strong>日常小事 7 天记忆曲线自动清理</strong>
                <span>0-1天清晰 → 1-3天模糊 → 3-7天淡忘 → 满7天自动清理释放存储（手动日程、📌约定备忘与重大里程碑永不清理）</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>

            <div className="calendar-life-prune-row">
              <span>已累计自动清理 {state.prunedRoutineCount || 0} 条过期日常小事</span>
              <button type="button" className="calendar-mini-btn" data-variant="ghost" onClick={handleManualPrune}>
                立即清理 7 天前日常
              </button>
            </div>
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

          {/* 3.5 突发事件单角色节律、覆盖设置与人生烙印 */}
          <div className="calendar-life-card">
            <div className="calendar-life-card-title">
              <Zap size={14} />
              突发事件与人生烙印（不改人设卡）
            </div>

            <div className="calendar-life-prune-row">
              <span>
                当前节律：{suddenState.regime === "turbulent" ? "⚡ 动荡期（事情易成团）" : "🌿 平稳期（安静踏实）"}
              </span>
              <span>天生多事度：{(suddenState.troubleProneness || 1).toFixed(2)}x</span>
            </div>

            <div className="calendar-life-segment-wrap">
              <span className="menu-desc">调整该角色天生多事程度（0.4x 极平稳 ~ 1.8x 跌宕）</span>
              <input
                type="range"
                min={0.4}
                max={1.8}
                step={0.05}
                value={suddenState.troubleProneness || 1}
                onChange={e => {
                  const val = Number(e.target.value);
                  commitState(cur => ({
                    ...cur,
                    suddenEventState: {
                      ...ensureSuddenEventState(cur, effectiveSuddenCfg, new Date()),
                      troubleProneness: val,
                    },
                  }));
                }}
              />
            </div>

            <button
              type="button"
              className="calendar-life-toggle-row"
              data-active={state.suddenEventOverride?.useCustom ? "true" : undefined}
              onClick={() => {
                const nextUse = !state.suddenEventOverride?.useCustom;
                commitState(cur => ({
                  ...cur,
                  suddenEventOverride: {
                    useCustom: nextUse,
                    config: cur.suddenEventOverride?.config ?? { ...effectiveSuddenCfg },
                  },
                }));
              }}
            >
              <div>
                <strong>为 {characterName} 单独覆盖突发事件强度</strong>
                <span>开启后该角色使用独立强度档位，不跟随全局设置</span>
              </div>
              <span className="calendar-menstrual-pill-switch" aria-hidden="true">
                <span className="calendar-menstrual-pill-switch-thumb" />
              </span>
            </button>

            {state.suddenEventOverride?.useCustom ? (
              <div className="calendar-period-care-lead-row">
                {([
                  ["off", "关闭"],
                  ["calm", "平淡"],
                  ["realistic", "真实"],
                  ["dramatic", "跌宕"],
                ] as Array<[SuddenEventIntensityPreset, string]>).map(([preset, label]) => (
                  <button
                    key={preset}
                    type="button"
                    className="calendar-period-care-lead"
                    data-active={effectiveSuddenCfg.intensityPreset === preset ? "true" : undefined}
                    onClick={() => {
                      const patch = getSuddenEventPresetPatch(preset);
                      commitState(cur => ({
                        ...cur,
                        suddenEventOverride: {
                          useCustom: true,
                          config: { ...(cur.suddenEventOverride?.config ?? {}), ...patch },
                        },
                      }));
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="calendar-life-prune-row" style={{ marginTop: 4 }}>
              <strong>人生烙印（{imprints.length} / 5）</strong>
              <span>大事件后留下的行为/态度微调，可随时修改或删除</span>
            </div>

            {imprints.length > 0 ? (
              <div className="calendar-life-commit-list">
                {imprints.map(imp => (
                  <div key={imp.id} className="calendar-life-commit-item">
                    <div className="calendar-life-commit-copy">
                      {editingImprintId === imp.id ? (
                        <div className="calendar-life-inline-form">
                          <Input
                            value={editingImprintText}
                            onChange={e => setEditingImprintText(e.target.value)}
                            placeholder="≤25字行为/态度调整"
                          />
                          <button
                            type="button"
                            className="calendar-mini-btn"
                            data-variant="primary"
                            onClick={() => {
                              const saved = addOrUpdateLifeImprint(state.characterId, {
                                id: imp.id,
                                text: editingImprintText,
                                lockedByUser: true,
                              });
                              onChangeState(saved);
                              setEditingImprintId(null);
                              onNotice?.("已更新人生烙印");
                            }}
                          >
                            保存
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="calendar-life-commit-head">
                            <strong>{imp.text}</strong>
                            {imp.lockedByUser ? <em>已锁定</em> : null}
                          </div>
                          <div className="calendar-life-commit-friction">来源：{imp.sourceEventTitle}</div>
                        </>
                      )}
                    </div>
                    <div className="calendar-life-commit-ops">
                      <button
                        type="button"
                        className="calendar-mini-btn"
                        data-variant="ghost"
                        onClick={() => {
                          setEditingImprintId(imp.id);
                          setEditingImprintText(imp.text);
                        }}
                      >
                        改
                      </button>
                      <button
                        type="button"
                        className="calendar-menstrual-modal-delete"
                        title="删除烙印"
                        onClick={() => {
                          onChangeState(removeLifeImprint(state.characterId, imp.id));
                          onNotice?.("已删除人生烙印");
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="calendar-life-empty">暂无人生烙印。大事件完结后会自动沉淀极短一句行为微调，也可在下方手动记一条。</div>
            )}

            <div className="calendar-life-inline-form">
              <Input
                value={newImprintText}
                onChange={e => setNewImprintText(e.target.value)}
                placeholder="手动记一条烙印（如：开始惜命，不再通宵硬扛）"
                onKeyDown={e => {
                  if (e.key === "Enter" && newImprintText.trim()) {
                    onChangeState(addOrUpdateLifeImprint(state.characterId, { text: newImprintText, sourceEventTitle: "手动记录", lockedByUser: true }));
                    setNewImprintText("");
                    onNotice?.("已添加人生烙印");
                  }
                }}
              />
              <button
                type="button"
                className="calendar-mini-btn"
                data-variant="primary"
                onClick={() => {
                  if (!newImprintText.trim()) return;
                  onChangeState(addOrUpdateLifeImprint(state.characterId, { text: newImprintText, sourceEventTitle: "手动记录", lockedByUser: true }));
                  setNewImprintText("");
                  onNotice?.("已添加人生烙印");
                }}
              >
                <Plus size={13} />
                添加
              </button>
            </div>
          </div>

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
              地点标签库（已联动面对面地图）
            </div>

            <div className="calendar-life-prune-row" style={{ marginBottom: 8 }}>
              <span>
                面对面地图：{facingMapSummary.atlasCount > 0
                  ? `${facingMapSummary.atlasCount} 张地图（本地 ${facingMapSummary.localPlaces.length} 处${facingMapSummary.foreignAtlasCount > 0 ? ` · 国外地图 ${facingMapSummary.foreignAtlasCount} 张` : ""}）`
                  : "新地点将自动创建并同步到面对面地图"}
              </span>
              <button type="button" className="calendar-mini-btn" data-variant="ghost" onClick={handleSyncPoolToFacingMap}>
                同步到面对面
              </button>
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}
