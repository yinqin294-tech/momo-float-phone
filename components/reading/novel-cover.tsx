"use client";

import type { NovelCoverTheme, NovelStatus } from "@/lib/novel-types";

type Props = {
  title: string;
  authorPenName?: string;
  coverTheme: NovelCoverTheme;
  status?: NovelStatus | string;
  size?: "sm" | "md" | "lg";
};

export function NovelCover({
  title,
  authorPenName,
  coverTheme,
  status,
  size = "md",
}: Props) {
  const statusLabel =
    status === "completed"
      ? "完结"
      : status === "serializing"
        ? "连载"
        : typeof status === "string" && status.trim()
          ? status.trim().slice(0, 4)
          : "同人";

  const titleSize = size === "lg" ? 15 : size === "md" ? 13 : 11;

  return (
    <div className={`novel-cover novel-cover--${size} novel-cover--${coverTheme}`}>
      <span className="novel-cover-badge">{statusLabel}</span>
      <div className="novel-cover-title" style={{ fontSize: `${titleSize}px` }}>
        {title || "未命名"}
      </div>
      <div className="novel-cover-author">{authorPenName || "佚名"}</div>
    </div>
  );
}
