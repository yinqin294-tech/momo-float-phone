"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode, type TouchEvent, type WheelEvent } from "react";
import { ShareFat } from "@phosphor-icons/react";
import {
  Bookmark,
  Camera,
  ChevronLeft,
  ChevronUp,
  Disc3,
  FileText,
  Heart,
  Loader2,
  MessageCircle,
  MoreHorizontal,
  Music2,
  Pause,
  Play,
  Plus,
  Trash2,
} from "lucide-react";
import { CheckPhoneBilingualText } from "@/components/checkphone/checkphone-bilingual-text";
import { synthesizeTextVideoScript } from "@/lib/xiaohongshu-v2-engine";
import type { XhsNoteV2 } from "@/lib/xiaohongshu-v2-types";

type XhsTextVideoPlayerProps = {
  note: XhsNoteV2;
  hasPrevious: boolean;
  hasNext: boolean;
  avatarSrc: string;
  coverImageUrl?: string;
  isFollowing: boolean;
  showFollowButton: boolean;
  collapseBilingualTranslation: boolean;
  commentsOpen: boolean;
  commentCount: number;
  commentBusy: boolean;
  commentsSlot: ReactNode;
  onSetCommentsOpen: (open: boolean) => void;
  onBack: () => void;
  onSwitchVideo: (direction: "previous" | "next") => void;
  onToggleLike: () => void;
  onToggleSave: () => void;
  /** 仅博主本人为 true：控制右上角 ⋯ 管理/删除入口，防止非作者误删他人视频 */
  canManage?: boolean;
  onToggleFollow: () => void;
  onShare: () => void;
  onDelete: () => void;
  onOpenManage?: () => void;
  onOpenAuthor: () => void;
  onClickTag: (tag: string) => void;
};

