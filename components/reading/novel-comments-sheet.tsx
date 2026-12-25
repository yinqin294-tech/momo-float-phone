"use client";

import { useState } from "react";
import {
  Flame,
  Heart,
  LoaderCircle,
  MessageSquare,
  Send,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { NovelBook, NovelChapter, NovelComment } from "@/lib/novel-types";
import {
  addNovelComment,
  appendReplyToNovelComment,
  deleteNovelComment,
  makeNovelRecordId,
  toggleNovelCommentCarryToNext,
  toggleNovelCommentLike,
} from "@/lib/novel-storage";
import {
  generateNovelCommentReply,
  resolveActiveNovelUserIdentity,
} from "@/lib/novel-engine";

type Props = {
  book: NovelBook;
  chapter: NovelChapter;
  comments: NovelComment[];
  onCommentsChange: (next: NovelComment[]) => void;
};

type ActiveReplyTarget =
  | { kind: "author"; label: string }
  | { kind: "comment"; comment: NovelComment; label: string };

export function NovelCommentsSection({
  book,
  chapter,
  comments,
  onCommentsChange,
}: Props) {
  const [replyTarget, setReplyTarget] = useState<ActiveReplyTarget | null>(null);
  const [replyDraft, setReplyDraft] = useState("");
  const [urgeDraft, setUrgeDraft] = useState("");
  const [showUrgeBox, setShowUrgeBox] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const activeUserName = resolveActiveNovelUserIdentity()?.name || "读者";

  async function handleQuickUrge(withSuggestion: boolean) {
    const text = withSuggestion
      ? urgeDraft.trim() || "大大快更！太好看了求加更！"
      : "大大快更！敲碗等下一章！";
    setErrorMsg(null);
    setBusyKey("urge");
    try {
      const now = new Date().toISOString();
      const userComment: NovelComment = {
        id: makeNovelRecordId("ncmt"),
        novelId: book.id,
        chapterId: chapter.id,
        ownerUserId: book.ownerUserId,
        authorType: "user",
        authorName: activeUserName,
        badge: "催更大队",
        content: text,
        likes: 1,
        likedByUser: true,
        isUrge: true,
        carryToNextChapter: withSuggestion && Boolean(urgeDraft.trim()),
        replies: [],
        createdAt: now,
      };
      await addNovelComment(userComment);
      let nextList = [userComment, ...comments];
      onCommentsChange(nextList);
      setUrgeDraft("");
      setShowUrgeBox(false);

      // 触发作者下场回复这条催更
      const authorReplyText = await generateNovelCommentReply({
        book,
        chapter,
        targetType: "author",
        targetName: book.authorPenName,
        targetOriginalText: chapter.authorNote || `本章《${chapter.title}》刚更新`,
        threadHistory: [],
        userReplyContent: text,
        isUrge: true,
      });
      const updated = await appendReplyToNovelComment(
        userComment.id,
        {
          id: makeNovelRecordId("nrep"),
          authorType: "author",
          authorName: book.authorPenName,
          replyToName: activeUserName,
          content: authorReplyText,
          createdAt: new Date().toISOString(),
        },
        book.ownerUserId,
      );
      if (updated) {
        nextList = nextList.map(c => (c.id === updated.id ? updated : c));
        onCommentsChange(nextList);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "催更回复失败，请检查 API 配置");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSubmitReply() {
    if (!replyTarget) return;
    const text = replyDraft.trim();
    if (!text) return;
    setErrorMsg(null);
    setBusyKey(replyTarget.kind === "author" ? "author-reply" : replyTarget.comment.id);

    try {
      if (replyTarget.kind === "author") {
        // 用户回复「作者有话说」：先记成一条发给作者的评论，再触发作者本人下场回复
        const created: NovelComment = {
          id: makeNovelRecordId("ncmt"),
          novelId: book.id,
          chapterId: chapter.id,
          ownerUserId: book.ownerUserId,
          authorType: "user",
          authorName: activeUserName,
          badge: "回复作者",
          content: text,
          likes: 1,
          likedByUser: true,
          replies: [],
          createdAt: new Date().toISOString(),
        };
        await addNovelComment(created);
        let nextList = [created, ...comments];
        onCommentsChange(nextList);
        setReplyDraft("");
        setReplyTarget(null);

        const aiReply = await generateNovelCommentReply({
          book,
          chapter,
          targetType: "author",
          targetName: book.authorPenName,
          targetOriginalText: chapter.authorNote || `第${chapter.index + 1}章《${chapter.title}》`,
          threadHistory: [],
          userReplyContent: text,
        });
        const updated = await appendReplyToNovelComment(
          created.id,
          {
            id: makeNovelRecordId("nrep"),
            authorType: "author",
            authorName: book.authorPenName,
            replyToName: activeUserName,
            content: aiReply,
            createdAt: new Date().toISOString(),
          },
          book.ownerUserId,
        );
        if (updated) {
          nextList = nextList.map(c => (c.id === updated.id ? updated : c));
          onCommentsChange(nextList);
        }
        return;
      }

      // 回复某一条读者/已有评论，先落用户的楼中楼，再触发该楼层读者或作者下场接梗
      const targetComment = replyTarget.comment;
      const afterUser = await appendReplyToNovelComment(
        targetComment.id,
        {
          id: makeNovelRecordId("nrep"),
          authorType: "user",
          authorName: activeUserName,
          replyToName: targetComment.authorName,
          content: text,
          createdAt: new Date().toISOString(),
        },
        book.ownerUserId,
      );
      let nextList = comments.map(c => (afterUser && c.id === afterUser.id ? afterUser : c));
      onCommentsChange(nextList);
      setReplyDraft("");
      setReplyTarget(null);

      const responderType: "author" | "reader" =
        targetComment.authorType === "author" || targetComment.authorType === "user"
          ? "author"
          : "reader";
      const responderName =
        responderType === "author" ? book.authorPenName : targetComment.authorName;

      const aiReply = await generateNovelCommentReply({
        book,
        chapter,
        targetType: responderType,
        targetName: responderName,
        targetOriginalText: targetComment.content,
        threadHistory: (targetComment.replies || []).map(r => ({
          authorName: r.authorName,
          content: r.content,
        })),
        userReplyContent: text,
      });

      const afterAi = await appendReplyToNovelComment(
        targetComment.id,
        {
          id: makeNovelRecordId("nrep"),
          authorType: responderType,
          authorName: responderName,
          replyToName: activeUserName,
          content: aiReply,
          createdAt: new Date().toISOString(),
        },
        book.ownerUserId,
      );
      if (afterAi) {
        nextList = nextList.map(c => (c.id === afterAi.id ? afterAi : c));
        onCommentsChange(nextList);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "评论回复失败，请稍后重试");
    } finally {
      setBusyKey(null);
    }
  }

  async function handleLike(commentId: string) {
    const updated = await toggleNovelCommentLike(commentId, book.ownerUserId);
    if (updated) {
      onCommentsChange(comments.map(c => (c.id === updated.id ? updated : c)));
    }
  }

  async function handleToggleCarry(commentId: string) {
    const updated = await toggleNovelCommentCarryToNext(commentId, book.ownerUserId);
    if (updated) {
      onCommentsChange(comments.map(c => (c.id === updated.id ? updated : c)));
    }
  }

  async function handleDelete(commentId: string) {
    const ok = await deleteNovelComment(commentId, book.ownerUserId);
    if (ok) {
      onCommentsChange(comments.filter(c => c.id !== commentId));
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* 作者有话说 */}
      <div
        style={{
          borderRadius: 16,
          padding: 14,
          background: "var(--nr-surface)",
          border: "1px solid var(--nr-border)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            marginBottom: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <Sparkles size={14} style={{ color: "var(--nr-accent)" }} />
            <span style={{ fontSize: 13, fontWeight: 700 }}>作者有话说</span>
            <span
              style={{
                fontSize: 11,
                padding: "1px 7px",
                borderRadius: 999,
                background: "var(--nr-accent-soft)",
                color: "var(--nr-accent)",
              }}
            >
              {book.authorPenName}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() => setShowUrgeBox(v => !v)}
              style={{
                border: "1px solid var(--nr-border)",
                background: showUrgeBox ? "var(--nr-accent-soft)" : "var(--nr-soft)",
                color: showUrgeBox ? "var(--nr-accent)" : "var(--nr-ink)",
                borderRadius: 999,
                padding: "4px 10px",
                fontSize: 11.5,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                cursor: "pointer",
              }}
            >
              <Flame size={12} />
              催更
            </button>
            <button
              type="button"
              disabled={busyKey !== null}
              onClick={() =>
                setReplyTarget({ kind: "author", label: `回复作者「${book.authorPenName}」` })
              }
              style={{
                border: "1px solid var(--nr-border)",
                background: "var(--nr-soft)",
                color: "var(--nr-ink)",
                borderRadius: 999,
                padding: "4px 10px",
                fontSize: 11.5,
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                cursor: "pointer",
              }}
            >
              <MessageSquare size={12} />
              聊两句
            </button>
          </div>
        </div>
        <p
          style={{
            margin: 0,
            fontSize: 13.5,
            lineHeight: 1.7,
            color: "var(--nr-sub)",
            whiteSpace: "pre-wrap",
          }}
        >
          {chapter.authorNote?.trim() || "感谢追更！欢迎在评论区聊聊这章的细节或留下你想看的后续走向～"}
        </p>

        {showUrgeBox && (
          <div
            style={{
              marginTop: 10,
              paddingTop: 10,
              borderTop: "1px dashed var(--nr-border)",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <input
              className="novel-input"
              value={urgeDraft}
              onChange={e => setUrgeDraft(e.target.value)}
              placeholder="可选：附带一句点梗/催更建议（自动带入下一章生成）"
              style={{
                background: "var(--nr-soft)",
                color: "var(--nr-ink)",
                borderColor: "var(--nr-border)",
                fontSize: 12.5,
              }}
            />
            <div style={{ display: "flex", gap: 8 }}>
              <button
                type="button"
                disabled={busyKey !== null}
                onClick={() => void handleQuickUrge(false)}
                className="novel-btn-secondary"
                style={{
                  flex: 1,
                  padding: "7px 10px",
                  fontSize: 12,
                  background: "var(--nr-soft)",
                  color: "var(--nr-ink)",
                  borderColor: "var(--nr-border)",
                }}
              >
                {busyKey === "urge" ? <LoaderCircle size={13} className="animate-spin" /> : <Flame size={13} />}
                直接拍碗催更
              </button>
              <button
                type="button"
                disabled={busyKey !== null || !urgeDraft.trim()}
                onClick={() => void handleQuickUrge(true)}
                className="novel-btn-primary"
                style={{
                  flex: 1,
                  padding: "7px 10px",
                  fontSize: 12,
                  background: "var(--nr-accent)",
                  color: "#fff",
                }}
              >
                {busyKey === "urge" ? <LoaderCircle size={13} className="animate-spin" /> : <Send size={13} />}
                带建议催更
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 回复输入条 */}
      {replyTarget && (
        <div
          style={{
            borderRadius: 14,
            padding: 12,
            background: "var(--nr-surface)",
            border: "1px solid var(--nr-accent)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12 }}>
            <span style={{ color: "var(--nr-accent)", fontWeight: 600 }}>{replyTarget.label}</span>
            <button
              type="button"
              onClick={() => {
                setReplyTarget(null);
                setReplyDraft("");
              }}
              style={{ border: 0, background: "transparent", color: "var(--nr-sub)", fontSize: 12, cursor: "pointer" }}
            >
              取消
            </button>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="novel-input"
              value={replyDraft}
              onChange={e => setReplyDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSubmitReply();
                }
              }}
              placeholder="发出去后，对方会下场接梗回复…"
              style={{
                flex: 1,
                background: "var(--nr-soft)",
                color: "var(--nr-ink)",
                borderColor: "var(--nr-border)",
                fontSize: 13,
              }}
            />
            <button
              type="button"
              disabled={busyKey !== null || !replyDraft.trim()}
              onClick={() => void handleSubmitReply()}
              className="novel-btn-primary"
              style={{
                padding: "0 14px",
                background: "var(--nr-accent)",
                color: "#fff",
              }}
            >
              {busyKey ? <LoaderCircle size={14} className="animate-spin" /> : <Send size={14} />}
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div style={{ fontSize: 12, color: "#e06c86", padding: "6px 10px", borderRadius: 10, background: "rgba(224,108,134,0.12)" }}>
          {errorMsg}
        </div>
      )}

      {/* 评论区列表 */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "2px 2px 0" }}>
        <span style={{ fontSize: 12.5, fontWeight: 700, color: "var(--nr-sub)" }}>
          本章评论区（{comments.length}）
        </span>
        {busyKey && (
          <span style={{ fontSize: 11.5, color: "var(--nr-accent)", display: "inline-flex", alignItems: "center", gap: 4 }}>
            <LoaderCircle size={12} className="animate-spin" />
            对方正在打字回复…
          </span>
        )}
      </div>

      {comments.length === 0 ? (
        <div
          style={{
            borderRadius: 14,
            padding: 16,
            textAlign: "center",
            fontSize: 12.5,
            color: "var(--nr-sub)",
            background: "var(--nr-surface)",
            border: "1px dashed var(--nr-border)",
          }}
        >
          还没有评论，点上方「催更」或「聊两句」抢占沙发吧～
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {comments.map(comment => (
            <div
              key={comment.id}
              style={{
                borderRadius: 15,
                padding: 13,
                background: "var(--nr-surface)",
                border: "1px solid var(--nr-border)",
                display: "flex",
                flexDirection: "column",
                gap: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: "var(--nr-ink)" }}>
                    {comment.authorName}
                  </span>
                  {comment.badge && (
                    <span
                      style={{
                        fontSize: 10,
                        fontWeight: 600,
                        padding: "1px 6px",
                        borderRadius: 999,
                        background: "var(--nr-accent-soft)",
                        color: "var(--nr-accent)",
                      }}
                    >
                      {comment.badge}
                    </span>
                  )}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <button
                    type="button"
                    onClick={() => void handleLike(comment.id)}
                    style={{
                      border: 0,
                      background: "transparent",
                      color: comment.likedByUser ? "#e06c86" : "var(--nr-sub)",
                      fontSize: 11.5,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 3,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    <Heart size={13} fill={comment.likedByUser ? "#e06c86" : "none"} />
                    {comment.likes}
                  </button>
                  <button
                    type="button"
                    disabled={busyKey !== null}
                    onClick={() =>
                      setReplyTarget({
                        kind: "comment",
                        comment,
                        label: `回复 ${comment.authorName}`,
                      })
                    }
                    style={{
                      border: 0,
                      background: "transparent",
                      color: "var(--nr-sub)",
                      fontSize: 11.5,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    回复
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(comment.id)}
                    aria-label="删除评论"
                    style={{
                      border: 0,
                      background: "transparent",
                      color: "var(--nr-sub)",
                      opacity: 0.65,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>

              <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.65, color: "var(--nr-ink)", whiteSpace: "pre-wrap" }}>
                {comment.content}
              </p>

              {/* 催更/点梗建议支持一键勾选带入下一章 */}
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <button
                  type="button"
                  onClick={() => void handleToggleCarry(comment.id)}
                  style={{
                    border: "1px solid var(--nr-border)",
                    background: comment.carryToNextChapter ? "var(--nr-accent-soft)" : "transparent",
                    color: comment.carryToNextChapter ? "var(--nr-accent)" : "var(--nr-sub)",
                    borderRadius: 999,
                    padding: "2px 8px",
                    fontSize: 10.5,
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {comment.carryToNextChapter ? "✓ 已带入下一章走向" : "+ 采纳进下一章"}
                </button>
              </div>

              {/* 楼中楼 */}
              {comment.replies.length > 0 && (
                <div
                  style={{
                    borderRadius: 11,
                    padding: "8px 10px",
                    background: "var(--nr-soft)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  {comment.replies.map(rep => (
                    <div key={rep.id} style={{ fontSize: 12.5, lineHeight: 1.55 }}>
                      <span style={{ fontWeight: 700, color: rep.authorType === "author" ? "var(--nr-accent)" : "var(--nr-ink)" }}>
                        {rep.authorName}
                        {rep.authorType === "author" ? "（作者）" : ""}
                      </span>
                      {rep.replyToName && (
                        <span style={{ color: "var(--nr-sub)" }}> 回复 {rep.replyToName}</span>
                      )}
                      <span style={{ color: "var(--nr-ink)" }}>：{rep.content}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
