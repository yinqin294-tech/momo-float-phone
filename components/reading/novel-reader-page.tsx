"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookMarked,
  Check,
  ChevronLeft,
  ChevronRight,
  Flag,
  List,
  LoaderCircle,
  Send,
  Sparkles,
  Type,
  X,
} from "lucide-react";
import {
  buildNovelMemoryWindow,
  generateNovelChapter,
} from "@/lib/novel-engine";
import {
  listNovelChapters,
  listNovelComments,
  saveNovelChapterAndSyncBook,
  saveNovelComments,
  saveNovelUserConfig,
  updateNovelBook,
  updateNovelChapterSummary,
} from "@/lib/novel-storage";
import type {
  NovelBook,
  NovelChapter,
  NovelChapterSummary,
  NovelComment,
  NovelReaderBg,
  NovelUserConfig,
} from "@/lib/novel-types";
import { NovelCommentsSection } from "./novel-comments-sheet";

type Props = {
  book: NovelBook;
  initialChapterIndex: number;
  userConfig: NovelUserConfig;
  onUpdateConfig: (next: NovelUserConfig) => void;
  onBookUpdated: (next: NovelBook) => void;
  onBack: () => void;
  /** 阶段 3 聊天联动「发给角色一起看」回调 */
  onShareBook?: (book: NovelBook, chapter?: NovelChapter | null) => void;
};

