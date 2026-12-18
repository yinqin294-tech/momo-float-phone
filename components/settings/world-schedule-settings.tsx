"use client";

import { useCallback, useEffect, useState } from "react";
import { Activity, ChevronDown, ChevronUp, Clock, MapPin, RefreshCw, RotateCcw, Sparkles, TrendingUp, Zap } from "lucide-react";
import { Toggle } from "../ui/form";
import {
  getWorldTimelineDiagnostics,
  rollWorldSchedulesTick,
  WORLD_TIMELINE_UPDATED_EVENT,
} from "@/lib/world-schedule-engine";
import {
  ALL_SUDDEN_EVENT_CATEGORIES,
  DEFAULT_SUDDEN_EVENT_CONFIG,
  getSuddenEventPresetPatch,
  loadWorldScheduleSettings,
  resetWorldScheduleSettings,
  saveWorldScheduleSettings,
  setCharacterLocationShared,
  WORLD_SCHEDULE_QUOTA_UPDATED_EVENT,
  WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT,
} from "@/lib/world-schedule-settings";
import { SUDDEN_EVENT_CATEGORY_LABELS, simulateSuddenEventsOverYears } from "@/lib/sudden-event-engine";
import type { SuddenEventCategory, SuddenEventIntensityPreset, SuddenEventTuningConfig } from "@/lib/life-engine-types";
import { WORLD_EVENTS_UPDATED_EVENT } from "@/lib/world-event-bus";
import type {
  WorldBlockSource,
  WorldScheduleSettings as WorldScheduleSettingsType,
  WorldTimelineDiagnostics,
} from "@/lib/world-schedule-types";

type WorldScheduleSettingsProps = {
  onNotice: (msg: string) => void;
};

const SOURCE_LABELS: Record<WorldBlockSource, string> = {
  rolling: "滚动生成",
  chat_change: "聊天修改",
  story: "剧情修改",
  renew: "稳定续约",
  fallback: "降级兜底",
  offline_backfill: "离线补账",
  manual: "手动日程",
};

const STATE_LABELS: Record<string, string> = {
  home: "在家",
  out: "外出",
  moving: "移动中",
  sleeping: "睡觉",
  working: "工作",
  other: "其他",
};

