"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArchiveRestore,
  ChevronLeft,
  Inbox,
  LoaderCircle,
  Mail,
  MailOpen,
  Menu,
  PenSquare,
  RefreshCw,
  Reply,
  Save,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  Star,
  Tag,
  Trash2,
  UserPlus,
  X,
  Zap,
} from "lucide-react";

import type { Character } from "@/lib/character-types";
import {
  ACTIVE_USER_UPDATED_EVENT,
  getActiveChatActor,
  resolveStrictCharacterBoundUserId,
} from "@/lib/chat-scope-storage";
import { extractRawCharId, makeCharEntityId, makeUserEntityId } from "@/lib/entity-id";
import {
  canTriggerInstantMailReply,
  generateMailReplyForThread,
  isCharacterBlacklistedByUser,
  resetBlacklistReachoutStreak,
} from "@/lib/mail-engine";
import { scheduleMailLivingReeval } from "@/lib/chat-living-reeval";
import {
  MAIL_UPDATED_EVENT,
  deleteMailMessage,
  deleteMailThreadPermanently,
  ensureMailAccountProfile,
  generateRealisticEmailAddress,
  getMailAvatarColor,
  getMailboxStats,
  getVisibleCharacterMailboxStats,
  listCharacterMailContacts,
  listMailContactDirectory,
  loadMailThreadById,
  loadMailThreadMessages,
  loadVisibleMailThreadsForCharacter,
  loadVisibleMailThreadsForUser,
  makeMailRecordId,
  markMailThreadRead,
  moveMailThreadToFolder,
  resolveActiveUserMailAccountId,
  saveMailDraft,
  sendMailBetweenAccounts,
  toMailParticipantFromAccount,
  toggleMailThreadStar,
  updateMailAccountProfile,
} from "@/lib/mail-storage";
import {
  MAIL_CATEGORY_LABELS,
  MAIL_FOLDER_LABELS,
  type MailAccountProfile,
  type MailCategory,
  type MailFolder,
  type MailMessage,
  type MailParticipant,
  type MailProxyMeta,
  type MailThread,
  type MailboxStats,
} from "@/lib/mail-types";
import { syncAllSystemMailsForActiveUser } from "@/lib/world-mail-bridge";

export type MailReverseInspectionConfig = {
  characterId: string;
  characterName: string;
  userName?: string;
  /** 严格锁定被查用户邮箱规范账户 ID（`user:<id>`） */
  lockedMailAccountId: string;
  allowReply: boolean;
  focusedThreadId?: string | null;
  draftReply?: string;
  typingReply?: boolean;
};

export type MailAppProps = {
  onClose: () => void;
  onNotice?: (message: string) => void;
  /** "user" = 桌面个人邮箱（默认）；"checkphone" = 查手机角色邮箱；"reverse" = 反查手机只读/代回联动视图 */
  mode?: "user" | "checkphone" | "reverse";
  /** mode="checkphone" 时传入被查看的角色 */
  character?: Character;
  /** mode="checkphone" 时可选：调用查手机邮件生成器刷新拟真新邮件并迁入真实邮箱 */
  onCheckPhoneGenerateMore?: () => Promise<void>;
  /** mode="checkphone" 生成中状态 */
  checkPhoneGenerating?: boolean;
  /** mode="reverse" 时的反查手机控制与锁定配置 */
  reverseInspection?: MailReverseInspectionConfig;
  /** 从桌面轻通知直达指定邮件线索 */
  initialThreadId?: string | null;
  onInitialThreadConsumed?: () => void;
};

type DrawerFolder = MailFolder | "starred";

type DirectoryContact = MailParticipant & {
  contactKey: string;
  characterId?: string;
  avatarUrl?: string;
  tagLabel?: string;
  kind?: "user" | "character";
};

const CATEGORY_TINT: Record<MailCategory, { bg: string; text: string; dot: string }> = {
  primary: { bg: "rgba(234, 67, 53, 0.12)", text: "#D93025", dot: "#EA4335" },
  finance: { bg: "rgba(26, 115, 232, 0.12)", text: "#1A73E8", dot: "#1A73E8" },
  work: { bg: "rgba(24, 128, 56, 0.12)", text: "#188038", dot: "#188038" },
  promotions: { bg: "rgba(227, 116, 0, 0.12)", text: "#E37400", dot: "#E37400" },
};

function formatMailTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return `${date.getMonth() + 1}月${date.getDate()}日`;
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function formatFullMailTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(
    date.getDate(),
  ).padStart(2, "0")} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function parseManualRecipient(raw: string): MailParticipant | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 支持 "名称 <email@domain.com>" 格式
  const angleMatch = trimmed.match(/^(.+?)\s*<([^<>\s]+@[^<>\s]+)>$/);
  if (angleMatch) {
    const name = angleMatch[1].trim().replace(/^["']|["']$/g, "");
    const address = angleMatch[2].trim().toLowerCase();
    return {
      entityId: `npc:${name || address}`,
      name: name || address.split("@")[0],
      address,
      avatarText: (name || address).slice(0, 1).toUpperCase(),
      avatarColor: getMailAvatarColor(address),
    };
  }

  // 支持纯邮箱地址
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    const address = trimmed.toLowerCase();
    const localName = address.split("@")[0];
    return {
      entityId: `npc:${localName}`,
      name: localName,
      address,
      avatarText: localName.slice(0, 1).toUpperCase(),
      avatarColor: getMailAvatarColor(address),
    };
  }

  // 支持直接输入外部联系人/NPC 姓名，自动生成拟真外部邮箱
  const cleanName = trimmed.slice(0, 32);
  const autoAddr = generateRealisticEmailAddress({
    ownerAccountId: `npc:${cleanName}`,
    displayName: cleanName,
  });
  return {
    entityId: `npc:${cleanName}`,
    name: cleanName,
    address: autoAddr,
    avatarText: cleanName.slice(0, 1).toUpperCase(),
    avatarColor: getMailAvatarColor(`npc:${cleanName}`),
  };
}

function resolveThreadDisplayParticipant(
  thread: MailThread,
  ownerAccountId: string,
): MailParticipant {
  const others = thread.participants.filter(p => p.entityId !== ownerAccountId);
  if (others.length > 0) return others[others.length - 1];
  return (
    thread.participants[0] ?? {
      name: "未知发件人",
      address: "unknown@lumina.mail",
      avatarText: "?",
      avatarColor: "#9AA0A6",
    }
  );
}

function MailAvatar({
  participant,
  avatarUrl,
  size = 40,
}: {
  participant: MailParticipant;
  avatarUrl?: string;
  size?: number;
}) {
  if (avatarUrl) {
    return (
      <img
        src={avatarUrl}
        alt={participant.name}
        className="rounded-full object-cover shrink-0 border border-black/5"
        style={{ width: size, height: size }}
      />
    );
  }
  const bg = participant.avatarColor || getMailAvatarColor(participant.entityId || participant.address || participant.name);
  const letter = (participant.avatarText || participant.name.slice(0, 1) || "M").toUpperCase();
  return (
    <span
      className="rounded-full shrink-0 flex items-center justify-center text-white font-semibold select-none"
      style={{
        width: size,
        height: size,
        backgroundColor: bg,
        fontSize: Math.max(12, Math.round(size * 0.42)),
      }}
      aria-hidden
    >
      {letter}
    </span>
  );
}

