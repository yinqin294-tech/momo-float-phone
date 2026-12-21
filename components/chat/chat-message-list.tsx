"use client";

import React, { useState, useEffect, useSyncExternalStore } from "react";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { CHAT_MESSAGE_PUSHED_EVENT, CHAT_APP_SETTINGS_UPDATED_EVENT, loadChatAppSettings, loadChatSessions, loadChatContacts, ChatSession, createOrGetSession, createGroupSession, pushChatMessage, addChatContact, loadChatMessages, getLastVisibleSessionMessage, getChatMessagePreview, resolveChatCharacterAvatar } from "@/lib/chat-storage";
import { loadCharacters } from "@/lib/character-storage";
import { Character } from "@/lib/character-types";
import { loadUserIdentities, resolveUserIdentity, USER_IDENTITIES_UPDATED_EVENT } from "@/lib/settings-storage";
import { evaluateSessionVisibility, getActiveUserObserver, resolveSessionOwnership } from "@/lib/data-access";
import { extractRawUserId, makeUserEntityId } from "@/lib/entity-id";
import type { UserIdentity } from "@/components/settings/user-identity";
import { PENDING_REPLY_PREFIX } from "@/lib/friend-request-engine";
import { clearRequestsForCharacter, dispatchFriendRequestUpdated } from "@/lib/friend-request-storage";
import { UserProfilePanel } from "./user-profile-panel";
import { PageShell } from "@/components/ui/page-shell";
import { GroupCreateModal } from "./group-create-modal";
import { Toggle } from "@/components/ui/form";
import { formatChatUiTime } from "@/lib/chat-time";
import { getChatOfflineTurnPreview, getLastChatOfflineTurn } from "@/lib/chat-offline-storage";
import {
    dismissMergeSignatures,
    findPromptableDuplicateSessionGroups,
    mergeDuplicateSessionGroup,
    type DuplicateSessionGroup,
} from "@/lib/chat-session-merge";
import { kvSet } from "@/lib/kv-db";
import { ChatFallbackAvatar } from "./chat-fallback-avatar";
import {
    ACTIVE_USER_UPDATED_EVENT,
    CHAT_SCOPE_UPDATED_EVENT,
    characterMatchesChatScope,
    getActiveChatActor,
    groupMatchesChatScope,
    loadChatScope,
    resolveChatScopeUserIdentity,
    sessionMatchesChatScope,
    type ChatScopeState,
} from "@/lib/chat-scope-storage";
import { addChatAltAccountFriend, findChatAltAccount } from "@/lib/chat-alt-account-storage";
import {
    getMascotLastPreview,
    getMascotChatSnapshot,
    hydrateMascotChat,
    subscribeMascotChat,
} from "@/lib/mascot-chat-store";
import {
    getAllGenerationSnapshots,
    subscribeAllGenerations,
    type ChatSessionGenerationSnapshot,
} from "@/lib/chat-generation-manager";
import {
    DEFAULT_MASCOT_AVATAR,
    getMascotSettingsSnapshot,
    resolveMascotImageRef,
    subscribeMascotSettings,
    updateMascotSettings,
} from "@/lib/mascot-settings";

function parseTime(value?: string | null): number {
    if (!value) return 0;
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? 0 : time;
}

/** 取两个时间里更晚的那个（空值视为最早） */
function pickLaterTime(a?: string | null, b?: string | null): string {
    if (!a) return b || "";
    if (!b) return a;
    return parseTime(a) >= parseTime(b) ? a : b;
}

/**
 * 会话在列表里是否有内容：线上可见消息、线下模式记录都算。
 * 只在线下聊过的会话（或线上记录被清空的会话）不该从列表里消失。
 */
function hasSessionListContent(sessionId: string): boolean {
    return Boolean(getLastVisibleSessionMessage(sessionId)) || Boolean(getLastChatOfflineTurn(sessionId));
}

/** 列表排序用的活跃时间：线上最后一条与线下最后一条里更晚的那个 */
function getSessionListTime(session: ChatSession): string {
    const onlineTime = getLastVisibleSessionMessage(session.id)?.createdAt;
    const offlineTime = getLastChatOfflineTurn(session.id)?.createdAt;
    return pickLaterTime(onlineTime, offlineTime) || session.updatedAt;
}

/** Fallback: find last non-empty, non-system message preview when session preview is empty */
function getLastNonEmptyPreview(sessionId: string): string {
    try {
        const lastVisible = getLastVisibleSessionMessage(sessionId);
        if (lastVisible) {
            const preview = getChatMessagePreview(lastVisible) || lastVisible.content;
            if (preview.trim()) return preview;
        }
        const offlinePreview = getChatOfflineTurnPreview(getLastChatOfflineTurn(sessionId));
        if (offlinePreview.trim()) return offlinePreview;
    } catch { /* ignore */ }
    return "暂无消息...";
}

type ChatMessageListProps = {
    defaultAppearance?: boolean;
    inspection?: {sessionIds:readonly string[];characterId:string;sameWorldCharacterIds:readonly string[]};
    onCloseApp: () => void;
    activeSession: ChatSession | null;
    onSelectSession: (session: ChatSession | null) => void;
    onSelectMascot: () => void;
};

