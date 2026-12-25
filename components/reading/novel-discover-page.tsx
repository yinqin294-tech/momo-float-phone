"use client";

import { useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  ChevronLeft,
  Compass,
  Library,
  LoaderCircle,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Sun,
  Trash2,
  UserCheck,
  Users,
  Wand2,
  X,
} from "lucide-react";
import type { Character } from "@/lib/character-types";
import { ACTIVE_USER_UPDATED_EVENT } from "@/lib/chat-scope-storage";
import {
  discoverNovelPitches,
  generateNovelOutline,
  listAvailableCastCharacters,
  resolveActiveNovelUserIdentity,
} from "@/lib/novel-engine";
import {
  addNovelPoolTag,
  deleteNovelBook,
  makeNovelRecordId,
  normalizeNovelOwnerUserId,
  removeNovelPoolTag,
  saveNovelBook,
  saveNovelUserConfig,
} from "@/lib/novel-storage";
import {
  NOVEL_TAG_CATEGORY_LABELS,
  type NovelBook,
  type NovelCastMember,
  type NovelCastMode,
  type NovelDiscoveryPitch,
  type NovelTagCategoryId,
  type NovelUiTheme,
  type NovelUserConfig,
} from "@/lib/novel-types";
import { NovelCover } from "./novel-cover";

export type ReadingHomeTab = "discover" | "shelf" | "local";

type Props = {
  activeTab: ReadingHomeTab;
  onChangeTab: (tab: ReadingHomeTab) => void;
  userConfig: NovelUserConfig;
  onUpdateConfig: (next: NovelUserConfig) => void;
  novels: NovelBook[];
  onRefreshNovels: () => Promise<void>;
  onOpenNovel: (book: NovelBook) => void;
  onClose: () => void;
};

const CAST_MODE_OPTIONS: Array<{ id: NovelCastMode; label: string; desc: string }> = [
  { id: "1v1", label: "1v1 甜虐", desc: "单角色 × 我" },
  { id: "harem", label: "修罗场/买股", desc: "多角色 × 我" },
  { id: "char_cp", label: "纯角色 CP", desc: "角色们独立演绎" },
  { id: "original", label: "纯原创", desc: "不绑定现有角色" },
];

const TAG_CATEGORIES: NovelTagCategoryId[] = ["worldview", "trope", "style", "custom"];

