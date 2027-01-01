"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  Coins,
  Crown,
  Flame,
  Headphones,
  ImagePlus,
  Loader2,
  Mic,
  Radio,
  RotateCw,
  Sparkles,
  Trash2,
  Users,
  Video,
  X,
} from "lucide-react";

import {
  computeWithdrawableCny,
  getWealthBadgeTier,
} from "@/lib/xiaohongshu-economy";
import type { Character } from "@/lib/character-types";
import { compressAndSaveXhsImage } from "@/lib/xiaohongshu-media";
import {
  startXhsLivePlazaRefreshTask,
  startXhsUserLiveNotifyFollowersTask,
  useXhsBgTask,
  xhsBgLivePlazaKey,
} from "@/lib/xiaohongshu-bg-tasks";
import {
  createUserHostLiveRoomV2,
  loadXhsAccountsBucket,
  resolveXhsActorAvatar,
  resolveXhsWorldviewIdForOwner,
  settleExpiredLiveRooms,
} from "@/lib/xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsAccountsBucket,
  XhsEconomyBucket,
  XhsLiveBroadcastType,
  XhsLiveBucket,
  XhsLiveRoomV2,
} from "@/lib/xiaohongshu-v2-types";

type Props = {
  ownerUserId: string;
  liveBucket: XhsLiveBucket;
  economyBucket: XhsEconomyBucket;
  accountsBucket?: XhsAccountsBucket;
  characters?: Character[];
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  activeUserAccount: XhsAccountProfile | null;
  /** 嵌入式场景隔离：查角色手机隐藏钱包与开播入口；反查手机只读钱包不消费 */
  walletMode?: "full" | "readonly" | "hidden";
  disableStartLive?: boolean;
  onEnterRoom: (room: XhsLiveRoomV2) => void;
  onOpenHostProfile?: (room: XhsLiveRoomV2) => void;
  onOpenWallet: (tab?: "recharge" | "withdraw" | "ledger") => void;
  onDataChanged: () => void;
  onNotice?: (message: string) => void;
};

const LIVE_CATEGORIES = [
  "闲聊",
  "深夜电台",
  "穿搭颜值",
  "才艺弹唱",
  "情感连麦",
  "职场吐槽",
];

const QUICK_TITLE_IDEAS = [
  "今晚不睡，进来随便唠嗑",
  "刚下班碎碎念，抽人上麦聊天",
  "深夜电台 · 分享今天的小确幸",
  "试试新妆造，来点评一下",
];

function formatViewerCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
  return String(Math.max(0, Math.round(n)));
}