export function ChatMessageList({ defaultAppearance = false, inspection, onCloseApp, activeSession, onSelectSession, onSelectMascot }: ChatMessageListProps) {
    const inspectionSessionIds = inspection ? new Set(inspection.sessionIds) : null;
    const inspectionWorldIds = new Set(inspection?.sameWorldCharacterIds ?? []);
    const [sessions, setSessions] = useState<ChatSession[]>([]);
    const [chatAppSettingsRev, setChatAppSettingsRev] = useState(0);
    useEffect(() => {
        const onSettings = () => setChatAppSettingsRev(v => v + 1);
        window.addEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, onSettings);
        return () => window.removeEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, onSettings);
    }, []);
    const isIMessage = React.useMemo(
        () => !defaultAppearance && loadChatAppSettings().globalChatUiStyle === "imessage",
        [defaultAppearance, chatAppSettingsRev]
    );
    const [listFilter, setListFilter] = useState("");
    const [listTab, setListTab] = useState<"all" | "private" | "group">("all");
    const [showPlusMenu, setShowPlusMenu] = useState(false);
    const [showFilterMenu, setShowFilterMenu] = useState(false);
    const plusMenuRef = React.useRef<HTMLSpanElement>(null);
    useEffect(() => {
        if (!showPlusMenu && !showFilterMenu) return;
        const handler = (e: PointerEvent) => {
            if (plusMenuRef.current && !plusMenuRef.current.contains(e.target as Node)) {
                setShowPlusMenu(false);
                setShowFilterMenu(false);
            }
        };
        document.addEventListener("pointerdown", handler);
        return () => document.removeEventListener("pointerdown", handler);
    }, [showPlusMenu, showFilterMenu]);
    const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState("");
    const [searchResult, setSearchResult] = useState<Character | null | undefined>(undefined);
    // undefined: not searched yet, null: searched and not found, Character: found

    const [isSendingRequest, setIsSendingRequest] = useState(false);
    const [greetingText, setGreetingText] = useState("");

    const [showUserProfile, setShowUserProfile] = useState(false);
    const [showContactPicker, setShowContactPicker] = useState(false);
    const [showGroupCreate, setShowGroupCreate] = useState(false);
    // 重复会话合并弹窗：进列表时检测一次，用户按组勾选
    const [mergePrompt, setMergePrompt] = useState<DuplicateSessionGroup[] | null>(null);
    const [mergeSelected, setMergeSelected] = useState<Set<string>>(new Set());
    const [identity, setIdentity] = useState<UserIdentity | null>(null);
    const [chatScope, setChatScope] = useState<ChatScopeState>(() => loadChatScope());
    const mascotSettings = useSyncExternalStore(subscribeMascotSettings, getMascotSettingsSnapshot, getMascotSettingsSnapshot);
    const mascotChat = useSyncExternalStore(subscribeMascotChat, getMascotChatSnapshot, getMascotChatSnapshot);
    // 聊天室覆盖在列表上方时，暂停订阅全局后台生成快照，避免后台任何会话起止都在不可见底层触发全量列表重绘；
    // 返回列表页（activeSession === null）时立即恢复实时订阅并读取最新快照。
    const isCoveredByRoom = Boolean(activeSession);
    const emptyGenerationSnapshotsRef = React.useRef<ReadonlyMap<string, ChatSessionGenerationSnapshot>>(new Map());
    const subscribeGenerationsWhenVisible = React.useCallback(
        (listener: () => void) => (isCoveredByRoom ? () => {} : subscribeAllGenerations(listener)),
        [isCoveredByRoom],
    );
    const getSnapshotsWhenVisible = React.useCallback(
        () => (isCoveredByRoom ? emptyGenerationSnapshotsRef.current : getAllGenerationSnapshots()),
        [isCoveredByRoom],
    );
    const generationSnapshots = useSyncExternalStore(
        subscribeGenerationsWhenVisible,
        getSnapshotsWhenVisible,
        getSnapshotsWhenVisible,
    );
    const [mascotAvatarUrl, setMascotAvatarUrl] = useState(mascotSettings.avatarImage || DEFAULT_MASCOT_AVATAR);

    useEffect(() => {
        setIdentity(resolveChatScopeUserIdentity());
        const syncIdentity = () => {
            setChatScope(loadChatScope());
            setIdentity(resolveChatScopeUserIdentity());
        };
        window.addEventListener(USER_IDENTITIES_UPDATED_EVENT, syncIdentity);
        window.addEventListener(CHAT_SCOPE_UPDATED_EVENT, syncIdentity);
        window.addEventListener(ACTIVE_USER_UPDATED_EVENT, syncIdentity);
        window.addEventListener("settings-bindings-updated", syncIdentity);
        window.addEventListener("character-worlds-updated", syncIdentity);
        return () => {
            window.removeEventListener(USER_IDENTITIES_UPDATED_EVENT, syncIdentity);
            window.removeEventListener(CHAT_SCOPE_UPDATED_EVENT, syncIdentity);
            window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, syncIdentity);
            window.removeEventListener("settings-bindings-updated", syncIdentity);
            window.removeEventListener("character-worlds-updated", syncIdentity);
        };
    }, []);

    useEffect(() => {
        void hydrateMascotChat();
    }, []);

    useEffect(() => {
        let cancelled = false;
        resolveMascotImageRef(mascotSettings.avatarImage).then((url) => {
            if (!cancelled) setMascotAvatarUrl(url);
        });
        return () => { cancelled = true; };
    }, [mascotSettings.avatarImage]);

    // 聊天室覆盖在列表上方时（activeSession !== null），列表处于不可见底层，
    // 收到消息推送事件不再同步 setSessions 触发全量过滤排序重绘；仅记脏标记，回到列表时一次刷新。
    const activeSessionIdRef = React.useRef<string | null>(activeSession?.id ?? null);
    activeSessionIdRef.current = activeSession?.id ?? null;

    useEffect(() => {
        if (!activeSession) {
            setSessions([...loadChatSessions()]);
        }
    }, [activeSession]);

    useEffect(() => {
        const refreshSessions = () => {
            if (activeSessionIdRef.current) return;
            setSessions([...loadChatSessions()]);
        };
        window.addEventListener("weixin-messages-updated", refreshSessions);
        window.addEventListener("chat-messages-updated", refreshSessions);
        window.addEventListener(CHAT_MESSAGE_PUSHED_EVENT, refreshSessions);
        window.addEventListener("characters-updated", refreshSessions);
        return () => {
            window.removeEventListener("weixin-messages-updated", refreshSessions);
            window.removeEventListener("chat-messages-updated", refreshSessions);
            window.removeEventListener(CHAT_MESSAGE_PUSHED_EVENT, refreshSessions);
            window.removeEventListener("characters-updated", refreshSessions);
        };
    }, []);

    // 进列表时检测重复会话（同一角色的单聊 / 同一批成员的群聊），默认全选
    useEffect(() => {
        if (inspection) { setMergePrompt(null); return; }
        const groups = findPromptableDuplicateSessionGroups();
        if (groups.length === 0) return;
        setMergePrompt(groups);
        setMergeSelected(new Set(groups.map(g => g.signature)));
    }, [Boolean(inspection)]);

    const handleMergeConfirm = () => {
        if (!mergePrompt) return;
        for (const group of mergePrompt) {
            if (mergeSelected.has(group.signature)) mergeDuplicateSessionGroup(group);
        }
        // 没勾的按签名记账：这批会话不再提醒，新出现的重复照常提示
        dismissMergeSignatures(mergePrompt.filter(g => !mergeSelected.has(g.signature)).map(g => g.signature));
        setMergePrompt(null);
        setSessions(loadChatSessions());
    };

    const handleMergeDismiss = () => {
        if (!mergePrompt) return;
        dismissMergeSignatures(mergePrompt.map(g => g.signature));
        setMergePrompt(null);
    };

    return (
        <div className={`relative flex-1 h-full ${isIMessage ? "imessage-list-page" : ""}`}>
            <PageShell
                leftAction={
                    isIMessage ? (
                        <button className="page-back-btn shrink-0" type="button" onClick={onCloseApp} aria-label="返回">
                            <ChevronLeft size={24} strokeWidth={1.5} />
                        </button>
                    ) : (
                        <div className="flex items-center min-w-max">
                            <button className="page-back-btn shrink-0 mr-2" type="button" onClick={onCloseApp} aria-label="返回">
                                <ChevronLeft size={24} strokeWidth={1.5} />
                            </button>
                            <div className="flex items-center gap-[10px]">
                                <div className="w-[36px] h-[36px] rounded-full overflow-hidden bg-[var(--c-input)] flex items-center justify-center shrink-0">
                                    {identity?.avatarUrl ? (
                                        <img src={identity.avatarUrl} alt="Avatar" className="w-full h-full object-cover" />
                                    ) : (
                                        <ChatFallbackAvatar />
                                    )}
                                </div>
                                <div className="flex flex-col whitespace-nowrap">
                                    <span className="ts-16 font-bold text-[var(--c-text-title)] leading-tight">{identity?.name || "用户"}</span>
                                    <div className="flex items-center gap-1 mt-1">
                                        <span className="w-[8px] h-[8px] rounded-full bg-[#2dd36f]"></span>
                                        <span className="ts-10 text-[var(--c-icon)] font-medium">在线</span>
                                    </div>
                                </div>
                            </div>
                        </div>
                    )
                }
                rightAction={
                    isIMessage ? (
                        <span className="imessage-list-actions relative" ref={plusMenuRef}>
                            <button
                                onClick={() => { setShowPlusMenu(!showPlusMenu); setShowFilterMenu(false); }}
                                className="imessage-list-action"
                                aria-label="新建" aria-expanded={showPlusMenu}
                                type="button"
                            >
                                <ComposeIcon />
                            </button>
                            <button
                                className="imessage-list-action"
                                type="button"
                                aria-label="过滤"
                                aria-expanded={showFilterMenu}
                                data-filter-active={listTab !== "all" || undefined}
                                onClick={() => { setShowFilterMenu(!showFilterMenu); setShowPlusMenu(false); }}
                            >
                                <svg width="26" height="26" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M6 10.5a.5.5 0 0 1 .5-.5h3a.5.5 0 0 1 0 1h-3a.5.5 0 0 1-.5-.5m-2-3a.5.5 0 0 1 .5-.5h7a.5.5 0 0 1 0 1h-7a.5.5 0 0 1-.5-.5m-2-3a.5.5 0 0 1 .5-.5h11a.5.5 0 0 1 0 1h-11a.5.5 0 0 1-.5-.5" /></svg>
                            </button>
                            {showFilterMenu && (
                                <div className="g-dropdown imessage-list-popover" aria-label="过滤会话">
                                    {(["all", "private", "group"] as const).map(tab => (
                                        <button
                                            type="button"
                                            key={tab}
                                            className="imessage-filter-option"
                                            aria-pressed={listTab === tab}
                                            onClick={() => { setListTab(tab); setShowFilterMenu(false); }}
                                        >
                                            <span>{{ all: "全部消息", private: "私聊", group: "群聊" }[tab]}</span>
                                            <Check size={18} style={{ visibility: listTab === tab ? "visible" : "hidden" }} />
                                        </button>
                                    ))}
                                </div>
                            )}
                            {showPlusMenu && (
                                <div className="g-dropdown imessage-list-popover">
                                    <MenuOption icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>} label="发起聊天" onClick={() => { setShowPlusMenu(false); setShowContactPicker(true); }} />
                                    <MenuOption icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>} label="创建群聊" onClick={() => { setShowPlusMenu(false); setShowGroupCreate(true); }} />
                                    <MenuOption icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="8.5" cy="7" r="4"></circle><line x1="20" y1="8" x2="20" y2="14"></line><line x1="23" y1="11" x2="17" y2="11"></line></svg>} label="添加好友" onClick={() => { setShowPlusMenu(false); setIsSearchModalOpen(true); setSearchQuery(""); setSearchResult(undefined); setIsSendingRequest(false); setGreetingText(identity?.name ? `我是${identity.name}` : "你好"); }} />
                                </div>
                            )}
                        </span>
                    ) : (
                        <span className="relative flex items-center gap-1" ref={plusMenuRef}>
                            <button onClick={() => setShowPlusMenu(!showPlusMenu)} className="page-back-btn" type="button">
                                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M12 8v8M8 12h8" /></svg>
                            </button>
                            {showPlusMenu && (
                                <div className="g-dropdown absolute top-[40px] right-0 py-2 px-0 w-[140px] z-[100]">
                                    <MenuOption icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>} label="发起聊天" onClick={() => { setShowPlusMenu(false); setShowContactPicker(true); }} />
                                    <MenuOption icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>} label="创建群聊" onClick={() => { setShowPlusMenu(false); setShowGroupCreate(true); }} />
                                    <MenuOption icon={<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="8.5" cy="7" r="4"></circle><line x1="20" y1="8" x2="20" y2="14"></line><line x1="23" y1="11" x2="17" y2="11"></line></svg>} label="添加好友" onClick={() => { setShowPlusMenu(false); setIsSearchModalOpen(true); setSearchQuery(""); setSearchResult(undefined); setIsSendingRequest(false); setGreetingText(identity?.name ? `我是${identity.name}` : "你好"); }} />
                                </div>
                            )}
                        </span>
                    )
                }
            >
                <div className={isIMessage ? "px-5 pt-1 pb-3" : "px-5 pt-5 pb-3"}>
                    <div className="flex items-center justify-between mb-4 mt-2">
                        <span className="ts-28 font-bold text-[var(--c-text-title)]">{isIMessage ? ({ all: "信息", private: "私聊", group: "群聊" }[listTab] || "信息") : "Chats"}</span>
                    </div>
                    <div className="chat-search-bar">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="var(--c-icon)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
                        <input
                            className="chat-search-input ts-15 w-full bg-transparent outline-none text-[var(--c-text-title)] placeholder:text-[var(--c-icon)]"
                            placeholder={isIMessage ? "搜索" : "Search chats..."}
                            value={listFilter}
                            onChange={(e) => setListFilter(e.target.value)}
                        />
                    </div>
                </div>
                {!isIMessage && !inspection && (
                    <div className="chat-list-tabs" style={{ paddingLeft: 20, paddingRight: 20 }}>
                        {(["all", "private", "group"] as const).map(tab => (
                            <button
                                key={tab}
                                type="button"
                                className={`chat-list-tab${listTab === tab ? " active" : ""}`}
                                onClick={() => setListTab(tab)}
                            >
                                {{ all: "All", private: "Private", group: "Groups" }[tab]}
                            </button>
                        ))}
                    </div>
                )}
                <div className={isIMessage ? "imessage-session-list pt-2 flex flex-col" : "px-5 pt-2 flex flex-col"}>
                    {(() => {
                            const altAccount = findChatAltAccount(chatScope.chatAccountId);
                            const contactIds = new Set(altAccount ? altAccount.friendCharacterIds : loadChatContacts().map(c => c.characterId));
                            const allChars = loadCharacters();
                            const allIdentities = loadUserIdentities();
                            const activeObserver = !inspection ? getActiveUserObserver({ strictAltMatch: true }) : null;
                            const keyword = listFilter.trim().toLowerCase();
                            const showMascot = !inspection && mascotSettings.chatEnabled
                                && listTab !== "group"
                                && (!keyword || (mascotSettings.nickname || "AI助手").toLowerCase().includes(keyword));
                            const regularItems = [...sessions]
                            .filter(s => {
                                // Render the same allow-list the inspection engine reads, before applying ordinary list filters
                                // (and independent of the foreground active user's chatScope for background stealth inspection).
                                if (inspectionSessionIds) return !s.isGroup && inspectionSessionIds.has(s.id);
                                if (!sessionMatchesChatScope(s, chatScope)) return false;
                                const isUserPeer = s.peerKind === "user" || s.contactId.startsWith("user:");
                                if (!(s.isGroup || isUserPeer || contactIds.has(s.contactId))) return false;
                                // 阶段 B2 多用户隔离：当前操作用户只看到自己是参与方的单聊和群聊（旧会话按默认绑定用户兜底）
                                if (activeObserver && !evaluateSessionVisibility(s, activeObserver).visible) {
                                    return false;
                                }
                                if (chatScope.worldId) {
                                    if (s.isGroup) {
                                        if (!groupMatchesChatScope(s.participantIds, { ...chatScope, userIdentityId: null })) return false;
                                    } else if (!isUserPeer && !characterMatchesChatScope(s.contactId, { ...chatScope, userIdentityId: null })) {
                                        return false;
                                    }
                                }
                                if (!hasSessionListContent(s.id)) return false;
                                if (listTab === "private" && s.isGroup) return false;
                                if (listTab === "group" && !s.isGroup) return false;
                                if (!keyword) return true;
                                if (s.isGroup) return (s.groupName || "群聊").toLowerCase().includes(keyword);
                                if (isUserPeer) {
                                    const rawPeerUid = extractRawUserId(s.contactId);
                                    const peerUserName = s.alias || allIdentities.find(u => u.id === rawPeerUid)?.name || "用户";
                                    return peerUserName.toLowerCase().includes(keyword);
                                }
                                const name = s.alias || allChars.find(c => c.id === s.contactId)?.name || "";
                                return name.toLowerCase().includes(keyword);
                            })
                            .sort((a, b) => {
                                if (inspection) {
                                    const rank = (item:ChatSession) => item.contactId === inspection.characterId ? 0 : inspectionWorldIds.has(item.contactId) ? 1 : 2;
                                    const difference = rank(a) - rank(b);
                                    if (difference) return difference;
                                }
                                if (a.isPinned && !b.isPinned) return -1;
                                if (!a.isPinned && b.isPinned) return 1;
                                const aTime = getSessionListTime(a);
                                const bTime = getSessionListTime(b);
                                return parseTime(bTime) - parseTime(aTime);
                            })
                            .map(s => (
                                <div key={s.id}>
                                    <SessionItem
                                        session={s}
                                        onSelect={() => onSelectSession(s)}
                                        isPinned={!!s.isPinned}
                                        isIMessage={isIMessage}
                                        generationSnapshot={inspection ? undefined : generationSnapshots.get(s.id)}
                                    />
                                </div>
                            ));
                            if (!showMascot && regularItems.length === 0) {
                                return (
                                    <div className="px-5 py-10 text-center text-[var(--c-icon)] ts-14">
                                        {inspection ? "当前没有获准查看的聊天会话" : "暂无聊天记录，点击右上角「+」发起聊天"}
                                    </div>
                                );
                            }
                            return (
                                <>
                                    {showMascot && (
                                        <MascotSessionItem
                                            name={mascotSettings.nickname || "AI助手"}
                                            avatarUrl={mascotAvatarUrl}
                                            preview={getMascotLastPreview()}
                                            isThinking={mascotChat.isThinking}
                                            onSelect={onSelectMascot}
                                        />
                                    )}
                                    {regularItems}
                                </>
                            );
                        })()}
                </div>
            </PageShell>

            {/* Add Friend Search Modal */}
            {isSearchModalOpen && (
                <div style={{ position: 'absolute', inset: 0, zIndex: 9999, background: '#ffffff' }}>
                <div style={{ position: 'absolute', inset: 0, background: 'var(--c-page-body-bg)' }}>
                <PageShell title="添加朋友" onBack={() => setIsSearchModalOpen(false)}>

                    {!searchResult && searchResult !== null && (
                        <div className="page-menu">
                            <div className="menu-group">
                                <div className="menu-item">
                                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--c-icon)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="shrink-0"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                                    <input
                                        autoFocus
                                        placeholder="微信号/手机号"
                                        value={searchQuery}
                                        onChange={(e) => {
                                            setSearchQuery(e.target.value);
                                            setSearchResult(undefined);
                                        }}
                                        className="ui-input ui-input-inline"
                                    />
                                    {searchQuery && (
                                        <button onClick={() => setSearchQuery("")} className="ui-bare-btn text-[var(--c-icon)]">
                                            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.47 2 2 6.47 2 12s4.47 10 10 10 10-4.47 10-10S17.53 2 12 2zm5 13.59L15.59 17 12 13.41 8.41 17 7 15.59 10.59 12 7 8.41 8.41 7 12 10.59 15.59 7 17 8.41 13.41 12 17 15.59z" /></svg>
                                        </button>
                                    )}
                                </div>

                                {searchQuery.trim().length > 0 && (
                                    <button
                                        className="menu-item"
                                        onClick={() => {
                                            const chars = loadCharacters();
                                            const found = chars.find(c => (c.wechatID === searchQuery.trim() || c.id === searchQuery.trim()) && characterMatchesChatScope(c.id, chatScope));
                                            setSearchResult(found || null);
                                        }}
                                    >
                                        <div className="menu-icon">
                                            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--c-success)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
                                        </div>
                                        <div className="menu-label-group">
                                            <span className="menu-label">搜索：<span className="text-[var(--c-success)]">{searchQuery}</span></span>
                                        </div>
                                    </button>
                                )}
                            </div>

                            {/* 备选：已有角色卡但还不在联系人里，点击直接填入号码 */}
                            {(() => {
                                const altAccount = findChatAltAccount(chatScope.chatAccountId);
                                const contactIds = new Set(altAccount ? altAccount.friendCharacterIds : loadChatContacts().map(c => c.characterId));
                                const candidates = loadCharacters().filter(c => !contactIds.has(c.id) && characterMatchesChatScope(c.id, chatScope));
                                if (candidates.length === 0 && mascotSettings.chatEnabled) return null;
                                return (
                                    <div className="menu-group" style={{ marginTop: 12 }}>
                                        <div className="menu-item" style={{ pointerEvents: "none" }}>
                                            <span className="menu-desc">还不是好友的角色（点击填入号码）</span>
                                        </div>
                                        {!mascotSettings.chatEnabled && (
                                            <button
                                                className="menu-item"
                                                onClick={() => {
                                                    updateMascotSettings({ chatEnabled: true });
                                                    setIsSearchModalOpen(false);
                                                    setSearchQuery("");
                                                    setSearchResult(undefined);
                                                    onSelectMascot();
                                                }}
                                            >
                                                <div className="add-friend-avatar" style={{ width: 36, height: 36, borderRadius: 8, overflow: "hidden", flexShrink: 0, background: "#fff" }}>
                                                    <img src={mascotAvatarUrl} className="w-full h-full object-contain p-[2px]" alt="" />
                                                </div>
                                                <div className="menu-label-group" style={{ minWidth: 0 }}>
                                                    <span className="menu-label">AI助手</span>
                                                    <span className="menu-desc">内置创作助手</span>
                                                </div>
                                            </button>
                                        )}
                                        {candidates.map(c => (
                                            <button
                                                key={c.id}
                                                className="menu-item"
                                                onClick={() => {
                                                    setSearchQuery(c.wechatID?.trim() || c.id);
                                                    setSearchResult(undefined);
                                                }}
                                            >
                                                <div className="add-friend-avatar" style={{ width: 36, height: 36, borderRadius: 8, overflow: "hidden", flexShrink: 0 }}>
                                                    {resolveChatCharacterAvatar(c) ? (
                                                        <img src={resolveChatCharacterAvatar(c)} className="w-full h-full object-cover" alt="" />
                                                    ) : (
                                                        <div className="w-full h-full flex items-center justify-center bg-[var(--c-page-body-bg)] text-[var(--c-icon)]" style={{ fontSize: 14 }}>
                                                            {c.name.slice(0, 1)}
                                                        </div>
                                                    )}
                                                </div>
                                                <div className="menu-label-group" style={{ minWidth: 0 }}>
                                                    <span className="menu-label" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
                                                    <span className="menu-desc" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.wechatID?.trim() || c.id}</span>
                                                </div>
                                            </button>
                                        ))}
                                    </div>
                                );
                            })()}
                        </div>
                    )}

                    {searchResult === null && (
                        <div className="ui-empty">
                            <span className="menu-desc">该用户不存在</span>
                        </div>
                    )}

                    {searchResult && !isSendingRequest && (
                        <div className="page-menu">
                            <div className="menu-group">
                                <div className="menu-item !items-start">
                                    <div className="add-friend-avatar">
                                        {resolveChatCharacterAvatar(searchResult) ? (
                                            <img src={resolveChatCharacterAvatar(searchResult)} className="w-full h-full object-cover" alt="" />
                                        ) : (
                                            <ChatFallbackAvatar />
                                        )}
                                    </div>
                                    <div className="menu-label-group">
                                        <div className="ts-18 font-bold text-[var(--c-text-title)] mb-1">{searchResult.name || "UNNAMED"}</div>
                                        <div className="menu-desc">微信号: {searchResult.wechatID || "N/A"}</div>
                                        <div className="menu-desc">个性签名: {searchResult.persona ? searchResult.persona.slice(0, 30) + (searchResult.persona.length > 30 ? "..." : "") : "暂无"}</div>
                                    </div>
                                </div>
                            </div>
                            <button
                                onClick={() => setIsSendingRequest(true)}
                                className="ui-btn ui-btn-success w-full"
                            >
                                添加到通讯录
                            </button>
                        </div>
                    )}

                    {isSendingRequest && searchResult && (
                        <div className="page-menu">
                            <p className="menu-group-desc mx-0">发送添加朋友申请</p>
                            <div className="menu-group">
                                <div className="menu-item !items-start">
                                    <textarea
                                        autoFocus
                                        value={greetingText}
                                        onChange={e => setGreetingText(e.target.value)}
                                        placeholder="输入打招呼信息..."
                                        className="ui-textarea ui-input-inline min-h-[60px]"
                                    />
                                    <button onClick={() => setGreetingText("")} className="ui-bare-btn text-[var(--c-icon)]">
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" /></svg>
                                    </button>
                                </div>
                            </div>
                            <div className="flex flex-col gap-3">
                                <button
                                    onClick={() => {
                                        // 1. Add to contacts
                                        if (chatScope.chatAccountId) addChatAltAccountFriend(chatScope.chatAccountId, searchResult.id);
                                        else addChatContact(searchResult.id);
                                        clearRequestsForCharacter(searchResult.id);
                                        dispatchFriendRequestUpdated();
                                        // 2. Create or get session
                                        const newSession = createOrGetSession(searchResult.id);

                                        // Check if re-adding (session already has messages)
                                        const isReAdd = loadChatMessages(newSession.id).length > 0;

                                        // Resolve character-bound user identity
                                        const charIdentity = resolveChatScopeUserIdentity(searchResult.id, "chat");
                                        const userName = charIdentity?.name || identity?.name || "你";

                                        // 3. Insert system message(s)
                                        if (isReAdd) {
                                            // Re-add: single message with both lines for memory
                                            const charName = searchResult.name || "用户";
                                            pushChatMessage({
                                                sessionId: newSession.id,
                                                role: "system",
                                                content: `${userName}向${charName}发起了好友申请\n${charName}通过了好友申请`,
                                                status: "sent"
                                            });
                                            // Set flag to trigger AI reply on chat room mount
                                            kvSet(PENDING_REPLY_PREFIX + newSession.id, "1");
                                        } else {
                                            pushChatMessage({
                                                sessionId: newSession.id,
                                                role: "system",
                                                content: `${userName}已添加了${searchResult.name || "用户"}，现在可以开始聊天了。`,
                                                status: "sent"
                                            });
                                        }

                                        // 4. Insert user greeting message if any
                                        if (greetingText.trim()) {
                                            pushChatMessage({
                                                sessionId: newSession.id,
                                                role: "user",
                                                content: greetingText.trim(),
                                                status: "sent"
                                            });
                                        }

                                        // 6. Open Chat
                                        setSessions(loadChatSessions());
                                        onSelectSession(newSession);
                                        setIsSearchModalOpen(false);
                                        setSearchQuery("");
                                        setSearchResult(undefined);
                                        setIsSendingRequest(false);
                                    }}
                                    className="ui-btn ui-btn-success w-full"
                                >
                                    发送
                                </button>
                                <button
                                    onClick={() => setIsSendingRequest(false)}
                                    className="ui-btn ui-btn-ghost w-full"
                                >
                                    取消
                                </button>
                            </div>
                        </div>
                    )}
                </PageShell>
                </div>
                </div>
            )}

            {/* Contact Picker */}
            {showContactPicker && (
                <ContactPicker
                    onClose={() => setShowContactPicker(false)}
                    onSelect={(charId) => {
                        const session = createOrGetSession(charId);
                        setSessions(loadChatSessions());
                        onSelectSession(session);
                        setShowContactPicker(false);
                    }}
                />
            )}

            {/* Merge Duplicate Sessions Modal */}
            {mergePrompt && (
                <div className="modal-overlay" onClick={() => setMergePrompt(null)}>
                    <div className="modal-dialog" onClick={e => e.stopPropagation()}>
                        <span className="modal-header-title">检测到相同角色的重复会话</span>
                        <p className="ts-13 text-[var(--c-text)] opacity-80 mb-3">
                            勾选要合并的组：聊天记录（含线下）将并入最近活跃的会话，其余重复会话被删除；不勾选的组之后不再提醒。
                        </p>
                        <div className="flex flex-col gap-2 w-full max-h-[40vh] overflow-y-auto mb-3">
                            {mergePrompt.map(group => (
                                <div key={group.signature} className="flex items-center gap-3 p-2 rounded-lg bg-[var(--c-input)]">
                                    <div className="flex-1 overflow-hidden">
                                        <div className="ts-14 font-medium text-[var(--c-text-title)] truncate">
                                            {group.isGroup ? "群聊 " : "单聊 "}{group.label}
                                        </div>
                                        <div className="ts-12 text-[var(--c-icon)] truncate">
                                            {group.sessions.length} 个会话
                                            {group.isGroup ? ` · 成员：${group.memberNames.join("、")}` : ""}
                                        </div>
                                    </div>
                                    <Toggle
                                        checked={mergeSelected.has(group.signature)}
                                        onChange={(next) => {
                                            setMergeSelected(prev => {
                                                const nextSet = new Set(prev);
                                                if (next) nextSet.add(group.signature);
                                                else nextSet.delete(group.signature);
                                                return nextSet;
                                            });
                                        }}
                                    />
                                </div>
                            ))}
                        </div>
                        <div className="flex gap-2 w-full">
                            <button className="ui-btn ui-btn-ghost flex-1" onClick={handleMergeDismiss}>
                                暂不合并
                            </button>
                            <button
                                className="ui-btn ui-btn-primary flex-1"
                                disabled={mergeSelected.size === 0}
                                onClick={handleMergeConfirm}
                            >
                                合并所选
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Group Create Modal */}
            {showGroupCreate && (
                <GroupCreateModal
                    onClose={() => setShowGroupCreate(false)}
                    onCreate={(groupName, participantIds, isSpectator, userParticipantIds) => {
                        const newSession = createGroupSession(groupName, participantIds, {
                            isSpectator,
                            userParticipantIds,
                        });
                        const activeActor = getActiveChatActor();
                        const allIdentities = loadUserIdentities();
                        const userName = activeActor.identity?.name || resolveChatScopeUserIdentity(undefined, "group_chat")?.name || "用户";
                        const allChars = loadCharacters();
                        const extraUserNames = (userParticipantIds || [])
                            .map(uid => {
                                const raw = extractRawUserId(uid);
                                return raw ? allIdentities.find(u => u.id === raw)?.name : null;
                            })
                            .filter((name): name is string => Boolean(name && name !== userName));
                        const memberNames = [
                            ...extraUserNames,
                            ...participantIds.map(id => allChars.find(c => c.id === id)?.name ?? "未知"),
                        ].join("、");
                        pushChatMessage({
                            sessionId: newSession.id,
                            role: "system",
                            // 围观群：用户不在群里，开群消息不能提到用户
                            content: isSpectator
                                ? `${memberNames}加入了群聊`
                                : `${userName}邀请${memberNames}加入群聊`,
                            status: "sent",
                        });
                        setSessions(loadChatSessions());
                        onSelectSession(newSession);
                        setShowGroupCreate(false);
                    }}
                />
            )}

            {/* User Profile Panel */}
            {showUserProfile && (
                <UserProfilePanel onClose={() => { setShowUserProfile(false); setIdentity(resolveChatScopeUserIdentity()); }} className="absolute inset-0 z-[100]" />
            )}
        </div>
    );
}