export function MailApp({
  onClose,
  onNotice,
  mode = "user",
  character,
  onCheckPhoneGenerateMore,
  checkPhoneGenerating = false,
  reverseInspection,
  initialThreadId,
  onInitialThreadConsumed,
}: MailAppProps) {
  const isCheckPhoneMode = mode === "checkphone" && Boolean(character);
  const isReverseMode = mode === "reverse" && Boolean(reverseInspection);
  const checkPhoneCharId = isCheckPhoneMode && character ? character.id : "";
  const checkPhoneCharName = isCheckPhoneMode && character ? character.name : "";

  // 统一 iOS 安全区表达式：反查嵌入模式由外层 .rp-app 持有安全区，独立/查手机全屏模式严格避开状态栏与底部横条
  const topSafeInset = isReverseMode
    ? "0px"
    : "max(var(--page-header-safe-top, 48px), var(--status-bar-drop, 0px), env(safe-area-inset-top, 0px))";
  const bottomSafeInset = isReverseMode
    ? "0px"
    : "max(var(--safe-area-bottom, 0px), env(safe-area-inset-bottom, 0px))";

  const resolveCheckPhoneContextUserAccountId = useCallback((): string => {
    if (mode === "checkphone" && character?.id) {
      const boundUid = resolveStrictCharacterBoundUserId(character.id, "checkphone");
      if (boundUid) return makeUserEntityId(boundUid);
    }
    return resolveActiveUserMailAccountId();
  }, [mode, character?.id]);

  const [activeUserAccountId, setActiveUserAccountId] = useState<string>(() =>
    reverseInspection?.lockedMailAccountId || resolveCheckPhoneContextUserAccountId(),
  );
  const mailboxOwnerAccountId = useMemo(
    () =>
      isReverseMode && reverseInspection
        ? reverseInspection.lockedMailAccountId
        : isCheckPhoneMode && checkPhoneCharId
          ? makeCharEntityId(checkPhoneCharId)
          : activeUserAccountId,
    [isReverseMode, reverseInspection, isCheckPhoneMode, checkPhoneCharId, activeUserAccountId],
  );

  const loadDirectoryForMode = useCallback(
    (userAccountId: string): DirectoryContact[] => {
      if (isCheckPhoneMode && checkPhoneCharId) {
        return listCharacterMailContacts(checkPhoneCharId, userAccountId).map(c => ({
          ...c,
          contactKey: c.entityId || c.address,
        }));
      }
      return listMailContactDirectory().map(c => ({
        ...c,
        contactKey: c.characterId,
        kind: "character",
      }));
    },
    [isCheckPhoneMode, checkPhoneCharId],
  );

  const [profile, setProfile] = useState<MailAccountProfile>(() =>
    ensureMailAccountProfile(
      mode === "reverse" && reverseInspection
        ? reverseInspection.lockedMailAccountId
        : mode === "checkphone" && character
          ? makeCharEntityId(character.id)
          : resolveActiveUserMailAccountId(),
      mode === "reverse" && reverseInspection
        ? reverseInspection.userName
        : mode === "checkphone" && character
          ? character.name
          : undefined,
    ),
  );
  const [contacts, setContacts] = useState<DirectoryContact[]>(() =>
    loadDirectoryForMode(resolveActiveUserMailAccountId()),
  );
  const [stats, setStats] = useState<MailboxStats>({
    totalThreads: 0,
    totalMessages: 0,
    unreadInbox: 0,
    starredCount: 0,
    draftCount: 0,
    maxMessages: 80,
    maxThreads: 60,
  });

  const [activeFolder, setActiveFolder] = useState<DrawerFolder>("inbox");
  const [activeCategory, setActiveCategory] = useState<MailCategory | "all">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [threads, setThreads] = useState<MailThread[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [syncingSystem, setSyncingSystem] = useState(false);

  // 线索详情状态
  const [selectedThread, setSelectedThread] = useState<MailThread | null>(null);
  const [threadMessages, setThreadMessages] = useState<MailMessage[]>([]);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyBody, setReplyBody] = useState("");
  const [sendingReply, setSendingReply] = useState(false);
  const [generatingAiReply, setGeneratingAiReply] = useState(false);
  const detailScrollRef = useRef<HTMLDivElement | null>(null);

  // 写邮件 / 编辑草稿状态
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeDraftId, setComposeDraftId] = useState<string | undefined>(undefined);
  const [composeConvKey, setComposeConvKey] = useState<string | undefined>(undefined);
  const [composeRecipients, setComposeRecipients] = useState<MailParticipant[]>([]);
  const [composeRecipientInput, setComposeRecipientInput] = useState("");
  const [composeSubject, setComposeSubject] = useState("");
  const [composeBody, setComposeBody] = useState("");
  const [composeSending, setComposeSending] = useState(false);
  const [composeAutoTriggerReply, setComposeAutoTriggerReply] = useState(false);

  // 邮箱个人资料设置弹窗
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [editDisplayName, setEditDisplayName] = useState("");
  const [editAddress, setEditAddress] = useState("");
  const [editSignature, setEditSignature] = useState("");

  // 局部轻提示
  const [localToast, setLocalToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback(
    (msg: string) => {
      setLocalToast(msg);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setLocalToast(null), 2600);
      onNotice?.(msg);
    },
    [onNotice],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const avatarByEntityId = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of contacts) {
      if (c.entityId && c.avatarUrl) map.set(c.entityId, c.avatarUrl);
    }
    if (isCheckPhoneMode && character?.avatar) {
      map.set(makeCharEntityId(character.id), character.avatar);
    }
    return map;
  }, [contacts, isCheckPhoneMode, character]);

  // 刷新列表与统计（user / reverse 模式走用户隔离查询；checkphone 模式严格走 CharacterObserver 多用户隔离查询）
  const refreshMailbox = useCallback(
    async (contextUserId = activeUserAccountId) => {
      if (isReverseMode && reverseInspection) {
        const lockedId = reverseInspection.lockedMailAccountId;
        const [rawList, nextStats] = await Promise.all([
          loadVisibleMailThreadsForUser(lockedId, {
            folder: "all",
            search: searchQuery,
          }),
          getMailboxStats(lockedId),
        ]);
        const relevant = rawList.filter(
          t =>
            t.folder !== "trash" &&
            t.folder !== "spam_blocked" &&
            !t.isSystemOnly &&
            (t.category !== "promotions" || t.hasProxyMessage || t.isBlacklistReachout),
        );
        setThreads(relevant);
        setStats(nextStats);
        setProfile(ensureMailAccountProfile(lockedId, reverseInspection.userName));
        setLoadingList(false);
        return;
      }

      if (isCheckPhoneMode && checkPhoneCharId) {
        const [visibleEntries, nextStats] = await Promise.all([
          loadVisibleMailThreadsForCharacter(checkPhoneCharId, contextUserId, {
            folder: activeFolder,
            category: activeFolder === "inbox" ? activeCategory : "all",
            search: searchQuery,
          }),
          getVisibleCharacterMailboxStats(checkPhoneCharId, contextUserId),
        ]);
        setThreads(visibleEntries.map(item => item.thread));
        setStats(nextStats);
        setProfile(ensureMailAccountProfile(makeCharEntityId(checkPhoneCharId), checkPhoneCharName));
        setLoadingList(false);
        return;
      }

      const [list, nextStats] = await Promise.all([
        loadVisibleMailThreadsForUser(contextUserId, {
          folder: activeFolder,
          category: activeFolder === "inbox" ? activeCategory : "all",
          search: searchQuery,
        }),
        getMailboxStats(contextUserId),
      ]);
      setThreads(list);
      setStats(nextStats);
      setProfile(ensureMailAccountProfile(contextUserId));
      setLoadingList(false);
    },
    [
      isReverseMode,
      reverseInspection,
      isCheckPhoneMode,
      checkPhoneCharId,
      checkPhoneCharName,
      activeUserAccountId,
      activeFolder,
      activeCategory,
      searchQuery,
    ],
  );

  // 刷新当前打开的线索详情
  const refreshSelectedThread = useCallback(async (threadId: string) => {
    const [freshThread, freshMsgs] = await Promise.all([
      loadMailThreadById(threadId),
      loadMailThreadMessages(threadId),
    ]);
    if (!freshThread) {
      setSelectedThread(null);
      setThreadMessages([]);
      return;
    }
    setSelectedThread(freshThread);
    setThreadMessages(freshMsgs);
    setExpandedIds(prev => {
      const next = { ...prev };
      const latest = freshMsgs[freshMsgs.length - 1];
      if (latest) next[latest.id] = true;
      for (const m of freshMsgs) {
        if (!m.isRead || m.isDraft) next[m.id] = true;
      }
      return next;
    });
  }, []);

  // 监听活跃用户切换（严格多用户隔离：切人时重置一切当前视图；查手机角色若有显式绑定用户则严格锁死该绑定用户不串户；反查锁定模式不受全局切号影响）
  useEffect(() => {
    if (isReverseMode) return;
    const onActiveUserChanged = () => {
      const nextId = isCheckPhoneMode ? resolveCheckPhoneContextUserAccountId() : resolveActiveUserMailAccountId();
      setActiveUserAccountId(prev => {
        if (prev !== nextId) {
          setSelectedThread(null);
          setThreadMessages([]);
          setReplyOpen(false);
          setReplyBody("");
          setComposeOpen(false);
        }
        return nextId;
      });
      setProfile(
        ensureMailAccountProfile(
          isCheckPhoneMode && checkPhoneCharId ? makeCharEntityId(checkPhoneCharId) : nextId,
          isCheckPhoneMode ? checkPhoneCharName : undefined,
        ),
      );
      setContacts(loadDirectoryForMode(nextId));
    };
    onActiveUserChanged();
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, onActiveUserChanged);
    window.addEventListener("user-identities-updated", onActiveUserChanged);
    window.addEventListener("settings-bindings-updated", onActiveUserChanged);
    return () => {
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, onActiveUserChanged);
      window.removeEventListener("user-identities-updated", onActiveUserChanged);
      window.removeEventListener("settings-bindings-updated", onActiveUserChanged);
    };
  }, [isReverseMode, isCheckPhoneMode, checkPhoneCharId, checkPhoneCharName, loadDirectoryForMode, resolveCheckPhoneContextUserAccountId]);

  // 反查手机模式下响应引擎聚焦的邮件线索（只读展开，便于回放快照捕捉完整邮件与代回过程）
  useEffect(() => {
    if (!isReverseMode || !reverseInspection) return;
    const targetId = reverseInspection.focusedThreadId;
    if (!targetId) {
      setSelectedThread(null);
      setThreadMessages([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const [freshThread, freshMsgs] = await Promise.all([
        loadMailThreadById(targetId),
        loadMailThreadMessages(targetId),
      ]);
      if (cancelled) return;
      if (!freshThread || freshThread.ownerAccountId !== reverseInspection.lockedMailAccountId) {
        return;
      }
      setSelectedThread(freshThread);
      setThreadMessages(freshMsgs);
      const nextExpanded: Record<string, boolean> = {};
      freshMsgs.forEach(m => {
        nextExpanded[m.id] = true;
      });
      setExpandedIds(nextExpanded);
      window.setTimeout(() => {
        detailScrollRef.current?.scrollTo({
          top: detailScrollRef.current.scrollHeight,
          behavior: "smooth",
        });
      }, 60);
    })();
    return () => {
      cancelled = true;
    };
  }, [isReverseMode, reverseInspection?.focusedThreadId, reverseInspection?.lockedMailAccountId, reverseInspection?.typingReply]);

  // 查手机切换角色时重置详情与草稿状态
  useEffect(() => {
    if (!isCheckPhoneMode) return;
    setSelectedThread(null);
    setThreadMessages([]);
    setReplyOpen(false);
    setReplyBody("");
    setComposeOpen(false);
    setContacts(loadDirectoryForMode(activeUserAccountId));
  }, [isCheckPhoneMode, checkPhoneCharId, activeUserAccountId, loadDirectoryForMode]);

  // 打开邮箱或切换用户时，执行一次零 Token 系统邮件惰性同步（反查模式跳过以免产生副作用）
  useEffect(() => {
    let cancelled = false;
    setLoadingList(true);
    void (async () => {
      await refreshMailbox(activeUserAccountId);
      if (isReverseMode) return;
      try {
        const added = await syncAllSystemMailsForActiveUser();
        if (!cancelled && added > 0) {
          await refreshMailbox(activeUserAccountId);
        }
      } catch {
        // ignore silent sync error
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isReverseMode, activeUserAccountId, refreshMailbox]);

  // 监听邮箱存储变更事件
  useEffect(() => {
    const onMailUpdated = () => {
      void refreshMailbox(activeUserAccountId);
      if (selectedThread?.id) {
        void refreshSelectedThread(selectedThread.id);
      }
    };
    window.addEventListener(MAIL_UPDATED_EVENT, onMailUpdated);
    return () => window.removeEventListener(MAIL_UPDATED_EVENT, onMailUpdated);
  }, [activeUserAccountId, refreshMailbox, refreshSelectedThread, selectedThread?.id]);

  // 构造查手机模式下的代发埋点（user_as_char）：优先按该角色锁定视角用户名称署名，避免前台切人串名
  const buildCheckPhoneProxyMeta = useCallback((): MailProxyMeta | undefined => {
    if (!isCheckPhoneMode) return undefined;
    const boundProfile = ensureMailAccountProfile(activeUserAccountId);
    const actor = getActiveChatActor();
    const actorName = boundProfile.displayName?.trim() || actor.ownerIdentity?.name?.trim() || actor.identity?.name?.trim() || "我";
    return {
      mode: "user_as_char",
      actualActorEntityId: activeUserAccountId,
      actualActorName: actorName,
      operationId: makeMailRecordId("cp_mail"),
    };
  }, [isCheckPhoneMode, activeUserAccountId]);

  // 手动同步系统邮件（金融/世界/购物 VIP，纯代码零 Token）
  const handleManualSync = useCallback(async () => {
    if (syncingSystem) return;
    setSyncingSystem(true);
    try {
      const added = await syncAllSystemMailsForActiveUser({ force: true });
      await refreshMailbox(activeUserAccountId);
      setContacts(loadDirectoryForMode(activeUserAccountId));
      showToast(added > 0 ? `已同步 ${added} 封最新系统与会员邮件` : "邮箱已是最新状态");
    } catch {
      showToast("同步失败，请稍后重试");
    } finally {
      setSyncingSystem(false);
    }
  }, [syncingSystem, activeUserAccountId, refreshMailbox, loadDirectoryForMode, showToast]);

  // 打开某条线索
  const handleOpenThread = useCallback(async (thread: MailThread) => {
    setSelectedThread(thread);
    setReplyOpen(false);
    setReplyBody("");
    const msgs = await loadMailThreadMessages(thread.id);
    setThreadMessages(msgs);
    const nextExpanded: Record<string, boolean> = {};
    msgs.forEach((m, idx) => {
      if (idx === msgs.length - 1 || !m.isRead || m.isDraft) {
        nextExpanded[m.id] = true;
      }
    });
    setExpandedIds(nextExpanded);

    if (!isReverseMode && thread.unreadCount > 0) {
      const updated = await markMailThreadRead(thread.id, true);
      if (updated) setSelectedThread(updated);
    }
  }, [isReverseMode]);

  // 从桌面轻通知直达对应邮件线索（严格校验归属当前活跃用户）
  useEffect(() => {
    if (isReverseMode || isCheckPhoneMode || !initialThreadId) return;
    let cancelled = false;
    void (async () => {
      const targetThread = await loadMailThreadById(initialThreadId);
      if (cancelled) return;
      onInitialThreadConsumed?.();
      if (!targetThread || targetThread.ownerAccountId !== activeUserAccountId) return;
      await handleOpenThread(targetThread);
    })();
    return () => {
      cancelled = true;
    };
  }, [isReverseMode, isCheckPhoneMode, initialThreadId, activeUserAccountId, handleOpenThread, onInitialThreadConsumed]);

  // 星标切换（反查模式下只读，不修改用户星标状态）
  const handleToggleStar = useCallback(
    async (threadId: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      if (isReverseMode) return;
      const updated = await toggleMailThreadStar(threadId);
      if (updated && selectedThread?.id === threadId) {
        setSelectedThread(updated);
      }
    },
    [isReverseMode, selectedThread?.id],
  );

  // 标记未读并返回列表
  const handleMarkUnreadAndBack = useCallback(async () => {
    if (!selectedThread) return;
    await markMailThreadRead(selectedThread.id, false);
    setSelectedThread(null);
    setThreadMessages([]);
    showToast("已标记为未读");
  }, [selectedThread, showToast]);

  // 移动到垃圾箱 / 恢复 / 彻底删除
  const handleDeleteOrTrashThread = useCallback(async () => {
    if (!selectedThread) return;
    if (selectedThread.folder === "trash") {
      await deleteMailThreadPermanently(selectedThread.id);
      setSelectedThread(null);
      setThreadMessages([]);
      showToast("已彻底删除该邮件线索");
    } else {
      await moveMailThreadToFolder(selectedThread.id, "trash");
      setSelectedThread(null);
      setThreadMessages([]);
      showToast("已移入垃圾箱");
    }
  }, [selectedThread, showToast]);

  const handleMoveThreadFolder = useCallback(
    async (targetFolder: MailFolder, msg: string) => {
      if (!selectedThread) return;
      await moveMailThreadToFolder(selectedThread.id, targetFolder);
      setSelectedThread(null);
      setThreadMessages([]);
      showToast(msg);
    },
    [selectedThread, showToast],
  );

  // 线索内发送回复
  const handleSendInlineReply = useCallback(async () => {
    if (!selectedThread || sendingReply) return;
    const trimmed = replyBody.trim();
    if (!trimmed) {
      showToast("请先输入回复内容");
      return;
    }
    const target = resolveThreadDisplayParticipant(selectedThread, mailboxOwnerAccountId);
    const fullBody = profile.signature?.trim()
      ? `${trimmed}\n\n--\n${profile.signature.trim()}`
      : trimmed;
    const replySubject = selectedThread.subject.startsWith("Re:")
      ? selectedThread.subject
      : `Re: ${selectedThread.subject}`;
    const proxyMeta = buildCheckPhoneProxyMeta();

    setSendingReply(true);
    try {
      const sentReplyRes = await sendMailBetweenAccounts({
        senderAccountId: mailboxOwnerAccountId,
        to: [target],
        subject: replySubject,
        body: fullBody,
        conversationKey: selectedThread.conversationKey,
        category: selectedThread.category,
        originKind: selectedThread.isBlacklistReachout ? "blacklist_reachout" : "normal",
        proxyMeta,
        ownerUserId: selectedThread.ownerUserId ?? activeUserAccountId,
      });
      setReplyBody("");
      setReplyOpen(false);
      await refreshSelectedThread(selectedThread.id);
      if (!isCheckPhoneMode) {
        const rawTargetCharId = extractRawCharId(target.entityId);
        if (rawTargetCharId) {
          if (selectedThread.isBlacklistReachout) {
            resetBlacklistReachoutStreak(rawTargetCharId, activeUserAccountId);
          }
          // 跨 APP 哄人后台重评（若该角色正反向拉黑当前用户，未拉黑时 O(1) 立即跳过）
          scheduleMailLivingReeval({
            ownerUserId: selectedThread.ownerUserId ?? activeUserAccountId,
            characterId: rawTargetCharId,
            threadId: sentReplyRes.senderThread.id,
            messageId: sentReplyRes.senderMessage.id,
            subject: replySubject,
            body: fullBody,
            conversationKey: sentReplyRes.conversationKey,
          });
        }
      }
      if (isCheckPhoneMode && target.entityId === activeUserAccountId) {
        showToast(`已以「${checkPhoneCharName}」身份发出，并同步投递到你的收件箱`);
      } else if (isCheckPhoneMode) {
        showToast(`已以「${checkPhoneCharName}」身份代发回复`);
      } else if (selectedThread.isBlacklistReachout) {
        showToast("回复已发送，点「让对方立刻回复」可立即收到 TA 的回信");
      } else {
        showToast("回复已发送");
      }
      window.setTimeout(() => {
        detailScrollRef.current?.scrollTo({
          top: detailScrollRef.current.scrollHeight,
          behavior: "smooth",
        });
      }, 60);
    } catch {
      showToast("发送回复失败，请重试");
    } finally {
      setSendingReply(false);
    }
  }, [
    selectedThread,
    sendingReply,
    replyBody,
    mailboxOwnerAccountId,
    activeUserAccountId,
    profile.signature,
    buildCheckPhoneProxyMeta,
    isCheckPhoneMode,
    checkPhoneCharName,
    refreshSelectedThread,
    showToast,
  ]);

  // 线索内保存回复草稿
  const handleSaveInlineDraft = useCallback(async () => {
    if (!selectedThread) return;
    const trimmed = replyBody.trim();
    if (!trimmed) {
      showToast("草稿正文为空");
      return;
    }
    const target = resolveThreadDisplayParticipant(selectedThread, mailboxOwnerAccountId);
    await saveMailDraft({
      ownerAccountId: mailboxOwnerAccountId,
      conversationKey: selectedThread.conversationKey,
      to: [target],
      subject: selectedThread.subject.startsWith("Re:")
        ? selectedThread.subject
        : `Re: ${selectedThread.subject}`,
      body: trimmed,
      ownerUserId: selectedThread.ownerUserId ?? activeUserAccountId,
    });
    setReplyBody("");
    setReplyOpen(false);
    await refreshSelectedThread(selectedThread.id);
    showToast("回复已存入草稿箱");
  }, [selectedThread, replyBody, mailboxOwnerAccountId, activeUserAccountId, refreshSelectedThread, showToast]);

  // ⚡ 手动触发「让对方立刻回复」（即时 LLM 请求，走标准 assemblePromptPayload / NPC 世界书上下文）
  const handleTriggerInstantReply = useCallback(async () => {
    if (!selectedThread || generatingAiReply) return;
    setGeneratingAiReply(true);
    try {
      let sceneHint: string | undefined;
      if (isCheckPhoneMode) {
        sceneHint = `你收到了一封来自「${checkPhoneCharName}」邮箱的邮件（你并不知道可能是别人在替 TA 操作手机，请按你与「${checkPhoneCharName}」的真实关系与邮件内容自然回信）。`;
      } else if (selectedThread.isBlacklistReachout) {
        const counterparty = resolveThreadDisplayParticipant(selectedThread, mailboxOwnerAccountId);
        const rawCharId = extractRawCharId(counterparty.entityId);
        const stillBlacklisted = rawCharId ? isCharacterBlacklistedByUser(rawCharId, activeUserAccountId) : false;
        sceneHint = stillBlacklisted
          ? "对方在把你拉黑后，终于通过邮件回复了你。目前私聊仍处于被拉黑状态，请结合你的人设、拉黑前后的情绪与这封回信内容，真诚自然地写下一封回信。"
          : "对方通过邮件回复了你此前在被拉黑期间发出的信。请结合你们最新的关系状态与邮件内容，自然写出后续回信。";
      }
      const res = await generateMailReplyForThread({
        threadId: selectedThread.id,
        subTag: isCheckPhoneMode ? "proxy_reply" : "reply",
        originKind: selectedThread.isBlacklistReachout ? "blacklist_reachout" : "normal",
        sceneHint,
        background: false,
      });
      if (!res.ok) {
        showToast(res.error || "生成回信失败");
        return;
      }
      await refreshSelectedThread(selectedThread.id);
      showToast("已收到对方的新回信");
      window.setTimeout(() => {
        detailScrollRef.current?.scrollTo({
          top: detailScrollRef.current.scrollHeight,
          behavior: "smooth",
        });
      }, 80);
    } finally {
      setGeneratingAiReply(false);
    }
  }, [
    selectedThread,
    generatingAiReply,
    isCheckPhoneMode,
    checkPhoneCharName,
    mailboxOwnerAccountId,
    activeUserAccountId,
    refreshSelectedThread,
    showToast,
  ]);

  // 打开撰写新邮件 / 编辑草稿
  const openComposeNew = useCallback(() => {
    setContacts(loadDirectoryForMode(activeUserAccountId));
    setComposeDraftId(undefined);
    setComposeConvKey(undefined);
    setComposeRecipients([]);
    setComposeRecipientInput("");
    setComposeSubject("");
    setComposeBody("");
    setComposeAutoTriggerReply(false);
    setComposeOpen(true);
  }, [loadDirectoryForMode, activeUserAccountId]);

  const openComposeFromDraft = useCallback((draft: MailMessage) => {
    setContacts(loadDirectoryForMode(activeUserAccountId));
    setComposeDraftId(draft.id);
    setComposeConvKey(draft.conversationKey);
    setComposeRecipients(draft.to);
    setComposeRecipientInput("");
    setComposeSubject(draft.subject === "（无主题草稿）" ? "" : draft.subject);
    setComposeBody(draft.body);
    setComposeAutoTriggerReply(false);
    setComposeOpen(true);
  }, [loadDirectoryForMode, activeUserAccountId]);

  const addRecipient = useCallback((participant: MailParticipant) => {
    setComposeRecipients(prev => {
      const exists = prev.some(
        p =>
          (p.entityId && participant.entityId && p.entityId === participant.entityId) ||
          p.address.toLowerCase() === participant.address.toLowerCase(),
      );
      if (exists) return prev;
      return [...prev, participant];
    });
  }, []);

  const handleCommitManualRecipient = useCallback(() => {
    const parsed = parseManualRecipient(composeRecipientInput);
    if (!parsed) return;
    // 如果输入的地址/姓名恰好匹配通讯录角色，自动绑定其规范实体 ID，保证跨邮箱双写与角色预设生效
    const matched = contacts.find(
      c =>
        c.address.toLowerCase() === parsed.address.toLowerCase() ||
        c.name.trim().toLowerCase() === composeRecipientInput.trim().toLowerCase(),
    );
    addRecipient(matched ?? parsed);
    setComposeRecipientInput("");
  }, [composeRecipientInput, contacts, addRecipient]);

  // 发送新邮件（支持同时发送草稿）
  const handleSendCompose = useCallback(async () => {
    if (composeSending) return;
    let finalRecipients = [...composeRecipients];
    if (composeRecipientInput.trim()) {
      const parsed = parseManualRecipient(composeRecipientInput);
      if (parsed) {
        const matched = contacts.find(
          c =>
            c.address.toLowerCase() === parsed.address.toLowerCase() ||
            c.name.trim().toLowerCase() === composeRecipientInput.trim().toLowerCase(),
        );
        const candidate = matched ?? parsed;
        if (!finalRecipients.some(r => r.address.toLowerCase() === candidate.address.toLowerCase())) {
          finalRecipients = [...finalRecipients, candidate];
        }
      }
    }
    if (finalRecipients.length === 0) {
      showToast("请至少选择或输入一位收件人");
      return;
    }
    const cleanBody = composeBody.trim();
    if (!cleanBody) {
      showToast("邮件正文不能为空");
      return;
    }
    const fullBody = profile.signature?.trim()
      ? `${cleanBody}\n\n--\n${profile.signature.trim()}`
      : cleanBody;

    const proxyMeta = buildCheckPhoneProxyMeta();
    const sentToActiveUser = finalRecipients.some(r => r.entityId === activeUserAccountId);
    const hasAiResponder = finalRecipients.some(
      r => !r.entityId || (!r.entityId.startsWith("user:") && !r.entityId.startsWith("alt:") && !r.entityId.startsWith("sys:")),
    );

    setComposeSending(true);
    try {
      const res = await sendMailBetweenAccounts({
        senderAccountId: mailboxOwnerAccountId,
        to: finalRecipients,
        subject: composeSubject.trim() || "（无主题）",
        body: fullBody,
        conversationKey: composeConvKey,
        draftMessageId: composeDraftId,
        proxyMeta,
        ownerUserId: activeUserAccountId,
      });
      setComposeOpen(false);
      if (isCheckPhoneMode && sentToActiveUser) {
        showToast(`已以「${checkPhoneCharName}」身份发出，并同步投递到你的收件箱`);
      } else if (isCheckPhoneMode) {
        showToast(`已以「${checkPhoneCharName}」身份代发邮件`);
      } else {
        showToast("邮件已发送");
      }
      await refreshMailbox(activeUserAccountId);

      // 若用户勾选了“发送后立即让对方回复”且存在非本人 AI 收件方，直接进入该线索并触发即时回复
      if (composeAutoTriggerReply && hasAiResponder) {
        await handleOpenThread(res.senderThread);
        setGeneratingAiReply(true);
        try {
          const replyRes = await generateMailReplyForThread({
            threadId: res.senderThread.id,
            subTag: isCheckPhoneMode ? "proxy_reply" : "reply",
            sceneHint: isCheckPhoneMode
              ? `你收到了一封来自「${checkPhoneCharName}」邮箱的邮件（你并不知道可能是别人在替 TA 操作手机，请按你与「${checkPhoneCharName}」的真实关系与邮件内容自然回信）。`
              : undefined,
            background: false,
          });
          if (replyRes.ok) {
            await refreshSelectedThread(res.senderThread.id);
            showToast("对方已回复邮件");
          } else {
            showToast(replyRes.error || "发送成功，但未能生成对方回信");
          }
        } finally {
          setGeneratingAiReply(false);
        }
      } else {
        if (!isCheckPhoneMode) {
          for (const rec of finalRecipients) {
            const rawCharId = extractRawCharId(rec.entityId);
            if (!rawCharId) continue;
            scheduleMailLivingReeval({
              ownerUserId: activeUserAccountId,
              characterId: rawCharId,
              threadId: res.senderThread.id,
              messageId: res.senderMessage.id,
              subject: composeSubject.trim() || "（无主题）",
              body: fullBody,
              conversationKey: res.conversationKey,
            });
          }
        }
        if (selectedThread && selectedThread.conversationKey === res.conversationKey) {
          await refreshSelectedThread(selectedThread.id);
        }
      }
    } catch {
      showToast("发送失败，请稍后重试");
    } finally {
      setComposeSending(false);
    }
  }, [
    composeSending,
    composeRecipients,
    composeRecipientInput,
    contacts,
    composeBody,
    composeSubject,
    composeConvKey,
    composeDraftId,
    composeAutoTriggerReply,
    profile.signature,
    mailboxOwnerAccountId,
    activeUserAccountId,
    buildCheckPhoneProxyMeta,
    isCheckPhoneMode,
    checkPhoneCharName,
    refreshMailbox,
    handleOpenThread,
    refreshSelectedThread,
    selectedThread,
    showToast,
  ]);

  // 存草稿
  const handleSaveComposeDraft = useCallback(async () => {
    const finalRecipients = [...composeRecipients];
    if (composeRecipientInput.trim()) {
      const parsed = parseManualRecipient(composeRecipientInput);
      if (parsed) finalRecipients.push(parsed);
    }
    if (!composeSubject.trim() && !composeBody.trim() && finalRecipients.length === 0) {
      setComposeOpen(false);
      return;
    }
    await saveMailDraft({
      ownerAccountId: mailboxOwnerAccountId,
      draftMessageId: composeDraftId,
      conversationKey: composeConvKey,
      to: finalRecipients,
      subject: composeSubject.trim() || "（无主题草稿）",
      body: composeBody.trim(),
      ownerUserId: activeUserAccountId,
    });
    setComposeOpen(false);
    await refreshMailbox(activeUserAccountId);
    showToast("已保存到草稿箱");
  }, [
    composeRecipients,
    composeRecipientInput,
    composeSubject,
    composeBody,
    composeDraftId,
    composeConvKey,
    mailboxOwnerAccountId,
    activeUserAccountId,
    refreshMailbox,
    showToast,
  ]);

  // 打开个人/角色邮箱资料设置
  const openProfileModal = useCallback(() => {
    const fresh = ensureMailAccountProfile(
      mailboxOwnerAccountId,
      isCheckPhoneMode ? checkPhoneCharName : undefined,
    );
    setProfile(fresh);
    setEditDisplayName(fresh.displayName);
    setEditAddress(fresh.address);
    setEditSignature(fresh.signature || "");
    setProfileModalOpen(true);
  }, [mailboxOwnerAccountId, isCheckPhoneMode, checkPhoneCharName]);

  const handleSaveProfile = useCallback(() => {
    const cleanAddr = editAddress.trim();
    if (!cleanAddr || !cleanAddr.includes("@")) {
      showToast("请输入合法的邮箱地址（需包含 @）");
      return;
    }
    const updated = updateMailAccountProfile(mailboxOwnerAccountId, {
      displayName: editDisplayName.trim() || profile.displayName,
      address: cleanAddr,
      signature: editSignature,
    });
    setProfile(updated);
    setProfileModalOpen(false);
    showToast("邮箱资料已更新");
  }, [mailboxOwnerAccountId, editAddress, editDisplayName, editSignature, profile.displayName, showToast]);

  const filteredDirectoryContacts = useMemo(() => {
    const q = composeRecipientInput.trim().toLowerCase();
    return contacts.filter(c => {
      const already = composeRecipients.some(
        r => r.entityId === c.entityId || r.address.toLowerCase() === c.address.toLowerCase(),
      );
      if (already) return false;
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.address.toLowerCase().includes(q);
    });
  }, [contacts, composeRecipients, composeRecipientInput]);

  const currentFolderTitle = useMemo(() => {
    if (isReverseMode) return "近期往来邮件";
    if (activeFolder === "starred") return "已加星标";
    const base = MAIL_FOLDER_LABELS[activeFolder];
    if (activeFolder === "inbox" && activeCategory !== "all") {
      return `${base} · ${MAIL_CATEGORY_LABELS[activeCategory]}`;
    }
    return base;
  }, [isReverseMode, activeFolder, activeCategory]);

  const selfParticipant = useMemo(
    () => toMailParticipantFromAccount(mailboxOwnerAccountId, profile.displayName),
    [mailboxOwnerAccountId, profile.displayName],
  );

  const canInstantReply = useMemo(
    () => canTriggerInstantMailReply(selectedThread, threadMessages),
    [selectedThread, threadMessages],
  );

  // ── 渲染：线索详情页 ──────────────────────────────────────────────────────────
  const renderThreadDetail = () => {
    if (!selectedThread) return null;
    const catTint = CATEGORY_TINT[selectedThread.category];
    const counterparty = resolveThreadDisplayParticipant(selectedThread, mailboxOwnerAccountId);
    const counterpartyIsCurrentUser = isCheckPhoneMode && counterparty.entityId === activeUserAccountId;

    return (
      <div className="mail-detail-view flex-1 min-h-0 flex flex-col bg-[var(--c-page-body-bg)]">
        {/* 详情顶栏（适配 iOS 顶部安全区） */}
        <header
          className="mail-detail-header shrink-0 flex items-center justify-between px-2.5 pb-2 border-b border-[color-mix(in_srgb,var(--c-card-border)_65%,transparent)] bg-[var(--c-card)]"
          style={{ paddingTop: isReverseMode ? "8px" : `calc(${topSafeInset} + 8px)` }}
        >
          <button
            type="button"
            data-reverse-target="back"
            onClick={() => {
              setSelectedThread(null);
              setThreadMessages([]);
              setReplyOpen(false);
            }}
            className="mail-back-btn w-9 h-9 rounded-full flex items-center justify-center text-[var(--c-text-title)] active:bg-black/5"
            aria-label="返回列表"
          >
            <ChevronLeft size={22} />
          </button>

          {isReverseMode ? (
            <span className="ts-12 font-medium text-[var(--c-text-muted)] pr-2 truncate">
              {reverseInspection?.characterName} 正在查看邮件
            </span>
          ) : (
            <div className="flex items-center gap-1">
              {selectedThread.folder === "trash" || selectedThread.folder === "spam_blocked" ? (
                <button
                  type="button"
                  onClick={() => void handleMoveThreadFolder("inbox", "已恢复到收件箱")}
                  className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--c-text-title)] active:bg-black/5"
                  title="恢复到收件箱"
                  aria-label="恢复到收件箱"
                >
                  <ArchiveRestore size={18} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleMoveThreadFolder("spam_blocked", "已移入拦截箱")}
                  className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--c-text-sub)] active:bg-black/5"
                  title="移入拦截箱"
                  aria-label="移入拦截箱"
                >
                  <ShieldAlert size={18} />
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleMarkUnreadAndBack()}
                className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--c-text-sub)] active:bg-black/5"
                title="标为未读"
                aria-label="标为未读"
              >
                <MailOpen size={18} />
              </button>

              <button
                type="button"
                onClick={() => void handleDeleteOrTrashThread()}
                className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--c-text-sub)] active:bg-black/5"
                title={selectedThread.folder === "trash" ? "彻底删除" : "移入垃圾箱"}
                aria-label={selectedThread.folder === "trash" ? "彻底删除" : "移入垃圾箱"}
              >
                <Trash2 size={18} />
              </button>
            </div>
          )}
        </header>

        {/* 线索正文滚动区（适配 iOS 底部安全区） */}
        <div
          ref={detailScrollRef}
          data-rp-scroll="mail"
          className="mail-scroll-body mail-detail-body flex-1 min-h-0 overflow-y-auto px-4 pt-3.5 space-y-3"
          style={{ paddingBottom: isReverseMode ? "28px" : `calc(${bottomSafeInset} + 28px)` }}
        >
          {/* 主题与标签 */}
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <h2 className="ts-18 font-semibold text-[var(--c-text-title)] leading-snug break-words">
                {selectedThread.subject}
              </h2>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span
                  className="px-2 py-0.5 rounded-md ts-11 font-medium"
                  style={{ background: catTint.bg, color: catTint.text }}
                >
                  {MAIL_CATEGORY_LABELS[selectedThread.category]}
                </span>
                {selectedThread.isBlacklistReachout ? (
                  <span className="px-2 py-0.5 rounded-md ts-11 font-medium bg-rose-500/12 text-rose-600">
                    拉黑联系
                  </span>
                ) : null}
                {selectedThread.hasProxyMessage ? (
                  <span className="px-2 py-0.5 rounded-md ts-11 font-semibold bg-amber-500/15 text-amber-700 border border-amber-500/25">
                    {isCheckPhoneMode ? "含代发记录" : "含由 TA 代回记录"}
                  </span>
                ) : null}
                {selectedThread.isSystemOnly ? (
                  <span className="px-2 py-0.5 rounded-md ts-11 font-medium bg-black/5 text-[var(--c-text-muted)]">
                    系统通知
                  </span>
                ) : null}
              </div>
            </div>

            <button
              type="button"
              onClick={e => void handleToggleStar(selectedThread.id, e)}
              className="w-9 h-9 rounded-full flex items-center justify-center shrink-0 active:bg-black/5"
              aria-label={selectedThread.isStarred ? "取消星标" : "加星标"}
            >
              <Star
                size={19}
                className={selectedThread.isStarred ? "text-amber-500 fill-amber-400" : "text-[var(--c-text-muted)]"}
              />
            </button>
          </div>

          {/* 邮件消息列表（Gmail 折叠/展开式） */}
          <div className="space-y-2.5">
            {threadMessages.map(msg => {
              const isExpanded = Boolean(expandedIds[msg.id]) || threadMessages.length === 1;
              const senderAvatar = msg.from.entityId ? avatarByEntityId.get(msg.from.entityId) : undefined;
              const isSelf = msg.from.entityId === mailboxOwnerAccountId;
              const toNames = msg.to
                .map(t => (t.entityId === activeUserAccountId ? (isCheckPhoneMode ? `${t.name}（我）` : "我") : t.name))
                .join("、");

              return (
                <article
                  key={msg.id}
                  className="mail-message-card rounded-2xl border border-[color-mix(in_srgb,var(--c-card-border)_70%,transparent)] bg-[var(--c-card)] overflow-hidden transition-colors"
                >
                  {/* 邮件头（点击切换折叠/展开） */}
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedIds(prev => ({ ...prev, [msg.id]: !isExpanded }))
                    }
                    className="w-full text-left px-3.5 py-3 flex items-start gap-3 active:bg-black/[0.02]"
                  >
                    <MailAvatar participant={msg.from} avatarUrl={senderAvatar} size={38} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span className="ts-14 font-semibold text-[var(--c-text-title)] truncate">
                            {isSelf
                              ? isCheckPhoneMode
                                ? `${msg.from.name}（机主）`
                                : `${msg.from.name}（我）`
                              : msg.from.entityId === activeUserAccountId
                                ? `${msg.from.name}（我）`
                                : msg.from.name}
                          </span>
                          {msg.isDraft ? (
                            <span className="px-1.5 py-0.5 rounded ts-10 font-semibold bg-red-500/12 text-[#D93025] shrink-0">
                              草稿
                            </span>
                          ) : null}
                        </div>
                        <span className="ts-11 text-[var(--c-text-muted)] shrink-0">
                          {formatMailTime(msg.createdAt)}
                        </span>
                      </div>

                      {isExpanded ? (
                        <div className="mt-0.5 ts-11 text-[var(--c-text-muted)] space-y-0.5">
                          <div className="truncate">{msg.from.address}</div>
                          <div className="truncate">
                            收件人：{toNames || "（未指定）"} · {formatFullMailTime(msg.createdAt)}
                          </div>
                        </div>
                      ) : (
                        <p className="mt-0.5 ts-12 text-[var(--c-text-sub)] truncate">
                          {msg.snippet || "（无正文）"}
                        </p>
                      )}
                    </div>
                  </button>

                  {/* 展开正文 */}
                  {isExpanded ? (
                    <div className="px-3.5 pb-3.5 pt-0.5 border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)]">
                      {msg.proxyMeta ? (
                        <div className="mt-2.5 mb-2 px-3 py-2 rounded-xl bg-amber-500/12 border border-amber-500/30 text-amber-900 space-y-0.5">
                          <div className="flex items-center gap-1.5 ts-12 font-semibold text-amber-800">
                            <Sparkles size={13} className="shrink-0 text-amber-600" />
                            <span>
                              {msg.proxyMeta.mode === "char_as_user"
                                ? `由「${msg.proxyMeta.actualActorName}」代回`
                                : `由「${msg.proxyMeta.actualActorName}」代发`}
                            </span>
                          </div>
                          <p className="ts-11 text-amber-800/90 leading-relaxed">
                            {msg.proxyMeta.mode === "char_as_user"
                              ? "TA 在查看你的手机时，以你的身份向对方发出了这封邮件（可在聊天中找 TA 对质）。"
                              : "在查手机时以机主身份代为发出此封邮件。"}
                          </p>
                        </div>
                      ) : null}

                      <div className="mt-2.5 ts-14 text-[var(--c-text-title)] whitespace-pre-wrap break-words leading-relaxed select-text">
                        {msg.body || "（空正文）"}
                      </div>

                      {msg.isDraft && !isReverseMode ? (
                        <div className="mt-3 pt-2.5 border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)] flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => openComposeFromDraft(msg)}
                            className="px-3 py-1.5 rounded-full ts-12 font-semibold bg-[#EA4335] text-white"
                          >
                            继续编辑草稿
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void (async () => {
                                await deleteMailMessage(msg.id);
                                showToast("草稿已删除");
                                if (threadMessages.length <= 1) {
                                  setSelectedThread(null);
                                  setThreadMessages([]);
                                } else {
                                  await refreshSelectedThread(selectedThread.id);
                                }
                              })()
                            }
                            className="px-3 py-1.5 rounded-full ts-12 font-medium border border-[var(--c-card-border)] text-[var(--c-text-sub)]"
                          >
                            丢弃草稿
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>

          {/* 底部快速回复区（反查模式下展示角色实时代回输入态，否则展示正常回复操作） */}
          {isReverseMode ? (
            reverseInspection?.typingReply && reverseInspection.draftReply ? (
              <div data-rp-target="mail:send" className="rounded-2xl border border-amber-500/35 bg-amber-50/90 p-3.5 space-y-2 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="ts-12 font-semibold text-amber-800 flex items-center gap-1.5">
                    <LoaderCircle size={13} className="animate-spin text-amber-600" />
                    {reverseInspection.characterName} 正在代替你撰写回信…
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-800 ts-10 font-semibold">
                    由 TA 代回
                  </span>
                </div>
                <p className="ts-13 text-amber-950 whitespace-pre-wrap break-words leading-relaxed">
                  {reverseInspection.draftReply}
                </p>
              </div>
            ) : null
          ) : replyOpen ? (
            <div className="mail-reply-box rounded-2xl border border-[var(--c-card-border)] bg-[var(--c-card)] p-3.5 space-y-2.5 shadow-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="ts-12 text-[var(--c-text-sub)] truncate">
                  回复给：<strong className="text-[var(--c-text-title)]">{counterparty.name}</strong>{" "}
                  &lt;{counterparty.address}&gt;
                </span>
                <button
                  type="button"
                  onClick={() => setReplyOpen(false)}
                  className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--c-text-muted)]"
                  aria-label="收起回复框"
                >
                  <X size={16} />
                </button>
              </div>
              <textarea
                value={replyBody}
                onChange={e => setReplyBody(e.target.value)}
                rows={4}
                placeholder={isCheckPhoneMode ? `以「${checkPhoneCharName}」的口吻代写回复…` : "写下你的回复…"}
                className="w-full rounded-xl px-3 py-2.5 ts-14 bg-[var(--c-page-body-bg)] text-[var(--c-text-title)] border border-[var(--c-card-border)] focus:outline-none focus:border-[#EA4335] resize-none"
              />
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => void handleSaveInlineDraft()}
                  className="px-3 py-1.5 rounded-full ts-12 font-medium border border-[var(--c-card-border)] text-[var(--c-text-sub)] flex items-center gap-1"
                >
                  <Save size={13} />
                  存草稿
                </button>
                <button
                  type="button"
                  disabled={sendingReply}
                  onClick={() => void handleSendInlineReply()}
                  className="px-4 py-1.5 rounded-full ts-13 font-semibold bg-[#EA4335] text-white flex items-center gap-1.5 disabled:opacity-50"
                >
                  {sendingReply ? <LoaderCircle size={14} className="animate-spin" /> : <Send size={14} />}
                  {isCheckPhoneMode ? `代${checkPhoneCharName}发送` : "发送回复"}
                </button>
              </div>
            </div>
          ) : (
            <div className="pt-1 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {selectedThread.folder !== "trash" && !selectedThread.isSystemOnly ? (
                  <button
                    type="button"
                    onClick={() => setReplyOpen(true)}
                    className="flex-1 min-w-[116px] py-2.5 px-4 rounded-full border border-[var(--c-card-border)] bg-[var(--c-card)] text-[var(--c-text-title)] ts-13 font-semibold flex items-center justify-center gap-1.5 active:scale-[0.99]"
                  >
                    <Reply size={15} />
                    {isCheckPhoneMode ? `代${checkPhoneCharName}回复` : "回复"}
                  </button>
                ) : null}

                {canInstantReply ? (
                  <button
                    type="button"
                    disabled={generatingAiReply}
                    onClick={() => void handleTriggerInstantReply()}
                    className="flex-1 min-w-[164px] py-2.5 px-4 rounded-full bg-[#EA4335] text-white ts-13 font-semibold flex items-center justify-center gap-1.5 shadow-sm disabled:opacity-60 active:scale-[0.99]"
                  >
                    {generatingAiReply ? (
                      <>
                        <LoaderCircle size={15} className="animate-spin" />
                        对方正在回信…
                      </>
                    ) : (
                      <>
                        <Zap size={15} />
                        {isCheckPhoneMode ? "立即生成对方回复" : "让对方立刻回复"}
                      </>
                    )}
                  </button>
                ) : null}
              </div>

              {counterpartyIsCurrentUser ? (
                <p className="ts-11 text-[var(--c-text-muted)] text-center">
                  发给你的邮件已自动双写投递至桌面「邮箱」收件箱，可切回你的邮箱查看或回复。
                </p>
              ) : null}
            </div>
          )}
        </div>
      </div>
    );
  };

  // ── 渲染：主列表视图（Gmail 移动端风格） ─────────────────────────────────────────
  const renderThreadList = () => {
    const categories: Array<{ id: MailCategory | "all"; label: string }> = [
      { id: "all", label: "全部" },
      { id: "primary", label: MAIL_CATEGORY_LABELS.primary },
      { id: "finance", label: MAIL_CATEGORY_LABELS.finance },
      { id: "work", label: MAIL_CATEGORY_LABELS.work },
      { id: "promotions", label: MAIL_CATEGORY_LABELS.promotions },
    ];

    return (
      <div className="flex-1 min-h-0 flex flex-col relative">
        {/* Gmail 顶部胶囊搜索栏（严格适配 iOS 顶部安全区） */}
        <header
          className="mail-top-bar shrink-0 px-3 pb-2 flex items-center gap-2"
          style={{ paddingTop: isReverseMode ? "8px" : `calc(${topSafeInset} + 8px)` }}
        >
          <button
            type="button"
            data-reverse-target="back"
            onClick={onClose}
            className="mail-back-btn w-9 h-9 rounded-full shrink-0 flex items-center justify-center bg-[var(--c-card)] border border-[color-mix(in_srgb,var(--c-card-border)_70%,transparent)] text-[var(--c-text-title)] active:scale-95"
            aria-label="返回桌面"
            title="返回桌面"
          >
            <ChevronLeft size={20} />
          </button>

          <div className="mail-search-pill flex-1 min-w-0 h-11 rounded-full bg-[var(--c-card)] border border-[color-mix(in_srgb,var(--c-card-border)_80%,transparent)] shadow-sm flex items-center px-2 gap-1.5">
            {!isReverseMode ? (
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--c-text-title)] active:bg-black/5 shrink-0"
                aria-label="打开邮箱菜单"
              >
                <Menu size={19} />
              </button>
            ) : null}

            <Search size={15} className="text-[var(--c-text-muted)] shrink-0 ml-1" />
            <input
              type="text"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              readOnly={isReverseMode}
              placeholder={isReverseMode ? `${profile.displayName} 的邮箱` : "在邮件中搜索…"}
              className="flex-1 min-w-0 bg-transparent ts-14 text-[var(--c-text-title)] placeholder:text-[var(--c-text-muted)] focus:outline-none"
            />
            {!isReverseMode && searchQuery ? (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--c-text-muted)] shrink-0"
                aria-label="清除搜索"
              >
                <X size={15} />
              </button>
            ) : !isReverseMode ? (
              <button
                type="button"
                onClick={() => void handleManualSync()}
                className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--c-text-muted)] shrink-0 active:bg-black/5"
                title="同步最新系统与会员邮件"
                aria-label="同步最新邮件"
              >
                <RefreshCw size={14} className={syncingSystem ? "animate-spin text-[#EA4335]" : ""} />
              </button>
            ) : null}

            <button
              type="button"
              onClick={isReverseMode ? undefined : openProfileModal}
              className="shrink-0 rounded-full ring-2 ring-transparent active:ring-[#EA4335]/40"
              title={`${profile.displayName} (${profile.address})`}
              aria-label="邮箱账号与地址设置"
            >
              <MailAvatar
                participant={selfParticipant}
                avatarUrl={isCheckPhoneMode ? character?.avatar : undefined}
                size={30}
              />
            </button>
          </div>
        </header>

        {/* 反查手机提示条 */}
        {isReverseMode && reverseInspection ? (
          <div className="shrink-0 mx-3.5 mb-2 px-3 py-1.5 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-between gap-2">
            <span className="ts-11 text-amber-800 truncate">
              {reverseInspection.characterName} 正在查看你的邮箱 ·{" "}
              {reverseInspection.allowReply ? "已允许代回邮件" : "仅查看，不可代回"}
            </span>
          </div>
        ) : null}

        {/* 查手机代发模式提示条 + 可选 AI 生成拟真邮件入口 */}
        {isCheckPhoneMode ? (
          <div className="shrink-0 mx-3.5 mb-2 px-3 py-1.5 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-between gap-2">
            <span className="ts-11 text-amber-800 truncate">
              正在查看「{checkPhoneCharName}」的邮箱 · 可代 TA 发信/回信
            </span>
            {onCheckPhoneGenerateMore ? (
              <button
                type="button"
                disabled={checkPhoneGenerating}
                onClick={() => void onCheckPhoneGenerateMore()}
                className="shrink-0 px-2.5 py-0.5 rounded-full bg-amber-600 text-white ts-11 font-semibold flex items-center gap-1 disabled:opacity-55"
              >
                {checkPhoneGenerating ? (
                  <LoaderCircle size={11} className="animate-spin" />
                ) : (
                  <Sparkles size={11} />
                )}
                {checkPhoneGenerating ? "生成中" : "AI 刷新"}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 收件箱分类标签条 */}
        {!isReverseMode && activeFolder === "inbox" ? (
          <div className="mail-category-strip shrink-0 px-3.5 pb-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {categories.map(cat => {
              const active = activeCategory === cat.id;
              const tint = cat.id === "all" ? null : CATEGORY_TINT[cat.id];
              return (
                <button
                  key={cat.id}
                  type="button"
                  data-active={active ? "true" : "false"}
                  onClick={() => setActiveCategory(cat.id)}
                  className="mail-category-chip px-3 py-1 rounded-full ts-12 font-medium shrink-0 border transition-colors"
                  style={
                    active
                      ? {
                          background: tint ? tint.dot : "#EA4335",
                          color: "#fff",
                          borderColor: "transparent",
                        }
                      : {
                          background: "var(--c-card)",
                          color: "var(--c-text-sub)",
                          borderColor: "var(--c-card-border)",
                        }
                  }
                >
                  {cat.label}
                </button>
              );
            })}
          </div>
        ) : null}

        {/* 当前目录标题栏 */}
        <div className="shrink-0 px-4 py-1 flex items-center justify-between">
          <span className="ts-11 font-semibold tracking-wide uppercase text-[var(--c-text-muted)]">
            {currentFolderTitle}
          </span>
          <span className="ts-11 text-[var(--c-text-muted)] truncate max-w-[58%]">
            {profile.address}
          </span>
        </div>

        {/* 邮件线索列表（适配 iOS 底部安全区） */}
        <div
          data-rp-scroll="mail"
          className="mail-scroll-body flex-1 min-h-0 overflow-y-auto"
          style={{ paddingBottom: isReverseMode ? "24px" : `calc(${bottomSafeInset} + 88px)` }}
        >
          {loadingList ? (
            <div className="py-16 flex flex-col items-center justify-center gap-2 text-[var(--c-text-muted)]">
              <LoaderCircle size={22} className="animate-spin text-[#EA4335]" />
              <span className="ts-12">正在加载邮件…</span>
            </div>
          ) : threads.length === 0 ? (
            <div className="px-6 py-16 flex flex-col items-center justify-center text-center gap-3">
              <div className="w-14 h-14 rounded-2xl bg-[#EA4335]/10 text-[#EA4335] flex items-center justify-center">
                <Mail size={26} />
              </div>
              <div className="space-y-1">
                <p className="ts-15 font-semibold text-[var(--c-text-title)]">
                  {searchQuery ? "没有匹配的邮件" : isReverseMode ? "近期没有重要往来邮件" : `${currentFolderTitle}里还没有邮件`}
                </p>
                <p className="ts-12 text-[var(--c-text-muted)] max-w-[260px]">
                  {searchQuery
                    ? "试试更换关键词，或清空搜索查看全部邮件。"
                    : isReverseMode
                      ? "系统账单与广告推广已自动过滤，当前邮箱里没有可查看的真实往来邮件。"
                      : isCheckPhoneMode
                        ? `点击「写邮件」可以以「${checkPhoneCharName}」的身份代发邮件，或点「AI 刷新」生成 TA 最近的收件箱记录。`
                        : "点击右下角「写邮件」给角色或外部联系人发信，也可以点击顶部刷新同步金融与 VIP 活动邮件。"}
                </p>
              </div>
              {!searchQuery && !isReverseMode ? (
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={openComposeNew}
                    className="px-4 py-2 rounded-full ts-12 font-semibold bg-[#EA4335] text-white"
                  >
                    {isCheckPhoneMode ? `代${checkPhoneCharName}写邮件` : "写一封邮件"}
                  </button>
                  {isCheckPhoneMode && onCheckPhoneGenerateMore ? (
                    <button
                      type="button"
                      disabled={checkPhoneGenerating}
                      onClick={() => void onCheckPhoneGenerateMore()}
                      className="px-4 py-2 rounded-full ts-12 font-medium border border-[var(--c-card-border)] bg-[var(--c-card)] text-[var(--c-text-title)] disabled:opacity-55"
                    >
                      {checkPhoneGenerating ? "正在生成…" : "AI 刷新邮件"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void handleManualSync()}
                      className="px-4 py-2 rounded-full ts-12 font-medium border border-[var(--c-card-border)] bg-[var(--c-card)] text-[var(--c-text-title)]"
                    >
                      同步系统邮件
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="mail-thread-list divide-y divide-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)]">
              {threads.map(thread => {
                const displayPerson = resolveThreadDisplayParticipant(thread, mailboxOwnerAccountId);
                const personAvatar = displayPerson.entityId
                  ? avatarByEntityId.get(displayPerson.entityId)
                  : undefined;
                const isUnread = thread.unreadCount > 0;
                const catTint = CATEGORY_TINT[thread.category];

                return (
                  <div
                    key={thread.id}
                    data-rp-target={`mail:${thread.id}`}
                    data-unread={isUnread ? "true" : "false"}
                    role="button"
                    tabIndex={0}
                    onClick={() => void handleOpenThread(thread)}
                    onKeyDown={e => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void handleOpenThread(thread);
                      }
                    }}
                    className="mail-thread-item w-full px-3.5 py-3 flex items-start gap-3 cursor-pointer transition-colors active:bg-black/[0.03]"
                    style={{
                      background: isUnread
                        ? "color-mix(in srgb, var(--c-card) 85%, rgba(234, 67, 53, 0.04))"
                        : "transparent",
                    }}
                  >
                    <MailAvatar participant={displayPerson} avatarUrl={personAvatar} size={42} />

                    <div className="min-w-0 flex-1">
                      {/* 第一行：发件人 + 数量 + 埋点徽章 + 时间 */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="min-w-0 flex items-center gap-1.5">
                          <span
                            className={`ts-14 truncate ${
                              isUnread
                                ? "font-bold text-[var(--c-text-title)]"
                                : "font-medium text-[var(--c-text-title)]"
                            }`}
                          >
                            {thread.folder === "sent" ? `收件人：${displayPerson.name}` : displayPerson.name}
                          </span>
                          {thread.messageCount > 1 ? (
                            <span className="ts-11 text-[var(--c-text-muted)] shrink-0">
                              {thread.messageCount}
                            </span>
                          ) : null}
                          {thread.hasDraft ? (
                            <span className="ts-11 font-semibold text-[#D93025] shrink-0">草稿</span>
                          ) : null}
                          {thread.hasProxyMessage ? (
                            <span className="px-1.5 py-0.2 rounded ts-10 font-semibold bg-amber-500/15 text-amber-700 shrink-0">
                              {isCheckPhoneMode ? "含代发" : "由TA代回"}
                            </span>
                          ) : null}
                          {thread.isBlacklistReachout ? (
                            <span className="px-1.5 py-0.2 rounded ts-10 font-medium bg-rose-500/12 text-rose-600 shrink-0">
                              拉黑联系
                            </span>
                          ) : null}
                        </div>

                        <span
                          className={`ts-11 shrink-0 ${
                            isUnread ? "font-bold text-[#EA4335]" : "text-[var(--c-text-muted)]"
                          }`}
                        >
                          {formatMailTime(thread.updatedAt)}
                        </span>
                      </div>

                      {/* 第二行：主题 */}
                      <div className="mt-0.5 flex items-center gap-1.5">
                        {activeFolder === "inbox" && activeCategory === "all" && thread.category !== "primary" ? (
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: catTint.dot }}
                          />
                        ) : null}
                        <p
                          className={`ts-13 truncate ${
                            isUnread
                              ? "font-semibold text-[var(--c-text-title)]"
                              : "font-normal text-[var(--c-text-title)]"
                          }`}
                        >
                          {thread.subject}
                        </p>
                      </div>

                      {/* 第三行：预览 + 星标 */}
                      <div className="mt-0.5 flex items-center justify-between gap-2">
                        <p className="ts-12 text-[var(--c-text-muted)] truncate flex-1">
                          {thread.snippet || "（无正文）"}
                        </p>
                        <button
                          type="button"
                          onClick={e => void handleToggleStar(thread.id, e)}
                          className="w-7 h-7 -mr-1 rounded-full flex items-center justify-center shrink-0 active:bg-black/5"
                          aria-label={thread.isStarred ? "取消星标" : "加星标"}
                        >
                          <Star
                            size={16}
                            className={
                              thread.isStarred
                                ? "text-amber-500 fill-amber-400"
                                : "text-[var(--c-text-muted)]"
                            }
                          />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* 右下角 Gmail 悬浮写邮件按钮（适配 iOS 底部安全区） */}
        {!isReverseMode ? (
          <button
            type="button"
            onClick={openComposeNew}
            className="mail-fab absolute right-4 z-20 h-12 px-4 rounded-2xl bg-[#EA4335] text-white shadow-lg flex items-center gap-2 font-semibold ts-14 active:scale-95 transition-transform"
            style={{ bottom: `calc(${bottomSafeInset} + 20px)` }}
            aria-label="写邮件"
          >
            <PenSquare size={18} />
            <span>写邮件</span>
          </button>
        ) : null}
      </div>
    );
  };

  // ── 渲染：左侧 Gmail 导航抽屉 ──────────────────────────────────────────────────
  const renderDrawer = () => {
    if (!drawerOpen) return null;
    const navItems: Array<{
      id: DrawerFolder;
      label: string;
      icon: typeof Inbox;
      badge?: number;
    }> = [
      { id: "inbox", label: "收件箱", icon: Inbox, badge: stats.unreadInbox },
      { id: "starred", label: "已加星标", icon: Star, badge: stats.starredCount },
      { id: "sent", label: "已发送", icon: Send },
      { id: "drafts", label: "草稿箱", icon: PenSquare, badge: stats.draftCount },
      { id: "spam_blocked", label: "已拉黑/拦截", icon: ShieldAlert },
      { id: "trash", label: "垃圾箱", icon: Trash2 },
    ];

    const categoryItems: Array<{ id: MailCategory; label: string }> = [
      { id: "primary", label: MAIL_CATEGORY_LABELS.primary },
      { id: "finance", label: MAIL_CATEGORY_LABELS.finance },
      { id: "work", label: MAIL_CATEGORY_LABELS.work },
      { id: "promotions", label: MAIL_CATEGORY_LABELS.promotions },
    ];

    const msgPct = Math.min(100, Math.round((stats.totalMessages / Math.max(1, stats.maxMessages)) * 100));

    return (
      <div
        className="absolute inset-0 z-40 bg-black/40 backdrop-blur-[1px] flex"
        onClick={() => setDrawerOpen(false)}
      >
        <aside
          className="mail-drawer-panel w-[78%] max-w-[300px] h-full bg-[var(--c-card)] shadow-2xl flex flex-col overflow-hidden"
          onClick={e => e.stopPropagation()}
        >
          {/* 品牌与账号（适配 iOS 顶部安全区） */}
          <div
            className="px-4 pb-3 border-b border-[color-mix(in_srgb,var(--c-card-border)_65%,transparent)] flex items-center justify-between gap-2"
            style={{ paddingTop: isReverseMode ? "12px" : `calc(${topSafeInset} + 12px)` }}
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="w-7 h-7 rounded-lg bg-[#EA4335] text-white flex items-center justify-center shrink-0">
                  <Mail size={16} />
                </span>
                <span className="ts-17 font-bold text-[var(--c-text-title)]">邮箱</span>
              </div>
              <p className="mt-1.5 ts-11 text-[var(--c-text-muted)] truncate">
                {profile.displayName} · {profile.address}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setDrawerOpen(false)}
              className="w-8 h-8 rounded-full flex items-center justify-center text-[var(--c-text-muted)]"
              aria-label="关闭抽屉"
            >
              <X size={18} />
            </button>
          </div>

          {/* 文件夹与分类 */}
          <div className="flex-1 min-h-0 overflow-y-auto py-2 px-2 space-y-1">
            {navItems.map(item => {
              const Icon = item.icon;
              const isActive = activeFolder === item.id && (item.id !== "inbox" || activeCategory === "all");
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setActiveFolder(item.id);
                    if (item.id === "inbox") setActiveCategory("all");
                    setSelectedThread(null);
                    setDrawerOpen(false);
                  }}
                  className="w-full px-3.5 py-2.5 rounded-full flex items-center justify-between gap-2 transition-colors"
                  style={{
                    background: isActive ? "rgba(234, 67, 53, 0.12)" : "transparent",
                    color: isActive ? "#D93025" : "var(--c-text-title)",
                  }}
                >
                  <span className="flex items-center gap-3 ts-14 font-medium">
                    <Icon size={17} />
                    {item.label}
                  </span>
                  {item.badge && item.badge > 0 ? (
                    <span className="ts-12 font-semibold">{item.badge}</span>
                  ) : null}
                </button>
              );
            })}

            <div className="pt-3 pb-1 px-3.5 ts-11 font-semibold uppercase tracking-wide text-[var(--c-text-muted)]">
              收件箱分类
            </div>
            {categoryItems.map(cat => {
              const tint = CATEGORY_TINT[cat.id];
              const isActive = activeFolder === "inbox" && activeCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => {
                    setActiveFolder("inbox");
                    setActiveCategory(cat.id);
                    setSelectedThread(null);
                    setDrawerOpen(false);
                  }}
                  className="w-full px-3.5 py-2 rounded-full flex items-center gap-3 ts-13 font-medium transition-colors"
                  style={{
                    background: isActive ? tint.bg : "transparent",
                    color: isActive ? tint.text : "var(--c-text-sub)",
                  }}
                >
                  <Tag size={15} style={{ color: tint.dot }} />
                  {cat.label}
                </button>
              );
            })}
          </div>

          {/* 本地存储配额状态（80封 / 60线索红线，适配 iOS 底部安全区） */}
          <div
            className="shrink-0 px-3.5 pt-3.5 border-t border-[color-mix(in_srgb,var(--c-card-border)_65%,transparent)] space-y-1.5"
            style={{ paddingBottom: isReverseMode ? "14px" : `calc(${bottomSafeInset} + 14px)` }}
          >
            <div className="flex items-center justify-between ts-11 text-[var(--c-text-muted)]">
              <span>邮箱配额</span>
              <span>
                {stats.totalMessages}/{stats.maxMessages} 封 · {stats.totalThreads}/{stats.maxThreads} 线索
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-black/10 overflow-hidden">
              <div
                className="h-full rounded-full transition-all"
                style={{
                  width: `${msgPct}%`,
                  background: msgPct >= 85 ? "#EA4335" : "#34A853",
                }}
              />
            </div>
            <button
              type="button"
              onClick={() => {
                setDrawerOpen(false);
                openProfileModal();
              }}
              className="w-full mt-1 py-1.5 rounded-xl border border-[var(--c-card-border)] ts-12 font-medium text-[var(--c-text-title)]"
            >
              {isCheckPhoneMode ? `管理${checkPhoneCharName}的邮箱地址与签名` : "管理我的邮箱地址与签名"}
            </button>
          </div>
        </aside>
      </div>
    );
  };

  // ── 渲染：撰写新邮件 / 编辑草稿弹层 ──────────────────────────────────────────────
  const renderComposeModal = () => {
    if (!composeOpen || isReverseMode) return null;

    return (
      <div className="mail-compose-modal absolute inset-0 z-50 bg-[var(--c-page-body-bg)] flex flex-col">
        {/* 顶栏（适配 iOS 顶部安全区） */}
        <header
          className="mail-compose-header shrink-0 px-3 pb-2 flex items-center justify-between border-b border-[color-mix(in_srgb,var(--c-card-border)_65%,transparent)] bg-[var(--c-card)]"
          style={{ paddingTop: `calc(${topSafeInset} + 8px)` }}
        >
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setComposeOpen(false)}
              className="w-9 h-9 rounded-full flex items-center justify-center text-[var(--c-text-title)]"
              aria-label="关闭写邮件"
            >
              <X size={20} />
            </button>
            <span className="ts-16 font-semibold text-[var(--c-text-title)]">
              {composeDraftId ? "编辑草稿" : "撰写邮件"}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleSaveComposeDraft()}
              className="px-3 py-1.5 rounded-full border border-[var(--c-card-border)] ts-12 font-medium text-[var(--c-text-sub)] flex items-center gap-1"
            >
              <Save size={13} />
              存草稿
            </button>
            <button
              type="button"
              disabled={composeSending}
              onClick={() => void handleSendCompose()}
              className="px-4 py-1.5 rounded-full bg-[#EA4335] text-white ts-13 font-semibold flex items-center gap-1.5 disabled:opacity-50"
            >
              {composeSending ? <LoaderCircle size={14} className="animate-spin" /> : <Send size={14} />}
              发送
            </button>
          </div>
        </header>

        {/* 表单内容（适配 iOS 底部安全区） */}
        <div
          className="flex-1 min-h-0 overflow-y-auto px-4 pt-3 space-y-3"
          style={{ paddingBottom: `calc(${bottomSafeInset} + 24px)` }}
        >
          {/* 发件人 */}
          <div className="flex items-center gap-2 pb-2.5 border-b border-[color-mix(in_srgb,var(--c-card-border)_55%,transparent)] ts-13">
            <span className="text-[var(--c-text-muted)] shrink-0 w-14">发件人</span>
            <span className="text-[var(--c-text-title)] truncate">
              {profile.displayName} &lt;{profile.address}&gt;
            </span>
          </div>

          {/* 收件人 */}
          <div className="pb-2.5 border-b border-[color-mix(in_srgb,var(--c-card-border)_55%,transparent)] space-y-2">
            <div className="flex items-start gap-2 ts-13">
              <span className="text-[var(--c-text-muted)] shrink-0 w-14 pt-1.5">收件人</span>
              <div className="flex-1 min-w-0 space-y-2">
                {composeRecipients.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {composeRecipients.map(r => (
                      <span
                        key={`${r.entityId || r.address}`}
                        className="inline-flex items-center gap-1.5 pl-1.5 pr-2 py-0.5 rounded-full bg-[var(--c-card)] border border-[var(--c-card-border)] ts-12 text-[var(--c-text-title)] max-w-full"
                      >
                        <MailAvatar
                          participant={r}
                          avatarUrl={r.entityId ? avatarByEntityId.get(r.entityId) : undefined}
                          size={18}
                        />
                        <span className="truncate max-w-[140px]">{r.name}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setComposeRecipients(prev =>
                              prev.filter(item => item.address !== r.address),
                            )
                          }
                          className="text-[var(--c-text-muted)] hover:text-[#EA4335]"
                          aria-label={`移除 ${r.name}`}
                        >
                          <X size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}

                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={composeRecipientInput}
                    onChange={e => setComposeRecipientInput(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleCommitManualRecipient();
                      }
                    }}
                    placeholder="选下方角色，或输入邮箱/NPC名字按回车"
                    className="flex-1 min-w-0 bg-transparent ts-13 text-[var(--c-text-title)] placeholder:text-[var(--c-text-muted)] focus:outline-none py-1"
                  />
                  {composeRecipientInput.trim() ? (
                    <button
                      type="button"
                      onClick={handleCommitManualRecipient}
                      className="px-2.5 py-1 rounded-full bg-[#EA4335]/12 text-[#D93025] ts-11 font-semibold shrink-0 flex items-center gap-1"
                    >
                      <UserPlus size={12} />
                      添加
                    </button>
                  ) : null}
                </div>
              </div>
            </div>

            {/* 快捷通讯录（查手机模式下首位为当前操作用户，其余为同世界角色） */}
            {filteredDirectoryContacts.length > 0 ? (
              <div className="flex items-center gap-1.5 overflow-x-auto pt-0.5 pb-1">
                {filteredDirectoryContacts.slice(0, 12).map(contact => (
                  <button
                    key={contact.contactKey}
                    type="button"
                    onClick={() => {
                      addRecipient(contact);
                      setComposeRecipientInput("");
                    }}
                    className="shrink-0 pl-1.5 pr-2.5 py-1 rounded-full bg-[var(--c-card)] border border-[var(--c-card-border)] flex items-center gap-1.5 ts-12 text-[var(--c-text-title)] active:scale-95"
                  >
                    <MailAvatar participant={contact} avatarUrl={contact.avatarUrl} size={20} />
                    <span>{contact.kind === "user" ? `${contact.name}（我自己）` : contact.name}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          {/* 主题 */}
          <div className="flex items-center gap-2 pb-2.5 border-b border-[color-mix(in_srgb,var(--c-card-border)_55%,transparent)]">
            <input
              type="text"
              value={composeSubject}
              onChange={e => setComposeSubject(e.target.value)}
              placeholder="主题"
              className="w-full bg-transparent ts-15 font-medium text-[var(--c-text-title)] placeholder:text-[var(--c-text-muted)] focus:outline-none"
            />
          </div>

          {/* 正文 */}
          <textarea
            value={composeBody}
            onChange={e => setComposeBody(e.target.value)}
            rows={10}
            placeholder="撰写邮件正文…"
            className="w-full bg-transparent ts-14 text-[var(--c-text-title)] placeholder:text-[var(--c-text-muted)] focus:outline-none resize-none leading-relaxed"
          />

          {/* 签名预览 + 发送后立即触发回复选项 */}
          {profile.signature?.trim() ? (
            <div className="px-3 py-2 rounded-xl bg-[var(--c-card)] border border-[color-mix(in_srgb,var(--c-card-border)_50%,transparent)] ts-11 text-[var(--c-text-muted)] whitespace-pre-wrap">
              自动附带签名：{"\n"}--{"\n"}
              {profile.signature.trim()}
            </div>
          ) : null}

          <label className="flex items-center gap-2 pt-1 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={composeAutoTriggerReply}
              onChange={e => setComposeAutoTriggerReply(e.target.checked)}
              className="accent-[#EA4335] w-4 h-4 rounded"
            />
            <span className="ts-12 text-[var(--c-text-sub)] flex items-center gap-1">
              <Zap size={13} className="text-[#EA4335]" />
              发送后立即让对方回复
            </span>
          </label>
        </div>
      </div>
    );
  };

  // ── 渲染：个人邮箱地址与签名设置弹窗 ───────────────────────────────────────────
  const renderProfileModal = () => {
    if (!profileModalOpen || isReverseMode) return null;
    return (
      <div
        className="absolute inset-0 z-50 bg-black/45 flex items-center justify-center px-4"
        style={{
          paddingTop: `calc(${topSafeInset} + 16px)`,
          paddingBottom: `calc(${bottomSafeInset} + 16px)`,
        }}
        onClick={() => setProfileModalOpen(false)}
      >
        <div
          className="mail-profile-modal w-full max-w-[340px] max-h-full overflow-y-auto rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] shadow-xl p-4 space-y-3.5"
          onClick={e => e.stopPropagation()}
        >
          <div className="flex items-center justify-between">
            <h3 className="ts-15 font-bold text-[var(--c-text-title)]">
              {isCheckPhoneMode ? `${checkPhoneCharName}的邮箱资料` : "我的邮箱资料"}
            </h3>
            <button
              type="button"
              onClick={() => setProfileModalOpen(false)}
              className="w-7 h-7 rounded-full flex items-center justify-center text-[var(--c-text-muted)]"
              aria-label="关闭"
            >
              <X size={16} />
            </button>
          </div>

          <div className="space-y-2.5">
            <div className="space-y-1">
              <label className="ts-12 font-medium text-[var(--c-text-sub)]">发件人名称</label>
              <input
                type="text"
                value={editDisplayName}
                onChange={e => setEditDisplayName(e.target.value)}
                maxLength={40}
                className="w-full px-3 py-2 rounded-xl bg-[var(--c-page-body-bg)] border border-[var(--c-card-border)] ts-13 text-[var(--c-text-title)] focus:outline-none focus:border-[#EA4335]"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="ts-12 font-medium text-[var(--c-text-sub)]">邮箱地址</label>
                <button
                  type="button"
                  onClick={() =>
                    setEditAddress(
                      generateRealisticEmailAddress({
                        ownerAccountId: `${mailboxOwnerAccountId}:${Date.now()}`,
                        displayName: editDisplayName || profile.displayName,
                      }),
                    )
                  }
                  className="ts-11 text-[#EA4335] font-medium flex items-center gap-0.5"
                >
                  <Sparkles size={11} />
                  随机生成
                </button>
              </div>
              <input
                type="email"
                value={editAddress}
                onChange={e => setEditAddress(e.target.value)}
                maxLength={80}
                className="w-full px-3 py-2 rounded-xl bg-[var(--c-page-body-bg)] border border-[var(--c-card-border)] ts-13 text-[var(--c-text-title)] focus:outline-none focus:border-[#EA4335]"
              />
            </div>

            <div className="space-y-1">
              <label className="ts-12 font-medium text-[var(--c-text-sub)]">个人签名档（可选）</label>
              <textarea
                value={editSignature}
                onChange={e => setEditSignature(e.target.value)}
                rows={3}
                maxLength={200}
                placeholder="例如：Best regards, ..."
                className="w-full px-3 py-2 rounded-xl bg-[var(--c-page-body-bg)] border border-[var(--c-card-border)] ts-13 text-[var(--c-text-title)] focus:outline-none focus:border-[#EA4335] resize-none"
              />
            </div>
          </div>

          <p className="ts-11 text-[var(--c-text-muted)] leading-relaxed">
            每个用户身份拥有独立邮箱地址与收发记录，切换用户身份后自动隔离，绝不串号。
          </p>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setProfileModalOpen(false)}
              className="px-3.5 py-1.5 rounded-full border border-[var(--c-card-border)] ts-12 font-medium text-[var(--c-text-sub)]"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleSaveProfile}
              className="px-4 py-1.5 rounded-full bg-[#EA4335] text-white ts-12 font-semibold"
            >
              保存设置
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      data-mail-mode={mode}
      className={
        isCheckPhoneMode || isReverseMode
          ? "mail-app-root relative h-full w-full flex flex-col overflow-hidden bg-[var(--c-page-body-bg)] text-[var(--c-text-title)]"
          : "mail-app-root absolute inset-0 z-[100] flex flex-col overflow-hidden bg-[var(--c-page-body-bg)] text-[var(--c-text-title)]"
      }
    >
      {/* 局部 Toast（避开状态栏与灵动岛） */}
      {localToast ? (
        <div
          className="absolute left-1/2 -translate-x-1/2 z-[180] px-4 py-2 rounded-full ts-12 font-semibold text-white bg-black/80 shadow-lg max-w-[88%] truncate pointer-events-none"
          style={{ top: isReverseMode ? "12px" : `calc(${topSafeInset} + 12px)` }}
        >
          {localToast}
        </div>
      ) : null}

      {selectedThread ? renderThreadDetail() : renderThreadList()}
      {!isReverseMode ? renderDrawer() : null}
      {renderComposeModal()}
      {renderProfileModal()}
    </div>
  );
}
