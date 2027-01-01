"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  Camera,
  ChevronRight,
  Clock,
  Coins,
  Crown,
  FastForward,
  Gift,
  Headphones,
  Heart,
  Images,
  Loader2,
  Mic,
  MicOff,
  Pause,
  Play,
  Plus,
  Power,
  Radio,
  Send,
  SlidersHorizontal,
  Sparkles,
  Swords,
  Trophy,
  Users,
  Video,
  X,
} from "lucide-react";

import { getChatImageFromIndexedDB } from "@/lib/chat-asset-storage";
import { loadMediaObjectUrl } from "@/lib/media-cache-storage";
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
  generateLiveStageSnapshot,
  generateWatchRoomHostResponseWithAI,
  isLiveStageImageGenAvailable,
  type XhsLiveStageSnapshotTrigger,
} from "@/lib/xiaohongshu-live-engine";
import {
  XHS_V2_UPDATED_EVENT,
  appendLiveHighlightAsHotTrendV2,
  getCharacterXhsRosterEntry,
  loadXhsAccountsBucket,
  loadXhsEconomyBucket,
  loadXhsLivePreferences,
  mergeLiveContributorsV2,
  pickXhsDefaultAvatar,
  resolveXhsActorAvatar,
  saveXhsEconomyBucket,
  saveXhsLivePreferences,
  upsertLiveRoomV2,
} from "@/lib/xiaohongshu-v2-storage";
import {
  XHS_LIVE_INTERVAL_PRESETS,
  XHS_LIVE_MAX_INTERVAL_SEC,
  XHS_LIVE_MIN_INTERVAL_SEC,
  type XhsAccountProfile,
  type XhsAccountsBucket,
  type XhsEconomyBucket,
  type XhsGiftCategory,
  type XhsGiftDefinition,
  type XhsLiveDanmakuItem,
  type XhsLivePreferences,
  type XhsLiveRoomV2,
  type XhsLiveSummaryReport,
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
  /** 查角色手机 / 反查手机严格禁用打赏（防误扣角色/用户真钱） */
  disableGifting?: boolean;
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
  disableGifting = false,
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
  const [livePrefs, setLivePrefs] = useState<XhsLivePreferences>(() => loadXhsLivePreferences(ownerUserId));
  const [customIntervalInput, setCustomIntervalInput] = useState<string>(
    () => String(loadXhsLivePreferences(ownerUserId).intervalSec),
  );
  const [inputMode, setInputMode] = useState<"speech" | "action">("speech");
  const [draftText, setDraftText] = useState("");
  const [pausedByUser, setPausedByUser] = useState(false);
  const [isPageHidden, setIsPageHidden] = useState<boolean>(
    () => (typeof document !== "undefined" ? document.hidden : false),
  );
  const [fetchingBatch, setFetchingBatch] = useState(false);
  const [watchReplying, setWatchReplying] = useState(false);
  const [micLoading, setMicLoading] = useState(false);

  // 视频双模式舞台 & 抓拍回看状态
  const [stageCapturing, setStageCapturing] = useState(false);
  const [stageHistoryOpen, setStageHistoryOpen] = useState(false);
  const [viewingStageRef, setViewingStageRef] = useState<string | null>(initialRoom.stageMediaRef ?? null);
  const [stageMediaUrlMap, setStageMediaUrlMap] = useState<Record<string, string>>({});
  const [uploadedStageUrl, setUploadedStageUrl] = useState<string | null>(
    () => (initialRoom.stageImageAssetId && imageMap?.[initialRoom.stageImageAssetId] ? imageMap[initialRoom.stageImageAssetId] : null),
  );
  // 语音声控厅发言脉冲动效
  const [hostSpeaking, setHostSpeaking] = useState(false);

  const [settingsSheetOpen, setSettingsSheetOpen] = useState(false);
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

  // Refs 用于节拍器、定时拉流、生图取消守卫、后台停拉防烧 Token、与最新房间状态
  const roomRef = useRef<XhsLiveRoomV2>(initialRoom);
  roomRef.current = room;
  const economyRef = useRef<XhsEconomyBucket>(economy);
  economyRef.current = economy;
  const livePrefsRef = useRef<XhsLivePreferences>(livePrefs);
  livePrefsRef.current = livePrefs;
  const danmakuScrollRef = useRef<HTMLDivElement | null>(null);
  const pendingQueueRef = useRef<XhsLiveDanmakuItem[]>([]);
  const involvedCharIdsRef = useRef<Set<string>>(
    new Set(initialRoom.hostCharacterId ? [initialRoom.hostCharacterId] : []),
  );
  const sessionEpochRef = useRef<number>(1);
  const inFlightBatchRef = useRef<boolean>(false);
  const inFlightStageRef = useRef<boolean>(false);
  const stageAbortRef = useRef<AbortController | null>(null);
  const liveAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const firstFrameAttemptedRef = useRef<boolean>(false);
  const lastBatchAtRef = useRef<number>(0);
  const pkClimaxTriggeredRef = useRef<boolean>(false);
  const effectTimerRef = useRef<number | null>(null);
  const stripTimerRef = useRef<number | null>(null);
  const playbackTimerRef = useRef<number | null>(null);
  const intervalPollRef = useRef<number | null>(null);
  const speakingTimerRef = useRef<number | null>(null);
  const createdObjectUrlsRef = useRef<string[]>([]);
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
  const isAudioRoom = room.broadcastType === "audio";
  const isLiveRunning =
    room.status === "live" &&
    !summaryReport &&
    !pausedByUser &&
    !isPageHidden &&
    appVisible;
  const isLiveRunningRef = useRef<boolean>(isLiveRunning);
  isLiveRunningRef.current = isLiveRunning;

  const hostAvatarUrl = useMemo(
    () =>
      resolveLiveAvatar({
        type: room.mode === "user_host" ? "user" : room.hostCharacterId ? "character" : "npc",
        id: room.hostCharacterId || room.hostAccountId,
        accountId: room.hostAccountId,
        name: room.hostNickname,
        avatar: room.hostAvatar,
      }),
    [resolveLiveAvatar, room.mode, room.hostCharacterId, room.hostAccountId, room.hostNickname, room.hostAvatar],
  );

  // 当前生图 API 可用性（打开设置卡或开播时实时感知，未配齐时静默降级）
  const imageGenAvailability = useMemo(
    () => isLiveStageImageGenAvailable(room.hostCharacterId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [room.hostCharacterId, settingsSheetOpen],
  );

  // 解析用户自播上传的出镜图（IndexedDB）
  useEffect(() => {
    const assetId = room.stageImageAssetId;
    if (!assetId) {
      setUploadedStageUrl(null);
      return;
    }
    if (imageMap?.[assetId]) {
      setUploadedStageUrl(imageMap[assetId]);
      return;
    }
    let cancelled = false;
    getChatImageFromIndexedDB(assetId)
      .then((url) => {
        if (!cancelled && url) setUploadedStageUrl(url);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [room.stageImageAssetId, imageMap]);

  // 解析所有生图舞台 media-store:// 引用（含当前镜头与历史抓拍）
  const stageRefsKey = useMemo(() => {
    const set = new Set<string>();
    if (room.stageMediaRef) set.add(room.stageMediaRef);
    if (viewingStageRef) set.add(viewingStageRef);
    for (const item of room.stageMediaHistory ?? []) {
      if (item.mediaRef) set.add(item.mediaRef);
    }
    return Array.from(set).sort().join("|");
  }, [room.stageMediaRef, room.stageMediaHistory, viewingStageRef]);

  useEffect(() => {
    if (!stageRefsKey) return;
    const refs = stageRefsKey.split("|").filter(Boolean);
    let cancelled = false;
    for (const ref of refs) {
      if (stageMediaUrlMap[ref]) continue;
      loadMediaObjectUrl(ref)
        .then((url) => {
          if (!url) return;
          if (cancelled) {
            URL.revokeObjectURL(url);
            return;
          }
          createdObjectUrlsRef.current.push(url);
          setStageMediaUrlMap(prev => (prev[ref] ? prev : { ...prev, [ref]: url }));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stageRefsKey]);

  const activeStageMediaRef = viewingStageRef || room.stageMediaRef || null;
  const activeStageUrl =
    (activeStageMediaRef ? stageMediaUrlMap[activeStageMediaRef] : undefined)
    || uploadedStageUrl
    || hostAvatarUrl;
  const isUsingFallbackAvatarStage = !activeStageMediaRef && !uploadedStageUrl;

  const pulseHostSpeaking = useCallback(() => {
    setHostSpeaking(true);
    if (speakingTimerRef.current !== null) {
      window.clearTimeout(speakingTimerRef.current);
    }
    speakingTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setHostSpeaking(false);
    }, 3600);
  }, []);

  const createTrackedAbortController = useCallback(() => {
    const controller = new AbortController();
    liveAbortControllersRef.current.add(controller);
    return controller;
  }, []);

  const releaseTrackedAbortController = useCallback((controller: AbortController) => {
    liveAbortControllersRef.current.delete(controller);
  }, []);

  // 统一取消所有在途 LLM 请求、生图与轮询定时器（退房/关播/卸载/切后台/暂停防偷跑）
  const abortAllLiveInFlight = useCallback(() => {
    sessionEpochRef.current += 1;
    inFlightBatchRef.current = false;
    inFlightStageRef.current = false;
    if (stageAbortRef.current) {
      try {
        stageAbortRef.current.abort();
      } catch {
        // ignore abort error
      }
      stageAbortRef.current = null;
    }
    for (const controller of Array.from(liveAbortControllersRef.current)) {
      try {
        controller.abort();
      } catch {
        // ignore abort error
      }
    }
    liveAbortControllersRef.current.clear();
    if (playbackTimerRef.current !== null) {
      window.clearTimeout(playbackTimerRef.current);
      playbackTimerRef.current = null;
    }
    if (intervalPollRef.current !== null) {
      window.clearInterval(intervalPollRef.current);
      intervalPollRef.current = null;
    }
    if (mountedRef.current) {
      setFetchingBatch(false);
      setStageCapturing(false);
      setWatchReplying(false);
      setMicLoading(false);
    }
  }, []);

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

  const updateLivePreferences = useCallback(
    (patch: Partial<XhsLivePreferences>) => {
      const next = saveXhsLivePreferences(ownerUserId, patch);
      livePrefsRef.current = next;
      setLivePrefs(next);
      setCustomIntervalInput(String(next.intervalSec));
      // 切换模式或改周期时立即清掉旧轮询定时器避免残留触发
      if (intervalPollRef.current !== null) {
        window.clearInterval(intervalPollRef.current);
        intervalPollRef.current = null;
      }
    },
    [ownerUserId],
  );

  // 监听同用户的经济桶与直播偏好更新
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onV2Updated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ ownerUserId?: string; bucket?: string }>).detail;
      if (detail?.ownerUserId && detail.ownerUserId !== ownerUserId) return;
      if (!detail?.bucket || detail.bucket === "economy") {
        setEconomy(loadXhsEconomyBucket(ownerUserId));
      }
      if (detail?.bucket === "live") {
        const latestPrefs = loadXhsLivePreferences(ownerUserId);
        livePrefsRef.current = latestPrefs;
        setLivePrefs(latestPrefs);
      }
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

  // 强制切后台停拉 + 卸载释放所有定时器/AbortController/ObjectURL
  useEffect(() => {
    mountedRef.current = true;
    const handleVisibility = () => {
      const hidden = typeof document !== "undefined" ? document.hidden : false;
      setIsPageHidden(hidden);
      if (hidden) {
        abortAllLiveInFlight();
      }
    };
    const handlePageHide = () => {
      abortAllLiveInFlight();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      mountedRef.current = false;
      abortAllLiveInFlight();
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("pagehide", handlePageHide);
      if (effectTimerRef.current !== null) window.clearTimeout(effectTimerRef.current);
      if (stripTimerRef.current !== null) window.clearTimeout(stripTimerRef.current);
      if (speakingTimerRef.current !== null) window.clearTimeout(speakingTimerRef.current);
      for (const url of createdObjectUrlsRef.current) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      createdObjectUrlsRef.current = [];
    };
  }, [abortAllLiveInFlight]);

  // appVisible 切为 false 或手动暂停时同样立即作废在途请求与计时器
  useEffect(() => {
    if (!appVisible || pausedByUser) {
      abortAllLiveInFlight();
    }
  }, [appVisible, pausedByUser, abortAllLiveInFlight]);

  // 视频直播三级生图触发器（带 AbortController + sessionEpochRef 防偷跑防写脏）
  const triggerStageSnapshot = useCallback(
    async (
      trigger: XhsLiveStageSnapshotTrigger,
      options?: { sceneVisualPrompt?: string; stageCaption?: string; notifyOnDegraded?: boolean },
    ) => {
      const curr = roomRef.current;
      if (curr.broadcastType === "audio" || curr.status !== "live") return;
      if (!mountedRef.current || !isLiveRunningRef.current) return;
      if (inFlightStageRef.current) return;

      const epoch = sessionEpochRef.current;
      const controller = new AbortController();
      stageAbortRef.current = controller;
      inFlightStageRef.current = true;
      setStageCapturing(true);

      try {
        const res = await generateLiveStageSnapshot({
          ownerUserId,
          room: curr,
          trigger,
          sceneVisualPrompt: options?.sceneVisualPrompt,
          stageCaption: options?.stageCaption,
          ignorePreference: trigger === "manual",
          signal: controller.signal,
          isStillValid: () =>
            mountedRef.current
            && epoch === sessionEpochRef.current
            && isLiveRunningRef.current
            && roomRef.current.status === "live",
        });

        if (!mountedRef.current || epoch !== sessionEpochRef.current || !isLiveRunningRef.current) {
          return;
        }

        if (res.status === "generated") {
          setStageMediaUrlMap(prev => ({ ...prev, [res.mediaRef]: res.dataUrl }));
          setViewingStageRef(res.mediaRef);
          if (res.room) {
            setRoom(res.room);
            roomRef.current = res.room;
          } else {
            commitRoom(prev => ({
              ...prev,
              stageMediaRef: res.mediaRef,
              stageCaption: res.caption || prev.stageCaption,
            }));
          }
          if (trigger === "manual") {
            onNotice?.("已抓拍新镜头画面");
          }
        } else if (options?.notifyOnDegraded) {
          if (res.reason === "disabled" || res.reason === "unconfigured") {
            onNotice?.("未开启或未配齐生图 API，当前使用高清舞台大图（可在「设置 → 生图设置」开启）");
          } else if (res.reason === "failed") {
            onNotice?.(res.errorMessage || "镜头抓拍失败，请稍后重试");
          }
        }
      } finally {
        if (stageAbortRef.current === controller) {
          stageAbortRef.current = null;
        }
        inFlightStageRef.current = false;
        if (mountedRef.current) setStageCapturing(false);
      }
    },
    [commitRoom, onNotice, ownerUserId],
  );

  // Level 1：视频直播进房/开播首帧定妆图（仅在 autoFirstFrameImage 开启且尚未有生图时触发一次，未配 API 静默降级）
  useEffect(() => {
    if (!isLiveRunning || isAudioRoom) return;
    if (firstFrameAttemptedRef.current) return;
    if (roomRef.current.stageMediaRef) {
      firstFrameAttemptedRef.current = true;
      return;
    }
    if (!livePrefs.autoFirstFrameImage) return;
    firstFrameAttemptedRef.current = true;
    void triggerStageSnapshot("first_frame");
  }, [isLiveRunning, isAudioRoom, livePrefs.autoFirstFrameImage, triggerStageSnapshot]);

  // 拉取一批导演弹幕（受 isLiveRunningRef 与 sessionEpochRef 双重保护）
  const requestDanmakuBatch = useCallback(
    async (options?: { hostRecentLine?: string; hostActionLine?: string; triggerHint?: string; force?: boolean }) => {
      if (!mountedRef.current || !isLiveRunningRef.current) return;
      if (inFlightBatchRef.current) return;
      const nowMs = Date.now();
      if (!options?.force && nowMs - lastBatchAtRef.current < 8000) return;

      const epoch = sessionEpochRef.current;
      const controller = createTrackedAbortController();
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
          signal: controller.signal,
        });

        // 切后台 / 退房 / 关播后直接丢弃结果，严禁更新或再触发
        if (!mountedRef.current || controller.signal.aborted || epoch !== sessionEpochRef.current || !isLiveRunningRef.current) {
          return;
        }

        // 记录涉及的角色 ID（用于关播记忆沉淀）
        for (const drop of result.giftDrops) {
          if (drop.characterId) involvedCharIdsRef.current.add(drop.characterId);
        }

        // 立即把非弹幕指标（在线人数、点赞、涨粉、收益、贡献榜、PK 分数、微字幕）同步到房间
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
            ...(result.stageCaption ? { stageCaption: result.stageCaption } : {}),
            contributors: nextContributors,
            pkState: nextPk,
          };
        });

        if (earnedFromDrops > 0) {
          refreshEconomy();
          onDataChanged();
        }

        // Level 3：仅视频房 + 剧情明显变化 + 用户开启了自动重绘时才自动生图
        if (
          snapshot.broadcastType !== "audio"
          && result.sceneChangeDetected
          && result.sceneVisualPrompt
          && livePrefsRef.current.autoSceneChangeImage
        ) {
          void triggerStageSnapshot("scene_change", {
            sceneVisualPrompt: result.sceneVisualPrompt,
            stageCaption: result.stageCaption,
          });
        }

        pendingQueueRef.current = [...pendingQueueRef.current, ...result.items].slice(0, 28);
      } catch {
        // 静默容错，不刷屏打断直播观感
      } finally {
        releaseTrackedAbortController(controller);
        if (mountedRef.current && epoch === sessionEpochRef.current) {
          inFlightBatchRef.current = false;
          setFetchingBatch(false);
        }
      }
    },
    [commitRoom, createTrackedAbortController, onDataChanged, ownerUserId, refreshEconomy, releaseTrackedAbortController, triggerStageSnapshot],
  );

  // 本地拟真抖动节拍器：只负责消费待播队列（不再自动偷跑拉流；进房首轮热场 1 次）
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

          if (nextItem.kind === "host_speech") {
            pulseHostSpeaking();
          }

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
        }
        scheduleTick();
      }, delay);
    };

    // 进房后首轮热场 1 次（无论手动还是定时模式，都先热场一轮，后续严格遵循用户设置的触发节奏）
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
  }, [commitRoom, isLiveRunning, ownerUserId, pulseHostSpeaking, requestDanmakuBatch, showBannerEffect, showSmallGiftStrip]);

  // 定时自动拉流轮询：仅在 triggerMode === "interval" 且处于前台活跃态时启用，修改模式或秒数立即重置
  useEffect(() => {
    if (intervalPollRef.current !== null) {
      window.clearInterval(intervalPollRef.current);
      intervalPollRef.current = null;
    }
    if (!isLiveRunning || livePrefs.triggerMode !== "interval") {
      return;
    }
    const safeSec = Math.max(XHS_LIVE_MIN_INTERVAL_SEC, Math.min(XHS_LIVE_MAX_INTERVAL_SEC, livePrefs.intervalSec));
    const timer = window.setInterval(() => {
      if (!mountedRef.current || !isLiveRunningRef.current) return;
      if (inFlightBatchRef.current) return;
      void requestDanmakuBatch({
        triggerHint: "定时轮询推进直播间自然弹幕流",
        force: true,
      });
    }, safeSec * 1000);
    intervalPollRef.current = timer;
    return () => {
      window.clearInterval(timer);
      if (intervalPollRef.current === timer) {
        intervalPollRef.current = null;
      }
    };
  }, [isLiveRunning, livePrefs.triggerMode, livePrefs.intervalSec, requestDanmakuBatch]);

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
        const controller = createTrackedAbortController();
        void generateLivePkClimaxWithAI({
          ownerUserId,
          room: roomRef.current,
          myScore: currPk.myScore,
          opponentScore: currPk.opponentScore,
          opponentNickname: currPk.opponentNickname,
          signal: controller.signal,
        }).then((climax) => {
          if (!mountedRef.current || controller.signal.aborted || epoch !== sessionEpochRef.current) return;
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
        }).catch(() => {}).finally(() => {
          releaseTrackedAbortController(controller);
        });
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
  }, [commitRoom, createTrackedAbortController, isLiveRunning, ownerUserId, releaseTrackedAbortController, room.pkState?.status, room.pkState?.endsAt, showBannerEffect]);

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
      if (inputMode === "speech") {
        pulseHostSpeaking();
      }
      commitRoom(prev => ({
        ...prev,
        ...(inputMode === "action" ? { stageCaption: text.slice(0, 60) } : {}),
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
    const reqEpoch = sessionEpochRef.current;
    const controller = createTrackedAbortController();
    setWatchReplying(true);
    try {
      const reply = await generateWatchRoomHostResponseWithAI({
        ownerUserId,
        room: roomRef.current,
        userNickname: userName,
        userWealthLevel: economy.wealthLevel,
        userDanmaku: text,
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== sessionEpochRef.current) return;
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
      pulseHostSpeaking();
      commitRoom(prev => ({
        ...prev,
        ...(reply.stageCaption ? { stageCaption: reply.stageCaption } : {}),
        ...(reply.resolvedPersonaSummary && !prev.hostPersonaSummary
          ? { hostPersonaSummary: reply.resolvedPersonaSummary }
          : {}),
        danmaku: [...prev.danmaku, ...added].slice(-140),
      }));
      if (reply.crowdDanmaku.length > 0) {
        pendingQueueRef.current = [...reply.crowdDanmaku, ...pendingQueueRef.current].slice(0, 28);
      }
      if (
        roomRef.current.broadcastType !== "audio"
        && reply.sceneChangeDetected
        && reply.sceneVisualPrompt
        && livePrefsRef.current.autoSceneChangeImage
      ) {
        void triggerStageSnapshot("scene_change", {
          sceneVisualPrompt: reply.sceneVisualPrompt,
          stageCaption: reply.stageCaption,
        });
      }
    } catch (err) {
      if (mountedRef.current && !controller.signal.aborted && reqEpoch === sessionEpochRef.current) {
        onNotice?.(err instanceof Error ? err.message : "主播暂时没看到你的弹幕，请检查 API 配置。");
      }
    } finally {
      releaseTrackedAbortController(controller);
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
      const reqEpoch = sessionEpochRef.current;
      const controller = createTrackedAbortController();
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
          signal: controller.signal,
        });
        if (!mountedRef.current || controller.signal.aborted || reqEpoch !== sessionEpochRef.current) return;
        const replyNow = new Date().toISOString();
        pulseHostSpeaking();
        commitRoom((prev) => ({
          ...prev,
          ...(reply.stageCaption ? { stageCaption: reply.stageCaption } : {}),
          ...(reply.resolvedPersonaSummary && !prev.hostPersonaSummary
            ? { hostPersonaSummary: reply.resolvedPersonaSummary }
            : {}),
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
        if (
          roomRef.current.broadcastType !== "audio"
          && reply.sceneChangeDetected
          && reply.sceneVisualPrompt
          && livePrefsRef.current.autoSceneChangeImage
        ) {
          void triggerStageSnapshot("scene_change", {
            sceneVisualPrompt: reply.sceneVisualPrompt,
            stageCaption: reply.stageCaption,
          });
        }
      } catch {
        // 忽略主播回复失败
      } finally {
        releaseTrackedAbortController(controller);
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
    const reqEpoch = sessionEpochRef.current;
    const controller = createTrackedAbortController();
    setMicLoading(true);
    try {
      const res = await generateLiveMicGuestWithAI({
        ownerUserId,
        room: roomRef.current,
        targetCharacterId: targetCharId,
        signal: controller.signal,
      });
      if (!mountedRef.current || controller.signal.aborted || reqEpoch !== sessionEpochRef.current) return;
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
      if (mountedRef.current && !controller.signal.aborted && reqEpoch === sessionEpochRef.current) {
        onNotice?.(err instanceof Error ? err.message : "连麦邀请失败，请检查 LLM API。");
      }
    } finally {
      releaseTrackedAbortController(controller);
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
    // 立即停拉 + 中止在途生图与定时器
    abortAllLiveInFlight();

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

  // 围观模式离房前若参与了角色主播直播间并有互动，也写记忆；同时彻底中止所有在途请求与生图
  const handleExitRoom = () => {
    abortAllLiveInFlight();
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
  const stageHistoryList = room.stageMediaHistory ?? [];

  const handleCommitCustomInterval = () => {
    const trimmed = customIntervalInput.trim();
    const numeric = trimmed === "" ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(numeric)) {
      setCustomIntervalInput(String(livePrefs.intervalSec));
      onNotice?.(`请输入 ${XHS_LIVE_MIN_INTERVAL_SEC}~${XHS_LIVE_MAX_INTERVAL_SEC} 之间的有效秒数`);
      return;
    }
    const parsed = Math.round(numeric);
    const clamped = Math.max(XHS_LIVE_MIN_INTERVAL_SEC, Math.min(XHS_LIVE_MAX_INTERVAL_SEC, parsed));
    updateLivePreferences({ triggerMode: "interval", intervalSec: clamped });
    if (parsed !== clamped) {
      onNotice?.(`自定义间隔已校正为 ${clamped} 秒（允许范围 ${XHS_LIVE_MIN_INTERVAL_SEC}~${XHS_LIVE_MAX_INTERVAL_SEC} 秒）`);
    }
  };

  useEffect(() => {
    if (settingsSheetOpen) {
      setCustomIntervalInput(String(livePrefs.intervalSec));
    }
  }, [settingsSheetOpen, livePrefs.intervalSec]);

  return (
    <div className={`xhs-live-room-screen ${isAudioRoom ? "is-audio-room" : "is-video-room"}`}>
      {/* ── 底层沉浸舞台：视频露脸高清大图 / 语音暗夜高斯氛围光晕 ── */}
      {isAudioRoom ? (
        <div className="xhs-live-audio-backdrop" aria-hidden="true">
          <img src={hostAvatarUrl} alt="" className="xhs-live-audio-bg-img" />
          <div className="xhs-live-audio-bg-scrim" />
        </div>
      ) : (
        <div className="xhs-live-video-stage" aria-hidden="true">
          <img
            key={activeStageUrl}
            src={activeStageUrl}
            alt=""
            className={`xhs-live-video-stage-img ${isUsingFallbackAvatarStage ? "is-fallback-portrait" : ""}`}
          />
          <div className="xhs-live-stage-scrim" />
        </div>
      )}

      {/* ── 前景交互层：极简顶栏 + 舞台锚点 + 左下角渐隐弹幕 + 底部工具栏 ── */}
      <div className="xhs-live-room-chrome">
        {/* 极简顶部主播栏 + 贡献榜前3 + 节奏/生图设置 + 关播/离房 */}
        <header className="xhs-live-room-topbar">
          <button
            type="button"
            className="xhs-live-host-pill"
            onClick={() =>
              onOpenActorProfile({
                accountId: room.hostAccountId,
                authorName: room.hostNickname,
                contextSnippet: `小红书${isAudioRoom ? "语音电台" : "视频"}直播《${room.title}》（${room.category}）主播`,
              })
            }
          >
            <img src={hostAvatarUrl} alt={room.hostNickname} />
            <div className="xhs-live-host-meta">
              <div className="xhs-live-host-name-row">
                <strong>{room.hostNickname}</strong>
                <em className={`xhs-live-host-mode-tag ${isAudioRoom ? "is-audio" : "is-video"}`}>
                  {isAudioRoom ? <Headphones size={9} /> : <Video size={9} />}
                  <span>{isAudioRoom ? "语音" : "视频"}</span>
                </em>
              </div>
              <span>{formatCompactCount(room.viewerCount)} 在线 · {formatCompactCount(room.likeCount)} 赞</span>
            </div>
          </button>

          <div className="xhs-live-topbar-right">
            {/* 极窄半透明贡献榜 Top3 入口 */}
            <button
              type="button"
              className="xhs-live-top3-pill"
              onClick={() => setRankSheetOpen(true)}
              aria-label="查看实时贡献榜"
            >
              <Trophy size={12} />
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
                <span>榜</span>
              )}
            </button>

            {/* 直播节奏与画面设置 */}
            <button
              type="button"
              className={`xhs-live-icon-circle ${livePrefs.triggerMode === "interval" ? "is-auto-on" : ""}`}
              onClick={() => setSettingsSheetOpen(true)}
              aria-label="直播节奏与画面设置"
              title="直播节奏与生图设置"
            >
              <SlidersHorizontal size={15} />
            </button>

            {isHost ? (
              <button
                type="button"
                className="xhs-live-icon-circle is-danger"
                onClick={handleEndLiveBroadcast}
                aria-label="结束直播"
                title="关播并生成战报"
              >
                <Power size={15} />
              </button>
            ) : null}

            <button
              type="button"
              className="xhs-live-icon-circle"
              onClick={handleExitRoom}
              aria-label="离开直播间"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {/* 次级轻透信息条：分区标题 / 余额或收益 / 当前触发节奏 */}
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
              <Coins size={11} />
              <span>{room.earnedBeans} 币 · ¥{computeWithdrawableCny(room.earnedBeans)}</span>
            </button>
          ) : (
            <button
              type="button"
              className="xhs-live-beans-chip"
              onClick={() => onOpenWallet("recharge")}
            >
              <Coins size={11} />
              <span>{economy.coins.toLocaleString()} 币</span>
            </button>
          )}

          <button
            type="button"
            className={`xhs-live-pause-chip ${pausedByUser ? "is-paused" : livePrefs.triggerMode === "interval" ? "is-interval" : ""}`}
            onClick={() => {
              if (livePrefs.triggerMode === "interval") {
                setPausedByUser(prev => !prev);
              } else {
                setSettingsSheetOpen(true);
              }
            }}
            title={
              livePrefs.triggerMode === "interval"
                ? (pausedByUser ? "继续定时拉流" : "点击暂停定时拉流")
                : "仅互动/手动触发（点击调整节奏）"
            }
          >
            {livePrefs.triggerMode === "interval" ? (
              pausedByUser ? <Play size={10} /> : <Pause size={10} />
            ) : (
              <Clock size={10} />
            )}
            <span>
              {fetchingBatch
                ? "生成中..."
                : livePrefs.triggerMode === "interval"
                  ? (pausedByUser ? "已暂停" : `自动 ${livePrefs.intervalSec}s`)
                  : "手动节奏"}
            </span>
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

        {/* ── 中央双模式舞台区（视频露脸留白透画 + 右侧悬浮抓拍 / 语音声控厅 + 声波涟漪 + 圆环麦位） ── */}
        <div className="xhs-live-stage-middle">
          {isAudioRoom ? (
            <div className="xhs-live-audio-hall">
              <button
                type="button"
                className={`xhs-live-audio-host-core ${hostSpeaking ? "is-speaking" : ""}`}
                onClick={() =>
                  onOpenActorProfile({
                    accountId: room.hostAccountId,
                    authorName: room.hostNickname,
                    contextSnippet: `小红书语音电台《${room.title}》主播`,
                  })
                }
              >
                <span className="xhs-live-audio-ripple is-r1" aria-hidden="true" />
                <span className="xhs-live-audio-ripple is-r2" aria-hidden="true" />
                <span className="xhs-live-audio-avatar-ring">
                  <img src={hostAvatarUrl} alt={room.hostNickname} />
                </span>
                <span className="xhs-live-audio-mic-badge">
                  <Radio size={11} />
                  <span>{hostSpeaking ? "正在发言" : "声控主麦"}</span>
                </span>
              </button>

              <p className="xhs-live-audio-subtitle">
                {room.hostPersonaSummary || room.themePrompt}
              </p>

              {/* 简约圆环麦位席（连麦嘉宾 + PK 对手 + 空麦位） */}
              <div className="xhs-live-audio-seats">
                {room.micSlots.map((slot) => (
                  <div key={slot.guestAccountId} className={`xhs-live-seat-node ${slot.isMuted ? "is-muted" : "is-live"}`}>
                    <button
                      type="button"
                      className="xhs-live-seat-avatar-btn"
                      onClick={() =>
                        onOpenActorProfile({
                          accountId: slot.guestAccountId,
                          authorName: slot.guestNickname,
                          contextSnippet: `语音直播间上麦连麦嘉宾，曾说：${slot.recentLines[0] || ""}`,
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
                      <span className={`xhs-live-seat-state ${slot.isMuted ? "is-muted" : ""}`}>
                        {slot.isMuted ? <MicOff size={10} /> : <Mic size={10} />}
                      </span>
                    </button>
                    <strong>{slot.guestNickname}</strong>
                    {isHost ? (
                      <div className="xhs-live-seat-mini-ops">
                        <button
                          type="button"
                          onClick={() => handleToggleMuteMic(slot.guestAccountId)}
                          aria-label={slot.isMuted ? "取消静音" : "静音"}
                        >
                          {slot.isMuted ? <MicOff size={10} /> : <Mic size={10} />}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveMic(slot.guestAccountId)}
                          aria-label="请下麦"
                        >
                          <X size={10} />
                        </button>
                      </div>
                    ) : null}
                  </div>
                ))}

                {room.pkState ? (
                  <div className="xhs-live-seat-node is-pk">
                    <button
                      type="button"
                      className="xhs-live-seat-avatar-btn"
                      onClick={() =>
                        onOpenActorProfile({
                          accountId: room.pkState!.opponentAccountId,
                          authorName: room.pkState!.opponentNickname,
                          contextSnippet: "连麦 PK 对手主播",
                        })
                      }
                    >
                      <img
                        src={resolveLiveAvatar({
                          accountId: room.pkState.opponentAccountId,
                          name: room.pkState.opponentNickname,
                          avatar: room.pkState.opponentAvatar,
                        })}
                        alt={room.pkState.opponentNickname}
                      />
                      <span className="xhs-live-seat-state is-pk">
                        <Swords size={10} />
                      </span>
                    </button>
                    <strong>{room.pkState.opponentNickname}</strong>
                  </div>
                ) : null}

                {room.allowMic && room.micSlots.length < 2 ? (
                  Array.from({ length: 2 - room.micSlots.length }).map((_, idx) => (
                    <button
                      key={`empty_seat_${idx}`}
                      type="button"
                      className="xhs-live-seat-empty"
                      onClick={() => {
                        if (isHost) setMicModalOpen(true);
                      }}
                      disabled={!isHost}
                    >
                      <span>{isHost ? <Plus size={16} /> : <Mic size={15} />}</span>
                      <em>{isHost ? "邀上麦" : `${room.micSlots.length + idx + 1} 号麦位`}</em>
                    </button>
                  ))
                ) : null}
              </div>
            </div>
          ) : (
            <>
              {/* 视频模式连麦嘉宾紧凑条（不遮挡中央人脸） */}
              {room.micSlots.length > 0 ? (
                <div className="xhs-live-mic-strip is-compact">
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
                            {slot.isMuted ? <MicOff size={12} /> : <Mic size={12} />}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveMic(slot.guestAccountId)}
                            aria-label="请下麦"
                          >
                            <X size={12} />
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}

              {/* 右侧悬浮克制「换镜头 / 抓拍」与历史镜头回看 */}
              <div className="xhs-live-stage-rail">
                <button
                  type="button"
                  className={`xhs-live-stage-fab ${stageCapturing ? "is-busy" : ""}`}
                  onClick={() => void triggerStageSnapshot("manual", { notifyOnDegraded: true })}
                  disabled={stageCapturing || !isLiveRunning}
                  title="抓拍/切换新镜头"
                >
                  {stageCapturing ? <Loader2 size={16} className="cp-spin" /> : <Camera size={16} />}
                  <span>{stageCapturing ? "抓拍中" : "换镜头"}</span>
                </button>

                {stageHistoryList.length > 1 ? (
                  <button
                    type="button"
                    className={`xhs-live-stage-fab is-sub ${stageHistoryOpen ? "is-active" : ""}`}
                    onClick={() => setStageHistoryOpen(prev => !prev)}
                    title="回看历史抓拍镜头"
                  >
                    <Images size={14} />
                    <span>{stageHistoryList.length} 帧</span>
                  </button>
                ) : null}
              </div>

              {stageHistoryOpen && stageHistoryList.length > 1 ? (
                <div className="xhs-live-stage-history-strip">
                  {[...stageHistoryList].reverse().map((frame, idx) => {
                    const thumbUrl = stageMediaUrlMap[frame.mediaRef];
                    const isSelected = activeStageMediaRef === frame.mediaRef;
                    return (
                      <button
                        key={frame.id}
                        type="button"
                        className={`xhs-live-stage-thumb ${isSelected ? "is-active" : ""}`}
                        onClick={() => setViewingStageRef(frame.mediaRef)}
                        title={frame.caption || `镜头 ${stageHistoryList.length - idx}`}
                      >
                        {thumbUrl ? <img src={thumbUrl} alt="" /> : <span>#{stageHistoryList.length - idx}</span>}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </>
          )}
        </div>

        {/* ── 左下角不挡脸弹幕区（宽 ~70%、最大高 ~34%、顶部 mask-image 渐隐、零 backdrop-filter） ── */}
        <div className="xhs-live-lower-zone">
          <div className="xhs-live-danmaku-column">
            {/* 极简轻透镜头/声音状态微字幕 */}
            {room.stageCaption ? (
              <div className="xhs-live-stage-caption">
                <i aria-hidden="true" />
                <span>{room.stageCaption}</span>
              </div>
            ) : null}

            {/* 小额礼物细长流光横幅（紧贴弹幕区上方，克制不糊脸） */}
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

            {/* 实时滚动弹幕区（严格零 backdrop-filter + overscroll-behavior-y: contain + 顶部 mask 渐隐） */}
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
          </div>
        </div>

        {/* ── 底部输入与玩法工具栏（含随时可点的轻盈「推进一轮」按钮） ── */}
        <footer className="xhs-live-bottom-bar">
          <div className="xhs-live-bottom-subrow">
            {isHost ? (
              <div className="xhs-live-host-mode-pills">
                <button
                  type="button"
                  className={inputMode === "speech" ? "is-active" : ""}
                  onClick={() => setInputMode("speech")}
                >
                  {isAudioRoom ? "开麦发言" : "主播发言"}
                </button>
                <button
                  type="button"
                  className={inputMode === "action" ? "is-active" : ""}
                  onClick={() => setInputMode("action")}
                >
                  {isAudioRoom ? "声音细节/氛围" : "镜头动作/整活"}
                </button>
              </div>
            ) : <span />}

            <button
              type="button"
              className="xhs-live-step-pill"
              onClick={() =>
                void requestDanmakuBatch({
                  triggerHint: "用户手动点击推进一轮直播互动",
                  force: true,
                })
              }
              disabled={fetchingBatch || !isLiveRunning}
              title="手动推进一轮直播弹幕互动"
            >
              {fetchingBatch ? <Loader2 size={12} className="cp-spin" /> : <FastForward size={12} />}
              <span>{fetchingBatch ? "推进中..." : "推进一轮"}</span>
            </button>
          </div>

          <div className="xhs-live-bottom-row">
            <div className="xhs-live-input-pill">
              <input
                value={draftText}
                placeholder={
                  isHost
                    ? inputMode === "action"
                      ? (isAudioRoom ? "输入声音氛围（如：轻敲桌面笑出声）..." : "输入动作/整活（如：对着镜头比心）...")
                      : (isAudioRoom ? "对着麦克风跟大家聊点什么..." : "对着镜头跟观众聊点什么...")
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
                  {!disableGifting ? (
                    <button
                      type="button"
                      className="xhs-live-tool-circle is-gift"
                      onClick={() => setGiftSheetOpen(true)}
                      title="送礼物冲榜"
                    >
                      <Gift size={18} />
                    </button>
                  ) : null}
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
      </div>

      {/* 「直播节奏与画面设置」半屏卡（按 ownerUserId 实时持久化） */}
      {settingsSheetOpen ? (
        <div className="xhs-modal-backdrop" onClick={() => setSettingsSheetOpen(false)}>
          <section
            className="xhs-live-sheet xhs-live-settings-sheet"
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label="直播节奏与画面设置"
          >
            <header className="xhs-live-sheet-head">
              <div className="xhs-live-gift-head-left">
                <div className="xhs-v2-sheet-title-wrap xhs-live-gift-title-wrap">
                  <SlidersHorizontal size={15} />
                  <strong>直播节奏与画面设置</strong>
                </div>
                <span>配置按当前用户独立保存，切后台或离房立即停拉防偷跑</span>
              </div>
              <button
                type="button"
                className="xhs-sheet-close-btn"
                onClick={() => setSettingsSheetOpen(false)}
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </header>

            <div className="xhs-live-modal-body">
              {/* 1. API 触发节奏 */}
              <div className="xhs-live-set-section">
                <span className="xhs-profile-edit-section-title">API PACE <em>弹幕流 API 触发节奏</em></span>
                <div className="xhs-v3-rule-row">
                  <button
                    type="button"
                    className={livePrefs.triggerMode === "manual" ? "is-active" : ""}
                    onClick={() => {
                      setPausedByUser(false);
                      updateLivePreferences({ triggerMode: "manual" });
                    }}
                  >
                    仅互动 / 手动触发（最省 Token）
                  </button>
                  <button
                    type="button"
                    className={livePrefs.triggerMode === "interval" ? "is-active" : ""}
                    onClick={() => {
                      setPausedByUser(false);
                      updateLivePreferences({ triggerMode: "interval" });
                    }}
                  >
                    定时自动调用
                  </button>
                </div>

                {livePrefs.triggerMode === "interval" ? (
                  <div className="xhs-live-interval-box">
                    <div className="xhs-live-interval-presets">
                      {XHS_LIVE_INTERVAL_PRESETS.map(sec => (
                        <button
                          key={sec}
                          type="button"
                          className={livePrefs.intervalSec === sec ? "is-active" : ""}
                          onClick={() => updateLivePreferences({ triggerMode: "interval", intervalSec: sec })}
                        >
                          {sec}s
                        </button>
                      ))}
                    </div>
                    <div className="xhs-live-interval-custom">
                      <span>自定义秒数（{XHS_LIVE_MIN_INTERVAL_SEC}~{XHS_LIVE_MAX_INTERVAL_SEC}s）</span>
                      <div className="xhs-live-interval-input-row">
                        <input
                          type="number"
                          min={XHS_LIVE_MIN_INTERVAL_SEC}
                          max={XHS_LIVE_MAX_INTERVAL_SEC}
                          className="xhs-profile-edit-pill"
                          value={customIntervalInput}
                          onChange={e => setCustomIntervalInput(e.target.value)}
                          onBlur={handleCommitCustomInterval}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleCommitCustomInterval();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="xhs-v2-ghost-btn xhs-live-interval-apply-btn"
                          onClick={handleCommitCustomInterval}
                        >
                          应用
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <p className="xhs-live-set-hint">
                    进房热场 1 轮后，仅在你发言、打赏或点击底部「推进一轮」时调用模型，完全不空跑费用。
                  </p>
                )}
              </div>

              {/* 2. 视频直播三级生图开关 */}
              <div className="xhs-live-set-section">
                <span className="xhs-profile-edit-section-title">STAGE IMAGE <em>视频直播 AI 舞台生图</em></span>

                <div className={`xhs-live-img-status-bar ${imageGenAvailability.available ? "is-ok" : "is-fallback"}`}>
                  <Camera size={13} />
                  <span>
                    {imageGenAvailability.available
                      ? `已检测到可用生图 API（${imageGenAvailability.provider === "novelai" ? "NovelAI" : "OpenAI 兼容"}）`
                      : "未开启或未配齐生图 API，视频房将自动展示高清大图 + 镜头微字幕（可在「设置 → 生图设置」开启）"}
                  </span>
                </div>

                {isAudioRoom ? (
                  <p className="xhs-live-set-hint">
                    当前为语音电台房，以下生图开关将在你进入或开启「视频直播」时自动生效。
                  </p>
                ) : null}

                <div className="xhs-live-set-toggle-row">
                  <div>
                    <strong>进房 / 开播自动生成首张定妆图</strong>
                    <span>仅在生图 API 已启用且配齐凭据时生效，未配置自动静默降级</span>
                  </div>
                  <button
                    type="button"
                    className={`xhs-live-switch-btn ${livePrefs.autoFirstFrameImage ? "is-on" : ""}`}
                    onClick={() => updateLivePreferences({ autoFirstFrameImage: !livePrefs.autoFirstFrameImage })}
                    aria-pressed={livePrefs.autoFirstFrameImage}
                  >
                    {livePrefs.autoFirstFrameImage ? "已开启" : "已关闭"}
                  </button>
                </div>

                <div className="xhs-live-set-toggle-row">
                  <div>
                    <strong>剧情 / 动作变化自动重绘</strong>
                    <span>平时建议关闭、靠右侧「换镜头」按需抓拍省费；开启后遇明显换景/整活自动重绘</span>
                  </div>
                  <button
                    type="button"
                    className={`xhs-live-switch-btn ${livePrefs.autoSceneChangeImage ? "is-on" : ""}`}
                    onClick={() => updateLivePreferences({ autoSceneChangeImage: !livePrefs.autoSceneChangeImage })}
                    aria-pressed={livePrefs.autoSceneChangeImage}
                  >
                    {livePrefs.autoSceneChangeImage ? "已开启" : "已关闭"}
                  </button>
                </div>
              </div>
            </div>
          </section>
        </div>
      ) : null}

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
              <div className="xhs-live-gift-head-left">
                <div className="xhs-v2-sheet-title-wrap xhs-live-gift-title-wrap">
                  <Trophy size={15} />
                  <strong>实时贡献榜</strong>
                </div>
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
              <div className="xhs-live-gift-head-left">
                <div className="xhs-v2-sheet-title-wrap xhs-live-gift-title-wrap">
                  <Swords size={15} />
                  <strong>开启 60 秒连麦 PK</strong>
                </div>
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
              <div className="xhs-live-gift-head-left">
                <div className="xhs-v2-sheet-title-wrap xhs-live-gift-title-wrap">
                  <Mic size={15} />
                  <strong>抽观众 / 嘉宾上麦</strong>
                </div>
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
              <div className="xhs-live-gift-head-left">
                <div className="xhs-v2-sheet-title-wrap xhs-live-gift-title-wrap">
                  <Sparkles size={15} />
                  <strong>发直播间超级福袋</strong>
                </div>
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
