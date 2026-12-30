"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ChevronRight,
  Coins,
  Crown,
  Gift,
  Heart,
  Loader2,
  Mic,
  MicOff,
  Pause,
  Play,
  Power,
  Send,
  SlidersHorizontal,
  Sparkles,
  Swords,
  Trophy,
  Users,
  X,
} from "lucide-react";

import type { Character } from "@/lib/character-types";
import { recordXiaohongshuLiveHighlightEvent } from "@/lib/xiaohongshu-memory";
import { makeXiaohongshuNpcId } from "@/lib/xiaohongshu-storage";
import {
  XHS_GIFT_CATEGORIES,
  XHS_GIFT_COMBO_PRESETS,
  XHS_LIVE_GIFTS,
  computeWithdrawableCny,
  findXhsGiftById,
  getEffectiveXhsGifts,
  getWealthBadgeTier,
  spendUserCoinsForLiveGift,
} from "@/lib/xiaohongshu-economy";
import {
  generateLiveDanmakuBatchWithAI,
  generateLiveMicGuestWithAI,
  generateLivePkClimaxWithAI,
  generateWatchRoomHostResponseWithAI,
} from "@/lib/xiaohongshu-live-engine";
import {
  XHS_V2_UPDATED_EVENT,
  appendLiveHighlightAsHotTrendV2,
  getCharacterXhsRosterEntry,
  loadXhsAccountsBucket,
  loadXhsEconomyBucket,
  mergeLiveContributorsV2,
  pickXhsDefaultAvatar,
  resolveXhsActorAvatar,
  saveXhsEconomyBucket,
  upsertLiveRoomV2,
} from "@/lib/xiaohongshu-v2-storage";
import type {
  XhsAccountProfile,
  XhsAccountsBucket,
  XhsEconomyBucket,
  XhsGiftCategory,
  XhsGiftDefinition,
  XhsLiveDanmakuItem,
  XhsLiveRoomV2,
  XhsLiveSummaryReport,
} from "@/lib/xiaohongshu-v2-types";
import { XhsGiftWorkshopModal, useXhsGiftImageMap } from "./xhs-gift-workshop-modal";

type ActorOpenInput = {
  accountId?: string;
  authorName: string;
  contextSnippet?: string;
};

type Props = {
  ownerUserId: string;
  initialRoom: XhsLiveRoomV2;
  activeUserAccount: XhsAccountProfile | null;
  accountsBucket?: XhsAccountsBucket;
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  characters: Character[];
  appVisible?: boolean;
  onExit: () => void;
  onOpenWallet: (tab?: "recharge" | "withdraw" | "ledger") => void;
  onOpenActorProfile: (actor: ActorOpenInput) => void;
  onDataChanged: () => void;
  onNotice?: (message: string) => void;
};

type BannerEffect = {
  id: string;
  kind: "vip" | "gift_banner" | "gift_fullscreen";
  title: string;
  subtitle: string;
  icon?: string;
  imageAssetId?: string;
  tier?: string;
  accentColor?: string;
};

type SmallGiftStrip = {
  id: string;
  senderName: string;
  giftName: string;
  giftIcon: string;
  imageAssetId?: string;
  count: number;
  coins: number;
  accentColor?: string;
};

const NPC_PK_OPPONENTS = [
  "熬夜小蛋糕",
  "深夜唱作人阿哲",
  "复古穿搭阿梨",
  "毒舌吐槽大王",
  "凌晨三点电台",
];

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mm = Math.floor(s / 60);
  const ss = s % 60;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

function formatCompactCount(n: number): string {
  if (n >= 10000) return `${(n / 10000).toFixed(1)}w`;
  return String(Math.max(0, Math.round(n)));
}

