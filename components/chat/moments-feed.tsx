"use client";

import { useMascotScene } from "@/components/mascot/use-mascot-scene";
import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import {
    getAllPosts,
    deleteMomentPost,
    getUnreadMomentsNotifications,
    saveMomentsLastSeen,
    addMomentComment,
    resolveMomentRecordOwnerId,
    countUnassignedLegacyMoments,
    migrateMomentsToUserIdentity,
} from "@/lib/moments-storage";
import { getLockedLegacyAccountAliasOwnerId } from "@/lib/account-storage";
import { loadChatContacts, resolveChatCharacterAvatar } from "@/lib/chat-storage";
import { loadCharacters } from "@/lib/character-storage";
import { CHARACTER_MOMENTS_PROFILE_UPDATED, getCharacterMomentPosts, loadCharacterMomentsProfile, saveCharacterMomentsCover, saveCharacterMomentsSignature } from "@/lib/character-moments-profile";
import { USER_IDENTITIES_UPDATED_EVENT, loadUserIdentities } from "@/lib/settings-storage";
import { CharacterMomentsActions } from "./character-moments-actions";
import {
    ACTIVE_USER_UPDATED_EVENT,
    CHAT_SCOPE_UPDATED_EVENT,
    characterMatchesChatScope,
    getActiveChatActor,
    loadChatScope,
    resolveChatScopeUserIdentity,
    resolveChatAccountUserIdentity,
    type ChatScopeState,
} from "@/lib/chat-scope-storage";
import { findChatAltAccount } from "@/lib/chat-alt-account-storage";
import { saveChatImageToIndexedDB, getChatImageFromIndexedDB } from "@/lib/chat-asset-storage";
import type { MomentComment, MomentPost } from "@/lib/moments-types";
import { MomentPostCard } from "./moment-post-card";
import { MomentsCompose } from "./moments-compose";
import { ConfirmDialog } from "@/components/ui/modal";
import { PageShell } from "@/components/ui/page-shell";
import { AlertCircle } from "lucide-react";
import { kvGet, kvSet, kvSetAsync, registerKvMigration } from "@/lib/kv-db";
import { onUserComment, MOMENT_PHOTO_GENERATION_FAILED_EVENT } from "@/lib/moments-engine";
import { GeneratedImageErrorDialog } from "./generated-image-error-dialog";
import {
    CHAT_LIVING_STATE_UPDATED_EVENT,
    getChatLivingRelationState,
    resolveLivingRelationScopeId,
} from "@/lib/chat-living-state";

const COVER_ASSET_KEY = "moments_cover_asset_id";
const IDENTITY_PROFILE_KEY = "moments_identity_profiles_v1";
registerKvMigration(COVER_ASSET_KEY);
registerKvMigration("moments_signature");
registerKvMigration(IDENTITY_PROFILE_KEY);

type MomentsIdentityProfile = { coverAssetId?: string; signature?: string };

function loadIdentityProfiles(): Record<string, MomentsIdentityProfile> {
    try {
        const raw = kvGet(IDENTITY_PROFILE_KEY);
        return raw ? JSON.parse(raw) as Record<string, MomentsIdentityProfile> : {};
    } catch {
        return {};
    }
}

function saveIdentityProfile(identityId: string, patch: MomentsIdentityProfile): void {
    const profiles = loadIdentityProfiles();
    kvSet(IDENTITY_PROFILE_KEY, JSON.stringify({
        ...profiles,
        [identityId]: { ...(profiles[identityId] || {}), ...patch },
    }));
}

const MOMENTS_INITIAL_POST_COUNT = 10;
const MOMENTS_LOAD_MORE_COUNT = 10;

type MomentScrollAnchorSnapshot = {
    postId: string;
    offsetDelta: number;
};

type ActiveMomentComposer = {
    postId: string;
    replyTo?: {
        commentId: string;
        authorId: string;
        authorType: "user" | "character" | "npc";
        name: string;
    };
};

type MomentsFeedProps = {
    onCloseApp: () => void;
    compact?: boolean;
    onUserPublished?: (post: MomentPost) => void;
    profileCharacterId?: string;
    sceneVisible?: boolean;
    profileChatAccountId?: string | null;
    profileUser?: { identityId?: string; chatAccountId?: string | null };
};

