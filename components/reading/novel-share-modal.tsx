"use client";

import { useMemo, useState } from "react";
import { Check, MessageCircle, Search, Send, Users, X } from "lucide-react";
import {
  listNovelShareTargets,
  shareNovelToTarget,
  type NovelShareMode,
  type NovelShareTarget,
} from "@/lib/novel-chat-share";
import type { NovelBook, NovelChapter, NovelUiTheme } from "@/lib/novel-types";
import { NovelCover } from "./novel-cover";

type Props = {
  book: NovelBook;
  chapter?: NovelChapter | null;
  uiTheme: NovelUiTheme;
  onClose: () => void;
};

export function NovelShareModal({ book, chapter, uiTheme, onClose }: Props) {
  const [shareMode, setShareMode] = useState<NovelShareMode>(chapter ? "chapter" : "book");
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sentInfo, setSentInfo] = useState<{ sessionId: string; title: string } | null>(null);

  const shareContext = useMemo(() => {
    try {
      return listNovelShareTargets();
    } catch {
      return { actorEntityId: null, actorLabel: "当前用户", targets: [] };
    }
  }, []);

  const filteredTargets = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return shareContext.targets;
    return shareContext.targets.filter(
      t => t.title.toLowerCase().includes(q) || t.subtitle.toLowerCase().includes(q),
    );
  }, [shareContext.targets, query]);

  const grouped = useMemo(() => {
    const recent = filteredTargets.filter(t => t.group === "recent");
    const contacts = filteredTargets.filter(t => t.group === "contacts");
    return [
      { id: "recent", label: "最近私聊 / 群聊", items: recent },
      { id: "contacts", label: "角色好友", items: contacts },
    ].filter(g => g.items.length > 0);
  }, [filteredTargets]);

  const selectedTarget: NovelShareTarget | undefined = useMemo(
    () => shareContext.targets.find(t => t.key === selectedKey),
    [shareContext.targets, selectedKey],
  );

  function handleConfirmShare() {
    if (!selectedTarget) return;
    setError(null);
    const res = shareNovelToTarget({
      book,
      chapter,
      mode: shareMode,
      target: selectedTarget,
      note,
      expectedActorEntityId: shareContext.actorEntityId,
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setSentInfo({ sessionId: res.sessionId, title: selectedTarget.title });
  }

  function handleJumpToChat() {
    if (!sentInfo) return;
    onClose();
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("open-app", {
          detail: { appId: "chat", sessionId: sentInfo.sessionId },
        }),
      );
    }
  }

  const isDark = uiTheme === "dark-atelier";
  const panelBg = isDark ? "#171923" : "#f8f7f4";
  const cardBg = isDark ? "rgba(255,255,255,0.05)" : "#ffffff";
  const borderColor = isDark ? "rgba(255,255,255,0.1)" : "rgba(24,28,36,0.09)";
  const textMain = isDark ? "#f3f1ed" : "#1c1e24";
  const textSub = isDark ? "#a5a8b8" : "#646978";
  const accent = isDark ? "#d99b78" : "#b84a5e";
  const accentSoft = isDark ? "rgba(217,155,120,0.16)" : "rgba(184,74,94,0.11)";

  return (
    <div className="novel-sheet-backdrop" onClick={onClose}>
      <div
        className="novel-sheet-panel"
        style={{ background: panelBg, color: textMain }}
        onClick={e => e.stopPropagation()}
      >
        {/* 顶栏 */}
        <div className="novel-sheet-header" style={{ borderColor }}>
          <div>
            <strong style={{ fontSize: 15, display: "block" }}>发给角色一起看</strong>
            <span style={{ fontSize: 11, color: textSub }}>
              当前身份：{shareContext.actorLabel} · 自动附带书名、标签与剧情摘要
            </span>
          </div>
          <button
            type="button"
            className="novel-icon-btn"
            style={{ background: cardBg, borderColor, color: textMain }}
            onClick={onClose}
            aria-label="关闭分享"
          >
            <X size={16} />
          </button>
        </div>

        {/* 已发送成功态 */}
        {sentInfo ? (
          <div style={{ padding: "26px 20px 18px", textAlign: "center", display: "flex", flexDirection: "column", gap: 12 }}>
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: "50%",
                margin: "0 auto",
                background: accentSoft,
                color: accent,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Check size={24} />
            </div>
            <div style={{ fontSize: 15, fontWeight: 700 }}>
              已发给「{sentInfo.title}」
            </div>
            <div style={{ fontSize: 12.5, color: textSub, lineHeight: 1.55 }}>
              书名、参演角色、简介{shareMode === "chapter" && chapter ? `及第 ${chapter.index + 1} 章摘要` : ""}已写入对话上下文，去聊天室看看 TA 的反应吧！
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="novel-btn-secondary"
                style={{ flex: 1, background: cardBg, borderColor, color: textMain }}
                onClick={onClose}
              >
                留在阅读
              </button>
              <button
                type="button"
                className="novel-btn-primary"
                style={{ flex: 1.4, background: accent, color: "#fff" }}
                onClick={handleJumpToChat}
              >
                <MessageCircle size={15} />
                去聊天看看
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="novel-sheet-scroll" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {/* 分享卡片预览 */}
              <div
                style={{
                  display: "flex",
                  gap: 11,
                  padding: 11,
                  borderRadius: 15,
                  background: cardBg,
                  border: `1px solid ${borderColor}`,
                }}
              >
                <NovelCover
                  title={book.title}
                  authorPenName={book.authorPenName}
                  coverTheme={book.coverTheme}
                  status={book.status}
                  size="sm"
                />
                <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 5 }}>
                  <strong style={{ fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    《{book.title}》
                  </strong>
                  <span style={{ fontSize: 11.5, color: textSub }}>
                    {book.authorPenName} ·{" "}
                    {book.castMembers.length > 0
                      ? book.castMembers.map(m => m.name).join(" × ")
                      : "纯原创"}
                  </span>
                  {chapter && (
                    <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                      <button
                        type="button"
                        onClick={() => setShareMode("chapter")}
                        style={{
                          border: `1px solid ${shareMode === "chapter" ? accent : borderColor}`,
                          background: shareMode === "chapter" ? accentSoft : "transparent",
                          color: shareMode === "chapter" ? accent : textSub,
                          borderRadius: 999,
                          padding: "3px 9px",
                          fontSize: 11,
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        附第 {chapter.index + 1} 章摘要
                      </button>
                      <button
                        type="button"
                        onClick={() => setShareMode("book")}
                        style={{
                          border: `1px solid ${shareMode === "book" ? accent : borderColor}`,
                          background: shareMode === "book" ? accentSoft : "transparent",
                          color: shareMode === "book" ? accent : textSub,
                          borderRadius: 999,
                          padding: "3px 9px",
                          fontSize: 11,
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        仅整本简介
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* 搜索联系人/群聊 */}
              <div style={{ position: "relative" }}>
                <Search
                  size={14}
                  style={{
                    position: "absolute",
                    left: 11,
                    top: "50%",
                    transform: "translateY(-50%)",
                    color: textSub,
                  }}
                />
                <input
                  className="novel-input"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="搜索私聊角色或群聊…"
                  style={{
                    paddingLeft: 32,
                    paddingTop: 8,
                    paddingBottom: 8,
                    fontSize: 13,
                    background: cardBg,
                    color: textMain,
                    borderColor,
                  }}
                />
              </div>

              {/* 目标列表 */}
              {grouped.length === 0 ? (
                <div style={{ textAlign: "center", padding: "24px 10px", fontSize: 12.5, color: textSub }}>
                  当前身份下没有可分享的聊天对象或角色好友
                </div>
              ) : (
                grouped.map(group => (
                  <div key={group.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: textSub, paddingLeft: 2 }}>
                      {group.label}
                    </div>
                    {group.items.map(target => {
                      const active = selectedKey === target.key;
                      return (
                        <button
                          key={target.key}
                          type="button"
                          onClick={() => setSelectedKey(target.key)}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: 10,
                            padding: "9px 11px",
                            borderRadius: 13,
                            border: `1px solid ${active ? accent : borderColor}`,
                            background: active ? accentSoft : cardBg,
                            color: textMain,
                            textAlign: "left",
                            cursor: "pointer",
                          }}
                        >
                          {target.avatar ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={target.avatar}
                              alt=""
                              style={{ width: 34, height: 34, borderRadius: "50%", objectFit: "cover", flex: "none" }}
                            />
                          ) : (
                            <div
                              style={{
                                width: 34,
                                height: 34,
                                borderRadius: "50%",
                                flex: "none",
                                background: accentSoft,
                                color: accent,
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                fontSize: 13,
                                fontWeight: 700,
                              }}
                            >
                              {target.isGroup ? <Users size={16} /> : target.title.slice(0, 1)}
                            </div>
                          )}
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontSize: 13.5, fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {target.title}
                            </div>
                            <div style={{ fontSize: 11, color: textSub, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {target.subtitle}
                            </div>
                          </div>
                          {active && <Check size={16} style={{ color: accent, flex: "none" }} />}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}

              {/* 附言输入 */}
              <input
                className="novel-input"
                value={note}
                onChange={e => setNote(e.target.value)}
                placeholder="可选附言（如：快看这篇把你写得好会，笑死我了…）"
                style={{
                  background: cardBg,
                  color: textMain,
                  borderColor,
                  fontSize: 13,
                }}
              />

              {error && (
                <div style={{ fontSize: 12, color: "#e06c86" }}>{error}</div>
              )}
            </div>

            <div style={{ padding: "10px 16px 6px", display: "flex", gap: 8 }}>
              <button
                type="button"
                className="novel-btn-secondary"
                style={{ flex: 1, background: cardBg, borderColor, color: textMain }}
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="button"
                className="novel-btn-primary"
                style={{ flex: 1.5, background: accent, color: "#fff" }}
                disabled={!selectedTarget}
                onClick={handleConfirmShare}
              >
                <Send size={14} />
                {selectedTarget ? `发送给 ${selectedTarget.title}` : "请选择接收对象"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