export function XhsLiveRoomView({
  ownerUserId,
  initialRoom,
  activeUserAccount,
  accountsBucket,
  imageMap,
  chatUserAvatarUrl,
  characters,
  appVisible = true,
  onExit,
  onOpenWallet,
  onOpenActorProfile,
  onDataChanged,
  onNotice,
}: Props) {
  const effectiveAccounts = useMemo(
    () => accountsBucket ?? loadXhsAccountsBucket(ownerUserId),
    [accountsBucket, ownerUserId],
  );
  const resolveLiveAvatar = useCallback(
    (actor: { type?: string; id?: string; accountId?: string; name?: string; avatar?: string }) =>
      resolveXhsActorAvatar(actor, effectiveAccounts, characters, { imageMap, chatUserAvatarUrl }),
    [effectiveAccounts, characters, imageMap, chatUserAvatarUrl],
  );
  const [room, setRoom] = useState<XhsLiveRoomV2>(initialRoom);
  const [economy, setEconomy] = useState<XhsEconomyBucket>(() => loadXhsEconomyBucket(ownerUserId));
  const [inputMode, setInputMode] = useState<"speech" | "action">("speech");
  const [draftText, setDraftText] = useState("");
  const [pausedByUser, setPausedByUser] = useState(false);
  const [isPageHidden, setIsPageHidden] = useState<boolean>(
    () => (typeof document !== "undefined" ? document.hidden : false),
  );
  const [fetchingBatch, setFetchingBatch] = useState(false);
  const [watchReplying, setWatchReplying] = useState(false);
  const [micLoading, setMicLoading] = useState(false);

  const [giftSheetOpen, setGiftSheetOpen] = useState(false);
  const [giftWorkshopOpen, setGiftWorkshopOpen] = useState(false);
  const [giftCategory, setGiftCategory] = useState<XhsGiftCategory>("casual");
  const [selectedGiftId, setSelectedGiftId] = useState<string>(XHS_LIVE_GIFTS[0].id);
  const [giftCount, setGiftCount] = useState<number>(1);
  const [rankSheetOpen, setRankSheetOpen] = useState(false);
  const [pkModalOpen, setPkModalOpen] = useState(false);
  const [micModalOpen, setMicModalOpen] = useState(false);
  const [luckyBagModalOpen, setLuckyBagModalOpen] = useState(false);
  const [bagCoinsInput, setBagCoinsInput] = useState("50");
  const [bagSlotsInput, setBagSlotsInput] = useState("5");
  const [bagKeywordInput, setBagKeywordInput] = useState("主播越来越火");
  const [bagCondition, setBagCondition] = useState<"comment" | "follow">("comment");
  const [activeEffect, setActiveEffect] = useState<BannerEffect | null>(null);
  const [smallGiftStrip, setSmallGiftStrip] = useState<SmallGiftStrip | null>(null);
  const [pkSecondsLeft, setPkSecondsLeft] = useState<number>(0);
  const [summaryReport, setSummaryReport] = useState<XhsLiveSummaryReport | null>(
    initialRoom.status === "ended" ? initialRoom.summaryReport ?? null : null,
  );

  // Refs 用于节拍器、后台停拉防烧 Token、与最新房间状态
  const roomRef = useRef<XhsLiveRoomV2>(initialRoom);
  roomRef.current = room;
  const economyRef = useRef<XhsEconomyBucket>(economy);
  economyRef.current = economy;
  const danmakuScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingQueueRef = useRef<XhsLiveDanmakuItem[]>([]);
  const involvedCharIdsRef = useRef<Set<string>>(
    new Set(initialRoom.hostCharacterId ? [initialRoom.hostCharacterId] : []),
  );
  const sessionEpochRef = useRef<number>(1);
  const inFlightBatchRef = useRef<boolean>(false);
  const lastBatchAtRef = useRef<number>(0);
  const pkClimaxTriggeredRef = useRef<boolean>(false);
  const effectTimerRef = useRef<number | null>(null);
  const stripTimerRef = useRef<number | null>(null);
  const playbackTimerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);

  // 读取当前用户生效（未下架）礼物表 + 同步解析自定义礼物图片
  const activeGifts = useMemo(
    () => getEffectiveXhsGifts(ownerUserId, { includeHidden: false, economy }),
    [ownerUserId, economy],
  );
  const giftsInCategory = useMemo(
    () => activeGifts.filter(g => g.category === giftCategory),
    [activeGifts, giftCategory],
  );
  const giftImageAssetSources = useMemo<Array<XhsGiftDefinition | string | undefined>>(
    () => [
      ...activeGifts,
      ...room.danmaku.map(d => d.giftImageAssetId),
      activeEffect?.imageAssetId,
      smallGiftStrip?.imageAssetId,
    ],
    [activeGifts, room.danmaku, activeEffect?.imageAssetId, smallGiftStrip?.imageAssetId],
  );
  const giftImageMap = useXhsGiftImageMap(giftImageAssetSources);

  const isHost = room.mode === "user_host";
  const isLiveRunning =
    room.status === "live" &&
    !summaryReport &&
    !pausedByUser &&
    !isPageHidden &&
    appVisible;
  const isLiveRunningRef = useRef<boolean>(isLiveRunning);
  isLiveRunningRef.current = isLiveRunning;

  // 持久化房间状态
  const commitRoom = useCallback(
    (updater: (prev: XhsLiveRoomV2) => XhsLiveRoomV2, opts?: { clearActive?: boolean }) => {
      setRoom((prev) => {
        const next = updater(prev);
        roomRef.current = next;
        upsertLiveRoomV2(ownerUserId, next, {
          setActive: next.mode === "user_host" && next.status === "live",
          clearActive: opts?.clearActive,
        });
        return next;
      });
    },
    [ownerUserId],
  );

  const refreshEconomy = useCallback(() => {
    setEconomy(loadXhsEconomyBucket(ownerUserId));
  }, [ownerUserId]);

  // 监听同用户的经济桶更新（钱包充值/礼物工坊改动实时生效）
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onV2Updated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ ownerUserId?: string; bucket?: string }>).detail;
      if (detail?.ownerUserId && detail.ownerUserId !== ownerUserId) return;
      if (detail?.bucket && detail.bucket !== "economy") return;
      setEconomy(loadXhsEconomyBucket(ownerUserId));
    };
    window.addEventListener(XHS_V2_UPDATED_EVENT, onV2Updated);
    return () => window.removeEventListener(XHS_V2_UPDATED_EVENT, onV2Updated);
  }, [ownerUserId]);

  // 当礼物上下架或分组切换导致当前选中失效时自动回落到有效档位
  useEffect(() => {
    if (giftsInCategory.length > 0) {
      if (!giftsInCategory.some(g => g.id === selectedGiftId)) {
        setSelectedGiftId(giftsInCategory[0].id);
      }
      return;
    }
    if (activeGifts.length > 0 && !activeGifts.some(g => g.id === selectedGiftId)) {
      setSelectedGiftId(activeGifts[0].id);
      setGiftCategory(activeGifts[0].category);
    }
  }, [activeGifts, giftsInCategory, selectedGiftId]);

  // 分级飘屏动效（大额/神豪约 2.5s 高端流光飘屏，绝不遮挡画面中央主播脸部）
  const showBannerEffect = useCallback((fx: BannerEffect) => {
    setActiveEffect(fx);
    if (effectTimerRef.current !== null) {
      window.clearTimeout(effectTimerRef.current);
    }
    effectTimerRef.current = window.setTimeout(() => {
      setActiveEffect(curr => (curr?.id === fx.id ? null : curr));
    }, fx.kind === "gift_fullscreen" ? 2550 : 2400);
  }, []);

  // 小额礼物：左下角弹幕上方的细长流光横幅
  const showSmallGiftStrip = useCallback((strip: SmallGiftStrip) => {
    setSmallGiftStrip(strip);
    if (stripTimerRef.current !== null) {
      window.clearTimeout(stripTimerRef.current);
    }
    stripTimerRef.current = window.setTimeout(() => {
      setSmallGiftStrip(curr => (curr?.id === strip.id ? null : curr));
    }, 2200);
  }, []);

  // 自动滚到底部（保持自然跟屏）
  useEffect(() => {
    const el = danmakuScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom < 140) {
      el.scrollTop = el.scrollHeight;
    }
  }, [room.danmaku.length]);

  // 强制切后台停拉：监听 visibilitychange / pagehide
  useEffect(() => {
    mountedRef.current = true;
    const handleVisibility = () => {
      const hidden = typeof document !== "undefined" ? document.hidden : false;
      setIsPageHidden(hidden);
      if (hidden) {
        sessionEpochRef.current += 1;
        inFlightBatchRef.current = false;
        setFetchingBatch(false);
        if (playbackTimerRef.current !== null) {
          window.clearTimeout(playbackTimerRef.current);
          playbackTimerRef.current = null;
        }
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      mountedRef.current = false;
      sessionEpochRef.current += 1;
      document.removeEventListener("visibilitychange", handleVisibility);
      if (playbackTimerRef.current !== null) window.clearTimeout(playbackTimerRef.current);
      if (effectTimerRef.current !== null) window.clearTimeout(effectTimerRef.current);
      if (stripTimerRef.current !== null) window.clearTimeout(stripTimerRef.current);
    };
  }, []);

  // appVisible 切为 false 时同样立即作废在途请求与计时器
  useEffect(() => {
    if (!appVisible) {
      sessionEpochRef.current += 1;
      inFlightBatchRef.current = false;
      setFetchingBatch(false);
      if (playbackTimerRef.current !== null) {
        window.clearTimeout(playbackTimerRef.current);
        playbackTimerRef.current = null;
      }
    }
  }, [appVisible]);

  // 拉取一批导演弹幕（受 isLiveRunningRef 与 sessionEpochRef 双重保护）
  const requestDanmakuBatch = useCallback(
    async (options?: { hostRecentLine?: string; hostActionLine?: string; triggerHint?: string; force?: boolean }) => {
      if (!mountedRef.current || !isLiveRunningRef.current) return;
      if (inFlightBatchRef.current) return;
      const nowMs = Date.now();
      if (!options?.force && nowMs - lastBatchAtRef.current < 9000) return;

      const epoch = sessionEpochRef.current;
      inFlightBatchRef.current = true;
      lastBatchAtRef.current = nowMs;
      setFetchingBatch(true);
      try {
        const snapshot = roomRef.current;
        const result = await generateLiveDanmakuBatchWithAI({
          ownerUserId,
          room: snapshot,
          hostRecentLine: options?.hostRecentLine,
          hostActionLine: options?.hostActionLine,
          triggerHint: options?.triggerHint,
          allowCharacterDropIn: snapshot.mode === "user_host",
        });

        // 切后台 / 退房 / 关播后直接丢弃结果，严禁更新或再触发
        if (!mountedRef.current || epoch !== sessionEpochRef.current || !isLiveRunningRef.current) {
          return;
        }

        // 记录涉及的角色 ID（用于关播记忆沉淀）
        for (const drop of result.giftDrops) {
          if (drop.characterId) involvedCharIdsRef.current.add(drop.characterId);
        }

        // 立即把非弹幕指标（在线人数、点赞、涨粉、收益、贡献榜、PK 分数）同步到房间
        const earnedFromDrops = snapshot.mode === "user_host"
          ? result.giftDrops.reduce((sum, d) => sum + d.coins, 0)
          : 0;

        commitRoom((prev) => {
          const nextViewers = Math.max(8, prev.viewerCount + result.viewerDelta);
          const nextContributors = result.giftDrops.length > 0
            ? mergeLiveContributorsV2(
                prev.contributors,
                result.giftDrops.map(d => ({
                  accountId: d.senderAccountId,
                  nickname: d.senderName,
                  avatar: d.avatar,
                  wealthLevel: d.wealthLevel,
                  coins: d.coins,
                })),
              )
            : prev.contributors;

          const nextPk = prev.pkState && prev.pkState.status === "active"
            ? {
                ...prev.pkState,
                myScore: prev.pkState.myScore + (result.pkMyDelta ?? 0),
                opponentScore: prev.pkState.opponentScore + (result.pkOpponentDelta ?? 0),
              }
            : prev.pkState;

          return {
            ...prev,
            viewerCount: nextViewers,
            peakViewerCount: Math.max(prev.peakViewerCount, nextViewers),
            likeCount: prev.likeCount + result.likeDelta,
            earnedBeans: prev.earnedBeans + earnedFromDrops,
            newFollowersCount: prev.newFollowersCount + result.newFollowersDelta,
            contributors: nextContributors,
            pkState: nextPk,
          };
        });

        if (earnedFromDrops > 0) {
          refreshEconomy();
          onDataChanged();
        }

        pendingQueueRef.current = [...pendingQueueRef.current, ...result.items].slice(0, 28);
      } catch {
        // 静默容错，不刷屏打断直播观感
      } finally {
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          inFlightBatchRef.current = false;
          setFetchingBatch(false);
        }
      }
    },
    [commitRoom, onDataChanged, ownerUserId, refreshEconomy],
  );

  // 本地拟真抖动节拍器：按 0.95~2.15s 随机节拍逐条弹出弹幕；队列空时在前台按需拉下一批
  useEffect(() => {
    if (!isLiveRunning) {
      if (playbackTimerRef.current !== null) {
        window.clearTimeout(playbackTimerRef.current);
        playbackTimerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const scheduleTick = () => {
      if (cancelled || !isLiveRunningRef.current) return;
      const delay = 950 + Math.floor(Math.random() * 1200);
      playbackTimerRef.current = window.setTimeout(() => {
        if (cancelled || !isLiveRunningRef.current) return;
        const nextItem = pendingQueueRef.current.shift();
        if (nextItem) {
          commitRoom(prev => ({
            ...prev,
            danmaku: [...prev.danmaku, nextItem].slice(-140),
          }));

          // 触发进场横幅 / 礼物特效
          if (nextItem.kind === "enter_vip" && (nextItem.wealthLevel ?? 0) >= 18) {
            const tier = getWealthBadgeTier(nextItem.wealthLevel ?? 18);
            showBannerEffect({
              id: nextItem.id,
              kind: "vip",
              title: `${nextItem.senderName} 驾临直播间`,
              subtitle: `Lv.${nextItem.wealthLevel} ${tier.label} · ${nextItem.text}`,
              tier: tier.tier,
            });
          } else if (nextItem.kind === "gift" && nextItem.giftId) {
            const giftDef = findXhsGiftById(nextItem.giftId, ownerUserId, { economy: economyRef.current });
            const resolvedAssetId = nextItem.giftImageAssetId || giftDef.imageAssetId;
            if (giftDef.effectTier === "fullscreen" || giftDef.effectTier === "banner") {
              showBannerEffect({
                id: nextItem.id,
                kind: giftDef.effectTier === "fullscreen" ? "gift_fullscreen" : "gift_banner",
                title: `${nextItem.senderName} 送出 ${giftDef.name}${nextItem.giftCount && nextItem.giftCount > 1 ? ` ×${nextItem.giftCount}` : ""}`,
                subtitle: `价值 ${(nextItem.giftCoins ?? giftDef.coins).toLocaleString()} 薯币`,
                icon: giftDef.icon,
                imageAssetId: resolvedAssetId,
                accentColor: giftDef.accentColor,
              });
            } else {
              showSmallGiftStrip({
                id: nextItem.id,
                senderName: nextItem.senderName,
                giftName: nextItem.giftName || giftDef.name,
                giftIcon: nextItem.giftIcon || giftDef.icon,
                imageAssetId: resolvedAssetId,
                count: nextItem.giftCount ?? 1,
                coins: nextItem.giftCoins ?? giftDef.coins,
                accentColor: giftDef.accentColor,
              });
            }
          }
        } else if (!inFlightBatchRef.current && Date.now() - lastBatchAtRef.current >= 12000) {
          void requestDanmakuBatch();
        }
        scheduleTick();
      }, delay);
    };

    // 进房后若队列为空且尚未拉过批式弹幕，启动首轮拉取
    if (pendingQueueRef.current.length === 0 && lastBatchAtRef.current === 0) {
      void requestDanmakuBatch({
        triggerHint: roomRef.current.mode === "user_host" ? "主播刚开播，首批观众陆续进房热场" : "观众进入直播间围观",
        force: true,
      });
    }
    scheduleTick();

    return () => {
      cancelled = true;
      if (playbackTimerRef.current !== null) {
        window.clearTimeout(playbackTimerRef.current);
        playbackTimerRef.current = null;
      }
    };
  }, [commitRoom, isLiveRunning, ownerUserId, requestDanmakuBatch, showBannerEffect, showSmallGiftStrip]);

  // 连麦 PK 倒计时 & 末段大哥偷塔反杀播报
  useEffect(() => {
    const pk = room.pkState;
    if (!pk || pk.status !== "active" || !isLiveRunning) {
      setPkSecondsLeft(0);
      return;
    }

    const updateTimer = () => {
      const currPk = roomRef.current.pkState;
      if (!currPk || currPk.status !== "active") return;
      const remain = Math.max(0, Math.ceil((new Date(currPk.endsAt).getTime() - Date.now()) / 1000));
      setPkSecondsLeft(remain);

      // 最后 12 秒触发偷塔高潮 AI 推演
      if (remain <= 12 && remain > 2 && !pkClimaxTriggeredRef.current) {
        pkClimaxTriggeredRef.current = true;
        const epoch = sessionEpochRef.current;
        void generateLivePkClimaxWithAI({
          ownerUserId,
          room: roomRef.current,
          myScore: currPk.myScore,
          opponentScore: currPk.opponentScore,
          opponentNickname: currPk.opponentNickname,
        }).then((climax) => {
          if (!mountedRef.current || epoch !== sessionEpochRef.current) return;
          const now = new Date().toISOString();
          commitRoom((prev) => {
            if (!prev.pkState || prev.pkState.status !== "active") return prev;
            const myBoost = climax.snipeSide === "me" ? climax.snipeCoins : 0;
            const oppBoost = climax.snipeSide === "opponent" ? climax.snipeCoins : 0;
            return {
              ...prev,
              pkState: {
                ...prev.pkState,
                myScore: prev.pkState.myScore + myBoost,
                opponentScore: prev.pkState.opponentScore + oppBoost,
                snipeAlert: climax.snipeAnnouncement,
                punishmentText: climax.punishmentText,
              },
              danmaku: [
                ...prev.danmaku,
                {
                  id: makeId("dmk"),
                  kind: "pk_notice",
                  senderName: "PK 战报",
                  text: `⚡ 压哨偷塔！${climax.snipeAnnouncement}`,
                  createdAt: now,
                },
              ].slice(-140),
            };
          });
          showBannerEffect({
            id: makeId("fx_pk"),
            kind: "gift_banner",
            title: "⚡ 最后时刻偷塔反杀！",
            subtitle: climax.snipeAnnouncement,
            icon: "⚔️",
            accentColor: "#f97316",
          });
        }).catch(() => {});
      }

      // 倒计时归零结算胜负与惩罚
      if (remain === 0) {
        const now = new Date().toISOString();
        commitRoom((prev) => {
          if (!prev.pkState || prev.pkState.status !== "active") return prev;
          const winner: "me" | "opponent" | "draw" =
            prev.pkState.myScore > prev.pkState.opponentScore
              ? "me"
              : prev.pkState.myScore < prev.pkState.opponentScore
                ? "opponent"
                : "draw";
          const punishment = prev.pkState.punishmentText || "败方对着镜头用夹子音夸赢家 10 秒！";
          const resultLine =
            winner === "me"
              ? `🏆 PK 获胜！（${prev.pkState.myScore} : ${prev.pkState.opponentScore}）对手接受惩罚：${punishment}`
              : winner === "opponent"
                ? `💥 惜败对手（${prev.pkState.myScore} : ${prev.pkState.opponentScore}），惩罚整活：${punishment}`
                : `🤝 罕见平局！（${prev.pkState.myScore} : ${prev.pkState.opponentScore}）双方握手整活！`;
          return {
            ...prev,
            pkState: {
              ...prev.pkState,
              status: "punishment",
              winner,
              punishmentText: punishment,
            },
            danmaku: [
              ...prev.danmaku,
              {
                id: makeId("dmk"),
                kind: "pk_notice",
                senderName: "PK 结算",
                text: resultLine,
                createdAt: now,
              },
            ].slice(-140),
          };
        });
      }
    };

    updateTimer();
    const timer = window.setInterval(updateTimer, 1000);
    return () => window.clearInterval(timer);
  }, [commitRoom, isLiveRunning, ownerUserId, room.pkState?.status, room.pkState?.endsAt, showBannerEffect]);

  // ── 主播发送发言 / 动作，或观众发弹幕 ────────────────────────────────────────

  const handleSendInput = async () => {
    const text = draftText.trim();
    if (!text) return;
    setDraftText("");
    const now = new Date().toISOString();

    if (isHost) {
      const dmkItem: XhsLiveDanmakuItem = {
        id: makeId("dmk"),
        kind: inputMode === "action" ? "host_action" : "host_speech",
        senderAccountId: room.hostAccountId,
        senderName: room.hostNickname,
        text: inputMode === "action" ? `（${text}）` : text,
        createdAt: now,
      };
      commitRoom(prev => ({
        ...prev,
        danmaku: [...prev.danmaku, dmkItem].slice(-140),
      }));
      void requestDanmakuBatch({
        hostRecentLine: inputMode === "speech" ? text : undefined,
        hostActionLine: inputMode === "action" ? text : undefined,
        force: true,
      });
      return;
    }

    // 围观模式：用户发弹幕
    const userName = activeUserAccount?.nickname || "我";
    const userDmk: XhsLiveDanmakuItem = {
      id: makeId("dmk"),
      kind: "chat",
      senderAccountId: activeUserAccount?.id,
      senderName: userName,
      wealthLevel: economy.wealthLevel,
      text,
      createdAt: now,
    };
    commitRoom(prev => ({
      ...prev,
      danmaku: [...prev.danmaku, userDmk].slice(-140),
    }));

    // 若触发了福袋口令，顺便自动参与福袋
    if (room.luckyBag && room.luckyBag.condition === "comment" && !room.luckyBag.userClaimed) {
      if (!room.luckyBag.keyword || text.includes(room.luckyBag.keyword)) {
        handleClaimLuckyBag();
      }
    }

    if (watchReplying) return;
    setWatchReplying(true);
    try {
      const reply = await generateWatchRoomHostResponseWithAI({
        ownerUserId,
        room: roomRef.current,
        userNickname: userName,
        userWealthLevel: economy.wealthLevel,
        userDanmaku: text,
      });
      if (!mountedRef.current) return;
      const replyNow = new Date().toISOString();
      const added: XhsLiveDanmakuItem[] = [];
      if (reply.hostAction) {
        added.push({
          id: makeId("dmk"),
          kind: "host_action",
          senderAccountId: room.hostAccountId,
          senderName: room.hostNickname,
          text: `（${reply.hostAction}）`,
          createdAt: replyNow,
        });
      }
      added.push({
        id: makeId("dmk"),
        kind: "host_speech",
        senderAccountId: room.hostAccountId,
        senderName: room.hostNickname,
        text: reply.hostSpeech,
        createdAt: replyNow,
      });
      commitRoom(prev => ({
        ...prev,
        danmaku: [...prev.danmaku, ...added].slice(-140),
      }));
      if (reply.crowdDanmaku.length > 0) {
        pendingQueueRef.current = [...reply.crowdDanmaku, ...pendingQueueRef.current].slice(0, 28);
      }
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "主播暂时没看到你的弹幕，请检查 API 配置。");
    } finally {
      if (mountedRef.current) setWatchReplying(false);
    }
  };

  // ── 观众刷礼物冲榜（真实扣薯币 + 升财富等级） ─────────────────────────────────

  const selectedGift: XhsGiftDefinition | null = useMemo(
    () => activeGifts.find(g => g.id === selectedGiftId) ?? activeGifts[0] ?? null,
    [activeGifts, selectedGiftId],
  );

  const handleSendUserGift = async () => {
    if (!selectedGift) {
      onNotice?.("当前暂无已上架礼物，请先在「管理礼物档位」中上架礼物。");
      return;
    }
    const res = spendUserCoinsForLiveGift({
      ownerUserId,
      gift: selectedGift,
      count: giftCount,
      hostNickname: room.hostNickname,
    });
    if (!res.ok || !res.economy) {
      onNotice?.(res.error || "薯币不足，请先充值。");
      return;
    }

    setEconomy(res.economy);
    onDataChanged();
    const totalCoins = selectedGift.coins * giftCount;
    const userName = activeUserAccount?.nickname || "我";
    const userAccId = activeUserAccount?.id || `u_${ownerUserId}`;
    const userAvatar = activeUserAccount?.avatar || pickXhsDefaultAvatar(`user:${ownerUserId}`);
    const now = new Date().toISOString();

    commitRoom((prev) => ({
      ...prev,
      earnedBeans: prev.earnedBeans + totalCoins,
      contributors: mergeLiveContributorsV2(prev.contributors, [
        {
          accountId: userAccId,
          nickname: userName,
          avatar: userAvatar,
          wealthLevel: res.economy!.wealthLevel,
          coins: totalCoins,
        },
      ]),
      pkState: prev.pkState && prev.pkState.status === "active"
        ? { ...prev.pkState, myScore: prev.pkState.myScore + totalCoins }
        : prev.pkState,
      danmaku: [
        ...prev.danmaku,
        {
          id: makeId("dmk"),
          kind: "gift",
          senderAccountId: userAccId,
          senderName: userName,
          wealthLevel: res.economy!.wealthLevel,
          text: `送出了 ${selectedGift.icon} ${selectedGift.name} ×${giftCount}`,
          giftId: selectedGift.id,
          giftName: selectedGift.name,
          giftIcon: selectedGift.icon,
          ...(selectedGift.imageAssetId ? { giftImageAssetId: selectedGift.imageAssetId } : {}),
          giftCoins: totalCoins,
          giftCount,
          createdAt: now,
        },
      ].slice(-140),
    }));

    if (selectedGift.effectTier === "fullscreen" || selectedGift.effectTier === "banner") {
      showBannerEffect({
        id: makeId("fx_gift"),
        kind: selectedGift.effectTier === "fullscreen" ? "gift_fullscreen" : "gift_banner",
        title: `${userName} 豪刷 ${selectedGift.name} ×${giftCount}`,
        subtitle: `价值 ${totalCoins.toLocaleString()} 薯币${res.leveledUp ? ` · 晋升 Lv.${res.newLevel}！` : ""}`,
        icon: selectedGift.icon,
        imageAssetId: selectedGift.imageAssetId,
        accentColor: selectedGift.accentColor,
      });
    } else {
      showSmallGiftStrip({
        id: makeId("fx_strip"),
        senderName: userName,
        giftName: selectedGift.name,
        giftIcon: selectedGift.icon,
        imageAssetId: selectedGift.imageAssetId,
        count: giftCount,
        coins: totalCoins,
        accentColor: selectedGift.accentColor,
      });
      if (res.leveledUp) {
        onNotice?.(`恭喜财富等级晋升至 Lv.${res.newLevel}！`);
      }
    }

    setGiftSheetOpen(false);

    // 围观直播间时，主播立刻回应用户的打赏
    if (!isHost) {
      setWatchReplying(true);
      try {
        const reply = await generateWatchRoomHostResponseWithAI({
          ownerUserId,
          room: roomRef.current,
          userNickname: userName,
          userWealthLevel: res.economy.wealthLevel,
          userGift: {
            name: selectedGift.name,
            icon: selectedGift.icon,
            coins: selectedGift.coins,
            count: giftCount,
          },
        });
        if (!mountedRef.current) return;
        const replyNow = new Date().toISOString();
        commitRoom((prev) => ({
          ...prev,
          danmaku: [
            ...prev.danmaku,
            ...(reply.hostAction
              ? [{
                  id: makeId("dmk"),
                  kind: "host_action" as const,
                  senderAccountId: room.hostAccountId,
                  senderName: room.hostNickname,
                  text: `（${reply.hostAction}）`,
                  createdAt: replyNow,
                }]
              : []),
            {
              id: makeId("dmk"),
              kind: "host_speech" as const,
              senderAccountId: room.hostAccountId,
              senderName: room.hostNickname,
              text: reply.hostSpeech,
              createdAt: replyNow,
            },
          ].slice(-140),
        }));
        if (reply.crowdDanmaku.length > 0) {
          pendingQueueRef.current = [...reply.crowdDanmaku, ...pendingQueueRef.current].slice(0, 28);
        }
      } catch {
        // 忽略主播回复失败
      } finally {
        if (mountedRef.current) setWatchReplying(false);
      }
    }
  };

  // ── 发起连麦 PK（随机 NPC 或邀请角色） ─────────────────────────────────────────

  const handleStartPk = (targetChar?: Character) => {
    pkClimaxTriggeredRef.current = false;
    let oppAccountId = "";
    let oppNickname = "";
    let oppAvatar = "";
    let oppCharId: string | undefined;

    if (targetChar) {
      const roster = getCharacterXhsRosterEntry(ownerUserId, targetChar.id);
      const pub = roster?.publicAccount;
      oppAccountId = pub?.id || `char_${targetChar.id}_main`;
      oppNickname = pub?.nickname || targetChar.name;
      oppAvatar = pub?.avatar || targetChar.avatar || pickXhsDefaultAvatar(`char:${targetChar.id}`);
      oppCharId = targetChar.id;
      involvedCharIdsRef.current.add(targetChar.id);
    } else {
      oppNickname = NPC_PK_OPPONENTS[Math.floor(Math.random() * NPC_PK_OPPONENTS.length)];
      oppAccountId = makeXiaohongshuNpcId(oppNickname);
      oppAvatar = pickXhsDefaultAvatar(`npc:${oppNickname}`);
    }

    const endsAt = new Date(Date.now() + 60 * 1000).toISOString();
    const now = new Date().toISOString();
    commitRoom(prev => ({
      ...prev,
      pkState: {
        status: "active",
        opponentAccountId: oppAccountId,
        opponentNickname: oppNickname,
        opponentAvatar: oppAvatar,
        opponentCharacterId: oppCharId,
        myScore: 0,
        opponentScore: Math.floor(40 + Math.random() * 120),
        endsAt,
      },
      danmaku: [
        ...prev.danmaku,
        {
          id: makeId("dmk"),
          kind: "pk_notice",
          senderName: "连麦 PK",
          text: `⚔️ 已与「${oppNickname}」开启 60 秒限时连麦 PK！家人们快刷礼物拉票冲血条！`,
          createdAt: now,
        },
      ].slice(-140),
    }));
    setPkModalOpen(false);
    void requestDanmakuBatch({
      triggerHint: `主播刚和「${oppNickname}」开启连麦 PK，观众疯狂刷弹幕拉票、有大佬准备偷塔`,
      force: true,
    });
  };

  const handleClosePk = () => {
    commitRoom(prev => ({ ...prev, pkState: undefined }));
  };

  // ── 抽粉丝 / 邀请嘉宾上麦 ──────────────────────────────────────────────────────

  const handleInviteMicGuest = async (targetCharId?: string) => {
    if (micLoading) return;
    if (room.micSlots.length >= 2) {
      onNotice?.("当前麦位已满（最多同时 2 位嘉宾连麦），可先请一位嘉宾下麦。");
      return;
    }
    setMicLoading(true);
    try {
      const res = await generateLiveMicGuestWithAI({
        ownerUserId,
        room: roomRef.current,
        targetCharacterId: targetCharId,
      });
      if (!mountedRef.current) return;
      if (res.slot.linkedCharacterId) {
        involvedCharIdsRef.current.add(res.slot.linkedCharacterId);
      }
      const now = new Date().toISOString();
      commitRoom(prev => ({
        ...prev,
        micSlots: [...prev.micSlots, res.slot],
        danmaku: [
          ...prev.danmaku,
          {
            id: makeId("dmk"),
            kind: "mic_speech",
            senderAccountId: res.slot.guestAccountId,
            senderName: res.slot.guestNickname,
            text: `🎙️ 已上麦：${res.openingLine}`,
            createdAt: now,
          },
        ].slice(-140),
      }));
      setMicModalOpen(false);
      void requestDanmakuBatch({
        triggerHint: `观众「${res.slot.guestNickname}」刚被抽中上麦说：“${res.openingLine}”，弹幕起哄热议`,
        force: true,
      });
    } catch (err) {
      onNotice?.(err instanceof Error ? err.message : "连麦邀请失败，请检查 LLM API。");
    } finally {
      if (mountedRef.current) setMicLoading(false);
    }
  };

  const handleToggleMuteMic = (guestAccountId: string) => {
    commitRoom(prev => ({
      ...prev,
      micSlots: prev.micSlots.map(s =>
        s.guestAccountId === guestAccountId ? { ...s, isMuted: !s.isMuted } : s,
      ),
    }));
  };

  const handleRemoveMic = (guestAccountId: string) => {
    commitRoom(prev => ({
      ...prev,
      micSlots: prev.micSlots.filter(s => s.guestAccountId !== guestAccountId),
    }));
  };

  // ── 发福袋 & 抢福袋 ────────────────────────────────────────────────────────────

  const handleLaunchLuckyBag = () => {
    const totalCoins = Math.max(10, Math.min(5000, Math.round(Number(bagCoinsInput) || 50)));
    const slots = Math.max(1, Math.min(50, Math.round(Number(bagSlotsInput) || 5)));
    if (economy.coins < totalCoins) {
      onNotice?.(`薯币不足（发福袋需 ${totalCoins} 薯币，当前 ${economy.coins} 薯币），请先充值。`);
      return;
    }
    const nextEco = saveXhsEconomyBucket(ownerUserId, {
      ...economy,
      coins: economy.coins - totalCoins,
      ledger: [
        {
          id: makeId("xhs_bag"),
          kind: "gift_out",
          coins: totalCoins,
          note: `直播间发放福袋（${totalCoins} 薯币 / ${slots} 份）`,
          createdAt: new Date().toISOString(),
        },
        ...economy.ledger,
      ].slice(0, 80),
    });
    setEconomy(nextEco);
    onDataChanged();

    const keyword = bagKeywordInput.trim() || "主播越来越火";
    const endsAt = new Date(Date.now() + 90 * 1000).toISOString();
    const now = new Date().toISOString();
    commitRoom(prev => ({
      ...prev,
      viewerCount: prev.viewerCount + 35 + Math.floor(Math.random() * 45),
      peakViewerCount: Math.max(prev.peakViewerCount, prev.viewerCount + 80),
      luckyBag: {
        id: makeId("bag"),
        totalCoins,
        slots,
        endsAt,
        condition: bagCondition,
        keyword,
        claimedBy: [],
      },
      danmaku: [
        ...prev.danmaku,
        {
          id: makeId("dmk"),
          kind: "system",
          senderName: "福袋播报",
          text: `🧧 主播发出了 ${totalCoins} 薯币超级福袋（${slots}份）！${bagCondition === "comment" ? `刷口令「${keyword}」参与` : "关注主播即可参与"}！`,
          createdAt: now,
        },
      ].slice(-140),
    }));
    setLuckyBagModalOpen(false);
    void requestDanmakuBatch({
      triggerHint: `主播刚发了 ${totalCoins} 薯币大福袋，口令是「${keyword}」，一大波路人涌入刷口令抢福袋`,
      force: true,
    });
  };

  const handleClaimLuckyBag = () => {
    const bag = roomRef.current.luckyBag;
    if (!bag || bag.userClaimed) return;
    const reward = Math.max(1, Math.min(bag.totalCoins, Math.ceil(bag.totalCoins / Math.max(1, bag.slots))));
    const latestEco = loadXhsEconomyBucket(ownerUserId);
    const nextEco = saveXhsEconomyBucket(ownerUserId, {
      ...latestEco,
      coins: latestEco.coins + reward,
      ledger: [
        {
          id: makeId("xhs_bag_in"),
          kind: "recharge",
          coins: reward,
          note: `抢到「${room.hostNickname}」直播间福袋 +${reward} 薯币`,
          createdAt: new Date().toISOString(),
        },
        ...latestEco.ledger,
      ].slice(0, 80),
    });
    setEconomy(nextEco);
    onDataChanged();
    commitRoom(prev => ({
      ...prev,
      luckyBag: prev.luckyBag
        ? { ...prev.luckyBag, userClaimed: true, claimedBy: [...prev.luckyBag.claimedBy, activeUserAccount?.nickname || "我"] }
        : undefined,
    }));
    onNotice?.(`🎉 手气不错！抢到福袋 +${reward} 薯币`);
  };

  // ── 主播关播：生成战报 + 沉淀热搜候选 + 写入角色跨 APP 记忆 ──────────────────

  const handleEndLiveBroadcast = () => {
    // 立即停拉
    sessionEpochRef.current += 1;
    inFlightBatchRef.current = false;
    setFetchingBatch(false);
    if (playbackTimerRef.current !== null) {
      window.clearTimeout(playbackTimerRef.current);
      playbackTimerRef.current = null;
    }

    const snap = roomRef.current;
    const endedAt = new Date().toISOString();
    const durationSec = Math.max(
      15,
      Math.round((new Date(endedAt).getTime() - new Date(snap.startedAt).getTime()) / 1000),
    );
    const top1 = snap.contributors[0];
    const withdrawableCny = computeWithdrawableCny(snap.earnedBeans);
    const involvedIds = Array.from(involvedCharIdsRef.current);

    // 拼接高光名场面摘要
    const highlightParts: string[] = [];
    if (top1) {
      highlightParts.push(`「${top1.nickname}」(Lv.${top1.wealthLevel}) 豪刷 ${top1.totalCoins} 薯币拿下榜一`);
    }
    if (snap.pkState) {
      highlightParts.push(
        `与「${snap.pkState.opponentNickname}」连麦 PK（${snap.pkState.myScore}:${snap.pkState.opponentScore}）${snap.pkState.snipeAlert ? `，${snap.pkState.snipeAlert}` : ""}`,
      );
    }
    if (snap.micSlots.length > 0) {
      highlightParts.push(`连麦嘉宾「${snap.micSlots.map(m => m.guestNickname).join("、")}」上麦制造名场面`);
    }
    if (highlightParts.length === 0) {
      highlightParts.push(`在线峰值达 ${snap.peakViewerCount} 人，收获 ${snap.likeCount} 点赞与 ${snap.newFollowersCount} 位新粉`);
    }

    const highlightHeadline = top1
      ? `${snap.hostNickname}直播间榜一大哥豪刷${top1.totalCoins}币`
      : snap.pkState
        ? `${snap.hostNickname}连麦PK名场面`
        : `${snap.hostNickname}直播《${snap.title.slice(0, 12)}》火出圈`;
    const highlightSummary = `《${snap.title}》直播间收官：${highlightParts.join("；")}。`;

    const report: XhsLiveSummaryReport = {
      durationSec,
      peakViewerCount: snap.peakViewerCount,
      totalLikes: snap.likeCount,
      earnedBeans: snap.earnedBeans,
      withdrawableCny,
      newFollowersCount: snap.newFollowersCount,
      topContributor: top1
        ? {
            accountId: top1.accountId,
            nickname: top1.nickname,
            totalCoins: top1.totalCoins,
            wealthLevel: top1.wealthLevel,
          }
        : undefined,
      highlightHeadline,
      highlightSummary,
      involvedCharacterIds: involvedIds,
      endedAt,
    };

    commitRoom(
      prev => ({
        ...prev,
        status: "ended",
        endedAt,
        summaryReport: report,
      }),
      { clearActive: true },
    );

    // 1. 名场面自动沉淀为热搜候选
    appendLiveHighlightAsHotTrendV2(ownerUserId, {
      keyword: highlightHeadline,
      summary: highlightSummary,
      heatValue: Math.max(180000, snap.peakViewerCount * 900 + snap.earnedBeans * 120),
      relatedAccountIds: [snap.hostAccountId, ...(top1 ? [top1.accountId] : [])],
    });

    // 2. 按 ownerUserId + participantIds 写入 lib/xiaohongshu-memory.ts（让角色在聊天 APP 里自然提起！）
    for (const charId of involvedIds) {
      const char = characters.find(c => c.id === charId);
      if (!char) continue;
      recordXiaohongshuLiveHighlightEvent({
        characterId: char.id,
        characterName: char.name,
        roomTitle: snap.title,
        summary: highlightSummary,
        ownerUserId,
        timestamp: endedAt,
      });
    }

    onDataChanged();
    setSummaryReport(report);
  };

  // 围观模式离房前若参与了角色主播直播间并有互动，也写记忆
  const handleExitRoom = () => {
    sessionEpochRef.current += 1;
    if (!isHost && room.hostCharacterId && room.danmaku.length > 3) {
      const char = characters.find(c => c.id === room.hostCharacterId);
      if (char) {
        const userGiftTotal = room.contributors.find(c => c.accountId === activeUserAccount?.id)?.totalCoins ?? 0;
        if (userGiftTotal > 0) {
          recordXiaohongshuLiveHighlightEvent({
            characterId: char.id,
            characterName: char.name,
            roomTitle: room.title,
            summary: `用户进入直播间互动并累计打赏 ${userGiftTotal} 薯币冲榜。`,
            ownerUserId,
          });
        }
      }
    }
    onExit();
  };

  const pkTotal = (room.pkState?.myScore ?? 0) + (room.pkState?.opponentScore ?? 0);
  const myPkPct = pkTotal > 0 ? Math.max(12, Math.min(88, Math.round(((room.pkState?.myScore ?? 0) / pkTotal) * 100))) : 50;

  return (
    <div className="xhs-live-room-screen">
      {/* 顶部主播栏 + 贡献榜前3 + 关闭 */}
      <header className="xhs-live-room-topbar">
        <button
          type="button"
          className="xhs-live-host-pill"
          onClick={() =>
            onOpenActorProfile({
              accountId: room.hostAccountId,
              authorName: room.hostNickname,
              contextSnippet: `小红书直播《${room.title}》（${room.category}）主播`,
            })
          }
        >
          <img
            src={resolveLiveAvatar({
              type: room.mode === "user_host" ? "user" : room.hostCharacterId ? "character" : "npc",
              id: room.hostCharacterId || room.hostAccountId,
              accountId: room.hostAccountId,
              name: room.hostNickname,
              avatar: room.hostAvatar,
            })}
            alt={room.hostNickname}
          />
          <div className="xhs-live-host-meta">
            <strong>{room.hostNickname}</strong>
            <span>{formatCompactCount(room.viewerCount)} 在线 · {formatCompactCount(room.likeCount)} 赞</span>
          </div>
        </button>

        <div className="xhs-live-topbar-right">
          {/* 实时贡献榜前三头像（点击可进榜一/二/三真实主页） */}
          <button
            type="button"
            className="xhs-live-top3-pill"
            onClick={() => setRankSheetOpen(true)}
            aria-label="查看实时贡献榜"
          >
            <Trophy size={13} />
            {room.contributors.length > 0 ? (
              <div className="xhs-live-top3-avatars">
                {room.contributors.slice(0, 3).map((c, idx) => (
                  <span key={c.accountId} className={`is-rank-${idx + 1}`}>
                    <img
                      src={resolveLiveAvatar({ accountId: c.accountId, name: c.nickname, avatar: c.avatar })}
                      alt={c.nickname}
                    />
                  </span>
                ))}
              </div>
            ) : (
              <span>贡献榜</span>
            )}
          </button>

          {isHost ? (
            <button
              type="button"
              className="xhs-live-icon-circle is-danger"
              onClick={handleEndLiveBroadcast}
              aria-label="结束直播"
              title="关播并生成战报"
            >
              <Power size={16} />
            </button>
          ) : null}

          <button
            type="button"
            className="xhs-live-icon-circle"
            onClick={handleExitRoom}
            aria-label="离开直播间"
          >
            <X size={17} />
          </button>
        </div>
      </header>

      {/* 次级信息条：直播标题 / 本场收益 / 节拍器状态 / 福袋 */}
      <div className="xhs-live-subbar">
        <span className="xhs-live-topic-chip">
          <b>{room.category}</b> {room.title}
        </span>

        {isHost ? (
          <button
            type="button"
            className="xhs-live-beans-chip"
            onClick={() => onOpenWallet("withdraw")}
          >
            <Coins size={12} />
            <span>收益 {room.earnedBeans} 币（可提 ¥{computeWithdrawableCny(room.earnedBeans)}）</span>
          </button>
        ) : (
          <button
            type="button"
            className="xhs-live-beans-chip"
            onClick={() => onOpenWallet("recharge")}
          >
            <Coins size={12} />
            <span>{economy.coins} 薯币</span>
          </button>
        )}

        <button
          type="button"
          className={`xhs-live-pause-chip ${pausedByUser ? "is-paused" : ""}`}
          onClick={() => setPausedByUser(prev => !prev)}
          title={pausedByUser ? "继续弹幕流" : "暂停弹幕流省 Token"}
        >
          {pausedByUser ? <Play size={11} /> : <Pause size={11} />}
          <span>{pausedByUser ? "已暂停" : fetchingBatch ? "导演拉流中" : "实时中"}</span>
        </button>
      </div>

      {/* 福袋浮标 */}
      {room.luckyBag ? (
        <div className="xhs-live-bag-strip">
          <div className="xhs-live-bag-copy">
            <span>🧧</span>
            <strong>{room.luckyBag.totalCoins} 薯币福袋 · {room.luckyBag.slots} 份</strong>
            <em>
              {room.luckyBag.condition === "comment"
                ? `口令：${room.luckyBag.keyword || "参与福袋"}`
                : "关注主播即可领"}
            </em>
          </div>
          {!isHost ? (
            <button
              type="button"
              className="xhs-live-bag-claim-btn"
              onClick={handleClaimLuckyBag}
              disabled={room.luckyBag.userClaimed}
            >
              {room.luckyBag.userClaimed ? "已领" : "抢福袋"}
            </button>
          ) : (
            <span className="xhs-live-bag-stat">人气拉升中</span>
          )}
        </div>
      ) : null}

      {/* 连麦 PK 双向实时血条区 */}
      {room.pkState ? (
        <div className="xhs-live-pk-panel">
          <div className="xhs-live-pk-head">
            <button
              type="button"
              className="xhs-live-pk-side"
              onClick={() =>
                onOpenActorProfile({
                  accountId: room.hostAccountId,
                  authorName: room.hostNickname,
                })
              }
            >
              <strong>我方 {room.pkState.myScore}</strong>
            </button>
            <span className="xhs-live-pk-timer">
              <Swords size={12} />
              {room.pkState.status === "active"
                ? `PK ${formatDuration(pkSecondsLeft)}`
                : room.pkState.winner === "me"
                  ? "我方胜"
                  : room.pkState.winner === "opponent"
                    ? "对手胜"
                    : "平局"}
            </span>
            <button
              type="button"
              className="xhs-live-pk-side is-right"
              onClick={() =>
                onOpenActorProfile({
                  accountId: room.pkState!.opponentAccountId,
                  authorName: room.pkState!.opponentNickname,
                  contextSnippet: `连麦 PK 对手主播`,
                })
              }
            >
              <strong>{room.pkState.opponentNickname} {room.pkState.opponentScore}</strong>
            </button>
          </div>
          <div className="xhs-live-pk-bar">
            <div className="xhs-live-pk-fill-me" style={{ width: `${myPkPct}%` }} />
            <div className="xhs-live-pk-fill-opp" style={{ width: `${100 - myPkPct}%` }} />
          </div>
          {room.pkState.snipeAlert ? (
            <div className="xhs-live-pk-snipe">⚡ {room.pkState.snipeAlert}</div>
          ) : null}
          {room.pkState.status === "punishment" && room.pkState.punishmentText ? (
            <div className="xhs-live-pk-punish">
              <span>🎭 惩罚整活：{room.pkState.punishmentText}</span>
              {isHost ? (
                <button type="button" onClick={handleClosePk}>结束本局</button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* 连麦嘉宾麦位区（点击任意麦位嘉宾可跳转真实主页，马甲零剧透） */}
      {room.micSlots.length > 0 ? (
        <div className="xhs-live-mic-strip">
          {room.micSlots.map((slot) => (
            <div key={slot.guestAccountId} className="xhs-live-mic-card">
              <button
                type="button"
                className="xhs-live-mic-guest"
                onClick={() =>
                  onOpenActorProfile({
                    accountId: slot.guestAccountId,
                    authorName: slot.guestNickname,
                    contextSnippet: `直播间上麦连麦嘉宾，曾说：${slot.recentLines[0] || ""}`,
                  })
                }
              >
                <img
                  src={resolveLiveAvatar({
                    accountId: slot.guestAccountId,
                    name: slot.guestNickname,
                    avatar: slot.guestAvatar,
                  })}
                  alt={slot.guestNickname}
                />
                <div>
                  <strong>{slot.guestNickname}</strong>
                  <span>{slot.recentLines[slot.recentLines.length - 1] || "连麦中..."}</span>
                </div>
              </button>
              {isHost ? (
                <div className="xhs-live-mic-ops">
                  <button
                    type="button"
                    onClick={() => handleToggleMuteMic(slot.guestAccountId)}
                    aria-label={slot.isMuted ? "取消静音" : "静音"}
                  >
                    {slot.isMuted ? <MicOff size={13} /> : <Mic size={13} />}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleRemoveMic(slot.guestAccountId)}
                    aria-label="请下麦"
                  >
                    <X size={13} />
                  </button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {/* 高等级大佬进场横幅 / 大额与神豪克制流光飘屏（固定上区，绝不遮挡画面中央主播脸部） */}
      {activeEffect ? (
        <div
          key={activeEffect.id}
          className={`xhs-live-fx-banner is-${activeEffect.kind} ${activeEffect.tier ? `is-tier-${activeEffect.tier}` : ""}`}
          style={activeEffect.accentColor ? ({ "--xhs-fx-accent": activeEffect.accentColor } as CSSProperties) : undefined}
        >
          <span className="xhs-live-fx-icon">
            {activeEffect.imageAssetId && giftImageMap[activeEffect.imageAssetId] ? (
              <img src={giftImageMap[activeEffect.imageAssetId]} alt="" className="xhs-gift-custom-img" />
            ) : (
              activeEffect.icon || "👑"
            )}
          </span>
          <div className="xhs-live-fx-copy">
            <strong>{activeEffect.title}</strong>
            <span>{activeEffect.subtitle}</span>
          </div>
          {activeEffect.kind === "gift_fullscreen" ? (
            <span className="xhs-live-fx-badge">至尊礼遇</span>
          ) : null}
        </div>
      ) : null}

      {/* 中央画面氛围提示（视觉锚点） */}
      <div className="xhs-live-stage-ambient">
        <div className="xhs-live-stage-ring">
          <img
            src={resolveLiveAvatar({
              type: room.mode === "user_host" ? "user" : room.hostCharacterId ? "character" : "npc",
              id: room.hostCharacterId || room.hostAccountId,
              accountId: room.hostAccountId,
              name: room.hostNickname,
              avatar: room.hostAvatar,
            })}
            alt={room.hostNickname}
          />
        </div>
        <p>{room.themePrompt}</p>
      </div>

      {/* 小额礼物细长流光横幅（紧贴左下角弹幕区上方，克制不糊脸） */}
      {smallGiftStrip ? (
        <div className="xhs-live-fx-strip-slot">
          <div
            key={smallGiftStrip.id}
            className="xhs-live-fx-strip"
            style={smallGiftStrip.accentColor ? ({ "--xhs-fx-accent": smallGiftStrip.accentColor } as CSSProperties) : undefined}
          >
            <span className="xhs-live-fx-strip-icon">
              {smallGiftStrip.imageAssetId && giftImageMap[smallGiftStrip.imageAssetId] ? (
                <img src={giftImageMap[smallGiftStrip.imageAssetId]} alt={smallGiftStrip.giftName} />
              ) : (
                smallGiftStrip.giftIcon
              )}
            </span>
            <div className="xhs-live-fx-strip-copy">
              <strong>{smallGiftStrip.senderName}</strong>
              <span>送出 {smallGiftStrip.giftName}</span>
            </div>
            <em className="xhs-live-fx-strip-combo">×{smallGiftStrip.count}</em>
          </div>
        </div>
      ) : null}

      {/* 实时滚动弹幕区（严格零 backdrop-filter + overscroll-behavior-y: contain） */}
      <div ref={danmakuScrollRef} className="xhs-live-danmaku-scroll">
        {room.danmaku.map((item) => {
          const badgeTier = item.wealthLevel ? getWealthBadgeTier(item.wealthLevel) : null;
          const clickable = Boolean(item.senderAccountId) && item.kind !== "system" && item.kind !== "pk_notice";
          const inlineGiftImg = item.giftImageAssetId ? giftImageMap[item.giftImageAssetId] : undefined;
          return (
            <div key={item.id} className={`xhs-live-dmk-row is-${item.kind}`}>
              {item.wealthLevel && item.kind !== "host_speech" && item.kind !== "host_action" && item.kind !== "system" ? (
                <em className={`xhs-live-lv-tag is-tier-${badgeTier?.tier || "bronze"}`}>
                  Lv.{item.wealthLevel}
                </em>
              ) : null}
              {item.fanBadge ? (
                <em className="xhs-live-fan-tag">{item.fanBadge}</em>
              ) : null}
              {clickable ? (
                <button
                  type="button"
                  className="xhs-live-dmk-sender"
                  onClick={() =>
                    onOpenActorProfile({
                      accountId: item.senderAccountId,
                      authorName: item.senderName,
                      contextSnippet: `在《${room.title}》直播间发言：“${item.text}”`,
                    })
                  }
                >
                  {item.senderName}
                </button>
              ) : (
                <span className="xhs-live-dmk-sender is-static">{item.senderName}</span>
              )}
              <span className="xhs-live-dmk-text">
                {item.kind === "host_speech" ? `：${item.text}` : item.kind === "host_action" ? ` ${item.text}` : `：${item.text}`}
              </span>
              {inlineGiftImg ? (
                <img src={inlineGiftImg} alt={item.giftName || "礼物"} className="xhs-live-dmk-gift-thumb" />
              ) : null}
            </div>
          );
        })}
      </div>

      {/* 底部输入与玩法工具栏 */}
      <footer className="xhs-live-bottom-bar">
        {isHost ? (
          <div className="xhs-live-host-mode-pills">
            <button
              type="button"
              className={inputMode === "speech" ? "is-active" : ""}
              onClick={() => setInputMode("speech")}
            >
              主播发言
            </button>
            <button
              type="button"
              className={inputMode === "action" ? "is-active" : ""}
              onClick={() => setInputMode("action")}
            >
              镜头动作/整活
            </button>
          </div>
        ) : null}

        <div className="xhs-live-bottom-row">
          <div className="xhs-live-input-pill">
            <input
              value={draftText}
              placeholder={
                isHost
                  ? inputMode === "action"
                    ? "输入动作/整活（如：对着镜头比心）..."
                    : "对着镜头跟观众聊点什么..."
                  : watchReplying
                    ? "主播正在看你的消息..."
                    : "发一条实时弹幕..."
              }
              onChange={e => setDraftText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleSendInput();
                }
              }}
            />
            <button
              type="button"
              className="xhs-live-send-btn"
              onClick={() => void handleSendInput()}
              disabled={!draftText.trim() || watchReplying}
              aria-label="发送"
            >
              {watchReplying ? <Loader2 size={15} className="cp-spin" /> : <Send size={15} />}
            </button>
          </div>

          <div className="xhs-live-action-btns">
            {isHost ? (
              <>
                <button
                  type="button"
                  className="xhs-live-tool-circle"
                  onClick={() => setPkModalOpen(true)}
                  title="连麦 PK"
                >
                  <Swords size={17} />
                </button>
                {room.allowMic ? (
                  <button
                    type="button"
                    className="xhs-live-tool-circle"
                    onClick={() => setMicModalOpen(true)}
                    title="抽粉丝/嘉宾上麦"
                  >
                    <Mic size={17} />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="xhs-live-tool-circle"
                  onClick={() => setLuckyBagModalOpen(true)}
                  title="发福袋拉人气"
                >
                  <Sparkles size={17} />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="xhs-live-tool-circle is-gift"
                  onClick={() => setGiftSheetOpen(true)}
                  title="送礼物冲榜"
                >
                  <Gift size={18} />
                </button>
                <button
                  type="button"
                  className="xhs-live-tool-circle is-like"
                  onClick={() => {
                    commitRoom(prev => ({ ...prev, likeCount: prev.likeCount + 10 }));
                  }}
                  title="狂点小红心"
                >
                  <Heart size={18} fill="currentColor" />
                </button>
              </>
            )}
          </div>
        </div>
      </footer>

      {/* 观众送礼物面板（4 大分组横切 + ×1/×10/×66/×99/×520 连击 + 礼物工坊入口） */}
      {giftSheetOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setGiftSheetOpen(false)}>
          <section
            className="xhs-live-sheet xhs-live-gift-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="选择礼物打赏"
          >
            <header className="xhs-live-sheet-head">
              <div className="xhs-live-gift-head-left">
                <div className="xhs-v2-sheet-title-wrap xhs-live-gift-title-wrap">
                  <Gift size={16} />
                  <strong>礼物打赏</strong>
                </div>
                <span>余额 {economy.coins.toLocaleString()} 薯币 · Lv.{economy.wealthLevel}</span>
              </div>
              <div className="xhs-live-gift-head-actions">
                <button
                  type="button"
                  className="xhs-live-manage-mini"
                  onClick={() => setGiftWorkshopOpen(true)}
                >
                  <SlidersHorizontal size={12} />
                  <span>管理礼物档位</span>
                </button>
                <button
                  type="button"
                  className="xhs-live-recharge-mini"
                  onClick={() => {
                    setGiftSheetOpen(false);
                    onOpenWallet("recharge");
                  }}
                >
                  <span>充值</span>
                  <ChevronRight size={13} />
                </button>
              </div>
            </header>

            <div className="xhs-live-gift-tabs" role="tablist" aria-label="礼物分组">
              {XHS_GIFT_CATEGORIES.map((cat) => {
                const count = activeGifts.filter(g => g.category === cat.id).length;
                const isActive = giftCategory === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`xhs-live-gift-tab ${isActive ? "is-active" : ""}`}
                    onClick={() => {
                      setGiftCategory(cat.id);
                      const first = activeGifts.find(g => g.category === cat.id);
                      if (first) setSelectedGiftId(first.id);
                    }}
                  >
                    <span>{cat.label}</span>
                    <em>{count}</em>
                  </button>
                );
              })}
            </div>

            <div className="xhs-live-gift-grid">
              {giftsInCategory.length === 0 ? (
                <div className="xhs-live-gift-empty">
                  该分组暂无已上架礼物，点击右上角「管理礼物档位」即可新增或上架
                </div>
              ) : giftsInCategory.map((gift) => {
                const imgUrl = gift.imageAssetId ? giftImageMap[gift.imageAssetId] : undefined;
                const isSelected = selectedGift?.id === gift.id;
                return (
                  <button
                    key={gift.id}
                    type="button"
                    className={`xhs-live-gift-item is-tier-${gift.effectTier} ${isSelected ? "is-selected" : ""}`}
                    style={isSelected ? ({ "--xhs-gift-accent": gift.accentColor } as CSSProperties) : undefined}
                    onClick={() => setSelectedGiftId(gift.id)}
                  >
                    {gift.effectTier === "fullscreen" ? (
                      <i className="xhs-live-gift-tier-pill is-supreme">至尊</i>
                    ) : gift.effectTier === "banner" ? (
                      <i className="xhs-live-gift-tier-pill">飘屏</i>
                    ) : null}
                    <span className="xhs-live-gift-emoji">
                      {imgUrl ? (
                        <img src={imgUrl} alt={gift.name} className="xhs-gift-custom-img" />
                      ) : (
                        gift.icon
                      )}
                    </span>
                    <strong>{gift.name}</strong>
                    <em>{gift.coins.toLocaleString()} 币</em>
                  </button>
                );
              })}
            </div>

            <footer className="xhs-live-gift-footer">
              <div className="xhs-live-gift-count-row" aria-label="快捷连击数">
                {XHS_GIFT_COMBO_PRESETS.map(cnt => (
                  <button
                    key={cnt}
                    type="button"
                    className={giftCount === cnt ? "is-active" : ""}
                    onClick={() => setGiftCount(cnt)}
                  >
                    ×{cnt}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="xhs-v2-primary-btn xhs-live-gift-send-btn"
                onClick={() => void handleSendUserGift()}
                disabled={!selectedGift}
              >
                <Gift size={14} />
                <span>
                  {selectedGift
                    ? `打赏 ${(selectedGift.coins * giftCount).toLocaleString()} 薯币`
                    : "暂无礼物"}
                </span>
              </button>
            </footer>
          </section>
        </div>
      ) : null}

      {/* 直播间内直达自定义礼物工坊 */}
      {giftWorkshopOpen ? (
        <XhsGiftWorkshopModal
          ownerUserId={ownerUserId}
          onClose={() => setGiftWorkshopOpen(false)}
          onUpdated={(nextEco) => {
            setEconomy(nextEco);
            onDataChanged();
          }}
          onNotice={onNotice}
        />
      ) : null}

      {/* 实时贡献榜弹窗（点击任意大佬跳转真实主页） */}
      {rankSheetOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setRankSheetOpen(false)}>
          <section
            className="xhs-live-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="实时礼物贡献榜"
          >
            <header className="xhs-live-sheet-head">
              <div>
                <strong><Trophy size={15} />实时贡献榜</strong>
                <span>共 {room.contributors.length} 位打赏观众</span>
              </div>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setRankSheetOpen(false)}>
                <X size={16} />
              </button>
            </header>
            <div className="xhs-live-rank-list">
              {room.contributors.length === 0 ? (
                <div className="xhs-v2-empty-hint">暂无打赏记录，快来争抢本场榜一大哥！</div>
              ) : room.contributors.map((item, idx) => (
                <button
                  key={item.accountId}
                  type="button"
                  className="xhs-live-rank-row"
                  onClick={() => {
                    setRankSheetOpen(false);
                    onOpenActorProfile({
                      accountId: item.accountId,
                      authorName: item.nickname,
                      contextSnippet: `《${room.title}》直播间榜第 ${idx + 1} 名，贡献 ${item.totalCoins} 薯币`,
                    });
                  }}
                >
                  <span className={`xhs-live-rank-num is-top-${idx + 1}`}>{idx + 1}</span>
                  <img
                    src={resolveLiveAvatar({
                      accountId: item.accountId,
                      name: item.nickname,
                      avatar: item.avatar,
                    })}
                    alt={item.nickname}
                  />
                  <div className="xhs-live-rank-info">
                    <strong>{item.nickname}</strong>
                    <em>Lv.{item.wealthLevel} · {getWealthBadgeTier(item.wealthLevel).label}</em>
                  </div>
                  <b>{item.totalCoins.toLocaleString()} 币</b>
                </button>
              ))}
            </div>
          </section>
        </div>
      ) : null}

      {/* 发起连麦 PK 弹窗 */}
      {pkModalOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setPkModalOpen(false)}>
          <section
            className="xhs-live-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="发起连麦 PK"
          >
            <header className="xhs-live-sheet-head">
              <div>
                <strong><Swords size={15} />开启 60 秒连麦 PK</strong>
                <span>双向实时血条 · 末段大哥偷塔反杀 · 败方惩罚整活</span>
              </div>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setPkModalOpen(false)}>
                <X size={16} />
              </button>
            </header>

            <div className="xhs-live-modal-body">
              <button
                type="button"
                className="xhs-v2-primary-btn"
                onClick={() => handleStartPk()}
              >
                <Swords size={15} />
                <span>随机匹配在线主播 PK</span>
              </button>

              {characters.length > 0 ? (
                <>
                  <div className="xhs-live-modal-subhead">或邀请关注圈角色连麦 PK：</div>
                  <div className="xhs-live-char-pick-list">
                    {characters.slice(0, 8).map(c => (
                      <button
                        key={c.id}
                        type="button"
                        className="xhs-live-char-pick-row"
                        onClick={() => handleStartPk(c)}
                      >
                        <img src={c.avatar || pickXhsDefaultAvatar(`char:${c.id}`)} alt={c.name} />
                        <span>{c.name}</span>
                        <em>邀请 PK</em>
                      </button>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}

      {/* 抽粉丝 / 嘉宾上麦弹窗 */}
      {micModalOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setMicModalOpen(false)}>
          <section
            className="xhs-live-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="抽观众或嘉宾上麦"
          >
            <header className="xhs-live-sheet-head">
              <div>
                <strong><Mic size={15} />抽观众 / 嘉宾上麦</strong>
                <span>可能抽中搞笑真爱粉、嘴毒黑粉，或披着马甲潜伏的角色</span>
              </div>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setMicModalOpen(false)}>
                <X size={16} />
              </button>
            </header>

            <div className="xhs-live-modal-body">
              <button
                type="button"
                className="xhs-v2-primary-btn"
                onClick={() => void handleInviteMicGuest()}
                disabled={micLoading}
              >
                {micLoading ? <Loader2 size={15} className="cp-spin" /> : <Users size={15} />}
                <span>{micLoading ? "正在接通语音连麦..." : "随机抽取一名幸运观众上麦"}</span>
              </button>

              {characters.length > 0 ? (
                <>
                  <div className="xhs-live-modal-subhead">或点名邀请角色上麦（若对方藏着马甲则以马甲连麦）：</div>
                  <div className="xhs-live-char-pick-list">
                    {characters.slice(0, 8).map(c => (
                      <button
                        key={c.id}
                        type="button"
                        className="xhs-live-char-pick-row"
                        onClick={() => void handleInviteMicGuest(c.id)}
                        disabled={micLoading}
                      >
                        <img src={c.avatar || pickXhsDefaultAvatar(`char:${c.id}`)} alt={c.name} />
                        <span>{c.name}</span>
                        <em>邀上麦</em>
                      </button>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          </section>
        </div>
      ) : null}

      {/* 发福袋拉人气弹窗 */}
      {luckyBagModalOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setLuckyBagModalOpen(false)}>
          <section
            className="xhs-live-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="发福袋拉人气"
          >
            <header className="xhs-live-sheet-head">
              <div>
                <strong>🧧 发直播间超级福袋</strong>
                <span>当前余额 {economy.coins.toLocaleString()} 薯币</span>
              </div>
              <button type="button" className="xhs-sheet-close-btn" onClick={() => setLuckyBagModalOpen(false)}>
                <X size={16} />
              </button>
            </header>
            <div className="xhs-live-modal-body">
              <div className="xhs-profile-edit-row-2">
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">TOTAL COINS <em>总薯币</em></span>
                  <input
                    type="number"
                    min={10}
                    className="xhs-profile-edit-pill"
                    value={bagCoinsInput}
                    onChange={e => setBagCoinsInput(e.target.value)}
                  />
                </div>
                <div className="xhs-profile-edit-field">
                  <span className="xhs-profile-edit-section-title">SLOTS <em>份数</em></span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    className="xhs-profile-edit-pill"
                    value={bagSlotsInput}
                    onChange={e => setBagSlotsInput(e.target.value)}
                  />
                </div>
              </div>
              <div className="xhs-v3-rule-row">
                <button
                  type="button"
                  className={bagCondition === "comment" ? "is-active" : ""}
                  onClick={() => setBagCondition("comment")}
                >
                  发口令参与
                </button>
                <button
                  type="button"
                  className={bagCondition === "follow" ? "is-active" : ""}
                  onClick={() => setBagCondition("follow")}
                >
                  关注主播参与
                </button>
              </div>
              {bagCondition === "comment" ? (
                <input
                  className="xhs-profile-edit-pill"
                  value={bagKeywordInput}
                  maxLength={24}
                  placeholder="设置参与口令，如：主播越来越火"
                  onChange={e => setBagKeywordInput(e.target.value)}
                />
              ) : null}
              <button type="button" className="xhs-v2-primary-btn" onClick={handleLaunchLuckyBag}>
                确认发放福袋拉人气
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {/* 关播战报全屏卡 */}
      {summaryReport ? (
        <div className="xhs-live-report-overlay">
          <div className="xhs-live-report-dialog">
            <div className="xhs-live-report-badge">
              <Sparkles size={14} /> 直播已收官 · 战报已生成
            </div>
            <h3>{room.title}</h3>
            <span className="xhs-live-report-duration">
              本场时长 {formatDuration(summaryReport.durationSec)} · 峰值在线 {summaryReport.peakViewerCount} 人
            </span>

            <div className="xhs-live-report-metrics">
              <div>
                <strong>{summaryReport.earnedBeans.toLocaleString()}</strong>
                <span>本场收益(币)</span>
              </div>
              <div>
                <strong>¥{summaryReport.withdrawableCny.toLocaleString()}</strong>
                <span>可提现收益</span>
              </div>
              <div>
                <strong>+{summaryReport.newFollowersCount}</strong>
                <span>本场涨粉</span>
              </div>
              <div>
                <strong>{formatCompactCount(summaryReport.totalLikes)}</strong>
                <span>本场获赞</span>
              </div>
            </div>

            {summaryReport.topContributor ? (
              <div className="xhs-live-report-top1">
                <Crown size={15} />
                <span>
                  本场榜一：<b>{summaryReport.topContributor.nickname}</b>（Lv.{summaryReport.topContributor.wealthLevel} · 贡献 {summaryReport.topContributor.totalCoins} 薯币）
                </span>
              </div>
            ) : null}

            <div className="xhs-live-report-highlight">
              <strong>名场面摘要（已沉淀为热搜候选并同步相关角色记忆）</strong>
              <p>{summaryReport.highlightSummary}</p>
            </div>

            <div className="xhs-live-report-actions">
              <button
                type="button"
                className="xhs-v2-ghost-btn"
                onClick={onExit}
              >
                返回直播广场
              </button>
              <button
                type="button"
                className="xhs-v2-primary-btn"
                onClick={() => {
                  onExit();
                  onOpenWallet("withdraw");
                }}
              >
                去提现 ¥{summaryReport.withdrawableCny}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
