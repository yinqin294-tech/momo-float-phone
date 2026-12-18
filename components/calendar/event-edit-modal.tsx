"use client";

import { Check, ChevronLeft, Trash2 } from "lucide-react";
import { Input } from "../ui/form";
import type { CalendarColorKey } from "@/lib/calendar-types";
import { CALENDAR_COLOR_KEYS } from "@/lib/calendar-utils";

import type { CalendarAvailability, CalendarImportanceTier, CalendarItemKind } from "@/lib/calendar-types";
import { formatMemoryStageLabel, getScheduleMemoryStage } from "@/lib/life-memory-bridge";

export type CalendarEventDraft = {
  id?: string;
  date: string;
  /** 结束日期（含当天）；留空视为单天。跨多天时保存会按天生成日程 */
  endDate?: string;
  startTime: string;
  endTime: string;
  location: string;
  title: string;
  emoji: string;
  colorKey?: CalendarColorKey;
  source?: "manual" | "generated";
  availability?: CalendarAvailability;
  kind?: CalendarItemKind;
  importanceTier?: CalendarImportanceTier;
  memoryPromoted?: "long_term" | "core";
  reminderSource?: "chat" | "group_chat" | "story" | "manual";
  detail?: string;
  moodNote?: string;
  isSuddenEvent?: boolean;
  subSteps?: import("@/lib/calendar-types").CalendarScheduleSubStep[];
};

const EMOJI_PRESETS = [
  "📌", "💼", "📚", "💻", "🏃", "🏋️", "🍽️", "☕", "🎬",
  "🎮", "🎵", "🛒", "🛍️", "✈️", "🏥", "📞", "💤", "❤️",
  "🎂", "🎨", "🧹", "🐾",
];

const COLOR_LABELS: Record<CalendarColorKey, string> = {
  blue: "蓝",
  green: "绿",
  amber: "橙",
  rose: "粉",
  violet: "紫",
  teal: "青",
  slate: "灰",
  lilac: "丁香",
};