export function NovelReaderPage({
  book,
  initialChapterIndex,
  userConfig,
  onUpdateConfig,
  onBookUpdated,
  onBack,
  onShareBook,
}: Props) {
  const [chapters, setChapters] = useState<NovelChapter[]>([]);
  const [currentIndex, setCurrentIndex] = useState(Math.max(0, initialChapterIndex));
  const [comments, setComments] = useState<NovelComment[]>([]);
  const [loading, setLoading] = useState(true);

  const [directionDraft, setDirectionDraft] = useState("");
  const [generatingMode, setGeneratingMode] = useState<"next" | "finale" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);

  const [showStylePanel, setShowStylePanel] = useState(false);
  const [showTocDrawer, setShowTocDrawer] = useState(false);
  const [showSummarySheet, setShowSummarySheet] = useState(false);

  const [summaryDraft, setSummaryDraft] = useState<NovelChapterSummary | null>(null);
  const [charsInput, setCharsInput] = useState("");
  const [savingSummary, setSavingSummary] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void listNovelChapters(book.id, book.ownerUserId).then(list => {
      if (!active) return;
      setChapters(list);
      const safeIdx = Math.max(0, Math.min(initialChapterIndex, Math.max(0, list.length - 1)));
      setCurrentIndex(safeIdx);
      setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [book.id, book.ownerUserId, initialChapterIndex]);

  const currentChapter = chapters[currentIndex] ?? null;

  // 切章时读取对应评论并记忆阅读进度
  useEffect(() => {
    if (!currentChapter) {
      setComments([]);
      return;
    }
    let active = true;
    void listNovelComments(currentChapter.id, book.ownerUserId).then(list => {
      if (active) setComments(list);
    });
    if (book.lastReadChapterIndex !== currentChapter.index) {
      void updateNovelBook(
        book.id,
        { lastReadChapterIndex: currentChapter.index },
        book.ownerUserId,
      ).then(updated => {
        if (updated && active) onBookUpdated(updated);
      });
    }
    scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentChapter?.id]);

  // 滑动窗口状态预览（用于章末直观提示）
  const nextWindowPreview = useMemo(
    () => buildNovelMemoryWindow(chapters, book.windowThreshold, book.recentFullChapters),
    [chapters, book.windowThreshold, book.recentFullChapters],
  );

  // 当前章节被勾选带入下一章的催更建议
  const carriedUrgeNotes = useMemo(
    () => comments.filter(c => c.carryToNextChapter).map(c => c.content),
    [comments],
  );

  function flashNotice(text: string) {
    setNoticeMsg(text);
    setTimeout(() => setNoticeMsg(curr => (curr === text ? null : curr)), 2600);
  }

  function updateReaderStyle(patch: Partial<Pick<NovelUserConfig, "readerBg" | "readerFontSize" | "readerLineHeight">>) {
    const saved = saveNovelUserConfig(patch);
    onUpdateConfig(saved);
  }

  function openSummaryEditor() {
    if (!currentChapter) return;
    setSummaryDraft({ ...currentChapter.summary });
    setCharsInput((currentChapter.summary.characters || []).join("、"));
    setShowSummarySheet(true);
  }

  async function handleSaveSummary() {
    if (!currentChapter || !summaryDraft) return;
    setSavingSummary(true);
    try {
      const normalizedSummary: NovelChapterSummary = {
        ...summaryDraft,
        characters: charsInput
          .split(/[、,，/]/)
          .map(s => s.trim())
          .filter(Boolean),
        editedByUser: true,
      };
      const updated = await updateNovelChapterSummary(
        currentChapter.id,
        normalizedSummary,
        book.ownerUserId,
      );
      if (updated) {
        setChapters(prev => prev.map(ch => (ch.id === updated.id ? updated : ch)));
        setShowSummarySheet(false);
        flashNotice("本章剧情摘要已更新，将自动用于后续防吃书记忆");
      }
    } finally {
      setSavingSummary(false);
    }
  }

  async function handleGenerateNext(isFinale: boolean) {
    setErrorMsg(null);
    setGeneratingMode(isFinale ? "finale" : "next");
    try {
      const { chapter, generatedComments, windowInfo } = await generateNovelChapter({
        book,
        existingChapters: chapters,
        userDirection: directionDraft.trim() || undefined,
        carriedUrgeNotes,
        isFinale,
      });
      const synced = await saveNovelChapterAndSyncBook(chapter);
      if (generatedComments.length > 0) {
        await saveNovelComments(generatedComments);
      }
      const nextList = [...chapters, synced.chapter].sort((a, b) => a.index - b.index);
      setChapters(nextList);
      setDirectionDraft("");
      if (synced.book) onBookUpdated(synced.book);
      setCurrentIndex(synced.chapter.index);
      setComments(generatedComments);
      flashNotice(
        isFinale
          ? "结局章已生成，本书已标记完结"
          : `第 ${synced.chapter.index + 1} 章已生成（摘要折叠 ${windowInfo.foldedCount} 章 + 原文 ${windowInfo.fullCount} 章）`,
      );
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : "生成下一章失败，请检查 API 配置");
    } finally {
      setGeneratingMode(null);
    }
  }

  function handleShareClick() {
    if (onShareBook) {
      onShareBook(book, currentChapter);
    } else {
      flashNotice("「发给角色一起看」聊天联动将在阶段 3 接入，入口已就位");
    }
  }

  const isLastChapter = chapters.length > 0 && currentIndex === chapters.length - 1;

  return (
    <div className="novel-reader-root" data-reader-bg={userConfig.readerBg}>
      {/* 顶栏（严格 iOS 安全区） */}
      <header className="novel-reader-header">
        <button
          type="button"
          className="novel-icon-btn"
          style={{ background: "var(--nr-soft)", borderColor: "var(--nr-border)", color: "var(--nr-ink)" }}
          onClick={onBack}
          aria-label="返回详情"
        >
          <ChevronLeft size={19} />
        </button>

        <div style={{ flex: 1, minWidth: 0, textAlign: "center" }}>
          <div
            style={{
              fontSize: 13.5,
              fontWeight: 700,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {currentChapter ? `第 ${currentChapter.index + 1} 章 · ${currentChapter.title}` : book.title}
          </div>
          <div style={{ fontSize: 10.5, color: "var(--nr-sub)" }}>
            《{book.title}》 · {currentIndex + 1}/{Math.max(1, chapters.length)}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <button
            type="button"
            className="novel-icon-btn"
            style={{ background: "var(--nr-soft)", borderColor: "var(--nr-border)", color: "var(--nr-ink)" }}
            onClick={openSummaryEditor}
            disabled={!currentChapter}
            title="查看/编辑本章结构化摘要"
            aria-label="本章摘要"
          >
            <BookMarked size={15} />
          </button>
          <button
            type="button"
            className="novel-icon-btn"
            style={{ background: "var(--nr-soft)", borderColor: "var(--nr-border)", color: "var(--nr-ink)" }}
            onClick={handleShareClick}
            title="发给角色一起看"
            aria-label="发给角色一起看"
          >
            <Send size={15} />
          </button>
          <button
            type="button"
            className="novel-icon-btn"
            style={{
              background: showStylePanel ? "var(--nr-accent-soft)" : "var(--nr-soft)",
              borderColor: showStylePanel ? "var(--nr-accent)" : "var(--nr-border)",
              color: showStylePanel ? "var(--nr-accent)" : "var(--nr-ink)",
            }}
            onClick={() => setShowStylePanel(v => !v)}
            title="阅读排版"
            aria-label="阅读排版"
          >
            <Type size={15} />
          </button>
        </div>
      </header>

      {/* 排版设置折叠条 */}
      {showStylePanel && (
        <div
          style={{
            flex: "none",
            padding: "11px 14px",
            background: "var(--nr-surface)",
            borderBottom: "1px solid var(--nr-border)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 12, color: "var(--nr-sub)" }}>背景</span>
            <div style={{ display: "flex", gap: 6 }}>
              {(
                [
                  ["day", "日间"],
                  ["parchment", "羊皮纸"],
                  ["night", "暗夜"],
                ] as Array<[NovelReaderBg, string]>
              ).map(([bg, label]) => (
                <button
                  key={bg}
                  type="button"
                  onClick={() => updateReaderStyle({ readerBg: bg })}
                  style={{
                    border: `1px solid ${userConfig.readerBg === bg ? "var(--nr-accent)" : "var(--nr-border)"}`,
                    background: userConfig.readerBg === bg ? "var(--nr-accent-soft)" : "var(--nr-soft)",
                    color: userConfig.readerBg === bg ? "var(--nr-accent)" : "var(--nr-ink)",
                    borderRadius: 999,
                    padding: "4px 12px",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <label style={{ fontSize: 11.5, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
              字号：{userConfig.readerFontSize}px
              <input
                type="range"
                min={13}
                max={26}
                step={1}
                value={userConfig.readerFontSize}
                onChange={e => updateReaderStyle({ readerFontSize: Number(e.target.value) })}
              />
            </label>
            <label style={{ fontSize: 11.5, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
              行距：{userConfig.readerLineHeight.toFixed(1)}
              <input
                type="range"
                min={1.4}
                max={2.6}
                step={0.1}
                value={userConfig.readerLineHeight}
                onChange={e => updateReaderStyle({ readerLineHeight: Number(e.target.value) })}
              />
            </label>
          </div>
        </div>
      )}

      {/* 主阅读滚动区 */}
      <main ref={scrollRef} className="novel-reader-body">
        {loading ? (
          <div style={{ padding: 40, textAlign: "center", color: "var(--nr-sub)", fontSize: 13 }}>
            正在翻开书页…
          </div>
        ) : !currentChapter ? (
          <div style={{ padding: 40, textAlign: "center", color: "var(--nr-sub)", fontSize: 13 }}>
            本书还没有章节，返回详情页即可生成第 1 章。
          </div>
        ) : (
          <div style={{ maxWidth: 640, margin: "0 auto", display: "flex", flexDirection: "column", gap: 20 }}>
            {/* 章节标题 */}
            <header style={{ paddingBottom: 10, borderBottom: "1px solid var(--nr-border)" }}>
              <div style={{ fontSize: 11.5, color: "var(--nr-accent)", fontWeight: 700, letterSpacing: "0.06em" }}>
                CHAPTER {currentChapter.index + 1}
                {currentChapter.isFinale ? " · 正式完结" : ""}
              </div>
              <h1
                style={{
                  margin: "6px 0 4px",
                  fontSize: 22,
                  fontWeight: 800,
                  lineHeight: 1.35,
                  fontFamily: '"Songti SC", "Noto Serif SC", Georgia, serif',
                }}
              >
                {currentChapter.title}
              </h1>
              <div style={{ fontSize: 11.5, color: "var(--nr-sub)" }}>
                {book.authorPenName} · {currentChapter.wordCount} 字
              </div>
            </header>

            {noticeMsg && (
              <div
                style={{
                  borderRadius: 12,
                  padding: "9px 12px",
                  fontSize: 12,
                  color: "var(--nr-accent)",
                  background: "var(--nr-accent-soft)",
                }}
              >
                {noticeMsg}
              </div>
            )}

            {/* 正文 */}
            <article
              className="novel-reader-prose"
              style={{
                fontSize: `${userConfig.readerFontSize}px`,
                lineHeight: userConfig.readerLineHeight,
              }}
            >
              {currentChapter.paragraphs.map((para, idx) => (
                <p key={idx}>{para}</p>
              ))}
            </article>

            {/* 翻章与目录条 */}
            <div style={{ display: "flex", alignItems: "center", gap: 8, paddingTop: 6 }}>
              <button
                type="button"
                disabled={currentIndex <= 0}
                onClick={() => setCurrentIndex(i => Math.max(0, i - 1))}
                className="novel-btn-secondary"
                style={{
                  flex: 1,
                  background: "var(--nr-surface)",
                  color: "var(--nr-ink)",
                  borderColor: "var(--nr-border)",
                }}
              >
                <ChevronLeft size={15} />
                上一章
              </button>
              <button
                type="button"
                onClick={() => setShowTocDrawer(true)}
                className="novel-btn-secondary"
                style={{
                  background: "var(--nr-surface)",
                  color: "var(--nr-ink)",
                  borderColor: "var(--nr-border)",
                  paddingInline: 14,
                }}
              >
                <List size={15} />
                目录
              </button>
              <button
                type="button"
                disabled={currentIndex >= chapters.length - 1}
                onClick={() => setCurrentIndex(i => Math.min(chapters.length - 1, i + 1))}
                className="novel-btn-secondary"
                style={{
                  flex: 1,
                  background: "var(--nr-surface)",
                  color: "var(--nr-ink)",
                  borderColor: "var(--nr-border)",
                }}
              >
                下一章
                <ChevronRight size={15} />
              </button>
            </div>

            {/* 本章剧情摘要记忆卡片（点击编辑） */}
            <section
              style={{
                borderRadius: 16,
                padding: 13,
                background: "var(--nr-surface)",
                border: "1px solid var(--nr-border)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 6,
                }}
              >
                <span style={{ fontSize: 12.5, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <BookMarked size={14} style={{ color: "var(--nr-accent)" }} />
                  本章剧情记忆摘要{currentChapter.summary.editedByUser ? "（已手动校准）" : ""}
                </span>
                <button
                  type="button"
                  onClick={openSummaryEditor}
                  style={{
                    border: 0,
                    background: "transparent",
                    color: "var(--nr-accent)",
                    fontSize: 12,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  查看 / 编辑
                </button>
              </div>
              <div style={{ fontSize: 12, color: "var(--nr-sub)", lineHeight: 1.6 }}>
                <div>
                  <strong>事件：</strong>
                  {currentChapter.summary.coreEvents}
                </div>
                {currentChapter.summary.foreshadowing && (
                  <div style={{ marginTop: 3 }}>
                    <strong>伏笔：</strong>
                    {currentChapter.summary.foreshadowing}
                  </div>
                )}
              </div>
            </section>

            {/* 章末连载推进控制区（末章显示） */}
            {isLastChapter && (
              <section
                style={{
                  borderRadius: 16,
                  padding: 14,
                  background: "var(--nr-surface)",
                  border: "1px solid var(--nr-border)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 13, fontWeight: 700 }}>
                    {book.status === "completed" ? "本书已完结（可加写番外）" : "推进连载 · 生成下一章"}
                  </span>
                  <span style={{ fontSize: 11, color: "var(--nr-sub)" }}>
                    记忆窗口：{nextWindowPreview.foldedCount} 章摘要 + {nextWindowPreview.fullCount} 章全文
                  </span>
                </div>

                {carriedUrgeNotes.length > 0 && (
                  <div
                    style={{
                      fontSize: 11.5,
                      padding: "7px 10px",
                      borderRadius: 10,
                      background: "var(--nr-accent-soft)",
                      color: "var(--nr-accent)",
                    }}
                  >
                    已带入 {carriedUrgeNotes.length} 条评论区催更/点梗建议进下一章
                  </div>
                )}

                <input
                  className="novel-input"
                  value={directionDraft}
                  onChange={e => setDirectionDraft(e.target.value)}
                  placeholder="可选：附带一句话微调下一章走向（如：让他吃醋失控，或者揭开旧信封的真相…）"
                  style={{
                    background: "var(--nr-soft)",
                    color: "var(--nr-ink)",
                    borderColor: "var(--nr-border)",
                    fontSize: 13,
                  }}
                />

                {errorMsg && (
                  <div style={{ fontSize: 12, color: "#e06c86" }}>{errorMsg}</div>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 8 }}>
                  <button
                    type="button"
                    disabled={generatingMode !== null}
                    onClick={() => void handleGenerateNext(false)}
                    className="novel-btn-primary"
                    style={{ background: "var(--nr-accent)", color: "#fff" }}
                  >
                    {generatingMode === "next" ? (
                      <LoaderCircle size={15} className="animate-spin" />
                    ) : (
                      <Sparkles size={15} />
                    )}
                    {generatingMode === "next"
                      ? "撰写中…"
                      : book.status === "completed"
                        ? "加写番外章"
                        : `生成第 ${chapters.length + 1} 章`}
                  </button>
                  <button
                    type="button"
                    disabled={generatingMode !== null}
                    onClick={() => void handleGenerateNext(true)}
                    className="novel-btn-secondary"
                    style={{
                      background: "var(--nr-soft)",
                      color: "var(--nr-ink)",
                      borderColor: "var(--nr-border)",
                    }}
                  >
                    {generatingMode === "finale" ? (
                      <LoaderCircle size={14} className="animate-spin" />
                    ) : (
                      <Flag size={14} />
                    )}
                    {generatingMode === "finale" ? "收束结局中…" : "进入结局章"}
                  </button>
                </div>
              </section>
            )}

            {/* 作者有话说 & 伪装评论区（受书级开关控制） */}
            {book.enableComments && (
              <NovelCommentsSection
                book={book}
                chapter={currentChapter}
                comments={comments}
                onCommentsChange={setComments}
              />
            )}
          </div>
        )}
      </main>

      {/* 目录抽屉（严格 iOS 安全区） */}
      {showTocDrawer && (
        <div className="novel-sheet-backdrop" onClick={() => setShowTocDrawer(false)}>
          <div
            className="novel-sheet-panel"
            style={{ background: "var(--nr-surface)", color: "var(--nr-ink)" }}
            onClick={e => e.stopPropagation()}
          >
            <div className="novel-sheet-header" style={{ borderColor: "var(--nr-border)" }}>
              <strong style={{ fontSize: 15 }}>章节目录（{chapters.length}）</strong>
              <button
                type="button"
                className="novel-icon-btn"
                style={{ background: "var(--nr-soft)", borderColor: "var(--nr-border)", color: "var(--nr-ink)" }}
                onClick={() => setShowTocDrawer(false)}
                aria-label="关闭目录"
              >
                <X size={16} />
              </button>
            </div>
            <div className="novel-sheet-scroll" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {chapters.map(ch => {
                const active = ch.index === currentIndex;
                return (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => {
                      setCurrentIndex(ch.index);
                      setShowTocDrawer(false);
                    }}
                    style={{
                      textAlign: "left",
                      padding: "10px 12px",
                      borderRadius: 12,
                      border: `1px solid ${active ? "var(--nr-accent)" : "var(--nr-border)"}`,
                      background: active ? "var(--nr-accent-soft)" : "var(--nr-soft)",
                      color: active ? "var(--nr-accent)" : "var(--nr-ink)",
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ fontSize: 13.5, fontWeight: 700 }}>
                      第 {ch.index + 1} 章 · {ch.title}
                      {ch.isFinale ? "（完结）" : ""}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--nr-sub)", marginTop: 2 }}>
                      {ch.wordCount} 字
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* 本章结构化摘要查看与编辑弹层（严格 iOS 安全区） */}
      {showSummarySheet && summaryDraft && currentChapter && (
        <div className="novel-sheet-backdrop" onClick={() => setShowSummarySheet(false)}>
          <div
            className="novel-sheet-panel"
            style={{ background: "var(--nr-surface)", color: "var(--nr-ink)" }}
            onClick={e => e.stopPropagation()}
          >
            <div className="novel-sheet-header" style={{ borderColor: "var(--nr-border)" }}>
              <strong style={{ fontSize: 15 }}>第 {currentChapter.index + 1} 章 · 剧情记忆摘要</strong>
              <button
                type="button"
                className="novel-icon-btn"
                style={{ background: "var(--nr-soft)", borderColor: "var(--nr-border)", color: "var(--nr-ink)" }}
                onClick={() => setShowSummarySheet(false)}
                aria-label="关闭摘要"
              >
                <X size={16} />
              </button>
            </div>

            <div className="novel-sheet-scroll" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <label style={{ fontSize: 12, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
                时间 / 地点
                <input
                  className="novel-input"
                  style={{ background: "var(--nr-soft)", color: "var(--nr-ink)", borderColor: "var(--nr-border)" }}
                  value={summaryDraft.timeLocation}
                  onChange={e => setSummaryDraft({ ...summaryDraft, timeLocation: e.target.value })}
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
                登场人物（用顿号或逗号分隔）
                <input
                  className="novel-input"
                  style={{ background: "var(--nr-soft)", color: "var(--nr-ink)", borderColor: "var(--nr-border)" }}
                  value={charsInput}
                  onChange={e => setCharsInput(e.target.value)}
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
                核心事件推进
                <textarea
                  className="novel-textarea"
                  rows={3}
                  style={{ background: "var(--nr-soft)", color: "var(--nr-ink)", borderColor: "var(--nr-border)" }}
                  value={summaryDraft.coreEvents}
                  onChange={e => setSummaryDraft({ ...summaryDraft, coreEvents: e.target.value })}
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
                关键行为与决定
                <textarea
                  className="novel-textarea"
                  rows={2}
                  style={{ background: "var(--nr-soft)", color: "var(--nr-ink)", borderColor: "var(--nr-border)" }}
                  value={summaryDraft.keyActions}
                  onChange={e => setSummaryDraft({ ...summaryDraft, keyActions: e.target.value })}
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
                情绪 / 关系变化
                <textarea
                  className="novel-textarea"
                  rows={2}
                  style={{ background: "var(--nr-soft)", color: "var(--nr-ink)", borderColor: "var(--nr-border)" }}
                  value={summaryDraft.relationChanges}
                  onChange={e => setSummaryDraft({ ...summaryDraft, relationChanges: e.target.value })}
                />
              </label>
              <label style={{ fontSize: 12, color: "var(--nr-sub)", display: "flex", flexDirection: "column", gap: 4 }}>
                未解伏笔与下章钩子
                <textarea
                  className="novel-textarea"
                  rows={2}
                  style={{ background: "var(--nr-soft)", color: "var(--nr-ink)", borderColor: "var(--nr-border)" }}
                  value={summaryDraft.foreshadowing}
                  onChange={e => setSummaryDraft({ ...summaryDraft, foreshadowing: e.target.value })}
                />
              </label>
            </div>

            <div style={{ padding: "10px 16px 6px", display: "flex", gap: 8 }}>
              <button
                type="button"
                className="novel-btn-secondary"
                style={{ flex: 1, background: "var(--nr-soft)", color: "var(--nr-ink)", borderColor: "var(--nr-border)" }}
                onClick={() => setShowSummarySheet(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="novel-btn-primary"
                style={{ flex: 1.5, background: "var(--nr-accent)", color: "#fff" }}
                disabled={savingSummary}
                onClick={() => void handleSaveSummary()}
              >
                {savingSummary ? <LoaderCircle size={14} className="animate-spin" /> : <Check size={14} />}
                保存摘要
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