function MenuOption({ icon, label, onClick }: { icon: React.ReactNode, label: string, onClick?: () => void }) {
    return (
        <div
            onClick={onClick}
            className="menu-option-border flex items-center gap-3 px-4 py-3 ts-14 text-[var(--c-text)] cursor-pointer"
        >
            <span className="flex items-center text-[var(--c-text)]">{icon}</span>
            <span>{label}</span>
        </div>
    );
}

function MascotSessionItem({
    name,
    avatarUrl,
    preview,
    isThinking,
    onSelect,
}: {
    name: string;
    avatarUrl: string;
    preview: string;
    isThinking: boolean;
    onSelect: () => void;
}) {
    return (
        <div className="minimal-list-item" onClick={onSelect}>
            <div className="minimal-avatar-wrapper bg-white">
                <img src={avatarUrl} className="w-full h-full object-contain pointer-events-none rounded-full p-[2px]" alt="" />
                <span className="minimal-online-dot" />
            </div>
            <div className="flex-1 overflow-hidden h-[48px] flex flex-col justify-center gap-1">
                <div className="flex justify-between items-center">
                    <span className="ts-16 font-medium text-[var(--c-text-title)] truncate">{name}</span>
                    <span className="ts-12 text-[var(--c-icon)] font-medium">AI</span>
                </div>
                <div className="flex justify-between items-center gap-2">
                    <span className="ts-13 text-[var(--c-text)] opacity-80 truncate font-normal">
                        {isThinking ? "正在思考..." : preview}
                    </span>
                </div>
            </div>
        </div>
    );
}