export function XhsLivePlaza({
  ownerUserId,
  liveBucket,
  economyBucket,
  accountsBucket,
  characters = [],
  imageMap,
  chatUserAvatarUrl,
  activeUserAccount,
  walletMode = "full",
  disableStartLive = false,
  onEnterRoom,
  onOpenHostProfile,
  onOpenWallet,
  onDataChanged,
  onNotice,
}: Props) {
  // 进入直播广场时自动轻量结算已过期的 watch_host 直播间（不额外调用 LLM，不踢出正在围观的房间）
  useEffect(() => {
    const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
    const res = settleExpiredLiveRooms(worldviewId, liveBucket.activeRoomId);
    if (res.settledCount > 0) {
      onDataChanged();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerUserId]);
  const effectiveAccounts = useMemo(
    () => accountsBucket ?? loadXhsAccountsBucket(ownerUserId),
    [accountsBucket, ownerUserId],
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const plazaTask = useXhsBgTask(xhsBgLivePlazaKey(ownerUserId));
  const refreshing = plazaTask?.status === "running";
  const [setupOpen, setSetupOpen] = useState(false);
  const [broadcastType, setBroadcastType] = useState<XhsLiveBroadcastType>("video");
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState(LIVE_CATEGORIES[0]);
  const [themePrompt, setThemePrompt] = useState("轻松高活人感互动，欢迎弹幕点歌、连麦和日常闲聊");
  const [allowMic, setAllowMic] = useState(true);
  const [stageImageAssetId, setStageImageAssetId] = useState<string | undefined>(undefined);
  const [stageImagePreviewUrl, setStageImagePreviewUrl] = useState<string | undefined>(undefined);
  const [uploadingStageImage, setUploadingStageImage] = useState(false);
  const stageFileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedReportRoom, setSelectedReportRoom] = useState<XhsLiveRoomV2 | null>(null);

  useEffect(() => {
    return () => {
      if (stageImagePreviewUrl && stageImagePreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(stageImagePreviewUrl);
      }
    };
  }, [stageImagePreviewUrl]);

  const activeUserLiveRoom = useMemo(
    () => liveBucket.rooms.find(r => r.mode === "user_host" && r.status === "live") ?? null,
    [liveBucket.rooms],
  );

  const onlineRooms = useMemo(
    () => liveBucket.rooms.filter(r => r.mode === "watch_host" && r.status === "live"),
    [liveBucket.rooms],
  );

  const recentEndedRooms = useMemo(
    () => liveBucket.rooms.filter(r => r.status === "ended" && r.mode === "user_host" && r.summaryReport).slice(0, 5),
    [liveBucket.rooms],
  );

  const endedWatchRooms = useMemo(
    () =>
      liveBucket.rooms
        .filter(r => r.status === "ended" && r.mode === "watch_host")
        .sort((a, b) => (b.endedAt || b.startedAt).localeCompare(a.endedAt || a.startedAt))
        .slice(0, 8),
    [liveBucket.rooms],
  );

  const badge = getWealthBadgeTier(economyBucket.wealthLevel);
  const withdrawableCny = computeWithdrawableCny(economyBucket.withdrawableBeans);

  const handleRefreshPlaza = async () => {
    if (refreshing) return;
    try {
      const rooms = await startXhsLivePlazaRefreshTask({
        ownerUserId,
        activeUserAccountId: activeUserAccount?.id ?? null,
      });
      if (!mountedRef.current) return;
      onDataChanged();
      onNotice?.(`已刷新 ${rooms.length} 个正在热播的直播间`);
    } catch (err) {
      if (!mountedRef.current) return;
      onNotice?.(err instanceof Error ? err.message : "刷新直播广场失败，请检查 LLM API 配置。");
    }
  };

  const handleUploadStageImage = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploadingStageImage(true);
    try {
      const saved = await compressAndSaveXhsImage(file, {
        maxWidth: 960,
        maxHeight: 1440,
        quality: 0.86,
      });
      if (!mountedRef.current) return;
      if (stageImagePreviewUrl && stageImagePreviewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(stageImagePreviewUrl);
      }
      setStageImageAssetId(saved.assetId);
      setStageImagePreviewUrl(saved.previewUrl);
    } catch (err) {
      if (!mountedRef.current) return;
      onNotice?.(err instanceof Error ? err.message : "上传出镜图失败，请换一张图片重试。");
    } finally {
      if (mountedRef.current) setUploadingStageImage(false);
    }
  };

  const handleClearStageImage = () => {
    if (stageImagePreviewUrl && stageImagePreviewUrl.startsWith("blob:")) {
      URL.revokeObjectURL(stageImagePreviewUrl);
    }
    setStageImageAssetId(undefined);
    setStageImagePreviewUrl(undefined);
  };

  const handleStartMyLive = () => {
    const room = createUserHostLiveRoomV2(ownerUserId, {
      title: title.trim() || `${activeUserAccount?.nickname || "我"}的${broadcastType === "audio" ? "语音电台" : "视频直播间"}`,
      category,
      themePrompt: themePrompt.trim() || (broadcastType === "audio" ? "深夜声控电台，轻松连麦唠嗑" : "轻松唠嗑互动"),
      allowMic,
      broadcastType,
      stageImageAssetId: broadcastType === "video" ? stageImageAssetId : undefined,
    });
    setSetupOpen(false);
    setTitle("");
    handleClearStageImage();
    onDataChanged();
    onEnterRoom(room);
    // 一次性后台通知关注了当前用户的角色（由角色按人设与关系自主决定进去看或暂不观看）
    void startXhsUserLiveNotifyFollowersTask({
      ownerUserId,
      activeUserAccountId: activeUserAccount?.id ?? null,
      roomId: room.id,
    }).catch(() => {});
  };

  return (
    <section className="xhs-live-plaza">
      {/* 顶部开播与财富经济英雄条 */}
      <div className="xhs-live-plaza-hero">
        <div className="xhs-live-plaza-hero-head">
          <div className="xhs-live-plaza-brand">
            <span className="xhs-live-dot-pulse" aria-hidden="true" />
            <strong>实时直播广场</strong>
            <em>LIVE</em>
          </div>
          <button
            type="button"
            className="xhs-live-eco-chip"
            onClick={() => onOpenWallet("recharge")}
          >
            <Crown size={12} />
            <span>Lv.{economyBucket.wealthLevel}</span>
            <b>{economyBucket.coins.toLocaleString()} 币</b>
          </button>
        </div>

        <p className="xhs-live-plaza-desc">
          自己当主播开播赚钱（实时弹幕、连麦 PK、抽人上麦、发福袋），或围观角色/路人直播间刷礼冲榜。
        </p>

        {(!disableStartLive || walletMode !== "hidden") ? (
          <div className="xhs-live-plaza-cta-row">
            {!disableStartLive ? (
              activeUserLiveRoom ? (
                <button
                  type="button"
                  className="xhs-live-primary-cta"
                  onClick={() => onEnterRoom(activeUserLiveRoom)}
                >
                  <Radio size={15} />
                  回到我的直播间（{activeUserLiveRoom.viewerCount}人）
                </button>
              ) : (
                <button
                  type="button"
                  className="xhs-live-primary-cta"
                  onClick={() => setSetupOpen(true)}
                >
                  <Video size={15} />
                  我要开播
                </button>
              )
            ) : null}
            {walletMode !== "hidden" ? (
              <button
                type="button"
                className="xhs-live-secondary-cta"
                onClick={() => onOpenWallet(walletMode === "readonly" ? "ledger" : (withdrawableCny > 0 ? "withdraw" : "recharge"))}
              >
                <Coins size={14} />
                {walletMode === "readonly"
                  ? "查看薯币钱包（只读）"
                  : withdrawableCny > 0
                    ? `提现 ¥${withdrawableCny}`
                    : "薯币钱包"}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* 在线直播间列表标题栏 */}
      <div className="xhs-live-section-bar">
        <div className="xhs-live-section-title">
          <Flame size={15} />
          <strong>正在热播</strong>
          <span>{onlineRooms.length} 场在线</span>
        </div>
        <button
          type="button"
          className="xhs-hot-refresh-btn"
          onClick={() => void handleRefreshPlaza()}
          disabled={refreshing}
        >
          {refreshing ? <Loader2 size={13} className="cp-spin" /> : <RotateCw size={13} />}
          <span>{refreshing ? "搜索直播中..." : "刷新广场"}</span>
        </button>
      </div>

      {onlineRooms.length === 0 ? (
        <div className="xhs-live-empty-card">
          <Radio size={26} />
          <strong>广场暂时静悄悄的</strong>
          <p>点击上方「刷新广场」按需拉取当前世界观下正在开播的角色与路人直播间，或直接点击「我要开播」自己上镜！</p>
          <div className="xhs-live-empty-actions">
            <button
              type="button"
              className="xhs-v2-primary-btn"
              onClick={() => void handleRefreshPlaza()}
              disabled={refreshing}
            >
              {refreshing ? <Loader2 size={14} className="cp-spin" /> : <Sparkles size={14} />}
              <span>刷一批在线直播间</span>
            </button>
            <button
              type="button"
              className="xhs-v2-ghost-btn"
              onClick={() => setSetupOpen(true)}
            >
              自己开播
            </button>
          </div>
        </div>
      ) : (
        <div className="xhs-live-grid">
          {onlineRooms.map((room, index) => {
            const lastLine = room.danmaku[room.danmaku.length - 1];
            const toneIdx = (index % 4) + 1;
            const isAudio = room.broadcastType === "audio";
            const resolvedHostAvatar = resolveXhsActorAvatar(
              {
                type: room.hostCharacterId ? "character" : "npc",
                id: room.hostCharacterId || room.hostAccountId,
                accountId: room.hostAccountId,
                name: room.hostNickname,
                avatar: room.hostAvatar,
              },
              effectiveAccounts,
              characters,
              { imageMap, chatUserAvatarUrl },
            );
            return (
              <button
                key={room.id}
                type="button"
                className={`xhs-live-room-card is-tone-${toneIdx} ${isAudio ? "is-audio-card" : "is-video-card"}`}
                onClick={() => onEnterRoom(room)}
              >
                <div className="xhs-live-room-card-top">
                  <span className={`xhs-live-badge-live ${isAudio ? "is-audio" : ""}`}>
                    {isAudio ? (
                      <>
                        <Headphones size={10} />
                        <span>语音电台 · {formatViewerCount(room.viewerCount)}</span>
                      </>
                    ) : (
                      <>
                        <i aria-hidden="true" />
                        <span>视频 LIVE · {formatViewerCount(room.viewerCount)}</span>
                      </>
                    )}
                  </span>
                  <span className="xhs-live-cat-pill">{room.category}</span>
                </div>

                <div className="xhs-live-room-card-center">
                  <div className={`xhs-live-card-avatar-ring ${isAudio ? "is-audio" : ""}`}>
                    <img
                      src={resolvedHostAvatar}
                      alt={room.hostNickname}
                      className="xhs-live-room-card-avatar"
                    />
                    {isAudio ? (
                      <span className="xhs-live-card-wave" aria-hidden="true">
                        <i /><i /><i />
                      </span>
                    ) : null}
                  </div>
                  {room.hostCharacterId ? (
                    <span className="xhs-live-char-tag">关注圈主播</span>
                  ) : isAudio ? (
                    <span className="xhs-live-mode-subtag">声控陪伴</span>
                  ) : null}
                </div>

                <div className="xhs-live-room-card-bottom">
                  <h4>{room.title}</h4>
                  <div className="xhs-live-room-card-host">
                    <span>{room.hostNickname}</span>
                    <em><Users size={11} /> {formatViewerCount(room.viewerCount)}</em>
                  </div>
                  {lastLine ? (
                    <p className="xhs-live-room-card-preview">
                      {lastLine.senderName}：{lastLine.text}
                    </p>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* 已结束的直播（过期或刷新归档的外部直播间，支持点进主播主页） */}
      {endedWatchRooms.length > 0 ? (
        <div className="xhs-live-history-section xhs-live-ended-plaza-section">
          <div className="xhs-live-section-bar">
            <div className="xhs-live-section-title">
              <Radio size={14} />
              <strong>已结束的直播</strong>
            </div>
            <span className="xhs-live-history-hint">{endedWatchRooms.length} 场归档</span>
          </div>
          <div className="xhs-live-history-list">
            {endedWatchRooms.map((room) => {
              const durationMin = Math.max(
                1,
                Math.round(
                  (room.summaryReport?.durationSec
                    ?? (room.endedAt ? (Date.parse(room.endedAt) - Date.parse(room.startedAt)) / 1000 : 1800))
                  / 60,
                ),
              );
              const top1 = room.summaryReport?.topContributor ?? room.contributors?.[0];
              const resolvedHostAvatar = resolveXhsActorAvatar(
                {
                  type: room.hostCharacterId ? "character" : "npc",
                  id: room.hostCharacterId || room.hostAccountId,
                  accountId: room.hostAccountId,
                  name: room.hostNickname,
                  avatar: room.hostAvatar,
                },
                effectiveAccounts,
                characters,
                { imageMap, chatUserAvatarUrl },
              );
              return (
                <button
                  key={room.id}
                  type="button"
                  className="xhs-live-history-row xhs-live-ended-row"
                  onClick={() => onOpenHostProfile?.(room)}
                >
                  <img src={resolvedHostAvatar} alt="" className="xhs-live-ended-avatar" />
                  <div className="xhs-live-history-copy">
                    <strong>{room.title}</strong>
                    <span>
                      {room.hostNickname} · 播了 {durationMin} 分钟 · 峰值 {formatViewerCount(room.peakViewerCount || room.viewerCount)} 人
                      {top1 ? ` · 榜一 ${top1.nickname}` : ""}
                    </span>
                    {room.endSummary ? <p className="xhs-live-ended-summary">{room.endSummary}</p> : null}
                  </div>
                  <em>去主页</em>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 最近关播战报回顾 */}
      {recentEndedRooms.length > 0 ? (
        <div className="xhs-live-history-section">
          <div className="xhs-live-section-bar">
            <div className="xhs-live-section-title">
              <Sparkles size={14} />
              <strong>近期关播战报</strong>
            </div>
            <span className="xhs-live-history-hint">{badge.label} Lv.{economyBucket.wealthLevel}</span>
          </div>
          <div className="xhs-live-history-list">
            {recentEndedRooms.map(room => {
              const rpt = room.summaryReport!;
              return (
                <button
                  key={room.id}
                  type="button"
                  className="xhs-live-history-row"
                  onClick={() => setSelectedReportRoom(room)}
                >
                  <div className="xhs-live-history-copy">
                    <strong>{room.title}</strong>
                    <span>
                      峰值 {rpt.peakViewerCount} 人 · 收礼 {rpt.earnedBeans} 币（可提 ¥{rpt.withdrawableCny}）· 涨粉 +{rpt.newFollowersCount}
                    </span>
                  </div>
                  <em>查看战报</em>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* 开播配置弹窗 */}
      {setupOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setSetupOpen(false)}>
          <section
            className="xhs-profile-edit-sheet xhs-v2-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="开播配置"
          >
            <header className="xhs-profile-edit-header">
              <div className="xhs-v2-sheet-title-wrap">
                <Video size={17} />
                <strong>开启实时直播</strong>
              </div>
              <button
                type="button"
                className="xhs-sheet-close-btn"
                onClick={() => setSetupOpen(false)}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </header>

            <div className="xhs-profile-edit-body xhs-v2-sheet-body">
              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">BROADCAST MODE <em>直播模式</em></span>
                <div className="xhs-live-mode-grid">
                  <button
                    type="button"
                    className={`xhs-live-mode-card ${broadcastType === "video" ? "is-active" : ""}`}
                    onClick={() => setBroadcastType("video")}
                  >
                    <div className="xhs-live-mode-card-head">
                      <Video size={16} />
                      <strong>视频直播</strong>
                    </div>
                    <span>露脸出镜 · 支持相册封面与 AI 换镜头抓拍</span>
                  </button>
                  <button
                    type="button"
                    className={`xhs-live-mode-card ${broadcastType === "audio" ? "is-active" : ""}`}
                    onClick={() => {
                      setBroadcastType("audio");
                      if (category === "穿搭颜值") setCategory("深夜电台");
                    }}
                  >
                    <div className="xhs-live-mode-card-head">
                      <Headphones size={16} />
                      <strong>语音直播</strong>
                    </div>
                    <span>不露脸声控电台 · 暗夜声波厅与圆环麦位</span>
                  </button>
                </div>
              </div>

              {broadcastType === "video" ? (
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">STAGE COVER <em>出镜图 / 封面图（可选）</em></span>
                  <div className="xhs-live-cover-upload-box">
                    <input
                      ref={stageFileInputRef}
                      type="file"
                      accept="image/*"
                      style={{ display: "none" }}
                      onChange={e => void handleUploadStageImage(e)}
                    />
                    {stageImagePreviewUrl ? (
                      <div className="xhs-live-cover-preview">
                        <img src={stageImagePreviewUrl} alt="直播出镜图预览" />
                        <div className="xhs-live-cover-preview-ops">
                          <button
                            type="button"
                            className="xhs-v2-ghost-btn"
                            onClick={() => stageFileInputRef.current?.click()}
                            disabled={uploadingStageImage}
                          >
                            {uploadingStageImage ? <Loader2 size={13} className="cp-spin" /> : <ImagePlus size={13} />}
                            <span>更换出镜图</span>
                          </button>
                          <button
                            type="button"
                            className="xhs-v2-ghost-btn is-danger"
                            onClick={handleClearStageImage}
                          >
                            <Trash2 size={13} />
                            <span>清除</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="xhs-v2-ghost-btn xhs-live-cover-pick-btn"
                        onClick={() => stageFileInputRef.current?.click()}
                        disabled={uploadingStageImage}
                      >
                        {uploadingStageImage ? <Loader2 size={14} className="cp-spin" /> : <ImagePlus size={14} />}
                        <span>{uploadingStageImage ? "压缩保存中..." : "从相册上传出镜图（未配置生图 API 时直接做全屏舞台）"}</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : null}

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">LIVE TITLE <em>直播间标题</em></span>
                <input
                  className="xhs-profile-edit-pill"
                  value={title}
                  maxLength={40}
                  placeholder="起个吸引人点进来的标题吧..."
                  onChange={e => setTitle(e.target.value)}
                />
                <div className="xhs-live-idea-chips">
                  {QUICK_TITLE_IDEAS.map(idea => (
                    <button key={idea} type="button" onClick={() => setTitle(idea)}>
                      {idea}
                    </button>
                  ))}
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">CATEGORY <em>直播分区</em></span>
                <div className="xhs-live-cat-grid">
                  {LIVE_CATEGORIES.map(cat => (
                    <button
                      key={cat}
                      type="button"
                      className={category === cat ? "is-active" : ""}
                      onClick={() => setCategory(cat)}
                    >
                      {cat}
                    </button>
                  ))}
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">VIBE & TOPIC <em>本场主题 / 氛围设定</em></span>
                <textarea
                  className="xhs-profile-edit-pill xhs-profile-edit-bio"
                  value={themePrompt}
                  maxLength={140}
                  placeholder="例如：深夜听歌聊天、穿搭测评、抽粉丝上麦讲糗事..."
                  onChange={e => setThemePrompt(e.target.value)}
                />
              </div>

              <div className="xhs-settings-toggle-row">
                <div>
                  <strong><Mic size={13} style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }} />允许连麦 PK 与抽观众上麦</strong>
                  <span>开启后可随时匹配连麦 PK 或抽取真爱粉/黑粉/马甲角色上麦</span>
                </div>
                <button
                  type="button"
                  className={`xhs-live-switch-btn ${allowMic ? "is-on" : ""}`}
                  onClick={() => setAllowMic(prev => !prev)}
                  aria-pressed={allowMic}
                >
                  {allowMic ? "已开启" : "已关闭"}
                </button>
              </div>
            </div>

            <footer className="xhs-profile-edit-footer xhs-live-sheet-footer-btns">
              <button
                type="button"
                className="xhs-v2-ghost-btn"
                onClick={() => setSetupOpen(false)}
              >
                <span>取消</span>
              </button>
              <button
                type="button"
                className="xhs-v2-primary-btn"
                onClick={handleStartMyLive}
                disabled={uploadingStageImage}
              >
                {broadcastType === "audio" ? <Headphones size={15} /> : <Video size={15} />}
                <span>{broadcastType === "audio" ? "开启语音电台" : "立即视频开播"}</span>
              </button>
            </footer>
          </section>
        </div>
      ) : null}

      {/* 历史战报回看弹窗 */}
      {selectedReportRoom?.summaryReport ? (
        <div className="xhs-modal-backdrop" onClick={() => setSelectedReportRoom(null)}>
          <section
            className="xhs-profile-edit-sheet xhs-v2-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="直播战报"
          >
            <header className="xhs-profile-edit-header">
              <div className="xhs-v2-sheet-title-wrap">
                <Sparkles size={16} />
                <strong>本场直播战报</strong>
              </div>
              <button
                type="button"
                className="xhs-sheet-close-btn"
                onClick={() => setSelectedReportRoom(null)}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </header>
            <div className="xhs-profile-edit-body xhs-v2-sheet-body">
              <div className="xhs-live-report-card">
                <h4>{selectedReportRoom.title}</h4>
                <div className="xhs-live-report-metrics">
                  <div>
                    <strong>{selectedReportRoom.summaryReport.earnedBeans}</strong>
                    <span>收获薯币</span>
                  </div>
                  <div>
                    <strong>¥{selectedReportRoom.summaryReport.withdrawableCny}</strong>
                    <span>可提现金额</span>
                  </div>
                  <div>
                    <strong>+{selectedReportRoom.summaryReport.newFollowersCount}</strong>
                    <span>本场涨粉</span>
                  </div>
                  <div>
                    <strong>{selectedReportRoom.summaryReport.peakViewerCount}</strong>
                    <span>峰值在线</span>
                  </div>
                </div>
                {selectedReportRoom.summaryReport.topContributor ? (
                  <div className="xhs-live-report-top1">
                    <Crown size={14} />
                    <span>
                      本场榜一：<b>{selectedReportRoom.summaryReport.topContributor.nickname}</b>（Lv.{selectedReportRoom.summaryReport.topContributor.wealthLevel} · 贡献 {selectedReportRoom.summaryReport.topContributor.totalCoins} 薯币）
                    </span>
                  </div>
                ) : null}
                <div className="xhs-live-report-highlight">
                  <strong>名场面摘要（已沉淀热搜候选）</strong>
                  <p>{selectedReportRoom.summaryReport.highlightSummary}</p>
                </div>
              </div>
            </div>
            <footer className="xhs-profile-edit-footer xhs-live-sheet-footer-btns">
              <button
                type="button"
                className="xhs-v2-ghost-btn"
                onClick={() => setSelectedReportRoom(null)}
              >
                <span>关闭</span>
              </button>
              <button
                type="button"
                className="xhs-v2-primary-btn"
                onClick={() => {
                  setSelectedReportRoom(null);
                  onOpenWallet("withdraw");
                }}
              >
                <Coins size={14} />
                <span>去提现收益</span>
              </button>
            </footer>
          </section>
        </div>
      ) : null}
    </section>
  );
}
