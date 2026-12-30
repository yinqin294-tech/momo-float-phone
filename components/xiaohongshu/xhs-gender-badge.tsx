"use client";

export type XhsGenderKind = "male" | "female" | "unknown";

/** 统一规范化性别字段值，兼容 女/female/f/♀ 与 男/male/m/♂ */
export function resolveXhsGenderKind(raw?: string | null): XhsGenderKind {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return "female";
  if (
    value === "f"
    || value.includes("女")
    || value.includes("♀")
    || value.includes("female")
    || value.includes("girl")
    || value.includes("woman")
  ) {
    return "female";
  }
  if (
    value === "m"
    || value.includes("男")
    || value.includes("♂")
    || value.includes("male")
    || value.includes("boy")
    || value.includes("man")
  ) {
    return "male";
  }
  return "unknown";
}

type XhsGenderIconProps = {
  gender?: string | null;
  size?: number;
  className?: string;
};

/** 零基线偏移标准 inline SVG 性别图标（替代易在 iOS 下沉的 Unicode ♀/♂） */
export function XhsGenderIcon({ gender, size = 12, className }: XhsGenderIconProps) {
  const kind = resolveXhsGenderKind(gender);
  if (kind === "male") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.9}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className={className}
        style={{ width: size, height: size, display: "block", flexShrink: 0 }}
      >
        <circle cx="6.5" cy="9.5" r="3.6" />
        <path d="M9.1 6.9L13.3 2.7" />
        <path d="M9.7 2.7h3.6v3.6" />
      </svg>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
      style={{ width: size, height: size, display: "block", flexShrink: 0 }}
    >
      <circle cx="8" cy="5.7" r="3.5" />
      <path d="M8 9.2v4.9" />
      <path d="M5.7 11.9h4.6" />
    </svg>
  );
}

type XhsGenderPillProps = {
  gender?: string | null;
  label?: string;
  size?: number;
  className?: string;
};

/** 全站统一性别胶囊（用户「我的」页 + 角色主页 + NPC 主页共用） */
export function XhsGenderPill({ gender, label, size = 12, className }: XhsGenderPillProps) {
  const kind = resolveXhsGenderKind(gender);
  const effectiveKind = kind === "male" ? "male" : "female";
  const classes = [
    "xhs-gender-badge",
    `is-${effectiveKind}`,
    label ? "has-label" : "",
    className || "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span className={classes} aria-label={effectiveKind === "male" ? "男" : "女"}>
      <XhsGenderIcon gender={effectiveKind} size={size} />
      {label ? <span className="xhs-gender-badge-label">{label}</span> : null}
    </span>
  );
}