function ContactPicker({ onClose, onSelect }: { onClose: () => void; onSelect: (contactId: string) => void }) {
    const currentScope = loadChatScope();
    const activeActor = getActiveChatActor(currentScope);
    const altAccount = findChatAltAccount(currentScope.chatAccountId);
    const contacts = altAccount
        ? altAccount.friendCharacterIds.map(characterId => ({ id: `alt-contact:${altAccount.id}:${characterId}`, characterId, addedAt: altAccount.createdAt }))
        : loadChatContacts();
    const chars = loadCharacters();
    const otherUsers = !altAccount
        ? loadUserIdentities().filter(u => u.id !== activeActor.ownerUserId)
        : [];

    const enrichedContacts = contacts
        .map(c => ({ ...c, char: chars.find(ch => ch.id === c.characterId) }))
        .filter(c => c.char && (!currentScope.worldId || characterMatchesChatScope(c.characterId, { ...currentScope, userIdentityId: null }))) as (typeof contacts[number] & { char: Character })[];

    return (
        <div className="modal-overlay" onClick={onClose}>
            <div className="modal-dialog" onClick={e => e.stopPropagation()}>
                <span className="modal-header-title">选择联系人</span>
                {enrichedContacts.length === 0 && otherUsers.length === 0 ? (
                    <span className="menu-desc">暂无联系人，请先添加好友</span>
                ) : (
                    <div className="chat-contact-list">
                        {otherUsers.map(u => (
                            <div
                                key={`user:${u.id}`}
                                className="chat-contact-item"
                                onClick={() => onSelect(makeUserEntityId(u.id))}
                            >
                                <div className="chat-contact-avatar">
                                    {u.avatarUrl ? (
                                        <img src={u.avatarUrl} alt="" />
                                    ) : (
                                        <ChatFallbackAvatar />
                                    )}
                                </div>
                                <span className="chat-contact-name">{u.name || "用户"}（用户）</span>
                            </div>
                        ))}
                        {enrichedContacts.map(c => (
                            <div
                                key={c.characterId}
                                className="chat-contact-item"
                                onClick={() => onSelect(c.characterId)}
                            >
                                <div className="chat-contact-avatar">
                                    {resolveChatCharacterAvatar(c.char) ? (
                                        <img src={resolveChatCharacterAvatar(c.char)} alt="" />
                                    ) : (
                                        <ChatFallbackAvatar />
                                    )}
                                </div>
                                <span className="chat-contact-name">{c.char.name}</span>
                            </div>
                        ))}
                    </div>
                )}
            </div>
        </div>
    );
}

