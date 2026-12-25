"use client";

import { useEffect, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  Flag,
  LoaderCircle,
  MessageSquare,
  PenLine,
  Send,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { generateNovelChapter } from "@/lib/novel-engine";
import {
  deleteNovelChapter,
  listNovelChapters,
  saveNovelChapterAndSyncBook,
  saveNovelComments,
  updateNovelBook,
} from "@/lib/novel-storage";
import type { NovelBook, NovelChapter, NovelUiTheme } from "@/lib/novel-types";
import { NovelCover } from "./novel-cover";

type Props = {
  book: NovelBook;
  uiTheme: NovelUiTheme;
  onBack: () => void;
  onBookUpdated: (next: NovelBook) => void;
  onOpenReader: (chapterIndex: number) => void;
  /** 阶段 3 聊天联动「发给角色一起看」回调（阶段 2 预留按钮位） */
  onShareBook?: (book: NovelBook, chapter?: NovelChapter | null) => void;
};

export function NovelDetailPage({
  book,
  uiTheme,
  onBack,
  onBookUpdated,
  onOpenReader,
  onShareBook,
}: Props) {
  const [chapters, setChapters] = useState<NovelChapter[]>([]);
  const [loadingChapters, setLoadingChapters] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  // 大纲与设定抽屉
  const [showOutlineDrawer, setShowOutlineDrawer] = useState(false);
  const [draftTitle, setDraftTitle] = useState(book.title);
  const [draftPenName, setDraftPenName] = useState(book.authorPenName);
  const [draftSummary, setDraftSummary] = useState(book.summary);
  const [draftOutline, setDraftOutline] = useState(book.outline);
  const [draftCoreSettings, setDraftCoreSettings] = useState(book.coreSettings);
  const [draftStatus, setDraftStatus] = useState(book.status);
  const [draftEnableComments, setDraftEnableComments] = useState(book.enableComments);
  const [draftWindowThreshold, setDraftWindowThreshold] = useState(book.windowThreshold);
  const [draftRecentFull, setDraftRecentFull] = useState(book.recentFullChapters);
  const [savingMeta, setSavingMeta] = useState(false);

  useEffect(() => {
    let active = true;
    setLoadingChapters(true);
    void listNovelChapters(book.id, book.ownerUserId).then(list => {
      if (!active) return;
      setChapters(list);
      setLoadingChapters(false);
    });
    return () => {
      active = false;
    };
  }, [book.id, book.ownerUserId, book.totalChapters, book.updatedAt]);

  useEffect(() => {
    setDraftTitle(book.title);
    setDraftPenName(book.authorPenName);
    setDraftSummary(book.summary);
    setDraftOutline(book.outline);
    setDraftCoreSettings(book.coreSettings);
    setDraftStatus(book.status);
    setDraftEnableComments(book.enableComments);
    setDraftWindowThreshold(book.windowThreshold);
    setDraftRecentFull(book.recentFullChapters);
  }, [book]);

  function flashNotice(text: string) {
    setNoticeMsg(text);
    setTimeout(() => setNoticeMsg(curr => (curr === text ? null : curr)), 2600);
  }

  async function handleSaveOutline() {
    setSavingMeta(true);
    try {
      const updated = await updateNovelBook(
        book.id,
        {
          title: draftTitle.trim() || book.title,
          authorPenName: draftPenName.trim() || book.authorPenName,
          summary: draftSummary.trim() || book.summary,
          outline: draftOutline.trim(),
          coreSettings: draftCoreSettings.trim(),
          status: draftStatus,
          enableComments: draftEnableComments,
          windowThreshold: Math.max(1, Math.min(12, Number(draftWindowThreshold) || 3)),
          recentFullChapters: Math.max(1, Math.min(5, Number(draftRecentFull) || 2)),
        },
        book.ownerUserId,
      );
      if (updated) {
        onBookUpdated(updated);
        setShowOutlineDrawer(false);
        flashNotice("大纲与连载设置已保存");
      }
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleGenerateChapter(isFinale = false) {
    setErrorMsg(null);
    setGenerating(true);
    try {
      const { chapter, generatedComments } = await generateNovelChapter({
        book,
        existingChapters: chapters,
        isFinale,
      });
      const synced = await saveNovelChapterAndSyncBook(chapter);
      if (generatedComments.length > 0) {
        await saveNovelComments(generatedComments);
      }
      const nextChapters = [...chapters, synced.chapter].sort((a, b) => a.index - b.index);
      setChapters(nextChapters);
      if (synced.book) {
        onBookUpdated(synced.book);
      }
      onOpenReader(synced.chapter.index);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "章节生成失败，请稍后重试");
    } finally {
      setGenerating(false);
    }
  }

  async function handleDeleteChapter(ch: NovelChapter) {
    if (!confirm(`确定删除第 ${ch.index + 1} 章《${ch.title}》吗？`)) return;
    const ok = await deleteNovelChapter(ch.id, book.ownerUserId);
    if (ok) {
      const next = await listNovelChapters(book.id, book.ownerUserId);
      setChapters(next);
      const refreshed = await updateNovelBook(book.id, {}, book.ownerUserId);
      if (refreshed) onBookUpdated(refreshed);
    }
  }

  function handleShareClick() {
    if (onShareBook) {
      const latest = chapters[book.lastReadChapterIndex] ?? chapters[chapters.length - 1] ?? null;
      onShareBook(book, latest);
    } else {
      flashNotice("「发给角色一起看」聊天联动将在阶段 3 接入，入口已就位");
    }
  }

  const primaryReadIndex = Math.max(
    0,
    Math.min(book.lastReadChapterIndex, Math.max(0, chapters.length - 1)),
  );

  return (
    <div className="novel-app-root" data-novel-theme={uiTheme}>
      {/* 顶栏（严格 iOS 安全区） */}
      <header className="novel-header">
        <div className="novel-header-row">
          <button type="button" className="novel-icon-btn" onClick={onBack} aria-label="返回">
            <ChevronLeft size={19} />
          </button>
          <span
            style={{
              fontSize: 14,
              fontWeight: 700,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: 1,
              textAlign: "center",
            }}
          >
            作品详情
          </span>
          <button
            type="button"
            className="novel-icon-btn"
            onClick={() => setShowOutlineDrawer(true)}
            aria-label="编辑大纲与设置"
            title="故事大纲与连载设置"
          >
            <SlidersHorizontal size={16} />
          </button>
        </div>
      </header>

      <main className="novel-scroll-body">
        {/* 书籍头卡 */}
        <section className="novel-card" style={{ display: "flex", gap: 14 }}>
          <NovelCover
            title={book.title}
            authorPenName={book.authorPenName}
            coverTheme={book.coverTheme}
            status={book.status}
            size="lg"
          />
          <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 7 }}>
            <h1 style={{ margin: 0, fontSize: 18, fontWeight: 800, lineHeight: 1.3 }}>
              {book.title}
            </h1>
            <div style={{ fontSize: 12.5, color: "var(--nv-text-secondary)" }}>
              作者：<strong style={{ color: "var(--nv-text)" }}>{book.authorPenName}</strong>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background:
                    book.status === "completed" ? "var(--nv-rose-soft)" : "var(--nv-accent-soft)",
                  color: book.status === "completed" ? "var(--nv-rose)" : "var(--nv-accent)",
                }}
              >
                {book.status === "completed" ? "已完结" : "连载中"}
              </span>
              <span style={{ fontSize: 11.5, color: "var(--nv-text-muted)" }}>
                {chapters.length} 章 · {(book.totalWordCount / 1000).toFixed(1)}k 字
              </span>
            </div>

            <div className="novel-pill-wrap" style={{ gap: 5 }}>
              {book.castMembers.length > 0 ? (
                book.castMembers.map(m => (
                  <span
                    key={`${m.kind}:${m.id}`}
                    style={{
                      fontSize: 11,
                      padding: "2px 8px",
                      borderRadius: 999,
                      background: "var(--nv-bg-soft)",
                      border: "1px solid var(--nv-border)",
                      color: "var(--nv-text-secondary)",
                    }}
                  >
                    {m.kind === "user" ? `${m.name}(你)` : m.name}
                  </span>
                ))
              ) : (
                <span
                  style={{
                    fontSize: 11,
                    padding: "2px 8px",
                    borderRadius: 999,
                    background: "var(--nv-bg-soft)",
                    color: "var(--nv-text-muted)",
                  }}
                >
                  纯原创阵容
                </span>
              )}
            </div>
          </div>
        </section>

        {/* 标签与完整简介 */}
        <section className="novel-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="novel-pill-wrap" style={{ gap: 6 }}>
            {book.tags.map(tag => (
              <span
                key={tag}
                style={{
                  fontSize: 11.5,
                  padding: "3px 9px",
                  borderRadius: 999,
                  background: "var(--nv-accent-soft)",
                  color: "var(--nv-accent)",
                  fontWeight: 600,
                }}
              >
                #{tag}
              </span>
            ))}
          </div>
          <p
            style={{
              margin: 0,
              fontSize: 13.5,
              lineHeight: 1.75,
              color: "var(--nv-text-secondary)",
              whiteSpace: "pre-wrap",
            }}
          >
            {book.summary}
          </p>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 10,
              paddingTop: 8,
              borderTop: "1px solid var(--nv-border)",
              fontSize: 11.5,
              color: "var(--nv-text-muted)",
            }}
          >
            <span>防吃书窗口：超过 {book.windowThreshold} 章折叠，保留最近 {book.recentFullChapters} 章全文</span>
            <span>·</span>
            <span>评论区：{book.enableComments ? "开启" : "关闭"}</span>
          </div>
        </section>

        {/* 核心操作卡片：故事大纲抽屉 & 发给角色一起看 */}
        <section style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
          <button
            type="button"
            className="novel-btn-secondary"
            onClick={() => setShowOutlineDrawer(true)}
          >
            <FileText size={15} />
            故事大纲与设定
          </button>
          <button
            type="button"
            className="novel-btn-secondary"
            onClick={handleShareClick}
          >
            <Send size={15} />
            发给角色一起看
          </button>
        </section>

        {noticeMsg && (
          <div
            style={{
              borderRadius: 12,
              padding: "9px 12px",
              fontSize: 12.5,
              color: "var(--nv-accent)",
              background: "var(--nv-accent-soft)",
              textAlign: "center",
            }}
          >
            {noticeMsg}
          </div>
        )}

        {errorMsg && (
          <div
            style={{
              borderRadius: 12,
              padding: "9px 12px",
              fontSize: 12.5,
              color: "#e06c86",
              background: "var(--nv-rose-soft)",
            }}
          >
            {errorMsg}
          </div>
        )}

        {/* 章节目录 */}
        <section className="novel-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="novel-section-label" style={{ marginBottom: 2 }}>
            <span>CHAPTERS · 章节目录（{chapters.length}）</span>
            <button
              type="button"
              onClick={() => setShowOutlineDrawer(true)}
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
              <PenLine size={12} />
              微调大纲
            </button>
          </div>

          {loadingChapters ? (
            <div style={{ padding: 20, textAlign: "center", fontSize: 12.5, color: "var(--nv-text-muted)" }}>
              加载章节目录…
            </div>
          ) : chapters.length === 0 ? (
            <div style={{ textAlign: "center", padding: "18px 8px" }}>
              <div style={{ fontSize: 13, color: "var(--nv-text-secondary)", marginBottom: 12 }}>
                总大纲与核心设定已就绪，随时可以开写第 1 章（先点上方「故事大纲与设定」微调也可以）
              </div>
              <button
                type="button"
                className="novel-btn-primary"
                disabled={generating}
                onClick={() => void handleGenerateChapter(false)}
              >
                {generating ? (
                  <LoaderCircle size={15} className="animate-spin" />
                ) : (
                  <Sparkles size={15} />
                )}
                {generating ? "正在生成第 1 章与伴生摘要…" : "生成第 1 章"}
              </button>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
              {chapters.map(ch => (
                <div
                  key={ch.id}
                  onClick={() => onOpenReader(ch.index)}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    padding: "10px 11px",
                    borderRadius: 12,
                    background: "var(--nv-bg-soft)",
                    border: "1px solid var(--nv-border)",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        第 {ch.index + 1} 章 · {ch.title}
                      </span>
                      {ch.isFinale && (
                        <span
                          style={{
                            flex: "none",
                            fontSize: 10,
                            fontWeight: 700,
                            padding: "1px 6px",
                            borderRadius: 999,
                            background: "var(--nv-rose-soft)",
                            color: "var(--nv-rose)",
                          }}
                        >
                          大结局
                        </span>
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: "var(--nv-text-muted)",
                        marginTop: 3,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {ch.wordCount} 字 · 摘要：{ch.summary.coreEvents}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button
                      type="button"
                      aria-label="删除章节"
                      onClick={e => {
                        e.stopPropagation();
                        void handleDeleteChapter(ch);
                      }}
                      style={{
                        border: 0,
                        background: "transparent",
                        color: "var(--nv-text-muted)",
                        padding: 4,
                        cursor: "pointer",
                      }}
                    >
                      <Trash2 size={13} />
                    </button>
                    <ChevronRight size={15} style={{ color: "var(--nv-text-muted)" }} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>

      {/* 底部行动栏（严格 iOS 底部安全区） */}
      <footer className="novel-footer-bar" style={{ background: "var(--nv-header-bg)" }}>
        {chapters.length > 0 ? (
          <>
            <button
              type="button"
              className="novel-btn-primary"
              style={{ flex: 1.4 }}
              onClick={() => onOpenReader(primaryReadIndex)}
            >
              <BookOpen size={15} />
              {book.lastReadChapterIndex > 0
                ? `继续读第 ${primaryReadIndex + 1} 章`
                : "开始阅读"}
            </button>
            {book.status !== "completed" && (
              <button
                type="button"
                className="novel-btn-secondary"
                style={{ flex: 1 }}
                disabled={generating}
                onClick={() => void handleGenerateChapter(false)}
              >
                {generating ? <LoaderCircle size={14} className="animate-spin" /> : <Sparkles size={14} />}
                续写第 {chapters.length + 1} 章
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            className="novel-btn-primary"
            style={{ flex: 1 }}
            disabled={generating}
            onClick={() => void handleGenerateChapter(false)}
          >
            {generating ? <LoaderCircle size={15} className="animate-spin" /> : <Sparkles size={15} />}
            {generating ? "正在生成第 1 章…" : "立即生成第 1 章"}
          </button>
        )}
      </footer>

      {/* 故事大纲与核心设定抽屉（严格 iOS 底部安全区） */}
      {showOutlineDrawer && (
        <div className="novel-sheet-backdrop" onClick={() => setShowOutlineDrawer(false)}>
          <div
            className="novel-sheet-panel"
            style={{ background: "var(--nv-bg-elevated)", color: "var(--nv-text)" }}
            onClick={e => e.stopPropagation()}
          >
            <div className="novel-sheet-header">
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <FileText size={16} style={{ color: "var(--nv-accent)" }} />
                <strong style={{ fontSize: 15 }}>故事大纲与连载设定</strong>
              </div>
              <button
                type="button"
                className="novel-icon-btn"
                onClick={() => setShowOutlineDrawer(false)}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>

            <div className="novel-sheet-scroll" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div>
                <div className="novel-section-label">书名与作者笔名</div>
                <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 8 }}>
                  <input
                    className="novel-input"
                    value={draftTitle}
                    onChange={e => setDraftTitle(e.target.value)}
                    placeholder="书名"
                  />
                  <input
                    className="novel-input"
                    value={draftPenName}
                    onChange={e => setDraftPenName(e.target.value)}
                    placeholder="笔名"
                  />
                </div>
              </div>

              <div>
                <div className="novel-section-label">作品简介</div>
                <textarea
                  className="novel-textarea"
                  rows={3}
                  value={draftSummary}
                  onChange={e => setDraftSummary(e.target.value)}
                />
              </div>

              <div>
                <div className="novel-section-label">故事总大纲（随时可微调剧情走向与结局）</div>
                <textarea
                  className="novel-textarea"
                  rows={6}
                  value={draftOutline}
                  onChange={e => setDraftOutline(e.target.value)}
                />
              </div>

              <div>
                <div className="novel-section-label">核心设定与防 OOC 锚点</div>
                <textarea
                  className="novel-textarea"
                  rows={4}
                  value={draftCoreSettings}
                  onChange={e => setDraftCoreSettings(e.target.value)}
                />
              </div>

              <div
                style={{
                  borderRadius: 14,
                  padding: 12,
                  background: "var(--nv-bg-soft)",
                  border: "1px solid var(--nv-border)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <Flag size={14} style={{ color: "var(--nv-accent)" }} />
                    作品连载状态
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    {(["serializing", "completed"] as const).map(st => (
                      <button
                        key={st}
                        type="button"
                        className="novel-pill"
                        data-selected={draftStatus === st}
                        onClick={() => setDraftStatus(st)}
                      >
                        {st === "completed" ? "已完结" : "连载中"}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 13 }}>
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <MessageSquare size={14} style={{ color: "var(--nv-accent)" }} />
                    作者有话说 & 伪装评论区
                  </span>
                  <button
                    type="button"
                    className="novel-pill"
                    data-selected={draftEnableComments}
                    onClick={() => setDraftEnableComments(v => !v)}
                  >
                    {draftEnableComments ? "已开启" : "已关闭"}
                  </button>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <label style={{ fontSize: 12, color: "var(--nv-text-secondary)", display: "flex", flexDirection: "column", gap: 4 }}>
                    折叠摘要阈值（默认 3 章）
                    <input
                      type="number"
                      min={1}
                      max={12}
                      className="novel-input"
                      value={draftWindowThreshold}
                      onChange={e => setDraftWindowThreshold(Number(e.target.value))}
                      style={{ padding: "6px 10px" }}
                    />
                  </label>
                  <label style={{ fontSize: 12, color: "var(--nv-text-secondary)", display: "flex", flexDirection: "column", gap: 4 }}>
                    保留最近全文（默认 2 章）
                    <input
                      type="number"
                      min={1}
                      max={5}
                      className="novel-input"
                      value={draftRecentFull}
                      onChange={e => setDraftRecentFull(Number(e.target.value))}
                      style={{ padding: "6px 10px" }}
                    />
                  </label>
                </div>
              </div>
            </div>

            <div style={{ padding: "10px 16px 6px", display: "flex", gap: 8 }}>
              <button
                type="button"
                className="novel-btn-secondary"
                style={{ flex: 1 }}
                onClick={() => setShowOutlineDrawer(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="novel-btn-primary"
                style={{ flex: 1.5 }}
                disabled={savingMeta}
                onClick={() => void handleSaveOutline()}
              >
                {savingMeta ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />}
                保存修改
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