export function MomentsFeed({ onCloseApp, compact = false, onUserPublished, profileCharacterId, profileChatAccountId, profileUser, sceneVisible = true }: MomentsFeedProps) {
    const profileCharacter = profileCharacterId ? loadCharacters().find(character => character.id === profileCharacterId) : undefined;
    const [profileRevision, setProfileRevision] = useState(0);
    const [userPage, setUserPage] = useState<MomentsFeedProps["profileUser"] | null>(null);
    const [coverMenuOpen, setCoverMenuOpen] = useState(false);
    const personalMode = Boolean(profileCharacterId || profileUser);
    const [posts, setPosts] = useState<MomentPost[]>([]);
    const [showCompose, setShowCompose] = useState(false);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    // 后台生图失败：弹一次弹窗提示，关掉即消失（同时多条失败只提示第一条）
    const [photoFailureNotice, setPhotoFailureNotice] = useState<string | null>(null);
    const [coverImage, setCoverImage] = useState<{ id: string; url: string } | null>(null);
    const [coverError, setCoverError] = useState("");
    const [uploadingCover, setUploadingCover] = useState(false);
    const savingCoverRef = useRef(false);
    const coverInputRef = useRef<HTMLInputElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const [chatScope, setChatScope] = useState<ChatScopeState>(() => loadChatScope());
    const [actorRevision, setActorRevision] = useState(0);
    const activeActor = useMemo(() => {
        void actorRevision;
        return getActiveChatActor(chatScope);
    }, [chatScope, actorRevision]);
    const userIdentity = activeActor.identity;
    const activeOwnerUserId = activeActor.ownerUserId;
    const [livingRevision, setLivingRevision] = useState(0);
    const ownerIdentity = profileUser
        ? profileUser.chatAccountId
            ? resolveChatAccountUserIdentity(profileUser.chatAccountId)
            : loadUserIdentities().find(identity => identity.id === profileUser.identityId) || userIdentity
        : userIdentity;
    const profileOwnerKey = profileUser
        ? (profileUser.chatAccountId ? `chat-alt-identity:${profileUser.chatAccountId}` : (profileUser.identityId || activeOwnerUserId || undefined))
        : (activeActor.chatAccountId ? `chat-alt-identity:${activeActor.chatAccountId}` : (activeOwnerUserId || ownerIdentity?.id));
    const lockedLegacyOwnerId = useMemo(() => {
        void actorRevision;
        return getLockedLegacyAccountAliasOwnerId();
    }, [actorRevision, profileRevision]);
    // 仅旧默认用户本人（主号视角）才回退读取全局遗留封面/签名键，其他切换后的用户绝不串读默认用户资料
    const canFallbackLegacyMomentsProfile = Boolean(
        !profileCharacterId
        && !(profileUser ? profileUser.chatAccountId : activeActor.chatAccountId)
        && profileOwnerKey
        && lockedLegacyOwnerId
        && profileOwnerKey === lockedLegacyOwnerId,
    );
    const profileName = profileCharacterId ? profileCharacter?.name || "角色" : ownerIdentity?.name || "我";
    const profileAvatar = profileCharacterId ? resolveChatCharacterAvatar(profileCharacter) : ownerIdentity?.avatarUrl;
    const coverIdentity = profileCharacterId
        ? profileChatAccountId === undefined
            ? (activeActor.identity ?? resolveChatScopeUserIdentity(profileCharacterId, "moments"))
            : resolveChatAccountUserIdentity(profileChatAccountId, profileCharacterId, "chat")
        : null;
    const savedProfile = useMemo(() => profileCharacterId
        ? loadCharacterMomentsProfile(profileCharacterId)
        : profileOwnerKey ? loadIdentityProfiles()[profileOwnerKey] : undefined,
    [profileOwnerKey, profileCharacterId, profileRevision]);
    const coverAssetId = profileCharacterId
        ? savedProfile?.coverAssetId
        : (savedProfile?.coverAssetId || (canFallbackLegacyMomentsProfile ? kvGet(COVER_ASSET_KEY) || undefined : undefined));
    const coverUrl = coverAssetId && coverImage?.id === coverAssetId ? coverImage?.url : undefined;
    const [signature, setSignature] = useState(() => {
        if (profileCharacterId) return savedProfile?.signature || "";
        return savedProfile?.signature
            || (canFallbackLegacyMomentsProfile && typeof window !== "undefined" ? kvGet("moments_signature") : "")
            || "make every day count (●ˇ∀ˇ●)";
    });

    useEffect(() => {
        const syncIdentity = () => {
            setChatScope(loadChatScope());
            setActorRevision(v => v + 1);
            setProfileRevision(v => v + 1);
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
    const [editingSignature, setEditingSignature] = useState(false);
    const sigInputRef = useRef<HTMLInputElement>(null);
    const handleSignatureSubmit = (val: string) => {
        const trimmed = val.trim() || (profileCharacterId ? "" : "make every day count (●ˇ∀ˇ●)");
        setSignature(trimmed);
        if (profileCharacterId) saveCharacterMomentsSignature(profileCharacterId, profileName, trimmed);
        else if (profileOwnerKey) {
            saveIdentityProfile(profileOwnerKey, { signature: trimmed });
            setProfileRevision(v => v + 1);
        } else kvSet("moments_signature", trimmed);
        setEditingSignature(false);
    };

    const [unreadNotifs, setUnreadNotifs] = useState<ReturnType<typeof getUnreadMomentsNotifications>>([]);
    const [showNotifModal, setShowNotifModal] = useState(false);
    const [headerScrolled, setHeaderScrolled] = useState(false);
    const [visiblePostCount, setVisiblePostCount] = useState(MOMENTS_INITIAL_POST_COUNT);
    const [activeComposer, setActiveComposer] = useState<ActiveMomentComposer | null>(null);
    const [composerText, setComposerText] = useState("");
    const composerInputRef = useRef<HTMLTextAreaElement>(null);
    const loadMoreRestoreRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
    const loadMoreAnchorRef = useRef<MomentScrollAnchorSnapshot | null>(null);
    const loadMoreResizeObserverRef = useRef<ResizeObserver | null>(null);
    const loadMoreAnchorTimerRef = useRef<number | null>(null);

    const getScrollElement = useCallback(() => {
        if (scrollRef.current) return scrollRef.current;
        if (typeof document === "undefined") return null;
        const el = document.querySelector<HTMLDivElement>(".moments-feed-page .page-body");
        if (el) scrollRef.current = el;
        return el;
    }, []);

    const stopLoadMoreAnchorTracking = useCallback(() => {
        loadMoreResizeObserverRef.current?.disconnect();
        loadMoreResizeObserverRef.current = null;
        if (loadMoreAnchorTimerRef.current !== null) {
            window.clearTimeout(loadMoreAnchorTimerRef.current);
            loadMoreAnchorTimerRef.current = null;
        }
        loadMoreAnchorRef.current = null;
    }, []);

    useEffect(() => stopLoadMoreAnchorTracking, [stopLoadMoreAnchorTracking]);

    const livingScopeId = useMemo(() => {
        void livingRevision;
        const effectiveChatAccountId = profileCharacterId
            ? (profileChatAccountId !== undefined ? profileChatAccountId : chatScope.chatAccountId)
            : chatScope.chatAccountId;
        const effectiveOwnerUserId = profileCharacterId
            ? (coverIdentity?.id || userIdentity?.id || chatScope.userIdentityId || undefined)
            : (userIdentity?.id || chatScope.userIdentityId || undefined);
        return resolveLivingRelationScopeId({
            chatAccountId: effectiveChatAccountId,
            ownerUserId: effectiveOwnerUserId,
        });
    }, [chatScope.chatAccountId, chatScope.userIdentityId, coverIdentity?.id, livingRevision, profileCharacterId, profileChatAccountId, userIdentity?.id]);

    const isProfileMomentsBlocked = useMemo(() => {
        void livingRevision;
        if (!profileCharacterId) return false;
        return Boolean(getChatLivingRelationState(livingScopeId, profileCharacterId).momentsBlocked);
    }, [livingRevision, livingScopeId, profileCharacterId]);

    const refreshPosts = useCallback(() => {
        if (profileCharacterId) {
            if (getChatLivingRelationState(livingScopeId, profileCharacterId).momentsBlocked) {
                setPosts([]);
                setUnreadNotifs([]);
                return;
            }
            setPosts(getCharacterMomentPosts(getAllPosts(), profileCharacterId));
            setUnreadNotifs([]);
            return;
        }
        if (profileUser) {
            const targetUid = profileUser.identityId || activeOwnerUserId || null;
            setPosts(getAllPosts().filter(post => {
                if (post.authorType !== "user") return false;
                if ((post.chatAccountId || null) !== (profileUser.chatAccountId || null)) return false;
                if (profileUser.chatAccountId) return true;
                if (!targetUid) return true;
                return resolveMomentRecordOwnerId(post) === targetUid;
            }));
            setUnreadNotifs([]); return;
        }
        const altAccount = findChatAltAccount(chatScope.chatAccountId);
        const contactIds = new Set(altAccount ? altAccount.friendCharacterIds : loadChatContacts().map(c => c.characterId));
        const effectiveScopeForChars: ChatScopeState = activeOwnerUserId && !chatScope.chatAccountId
            ? { ...chatScope, userIdentityId: activeOwnerUserId }
            : chatScope;
        setPosts(getAllPosts().filter(post => {
            if (post.authorType === "user") {
                if ((post.chatAccountId || null) !== chatScope.chatAccountId) return false;
                if (chatScope.chatAccountId) return true;
                if (!activeOwnerUserId) return true;
                return resolveMomentRecordOwnerId(post) === activeOwnerUserId;
            }
            if (getChatLivingRelationState(livingScopeId, post.authorId).momentsBlocked) return false;
            return contactIds.has(post.authorId) && characterMatchesChatScope(post.authorId, effectiveScopeForChars);
        }));
        setUnreadNotifs(getUnreadMomentsNotifications(activeOwnerUserId, chatScope.chatAccountId));
    }, [activeOwnerUserId, chatScope, livingScopeId, profileCharacterId, profileUser]);

    const captureScrollAnchor = useCallback((): MomentScrollAnchorSnapshot | null => {
        const el = getScrollElement();
        if (!el) return null;
        const containerRect = el.getBoundingClientRect();
        const candidates = Array.from(el.querySelectorAll<HTMLElement>("[data-moment-post-id]"));
        for (const candidate of candidates) {
            const rect = candidate.getBoundingClientRect();
            if (rect.bottom <= containerRect.top) continue;
            if (rect.top >= containerRect.bottom) continue;
            const postId = candidate.dataset.momentPostId;
            if (!postId) continue;
            return {
                postId,
                offsetDelta: candidate.offsetTop - el.scrollTop,
            };
        }
        return null;
    }, [getScrollElement]);

    const restoreScrollAnchor = useCallback((anchor: MomentScrollAnchorSnapshot | null): boolean => {
        const el = getScrollElement();
        if (!el || !anchor) return false;
        const target = Array.from(el.querySelectorAll<HTMLElement>("[data-moment-post-id]"))
            .find(candidate => candidate.dataset.momentPostId === anchor.postId);
        if (!target) return false;
        el.scrollTop = target.offsetTop - anchor.offsetDelta;
        return true;
    }, [getScrollElement]);

    const watchLoadMoreAnchorImages = useCallback((anchor: MomentScrollAnchorSnapshot | null) => {
        const el = getScrollElement();
        if (!el || !anchor) {
            stopLoadMoreAnchorTracking();
            return;
        }
        const target = Array.from(el.querySelectorAll<HTMLElement>("[data-moment-post-id]"))
            .find(candidate => candidate.dataset.momentPostId === anchor.postId);
        if (!target) {
            stopLoadMoreAnchorTracking();
            return;
        }

        loadMoreResizeObserverRef.current?.disconnect();
        loadMoreResizeObserverRef.current = null;
        if (loadMoreAnchorTimerRef.current !== null) {
            window.clearTimeout(loadMoreAnchorTimerRef.current);
            loadMoreAnchorTimerRef.current = null;
        }

        const targetTop = target.getBoundingClientRect().top;
        const imagesAboveAnchor = Array.from(el.querySelectorAll("img"))
            .filter(img => img.getBoundingClientRect().top < targetTop);

        if (imagesAboveAnchor.length === 0) {
            stopLoadMoreAnchorTracking();
            return;
        }

        const restoreAfterImageResize = () => {
            if (loadMoreAnchorRef.current !== anchor) return;
            restoreScrollAnchor(anchor);
            requestAnimationFrame(() => restoreScrollAnchor(anchor));
        };

        if (typeof ResizeObserver !== "undefined") {
            const observer = new ResizeObserver(restoreAfterImageResize);
            imagesAboveAnchor.forEach(img => observer.observe(img));
            loadMoreResizeObserverRef.current = observer;
        }

        imagesAboveAnchor.forEach(img => {
            img.addEventListener("load", restoreAfterImageResize, { once: true });
            img.addEventListener("error", restoreAfterImageResize, { once: true });
            img.decode?.().then(restoreAfterImageResize).catch(() => {});
        });

        loadMoreAnchorTimerRef.current = window.setTimeout(() => {
            if (loadMoreAnchorRef.current === anchor) {
                stopLoadMoreAnchorTracking();
            }
        }, 3000);
    }, [getScrollElement, restoreScrollAnchor, stopLoadMoreAnchorTracking]);

    const visiblePosts = posts.slice(0, visiblePostCount);
    const [visiblePostId, setVisiblePostId] = useState("");
    useEffect(() => {
        const root = scrollRef.current;
        if (!root || !sceneVisible || typeof IntersectionObserver === "undefined") return;
        const visible = new Map<Element, number>();
        const observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (entry.isIntersecting) visible.set(entry.target, entry.intersectionRatio);
                else visible.delete(entry.target);
            }
            const first = [...visible].sort((a, b) => b[1] - a[1])[0]?.[0];
            setVisiblePostId(first?.getAttribute("data-moment-post-id") || "");
        }, { root, threshold: [0, 0.25, 0.5, 0.75, 1] });
        root.querySelectorAll("[data-moment-post-id]").forEach(node => observer.observe(node));
        return () => observer.disconnect();
    }, [visiblePostCount, posts, sceneVisible]);
    const focusedPost = posts.find(post => post.id === (activeComposer?.postId || visiblePostId));
    useMascotScene("moments", profileCharacterId ? `朋友圈 · ${profileName}` : "朋友圈", {
        characterId: profileCharacterId || (focusedPost?.authorType === "character" ? focusedPost.authorId : ""),
        postIds: focusedPost ? focusedPost.id : posts.slice(0, 8).map(post => post.id).join(","),
        signature: profileCharacterId ? signature : "",
        userName: coverIdentity?.name || ownerIdentity?.name || "",
        chatAccountId: profileChatAccountId || chatScope.chatAccountId || "",
    }, sceneVisible && !userPage, 10);
    const hasMorePosts = visiblePostCount < posts.length;

    const handleLoadMorePosts = useCallback(() => {
        if (!hasMorePosts) return;
        stopLoadMoreAnchorTracking();
        const el = getScrollElement();
        if (el) {
            loadMoreAnchorRef.current = captureScrollAnchor();
            loadMoreRestoreRef.current = {
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
            };
        }
        setVisiblePostCount(current => Math.min(current + MOMENTS_LOAD_MORE_COUNT, posts.length));
    }, [captureScrollAnchor, getScrollElement, hasMorePosts, posts.length, stopLoadMoreAnchorTracking]);

    const closeComposer = useCallback(() => {
        setActiveComposer(null);
        setComposerText("");
        composerInputRef.current?.blur();
    }, []);

    const openCommentComposer = useCallback((post: MomentPost) => {
        setComposerText("");
        setActiveComposer({ postId: post.id });
    }, []);

    const openReplyComposer = useCallback((post: MomentPost, comment: MomentComment, replyName: string) => {
        setComposerText("");
        setActiveComposer({
            postId: post.id,
            replyTo: {
                commentId: comment.id,
                authorId: comment.authorId,
                authorType: comment.authorType,
                name: replyName,
            },
        });
    }, []);

    const submitComposer = useCallback(() => {
        const text = composerText.trim();
        const target = activeComposer;
        if (!text || !target) return;

        addMomentComment({
            postId: target.postId,
            authorType: "user",
            authorId: "user",
            userIdentityId: activeOwnerUserId || undefined,
            chatAccountId: chatScope.chatAccountId || undefined,
            content: text,
            replyToCommentId: target.replyTo?.commentId,
            replyToAuthorId: target.replyTo?.authorId,
            replyToAuthorType: target.replyTo?.authorType,
        });

        closeComposer();
        refreshPosts();
        window.dispatchEvent(new CustomEvent("moments-updated"));
        onUserComment(target.postId);
    }, [activeComposer, activeOwnerUserId, chatScope.chatAccountId, closeComposer, composerText, refreshPosts]);

    useEffect(() => {
        if (!activeComposer) return;
        const timer = window.setTimeout(() => {
            composerInputRef.current?.focus({ preventScroll: true });
        }, 40);
        return () => window.clearTimeout(timer);
    }, [activeComposer]);

    useEffect(() => {
        if (!activeComposer) return;
        const exists = posts.some(post => post.id === activeComposer.postId);
        if (!exists) closeComposer();
    }, [activeComposer, closeComposer, posts]);

    useLayoutEffect(() => {
        const restore = loadMoreRestoreRef.current;
        if (!restore) return;
        const el = getScrollElement();
        const anchor = loadMoreAnchorRef.current;
        if (el && !restoreScrollAnchor(anchor)) {
            el.scrollTop = restore.scrollTop;
        }
        loadMoreRestoreRef.current = null;
        watchLoadMoreAnchorImages(anchor);
    }, [getScrollElement, restoreScrollAnchor, visiblePostCount, watchLoadMoreAnchorImages]);

    useEffect(() => {
        const bodyEl = getScrollElement();
        if (!bodyEl) return;
        
        const handleScroll = () => {
            setHeaderScrolled(bodyEl.scrollTop > 160);
        };
        bodyEl.addEventListener('scroll', handleScroll, { passive: true });
        return () => bodyEl.removeEventListener('scroll', handleScroll);
    }, [getScrollElement]);

    // Load posts + start background service + load cover
    useEffect(() => {
        refreshPosts();

        const handler = () => refreshPosts();
        const livingHandler = () => {
            setLivingRevision(v => v + 1);
            refreshPosts();
        };
        window.addEventListener("moments-updated", handler);
        window.addEventListener(CHAT_LIVING_STATE_UPDATED_EVENT, livingHandler);

        const photoFailureHandler = (event: Event) => {
            const reason = (event as CustomEvent<{ message?: string }>).detail?.message;
            setPhotoFailureNotice(prev => prev ?? (reason || "生图配置未启用或生成失败"));
        };
        window.addEventListener(MOMENT_PHOTO_GENERATION_FAILED_EVENT, photoFailureHandler);

        return () => {
            window.removeEventListener("moments-updated", handler);
            window.removeEventListener(CHAT_LIVING_STATE_UPDATED_EVENT, livingHandler);
            window.removeEventListener(MOMENT_PHOTO_GENERATION_FAILED_EVENT, photoFailureHandler);
        };
    }, [refreshPosts]);

    const unassignedLegacyMoments = useMemo(() => {
        void actorRevision;
        void profileRevision;
        void posts.length;
        if (personalMode || chatScope.chatAccountId || !activeOwnerUserId) return null;
        const stats = countUnassignedLegacyMoments();
        if (stats.posts === 0 && stats.comments === 0 && stats.likes === 0) return null;
        // 仅当旧默认用户已删除（锁退役）或当前用户就是非默认用户且尚未认领时提示，避免干扰已有归属视图
        if (lockedLegacyOwnerId && lockedLegacyOwnerId === activeOwnerUserId) return null;
        return stats;
    }, [activeOwnerUserId, actorRevision, chatScope.chatAccountId, lockedLegacyOwnerId, personalMode, posts.length, profileRevision]);

    const handleClaimLegacyMomentsToActive = useCallback(() => {
        if (!activeOwnerUserId) return;
        const res = migrateMomentsToUserIdentity(activeOwnerUserId, {
            includeUnassignedLegacy: true,
            migrateProfileIfEmpty: true,
        });
        setProfileRevision(v => v + 1);
        refreshPosts();
        if (typeof window !== "undefined") {
            const parts: string[] = [];
            if (res.posts > 0) parts.push(`${res.posts} 条动态`);
            if (res.comments > 0) parts.push(`${res.comments} 条评论`);
            if (res.likes > 0) parts.push(`${res.likes} 条点赞`);
            window.dispatchEvent(new CustomEvent("global-notice", {
                detail: parts.length > 0 ? `已将旧朋友圈 ${parts.join("、")} 迁移到当前用户` : "没有需要迁移的旧朋友圈记录",
            }));
        }
    }, [activeOwnerUserId, refreshPosts]);

    useEffect(() => {
        setSignature(
            profileCharacterId
                ? (savedProfile?.signature || "")
                : (savedProfile?.signature || (canFallbackLegacyMomentsProfile ? kvGet("moments_signature") : "") || "make every day count (●ˇ∀ˇ●)"),
        );
    }, [profileCharacterId, profileOwnerKey, savedProfile?.signature, canFallbackLegacyMomentsProfile]);
    useEffect(() => {
        setCoverError("");
        if (!coverAssetId || coverUrl) return;
        let cancelled = false;
        getChatImageFromIndexedDB(coverAssetId).then(url => {
            if (cancelled) return;
            if (url) setCoverImage({ id: coverAssetId, url });
            else setCoverError("封面图片已丢失，请重新设置");
        }).catch(() => { if (!cancelled) setCoverError("封面读取失败，请重试"); });
        return () => { cancelled = true; };
    }, [coverAssetId, coverUrl]);
    useEffect(() => {
        const update = (event: Event) => {
            if ((event as CustomEvent<{ characterId: string }>).detail?.characterId === profileCharacterId) setProfileRevision(value => value + 1);
        };
        window.addEventListener(CHARACTER_MOMENTS_PROFILE_UPDATED, update);
        return () => window.removeEventListener(CHARACTER_MOMENTS_PROFILE_UPDATED, update);
    }, [profileCharacterId]);

    // Hide tab bar only when the full compose page is open.
    useEffect(() => {
        window.dispatchEvent(new CustomEvent("chat-hide-tabbar", { detail: showCompose || personalMode || Boolean(userPage) }));
        return () => {
            window.dispatchEvent(new CustomEvent("chat-hide-tabbar", { detail: false }));
        };
    }, [showCompose, personalMode, userPage]);


    const handleDeleteConfirm = () => {
        if (confirmDeleteId) {
            deleteMomentPost(confirmDeleteId);
            setConfirmDeleteId(null);
            refreshPosts();
            window.dispatchEvent(new CustomEvent("moments-updated"));
        }
    };

    const handlePublished = (post: MomentPost) => {
        setShowCompose(false);
        refreshPosts();
        window.dispatchEvent(new CustomEvent("moments-updated"));
        onUserPublished?.(post);
    };

    const saveCover = async (blob: Blob, description?: string) => {
        if (savingCoverRef.current) throw new Error("封面正在保存，请稍候");
        savingCoverRef.current = true;
        setCoverError("");
        try {
            const id = await saveChatImageToIndexedDB(blob);
            const url = await getChatImageFromIndexedDB(id);
            if (!url) throw new Error("封面保存后无法读取，请重试");
            if (profileCharacterId) await saveCharacterMomentsCover(profileCharacterId, id, description);
            else if (profileOwnerKey) {
                const profiles = loadIdentityProfiles();
                await kvSetAsync(IDENTITY_PROFILE_KEY, JSON.stringify({
                    ...profiles,
                    [profileOwnerKey]: { ...profiles[profileOwnerKey], coverAssetId: id },
                }));
            } else await kvSetAsync(COVER_ASSET_KEY, id);
            setCoverImage({ id, url });
            setProfileRevision(value => value + 1);
        } finally {
            savingCoverRef.current = false;
        }
    };

    const handleCoverUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        e.target.value = "";
        if (!file || savingCoverRef.current) return;
        setUploadingCover(true);
        try {
            await saveCover(file);
            setCoverMenuOpen(false);
        } catch (reason) {
            setCoverError(reason instanceof Error ? reason.message : "封面上传失败");
        } finally {
            setUploadingCover(false);
        }
    };

    return (
        <>
        {userPage && <MomentsFeed sceneVisible={sceneVisible} key={`${userPage.chatAccountId || "main"}:${userPage.identityId || "user"}`} profileUser={userPage} onCloseApp={() => setUserPage(null)} />}
        <div style={{ display: userPage ? "none" : "contents" }}>
        {photoFailureNotice && (
            <GeneratedImageErrorDialog
                message={photoFailureNotice}
                onClose={() => setPhotoFailureNotice(null)}
            />
        )}
        <PageShell
            title={personalMode ? "朋友圈" : "动态"}
            onBack={onCloseApp}
            rightAction={personalMode ? undefined :
                <button
                    onClick={() => setShowCompose(true)}
                    className="page-back-btn"
                    title="发布朋友圈"
                    type="button"
                    aria-label="发布朋友圈"
                >
                    <svg width={22} height={22} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" stroke="currentColor">
                        <rect x="2" y="6" width="20" height="14" rx="2" />
                        <circle cx="12" cy="13" r="4" />
                        <path d="M8 6l1-3h6l1 3" />
                    </svg>
                </button>
            }
            className={`moments-feed-page ${personalMode ? "contact-moments-page" : ""} ${compact ? "moments-feed-compact" : ""} ${headerScrolled ? "is-scrolled" : ""} ${activeComposer ? "has-comment-modal" : ""}`}
            bodyRef={scrollRef}
            footer={showCompose ? (
                <MomentsCompose
                    onClose={() => setShowCompose(false)}
                    onPublished={handlePublished}
                />
            ) : activeComposer ? (
                <div className="feed-comment-modal-layer" data-ui="modal">
                    <button
                        type="button"
                        className="feed-comment-modal-backdrop"
                        aria-label="关闭评论输入"
                        onClick={closeComposer}
                    />
                    <div
                        className="feed-comment-modal-dialog"
                        data-ui="modal-dialog"
                        role="dialog"
                        aria-modal="true"
                        aria-label={activeComposer.replyTo ? `回复 ${activeComposer.replyTo.name}` : "发表评论"}
                    >
                        <div className="feed-comment-modal-title">
                            {activeComposer.replyTo ? `回复 ${activeComposer.replyTo.name}` : "发表评论"}
                        </div>
                        <textarea
                            ref={composerInputRef}
                            value={composerText}
                            onChange={e => setComposerText(e.target.value)}
                            onKeyDown={e => {
                                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                                    e.preventDefault();
                                    submitComposer();
                                } else if (e.key === "Escape") {
                                    closeComposer();
                                }
                            }}
                            placeholder={activeComposer.replyTo ? `回复 ${activeComposer.replyTo.name}` : "说点什么吧"}
                            className="feed-comment-modal-input"
                        />
                        <div className="feed-comment-modal-actions">
                            <button
                                type="button"
                                className="feed-comment-modal-cancel"
                                onClick={closeComposer}
                            >
                                取消
                            </button>
                            <button
                                type="button"
                                className="feed-comment-modal-send"
                                disabled={!composerText.trim()}
                                onClick={submitComposer}
                            >
                                发送
                            </button>
                        </div>
                    </div>
                </div>
            ) : undefined}
        >
                {/* Cover card + avatar wrapper */}
                {personalMode ? <section className="contact-moments-header">
                    <button type="button" className="contact-moments-cover" aria-label={profileCharacterId ? "更换角色朋友圈封面" : "更换用户朋友圈封面"} onClick={() => { if (profileCharacterId) setCoverMenuOpen(value => !value); else coverInputRef.current?.click(); }}>
                        {coverUrl ? <img src={coverUrl} alt="朋友圈封面" /> : <span>轻触设置朋友圈封面</span>}
                    </button>
                    <input ref={coverInputRef} type="file" accept="image/*" className="hidden" onChange={handleCoverUpload} />
                    <div className="contact-moments-identity"><strong>{profileName}</strong><div className="contact-profile-avatar">
                        {profileAvatar ? <img src={profileAvatar} alt={profileName} /> : <span>{profileName[0]}</span>}
                    </div></div>
                    <div className="contact-moments-signature">{editingSignature ? <input ref={sigInputRef} autoFocus aria-label={profileCharacterId ? "角色朋友圈个性签名" : "用户朋友圈个性签名"} defaultValue={signature}
                        onBlur={event => handleSignatureSubmit(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }} />
                        : <button type="button" onClick={() => setEditingSignature(true)}>{signature || "添加个性签名"}</button>}</div>
                    {profileCharacterId && <CharacterMomentsActions key={`${profileCharacterId}:${coverIdentity?.id || ""}`} characterId={profileCharacterId} characterName={profileName} identity={coverIdentity} coverOpen={coverMenuOpen} uploadingCover={uploadingCover} onCoverClose={() => setCoverMenuOpen(false)} onUpload={() => coverInputRef.current?.click()} onSaveCover={saveCover} />}
                </section> : <div className="feed-cover-shell w-full relative mb-4">
                    
                    {/* Background Absolute Cover */}
                    <div
                        onClick={() => coverInputRef.current?.click()}
                        className="feed-cover-bg absolute inset-0 w-full h-full bg-[var(--c-input)] cursor-pointer z-0"
                        style={{ 
                            maskImage: "linear-gradient(to bottom, black 40%, transparent 100%)",
                            WebkitMaskImage: "linear-gradient(to bottom, black 40%, transparent 100%)"
                        }}
                    >
                        {coverUrl && (
                            <img
                                src={coverUrl}
                                alt=""
                                className="feed-cover-image w-full h-full object-cover"
                            />
                        )}
                    </div>
                    <input
                        ref={coverInputRef}
                        type="file"
                        accept="image/*"
                        onChange={handleCoverUpload}
                        className="hidden"
                    />

                    {/* Content Container (Layered above absolute bg) */}
                    <div
                        className="feed-profile relative w-full px-5 pb-5 pointer-events-none"
                        style={{ paddingTop: "calc(var(--page-header-safe-top, 48px) + var(--page-header-content-height, 54px) + 160px)" }}
                    >
                        {/* Avatar */}
                        <div className="feed-profile-avatar w-[72px] h-[72px] rounded-full border-[3px] border-[var(--c-page-body-bg)] bg-[var(--c-input)] overflow-hidden flex items-center justify-center translate-x-[2px] pointer-events-auto"
                            role="button" tabIndex={0} aria-label="打开我的个人朋友圈" onClick={() => setUserPage({ identityId: activeOwnerUserId || userIdentity?.id, chatAccountId: chatScope.chatAccountId })}
                            onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setUserPage({ identityId: activeOwnerUserId || userIdentity?.id, chatAccountId: chatScope.chatAccountId }); } }}>
                            {userIdentity?.avatarUrl ? (
                                <img src={userIdentity.avatarUrl} alt="" className="feed-profile-avatar-image w-full h-full object-cover" />
                            ) : (
                                <span className="feed-profile-avatar-fallback ts-24 text-[var(--c-icon)] font-bold">{(userIdentity?.name ?? "我")[0]}</span>
                            )}
                        </div>
                        
                        {/* Name and Flex Data */}
                        <div className="feed-profile-info flex flex-col gap-1 mt-3 ml-[6px] pointer-events-auto">
                            <span className="feed-profile-name ts-20 font-bold text-[var(--c-text-title)]">{userIdentity?.name ?? "我"}</span>
                            <div className="feed-profile-stats flex gap-4 ts-13 text-[var(--c-icon)] font-medium mt-[2px]">
                                <span className="feed-profile-stat"><strong className="feed-profile-stat-value text-[var(--c-text-title)]">128</strong> 关注</span>
                                <span className="feed-profile-stat"><strong className="feed-profile-stat-value text-[var(--c-text-title)]">12.4K</strong> 粉丝</span>
                                <span className="feed-profile-stat"><strong className="feed-profile-stat-value text-[var(--c-text-title)]">8.2M</strong> 获赞与收藏</span>
                            </div>
                            
                            {/* Signature */}
                            <div className="feed-profile-signature mt-[2px] text-left text-[var(--c-text)]">
                                {editingSignature ? (
                                    <input
                                        ref={sigInputRef}
                                        defaultValue={signature}
                                        autoFocus
                                        className="feed-profile-signature-input bg-transparent outline-none ts-14 text-[var(--c-text)] w-full border-b border-[var(--c-action-blue)] pb-1"
                                        onBlur={(e) => handleSignatureSubmit(e.target.value)}
                                        onKeyDown={(e) => { if (e.key === "Enter") handleSignatureSubmit((e.target as HTMLInputElement).value); }}
                                    />
                                ) : (
                                    <span className="feed-profile-signature-text cursor-pointer ts-14 opacity-90 leading-[1.6]" onClick={() => setEditingSignature(true)}>
                                        {signature || "编写你的个性签名..."}
                                    </span>
                                )}
                            </div>
                        </div>
                    </div>
                </div>}
                {coverError && <p className="moments-cover-status" role="status">{coverError}</p>}
                {uploadingCover && <p className="moments-cover-status" role="status">正在保存封面…</p>}

                {/* Legacy unassigned moments claim banner (only when legacy records need claiming) */}
                {!personalMode && unassignedLegacyMoments && unassignedLegacyMoments.posts > 0 && (
                    <div className="mx-4 mb-3 flex items-center justify-between gap-2 rounded-2xl border border-[var(--c-border)] bg-[var(--c-card)] px-3.5 py-2.5">
                        <span className="ts-12 text-[var(--c-text)]">
                            检测到 {unassignedLegacyMoments.posts} 条旧存档未归属朋友圈动态
                        </span>
                        <button
                            type="button"
                            className="ui-btn ui-btn-soft-action ts-12 shrink-0 px-3 py-1"
                            onClick={handleClaimLegacyMomentsToActive}
                        >
                            认领到当前用户
                        </button>
                    </div>
                )}

                {/* Unread notifications banner */}
                {!personalMode && unreadNotifs.length > 0 && (
                    <button
                        className="feed-notif-banner"
                        onClick={() => setShowNotifModal(true)}
                    >
                        {unreadNotifs.length}条新评论/回复/点赞
                    </button>
                )}

                {/* Posts list */}
                {isProfileMomentsBlocked ? (
                    <div className="moments-blocked-line" role="separator" aria-label="朋友圈横线">
                        <span className="moments-blocked-line-rule" />
                        <span className="moments-blocked-line-dot" />
                        <span className="moments-blocked-line-rule" />
                    </div>
                ) : posts.length === 0 ? (
                    <div className="feed-empty-state py-10 text-center text-[var(--c-icon)] ts-14">
                        {personalMode ? "还没有发布过朋友圈" : "还没有动态，发一条吧"}
                    </div>
                ) : (
                    visiblePosts.map(post => (
                        <MomentPostCard
                            key={post.id}
                            post={post}
                            onUpdate={refreshPosts}
                            onRequestDelete={setConfirmDeleteId}
                            onOpenCommentComposer={openCommentComposer}
                            onOpenReplyComposer={openReplyComposer}
                            onOpenUserProfile={profileUser ? undefined : post => setUserPage({ identityId: post.userIdentityId || resolveMomentRecordOwnerId(post) || activeOwnerUserId || userIdentity?.id, chatAccountId: post.chatAccountId || null })}
                        />
                    ))
                )}
                {hasMorePosts && (
                    <div className="feed-load-more-row flex justify-center px-4 pt-3 pb-8">
                        <button
                            type="button"
                            className="chat-sys-msg chat-load-more-button"
                            onClick={handleLoadMorePosts}
                        >
                            <span>查看更多动态</span>
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                <polyline points="18 15 12 9 6 15" />
                            </svg>
                        </button>
                    </div>
                )}


            {/* Delete confirm dialog */}
            {confirmDeleteId && (
                <ConfirmDialog
                    title="确定删除这条朋友圈吗？"
                    message="删除后无法恢复，评论也会一并删除。"
                    icon={AlertCircle}
                    variant="danger"
                    confirmLabel="删除"
                    cancelLabel="取消"
                    onConfirm={handleDeleteConfirm}
                    onCancel={() => setConfirmDeleteId(null)}
                />
            )}

            {/* Notification detail modal */}
            {showNotifModal && (
                <div className="modal-overlay" onClick={() => { setShowNotifModal(false); saveMomentsLastSeen(activeOwnerUserId); setUnreadNotifs([]); }}>
                    <div className="modal-dialog" onClick={e => e.stopPropagation()} style={{ maxHeight: "60vh", overflow: "auto" }}>
                        <div className="ts-16 font-semibold text-center text-[var(--c-text)] mb-3">新消息</div>
                        {unreadNotifs.length === 0 ? (
                            <div className="ts-14 text-[var(--c-icon)] text-center py-4">暂无新消息</div>
                        ) : (
                            <div className="flex flex-col gap-3">
                                {unreadNotifs.map((n, i) => (
                                    <div key={i} className="flex flex-col gap-1 px-1">
                                        <span className="ts-13 text-[var(--c-text)]">
                                            <span className="font-semibold">{n.authorName}</span>
                                            {n.type === "comment" ? " 评论了你：" : n.type === "reply" ? " 回复了你：" : " 赞了你的朋友圈"}
                                        </span>
                                        {n.content && <span className="ts-13 text-[var(--c-icon)] leading-relaxed">{n.content.slice(0, 100)}{n.content.length > 100 ? "..." : ""}</span>}
                                    </div>
                                ))}
                            </div>
                        )}
                        <button
                            className="ui-btn ui-btn-ghost ui-btn-bordered-ghost w-full mt-3"
                            onClick={() => { setShowNotifModal(false); saveMomentsLastSeen(activeOwnerUserId); setUnreadNotifs([]); }}
                        >知道了</button>
                    </div>
                </div>
            )}

        </PageShell>
        </div>
        </>
    );
}