function SessionItem({
    session,
    onSelect,
    isPinned,
    isIMessage,
    generationSnapshot,
}: {
    session: ChatSession;
    onSelect: () => void;
    isPinned?: boolean;
    isIMessage?: boolean;
    generationSnapshot?: ChatSessionGenerationSnapshot;
}) {
    const chars = loadCharacters();
    const identities = loadUserIdentities();
    const activeActor = getActiveChatActor();
    const isUserPeer = !session.isGroup && (session.peerKind === "user" || session.contactId.startsWith("user:"));
    const peerUser = isUserPeer ? (() => {
        const own = resolveSessionOwnership(session);
        const otherEntity = own.ownerUserIds.find(uid => uid !== activeActor.ownerUserEntityId) || session.contactId;
        const rawUid = extractRawUserId(otherEntity);
        return rawUid ? identities.find(u => u.id === rawUid) : undefined;
    })() : undefined;
    const character = !isUserPeer ? chars.find(c => c.id === session.contactId) : undefined;
    const lastVisibleMessage = getLastVisibleSessionMessage(session.id);
    const lastOfflineTurn = getLastChatOfflineTurn(session.id);
    // 线下记录比线上消息新时（含只在线下聊过的会话），列表展示线下摘要
    const offlineIsNewer = Boolean(lastOfflineTurn)
        && parseTime(lastOfflineTurn?.createdAt) > parseTime(lastVisibleMessage?.createdAt);
    const onlinePreview = lastVisibleMessage ? (getChatMessagePreview(lastVisibleMessage) || lastVisibleMessage.content) : "";
    const preview = offlineIsNewer ? getChatOfflineTurnPreview(lastOfflineTurn) : onlinePreview;
    const displayTime = pickLaterTime(lastVisibleMessage?.createdAt, lastOfflineTurn?.createdAt) || session.updatedAt;

    // Group chat: build grid of participant avatars (2×2)
    const isGroup = session.isGroup;
    const groupOwnership = isGroup ? resolveSessionOwnership(session) : null;
    const groupUsers = isGroup && !session.isSpectator
        ? (groupOwnership?.ownerUserIds.length
            ? groupOwnership.ownerUserIds
                .map(uid => identities.find(u => u.id === extractRawUserId(uid)))
                .filter((u): u is UserIdentity => Boolean(u))
            : [resolveUserIdentity(undefined, "group_chat")].filter((u): u is UserIdentity => Boolean(u)))
        : [];
    const groupAvatarItems = isGroup
        ? [
            ...groupUsers.map(u => ({ id: `user:${u.id}`, name: u.name || "我", avatar: u.avatarUrl || "" })),
            ...((session.participantIds || [])
                .map(id => chars.find(c => c.id === id))
                .filter(Boolean) as Character[])
                .map(c => ({ id: c.id, name: c.name, avatar: resolveChatCharacterAvatar(c) })),
        ].slice(0, 4)
        : [];

    return (
        <div
            className={`minimal-list-item${isPinned ? ' chat-pinned' : ''}`}
            data-reverse-session={session.id}
            onClick={onSelect}
        >
            {isIMessage && session.unreadCount > 0 && (
                <span className="imessage-unread-dot" aria-hidden="true" />
            )}
            {isGroup ? (
                <div className="minimal-avatar-wrapper grid grid-cols-2 grid-rows-2 gap-[1px] p-[2px] bg-[var(--c-card-border)] rounded-full overflow-hidden">
                    {groupAvatarItems.map((c) => (
                        <div key={c.id} className="overflow-hidden rounded-[3px] bg-[var(--c-page-body-bg)]">
                            {c.avatar ? (
                                <img src={c.avatar} className="w-full h-full object-cover pointer-events-none" alt="" />
                            ) : (
                                <ChatFallbackAvatar className="pointer-events-none" />
                            )}
                        </div>
                    ))}
                    {Array.from({ length: Math.max(0, 4 - groupAvatarItems.length) }).map((_, i) => (
                        <div key={`empty-${i}`} className="overflow-hidden rounded-[3px] bg-[var(--c-page-body-bg)]" />
                    ))}
                </div>
            ) : (
                <div className="minimal-avatar-wrapper">
                    {(isUserPeer ? peerUser?.avatarUrl : resolveChatCharacterAvatar(character)) ? (
                        <img src={isUserPeer ? peerUser?.avatarUrl : resolveChatCharacterAvatar(character)} className="w-full h-full object-cover pointer-events-none rounded-full" alt="" />
                    ) : (
                        <ChatFallbackAvatar className="pointer-events-none rounded-full" />
                    )}
                    {!isIMessage && <span className="minimal-online-dot" />}
                </div>
            )}
            <div className="flex-1 overflow-hidden h-[48px] flex flex-col justify-center gap-1">
                <div className="flex justify-between items-center">
                    <span className={isIMessage ? "imessage-session-name ts-16 font-medium text-[var(--c-text-title)]" : "ts-16 font-medium text-[var(--c-text-title)] truncate"}>
                        <span className="truncate">{isGroup ? (session.groupName || "群聊") : isUserPeer ? (session.alias || `${peerUser?.name || "用户"}（用户）`) : (session.alias || character?.name || `User_${session.contactId.slice(-4)}`)}</span>
                        {isIMessage && !isGroup && <IdentityBadge />}
                    </span>
                    <span className={isIMessage ? "imessage-session-time ts-12 text-[var(--c-icon)] font-medium" : "ts-12 text-[var(--c-icon)] font-medium"}>
                        {formatChatUiTime(displayTime)}{isIMessage && <ChevronRight size={14} />}
                    </span>
                </div>
                <div className="flex justify-between items-center gap-2">
                    {(() => {
                        const isGeneratingNow = Boolean(
                            generationSnapshot?.isGenerating || generationSnapshot?.isOfflineGenerating,
                        );
                        const hasGenError = !isGeneratingNow
                            && generationSnapshot?.status === "error"
                            && Boolean(generationSnapshot.lastError);
                        if (isGeneratingNow) {
                            const statusLabel = generationSnapshot?.isOfflineGenerating
                                ? "正在线下生成..."
                                : (isGroup ? "群成员正在回复..." : "对方正在输入...");
                            return (
                                <span
                                    className="ts-13 truncate font-medium text-[var(--c-accent,#007aff)]"
                                    data-generation-status="generating"
                                >
                                    {statusLabel}
                                </span>
                            );
                        }
                        if (hasGenError) {
                            return (
                                <span
                                    className="ts-13 truncate font-medium text-[#ff3b30]"
                                    data-generation-status="error"
                                >
                                    ⚠️ 回复生成失败
                                </span>
                            );
                        }
                        return (
                            <span className="ts-13 text-[var(--c-text)] opacity-80 truncate font-normal">
                                {preview || getLastNonEmptyPreview(session.id)}
                            </span>
                        );
                    })()}
                    {!isIMessage && session.unreadCount > 0 && (
                        <span
                            className="min-w-[18px] h-[18px] px-1 rounded-full bg-[#ff3b30] text-white text-[10px] leading-[18px] text-center font-semibold shrink-0"
                            aria-label={`${session.unreadCount} 条未读消息`}
                        >
                            {session.unreadCount > 99 ? "99+" : session.unreadCount}
                        </span>
                    )}
                </div>
            </div>
        </div>
    );
}