export function CalendarEventEditModal({
  draft,
  onChange,
  onSave,
  onDelete,
  onClose,
}: {
  draft: CalendarEventDraft;
  onChange: (next: CalendarEventDraft) => void;
  onSave: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  return (
    <div className="modal-overlay calendar-edit-modal-overlay" onClick={onClose}>
      <div className="calendar-edit-modal" data-ui="calendar-edit-modal" onClick={e => e.stopPropagation()}>
        <div className="modal-header" data-ui="modal-header">
          <button onClick={onClose} className="modal-header-btn modal-header-btn-muted" aria-label="返回">
            <ChevronLeft size={18} />
          </button>
          <span className="modal-header-title">{draft.id ? "编辑日程" : "新增日程"}</span>
          <button onClick={onSave} className="modal-header-btn modal-header-btn-action" aria-label="保存">
            <Check size={18} />
          </button>
        </div>

        <div className="modal-body hide-scrollbar flex flex-col gap-3 pb-10" data-ui="modal-body">
          {(draft.id || draft.detail || draft.moodNote || draft.availability || draft.kind === "reminder" || draft.memoryPromoted || draft.source === "generated") ? (
            <div className="calendar-life-event-preview">
              <div className="calendar-life-event-preview-head">
                {draft.kind === "reminder" ? (
                  <span className="calendar-life-avail-badge" data-memory="core">📌 约定备忘（永不遗忘）</span>
                ) : null}
                {draft.memoryPromoted === "core" ? (
                  <span className="calendar-life-avail-badge" data-memory="core">💎 已入核心记忆</span>
                ) : draft.memoryPromoted === "long_term" ? (
                  <span className="calendar-life-avail-badge" data-memory="long_term">🧠 已入长期记忆</span>
                ) : null}
                {draft.availability ? (
                  <span className="calendar-life-avail-badge" data-availability={draft.availability}>
                    {draft.availability === "unreachable" ? "暂不可触达" : draft.availability === "busy" ? "忙碌中" : "在线可聊"}
                  </span>
                ) : null}
                {draft.isSuddenEvent ? <span className="calendar-life-avail-badge" data-sudden="true">⚡ 突发事件</span> : null}
                {draft.kind === "chat" ? <span className="calendar-life-avail-badge">💬 聊天轨迹</span> : null}
                {draft.kind === "anchor" ? <span className="calendar-life-avail-badge">📌 聊天实时决定</span> : null}
                {draft.id && draft.source === "generated" && !draft.memoryPromoted && draft.kind !== "reminder" ? (
                  <span className="calendar-life-avail-badge">
                    {formatMemoryStageLabel(getScheduleMemoryStage({
                      id: draft.id,
                      date: draft.date,
                      weekday: "",
                      startTime: draft.startTime,
                      endTime: draft.endTime,
                      location: draft.location,
                      title: draft.title,
                      colorKey: draft.colorKey || "blue",
                      source: draft.source,
                      kind: draft.kind,
                      importanceTier: draft.importanceTier,
                      memoryPromoted: draft.memoryPromoted,
                      createdAt: "",
                      updatedAt: "",
                    }))}
                  </span>
                ) : null}
              </div>
              {(() => {
                const trimmedDetail = draft.detail?.trim();
                if (trimmedDetail) {
                  return <div className="calendar-life-event-preview-detail">{trimmedDetail}</div>;
                }
                // 历史/续约旧日程若未写入 detail，按时段、地点与标题生成可读叙述，保证详情页永不空白
                const title = draft.title?.trim() || "日常安排";
                const loc = draft.location?.trim();
                const timeSpan = draft.startTime && draft.endTime ? `${draft.startTime}–${draft.endTime}` : "";
                let fallbackNarrative: string;
                if (/睡|入睡|就寝|午睡|小憩|补觉/.test(title)) {
                  fallbackNarrative = loc
                    ? `${timeSpan ? `${timeSpan} ` : ""}在${loc}安稳休息入睡，暂时不看手机。`
                    : `${timeSpan ? `${timeSpan} ` : ""}安稳休息入睡，暂时不看手机。`;
                } else if (/上班|办公|开会|上课|自习|值班|加班/.test(title)) {
                  fallbackNarrative = loc
                    ? `${timeSpan ? `${timeSpan} ` : ""}在${loc}专注进行「${title}」，按既定节奏处理手头事务。`
                    : `${timeSpan ? `${timeSpan} ` : ""}专注进行「${title}」，按既定节奏处理手头事务。`;
                } else if (Array.isArray(draft.subSteps) && draft.subSteps.length > 0) {
                  const previewSteps = draft.subSteps.slice(0, 3).map(s => s.title).join(" → ");
                  fallbackNarrative = `${timeSpan ? `${timeSpan} ` : ""}${loc ? `在${loc}一带` : ""}进行「${title}」（${previewSteps}）。`;
                } else {
                  fallbackNarrative = loc
                    ? `${timeSpan ? `${timeSpan} ` : ""}在${loc}进行「${title}」，按计划自然推进。`
                    : `${timeSpan ? `${timeSpan} ` : ""}进行「${title}」，按计划自然推进。`;
                }
                return <div className="calendar-life-event-preview-detail">{fallbackNarrative}</div>;
              })()}
              {Array.isArray(draft.subSteps) && draft.subSteps.length > 0 ? (() => {
                const now = new Date();
                const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
                const nowHHMM = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
                // 不预告未来：若为当天日程，仅展示已开始的子过程；历史日期展示全部
                const visibleSteps = draft.date === todayIso
                  ? draft.subSteps.filter(s => s.startTime <= nowHHMM)
                  : draft.date < todayIso
                    ? draft.subSteps
                    : [];
                const hiddenCount = draft.subSteps.length - visibleSteps.length;
                if (visibleSteps.length === 0 && hiddenCount === 0) return null;
                return (
                  <div className="calendar-life-event-preview-steps">
                    {visibleSteps.map((step, i) => (
                      <div key={`${step.startTime}-${i}`} className="calendar-life-event-preview-step">
                        <span>{step.startTime}–{step.endTime}</span>
                        <b>{step.title}</b>
                        {step.location ? <small>{step.location}</small> : null}
                      </div>
                    ))}
                    {hiddenCount > 0 ? (
                      <div className="calendar-life-event-preview-step-more">
                        后续还有 {hiddenCount} 个阶段随时间自然展开
                      </div>
                    ) : null}
                  </div>
                );
              })() : null}
              {draft.moodNote ? <div className="calendar-life-event-preview-mood">心情：{draft.moodNote}</div> : null}
            </div>
          ) : null}
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label className="menu-desc ml-1">开始日期</label>
              <Input
                type="date"
                value={draft.date}
                onChange={e => {
                  const nextDate = e.target.value;
                  const currentEnd = draft.endDate || draft.date;
                  // 结束日期跟随开始日期，除非用户已把结束日期改到更晚
                  onChange({ ...draft, date: nextDate, endDate: currentEnd > nextDate ? currentEnd : nextDate });
                }}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="menu-desc ml-1">结束日期</label>
              <Input
                type="date"
                value={draft.endDate || draft.date}
                min={draft.date}
                onChange={e => onChange({ ...draft, endDate: e.target.value })}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label className="menu-desc ml-1">开始时间</label>
              <Input
                type="time"
                value={draft.startTime}
                onChange={e => onChange({ ...draft, startTime: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="menu-desc ml-1">结束时间</label>
              <Input
                type="time"
                value={draft.endTime}
                onChange={e => onChange({ ...draft, endTime: e.target.value })}
              />
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="menu-desc ml-1">事项</label>
            <Input
              value={draft.title}
              onChange={e => onChange({ ...draft, title: e.target.value })}
              placeholder="例如：部门周会"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label className="menu-desc ml-1">地点</label>
            <Input
              value={draft.location}
              onChange={e => onChange({ ...draft, location: e.target.value })}
              placeholder="例如：公司会议室 / 家里 / 商场"
            />
          </div>

          <div className="flex flex-col gap-1">
            <label className="menu-desc ml-1">图标（点选，再点一次取消）</label>
            <div className="calendar-emoji-row">
              {draft.emoji && !EMOJI_PRESETS.includes(draft.emoji) ? (
                <button
                  type="button"
                  className="calendar-emoji-preset"
                  data-active="true"
                  onClick={() => onChange({ ...draft, emoji: "" })}
                  aria-label={`取消 ${draft.emoji}`}
                >
                  {draft.emoji}
                </button>
              ) : null}
              {EMOJI_PRESETS.map(emoji => (
                <button
                  key={emoji}
                  type="button"
                  className="calendar-emoji-preset"
                  data-active={draft.emoji === emoji ? "true" : undefined}
                  onClick={() => onChange({ ...draft, emoji: draft.emoji === emoji ? "" : emoji })}
                  aria-label={`使用 ${emoji}`}
                >
                  {emoji}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label className="menu-desc ml-1">颜色</label>
            <div className="calendar-color-picker">
              <button
                type="button"
                className="calendar-color-swatch calendar-color-swatch-auto"
                data-active={!draft.colorKey ? "true" : undefined}
                onClick={() => onChange({ ...draft, colorKey: undefined })}
              >
                自动
              </button>
              {CALENDAR_COLOR_KEYS.map(key => (
                <button
                  key={key}
                  type="button"
                  className="calendar-color-swatch"
                  data-color={key}
                  data-active={draft.colorKey === key ? "true" : undefined}
                  onClick={() => onChange({ ...draft, colorKey: key })}
                  aria-label={`颜色：${COLOR_LABELS[key]}`}
                  title={COLOR_LABELS[key]}
                />
              ))}
            </div>
          </div>

          {draft.id ? (
            <button type="button" className="ui-btn ui-btn-outline calendar-delete-btn" onClick={onDelete}>
              <Trash2 size={16} />
              删除该事项
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