function formatCompact(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1).replace(/\.0$/, "")}万`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(value)));
}

function formatSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function XhsTextVideoPlayer({
  note,
  hasPrevious,
  hasNext,
  avatarSrc,
  coverImageUrl,
  isFollowing,
  showFollowButton,
  collapseBilingualTranslation,
  commentsOpen,
  commentCount,
  commentBusy,
  commentsSlot,
  onSetCommentsOpen,
  onBack,
  onSwitchVideo,
  canManage = false,
  onToggleLike,
  onToggleSave,
  onToggleFollow,
  onShare,
  onDelete,
  onOpenManage,
  onOpenAuthor,
  onClickTag,
}: XhsTextVideoPlayerProps) {
  const script = useMemo(() => synthesizeTextVideoScript(note), [note]);
  const [playing, setPlaying] = useState(true);
  const [currentSec, setCurrentSec] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [scriptDrawerOpen, setScriptDrawerOpen] = useState(false);
  const [flashIcon, setFlashIcon] = useState<"play" | "pause" | null>(null);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastWheelAtRef = useRef(0);
  const flashTimerRef = useRef<number | null>(null);

  // 切换视频时重置播放头与抽屉状态
  useEffect(() => {
    setCurrentSec(0);
    setPlaying(true);
    setScriptDrawerOpen(false);
  }, [note.id]);

  // 3.5~5s 分镜自动倒计时推进（每 100ms 平滑更新进度，暂停/拖动/抽屉打开时挂起）
  useEffect(() => {
    if (!playing || dragging || commentsOpen || scriptDrawerOpen) return;
    const interval = window.setInterval(() => {
      setCurrentSec((prev) => {
        const next = prev + 0.1;
        if (next >= script.durationSec) {
          return 0; // 循环播放当前视频
        }
        return Number(next.toFixed(2));
      });
    }, 100);
    return () => window.clearInterval(interval);
  }, [playing, dragging, commentsOpen, scriptDrawerOpen, script.durationSec]);

  useEffect(() => () => {
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
  }, []);

  const activeSceneIndex = useMemo(() => {
    let idx = 0;
    for (let i = 0; i < script.scenes.length; i += 1) {
      if (currentSec >= script.scenes[i].atSec) idx = i;
    }
    return idx;
  }, [currentSec, script.scenes]);

  const activeScene = script.scenes[activeSceneIndex] ?? script.scenes[0];
  const prevScene = activeSceneIndex > 0 ? script.scenes[activeSceneIndex - 1] : null;
  const nextScene = activeSceneIndex + 1 < script.scenes.length ? script.scenes[activeSceneIndex + 1] : null;

  function triggerTogglePlay() {
    setPlaying((prev) => {
      const next = !prev;
      setFlashIcon(next ? "play" : "pause");
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setFlashIcon(null), 520);
      return next;
    });
  }

  function handleTouchStart(event: TouchEvent<HTMLDivElement>) {
    if (commentsOpen || scriptDrawerOpen) return;
    const touch = event.touches[0];
    touchStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  }

  function handleTouchEnd(event: TouchEvent<HTMLDivElement>) {
    if (commentsOpen || scriptDrawerOpen) return;
    const start = touchStartRef.current;
    touchStartRef.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dy) < 58 || Math.abs(dy) < Math.abs(dx) * 1.15) return;
    if (dy < 0 && hasNext) onSwitchVideo("next");
    else if (dy > 0 && hasPrevious) onSwitchVideo("previous");
  }

  function handleWheel(event: WheelEvent<HTMLDivElement>) {
    if (commentsOpen || scriptDrawerOpen) return;
    if (Math.abs(event.deltaY) < 42 || Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
    const now = Date.now();
    if (now - lastWheelAtRef.current < 560) return;
    lastWheelAtRef.current = now;
    if (event.deltaY > 0 && hasNext) onSwitchVideo("next");
    else if (event.deltaY < 0 && hasPrevious) onSwitchVideo("previous");
  }

  const progressPct = Math.min(100, Math.max(0, (currentSec / Math.max(1, script.durationSec)) * 100));

  return (
    <div
      className={`xhs-tvp-screen xhs-tvp-mood--${script.aspectMood}${commentsOpen || scriptDrawerOpen ? " is-drawer-open" : ""}`}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onWheel={handleWheel}
    >
      {coverImageUrl ? <img src={coverImageUrl} alt="" className="xhs-tvp-bg-img" /> : null}
      <div className="xhs-tvp-bg-scrim" aria-hidden="true" />

      {/* 顶部控制栏 */}
      <header className="xhs-tvp-topbar">
        <button type="button" className="xhs-tvp-icon-btn" onClick={onBack} aria-label="返回">
          <ChevronLeft size={23} strokeWidth={2.2} />
        </button>
        <div className="xhs-tvp-scene-pills" aria-label="分镜进度">
          {script.scenes.map((scene, idx) => (
            <button
              key={scene.id}
              type="button"
              className={`xhs-tvp-scene-dot ${idx === activeSceneIndex ? "is-active" : idx < activeSceneIndex ? "is-done" : ""}`}
              onClick={() => setCurrentSec(scene.atSec)}
              aria-label={`跳到镜头 ${idx + 1}`}
            />
          ))}
        </div>
        {canManage ? (
          <button
            type="button"
            className="xhs-tvp-icon-btn"
            onClick={onOpenManage ?? onDelete}
            aria-label={onOpenManage ? "管理笔记权限与删除" : "删除视频"}
            title={onOpenManage ? "权限设置与删除" : "删除视频"}
          >
            {onOpenManage ? <MoreHorizontal size={19} strokeWidth={2.2} /> : <Trash2 size={17} strokeWidth={2} />}
          </button>
        ) : (
          <span style={{ width: 34, height: 34, flexShrink: 0 }} aria-hidden="true" />
        )}
      </header>

      {/* 中心 9:16 画面与分镜点击区（单击暂停/播放） */}
      <div className="xhs-tvp-stage" onClick={triggerTogglePlay}>
        <div className="xhs-tvp-scene-card" key={activeScene?.id}>
          <div className="xhs-tvp-scene-meta">
            <span>镜头 {activeSceneIndex + 1} / {script.scenes.length}</span>
            {activeScene?.durationSec ? <span className="xhs-tvp-scene-dur">{activeScene.durationSec}s</span> : null}
            {activeScene?.stickerNote ? <em>{activeScene.stickerNote}</em> : null}
          </div>
          {activeScene?.cameraAction || activeScene?.audioAmbience ? (
            <div className="xhs-tvp-scene-tags">
              {activeScene.cameraAction ? (
                <span className="xhs-tvp-scene-tag is-cam">
                  <Camera size={11} />
                  {activeScene.cameraAction}
                </span>
              ) : null}
              {activeScene.audioAmbience ? (
                <span className="xhs-tvp-scene-tag is-audio">
                  <Music2 size={11} />
                  {activeScene.audioAmbience}
                </span>
              ) : null}
            </div>
          ) : null}
          <p className="xhs-tvp-visual-desc">
            <CheckPhoneBilingualText
              text={activeScene?.visualDesc || note.videoDescription || note.title}
              tone="light"
              collapseBilingualTranslation={collapseBilingualTranslation}
            />
          </p>
        </div>

        {/* 滚动字幕流（前一句 / 当前句高亮 / 下一句预览） */}
        <div className="xhs-tvp-subtitle-stream" aria-live="polite">
          {prevScene ? <div className="xhs-tvp-sub-line is-prev">{prevScene.subtitle}</div> : null}
          <div className="xhs-tvp-sub-line is-current">
            <CheckPhoneBilingualText
              text={activeScene?.subtitle || note.title}
              tone="light"
              variant="inline"
              collapseBilingualTranslation={collapseBilingualTranslation}
            />
          </div>
          {nextScene ? <div className="xhs-tvp-sub-line is-next">{nextScene.subtitle}</div> : null}
        </div>

        {!playing || flashIcon ? (
          <div className={`xhs-tvp-center-indicator ${flashIcon ? "is-flash" : ""}`} aria-hidden="true">
            {playing ? <Play size={28} fill="currentColor" /> : <Pause size={28} fill="currentColor" />}
          </div>
        ) : null}
      </div>

      {/* 右侧互动操作栏 */}
      <aside className="xhs-tvp-rail" aria-label="视频互动">
        <div className="xhs-tvp-rail-avatar-wrap">
          <button type="button" className="xhs-tvp-rail-avatar" onClick={onOpenAuthor} aria-label={`查看${note.authorName}主页`}>
            <img src={avatarSrc} alt="" />
          </button>
          {showFollowButton && !isFollowing ? (
            <button type="button" className="xhs-tvp-rail-follow-plus" onClick={onToggleFollow} aria-label="关注作者">
              <Plus size={12} strokeWidth={3} />
            </button>
          ) : null}
        </div>

        <button type="button" className={`xhs-tvp-rail-btn ${note.liked ? "is-liked" : ""}`} onClick={onToggleLike}>
          <Heart size={26} strokeWidth={2} fill={note.liked ? "currentColor" : "none"} />
          <span>{formatCompact(note.likeCount)}</span>
        </button>

        <button type="button" className={`xhs-tvp-rail-btn ${note.saved ? "is-saved" : ""}`} onClick={onToggleSave}>
          <Bookmark size={25} strokeWidth={2} fill={note.saved ? "currentColor" : "none"} />
          <span>{formatCompact(note.saveCount)}</span>
        </button>

        <button type="button" className="xhs-tvp-rail-btn" onClick={() => onSetCommentsOpen(true)}>
          {commentBusy ? <Loader2 size={24} className="cp-spin" /> : <MessageCircle size={25} strokeWidth={2} />}
          <span>{formatCompact(commentCount)}</span>
        </button>

        <button type="button" className="xhs-tvp-rail-btn" onClick={onShare}>
          <ShareFat size={25} weight="regular" />
          <span>转发</span>
        </button>

        <button type="button" className="xhs-tvp-rail-btn" onClick={() => setScriptDrawerOpen(true)}>
          <FileText size={22} strokeWidth={2} />
          <span>分镜</span>
        </button>
      </aside>

      {/* 底部元信息 + BGM 旋转黑胶 + 可拖拽进度条 */}
      <footer className="xhs-tvp-bottom">
        <div className="xhs-tvp-author-line">
          <button type="button" className="xhs-tvp-author-name" onClick={onOpenAuthor}>
            @{note.authorName}
          </button>
          {showFollowButton ? (
            <button
              type="button"
              className={`xhs-tvp-inline-follow ${isFollowing ? "is-following" : ""}`}
              onClick={onToggleFollow}
            >
              {isFollowing ? "已关注" : "关注"}
            </button>
          ) : null}
          {hasNext ? (
            <button type="button" className="xhs-tvp-next-hint" onClick={() => onSwitchVideo("next")}>
              <ChevronUp size={13} />
              上滑切下一条
            </button>
          ) : null}
        </div>

        <h3 className="xhs-tvp-title" onClick={() => setScriptDrawerOpen(true)}>
          <CheckPhoneBilingualText
            text={note.title}
            tone="light"
            collapseBilingualTranslation={collapseBilingualTranslation}
          />
        </h3>

        {note.tags.length > 0 ? (
          <div className="xhs-tvp-tags">
            {note.tags.map(tag => (
              <button key={tag} type="button" onClick={() => onClickTag(tag)}>
                #{tag}
              </button>
            ))}
          </div>
        ) : null}

        <div className="xhs-tvp-bgm-row">
          <div className={`xhs-tvp-vinyl ${playing ? "is-spinning" : ""}`}>
            <Disc3 size={15} />
          </div>
          <span className="xhs-tvp-bgm-text">{script.bgmTitle}</span>
          <button type="button" className="xhs-tvp-script-chip" onClick={() => setScriptDrawerOpen(true)}>
            展开完整分镜
          </button>
        </div>

        <div className="xhs-tvp-scrubber">
          <button
            type="button"
            className="xhs-tvp-play-mini"
            onClick={triggerTogglePlay}
            aria-label={playing ? "暂停" : "播放"}
          >
            {playing ? <Pause size={13} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
          </button>
          <div className="xhs-tvp-range-wrap">
            <div className="xhs-tvp-range-track">
              <div className="xhs-tvp-range-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <input
              type="range"
              min={0}
              max={script.durationSec}
              step={0.1}
              value={currentSec}
              aria-label="播放进度"
              onPointerDown={() => setDragging(true)}
              onPointerUp={() => setDragging(false)}
              onChange={(e) => setCurrentSec(Number(e.target.value))}
            />
          </div>
          <span className="xhs-tvp-time">
            {formatSec(currentSec)} / {formatSec(script.durationSec)}
          </span>
        </div>
      </footer>

      {/* 可展开的完整分镜 / 正文抽屉 */}
      {scriptDrawerOpen ? (
        <div className="cp-xhs-video-comments-backdrop" onClick={() => setScriptDrawerOpen(false)}>
          <section className="xhs-tvp-script-drawer" onClick={e => e.stopPropagation()}>
            <div className="cp-xhs-video-comments-handle" aria-hidden="true" />
            <header>
              <strong>完整分镜脚本与文案</strong>
              <button type="button" onClick={() => setScriptDrawerOpen(false)} aria-label="关闭分镜">×</button>
            </header>
            <div className="xhs-tvp-script-scroll">
              <div className="xhs-tvp-script-caption">
                <strong>{note.title}</strong>
                <p>{note.body}</p>
              </div>
              <div className="xhs-tvp-script-timeline">
                {script.scenes.map((scene, idx) => (
                  <button
                    key={scene.id}
                    type="button"
                    className={`xhs-tvp-timeline-item ${idx === activeSceneIndex ? "is-active" : ""}`}
                    onClick={() => {
                      setCurrentSec(scene.atSec);
                      setScriptDrawerOpen(false);
                      setPlaying(true);
                    }}
                  >
                    <div className="xhs-tvp-timeline-head">
                      <span>镜头 {idx + 1}{scene.durationSec ? ` · ${scene.durationSec}s` : ""}</span>
                      <time>{formatSec(scene.atSec)}</time>
                    </div>
                    {scene.cameraAction || scene.audioAmbience ? (
                      <div className="xhs-tvp-timeline-tags">
                        {scene.cameraAction ? <span>🎬 {scene.cameraAction}</span> : null}
                        {scene.audioAmbience ? <span>🎵 {scene.audioAmbience}</span> : null}
                      </div>
                    ) : null}
                    <p>{scene.visualDesc}</p>
                    <em>“{scene.subtitle}”</em>
                  </button>
                ))}
              </div>
            </div>
          </section>
        </div>
      ) : null}

      {/* 评论抽屉（透传主 APP 完整楼中楼评论体验） */}
      {commentsOpen ? commentsSlot : null}
    </div>
  );
}