function IdentityBadge() {
    return <svg className="imessage-identity-badge" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="7" fill="currentColor" /><path d="m4.8 8 2.1 2.1 4.3-4.3" fill="none" stroke="var(--list-badge-ink, white)" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function ComposeIcon() {
    return <svg width="25" height="25" viewBox="1 11 22 22" fill="currentColor" aria-hidden="true"><path d="M19.5854 15.2002L18.4482 14.0547L19.0542 13.457C19.3281 13.1914 19.7349 13.1582 19.9922 13.4155L20.1831 13.6147C20.4653 13.8887 20.4653 14.2871 20.1831 14.5859L19.5854 15.2002ZM9.59961 24.2563C9.44189 24.3228 9.27588 24.1318 9.34229 23.9907L10.0894 22.4302L17.834 14.6855L18.9712 15.8062L11.2183 23.5508L9.59961 24.2563ZM6.57812 29.6353C4.85156 29.6353 3.97168 28.7803 3.97168 27.062V17.4995C3.97168 15.7896 4.85156 14.9263 6.57812 14.9263H15.9829L14.6465 16.2627H6.60303C5.77295 16.2627 5.30811 16.7109 5.30811 17.5742V26.9956C5.30811 27.8589 5.77295 28.2988 6.60303 28.2988H16.3066C16.8877 28.2988 17.3442 27.8589 17.3442 26.9956V19.0269L18.6807 17.6904V27.062C18.6807 28.7803 17.8174 29.6353 16.3232 29.6353H6.57812Z" /></svg>;
}
