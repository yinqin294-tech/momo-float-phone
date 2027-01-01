"use client";

import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ChangeEvent, type ReactNode, type TouchEvent, type UIEvent, type WheelEvent } from "react";
import { ShareFat } from "@phosphor-icons/react";
import {
  AtSign,
  Bell,
  Bookmark,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Coins,
  Flame,
  Globe2,
  Heart,
  Home,
  ImagePlus,
  Loader2,
  Lock,
  MapPin,
  MessageCircle,
  MoreHorizontal,
  Plus,
  RotateCw,
  Search,
  Send,
  Shield,
  ShieldBan,
  Smile,
  Sparkles,
  Trash2,
  UserRound,
  Users,
} from "lucide-react";

import { getChatImageFromIndexedDB, saveChatImageToIndexedDB } from "@/lib/chat-asset-storage";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { resolveUserIdentity } from "@/lib/settings-storage";
import { Toggle } from "@/components/ui/form";
import { CheckPhoneBilingualText } from "@/components/checkphone/checkphone-bilingual-text";
import { normalizeBilingualTextInput, splitBilingualText } from "@/lib/bilingual-text";
import { DEFAULT_XIAOHONGSHU_BILINGUAL_PROMPT } from "@/lib/bilingual-prompt-defaults";
import { XiaohongshuGenerationError } from "@/lib/xiaohongshu-engine";
import {
  createUserXiaohongshuNote,
  loadXiaohongshuState,
  makeXiaohongshuNpcId,
  makeXiaohongshuComment,
  makeXiaohongshuNotification,
  saveXiaohongshuState,
} from "@/lib/xiaohongshu-storage";
import {
  deleteXiaohongshuProjectionEventsForNote,
} from "@/lib/xiaohongshu-memory";
import { resolveCharacterXiaohongshuDisplayName } from "@/lib/xiaohongshu-character-profile";
import type { ChatSharePayload } from "@/lib/chat-share";
import { CheckPhoneDebugErrorCard } from "@/components/checkphone/checkphone-debug-error-card";
import { ACTIVE_USER_UPDATED_EVENT } from "@/lib/chat-scope-storage";
import { formatXhsStickerPlainPreview, resolveAllXhsStickerUrlMap } from "@/lib/xiaohongshu-stickers";
import { compressAndSaveXhsImage } from "@/lib/xiaohongshu-media";
import {
  dismissXhsBgNotice,
  startXhsCharProfileTask,
  startXhsCommentReplyTask,
  startXhsFeedRefreshTask,
  startXhsLegacyDmReplyTask,
  startXhsMoreCommentsTask,
  startXhsNpcProfileTask,
  startXhsPostReactionTask,
  useXhsBgOwnerSummary,
  useXhsBgStore,
  xhsBgCharProfileKey,
  xhsBgCommentMoreKey,
  xhsBgCommentReplyKey,
  xhsBgDmLegacyKey,
  xhsBgFeedRefreshKey,
} from "@/lib/xiaohongshu-bg-tasks";
import {
  XHS_V2_UPDATED_EVENT,
  canAccountCommentNote,
  canAccountViewNote,
  canUserDeleteCommentV2,
  canUserDeleteNoteV2,
  cleanupDuplicateCharacterCloneNpcs,
  deleteDmThreadV2,
  deleteXhsCommentV2,
  deleteXhsNoteV2,
  findMatchingCharacterForXhsActor,
  findXhsAccountForActor,
  formatNoteCommentPermissionLabel,
  formatNoteVisibilityLabel,
  getActiveXhsUserAccount,
  getCharacterXhsRosterEntry,
  getNoteCommentBlockReason,
  getOrCreateDmThreadV2,
  isCharacterInOwnerXhsWorld,
  isCommentBlockedBySet,
  isNoteBlockedBySet,
  isOtherUserXhsAccount,
  isOwnXhsAccountForUser,
  listXhsUserAccounts,
  loadCurrentXhsWorldConfigForOwner,
  loadXhsAccountsBucket,
  loadXhsContentBucket,
  loadXhsCoreBucket,
  loadXhsEconomyBucket,
  loadXhsLiveBucket,
  loadXhsSocialBucket,
  notifyOtherUserAccountOwnerIfNeeded,
  repairAndRemigrateXhsLegacyData,
  resolveCurrentXhsOwnerUserId,
  resolveXhsAccountAvatar,
  resolveXhsActorAvatar,
  resolveXhsWorldviewIdForOwner,
  setAllCharactersParticipationInXhsWorld,
  setCharacterParticipationInXhsWorld,
  setXhsDebugRevealMasks,
  toggleFollowXhsAccountV2,
  updateXhsNotePermissionsV2,
  updateXhsUserAccountProfile,
} from "@/lib/xiaohongshu-v2-storage";
import {
  addCommentForPerspective,
  canActorDeleteCommentForPerspective,
  canActorDeleteNoteForPerspective,
  deleteCommentForPerspective,
  deleteDmThreadForPerspective,
  deleteNoteForPerspective,
  getOrCreateDmThreadForPerspective,
  hideFeedNoteForPerspective,
  isNoteAuthoredByPerspective,
  loadXhsPerspectiveSnapshot,
  markNotificationsReadForPerspective,
  publishNoteForPerspective,
  recordViewedNoteForPerspective,
  resolveXhsPerspectiveContext,
  toggleCommentVoteForPerspective,
  toggleFollowAccountForPerspective,
  toggleNoteLikeForPerspective,
  toggleNoteSaveForPerspective,
  updateActorAccountProfileForPerspective,
  updateNotePermissionsForPerspective,
  type XhsControlledView,
  type XhsProxyActionEvent,
} from "@/lib/xiaohongshu-perspective";
import type {
  XhsAccountProfile,
  XhsAccountsBucket,
  XhsActorPerspective,
  XhsContentBucket,
  XhsCoreBucket,
  XhsEconomyBucket,
  XhsHotTrend,
  XhsLiveBucket,
  XhsLiveRoomV2,
  XhsNoteCommentPermission,
  XhsNoteV2,
  XhsNoteVisibility,
  XhsSocialBucket,
} from "@/lib/xiaohongshu-v2-types";
import { XhsOnboardingView } from "./xhs-onboarding-view";
import { XhsWorldviewModal } from "./xhs-worldview-modal";
import { XhsAccountSwitcherModal } from "./xhs-account-switcher-modal";
import { XhsCharacterCircleModal } from "./xhs-character-circle-modal";
import { XhsAccountProfileSheet } from "./xhs-account-profile-sheet";
import { XhsSearchPage } from "./xhs-search-page";
import { XhsTextVideoPlayer } from "./xhs-text-video-player";
import { XhsStickerMessageBody, XhsStickerPicker } from "./xhs-sticker-picker";
import { XhsDmThreadView } from "./xhs-dm-thread-view";
import { XhsFanGroupSheet } from "./xhs-fan-group-sheet";
import { XhsSocialGraphModal } from "./xhs-social-graph-modal";
import { XhsEconomyWalletModal } from "./xhs-economy-wallet-modal";
import { XhsLivePlaza } from "./xhs-live-plaza";
import { XhsLiveRoomView } from "./xhs-live-room-view";
import { XhsInteractionSettingsPage } from "./xhs-interaction-settings-page";
import { XhsNotePermissionSheet } from "./xhs-note-permission-sheet";
import {
  XhsVideoComposeEditor,
  buildFinalizedVideoScript,
  createInitialVideoComposeDraft,
  type XhsVideoComposeDraft,
} from "./xhs-video-compose-editor";
import { XhsGenderIcon, XhsGenderPill, resolveXhsGenderKind } from "./xhs-gender-badge";
import {
  DEFAULT_XIAOHONGSHU_SETTINGS,
  type XiaohongshuAccount,
  type XiaohongshuAuthorType,
  type XiaohongshuComment,
  type XiaohongshuNote,
  type XiaohongshuNotification,
  type XiaohongshuState,
  type XiaohongshuTabId,
  type XiaohongshuUserPostInput,
  type XiaohongshuDraftImage,
} from "@/lib/xiaohongshu-types";

type XiaohongshuAppProps = {
  onClose: (isBusy?: boolean) => void;
  onNotice?: (message: string) => void;
  visible?: boolean;
  onIdle?: () => void;
  onBusyChange?: (isBusy: boolean) => void;
  /** 统一视角（默认当前激活 user；支持查角色手机 character 视角与反查手机锁定 user 视角） */
  perspective?: XhsActorPerspective;
  /** 嵌入式容器模式：checkphone=查角色手机；reverse=反查用户手机 */
  embedded?: "checkphone" | "reverse";
  /** 反查手机受控导航/高亮回显钩子 */
  controlledView?: XhsControlledView | null;
  /** 查角色手机实质写操作留痕回调（仅真实落盘写操作触发，浏览与切马甲严禁触发） */
  onProxyAction?: (action: XhsProxyActionEvent) => void;
  /** 查手机顶部 ⋯ 菜单附加只读项（如批次 3 的「查看历史旧快照」） */
  extraHeaderMenuAction?: { label: string; subLabel?: string; onClick: () => void } | null;
};
type XiaohongshuProfileTab = "notes" | "comments" | "saved" | "liked";
type XiaohongshuMessagePanel = "engagement" | "follow" | "comment";
type XiaohongshuHomeFeedTab = "follow" | "discover" | "video" | "live";
type XiaohongshuNoteCardVariant = "compact" | "regular" | "tall";
type XiaohongshuDmThread = {
  id: string;
  actorName: string;
  notifications: XiaohongshuNotification[];
  latest: XiaohongshuNotification;
  unreadCount: number;
};
type PendingDeleteTarget =
  | { type: "note"; noteId: string; title: string }
  | { type: "comment"; comment: XiaohongshuComment; noteTitle: string }
  | { type: "dm_v2"; threadId: string; peerName: string; isCrossUser: boolean }
  | { type: "dm_legacy"; threadId: string; actorName: string };
type PendingFeedAction = "refresh" | "clear";

const TABS: Array<{ id: XiaohongshuTabId; label: string; icon: typeof Home }> = [
  { id: "home", label: "首页", icon: Home },
  { id: "video", label: "附近", icon: MapPin },
  { id: "publish", label: "发布", icon: Plus },
  { id: "messages", label: "消息", icon: Bell },
  { id: "profile", label: "我的", icon: UserRound },
];

const PROFILE_TABS: Array<{ id: XiaohongshuProfileTab; label: string }> = [
  { id: "notes", label: "笔记" },
  { id: "comments", label: "评论" },
  { id: "saved", label: "收藏" },
  { id: "liked", label: "赞过" },
];

const HOME_FEED_TABS: Array<{ id: XiaohongshuHomeFeedTab; label: string }> = [
  { id: "follow", label: "关注" },
  { id: "discover", label: "发现" },
  { id: "video", label: "视频" },
  { id: "live", label: "直播" },
];

const DEFAULT_XHS_AVATARS = [
  "/xiaohongshu/avatars/default-01.png",
  "/xiaohongshu/avatars/default-02.png",
  "/xiaohongshu/avatars/default-03.png",
  "/xiaohongshu/avatars/default-04.png",
  "/xiaohongshu/avatars/default-05.png",
  "/xiaohongshu/avatars/default-06.png",
];

const XHS_DM_EMOJIS = ["😊", "😂", "🥺", "😭", "😳", "👍", "❤️", "✨", "🌸", "🍵", "🥰", "🤔", "😎", "🙌", "💌", "🫶"];

const XHS_MAX_IMAGE_HEIGHT_RATIO = 4 / 3;
const XHS_TEXT_IMAGE_HEIGHT_RATIO = 1.18;
const XHS_VIDEO_IMAGE_HEIGHT_RATIO = XHS_TEXT_IMAGE_HEIGHT_RATIO;
const DEFAULT_XHS_IMAGE_FRAME_STYLE: CSSProperties = { aspectRatio: `1 / ${XHS_MAX_IMAGE_HEIGHT_RATIO}` };
const TEXT_XHS_IMAGE_FRAME_STYLE: CSSProperties = { aspectRatio: `1 / ${XHS_TEXT_IMAGE_HEIGHT_RATIO}` };
const VIDEO_XHS_IMAGE_FRAME_STYLE: CSSProperties = { aspectRatio: `1 / ${XHS_VIDEO_IMAGE_HEIGHT_RATIO}` };
const ICON_XHS_IMAGE_FRAME_STYLES: Record<XiaohongshuNoteCardVariant, CSSProperties> = {
  compact: { aspectRatio: "1 / 0.9" },
  regular: { aspectRatio: `1 / ${XHS_TEXT_IMAGE_HEIGHT_RATIO}` },
  tall: { aspectRatio: `1 / ${XHS_MAX_IMAGE_HEIGHT_RATIO}` },
};

