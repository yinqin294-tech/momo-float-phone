"use client";

import { useState } from "react";
import { RefreshCw, X } from "lucide-react";
import type { CharacterLifeState, LifeAvailability, LifeCurrentStatus } from "@/lib/life-engine-types";
import { applyMoodDecay, formatAvailabilityLabel } from "@/lib/life-engine-storage";

function availabilityDotColor(availability: LifeAvailability | undefined): string {
  if (availability === "unreachable") return "#ef4444";
  if (availability === "busy") return "#f59e0b";
  return "#22c55e";
}

function formatExpectedTime(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function ChatLifeStatusPill({
  status,
  compact,
  onClick,
}: {
  status: LifeCurrentStatus | null;
  compact?: boolean;
  onClick: () => void;
}) {
  if (!status) return null;
  const dotColor = availabilityDotColor(status.availability);
  const label = status.activity.length > (compact ? 8 : 12)
    ? `${status.activity.slice(0, compact ? 8 : 12)}…`
    : status.activity;

  return (
    <button
      type="button"
      className="chat-life-status-pill"
      data-availability={status.availability}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={`${formatAvailabilityLabel(status.availability)} · ${status.activity}${status.location ? ` @${status.location}` : ""}`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "4px",
        maxWidth: compact ? "118px" : "152px",
        padding: compact ? "1px 7px" : "2px 8px",
        borderRadius: "999px",
        fontSize: "11px",
        lineHeight: 1.35,
        fontWeight: 500,
        border: "1px solid rgba(128, 128, 140, 0.22)",
        background: status.availability === "unreachable"
          ? "rgba(239, 68, 68, 0.12)"
          : status.availability === "busy"
            ? "rgba(245, 158, 11, 0.12)"
            : "rgba(34, 197, 94, 0.10)",
        color: "inherit",
        cursor: "pointer",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        verticalAlign: "middle",
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: "6px",
          height: "6px",
          borderRadius: "50%",
          backgroundColor: dotColor,
          flexShrink: 0,
        }}
      />
      <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
        {status.emoji ? `${status.emoji} ` : ""}{label}
      </span>
    </button>
  );
}

export function ChatLifeUnreachableBanner({
  characterName,
  status,
  pendingCount,
  onSkipWait,
  onOpenDetail,
}: {
  characterName: string;
  status: LifeCurrentStatus;
  pendingCount: number;
  onSkipWait: () => void;
  onOpenDetail: () => void;
}) {
  const untilText = formatExpectedTime(status.expectedEndAt);
  const reason = status.reason && status.reason !== status.activity ? `（${status.reason}）` : "";

  return (
    <div
      className="chat-life-unreachable-banner"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "10px",
        padding: "8px 12px",
        margin: "0 10px 6px",
        borderRadius: "12px",
        background: "rgba(239, 68, 68, 0.10)",
        border: "1px solid rgba(239, 68, 68, 0.24)",
        fontSize: "12px",
        lineHeight: 1.4,
      }}
    >
      <button
        type="button"
        onClick={onOpenDetail}
        style={{
          flex: 1,
          minWidth: 0,
          textAlign: "left",
          background: "none",
          border: "none",
          padding: 0,
          color: "inherit",
          cursor: "pointer",
        }}
      >
        <div style={{ fontWeight: 600, display: "flex", alignItems: "center", gap: "6px" }}>
          <span style={{ width: "7px", height: "7px", borderRadius: "50%", background: "#ef4444", flexShrink: 0 }} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {characterName} 正在{status.activity}{reason}
          </span>
        </div>
        <div style={{ opacity: 0.78, fontSize: "11px", marginTop: "2px" }}>
          暂时没看到手机{pendingCount > 0 ? ` · ${pendingCount} 条消息待查看` : ""}{untilText ? ` · 预计 ${untilText} 后有空` : ""}
        </div>
      </button>
      <button
        type="button"
        onClick={onSkipWait}
        style={{
          flexShrink: 0,
          padding: "5px 10px",
          borderRadius: "999px",
          border: "1px solid rgba(239, 68, 68, 0.36)",
          background: "rgba(255, 255, 255, 0.78)",
          color: "#b91c1c",
          fontSize: "11px",
          fontWeight: 600,
          cursor: "pointer",
        }}
      >
        跳过等待
      </button>
    </div>
  );
}

const MOOD_AXIS_META: Array<{ key: keyof ReturnType<typeof applyMoodDecay>; label: string; neg: string; pos: string }> = [
  { key: "pleasure", label: "愉悦", neg: "低落", pos: "开心" },
  { key: "energy", label: "活力", neg: "疲惫", pos: "充沛" },
  { key: "stability", label: "安定", neg: "焦灼", pos: "踏实" },
  { key: "connection", label: "连接", neg: "疏离", pos: "亲近" },
];

