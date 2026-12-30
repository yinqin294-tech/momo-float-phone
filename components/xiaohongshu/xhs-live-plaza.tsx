"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Coins,
  Crown,
  Flame,
  Loader2,
  Mic,
  Radio,
  RotateCw,
  Sparkles,
  Users,
  Video,
  X,
} from "lucide-react";

import {
  computeWithdrawableCny,
  getWealthBadgeTier,
} from "@/lib/xiaohongshu-economy";
import type { Character } from "@/lib/character-types";
import {
  startXhsLivePlazaRefreshTask,
  useXhsBgTask,
  xhsBgLivePlazaKey,
} from "@/lib/xiaohongshu-bg-tasks";
import {
  createUserHostLiveRoomV2,
  loadXhsAccountsBucket,
  resolveXhsActorAvatar,
} from "@/lib/xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsAccountsBucket,
  XhsEconomyBucket,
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
  onEnterRoom: (room: XhsLiveRoomV2) => void;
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
  onEnterRoom,
  onOpenWallet,
  onDataChanged,
  onNotice,
}: Props) {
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
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState(LIVE_CATEGORIES[0]);
  const [themePrompt, setThemePrompt] = useState("轻松高活人感互动，欢迎弹幕点歌、连麦和日常闲聊");
  const [allowMic, setAllowMic] = useState(true);
  const [selectedReportRoom, setSelectedReportRoom] = useState<XhsLiveRoomV2 | null>(null);

  const activeUserLiveRoom = useMemo(
    () => liveBucket.rooms.find(r => r.mode === "user_host" && r.status === "live") ?? null,
    [liveBucket.rooms],
  );

  const onlineRooms = useMemo(
    () => liveBucket.rooms.filter(r => r.mode === "watch_host" && r.status === "live"),
    [liveBucket.rooms],
  );

  const recentEndedRooms = useMemo(
    () => liveBucket.rooms.filter(r => r.status === "ended" && r.summaryReport).slice(0, 5),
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

  const handleStartMyLive = () => {
    const room = createUserHostLiveRoomV2(ownerUserId, {
      title: title.trim() || `${activeUserAccount?.nickname || "我"}的实时直播间`,
      category,
      themePrompt: themePrompt.trim() || "轻松唠嗑互动",
      allowMic,
    });
    setSetupOpen(false);
    setTitle("");
    onDataChanged();
    onEnterRoom(room);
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

        <div className="xhs-live-plaza-cta-row">
          {activeUserLiveRoom ? (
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
          )}
          <button
            type="button"
            className="xhs-live-secondary-cta"
            onClick={() => onOpenWallet(withdrawableCny > 0 ? "withdraw" : "recharge")}
          >
            <Coins size={14} />
            {withdrawableCny > 0 ? `提现 ¥${withdrawableCny}` : "薯币钱包"}
          </button>
        </div>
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
            return (
              <button
                key={room.id}
                type="button"
                className={`xhs-live-room-card is-tone-${toneIdx}`}
                onClick={() => onEnterRoom(room)}
              >
                <div className="xhs-live-room-card-top">
                  <span className="xhs-live-badge-live">
                    <i aria-hidden="true" />
                    LIVE · {formatViewerCount(room.viewerCount)}
                  </span>
                  <span className="xhs-live-cat-pill">{room.category}</span>
                </div>

                <div className="xhs-live-room-card-center">
                  <img
                    src={resolveXhsActorAvatar(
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
                    )}
                    alt={room.hostNickname}
                    className="xhs-live-room-card-avatar"
                  />
                  {room.hostCharacterId ? (
                    <span className="xhs-live-char-tag">关注圈主播</span>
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

            <footer className="xhs-profile-edit-footer">
              <button
                type="button"
                className="xhs-profile-edit-footer-cancel"
                onClick={() => setSetupOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="xhs-profile-edit-footer-save"
                onClick={handleStartMyLive}
              >
                立即开播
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
              <strong>本场直播战报</strong>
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
            <footer className="xhs-profile-edit-footer">
              <button
                type="button"
                className="xhs-profile-edit-footer-cancel"
                onClick={() => setSelectedReportRoom(null)}
              >
                关闭
              </button>
              <button
                type="button"
                className="xhs-profile-edit-footer-save"
                onClick={() => {
                  setSelectedReportRoom(null);
                  onOpenWallet("withdraw");
                }}
              >
                去提现收益
              </button>
            </footer>
          </section>
        </div>
      ) : null}
    </section>
  );
}