function formatCount(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1)}万`;
  if (value >= 1000) return `${(value / 1000).toFixed(value >= 10000 ? 0 : 1)}k`;
  return String(Math.max(0, Math.round(value)));
}

function formatBadgeCount(value: number): string {
  if (value > 99) return "99+";
  return String(Math.max(0, Math.round(value)));
}

function parseCompactCountLabel(value: string): number {
  const normalized = value.trim().replace(/[,，\s]/g, "");
  const match = /^(\d+(?:\.\d+)?)([kKwW万千])?$/.exec(normalized);
  if (!match) return 1;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount)) return 1;
  const unit = match[2];
  if (unit === "w" || unit === "W" || unit === "万") return Math.max(1, Math.round(amount * 10000));
  if (unit === "k" || unit === "K" || unit === "千") return Math.max(1, Math.round(amount * 1000));
  return Math.max(1, Math.round(amount));
}

function parseNotificationCountFromText(text: string): number {
  const match = text.match(/等\s*([0-9][\d.,，]*(?:\.\d+)?\s*(?:[kKwW万千])?)\s*人/);
  return match ? parseCompactCountLabel(match[1]) : 1;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const diffMinutes = Math.max(1, Math.round((Date.now() - date.getTime()) / 60000));
  if (diffMinutes < 60) return `${diffMinutes}分钟前`;
  if (diffMinutes < 1440) return `${Math.round(diffMinutes / 60)}小时前`;
  return `${Math.round(diffMinutes / 1440)}天前`;
}

function splitColumns<T>(items: T[]): [T[], T[]] {
  const left: T[] = [];
  const right: T[] = [];
  items.forEach((item, index) => {
    if (index % 2 === 0) left.push(item);
    else right.push(item);
  });
  return [left, right];
}

function addId(list: string[], id: string): string[] {
  return list.includes(id) ? list : [id, ...list];
}

function removeId(list: string[], id: string): string[] {
  return list.filter(item => item !== id);
}

function accountKey(account: Pick<XiaohongshuAccount, "type" | "id">): string {
  return `${account.type}:${account.id}`;
}

function noteAuthorKey(note: XiaohongshuNote): string {
  const v2 = note as XhsNoteV2;
  if (note.source === "user") {
    return v2.authorAccountId ? accountKey({ type: "user", id: v2.authorAccountId }) : "";
  }
  const id = note.authorId || (note.source === "npc" ? makeXiaohongshuNpcId(note.authorName) : note.source);
  return accountKey({ type: note.source, id });
}



function hashString(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) >>> 0;
  }
  return hash;
}

function pickDefaultAvatar(seed: string): string {
  return DEFAULT_XHS_AVATARS[hashString(seed || "npc") % DEFAULT_XHS_AVATARS.length];
}

class XhsNoteDetailErrorBoundary extends Component<
  { noteKey: string; onBack: () => void; children: ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { noteKey: string; onBack: () => void; children: ReactNode }) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error ?? "渲染异常"),
    };
  }

  componentDidUpdate(prevProps: { noteKey: string }) {
    if (prevProps.noteKey !== this.props.noteKey && this.state.hasError) {
      this.setState({ hasError: false, message: "" });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="cp-xhs-scroll cp-xhs-scroll--detail xhs-detail-page" style={{ padding: "88px 20px 32px", textAlign: "center" }}>
          <p style={{ fontSize: 15, fontWeight: 700, marginBottom: 8 }}>该篇笔记加载异常</p>
          <p style={{ fontSize: 12.5, opacity: 0.7, marginBottom: 16 }}>{this.state.message || "数据结构不完整，已安全降级保护"}</p>
          <button type="button" className="xhs-v2-primary-btn" onClick={this.props.onBack}>
            返回列表
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function XhsAvatar({ className, src, name }: { className: string; src?: string | null; name: string }) {
  const isDefaultAvatar = Boolean(src?.startsWith("/xiaohongshu/avatars/"));
  return (
    <div className={`${className}${isDefaultAvatar ? " xhs-default-avatar" : ""}`}>
      {src ? <img src={src} alt="" /> : <span>{(name || "?").slice(0, 1)}</span>}
    </div>
  );
}

function XhsDislikeIcon() {
  return (
    <svg className="xhs-comment-dislike-icon" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9.2" />
      <path d="M8.3 9.7h1.9" />
      <path d="M13.8 9.7h1.9" />
      <path d="M8.9 15.5c1.7-.85 4.5-.85 6.2 0" />
    </svg>
  );
}

function getImageFrameStyle(width?: number, height?: number): CSSProperties {
  if (!width || !height || width <= 0 || height <= 0) return DEFAULT_XHS_IMAGE_FRAME_STYLE;
  const heightRatio = Math.min(height / width, XHS_MAX_IMAGE_HEIGHT_RATIO);
  return { aspectRatio: `1 / ${heightRatio.toFixed(4)}` };
}

function getXhsPlainText(text: string): string {
  const normalized = normalizeBilingualTextInput(text);
  return splitBilingualText(normalized)?.original ?? normalized;
}

function getNoteCardVariant(note: Pick<XiaohongshuNote, "body" | "title">): XiaohongshuNoteCardVariant {
  const textLength = getXhsPlainText(note.body).length + getXhsPlainText(note.title).length;
  if (textLength > 95) return "tall";
  if (textLength > 54) return "regular";
  return "compact";
}

function getIconImageFrameStyle(note: Pick<XiaohongshuNote, "body" | "title">): CSSProperties {
  return ICON_XHS_IMAGE_FRAME_STYLES[getNoteCardVariant(note)];
}

function noteHasUserComment(note: XiaohongshuNote): boolean {
  return note.comments.some(comment => comment.authorType === "user");
}



function XiaohongshuOverviewGlyph({ type }: { type: "heart" | "user" | "chat" | "bookmark" }) {
  if (type === "heart") {
    return (
      <svg className="cp-xhs-overview-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 21.2c-.35 0-.7-.13-.98-.39C4.88 15.28 2 12.67 2 8.72 2 5.58 4.47 3.1 7.58 3.1c1.75 0 3.43.82 4.42 2.11.99-1.29 2.67-2.11 4.42-2.11C19.53 3.1 22 5.58 22 8.72c0 3.95-2.88 6.56-9.02 12.09-.28.26-.63.39-.98.39Z" />
      </svg>
    );
  }
  if (type === "bookmark") {
    return (
      <svg className="cp-xhs-overview-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M6.35 4.55c0-1.1.9-2 2-2h7.3c1.1 0 2 .9 2 2v16.1c0 .7-.8 1.1-1.36.68L12 18.1l-4.29 3.23a.82.82 0 0 1-1.36-.68V4.55Z" />
      </svg>
    );
  }
  if (type === "user") {
    return (
      <svg className="cp-xhs-overview-glyph" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 11.2a4.55 4.55 0 1 0 0-9.1 4.55 4.55 0 0 0 0 9.1ZM4.15 21.06c0-4.13 3.52-7.48 7.85-7.48s7.85 3.35 7.85 7.48c0 .54-.39.99-.92 1.07-2.12.31-4.43.47-6.93.47s-4.81-.16-6.93-.47a1.08 1.08 0 0 1-.92-1.07Z" />
      </svg>
    );
  }
  return (
    <svg className="cp-xhs-overview-glyph" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3.15c5.54 0 10 3.82 10 8.55s-4.46 8.55-10 8.55c-1.11 0-2.18-.15-3.18-.44l-3.54 1.56a.75.75 0 0 1-1.02-.88l.9-3.3C3.22 15.69 2 13.56 2 11.7c0-4.73 4.46-8.55 10-8.55Z" />
      <circle cx="8.8" cy="11.45" r="1.18" fill="white" />
      <circle cx="15.2" cy="11.45" r="1.18" fill="white" />
    </svg>
  );
}



function NoteDetailSlider({
  note,
  imageIds,
  imageMap,
}: {
  note: XiaohongshuNote;
  imageIds: string[];
  imageMap: Record<string, string>;
}) {
  const [activeSlide, setActiveSlide] = useState(0);
  return (
    <div className="xhs-note-slider-container" style={getImageFrameStyle(note.imageWidth, note.imageHeight)}>
      <div
        className="xhs-note-slider-track"
        onScroll={(e) => {
          const el = e.currentTarget;
          const index = Math.round(el.scrollLeft / (el.clientWidth || 1));
          setActiveSlide(index);
        }}
      >
        {imageIds.map((id, idx) => (
          <div key={id || idx} className="xhs-note-slider-item">
            {imageMap[id] ? (
              <img src={imageMap[id]} alt={`Slide ${idx + 1}`} className="xhs-note-real-image" />
            ) : (
              <div className="cp-xhs-cover cp-xhs-cover--ivory" style={{ width: "100%", height: "100%" }} />
            )}
          </div>
        ))}
      </div>
      <div className="xhs-note-slider-indicator">
        {activeSlide + 1} / {imageIds.length}
      </div>
      <div className="xhs-note-slider-dots">
        {imageIds.map((_, idx) => (
          <span key={idx} className={`xhs-slider-dot ${idx === activeSlide ? "is-active" : ""}`} />
        ))}
      </div>
    </div>
  );
}

function NoteImage({
  note,
  imageMap,
  hideTextImageDescription = false,
  collapseBilingualTranslation,
  isDetail,
}: {
  note: XiaohongshuNote;
  imageMap: Record<string, string>;
  hideTextImageDescription?: boolean;
  collapseBilingualTranslation: boolean;
  isDetail?: boolean;
}) {
  const imageIds = (note.imageAssetIds && note.imageAssetIds.length > 0)
    ? note.imageAssetIds
    : (note.imageAssetId ? [note.imageAssetId] : []);
  if (note.type === "video") {
    return (
      <div className={`cp-xhs-cover cp-xhs-cover--video cp-xhs-cover--${note.tone}`} style={VIDEO_XHS_IMAGE_FRAME_STYLE}>
        {note.imageAssetId && imageMap[note.imageAssetId] ? (
          <img src={imageMap[note.imageAssetId]} alt="" className="xhs-video-real-image" />
        ) : (
          <span>
            {note.videoDescription || note.imageDescription ? (
              <CheckPhoneBilingualText
                text={note.videoDescription || note.imageDescription || ""}
                tone="light"
                collapseBilingualTranslation={collapseBilingualTranslation}
              />
            ) : note.coverIcon}
          </span>
        )}
      </div>
    );
  }
  if (imageIds.length > 0 && imageIds.some(id => Boolean(imageMap[id]))) {
    if (isDetail && imageIds.length > 1) {
      return <NoteDetailSlider note={note} imageIds={imageIds} imageMap={imageMap} />;
    }
    const firstImgId = imageIds.find(id => Boolean(imageMap[id])) || imageIds[0];
    return (
      <div className="xhs-note-real-image-frame" style={getImageFrameStyle(note.imageWidth, note.imageHeight)}>
        <img src={imageMap[firstImgId]} alt="" className="xhs-note-real-image" />
        {!isDetail && imageIds.length > 1 ? (
          <div className="xhs-waterfall-multi-badge">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <rect x="3" y="3" width="14" height="14" rx="2" />
              <path d="M7 21h12a2 2 0 0 0 2-2V7" />
            </svg>
          </div>
        ) : null}
      </div>
    );
  }
  if (note.imageDescription?.trim() && !hideTextImageDescription) {
    return (
      <div className={`cp-xhs-cover cp-xhs-cover--${note.tone} xhs-note-text-image`} style={TEXT_XHS_IMAGE_FRAME_STYLE}>
        <span>
          <CheckPhoneBilingualText
            text={note.imageDescription}
            tone="xiaohongshu"
            collapseBilingualTranslation={collapseBilingualTranslation}
          />
        </span>
      </div>
    );
  }
  return (
    <div className={`cp-xhs-cover cp-xhs-cover--${note.tone}`} style={getIconImageFrameStyle(note)}>
      <span className="cp-xhs-cover-icon">{note.coverIcon}</span>
    </div>
  );
}

function NoteCard({
  note,
  imageMap,
  avatarSrc,
  onOpen,
  hideTextImageDescription,
  collapseBilingualTranslation,
}: {
  note: XiaohongshuNote;
  imageMap: Record<string, string>;
  avatarSrc: string;
  onOpen: () => void;
  hideTextImageDescription?: boolean;
  collapseBilingualTranslation: boolean;
}) {
  const variant = getNoteCardVariant(note);
  return (
    <button type="button" data-rp-target={`note:${note.id}`} className={`cp-xhs-note-card cp-xhs-note-card--${variant}`} onClick={onOpen}>
      <NoteImage
        note={note}
        imageMap={imageMap}
        hideTextImageDescription={hideTextImageDescription}
        collapseBilingualTranslation={collapseBilingualTranslation}
      />
      <div className="cp-xhs-note-body">
        <strong>
          <CheckPhoneBilingualText
            text={note.title}
            tone="xiaohongshu"
            collapseBilingualTranslation={collapseBilingualTranslation}
          />
        </strong>
        <p>
          <CheckPhoneBilingualText
            text={note.body}
            tone="xiaohongshu"
            collapseBilingualTranslation={collapseBilingualTranslation}
          />
        </p>
        <div className="cp-xhs-note-foot">
          <div className="cp-xhs-note-author">
            <XhsAvatar className="cp-xhs-note-author-avatar" src={avatarSrc} name={note.authorName} />
            <span>{note.authorName}</span>
          </div>
          <em className={note.liked ? "is-liked" : ""}>
            <Heart size={12} strokeWidth={2.4} fill={note.liked ? "currentColor" : "none"} />
            {formatCount(note.likeCount)}
          </em>
        </div>
      </div>
    </button>
  );
}

function orderCommentsForDisplay(comments: XiaohongshuComment[]): XiaohongshuComment[] {
  const byId = new Map(comments.map(comment => [comment.id, comment]));
  const indexById = new Map(comments.map((comment, index) => [comment.id, index]));
  const childrenByParent = new Map<string, XiaohongshuComment[]>();
  const childIds = new Set<string>();

  function wouldCreateCycle(commentId: string, parentId: string) {
    const seen = new Set<string>([commentId]);
    let currentId = parentId;
    while (currentId) {
      if (seen.has(currentId)) return true;
      seen.add(currentId);
      currentId = byId.get(currentId)?.replyToCommentId || "";
    }
    return false;
  }

  comments.forEach((comment) => {
    const parentId = comment.replyToCommentId;
    if (!parentId || !byId.has(parentId) || wouldCreateCycle(comment.id, parentId)) return;
    childIds.add(comment.id);
    const children = childrenByParent.get(parentId) ?? [];
    children.push(comment);
    childrenByParent.set(parentId, children);
  });

  // 小红书式二级平铺：每条顶级评论下，把它的全部后代（回复、回复的回复…）
  // 平铺成一层，统一按添加顺序排——避免线程式 DFS 里"回复的回复"插队到
  // 更早的同级回复前面。
  const ordered: XiaohongshuComment[] = [];
  const visited = new Set<string>();

  function collectDescendants(id: string, acc: XiaohongshuComment[]) {
    for (const child of childrenByParent.get(id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      acc.push(child);
      collectDescendants(child.id, acc);
    }
  }

  for (const comment of comments) {
    if (childIds.has(comment.id) || visited.has(comment.id)) continue;
    visited.add(comment.id);
    ordered.push(comment);
    const descendants: XiaohongshuComment[] = [];
    collectDescendants(comment.id, descendants);
    descendants.sort((a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0));
    ordered.push(...descendants);
  }

  // 兜底：循环引用等漏网的评论追加在末尾
  for (const comment of comments) {
    if (!visited.has(comment.id)) {
      visited.add(comment.id);
      ordered.push(comment);
    }
  }
  return ordered;
}

function collectCommentThreadIds(comments: XiaohongshuComment[], rootId: string): Set<string> {
  const ids = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    comments.forEach((comment) => {
      if (comment.replyToCommentId && ids.has(comment.replyToCommentId) && !ids.has(comment.id)) {
        ids.add(comment.id);
        changed = true;
      }
    });
  }
  return ids;
}

function CommentList({
  comments,
  getAvatar,
  stickerUrlMap,
  canReply = true,
  canDeleteComment,
  onReply,
  onDeleteComment,
  onVoteComment,
  onOpenAuthor,
  collapseBilingualTranslation,
}: {
  comments: XiaohongshuComment[];
  getAvatar: (comment: XiaohongshuComment) => string;
  stickerUrlMap: Record<string, string>;
  canReply?: boolean;
  canDeleteComment?: (comment: XiaohongshuComment) => boolean;
  onReply: (comment: XiaohongshuComment) => void;
  onDeleteComment: (comment: XiaohongshuComment) => void;
  onVoteComment: (comment: XiaohongshuComment, vote: "like" | "dislike") => void;
  onOpenAuthor?: (comment: XiaohongshuComment) => void;
  collapseBilingualTranslation: boolean;
}) {
  if (comments.length === 0) return <div className="cp-xhs-mini-empty">还没有评论</div>;
  const orderedComments = orderCommentsForDisplay(comments);
  return (
    <>
      {orderedComments.map((comment) => {
        const parentComment = comment.replyToCommentId
          ? comments.find(item => item.id === comment.replyToCommentId)
          : null;
        const targetName = parentComment?.authorName ?? (!comment.replyToCommentId ? comment.replyTo : undefined);
        const depth = parentComment || (!comment.replyToCommentId && comment.replyTo) ? 1 : 0;
        const allowDelete = canDeleteComment ? canDeleteComment(comment) : true;
        return (
          <div key={comment.id} className={`cp-xhs-comment-card cp-xhs-comment-card--depth-${depth}`}>
            <button
              type="button"
              className="xhs-comment-author-trigger"
              onClick={() => onOpenAuthor?.(comment)}
              aria-label={`查看 ${comment.authorName} 主页`}
            >
              <XhsAvatar className="cp-xhs-comment-avatar" src={getAvatar(comment)} name={comment.authorName} />
            </button>
            <div className="cp-xhs-comment-content">
              <strong>
                <button
                  type="button"
                  className="xhs-comment-author-name-btn"
                  onClick={() => onOpenAuthor?.(comment)}
                >
                  {comment.authorName}
                </button>
                {targetName ? <><span className="cp-xhs-comment-reply-label">回复</span>{targetName}</> : null}
              </strong>
              <XhsStickerMessageBody
                text={comment.text}
                stickerName={comment.stickerName}
                stickerUrl={comment.stickerUrl}
                stickerUrlMap={stickerUrlMap}
                tone="xiaohongshu"
                collapseBilingualTranslation={collapseBilingualTranslation}
              />
              <div className="xhs-comment-actions">
                <div className="xhs-comment-text-actions">
                  <time className="xhs-comment-time" dateTime={comment.createdAt}>{formatTime(comment.createdAt)}</time>
                  {canReply ? <button type="button" onClick={() => onReply(comment)}>回复</button> : null}
                  {allowDelete ? <button type="button" onClick={() => onDeleteComment(comment)}>删除</button> : null}
                </div>
                <div className="xhs-comment-vote-actions">
                  <button
                    type="button"
                    className={`xhs-comment-vote-btn ${comment.liked ? "is-active" : ""}`}
                    onClick={() => onVoteComment(comment, "like")}
                    aria-label="点赞评论"
                  >
                    <Heart size={20} strokeWidth={2.15} fill={comment.liked ? "currentColor" : "none"} />
                    {comment.likeCount > 0 ? <span>{formatCount(comment.likeCount)}</span> : null}
                  </button>
                  <button
                    type="button"
                    className={`xhs-comment-vote-btn ${comment.disliked ? "is-active is-disliked" : ""}`}
                    onClick={() => onVoteComment(comment, "dislike")}
                    aria-label="点踩评论"
                  >
                    <XhsDislikeIcon />
                    {comment.dislikeCount > 0 ? <span>{formatCount(comment.dislikeCount)}</span> : null}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}

export function XiaohongshuApp({
  onClose,
  onNotice,
  visible = true,
  onIdle,
  onBusyChange,
  perspective: externalPerspective,
  embedded,
  controlledView,
  onProxyAction,
  extraHeaderMenuAction,
}: XiaohongshuAppProps) {
  const initialOwnerId = externalPerspective
    ? (externalPerspective.kind === "user" ? externalPerspective.ownerUserId : externalPerspective.observerOwnerUserId)
    : resolveCurrentXhsOwnerUserId();
  const [ownerUserId, setOwnerUserId] = useState<string>(() => initialOwnerId);
  const effectivePerspective = useMemo<XhsActorPerspective>(
    () => externalPerspective ?? { kind: "user", ownerUserId },
    [externalPerspective, ownerUserId],
  );
  const isCharacterPerspective = effectivePerspective.kind === "character";
  const isCheckphoneEmbedded = embedded === "checkphone";
  const isReverseEmbedded = embedded === "reverse";
  const walletMode: "full" | "readonly" | "hidden" =
    isCheckphoneEmbedded || isCharacterPerspective
      ? "hidden"
      : isReverseEmbedded
        ? "readonly"
        : "full";

  const [coreBucket, setCoreBucket] = useState<XhsCoreBucket>(() => loadXhsCoreBucket(initialOwnerId));
  const [accountsBucket, setAccountsBucket] = useState<XhsAccountsBucket>(() =>
    externalPerspective ? loadXhsPerspectiveSnapshot(externalPerspective).accountsBucket : loadXhsAccountsBucket(initialOwnerId),
  );
  const [contentBucket, setContentBucket] = useState<XhsContentBucket>(() =>
    externalPerspective ? loadXhsPerspectiveSnapshot(externalPerspective).contentBucket : loadXhsContentBucket(initialOwnerId),
  );
  const [socialBucket, setSocialBucket] = useState<XhsSocialBucket>(() =>
    externalPerspective ? loadXhsPerspectiveSnapshot(externalPerspective).socialBucket : loadXhsSocialBucket(initialOwnerId),
  );
  const [liveBucket, setLiveBucket] = useState<XhsLiveBucket>(() => loadXhsLiveBucket(initialOwnerId));
  const [economyBucket, setEconomyBucket] = useState<XhsEconomyBucket>(() => loadXhsEconomyBucket(initialOwnerId));
  const [worldConfig, setWorldConfig] = useState(() =>
    externalPerspective ? loadXhsPerspectiveSnapshot(externalPerspective).worldConfig : loadCurrentXhsWorldConfigForOwner(initialOwnerId),
  );
  const [state, setState] = useState<XiaohongshuState>(() => {
    const base = loadXiaohongshuState(initialOwnerId);
    if (!externalPerspective) return base;
    const snap = loadXhsPerspectiveSnapshot(externalPerspective);
    const activeAcc = snap.context.activeAccount;
    return {
      ...base,
      profile: activeAcc
        ? {
            nickname: activeAcc.nickname,
            handle: activeAcc.xhsId,
            ipLocation: activeAcc.ipLocation,
            signature: activeAcc.bio,
            gender: activeAcc.gender || "♀",
            followingCount: snap.socialBucket.socialGraph.following.length,
            followerCount: snap.socialBucket.socialGraph.followers.length,
            likedAndSavedCount: snap.ownNotes.reduce((sum, n) => sum + n.likeCount + n.saveCount, 0),
            avatar: activeAcc.avatar,
            avatarAssetId: activeAcc.avatarAssetId,
            coverImageAssetId: activeAcc.coverImageAssetId,
          }
        : base.profile,
      notes: snap.contentBucket.notes,
      feedHiddenNoteIds: snap.contentBucket.feedHiddenNoteIds,
      notifications: snap.contentBucket.notifications,
      userInteractions: snap.contentBucket.userInteractions,
      socialGraph: snap.socialBucket.socialGraph,
      updatedAt: snap.contentBucket.updatedAt,
    };
  });
  const [characters, setCharacters] = useState<Character[]>([]);
  const [selectedTab, setSelectedTab] = useState<XiaohongshuTabId>("home");
  const [homeFeedTab, setHomeFeedTab] = useState<XiaohongshuHomeFeedTab>("discover");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [interactionSettingsOpen, setInteractionSettingsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [composeOpen, setComposeOpen] = useState(false);
  const [worldviewOpen, setWorldviewOpen] = useState(false);
  const [accountSwitcherOpen, setAccountSwitcherOpen] = useState(false);
  const [characterCircleOpen, setCharacterCircleOpen] = useState(false);
  const [searchPageOpen, setSearchPageOpen] = useState(false);
  const [activeLiveRoomId, setActiveLiveRoomId] = useState<string | null>(null);
  const [walletModalTab, setWalletModalTab] = useState<"recharge" | "withdraw" | "ledger" | null>(null);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [searchInitialTrend, setSearchInitialTrend] = useState<XhsHotTrend | null>(null);
  const [searchInitialTopicTag, setSearchInitialTopicTag] = useState<string | null>(null);
  const [viewingAccountId, setViewingAccountId] = useState<string | null>(null);
  const [activeDmThreadV2Id, setActiveDmThreadV2Id] = useState<string | null>(null);
  const [fanGroupsOpen, setFanGroupsOpen] = useState(false);
  const [fanGroupInitialId, setFanGroupInitialId] = useState<string | null>(null);
  const [socialGraphTab, setSocialGraphTab] = useState<"following" | "followers" | "mutual" | "blocked" | null>(null);
  const [stickerUrlMap, setStickerUrlMap] = useState<Record<string, string>>({});
  const [pendingCommentSticker, setPendingCommentSticker] = useState<{ name: string; url?: string; emoji?: string } | null>(null);
  const [advancedDebugOpen, setAdvancedDebugOpen] = useState(false);
  const [headerMoreOpen, setHeaderMoreOpen] = useState(false);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  const bgSnapshot = useXhsBgStore();
  const { runningTasks, runningCount, latestNotice } = useXhsBgOwnerSummary(ownerUserId);
  const mountedRef = useRef(true);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const ownerUserIdRef = useRef(ownerUserId);
  ownerUserIdRef.current = ownerUserId;
  const perspectiveRef = useRef<XhsActorPerspective>(effectivePerspective);
  perspectiveRef.current = effectivePerspective;
  const navEpochRef = useRef(0);
  const selectedDmThreadIdRef = useRef<string | null>(null);
  const [error, setError] = useState("");
  const [debugErrorTitle, setDebugErrorTitle] = useState("暂时无法完成小红书操作。");
  const [debugRawOutput, setDebugRawOutput] = useState("");
  const [debugParseError, setDebugParseError] = useState("");
  const [imageMap, setImageMap] = useState<Record<string, string>>({});
  const [profileTopbarVisible, setProfileTopbarVisible] = useState(false);
  const [profileTab, setProfileTab] = useState<XiaohongshuProfileTab>("notes");
  const [commentDraft, setCommentDraft] = useState("");
  const [replyTarget, setReplyTarget] = useState<XiaohongshuComment | null>(null);
  const [commentComposerFocused, setCommentComposerFocused] = useState(false);
  const [videoCommentsOpen, setVideoCommentsOpen] = useState(false);
  const videoSwipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const videoLastWheelAtRef = useRef(0);
  const videoSettleTimerRef = useRef<number | null>(null);
  const [videoDragOffset, setVideoDragOffset] = useState(0);
  const [videoDragSettling, setVideoDragSettling] = useState(false);
  const [videoDragDirection, setVideoDragDirection] = useState<"previous" | "next" | null>(null);
  const [videoCaptionExpanded, setVideoCaptionExpanded] = useState(false);
  const [videoCaptionCanExpand, setVideoCaptionCanExpand] = useState(false);
  const [collapsedVideoCaption, setCollapsedVideoCaption] = useState("");
  const videoCaptionMeasureRef = useRef<HTMLDivElement | null>(null);
  const [messagePanel, setMessagePanel] = useState<XiaohongshuMessagePanel | null>(null);
  const [selectedDmThreadId, setSelectedDmThreadId] = useState<string | null>(null);
  const [dmDraft, setDmDraft] = useState("");
  const [dmEmojiOpen, setDmEmojiOpen] = useState(false);
  const [commentEmojiOpen, setCommentEmojiOpen] = useState(false);
  const [commentMentionOpen, setCommentMentionOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PendingDeleteTarget | null>(null);
  const [pendingFeedAction, setPendingFeedAction] = useState<PendingFeedAction | null>(null);
  const [profileDraft, setProfileDraft] = useState(state.profile);
  const [settingsDraft, setSettingsDraft] = useState(state.settings);
  const [expandedPrompts, setExpandedPrompts] = useState<Set<string>>(new Set());
  const [composeMode, setComposeMode] = useState<"post" | "video">("post");
  const [draft, setDraft] = useState<XiaohongshuUserPostInput>({
    title: "",
    body: "",
    tags: [],
    image: {},
  });
  const [videoDraft, setVideoDraft] = useState<XhsVideoComposeDraft>(() => createInitialVideoComposeDraft());
  const [draftVisibility, setDraftVisibility] = useState<XhsNoteVisibility>({ mode: "public" });
  const [draftCommentPermission, setDraftCommentPermission] = useState<XhsNoteCommentPermission>("everyone");
  const [composePermSheetOpen, setComposePermSheetOpen] = useState(false);
  const [noteManageTargetId, setNoteManageTargetId] = useState<string | null>(null);
  const [tagInput, setTagInput] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const profileCoverFileRef = useRef<HTMLInputElement | null>(null);
  const profileAvatarFileRef = useRef<HTMLInputElement | null>(null);
  const mainScrollRef = useRef<HTMLDivElement | null>(null);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);
  const mainScrollTopRef = useRef(0);

  const selectedNote = selectedNoteId ? state.notes.find(note => note.id === selectedNoteId) ?? null : null;
  // 非直播生成已完全脱离组件生命周期在后台独立闭环运行，随时离开小红书均不中断
  const requestClose = () => onClose(false);
  const commentComposerExpanded = commentComposerFocused || Boolean(commentDraft.trim()) || Boolean(pendingCommentSticker) || Boolean(replyTarget) || commentEmojiOpen || commentMentionOpen;
  const dmV2UnreadCount = socialBucket.dmThreads.reduce((sum, t) => sum + (t.unreadCount || 0), 0);
  const unreadCount = state.notifications.reduce((total, item) => total + notificationUnreadWeight(item), 0) + dmV2UnreadCount;
  const engagementUnreadCount = state.notifications.reduce((total, item) => {
    if (item.type !== "like" && item.type !== "save") return total;
    return total + notificationUnreadWeight(item);
  }, 0);
  const followUnreadCount = state.notifications.filter(item => item.unread && item.type === "follow").length;
  const commentUnreadCount = state.notifications.filter(item => item.unread && item.type === "comment").length;
  const liveStartNotifications = useMemo(
    () =>
      state.notifications
        .filter((item) => {
          if (item.type !== "live_start" || !item.unread) return false;
          if (!item.roomId) return false;
          const room = liveBucket.rooms.find(r => r.id === item.roomId);
          return Boolean(room && room.status === "live");
        })
        .slice(0, 4),
    [state.notifications, liveBucket.rooms],
  );
  const dmNotifications = state.notifications.filter(item => item.type === "dm");
  const dmThreads = useMemo<XiaohongshuDmThread[]>(() => {
    const groups = new Map<string, XiaohongshuNotification[]>();
    dmNotifications.forEach((notice) => {
      const threadName = notice.threadName?.trim() || notice.actorName.trim() || "小红书用户";
      const threadId = notice.threadId?.trim() || `dm:${threadName}`;
      groups.set(threadId, [...(groups.get(threadId) ?? []), notice]);
    });
    return Array.from(groups.entries())
      .flatMap(([threadId, notifications]) => {
        const sorted = [...notifications].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        const latest = sorted[sorted.length - 1];
        if (!latest) return [];
        const actorName = latest.threadName || sorted.find(item => item.direction !== "outgoing")?.actorName || latest.actorName || "小红书用户";
        return [{
          id: threadId,
          actorName,
          notifications: sorted,
          latest,
          unreadCount: sorted.reduce((total, item) => total + notificationUnreadWeight(item), 0),
        }];
      })
      .sort((a, b) => Date.parse(b.latest.createdAt) - Date.parse(a.latest.createdAt));
  }, [dmNotifications]);
  const selectedDmThread = selectedDmThreadId ? dmThreads.find(thread => thread.id === selectedDmThreadId) ?? null : null;
  const selectedMessageNotifications = messagePanel
    ? state.notifications.filter(item => messagePanel === "engagement" ? item.type === "like" || item.type === "save" : item.type === messagePanel)
    : [];
  const selectedMessagePanelLabel = messagePanel === "engagement" ? "点赞和收藏" : messagePanel === "follow" ? "新增关注" : messagePanel === "comment" ? "评论" : "";
  const selectedMessagePanelTitle = messagePanel === "engagement" ? "收到的赞和收藏" : selectedMessagePanelLabel;
  const activeDmThreadV2 = useMemo(
    () => (activeDmThreadV2Id ? socialBucket.dmThreads.find(t => t.id === activeDmThreadV2Id) ?? null : null),
    [activeDmThreadV2Id, socialBucket.dmThreads],
  );
  const activeDmPeerV2 = useMemo(
    () => (activeDmThreadV2 ? accountsBucket.accounts[activeDmThreadV2.peerAccountId] ?? null : null),
    [activeDmThreadV2, accountsBucket],
  );
  const isMessageSubpage = selectedTab === "messages" && (Boolean(messagePanel) || Boolean(selectedDmThread) || Boolean(activeDmThreadV2));

  selectedDmThreadIdRef.current = selectedDmThreadId;

  const feedRefreshing = bgSnapshot.tasksByKey[xhsBgFeedRefreshKey(ownerUserId)]?.status === "running";
  const noteCommentReplying = Boolean(
    selectedNote && bgSnapshot.tasksByKey[xhsBgCommentReplyKey(ownerUserId, selectedNote.id)]?.status === "running",
  );
  const noteMoreCommentsLoading = Boolean(
    selectedNote && bgSnapshot.tasksByKey[xhsBgCommentMoreKey(ownerUserId, selectedNote.id)]?.status === "running",
  );
  const legacyDmReplying = Boolean(
    selectedDmThread && bgSnapshot.tasksByKey[xhsBgDmLegacyKey(ownerUserId, selectedDmThread.id)]?.status === "running",
  );
  const viewingCharRegenerating = Boolean(
    viewingAccountId
    && accountsBucket.accounts[viewingAccountId]?.linkedCharacterId
    && bgSnapshot.tasksByKey[
      xhsBgCharProfileKey(ownerUserId, accountsBucket.accounts[viewingAccountId].linkedCharacterId!)
    ]?.status === "running",
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 每次导航上下文变化或离开前台时递增 navEpoch，确保后台任务完成时绝不强行抢焦点跳屏
  useEffect(() => {
    navEpochRef.current += 1;
  }, [
    visible,
    selectedTab,
    homeFeedTab,
    selectedNoteId,
    viewingAccountId,
    activeLiveRoomId,
    activeDmThreadV2Id,
    searchPageOpen,
    fanGroupsOpen,
    characterCircleOpen,
    ownerUserId,
  ]);

  useEffect(() => {
    const isBusy = runningCount > 0;
    onBusyChange?.(isBusy);
    if (!visible && !isBusy) {
      onIdle?.();
    }
  }, [runningCount, visible, onBusyChange, onIdle]);

  const blockedAccountSet = useMemo(() => new Set(socialBucket.blockedAccountIds ?? []), [socialBucket.blockedAccountIds]);
  const hiddenFeedNoteIds = useMemo(() => new Set(state.feedHiddenNoteIds), [state.feedHiddenNoteIds]);
  const followedAccountKeys = useMemo(() => new Set(state.socialGraph.following.map(accountKey)), [state.socialGraph.following]);
  const resolvedPerspectiveCtx = useMemo(
    () => resolveXhsPerspectiveContext(effectivePerspective, { characters, accountsBucket }),
    [effectivePerspective, characters, accountsBucket],
  );
  const currentViewerAccountId = resolvedPerspectiveCtx.activeAccountId;
  const visibleNotes = useMemo(
    () =>
      state.notes.filter(
        note =>
          !isNoteBlockedBySet(note as XhsNoteV2, blockedAccountSet, accountsBucket)
          && canAccountViewNote(worldConfig.worldviewId, note as XhsNoteV2, resolvedPerspectiveCtx.viewerSpec),
      ),
    [state.notes, blockedAccountSet, accountsBucket, worldConfig.worldviewId, resolvedPerspectiveCtx.viewerSpec],
  );
  const selectedNoteCanManage = useMemo(
    () =>
      Boolean(
        selectedNote
        && (externalPerspective
          ? canActorDeleteNoteForPerspective(effectivePerspective, selectedNote)
          : canUserDeleteNoteV2(ownerUserId, selectedNote)),
      ),
    [externalPerspective, effectivePerspective, ownerUserId, selectedNote],
  );
  const selectedNoteCommentBlockReason = useMemo(
    () =>
      selectedNote
        ? getNoteCommentBlockReason(worldConfig.worldviewId, selectedNote, resolvedPerspectiveCtx.viewerSpec)
        : null,
    [worldConfig.worldviewId, selectedNote, resolvedPerspectiveCtx.viewerSpec],
  );
  const selectedNoteCanComment = selectedNoteCommentBlockReason === null;
  const selectedNoteCanLoadMoreNpcComments = useMemo(
    () =>
      Boolean(
        selectedNote
        && canAccountViewNote(worldConfig.worldviewId, selectedNote, { isNpc: true })
        && canAccountCommentNote(worldConfig.worldviewId, selectedNote, { isNpc: true }),
      ),
    [worldConfig.worldviewId, selectedNote],
  );
  const managingNote = useMemo(
    () => (noteManageTargetId ? (state.notes.find(n => n.id === noteManageTargetId) as XhsNoteV2 | undefined) ?? null : null),
    [noteManageTargetId, state.notes],
  );
  const selectedNoteVisibleComments = useMemo(
    () => (selectedNote ? (Array.isArray(selectedNote.comments) ? selectedNote.comments : []).filter(c => !isCommentBlockedBySet(c, blockedAccountSet, accountsBucket)) : []),
    [selectedNote, blockedAccountSet, accountsBucket],
  );
  const discoverNotes = useMemo(() => visibleNotes.filter(note => note.type === "post" && note.feedScope !== "nearby" && !hiddenFeedNoteIds.has(note.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [hiddenFeedNoteIds, visibleNotes]);
  const nearbyNotes = useMemo(() => visibleNotes.filter(note => note.type === "post" && note.feedScope === "nearby" && !hiddenFeedNoteIds.has(note.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [hiddenFeedNoteIds, visibleNotes]);
  const ownAccountIdSet = resolvedPerspectiveCtx.ownAccountIds;
  const isNoteAuthoredByCurrentOwner = (note: XiaohongshuNote): boolean =>
    isNoteAuthoredByPerspective(resolvedPerspectiveCtx, note, accountsBucket);
  const selectedAuthorAccount = selectedNote ? makeAccountFromNote(selectedNote) : null;
  const selectedAuthorFollowing = isFollowingAccount(selectedAuthorAccount);
  const followedNotes = useMemo(() => visibleNotes.filter(note => !isNoteAuthoredByCurrentOwner(note) && !hiddenFeedNoteIds.has(note.id) && followedAccountKeys.has(noteAuthorKey(note))).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [followedAccountKeys, hiddenFeedNoteIds, visibleNotes, ownAccountIdSet]);
  const videoNotes = useMemo(() => visibleNotes.filter(note => note.type === "video" && !hiddenFeedNoteIds.has(note.id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [hiddenFeedNoteIds, visibleNotes]);
  const activeHomeNotes = homeFeedTab === "follow" ? followedNotes : homeFeedTab === "video" ? videoNotes : discoverNotes;
  const activeVideoNoteIndex = useMemo(() => videoNotes.findIndex(note => note.id === selectedNoteId), [selectedNoteId, videoNotes]);
  const activeVideoCaption = selectedNote?.type === "video" ? selectedNote.body : "";
  const myNotes = useMemo(() => state.notes.filter(note => isNoteAuthoredByCurrentOwner(note)).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [state.notes, ownAccountIdSet]);
  const profileNotes = useMemo(() => {
    if (profileTab === "notes") return myNotes;
    const ids = profileTab === "comments"
      ? [
          ...state.userInteractions.commentedNoteIds,
          ...state.notes
            .filter(note =>
              note.comments.some((comment) => {
                if (isCharacterPerspective) {
                  return (
                    (comment.authorAccountId && ownAccountIdSet.has(comment.authorAccountId))
                    || (comment.authorType === "character" && comment.authorId === resolvedPerspectiveCtx.characterId)
                  );
                }
                return comment.authorType === "user" && (!comment.authorAccountId || ownAccountIdSet.has(comment.authorAccountId));
              }),
            )
            .map(note => note.id),
        ]
      : profileTab === "saved"
        ? [
            ...state.userInteractions.savedNoteIds,
            ...state.notes.filter(note => note.saved).map(note => note.id),
          ]
        : profileTab === "liked"
          ? [
              ...state.userInteractions.likedNoteIds,
              ...state.notes.filter(note => note.liked).map(note => note.id),
            ]
          : [];
    const idSet = new Set(ids);
    return state.notes
      .filter(note => idSet.has(note.id))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [myNotes, profileTab, state.notes, state.userInteractions, isCharacterPerspective, ownAccountIdSet, resolvedPerspectiveCtx.characterId]);
  const homeColumns = useMemo(() => splitColumns(activeHomeNotes), [activeHomeNotes]);
  const nearbyColumns = useMemo(() => splitColumns(nearbyNotes), [nearbyNotes]);
  const profileColumns = useMemo(() => splitColumns(profileNotes), [profileNotes]);
  const videoMovableStyle: CSSProperties = {
    transform: `translate3d(0, ${videoDragOffset}px, 0)`,
    transition: videoDragSettling ? "transform 190ms cubic-bezier(0.2, 0.82, 0.2, 1)" : "none",
    willChange: "transform",
  };
  const videoPreviewNote = videoDragDirection ? getSiblingVideo(videoDragDirection) : undefined;
  const videoPreviewStyle: CSSProperties | null = videoDragDirection
    ? {
        transform:
          videoDragDirection === "next"
            ? `translate3d(0, calc(${videoDragOffset}px + 100%), 0)`
            : `translate3d(0, calc(${videoDragOffset}px - 100%), 0)`,
        transition: videoDragSettling ? "transform 190ms cubic-bezier(0.2, 0.82, 0.2, 1)" : "none",
        willChange: "transform",
        pointerEvents: "none",
      }
    : null;
  const userIdentity = useMemo(() => resolveUserIdentity(undefined, "xiaohongshu") ?? resolveUserIdentity(), [ownerUserId]);
  const activeUserAccount = useMemo(
    () =>
      externalPerspective
        ? resolvedPerspectiveCtx.activeAccount
        : getActiveXhsUserAccount(ownerUserId),
    [externalPerspective, resolvedPerspectiveCtx.activeAccount, ownerUserId, coreBucket, accountsBucket],
  );
  const userAccounts = useMemo(
    () =>
      externalPerspective
        ? resolvedPerspectiveCtx.actorAccounts
        : listXhsUserAccounts(ownerUserId),
    [externalPerspective, resolvedPerspectiveCtx.actorAccounts, ownerUserId, coreBucket, accountsBucket],
  );
  const viewingAccount = useMemo(
    () => (viewingAccountId ? accountsBucket.accounts[viewingAccountId] ?? null : null),
    [accountsBucket, viewingAccountId],
  );
  const activeLiveRoom = useMemo<XhsLiveRoomV2 | null>(
    () => (activeLiveRoomId ? liveBucket.rooms.find(r => r.id === activeLiveRoomId) ?? null : null),
    [activeLiveRoomId, liveBucket.rooms],
  );
  const userAvatar = resolveXhsAccountAvatar(activeUserAccount, characters, {
    imageMap,
    chatUserAvatarUrl: userIdentity?.avatarUrl,
    fallbackSeed: `user:${ownerUserId || state.profile.nickname}`,
  });
  const profileCoverImage = state.profile.coverImageAssetId ? imageMap[state.profile.coverImageAssetId] : "";
  const profileCoverStyle: CSSProperties | undefined = profileCoverImage
    ? { backgroundImage: `linear-gradient(180deg, rgba(0,0,0,0.34), rgba(0,0,0,0.54)), url(${profileCoverImage})` }
    : undefined;
  const profileStats = useMemo(() => ({
    followingCount: state.socialGraph.following.length,
    followerCount: state.socialGraph.followers.length,
    likedAndSavedCount: myNotes.reduce((total, note) => total + note.likeCount + note.saveCount, 0),
  }), [myNotes, state.socialGraph.followers.length, state.socialGraph.following.length]);
  const characterAvatarMap = useMemo(() => {
    const map = new Map<string, string>();
    characters.forEach((character) => {
      if (character.avatar) map.set(character.id, character.avatar);
    });
    return map;
  }, [characters]);
  const followedMentionCharacters = useMemo(() => {
    const characterById = new Map(characters.map(character => [character.id, character]));
    return state.socialGraph.following
      .filter(account => account.type === "character")
      .map(account => {
        const character = characterById.get(account.id);
        if (!character) return null;
        return {
          account,
          character,
          displayName: account.name || resolveCharacterXiaohongshuDisplayName(character),
          avatar: account.avatar || character.avatar || "",
        };
      })
      .filter((item): item is { account: XiaohongshuAccount; character: Character; displayName: string; avatar: string } => Boolean(item));
  }, [characters, state.socialGraph.following]);

  function findMentionCharacterInText(text: string): Character | undefined {
    return [...followedMentionCharacters]
      .sort((left, right) => right.displayName.length - left.displayName.length)
      .find(item => text.includes(`@${item.displayName}`))
      ?.character;
  }

  function clearErrorState() {
    setError("");
    setDebugErrorTitle("暂时无法完成小红书操作。");
    setDebugRawOutput("");
    setDebugParseError("");
  }

  function handleGenerationError(err: unknown, title = "暂时无法完成小红书操作。") {
    const message = err instanceof Error ? err.message : String(err);
    setDebugErrorTitle(title);
    setError(message);
    if (err instanceof XiaohongshuGenerationError) {
      setDebugRawOutput(err.rawOutput || "");
      setDebugParseError(err.parseError || "");
    } else {
      setDebugRawOutput("");
      setDebugParseError(message);
    }
    onNotice?.(message);
  }

  function resolveAuthorAvatar(source: XiaohongshuAuthorType, authorId: string, authorName: string, seed: string): string {
    if (source === "user") return userAvatar;
    return resolveXhsActorAvatar(
      { type: source, id: authorId || seed, name: authorName },
      accountsBucket,
      characters,
      { imageMap, chatUserAvatarUrl: userIdentity?.avatarUrl },
    );
  }

  function getNoteAvatar(note: XiaohongshuNote): string {
    const v2Note = note as XhsNoteV2;
    if (v2Note.authorAccountId && accountsBucket.accounts[v2Note.authorAccountId]) {
      const acc = accountsBucket.accounts[v2Note.authorAccountId];
      return resolveXhsAccountAvatar(acc, characters, {
        imageMap,
        chatUserAvatarUrl: isOwnXhsAccountForUser(acc, ownerUserId) ? userIdentity?.avatarUrl : undefined,
      });
    }
    if (note.source === "user" && isNoteAuthoredByCurrentOwner(note)) return userAvatar;
    return resolveAuthorAvatar(note.source, note.authorId, note.authorName, note.id);
  }

  function resolveNoteV2Account(note: XiaohongshuNote): XhsAccountProfile | null {
    const v2Note = note as XhsNoteV2;
    if (v2Note.authorAccountId && accountsBucket.accounts[v2Note.authorAccountId]) {
      return accountsBucket.accounts[v2Note.authorAccountId];
    }
    if (note.source === "character") {
      const charAccId = `char_${note.authorId}_main`;
      if (accountsBucket.accounts[charAccId]) return accountsBucket.accounts[charAccId];
    }
    return null;
  }

  function syncV2BucketsFromStorage(targetOwnerId?: string, explicitPerspective?: XhsActorPerspective) {
    const activePersp = explicitPerspective ?? (externalPerspective ?? undefined);
    const uid = activePersp
      ? (activePersp.kind === "user" ? activePersp.ownerUserId : activePersp.observerOwnerUserId)
      : (targetOwnerId || resolveCurrentXhsOwnerUserId());
    setOwnerUserId(uid);
    const nextCore = loadXhsCoreBucket(uid);
    const nextLive = loadXhsLiveBucket(uid);
    const nextEconomy = loadXhsEconomyBucket(uid);

    if (activePersp) {
      const snap = loadXhsPerspectiveSnapshot(activePersp);
      const baseState = loadXiaohongshuState(uid);
      const activeAcc = snap.context.activeAccount;
      const nextProfile = activeAcc
        ? {
            nickname: activeAcc.nickname,
            handle: activeAcc.xhsId,
            ipLocation: activeAcc.ipLocation,
            signature: activeAcc.bio,
            gender: activeAcc.gender || "♀",
            followingCount: snap.socialBucket.socialGraph.following.length,
            followerCount: snap.socialBucket.socialGraph.followers.length,
            likedAndSavedCount: snap.ownNotes.reduce((sum, n) => sum + n.likeCount + n.saveCount, 0),
            avatar: activeAcc.avatar,
            avatarAssetId: activeAcc.avatarAssetId,
            coverImageAssetId: activeAcc.coverImageAssetId,
          }
        : baseState.profile;
      const nextState: XiaohongshuState = {
        ...baseState,
        profile: nextProfile,
        notes: snap.contentBucket.notes,
        feedHiddenNoteIds: snap.contentBucket.feedHiddenNoteIds,
        notifications: snap.contentBucket.notifications,
        userInteractions: snap.contentBucket.userInteractions,
        socialGraph: snap.socialBucket.socialGraph,
        updatedAt: snap.contentBucket.updatedAt,
      };
      setCoreBucket(nextCore);
      setAccountsBucket(snap.accountsBucket);
      setContentBucket(snap.contentBucket);
      setSocialBucket(snap.socialBucket);
      setLiveBucket(nextLive);
      setEconomyBucket(nextEconomy);
      setWorldConfig(snap.worldConfig);
      setState(nextState);
      setProfileDraft(nextState.profile);
      setSettingsDraft(nextState.settings);
      return;
    }

    const nextAccounts = loadXhsAccountsBucket(uid);
    const nextContent = loadXhsContentBucket(uid);
    const nextSocial = loadXhsSocialBucket(uid);
    const nextWorldCfg = loadCurrentXhsWorldConfigForOwner(uid);
    const nextState = loadXiaohongshuState(uid);
    setCoreBucket(nextCore);
    setAccountsBucket(nextAccounts);
    setContentBucket(nextContent);
    setSocialBucket(nextSocial);
    setLiveBucket(nextLive);
    setEconomyBucket(nextEconomy);
    setWorldConfig(nextWorldCfg);
    setState(nextState);
    setProfileDraft(nextState.profile);
    setSettingsDraft(nextState.settings);
  }

  function refreshStickerUrlMap() {
    resolveAllXhsStickerUrlMap().then(setStickerUrlMap).catch(() => {});
  }

  useEffect(() => {
    refreshStickerUrlMap();
  }, []);

  function openSearchOverlay(options?: { query?: string; trend?: XhsHotTrend | null; topicTag?: string | null }) {
    setSearchInitialQuery(options?.query ?? "");
    setSearchInitialTrend(options?.trend ?? null);
    setSearchInitialTopicTag(options?.topicTag ?? null);
    setSearchPageOpen(true);
  }

  /** 任意站内角色/NPC 点击头像/昵称必达完整个人主页（命中真实角色优先走角色档案，绝不生成同名 NPC 克隆号；后台静默闭环且绝不抢焦点跳屏） */
  async function openAnyActorProfile(params: {
    accountId?: string;
    authorType?: "user" | "character" | "npc";
    authorId?: string;
    authorName: string;
    contextSnippet?: string;
  }) {
    // 1. 优先精确查找已有账号（支持跨 user 账号直达对方主页，同时保留未掉马隐藏马甲原样直达）
    if (params.accountId && accountsBucket.accounts[params.accountId]) {
      setViewingAccountId(params.accountId);
      return;
    }
    if (params.authorType === "user" && params.authorId && accountsBucket.accounts[params.authorId]) {
      setViewingAccountId(params.authorId);
      return;
    }
    if (params.authorType === "user" && activeUserAccount) {
      setViewingAccountId(activeUserAccount.id);
      return;
    }

    const existing = findXhsAccountForActor(ownerUserId, params, accountsBucket);
    if (existing && (existing.kind === "user_main" || existing.kind === "user_alt")) {
      setViewingAccountId(existing.id);
      return;
    }
    if (existing && existing.generationState === "generated") {
      setViewingAccountId(existing.id);
      return;
    }

    const reqOwner = ownerUserId;
    const reqEpoch = navEpochRef.current;

    // 2. 防复发拦截：检索是否命中现有角色真名或已公开角色账号（无论入口是否误标为 npc）
    const matchedChar = findMatchingCharacterForXhsActor(
      reqOwner,
      params,
      accountsBucket,
      characters,
    );
    if (matchedChar) {
      const roster = getCharacterXhsRosterEntry(reqOwner, matchedChar.character.id, accountsBucket);
      if (roster.publicAccount) {
        setViewingAccountId(roster.publicAccount.id);
        return;
      }
      if (roster.generated) {
        onNotice?.(`${matchedChar.character.name}暂未公开小红书大号，也许正以其他身份冲浪`);
        return;
      }
      try {
        const result = await startXhsCharProfileTask({
          characterId: matchedChar.character.id,
          characterName: matchedChar.character.name,
          ownerUserId: reqOwner,
          activeUserAccountId: coreBucket.activeUserAccountId,
        });
        if (!mountedRef.current || ownerUserIdRef.current !== reqOwner) return;
        syncV2BucketsFromStorage(reqOwner);
        // 仅当用户仍停留在触发页且处于前台时自然打开主页，严禁跨页或切出聊天时抢焦点跳屏
        if (visibleRef.current && navEpochRef.current === reqEpoch) {
          if (result.publicAccount) setViewingAccountId(result.publicAccount.id);
          else onNotice?.(`${matchedChar.character.name}暂未公开小红书大号`);
        }
      } catch (err) {
        if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
        handleGenerationError(err, "加载角色主页失败");
      }
      return;
    }

    // 3. 普通路人 NPC 懒加载主页（按 taskKey 去重，后台静默落盘）
    try {
      const generated = await startXhsNpcProfileTask({
        ownerUserId: reqOwner,
        activeUserAccountId: coreBucket.activeUserAccountId,
        nickname: params.authorName,
        hintAccountId: params.accountId || (params.authorType === "npc" ? params.authorId : undefined),
        contextSnippet: params.contextSnippet,
      });
      if (!mountedRef.current || ownerUserIdRef.current !== reqOwner) return;
      syncV2BucketsFromStorage(reqOwner);
      if (visibleRef.current && navEpochRef.current === reqEpoch) {
        setViewingAccountId(generated.id);
      }
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
      handleGenerationError(err, `暂时无法加载「${params.authorName}」的小红书主页`);
    }
  }

  function handleOpenCommentAuthor(comment: XiaohongshuComment) {
    void openAnyActorProfile({
      accountId: comment.authorAccountId,
      authorType: comment.authorType,
      authorId: comment.authorId,
      authorName: comment.authorName,
      contextSnippet: comment.text,
    });
  }

  function handleStartDmWithAccount(account: XhsAccountProfile) {
    if (externalPerspective) {
      const res = getOrCreateDmThreadForPerspective(effectivePerspective, account.id);
      if (!res.ok || !res.thread) {
        onNotice?.(res.error || "无法发起私信");
        return;
      }
      syncV2BucketsFromStorage(ownerUserId);
      setSelectedNoteId(null);
      setViewingAccountId(null);
      setSearchPageOpen(false);
      setActiveLiveRoomId(null);
      setMessagePanel(null);
      setSelectedDmThreadId(null);
      setSelectedTab("messages");
      setActiveDmThreadV2Id(res.thread.id);
      return;
    }
    const thread = getOrCreateDmThreadV2(ownerUserId, account.id, activeUserAccount?.id);
    syncV2BucketsFromStorage(ownerUserId);
    setSelectedNoteId(null);
    setViewingAccountId(null);
    setSearchPageOpen(false);
    setActiveLiveRoomId(null);
    setMessagePanel(null);
    setSelectedDmThreadId(null);
    setSelectedTab("messages");
    setActiveDmThreadV2Id(thread.id);
  }

  function isFollowingXhsAccountProfile(account: XhsAccountProfile): boolean {
    const targetType: XiaohongshuAuthorType =
      account.kind === "character_main"
        ? "character"
        : account.kind === "user_main" || account.kind === "user_alt"
          ? "user"
          : "npc";
    const targetId =
      account.kind === "character_main" && account.linkedCharacterId
        ? account.linkedCharacterId
        : account.id;
    return state.socialGraph.following.some(
      item =>
        (item.type === targetType && item.id === targetId)
        || item.id === account.id,
    );
  }

  function handleToggleFollowXhsAccount(account: XhsAccountProfile) {
    if (externalPerspective) {
      const res = toggleFollowAccountForPerspective(effectivePerspective, account);
      if (!res.ok) {
        onNotice?.(res.error || "无法关注该账号");
        return;
      }
      onProxyAction?.({
        kind: "toggle_follow",
        targetAccountId: account.id,
        targetName: account.nickname,
        following: res.following,
      });
      syncV2BucketsFromStorage(ownerUserId);
      onNotice?.(res.following ? `已关注 ${account.nickname}` : `已取消关注 ${account.nickname}`);
      return;
    }
    if (isOwnXhsAccountForUser(account, ownerUserId)) {
      onNotice?.("不能关注自己的账号");
      return;
    }
    const res = toggleFollowXhsAccountV2(ownerUserId, account);
    syncV2BucketsFromStorage(ownerUserId);
    onNotice?.(res.following ? `已关注 ${account.nickname}` : `已取消关注 ${account.nickname}`);
  }

  async function handleRegenerateCharacterAccount(characterId: string) {
    const reqOwner = ownerUserId;
    const reqEpoch = navEpochRef.current;
    const charName = characters.find(c => c.id === characterId)?.name;
    try {
      const result = await startXhsCharProfileTask({
        characterId,
        characterName: charName,
        ownerUserId: reqOwner,
        activeUserAccountId: coreBucket.activeUserAccountId,
        forceRegenerate: true,
      });
      if (!mountedRef.current || ownerUserIdRef.current !== reqOwner) return;
      syncV2BucketsFromStorage(reqOwner);
      if (visibleRef.current && navEpochRef.current === reqEpoch) {
        if (result.publicAccount) {
          setViewingAccountId(result.publicAccount.id);
          onNotice?.("已按当前世界观与预设重新生成角色主页");
        } else {
          setViewingAccountId(null);
          onNotice?.("TA 这次选择了不公开小红书大号，也许正披着马甲在信息流里冲浪");
        }
      }
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
      handleGenerationError(err, "重新生成角色小红书档案失败");
    }
  }

  function getCommentAvatar(comment: XiaohongshuComment): string {
    if (comment.authorAccountId && accountsBucket.accounts[comment.authorAccountId]) {
      const acc = accountsBucket.accounts[comment.authorAccountId];
      return resolveXhsAccountAvatar(acc, characters, {
        imageMap,
        chatUserAvatarUrl: isOwnXhsAccountForUser(acc, ownerUserId) ? userIdentity?.avatarUrl : undefined,
      });
    }
    if (comment.authorType === "user" && (!comment.authorAccountId || ownAccountIdSet.has(comment.authorAccountId))) {
      return userAvatar;
    }
    return resolveAuthorAvatar(comment.authorType, comment.authorId, comment.authorName, comment.id);
  }

  function getNotificationAvatar(actorName: string, seed: string): string {
    const character = characters.find(item =>
      item.name === actorName || resolveCharacterXiaohongshuDisplayName(item) === actorName
    );
    if (character?.avatar) return character.avatar;
    if (actorName === state.profile.nickname || actorName === userIdentity?.name) return userAvatar;
    return pickDefaultAvatar(`notice:${actorName || seed}`);
  }

  function getNotificationNote(notice: XiaohongshuNotification): XiaohongshuNote | null {
    if (!notice.noteId) return null;
    return state.notes.find(note => note.id === notice.noteId) ?? null;
  }

  function renderNotificationThumbnail(notice: XiaohongshuNotification) {
    const note = getNotificationNote(notice);
    if (note?.imageAssetId && imageMap[note.imageAssetId]) {
      return <img src={imageMap[note.imageAssetId]} alt="" />;
    }
    return <span>{getXhsPlainText(notice.thumbnailText || note?.title || "笔记")}</span>;
  }

  function notificationEngagementCount(notice: XiaohongshuNotification): number {
    if (notice.type !== "like" && notice.type !== "save") return 1;
    return Math.max(1, Math.round(notice.count ?? parseNotificationCountFromText(notice.text)));
  }

  function notificationUnreadWeight(notice: XiaohongshuNotification): number {
    if (!notice.unread) return 0;
    return notificationEngagementCount(notice);
  }

  function notificationActorLabel(notice: XiaohongshuNotification) {
    if (notice.type === "like" || notice.type === "save") {
      const match = notice.text.match(/^(.+?)等\s*[0-9][\d.,，]*(?:\.\d+)?\s*(?:[kKwW万千])?\s*人/);
      return match?.[1]?.trim() || notice.actorName;
    }
    return notice.actorName;
  }

  function formatNotificationAction(notice: XiaohongshuNotification) {
    if (notice.type === "like") {
      const count = notificationEngagementCount(notice);
      return count > 1 ? `等${formatCount(count)}人赞了你的笔记` : "赞了你的笔记";
    }
    if (notice.type === "save") {
      const count = notificationEngagementCount(notice);
      return count > 1 ? `等${formatCount(count)}人收藏了你的笔记` : "收藏了你的笔记";
    }
    if (notice.type === "follow") return "关注了你";
    if (notice.type === "comment") return "评论了你的笔记";
    return notice.text;
  }

  function formatNotificationPreview(notice: XiaohongshuNotification) {
    if (notice.type !== "comment") return "";
    return notice.text
      .replace(new RegExp(`^${notice.actorName}\\s*(评论了你的笔记|回复了你)[:：]?\\s*`), "")
      .trim();
  }

  function notificationMatchesMessagePanel(notice: XiaohongshuNotification, panel: XiaohongshuMessagePanel): boolean {
    if (panel === "engagement") return notice.type === "like" || notice.type === "save";
    return notice.type === panel;
  }

  function handleDismissLiveStartNotice(noticeId: string) {
    setState((current) => {
      const nextNotifs = current.notifications.map(n => (n.id === noticeId ? { ...n, unread: false } : n));
      return saveXiaohongshuState({ ...current, notifications: nextNotifs }, ownerUserId);
    });
  }

  function handleWatchLiveFromNotice(notice: XiaohongshuNotification) {
    handleDismissLiveStartNotice(notice.id);
    if (!notice.roomId) return;
    const room = liveBucket.rooms.find(r => r.id === notice.roomId);
    if (!room || room.status !== "live") {
      onNotice?.("这场直播已经结束了");
      return;
    }
    setActiveLiveRoomId(room.id);
  }

  function handleOpenMessagePanel(panel: XiaohongshuMessagePanel) {
    setSelectedDmThreadId(null);
    setMessagePanel(panel);
    if (externalPerspective) {
      const types: XiaohongshuNotification["type"][] =
        panel === "engagement" ? ["like", "save"] : [panel];
      markNotificationsReadForPerspective(effectivePerspective, types);
      syncV2BucketsFromStorage(ownerUserId);
      return;
    }
    setState((current) => {
      let hasUnread = false;
      const notifications = current.notifications.map((notice) => {
        if (!notice.unread || !notificationMatchesMessagePanel(notice, panel)) return notice;
        hasUnread = true;
        return { ...notice, unread: false };
      });
      if (!hasUnread) return current;
      return saveXiaohongshuState({
        ...current,
        notifications,
      });
    });
  }

  function handleOpenDmThread(thread: XiaohongshuDmThread) {
    setMessagePanel(null);
    setSelectedDmThreadId(thread.id);
    const noticeIds = new Set(thread.notifications.map(notice => notice.id));
    setState((current) => {
      let hasUnread = false;
      const notifications = current.notifications.map((notice) => {
        if (!notice.unread || !noticeIds.has(notice.id)) return notice;
        hasUnread = true;
        return { ...notice, unread: false };
      });
      if (!hasUnread) return current;
      return saveXiaohongshuState({
        ...current,
        notifications,
      });
    });
  }

  function createOutgoingDmMessage(thread: XiaohongshuDmThread, text: string, createdAt = new Date().toISOString()): XiaohongshuNotification {
    const userName = state.profile.nickname || userIdentity?.name || "我";
    return {
      ...makeXiaohongshuNotification({
        type: "dm",
        actorName: userName,
        text,
        thumbnailText: "私信",
        direction: "outgoing",
        threadId: thread.id,
        threadName: thread.actorName,
        unread: false,
      }),
      createdAt,
    };
  }

  function handleSendDmMessage(thread: XiaohongshuDmThread) {
    const text = dmDraft.trim();
    if (!text) return;
    setDmDraft("");
    setDmEmojiOpen(false);
    clearErrorState();
    const userMessage = createOutgoingDmMessage(thread, text);
    const current = saveXiaohongshuState(
      {
        ...state,
        notifications: [userMessage, ...state.notifications],
      },
      ownerUserId,
    );
    setState(current);
  }

  async function handleGenerateDmReply(thread: XiaohongshuDmThread) {
    const reqOwner = ownerUserId;
    clearErrorState();
    setDmEmojiOpen(false);
    const pendingText = dmDraft.trim();
    const pendingMessage = pendingText ? createOutgoingDmMessage(thread, pendingText, new Date().toISOString()) : null;
    if (pendingMessage) setDmDraft("");
    const current = pendingMessage
      ? saveXiaohongshuState(
          {
            ...state,
            notifications: [pendingMessage, ...state.notifications],
          },
          reqOwner,
        )
      : state;
    if (pendingMessage) setState(current);
    const threadId = thread.id;
    const threadName = thread.actorName;
    const userName = state.profile.nickname || userIdentity?.name || "我";
    const baseMessages = pendingMessage ? [...thread.notifications, pendingMessage] : thread.notifications;
    const latestUserText = pendingMessage?.text ?? [...baseMessages].reverse().find(message => message.direction === "outgoing")?.text ?? "";
    if (!latestUserText) {
      onNotice?.("请先发送一条私信");
      return;
    }
    try {
      await startXhsLegacyDmReplyTask({
        ownerUserId: reqOwner,
        activeUserAccountId: coreBucket.activeUserAccountId,
        threadId,
        threadName,
        userName,
        messages: baseMessages,
        latestUserText,
        settings: current.settings,
        isThreadCurrentlyOpen: () =>
          mountedRef.current && visibleRef.current && ownerUserIdRef.current === reqOwner && selectedDmThreadIdRef.current === threadId,
      });
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
      handleGenerationError(err, "暂时无法生成私信回复。");
    }
  }

  function makeAccountFromNote(note: XiaohongshuNote): XiaohongshuAccount | null {
    if (note.source === "user") {
      if (isNoteAuthoredByCurrentOwner(note)) return null;
      const v2 = note as XhsNoteV2;
      if (!v2.authorAccountId) return null;
      return {
        type: "user",
        id: v2.authorAccountId,
        name: note.authorName,
        followedAt: new Date().toISOString(),
      };
    }
    return {
      type: note.source,
      id: note.authorId || (note.source === "npc" ? makeXiaohongshuNpcId(note.authorName) : note.source),
      name: note.authorName,
      followedAt: new Date().toISOString(),
    };
  }

  function isFollowingAccount(account: Pick<XiaohongshuAccount, "type" | "id"> | null): boolean {
    if (!account) return false;
    const key = accountKey(account);
    return state.socialGraph.following.some(item => accountKey(item) === key);
  }



  useEffect(() => {
    setCharacters(loadCharacters());
  }, []);

  // 外部 perspective 变化时同步重拉该视角的全部数据（严格隔离不串号）
  useEffect(() => {
    if (!externalPerspective) return;
    syncV2BucketsFromStorage(undefined, externalPerspective);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    externalPerspective?.kind,
    externalPerspective?.kind === "user" ? externalPerspective.ownerUserId : externalPerspective?.characterId,
    externalPerspective?.kind === "character" ? externalPerspective.observerOwnerUserId : "",
    externalPerspective?.worldviewId,
    externalPerspective?.accountId,
  ]);

  // 反查手机受控导航回显：外层 AI 执行动作时同步切换对应 Tab / 详情 / 私信 / 粉丝群 / 主页 / 小号
  useEffect(() => {
    if (!controlledView) return;
    if (controlledView.tab) setSelectedTab(controlledView.tab);
    if (controlledView.homeFeedTab) setHomeFeedTab(controlledView.homeFeedTab);
    if (controlledView.profileTab) setProfileTab(controlledView.profileTab);
    if (controlledView.noteId !== undefined) setSelectedNoteId(controlledView.noteId);
    if (controlledView.dmThreadId !== undefined) setActiveDmThreadV2Id(controlledView.dmThreadId);
    if (controlledView.fanGroupId !== undefined) {
      if (controlledView.fanGroupId) {
        setFanGroupInitialId(controlledView.fanGroupId);
        setFanGroupsOpen(true);
      } else {
        setFanGroupsOpen(false);
      }
    }
    if (controlledView.viewingAccountId !== undefined) setViewingAccountId(controlledView.viewingAccountId);
    if (controlledView.socialGraphTab !== undefined) setSocialGraphTab(controlledView.socialGraphTab);
    if (controlledView.searchQuery !== undefined) {
      if (controlledView.searchQuery) {
        setSearchInitialQuery(controlledView.searchQuery);
        setSearchPageOpen(true);
      } else {
        setSearchPageOpen(false);
      }
    }
    const nextPerspective =
      externalPerspective && controlledView.activeAccountId
        ? { ...externalPerspective, accountId: controlledView.activeAccountId }
        : externalPerspective;
    syncV2BucketsFromStorage(ownerUserIdRef.current, nextPerspective);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    controlledView?.seq,
    controlledView?.tab,
    controlledView?.homeFeedTab,
    controlledView?.profileTab,
    controlledView?.noteId,
    controlledView?.dmThreadId,
    controlledView?.fanGroupId,
    controlledView?.viewingAccountId,
    controlledView?.socialGraphTab,
    controlledView?.searchQuery,
    controlledView?.activeAccountId,
  ]);

  useEffect(() => {
    const handleExternalUpdate = (event?: Event) => {
      const detail = (event as CustomEvent<{
        scope?: "world" | "user" | "character";
        ownerUserId?: string;
        characterId?: string;
        worldviewId?: string;
      }> | undefined)?.detail;
      const activePersp = perspectiveRef.current;
      const currentUid = ownerUserIdRef.current;
      const currentWorldId = activePersp.worldviewId || resolveXhsWorldviewIdForOwner(currentUid);
      if (detail?.scope === "world") {
        // 同服世界变更：只要命中当前 worldviewId 就实时同步
        if (detail.worldviewId && detail.worldviewId !== currentWorldId) return;
      } else if (detail?.scope === "character") {
        if (activePersp.kind !== "character" || (detail.characterId && detail.characterId !== activePersp.characterId)) {
          return;
        }
      } else if (detail?.ownerUserId && detail.ownerUserId !== currentUid) {
        // 另一主用户的私有桶变更不干扰当前活跃视角
        return;
      }
      syncV2BucketsFromStorage(currentUid, externalPerspective);
    };
    const handleActiveUserChange = () => {
      // 外部显式锁定视角（如查角色手机 / 反查绑定用户手机）严禁被全局切号劫持
      if (externalPerspective) return;
      const nextUid = resolveCurrentXhsOwnerUserId();
      syncV2BucketsFromStorage(nextUid);
      setSelectedNoteId(null);
      setViewingAccountId(null);
      setCharacterCircleOpen(false);
      setAccountSwitcherOpen(false);
      setWorldviewOpen(false);
      setSearchPageOpen(false);
      setActiveLiveRoomId(null);
      setWalletModalTab(null);
      setActiveDmThreadV2Id(null);
      setFanGroupsOpen(false);
      setSocialGraphTab(null);
      setPendingCommentSticker(null);
      setImageMap({});
    };
    window.addEventListener("xiaohongshu-updated", handleExternalUpdate);
    window.addEventListener(XHS_V2_UPDATED_EVENT, handleExternalUpdate);
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, handleActiveUserChange);
    return () => {
      window.removeEventListener("xiaohongshu-updated", handleExternalUpdate);
      window.removeEventListener(XHS_V2_UPDATED_EVENT, handleExternalUpdate);
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, handleActiveUserChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalPerspective]);

  useEffect(() => {
    setProfileTopbarVisible(false);
    setHeaderMoreOpen(false);
    if (selectedTab !== "messages") {
      setMessagePanel(null);
      setSelectedDmThreadId(null);
      setDmEmojiOpen(false);
    }
  }, [selectedTab]);

  useEffect(() => {
    setDmDraft("");
    setDmEmojiOpen(false);
  }, [selectedDmThreadId]);

  useEffect(() => {
    setCommentDraft("");
    setReplyTarget(null);
    setCommentComposerFocused(false);
    setVideoCommentsOpen(false);
    setVideoDragOffset(0);
    setVideoDragSettling(false);
    setVideoDragDirection(null);
    setVideoCaptionExpanded(false);
    setVideoCaptionCanExpand(false);
    setCollapsedVideoCaption("");
  }, [selectedNoteId]);

  useLayoutEffect(() => {
    if (selectedNoteId) {
      detailScrollRef.current?.scrollTo({ top: 0, left: 0, behavior: "auto" });
      return;
    }
    mainScrollRef.current?.scrollTo({ top: mainScrollTopRef.current, left: 0, behavior: "auto" });
  }, [selectedNoteId]);

  useEffect(() => {
    return () => {
      if (videoSettleTimerRef.current !== null) {
        window.clearTimeout(videoSettleTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!activeVideoCaption) {
      setVideoCaptionCanExpand(false);
      setCollapsedVideoCaption("");
      return;
    }
    if (videoCaptionExpanded) return;

    const frame = window.requestAnimationFrame(() => {
      const measureNode = videoCaptionMeasureRef.current;
      if (!measureNode) return;

      const computedStyle = window.getComputedStyle(measureNode);
      const lineHeight = Number.parseFloat(computedStyle.lineHeight) || 19.6;
      const maxHeight = lineHeight * 3 + 1;

      measureNode.textContent = activeVideoCaption;
      if (measureNode.scrollHeight <= maxHeight) {
        setVideoCaptionCanExpand(false);
        setCollapsedVideoCaption(activeVideoCaption);
        return;
      }

      let left = 0;
      let right = activeVideoCaption.length;
      let best = "";
      while (left <= right) {
        const middle = Math.floor((left + right) / 2);
        const candidate = activeVideoCaption.slice(0, middle).trimEnd();
        measureNode.textContent = `${candidate}...  展开`;
        if (measureNode.scrollHeight <= maxHeight) {
          best = candidate;
          left = middle + 1;
        } else {
          right = middle - 1;
        }
      }

      setVideoCaptionCanExpand(true);
      setCollapsedVideoCaption(best.slice(0, Math.max(0, best.length - 1)).trimEnd());
    });

    return () => window.cancelAnimationFrame(frame);
  }, [selectedNote?.id, activeVideoCaption, videoCaptionExpanded]);

  useEffect(() => {
    const accountAssetIds = Object.values(accountsBucket.accounts).flatMap(acc => [
      acc.avatarAssetId,
      acc.coverImageAssetId,
    ]);
    const assetIds = Array.from(new Set([
      ...state.notes.flatMap(note => (note.imageAssetIds && note.imageAssetIds.length > 0 ? note.imageAssetIds : [note.imageAssetId])),
      state.profile.coverImageAssetId,
      state.profile.avatarAssetId,
      ...accountAssetIds,
    ].filter(Boolean))) as string[];
    assetIds.forEach((assetId) => {
      if (imageMap[assetId]) return;
      getChatImageFromIndexedDB(assetId)
        .then((dataUrl) => {
          if (dataUrl) setImageMap(prev => ({ ...prev, [assetId]: dataUrl }));
        })
        .catch(() => undefined);
    });
  }, [state.notes, state.profile.coverImageAssetId, state.profile.avatarAssetId, accountsBucket.updatedAt, imageMap]);

  function persist(next: XiaohongshuState) {
    const saved = saveXiaohongshuState(next);
    setState(saved);
    return saved;
  }

  async function handleGenerateHomeContent() {
    if (feedRefreshing) return;
    const reqOwner = ownerUserId;
    clearErrorState();
    try {
      await startXhsFeedRefreshTask({
        ownerUserId: reqOwner,
        activeUserAccountId: coreBucket.activeUserAccountId,
        settings: state.settings,
      });
      if (mountedRef.current && visibleRef.current && ownerUserIdRef.current === reqOwner) {
        syncV2BucketsFromStorage(reqOwner);
      }
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
      handleGenerationError(err, "暂时无法刷新小红书内容。");
    }
  }

  async function handleProfileAvatarUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const saved = await compressAndSaveXhsImage(file, { maxWidth: 400, maxHeight: 400, quality: 0.85 });
      setImageMap(prev => ({ ...prev, [saved.assetId]: saved.previewUrl }));
      setProfileDraft(prev => ({ ...prev, avatarAssetId: saved.assetId, avatar: saved.previewUrl }));
      if (externalPerspective) {
        const res = updateActorAccountProfileForPerspective(effectivePerspective, {
          avatarAssetId: saved.assetId,
        });
        if (res.ok && res.account) {
          onProxyAction?.({
            kind: "edit_profile",
            accountId: res.account.id,
            accountNickname: res.account.nickname,
            summary: "更换了头像",
          });
          syncV2BucketsFromStorage(ownerUserId);
        }
      } else if (coreBucket.activeUserAccountId) {
        updateXhsUserAccountProfile(ownerUserId, coreBucket.activeUserAccountId, {
          avatarAssetId: saved.assetId,
        });
        syncV2BucketsFromStorage(ownerUserId);
      }
      onNotice?.("头像已更新");
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "上传头像失败");
    }
  }

  function handleSaveProfile() {
    if (externalPerspective) {
      const res = updateActorAccountProfileForPerspective(effectivePerspective, {
        nickname: profileDraft.nickname,
        xhsId: profileDraft.handle,
        ipLocation: profileDraft.ipLocation,
        bio: profileDraft.signature,
        gender: profileDraft.gender,
        avatarAssetId: profileDraft.avatarAssetId,
        coverImageAssetId: profileDraft.coverImageAssetId,
      });
      if (!res.ok || !res.account) {
        onNotice?.(res.error || "保存资料失败");
        return;
      }
      onProxyAction?.({
        kind: "edit_profile",
        accountId: res.account.id,
        accountNickname: res.account.nickname,
        summary: `修改了资料（昵称：${res.account.nickname}，IP：${res.account.ipLocation}，签名：${res.account.bio.slice(0, 40)}）`,
      });
      syncV2BucketsFromStorage(ownerUserId);
      setProfileOpen(false);
      onNotice?.("资料已保存");
      return;
    }
    if (coreBucket.activeUserAccountId) {
      const res = updateXhsUserAccountProfile(ownerUserId, coreBucket.activeUserAccountId, {
        nickname: profileDraft.nickname,
        xhsId: profileDraft.handle,
        ipLocation: profileDraft.ipLocation,
        bio: profileDraft.signature,
        gender: profileDraft.gender,
        avatarAssetId: profileDraft.avatarAssetId,
        coverImageAssetId: profileDraft.coverImageAssetId,
      });
      if (!res.ok) {
        onNotice?.(res.error || "保存资料失败");
        return;
      }
      syncV2BucketsFromStorage(ownerUserId);
      setProfileOpen(false);
      return;
    }
    persist({
      ...state,
      profile: {
        ...profileDraft,
        followingCount: profileStats.followingCount,
        followerCount: profileStats.followerCount,
        likedAndSavedCount: profileStats.likedAndSavedCount,
      },
    });
    setProfileOpen(false);
  }

  function handleSaveSettings() {
    persist({
      ...state,
      settings: {
        ...settingsDraft,
        bilingualTranslationPrompt: settingsDraft.bilingualTranslationPrompt.trim() || DEFAULT_XIAOHONGSHU_BILINGUAL_PROMPT,
        sendToCharacterProbability: Math.max(0, Math.min(100, Number(settingsDraft.sendToCharacterProbability) || 0)),
      },
    });
    setSettingsOpen(false);
  }

  function handleResetSettingsDraft() {
    setSettingsDraft(DEFAULT_XIAOHONGSHU_SETTINGS);
  }

  async function processImageFile(file: File): Promise<XiaohongshuDraftImage | null> {
    return new Promise((resolve) => {
      const image = new Image();
      const objectUrl = URL.createObjectURL(file);
      image.onload = () => {
        const canvas = document.createElement("canvas");
        const maxSize = 960;
        const sourceWidth = image.width;
        let sourceHeight = image.height;
        const sourceX = 0;
        let sourceY = 0;
        if (sourceHeight / sourceWidth > XHS_MAX_IMAGE_HEIGHT_RATIO) {
          sourceHeight = Math.round(sourceWidth * XHS_MAX_IMAGE_HEIGHT_RATIO);
          sourceY = Math.round((image.height - sourceHeight) / 2);
        }
        let width = sourceWidth;
        let height = sourceHeight;
        if (width > maxSize || height > maxSize) {
          if (width > height) {
            height = Math.round(height / width * maxSize);
            width = maxSize;
          } else {
            width = Math.round(width / height * maxSize);
            height = maxSize;
          }
        }
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) {
          URL.revokeObjectURL(objectUrl);
          resolve(null);
          return;
        }
        context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, width, height);
        canvas.toBlob((blob) => {
          URL.revokeObjectURL(objectUrl);
          if (!blob) {
            resolve(null);
            return;
          }
          saveChatImageToIndexedDB(blob).then((assetId) => {
            const preview = URL.createObjectURL(blob);
            setImageMap(prev => ({ ...prev, [assetId]: preview }));
            resolve({ assetId, dataUrl: preview, width: canvas.width, height: canvas.height });
          }).catch(() => resolve(null));
        }, "image/jpeg", 0.82);
      };
      image.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        resolve(null);
      };
      image.src = objectUrl;
    });
  }

  async function handleImageChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (files.length === 0) return;
    const results = (await Promise.all(files.map(processImageFile))).filter((img): img is XiaohongshuDraftImage => Boolean(img));
    if (results.length === 0) return;
    setDraft((prev) => {
      const existing = prev.images || (prev.image?.dataUrl ? [prev.image] : []);
      const nextImages = [...existing, ...results];
      return {
        ...prev,
        image: nextImages[0] || {},
        images: nextImages,
      };
    });
  }

  async function handleProfileCoverChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const image = new Image();
    const objectUrl = URL.createObjectURL(file);
    image.onload = () => {
      const canvas = document.createElement("canvas");
      const maxWidth = 1440;
      let width = image.width;
      let height = image.height;
      if (width > maxWidth) {
        height = Math.round(height / width * maxWidth);
        width = maxWidth;
      }
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) {
        URL.revokeObjectURL(objectUrl);
        return;
      }
      context.drawImage(image, 0, 0, width, height);
      canvas.toBlob((blob) => {
        URL.revokeObjectURL(objectUrl);
        if (!blob) return;
        saveChatImageToIndexedDB(blob).then((assetId) => {
          const preview = URL.createObjectURL(blob);
          setImageMap(prev => ({ ...prev, [assetId]: preview }));
          setProfileDraft(prev => ({ ...prev, coverImageAssetId: assetId }));
          if (externalPerspective) {
            const res = updateActorAccountProfileForPerspective(effectivePerspective, {
              coverImageAssetId: assetId,
            });
            if (res.ok && res.account) {
              onProxyAction?.({
                kind: "edit_profile",
                accountId: res.account.id,
                accountNickname: res.account.nickname,
                summary: "更换了主页封面图",
              });
              syncV2BucketsFromStorage(ownerUserId);
            }
          } else if (coreBucket.activeUserAccountId) {
            updateXhsUserAccountProfile(ownerUserId, coreBucket.activeUserAccountId, {
              coverImageAssetId: assetId,
            });
            syncV2BucketsFromStorage(ownerUserId);
          } else {
            setState((current) => saveXiaohongshuState({
              ...current,
              profile: {
                ...current.profile,
                coverImageAssetId: assetId,
              },
            }));
          }
          onNotice?.("主页背景图已更新");
        });
      }, "image/jpeg", 0.84);
    };
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl);
    };
    image.src = objectUrl;
  }

  async function handlePublish() {
    const isVideo = composeMode === "video";
    const hasVideoContent =
      videoDraft.scenes.some(s => s.visualDesc.trim() || s.subtitle.trim())
      || Boolean(draft.title.trim() || draft.body.trim());
    if (!isVideo && !draft.title.trim() && !draft.body.trim()) return;
    if (isVideo && !hasVideoContent) return;

    const reqOwner = ownerUserId;
    clearErrorState();
    const parsedTags = tagInput.split(/[,，、#\s]+/).filter(Boolean);
    const finalizedScript = isVideo
      ? buildFinalizedVideoScript(videoDraft, state.profile.nickname || "我")
      : undefined;
    const postInput: XiaohongshuUserPostInput = isVideo
      ? {
          title: draft.title.trim() || finalizedScript?.scenes[0]?.subtitle.slice(0, 24) || "我的视频笔记",
          body: draft.body.trim() || videoDraft.videoDescription.trim() || finalizedScript?.scenes.map(s => s.subtitle).filter(Boolean).join(" ") || "",
          tags: parsedTags,
          image: videoDraft.coverAssetId ? { assetId: videoDraft.coverAssetId, dataUrl: videoDraft.coverPreviewUrl } : {},
        }
      : { ...draft, tags: parsedTags };

    let publishedNote: XhsNoteV2;
    let settingsForReaction = state.settings;
    if (externalPerspective) {
      const pubRes = publishNoteForPerspective(effectivePerspective, {
        type: isVideo ? "video" : "post",
        title: postInput.title,
        body: postInput.body,
        tags: parsedTags,
        postInput,
        ...(isVideo
          ? {
              videoDescription: videoDraft.videoDescription.trim() || finalizedScript?.scenes[0]?.visualDesc,
              videoScript: finalizedScript,
              coverImageAssetId: videoDraft.coverAssetId,
            }
          : {}),
        visibility: draftVisibility,
        commentPermission: draftCommentPermission,
      });
      if (!pubRes.ok || !pubRes.note) {
        onNotice?.(pubRes.error || "发布失败");
        return;
      }
      publishedNote = pubRes.note;
      onProxyAction?.({
        kind: "publish_note",
        noteId: publishedNote.id,
        noteType: isVideo ? "video" : "post",
        title: publishedNote.title,
        accountNickname: publishedNote.authorName,
      });
      syncV2BucketsFromStorage(reqOwner);
    } else {
      const userNote = createUserXiaohongshuNote(
        postInput,
        state.profile,
        {
          type: isVideo ? "video" : "post",
          ...(isVideo
            ? {
                videoDescription: videoDraft.videoDescription.trim() || finalizedScript?.scenes[0]?.visualDesc,
                videoScript: finalizedScript,
              }
            : {}),
          visibility: draftVisibility,
          commentPermission: draftCommentPermission,
        },
      );
      const saved = saveXiaohongshuState(
        {
          ...state,
          notes: [userNote, ...state.notes],
        },
        reqOwner,
      );
      setState(saved);
      publishedNote = userNote;
      settingsForReaction = saved.settings;
    }
    setComposeOpen(false);
    setComposePermSheetOpen(false);
    setComposeMode("post");
    setDraft({ title: "", body: "", tags: [], image: {} });
    setVideoDraft(createInitialVideoComposeDraft());
    setDraftVisibility({ mode: "public" });
    setDraftCommentPermission("everyone");
    setTagInput("");
    const isPrivateOrClosed = draftVisibility.mode === "private" || draftCommentPermission === "closed";
    onNotice?.(
      isPrivateOrClosed
        ? (isVideo ? "视频笔记已按权限发布" : "笔记已按权限发布")
        : (isVideo ? "视频笔记已发布，可见范围内的网友和角色正在后台赶来互动" : "笔记已发布，可见范围内的网友和角色正在后台赶来互动"),
    );

    if (!isCharacterPerspective) {
      try {
        await startXhsPostReactionTask({
          ownerUserId: reqOwner,
          activeUserAccountId: currentViewerAccountId,
          note: publishedNote,
          settings: settingsForReaction,
        });
      } catch (err) {
        if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
        handleGenerationError(err, "笔记已发布，但生成评论互动失败。");
      }
    }
  }

  function handleToggleLike(note: XiaohongshuNote) {
    if (externalPerspective) {
      const res = toggleNoteLikeForPerspective(effectivePerspective, note.id);
      if (!res.ok) {
        onNotice?.(res.error || "点赞失败");
        return;
      }
      onProxyAction?.({
        kind: "toggle_like",
        noteId: note.id,
        title: note.title || note.body.slice(0, 24) || "笔记",
        liked: res.liked,
      });
      syncV2BucketsFromStorage(ownerUserId);
      return;
    }
    setState((current) => {
      let nextLiked = false;
      const notes = current.notes.map((item) => {
        if (item.id !== note.id) return item;
        nextLiked = !item.liked;
        return {
          ...item,
          liked: nextLiked,
          likeCount: Math.max(0, item.likeCount + (item.liked ? -1 : 1)),
          updatedAt: new Date().toISOString(),
        };
      });
      if (nextLiked) {
        notifyOtherUserAccountOwnerIfNeeded(ownerUserId, (note as XhsNoteV2).authorAccountId, {
          type: "like",
          noteId: note.id,
          actorName: current.profile.nickname || "小红薯用户",
          text: `${current.profile.nickname || "小红薯用户"} 赞了你的笔记`,
          count: 1,
          thumbnailText: note.title,
          unread: true,
        });
      }
      return saveXiaohongshuState({
        ...current,
        notes,
        userInteractions: {
          ...current.userInteractions,
          likedNoteIds: nextLiked ? addId(current.userInteractions.likedNoteIds, note.id) : removeId(current.userInteractions.likedNoteIds, note.id),
        },
      });
    });
  }

  function handleToggleSave(note: XiaohongshuNote) {
    if (externalPerspective) {
      const res = toggleNoteSaveForPerspective(effectivePerspective, note.id);
      if (!res.ok) {
        onNotice?.(res.error || "收藏失败");
        return;
      }
      onProxyAction?.({
        kind: "toggle_save",
        noteId: note.id,
        title: note.title || note.body.slice(0, 24) || "笔记",
        saved: res.saved,
      });
      syncV2BucketsFromStorage(ownerUserId);
      return;
    }
    setState((current) => {
      let nextSaved = false;
      const notes = current.notes.map((item) => {
        if (item.id !== note.id) return item;
        nextSaved = !item.saved;
        return {
          ...item,
          saved: nextSaved,
          saveCount: Math.max(0, item.saveCount + (item.saved ? -1 : 1)),
          updatedAt: new Date().toISOString(),
        };
      });
      if (nextSaved) {
        notifyOtherUserAccountOwnerIfNeeded(ownerUserId, (note as XhsNoteV2).authorAccountId, {
          type: "save",
          noteId: note.id,
          actorName: current.profile.nickname || "小红薯用户",
          text: `${current.profile.nickname || "小红薯用户"} 收藏了你的笔记`,
          count: 1,
          thumbnailText: note.title,
          unread: true,
        });
      }
      return saveXiaohongshuState({
        ...current,
        notes,
        userInteractions: {
          ...current.userInteractions,
          savedNoteIds: nextSaved ? addId(current.userInteractions.savedNoteIds, note.id) : removeId(current.userInteractions.savedNoteIds, note.id),
        },
      });
    });
  }

  function handleToggleFollowAuthor(note: XiaohongshuNote) {
    const v2Acc = resolveNoteV2Account(note);
    if (v2Acc) {
      handleToggleFollowXhsAccount(v2Acc);
      return;
    }
    const account = makeAccountFromNote(note);
    if (!account) return;
    setState((current) => {
      const key = accountKey(account);
      const following = current.socialGraph.following;
      const exists = following.some(item => accountKey(item) === key);
      const nextFollowing = exists
        ? following.filter(item => accountKey(item) !== key)
        : [{ ...account, followedAt: new Date().toISOString() }, ...following];
      return saveXiaohongshuState({
        ...current,
        profile: {
          ...current.profile,
          followingCount: nextFollowing.length,
        },
        socialGraph: {
          ...current.socialGraph,
          following: nextFollowing,
        },
      });
    });
  }

  function handleVoteComment(comment: XiaohongshuComment, vote: "like" | "dislike") {
    if (externalPerspective) {
      toggleCommentVoteForPerspective(effectivePerspective, comment.noteId, comment.id, vote);
      syncV2BucketsFromStorage(ownerUserId);
      return;
    }
    setState((current) => saveXiaohongshuState({
      ...current,
      notes: current.notes.map((note) => {
        if (note.id !== comment.noteId) return note;
        return {
          ...note,
          comments: note.comments.map((item) => {
            if (item.id !== comment.id) return item;
            if (vote === "like") {
              const liked = !item.liked;
              return {
                ...item,
                liked,
                disliked: liked ? false : item.disliked,
                likeCount: Math.max(0, item.likeCount + (liked ? 1 : -1)),
                dislikeCount: liked && item.disliked ? Math.max(0, item.dislikeCount - 1) : item.dislikeCount,
              };
            }
            const disliked = !item.disliked;
            return {
              ...item,
              disliked,
              liked: disliked ? false : item.liked,
              dislikeCount: Math.max(0, item.dislikeCount + (disliked ? 1 : -1)),
              likeCount: disliked && item.liked ? Math.max(0, item.likeCount - 1) : item.likeCount,
            };
          }),
          updatedAt: new Date().toISOString(),
        };
      }),
    }));
  }

  async function submitUserComment(options: {
    mentionCharacter?: Character;
    textOverride?: string;
    stickerOverride?: { name: string; url?: string; emoji?: string } | null;
  } = {}) {
    const text = (options.textOverride ?? commentDraft).trim();
    const chosenSticker = options.stickerOverride !== undefined ? options.stickerOverride : pendingCommentSticker;
    if (noteCommentReplying || !selectedNote || (!text && !chosenSticker)) return;
    if (selectedNoteCommentBlockReason) {
      onNotice?.(selectedNoteCommentBlockReason);
      return;
    }
    const reqOwner = ownerUserId;
    const targetNoteId = selectedNote.id;
    const target = replyTarget && selectedNote.comments.some(comment => comment.id === replyTarget.id)
      ? replyTarget
      : undefined;
    const mentionCharacter = options.mentionCharacter ?? findMentionCharacterInText(text);
    const commentTextForModel = text || (chosenSticker ? `[表情包:${chosenSticker.name}]` : "");

    if (externalPerspective) {
      const addRes = addCommentForPerspective(effectivePerspective, {
        noteId: targetNoteId,
        text,
        stickerName: chosenSticker?.name,
        stickerUrl: chosenSticker?.url,
        replyTo: target?.authorName,
        replyToCommentId: target?.id,
      });
      if (!addRes.ok || !addRes.comment) {
        onNotice?.(addRes.error || "发表评论失败");
        return;
      }
      onProxyAction?.({
        kind: "add_comment",
        noteId: targetNoteId,
        title: selectedNote.title || selectedNote.body.slice(0, 24) || "笔记",
        commentId: addRes.comment.id,
        text: text || (chosenSticker ? `[表情:${chosenSticker.name}]` : ""),
        replyTo: target?.authorName,
      });
      syncV2BucketsFromStorage(reqOwner);
      setCommentDraft("");
      setPendingCommentSticker(null);
      setCommentComposerFocused(false);
      setCommentEmojiOpen(false);
      setCommentMentionOpen(false);
      setReplyTarget(null);
      onNotice?.("评论已发送");
      return;
    }

    const userComment = makeXiaohongshuComment({
      noteId: targetNoteId,
      authorType: "user",
      authorId: activeUserAccount?.id || "user",
      authorAccountId: activeUserAccount?.id,
      authorName: state.profile.nickname || "我",
      text,
      stickerName: chosenSticker?.name,
      stickerUrl: chosenSticker?.url,
      replyTo: target?.authorName,
      replyToCommentId: target?.id,
    });
    const current = saveXiaohongshuState(
      {
        ...state,
        notes: state.notes.map(note => note.id === targetNoteId
          ? {
              ...note,
              comments: [...note.comments, userComment],
              commentCount: note.commentCount + 1,
              updatedAt: new Date().toISOString(),
            }
          : note),
        userInteractions: {
          ...state.userInteractions,
          commentedNoteIds: addId(state.userInteractions.commentedNoteIds, targetNoteId),
        },
      },
      reqOwner,
    );
    setState(current);
    setCommentDraft("");
    setPendingCommentSticker(null);
    setCommentComposerFocused(false);
    setCommentEmojiOpen(false);
    setCommentMentionOpen(false);
    setReplyTarget(null);
    // 跨 user 笔记评论：定向向原作者的 ownerUserId 私有通知桶写入未读评论通知
    const targetNoteV2 = selectedNote as XhsNoteV2;
    if (targetNoteV2.authorAccountId) {
      notifyOtherUserAccountOwnerIfNeeded(reqOwner, targetNoteV2.authorAccountId, {
        type: "comment",
        noteId: targetNoteId,
        actorName: state.profile.nickname || "小红薯用户",
        text: `${state.profile.nickname || "小红薯用户"} 评论了你的笔记：${text || (chosenSticker ? `[${chosenSticker.name}]` : "")}`,
        thumbnailText: selectedNote.title,
        unread: true,
      });
    }
    const commentForEngine = userComment.text ? userComment : { ...userComment, text: commentTextForModel };
    clearErrorState();
    // 若评论的是同世界下另一真实 user 的笔记且未 @角色，不强制触发陌生 NPC 抢答，保留真实跨 user 互动
    const noteAuthorAcc = targetNoteV2.authorAccountId ? accountsBucket.accounts[targetNoteV2.authorAccountId] : undefined;
    if (noteAuthorAcc && isOtherUserXhsAccount(noteAuthorAcc, reqOwner) && !mentionCharacter && !target) {
      onNotice?.("评论已发送，对方切换身份后即可看到提醒");
      return;
    }
    try {
      const res = await startXhsCommentReplyTask({
        ownerUserId: reqOwner,
        activeUserAccountId: coreBucket.activeUserAccountId,
        noteId: targetNoteId,
        userComment,
        commentForEngine,
        replyTarget: target,
        mentionCharacterId: mentionCharacter?.id,
        settings: current.settings,
      });
      if (mountedRef.current && visibleRef.current && ownerUserIdRef.current === reqOwner && res.noConfigHint) {
        onNotice?.(res.noConfigHint);
      }
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
      handleGenerationError(err, mentionCharacter ? "暂时无法生成@回复。" : "暂时无法生成评论回复。");
    }
  }

  function handleSubmitUserComment() {
    void submitUserComment();
  }

  async function handleLoadMoreComments(note: XiaohongshuNote) {
    if (noteMoreCommentsLoading) return;
    const reqOwner = ownerUserId;
    clearErrorState();
    try {
      await startXhsMoreCommentsTask({
        ownerUserId: reqOwner,
        activeUserAccountId: coreBucket.activeUserAccountId,
        noteId: note.id,
        settings: state.settings,
      });
    } catch (err) {
      if (!mountedRef.current || !visibleRef.current || ownerUserIdRef.current !== reqOwner) return;
      handleGenerationError(err, "暂时无法加载更多评论。");
    }
  }

  function requestDeleteNote(note: XiaohongshuNote) {
    setDeleteTarget({
      type: "note",
      noteId: note.id,
      title: note.title.trim() || note.body.trim().slice(0, 24) || "这篇笔记",
    });
  }

  function requestDeleteComment(comment: XiaohongshuComment) {
    const note = state.notes.find(item => item.id === comment.noteId);
    setDeleteTarget({
      type: "comment",
      comment,
      noteTitle: note?.title.trim() || note?.body.trim().slice(0, 24) || "这篇笔记",
    });
  }

  function handleDeleteComment(comment: XiaohongshuComment) {
    const noteTitle = state.notes.find(n => n.id === comment.noteId)?.title || "笔记";
    const res = externalPerspective
      ? deleteCommentForPerspective(effectivePerspective, comment.noteId, comment.id)
      : deleteXhsCommentV2(ownerUserId, comment.noteId, comment.id);
    if (!res.ok) {
      onNotice?.(res.error || "无法删除该评论");
      return;
    }
    onProxyAction?.({
      kind: "delete_comment",
      noteId: comment.noteId,
      title: noteTitle,
      commentId: comment.id,
      text: comment.text,
    });
    syncV2BucketsFromStorage(ownerUserId);
    if (replyTarget && (res.deletedIds?.includes(replyTarget.id) || replyTarget.id === comment.id)) {
      setReplyTarget(null);
    }
    onNotice?.("已删除评论");
  }

  function handleDeleteNote(noteId: string) {
    const noteTitle = state.notes.find(n => n.id === noteId)?.title || "笔记";
    const res = externalPerspective
      ? deleteNoteForPerspective(effectivePerspective, noteId)
      : deleteXhsNoteV2(ownerUserId, noteId);
    if (!res.ok) {
      onNotice?.(res.error || "无法删除该笔记");
      return;
    }
    onProxyAction?.({
      kind: "delete_note",
      noteId,
      title: noteTitle,
    });
    syncV2BucketsFromStorage(ownerUserId);
    setNoteManageTargetId(null);
    setSelectedNoteId(null);
    setVideoCommentsOpen(false);
    setReplyTarget(null);
    setCommentDraft("");
    setCommentEmojiOpen(false);
    setCommentMentionOpen(false);
    onNotice?.("已删除笔记");
  }

  function requestFeedAction(action: PendingFeedAction) {
    if (action === "refresh" && feedRefreshing) return;
    setPendingFeedAction(action);
  }

  function handleClearAllContent() {
    const visibleFeedIds = new Set([...discoverNotes, ...nearbyNotes, ...videoNotes].map(note => note.id));
    if (externalPerspective) {
      visibleFeedIds.forEach(noteId => hideFeedNoteForPerspective(effectivePerspective, noteId));
      syncV2BucketsFromStorage(ownerUserId);
    } else {
      visibleFeedIds.forEach(noteId => deleteXiaohongshuProjectionEventsForNote(noteId));
      setState((current) => saveXiaohongshuState({
        ...current,
        feedHiddenNoteIds: Array.from(new Set([...current.feedHiddenNoteIds, ...visibleFeedIds])),
      }));
    }
    if (selectedNoteId && visibleFeedIds.has(selectedNoteId)) {
      setSelectedNoteId(null);
      setVideoCommentsOpen(false);
    }
    setMessagePanel(null);
    setSelectedDmThreadId(null);
    setReplyTarget(null);
    setCommentDraft("");
    setCommentEmojiOpen(false);
    setCommentMentionOpen(false);
    onNotice?.("首页推荐、附近和视频内容已清空");
  }

  function handleConfirmDelete() {
    if (!deleteTarget) return;
    if (deleteTarget.type === "note") {
      handleDeleteNote(deleteTarget.noteId);
    } else if (deleteTarget.type === "comment") {
      handleDeleteComment(deleteTarget.comment);
    } else if (deleteTarget.type === "dm_v2") {
      const res = externalPerspective
        ? deleteDmThreadForPerspective(effectivePerspective, deleteTarget.threadId)
        : deleteDmThreadV2(ownerUserId, deleteTarget.threadId);
      if (res.ok) {
        onProxyAction?.({
          kind: "delete_dm_thread",
          threadId: deleteTarget.threadId,
          peerName: deleteTarget.peerName,
        });
        if (activeDmThreadV2Id === deleteTarget.threadId) setActiveDmThreadV2Id(null);
        syncV2BucketsFromStorage(ownerUserId);
        onNotice?.(deleteTarget.isCrossUser ? "已删除该私信会话（不影响对方历史）" : "已删除私信会话");
      } else {
        onNotice?.(res.error || "删除私信会话失败");
      }
    } else if (deleteTarget.type === "dm_legacy") {
      setState((current) =>
        saveXiaohongshuState(
          {
            ...current,
            notifications: current.notifications.filter((n) => {
              if (n.type !== "dm") return true;
              const tid = n.threadId?.trim() || `dm:${n.threadName?.trim() || n.actorName.trim() || "小红书用户"}`;
              return tid !== deleteTarget.threadId;
            }),
          },
          ownerUserId,
        ),
      );
      if (selectedDmThreadId === deleteTarget.threadId) setSelectedDmThreadId(null);
      onNotice?.("已删除私信会话");
    }
    setDeleteTarget(null);
  }

  async function handleConfirmFeedAction() {
    if (!pendingFeedAction) return;
    const action = pendingFeedAction;
    setPendingFeedAction(null);
    if (action === "refresh") {
      await handleGenerateHomeContent();
    } else {
      handleClearAllContent();
    }
  }

  function handlePickCommentEmoji(emoji: string) {
    setCommentDraft(prev => `${prev}${emoji}`);
    setCommentComposerFocused(true);
  }

  function handleMentionCharacter(displayName: string) {
    const mention = `@${displayName}`;
    setCommentDraft((current) => {
      const base = current.replace(/\s+$/g, "");
      if (base.includes(mention)) return `${base} `;
      return base ? `${base} ${mention} ` : `${mention} `;
    });
    setCommentMentionOpen(false);
    setCommentEmojiOpen(false);
    setCommentComposerFocused(true);
  }

  const commentToolbar = (
    <>
      {commentMentionOpen ? (
        <div className="xhs-comment-mention-panel">
          {followedMentionCharacters.length > 0 ? (
            followedMentionCharacters.map(({ account, displayName, avatar }) => (
              <button
                key={`${account.type}:${account.id}`}
                type="button"
                onMouseDown={event => event.preventDefault()}
                onClick={() => handleMentionCharacter(displayName)}
                disabled={noteCommentReplying}
              >
                <span>{avatar ? <img src={avatar} alt="" /> : displayName.slice(0, 1)}</span>
                <em>{displayName}</em>
              </button>
            ))
          ) : (
            <span className="xhs-comment-panel-empty">暂无已关注角色</span>
          )}
        </div>
      ) : null}
      {pendingCommentSticker ? (
        <div className="xhs-v3-pending-sticker-bar">
          {pendingCommentSticker.url ? (
            <img src={pendingCommentSticker.url} alt={pendingCommentSticker.name} />
          ) : (
            <span>{pendingCommentSticker.emoji || "🙂"}</span>
          )}
          <em>已附带表情包：{pendingCommentSticker.name}</em>
          <button type="button" onClick={() => setPendingCommentSticker(null)}>移除</button>
        </div>
      ) : null}
      {commentEmojiOpen ? (
        <XhsStickerPicker
          onPickEmoji={emoji => handlePickCommentEmoji(emoji)}
          onPickSticker={(st) => {
            setPendingCommentSticker(st);
            setCommentComposerFocused(true);
          }}
          onStickerCatalogUpdated={refreshStickerUrlMap}
          onNotice={onNotice}
        />
      ) : null}
      <div className="xhs-comment-toolbar">
        <div className="xhs-comment-toolbar-icons">
          <button
            type="button"
            className={commentMentionOpen ? "is-active" : ""}
            aria-label="@已关注角色"
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              setCommentMentionOpen(prev => !prev);
              setCommentEmojiOpen(false);
            }}
            disabled={noteCommentReplying}
          >
            <AtSign size={22} strokeWidth={2.05} />
          </button>
          <button
            type="button"
            className={commentEmojiOpen ? "is-active" : ""}
            aria-label="选择表情与表情包"
            onMouseDown={event => event.preventDefault()}
            onClick={() => {
              setCommentEmojiOpen(prev => !prev);
              setCommentMentionOpen(false);
            }}
            disabled={noteCommentReplying}
          >
            <Smile size={22} strokeWidth={2.05} />
          </button>
        </div>
        <button
          type="button"
          className="xhs-comment-toolbar-send"
          onClick={handleSubmitUserComment}
          disabled={noteCommentReplying || (!commentDraft.trim() && !pendingCommentSticker)}
        >
          {noteCommentReplying ? <Loader2 className="cp-spin" size={15} /> : "发送"}
        </button>
      </div>
    </>
  );

  function handleMainScroll(event: UIEvent<HTMLDivElement>) {
    mainScrollTopRef.current = event.currentTarget.scrollTop;
    if (selectedTab !== "profile") {
      setProfileTopbarVisible(false);
      return;
    }
    const nextVisible = event.currentTarget.scrollTop >= 58;
    setProfileTopbarVisible(current => current === nextVisible ? current : nextVisible);
  }

  function openNote(noteId: string) {
    mainScrollTopRef.current = mainScrollRef.current?.scrollTop ?? mainScrollTopRef.current;
    setSelectedNoteId(noteId);
    setCommentEmojiOpen(false);
    setCommentMentionOpen(false);
    if (isCharacterPerspective) {
      recordViewedNoteForPerspective(effectivePerspective, noteId);
    }
  }

  function handleShareNote(note: XiaohongshuNote) {
    const description = (note.type === "video"
      ? note.videoDescription || note.imageDescription
      : note.imageDescription) || "";
    const share = {
      type: "xiaohongshu_note",
      authorName: note.authorName,
      title: getXhsPlainText(note.title),
      body: getXhsPlainText(note.body),
      description: getXhsPlainText(description),
      noteType: note.type,
      tags: note.tags,
      imageAssetId: note.imageAssetId,
      coverIcon: note.coverIcon,
      tone: note.tone,
    } satisfies ChatSharePayload;
    window.dispatchEvent(new CustomEvent("open-mini-chat", { detail: { share } }));
    onNotice?.("选择聊天对象后发送小红书帖子");
  }

  function getSiblingVideo(direction: "previous" | "next") {
    if (activeVideoNoteIndex < 0) return undefined;
    const nextIndex = direction === "previous" ? activeVideoNoteIndex - 1 : activeVideoNoteIndex + 1;
    return videoNotes[nextIndex];
  }

  function settleVideoDrag(nextNoteId?: string) {
    if (videoSettleTimerRef.current !== null) {
      window.clearTimeout(videoSettleTimerRef.current);
    }
    videoSettleTimerRef.current = window.setTimeout(() => {
      if (nextNoteId) setSelectedNoteId(nextNoteId);
      setVideoDragSettling(false);
      setVideoDragOffset(0);
      setVideoDragDirection(null);
      videoSettleTimerRef.current = null;
    }, 190);
  }

  function animateSiblingVideo(direction: "previous" | "next"): boolean {
    if (selectedNote?.type !== "video" || videoCommentsOpen) return false;
    const nextVideo = getSiblingVideo(direction);
    if (!nextVideo) return false;
    setVideoDragSettling(true);
    setVideoDragDirection(direction);
    setVideoDragOffset(direction === "next" ? -window.innerHeight : window.innerHeight);
    settleVideoDrag(nextVideo.id);
    return true;
  }

  function handleVideoWheel(event: WheelEvent<HTMLDivElement>) {
    if (videoCommentsOpen) return;
    const absY = Math.abs(event.deltaY);
    if (absY < 42 || absY < Math.abs(event.deltaX)) return;
    event.preventDefault();
    const now = Date.now();
    if (now - videoLastWheelAtRef.current < 520) return;
    videoLastWheelAtRef.current = now;
    animateSiblingVideo(event.deltaY > 0 ? "next" : "previous");
  }

  function handleVideoTouchStart(event: TouchEvent<HTMLDivElement>) {
    if (videoCommentsOpen) return;
    if (videoSettleTimerRef.current !== null) {
      window.clearTimeout(videoSettleTimerRef.current);
      videoSettleTimerRef.current = null;
    }
    setVideoDragSettling(false);
    setVideoDragOffset(0);
    setVideoDragDirection(null);
    const touch = event.touches[0];
    videoSwipeStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  }

  function handleVideoTouchMove(event: TouchEvent<HTMLDivElement>) {
    if (videoCommentsOpen) return;
    const start = videoSwipeStartRef.current;
    const touch = event.touches[0];
    if (!start || !touch) return;
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    const absY = Math.abs(deltaY);
    if (absY < 2 || absY < Math.abs(deltaX) * 1.12) return;
    const direction = deltaY < 0 ? "next" : "previous";
    const nextVideo = getSiblingVideo(direction);
    if (!nextVideo) {
      setVideoDragOffset(0);
      setVideoDragDirection(null);
      return;
    }
    event.preventDefault();
    setVideoDragSettling(false);
    setVideoDragDirection(direction);
    setVideoDragOffset(deltaY);
  }

  function handleVideoTouchEnd(event: TouchEvent<HTMLDivElement>) {
    if (videoCommentsOpen) return;
    const start = videoSwipeStartRef.current;
    videoSwipeStartRef.current = null;
    const touch = event.changedTouches[0];
    if (!start || !touch) return;
    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;
    const absY = Math.abs(deltaY);
    if (absY < 56 || absY < Math.abs(deltaX) * 1.15) {
      setVideoDragSettling(true);
      setVideoDragOffset(0);
      settleVideoDrag();
      return;
    }
    const direction = deltaY < 0 ? "next" : "previous";
    const nextVideo = getSiblingVideo(direction);
    if (!nextVideo) {
      setVideoDragSettling(true);
      setVideoDragOffset(0);
      settleVideoDrag();
      return;
    }
    setVideoDragSettling(true);
    setVideoDragDirection(direction);
    setVideoDragOffset(direction === "next" ? -window.innerHeight : window.innerHeight);
    settleVideoDrag(nextVideo.id);
  }

  function renderVideoMovingLayer(note: XiaohongshuNote, style: CSSProperties, preview = false) {
    const account = makeAccountFromNote(note);
    const following = isFollowingAccount(account);
    const showCaptionControls = !preview && note.id === selectedNote?.id;
    return (
      <div className={`cp-xhs-video-moving-layer${preview ? " cp-xhs-video-moving-layer--preview" : ""}`} style={style}>
        <main className="cp-xhs-video-stage">
          <div className={`cp-xhs-video-frame cp-xhs-cover--${note.tone}`}>
            {note.imageAssetId && imageMap[note.imageAssetId] ? (
              <img className="xhs-video-real-image" src={imageMap[note.imageAssetId]} alt="" />
            ) : note.videoDescription?.trim() || note.imageDescription?.trim() ? (
              <div className="cp-xhs-video-frame-text">
                <CheckPhoneBilingualText
                  text={note.videoDescription || note.imageDescription || ""}
                  tone="light"
                  collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                />
              </div>
            ) : null}
          </div>

          <section className="cp-xhs-video-meta">
            <div className="cp-xhs-video-author-row">
              <XhsAvatar className="cp-xhs-video-author-avatar" src={getNoteAvatar(note)} name={note.authorName} />
              <strong>{note.authorName}</strong>
              {account ? (
                <button
                  type="button"
                  className={following ? "is-following" : ""}
                  onClick={() => handleToggleFollowAuthor(note)}
                >
                  {following ? "已关注" : "关注"}
                </button>
              ) : null}
              <time>{formatTime(note.createdAt)}</time>
              {(externalPerspective
                ? canActorDeleteNoteForPerspective(effectivePerspective, note)
                : canUserDeleteNoteV2(ownerUserId, note)) ? (
                <button
                  type="button"
                  className="xhs-delete-note-btn xhs-video-delete-note-btn"
                  onClick={() => requestDeleteNote(note)}
                  aria-label="删除帖子"
                >
                  <Trash2 size={14} strokeWidth={2.1} />
                  删除
                </button>
              ) : null}
            </div>
            <h3>
              <CheckPhoneBilingualText
                text={note.title}
                tone="light"
                collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
              />
            </h3>
            <div className="cp-xhs-video-caption-wrap">
              {showCaptionControls ? (
                <div
                  ref={videoCaptionMeasureRef}
                  aria-hidden="true"
                  className="cp-xhs-video-caption-measure"
                />
              ) : null}
              <p className={!videoCaptionExpanded || preview ? "is-collapsed" : ""}>
                <CheckPhoneBilingualText
                  text={showCaptionControls && videoCaptionCanExpand && !videoCaptionExpanded
                    ? `${collapsedVideoCaption}...`
                    : note.body}
                  tone="light"
                  collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                />
                {showCaptionControls && videoCaptionCanExpand ? (
                  <>
                    {"  "}
                    <button
                      type="button"
                      className="cp-xhs-video-caption-toggle"
                      onClick={(event) => {
                        event.stopPropagation();
                        setVideoCaptionExpanded((current) => !current);
                      }}
                      onTouchStart={(event) => event.stopPropagation()}
                      onTouchEnd={(event) => event.stopPropagation()}
                    >
                      {videoCaptionExpanded ? "收起" : "展开"}
                    </button>
                  </>
                ) : null}
              </p>
            </div>
            {note.tags.length > 0 ? (
              <div className="cp-xhs-video-tags">
                {note.tags.map(tag => <em key={tag}>#{tag}</em>)}
              </div>
            ) : null}
            <div className="cp-xhs-video-progress" aria-hidden="true" />
          </section>
        </main>
      </div>
    );
  }

  function renderWaterfall(columns: [XiaohongshuNote[], XiaohongshuNote[]], options: { showGenerateButton?: boolean; hideCharacterTextImages?: boolean } = {}) {
    if (columns[0].length + columns[1].length === 0) {
      return (
        <div className="cp-xhs-status cp-empty-copy">
          <p>暂无小红书内容</p>
          <span>生成首页、附近、视频和角色互动</span>
          {options.showGenerateButton ? (
            <button
              type="button"
              className="xhs-empty-generate-btn"
              onClick={handleGenerateHomeContent}
              disabled={feedRefreshing}
            >
              {feedRefreshing ? "正在后台生成..." : "生成小红书内容"}
            </button>
          ) : null}
        </div>
      );
    }
    return (
      <div className="cp-xhs-waterfall-grid">
        <div className="cp-xhs-waterfall-column">
          {columns[0].map(note => (
            <NoteCard
              key={note.id}
              note={note}
              imageMap={imageMap}
              avatarSrc={getNoteAvatar(note)}
              hideTextImageDescription={options.hideCharacterTextImages && note.source === "character" && note.type === "post"}
              collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
              onOpen={() => openNote(note.id)}
            />
          ))}
        </div>
        <div className="cp-xhs-waterfall-column">
          {columns[1].map(note => (
            <NoteCard
              key={note.id}
              note={note}
              imageMap={imageMap}
              avatarSrc={getNoteAvatar(note)}
              hideTextImageDescription={options.hideCharacterTextImages && note.source === "character" && note.type === "post"}
              collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
              onOpen={() => openNote(note.id)}
            />
          ))}
        </div>
      </div>
    );
  }

  if (!isCharacterPerspective && !coreBucket.registered) {
    if (isReverseEmbedded) {
      return (
        <section className="xhs-app cp-xhs-module xhs-app--embedded xhs-app--embedded-reverse xhs-reverse-unregistered">
          <div className="xhs-reverse-unregistered-card">
            <strong>尚未开通小红书</strong>
            <p>该用户身份尚未在小红书完成注册，暂无可查看内容。</p>
            <button type="button" className="xhs-v2-primary-btn" onClick={requestClose}>
              返回桌面
            </button>
          </div>
        </section>
      );
    }
    return (
      <XhsOnboardingView
        ownerUserId={ownerUserId}
        onClose={requestClose}
        onRegistered={() => syncV2BucketsFromStorage(ownerUserId)}
        onNotice={onNotice}
      />
    );
  }

  const rootClassName = [
    "xhs-app",
    "cp-xhs-module",
    embedded ? "xhs-app--embedded" : "",
    embedded === "checkphone" ? "xhs-app--embedded-checkphone" : "",
    embedded === "reverse" ? "xhs-app--embedded-reverse" : "",
  ].filter(Boolean).join(" ");

  return (
    <section className={rootClassName}>
      {selectedTab !== "profile" && !selectedNote && !selectedDmThread && !activeDmThreadV2 ? (
        <header className="cp-xhs-appbar xhs-appbar">
          <button
            type="button"
            data-reverse-target="back"
            className="cp-float-back"
            onClick={isMessageSubpage ? () => {
              setMessagePanel(null);
              setSelectedDmThreadId(null);
            } : requestClose}
            aria-label={isMessageSubpage ? "返回消息" : "返回桌面"}
          >
            <ChevronLeft size={24} strokeWidth={2} />
          </button>
          <div className="cp-xhs-header-stack">
            {isMessageSubpage ? (
              <div className="cp-xhs-header-title is-active">{selectedMessagePanelTitle}</div>
            ) : selectedTab === "home" ? (
              <>
                {HOME_FEED_TABS.map(tab => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`cp-xhs-header-title ${homeFeedTab === tab.id ? "is-active" : ""}`}
                    onClick={() => setHomeFeedTab(tab.id)}
                    aria-current={homeFeedTab === tab.id ? "page" : undefined}
                  >
                    {tab.label}
                  </button>
                ))}
              </>
            ) : (
              <div className="cp-xhs-header-title is-active">
                {selectedTab === "video" ? "附近" : selectedTab === "messages" ? "消息" : "发布"}
              </div>
            )}
          </div>
          {!isMessageSubpage ? <div className="cp-appbar-actions xhs-appbar-actions-compact">
            <button
              type="button"
              className="cp-float-refresh xhs-icon-action"
              onClick={() => {
                setHeaderMoreOpen(false);
                openSearchOverlay();
              }}
              aria-label="搜索小红书号、笔记与热搜"
              title="综合搜索 / 实时热搜"
            >
              <Search size={18} strokeWidth={1.95} />
            </button>
            <div className="xhs-header-more-wrap">
              <button
                type="button"
                className={`cp-float-refresh xhs-icon-action ${coreBucket.worldview.mode === "custom" ? "is-worldview-custom" : ""}`}
                onClick={() => setHeaderMoreOpen(prev => !prev)}
                aria-label="更多操作"
                aria-expanded={headerMoreOpen}
                title="世界观、刷新与清空"
              >
                <MoreHorizontal size={19} strokeWidth={2} />
              </button>
              {headerMoreOpen ? (
                <>
                  <div
                    className="xhs-header-more-backdrop"
                    onClick={() => setHeaderMoreOpen(false)}
                    aria-hidden="true"
                  />
                  <div className="xhs-header-more-menu" role="menu">
                    {walletMode !== "hidden" ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          setWalletModalTab(walletMode === "readonly" ? "ledger" : "recharge");
                        }}
                      >
                        <Coins size={15} />
                        <span>{walletMode === "readonly" ? "薯币钱包（只读）" : "薯币钱包"}</span>
                        <em>Lv.{economyBucket.wealthLevel} · {economyBucket.coins}币</em>
                      </button>
                    ) : null}
                    {extraHeaderMenuAction ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          extraHeaderMenuAction.onClick();
                        }}
                      >
                        <Globe2 size={15} />
                        <span>{extraHeaderMenuAction.label}</span>
                        {extraHeaderMenuAction.subLabel ? <em>{extraHeaderMenuAction.subLabel}</em> : null}
                      </button>
                    ) : null}
                    {!embedded ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          setWorldviewOpen(true);
                        }}
                      >
                        <Globe2 size={15} />
                        <span>世界观生态</span>
                        <em>{coreBucket.worldview.mode === "custom" ? coreBucket.worldview.customWorld.name : "默认"}</em>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setHeaderMoreOpen(false);
                        requestFeedAction("refresh");
                      }}
                      disabled={feedRefreshing}
                    >
                      <RotateCw size={15} />
                      <span>{feedRefreshing ? "信息流刷新中..." : "刷新信息流"}</span>
                    </button>
                    {!isReverseEmbedded ? (
                      <button
                        type="button"
                        role="menuitem"
                        className="is-danger"
                        onClick={() => {
                          setHeaderMoreOpen(false);
                          requestFeedAction("clear");
                        }}
                        disabled={feedRefreshing || state.notes.length === 0}
                      >
                        <Trash2 size={15} />
                        <span>清空内容</span>
                      </button>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>
          </div> : <div className="cp-appbar-actions xhs-appbar-actions-compact" />}
        </header>
      ) : null}

      {!activeLiveRoom && liveStartNotifications.length > 0 ? (
        <div className="xhs-live-start-banner" role="status" aria-live="polite">
          <div className="xhs-live-start-banner-main">
            <span className="xhs-live-dot-pulse" aria-hidden="true" />
            <div className="xhs-live-start-banner-copy">
              <strong>{liveStartNotifications[0].actorName} 开播了</strong>
              <span>{liveStartNotifications[0].text}</span>
            </div>
          </div>
          <div className="xhs-live-start-banner-ops">
            <button
              type="button"
              className="xhs-v2-ghost-btn"
              onClick={() => handleDismissLiveStartNotice(liveStartNotifications[0].id)}
            >
              忽略
            </button>
            <button
              type="button"
              className="xhs-v2-primary-btn"
              onClick={() => handleWatchLiveFromNotice(liveStartNotifications[0])}
            >
              进去看
            </button>
          </div>
        </div>
      ) : null}

      {!activeLiveRoom && (runningCount > 0 || latestNotice) ? (
        <div className="xhs-bg-pill-dock" aria-live="polite">
          {runningCount > 0 ? (
            <div className="xhs-bg-pill is-running">
              <Loader2 size={13} className="cp-spin" />
              <span className="xhs-bg-pill-text">
                {runningTasks[0]?.label || "后台生成中"}
              </span>
              {runningCount > 1 ? (
                <em className="xhs-bg-pill-count">+{runningCount - 1}</em>
              ) : null}
            </div>
          ) : latestNotice ? (
            <button
              type="button"
              className={`xhs-bg-pill is-${latestNotice.tone}`}
              onClick={() => dismissXhsBgNotice(ownerUserId)}
              title="轻触收起提示"
            >
              <span className="xhs-bg-pill-dot" aria-hidden="true" />
              <span className="xhs-bg-pill-text">{latestNotice.text}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <CheckPhoneDebugErrorCard
          title={debugErrorTitle}
          error={error}
          debugParseError={debugParseError}
          debugRawOutput={debugRawOutput}
        />
      ) : null}

      <main className="cp-xhs-body">
        {activeDmThreadV2 && activeDmPeerV2 && activeUserAccount ? (
          <XhsDmThreadView
            ownerUserId={ownerUserId}
            perspective={externalPerspective}
            thread={activeDmThreadV2}
            peerAccount={activeDmPeerV2}
            userAccount={activeUserAccount}
            characters={characters}
            imageMap={imageMap}
            chatUserAvatarUrl={userIdentity?.avatarUrl}
            stickerUrlMap={stickerUrlMap}
            collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
            onOpenPeerProfile={(acc) => setViewingAccountId(acc.id)}
            onStickerCatalogUpdated={refreshStickerUrlMap}
            onDataChanged={() => syncV2BucketsFromStorage(ownerUserId)}
            onProxyAction={onProxyAction}
            onBack={() => setActiveDmThreadV2Id(null)}
            onNotice={onNotice}
          />
        ) : selectedDmThread ? (
          <div className="cp-xhs-thread-screen xhs-dm-thread-screen">
            <header className="cp-xhs-thread-appbar">
              <button type="button" className="cp-xhs-thread-nav-button" onClick={() => setSelectedDmThreadId(null)} aria-label="返回消息">
                <ChevronLeft size={26} strokeWidth={2.4} />
              </button>
              <div className="cp-xhs-thread-title-block">
                <XhsAvatar
                  className="cp-xhs-thread-avatar cp-xhs-thread-avatar--header"
                  src={getNotificationAvatar(selectedDmThread.actorName, selectedDmThread.id)}
                  name={selectedDmThread.actorName}
                />
                <strong>{selectedDmThread.actorName}</strong>
              </div>
              <button type="button" className="cp-xhs-thread-nav-button" aria-label="更多">
                <MoreHorizontal size={27} strokeWidth={2.4} />
              </button>
            </header>

            <div className="cp-xhs-thread-messages">
              <div className="cp-xhs-chat-stack">
                {selectedDmThread.notifications.map((notice, index) => {
                  const previous = selectedDmThread.notifications[index - 1];
                  const showTime = !previous || formatTime(previous.createdAt) !== formatTime(notice.createdAt);
                  const outgoing = notice.direction === "outgoing";
                  return (
                    <div key={notice.id} className="cp-xhs-chat-message-block">
                      {showTime ? <time className="cp-xhs-chat-time">{formatTime(notice.createdAt)}</time> : null}
                      <div className={`cp-xhs-chat-row ${outgoing ? "is-outgoing" : "is-incoming"}`}>
                        {!outgoing ? (
                          <XhsAvatar
                            className="cp-xhs-chat-avatar"
                            src={getNotificationAvatar(notice.actorName, notice.id)}
                            name={notice.actorName}
                          />
                        ) : null}
                        <div className="cp-xhs-chat-content">
                          <p>
                            <CheckPhoneBilingualText
                              text={notice.text}
                              tone="xiaohongshu"
                              variant="inline"
                              collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                            />
                          </p>
                        </div>
                        {outgoing ? (
                          <XhsAvatar
                            className="cp-xhs-chat-avatar cp-xhs-chat-avatar--me"
                            src={userAvatar}
                            name={state.profile.nickname}
                          />
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="cp-xhs-thread-composer">
              {dmEmojiOpen ? (
                <div className="xhs-dm-emoji-panel">
                  {XHS_DM_EMOJIS.map(emoji => (
                    <button key={emoji} type="button" onClick={() => setDmDraft(prev => `${prev}${emoji}`)}>{emoji}</button>
                  ))}
                </div>
              ) : null}
              <div className="cp-xhs-thread-inputbar">
                <button type="button" aria-label="表情" className={dmEmojiOpen ? "is-active" : ""} onClick={() => setDmEmojiOpen(prev => !prev)}>
                  <Smile size={24} strokeWidth={1.8} />
                </button>
                <input
                  className="cp-xhs-thread-input-field"
                  value={dmDraft}
                  onChange={event => setDmDraft(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      handleSendDmMessage(selectedDmThread);
                    }
                  }}
                  placeholder="发消息..."
                />
                <button type="button" className="xhs-dm-generate-btn" aria-label="生成回复" disabled={legacyDmReplying} onClick={() => handleGenerateDmReply(selectedDmThread)}>
                  {legacyDmReplying ? <Loader2 className="cp-spin" size={21} /> : <Sparkles size={22} strokeWidth={1.8} />}
                </button>
                <button type="button" aria-label="发送" disabled={!dmDraft.trim()} onClick={() => handleSendDmMessage(selectedDmThread)}>
                  <Send size={22} strokeWidth={1.8} />
                </button>
              </div>
            </div>
          </div>
        ) : selectedNote ? (
          <XhsNoteDetailErrorBoundary noteKey={selectedNote.id} onBack={() => setSelectedNoteId(null)}>
          {selectedNote.type === "video" ? (
          <XhsTextVideoPlayer
            note={selectedNote as XhsNoteV2}
            hasPrevious={activeVideoNoteIndex > 0}
            hasNext={activeVideoNoteIndex >= 0 && activeVideoNoteIndex + 1 < videoNotes.length}
            avatarSrc={getNoteAvatar(selectedNote)}
            coverImageUrl={selectedNote.imageAssetId ? imageMap[selectedNote.imageAssetId] : undefined}
            isFollowing={selectedAuthorFollowing}
            showFollowButton={Boolean(selectedAuthorAccount)}
            collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
            commentsOpen={videoCommentsOpen}
            commentCount={selectedNote.commentCount}
            commentBusy={noteCommentReplying || noteMoreCommentsLoading}
            onSetCommentsOpen={setVideoCommentsOpen}
            onBack={() => setSelectedNoteId(null)}
            onSwitchVideo={(direction) => {
              const sibling = getSiblingVideo(direction);
              if (sibling) setSelectedNoteId(sibling.id);
            }}
            onToggleLike={() => handleToggleLike(selectedNote)}
            onToggleSave={() => handleToggleSave(selectedNote)}
            canManage={selectedNoteCanManage}
            onToggleFollow={() => handleToggleFollowAuthor(selectedNote)}
            onShare={() => handleShareNote(selectedNote)}
            onDelete={() => requestDeleteNote(selectedNote)}
            onOpenManage={() => setNoteManageTargetId(selectedNote.id)}
            onOpenAuthor={() => {
              void openAnyActorProfile({
                accountId: (selectedNote as XhsNoteV2).authorAccountId,
                authorType: selectedNote.source,
                authorId: selectedNote.authorId,
                authorName: selectedNote.authorName,
                contextSnippet: `视频笔记《${selectedNote.title}》：${selectedNote.body.slice(0, 100)}`,
              });
            }}
            onClickTag={(tag) => {
              setSelectedNoteId(null);
              openSearchOverlay({ topicTag: tag });
            }}
            commentsSlot={
              <div className="cp-xhs-video-comments-backdrop" onClick={() => setVideoCommentsOpen(false)}>
                <section className="cp-xhs-video-comments-sheet xhs-video-comments-sheet" onClick={event => event.stopPropagation()}>
                  <div className="cp-xhs-video-comments-handle" aria-hidden="true" />
                  <header>
                    <strong>评论 {formatCount(selectedNote.commentCount)}</strong>
                    <button type="button" onClick={() => setVideoCommentsOpen(false)} aria-label="关闭评论">×</button>
                  </header>
                  <div className="cp-xhs-comment-list xhs-video-comment-list">
                    <CommentList
                      comments={selectedNoteVisibleComments}
                      getAvatar={getCommentAvatar}
                      stickerUrlMap={stickerUrlMap}
                      canReply={selectedNoteCanComment}
                      canDeleteComment={comment =>
                        externalPerspective
                          ? canActorDeleteCommentForPerspective(effectivePerspective, selectedNote, comment)
                          : canUserDeleteCommentV2(ownerUserId, selectedNote, comment)
                      }
                      onReply={comment => setReplyTarget(comment)}
                      onDeleteComment={requestDeleteComment}
                      onVoteComment={handleVoteComment}
                      onOpenAuthor={handleOpenCommentAuthor}
                      collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                    />
                    {selectedNoteCanLoadMoreNpcComments ? (
                      <button
                        type="button"
                        className="xhs-load-comments-btn"
                        onClick={() => void handleLoadMoreComments(selectedNote)}
                        disabled={noteMoreCommentsLoading}
                      >
                        {noteMoreCommentsLoading ? <Loader2 className="cp-spin" size={15} /> : null}
                        {noteMoreCommentsLoading ? "加载中" : "加载更多评论"}
                      </button>
                    ) : null}
                  </div>
                  <div className={`xhs-video-comment-composer ${commentComposerExpanded ? "is-expanded" : ""}`}>
                    {!selectedNoteCanComment ? (
                      <div className="xhs-comment-locked-bar">
                        <Lock size={14} />
                        <span>{selectedNoteCommentBlockReason}</span>
                      </div>
                    ) : (
                      <>
                        {replyTarget && replyTarget.noteId === selectedNote.id ? (
                          <div className="xhs-reply-target">
                            <span>回复 {replyTarget.authorName}</span>
                            <button type="button" onClick={() => setReplyTarget(null)}>取消</button>
                          </div>
                        ) : null}
                        <div className="xhs-comment-input-row">
                          <textarea
                            value={commentDraft}
                            onChange={event => setCommentDraft(event.target.value)}
                            onFocus={() => setCommentComposerFocused(true)}
                            onBlur={() => window.setTimeout(() => setCommentComposerFocused(false), 120)}
                            placeholder={replyTarget ? "写回复" : "写评论"}
                            rows={commentComposerExpanded ? 3 : 1}
                          />
                          {!commentComposerExpanded ? (
                            <button type="button" onClick={handleSubmitUserComment} disabled={noteCommentReplying || !commentDraft.trim()}>
                              {noteCommentReplying ? <Loader2 className="cp-spin" size={15} /> : null}
                              发送
                            </button>
                          ) : null}
                        </div>
                        {commentComposerExpanded ? commentToolbar : null}
                      </>
                    )}
                  </div>
                </section>
              </div>
            }
          />
        ) : (
          <div ref={detailScrollRef} data-rp-scroll="xhs" className="cp-xhs-scroll cp-xhs-scroll--detail xhs-detail-page">
            <div className="cp-xhs-note-detail-header">
              <button type="button" data-reverse-target="back" className="cp-xhs-detail-back" onClick={() => setSelectedNoteId(null)} aria-label="返回">
                <ChevronLeft size={24} strokeWidth={2.1} />
              </button>
              <button
                type="button"
                className="cp-xhs-detail-author-info xhs-detail-author-trigger"
                onClick={() => {
                  void openAnyActorProfile({
                    accountId: (selectedNote as XhsNoteV2).authorAccountId,
                    authorType: selectedNote.source,
                    authorId: selectedNote.authorId,
                    authorName: selectedNote.authorName,
                    contextSnippet: `笔记《${selectedNote.title}》：${selectedNote.body.slice(0, 100)}`,
                  });
                }}
              >
                <XhsAvatar className="cp-xhs-detail-avatar" src={getNoteAvatar(selectedNote)} name={selectedNote.authorName} />
                <span className="cp-xhs-detail-name">{selectedNote.authorName}</span>
              </button>
              {selectedAuthorAccount ? (
                <button
                  type="button"
                  className={`cp-xhs-detail-follow ${selectedAuthorFollowing ? "is-following" : ""}`}
                  onClick={() => handleToggleFollowAuthor(selectedNote)}
                >
                  {selectedAuthorFollowing ? "已关注" : "关注"}
                </button>
              ) : null}
              <button type="button" className="cp-xhs-detail-share" aria-label="分享" onClick={() => handleShareNote(selectedNote)}>
                <ShareFat size={25} weight="regular" />
              </button>
              {selectedNoteCanManage ? (
                <button
                  type="button"
                  className="cp-xhs-detail-share xhs-detail-manage-btn"
                  aria-label="权限管理与删除"
                  title="谁可以看 / 谁可以评论 / 删除笔记"
                  onClick={() => setNoteManageTargetId(selectedNote.id)}
                >
                  <MoreHorizontal size={22} strokeWidth={2} />
                </button>
              ) : null}
            </div>
            <article className="cp-xhs-note-detail xhs-note-detail-page">
              <div className="xhs-note-detail-media">
                <NoteImage
                  note={selectedNote}
                  imageMap={imageMap}
                  collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                  isDetail={true}
                />
              </div>
              <div className="cp-xhs-note-detail-card">
                <h3>
                  <CheckPhoneBilingualText
                    text={selectedNote.title}
                    tone="xiaohongshu"
                    collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                  />
                </h3>
                <p className="cp-xhs-note-detail-body">
                  <CheckPhoneBilingualText
                    text={selectedNote.body}
                    tone="xiaohongshu"
                    collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                  />
                </p>
                {selectedNote.tags.length ? (
                  <div className="cp-xhs-note-detail-tags">
                    {selectedNote.tags.map(tag => (
                      <button
                        key={tag}
                        type="button"
                        className="xhs-detail-tag-btn"
                        onClick={() => {
                          setSelectedNoteId(null);
                          openSearchOverlay({ topicTag: tag });
                        }}
                      >
                        #{tag}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="xhs-note-detail-meta-row">
                  <div className="cp-xhs-note-detail-time">{formatTime(selectedNote.createdAt)}</div>
                  {((selectedNote as XhsNoteV2).visibility?.mode && (selectedNote as XhsNoteV2).visibility?.mode !== "public")
                  || ((selectedNote as XhsNoteV2).commentPermission && (selectedNote as XhsNoteV2).commentPermission !== "everyone") ? (
                    <button
                      type="button"
                      className="xhs-note-perm-pill"
                      onClick={() => {
                        if (selectedNoteCanManage) setNoteManageTargetId(selectedNote.id);
                      }}
                      disabled={!selectedNoteCanManage}
                    >
                      <Lock size={11} />
                      <span>
                        {[
                          (selectedNote as XhsNoteV2).visibility?.mode && (selectedNote as XhsNoteV2).visibility?.mode !== "public"
                            ? formatNoteVisibilityLabel((selectedNote as XhsNoteV2).visibility)
                            : "",
                          (selectedNote as XhsNoteV2).commentPermission && (selectedNote as XhsNoteV2).commentPermission !== "everyone"
                            ? formatNoteCommentPermissionLabel((selectedNote as XhsNoteV2).commentPermission)
                            : "",
                        ].filter(Boolean).join(" · ")}
                      </span>
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="cp-xhs-comment-section xhs-detail-comment-section">
                <div className="cp-xhs-comment-count">共 {formatCount(selectedNote.commentCount)} 条评论</div>
                <div className="cp-xhs-comment-list">
                  <CommentList
                    comments={selectedNoteVisibleComments}
                    getAvatar={getCommentAvatar}
                    stickerUrlMap={stickerUrlMap}
                    canReply={selectedNoteCanComment}
                    canDeleteComment={comment =>
                        externalPerspective
                          ? canActorDeleteCommentForPerspective(effectivePerspective, selectedNote, comment)
                          : canUserDeleteCommentV2(ownerUserId, selectedNote, comment)
                      }
                    onReply={comment => setReplyTarget(comment)}
                    onDeleteComment={requestDeleteComment}
                    onVoteComment={handleVoteComment}
                    onOpenAuthor={handleOpenCommentAuthor}
                    collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                  />
                  {selectedNoteCanLoadMoreNpcComments ? (
                    <button
                      type="button"
                      className="xhs-load-comments-btn"
                      onClick={() => void handleLoadMoreComments(selectedNote)}
                      disabled={noteMoreCommentsLoading}
                    >
                      {noteMoreCommentsLoading ? <Loader2 className="cp-spin" size={15} /> : null}
                      {noteMoreCommentsLoading ? "加载中" : "加载更多评论"}
                    </button>
                  ) : null}
                </div>
              </div>
            </article>
            <div className={`cp-xhs-detail-bottom-bar xhs-detail-bottom-bar ${commentComposerExpanded && selectedNoteCanComment ? "is-expanded" : ""}`}>
              <div className="xhs-detail-comment-stack">
                {!selectedNoteCanComment ? (
                  <div className="xhs-comment-locked-bar">
                    <Lock size={14} />
                    <span>{selectedNoteCommentBlockReason}</span>
                  </div>
                ) : (
                  <>
                    {replyTarget && replyTarget.noteId === selectedNote.id ? (
                      <div className="xhs-reply-target xhs-detail-reply-target">
                        <span>回复 {replyTarget.authorName}</span>
                        <button type="button" onClick={() => setReplyTarget(null)}>取消</button>
                      </div>
                    ) : null}
                    <div className="cp-xhs-input-box xhs-detail-input-box">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9"></path><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z"></path></svg>
                      <textarea
                        value={commentDraft}
                        onChange={event => setCommentDraft(event.target.value)}
                        onFocus={() => setCommentComposerFocused(true)}
                        onBlur={() => window.setTimeout(() => setCommentComposerFocused(false), 120)}
                        placeholder={replyTarget ? "写回复" : "说点什么..."}
                        rows={commentComposerExpanded ? 3 : 1}
                      />
                    </div>
                    {commentComposerExpanded ? commentToolbar : null}
                  </>
                )}
              </div>
              {selectedNoteCanComment && !commentComposerExpanded && commentDraft.trim() ? (
                <button type="button" className="xhs-detail-send-btn" onClick={handleSubmitUserComment} disabled={noteCommentReplying}>
                  {noteCommentReplying ? <Loader2 className="cp-spin" size={15} /> : "发送"}
                </button>
              ) : null}
              {!commentComposerExpanded ? <div className="cp-xhs-action-icons">
                <button type="button" className={`cp-xhs-action-btn ${selectedNote.liked ? "is-liked" : ""}`} onClick={() => handleToggleLike(selectedNote)} aria-label="点赞">
                  <Heart size={24} strokeWidth={1.72} fill={selectedNote.liked ? "currentColor" : "none"} />
                  <span>{formatCount(selectedNote.likeCount)}</span>
                </button>
                <button type="button" className={`cp-xhs-action-btn ${selectedNote.saved ? "is-saved" : ""}`} onClick={() => handleToggleSave(selectedNote)} aria-label="收藏">
                  <Bookmark size={24} strokeWidth={1.72} fill={selectedNote.saved ? "currentColor" : "none"} />
                  <span>{formatCount(selectedNote.saveCount)}</span>
                </button>
                <button type="button" className="cp-xhs-action-btn" aria-label="评论">
                  <MessageCircle size={24} strokeWidth={1.72} />
                  <span>{formatCount(selectedNote.commentCount)}</span>
                </button>
              </div> : null}
            </div>
          </div>
          )}
          </XhsNoteDetailErrorBoundary>
        ) : (
        <div ref={mainScrollRef} data-rp-scroll="xhs" className={`cp-xhs-scroll ${selectedTab === "profile" ? "cp-xhs-scroll--profile" : ""}`} onScroll={handleMainScroll}>
          {selectedTab === "home" ? (
            homeFeedTab === "live" ? (
              <XhsLivePlaza
                ownerUserId={ownerUserId}
                liveBucket={liveBucket}
                economyBucket={economyBucket}
                accountsBucket={accountsBucket}
                characters={characters}
                imageMap={imageMap}
                chatUserAvatarUrl={userIdentity?.avatarUrl}
                activeUserAccount={activeUserAccount}
                walletMode={walletMode}
                disableStartLive={isCharacterPerspective || isReverseEmbedded}
                onEnterRoom={(room) => {
                  syncV2BucketsFromStorage(ownerUserId);
                  setActiveLiveRoomId(room.id);
                }}
                onOpenHostProfile={(room) => {
                  void openAnyActorProfile({
                    accountId: room.hostAccountId,
                    authorType: room.hostCharacterId ? "character" : "npc",
                    authorId: room.hostCharacterId || room.hostAccountId,
                    authorName: room.hostNickname,
                    contextSnippet: `直播间《${room.title}》`,
                  });
                }}
                onOpenWallet={(tab) => setWalletModalTab(tab || "recharge")}
                onDataChanged={() => syncV2BucketsFromStorage(ownerUserId)}
                onNotice={onNotice}
              />
            ) : (
              <section className="cp-xhs-home">
                {homeFeedTab === "discover" ? (
                  <div className="xhs-discover-ribbon">
                    <button
                      type="button"
                      className="xhs-discover-hot-pill"
                      onClick={() =>
                        contentBucket.hotTrends[0]
                          ? openSearchOverlay({ trend: contentBucket.hotTrends[0] })
                          : openSearchOverlay()
                      }
                    >
                      <Flame size={13} />
                      <strong>热搜</strong>
                      <span>
                        {contentBucket.hotTrends[0]
                          ? contentBucket.hotTrends[0].keyword
                          : "查看当前世界观实时热搜榜"}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="xhs-discover-circle-pill"
                      onClick={() => setCharacterCircleOpen(true)}
                    >
                      <Users size={13} />
                      <span>角色圈</span>
                    </button>
                  </div>
                ) : null}
                {renderWaterfall(homeColumns, { showGenerateButton: true, hideCharacterTextImages: true })}
              </section>
            )
          ) : null}

          {selectedTab === "video" ? (
            <section className="cp-xhs-home">{renderWaterfall(nearbyColumns, { showGenerateButton: true })}</section>
          ) : null}

          {selectedTab === "messages" ? (
            messagePanel ? (
            <section className="cp-xhs-panel cp-xhs-message-page xhs-message-detail-page">
              <div className="xhs-message-detail-list">
                {selectedMessageNotifications.length === 0 ? (
                  <div className="cp-xhs-mini-empty">暂无{selectedMessagePanelLabel}通知</div>
                ) : selectedMessageNotifications.map((notice, index) => (
                  <button
                    key={notice.id}
                    type="button"
                    className="xhs-message-detail-card"
                    onClick={() => notice.noteId && openNote(notice.noteId)}
                  >
                    <XhsAvatar
                      className={`xhs-message-detail-avatar cp-xhs-thread-avatar--tone-${(index % 6) + 1}`}
                      src={getNotificationAvatar(notice.actorName, notice.id)}
                      name={notice.actorName}
                    />
                    <div className="xhs-message-detail-copy">
                      <div>
                        <strong>{notificationActorLabel(notice)}</strong>
                        {notice.type === "follow" ? <em>你的粉丝</em> : null}
                      </div>
                      <span>{formatNotificationAction(notice)} <time>{formatTime(notice.createdAt)}</time></span>
                      {notice.type === "comment" ? (
                        <p>
                          <CheckPhoneBilingualText
                            text={formatNotificationPreview(notice)}
                            tone="xiaohongshu"
                            variant="inline"
                            collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
                          />
                        </p>
                      ) : null}
                    </div>
                    <div className="xhs-message-detail-thumb">
                      {renderNotificationThumbnail(notice)}
                    </div>
                  </button>
                ))}
              </div>
            </section>
            ) : (
            <section className="cp-xhs-panel cp-xhs-message-page xhs-message-page">
              <div className="cp-xhs-message-overview">
                {([
                  { id: "engagement", label: "点赞和收藏", count: engagementUnreadCount, icon: "heart", tone: "heart" },
                  { id: "follow", label: "新增关注", count: followUnreadCount, icon: "user", tone: "follow" },
                  { id: "comment", label: "评论", count: commentUnreadCount, icon: "chat", tone: "chat" },
                ] as const).map(panel => (
                  <button
                    key={panel.id}
                    type="button"
                    className="cp-xhs-overview-card"
                    onClick={() => handleOpenMessagePanel(panel.id)}
                  >
                    <div className="cp-xhs-overview-icon-wrapper">
                      <div className={`cp-xhs-overview-icon cp-xhs-overview-icon--${panel.tone}`}>
                        <XiaohongshuOverviewGlyph type={panel.icon} />
                      </div>
                      {panel.count > 0 ? <span className="cp-xhs-overview-badge">{formatBadgeCount(panel.count)}</span> : null}
                    </div>
                    <span>{panel.label}</span>
                  </button>
                ))}
              </div>
              <div className="xhs-v3-msg-quick-bar">
                <button
                  type="button"
                  data-rp-target="xhs:fangroups"
                  className="xhs-v3-msg-fg-btn"
                  onClick={() => {
                    setFanGroupInitialId(null);
                    setFanGroupsOpen(true);
                  }}
                >
                  <Users size={15} />
                  <span>粉丝群</span>
                  <em>{socialBucket.fanGroups.length}</em>
                </button>
                <button
                  type="button"
                  className="xhs-v3-msg-fg-btn"
                  onClick={() => setSocialGraphTab("following")}
                >
                  <span>关注 / 互关 / 粉丝</span>
                </button>
              </div>

              {liveStartNotifications.length > 0 ? (
                <div className="xhs-live-start-msg-list">
                  <div className="xhs-message-section-title">
                    <strong>关注开播提醒</strong>
                    <span>{liveStartNotifications.length} 场正在直播</span>
                  </div>
                  {liveStartNotifications.map((notice) => (
                    <div key={notice.id} className="xhs-live-start-msg-card">
                      <XhsAvatar
                        className="cp-xhs-thread-avatar"
                        src={getNotificationAvatar(notice.actorName, notice.id)}
                        name={notice.actorName}
                      />
                      <div className="xhs-live-start-msg-copy">
                        <strong>{notice.actorName} 正在直播</strong>
                        <span>{notice.text}</span>
                      </div>
                      <div className="xhs-live-start-msg-ops">
                        <button
                          type="button"
                          className="xhs-v2-ghost-btn"
                          onClick={() => handleDismissLiveStartNotice(notice.id)}
                        >
                          忽略
                        </button>
                        <button
                          type="button"
                          className="xhs-v2-primary-btn"
                          onClick={() => handleWatchLiveFromNotice(notice)}
                        >
                          进去看
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="xhs-message-section-title">
                <strong>私信</strong>
                {socialBucket.dmThreads.length + dmThreads.length > 0 ? (
                  <span>{socialBucket.dmThreads.length + dmThreads.length} 个对话</span>
                ) : null}
              </div>
              <div className="cp-xhs-thread-list">
                {socialBucket.dmThreads.length === 0 && dmThreads.length === 0 ? (
                  <div className="cp-xhs-mini-empty">暂无私信（点开任意角色或路人主页即可发起私信）</div>
                ) : null}
                {socialBucket.dmThreads.map((thread) => {
                  const peer = accountsBucket.accounts[thread.peerAccountId];
                  if (!peer) return null;
                  const lastMsg = thread.messages[thread.messages.length - 1];
                  const previewText = lastMsg
                    ? lastMsg.recalled
                      ? "撤回了一条消息"
                      : formatXhsStickerPlainPreview(lastMsg.text, lastMsg.stickerName) || "点击查看消息"
                    : "点击开始私信";
                  return (
                    <div key={thread.id} className="xhs-thread-row-wrap">
                      <button
                        type="button"
                        data-rp-target={`dm:${thread.id}`}
                        className="cp-xhs-thread-card"
                        onClick={() => setActiveDmThreadV2Id(thread.id)}
                      >
                        <XhsAvatar
                          className="cp-xhs-thread-avatar"
                          src={resolveXhsAccountAvatar(peer, characters, {
                            imageMap,
                            chatUserAvatarUrl: userIdentity?.avatarUrl,
                          })}
                          name={peer.nickname}
                        />
                        <div className="cp-xhs-thread-meta">
                          <div className="cp-xhs-thread-text">
                            <span className="cp-xhs-thread-name">{peer.nickname}</span>
                            <span className="cp-xhs-thread-preview">{previewText}</span>
                          </div>
                          <div className="cp-xhs-thread-status">
                            <time className="cp-xhs-thread-time">{formatTime(thread.updatedAt)}</time>
                            {thread.unreadCount > 0 ? (
                              <span className="cp-xhs-thread-unread-badge">{formatBadgeCount(thread.unreadCount)}</span>
                            ) : (
                              <span className="cp-xhs-thread-spacer" />
                            )}
                          </div>
                        </div>
                      </button>
                      <button
                        type="button"
                        className="xhs-thread-del-btn"
                        aria-label={`删除与 ${peer.nickname} 的私信`}
                        title="删除会话"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteTarget({
                            type: "dm_v2",
                            threadId: thread.id,
                            peerName: peer.nickname,
                            isCrossUser: isOtherUserXhsAccount(peer, ownerUserId),
                          });
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })}
                {dmThreads.map((thread, index) => (
                  <div key={thread.id} className="xhs-thread-row-wrap">
                    <button type="button" className="cp-xhs-thread-card" onClick={() => handleOpenDmThread(thread)}>
                      <XhsAvatar
                        className={`cp-xhs-thread-avatar cp-xhs-thread-avatar--tone-${(index % 6) + 1}`}
                        src={getNotificationAvatar(thread.actorName, thread.id)}
                        name={thread.actorName}
                      />
                      <div className="cp-xhs-thread-meta">
                        <div className="cp-xhs-thread-text">
                          <span className="cp-xhs-thread-name">{thread.actorName}</span>
                          <span className="cp-xhs-thread-preview">{getXhsPlainText(thread.latest.text)}</span>
                        </div>
                        <div className="cp-xhs-thread-status">
                          <time className="cp-xhs-thread-time">{formatTime(thread.latest.createdAt)}</time>
                          {thread.unreadCount > 0 ? <span className="cp-xhs-thread-unread-badge">{formatBadgeCount(thread.unreadCount)}</span> : <span className="cp-xhs-thread-spacer" />}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="xhs-thread-del-btn"
                      aria-label={`删除与 ${thread.actorName} 的私信`}
                      title="删除会话"
                      onClick={(e) => {
                        e.stopPropagation();
                        setDeleteTarget({
                          type: "dm_legacy",
                          threadId: thread.id,
                          actorName: thread.actorName,
                        });
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </section>
            )
          ) : null}

          {selectedTab === "profile" ? (
            <section className="cp-xhs-profile xhs-profile">
              <div className={`cp-xhs-profile-topbar ${profileTopbarVisible ? "is-visible" : ""}`}>
                <button type="button" onClick={requestClose} aria-label="返回桌面">
                  <ChevronLeft size={24} strokeWidth={2.4} />
                </button>
                <div>
                  <button type="button" onClick={() => setSettingsOpen(true)} aria-label="设置">
                    <MoreHorizontal size={22} strokeWidth={1.5} />
                  </button>
                </div>
              </div>
              <div className="cp-xhs-profile-hero">
                <button
                  type="button"
                  className="cp-xhs-profile-cover"
                  style={profileCoverStyle}
                  aria-label="更换主页背景图"
                  onClick={() => profileCoverFileRef.current?.click()}
                />
                <input
                  ref={profileCoverFileRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={handleProfileCoverChange}
                />
                <div className="cp-xhs-profile-main">
                  <div className="cp-xhs-profile-avatar-wrap">
                    <XhsAvatar className="cp-xhs-profile-avatar" src={userAvatar} name={state.profile.nickname} />
                  </div>
                  <div className="cp-xhs-profile-meta">
                    <button
                      type="button"
                      className="xhs-profile-switcher-trigger"
                      onClick={() => setAccountSwitcherOpen(true)}
                      aria-label="切换账号或创建小号"
                    >
                      <h3>{state.profile.nickname}<ChevronDown size={16} strokeWidth={2.3} /></h3>
                      {activeUserAccount?.kind === "user_alt" ? (
                        <em className="xhs-profile-alt-tag">小号</em>
                      ) : activeUserAccount?.kind === "character_alt" ? (
                        <em className="xhs-profile-alt-tag">马甲</em>
                      ) : null}
                    </button>
                    <span>小红书号：{state.profile.handle}</span>
                    <span>IP 属地：{state.profile.ipLocation}</span>
                  </div>
                </div>
                <div className="cp-xhs-profile-bio">
                  <p>{state.profile.signature}</p>
                  <XhsGenderPill gender={state.profile.gender || "♀"} />
                </div>
                <div className="cp-xhs-profile-actions">
                  <div className="cp-xhs-profile-stats">
                    <button type="button" data-rp-target="social:following" className="xhs-v3-stat-btn" onClick={() => setSocialGraphTab("following")}>
                      <strong>{formatCount(profileStats.followingCount)}</strong><span>关注</span>
                    </button>
                    <button type="button" className="xhs-v3-stat-btn" onClick={() => setSocialGraphTab("followers")}>
                      <strong>{formatCount(profileStats.followerCount)}</strong><span>粉丝</span>
                    </button>
                    <div><strong>{formatCount(profileStats.likedAndSavedCount)}</strong><span>获赞与收藏</span></div>
                  </div>
                  <button
                    type="button"
                    className="cp-xhs-profile-edit"
                    onClick={() => {
                      setProfileDraft({
                        ...state.profile,
                        avatarAssetId: activeUserAccount?.avatarAssetId ?? state.profile.avatarAssetId,
                        coverImageAssetId: activeUserAccount?.coverImageAssetId ?? state.profile.coverImageAssetId,
                      });
                      setProfileOpen(true);
                    }}
                  >
                    编辑资料
                  </button>
                  <button type="button" className="cp-xhs-profile-settings" aria-label="Profile settings" onClick={() => setSettingsOpen(true)}>
                    <MoreHorizontal size={22} strokeWidth={1.5} />
                  </button>
                </div>
                <div className="cp-xhs-profile-tools">
                  {walletMode !== "hidden" ? (
                    <button
                      type="button"
                      className="xhs-profile-tool-btn"
                      onClick={() => setWalletModalTab(walletMode === "readonly" ? "ledger" : "recharge")}
                    >
                      <strong>{walletMode === "readonly" ? "薯币钱包（只读）" : "薯币钱包"}</strong>
                      <span>Lv.{economyBucket.wealthLevel} · {economyBucket.coins}币</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      data-rp-target="social:blocked"
                      className="xhs-profile-tool-btn"
                      onClick={() => setSocialGraphTab("blocked")}
                    >
                      <strong>黑名单管理</strong>
                      <span>{(socialBucket.blockedAccountIds ?? []).length} 个已拉黑</span>
                    </button>
                  )}
                  <button type="button" className="xhs-profile-tool-btn" onClick={() => setAccountSwitcherOpen(true)}>
                    <strong>{isCharacterPerspective ? "大号 / 马甲" : "多号切换"}</strong>
                    <span>{userAccounts.length} 个账号</span>
                  </button>
                  {!embedded ? (
                    <button type="button" className="xhs-profile-tool-btn" onClick={() => setWorldviewOpen(true)}>
                      <strong>世界观生态</strong>
                      <span>{coreBucket.worldview.mode === "custom" ? coreBucket.worldview.customWorld.name : "默认现实"}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="xhs-profile-tool-btn"
                      onClick={() => {
                        setFanGroupInitialId(null);
                        setFanGroupsOpen(true);
                      }}
                    >
                      <strong>粉丝群</strong>
                      <span>{socialBucket.fanGroups.length} 个群聊</span>
                    </button>
                  )}
                  <button type="button" className="xhs-profile-tool-btn" onClick={() => setCharacterCircleOpen(true)}>
                    <strong>搜号 / 角色圈</strong>
                    <span>按需探索 TA</span>
                  </button>
                </div>
              </div>
              <div className="cp-xhs-profile-content">
                <div className="cp-xhs-profile-tabs">
                  {PROFILE_TABS.map(tab => (
                    <button
                      key={tab.id}
                      type="button"
                      className={profileTab === tab.id ? "is-active" : ""}
                      onClick={() => setProfileTab(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="xhs-profile-tab-search-btn"
                    onClick={() => openSearchOverlay()}
                    aria-label="搜索小红书内容"
                  >
                    <Search size={19} strokeWidth={1.7} />
                  </button>
                </div>
                {renderWaterfall(profileColumns)}
              </div>
            </section>
          ) : null}
        </div>
        )}
      </main>

      {!selectedNote && !isMessageSubpage ? <nav className="cp-xhs-tabbar xhs-tabbar" aria-label="小红书导航">
        {TABS.map((tab) => {
          if (tab.id === "publish") {
            return (
              <button key={tab.id} type="button" className="cp-xhs-tab-publish" onClick={() => setComposeOpen(true)} aria-label="发布">
                <div className="cp-xhs-tab-publish-inner"><Plus size={20} strokeWidth={3} /></div>
              </button>
            );
          }
          const active = selectedTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-rp-target={`xhs:tab:${tab.id}`}
              className={`cp-xhs-tab ${active ? "is-active" : ""}`}
              onClick={() => setSelectedTab(tab.id)}
            >
              <div className="cp-xhs-tab-inner">
                <span>{tab.label}</span>
                {tab.id === "messages" && unreadCount > 0 ? (
                  <span className="cp-xhs-tab-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>
                ) : null}
              </div>
            </button>
          );
        })}
      </nav> : null}

      {composeOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setComposeOpen(false)}>
          <section className={`xhs-publish-sheet ${composeMode === "video" ? "is-video-mode" : ""}`} onClick={event => event.stopPropagation()}>
            <header>
              <div className="xhs-v2-sheet-title-wrap">
                <strong>{composeMode === "video" ? "发布视频笔记" : "发布新笔记"}</strong>
              </div>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setComposeOpen(false)} aria-label="关闭">×</button>
            </header>
            <div className="xhs-publish-mode-bar" role="tablist" aria-label="笔记类型">
              <button
                type="button"
                role="tab"
                aria-selected={composeMode === "post"}
                className={composeMode === "post" ? "is-active" : ""}
                onClick={() => setComposeMode("post")}
              >
                图文笔记
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={composeMode === "video"}
                className={composeMode === "video" ? "is-active" : ""}
                onClick={() => setComposeMode("video")}
              >
                视频笔记
              </button>
            </div>
            <div className="xhs-publish-content">
              {composeMode === "post" ? (
                <div className="xhs-publish-left">
                  {((draft.images && draft.images.length > 0) || draft.image?.dataUrl) ? (
                    <div className="xhs-publish-multi-images">
                      <div className="xhs-publish-images-grid">
                        {(draft.images || [draft.image!]).map((img, idx) => (
                          <div key={img.assetId || idx} className="xhs-publish-grid-item">
                            <img src={img.dataUrl} alt={`Preview ${idx + 1}`} />
                            <button
                              type="button"
                              className="xhs-publish-img-remove"
                              onClick={() => {
                                setDraft((prev) => {
                                  const list = (prev.images || [prev.image!]).filter((_, i) => i !== idx);
                                  return {
                                    ...prev,
                                    image: list[0] || {},
                                    images: list.length > 0 ? list : undefined,
                                  };
                                });
                              }}
                              aria-label="删除图片"
                            >
                              ×
                            </button>
                          </div>
                        ))}
                        <button
                          type="button"
                          className="xhs-publish-grid-add"
                          onClick={() => fileRef.current?.click()}
                          aria-label="继续添加图片"
                        >
                          <Plus size={24} />
                          <span>添加</span>
                        </button>
                      </div>
                      <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={handleImageChange} />
                      <button
                        type="button"
                        className="xhs-upload-change-btn"
                        onClick={() => setDraft(prev => ({ ...prev, image: {}, images: undefined }))}
                      >
                        清空所有图片
                      </button>
                    </div>
                  ) : draft.image?.description === undefined ? (
                    <div className="xhs-image-upload-area">
                      <div className="xhs-publish-placeholder">
                        <ImagePlus size={42} strokeWidth={1.5} color="#bbb" />
                        <div className="xhs-placeholder-actions">
                          <button type="button" onClick={() => fileRef.current?.click()}>上传图片 (支持多张)</button>
                          <button type="button" onClick={() => setDraft(prev => ({ ...prev, image: { ...prev.image, description: "" } }))}>描述图片</button>
                        </div>
                      </div>
                      <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={handleImageChange} />
                    </div>
                  ) : (
                    <>
                      <div className="xhs-image-upload-area is-text-mode">
                        <div className="xhs-text-image-preview">
                          {draft.image.description?.trim() || "在此区域下方输入描述\n即可生成文字图片"}
                        </div>
                      </div>
                      <div className="xhs-publish-field">
                        <label>文字图片内容</label>
                        <textarea
                          placeholder="输入文字描述..."
                          value={draft.image.description || ""}
                          onChange={event => setDraft(prev => ({ ...prev, image: { ...prev.image, description: event.target.value } }))}
                          autoFocus
                        />
                      </div>
                      <button type="button" className="xhs-upload-change-btn" onClick={() => setDraft(prev => ({ ...prev, image: {} }))}>
                        取消并重新选择
                      </button>
                    </>
                  )}
                </div>
              ) : (
                <div className="xhs-publish-video-col">
                  <XhsVideoComposeEditor
                    ownerUserId={ownerUserId}
                    activeUserAccountId={coreBucket.activeUserAccountId}
                    authorName={state.profile.nickname || "我"}
                    authorAvatar={userAvatar}
                    title={draft.title}
                    body={draft.body}
                    tags={tagInput.split(/[,，、#\s]+/).filter(Boolean)}
                    value={videoDraft}
                    onChange={setVideoDraft}
                    onApplyAiMetadata={(meta) => {
                      setDraft(prev => ({
                        ...prev,
                        title: meta.title || prev.title,
                        body: meta.body || prev.body,
                      }));
                      if (meta.tags && meta.tags.length > 0) {
                        setTagInput(meta.tags.join(" "));
                      }
                    }}
                    onCoverAssetCreated={(assetId, previewUrl) => {
                      setImageMap(prev => ({ ...prev, [assetId]: previewUrl }));
                    }}
                    onNotice={onNotice}
                  />
                </div>
              )}
              <div className="xhs-publish-right">
                <input
                  className="xhs-publish-title-input"
                  placeholder={composeMode === "video" ? "填写视频标题..." : "填写标题会有更多赞哦~"}
                  value={draft.title}
                  onChange={event => setDraft(prev => ({ ...prev, title: event.target.value }))}
                />
                <textarea
                  className="xhs-publish-body-input"
                  placeholder={composeMode === "video" ? "补充视频配文简介（可选）..." : "添加正文，和大家分享你的见闻..."}
                  value={draft.body}
                  onChange={event => setDraft(prev => ({ ...prev, body: event.target.value }))}
                />
                <div className="xhs-publish-tag-input">
                  <span>#</span>
                  <input
                    value={tagInput}
                    onChange={event => setTagInput(event.target.value)}
                    placeholder="添加标签，用空格或逗号分隔"
                  />
                </div>
                <button
                  type="button"
                  className="xhs-publish-perm-row"
                  onClick={() => setComposePermSheetOpen(true)}
                >
                  <div className="xhs-publish-perm-left">
                    <Shield size={14} />
                    <span>可见与评论权限</span>
                  </div>
                  <div className="xhs-publish-perm-right">
                    <em>{formatNoteVisibilityLabel(draftVisibility)}</em>
                    <span>·</span>
                    <em>{formatNoteCommentPermissionLabel(draftCommentPermission)}</em>
                    <ChevronRight size={14} />
                  </div>
                </button>
                <div className="xhs-publish-actions">
                  <button
                    type="button"
                    className="xhs-publish-submit-btn"
                    onClick={handlePublish}
                    disabled={
                      composeMode === "video"
                        ? !draft.title.trim() && !draft.body.trim() && !videoDraft.scenes.some(s => s.visualDesc.trim() || s.subtitle.trim())
                        : !draft.title.trim() && !draft.body.trim()
                    }
                  >
                    <Send size={18} />
                    {composeMode === "video" ? "发布视频笔记" : "发布笔记"}
                  </button>
                </div>
              </div>
            </div>
          </section>
        </div>
      ) : null}

      {settingsOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setSettingsOpen(false)}>
          <section
            className="xhs-profile-edit-sheet xhs-settings-edit-sheet"
            onClick={event => event.stopPropagation()}
          >
            <header className="xhs-profile-edit-header">
              <strong>小红书设置</strong>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setSettingsOpen(false)} aria-label="关闭">×</button>
            </header>

            <div className="xhs-profile-edit-body">
              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">INTERACTION <em>定时自动活跃与互动概率</em></span>
                <button
                  type="button"
                  className="xhs-interaction-entry-card"
                  onClick={() => {
                    setSettingsOpen(false);
                    setInteractionSettingsOpen(true);
                  }}
                >
                  <span className="xhs-interaction-entry-icon" aria-hidden="true">
                    <Sparkles size={16} />
                  </span>
                  <div className="xhs-interaction-entry-copy">
                    <strong>小红书互动设置</strong>
                    <span>定时发帖 · 自动刷帖 · 6 项概率 · 立即发帖</span>
                  </div>
                  <div className="xhs-interaction-entry-right">
                    <em className={worldConfig.autoActivity?.enabled ? "is-on" : ""}>
                      {worldConfig.autoActivity?.enabled ? "已开启" : "已关闭"}
                    </em>
                    <ChevronRight size={15} />
                  </div>
                </button>
                <div className="xhs-settings-prob-row">
                  <div className="xhs-settings-prob-copy">
                    <strong>手动发帖触发角色概率</strong>
                    <span>你主动发布笔记后，通知参与角色赶来互动的概率</span>
                  </div>
                  <div className="xhs-settings-prob-input-wrap">
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={settingsDraft.sendToCharacterProbability}
                      aria-label="手动发帖触发角色概率（百分比）"
                      onChange={event => setSettingsDraft(prev => ({ ...prev, sendToCharacterProbability: Number(event.target.value) }))}
                    />
                    <span>%</span>
                  </div>
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">TRANSLATION <em>双语翻译</em></span>
                <div className="xhs-settings-toggle-list">
                  <div className="xhs-settings-toggle-row">
                    <div>
                      <strong>双语翻译</strong>
                      <span>角色内容</span>
                    </div>
                    <Toggle
                      checked={settingsDraft.bilingualTranslationEnabled}
                      onChange={checked => setSettingsDraft(prev => ({ ...prev, bilingualTranslationEnabled: checked }))}
                    />
                  </div>
                  <div className="xhs-settings-toggle-row">
                    <div>
                      <strong>折叠翻译</strong>
                      <span>默认收起</span>
                    </div>
                    <Toggle
                      checked={settingsDraft.collapseBilingualTranslation}
                      onChange={checked => setSettingsDraft(prev => ({ ...prev, collapseBilingualTranslation: checked }))}
                    />
                  </div>
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <div className="xhs-world-whitelist-head">
                  <span className="xhs-profile-edit-section-title">
                    WORLD CAST <em>参与此世界的角色（{worldConfig.name}）</em>
                  </span>
                  {characters.length > 0 ? (
                    <div className="xhs-world-whitelist-ops">
                      <button
                        type="button"
                        onClick={() => {
                          const updated = setAllCharactersParticipationInXhsWorld(
                            worldConfig.worldviewId,
                            characters.map(c => c.id),
                            true,
                          );
                          setWorldConfig(updated);
                          syncV2BucketsFromStorage(ownerUserId);
                        }}
                      >
                        全选
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const updated = setAllCharactersParticipationInXhsWorld(
                            worldConfig.worldviewId,
                            characters.map(c => c.id),
                            false,
                          );
                          setWorldConfig(updated);
                          syncV2BucketsFromStorage(ownerUserId);
                        }}
                      >
                        清空
                      </button>
                    </div>
                  ) : null}
                </div>
                <p className="xhs-world-whitelist-hint">
                  取消勾选的角色（如古风/修仙角色）将不会出现在当前世界的搜号、广场、评论、直播或自动活跃中；不同世界观可独立配置，新角色默认参与。
                </p>
                <div className="xhs-settings-edit-participants">
                  {characters.length === 0 ? (
                    <span className="xhs-settings-edit-participants-empty">暂无角色</span>
                  ) : (
                    characters.map((character) => {
                      const participating = !worldConfig.excludedCharacterIds.includes(character.id);
                      return (
                        <button
                          key={character.id}
                          type="button"
                          className={participating ? "is-selected" : ""}
                          onClick={() => {
                            const updated = setCharacterParticipationInXhsWorld(
                              worldConfig.worldviewId,
                              character.id,
                              !participating,
                            );
                            setWorldConfig(updated);
                            syncV2BucketsFromStorage(ownerUserId);
                          }}
                        >
                          <span>{character.avatar ? <img src={character.avatar} alt="" /> : character.name.slice(0, 1)}</span>
                          <em>{character.name}</em>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">PARTICIPANTS <em>主动互动角色（发帖/刷新响应）</em></span>
                <div className="xhs-settings-edit-participants">
                  {characters.filter(c => !worldConfig.excludedCharacterIds.includes(c.id)).length === 0 ? (
                    <span className="xhs-settings-edit-participants-empty">当前世界暂无参与角色</span>
                  ) : (
                    characters
                      .filter(c => !worldConfig.excludedCharacterIds.includes(c.id))
                      .map((character) => {
                        const selected = settingsDraft.participantCharacterIds.includes(character.id);
                        return (
                          <button
                            key={character.id}
                            type="button"
                            className={selected ? "is-selected" : ""}
                            onClick={() => setSettingsDraft(prev => ({
                              ...prev,
                              participantCharacterIds: selected
                                ? prev.participantCharacterIds.filter(id => id !== character.id)
                                : [...prev.participantCharacterIds, character.id],
                            }))}
                          >
                            <span>{character.avatar ? <img src={character.avatar} alt="" /> : character.name.slice(0, 1)}</span>
                            <em>{character.name}</em>
                          </button>
                        );
                      })
                  )}
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">PROMPTS <em>提示词</em></span>
                {[
                  { key: "npcIdentityGuardPrompt", label: "NPC身份保护", value: settingsDraft.npcIdentityGuardPrompt ?? DEFAULT_XIAOHONGSHU_SETTINGS.npcIdentityGuardPrompt, onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcIdentityGuardPrompt: v })) },
                  { key: "npcFeedPrompt", label: "帖子生成", value: settingsDraft.npcFeedPrompt, onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcFeedPrompt: v })) },
                  { key: "npcUserPostReactionPrompt", label: "评论用户帖子", value: settingsDraft.npcUserPostReactionPrompt, onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcUserPostReactionPrompt: v })) },
                  { key: "npcCommentReplyPrompt", label: "回复用户评论", value: settingsDraft.npcCommentReplyPrompt, onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcCommentReplyPrompt: v })) },
                  { key: "npcMoreCommentsPrompt", label: "加载更多评论", value: settingsDraft.npcMoreCommentsPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcMoreCommentsPrompt: v })) },
                  { key: "npcDmReplyPrompt", label: "回复私信（含表情包协议）", value: settingsDraft.npcDmReplyPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcDmReplyPrompt: v })) },
                  { key: "npcHotTrendsPrompt", label: "实时热搜生成", value: settingsDraft.npcHotTrendsPrompt ?? DEFAULT_XIAOHONGSHU_SETTINGS.npcHotTrendsPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcHotTrendsPrompt: v })) },
                  { key: "npcTrendNotesPrompt", label: "热搜话题与文字视频", value: settingsDraft.npcTrendNotesPrompt ?? DEFAULT_XIAOHONGSHU_SETTINGS.npcTrendNotesPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcTrendNotesPrompt: v })) },
                  { key: "npcProfileGenPrompt", label: "路人主页懒加载（含粉丝群门槛）", value: settingsDraft.npcProfileGenPrompt ?? DEFAULT_XIAOHONGSHU_SETTINGS.npcProfileGenPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcProfileGenPrompt: v })) },
                  { key: "npcFanGroupPrompt", label: "粉丝群多方群聊（含表情包协议）", value: settingsDraft.npcFanGroupPrompt ?? DEFAULT_XIAOHONGSHU_SETTINGS.npcFanGroupPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcFanGroupPrompt: v })) },
                  { key: "npcLivePlazaPrompt", label: "实时直播广场编排", value: settingsDraft.npcLivePlazaPrompt ?? DEFAULT_XIAOHONGSHU_SETTINGS.npcLivePlazaPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcLivePlazaPrompt: v })) },
                  { key: "npcLiveDanmakuPrompt", label: "直播间批式弹幕导演", value: settingsDraft.npcLiveDanmakuPrompt ?? DEFAULT_XIAOHONGSHU_SETTINGS.npcLiveDanmakuPrompt ?? "", onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, npcLiveDanmakuPrompt: v })) },
                  { key: "bilingualTranslationPrompt", label: "双语翻译", value: settingsDraft.bilingualTranslationPrompt || DEFAULT_XIAOHONGSHU_BILINGUAL_PROMPT, onChange: (v: string) => setSettingsDraft(prev => ({ ...prev, bilingualTranslationPrompt: v })) },
                ].map(({ key, label, value, onChange }) => {
                  const isOpen = expandedPrompts.has(key);
                  return (
                    <div
                      key={key}
                      className={`xhs-settings-edit-prompt${isOpen ? " is-open" : ""}`}
                    >
                      <button
                        type="button"
                        className="xhs-settings-edit-prompt-head"
                        onClick={() => setExpandedPrompts(prev => {
                          const next = new Set(prev);
                          if (next.has(key)) next.delete(key);
                          else next.add(key);
                          return next;
                        })}
                      >
                        <span>{label}</span>
                        <ChevronDown size={15} strokeWidth={2} />
                      </button>
                      {isOpen ? (
                        <textarea
                          className="xhs-profile-edit-pill xhs-settings-edit-prompt-textarea"
                          value={value}
                          onChange={event => onChange(event.target.value)}
                        />
                      ) : null}
                    </div>
                  );
                })}
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">WORLDVIEW & ACCOUNTS <em>生态与账号</em></span>
                <div className="xhs-v2-settings-quick-row">
                  <button
                    type="button"
                    className="xhs-v2-ghost-btn"
                    onClick={() => {
                      setSettingsOpen(false);
                      setWorldviewOpen(true);
                    }}
                  >
                    <Globe2 size={14} />
                    世界观：{coreBucket.worldview.mode === "custom" ? coreBucket.worldview.customWorld.name : "默认"}
                  </button>
                  <button
                    type="button"
                    className="xhs-v2-ghost-btn"
                    onClick={() => {
                      setSettingsOpen(false);
                      setAccountSwitcherOpen(true);
                    }}
                  >
                    <Users size={14} />
                    切换/管理小号
                  </button>
                </div>
                <button
                  type="button"
                  className="xhs-v2-ghost-btn"
                  style={{ marginTop: 8 }}
                  onClick={() => {
                    setSettingsOpen(false);
                    setSocialGraphTab("blocked");
                  }}
                >
                  <ShieldBan size={14} />
                  黑名单管理（{(socialBucket.blockedAccountIds ?? []).length}）
                </button>
              </div>

              <div className="xhs-profile-edit-field">
                <div className={`xhs-settings-edit-prompt${advancedDebugOpen ? " is-open" : ""}`}>
                  <button
                    type="button"
                    className="xhs-settings-edit-prompt-head"
                    onClick={() => setAdvancedDebugOpen(prev => !prev)}
                  >
                    <span>高级 / 调试选项</span>
                    <ChevronDown size={15} strokeWidth={2} />
                  </button>
                  {advancedDebugOpen ? (
                    <div className="xhs-v2-debug-settings-box">
                      <div className="xhs-settings-toggle-row">
                        <div>
                          <strong>显示角色隐藏马甲标记（调试用）</strong>
                          <span>默认关闭，开启后仅在角色圈与主页透视隐藏马甲归属</span>
                        </div>
                        <Toggle
                          checked={coreBucket.debug.revealHiddenMasksInDebug}
                          onChange={(checked) => {
                            const updated = setXhsDebugRevealMasks(ownerUserId, checked);
                            setCoreBucket(updated);
                          }}
                        />
                      </div>
                      <button
                        type="button"
                        className="xhs-v2-ghost-btn"
                        style={{ marginTop: 8 }}
                        onClick={() => {
                          const res = repairAndRemigrateXhsLegacyData(ownerUserId);
                          syncV2BucketsFromStorage(ownerUserId);
                          const parts: string[] = [];
                          if (res.recoveredAccounts > 0) parts.push(`找回账号 ${res.recoveredAccounts} 个`);
                          if (res.recoveredCharacters > 0) parts.push(`恢复角色档案 ${res.recoveredCharacters} 位`);
                          if (res.recoveredNotes > 0) parts.push(`补回笔记 ${res.recoveredNotes} 篇`);
                          if (res.repairedCores > 0 || res.syncedUserAccounts) parts.push("已同步当前世界账号指针");
                          onNotice?.(
                            parts.length > 0
                              ? `无损补迁移完成：${parts.join("，")}`
                              : "扫描完成：当前世界账号与角色档案均已完整，无需补迁",
                          );
                        }}
                      >
                        <RotateCw size={14} />
                        从旧存档无损补迁移并修复账号/角色
                      </button>
                      <button
                        type="button"
                        className="xhs-v2-ghost-btn"
                        style={{ marginTop: 8 }}
                        onClick={() => {
                          const res = cleanupDuplicateCharacterCloneNpcs(ownerUserId);
                          syncV2BucketsFromStorage(ownerUserId);
                          if (!res.changed) {
                            onNotice?.("扫描完成，未发现同名角色重复克隆 NPC");
                            return;
                          }
                          const parts: string[] = [];
                          if (res.removedAccountCount > 0) {
                            parts.push(`清理 ${res.removedAccountCount} 个重复克隆 NPC`);
                          }
                          if (res.mergedFollowCount > 0) {
                            parts.push(`合并关注/粉丝 ${res.mergedFollowCount} 条`);
                          }
                          if (res.removedNoteCount > 0) {
                            parts.push(`清理遗留笔记 ${res.removedNoteCount} 篇`);
                          }
                          if (res.removedFanGroupCount > 0) {
                            parts.push(`清理不合门槛粉丝群 ${res.removedFanGroupCount} 个`);
                          }
                          onNotice?.(`清理完成：${parts.join("，")}`);
                        }}
                      >
                        <RotateCw size={14} />
                        扫描并清理重复克隆 NPC
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            <footer className="xhs-profile-edit-footer">
              <button
                type="button"
                className="xhs-profile-edit-footer-cancel"
                onClick={handleResetSettingsDraft}
              >
                恢复默认
              </button>
              <button
                type="button"
                className="xhs-profile-edit-footer-save"
                onClick={handleSaveSettings}
              >
                保存设置
              </button>
            </footer>
          </section>
        </div>
      ) : null}

      {profileOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setProfileOpen(false)}>
          <section className="xhs-profile-edit-sheet" onClick={event => event.stopPropagation()}>
            <header className="xhs-profile-edit-header">
              <strong>编辑资料</strong>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setProfileOpen(false)} aria-label="关闭">×</button>
            </header>

            <div className="xhs-profile-edit-body">
              <div className="xhs-profile-edit-media-row">
                <button
                  type="button"
                  className="xhs-onboarding-avatar-btn"
                  onClick={() => profileAvatarFileRef.current?.click()}
                  aria-label="上传头像"
                >
                  <img
                    src={
                      (profileDraft.avatarAssetId && imageMap[profileDraft.avatarAssetId])
                      || profileDraft.avatar
                      || userAvatar
                    }
                    alt=""
                  />
                  <span className="xhs-onboarding-avatar-badge">
                    <ImagePlus size={13} />
                  </span>
                </button>
                <input
                  ref={profileAvatarFileRef}
                  type="file"
                  accept="image/*"
                  hidden
                  onChange={handleProfileAvatarUpload}
                />
                <div className="xhs-profile-edit-media-ops">
                  <strong>头像与主页封面</strong>
                  <span>支持从本地相册上传照片，自动压缩并持久保存</span>
                  <div className="xhs-profile-edit-media-btns">
                    <button
                      type="button"
                      className="xhs-v2-ghost-btn"
                      onClick={() => profileAvatarFileRef.current?.click()}
                    >
                      更换头像
                    </button>
                    <button
                      type="button"
                      className="xhs-v2-ghost-btn"
                      onClick={() => profileCoverFileRef.current?.click()}
                    >
                      更换封面图
                    </button>
                  </div>
                </div>
              </div>

              <div className="xhs-profile-edit-row-2">
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">NICKNAME <em>昵称</em></span>
                  <input
                    className="xhs-profile-edit-pill"
                    value={profileDraft.nickname}
                    placeholder="给自己起个名字"
                    onChange={event => setProfileDraft(prev => ({ ...prev, nickname: event.target.value }))}
                  />
                </div>
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">ID <em>小红书号</em></span>
                  <input
                    className="xhs-profile-edit-pill"
                    value={profileDraft.handle}
                    placeholder="未设置"
                    onChange={event => setProfileDraft(prev => ({ ...prev, handle: event.target.value }))}
                  />
                </div>
              </div>

              <div className="xhs-profile-edit-row-2">
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">GENDER <em>性别</em></span>
                  <div className="xhs-profile-edit-gender">
                    <button
                      type="button"
                      className={`is-female ${resolveXhsGenderKind(profileDraft.gender) === "female" ? "is-active" : ""}`}
                      onClick={() => setProfileDraft(prev => ({ ...prev, gender: "♀" }))}
                      aria-label="女"
                    >
                      <XhsGenderIcon gender="female" size={15} />
                    </button>
                    <button
                      type="button"
                      className={`is-male ${resolveXhsGenderKind(profileDraft.gender) === "male" ? "is-active" : ""}`}
                      onClick={() => setProfileDraft(prev => ({ ...prev, gender: "♂" }))}
                      aria-label="男"
                    >
                      <XhsGenderIcon gender="male" size={15} />
                    </button>
                  </div>
                </div>
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">IP LOCATION <em>属地</em></span>
                  <input
                    className="xhs-profile-edit-pill"
                    value={profileDraft.ipLocation}
                    placeholder="北京"
                    onChange={event => setProfileDraft(prev => ({ ...prev, ipLocation: event.target.value }))}
                  />
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">SIGNATURE <em>签名</em></span>
                <textarea
                  className="xhs-profile-edit-pill xhs-profile-edit-bio"
                  value={profileDraft.signature}
                  placeholder="说点什么..."
                  onChange={event => setProfileDraft(prev => ({ ...prev, signature: event.target.value }))}
                />
              </div>

            </div>
            <footer className="xhs-profile-edit-footer">
              <button
                type="button"
                className="xhs-profile-edit-footer-cancel"
                onClick={() => setProfileOpen(false)}
              >
                关闭
              </button>
              <button
                type="button"
                className="xhs-profile-edit-footer-save"
                onClick={handleSaveProfile}
              >
                保存
              </button>
            </footer>
          </section>
        </div>
      ) : null}

      {deleteTarget ? (
        <div className="xhs-modal-backdrop" onClick={() => setDeleteTarget(null)}>
          <section className="xhs-confirm-sheet" onClick={event => event.stopPropagation()} role="dialog" aria-modal="true" aria-label="确认删除">
            <header>
              <strong>
                {deleteTarget.type === "note"
                  ? "删除这篇笔记？"
                  : deleteTarget.type === "comment"
                    ? "删除这条评论？"
                    : deleteTarget.type === "dm_v2"
                      ? `删除与「${deleteTarget.peerName}」的私信？`
                      : `删除与「${deleteTarget.actorName}」的私信？`}
              </strong>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setDeleteTarget(null)} aria-label="关闭">×</button>
            </header>
            <p>
              {deleteTarget.type === "note"
                ? `将删除《${deleteTarget.title}》，相关评论、消息和短期记忆事件也会一并清理。`
                : deleteTarget.type === "comment"
                  ? `将删除 ${deleteTarget.comment.authorName} 在《${deleteTarget.noteTitle}》下的评论，相关短期记忆事件也会一并清理。`
                  : deleteTarget.type === "dm_v2" && deleteTarget.isCrossUser
                    ? "仅会清空并从你的私信列表移除该会话，不会影响对方侧的历史记录。"
                    : "将清空当前聊天记录并从私信列表移除该会话。"}
            </p>
            {deleteTarget.type === "comment" ? (
              <blockquote>{deleteTarget.comment.text}</blockquote>
            ) : null}
            <div className="xhs-confirm-actions">
              <button type="button" onClick={() => setDeleteTarget(null)}>取消</button>
              <button type="button" className="xhs-confirm-delete-btn" onClick={handleConfirmDelete}>确认删除</button>
            </div>
          </section>
        </div>
      ) : null}

      {composePermSheetOpen ? (
        <XhsNotePermissionSheet
          ownerUserId={ownerUserId}
          characters={characters}
          imageMap={imageMap}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          initialVisibility={draftVisibility}
          initialCommentPermission={draftCommentPermission}
          title="发布权限设置"
          onSave={({ visibility, commentPermission }) => {
            setDraftVisibility(visibility);
            setDraftCommentPermission(commentPermission);
            setComposePermSheetOpen(false);
          }}
          onClose={() => setComposePermSheetOpen(false)}
        />
      ) : null}

      {managingNote ? (
        <XhsNotePermissionSheet
          ownerUserId={ownerUserId}
          characters={characters}
          imageMap={imageMap}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          initialVisibility={managingNote.visibility}
          initialCommentPermission={managingNote.commentPermission}
          showDeleteAction={true}
          title="笔记权限与管理"
          onSave={({ visibility, commentPermission }) => {
            const res = externalPerspective
              ? updateNotePermissionsForPerspective(effectivePerspective, managingNote.id, {
                  visibility,
                  commentPermission,
                })
              : updateXhsNotePermissionsV2(ownerUserId, managingNote.id, {
                  visibility,
                  commentPermission,
                });
            setNoteManageTargetId(null);
            if (!res.ok) {
              onNotice?.(res.error || "更新权限失败");
              return;
            }
            syncV2BucketsFromStorage(ownerUserId);
            const permSummary = `${formatNoteVisibilityLabel(visibility)} · ${formatNoteCommentPermissionLabel(commentPermission)}`;
            onProxyAction?.({
              kind: "update_note_permissions",
              noteId: managingNote.id,
              title: managingNote.title || "无题",
              summary: permSummary,
            });
            onNotice?.(`已更新权限：${permSummary}`);
          }}
          onRequestDelete={() => {
            const target = managingNote;
            setNoteManageTargetId(null);
            requestDeleteNote(target);
          }}
          onClose={() => setNoteManageTargetId(null)}
        />
      ) : null}

      {pendingFeedAction ? (
        <div className="xhs-modal-backdrop" onClick={() => setPendingFeedAction(null)}>
          <section className="xhs-confirm-sheet" onClick={event => event.stopPropagation()} role="dialog" aria-modal="true" aria-label={pendingFeedAction === "refresh" ? "确认刷新" : "确认清空内容流"}>
            <header>
              <strong>{pendingFeedAction === "refresh" ? "新增一批小红书内容？" : "清空首页、附近和视频内容？"}</strong>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setPendingFeedAction(null)} aria-label="关闭">×</button>
            </header>
            <p>
              {pendingFeedAction === "refresh"
                ? "将生成一批新的首页与视频内容，已有内容会保留，旧内容不会回传给本次生成链路。"
                : "将清空首页推荐、附近和视频页当前可见内容；消息、私信、用户主页和互动记录会保留。"}
            </p>
            <div className="xhs-confirm-actions">
              <button type="button" onClick={() => setPendingFeedAction(null)}>取消</button>
              <button
                type="button"
                className={pendingFeedAction === "clear" ? "xhs-confirm-delete-btn" : "xhs-confirm-primary-btn"}
                onClick={() => void handleConfirmFeedAction()}
              >
                {pendingFeedAction === "refresh" ? "确认新增" : "确认清空"}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {worldviewOpen ? (
        <XhsWorldviewModal
          ownerUserId={ownerUserId}
          worldview={coreBucket.worldview}
          onChange={() => syncV2BucketsFromStorage(ownerUserId)}
          onClose={() => setWorldviewOpen(false)}
          onNotice={onNotice}
        />
      ) : null}

      {accountSwitcherOpen ? (
        <XhsAccountSwitcherModal
          ownerUserId={ownerUserId}
          perspective={externalPerspective}
          allowCreateAlt={!isCharacterPerspective && !isReverseEmbedded}
          userAccounts={userAccounts}
          activeAccountId={currentViewerAccountId}
          imageMap={imageMap}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          onAvatarAssetCreated={(assetId, previewUrl) => {
            setImageMap(prev => ({ ...prev, [assetId]: previewUrl }));
          }}
          onUpdated={() => syncV2BucketsFromStorage(ownerUserId)}
          onClose={() => setAccountSwitcherOpen(false)}
          onNotice={onNotice}
        />
      ) : null}

      {characterCircleOpen ? (
        <XhsCharacterCircleModal
          ownerUserId={ownerUserId}
          characters={characters}
          accountsBucket={accountsBucket}
          imageMap={imageMap}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          debugRevealMasks={coreBucket.debug.revealHiddenMasksInDebug}
          onOpenAccountProfile={(account) => {
            setCharacterCircleOpen(false);
            setViewingAccountId(account.id);
          }}
          onDataChanged={() => syncV2BucketsFromStorage(ownerUserId)}
          onClose={() => setCharacterCircleOpen(false)}
          onNotice={onNotice}
        />
      ) : null}

      {searchPageOpen ? (
        <XhsSearchPage
          ownerUserId={ownerUserId}
          contentBucket={contentBucket}
          characters={characters}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          initialQuery={searchInitialQuery}
          initialTrend={searchInitialTrend}
          initialTopicTag={searchInitialTopicTag}
          getNoteAvatar={note => getNoteAvatar(note)}
          imageMap={imageMap}
          onOpenNote={(noteId) => {
            setSearchPageOpen(false);
            openNote(noteId);
          }}
          onOpenAccount={(account) => {
            setViewingAccountId(account.id);
          }}
          onOpenCharacterCircle={() => {
            setSearchPageOpen(false);
            setCharacterCircleOpen(true);
          }}
          onOpenComposeWithTag={(tag) => {
            setSearchPageOpen(false);
            setTagInput(tag);
            setComposeOpen(true);
          }}
          onDataChanged={() => syncV2BucketsFromStorage(ownerUserId)}
          onClose={() => setSearchPageOpen(false)}
          onNotice={onNotice}
        />
      ) : null}

      {fanGroupsOpen && activeUserAccount ? (
        <XhsFanGroupSheet
          ownerUserId={ownerUserId}
          perspective={externalPerspective}
          socialBucket={socialBucket}
          accountsBucket={accountsBucket}
          activeUserAccount={activeUserAccount}
          userFollowerCount={profileStats.followerCount}
          characters={characters}
          imageMap={imageMap}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          stickerUrlMap={stickerUrlMap}
          collapseBilingualTranslation={state.settings.collapseBilingualTranslation}
          initialGroupId={fanGroupInitialId}
          onOpenAccountProfile={(acc) => {
            setFanGroupsOpen(false);
            setViewingAccountId(acc.id);
          }}
          onOpenNpcByName={(name, accountId, snippet) => {
            setFanGroupsOpen(false);
            void openAnyActorProfile({
              accountId,
              authorType: "npc",
              authorName: name,
              contextSnippet: snippet,
            });
          }}
          onStickerCatalogUpdated={refreshStickerUrlMap}
          onDataChanged={() => syncV2BucketsFromStorage(ownerUserId)}
          onProxyAction={onProxyAction}
          onClose={() => setFanGroupsOpen(false)}
          onNotice={onNotice}
        />
      ) : null}

      {socialGraphTab ? (
        <XhsSocialGraphModal
          ownerUserId={ownerUserId}
          perspective={externalPerspective}
          initialTab={socialGraphTab}
          socialBucket={socialBucket}
          accountsBucket={accountsBucket}
          characters={characters}
          imageMap={imageMap}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          onOpenAccountProfile={(acc) => setViewingAccountId(acc.id)}
          onOpenNpcByName={(name, accountId, authorType, authorId) => {
            void openAnyActorProfile({
              accountId,
              authorType: authorType ?? "npc",
              authorId,
              authorName: name,
            });
          }}
          onDataChanged={() => syncV2BucketsFromStorage(ownerUserId)}
          onProxyAction={onProxyAction}
          onClose={() => setSocialGraphTab(null)}
          onNotice={onNotice}
        />
      ) : null}

      {activeLiveRoom ? (
        <XhsLiveRoomView
          key={activeLiveRoom.id}
          ownerUserId={ownerUserId}
          initialRoom={activeLiveRoom}
          activeUserAccount={activeUserAccount}
          accountsBucket={accountsBucket}
          imageMap={imageMap}
          chatUserAvatarUrl={userIdentity?.avatarUrl}
          characters={characters}
          appVisible={visible}
          disableGifting={isCharacterPerspective || Boolean(embedded)}
          onExit={() => {
            setActiveLiveRoomId(null);
            syncV2BucketsFromStorage(ownerUserId);
          }}
          onOpenWallet={(tab) => {
            if (walletMode === "hidden") return;
            setWalletModalTab(walletMode === "readonly" ? "ledger" : (tab || "recharge"));
          }}
          onOpenActorProfile={(actor) => {
            void openAnyActorProfile({
              accountId: actor.accountId,
              authorName: actor.authorName,
              contextSnippet: actor.contextSnippet,
            });
          }}
          onDataChanged={() => syncV2BucketsFromStorage(ownerUserId)}
          onNotice={onNotice}
        />
      ) : null}

      {viewingAccount ? (
        <XhsAccountProfileSheet
          ownerUserId={ownerUserId}
          perspective={externalPerspective}
          account={viewingAccount}
          characters={characters}
          imageMap={imageMap}
          chatUserAvatarUrl={isOwnXhsAccountForUser(viewingAccount, ownerUserId) ? userIdentity?.avatarUrl : undefined}
          isFollowing={isFollowingXhsAccountProfile(viewingAccount)}
          isOwnAccount={ownAccountIdSet.has(viewingAccount.id)}
          debugRevealMasks={!isCharacterPerspective && coreBucket.debug.revealHiddenMasksInDebug}
          regenerating={viewingCharRegenerating}
          onToggleFollow={handleToggleFollowXhsAccount}
          onStartDm={handleStartDmWithAccount}
          onOpenFanGroup={(groupId) => {
            setActiveLiveRoomId(null);
            setFanGroupInitialId(groupId);
            setFanGroupsOpen(true);
          }}
          onOpenNote={(noteId) => {
            setActiveLiveRoomId(null);
            setViewingAccountId(null);
            openNote(noteId);
          }}
          onRegenerateCharacter={(charId) => void handleRegenerateCharacterAccount(charId)}
          onAccountUpdated={() => syncV2BucketsFromStorage(ownerUserId)}
          onProxyAction={onProxyAction}
          onClose={() => setViewingAccountId(null)}
          onNotice={onNotice}
        />
      ) : null}

      {walletModalTab && walletMode !== "hidden" ? (
        <XhsEconomyWalletModal
          ownerUserId={ownerUserId}
          initialTab={walletMode === "readonly" ? "ledger" : walletModalTab}
          readOnly={walletMode === "readonly"}
          onClose={() => setWalletModalTab(null)}
          onUpdated={() => syncV2BucketsFromStorage(ownerUserId)}
          onNotice={onNotice}
        />
      ) : null}

      {interactionSettingsOpen ? (
        <XhsInteractionSettingsPage
          ownerUserId={ownerUserId}
          worldviewId={worldConfig.worldviewId}
          characters={characters}
          onBack={() => {
            setInteractionSettingsOpen(false);
            syncV2BucketsFromStorage(ownerUserId);
          }}
          onNotice={onNotice}
        />
      ) : null}
    </section>
  );
}