function formatClockTime(iso?: string | null): string {
  if (!iso) return "暂无";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "暂无";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

export function WorldScheduleSettings({ onNotice }: WorldScheduleSettingsProps) {
  const [settings, setSettings] = useState<WorldScheduleSettingsType>(() => loadWorldScheduleSettings());
  const [diag, setDiag] = useState<WorldTimelineDiagnostics | null>(null);
  const [tickBusy, setTickBusy] = useState(false);
  const [showSuddenAdvanced, setShowSuddenAdvanced] = useState(false);
  const [simReport, setSimReport] = useState<string | null>(null);

  const suddenCfg: SuddenEventTuningConfig = settings.suddenEvent ?? DEFAULT_SUDDEN_EVENT_CONFIG;
  const updateSuddenPatch = (patch: Partial<SuddenEventTuningConfig>, markCustom = true) => {
    const nextSudden: SuddenEventTuningConfig = {
      ...suddenCfg,
      ...patch,
      ...(markCustom && patch.intensityPreset === undefined ? { intensityPreset: "custom" as SuddenEventIntensityPreset } : {}),
    };
    updatePatch({ suddenEvent: nextSudden });
  };
  const toggleBlockedCategory = (cat: SuddenEventCategory) => {
    const set = new Set(suddenCfg.blockedCategories);
    if (set.has(cat)) set.delete(cat);
    else set.add(cat);
    updateSuddenPatch({ blockedCategories: Array.from(set) }, false);
  };
  const handleRunSimSelfCheck = () => {
    const res = simulateSuddenEventsOverYears(suddenCfg, 4, Date.now() % 10000);
    setSimReport(
      `4年仿真自检：小插曲 ${res.minorCount} 次｜中波折 ${res.mediumCount} 次｜大事件 ${res.majorCount} 次｜最长平静 ${res.maxGapDaysBetweenMediumOrMajor} 天｜最短间隔 ${res.minGapDaysBetweenMediumOrMajor} 天｜叠加冲突 ${res.overlappingMajorOrMediumCount} 次`,
    );
  };

  const refreshDiagnostics = useCallback(() => {
    setDiag(getWorldTimelineDiagnostics(new Date()));
  }, []);

  useEffect(() => {
    setSettings(loadWorldScheduleSettings());
    refreshDiagnostics();

    const onSync = () => {
      setSettings(loadWorldScheduleSettings());
      refreshDiagnostics();
    };
    window.addEventListener(WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT, onSync);
    window.addEventListener(WORLD_SCHEDULE_QUOTA_UPDATED_EVENT, onSync);
    window.addEventListener(WORLD_TIMELINE_UPDATED_EVENT, onSync);
    window.addEventListener(WORLD_EVENTS_UPDATED_EVENT, onSync);
    window.addEventListener("calendar-updated", onSync);
    const interval = window.setInterval(refreshDiagnostics, 15_000);

    return () => {
      window.removeEventListener(WORLD_SCHEDULE_SETTINGS_UPDATED_EVENT, onSync);
      window.removeEventListener(WORLD_SCHEDULE_QUOTA_UPDATED_EVENT, onSync);
      window.removeEventListener(WORLD_TIMELINE_UPDATED_EVENT, onSync);
      window.removeEventListener(WORLD_EVENTS_UPDATED_EVENT, onSync);
      window.removeEventListener("calendar-updated", onSync);
      window.clearInterval(interval);
    };
  }, [refreshDiagnostics]);

  const updatePatch = (patch: Partial<WorldScheduleSettingsType>) => {
    const next = saveWorldScheduleSettings(patch);
    setSettings(next);
    refreshDiagnostics();
  };

  const handleReset = () => {
    const next = resetWorldScheduleSettings();
    setSettings(next);
    refreshDiagnostics();
    onNotice("已恢复世界时间线默认设置");
  };

  const handleManualTick = async () => {
    if (tickBusy) return;
    setTickBusy(true);
    try {
      const res = await rollWorldSchedulesTick({ force: false });
      refreshDiagnostics();
      if (res.skippedReason === "no_eligible_characters") {
        onNotice("暂无已开启生活系统的角色");
      } else {
        onNotice(`检查 ${res.checked} 人：续约 ${res.renewed}｜生成 ${res.rolledByAi}｜降级 ${res.fallbackCount}`);
      }
    } catch (err) {
      onNotice(err instanceof Error ? err.message : "检查失败");
    } finally {
      setTickBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {/* 只读状态诊断条（供验收与日常观测） */}
      <div className="app-card p-3.5 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity size={16} style={{ color: "var(--c-accent)" }} />
            <span className="ts-14 font-semibold">世界时间线运行诊断（只读）</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="ui-btn ui-btn-outline py-1 px-2.5 ts-12 flex items-center gap-1"
              onClick={refreshDiagnostics}
              title="刷新诊断快照"
            >
              <RefreshCw size={12} />
              刷新
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-outline py-1 px-2.5 ts-12 flex items-center gap-1"
              onClick={() => void handleManualTick()}
              disabled={tickBusy}
              title="立即执行一次预取检查"
            >
              <Sparkles size={12} />
              {tickBusy ? "检查中..." : "立即检查"}
            </button>
          </div>
        </div>

        {diag ? (
          <>
            <div className="grid grid-cols-2 gap-2 ts-12" style={{ color: "var(--c-text-secondary)" }}>
              <div className="rounded-lg px-2.5 py-2" style={{ background: "var(--c-surface-2)" }}>
                <div>调度器状态</div>
                <div className="ts-13 font-medium mt-0.5" style={{ color: "var(--c-text-primary)" }}>
                  {diag.schedulerRunning ? "前台运行中" : "已暂停 / 未开启"}
                </div>
                <div className="ts-11 mt-0.5">上次检查：{formatClockTime(diag.lastTickAt)}</div>
              </div>
              <div className="rounded-lg px-2.5 py-2" style={{ background: "var(--c-surface-2)" }}>
                <div>今日 AI 调用 / 上限</div>
                <div className="ts-13 font-medium mt-0.5" style={{ color: "var(--c-text-primary)" }}>
                  {diag.dailyStats.totalCalls} / {diag.dailyLimit}
                  {settings.economyMode ? " (省钱折算)" : ""}
                </div>
                <div className="ts-11 mt-0.5">
                  滚动 {diag.dailyStats.rollingCalls} · 改日程 {diag.dailyStats.chatChangeCalls}
                </div>
              </div>
              <div className="rounded-lg px-2.5 py-2" style={{ background: "var(--c-surface-2)" }}>
                <div>零调用续约 / 降级兜底</div>
                <div className="ts-13 font-medium mt-0.5" style={{ color: "var(--c-text-primary)" }}>
                  续约 {diag.dailyStats.renewCount} · 降级 {diag.dailyStats.fallbackCount}
                </div>
                <div className="ts-11 mt-0.5">事件总线缓存：{diag.recentEventCount} / 100</div>
              </div>
              <div className="rounded-lg px-2.5 py-2" style={{ background: "var(--c-surface-2)" }}>
                <div>优先级队列快照</div>
                <div className="ts-13 font-medium mt-0.5" style={{ color: "var(--c-text-primary)" }}>
                  聊天 {diag.activeChatRequests} · 运行 {diag.queueRunning} · 排队 {diag.queuePending}
                </div>
                <div className="ts-11 mt-0.5">参与角色：{diag.enabledCharacterCount} 人</div>
              </div>
            </div>

            {diag.characters.length > 0 ? (
              <div className="flex flex-col gap-1.5 pt-1">
                <div className="ts-11 font-medium" style={{ color: "var(--c-text-muted)" }}>
                  已参与时间线的角色实时派生状态（位置由「日程 + 当前时间」实时计算）
                </div>
                {diag.characters.map(c => (
                  <div
                    key={c.characterId}
                    className="rounded-lg px-2.5 py-2 ts-12 flex flex-col gap-1"
                    style={{ background: "var(--c-surface-2)" }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium" style={{ color: "var(--c-text-primary)" }}>
                        {c.characterName}
                      </span>
                      <span className="ts-11" style={{ color: "var(--c-text-muted)" }}>
                        {c.blockSource ? SOURCE_LABELS[c.blockSource] : "暂无块"}
                        {c.activityState ? ` · ${STATE_LABELS[c.activityState] || c.activityState}` : ""}
                      </span>
                    </div>
                    <div style={{ color: "var(--c-text-secondary)" }}>
                      当前：{c.currentBlockTitle} @ {c.currentLocation}
                      {c.isMoving && typeof c.moveProgress === "number"
                        ? `（进度 ${Math.round(c.moveProgress * 100)}%）`
                        : ""}
                    </div>
                    <div className="ts-11 flex items-center justify-between" style={{ color: "var(--c-text-muted)" }}>
                      <span>剩余覆盖：{c.remainingMinutes} 分钟</span>
                      <span>
                        {c.horizonEndAt ? `覆盖至 ${formatClockTime(c.horizonEndAt).slice(0, 5)}` : "待预取"}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="ts-12 py-1" style={{ color: "var(--c-text-muted)" }}>
                当前没有开启生活系统的角色。仅开启生活系统的角色会参与滚动日程，未开启的角色不会产生调用。
              </div>
            )}
          </>
        ) : null}
      </div>

      {/* 主开关与省钱模式 */}
      <div className="menu-group">
        <div className="menu-item">
          <span className="settings-tools-menu-copy">
            <span className="menu-label">启用前台事件驱动时间线</span>
            <span className="menu-desc">按完整事件生成并在当前事件快结束时预取下一个；睡觉/上班等稳定状态自动续约至起床或下班</span>
          </span>
          <span className="menu-right">
            <Toggle checked={settings.enabled} onChange={v => updatePatch({ enabled: v })} />
          </span>
        </div>
        <div className="menu-item">
          <span className="settings-tools-menu-copy">
            <span className="menu-label">省钱模式</span>
            <span className="menu-desc">居家休整也启用零调用续约，日调用上限按 60% 约束，达限自动降级延长</span>
          </span>
          <span className="menu-right">
            <Toggle checked={settings.economyMode} onChange={v => updatePatch({ economyMode: v })} />
          </span>
        </div>
        <div className="menu-item">
          <span className="settings-tools-menu-copy">
            <span className="menu-label">允许聊天 / 剧情即时改日程</span>
            <span className="menu-desc">角色在互动中改变计划时只改现在往后的部分，绝不动已发生日程</span>
          </span>
          <span className="menu-right">
            <Toggle checked={settings.chatScheduleChangeEnabled} onChange={v => updatePatch({ chatScheduleChangeEnabled: v })} />
          </span>
        </div>
      </div>

      {/* 数值参数配置 */}
      <div className="app-card p-3.5 flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <Clock size={15} style={{ color: "var(--c-accent)" }} />
          <span className="ts-14 font-semibold">滚动节奏与配额参数</span>
        </div>

        <NumberRow
          label="单个事件最长时长（分钟）"
          desc="AI 按现实估算事件耗时后的代码上限夹取（睡觉/上班等稳定状态自动续约至起床/下班，不受此限）"
          value={settings.windowMaxMinutes}
          min={30}
          max={480}
          step={15}
          onChange={v => updatePatch({ windowMaxMinutes: v })}
        />
        <NumberRow
          label="最短事件时长（分钟）"
          desc="代码下限夹取：过短的事件会被拉齐，相邻同类短事件自动合并为一条，避免日程过碎"
          value={settings.minEventMinutes}
          min={10}
          max={120}
          step={5}
          onChange={v => updatePatch({ minEventMinutes: v })}
        />
        <NumberRow
          label="预取提前量（分钟）"
          desc="仅在当前事件剩余不足该分钟数时预取下一个完整事件，不按固定窗口反复生成"
          value={settings.prefetchLeadMinutes}
          min={1}
          max={15}
          step={1}
          onChange={v => updatePatch({ prefetchLeadMinutes: v })}
        />
        <NumberRow
          label="同批合并最多角色数"
          desc="同一时刻需要滚动的角色合并为 1 次调用以省额度"
          value={settings.maxBatchCharacters}
          min={1}
          max={10}
          step={1}
          onChange={v => updatePatch({ maxBatchCharacters: v })}
        />
        <NumberRow
          label="世界调度最大并发数"
          desc="受优先级队列约束：聊天回复永远优先，滚动生成自动让路"
          value={settings.maxConcurrency}
          min={1}
          max={5}
          step={1}
          onChange={v => updatePatch({ maxConcurrency: v })}
        />
        <NumberRow
          label="每日世界 AI 调用上限"
          desc="达到上限后平滑降级为继续当前活动，绝不留空档或报错"
          value={settings.dailyCallLimit}
          min={5}
          max={500}
          step={5}
          onChange={v => updatePatch({ dailyCallLimit: v })}
        />
        <NumberRow
          label="聊天改日程冷却时间（秒）"
          desc="同一角色在冷却期内跳过重复 AI 重排，改走本地校验即时生效"
          value={settings.chatScheduleChangeCooldownSec}
          min={15}
          max={900}
          step={15}
          onChange={v => updatePatch({ chatScheduleChangeCooldownSec: v })}
        />
        <NumberRow
          label="离线粗粒度补账阈值（分钟）"
          desc="App 切后台或关闭超过该时长后，回来先由离线机制补账再接实时滚动"
          value={settings.offlineThresholdMinutes}
          min={5}
          max={180}
          step={5}
          onChange={v => updatePatch({ offlineThresholdMinutes: v })}
        />
      </div>

      {/* 阶段 B：地图联动、位置可见性与性能控制 */}
      <div className="app-card p-3.5 flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <MapPin size={15} style={{ color: "var(--c-accent)" }} />
          <span className="ts-14 font-semibold">地图位置可见性与性能</span>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="ts-13 font-medium" style={{ color: "var(--c-text-primary)" }}>
            角色位置可见性
          </div>
          <div className="ts-11" style={{ color: "var(--c-text-muted)" }}>
            支持设为「仅开启位置共享可见」，也可在聊天或剧情里由角色输出 [位置共享:开启] 触发
          </div>
          <div className="grid grid-cols-3 gap-1.5 mt-1">
            {([
              ["all", "全部可见"],
              ["shared_only", "仅已共享"],
              ["hidden", "全部隐藏"],
            ] as const).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`py-1.5 px-2 rounded-lg ts-12 border ${settings.mapVisibilityMode === mode ? "font-semibold" : ""}`}
                style={{
                  background: settings.mapVisibilityMode === mode ? "var(--c-accent)" : "var(--c-surface-2)",
                  color: settings.mapVisibilityMode === mode ? "#fff" : "var(--c-text-primary)",
                  borderColor: settings.mapVisibilityMode === mode ? "var(--c-accent)" : "var(--c-border)",
                }}
                onClick={() => updatePatch({ mapVisibilityMode: mode })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {diag && diag.characters.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div className="ts-12 font-medium" style={{ color: "var(--c-text-secondary)" }}>
              位置共享白名单（按角色开关）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {diag.characters.map(c => {
                const shared = settings.sharedLocationCharacterIds.includes(c.characterId);
                return (
                  <button
                    key={c.characterId}
                    type="button"
                    className="py-1 px-2.5 rounded-full ts-12 border"
                    style={{
                      background: shared ? "var(--c-accent)" : "var(--c-surface-2)",
                      color: shared ? "#fff" : "var(--c-text-primary)",
                      borderColor: shared ? "var(--c-accent)" : "var(--c-border)",
                    }}
                    onClick={() => {
                      const next = setCharacterLocationShared(c.characterId, !shared);
                      setSettings(next);
                      refreshDiagnostics();
                    }}
                  >
                    {shared ? "✓ " : ""}{c.characterName}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <NumberRow
          label="同屏头像数量上限"
          desc="超出上限或同地点拥挤时自动聚合为 +N 气泡，优先保留关注角色与移动中对象"
          value={settings.mapMaxVisibleAvatars}
          min={2}
          max={24}
          step={1}
          onChange={v => updatePatch({ mapMaxVisibleAvatars: v })}
        />
        <NumberRow
          label="地图页刷新节流间隔（秒）"
          desc="仅在地图页打开且前台可见时生效，离开地图立即停止计算"
          value={settings.mapRefreshIntervalSec}
          min={2}
          max={60}
          step={1}
          onChange={v => updatePatch({ mapRefreshIntervalSec: v })}
        />
      </div>

      {/* 阶段 C：世界事件与金融联动护栏 */}
      <div className="app-card p-3.5 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <TrendingUp size={15} style={{ color: "var(--c-accent)" }} />
            <span className="ts-14 font-semibold">世界事件与金融联动</span>
          </div>
          <Toggle
            checked={settings.financeEventLinkEnabled}
            onChange={v => updatePatch({ financeEventLinkEnabled: v })}
          />
        </div>
        <div className="ts-11" style={{ color: "var(--c-text-muted)" }}>
          公司事件轻推股价趋势、全局利率事件平滑浮动银行基准利率（不动已签合约），并自动同步金融银行与角色公司至本地地图（金融系统优先去重）。
        </div>

        <NumberRow
          label="单次股价趋势影响上限（万分比 ‱）"
          desc="默认 120（即 ±1.2% 趋势偏移上限），按事件强度 1~3 分档限幅"
          value={Math.round(settings.financeMaxSingleStockBias * 10000)}
          min={20}
          max={300}
          step={10}
          onChange={v => updatePatch({ financeMaxSingleStockBias: v / 10000 })}
        />
        <NumberRow
          label="同公司短期累计影响上限（万分比 ‱）"
          desc="默认 300（即 ±3.0% 累计上限），反复触发时被上限压住防反馈循环"
          value={Math.round(settings.financeMaxCumulativeStockBias * 10000)}
          min={50}
          max={800}
          step={25}
          onChange={v => updatePatch({ financeMaxCumulativeStockBias: v / 10000 })}
        />
        <NumberRow
          label="公司/行业事件冷却时间（分钟）"
          desc="同一公司在该冷却窗口内不重复叠加股价趋势影响"
          value={settings.financeEventCooldownMinutes}
          min={10}
          max={1440}
          step={15}
          onChange={v => updatePatch({ financeEventCooldownMinutes: v })}
        />
        <NumberRow
          label="累计影响衰减半衰期（小时）"
          desc="短期累计影响随时间指数衰减回零，默认 24 小时"
          value={settings.financeImpactHalfLifeHours}
          min={2}
          max={168}
          step={2}
          onChange={v => updatePatch({ financeImpactHalfLifeHours: v })}
        />
        <NumberRow
          label="全局宏观/利率事件冷却（分钟）"
          desc="低频随滚动日程顺带生成（零额外调用）的最低间隔"
          value={settings.globalEventCooldownMinutes}
          min={60}
          max={2880}
          step={30}
          onChange={v => updatePatch({ globalEventCooldownMinutes: v })}
        />
        <NumberRow
          label="银行利率单次浮动上限（基点 bp）"
          desc="默认 25bp（即 ±0.25%），只影响活期与新签合约，已签合约利率不变"
          value={settings.financeMaxRateShiftBp}
          min={5}
          max={100}
          step={5}
          onChange={v => updatePatch({ financeMaxRateShiftBp: v })}
        />
      </div>

      {/* 阶段 D：世界相遇与剧情联动 */}
      <div className="app-card p-3.5 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles size={15} style={{ color: "var(--c-accent)" }} />
            <span className="ts-14 font-semibold">世界相遇与剧情联动</span>
          </div>
          <Toggle
            checked={settings.storyEncounterEnabled}
            onChange={v => updatePatch({ storyEncounterEnabled: v })}
          />
        </div>
        <div className="ts-11" style={{ color: "var(--c-text-muted)" }}>
          你、角色与 NPC 在同一地点重叠或到访营业中固定 NPC 时产生候选，由代码控制概率、冷却与节奏，以非打断式通知/事件卡呈现。
        </div>

        <NumberRow
          label="相遇基础触发概率（%）"
          desc="默认 28%，每次候选检测通过冷却后按此概率与节奏倍率判定"
          value={Math.round(settings.storyTriggerProbability * 100)}
          min={5}
          max={100}
          step={5}
          onChange={v => updatePatch({ storyTriggerProbability: v / 100 })}
        />
        <NumberRow
          label="相遇全局最小冷却（分钟）"
          desc="同组合同地点冷却为 2 倍；避免频繁刷屏，默认 45 分钟"
          value={settings.storyCooldownMinutes}
          min={5}
          max={720}
          step={5}
          onChange={v => updatePatch({ storyCooldownMinutes: v })}
        />

        <div className="flex flex-col gap-1.5">
          <div className="ts-13 font-medium" style={{ color: "var(--c-text-primary)" }}>
            事件触发节奏（与突发事件同源节奏）
          </div>
          <div className="ts-11" style={{ color: "var(--c-text-muted)" }}>
            「扎堆与沉寂」会自然出现短时间连发小插曲后进入较长平静期
          </div>
          <div className="grid grid-cols-3 gap-1.5 mt-1">
            {([
              ["steady", "平稳节奏"],
              ["bursty", "扎堆与沉寂"],
              ["quiet", "极少打扰"],
            ] as const).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                className={`py-1.5 px-2 rounded-lg ts-12 border ${settings.storyRhythmMode === mode ? "font-semibold" : ""}`}
                style={{
                  background: settings.storyRhythmMode === mode ? "var(--c-accent)" : "var(--c-surface-2)",
                  color: settings.storyRhythmMode === mode ? "#fff" : "var(--c-text-primary)",
                  borderColor: settings.storyRhythmMode === mode ? "var(--c-accent)" : "var(--c-border)",
                }}
                onClick={() => updatePatch({ storyRhythmMode: mode })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 突发事件系统 v2（全部交给用户设置，代码掷骰） */}
      <div className="app-card p-3.5 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Zap size={15} style={{ color: "var(--c-accent)" }} />
            <span className="ts-14 font-semibold">突发事件系统（代码掷骰）</span>
          </div>
          <button
            type="button"
            className="ui-btn ui-btn-outline py-1 px-2 ts-11"
            onClick={handleRunSimSelfCheck}
          >
            4年仿真自检
          </button>
        </div>
        <div className="ts-11" style={{ color: "var(--c-text-muted)" }}>
          出不出事、多大分量、平稳期与动荡期成团节奏全部由代码掷骰决定，AI 只负责把事件演得贴合人设与现实，零额外调用。
        </div>
        {simReport ? (
          <div className="rounded-lg px-2.5 py-2 ts-11" style={{ background: "var(--c-surface-2)", color: "var(--c-text-primary)" }}>
            {simReport}
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <div className="ts-13 font-medium" style={{ color: "var(--c-text-primary)" }}>整体事件强度</div>
          <div className="grid grid-cols-4 gap-1.5">
            {([
              ["off", "关闭"],
              ["calm", "平淡"],
              ["realistic", "真实"],
              ["dramatic", "跌宕"],
            ] as const).map(([preset, label]) => (
              <button
                key={preset}
                type="button"
                className={`py-1.5 px-2 rounded-lg ts-12 border ${suddenCfg.intensityPreset === preset ? "font-semibold" : ""}`}
                style={{
                  background: suddenCfg.intensityPreset === preset ? "var(--c-accent)" : "var(--c-surface-2)",
                  color: suddenCfg.intensityPreset === preset ? "#fff" : "var(--c-text-primary)",
                  borderColor: suddenCfg.intensityPreset === preset ? "var(--c-accent)" : "var(--c-border)",
                }}
                onClick={() => updateSuddenPatch(getSuddenEventPresetPatch(preset), false)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="ts-13 font-medium" style={{ color: "var(--c-text-primary)" }}>不想出现的事件类别（点击屏蔽）</div>
          <div className="flex flex-wrap gap-1.5">
            {ALL_SUDDEN_EVENT_CATEGORIES.map(cat => {
              const blocked = suddenCfg.blockedCategories.includes(cat);
              return (
                <button
                  key={cat}
                  type="button"
                  className="py-1 px-2.5 rounded-full ts-11 border"
                  style={{
                    background: blocked ? "rgba(239, 68, 68, 0.14)" : "var(--c-surface-2)",
                    color: blocked ? "#dc2626" : "var(--c-text-primary)",
                    borderColor: blocked ? "rgba(239, 68, 68, 0.4)" : "var(--c-border)",
                  }}
                  onClick={() => toggleBlockedCategory(cat)}
                >
                  {blocked ? "✕ " : ""}{SUDDEN_EVENT_CATEGORY_LABELS[cat]}
                </button>
              );
            })}
          </div>
        </div>

        <div className="menu-group">
          <div className="menu-item">
            <span className="settings-tools-menu-copy">
              <span className="menu-label">事件允许影响关联股价与个人收入</span>
              <span className="menu-desc">只影响角色直接关联的公司与个人收入，不影响大盘和利率</span>
            </span>
            <span className="menu-right">
              <Toggle checked={suddenCfg.allowFinanceImpact} onChange={v => updateSuddenPatch({ allowFinanceImpact: v }, false)} />
            </span>
          </div>
          <div className="menu-item">
            <span className="settings-tools-menu-copy">
              <span className="menu-label">事件允许提议触发购物</span>
              <span className="menu-desc">如手机摔坏换新、生病买药等，仍须经购物与账户系统校验</span>
            </span>
            <span className="menu-right">
              <Toggle checked={suddenCfg.allowShoppingTrigger} onChange={v => updateSuddenPatch({ allowShoppingTrigger: v }, false)} />
            </span>
          </div>
          <div className="menu-item">
            <span className="settings-tools-menu-copy">
              <span className="menu-label">动荡期世界轻微共振（可选）</span>
              <span className="menu-desc">动荡期时其他系统的意外概率轻微上浮（1.25x）</span>
            </span>
            <span className="menu-right">
              <Toggle checked={suddenCfg.allowTurbulenceResonance} onChange={v => updateSuddenPatch({ allowTurbulenceResonance: v }, false)} />
            </span>
          </div>
        </div>

        <button
          type="button"
          className="ui-btn ui-btn-outline w-full flex items-center justify-center gap-1 py-1.5 ts-12"
          onClick={() => setShowSuddenAdvanced(v => !v)}
        >
          {showSuddenAdvanced ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          {showSuddenAdvanced ? "收起详细频率与周期参数" : "展开详细频率与周期参数"}
        </button>

        {showSuddenAdvanced ? (
          <div className="flex flex-col gap-3 pt-1">
            <NumberRow
              label="小插曲频率档位（1~5）"
              desc="1=极少，3=标准（约 6~9 天一次），5=偏多"
              value={suddenCfg.minorFreqLevel}
              min={1}
              max={5}
              step={1}
              onChange={v => updateSuddenPatch({ minorFreqLevel: v })}
            />
            <NumberRow
              label="中波折频率档位（1~5）"
              desc="阶段性麻烦（拖尾数日），主要在动荡期集中出现"
              value={suddenCfg.mediumFreqLevel}
              min={1}
              max={5}
              step={1}
              onChange={v => updateSuddenPatch({ mediumFreqLevel: v })}
            />
            <NumberRow
              label="大事件频率档位（1~5）"
              desc="人生节点，极罕见，发生后易推入动荡期"
              value={suddenCfg.majorFreqLevel}
              min={1}
              max={5}
              step={1}
              onChange={v => updateSuddenPatch({ majorFreqLevel: v })}
            />
            <NumberRow
              label="中波折最短间隔（天）"
              desc="默认 21 天，避免阶段性麻烦连续轰炸"
              value={suddenCfg.mediumMinIntervalDays}
              min={3}
              max={180}
              step={3}
              onChange={v => updateSuddenPatch({ mediumMinIntervalDays: v })}
            />
            <NumberRow
              label="大事件最短间隔（天）"
              desc="默认 270 天，保持真实人生节奏"
              value={suddenCfg.majorMinIntervalDays}
              min={30}
              max={730}
              step={15}
              onChange={v => updateSuddenPatch({ majorMinIntervalDays: v })}
            />
            <NumberRow
              label="平稳期参考最短 / 最长（最短天数）"
              desc="默认 90 天（最长可达一年以上风平浪静）"
              value={suddenCfg.calmPeriodMinDays}
              min={14}
              max={540}
              step={10}
              onChange={v => updateSuddenPatch({ calmPeriodMinDays: v })}
            />
            <NumberRow
              label="平稳期参考最长天数"
              desc="默认 240 天（带长尾分布）"
              value={suddenCfg.calmPeriodMaxDays}
              min={30}
              max={720}
              step={15}
              onChange={v => updateSuddenPatch({ calmPeriodMaxDays: v })}
            />
            <NumberRow
              label="动荡期参考最短天数"
              desc="默认 7 天"
              value={suddenCfg.turbulentPeriodMinDays}
              min={2}
              max={60}
              step={1}
              onChange={v => updateSuddenPatch({ turbulentPeriodMinDays: v })}
            />
            <NumberRow
              label="动荡期参考最长天数"
              desc="默认 21 天"
              value={suddenCfg.turbulentPeriodMaxDays}
              min={4}
              max={90}
              step={1}
              onChange={v => updateSuddenPatch({ turbulentPeriodMaxDays: v })}
            />
            <NumberRow
              label="事件因果牵连倾向（%）"
              desc="默认 65%，越高越容易由前事牵出后事，同时保留天外飞来"
              value={Math.round(suddenCfg.chainTendency * 100)}
              min={0}
              max={90}
              step={5}
              onChange={v => updateSuddenPatch({ chainTendency: v / 100 })}
            />
          </div>
        ) : null}
      </div>

      <button
        type="button"
        className="ui-btn ui-btn-outline w-full flex items-center justify-center gap-1.5 py-2.5 ts-13"
        onClick={handleReset}
      >
        <RotateCcw size={14} />
        恢复默认参数
      </button>
    </div>
  );
}

function NumberRow(props: {
  label: string;
  desc: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex-1 min-w-0">
        <div className="ts-13 font-medium" style={{ color: "var(--c-text-primary)" }}>{props.label}</div>
        <div className="ts-11 mt-0.5" style={{ color: "var(--c-text-muted)" }}>{props.desc}</div>
      </div>
      <input
        type="number"
        className="ui-input text-center ts-13"
        style={{ width: 76, padding: "6px 8px" }}
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={e => {
          const parsed = Number(e.target.value);
          if (Number.isFinite(parsed)) props.onChange(parsed);
        }}
      />
    </div>
  );
}