export function ChatLifeStatusModal({
  characterName,
  state,
  status,
  onSyncNow,
  onRecoverNow,
  onClose,
}: {
  characterName: string;
  state: CharacterLifeState;
  status: LifeCurrentStatus | null;
  onSyncNow: () => Promise<void>;
  onRecoverNow?: () => void;
  onClose: () => void;
}) {
  const [syncing, setSyncing] = useState(false);
  const axes = applyMoodDecay(state.mood);
  const untilText = formatExpectedTime(status?.expectedEndAt);

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      await onSyncNow();
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div
      className="modal-overlay"
      style={{ zIndex: 90, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px" }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${characterName}此刻生活状态`}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(340px, 92vw)",
          maxHeight: "80vh",
          overflowY: "auto",
          borderRadius: "18px",
          background: "var(--c-card-bg, #ffffff)",
          color: "var(--c-text, #1f2937)",
          border: "1px solid var(--c-border, rgba(0,0,0,0.08))",
          boxShadow: "0 16px 40px rgba(0,0,0,0.22)",
          padding: "16px",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ fontWeight: 700, fontSize: "15px" }}>{characterName} · 此刻状态</div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            style={{ background: "none", border: "none", color: "inherit", cursor: "pointer", padding: "4px" }}
          >
            <X size={18} />
          </button>
        </div>

        {status ? (
          <div
            style={{
              padding: "10px 12px",
              borderRadius: "12px",
              background: "var(--c-surface-subtle, rgba(128,128,140,0.08))",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600, fontSize: "14px" }}>
              <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: availabilityDotColor(status.availability) }} />
              <span>{status.emoji ? `${status.emoji} ` : ""}{status.activity}</span>
            </div>
            <div style={{ fontSize: "12px", opacity: 0.78 }}>
              {formatAvailabilityLabel(status.availability)}
              {status.location ? ` · @${status.location}` : ""}
              {untilText ? ` · 预计至 ${untilText}` : ""}
            </div>
            {status.reason && status.reason !== status.activity ? (
              <div style={{ fontSize: "12px", opacity: 0.85 }}>原因：{status.reason}</div>
            ) : null}
          </div>
        ) : (
          <div style={{ fontSize: "12px", opacity: 0.72 }}>尚未同步此刻生活状态，点击下方同步即可回顾补全到现在。</div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <div style={{ fontSize: "12px", fontWeight: 600, opacity: 0.8 }}>四轴心情</div>
          <div style={{ fontSize: "12px", lineHeight: 1.5, opacity: 0.9 }}>{state.mood.description}</div>
          <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginTop: "2px" }}>
            {MOOD_AXIS_META.map(axis => {
              const val = axes[axis.key];
              const pct = Math.max(0, Math.min(100, (val + 100) / 2));
              return (
                <div key={axis.key} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "11px" }}>
                  <span style={{ width: "30px", opacity: 0.8 }}>{axis.label}</span>
                  <div style={{ flex: 1, height: "6px", borderRadius: "999px", background: "rgba(128,128,140,0.18)", position: "relative", overflow: "hidden" }}>
                    <div style={{ position: "absolute", left: "50%", top: 0, bottom: 0, width: "1px", background: "rgba(128,128,140,0.35)" }} />
                    <div
                      style={{
                        position: "absolute",
                        top: 0,
                        bottom: 0,
                        left: val >= 0 ? "50%" : `${pct}%`,
                        width: `${Math.abs(val) / 2}%`,
                        borderRadius: "999px",
                        background: val >= 0 ? "#22c55e" : "#f97316",
                      }}
                    />
                  </div>
                  <span style={{ width: "32px", textAlign: "right", fontVariantNumeric: "tabular-nums", opacity: 0.85 }}>
                    {val > 0 ? `+${val}` : val}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {state.ongoingEvent && state.ongoingEvent.status === "active" ? (
          <div style={{ fontSize: "12px", padding: "8px 10px", borderRadius: "10px", background: "rgba(245, 158, 11, 0.10)" }}>
            <div style={{ fontWeight: 600 }}>⚡ 进行中：{state.ongoingEvent.title}</div>
            <div style={{ opacity: 0.82, marginTop: "2px" }}>{state.ongoingEvent.summary}</div>
          </div>
        ) : null}

        <div style={{ display: "flex", gap: "8px", marginTop: "2px" }}>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSync}
            style={{
              flex: 1,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "6px",
              padding: "8px 12px",
              borderRadius: "10px",
              border: "1px solid var(--c-border, rgba(128,128,140,0.25))",
              background: "var(--c-surface-subtle, rgba(128,128,140,0.10))",
              color: "inherit",
              fontSize: "12px",
              fontWeight: 600,
              cursor: syncing ? "wait" : "pointer",
            }}
          >
            <RefreshCw size={13} className={syncing ? "animate-spin" : undefined} />
            {syncing ? "同步中…" : "补全到现在"}
          </button>
          {status?.availability === "unreachable" && onRecoverNow ? (
            <button
              type="button"
              onClick={onRecoverNow}
              style={{
                padding: "8px 12px",
                borderRadius: "10px",
                border: "none",
                background: "#ef4444",
                color: "#fff",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              跳过等待并回复
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