export function NovelDiscoverPage({
  activeTab,
  onChangeTab,
  userConfig,
  onUpdateConfig,
  novels,
  onRefreshNovels,
  onOpenNovel,
  onClose,
}: Props) {
  const [inspiration, setInspiration] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [tagCategory, setTagCategory] = useState<NovelTagCategoryId>("trope");
  const [newTagText, setNewTagText] = useState("");
  const [editTagsMode, setEditTagsMode] = useState(false);

  const [castMode, setCastMode] = useState<NovelCastMode>("1v1");
  const [availableChars, setAvailableChars] = useState<Character[]>([]);
  const [activeUserName, setActiveUserName] = useState<string>("我");
  const [activeUserId, setActiveUserId] = useState<string>("");
  const [selectedCharIds, setSelectedCharIds] = useState<string[]>([]);

  const [pitches, setPitches] = useState<NovelDiscoveryPitch[]>(
    userConfig.lastDiscoveryPitches ?? [],
  );
  const [discovering, setDiscovering] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [shelfSearch, setShelfSearch] = useState("");
  const [shelfStatusFilter, setShelfStatusFilter] = useState<"all" | "serializing" | "completed">("all");

  // 严格多用户隔离加载当前用户可见角色与身份
  const reloadIdentityAndCast = () => {
    const owner = normalizeNovelOwnerUserId();
    const chars = listAvailableCastCharacters(owner);
    const user = resolveActiveNovelUserIdentity();
    setAvailableChars(chars);
    setActiveUserName(user?.name || "我");
    setActiveUserId(user?.id || "default");
    setSelectedCharIds(prev => {
      const validIds = new Set(chars.map(c => c.id));
      const kept = prev.filter(id => validIds.has(id));
      if (kept.length > 0) return kept;
      return chars[0] ? [chars[0].id] : [];
    });
  };

  useEffect(() => {
    reloadIdentityAndCast();
    if (typeof window === "undefined") return;
    const handler = () => reloadIdentityAndCast();
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, handler);
    window.addEventListener("characters-updated", handler);
    return () => {
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, handler);
      window.removeEventListener("characters-updated", handler);
    };
  }, []);

  useEffect(() => {
    setPitches(userConfig.lastDiscoveryPitches ?? []);
  }, [userConfig.lastDiscoveryPitches]);

  const effectiveCastMembers: NovelCastMember[] = useMemo(() => {
    const members: NovelCastMember[] = [];
    if (castMode !== "original") {
      const idsToUse = castMode === "1v1" ? selectedCharIds.slice(0, 1) : selectedCharIds;
      for (const id of idsToUse) {
        const ch = availableChars.find(c => c.id === id);
        if (ch) {
          members.push({ kind: "character", id: ch.id, name: ch.name });
        }
      }
    }
    if (castMode === "1v1" || castMode === "harem") {
      members.push({ kind: "user", id: activeUserId || "default", name: activeUserName });
    }
    return members;
  }, [castMode, selectedCharIds, availableChars, activeUserId, activeUserName]);

  function handleToggleTheme() {
    const nextTheme: NovelUiTheme =
      userConfig.uiTheme === "dark-atelier" ? "clean-site" : "dark-atelier";
    const saved = saveNovelUserConfig({ uiTheme: nextTheme });
    onUpdateConfig(saved);
  }

  function handleToggleTag(tag: string) {
    setSelectedTags(prev =>
      prev.includes(tag) ? prev.filter(t => t !== tag) : [...prev, tag].slice(0, 10),
    );
  }

  function handleAddTag() {
    const clean = newTagText.trim();
    if (!clean) return;
    const saved = addNovelPoolTag(tagCategory, clean);
    onUpdateConfig(saved);
    setSelectedTags(prev => (prev.includes(clean) ? prev : [...prev, clean].slice(0, 10)));
    setNewTagText("");
  }

  function handleRemoveTag(category: NovelTagCategoryId, tag: string) {
    const saved = removeNovelPoolTag(category, tag);
    onUpdateConfig(saved);
    setSelectedTags(prev => prev.filter(t => t !== tag));
  }

  function handleToggleChar(charId: string) {
    if (castMode === "1v1") {
      setSelectedCharIds([charId]);
      return;
    }
    setSelectedCharIds(prev =>
      prev.includes(charId) ? prev.filter(id => id !== charId) : [...prev, charId],
    );
  }

  function validateCastBeforeGenerate(): string | null {
    if (castMode === "1v1" && selectedCharIds.length === 0) {
      return "1v1 模式请至少选择 1 位参演角色（或切换到「纯原创」模式）";
    }
    if (castMode === "harem" && selectedCharIds.length < 1) {
      return "修罗场/买股模式请至少选择 1 位参演角色";
    }
    if (castMode === "char_cp" && selectedCharIds.length < 2) {
      return "纯角色 CP 模式请至少选择 2 位参演角色";
    }
    return null;
  }

  async function handleDiscoverPitches() {
    const err = validateCastBeforeGenerate();
    if (err) {
      setErrorMsg(err);
      return;
    }
    setErrorMsg(null);
    setDiscovering(true);
    try {
      const list = await discoverNovelPitches({
        inspirationPrompt: inspiration,
        selectedTags,
        castMode,
        castMembers: effectiveCastMembers,
        count: 4,
      });
      setPitches(list);
      const saved = saveNovelUserConfig({ lastDiscoveryPitches: list });
      onUpdateConfig(saved);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "刷书单失败，请检查阅读/全局 API 配置");
    } finally {
      setDiscovering(false);
    }
  }

  async function handleCreateBook(pitch?: NovelDiscoveryPitch) {
    const err = validateCastBeforeGenerate();
    if (err) {
      setErrorMsg(err);
      return;
    }
    const key = pitch ? pitch.id : "__direct__";
    setErrorMsg(null);
    setOpeningId(key);
    try {
      const outlineRes = await generateNovelOutline({
        inspirationPrompt: inspiration,
        selectedTags,
        castMode,
        castMembers: effectiveCastMembers,
        pitch: pitch ?? null,
      });

      const ownerUserId = normalizeNovelOwnerUserId();
      const primaryChar = effectiveCastMembers.find(m => m.kind === "character");
      const now = new Date().toISOString();

      const newBook: NovelBook = {
        id: makeNovelRecordId("novel"),
        ownerUserId,
        title: outlineRes.title,
        authorPenName: outlineRes.authorPenName,
        summary: outlineRes.summary,
        tags: outlineRes.tags,
        inspirationPrompt: inspiration.trim() || pitch?.hookLine || "",
        castMode,
        castMembers: effectiveCastMembers,
        primaryCharacterId: primaryChar?.id,
        status: "serializing",
        coverTheme: outlineRes.coverTheme,
        outline: outlineRes.outline,
        coreSettings: outlineRes.coreSettings,
        targetChapterHint: outlineRes.targetChapterHint,
        totalChapters: 0,
        totalWordCount: 0,
        enableComments: userConfig.defaultEnableComments,
        windowThreshold: userConfig.defaultWindowThreshold,
        recentFullChapters: userConfig.defaultRecentFullChapters,
        lastReadChapterIndex: 0,
        createdAt: now,
        updatedAt: now,
      };

      await saveNovelBook(newBook);
      await onRefreshNovels();
      onOpenNovel(newBook);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "开书大纲生成失败，请检查 API 配置");
    } finally {
      setOpeningId(null);
    }
  }

  async function handleDeleteBook(book: NovelBook) {
    if (!confirm(`确定删除《${book.title}》及全部章节和评论吗？`)) return;
    await deleteNovelBook(book.id, book.ownerUserId);
    await onRefreshNovels();
  }

  const filteredNovels = useMemo(() => {
    const q = shelfSearch.trim().toLowerCase();
    return novels.filter(book => {
      if (shelfStatusFilter !== "all" && book.status !== shelfStatusFilter) return false;
      if (!q) return true;
      return (
        book.title.toLowerCase().includes(q) ||
        book.authorPenName.toLowerCase().includes(q) ||
        book.tags.some(t => t.toLowerCase().includes(q)) ||
        book.castMembers.some(m => m.name.toLowerCase().includes(q))
      );
    });
  }, [novels, shelfSearch, shelfStatusFilter]);

  const currentPoolTags = userConfig.tagPool[tagCategory] ?? [];

  return (
    <div className="novel-app-root" data-novel-theme={userConfig.uiTheme}>
      {/* 顶栏（严格 iOS 安全区） */}
      <header className="novel-header">
        <div className="novel-header-row">
          <button
            type="button"
            className="novel-icon-btn"
            onClick={onClose}
            aria-label="返回桌面"
          >
            <ChevronLeft size={19} />
          </button>

          <div className="novel-tabs" role="tablist">
            <button
              type="button"
              className="novel-tab-btn"
              data-active={activeTab === "discover"}
              onClick={() => onChangeTab("discover")}
            >
              发现
            </button>
            <button
              type="button"
              className="novel-tab-btn"
              data-active={activeTab === "shelf"}
              onClick={() => onChangeTab("shelf")}
            >
              书架{novels.length > 0 ? ` · ${novels.length}` : ""}
            </button>
            <button
              type="button"
              className="novel-tab-btn"
              data-active={activeTab === "local"}
              onClick={() => onChangeTab("local")}
            >
              本地电子书
            </button>
          </div>

          <button
            type="button"
            className="novel-icon-btn"
            onClick={handleToggleTheme}
            title={
              userConfig.uiTheme === "dark-atelier"
                ? "切换到清爽同人站风"
                : "切换到暗夜同人氛围风"
            }
            aria-label="切换阅读站主题"
          >
            {userConfig.uiTheme === "dark-atelier" ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        </div>
      </header>

      {/* ── Tab 1: 发现与搜书页（AO3 标签检索 + 暗夜灵感台） ── */}
      {activeTab === "discover" && (
        <main className="novel-scroll-body">
          {/* 顶部灵感与搜索卡片 */}
          <section className="novel-card">
            <div className="novel-section-label">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Sparkles size={13} style={{ color: "var(--nv-accent)" }} />
                INSPIRATION DESK · 脑洞与搜书台
              </span>
              <span style={{ fontSize: 10.5, fontWeight: 500, letterSpacing: 0 }}>
                当前身份：{activeUserName}
              </span>
            </div>
            <textarea
              className="novel-textarea"
              rows={3}
              value={inspiration}
              onChange={e => setInspiration(e.target.value)}
              placeholder="输入脑洞、想看的梗、名场面或检索词…（例如：暴雨夜在旧书店重逢，嘴硬心软却偷偷留着当年那把伞）"
            />
            {selectedTags.length > 0 && (
              <div className="novel-pill-wrap" style={{ marginTop: 10 }}>
                {selectedTags.map(tag => (
                  <button
                    key={tag}
                    type="button"
                    className="novel-pill"
                    data-selected="true"
                    onClick={() => handleToggleTag(tag)}
                  >
                    <span>#{tag}</span>
                    <X size={11} />
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setSelectedTags([])}
                  style={{
                    border: 0,
                    background: "transparent",
                    color: "var(--nv-text-muted)",
                    fontSize: 11,
                    cursor: "pointer",
                  }}
                >
                  清空标签
                </button>
              </div>
            )}
          </section>

          {/* 参演阵容选择器（严格多用户隔离） */}
          <section className="novel-card">
            <div className="novel-section-label">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                <Users size={13} style={{ color: "var(--nv-accent)" }} />
                CAST · 参演阵容
              </span>
              <span style={{ fontSize: 10.5, fontWeight: 500, letterSpacing: 0 }}>
                {castMode === "original"
                  ? "纯原创 · 走阅读默认绑定"
                  : `已选 ${effectiveCastMembers.map(m => m.name).join(" × ") || "未选"}`}
              </span>
            </div>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: 7,
                marginBottom: castMode === "original" ? 0 : 11,
              }}
            >
              {CAST_MODE_OPTIONS.map(opt => {
                const active = castMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setCastMode(opt.id);
                      if (opt.id === "1v1" && selectedCharIds.length > 1) {
                        setSelectedCharIds(selectedCharIds.slice(0, 1));
                      }
                    }}
                    style={{
                      textAlign: "left",
                      padding: "8px 10px",
                      borderRadius: 12,
                      border: `1px solid ${active ? "var(--nv-border-strong)" : "var(--nv-border)"}`,
                      background: active ? "var(--nv-accent-soft)" : "var(--nv-bg-soft)",
                      cursor: "pointer",
                    }}
                  >
                    <div
                      style={{
                        fontSize: 12.5,
                        fontWeight: 700,
                        color: active ? "var(--nv-accent)" : "var(--nv-text)",
                      }}
                    >
                      {opt.label}
                    </div>
                    <div style={{ fontSize: 10.5, color: "var(--nv-text-muted)", marginTop: 1 }}>
                      {opt.desc}
                    </div>
                  </button>
                );
              })}
            </div>

            {castMode !== "original" && (
              <div>
                {availableChars.length === 0 ? (
                  <div style={{ fontSize: 12, color: "var(--nv-text-muted)", padding: "6px 2px" }}>
                    当前用户身份下暂无可用角色，请先创建角色卡，或切换到「纯原创」模式。
                  </div>
                ) : (
                  <div className="novel-pill-wrap">
                    {(castMode === "1v1" || castMode === "harem") && (
                      <span
                        className="novel-pill"
                        data-selected="true"
                        style={{ cursor: "default" }}
                      >
                        <UserCheck size={12} />
                        {activeUserName}（你）
                      </span>
                    )}
                    {availableChars.map(ch => {
                      const selected = selectedCharIds.includes(ch.id);
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          className="novel-pill"
                          data-selected={selected}
                          onClick={() => handleToggleChar(ch.id)}
                        >
                          {ch.avatar ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={ch.avatar}
                              alt=""
                              style={{
                                width: 16,
                                height: 16,
                                borderRadius: "50%",
                                objectFit: "cover",
                              }}
                            />
                          ) : null}
                          <span>{ch.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* INSPIRATIONS 胶囊标签池（多选混搭 + 自定义增删） */}
          <section className="novel-card">
            <div className="novel-section-label">
              <span>INSPIRATIONS · 标签检索池</span>
              <button
                type="button"
                onClick={() => setEditTagsMode(v => !v)}
                style={{
                  border: 0,
                  background: "transparent",
                  color: editTagsMode ? "var(--nv-accent)" : "var(--nv-text-muted)",
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {editTagsMode ? "完成管理" : "管理 / 删标签"}
              </button>
            </div>

            <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 8, marginBottom: 4 }}>
              {TAG_CATEGORIES.map(cat => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setTagCategory(cat)}
                  className="novel-pill"
                  data-selected={tagCategory === cat}
                  style={{ fontSize: 11.5, padding: "4px 10px", whiteSpace: "nowrap" }}
                >
                  {NOVEL_TAG_CATEGORY_LABELS[cat]}
                </button>
              ))}
            </div>

            <div className="novel-pill-wrap">
              {currentPoolTags.length === 0 ? (
                <span style={{ fontSize: 12, color: "var(--nv-text-muted)" }}>
                  这个分组还没有标签，在下方输入即可随时添加～
                </span>
              ) : (
                currentPoolTags.map(tag => {
                  const selected = selectedTags.includes(tag);
                  return (
                    <span
                      key={tag}
                      className="novel-pill"
                      data-selected={selected}
                      onClick={() => handleToggleTag(tag)}
                    >
                      <span>{tag}</span>
                      {editTagsMode && (
                        <button
                          type="button"
                          className="novel-pill-remove"
                          aria-label={`删除标签 ${tag}`}
                          onClick={e => {
                            e.stopPropagation();
                            handleRemoveTag(tagCategory, tag);
                          }}
                        >
                          <X size={10} />
                        </button>
                      )}
                    </span>
                  );
                })
              )}
            </div>

            <div style={{ display: "flex", gap: 7, marginTop: 11 }}>
              <input
                className="novel-input"
                value={newTagText}
                onChange={e => setNewTagText(e.target.value)}
                onKeyDown={e => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddTag();
                  }
                }}
                placeholder={`添加到「${NOVEL_TAG_CATEGORY_LABELS[tagCategory]}」…`}
                style={{ flex: 1, padding: "7px 11px", fontSize: 12.5 }}
              />
              <button
                type="button"
                className="novel-btn-secondary"
                onClick={handleAddTag}
                disabled={!newTagText.trim()}
                style={{ padding: "7px 12px", fontSize: 12 }}
              >
                <Plus size={14} />
                添加
              </button>
            </div>
          </section>

          {/* 双模式开书行动条 */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <button
              type="button"
              className="novel-btn-secondary"
              disabled={discovering || openingId !== null}
              onClick={() => void handleDiscoverPitches()}
              style={{ padding: "12px 10px" }}
            >
              {discovering ? (
                <LoaderCircle size={15} className="animate-spin" />
              ) : (
                <Compass size={15} />
              )}
              {pitches.length > 0 ? "逛站·换一批书单" : "逛站·刷书单"}
            </button>
            <button
              type="button"
              className="novel-btn-primary"
              disabled={discovering || openingId !== null}
              onClick={() => void handleCreateBook()}
              style={{ padding: "12px 10px" }}
            >
              {openingId === "__direct__" ? (
                <LoaderCircle size={15} className="animate-spin" />
              ) : (
                <Wand2 size={15} />
              )}
              直出·立即开书
            </button>
          </div>

          {errorMsg && (
            <div
              style={{
                borderRadius: 12,
                padding: "10px 12px",
                fontSize: 12.5,
                color: "#e06c86",
                background: "var(--nv-rose-soft)",
                border: "1px solid rgba(224,108,134,0.28)",
              }}
            >
              {errorMsg}
            </div>
          )}

          {/* 逛站刷出的书单候选卡片 */}
          {pitches.length > 0 && (
            <section style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div className="novel-section-label" style={{ marginBottom: 2, paddingInline: 2 }}>
                <span>DISCOVERY FEED · 站内推荐书单（点击开写）</span>
                <button
                  type="button"
                  disabled={discovering || openingId !== null}
                  onClick={() => void handleDiscoverPitches()}
                  style={{
                    border: 0,
                    background: "transparent",
                    color: "var(--nv-accent)",
                    fontSize: 11.5,
                    fontWeight: 600,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    cursor: "pointer",
                  }}
                >
                  <RefreshCw size={12} className={discovering ? "animate-spin" : ""} />
                  换一批
                </button>
              </div>

              {pitches.map(pitch => {
                const isOpening = openingId === pitch.id;
                return (
                  <article
                    key={pitch.id}
                    className="novel-card"
                    style={{
                      display: "flex",
                      gap: 12,
                      cursor: openingId ? "wait" : "pointer",
                      opacity: openingId && !isOpening ? 0.65 : 1,
                    }}
                    onClick={() => {
                      if (!openingId && !discovering) void handleCreateBook(pitch);
                    }}
                  >
                    <NovelCover
                      title={pitch.title}
                      authorPenName={pitch.authorPenName}
                      coverTheme={pitch.coverTheme}
                      status={pitch.statusBadge}
                      size="md"
                    />
                    <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 6 }}>
                      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 6 }}>
                        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, lineHeight: 1.3 }}>
                          {pitch.title}
                        </h3>
                        <span
                          style={{
                            flex: "none",
                            fontSize: 10,
                            fontWeight: 700,
                            padding: "2px 7px",
                            borderRadius: 999,
                            background: "var(--nv-accent-soft)",
                            color: "var(--nv-accent)",
                          }}
                        >
                          {pitch.statusBadge}
                        </span>
                      </div>
                      <div style={{ fontSize: 11.5, color: "var(--nv-text-muted)" }}>
                        作者：{pitch.authorPenName} · {pitch.estimatedChapters}
                      </div>
                      {pitch.hookLine && (
                        <div
                          style={{
                            fontSize: 12,
                            color: "var(--nv-accent)",
                            fontStyle: "italic",
                            lineHeight: 1.45,
                          }}
                        >
                          “{pitch.hookLine}”
                        </div>
                      )}
                      <p
                        style={{
                          margin: 0,
                          fontSize: 12.5,
                          lineHeight: 1.55,
                          color: "var(--nv-text-secondary)",
                          display: "-webkit-box",
                          WebkitLineClamp: 3,
                          WebkitBoxOrient: "vertical",
                          overflow: "hidden",
                        }}
                      >
                        {pitch.blurb}
                      </p>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: 2 }}>
                        {pitch.tags.slice(0, 4).map(t => (
                          <span
                            key={t}
                            style={{
                              fontSize: 10.5,
                              padding: "2px 7px",
                              borderRadius: 999,
                              background: "var(--nv-bg-soft)",
                              color: "var(--nv-text-secondary)",
                            }}
                          >
                            #{t}
                          </span>
                        ))}
                      </div>
                      <div
                        style={{
                          marginTop: 2,
                          fontSize: 11.5,
                          fontWeight: 600,
                          color: "var(--nv-accent)",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 4,
                        }}
                      >
                        {isOpening ? (
                          <>
                            <LoaderCircle size={12} className="animate-spin" />
                            正在生成大纲并开书…
                          </>
                        ) : (
                          <>点击正式开书 →</>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </section>
          )}
        </main>
      )}

      {/* ── Tab 2: 我的书架（严格按当前用户隔离） ── */}
      {activeTab === "shelf" && (
        <main className="novel-scroll-body">
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <div style={{ position: "relative", flex: 1 }}>
              <Search
                size={14}
                style={{
                  position: "absolute",
                  left: 11,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--nv-text-muted)",
                }}
              />
              <input
                className="novel-input"
                value={shelfSearch}
                onChange={e => setShelfSearch(e.target.value)}
                placeholder="搜书名、笔名、标签或参演角色…"
                style={{ paddingLeft: 32, paddingTop: 8, paddingBottom: 8, fontSize: 13 }}
              />
            </div>
          </div>

          <div style={{ display: "flex", gap: 6 }}>
            {(
              [
                ["all", "全部"],
                ["serializing", "连载中"],
                ["completed", "已完结"],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className="novel-pill"
                data-selected={shelfStatusFilter === val}
                onClick={() => setShelfStatusFilter(val)}
              >
                {label}
              </button>
            ))}
          </div>

          {filteredNovels.length === 0 ? (
            <div
              className="novel-card"
              style={{ textAlign: "center", padding: "36px 18px", color: "var(--nv-text-muted)" }}
            >
              <Library size={28} style={{ margin: "0 auto 10px", opacity: 0.55 }} />
              <div style={{ fontSize: 14, fontWeight: 600, color: "var(--nv-text-secondary)" }}>
                {novels.length === 0 ? "书架还是空的" : "没有找到匹配的作品"}
              </div>
              <div style={{ fontSize: 12, marginTop: 6 }}>
                去「发现」页挑标签刷书单，或直接按脑洞开一本专属同人文吧
              </div>
              {novels.length === 0 && (
                <button
                  type="button"
                  className="novel-btn-primary"
                  style={{ marginTop: 14 }}
                  onClick={() => onChangeTab("discover")}
                >
                  <Sparkles size={14} />
                  去灵感台开书
                </button>
              )}
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 11 }}>
              {filteredNovels.map(book => (
                <article
                  key={book.id}
                  className="novel-card"
                  style={{ display: "flex", gap: 12, cursor: "pointer" }}
                  onClick={() => onOpenNovel(book)}
                >
                  <NovelCover
                    title={book.title}
                    authorPenName={book.authorPenName}
                    coverTheme={book.coverTheme}
                    status={book.status}
                    size="sm"
                  />
                  <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 5 }}>
                    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 6 }}>
                      <h3
                        style={{
                          margin: 0,
                          fontSize: 15,
                          fontWeight: 700,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {book.title}
                      </h3>
                      <button
                        type="button"
                        aria-label="删除本书"
                        onClick={e => {
                          e.stopPropagation();
                          void handleDeleteBook(book);
                        }}
                        style={{
                          border: 0,
                          background: "transparent",
                          color: "var(--nv-text-muted)",
                          padding: 2,
                          cursor: "pointer",
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                    <div style={{ fontSize: 11.5, color: "var(--nv-text-muted)" }}>
                      {book.authorPenName} ·{" "}
                      {book.castMembers.length > 0
                        ? book.castMembers.map(m => m.name).join(" × ")
                        : "纯原创"}
                    </div>
                    <p
                      style={{
                        margin: 0,
                        fontSize: 12,
                        lineHeight: 1.5,
                        color: "var(--nv-text-secondary)",
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                      }}
                    >
                      {book.summary}
                    </p>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        fontSize: 11,
                        color: "var(--nv-text-muted)",
                        marginTop: 2,
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <BookOpen size={12} />
                        {book.totalChapters} 章 · {(book.totalWordCount / 1000).toFixed(1)}k 字
                      </span>
                      <span style={{ color: "var(--nv-accent)", fontWeight: 600 }}>
                        {book.totalChapters > 0
                          ? `读至第 ${Math.min(book.totalChapters, book.lastReadChapterIndex + 1)} 章`
                          : "待写第 1 章"}
                      </span>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
        </main>
      )}
    </div>
  );
}
