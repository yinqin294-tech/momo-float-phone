"use client";

import { forwardRef, Fragment, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ChatSession, ChatMessage, CHAT_APP_SETTINGS_UPDATED_EVENT, CHAT_INITIAL_VISIBLE_MESSAGE_COUNT, CHAT_LOAD_MORE_MESSAGE_COUNT, CHAT_REQUEST_REPLY_EVENT, loadChatAppSettings, loadChatMessages, getLastSessionMessage, loadChatContacts, loadChatSessions, saveChatSessions, pushChatMessage, pushChatMessagesBatch, updateChatMessage, deleteChatMessage, deleteChatMessagesFrom, deleteChatMessagesByIds, retractChatMessage, editChatMessage, updateMessageMediaData, replaceResponseBatchWithParts, replaceGroupResponseRound, resolveBatchRawResponseText, resolveRoundEditableResponseText, isReadingDiscussMessage, isSystemInstructionMessage, getSystemInstructionDisplayContent, createResponseBatchId, createResponseRoundId, getLatestStateValues, getLatestCharacterStateValues, getLatestCharacterStateValuesBatch, compareChatMessages, isSessionStreamingEnabled, resolveChatBackgroundImage, resolveChatCharacterAvatar, resolveChatUserAvatar } from "@/lib/chat-storage";
import { ensureAvatarThumb, getCachedAvatarThumb } from "@/lib/avatar-thumb-cache";
import { cleanStreamText, splitStreamPreviewSegments, stripLiteralTexts, stripXmlTagBlocks } from "@/lib/stream-preview";
import type { StateValue } from "@/lib/chat-storage";
import { parseStateValues, mergeStateValues } from "@/lib/state-value-parser";
import { parseAIResponse, type ParsedMessagePart } from "@/lib/rich-message-parser";
import { isKnownStickerLabel } from "@/lib/sticker-data";
import { translateReasoningText } from "@/lib/reasoning-translate";
import { resolveChineseThinkingPrompt, withChineseThinkingPrompt } from "@/lib/chinese-thinking-prompt";
import { MessageBubble, MediaDetailModal, prewarmStickerCache, BilingualTextBlock, isStandaloneHtmlPreviewContent, normalizeTextBubbleContent } from "./message-bubble";
import { GeneratedImageErrorDialog } from "./generated-image-error-dialog";
import { PhotoInputModal, TextPhotoModal, VoiceRecordModal, RedPacketModal, LocationInputModal, SystemInstructionModal, IouInputModal, type LocationSendPayload, type MoneyFundingSelection } from "./rich-input-modals";
import { proposeIou } from "@/lib/finance-bank-engine";
import { resolveOrAutoPlaceLocationForChat } from "@/lib/facing-map-location";
import dynamic from "next/dynamic";
import { chatAutomationPrompt, extractChatAutomation, resolveStoryAutomation, confirmedArrival, claimStoryEpisode, releaseStoryEpisode, rearmStoryAfterDeparture, createDialogueReverse, inferReverseIntent, sessionMatchesReverseScope } from "@/lib/chat-automation";
import { reversePhoneBusy } from "@/lib/reverse-phone-automation";
import { reverseScope } from "@/lib/reverse-phone-storage";
import { REVERSE_OPEN_EVENT, type ReverseChatControl } from "@/lib/reverse-phone-types";
import { loadReverseSession } from "@/lib/reverse-phone-storage";
import { ReversePhoneLayer } from "@/components/checkphone/reverse-phone-layer";
const ReversePhoneApp = dynamic(() => import("@/components/checkphone/reverse-phone-app").then(module => module.ReversePhoneApp), { ssr: false });
const ReversePhoneInvitation = dynamic(() => import("@/components/checkphone/reverse-phone-invitation").then(module => module.ReversePhoneInvitation), { ssr: false });
const ReversePhoneNotice = dynamic(() => import("@/components/checkphone/reverse-phone-notice").then(module => module.ReversePhoneNotice), { ssr: false });
import ChatMusicPanel, { ListeningStatus } from "@/components/music/chat-music-panel";
import { applyListeningRoomReply } from "@/lib/listen-together";
import { EmojiPanel, StickerPanel } from "./emoji-panel";
import { StickerSearchSuggest } from "./sticker-search-suggest";
import { StateValuesPanel } from "./state-values-panel";
import { ChatLifeStatusModal, ChatLifeStatusPill, ChatLifeUnreachableBanner } from "./chat-life-status";
import { isCalendarLinkedToApps } from "@/lib/calendar-storage";
import {
    LIFE_ENGINE_UPDATED_EVENT,
    consumeJustRecoveredContext,
    getActiveUnreachableBlock,
    loadCharacterLifeState,
    noteUserMessageWhileUnreachable,
    recordChatLifeDecision,
    recoverFromUnreachableNow,
    resolveEffectiveCurrentStatus,
    upsertLifeCommitment,
} from "@/lib/life-engine-storage";
import { maybeAutoSyncCharacterLife, simulateCharacterLifeToNow } from "@/lib/life-engine";
import { recordCalendarRemindersFromInteraction } from "@/lib/life-memory-bridge";
import { proposeScheduleChangeFromInteraction } from "@/lib/world-schedule-engine";
import { setCharacterLocationShared } from "@/lib/world-schedule-settings";
import type { CharacterLifeState } from "@/lib/life-engine-types";
import { generateChatCompletion, generateOfflineChatCompletion, flattenCompletionResult, ChatEngineError } from "@/lib/chat-engine";
import { formatOfflineTurnXml as formatOfflineTurnXmlShared, buildOfflinePromptHistory as buildOfflinePromptHistoryShared } from "@/lib/offline-prompt-builder";
import { getStatusRegionConfig, isCustomStatusRegionActive, STATUS_REGION_UPDATED_EVENT } from "@/lib/chat-status-region";
import { CustomStatusFrame } from "@/components/chat/custom-status-frame";
import { sendBrowserNotification } from "@/lib/browser-notification";
import { dispatchChatMessageNotice } from "@/lib/chat-notification-events";
import { shouldSendChatInputOnEnter } from "@/lib/chat-input-keyboard";
import { useChatBottomReserve } from "./use-chat-bottom-reserve";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import remarkGfm from "remark-gfm";
import { createPortal } from "react-dom";

import { CHARACTERS_UPDATED_EVENT, loadCharacters } from "@/lib/character-storage";
import { Character } from "@/lib/character-types";
import { loadCustomAppChatPlusActions, type RegisteredCustomAppChatPlusAction } from "@/lib/custom-app-chat-directives";
import { CUSTOM_APPS_UPDATED_EVENT, getInstalledCustomApp } from "@/lib/custom-app-storage";
import { toCustomAppIconId, type InstalledCustomApp } from "@/lib/custom-app-types";
import { CustomAppRunner } from "@/components/app-market/custom-app-runner";
import { CustomAppForegroundBoundary } from "@/components/app-market/custom-app-failure";

import { ChatSettingsPanel } from "./chat-settings-panel";
import { VoiceCallScreen } from "./voice-call-screen";
import { VideoCallScreen } from "./video-call-screen";
import { GroupCallScreen } from "./group-call-screen";
import { TransferTargetModal } from "./transfer-target-modal";
import { GiftPickerModal } from "./gift-picker-modal";
import { ConfirmDialog } from "@/components/ui/modal";
import { deleteWeixinCloudMessagesFromCloud, emitWeixinSyncToast, syncAllWeixinBotRuntimesToCloud } from "@/lib/weixin-cloud-sync";
import { loadBindingConfig, loadPresets, loadRegexes, resolveBinding, USER_IDENTITIES_UPDATED_EVENT } from "@/lib/settings-storage";
import { resolveChatAccountUserIdentity } from "@/lib/chat-scope-storage";
import { generateGroupChatCompletion, generateGroupOfflineChatCompletion, parseGroupChatResponse, buildEditableGroupRoundText } from "@/lib/group-chat-engine";
import { appendChatOfflineTurn, clearChatOfflineTurns, deleteChatOfflineTurn, deleteChatOfflineTurnsFrom, extractThinkingTag, loadChatOfflineTurns, parseOfflineResponse, preserveChatOfflineSummaries, saveChatOfflineTurns, updateChatOfflineTurn, type ChatOfflineTurn } from "@/lib/chat-offline-storage";
import { applyDisplayRegex, applyEditRegex } from "@/lib/llm-prompt-assembler";
import { scheduleFollowUp, cancelFollowUp, cancelBackgroundGeneration, isBackgroundReplyGenerating } from "@/lib/follow-up-service";
import { useKeyboardDismissAutoSend } from "@/components/chat/use-keyboard-dismiss-auto-send";
import { cancelBailoutKey } from "@/lib/push-bailout-client";
import { PENDING_REPLY_PREFIX } from "@/lib/friend-request-engine";
import type { UserIdentity } from "@/components/settings/user-identity";
import { AlertCircle, Blocks, Bookmark, Check, FileSignature, Trash2, User, ChevronLeft, ChevronRight, Clapperboard, Clock, Gift, Languages, Loader2, MessageCircle, MoreHorizontal, PhoneCall, X } from "lucide-react";
import { setDebugChatState, clearDebugChatState } from "@/lib/debug-store";
import { recordBlackbox } from "@/lib/crash-blackbox";
import { ChatStreamPreview, updateChatStreamPreview, clearChatStreamPreview } from "./chat-stream-preview";
import { enqueuePostReplyTask } from "@/lib/post-reply-queue";
import { SessionCustomCSS } from "@/components/ui/session-custom-css";
import { setChatActive } from "@/lib/music-action-queue";
import { getMusicControlBridge } from "@/lib/music-control-bridge";
import { findPlayableMatch, getNeteaseLyrics, getNeteaseSongDetail } from "@/lib/music-service";
import { approveMemoryWriteRequest } from "@/lib/tool-executor";
import type { MemoryWriteRequest, ToolResult } from "@/lib/tool-executor";
import { formatChatUiTime } from "@/lib/chat-time";
import { parseActionTags } from "@/lib/action-parser";
import { kvGet, kvSet, kvRemove } from "@/lib/kv-db";
import { creditWalletBalance, payWithWalletBalance } from "@/lib/wallet-storage";
import { ACCOUNT_NOTICE_EVENT, resolveEffectiveUserAccountId, type AccountNoticeDetail } from "@/lib/account-storage";
import { resolveSessionTargetOwnerEntityId, isLowMemoryProtectionEnabled } from "@/lib/chat-storage";
import {
    createCharPayForMeRequest,
    executeCharCancelOrderProposal,
    executeCharGiftToUserProposal,
    executeCharRefundProposal,
    executeCharShopBuyProposal,
} from "@/lib/shop-char-life-engine";
import {
    formatShopProductShareForPrompt,
    resolveRealShopProductForCharacterShare,
} from "@/lib/shop-chat-share";
import { earn as earnRealAccount } from "@/lib/account-settlement";
import { settleAllExpiredPendingMoney } from "@/lib/money-expiry-settlement";
import {
    acceptUnifiedTx,
    claimGroupRedPacket as claimRealGroupRedPacket,
    declineUnifiedTx,
    getGroupRedPacketTx,
    resolvePendingTxByFallback,
    sendGroupRedPacket as sendRealGroupRedPacket,
    sendRedPacket as sendRealRedPacket,
    sendTransfer as sendRealTransfer,
    validateAndApplyAiProposal,
} from "@/lib/account-transactions";
import { getCharAccountId, USER_ACCOUNT_ID } from "@/lib/account-types";
import { loadDeliveredShoppingGifts, type ShoppingGiftCandidate } from "@/lib/shopping-gift-utils";
import { settleShoppingPaymentRequest } from "@/lib/shopping-payment-request";
import type { RegexConfig } from "@/lib/settings-types";
import { MacroEngine } from "@/lib/macro-engine";
import {
    createPendingChatGeneratedImageData,
    generateAndApplyChatGeneratedImage,
    isPendingChatGeneratedImageMessage,
} from "@/lib/generated-image-retry";
import { scrollElementWithinContainer } from "@/lib/dom-scroll";
import { ChatFallbackAvatar } from "./chat-fallback-avatar";
import { MomentsFeed } from "./moments-feed";
import { applyChatMomentsCover } from "@/lib/chat-moments-cover";
import type { ChatCompletionResult } from "@/lib/chat-engine";
import { ChatScreenEffectOverlay, type ActiveScreenEffect } from "./chat-screen-effect";
import {
    formatChatDiceResultMessage,
    isDiceOnlyMessage,
    matchChatScreenEffectRule,
    rollChatDiceFace,
} from "@/lib/chat-screen-effects";
import { abortableDelay, throwIfAborted } from "@/lib/abort-utils";
import { GROUP_SELF_KEY, canGroupAdminAct, applyGroupAdminAction, buildGroupAdminNoticeText, getGroupMemberDisplayName, getGroupMuteRemainingMs, getGroupRole, isGroupMuted, formatMuteRemainingLabel, resolveGroupMemberKeyByName, type GroupAdminAction } from "@/lib/group-admin";
import { extractTextToolDirectiveText } from "@/lib/text-tool-protocol";
import { emitChatPluginEvent, getChatPluginHookBus, runChatPluginTransform } from "@/lib/chat-plugin-hooks";
import { CHAT_PLUGIN_TOAST_EVENT, getChatPluginRuntime } from "@/lib/chat-plugin-runtime";
import { ChatPluginSlot } from "@/components/chat/chat-plugin-slot";
import { addChatFavorite } from "@/lib/favorites-storage";
import "@/styles/imessage-composer-polish.css";
import "@/styles/chat-composer.css";
import { useChatComposerViewport } from "./use-chat-composer-viewport";
import { resolveChatUiStyle, resolveChatBeautyPreset } from "@/lib/chat-beauty-preset";
import { useChatAppearance } from "./use-chat-appearance";
import { useGlassContrast } from "./use-glass-contrast";
import { HeaderVideoIcon } from "./header-video-icon";
import { ChatUnreadPill } from "./chat-unread-pill";
import { IMessageTapbackBadge } from "./imessage-tapback-badge";
import { getQuotePreview } from "@/lib/chat-quote-preview";
import {
    createOrGetStorySession,
    hydrateStoryStorage,
    loadStorySessionsForOwner,
    replaceStoryMessages,
    saveStoryLaunchTarget,
    updateStorySession,
    type StoryMessage,
} from "@/lib/story-storage";

// ── Call system message detection ──────────────────────────
import {
    ACTIVE_USER_UPDATED_EVENT as CHAT_ACTIVE_USER_UPDATED_EVENT,
    getActiveChatActor as getRoomActiveChatActor,
    resolveDefaultUserIdForCharacter as resolveRoomDefaultUserIdForCharacter,
} from "@/lib/chat-scope-storage";
import {
    getDefaultBoundUserIdForAccountAlias as getRoomLockedLegacyUserId,
    resolveEffectiveUserAccountId as resolveRoomEffectiveUserAccountId,
} from "@/lib/account-storage";
import { loadUserIdentities as loadRoomUserIdentities } from "@/lib/settings-storage";
import { findChatAltAccount as findRoomChatAltAccount } from "@/lib/chat-alt-account-storage";
import {
    makeUserEntityId as makeRoomUserEntityId,
    parseEntityId as parseRoomEntityId,
    resolveOwnerUserEntityId as resolveRoomOwnerUserEntityId,
} from "@/lib/entity-id";
import type { TransferUserRecipient } from "./transfer-target-modal";
import type { GiftUserRecipient } from "./gift-picker-modal";
import { applyAiIntelProposal } from "@/lib/intel-engine";

// Call messages are stored with user/assistant role for correct prompt alternation,
// but should render as centered system notifications in the UI.
const CALL_SYS_RE = /\[我(?:向.+)?(?:发起了|挂断了|拒绝了|取消了)(?:群?(?:语音|视频)通话)/;
function stripForcedStoryPreview(text: string): string {
    return extractChatAutomation(text).text;
}
function isCallSysMsg(msg: ChatMessage): boolean {
    return CALL_SYS_RE.test(msg.content);
}
/** Returns the effective UI role: call messages render as "system" regardless of stored role */
const ACTION_MEDIA_TYPES = new Set(["poke", "accept_red_packet", "decline_red_packet", "accept_transfer", "decline_transfer", "accept_payment_request", "decline_payment_request", "accept_iou", "decline_iou", "forgive_iou", "group_admin_notice"]);
// 拍一拍/群管理通知/通话留痕渲染成灰色系统小字，没有 💭 面板入口——
// 状态栏/内心独白/状态值挂上去会被显示层吞掉，挂载时必须跳过它们
function canCarryFoldedPanel(part: { content?: string; mediaType?: ChatMessage["mediaType"] }): boolean {
    if (part.mediaType === "poke" || part.mediaType === "group_admin_notice") return false;
    return !CALL_SYS_RE.test(part.content || "");
}
function uiRole(msg: ChatMessage): string {
    if (msg.role === "system" || ACTION_MEDIA_TYPES.has(msg.mediaType || "")) return "system";
    if (isCallSysMsg(msg)) return "system";
    return msg.role;
}

function isChatRoomElementVisible(element: HTMLElement | null): boolean {
    if (!element || !element.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden";
}

function splitOfflineParagraphs(text: string): string[] {
    const normalized = text.replace(/\r\n?/g, "\n").trim();
    if (!normalized) return [];
    const splitPlainText = (value: string) => value
        .split(/\n\s*\n+/)
        .map(part => part.trim())
        .filter(Boolean);

    const parts: string[] = [];
    const fenceRx = /(^|\n)([ \t]*)(```|~~~)[^\n]*\n[\s\S]*?\n[ \t]*\3(?=\n|$)/g;
    let cursor = 0;
    let match: RegExpExecArray | null;

    while ((match = fenceRx.exec(normalized)) !== null) {
        const fenceStart = match.index + match[1].length;
        const before = normalized.slice(cursor, fenceStart);
        parts.push(...splitPlainText(before));

        const fencedBlock = normalized.slice(fenceStart, fenceRx.lastIndex).trim();
        if (fencedBlock) parts.push(fencedBlock);
        cursor = fenceRx.lastIndex;
    }

    parts.push(...splitPlainText(normalized.slice(cursor)));
    return parts;
}

function hasOfflineHtmlPreview(text: string): boolean {
    return splitOfflineParagraphs(text).some(part => isStandaloneHtmlPreviewContent(part));
}

const OfflineAssistantTextBlock = memo(function OfflineAssistantTextBlock({
    text,
    defaultExpanded,
}: {
    text: string;
    defaultExpanded: boolean;
}) {
    const paragraphs = useMemo(() => splitOfflineParagraphs(text), [text]);
    if (paragraphs.length <= 1) {
        return <BilingualTextBlock text={text} mode="markdown" defaultExpanded={defaultExpanded} htmlFrameVariant="offline" />;
    }
    return (
        <div className="chat-offline-paragraph-stack">
            {paragraphs.map((paragraph, index) => (
                <div className="chat-offline-paragraph" key={`${index}-${paragraph.slice(0, 16)}`}>
                    <BilingualTextBlock text={paragraph} mode="markdown" defaultExpanded={defaultExpanded} htmlFrameVariant="offline" />
                </div>
            ))}
        </div>
    );
});

const CHAT_VISUAL_MEDIA_TYPES = new Set([
    "sticker",
    "dice",
    "red_packet",
    "transfer",
    "payment_request",
    "iou",
    "gift",
    "contact_card",
    "image",
    "location",
    "music_share",
    "listening_invite",
    "xiaohongshu_note_share",
    "moment_share",
    "shop_product_share",
    "app_card",
    "audio",
    "video",
    "quote",
    "media_file",
]);

const WEIXIN_CLOUD_DELETE_TIMEOUT_MS = 15000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
        promise.then(
            value => {
                window.clearTimeout(timer);
                resolve(value);
            },
            error => {
                window.clearTimeout(timer);
                reject(error);
            },
        );
    });
}

function getWeixinCloudDeleteTargetCount(messages: ChatMessage[]): number {
    const targets = new Set<string>();
    for (const message of messages) {
        const sync = message.cloudSync;
        if (sync?.source !== "weixin-cloud") continue;
        if (!sync.botId || !sync.externalId) continue;
        targets.add(`${sync.botId}\u0000${sync.externalId}`);
    }
    return targets.size;
}

const CHAT_MEDIA_BUBBLE_TYPES = new Set([
    "sticker",
    "dice",
    "red_packet",
    "transfer",
    "payment_request",
    "iou",
    "gift",
    "contact_card",
    "image",
    "location",
    "music_share",
    "listening_invite",
    "xiaohongshu_note_share",
    "moment_share",
    "shop_product_share",
    "app_card",
    "media_file",
]);

const STANDALONE_CARD_BUBBLE_STYLE = {
    background: "transparent",
    border: "none",
    boxShadow: "none",
    backdropFilter: "none",
    WebkitBackdropFilter: "none",
    padding: 0,
    overflow: "visible",
} as const;

function getChatFlowVisibleContent(msg: ChatMessage, displayContent?: string): string {
    return normalizeTextBubbleContent(displayContent ?? msg.content);
}

function isChatVisualMedia(msg: ChatMessage): boolean {
    return !!msg.mediaType && CHAT_VISUAL_MEDIA_TYPES.has(msg.mediaType);
}
/** 思维链触发条的单行摘要：取首个非空行并剥离 markdown 标记（**、`、# 等），避免星号原样显示 */
function reasoningPreviewLine(text: string): string {
    for (const rawLine of text.split("\n")) {
        const line = rawLine
            .replace(/```+/g, "")
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/\*\*([^*]+)\*\*/g, "$1")
            .replace(/__([^_]+)__/g, "$1")
            .replace(/\*([^*]+)\*/g, "$1")
            .replace(/`([^`]+)`/g, "$1")
            .replace(/^\s*#{1,6}\s+/, "")
            .replace(/^\s*>\s+/, "")
            .replace(/^\s*[-*+]\s+/, "")
            .replace(/[*`]+/g, "")
            .trim();
        if (line) return line;
    }
    return "思考过程";
}

function isHiddenChatFlowMessage(msg: ChatMessage, displayContent?: string): boolean {
    if (msg.mediaType === "tool_result" || msg.mediaType === "tool_call") return true;
    return !isChatVisualMedia(msg)
        && !getChatFlowVisibleContent(msg, displayContent)
        && uiRole(msg) !== "system"
        && !msg.statusPanel
        && !msg.innerMonologue
        && !msg.reasoningText;
}

// ── Background generation tracking ──────────────────────────
const GENERATING_PREFIX = "chat-generating:";
const CHAT_BG_COMPLETE = "chat-bg-complete";
const CHAT_OFFLINE_MODE_PREFIX = "chat-offline-mode:";
const CHAT_THEATER_MODE_PREFIX = "chat-theater-mode:";
const GENERATING_LOCK_TTL_MS = 5 * 60 * 1000;
const OFFLINE_INITIAL_LOAD = 10;
const OFFLINE_LOAD_MORE_COUNT = 10;

type PendingNativeToolCall = {
    id: string;
    name: string;
};

type ActiveGenerationRun = {
    runId: string;
    controller: AbortController;
    pendingNativeToolCalls: PendingNativeToolCall[];
};

type GenerationRunGuard = {
    signal?: AbortSignal;
    isActive?: () => boolean;
};

type AssistantMessageDraft = Omit<ChatMessage, "id" | "createdAt" | "status"> & { status?: ChatMessage["status"] };

type ManagedGenerationOptions = {
    history: ChatMessage[];
    errorPrefix?: string;
    onDecline?: () => void | Promise<void>;
    /** 仅本次生成使用，不落为可见消息或聊天记录。 */
    retryInstruction?: string;
};

const activeGenerationRuns = new Map<string, ActiveGenerationRun>();
const activeOfflineGenerationRuns = new Map<string, Omit<ActiveGenerationRun, "pendingNativeToolCalls">>();

function generationLockKey(sessionId: string): string {
    return GENERATING_PREFIX + sessionId;
}

function setGenerationLock(sessionId: string): void {
    kvSet(generationLockKey(sessionId), JSON.stringify({ startedAt: Date.now() }));
}

function clearGenerationLock(sessionId: string): void {
    kvRemove(generationLockKey(sessionId));
}

function hasActiveGenerationLock(sessionId: string): boolean {
    const key = generationLockKey(sessionId);
    const raw = kvGet(key);
    if (!raw) return false;
    let startedAt = 0;
    try {
        const parsed = JSON.parse(raw);
        startedAt = Number(parsed?.startedAt) || 0;
    } catch {
        startedAt = 0;
    }
    if (!startedAt || Date.now() - startedAt > GENERATING_LOCK_TTL_MS) {
        kvRemove(key);
        return false;
    }
    return true;
}

function createGenerationRun(sessionId: string): ActiveGenerationRun {
    const existing = activeGenerationRuns.get(sessionId);
    existing?.controller.abort();
    const run: ActiveGenerationRun = {
        runId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        controller: new AbortController(),
        pendingNativeToolCalls: [],
    };
    activeGenerationRuns.set(sessionId, run);
    return run;
}

function isGenerationRunActive(sessionId: string, runId: string): boolean {
    const run = activeGenerationRuns.get(sessionId);
    return Boolean(run && run.runId === runId && !run.controller.signal.aborted);
}

function finishGenerationRun(sessionId: string, runId: string): boolean {
    const run = activeGenerationRuns.get(sessionId);
    if (!run || run.runId !== runId) return false;
    activeGenerationRuns.delete(sessionId);
    return true;
}

function trackNativeToolCalls(sessionId: string, runId: string, calls: PendingNativeToolCall[]): void {
    const run = activeGenerationRuns.get(sessionId);
    if (!run || run.runId !== runId) return;
    const existingIds = new Set(run.pendingNativeToolCalls.map(call => call.id));
    for (const call of calls) {
        if (call.id && !existingIds.has(call.id)) {
            run.pendingNativeToolCalls.push(call);
            existingIds.add(call.id);
        }
    }
}

function resolveNativeToolCall(sessionId: string, runId: string, toolCallId: string): void {
    const run = activeGenerationRuns.get(sessionId);
    if (!run || run.runId !== runId) return;
    run.pendingNativeToolCalls = run.pendingNativeToolCalls.filter(call => call.id !== toolCallId);
}

function cancelGenerationRun(sessionId: string): ActiveGenerationRun | null {
    const run = activeGenerationRuns.get(sessionId);
    if (!run) return null;
    run.controller.abort();
    activeGenerationRuns.delete(sessionId);
    return run;
}

function isAbortLikeError(error: unknown): boolean {
    if (!error) return false;
    if (error instanceof DOMException && error.name === "AbortError") return true;
    if (error instanceof Error) {
        return error.name === "AbortError" || /aborted|abort/i.test(error.message);
    }
    return false;
}

function throwIfGenerationStopped(guard?: GenerationRunGuard): void {
    throwIfAborted(guard?.signal);
    if (guard?.isActive && !guard.isActive()) {
        throw new DOMException("Aborted", "AbortError");
    }
}

function createOfflineGenerationRun(sessionId: string): Omit<ActiveGenerationRun, "pendingNativeToolCalls"> {
    const existing = activeOfflineGenerationRuns.get(sessionId);
    existing?.controller.abort();
    const run = {
        runId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        controller: new AbortController(),
    };
    activeOfflineGenerationRuns.set(sessionId, run);
    return run;
}

function isOfflineGenerationRunActive(sessionId: string, runId: string): boolean {
    const run = activeOfflineGenerationRuns.get(sessionId);
    return Boolean(run && run.runId === runId && !run.controller.signal.aborted);
}

function finishOfflineGenerationRun(sessionId: string, runId: string): boolean {
    const run = activeOfflineGenerationRuns.get(sessionId);
    if (!run || run.runId !== runId) return false;
    activeOfflineGenerationRuns.delete(sessionId);
    return true;
}

function cancelOfflineGenerationRun(sessionId: string): boolean {
    const run = activeOfflineGenerationRuns.get(sessionId);
    if (!run) return false;
    run.controller.abort();
    activeOfflineGenerationRuns.delete(sessionId);
    return true;
}

// ── Rich media reprocessing on mount ──────────────────────────

const TIME_GAP = 1 * 60 * 1000;

function shouldShowTimestamp(currentMsg: string, prevMsg: string | null): boolean {
    if (!prevMsg) return true; // First message always shows time
    return new Date(currentMsg).getTime() - new Date(prevMsg).getTime() > TIME_GAP;
}

type ChatRoomProps = {
    inspection?: ReverseChatControl;
    session: ChatSession;
    onBack: () => void;
    /** 会话在设置页被删除后回调：由外层卸载本聊天室并回到列表 */
    onDeleted?: () => void;
    /** Embedded callers can observe user-sent rich messages without duplicating chat logic. */
    onUserMessageSent?: (message: ChatMessage) => void;
    contactCallRequest?: { id: string; type: "voice" | "video" };
    onContactCallHandled?: () => void;
};

type OfflineActionTarget = {
    turnId: string;
    role: "user" | "assistant";
};

type ContextMenuAnchor = {
    x: number;
    y: number;
};

type RenderChatMessage = ChatMessage & {
    displayProjected?: boolean;
    displaySourceId?: string;
};

type ScrollAnchorSnapshot = {
    messageId: string;
    offsetDelta: number;
};

type PendingMessageJump = {
    messageId: string;
    fallbackMessageId?: string;
};

const TRANSIENT_MESSAGE_PREFIX = "ui-transient-";
type RichModalKind = "photo" | "text_photo" | "red_packet" | "transfer" | "iou" | "location" | "transfer_target" | "voice_msg" | "gift" | "system_instruction";
type ChatTextInputHandle = {
    appendText: (text: string, options?: { focus?: boolean }) => void;
    clear: () => void;
};
type OfflineTextInputHandle = {
    clear: () => void;
    setText: (text: string) => void;
    restoreIfEmpty: (text: string) => void;
};

function isTransientMessage(msg: Pick<ChatMessage, "id"> | string): boolean {
    return (typeof msg === "string" ? msg : msg.id).startsWith(TRANSIENT_MESSAGE_PREFIX);
}

function copyTextToClipboard(text: string): void {
    const fallbackCopy = () => {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        try { document.execCommand("copy"); } catch {}
        document.body.removeChild(ta);
    };
    if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).catch(fallbackCopy);
    } else {
        fallbackCopy();
    }
}

function MemoryWriteRequestCard({
    msg,
    onApprove,
    onIgnore,
}: {
    msg: ChatMessage;
    onApprove: (msg: ChatMessage) => void | Promise<void>;
    onIgnore: (msg: ChatMessage) => void;
}) {
    const status = msg.mediaData?.memoryRequestStatus || "pending";
    const content = msg.mediaData?.memoryContent || msg.content;
    const reason = msg.mediaData?.memoryReason;
    const importance = msg.mediaData?.memoryImportance;
    const statusText = status === "approved" ? "已写入长期记忆" : status === "ignored" ? "已忽略本次写入" : "等待你确认";

    return (
        <div className="w-[280px] rounded-2xl border border-[var(--c-border)] bg-[var(--c-card)]/95 backdrop-blur px-4 py-3 flex flex-col gap-3 ui-bubble-shadow">
            <div className="flex items-center justify-between gap-3">
                <span className="menu-label">对方想记住这件事</span>
                <span className="menu-desc !mt-0 shrink-0">{statusText}</span>
            </div>
            <div className="rounded-xl bg-[var(--c-input)]/70 px-3 py-2">
                <p className="menu-desc !mt-0 leading-6 whitespace-pre-wrap">{content}</p>
            </div>
            {(reason || typeof importance === "number") && (
                <div className="flex flex-col gap-1">
                    {reason && <span className="menu-desc !mt-0">原因：{reason}</span>}
                    {typeof importance === "number" && <span className="menu-desc !mt-0">重要性：{importance.toFixed(2)}</span>}
                </div>
            )}
            {status === "pending" ? (
                <div className="flex gap-2">
                    <button onClick={() => void onApprove(msg)} className="ui-btn ui-btn-primary flex-1">确认写入</button>
                    <button onClick={() => onIgnore(msg)} className="ui-btn ui-btn-outline flex-1">忽略</button>
                </div>
            ) : null}
        </div>
    );
}

function SystemInstructionCard({ content }: { content: string }) {
    return (
        <>
            <div className="chat-system-instruction-head">
                <span className="chat-system-instruction-title">系统指令</span>
            </div>
            <div className="chat-system-instruction-body">{content}</div>
        </>
    );
}

type CustomChatPlusPresentation = "panel" | "modal" | "fullscreen" | "none";

type ActiveCustomChatPlus = {
    app: InstalledCustomApp;
    action: RegisteredCustomAppChatPlusAction;
    presentation: Exclude<CustomChatPlusPresentation, "fullscreen">;
    launchContext: Record<string, unknown>;
};

function getCustomChatPlusPresentation(action: RegisteredCustomAppChatPlusAction): CustomChatPlusPresentation {
    if (action.presentation === "fullscreen" || action.presentation === "app") return "fullscreen";
    if (action.presentation === "modal") return "modal";
    if (action.presentation === "none") return "none";
    return "panel";
}

function normalizeCustomPanelHeight(value: unknown): string | undefined {
    const text = String(value ?? "").trim();
    if (!text) return undefined;
    if (/^\d{2,3}$/.test(text)) return `${Math.max(220, Math.min(680, Number(text)))}px`;
    if (/^\d{2,3}px$/.test(text)) return text;
    if (/^\d{2,3}vh$/.test(text)) return text;
    if (/^calc\([^)]+\)$/.test(text)) return text;
    return undefined;
}

const ChatTextInputBar = memo(forwardRef<ChatTextInputHandle, {
    characterName: string;
    characterId: string;
    stickerCharacterIds?: string[];
    isGroup: boolean;
    isUserPeer?: boolean;
    isSpectator: boolean;
    muteUntilMs: number;
    isGenerating: boolean;
    theaterMode: boolean;
    enterToSendEnabled: boolean;
    storyEntryEnabled: boolean;
    quotingMessage: ChatMessage | null;
    showEmojiPanel: boolean;
    showStickerPanel: boolean;
    showPlusMenu: boolean;
    customPlusActions: RegisteredCustomAppChatPlusAction[];
    onClearQuote: () => void;
    onToggleOfflineMode: () => void;
    onClosePanels: () => void;
    onToggleEmojiPanel: () => void;
    onToggleStickerPanel: () => void;
    onTogglePlusMenu: () => void;
    onToggleTheaterMode: () => void;
    onCloseTheaterMode: () => void;
    onOpenRichModal: (modal: RichModalKind) => void;
    onOpenCustomPlusAction: (action: RegisteredCustomAppChatPlusAction) => void;
    onStartVideoCall: () => void;
    onStartVoiceCall: () => void;
    onReversePhone: () => void;
    onSendText: (text: string, options?: { autoReply?: boolean }) => boolean;
    onStopGeneration: () => void;
    onTriggerAIResponse: () => void;
	onSendSticker: (name: string, url?: string) => void;
    isIMessage?: boolean;
}>(function ChatTextInputBar({
    characterName,
    characterId,
    stickerCharacterIds,
    isGroup,
    isUserPeer,
    isSpectator,
    muteUntilMs,
    isGenerating,
    theaterMode,
    enterToSendEnabled,
    storyEntryEnabled,
    quotingMessage,
    showEmojiPanel,
    showStickerPanel,
    showPlusMenu,
    customPlusActions,
    onClearQuote,
    onToggleOfflineMode,
    onClosePanels,
    onToggleEmojiPanel,
    onToggleStickerPanel,
    onTogglePlusMenu,
    onToggleTheaterMode,
    onCloseTheaterMode,
    onOpenRichModal,
    onOpenCustomPlusAction,
    onStartVideoCall,
    onStartVoiceCall,
    onReversePhone,
    onSendText,
    onStopGeneration,
    onTriggerAIResponse,
    onSendSticker,
    isIMessage,
}, ref) {
    const [inputText, setInputText] = useState("");
    const composerRef = useRef<HTMLDivElement | null>(null);
    useChatComposerViewport(composerRef, isIMessage === true);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    // 表情包搜索联想：ESC/失焦置 true 隐藏，输入变化重新开启
    const [suggestClosed, setSuggestClosed] = useState(false);
    // 围观群/被禁言：输入与富媒体入口全部锁定，只留线下切换和生成按钮
    const [muteNowTick, setMuteNowTick] = useState(() => Date.now());
    useEffect(() => {
        if (!muteUntilMs || muteUntilMs <= Date.now()) return;
        const timer = window.setInterval(() => setMuteNowTick(Date.now()), 30000);
        return () => window.clearInterval(timer);
    }, [muteUntilMs]);
    const muteRemainingMs = muteUntilMs > muteNowTick ? muteUntilMs - muteNowTick : 0;
    const inputLocked = isSpectator || muteRemainingMs > 0;

    const resetTextareaHeight = () => {
        if (textareaRef.current) textareaRef.current.style.height = "auto";
    };

    const appendText = useCallback((text: string, options?: { focus?: boolean }) => {
        setInputText(prev => prev + text);
        requestAnimationFrame(() => {
            const ta = textareaRef.current;
            if (!ta) return;
            ta.style.height = "auto";
            ta.style.height = Math.min(ta.scrollHeight, isIMessage ? 72 : 120) + "px";
            if (options?.focus !== false) ta.focus();
        });
    }, [isIMessage]);

    useImperativeHandle(ref, () => ({
        appendText,
        clear: () => {
            setInputText("");
            resetTextareaHeight();
        },
    }), [appendText]);

    const handleSubmit = () => {
        if (inputLocked) return;
        if (isGenerating) {
            onStopGeneration();
            return;
        }
        const trimmed = inputText.trim();
        if (!trimmed) return;
        if (!onSendText(trimmed)) return;
        setInputText("");
        resetTextareaHeight();
        onClosePanels();
    };

    const panelOpen = showEmojiPanel || showStickerPanel || showPlusMenu;
    const suggestCharacterIds = useMemo(
        () => (isGroup ? (stickerCharacterIds || []) : characterId ? [characterId] : []),
        [isGroup, stickerCharacterIds, characterId],
    );
    const suggestEnabled = !inputLocked && !panelOpen && !suggestClosed && inputText.trim().length > 0;
    const plusMenuItems = [
        ...(isIMessage && !isUserPeer ? [{icon:<MessageCircle size={22}/>, label:storyEntryEnabled ? "剧情入口" : "线下模式", onClick:onToggleOfflineMode}] : []),
        ...(!isGroup && !isUserPeer ? [{ icon: <PhoneCall size={22} />, label: "他来查岗", onClick: onReversePhone }] : []),
        { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" /></svg>, label: "照片墙", onClick: () => onOpenRichModal("photo") },
        { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2" /><line x1="7" y1="8" x2="17" y2="8" /><line x1="7" y1="12" x2="14" y2="12" /><line x1="7" y1="16" x2="11" y2="16" /></svg>, label: "文字图片", onClick: () => onOpenRichModal("text_photo") },
        ...(!isUserPeer ? [
            { icon: <AlertCircle size={22} strokeWidth={1.5} color="var(--c-text)" />, label: "系统指令", onClick: () => onOpenRichModal("system_instruction") },
            { icon: <Clapperboard size={22} strokeWidth={1.5} color={theaterMode ? "var(--c-icon-active)" : "var(--c-text)"} />, label: "番外指令模式", active: theaterMode, onClick: onToggleTheaterMode },
            { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M23 7l-7 5 7 5V7z" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>, label: "视频通话", onClick: onStartVideoCall },
            { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><line x1="12" y1="19" x2="12" y2="22" /></svg>, label: "语音通话", onClick: onStartVoiceCall },
        ] : []),
        { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="5" width="20" height="14" rx="2" /><line x1="2" y1="10" x2="22" y2="10" /></svg>, label: "红包", onClick: () => onOpenRichModal("red_packet") },
        { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><text x="12" y="16" textAnchor="middle" fontSize="12" fill="var(--c-text)" stroke="none">¥</text></svg>, label: "转账", onClick: () => onOpenRichModal(isGroup ? "transfer_target" : "transfer") },
        ...(!isGroup ? [{ icon: <FileSignature size={22} strokeWidth={1.5} color="var(--c-text)" />, label: "借条", onClick: () => onOpenRichModal("iou") }] : []),
        { icon: <Gift size={22} strokeWidth={1.5} color="var(--c-text)" />, label: "礼物", onClick: () => onOpenRichModal("gift") },
        { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6" /><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" /></svg>, label: "一起听", onClick: () => onOpenRichModal("listening" as any) },
        { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" /><circle cx="12" cy="10" r="3" /></svg>, label: "位置", onClick: () => onOpenRichModal("location") },
        { icon: <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="var(--c-text)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path d="M19 10v2a7 7 0 0 1-14 0v-2" /><line x1="12" y1="19" x2="12" y2="22" /><line x1="8" y1="22" x2="16" y2="22" /></svg>, label: "语音条", onClick: () => onOpenRichModal("voice_msg") },
        ...customPlusActions.map(action => ({
            icon: action.appIconDataUrl
                ? <span className="chat-plus-custom-app-icon" style={{ backgroundImage: `url(${action.appIconDataUrl})` }} aria-hidden="true" />
                : <Blocks size={22} strokeWidth={1.5} color="var(--c-text)" />,
            label: action.label,
            onClick: () => onOpenCustomPlusAction(action),
        })),
    ];

    const showSend = Boolean(inputText.trim()) || isGenerating;
    const Entry = isIMessage ? "div" : Fragment;
    const Panels = isIMessage ? "section" : Fragment;
    return (
        <div
            ref={composerRef}
            data-compact-composer={isIMessage ? "" : undefined}
            data-panel-open={showPlusMenu || showEmojiPanel || showStickerPanel || undefined}
            className="chat-input-bar chat-room-main-pane flex flex-col"
            data-ui="input"
            {...(isIMessage ? { "data-imessage-private": "" } : {})}
            {...(isIMessage && inputText.trim() ? { "data-has-text": "" } : {})}
            {...(isIMessage && showSend ? { "data-show-send": "" } : {})}
        >
            {theaterMode && (
                <div className="chat-theater-mode-strip" role="status">
                    <span className="chat-theater-mode-icon" aria-hidden="true">
                        <Clapperboard size={16} strokeWidth={1.8} />
                    </span>
                    <span className="chat-theater-mode-title">番外指令模式</span>
                    <button
                        type="button"
                        className="chat-theater-mode-close"
                        onClick={onCloseTheaterMode}
                        aria-label="关闭番外指令模式"
                        title="关闭番外指令模式"
                    >
                        <X size={14} strokeWidth={2} />
                    </button>
                </div>
            )}
            {quotingMessage && (
                <div className="chat-quote-bar">
                    <div className="flex-1 ts-12 text-[var(--c-icon)] overflow-hidden text-ellipsis whitespace-nowrap">
                        引用 {quotingMessage.role === "user" ? "你" : characterName}: {getQuotePreview(quotingMessage)}
                    </div>
                    <button onClick={onClearQuote} className="ui-bare-btn text-[var(--c-icon)] ts-16 leading-none p-[2px]">✕</button>
                </div>
            )}

            {suggestEnabled && (
                <StickerSearchSuggest
                    query={inputText}
                    characterIds={suggestCharacterIds}
                    onSend={(name, url) => {
                        onSendSticker(name, url);
                        setInputText("");
                        resetTextareaHeight();
                    }}
                    onClose={() => setSuggestClosed(true)}
                />
            )}
            <Entry {...(isIMessage ? {className:"chat-composer-entry"} : {})}>
            <textarea
                ref={textareaRef}
                rows={1}
                value={inputText}
                onChange={e => {
                    setInputText(e.target.value);
                    setSuggestClosed(false);
                    e.target.style.height = "auto";
                    e.target.style.height = Math.min(e.target.scrollHeight, isIMessage ? 72 : 120) + "px";
                }}
                onFocus={(e) => {
                    if (panelOpen) {
                        e.target.blur();
                        onClosePanels();
                        const target = e.target as HTMLTextAreaElement;
                        requestAnimationFrame(() => requestAnimationFrame(() => target.focus()));
                    }
                    setSuggestClosed(false);
                }}
                onBlur={() => setSuggestClosed(true)}
                onKeyDown={e => {
                    if (e.key === "Escape") {
                        setSuggestClosed(true);
                        return;
                    }
                    if (shouldSendChatInputOnEnter(e, enterToSendEnabled)) {
                        e.preventDefault();
                        handleSubmit();
                    }
                }}
                enterKeyHint={enterToSendEnabled ? "send" : "enter"}
                className="chat-input-textarea"
                disabled={inputLocked}
                placeholder={inputLocked
                    ? (isSpectator ? "围观中，你不在这个群里" : `禁言中，剩余${Math.ceil(muteRemainingMs / 60000)}分钟`)
                    : (theaterMode ? "写下番外指令..." : (isIMessage ? "iMessage 信息" : undefined))}
            />

            <div className="chat-input-actions">
                {!isUserPeer && (
                    <button
                        onClick={onToggleOfflineMode}
                        className={`ui-bare-btn text-[var(--c-text)] ${isIMessage ? "chat-offline-toggle" : ""}`}
                        aria-label={storyEntryEnabled ? "剧情入口" : "线下模式"}
                        title={storyEntryEnabled ? "剧情入口" : "线下模式"}
                    >
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M21 10c0 7-9 13-9 13S3 17 3 10a9 9 0 0 1 18 0Z" />
                            <circle cx="12" cy="10" r="3" />
                        </svg>
                    </button>
                )}
                <button onClick={onToggleEmojiPanel} disabled={inputLocked} className={`ui-bare-btn text-[var(--c-text)] ${isIMessage ? "chat-emoji-toggle" : ""}`} style={inputLocked ? { opacity: 0.35 } : undefined}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M8 14s1.5 2 4 2 4-2 4-2" /><line x1="9" y1="9" x2="9.01" y2="9" /><line x1="15" y1="9" x2="15.01" y2="9" /></svg>
                </button>
                <button onClick={onToggleStickerPanel} disabled={inputLocked} className={`ui-bare-btn text-[var(--c-text)] ${isIMessage ? "chat-sticker-toggle" : ""}`} style={inputLocked ? { opacity: 0.35 } : undefined}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M15.5 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8.5L15.5 3Z" /><polyline points="14 3 14 8 21 8" /><path d="M8 13h0" /><path d="M16 13h0" /><path d="M10 17c.5.3 1.2.5 2 .5s1.5-.2 2-.5" /></svg>
                </button>
                <button onClick={onTogglePlusMenu} disabled={inputLocked} aria-label="聊天功能"
                    aria-expanded={panelOpen} className={`ui-bare-btn text-[var(--c-text)] ${isIMessage ? "chat-plus-toggle" : ""}`} style={inputLocked ? { opacity: 0.35 } : undefined}>
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="16" /><line x1="8" y1="12" x2="16" y2="12" /></svg>
                </button>
                {!isIMessage || showSend ? (
                    <button
                        onClick={handleSubmit}
                        onMouseDown={e => {
                            if (!inputText.trim()) e.preventDefault();
                        }}
                        disabled={!isGenerating && (inputLocked || !inputText.trim())}
                        style={inputLocked && !isGenerating ? { opacity: 0.35 } : undefined}
                        className={`ui-bare-btn text-[var(--c-text)] ${isIMessage ? "chat-send-btn" : ""}`}
                        aria-label={isGenerating ? "停止本轮生成" : "发送"}
                        title={isGenerating ? "停止本轮生成" : "发送"}
                        {...(isGenerating ? { "data-generating": "" } : {})}
                    >
                        {isGenerating ? (
                            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <circle cx="12" cy="12" r="10" />
                                <rect x="9" y="9" width="6" height="6" rx="1" />
                            </svg>
                        ) : (
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><line x1="22" y1="2" x2="11" y2="13" /><polygon points="22 2 15 22 11 13 2 9 22 2" /></svg>
                        )}
                    </button>
                ) : (
                    <button
                        type="button"
                        className="ui-bare-btn text-[var(--c-text)] chat-voice-message-btn"
                        onClick={() => onOpenRichModal("voice_msg")}
                        disabled={inputLocked}
                        aria-label="语音消息"
                        title="语音消息"
                    >
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path fill="currentColor" fillRule="evenodd" clipRule="evenodd" d="M12 3.25a.75.75 0 0 1 .75.75v16a.75.75 0 0 1-1.5 0V4a.75.75 0 0 1 .75-.75m-4 3a.75.75 0 0 1 .75.75v10a.75.75 0 0 1-1.5 0V7A.75.75 0 0 1 8 6.25m8 0a.75.75 0 0 1 .75.75v10a.75.75 0 0 1-1.5 0V7a.75.75 0 0 1 .75-.75m-12 4a.75.75 0 0 1 .75.75v2a.75.75 0 0 1-1.5 0v-2a.75.75 0 0 1 .75-.75m16 0a.75.75 0 0 1 .75.75v2a.75.75 0 0 1-1.5 0v-2a.75.75 0 0 1 .75-.75" />
                        </svg>
                    </button>
                )}
                {!isGenerating && !isUserPeer && (
                    <button
                        className={`ui-bare-btn text-[var(--c-text)] ${isIMessage ? "chat-ai-reply-btn" : ""}`}
                        title={!inputLocked && inputText.trim() ? "发送输入框内容并触发回复" : "触发 AI 主动回复"}
                        onClick={() => {
                            const trimmed = inputText.trim();
                            if (!inputLocked && trimmed) {
                                if (!onSendText(trimmed, { autoReply: true })) return;
                                setInputText("");
                                resetTextareaHeight();
                            } else {
                                onTriggerAIResponse();
                            }
                            onClosePanels();
                        }}
                    >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.582a.5.5 0 0 1 0 .963L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
                            <path d="M20 3v4" /><path d="M22 5h-4" />
                        </svg>
                    </button>
                )}
            </div>

            </Entry>
            {(showPlusMenu || showEmojiPanel || showStickerPanel) && <Panels {...(isIMessage ? {className:"chat-composer-panels", "aria-label":"聊天功能面板"} : {})}>
                {isIMessage && <nav className="chat-composer-tabs" aria-label="功能分类">
                    <button type="button" aria-pressed={showPlusMenu} onClick={() => {if (!showPlusMenu) onTogglePlusMenu();}}>功能</button>
                    <button type="button" aria-pressed={showEmojiPanel} onClick={() => {if (!showEmojiPanel) onToggleEmojiPanel();}}>表情</button>
                    <button type="button" aria-pressed={showStickerPanel} onClick={() => {if (!showStickerPanel) onToggleStickerPanel();}}>贴纸</button>
                    <button type="button" className="chat-composer-close" onClick={onClosePanels} aria-label="收起功能面板">收起</button>
                </nav>}
            {isIMessage && showPlusMenu && <ChatPluginSlot name="chat.inputToolbar" slotProps={{ isGroup }} className="chat-plugin-input-toolbar" />}
            {showPlusMenu && (
                <div className="chat-plus-menu">
                    {plusMenuItems.map((item, i) => (
                        <button type="button" key={`${item.label}-${i}`} onClick={item.onClick} aria-label={item.label} title={item.label} className="chat-plus-menu-item flex flex-col items-center gap-1.5 cursor-pointer" {...(item.active ? { "data-active": "" } : {})}>
                            <div className="chat-plus-icon-box">
                                {item.icon}
                            </div>
                            <span className="chat-plus-menu-label ts-11 text-[var(--c-text)]">{item.label}</span>
                        </button>
                    ))}
                </div>
            )}

            {!isIMessage && showPlusMenu && <ChatPluginSlot name="chat.inputToolbar" slotProps={{ isGroup }} className="chat-plugin-input-toolbar" />}
            {showEmojiPanel && (
                <div className="chat-emoji-panel-wrap">
                    <EmojiPanel
                        onSelect={(emoji) => appendText(emoji, { focus: false })}
                        onEffectSend={(text) => {
                            if (inputLocked || isGenerating) return;
                            onSendText(text);
                            onClosePanels();
                        }}
                    />
                </div>
            )}

            {showStickerPanel && (
                <div className="chat-sticker-panel">
                    <StickerPanel
                        onSend={onSendSticker}
                        characterId={characterId}
                        characterIds={stickerCharacterIds}
                    />
                </div>
            )}
            </Panels>}

        </div>
    );
}));

const OfflineTextInputBar = memo(forwardRef<OfflineTextInputHandle, {
    isOfflineGenerating: boolean;
    isSpectator: boolean;
    showEmojiPanel: boolean;
    enterToSendEnabled: boolean;
    onToggleOfflineMode: () => void;
    onCloseEmojiPanel: () => void;
    onToggleEmojiPanel: () => void;
    onSendText: (text: string) => boolean;
    onStopGeneration: () => void;
}>(function OfflineTextInputBar({
    isOfflineGenerating,
    isSpectator,
    showEmojiPanel,
    enterToSendEnabled,
    onToggleOfflineMode,
    onCloseEmojiPanel,
    onToggleEmojiPanel,
    onSendText,
    onStopGeneration,
}, ref) {
    const [inputText, setInputText] = useState("");
    const inputTextRef = useRef("");
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);

    const resetTextareaHeight = () => {
        if (textareaRef.current) textareaRef.current.style.height = "auto";
    };

    const resizeTextarea = useCallback(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.style.height = "auto";
        ta.style.height = Math.min(ta.scrollHeight, 120) + "px";
    }, []);

    const setTextAndResize = useCallback((text: string) => {
        inputTextRef.current = text;
        setInputText(text);
        requestAnimationFrame(resizeTextarea);
    }, [resizeTextarea]);

    const appendText = useCallback((text: string, options?: { focus?: boolean }) => {
        const nextText = inputTextRef.current + text;
        inputTextRef.current = nextText;
        setInputText(nextText);
        requestAnimationFrame(() => {
            resizeTextarea();
            if (options?.focus !== false) textareaRef.current?.focus();
        });
    }, [resizeTextarea]);

    useImperativeHandle(ref, () => ({
        clear: () => {
            inputTextRef.current = "";
            setInputText("");
            resetTextareaHeight();
        },
        setText: setTextAndResize,
        restoreIfEmpty: (text: string) => {
            if (inputTextRef.current.trim()) return;
            setTextAndResize(text);
        },
    }), [setTextAndResize]);

    const handleSubmit = () => {
        if (isOfflineGenerating) {
            onSendText(inputTextRef.current);
            return;
        }
        const trimmed = inputTextRef.current.trim();
        if (!trimmed && !isSpectator) return;
        if (!onSendText(trimmed)) return;
        inputTextRef.current = "";
        setInputText("");
        resetTextareaHeight();
    };

    return (
        <div className="chat-input-bar chat-room-main-pane flex flex-col" data-ui="input">
            <textarea
                ref={textareaRef}
                rows={1}
                value={inputText}
                onChange={e => {
                    inputTextRef.current = e.target.value;
                    setInputText(e.target.value);
                    e.target.style.height = "auto";
                    e.target.style.height = Math.min(e.target.scrollHeight, 120) + "px";
                }}
                onFocus={(e) => {
                    if (showEmojiPanel) {
                        e.target.blur();
                        onCloseEmojiPanel();
                        const target = e.target as HTMLTextAreaElement;
                        requestAnimationFrame(() => requestAnimationFrame(() => target.focus()));
                    }
                }}
                onKeyDown={e => {
                    if (shouldSendChatInputOnEnter(e, enterToSendEnabled)) {
                        e.preventDefault();
                        handleSubmit();
                    }
                }}
                enterKeyHint={enterToSendEnabled ? "send" : "enter"}
                className="chat-input-textarea"
                disabled={isSpectator}
                placeholder={isSpectator ? "围观中，点右侧按钮推进他们的线下互动" : undefined}
            />
            <div className="chat-input-actions">
                <button
                    type="button"
                    onClick={onToggleOfflineMode}
                    disabled={isOfflineGenerating}
                    className="ui-bare-btn text-[var(--c-text)]"
                    aria-label="返回线上模式"
                    title="返回线上模式"
                >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" />
                        <path d="M8 9h8" />
                        <path d="M8 13h5" />
                    </svg>
                </button>
                <button
                    onClick={onToggleEmojiPanel}
                    disabled={isSpectator}
                    className="ui-bare-btn text-[var(--c-text)]"
                    style={isSpectator ? { opacity: 0.35 } : undefined}
                    aria-label="表情"
                    title="表情"
                >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M8 14s1.5 2 4 2 4-2 4-2" /><line x1="9" y1="9" x2="9.01" y2="9" /><line x1="15" y1="9" x2="15.01" y2="9" /></svg>
                </button>
                <button
                    type="button"
                    onClick={() => { if (isOfflineGenerating) onStopGeneration(); else handleSubmit(); }}
                    disabled={!isOfflineGenerating && !isSpectator && !inputText.trim()}
                    className="ui-bare-btn text-[var(--c-text)]"
                    aria-label={isOfflineGenerating ? "停止线下生成" : "发送"}
                    title={isOfflineGenerating ? "停止线下生成" : "发送"}
                >
                    {isOfflineGenerating ? (
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="12" cy="12" r="10" />
                            <rect x="9" y="9" width="6" height="6" rx="1" />
                        </svg>
                    ) : (
                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><line x1="22" y1="2" x2="11" y2="13" /><polygon points="22 2 15 22 11 13 2 9 22 2" /></svg>
                    )}
                </button>
            </div>
            {showEmojiPanel && (
                <EmojiPanel onSelect={(emoji) => appendText(emoji, { focus: false })} />
            )}
        </div>
    );
}));

export function ChatRoom({ session, onBack, onDeleted, onUserMessageSent, contactCallRequest, onContactCallHandled, inspection }: ChatRoomProps) {
    const [reversePhone, setReversePhone] = useState<{ resumeId?: string; autoContinue?: boolean; replayId?: string; openHistory?: boolean } | null>(null);
    const [reverseInvitation, setReverseInvitation] = useState<{ resumeId?: string } | null>(null);
    useEffect(() => {
        if (inspection) return;
        const open = (event: Event) => {
            const detail = (event as CustomEvent<{ sessionId?: string; resumeId?: string; replay?: boolean }>).detail;
            if (detail?.sessionId && detail.sessionId !== session.id) return;
            const record = detail?.resumeId ? loadReverseSession(detail.resumeId, false) : null;
            if (!record) {
                setReversePhone({ openHistory: true });
                return;
            }
            const belongsToChat = record.inviteSessionId === session.id || (!session.isGroup && record.characterId === session.contactId);
            if (!belongsToChat) {
                setReversePhone({ openHistory: true });
                return;
            }
            if (detail?.replay || record.origin === "stealth" || record.status === "completed") {
                setReversePhone({ resumeId: record.id, replayId: record.id, openHistory: true });
            } else if (record.accepted === true) {
                setReversePhone({ resumeId: record.id });
            } else if (record.status !== "stopped" && record.accepted !== false) {
                setReverseInvitation({ resumeId: record.id });
            } else {
                setReversePhone({ resumeId: record.id, openHistory: true });
            }
        };
        window.addEventListener(REVERSE_OPEN_EVENT, open);
        return () => window.removeEventListener(REVERSE_OPEN_EVENT, open);
    }, [session.id, session.isGroup, session.contactId, !!inspection]);
    const [liveCSS, setLiveCSS] = useState(session.customCSS || "");
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [transientMessages, setTransientMessages] = useState<ChatMessage[]>([]);
    const [stickerReady, setStickerReady] = useState(false);
    const isUserPeerSession = !session.isGroup && session.peerKind === "user";
    const [activeUserRevision, setActiveUserRevision] = useState(0);
    const [character, setCharacter] = useState<Character | null>(() => {
        if (!session.isGroup && session.peerKind === "user") return null;
        const chars = loadCharacters();
        return chars.find(c => c.id === session.contactId) || null;
    });
    const [showMusicPanel, setShowMusicPanel] = useState(false);
    const [isGenerating, setIsGenerating] = useState(false);
    const [offlineMode, setOfflineMode] = useState(false);
    const [theaterMode, setTheaterMode] = useState(() => kvGet(CHAT_THEATER_MODE_PREFIX + session.id) === "1");
    const [offlineTurns, setOfflineTurns] = useState<ChatOfflineTurn[]>([]);
    const [offlineVisibleCount, setOfflineVisibleCount] = useState(OFFLINE_INITIAL_LOAD);
    const [pendingOfflineUserText, setPendingOfflineUserText] = useState("");
    const [isOfflineGenerating, setIsOfflineGenerating] = useState(false);
    // 低内存保护模式开关（默认开启）：限制 DOM 封顶、流式节流、生成期关闭毛玻璃
    const [lowMemoryProtection, setLowMemoryProtection] = useState(() => isLowMemoryProtectionEnabled());
    // 线上流式生成预览已抽离到独立外部 store（ChatStreamPreview），避免每 16ms 带动 ChatRoom 整页重绘
    const [offlineStreamPreview, setOfflineStreamPreview] = useState<null | { content: string; summary: string }>(null);
    const streamAccumRef = useRef("");
    const offlineStreamAccumRef = useRef("");
    // 群聊/单聊流式预览解析的 rAF 合并帧（限频：一帧最多解析一次全文）
    const streamParseFrameRef = useRef(0);
    // 群聊流式解析的 100ms 节流定时器（将 parseGroupChatResponse + cleanStreamText + followStreamScroll 前置节流，避免每 16ms 帧空转）
    const groupStreamThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastGroupStreamParseAtRef = useRef(0);
    // 线下模式流式预览解析的 rAF 合并帧（独立于线上，避免互相干扰）
    const offlineStreamFrameRef = useRef(0);
    const [activeOfflineTarget, setActiveOfflineTarget] = useState<OfflineActionTarget | null>(null);
    const [editingOfflineTarget, setEditingOfflineTarget] = useState<OfflineActionTarget | null>(null);
    const [editingOfflineContent, setEditingOfflineContent] = useState("");
    const [regexRevision, setRegexRevision] = useState(0);
    const [globalThinkingEnabled, setGlobalThinkingEnabled] = useState(() => loadChatAppSettings().globalChineseThinkingPromptEnabled === true);
    useEffect(() => {
        const sync = () => setGlobalThinkingEnabled(loadChatAppSettings().globalChineseThinkingPromptEnabled === true);
        window.addEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, sync);
        return () => window.removeEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, sync);
    }, []);
    // Whether there are unsent user messages waiting for AI generation
    const [pendingGenerate, setPendingGenerate] = useState(false);
    // 生成期间又来了一次回复请求（如拉黑/解除拉黑事件）且被判定为忙碌丢弃：
    // 记一笔，等当前这轮生成收尾后强制补跑一轮，不能靠 pendingGenerate（它只认「最后一条是用户消息」）
    const pendingReplyRequestRef = useRef(false);
    const [chatToast, setChatToast] = useState<string | null>(null);
    const chatToastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
    // 自动生图失败：弹一次弹窗提示，关掉即消失（同一轮里多张失败只提示第一条）
    const [imageGenerationFailure, setImageGenerationFailure] = useState<string | null>(null);
    const [cloudDeletePending, setCloudDeletePending] = useState<{ count: number } | null>(null);
    const [showPlusMenu, setShowPlusMenu] = useState(false);
    const [customPlusActions, setCustomPlusActions] = useState<RegisteredCustomAppChatPlusAction[]>(() => loadCustomAppChatPlusActions());
    const [activeCustomChatPlus, setActiveCustomChatPlus] = useState<ActiveCustomChatPlus | null>(null);
    const [showSettings, setShowSettings] = useState(false);
    const [showCharacterMoments, setShowCharacterMoments] = useState(false);
    const [calendarLinked, setCalendarLinked] = useState(() => isCalendarLinkedToApps());
    const [lifeState, setLifeState] = useState<CharacterLifeState | null>(() =>
        !session.isGroup && !isUserPeerSession ? loadCharacterLifeState(session.contactId) : null
    );
    const [showLifeStatusModal, setShowLifeStatusModal] = useState(false);
    const [lifeClockTick, setLifeClockTick] = useState(0);

    useEffect(() => {
        if (session.isGroup || isUserPeerSession) {
            setLifeState(null);
            return;
        }
        const refreshLife = () => {
            setCalendarLinked(isCalendarLinkedToApps());
            setLifeState(loadCharacterLifeState(session.contactId));
        };
        refreshLife();
        const onLifeUpdated = () => refreshLife();
        window.addEventListener(LIFE_ENGINE_UPDATED_EVENT, onLifeUpdated);
        window.addEventListener("calendar-config-updated", onLifeUpdated);
        return () => {
            window.removeEventListener(LIFE_ENGINE_UPDATED_EVENT, onLifeUpdated);
            window.removeEventListener("calendar-config-updated", onLifeUpdated);
        };
    }, [session.contactId, session.isGroup, isUserPeerSession]);

    // 进入单聊时：若开启联动与自动补全且间隔 ≥ 60 分钟，后台懒加载回顾补全角色生活轨迹
    useEffect(() => {
        if (session.isGroup || isUserPeerSession || inspection || reversePhone || reverseInvitation) return;
        void maybeAutoSyncCharacterLife(session.contactId, { fromApp: "chat", intervalMinutes: 60 }).then(res => {
            if (res.success && !res.skipped && res.state) {
                setLifeState(res.state);
            }
        });
    }, [session.contactId, session.isGroup, isUserPeerSession, inspection, reversePhone, reverseInvitation]);

    const effectiveLifeStatus = useMemo(() => {
        void lifeClockTick;
        if (session.isGroup || isUserPeerSession || !calendarLinked || !lifeState?.enabled) return null;
        return resolveEffectiveCurrentStatus(lifeState, new Date(), { persistAutoRecovery: true }).status;
    }, [session.isGroup, isUserPeerSession, calendarLinked, lifeState, lifeClockTick]);

    const isUnreachableBlocked = Boolean(
        !session.isGroup &&
        !isUserPeerSession &&
        calendarLinked &&
        lifeState?.enabled &&
        lifeState.blockReplyWhenUnreachable &&
        effectiveLifeStatus?.availability === "unreachable"
    );

    // 不可触达时定时检查是否到达 expectedEndAt，到点自动恢复状态并刷新
    useEffect(() => {
        if (!isUnreachableBlocked) return;
        const timer = window.setInterval(() => {
            setLifeClockTick(t => t + 1);
        }, 20_000);
        return () => window.clearInterval(timer);
    }, [isUnreachableBlocked]);
    const avatarClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    useEffect(() => () => {
        if (avatarClickTimer.current !== null) clearTimeout(avatarClickTimer.current);
    }, []);
    const [showVoiceCall, setShowVoiceCall] = useState(false);
    const [showVideoCall, setShowVideoCall] = useState(false);
    const [callMinimized, setCallMinimized] = useState(false);
    const [callInitiator, setCallInitiator] = useState<"user" | "character">("user");
    const [callInitiatorName, setCallInitiatorName] = useState<string>("");
    const handledContactCall = useRef<string | null>(null);
    useEffect(() => {
        if (!contactCallRequest || handledContactCall.current === contactCallRequest.id) return;
        handledContactCall.current = contactCallRequest.id;
        cancelFollowUp(session.id);
        setShowPlusMenu(false); setCallInitiator("user");
        if (contactCallRequest.type === "voice") setShowVoiceCall(true); else setShowVideoCall(true);
        onContactCallHandled?.();
    }, [contactCallRequest, onContactCallHandled, session.id]);
    const [userIdentity, setUserIdentity] = useState<UserIdentity | null>(null);
    const [enterToSendEnabled, setEnterToSendEnabled] = useState(() => loadChatAppSettings().enterToSendEnabled === true);
    const [storyEntryEnabled, setStoryEntryEnabled] = useState(() => loadChatAppSettings().storyAsOfflineMode === true);
    const [storyEntryMigrationOpen, setStoryEntryMigrationOpen] = useState(false);
    const [forcedStoryTransition, setForcedStoryTransition] = useState(false);
    const forcedStoryLaunchingRef = useRef(false);
    const storyTransitionTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
    const pendingStoryRef=useRef<{description:string;source:string;kind:"proactive"|"arrival"}|undefined>(undefined);
    useEffect(()=>()=>{if(storyTransitionTimer.current)clearTimeout(storyTransitionTimer.current);},[]);
    const [chatAppSettingsRevision, setChatAppSettingsRevision] = useState(0);

    // Rich media input modals
    const [richModal, setRichModal] = useState<RichModalKind | null>(null);
    const [transferTarget, setTransferTarget] = useState<Character | null>(null);
    const [transferUserTarget, setTransferUserTarget] = useState<TransferUserRecipient | null>(null);
    // Media detail modal (red packet / transfer detail view)
    const [mediaDetailMsg, setMediaDetailMsg] = useState<ChatMessage | null>(null);
    // Quote reply
    const [quotingMessage, setQuotingMessage] = useState<ChatMessage | null>(null);
    // Emoji panel
    const [showEmojiPanel, setShowEmojiPanel] = useState(false);
    const [showStickerPanel, setShowStickerPanel] = useState(false);
    const chatTextInputRef = useRef<ChatTextInputHandle | null>(null);
    const offlineTextInputRef = useRef<OfflineTextInputHandle | null>(null);

    useEffect(() => {
        const syncEnterToSend = () => {
            const latest = loadChatAppSettings();
            setEnterToSendEnabled(latest.enterToSendEnabled === true);
            setStoryEntryEnabled(latest.storyAsOfflineMode === true);
            setLowMemoryProtection(isLowMemoryProtectionEnabled(latest));
            setChatAppSettingsRevision(value => value + 1);
        };
        window.addEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, syncEnterToSend);
        return () => window.removeEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, syncEnterToSend);
    }, []);

    useEffect(() => {
        const syncStatusRegion = () => setChatAppSettingsRevision(value => value + 1);
        window.addEventListener(STATUS_REGION_UPDATED_EVENT, syncStatusRegion);
        return () => window.removeEventListener(STATUS_REGION_UPDATED_EVENT, syncStatusRegion);
    }, []);

    useEffect(() => {
        const syncCustomPlusActions = () => setCustomPlusActions(loadCustomAppChatPlusActions());
        window.addEventListener(CUSTOM_APPS_UPDATED_EVENT, syncCustomPlusActions);
        return () => window.removeEventListener(CUSTOM_APPS_UPDATED_EVENT, syncCustomPlusActions);
    }, []);

    useEffect(() => {
        setTheaterMode(kvGet(CHAT_THEATER_MODE_PREFIX + session.id) === "1");
    }, [session.id]);

    // 聊天插件：进入聊天广播 session.opened
    useEffect(() => {
        emitChatPluginEvent("session.opened", { sessionId: session.id, isGroup: !!session.isGroup });
    }, [session.id, session.isGroup]);

    // 聊天插件：监听插件 toast（支持常驻加载态 + 手动关闭）
    const chatToastIdRef = useRef<string | null>(null);
    useEffect(() => {
        const handler = (e: Event) => {
            const detail = (e as CustomEvent<{ id?: string; text: string; durationMs?: number; close?: boolean }>).detail || { text: "" };
            // 关闭请求：仅当关闭的是当前正在显示的那条时才清除
            if (detail.close) {
                if (chatToastIdRef.current === detail.id) {
                    clearTimeout(chatToastTimer.current);
                    setChatToast(null);
                    chatToastIdRef.current = null;
                }
                return;
            }
            if (!detail.text) return;
            clearTimeout(chatToastTimer.current);
            chatToastIdRef.current = detail.id ?? null;
            setChatToast(detail.text);
            // durationMs <= 0 表示常驻（加载态），不自动消失；缺省用 2400ms
            if (detail.durationMs === undefined || detail.durationMs > 0) {
                chatToastTimer.current = setTimeout(() => {
                    setChatToast(null);
                    chatToastIdRef.current = null;
                }, detail.durationMs ?? 2400);
            }
        };
        window.addEventListener(CHAT_PLUGIN_TOAST_EVENT, handler);
        return () => window.removeEventListener(CHAT_PLUGIN_TOAST_EVENT, handler);
    }, []);

    // 真实账户系统站内轻量通知（副卡拒付/节日收入/意外开支/待确认请求，零轮询纯事件触发）
    useEffect(() => {
        const onAccountNotice = (e: Event) => {
            const detail = (e as CustomEvent<AccountNoticeDetail>).detail;
            if (!detail?.message) return;
            clearTimeout(chatToastTimer.current);
            setChatToast(`${detail.title ? `${detail.title}：` : ""}${detail.message}`);
            chatToastTimer.current = setTimeout(() => setChatToast(null), 3200);
        };
        window.addEventListener(ACCOUNT_NOTICE_EVENT, onAccountNotice);
        return () => window.removeEventListener(ACCOUNT_NOTICE_EVENT, onAccountNotice);
    }, []);

    const effectiveBackgroundImage = useMemo(
        () => resolveChatBackgroundImage(session),
        [session.backgroundImage, session.isGroup, chatAppSettingsRevision],
    );
    const effectiveUserAvatar = useMemo(
        () => resolveChatUserAvatar(session, userIdentity?.avatarUrl),
        [session.userAvatarOverride, session.isGroup, userIdentity?.avatarUrl, chatAppSettingsRevision],
    );
    const effectiveCharacterAvatar = useMemo(
        () => resolveChatCharacterAvatar(character),
        [character?.avatar, character?.chatAvatar, character?.chatAvatarEnabled],
    );
    // 气泡头像 64×64 缩略图缓存版本号：未生成前平滑回退原头像，生成完毕后触发一次轻量切换，避免大图重复解码占爆内存
    const [avatarThumbRev, setAvatarThumbRev] = useState(0);
    const resolveBubbleAvatarUrl = useCallback((cacheId: string, rawUrl?: string | null): string => {
        void avatarThumbRev;
        const trimmed = rawUrl?.trim();
        if (!trimmed) return "";
        return getCachedAvatarThumb(cacheId, trimmed) || trimmed;
    }, [avatarThumbRev]);
    const globalChatCSS = useMemo(
        () => loadChatAppSettings().globalChatCustomCSS || "",
        [chatAppSettingsRevision],
    );
    const [bgImageResolved, setBgImageResolved] = useState<string | null>(null);
    const [bgLoading, setBgLoading] = useState(!!effectiveBackgroundImage);

    const wrapperRef = useRef<HTMLDivElement>(null);
    const isIMessage = useMemo(
        () => !inspection && resolveChatUiStyle(session) === "imessage",
        [inspection, session.chatUiStyle, chatAppSettingsRevision],
    );
    const beautyPreset = useMemo(() => {
        return inspection ? "classic" : resolveChatBeautyPreset(session);
    }, [inspection, session.beautyPreset, session.glassBubblesEnabled, chatAppSettingsRevision]);
    const chatAppearance = useChatAppearance(bgImageResolved);
    useGlassContrast(wrapperRef, bgImageResolved, isIMessage && beautyPreset === "glass", chatAppearance.dark);
    const [showHeaderCallMenu, setShowHeaderCallMenu] = useState(false);

    // 全屏特效：命中触发词的新消息播放表情雨/礼花（微信同款）
    const [activeScreenEffect, setActiveScreenEffect] = useState<ActiveScreenEffect | null>(null);
    const screenFxSeenRef = useRef<Set<string>>(new Set());
    const screenFxMountedAtRef = useRef(Date.now());

    useEffect(() => {
        const seen = screenFxSeenRef.current;
        let fired = activeScreenEffect !== null;
        for (const msg of messages) {
            if (seen.has(msg.id)) continue;
            seen.add(msg.id);
            if (msg.role !== "user" && msg.role !== "assistant") continue;
            // 只对本次打开聊天室之后产生的消息生效，历史加载/翻页不触发
            if (new Date(msg.createdAt).getTime() < screenFxMountedAtRef.current) continue;
            // 骰子气泡：气泡自己翻滚定格，这里同步播全屏骰子（点数一致）
            if (msg.mediaType === "dice") {
                if (fired) continue;
                const face = Math.min(6, Math.max(1, Number(msg.mediaData?.diceFace) || 1));
                setActiveScreenEffect({ runId: msg.id, effect: "dice", emojis: "", diceFace: face });
                fired = true;
                continue;
            }
            if (msg.mediaType || !msg.content) continue;
            const hit = matchChatScreenEffectRule(msg.content);
            if (!hit) continue;
            if (hit.effect === "dice") {
                // 单独一条骰子图标（角色发的）：原地转成骰子气泡（内容保持图标），
                // 点数由系统旁白公布，避免结果挂在角色消息上被模仿
                const face = rollChatDiceFace();
                const patch = {
                    mediaType: "dice" as const,
                    mediaData: { ...msg.mediaData, diceFace: face },
                };
                updateChatMessage(msg.id, patch);
                setMessages(prev => prev.map(m => (m.id === msg.id ? { ...m, ...patch } : m)));
                const diceAside = pushChatMessage({
                    sessionId: session.id,
                    role: "system",
                    content: formatChatDiceResultMessage(face),
                });
                setMessages(prev => [...prev, diceAside]);
                if (!fired) {
                    setActiveScreenEffect({ runId: msg.id, effect: "dice", emojis: "", diceFace: face });
                    fired = true;
                }
                continue;
            }
            if (fired) continue;
            setActiveScreenEffect({ runId: msg.id, ...hit });
            fired = true;
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [messages]);

    useEffect(() => {
        if (!effectiveBackgroundImage) {
            setBgImageResolved(null);
            setBgLoading(false);
            return;
        }
        if (effectiveBackgroundImage.startsWith("data:") || effectiveBackgroundImage.startsWith("http")) {
            setBgImageResolved(effectiveBackgroundImage);
            setBgLoading(false);
            return;
        }
        // It's an ID — load from IndexedDB
        setBgLoading(true);
        import("@/lib/chat-asset-storage").then(({ getChatImageFromIndexedDB }) => {
            getChatImageFromIndexedDB(effectiveBackgroundImage).then(dataUrl => {
                if (dataUrl) {
                    setBgImageResolved(dataUrl);
                }
                setBgLoading(false);
            });
        });
    }, [effectiveBackgroundImage]);

    // Message Actions state
    const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
    const [contextMenuAnchor, setContextMenuAnchor] = useState<ContextMenuAnchor | null>(null);
    const [instructionRetryTargetId, setInstructionRetryTargetId] = useState<string | null>(null);
    const [instructionRetryDraft, setInstructionRetryDraft] = useState("");
    const [isMultiSelectMode, setIsMultiSelectMode] = useState(false);
    const [selectedMessageIds, setSelectedMessageIds] = useState<Set<string>>(new Set());
    const [showConfirmMultiDelete, setShowConfirmMultiDelete] = useState(false);
    const [expandedMonologueId, setExpandedThinkingId] = useState<string | null>(null);
    // 思维链底部弹窗：存当前查看的 reasoning 文本，null = 关闭
    const [reasoningSheetText, setReasoningSheetText] = useState<string | null>(null);
    // 思维链翻译（弹窗内点击翻译按钮生成，切换弹窗内容时重置）
    const [reasoningTranslation, setReasoningTranslation] = useState<string | null>(null);
    const [reasoningTranslating, setReasoningTranslating] = useState(false);
    const [reasoningTranslateError, setReasoningTranslateError] = useState<string | null>(null);
    // 译文显示模式：对照（中文在上）/ 仅中文 / 仅原文
    const [reasoningViewMode, setReasoningViewMode] = useState<"both" | "zh" | "orig">("both");
    useEffect(() => {
        setReasoningTranslation(null);
        setReasoningTranslating(false);
        setReasoningTranslateError(null);
        setReasoningViewMode("both");
    }, [reasoningSheetText]);
    const handleTranslateReasoning = async () => {
        if (!reasoningSheetText || reasoningTranslating) return;
        if (reasoningTranslation) { setReasoningTranslation(null); setReasoningViewMode("both"); return; }
        setReasoningTranslating(true);
        setReasoningTranslateError(null);
        try {
            const result = await translateReasoningText(reasoningSheetText);
            if (result.content) { setReasoningTranslation(result.content); setReasoningViewMode("both"); }
            else setReasoningTranslateError(result.error || "翻译失败，请重试");
        } catch {
            setReasoningTranslateError("翻译失败，请重试");
        } finally {
            setReasoningTranslating(false);
        }
    };
    const [voiceTextIds, setVoiceTextIds] = useState<Set<string>>(new Set());
    const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
    const [editingContent, setEditingContent] = useState("");
    const [editingResponseBatchId, setEditingResponseBatchId] = useState<string | null>(null);
    const [editingResponseRoundId, setEditingResponseRoundId] = useState<string | null>(null);
    const [editingResponseContent, setEditingResponseContent] = useState("");
    const [expandedVoiceCallIds, setExpandedVoiceCallIds] = useState<Set<string>>(new Set());
    const [expandedBlacklistEventIds, setExpandedBlacklistEventIds] = useState<Set<string>>(new Set());
    const [highlightMessageId, setHighlightMessageId] = useState<string | null>(null);
    const [hasMore, setHasMore] = useState(false);
    const INITIAL_LOAD = CHAT_INITIAL_VISIBLE_MESSAGE_COUNT;
    const LOAD_MORE_COUNT = CHAT_LOAD_MORE_MESSAGE_COUNT;


    const longPressTimerRef = useRef<NodeJS.Timeout | null>(null);
    const startPosRef = useRef<{ x: number, y: number } | null>(null);
    const longPressTriggeredRef = useRef(false);

    const scrollRef = useRef<HTMLDivElement>(null);
    const mountedRef = useRef(true);
    const isGeneratingRef = useRef(false);
    const visibleMessagesRef = useRef<ChatMessage[]>([]);
    const hasMoreRef = useRef(false);
    const offlineGenerationInputRef = useRef("");
    useEffect(() => () => { mountedRef.current = false; }, []);
    useEffect(() => { visibleMessagesRef.current = messages; }, [messages]);
    useEffect(() => { hasMoreRef.current = hasMore; }, [hasMore]);
    useChatBottomReserve(
        wrapperRef,
        scrollRef,
        `${session.id}:${offlineMode}:${isMultiSelectMode}:${showEmojiPanel}:${showStickerPanel}:${showPlusMenu}:${theaterMode}:${!!quotingMessage}`,
    );

    const selectStoredMessageWindow = useCallback((allMsgs: ChatMessage[]) => {
        if (inspection) return { nextMessages: allMsgs.filter(message => ["user", "assistant"].includes(message.role) && !message.isRetracted && !["tool_call", "tool_result", "memory_write_request"].includes(message.mediaType ?? "")).slice(-20), nextHasMore: false };
        if (allMsgs.length <= INITIAL_LOAD) {
            return { nextMessages: allMsgs, nextHasMore: false };
        }

        const visibleStoredMessages = visibleMessagesRef.current.filter(msg => !isTransientMessage(msg));
        const currentVisibleCount = Math.max(visibleStoredMessages.length, INITIAL_LOAD);

        if (!hasMoreRef.current && visibleStoredMessages.length >= allMsgs.length) {
            return { nextMessages: allMsgs, nextHasMore: false };
        }

        const firstVisibleId = visibleStoredMessages[0]?.id;
        const firstVisibleIndex = firstVisibleId
            ? allMsgs.findIndex(msg => msg.id === firstVisibleId)
            : -1;
        const startIndex = firstVisibleIndex >= 0
            ? firstVisibleIndex
            : Math.max(0, allMsgs.length - currentVisibleCount);

        return {
            nextMessages: allMsgs.slice(startIndex),
            nextHasMore: startIndex > 0,
        };
    }, [!!inspection]);

    const applyStoredMessageWindow = useCallback((allMsgs: ChatMessage[]) => {
        const { nextMessages, nextHasMore } = selectStoredMessageWindow(allMsgs);
        visibleMessagesRef.current = nextMessages;
        hasMoreRef.current = nextHasMore;
        setHasMore(nextHasMore);
        setMessages(nextMessages);
    }, [selectStoredMessageWindow]);

    const syncMessagesFromStorage = useCallback(() => {
        applyStoredMessageWindow(loadChatMessages(session.id));
    }, [applyStoredMessageWindow, session.id]);

    const closeContextMenu = () => {
        setActiveMessageId(null);
        setActiveOfflineTarget(null);
        setContextMenuAnchor(null);
    };

    const openMessageContextMenu = (msgId: string, anchor: ContextMenuAnchor) => {
        setActiveOfflineTarget(null);
        setContextMenuAnchor(anchor);
        setActiveMessageId(msgId);
    };

    const openOfflineContextMenu = (target: OfflineActionTarget, anchor: ContextMenuAnchor) => {
        setActiveMessageId(null);
        setContextMenuAnchor(anchor);
        setActiveOfflineTarget(target);
    };

    const getContextMenuInitialStyle = () => {
        const anchor = contextMenuAnchor;
        if (!anchor) return { left: 0, top: 0 };
        return { left: anchor.x, top: Math.max(8, anchor.y - 90) };
    };

    const positionFloatingContextMenu = (el: HTMLDivElement | null) => {
        if (!el || !contextMenuAnchor) return;
        const margin = 8;
        const gap = 12;
        const anchor = contextMenuAnchor;
        const menuW = el.offsetWidth;
        const menuH = el.offsetHeight;
        const viewportW = window.innerWidth;
        const viewportH = window.innerHeight;
        let left = anchor.x - menuW / 2;
        left = Math.max(margin, Math.min(left, viewportW - menuW - margin));
        const placeBelow = anchor.y - menuH - gap < margin;
        let top = placeBelow ? anchor.y + gap : anchor.y - menuH - gap;
        top = Math.max(margin, Math.min(top, viewportH - menuH - margin));
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        el.style.right = "auto";
        el.style.bottom = "auto";
        const tri = el.querySelector("[data-menu-triangle]") as HTMLElement | null;
        if (tri) {
            const triLeft = Math.max(14, Math.min(anchor.x - left, menuW - 14));
            tri.style.left = `${triLeft}px`;
            tri.style.right = "auto";
            tri.style.transform = "translateX(-50%)";
            if (placeBelow) {
                tri.style.top = "-6px";
                tri.style.bottom = "auto";
                tri.style.borderTop = "none";
                tri.style.borderBottom = "6px solid var(--ctx-menu-bg, #2c2c2c)";
            } else {
                tri.style.top = "auto";
                tri.style.bottom = "-6px";
                tri.style.borderBottom = "none";
                tri.style.borderTop = "6px solid var(--ctx-menu-bg, #2c2c2c)";
            }
        }
    };

    // --- Music action queue: send music operations as system messages ---
    useEffect(() => {
        const flushCallback = (text: string) => {
            const sysMsg = pushChatMessage({ sessionId: session.id, role: "system", content: text });
            setMessages(prev => [...prev, sysMsg]);
        };
        setChatActive(true, flushCallback);
        return () => { setChatActive(false); };
    }, [session.id]);

    // --- Follow-up: listen for background service events ---
    useEffect(() => {
        const onStarted = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                console.log("[ChatRoom] followup-started received, setting isGenerating=true");
                setIsGenerating(true);
            }
        };
        const onMessageSaved = (e: Event) => {
            const detail = (e as CustomEvent<{ sessionId?: string; message?: ChatMessage }>).detail;
            if (detail?.sessionId !== session.id || !detail.message) return;
            setMessages(prev => (
                prev.some(item => item.id === detail.message!.id)
                    ? prev
                    : [...prev, detail.message!]
            ));
        };
        const onFired = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                console.log("[ChatRoom] followup-fired received, reloading messages, setting isGenerating=false");
                // Reload messages from storage (the service already saved them)
                syncMessagesFromStorage();
                setIsGenerating(false);
            }
        };
        window.addEventListener("followup-started", onStarted);
        window.addEventListener("followup-message-saved", onMessageSaved);
        window.addEventListener("followup-fired", onFired);
        // 生成中途才进入聊天室会错过 followup-started 事件，
        // 挂载时主动查一次后台生成状态，把「正在输入」补回来
        if (isBackgroundReplyGenerating(session.id)) {
            setIsGenerating(true);
        }
        return () => {
            window.removeEventListener("followup-started", onStarted);
            window.removeEventListener("followup-message-saved", onMessageSaved);
            window.removeEventListener("followup-fired", onFired);
        };
    }, [session.id, syncMessagesFromStorage]);

    // Listen for live CSS updates from 小卷
    useEffect(() => {
        const onCSSUpdate = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                setLiveCSS(detail.css || "");
            }
        };
        window.addEventListener("chat-session-css-updated", onCSSUpdate);
        return () => window.removeEventListener("chat-session-css-updated", onCSSUpdate);
    }, [session.id]);

    // Listen for WeChat bridge: reload from storage (preserves rich formatting)
    useEffect(() => {
        const onWeixinUpdate = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                syncMessagesFromStorage();
            }
        };
        const onWeixinGenerating = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                setIsGenerating(Boolean(detail.generating));
                isGeneratingRef.current = Boolean(detail.generating);
            }
        };
        window.addEventListener("weixin-messages-updated", onWeixinUpdate);
        window.addEventListener("weixin-generating", onWeixinGenerating);
        return () => {
            window.removeEventListener("weixin-messages-updated", onWeixinUpdate);
            window.removeEventListener("weixin-generating", onWeixinGenerating);
        };
    }, [session.id, syncMessagesFromStorage]);

    // Listen for messages inserted by other apps, such as share-to-chat cards.
    useEffect(() => {
        const onExternalMessageUpdate = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                syncMessagesFromStorage();
            }
        };
        window.addEventListener("chat-messages-updated", onExternalMessageUpdate);
        return () => window.removeEventListener("chat-messages-updated", onExternalMessageUpdate);
    }, [session.id, syncMessagesFromStorage]);

    // --- Background generation: reload messages when a bg API call completes ---
    useEffect(() => {
        const handler = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                syncMessagesFromStorage();
                isGeneratingRef.current = false;
                setIsGenerating(false);
                clearGenerationLock(session.id);
            }
        };
        window.addEventListener(CHAT_BG_COMPLETE, handler);
        return () => window.removeEventListener(CHAT_BG_COMPLETE, handler);
    }, [session.id, syncMessagesFromStorage]);


    // Group chat: map of characterId → Character for quick lookup
    const groupCharMap = useMemo(() => {
        if (!session.isGroup) return new Map<string, Character>();
        const chars = loadCharacters();
        const map = new Map<string, Character>();
        for (const id of session.participantIds || []) {
            const c = chars.find(ch => ch.id === id);
            if (c) map.set(id, c);
        }
        return map;
    }, [session.isGroup, session.participantIds]);

    // Flat array of group characters for components that need it
    const groupCharacters = useMemo(() => [...groupCharMap.values()], [groupCharMap]);
    const groupCharacterNames = useMemo(() => groupCharacters.map(item => item.name).filter(Boolean).join("、"), [groupCharacters]);

    // ── 阶段 B2 多用户视角与群内用户成员解析 ──
    const activeChatActor = useMemo(() => {
        void activeUserRevision;
        return getRoomActiveChatActor();
    }, [activeUserRevision]);
    const currentUserId = activeChatActor.ownerUserId || userIdentity?.id || null;
    const currentUserEntityId = activeChatActor.ownerUserEntityId || (currentUserId ? makeRoomUserEntityId(currentUserId) : null);
    const currentActorEntityId = activeChatActor.actorEntityId || currentUserEntityId;
    const activeUserAccountId = useMemo(
        () => resolveRoomEffectiveUserAccountId(currentUserId),
        [currentUserId],
    );

    const peerUserIdentity = useMemo(() => {
        void activeUserRevision;
        if (!isUserPeerSession) return null;
        const identities = loadRoomUserIdentities();
        const candidateRawIds: string[] = [];
        for (const eid of session.entityParticipantIds || []) {
            const parsed = parseRoomEntityId(eid);
            if (parsed.kind === "user" && parsed.rawId) candidateRawIds.push(parsed.rawId);
        }
        for (const uid of session.ownerUserIds || []) {
            const parsed = parseRoomEntityId(uid);
            candidateRawIds.push(parsed.kind === "user" ? parsed.rawId : uid);
        }
        if (session.contactId) {
            const parsed = parseRoomEntityId(session.contactId);
            candidateRawIds.push(parsed.kind === "user" ? parsed.rawId : session.contactId);
        }
        if (session.createdByUserId) {
            const parsed = parseRoomEntityId(session.createdByUserId);
            candidateRawIds.push(parsed.kind === "user" ? parsed.rawId : session.createdByUserId);
        }
        const peerRawId = candidateRawIds.find(id => id && id !== currentUserId) || candidateRawIds[0] || "";
        return identities.find(item => item.id === peerRawId) || null;
    }, [activeUserRevision, currentUserId, isUserPeerSession, session.contactId, session.createdByUserId, session.entityParticipantIds, session.ownerUserIds]);

    const peerUserAccountId = useMemo(
        () => (isUserPeerSession && peerUserIdentity ? resolveRoomEffectiveUserAccountId(peerUserIdentity.id) : null),
        [isUserPeerSession, peerUserIdentity],
    );
    const peerDisplayName = isUserPeerSession
        ? (session.alias || peerUserIdentity?.name || `用户_${session.contactId.slice(-4)}`)
        : (session.alias || character?.name || `User_${session.contactId.slice(-4)}`);
    const effectivePeerAvatar = isUserPeerSession
        ? (peerUserIdentity?.avatarUrl || "")
        : effectiveCharacterAvatar;

    const groupUserMap = useMemo(() => {
        void activeUserRevision;
        const map = new Map<string, { id: string; entityId: string; ownerUserId: string; name: string; avatarUrl?: string }>();
        if (!session.isGroup) return map;
        const identities = loadRoomUserIdentities();
        const registerUser = (rawId: string) => {
            const found = identities.find(u => u.id === rawId);
            if (!found) return;
            const entityId = makeRoomUserEntityId(found.id);
            const entry = { id: found.id, entityId, ownerUserId: found.id, name: found.name, avatarUrl: found.avatarUrl };
            map.set(entityId, entry);
            map.set(found.id, entry);
        };
        for (const eid of session.entityParticipantIds || []) {
            const parsed = parseRoomEntityId(eid);
            if (parsed.kind === "user" && parsed.rawId) {
                registerUser(parsed.rawId);
            } else if (parsed.kind === "alt" && parsed.rawId) {
                const alt = findRoomChatAltAccount(parsed.rawId);
                if (alt) {
                    const entry = {
                        id: alt.userIdentityId,
                        entityId: parsed.canonicalId,
                        ownerUserId: alt.userIdentityId,
                        name: alt.name,
                        avatarUrl: alt.avatarUrl,
                    };
                    map.set(parsed.canonicalId, entry);
                }
            }
        }
        for (const uid of session.ownerUserIds || []) {
            const parsed = parseRoomEntityId(uid);
            registerUser(parsed.kind === "user" ? parsed.rawId : uid);
        }
        if (session.createdByUserId) {
            const parsed = parseRoomEntityId(session.createdByUserId);
            registerUser(parsed.kind === "user" ? parsed.rawId : session.createdByUserId);
        }
        return map;
    }, [activeUserRevision, session.createdByUserId, session.entityParticipantIds, session.isGroup, session.ownerUserIds]);

    const groupOtherUsers = useMemo<TransferUserRecipient[]>(() => {
        if (!session.isGroup) return [];
        const seen = new Set<string>();
        const list: TransferUserRecipient[] = [];
        for (const entry of groupUserMap.values()) {
            if (!entry.ownerUserId || entry.ownerUserId === currentUserId || seen.has(entry.ownerUserId)) continue;
            seen.add(entry.ownerUserId);
            list.push({ id: entry.ownerUserId, name: entry.name, avatarUrl: entry.avatarUrl });
        }
        return list;
    }, [currentUserId, groupUserMap, session.isGroup]);

    // 预热当前会话全部气泡头像（角色、群成员、自己、群内其他用户）的 64×64 缩略图缓存；
    // 缩略图尚未就绪时 getCachedAvatarThumb 自动回退原头像（无裂图/空白），生成完毕后平滑切换。
    useEffect(() => {
        let cancelled = false;
        const targets: Array<[string, string]> = [];
        const seenKeys = new Set<string>();
        const addTarget = (id: string, raw?: string | null) => {
            const url = raw?.trim();
            if (!id || !url) return;
            const dedupeKey = `${id}:${url.length}:${url.slice(0, 24)}`;
            if (seenKeys.has(dedupeKey)) return;
            seenKeys.add(dedupeKey);
            targets.push([id, url]);
        };
        if (effectiveUserAvatar) addTarget(`chat-user:${currentUserId || "self"}`, effectiveUserAvatar);
        if (character && effectiveCharacterAvatar) addTarget(`chat-char:${character.id}`, effectiveCharacterAvatar);
        if (session.isGroup) {
            for (const c of groupCharacters) {
                const raw = resolveChatCharacterAvatar(c);
                if (raw) addTarget(`chat-char:${c.id}`, raw);
            }
            for (const entry of groupUserMap.values()) {
                if (entry.avatarUrl) addTarget(`chat-user:${entry.ownerUserId}`, entry.avatarUrl);
            }
        }
        if (targets.length === 0) return;

        void Promise.all(targets.map(async ([id, raw]) => {
            const before = getCachedAvatarThumb(id, raw);
            const after = await ensureAvatarThumb(id, raw);
            return Boolean(after && after !== before);
        })).then((changedList) => {
            if (!cancelled && changedList.some(Boolean)) {
                setAvatarThumbRev(v => v + 1);
            }
        });
        return () => { cancelled = true; };
    }, [character, currentUserId, effectiveCharacterAvatar, effectiveUserAvatar, groupCharacters, groupUserMap, session.isGroup]);

    const groupMemberCount = useMemo(() => {
        if (!session.isGroup) return 0;
        const charCount = session.participantIds?.length || 0;
        const uniqueOwnerUsers = new Set<string>();
        for (const entry of groupUserMap.values()) {
            if (entry.ownerUserId) uniqueOwnerUsers.add(entry.ownerUserId);
        }
        const userCount = uniqueOwnerUsers.size > 0 ? uniqueOwnerUsers.size : (session.isSpectator ? 0 : 1);
        return charCount + userCount;
    }, [groupUserMap, session.isGroup, session.isSpectator, session.participantIds]);

    // 旧群消息缺少 senderEntityId 时临时按会话所有者归属（精确回填留到阶段 C）
    const fallbackSessionOwnerRawId = useMemo<string | null>(() => {
        void activeUserRevision;
        const fallbackCreator = session.createdByUserId || session.ownerUserIds?.[0];
        if (fallbackCreator) {
            const parsed = parseRoomEntityId(fallbackCreator);
            return parsed.kind === "user" ? parsed.rawId : fallbackCreator;
        }
        if (session.isGroup) {
            const firstCharId = session.participantIds?.[0];
            return resolveRoomDefaultUserIdForCharacter(firstCharId, "group_chat")
                || getRoomLockedLegacyUserId();
        }
        return null;
    }, [activeUserRevision, session.createdByUserId, session.isGroup, session.ownerUserIds, session.participantIds]);

    const isSelfAuthoredMessage = useCallback((msg: ChatMessage): boolean => {
        if (msg.role !== "user") return false;
        if (!msg.senderEntityId) {
            if ((session.isGroup || isUserPeerSession) && currentUserId && fallbackSessionOwnerRawId) {
                return fallbackSessionOwnerRawId === currentUserId;
            }
            return true;
        }
        if (currentActorEntityId && msg.senderEntityId === currentActorEntityId) return true;
        const msgOwner = resolveRoomOwnerUserEntityId(msg.senderEntityId);
        if (msgOwner && currentUserEntityId) return msgOwner === currentUserEntityId;
        return true;
    }, [currentActorEntityId, currentUserEntityId, currentUserId, fallbackSessionOwnerRawId, isUserPeerSession, session.isGroup]);

    const getEffectiveUiRole = useCallback((msg: ChatMessage): string => {
        const base = uiRole(msg);
        if (base === "system") return "system";
        if (msg.role === "user") {
            return isSelfAuthoredMessage(msg) ? "user" : "assistant";
        }
        return base;
    }, [isSelfAuthoredMessage]);

    const resolveOtherUserSender = useCallback((msg: ChatMessage): { id: string; name: string; avatarUrl?: string } | null => {
        if (msg.role !== "user" || isSelfAuthoredMessage(msg)) return null;
        if (msg.senderEntityId) {
            const hit = groupUserMap.get(msg.senderEntityId);
            if (hit) return { id: hit.ownerUserId, name: hit.name, avatarUrl: hit.avatarUrl };
            const parsed = parseRoomEntityId(msg.senderEntityId);
            if (parsed.kind === "user") {
                const found = loadRoomUserIdentities().find(u => u.id === parsed.rawId);
                if (found) return { id: found.id, name: found.name, avatarUrl: found.avatarUrl };
            } else if (parsed.kind === "alt") {
                const alt = findRoomChatAltAccount(parsed.rawId);
                if (alt) return { id: alt.userIdentityId, name: alt.name, avatarUrl: alt.avatarUrl };
            }
        }
        if (session.isGroup && !msg.senderEntityId && fallbackSessionOwnerRawId) {
            const ownerHit = groupUserMap.get(fallbackSessionOwnerRawId)
                || groupUserMap.get(makeRoomUserEntityId(fallbackSessionOwnerRawId));
            if (ownerHit) {
                return { id: ownerHit.ownerUserId, name: ownerHit.name, avatarUrl: ownerHit.avatarUrl };
            }
            const ownerIdentity = loadRoomUserIdentities().find(u => u.id === fallbackSessionOwnerRawId);
            if (ownerIdentity) {
                return { id: ownerIdentity.id, name: ownerIdentity.name, avatarUrl: ownerIdentity.avatarUrl };
            }
        }
        if (isUserPeerSession && peerUserIdentity) {
            return { id: peerUserIdentity.id, name: peerUserIdentity.name, avatarUrl: peerUserIdentity.avatarUrl };
        }
        if (msg.senderName) {
            return { id: msg.senderEntityId || fallbackSessionOwnerRawId || "other-user", name: msg.senderName };
        }
        return null;
    }, [fallbackSessionOwnerRawId, groupUserMap, isSelfAuthoredMessage, isUserPeerSession, peerUserIdentity, session.isGroup]);

    const activeRegexes = useMemo<RegexConfig[]>(() => {
        const bindings = loadBindingConfig();
        const activeSlot = resolveBinding(bindings, session.isGroup ? undefined : session.contactId, session.isGroup ? "group_chat" : "chat");
        const allRegexes = loadRegexes();
        return (activeSlot.regexIds || [])
            .map(id => allRegexes.find(regex => regex.id === id))
            .filter((regex): regex is RegexConfig => Boolean(regex));
    }, [regexRevision, session.contactId, session.isGroup]);

    // 流式预览的标签净化配置：与引擎同源（当前会话绑定的预设）。预设开启标签式思维链时，
    // 生成过程中的预览也要按同一套标签剥掉思考过程/摘要，否则最终消息里被引擎剥掉的内容
    // 会先在预览气泡里闪现（cleanStreamText 自身不猜配置型标签名，由这里统一传入）。
    const streamPreviewTagConfig = useMemo(() => {
        const bindings = loadBindingConfig();
        const slot = resolveBinding(bindings, session.isGroup ? undefined : session.contactId, session.isGroup ? "group_chat" : "chat");
        const presets = loadPresets();
        const preset = withChineseThinkingPrompt(
            presets.find(item => item.id === slot.presetId) || presets.find(item => item.builtIn) || null,
            resolveChineseThinkingPrompt(session, { globalChineseThinkingPromptEnabled: globalThinkingEnabled }).enabled,
        );
        const withThoughtCompat = (tag: string): string[] => (tag === "thinking" ? ["thinking", "thought", "think"] : [tag]);
        return {
            online: preset?.online_thinking_enabled === true
                ? withThoughtCompat(preset.online_thinking_tag?.trim() || "thinking")
                : [],
            offlineThinking: preset?.offline_thinking_enabled === true
                ? withThoughtCompat(preset.thinking_tag?.trim() || "thinking")
                : [],
            summaryTag: preset?.story_summary_tag?.trim() || "summary",
            // 预设「剔除文本」：引擎最终会删，预览阶段同步删，避免闪现（字面量删除，成本极低）
            stripTexts: (preset?.strip_texts || []).filter(Boolean),
        };
    }, [regexRevision, session.contactId, session.isGroup, session.chineseThinkingPromptEnabled, globalThinkingEnabled]);

    const displayRegexMacroEngine = useMemo(() => {
        const charName = session.isGroup
            ? (session.groupName || groupCharacterNames || "群聊")
            : (character?.name || "对方");
        const engine = new MacroEngine(charName, userIdentity?.name || "你");
        engine.group = groupCharacterNames || (session.isGroup ? (session.groupName || "群聊") : "");
        return engine;
    }, [character?.name, groupCharacterNames, session.groupName, session.isGroup, userIdentity?.name]);

    const getRegexActiveTags = useCallback((isOffline: boolean) => (
        session.isGroup
            ? ["group_chat", isOffline ? "offline" : "text"]
            : ["chat", isOffline ? "offline" : "text"]
    ), [session.isGroup]);

    const renderDisplayText = useCallback((
        text: string,
        placement: 1 | 2 | 5 | 6,
        isOffline = false,
    ) => {
        if (!text || activeRegexes.length === 0) return text;
        return applyDisplayRegex(text, activeRegexes, placement, {
            macroEngine: displayRegexMacroEngine,
            activeTags: getRegexActiveTags(isOffline),
        });
    }, [activeRegexes, displayRegexMacroEngine, getRegexActiveTags]);

    const getMessageDisplayContent = useCallback((message: RenderChatMessage): string => (
        message.displayProjected
            ? message.content
            : renderDisplayText(message.content, message.role === "user" ? 1 : 2, false)
    ), [renderDisplayText]);

    const applyEditTextRegex = useCallback((
        text: string,
        placement: 1 | 2 | 5 | 6,
        isOffline = false,
    ) => {
        if (!text || activeRegexes.length === 0) return text;
        return applyEditRegex(text, activeRegexes, placement, {
            macroEngine: displayRegexMacroEngine,
            activeTags: getRegexActiveTags(isOffline),
        });
    }, [activeRegexes, displayRegexMacroEngine, getRegexActiveTags]);

    // 「丢弃角色输出的无效表情包」开关：滤除名称不在角色表情包/内置表情中的 sticker part
    const stripInvalidStickerParts = useCallback((parts: ParsedMessagePart[], senderCharacterId?: string): ParsedMessagePart[] => {
        if (session.discardInvalidStickers !== true) return parts;
        const characterIds = senderCharacterId
            ? [senderCharacterId]
            : (session.isGroup ? (session.participantIds ?? []) : [session.contactId]);
        return parts.filter(part => part.mediaType !== "sticker"
            || isKnownStickerLabel(part.mediaData?.label || "", characterIds));
    }, [session.discardInvalidStickers, session.isGroup, session.participantIds, session.contactId]);

    const normalizeDisplayParts = useCallback((parts: ReturnType<typeof parseAIResponse>["parts"]) => {
        const charN = character?.name || "对方";
        const userN = userIdentity?.name || "你";
        return parts.flatMap(part => {
            if (
                part.mediaType === "voice_call" ||
                part.mediaType === "video_call" ||
                part.mediaType === "accept_red_packet" ||
                part.mediaType === "decline_red_packet" ||
                part.mediaType === "accept_transfer" ||
                part.mediaType === "decline_transfer" ||
                part.mediaType === "accept_payment_request" ||
                part.mediaType === "decline_payment_request"
            ) {
                return [];
            }
            if (part.mediaType === "music") {
                const title = part.mediaData?.musicTitle || part.mediaData?.label;
                return title ? [{ content: `[音乐:${title}]` }] : [];
            }
            if (part.mediaType === "group_admin_notice") {
                const d = part.mediaData;
                if (!d?.adminAction || !d.adminActorName) return [];
                return [{
                    content: buildGroupAdminNoticeText(d.adminAction, d.adminActorName, d.adminTargetName || "", d.adminMuteMinutes),
                    mediaType: "group_admin_notice" as const,
                    mediaData: d,
                }];
            }
            if (part.mediaType === "poke") {
                const pokeSender = (part.mediaData?.pokeSender === "我" ? charN : part.mediaData?.pokeSender) || charN;
                const pokeTarget = part.mediaData?.pokeTarget || userN;
                return [{
                    content: `${pokeSender} 拍了拍 ${pokeTarget}`,
                    mediaType: "poke" as const,
                    mediaData: { pokeSender, pokeTarget },
                }];
            }
            return [part];
        }).filter(part => part.mediaType || part.content.trim());
    }, [character?.name, userIdentity?.name]);

    useEffect(() => {
        const refreshRegexes = () => setRegexRevision(value => value + 1);
        window.addEventListener("settings-regexes-updated", refreshRegexes);
        window.addEventListener("settings-bindings-updated", refreshRegexes);
        window.addEventListener("settings-presets-updated", refreshRegexes);
        return () => {
            window.removeEventListener("settings-regexes-updated", refreshRegexes);
            window.removeEventListener("settings-bindings-updated", refreshRegexes);
            window.removeEventListener("settings-presets-updated", refreshRegexes);
        };
    }, []);

    const resolveRoomUserIdentity = useCallback((): UserIdentity | null => {
        if (session.chatAccountId) {
            return resolveChatAccountUserIdentity(session.chatAccountId, session.contactId, "chat");
        }
        const actorIdentity = getRoomActiveChatActor().identity;
        return actorIdentity || resolveChatAccountUserIdentity(session.chatAccountId, session.contactId, "chat");
    }, [session.chatAccountId, session.contactId]);

    useEffect(() => {
        const refreshAvatars = () => {
            const latestCharacter = isUserPeerSession
                ? null
                : (loadCharacters().find(item => item.id === session.contactId) || null);
            setCharacter(latestCharacter);
            setUserIdentity(resolveRoomUserIdentity());
            setActiveUserRevision(v => v + 1);
        };
        window.addEventListener(CHARACTERS_UPDATED_EVENT, refreshAvatars);
        window.addEventListener(USER_IDENTITIES_UPDATED_EVENT, refreshAvatars);
        window.addEventListener(CHAT_ACTIVE_USER_UPDATED_EVENT, refreshAvatars);
        return () => {
            window.removeEventListener(CHARACTERS_UPDATED_EVENT, refreshAvatars);
            window.removeEventListener(USER_IDENTITIES_UPDATED_EVENT, refreshAvatars);
            window.removeEventListener(CHAT_ACTIVE_USER_UPDATED_EVENT, refreshAvatars);
        };
    }, [isUserPeerSession, resolveRoomUserIdentity, session.contactId]);

    const availableShoppingGifts = useMemo(() => {
        void activeUserRevision;
        if (richModal !== "gift") return [];
        return loadDeliveredShoppingGifts();
    }, [richModal, activeUserRevision]);

    useEffect(() => {
        setUserIdentity(resolveRoomUserIdentity());
        setTransientMessages([]);
        setOfflineMode(!inspection && kvGet(CHAT_OFFLINE_MODE_PREFIX + session.id) === "1");
        setOfflineVisibleCount(OFFLINE_INITIAL_LOAD);
        offlineTextInputRef.current?.clear();
        setPendingOfflineUserText("");
        setIsOfflineGenerating(false);
        setActiveOfflineTarget(null);
        setContextMenuAnchor(null);
        setIsMultiSelectMode(false);
        setSelectedMessageIds(new Set());
        setShowConfirmMultiDelete(false);
        setEditingOfflineTarget(null);
        setEditingOfflineContent("");
        setOfflineTurns(loadChatOfflineTurns(session.id));

        // 进入聊天室时惰性结算超 24h 未领红包/转账并同步当前会话消息卡片状态
        if (!inspection) {
            try {
                settleAllExpiredPendingMoney({ sessionId: session.id });
            } catch (err) {
                console.warn("[ChatRoom] settleAllExpiredPendingMoney failed:", err);
            }
        }

        // Prewarm sticker cache for all relevant characters, then load messages
        const allMsgs = loadChatMessages(session.id);
        const inspectionMessages = inspection ? allMsgs.filter(message => ["user", "assistant"].includes(message.role) && !message.isRetracted && !["tool_call", "tool_result", "memory_write_request"].includes(message.mediaType ?? "")).slice(-20) : allMsgs;
        const msgs = inspection ? inspectionMessages : allMsgs.length > INITIAL_LOAD ? allMsgs.slice(-INITIAL_LOAD) : allMsgs;
        const nextHasMore = !inspection && allMsgs.length > INITIAL_LOAD;
        hasMoreRef.current = nextHasMore;
        setHasMore(nextHasMore);
        const charIds = session.isGroup && session.participantIds
            ? session.participantIds
            : [session.contactId];
        Promise.all(charIds.map(id => prewarmStickerCache(id))).then(() => {
            setStickerReady(true);
            needsInitialScrollRef.current = true;
            prevMsgCountRef.current = 0;
            visibleMessagesRef.current = msgs;
            setMessages(msgs);
        });

        // If a background generation is still in progress, show loading indicator.
        // Old or expired locks are cleared so the room cannot stay frozen forever.
        if (hasActiveGenerationLock(session.id)) {
            isGeneratingRef.current = true;
            setIsGenerating(true);
        } else {
            isGeneratingRef.current = false;
            setIsGenerating(false);
        }

        // Auto-reply logic for newly added friends with a greeting
        if (inspection || isUserPeerSession) return;
        const freshSession = loadChatSessions().find(s => s.id === session.id);
        const alreadyReplied = freshSession?.autoReplied;

        if (session.isGroup && !alreadyReplied && msgs.length === 1 && msgs[0].role === "system") {
            // Group chat initial greeting: single API call for all members
            const sessions2 = loadChatSessions();
            const sessIdx2 = sessions2.findIndex(s => s.id === session.id);
            if (sessIdx2 !== -1) {
                sessions2[sessIdx2].autoReplied = true;
                saveChatSessions(sessions2);
            }

            void runManagedGeneration({ history: msgs });
        } else if (!session.isGroup && !alreadyReplied &&
            msgs.length === 2 &&
            msgs[0].role === "system" && msgs[0].content.includes("已添加了") &&
            msgs[1].role === "user") {

            const sessions = loadChatSessions();
            const sessIdx = sessions.findIndex(s => s.id === session.id);
            if (sessIdx !== -1) {
                sessions[sessIdx].autoReplied = true;
                saveChatSessions(sessions);
            }

            void runManagedGeneration({ history: msgs, onDecline: triggerReply });
        }

        // Friend request accepted: trigger AI reply (localStorage flag set by handleAcceptFriendRequest)
        const pendingKey = PENDING_REPLY_PREFIX + session.id;
        if (kvGet(pendingKey)) {
            kvRemove(pendingKey);
            void runManagedGeneration({ history: msgs, onDecline: triggerReply });
        }
    }, [session.id]);

    const needsInitialScrollRef = useRef(true);
    const prevMsgCountRef = useRef(0);
    const forceScrollBottomRef = useRef(false);
    const loadingMoreRef = useRef(false);
    const loadMoreScrollRestoreRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
    const offlineLoadMoreRestoreRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
    const loadMoreAnchorRef = useRef<ScrollAnchorSnapshot | null>(null);
    const loadMoreResizeObserverRef = useRef<ResizeObserver | null>(null);
    const loadMoreAnchorTimerRef = useRef<number | null>(null);
    const initialScrollVersionRef = useRef(0);
    const pendingSearchJumpRef = useRef<PendingMessageJump | null>(null);
    const searchJumpHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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
    useEffect(() => () => {
        if (searchJumpHighlightTimerRef.current) clearTimeout(searchJumpHighlightTimerRef.current);
    }, []);

    const flashMessageHighlight = useCallback((messageId: string) => {
        setHighlightMessageId(messageId);
        if (searchJumpHighlightTimerRef.current) {
            clearTimeout(searchJumpHighlightTimerRef.current);
        }
        searchJumpHighlightTimerRef.current = setTimeout(() => {
            setHighlightMessageId(current => current === messageId ? null : current);
            searchJumpHighlightTimerRef.current = null;
        }, 2000);
    }, []);

    const captureScrollAnchor = useCallback((): ScrollAnchorSnapshot | null => {
        const el = scrollRef.current;
        if (!el) return null;
        const containerRect = el.getBoundingClientRect();
        const candidates = Array.from(el.querySelectorAll<HTMLElement>('[id^="message-"]'));
        for (const candidate of candidates) {
            const rect = candidate.getBoundingClientRect();
            if (rect.bottom <= containerRect.top) continue;
            if (rect.top >= containerRect.bottom) continue;
            return {
                messageId: candidate.id.replace(/^message-/, ""),
                offsetDelta: candidate.offsetTop - el.scrollTop,
            };
        }
        return null;
    }, []);

    const restoreScrollAnchor = useCallback((anchor: ScrollAnchorSnapshot | null): boolean => {
        const el = scrollRef.current;
        if (!el || !anchor) return false;
        const target = document.getElementById(`message-${anchor.messageId}`);
        if (!target) return false;
        el.scrollTop = target.offsetTop - anchor.offsetDelta;
        return true;
    }, []);

    const watchLoadMoreAnchorImages = useCallback((anchor: ScrollAnchorSnapshot | null) => {
        const el = scrollRef.current;
        if (!el || !anchor) {
            stopLoadMoreAnchorTracking();
            return;
        }
        const target = document.getElementById(`message-${anchor.messageId}`);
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
    }, [restoreScrollAnchor, stopLoadMoreAnchorTracking]);

    const loadMore = useCallback(() => {
        if (!hasMore || loadingMoreRef.current) return;
        stopLoadMoreAnchorTracking();
        loadingMoreRef.current = true;
        initialScrollVersionRef.current += 1;
        const el = scrollRef.current;
        if (el) {
            loadMoreAnchorRef.current = captureScrollAnchor();
            loadMoreScrollRestoreRef.current = {
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
            };
        }
        const allMsgs = loadChatMessages(session.id);
        const currentCount = messages.length;
        const nextCount = Math.min(currentCount + LOAD_MORE_COUNT, allMsgs.length);
        if (nextCount <= currentCount) {
            hasMoreRef.current = false;
            setHasMore(false);
            stopLoadMoreAnchorTracking();
            loadMoreScrollRestoreRef.current = null;
            loadingMoreRef.current = false;
            return;
        }
        const nextMessages = allMsgs.slice(-nextCount);
        const nextHasMore = nextCount < allMsgs.length;
        visibleMessagesRef.current = nextMessages;
        hasMoreRef.current = nextHasMore;
        setHasMore(nextHasMore);
        setMessages(nextMessages);
    }, [captureScrollAnchor, hasMore, messages.length, session.id, stopLoadMoreAnchorTracking]);
    // useLayoutEffect: runs synchronously after DOM mutation, before browser paint
    // Prevents flash of wrong scroll position, works reliably under transform: scale()
    const displayMessages = useMemo(() => {
        return [...messages, ...transientMessages]
            .map((msg, index) => ({ msg, index }))
            .sort((a, b) => {
                const orderDiff = compareChatMessages(a.msg, b.msg);
                return orderDiff !== 0 ? orderDiff : a.index - b.index;
            })
            .map(item => item.msg);
    }, [messages, transientMessages]);

    useLayoutEffect(() => {
        const el = scrollRef.current;
        const anchor = loadMoreAnchorRef.current;
        const loadMoreRestore = loadMoreScrollRestoreRef.current;
        if (loadMoreRestore) {
            if (el && !restoreScrollAnchor(anchor)) {
                el.scrollTop = loadMoreRestore.scrollTop + (el.scrollHeight - loadMoreRestore.scrollHeight);
            }
            loadMoreScrollRestoreRef.current = null;
            loadingMoreRef.current = false;
            prevMsgCountRef.current = displayMessages.length;
            watchLoadMoreAnchorImages(anchor);
            return;
        }

        const pendingJump = pendingSearchJumpRef.current;
        if (pendingJump && el) {
            const jumpIds = pendingJump.fallbackMessageId && pendingJump.fallbackMessageId !== pendingJump.messageId
                ? [pendingJump.messageId, pendingJump.fallbackMessageId]
                : [pendingJump.messageId];
            const targetId = jumpIds.find(id => document.getElementById(`message-${id}`));
            const target = targetId ? document.getElementById(`message-${targetId}`) as HTMLElement | null : null;
            if (targetId && target) {
                pendingSearchJumpRef.current = null;
                scrollElementWithinContainer(el, target, { behavior: "smooth", block: "center" });
                flashMessageHighlight(targetId);
            } else {
                pendingSearchJumpRef.current = null;
            }
            prevMsgCountRef.current = displayMessages.length;
            return;
        }

        if (needsInitialScrollRef.current && displayMessages.length > 0 && el) {
            needsInitialScrollRef.current = false;
            prevMsgCountRef.current = displayMessages.length;
            const scrollVersion = ++initialScrollVersionRef.current;

            // Wait for all images inside the scroll container to finish loading, then scroll once
            const imgs = Array.from(el.querySelectorAll("img"));
            const pending = imgs.filter(img => !img.complete);
            console.log(`[SCROLL] imgs total=${imgs.length}, pending=${pending.length}`);

            if (pending.length === 0) {
                el.scrollTop = el.scrollHeight;
                console.log(`[SCROLL] done (no pending), sH=${el.scrollHeight}`);
            } else {
                let loaded = 0;
                const onDone = () => {
                    loaded++;
                    if (loaded >= pending.length) {
                        if (initialScrollVersionRef.current !== scrollVersion || loadingMoreRef.current) return;
                        el.scrollTop = el.scrollHeight;
                        console.log(`[SCROLL] done (all loaded), sH=${el.scrollHeight}`);
                    }
                };
                for (const img of pending) {
                    img.addEventListener("load", onDone, { once: true });
                    img.addEventListener("error", onDone, { once: true });
                }
            }
        } else if ((displayMessages.length > prevMsgCountRef.current || forceScrollBottomRef.current) && el) {
            forceScrollBottomRef.current = false;
            el.scrollTop = el.scrollHeight;
        }
        prevMsgCountRef.current = displayMessages.length;
    }, [displayMessages, flashMessageHighlight, restoreScrollAnchor, watchLoadMoreAnchorImages]);

    useLayoutEffect(() => {
        if (!offlineMode) return;
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [offlineMode, offlineTurns.length, isOfflineGenerating, pendingOfflineUserText]);

    // 流式预览增量更新时跟随滚动到底：仅在用户本来就停在底部附近时跟随，
    // 用户上翻历史/查看旧消息时绝不拽回底部（否则长回复生成中根本无法阅读）。
    const isNearBottomRef = useRef(true);
    useEffect(() => {
        const el = scrollRef.current;
        if (!el) return;
        const onScroll = () => {
            // 距底部 < 120px 视为"在底部附近"；用户上翻即停用自动跟随
            isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        };
        el.addEventListener("scroll", onScroll, { passive: true });
        return () => el.removeEventListener("scroll", onScroll);
    }, []);
    // 只在接近底部时才跟随，且用 rAF 合并到下一帧，避免每帧 setState 后 layout 抖动
    const streamFollowRef = useRef(0);
    const followStreamScroll = useCallback(() => {
        if (streamFollowRef.current) return;
        streamFollowRef.current = window.requestAnimationFrame(() => {
            streamFollowRef.current = 0;
            if (!isNearBottomRef.current) return;
            const el = scrollRef.current;
            if (el) el.scrollTop = el.scrollHeight;
        });
    }, []);
    useLayoutEffect(() => {
        if (!offlineStreamPreview) return;
        followStreamScroll();
    }, [offlineStreamPreview, offlineMode, followStreamScroll]);

    // 低内存保护模式：群聊收紧到 60/45（单聊 80/60），避免旧消息叠加单轮 20+ 条新气泡瞬间顶爆 iOS WebKit DOM 内存
    const LOW_MEMORY_DOM_CAP = session.isGroup ? 60 : 80;
    const LOW_MEMORY_TRIM_KEEP = session.isGroup ? 45 : 60;
    const trimVisibleMessagesIfNeeded = useCallback(() => {
        if (!lowMemoryProtection) return;
        if (!isNearBottomRef.current) return;
        if (visibleMessagesRef.current.length <= LOW_MEMORY_DOM_CAP) return;
        const trimmed = visibleMessagesRef.current.slice(-LOW_MEMORY_TRIM_KEEP);
        visibleMessagesRef.current = trimmed;
        hasMoreRef.current = true;
        setHasMore(true);
        setMessages(trimmed);
    }, [lowMemoryProtection, LOW_MEMORY_DOM_CAP, LOW_MEMORY_TRIM_KEEP]);

    useEffect(() => {
        const el = scrollRef.current;
        if (!el || !lowMemoryProtection) return;
        let trimTimer: ReturnType<typeof setTimeout> | null = null;
        const onScrollTrim = () => {
            if (!isNearBottomRef.current) return;
            if (visibleMessagesRef.current.length <= LOW_MEMORY_DOM_CAP) return;
            if (trimTimer !== null) clearTimeout(trimTimer);
            trimTimer = setTimeout(() => {
                trimTimer = null;
                trimVisibleMessagesIfNeeded();
            }, 220);
        };
        el.addEventListener("scroll", onScrollTrim, { passive: true });
        return () => {
            el.removeEventListener("scroll", onScrollTrim);
            if (trimTimer !== null) clearTimeout(trimTimer);
        };
    }, [lowMemoryProtection, LOW_MEMORY_DOM_CAP, trimVisibleMessagesIfNeeded]);

    // 卸载/切会话时清理流式预览、调试 store 引用与挂起的 rAF 帧，防止内存滞留
    useEffect(() => {
        return () => {
            clearChatStreamPreview(session.id);
            clearDebugChatState();
            if (streamParseFrameRef.current) cancelAnimationFrame(streamParseFrameRef.current);
            if (groupStreamThrottleTimerRef.current !== null) {
                clearTimeout(groupStreamThrottleTimerRef.current);
                groupStreamThrottleTimerRef.current = null;
            }
            if (offlineStreamFrameRef.current) cancelAnimationFrame(offlineStreamFrameRef.current);
            if (streamFollowRef.current) cancelAnimationFrame(streamFollowRef.current);
            streamParseFrameRef.current = 0;
            offlineStreamFrameRef.current = 0;
            streamFollowRef.current = 0;
        };
    }, []);

    // Sync current session+messages to debug store for DebugPromptPanel
    useEffect(() => {
        setDebugChatState({ session, messages });
        return () => { setDebugChatState(null); };
    }, [session, messages]);

    // Listen for AI-initiated call triggers from follow-up service
    useEffect(() => {
        const handler = (e: Event) => {
            const detail = (e as CustomEvent).detail;
            if (detail?.sessionId === session.id) {
                // Only handle call if this ChatRoom is currently visible
                if (!isChatRoomElementVisible(wrapperRef.current)) return;
                setCallInitiator("character");
                if (detail.type === "voice") setShowVoiceCall(true);
                else if (detail.type === "video") setShowVideoCall(true);
                // Dismiss the global incoming-call bar (if showing)
                window.dispatchEvent(new CustomEvent("incoming-call-dismiss"));
            }
        };
        window.addEventListener("ai-call-trigger", handler);
        return () => window.removeEventListener("ai-call-trigger", handler);
    }, [session.id]);

    // Helper: handle AI accepting/declining user's red packet or transfer
    const buildAssistantActionEditMeta = (rawResponseText: string) => ({
        responseBatchId: createResponseBatchId(),
        rawResponseText,
    });

    const handleAIMediaAction = (actionType: string, charN: string, userN: string) => {
        // 从持久存储读取最新消息，避免 React 闭包陈旧导致找不到刚发送的 accountTxId
        const targetMediaType = actionType.includes("payment_request")
            ? "payment_request"
            : actionType.includes("red_packet") ? "red_packet" : "transfer";
        const latestSessionMsgs = loadChatMessages(session.id);
        const searchPool = latestSessionMsgs.length > 0 ? latestSessionMsgs : messages;
        const targetMsg = [...searchPool].reverse().find(
            m => m.role === "user" && m.mediaType === targetMediaType && m.mediaData?.status === "pending"
        );
        if (!targetMsg) return;

        let newStatus: "opened" | "received" | "declined" | "paid";
        let sysText: string;
        let rawResponseText: string;
        if (actionType === "accept_red_packet") {
            newStatus = "opened";
            const amt = targetMsg.mediaData?.amount;
            const amtStr = amt != null ? `，金额:${amt}元` : "";
            sysText = `${charN}领取了${userN}的红包${amtStr}`;
            rawResponseText = `[${charN}领取了${userN}的红包]`;
        } else if (actionType === "decline_red_packet") {
            newStatus = "declined";
            sysText = `${charN}退回了${userN}的红包`;
            rawResponseText = `[${charN}退回了${userN}的红包]`;
        } else if (actionType === "accept_transfer") {
            newStatus = "received";
            sysText = `${charN}领取了${userN}的转账`;
            rawResponseText = `[${charN}领取了${userN}的转账]`;
        } else if (actionType === "accept_payment_request") {
            const settled = settleShoppingPaymentRequest({
                orderId: targetMsg.mediaData?.shoppingOrderId,
                requestId: targetMsg.mediaData?.paymentRequestId,
                accepted: true,
                payerCharacterId: session.contactId,
                payerCharacterName: charN,
            });
            if (settled && settled.paymentStatus !== "paid_by_character") {
                newStatus = "declined";
                sysText = `${charN}尝试代付但余额不足，代付未完成`;
                rawResponseText = `[${charN}代付失败：余额不足]`;
            } else {
                newStatus = "paid";
                sysText = `${charN}接受了${userN}的代付请求`;
                rawResponseText = `[${charN}接受了${userN}的代付]`;
            }
        } else if (actionType === "decline_payment_request") {
            newStatus = "declined";
            sysText = `${charN}拒绝了${userN}的代付请求`;
            rawResponseText = `[${charN}拒绝了${userN}的代付]`;
            settleShoppingPaymentRequest({
                orderId: targetMsg.mediaData?.shoppingOrderId,
                requestId: targetMsg.mediaData?.paymentRequestId,
                accepted: false,
                payerCharacterId: session.contactId,
                payerCharacterName: charN,
            });
        } else {
            newStatus = "declined";
            sysText = `${charN}拒收了${userN}的转账`;
            rawResponseText = `[${charN}拒收了${userN}的转账]`;
        }

        const refundReason = actionType === "decline_red_packet" ? "红包退回" : actionType === "decline_transfer" ? "转账退回" : null;
        const charAccountId = !session.isGroup && session.contactId ? getCharAccountId(session.contactId) : null;
        const accountTxId = targetMsg.mediaData?.accountTxId || targetMsg.mediaData?.walletTransactionId;
        const txType: "red_packet" | "transfer" = targetMediaType === "red_packet" ? "red_packet" : "transfer";
        const rawAmt = Math.round(Number(targetMsg.mediaData?.amount ?? 0));
        let nextBaseMediaData = targetMsg.mediaData;
        const senderUserAccountId = resolveRoomEffectiveUserAccountId(targetMsg.senderEntityId || currentUserId);
        if (charAccountId && (actionType === "accept_red_packet" || actionType === "accept_transfer")) {
            let settled: { ok: boolean; expired?: boolean } = accountTxId ? acceptUnifiedTx(accountTxId, charAccountId) : { ok: false };
            if (!settled.ok && settled.expired) {
                const expiredData = { ...targetMsg.mediaData, status: "expired" as const };
                updateMessageMediaData(targetMsg.id, expiredData);
                setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: expiredData } : m));
                return;
            }
            if (!settled.ok) {
                settled = resolvePendingTxByFallback({
                    fromAccountId: senderUserAccountId,
                    toAccountId: charAccountId,
                    type: txType,
                    amount: rawAmt,
                    accept: true,
                });
                if (!settled.ok && settled.expired) {
                    const expiredData = { ...targetMsg.mediaData, status: "expired" as const };
                    updateMessageMediaData(targetMsg.id, expiredData);
                    setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: expiredData } : m));
                    return;
                }
            }
            if (!settled.ok && !accountTxId && rawAmt > 0) {
                // 兼容历史旧消息（账本里没有在途记录时补记角色入账）
                earnRealAccount(charAccountId, {
                    amount: rawAmt,
                    title: actionType === "accept_red_packet" ? `领取${userN}红包` : `收${userN}转账`,
                    category: actionType === "accept_red_packet" ? "红包" : "转账",
                    source: actionType === "accept_red_packet" ? "red_packet" : "transfer",
                });
            }
        } else if (charAccountId && (actionType === "decline_red_packet" || actionType === "decline_transfer")) {
            let declined = accountTxId ? declineUnifiedTx(accountTxId, charAccountId) : { ok: false };
            if (!declined.ok) {
                declined = resolvePendingTxByFallback({
                    fromAccountId: senderUserAccountId,
                    toAccountId: charAccountId,
                    type: txType,
                    amount: rawAmt,
                    accept: false,
                });
            }
            if (declined.ok) {
                nextBaseMediaData = { ...targetMsg.mediaData, walletRefundTransactionId: `acct_refund_${accountTxId || "fallback"}` };
            } else if (refundReason && !accountTxId) {
                nextBaseMediaData = refundOutgoingMoneyMessage(targetMsg, refundReason);
            }
        } else if (refundReason) {
            nextBaseMediaData = refundOutgoingMoneyMessage(targetMsg, refundReason);
        }
        const updatedMediaData = {
            ...nextBaseMediaData,
            status: newStatus,
            ...(targetMediaType === "payment_request" ? {
                paymentResolvedAt: new Date().toISOString(),
                paymentPayerId: session.contactId,
                paymentPayerName: charN,
            } : {}),
        };
        updateMessageMediaData(targetMsg.id, updatedMediaData);
        setMessages(prev => prev.map(m =>
            m.id === targetMsg.id ? { ...m, mediaData: updatedMediaData } : m
        ));
        // Insert action notification (correct role + mediaType for prompt formatting)
        const effectiveMediaType =
            actionType === "accept_payment_request" && newStatus === "declined"
                ? "decline_payment_request"
                : actionType;
        const sysMsg = pushChatMessage({
            sessionId: session.id,
            role: "assistant",
            content: sysText,
            mediaType: effectiveMediaType as ChatMessage["mediaType"],
            ...buildAssistantActionEditMeta(rawResponseText),
        });
        setMessages(prev => [...prev, sysMsg]);
    };

    // ── 群聊红包/转账动作处理 ──
    // 获取消息发送人显示名（user→用户名，assistant→角色名）
    const getMsgSender = (m: ChatMessage) =>
        m.role === "user" ? (userIdentity?.name || "你") : (m.senderName || "未知");

    // 红包：按 ownerName 匹配发送人，领取/退回
    // 拼手气红包：随机分配金额（二倍均值法）
    const calcRedPacketShare = (totalAmount: number, claimedAmounts: Record<string, number>, totalRecipients: number): number => {
        const claimedTotal = Object.values(claimedAmounts).reduce((s, v) => s + v, 0);
        const remaining = totalAmount - claimedTotal;
        const claimedCount = Object.keys(claimedAmounts).length;
        const leftCount = totalRecipients - claimedCount;
        if (leftCount <= 1) return Math.round(remaining * 100) / 100; // 最后一个人拿剩余
        const avg = remaining / leftCount;
        const max = avg * 2;
        const share = Math.max(0.01, Math.random() * max);
        return Math.round(Math.min(share, remaining - 0.01 * (leftCount - 1)) * 100) / 100;
    };

    const handleGroupRedPacketAction = (action: "accept" | "decline", claimerName: string, ownerName?: string, claimerCharacterId?: string) => {
        // 从 localStorage 读最新数据，避免 processGroupParts 循环中多人领取时闭包过期
        const freshMessages = loadChatMessages(session.id);
        const targetMsg = [...freshMessages].reverse().find(m => {
            if (m.mediaType !== "red_packet") return false;
            if (m.mediaData?.status !== "pending" && m.mediaData?.status !== "opened") return false;
            // 已被领完的跳过
            if (m.mediaData?.status === "opened") {
                const cnt = m.mediaData?.count || 1;
                if ((m.mediaData?.claimedBy?.length || 0) >= cnt) return false;
            }
            if (!ownerName) return true;
            return getMsgSender(m) === ownerName;
        });
        if (!targetMsg) return;
        // 已领过的不能重复领
        if (targetMsg.mediaData?.claimedBy?.includes(claimerName)) return;
        const owner = ownerName || getMsgSender(targetMsg);
        const ownerDisplay = owner === (userIdentity?.name) ? "你" : owner;
        // 发红包的人自己不能领
        if (claimerName === owner) return;
        const totalRecipients = targetMsg.mediaData?.count || 1;
        // 已领满则拒绝
        if ((targetMsg.mediaData?.claimedBy?.length || 0) >= totalRecipients) return;
        if (action === "accept") {
            const prevAmounts = targetMsg.mediaData?.claimedAmounts || {};
            const poolTx = targetMsg.mediaData?.accountTxId ? getGroupRedPacketTx(targetMsg.mediaData.accountTxId) : undefined;
            let share: number;
            let allClaimed: boolean;
            if (poolTx?.isGroupPool) {
                // 新式群聊拼手气红包：按 AI 成员各自账户走统一在途账本，整数分配且严格幂等防重领
                const resolvedCharId = claimerCharacterId || groupCharacters.find(c => c.name === claimerName)?.id;
                if (!resolvedCharId) return;
                const claimRes = claimRealGroupRedPacket({
                    txId: poolTx.id,
                    fromAccountId: poolTx.fromAccountId,
                    claimerAccountId: getCharAccountId(resolvedCharId),
                    claimerName,
                });
                if (!claimRes.ok) {
                    if (claimRes.expired) {
                        const expiredData = { ...targetMsg.mediaData, status: "expired" as const };
                        updateMessageMediaData(targetMsg.id, expiredData);
                        setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: expiredData } : m));
                    } else if (claimRes.exhausted) {
                        const doneData = { ...targetMsg.mediaData, status: "opened" as const };
                        updateMessageMediaData(targetMsg.id, doneData);
                        setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: doneData } : m));
                    }
                    return;
                }
                // 幂等保护：该角色账户已领过，不重复发系统消息也不重复入账
                if (claimRes.alreadyClaimed) return;
                share = claimRes.claimedAmount ?? 0;
                allClaimed = (claimRes.remainingCount ?? 0) <= 0 || ((targetMsg.mediaData?.claimedBy?.length || 0) + 1) >= totalRecipients;
            } else {
                // 改造前已发出的旧式群红包或纯剧情红包：保持原行为，不做迁移
                share = calcRedPacketShare(targetMsg.mediaData?.amount || 0, prevAmounts, totalRecipients);
                allClaimed = ((targetMsg.mediaData?.claimedBy?.length || 0) + 1) >= totalRecipients;
            }
            const claimedBy = [...(targetMsg.mediaData?.claimedBy || []), claimerName];
            const claimedAmounts = { ...prevAmounts, [claimerName]: share };
            // 所有人都领完才标记 opened，否则保持 pending 让其他人继续领
            const newStatus = allClaimed ? "opened" as const : "pending" as const;
            const updatedData = { ...targetMsg.mediaData, status: newStatus, claimedBy, claimedAmounts };
            updateMessageMediaData(targetMsg.id, updatedData);
            setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: updatedData } : m));
            const sysMsg = pushChatMessage({
                sessionId: session.id,
                role: "assistant",
                content: `${claimerName}领取了${ownerDisplay}的红包，金额:${share}元`,
                mediaType: "accept_red_packet",
                mediaData: { claimer: claimerName, owner: ownerDisplay },
                senderName: claimerName,
                ...buildAssistantActionEditMeta(`[${claimerName}领取了${ownerDisplay}的红包]`),
            });
            setMessages(prev => [...prev, sysMsg]);
        } else {
            const sysMsg = pushChatMessage({
                sessionId: session.id,
                role: "assistant",
                content: `${claimerName}退回了${ownerDisplay}的红包`,
                mediaType: "decline_red_packet",
                mediaData: { claimer: claimerName, owner: ownerDisplay },
                senderName: claimerName,
                ...buildAssistantActionEditMeta(`[${claimerName}退回了${ownerDisplay}的红包]`),
            });
            setMessages(prev => [...prev, sysMsg]);
        }
    };

    // 转账：按 ownerName 匹配发送人，且验证 claimerName === recipientName，并同步核销统一账本防重退/漏入账
    const handleGroupTransferAction = (action: "accept" | "decline", claimerName: string, ownerName?: string, claimerCharacterId?: string) => {
        const freshMessages = loadChatMessages(session.id);
        const targetMsg = [...freshMessages].reverse().find(m => {
            if (m.mediaType !== "transfer" || m.mediaData?.status !== "pending") return false;
            if (!ownerName) return true;
            const sender = m.mediaData?.senderName || getMsgSender(m);
            return sender === ownerName;
        });
        if (!targetMsg) return;
        // 验证：只有收款人才能接受/拒收
        const recipient = targetMsg.mediaData?.recipientName;
        if (recipient && recipient !== claimerName) return; // 非收款人，操作无效
        const owner = ownerName || targetMsg.mediaData?.senderName || getMsgSender(targetMsg);
        const ownerDisplay = owner === (userIdentity?.name) ? "你" : owner;
        const isAccept = action === "accept";
        const accountTxId = targetMsg.mediaData?.accountTxId;
        const resolvedCharId = claimerCharacterId
            || (targetMsg.mediaData?.recipientId && !targetMsg.mediaData.recipientId.startsWith("user:") ? targetMsg.mediaData.recipientId : undefined)
            || groupCharacters.find(c => c.name === claimerName)?.id;
        const receiverAccountId = resolvedCharId ? getCharAccountId(resolvedCharId) : null;

        let nextBaseMediaData = targetMsg.mediaData;
        if (accountTxId && receiverAccountId) {
            if (isAccept) {
                const res = acceptUnifiedTx(accountTxId, receiverAccountId);
                if (!res.ok) {
                    if (res.expired) {
                        const expiredData = { ...targetMsg.mediaData, status: "expired" as const };
                        updateMessageMediaData(targetMsg.id, expiredData);
                        setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: expiredData } : m));
                    }
                    return;
                }
            } else {
                const res = declineUnifiedTx(accountTxId, receiverAccountId);
                if (res.ok) {
                    nextBaseMediaData = { ...targetMsg.mediaData, walletRefundTransactionId: `acct_refund_${accountTxId}` };
                }
            }
        } else if (!isAccept && targetMsg.role === "user" && !accountTxId) {
            // 仅兼容历史无 accountTxId 的旧式群转账退款（有 accountTxId 的已由 declineUnifiedTx 原路退回，严禁双倍退款）
            nextBaseMediaData = refundOutgoingMoneyMessage(targetMsg, "转账退回");
        }

        const newStatus = isAccept ? "received" as const : "declined" as const;
        const updatedData = { ...nextBaseMediaData, status: newStatus };
        updateMessageMediaData(targetMsg.id, updatedData);
        setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: updatedData } : m));
        const sysText = isAccept
            ? `${claimerName}领取了${ownerDisplay}的转账`
            : `${claimerName}退回了${ownerDisplay}的转账`;
        const sysMsg = pushChatMessage({
            sessionId: session.id,
            role: "assistant",
            content: sysText,
            mediaType: isAccept ? "accept_transfer" : "decline_transfer",
            mediaData: { claimer: claimerName, owner: ownerDisplay },
            senderName: claimerName,
            ...buildAssistantActionEditMeta(
                isAccept
                    ? `[${claimerName}领取了${ownerDisplay}的转账]`
                    : `[${claimerName}退回了${ownerDisplay}的转账]`
            ),
        });
        setMessages(prev => [...prev, sysMsg]);
    };

    const handleGroupPaymentRequestAction = (action: "accept" | "decline", claimerName: string, ownerName?: string) => {
        const freshMessages = loadChatMessages(session.id);
        const targetMsg = [...freshMessages].reverse().find(m => {
            if (m.mediaType !== "payment_request" || m.mediaData?.status !== "pending") return false;
            if (!ownerName) return true;
            const sender = m.mediaData?.paymentRequesterName || m.mediaData?.senderName || getMsgSender(m);
            return sender === ownerName;
        });
        if (!targetMsg) return;
        const owner = ownerName || targetMsg.mediaData?.paymentRequesterName || targetMsg.mediaData?.senderName || getMsgSender(targetMsg);
        const ownerDisplay = owner === (userIdentity?.name) ? "你" : owner;
        const isAccept = action === "accept";
        let paymentInsufficient = false;
        if (targetMsg.role === "user") {
            const settled = settleShoppingPaymentRequest({
                orderId: targetMsg.mediaData?.shoppingOrderId,
                requestId: targetMsg.mediaData?.paymentRequestId,
                accepted: isAccept,
                payerCharacterName: claimerName,
            });
            if (isAccept && settled && settled.paymentStatus !== "paid_by_character") {
                paymentInsufficient = true;
            }
        }
        const effectivePaid = isAccept && !paymentInsufficient;
        const updatedData = {
            ...targetMsg.mediaData,
            status: effectivePaid ? "paid" as const : "declined" as const,
            paymentResolvedAt: new Date().toISOString(),
            paymentPayerName: claimerName,
        };
        updateMessageMediaData(targetMsg.id, updatedData);
        setMessages(prev => prev.map(m => m.id === targetMsg.id ? { ...m, mediaData: updatedData } : m));
        const sysText = paymentInsufficient
            ? `${claimerName}尝试接受${ownerDisplay}的代付请求，但余额不足扣款失败`
            : isAccept
                ? `${claimerName}接受了${ownerDisplay}的代付请求`
                : `${claimerName}拒绝了${ownerDisplay}的代付请求`;
        const sysMsg = pushChatMessage({
            sessionId: session.id,
            role: "assistant",
            content: sysText,
            mediaType: isAccept ? "accept_payment_request" : "decline_payment_request",
            mediaData: { claimer: claimerName, owner: ownerDisplay },
            senderName: claimerName,
            ...buildAssistantActionEditMeta(
                isAccept
                    ? `[${claimerName}接受了${ownerDisplay}的代付]`
                    : `[${claimerName}拒绝了${ownerDisplay}的代付]`
            ),
        });
        setMessages(prev => [...prev, sysMsg]);
    };

    // Group admin action from AI output: validate permission + apply.
    // Returns display fields, or null when the tag must be silently dropped.
    const applyAIGroupAdminAction = (actorCharacterId: string, data: ChatMessage["mediaData"]) => {
        if (!session.isGroup || !data?.adminAction) return null;
        const action = data.adminAction as GroupAdminAction;
        const userN = userIdentity?.name || "用户";
        const actorKey = resolveGroupMemberKeyByName(session, data.adminActorName || "", userN);
        // 执行人必须是输出该标签的角色本人
        if (!actorKey || actorKey !== actorCharacterId) return null;
        const targetKey = resolveGroupMemberKeyByName(session, data.adminTargetName || "", userN, { includeOutsiders: action === "invite" });
        if (!targetKey) return null;
        if (!canGroupAdminAct(session, actorKey, action, targetKey)) return null;
        applyGroupAdminAction(session, action, actorKey, targetKey, data.adminMuteMinutes);
        const actorDisplay = getGroupMemberDisplayName(actorKey, userN);
        const targetDisplay = getGroupMemberDisplayName(targetKey, userN);
        return {
            content: buildGroupAdminNoticeText(action, actorDisplay, targetDisplay, data.adminMuteMinutes),
            mediaData: {
                adminAction: action,
                adminActorName: actorDisplay,
                adminTargetName: targetDisplay,
                ...(action === "mute" ? { adminMuteMinutes: data.adminMuteMinutes || 10 } : {}),
            } as ChatMessage["mediaData"],
            senderName: actorDisplay,
        };
    };

    // Helper: process group chat AI response parts with media filtering
    const processGroupParts = async (
        results: { characterId: string; characterName: string; responseText: string }[],
        msgsSetter: typeof setMessages,
        guard?: GenerationRunGuard,
        roundReasoning?: string,
        // 流式生成已让用户看着内容长出来了：落库改为立即放出，跳过 800ms 模拟打字节奏，
        // 否则预览流完一遍后消息又逐条「重播」一遍，观感像两次流式
        revealOptions?: { instantReveal?: boolean },
    ) => {
        throwIfGenerationStopped(guard);
        const responseRoundId = createResponseRoundId();
        const editableResponseText = buildEditableGroupRoundText(results);
        let roundEditableAttached = !editableResponseText;
        const takeRoundEditableText = (): string | undefined => {
            if (roundEditableAttached) return undefined;
            roundEditableAttached = true;
            return editableResponseText;
        };
        // 群聊一轮回复只有一份思维链，挂到本轮第一条落库消息上
        let reasoningAttached = !roundReasoning;
        const takeRoundReasoning = (): string | undefined => {
            if (reasoningAttached) return undefined;
            reasoningAttached = true;
            return roundReasoning;
        };
        const pendingImageTasks: Array<{ message: ChatMessage; characterId: string }> = [];
        // 单次线性扫描预取本轮全部发言角色的最新状态值，避免循环 N 次全表过滤排序
        const currentStateByCharacter = getLatestCharacterStateValuesBatch(results.map(r => r.characterId));
        const getCurrentStateForCharacter = (characterId: string): StateValue[] => {
            return currentStateByCharacter.get(characterId) || [];
        };

        type PendingGroupPersistItem = {
            draft: AssistantMessageDraft;
            characterId: string;
            noticeSender?: string;
            noticeBody?: string;
        };
        const pendingPersistItems: PendingGroupPersistItem[] = [];
        const queuedForReveal: Array<{ msg: ChatMessage; noticeBody?: string }> = [];

        let totalPersistedCount = 0;
        let expectedDomCount = visibleMessagesRef.current.length;

        const appendUniqueToState = (items: ChatMessage[]) => {
            if (items.length === 0) return;
            const prevSnapshot = visibleMessagesRef.current;
            const prevIds = new Set(prevSnapshot.map(m => m.id));
            let uniqueAddCount = 0;
            for (const item of items) {
                if (!prevIds.has(item.id)) uniqueAddCount += 1;
            }
            const nextTotal = prevSnapshot.length + uniqueAddCount;
            const willTrim = lowMemoryProtection && nextTotal > LOW_MEMORY_DOM_CAP;
            expectedDomCount = willTrim ? LOW_MEMORY_TRIM_KEEP : nextTotal;
            if (willTrim) {
                forceScrollBottomRef.current = true;
            }
            msgsSetter(prev => {
                const existingIds = new Set(prev.map(m => m.id));
                const nextAdditions = items.filter(m => !existingIds.has(m.id));
                if (nextAdditions.length === 0) return prev;
                const merged = [...prev, ...nextAdditions];
                // 低内存保护：追加新气泡时当场执行 DOM 封顶裁剪（不再依赖滚动状态或等用户手动滑动才裁）
                if (lowMemoryProtection && merged.length > LOW_MEMORY_DOM_CAP) {
                    const trimmed = merged.slice(-LOW_MEMORY_TRIM_KEEP);
                    visibleMessagesRef.current = trimmed;
                    return trimmed;
                }
                visibleMessagesRef.current = merged;
                return merged;
            });
            if (willTrim && !hasMoreRef.current) {
                hasMoreRef.current = true;
                setHasMore(true);
            }
        };

        // 一次性批量落盘当前攒好的草稿：1 次 bulkPut、1 次 session 更新、1 次事件广播；
        // flushToUiImmediately 仅在紧跟同轮红包/转账/代付状态变更前启用，确保账本动作与 UI 严格保序。
        const flushPendingPersistItems = (flushToUiImmediately = false) => {
            if (pendingPersistItems.length === 0) return;
            const batchSnapshot = pendingPersistItems.splice(0, pendingPersistItems.length);
            const savedList = pushChatMessagesBatch(batchSnapshot.map(item => item.draft));
            totalPersistedCount += savedList.length;
            for (let i = 0; i < savedList.length; i += 1) {
                const saved = savedList[i];
                const meta = batchSnapshot[i];
                // 仅收集真正处于 pending 生图状态的图片气泡，绝不把普通文字/表情消息误记入生图任务，
                // 也避免在 UI 首帧渲染前就提前并发启动多路生图请求。
                if (isPendingChatGeneratedImageMessage(saved)) {
                    pendingImageTasks.push({ message: saved, characterId: meta.characterId });
                }
                const noticeText = meta.noticeBody
                    ? `${meta.noticeSender || saved.senderName || "群成员"}: ${meta.noticeBody}`.slice(0, 80)
                    : undefined;
                queuedForReveal.push({ msg: saved, noticeBody: noticeText });
            }
            if (flushToUiImmediately && queuedForReveal.length > 0) {
                const toShow = queuedForReveal.splice(0, queuedForReveal.length);
                appendUniqueToState(toShow.map(item => item.msg));
            }
        };

        for (const r of results) {
            throwIfGenerationStopped(guard);
            // 被踢出或禁言中的角色本轮不再发声
            if (!(session.participantIds || []).includes(r.characterId)) continue;
            if (isGroupMuted(session, r.characterId)) continue;
            const responseBatchId = createResponseBatchId();
            let batchRawAttached = !r.responseText;
            const takeBatchRawText = (): string | undefined => {
                if (batchRawAttached) return undefined;
                batchRawAttached = true;
                return r.responseText;
            };
            const groupResponseText = applyListeningRoomReply(r.responseText, session.id, r.characterId, responseBatchId);
            const {
                parts: rawParts,
                stateValues,
                freshStateValues,
                statusPanel,
                innerMonologue,
                lifeStatusUpdate: groupLifeStatusUpdate,
                scheduleChangeProposal: groupScheduleChangeProposal,
                lifeCommitmentUpdate: groupCommitmentUpdate,
                calendarReminders: groupCalendarReminders,
                accountProposals: groupAccountProposals,
            } = parseAIResponse(groupResponseText, getCurrentStateForCharacter(r.characterId));
            const groupShopShareParts: ParsedMessagePart[] = [];
            if (groupAccountProposals && groupAccountProposals.length > 0) {
                for (const prop of groupAccountProposals) {
                    if (prop.kind === "shop_share_product") {
                        const snap = resolveRealShopProductForCharacterShare(
                            prop.query,
                            r.characterId,
                            prop.skuHint,
                        );
                        if (snap) {
                            groupShopShareParts.push({
                                content: formatShopProductShareForPrompt(snap),
                                mediaType: "shop_product_share",
                                mediaData: {
                                    shopProductShare: snap,
                                    label: snap.name,
                                },
                            });
                        }
                    }
                }
            }
            const hasGroupCalendarUpdates = Boolean(
                groupLifeStatusUpdate
                || groupScheduleChangeProposal?.activity
                || (groupCalendarReminders && groupCalendarReminders.length > 0)
                || groupCommitmentUpdate,
            );
            if (isCalendarLinkedToApps() && hasGroupCalendarUpdates) {
                // 群聊回复后的日程/备忘录重活入错峰队列，并锁定当次回复的 sessionId / characterId / targetUserId
                const lockedGroupSessionId = session.id;
                const lockedGroupCharId = r.characterId;
                const lockedGroupTargetUserId = resolveSessionTargetOwnerEntityId(session) || currentUserId || "";
                const lockedGroupName = session.groupName || "群聊";
                const lockedParticipantIds = [...(session.participantIds || [r.characterId])].filter(Boolean);
                const lockedLifeStatus = groupLifeStatusUpdate;
                const lockedScheduleProposal = groupScheduleChangeProposal;
                const lockedCalendarReminders = [...(groupCalendarReminders || [])];
                const lockedCommitment = groupCommitmentUpdate;
                enqueuePostReplyTask({
                    id: `group-calendar-sync:${lockedGroupSessionId}:${lockedGroupCharId}`,
                    delayMs: 1200,
                    scope: {
                        sessionId: lockedGroupSessionId,
                        characterId: lockedGroupCharId,
                        targetUserId: lockedGroupTargetUserId,
                    },
                    run: (scope) => {
                        if (lockedLifeStatus) {
                            recordChatLifeDecision(scope.characterId, lockedLifeStatus);
                        }
                        const groupChange = lockedScheduleProposal ?? lockedLifeStatus;
                        if (groupChange?.activity) {
                            proposeScheduleChangeFromInteraction({
                                characterId: scope.characterId,
                                source: "chat",
                                activity: groupChange.activity,
                                location: groupChange.location,
                                availability: groupChange.availability,
                                durationMinutes: groupChange.durationMinutes,
                                note: lockedScheduleProposal?.note,
                            });
                        }
                        const remindersToSave = [...lockedCalendarReminders];
                        if (lockedCommitment?.kind === "once" && lockedCommitment.targetDate) {
                            remindersToSave.push({
                                date: lockedCommitment.targetDate,
                                startTime: "10:00",
                                endTime: "11:30",
                                title: lockedCommitment.title,
                                location: "",
                            });
                        }
                        if (remindersToSave.length > 0) {
                            const count = recordCalendarRemindersFromInteraction({
                                characterIds: lockedParticipantIds,
                                reminders: remindersToSave,
                                source: "group_chat",
                                alsoWriteUserCalendar: true,
                                sourceLabel: `群聊「${lockedGroupName}」约定`,
                            });
                            for (const cid of lockedParticipantIds) {
                                for (const rem of remindersToSave) {
                                    upsertLifeCommitment(cid, {
                                        kind: "once",
                                        title: rem.title,
                                        targetDate: rem.date,
                                        detail: rem.location ? `地点：${rem.location}` : undefined,
                                    });
                                }
                            }
                            if (count > 0 && mountedRef.current) {
                                showChatToast(`📌 已记入日历备忘：${remindersToSave[0].date.slice(5)} ${remindersToSave[0].title}`);
                            }
                        }
                    },
                });
            }
            const parts = [...stripInvalidStickerParts(rawParts, r.characterId), ...groupShopShareParts];
            let attachedState = false;
            for (const part of parts) {
                throwIfGenerationStopped(guard);
                // Filter action types
                if (part.mediaType === "voice_call" || part.mediaType === "video_call") {
                    if (session.isSpectator) continue; // 围观群不能把用户卷进群通话
                    const callType = part.mediaType === "voice_call" ? "voice" : "video";
                    const isHidden = !mountedRef.current || !isChatRoomElementVisible(wrapperRef.current);
                    if (isHidden) {
                        window.dispatchEvent(new CustomEvent("ai-call-trigger", {
                            detail: { sessionId: session.id, type: callType, characterName: r.characterName },
                        }));
                    } else {
                        setCallInitiator("character");
                        setCallInitiatorName(r.characterName);
                        if (callType === "voice") setShowVoiceCall(true);
                        else setShowVideoCall(true);
                    }
                    continue;
                }
                if (part.mediaType === "accept_red_packet") {
                    throwIfGenerationStopped(guard);
                    // 先把同轮前置草稿（如刚发出的群红包）落盘，保证紧随其后的领取动作能精准找到并守恒入账
                    flushPendingPersistItems(true);
                    const claimer = part.mediaData?.claimer || r.characterName;
                    const owner = part.mediaData?.owner;
                    handleGroupRedPacketAction("accept", claimer, owner, claimer === r.characterName ? r.characterId : undefined);
                    continue;
                }
                if (part.mediaType === "decline_red_packet") {
                    throwIfGenerationStopped(guard);
                    flushPendingPersistItems(true);
                    const claimer = part.mediaData?.claimer || r.characterName;
                    const owner = part.mediaData?.owner;
                    handleGroupRedPacketAction("decline", claimer, owner, claimer === r.characterName ? r.characterId : undefined);
                    continue;
                }
                if (part.mediaType === "accept_transfer") {
                    throwIfGenerationStopped(guard);
                    flushPendingPersistItems(true);
                    const claimer = part.mediaData?.claimer || r.characterName;
                    const owner = part.mediaData?.owner;
                    handleGroupTransferAction("accept", claimer, owner, claimer === r.characterName ? r.characterId : undefined);
                    continue;
                }
                if (part.mediaType === "decline_transfer") {
                    throwIfGenerationStopped(guard);
                    flushPendingPersistItems(true);
                    const claimer = part.mediaData?.claimer || r.characterName;
                    const owner = part.mediaData?.owner;
                    handleGroupTransferAction("decline", claimer, owner, claimer === r.characterName ? r.characterId : undefined);
                    continue;
                }
                if (part.mediaType === "accept_payment_request") {
                    throwIfGenerationStopped(guard);
                    flushPendingPersistItems(true);
                    const claimer = part.mediaData?.claimer || r.characterName;
                    const owner = part.mediaData?.owner;
                    handleGroupPaymentRequestAction("accept", claimer, owner);
                    continue;
                }
                if (part.mediaType === "decline_payment_request") {
                    throwIfGenerationStopped(guard);
                    flushPendingPersistItems(true);
                    const claimer = part.mediaData?.claimer || r.characterName;
                    const owner = part.mediaData?.owner;
                    handleGroupPaymentRequestAction("decline", claimer, owner);
                    continue;
                }
                if (part.mediaType === "group_admin_notice") {
                    throwIfGenerationStopped(guard);
                    const applied = applyAIGroupAdminAction(r.characterId, part.mediaData);
                    if (!applied) continue; // 无权限/名字不合法：整个标签静默丢弃
                    pendingPersistItems.push({
                        characterId: r.characterId,
                        draft: {
                            sessionId: session.id, role: "assistant",
                            content: applied.content,
                            mediaType: "group_admin_notice",
                            mediaData: applied.mediaData,
                            responseBatchId,
                            rawResponseText: takeBatchRawText(),
                            responseRoundId,
                            editableResponseText: takeRoundEditableText(),
                            // 系统小字样式不显示面板，不在这里挂载（见 canCarryFoldedPanel）
                            senderCharacterId: r.characterId,
                            senderName: applied.senderName,
                        },
                    });
                    continue;
                }
                // Poke: keep it as a poke media message so UI renders it as a system notice.
                if (part.mediaType === "poke") {
                    const pokeSender = (part.mediaData?.pokeSender === "我" ? r.characterName : part.mediaData?.pokeSender) || r.characterName;
                    const pokeTarget = part.mediaData?.pokeTarget || "某人";
                    throwIfGenerationStopped(guard);
                    const pokeContent = `${pokeSender} 拍了拍 ${pokeTarget}`;
                    pendingPersistItems.push({
                        characterId: r.characterId,
                        noticeSender: pokeSender,
                        noticeBody: pokeContent,
                        draft: {
                            sessionId: session.id, role: "assistant",
                            content: pokeContent,
                            mediaType: "poke",
                            mediaData: { pokeSender, pokeTarget },
                            responseBatchId,
                            rawResponseText: takeBatchRawText(),
                            responseRoundId,
                            editableResponseText: takeRoundEditableText(),
                            // 系统小字样式不显示面板，不在这里挂载（见 canCarryFoldedPanel）
                            senderCharacterId: r.characterId,
                            senderName: pokeSender,
                        },
                    });
                    continue;
                }
                throwIfGenerationStopped(guard);
                let effectivePartMediaData = part.mediaData;
                // 群聊 AI 发拼手气红包：改走统一在途账本（正整数总和守恒、24h 超时自动退回发送角色），校验未通过则纯剧情不动钱
                if (part.mediaType === "red_packet") {
                    const rawAmount = Math.round(Number(part.mediaData?.amount ?? 0));
                    const rawCount = Math.max(1, Math.round(Number(part.mediaData?.count) || 1));
                    const poolRes = rawAmount > 0 && rawAmount >= rawCount
                        ? sendRealGroupRedPacket({
                            fromAccountId: getCharAccountId(r.characterId),
                            amount: rawAmount,
                            count: rawCount,
                            groupId: session.id,
                            groupName: session.groupName || "群聊",
                            note: part.mediaData?.label,
                        })
                        : { ok: false };
                    effectivePartMediaData = {
                        ...part.mediaData,
                        ...(rawAmount > 0 ? { amount: rawAmount } : {}),
                        count: rawCount,
                        senderName: part.mediaData?.senderName || r.characterName,
                        ...(poolRes.ok && poolRes.tx
                            ? { accountTxId: poolRes.tx.id, walletTransactionId: poolRes.tx.id }
                            : { walletTransactionId: "story_only" }),
                    };
                }
                // 群聊 AI 发定向转账：走统一在途账本（24h 未收自动退回发送角色，校验未通过标为 story_only 防止凭空生钱）
                if (part.mediaType === "transfer") {
                    const rawAmount = Math.round(Number(part.mediaData?.amount ?? 0));
                    const recipientName = part.mediaData?.recipientName?.trim();
                    const matchedChar = recipientName ? groupCharacters.find(c => c.name === recipientName) : undefined;
                    const matchedUser = !matchedChar && recipientName
                        ? Array.from(groupUserMap.values()).find(u => u.name === recipientName)
                        : (!matchedChar && (!recipientName || recipientName === userIdentity?.name || recipientName === "你")
                            ? { ownerUserId: currentUserId || "", name: userIdentity?.name || "你" }
                            : undefined);
                    const toAccountId = matchedChar
                        ? getCharAccountId(matchedChar.id)
                        : (matchedUser?.ownerUserId ? resolveRoomEffectiveUserAccountId(matchedUser.ownerUserId) : null);
                    const trRes = rawAmount > 0 && toAccountId
                        ? sendRealTransfer({
                            fromAccountId: getCharAccountId(r.characterId),
                            toAccountId,
                            amount: rawAmount,
                            note: part.mediaData?.label,
                            requireAcceptance: true,
                        })
                        : { ok: false };
                    effectivePartMediaData = {
                        ...part.mediaData,
                        ...(rawAmount > 0 ? { amount: rawAmount } : {}),
                        senderName: part.mediaData?.senderName || r.characterName,
                        ...(matchedChar ? { recipientId: matchedChar.id, recipientName: matchedChar.name } : {}),
                        ...(matchedUser?.ownerUserId ? { recipientId: makeRoomUserEntityId(matchedUser.ownerUserId), recipientName: matchedUser.name } : {}),
                        ...(trRes.ok && trRes.tx
                            ? { accountTxId: trRes.tx.id, walletTransactionId: trRes.tx.id }
                            : { walletTransactionId: "story_only" }),
                    };
                }
                const attachHere = !attachedState && canCarryFoldedPanel(part);
                const draft = buildAssistantMessageDraft(part, {
                    sessionId: session.id,
                    role: "assistant",
                    content: part.content,
                    mediaType: part.mediaType,
                    mediaData: effectivePartMediaData,
                    responseBatchId,
                    rawResponseText: takeBatchRawText(),
                    responseRoundId,
                    editableResponseText: takeRoundEditableText(),
                    statusPanel: attachHere && statusPanel ? statusPanel : undefined,
                    statusRegionMode: customStatusActive && attachHere && statusPanel ? "custom" as const : undefined,
                    innerMonologue: attachHere && innerMonologue ? innerMonologue : undefined,
                    reasoningText: takeRoundReasoning(),
                    stateValues: attachHere && stateValues.length > 0 ? stateValues : undefined,
                    freshStateValues: attachHere ? freshStateValues : undefined,
                    senderCharacterId: r.characterId,
                    senderName: r.characterName,
                }, guard);
                throwIfGenerationStopped(guard);
                if (attachHere) attachedState = true;
                const body = draft.content.trim()
                    || (draft.mediaType === "media_file" && draft.mediaData?.fileType === "image" && draft.mediaData?.label
                        ? `发了一张照片: ${draft.mediaData.label}`
                        : (draft.mediaType ? "发来一条消息" : ""));
                pendingPersistItems.push({
                    characterId: r.characterId,
                    noticeSender: r.characterName,
                    noticeBody: body || undefined,
                    draft,
                });
            }
            // 面板没落到任何正常气泡上（纯静默，或整段只有拍一拍/群管理通知）→ 补空消息驮面板
            if (!attachedState && (statusPanel || innerMonologue || stateValues.length > 0)) {
                throwIfGenerationStopped(guard);
                pendingPersistItems.push({
                    characterId: r.characterId,
                    draft: {
                        sessionId: session.id,
                        role: "assistant",
                        content: "",
                        responseBatchId,
                        rawResponseText: takeBatchRawText(),
                        responseRoundId,
                        editableResponseText: takeRoundEditableText(),
                        statusPanel,
                        statusRegionMode: customStatusActive && statusPanel ? "custom" as const : undefined,
                        innerMonologue,
                        reasoningText: takeRoundReasoning(),
                        stateValues: stateValues.length > 0 ? stateValues : undefined,
                        freshStateValues,
                        senderCharacterId: r.characterId,
                        senderName: r.characterName,
                    },
                });
            }
            if (stateValues.length > 0) {
                currentStateByCharacter.set(r.characterId, stateValues);
            }
        }

        // 本轮全部消息一次性批量落盘（0 逐条写盘风暴）
        flushPendingPersistItems(false);
        // 低内存模式下内部强制兜底一次合并上屏，杜绝任何调用分支漏传 instantReveal 触发多轮重绘与同步回流
        const effectiveInstantReveal = lowMemoryProtection || Boolean(revealOptions?.instantReveal);
        recordBlackbox(
            "group:save_done",
            `msgs=${totalPersistedCount},reveal=${queuedForReveal.length},instant=${effectiveInstantReveal ? 1 : 0}`,
        );

        // 前端轻量显现：低内存模式下一步合并上屏（避免多轮整页重算与同步回流），普通模式保留按步显现；
        // 绝不再写盘、不再广播事件、不再触发后台列表重绘；即使中途停止也会把已落盘消息补全上屏不丢消息。
        if (queuedForReveal.length > 0) {
            const lastNoticeBody = [...queuedForReveal].reverse().find(item => item.noticeBody)?.noticeBody;
            if (queuedForReveal.length <= 1 || effectiveInstantReveal) {
                appendUniqueToState(queuedForReveal.map(item => item.msg));
            } else {
                const stepSize = queuedForReveal.length > 4 ? 2 : 1;
                let revealedCount = 0;
                try {
                    while (revealedCount < queuedForReveal.length) {
                        if (revealedCount > 0) {
                            await abortableDelay(300, guard?.signal);
                        }
                        throwIfGenerationStopped(guard);
                        const slice = queuedForReveal.slice(revealedCount, revealedCount + stepSize);
                        revealedCount += slice.length;
                        appendUniqueToState(slice.map(item => item.msg));
                    }
                } finally {
                    // 若中途被取消但组件仍挂载，把已经安全落盘的剩余消息补齐到 UI，绝不丢气泡
                    if (revealedCount < queuedForReveal.length && mountedRef.current) {
                        appendUniqueToState(queuedForReveal.slice(revealedCount).map(item => item.msg));
                    }
                }
            }
            if (lastNoticeBody) {
                dispatchChatMessageNotice({
                    sessionId: session.id,
                    senderName: session.groupName || "群聊",
                    body: lastNoticeBody,
                    isGroup: true,
                });
            }
        }

        recordBlackbox(
            "group:render_done",
            `dom=${expectedDomCount},imgTasks=${pendingImageTasks.length}`,
        );
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
            window.requestAnimationFrame(() => {
                recordBlackbox("group:paint_done", `dom=${visibleMessagesRef.current.length}`);
            });
        }

        // 仅在存在真正待生图气泡时，在渲染提交后按顺序串行执行，避免并发启动多路生图与解码顶爆内存
        if (pendingImageTasks.length > 0) {
            for (const task of pendingImageTasks) {
                throwIfGenerationStopped(guard);
                await scheduleGeneratedImageReplacement(task.message, task.characterId, guard);
            }
            throwIfGenerationStopped(guard);
        }
    };

    // AI auto-play: search & play a song by title/artist when AI recommends music
    const autoPlayMusic = async (title: string, charName: string, artist?: string) => {
        const musicBridge = getMusicControlBridge();
        if (!musicBridge) { console.warn("[AutoPlay] MusicPlayer not available"); return; }
        try {
            const found = await findPlayableMatch(title, artist);
            if (!found) {
                const playMsg = pushChatMessage({ sessionId: session.id, role: "system", content: `${charName}播放了「${title}」`, mediaType: "music_notify" });
                const failMsg = pushChatMessage({ sessionId: session.id, role: "system", content: "没有找到这个音乐哦~", mediaType: "music_not_found", mediaData: { musicTitle: title } });
                setMessages(prev => [...prev, playMsg, failMsg]);
                return;
            }

            let playedTitle = title;
            const { result: match, playUrl } = found;
            if (match.source === "local" && match.localTrack) {
                await musicBridge.playTrack(match.localTrack);
                playedTitle = match.localTrack.title;
            } else if (match.source === "netease" && match.neteaseResult && playUrl) {
                const r = match.neteaseResult;
                const detail = await getNeteaseSongDetail(r.id);
                const lyrics = await getNeteaseLyrics(r.id);
                playedTitle = detail?.name || r.name;
                await musicBridge.playTrack({
                    id: `netease_${r.id}`,
                    title: playedTitle,
                    artist: detail?.artists || r.artists,
                    duration: r.duration / 1000,
                    coverUrl: detail?.coverUrl,
                    lyrics,
                    liked: false,
                    addedAt: new Date().toISOString(),
                });
            }
            const okMsg = pushChatMessage({ sessionId: session.id, role: "system", content: `${charName}播放了「${playedTitle}」`, mediaType: "music_notify" });
            setMessages(prev => [...prev, okMsg]);
        } catch (err) {
            console.warn("[AutoPlay] Failed:", err);
            const playMsg = pushChatMessage({ sessionId: session.id, role: "system", content: `${charName}播放了「${title}」`, mediaType: "music_notify" });
            const failMsg = pushChatMessage({ sessionId: session.id, role: "system", content: "没有找到这个音乐哦~" });
            setMessages(prev => [...prev, playMsg, failMsg]);
        }
    };

    // ── Toast helper ──
    const clearChatToast = () => {
        clearTimeout(chatToastTimer.current);
        setChatToast(null);
    };

    const showChatToast = (text: string, duration = 2000) => {
        clearTimeout(chatToastTimer.current);
        setChatToast(text);
        if (duration > 0) {
            chatToastTimer.current = setTimeout(() => setChatToast(null), duration);
        }
    };

    const showPersistentChatToast = (text: string) => {
        clearTimeout(chatToastTimer.current);
        setChatToast(text);
    };

    const clearStuckGeneration = () => {
        const cancelledRun = cancelGenerationRun(session.id);
        cancelBackgroundGeneration(session.id);
        cancelBailoutKey(`reply:${session.id}`);
        if (cancelledRun?.pendingNativeToolCalls.length) {
            for (const call of cancelledRun.pendingNativeToolCalls) {
                pushChatMessage({
                    sessionId: session.id,
                    role: "tool",
                    content: "本次动作已被用户取消。",
                    mediaType: "tool_result",
                    nativeToolResult: {
                        toolCallId: call.id,
                        name: call.name,
                        content: "本次动作已被用户取消。",
                    },
                });
            }
        }
        isGeneratingRef.current = false;
        setIsGenerating(false);
        clearGenerationLock(session.id);
        setPendingGenerate(true);
        syncMessagesFromStorage();
        showChatToast("已停止本轮生成");
    };

    const clearOfflineGeneration = () => {
        const cancelled = cancelOfflineGenerationRun(session.id);
        if (!cancelled && !isOfflineGenerating) return;
        const pendingText = offlineGenerationInputRef.current || pendingOfflineUserText;
        offlineTextInputRef.current?.restoreIfEmpty(pendingText);
        setPendingOfflineUserText("");
        offlineGenerationInputRef.current = "";
        setIsOfflineGenerating(false);
        showChatToast("已停止线下生成");
    };

    const stripEditableToolTags = (text: string) => text
        .replace(/\[[^\]]*?(?:获取指令|获取工具)[:：][^\]]*\]/g, "")
        .replace(/\[[^\]]*?(?:执行动作|工具调用)[:：][^\]]*?[（(][\s\S]*?[)）]\]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const cleanEditableAssistantText = (text: string) => {
        const { cleanText } = parseActionTags(text);
        return stripEditableToolTags(cleanText);
    };

    const hasKnownGroupSenderPrefix = (text: string) => {
        return groupCharacters.some((groupCharacter) => {
            const escapedName = groupCharacter.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return new RegExp(`^\\[${escapedName}\\]:\\s*`, "m").test(text);
        });
    };

    const buildAssistantMessageDraft = (
        part: ParsedMessagePart,
        draft: AssistantMessageDraft,
        guard?: GenerationRunGuard,
    ): AssistantMessageDraft => {
        if (draft.mediaType === "tool_notice") return draft;

        if (part.mediaType === "location") {
            const rawLabel = part.mediaData?.label?.trim();
            if (!rawLabel) return draft;
            const resolved = resolveOrAutoPlaceLocationForChat({
                label: rawLabel,
                role: "assistant",
                characterId: draft.senderCharacterId || session.contactId,
                characterName: draft.senderName || character?.name || "对方",
                identityId: userIdentity?.id ?? null,
                userName: userIdentity?.name || "你",
            });
            return {
                ...draft,
                mediaType: "location",
                mediaData: {
                    ...draft.mediaData,
                    label: resolved.location.name || rawLabel,
                    ...(resolved.location.atlasId ? { locationAtlasId: resolved.location.atlasId } : {}),
                    ...(resolved.location.atlasName ? { locationAtlasName: resolved.location.atlasName } : {}),
                    ...(resolved.location.pageId ? { locationPageId: resolved.location.pageId } : {}),
                    ...(resolved.location.placeId ? { locationPlaceId: resolved.location.placeId } : {}),
                    ...(typeof resolved.location.x === "number" ? { locationX: Math.round(resolved.location.x) } : {}),
                    ...(typeof resolved.location.y === "number" ? { locationY: Math.round(resolved.location.y) } : {}),
                    ...(resolved.location.address ? { locationAddress: resolved.location.address } : {}),
                    ...(resolved.location.district ? { locationDistrict: resolved.location.district } : {}),
                    ...(resolved.distance && resolved.distance.meters >= 0 ? {
                        locationDistanceMeters: resolved.distance.meters,
                        locationDistanceText: resolved.distance.text,
                        locationDistanceTargetName: resolved.distanceTargetName,
                        locationDistanceDetail: resolved.distance.detail,
                    } : {}),
                },
            };
        }

        if (part.mediaType !== "image") return draft;

        const description = part.mediaData?.label?.trim();
        if (!description) return draft;

        throwIfGenerationStopped(guard);
        return {
            ...draft,
            mediaType: "image",
            mediaData: createPendingChatGeneratedImageData(part.mediaData, description),
        };
    };

    const scheduleGeneratedImageReplacement = (
        message: ChatMessage,
        characterId?: string,
        guard?: GenerationRunGuard,
    ): Promise<ChatMessage | null> => {
        if (!isPendingChatGeneratedImageMessage(message)) return Promise.resolve(null);
        return generateAndApplyChatGeneratedImage(message, characterId || session.contactId, { signal: guard?.signal })
            .catch(error => {
                if (!isAbortLikeError(error)) {
                    console.warn("[ImageGeneration] Failed to generate chat image:", error);
                    const reason = error instanceof Error ? error.message : String(error);
                    setImageGenerationFailure(prev => prev ?? reason);
                }
                return null;
            });
    };

    // ── Music Card Click-to-Play ──
    const handleMusicCardPlay = async (title: string, artist?: string) => {
        const musicBridge = getMusicControlBridge();
        if (!musicBridge) { showChatToast("音乐播放器未就绪"); return; }
        showPersistentChatToast("加载音乐中...");
        try {
            const found = await findPlayableMatch(title, artist);
            if (!found) {
                showChatToast("没有找到该音乐哦~");
                return;
            }
            const { result: match, playUrl } = found;
            if (match.source === "local" && match.localTrack) {
                await musicBridge.playTrack(match.localTrack);
            } else if (match.source === "netease" && match.neteaseResult && playUrl) {
                const r = match.neteaseResult;
                const detail = await getNeteaseSongDetail(r.id);
                const lyrics = await getNeteaseLyrics(r.id);
                await musicBridge.playTrack({
                    id: `netease_${r.id}`,
                    title: detail?.name || r.name,
                    artist: detail?.artists || r.artists,
                    duration: r.duration / 1000,
                    coverUrl: detail?.coverUrl,
                    lyrics,
                    liked: false,
                    addedAt: new Date().toISOString(),
                });
            }
            clearChatToast();
        } catch {
            showChatToast("没有找到该音乐哦~");
        }
    };

    const launchForcedOfflineStory = async (description: string, source:string, kind:"proactive"|"arrival"="proactive") => {
        const latestSession=loadChatSessions().find(item=>item.id===session.id)??session;
        if (inspection || session.isGroup || forcedStoryLaunchingRef.current || !resolveStoryAutomation(latestSession)[kind]) return;
        const scope=reverseScope();
        if(!sessionMatchesReverseScope(latestSession,scope))return;
        try {
            if(!(await claimStoryEpisode(session.id,source)))return;
            forcedStoryLaunchingRef.current = true;
            setForcedStoryTransition(true);
            storyTransitionTimer.current=setTimeout(()=>{
                storyTransitionTimer.current=undefined;
                void (async()=>{
                    try {
                        const currentScope=reverseScope();
                        if(!mountedRef.current || currentScope.key!==scope.key || !sessionMatchesReverseScope(latestSession,currentScope))throw new Error("当前身份已切换，已取消自动进入剧情。");
                        await hydrateStoryStorage();
                        if(!forcedStoryLaunchingRef.current)return;
                        const characterId=session.contactId,characterName=character?.name||"角色";
                        const mainSession=loadStorySessionsForOwner("single",characterId).find(item=>(item.branchId||"main")==="main")||createOrGetStorySession(characterId,{ownerType:"single",ownerId:characterId,branchId:"main"});
                        const now=new Date(),branchId=`automatic_${session.id}_${source}`;
                        const storySession=loadStorySessionsForOwner("single",characterId).find(item=>item.branchId===branchId)||createOrGetStorySession(characterId,{ownerType:"single",ownerId:characterId,participantIds:[characterId],branchId,branchName:`线下见面 · ${now.toLocaleString("zh-CN")}`,inheritRecentMemory:true,independentStory:false,baseSession:mainSession});
                        const context=loadChatMessages(session.id).filter(m=>["user","assistant"].includes(m.role)&&!m.isRetracted).slice(-20).map(m=>`${m.role==="user"?scope.userName:characterName}：${m.content.slice(0,1500)}`).join("\n");
                        const requestedAt=now.toISOString(),launchPrompt=`从刚才私聊自然承接本次线下见面，不重新开场。当前用户：${scope.userName}。${kind==="arrival"?"双方已确认见面":"角色主动开启现场互动"}。场景：${description}。不得替用户决定言行或反应。最近私聊：\n${context}`;
                        updateStorySession(storySession.id,{autoStartPrompt:launchPrompt,autoStartRequestedAt:requestedAt,facingIdentity:userIdentity});
                        saveStoryLaunchTarget({...storySession,autoStartPrompt:launchPrompt,autoStartRequestedAt:requestedAt,facingIdentity:userIdentity});
                        window.dispatchEvent(new CustomEvent("open-app",{detail:{appId:"story"}}));
                    } catch(error) {
                        await releaseStoryEpisode(session.id,source);
                        if (mountedRef.current) showChatToast(error instanceof Error?error.message:"进入剧情失败，可稍后重试");
                    } finally {
                        forcedStoryLaunchingRef.current=false;
                        if (mountedRef.current) setForcedStoryTransition(false);
                    }
                })();
            },1800);
        } catch(error){if (mountedRef.current) showChatToast(error instanceof Error?error.message:"自动进入设置读取失败");}
    };
    const processChatAutomation = async (actions:ReturnType<typeof extractChatAutomation>,source:string) => {
        if(inspection||session.isGroup||offlineMode||!mountedRef.current)return;
        try {
            const latestSession=loadChatSessions().find(item=>item.id===session.id)??session;
            const currentScope=reverseScope();
            if(!sessionMatchesReverseScope(latestSession,currentScope))return;
            await rearmStoryAfterDeparture(session.id);
            const storyOptions=resolveStoryAutomation(latestSession);
            const arrival=storyOptions.arrival?confirmedArrival(session.id):undefined;
            const story=actions.story&&storyOptions[actions.story.kind]?actions.story:arrival?{kind:"arrival" as const,description:arrival}:undefined;
            const reverseIntent=actions.reverse??inferReverseIntent(session.id,actions.text);
            if(reverseIntent&&!reversePhoneBusy(currentScope)){
                const record=await createDialogueReverse(latestSession,source,reverseIntent);
                if(record){if(story)pendingStoryRef.current={...story,source};setReversePhone({resumeId:record.id,autoContinue:true});return;}
            }
            if(story&&!reversePhone&&!reverseInvitation&&!reversePhoneBusy(currentScope))await launchForcedOfflineStory(story.description,source,story.kind);
        }catch(error){if (mountedRef.current) showChatToast(error instanceof Error?error.message:"自动操作未能启动，已保留聊天记录");}
    };
    const closeReversePhone = () => {
        const record=reversePhone?.resumeId?loadReverseSession(reversePhone.resumeId, false):undefined;
        setReversePhone(null);
        const pending=pendingStoryRef.current;pendingStoryRef.current=undefined;
        if(pending&&record?.status==="completed")void launchForcedOfflineStory(pending.description,pending.source,pending.kind);
    };

    // Helper: Split AI response by \n\n into multiple messages (online chat mode)
    // Uses shared parseAIResponse for rich-media support.
    // Returns { hasVisible, stateValues, hasDecline } — hasVisible is false if the AI chose [静默].
    const splitAndSaveAIMessages = async (
        aiResponseText: string,
        options?: {
            responseBatchId?: string;
            rawResponseText?: string;
            reasoningText?: string;
            /** 流式生成场景：用户已看过内容逐段长出，落库立即放出、跳过模拟打字节奏 */
            instantReveal?: boolean;
        } & GenerationRunGuard,
    ): Promise<{ hasVisible: boolean; stateValues: StateValue[]; triggerCall?: "voice" | "video"; hasDecline?: boolean }> => {
        throwIfGenerationStopped(options);
        const responseBatchId = options?.responseBatchId || createResponseBatchId();
        const automaticActions=extractChatAutomation(aiResponseText);
        aiResponseText=automaticActions.text;
        aiResponseText = applyListeningRoomReply(aiResponseText, session.id, session.contactId, responseBatchId);
        const rawResponseText=options?.rawResponseText?extractChatAutomation(options.rawResponseText).text:aiResponseText;
        const previousState = session.isGroup
            ? getLatestStateValues(session.id)
            : getLatestCharacterStateValues(session.contactId);

        const {
            parts: rawParts,
            stateValues,
            freshStateValues,
            statusPanel,
            innerMonologue,
            characterRemarkForUser,
            lifeStatusUpdate,
            scheduleChangeProposal,
            locationShareUpdate,
            lifeCommitmentUpdate,
            calendarReminders,
            accountProposals,
        } = parseAIResponse(aiResponseText, previousState);
        const validatedShopShareParts: ParsedMessagePart[] = [];
        if (!session.isGroup && session.contactId && accountProposals && accountProposals.length > 0) {
            const charAcctId = getCharAccountId(session.contactId);
            const sessionOwnerEntityId = resolveSessionTargetOwnerEntityId(session);
            const targetUserAcctId = resolveEffectiveUserAccountId(sessionOwnerEntityId || undefined);
            for (const prop of accountProposals) {
                if (prop.kind === "spend") {
                    validateAndApplyAiProposal({
                        kind: "spend",
                        charAccountId: charAcctId,
                        amount: prop.amount,
                        title: prop.title,
                        category: prop.category,
                    });
                } else if (prop.kind === "propose_subcard") {
                    const res = validateAndApplyAiProposal({
                        kind: "propose_subcard_to_user",
                        charAccountId: charAcctId,
                        targetUserAccountId: targetUserAcctId,
                        monthlyLimit: prop.monthlyLimit,
                        singleLimit: prop.singleLimit,
                        note: prop.note,
                    });
                    if (res.applied) {
                        showChatToast(`💳 ${character?.name || "对方"}提议为你开通副卡，请到钱包确认`);
                    }
                } else if (prop.kind === "request_payment") {
                    const res = validateAndApplyAiProposal({
                        kind: "request_user_payment",
                        charAccountId: charAcctId,
                        targetUserAccountId: targetUserAcctId,
                        amount: prop.amount,
                        requestKind: prop.requestKind,
                        title: prop.title,
                        note: prop.note,
                    });
                    if (res.applied) {
                        showChatToast(`💰 ${character?.name || "对方"}发起收款请求，请到钱包确认`);
                    }
                } else if (prop.kind === "bank_deposit") {
                    validateAndApplyAiProposal({
                        kind: "bank_deposit",
                        charAccountId: charAcctId,
                        amount: prop.amount,
                    });
                } else if (prop.kind === "bank_withdraw") {
                    validateAndApplyAiProposal({
                        kind: "bank_withdraw",
                        charAccountId: charAcctId,
                        amount: prop.amount,
                    });
                } else if (prop.kind === "stock_buy") {
                    validateAndApplyAiProposal({
                        kind: "stock_buy",
                        charAccountId: charAcctId,
                        code: prop.code,
                        shares: prop.shares,
                    });
                } else if (prop.kind === "stock_sell") {
                    validateAndApplyAiProposal({
                        kind: "stock_sell",
                        charAccountId: charAcctId,
                        code: prop.code,
                        shares: prop.shares,
                    });
                } else if (prop.kind === "company_reduce_stake") {
                    validateAndApplyAiProposal({
                        kind: "company_reduce_stake",
                        charAccountId: charAcctId,
                        companyNameOrId: prop.companyNameOrId,
                        reduceRatio: prop.reduceRatio,
                    });
                } else if (prop.kind === "shop_buy") {
                    const buyRes = await executeCharShopBuyProposal({
                        characterId: session.contactId,
                        productName: prop.productName,
                        amount: prop.amount,
                    });
                    if (buyRes.ok && buyRes.order) {
                        showChatToast(`🛍️ ${character?.name || "对方"}下单购买了「${prop.productName}」`);
                    }
                } else if (prop.kind === "shop_gift") {
                    const giftRes = await executeCharGiftToUserProposal({
                        characterId: session.contactId,
                        productName: prop.productName,
                        amount: prop.amount,
                        giftNote: prop.giftNote,
                        targetUserAccountId: targetUserAcctId,
                    });
                    if (giftRes.ok && giftRes.order) {
                        showChatToast(`🎁 ${character?.name || "对方"}给你寄出了一份神秘礼物包裹，可在商城订单查看物流`);
                    }
                } else if (prop.kind === "shop_pay_for_me") {
                    const pfmRes = createCharPayForMeRequest({
                        characterId: session.contactId,
                        productName: prop.productName,
                        amount: prop.amount,
                        note: prop.note,
                        targetUserAccountId: targetUserAcctId,
                    });
                    if (pfmRes.ok) {
                        showChatToast(`💳 ${character?.name || "对方"}发起了「${prop.productName}」代付请求，请到商城/钱包确认`);
                    }
                } else if (prop.kind === "shop_cancel") {
                    const cancelRes = executeCharCancelOrderProposal({
                        characterId: session.contactId,
                        keyword: prop.keyword,
                    });
                    if (cancelRes.ok) {
                        showChatToast(`📦 ${character?.name || "对方"}已取消未发货订单`);
                    }
                } else if (prop.kind === "shop_refund") {
                    const refundRes = await executeCharRefundProposal({
                        characterId: session.contactId,
                        keyword: prop.keyword,
                        reasonDetail: prop.reason,
                    });
                    if (refundRes.ok) {
                        showChatToast(`↩️ ${character?.name || "对方"}已提交售后退款申请`);
                    }
                } else if (prop.kind === "shop_share_product") {
                    const snap = resolveRealShopProductForCharacterShare(
                        prop.query,
                        session.contactId,
                        prop.skuHint,
                    );
                    if (snap) {
                        validatedShopShareParts.push({
                            content: formatShopProductShareForPrompt(snap),
                            mediaType: "shop_product_share",
                            mediaData: {
                                shopProductShare: snap,
                                label: snap.name,
                            },
                        });
                    }
                } else if (prop.kind === "intel_commission") {
                    const intelRes = applyAiIntelProposal({
                        clientCharacterId: session.contactId,
                        targetName: prop.targetName,
                        channelHint: prop.channelHint,
                        gradeHint: prop.gradeHint,
                        executorHint: prop.executorHint,
                    });
                    if (intelRes.ok && intelRes.commission) {
                        showChatToast(`🕵️ ${character?.name || "对方"}已委托${intelRes.commission.executorName}调查「${intelRes.commission.targetName}」（预计 ${intelRes.commission.durationHours}h）`);
                    }
                }
            }
        }
        if (!session.isGroup && isCalendarLinkedToApps()) {
            consumeJustRecoveredContext(session.contactId);
            if (locationShareUpdate !== undefined) {
                setCharacterLocationShared(session.contactId, locationShareUpdate);
                showChatToast(locationShareUpdate ? `📍 ${character?.name || "对方"}已向你开启地图位置共享` : `📍 ${character?.name || "对方"}已关闭地图位置共享`);
            }
            if (lifeStatusUpdate) {
                recordChatLifeDecision(session.contactId, lifeStatusUpdate);
            }
            const changeProposal = scheduleChangeProposal ?? lifeStatusUpdate;
            if (changeProposal?.activity) {
                proposeScheduleChangeFromInteraction({
                    characterId: session.contactId,
                    source: "chat",
                    activity: changeProposal.activity,
                    location: changeProposal.location,
                    availability: changeProposal.availability,
                    durationMinutes: changeProposal.durationMinutes,
                    note: scheduleChangeProposal?.note,
                });
            }
            if (lifeCommitmentUpdate) {
                upsertLifeCommitment(session.contactId, lifeCommitmentUpdate);
            }
            const remindersToSave = [...(calendarReminders || [])];
            if (lifeCommitmentUpdate?.kind === "once" && lifeCommitmentUpdate.targetDate) {
                remindersToSave.push({
                    date: lifeCommitmentUpdate.targetDate,
                    startTime: "10:00",
                    endTime: "11:30",
                    title: lifeCommitmentUpdate.title,
                    location: "",
                });
            }
            if (remindersToSave.length > 0) {
                const count = recordCalendarRemindersFromInteraction({
                    characterIds: [session.contactId],
                    reminders: remindersToSave,
                    source: "chat",
                    alsoWriteUserCalendar: true,
                    sourceLabel: `与${character?.name || "TA"}的约定`,
                });
                for (const rem of remindersToSave) {
                    upsertLifeCommitment(session.contactId, {
                        kind: "once",
                        title: rem.title,
                        targetDate: rem.date,
                        detail: rem.location ? `地点：${rem.location}` : undefined,
                    });
                }
                if (count > 0) {
                    showChatToast(`📌 已记入日历备忘：${remindersToSave[0].date.slice(5)} ${remindersToSave[0].title}`);
                }
            }
        }
        if (!session.isGroup && characterRemarkForUser) {
            const normalizedRemark = characterRemarkForUser.replace(/[\r\n]/g, " ").trim().slice(0, 20);
            if (normalizedRemark) {
                const updatedAt = new Date().toISOString();
                const sessions = loadChatSessions();
                const index = sessions.findIndex(item => item.id === session.id);
                if (index >= 0) {
                    sessions[index] = {
                        ...sessions[index],
                        characterRemarkForUser: normalizedRemark,
                        characterRemarkForUserUpdatedAt: updatedAt,
                    };
                    saveChatSessions(sessions);
                }
                Object.assign(session, {
                    characterRemarkForUser: normalizedRemark,
                    characterRemarkForUserUpdatedAt: updatedAt,
                });
                window.dispatchEvent(new CustomEvent("chat-character-remark-updated", {
                    detail: { sessionId: session.id, remark: normalizedRemark, updatedAt },
                }));
            }
        }
        const parts = [...stripInvalidStickerParts(rawParts), ...validatedShopShareParts];
        throwIfGenerationStopped(options);

        // Detect call triggers and AI media actions, filter them out
        let triggerCall: "voice" | "video" | undefined;
        let hasDecline = false;
        const charN = character?.name || "对方";
        const userN = userIdentity?.name || "你";
        const filteredParts: typeof parts = [];
        const afterPublishEffects: Array<((message: ChatMessage) => void) | undefined> = [];
        const pushFilteredPart = (part: (typeof parts)[number], afterPublish?: (message: ChatMessage) => void) => {
            filteredParts.push(part);
            afterPublishEffects.push(afterPublish);
        };
        for (const p of parts) {
            throwIfGenerationStopped(options);
            if (p.mediaType === "voice_call") { triggerCall = "voice"; continue; }
            if (p.mediaType === "video_call") { triggerCall = "video"; continue; }
            if (p.mediaType === "meeting_invite") {
                // 仅允许私聊角色发起；把角色快照写进卡片，避免角色改名后旧邀请失去归属。
                if (session.isGroup) continue;
                pushFilteredPart({
                    ...p,
                    content: p.content || `${charN}发出了线下见面邀请`,
                    mediaData: {
                        ...p.mediaData,
                        meetingInviteStatus: "pending",
                        meetingInviteCharacterId: session.contactId,
                        meetingInviteCharacterName: charN,
                    },
                });
                continue;
            }
            if (p.mediaType === "accept_iou" || p.mediaType === "decline_iou" || p.mediaType === "forgive_iou") {
                if (!session.isGroup && session.contactId) {
                    const charAcctId = getCharAccountId(session.contactId);
                    if (p.mediaType === "forgive_iou") {
                        const res = validateAndApplyAiProposal({
                            kind: "forgive_iou",
                            charAccountId: charAcctId,
                        });
                        if (res.applied) {
                            const sys = pushChatMessage({
                                sessionId: session.id,
                                role: "system",
                                content: `${charN}免除了借条，转为赠与记录`,
                            });
                            setMessages(prev => [...prev, sys]);
                        }
                    } else {
                        const accept = p.mediaType === "accept_iou";
                        const res = validateAndApplyAiProposal({
                            kind: "respond_iou",
                            charAccountId: charAcctId,
                            accept,
                        });
                        if (res.applied) {
                            const sys = pushChatMessage({
                                sessionId: session.id,
                                role: "system",
                                content: accept ? `${charN}已确认借条，借条正式生效` : `${charN}拒绝了借条提议`,
                            });
                            setMessages(prev => [...prev, sys]);
                        }
                    }
                }
                continue;
            }
            if (p.mediaType === "accept_red_packet" || p.mediaType === "decline_red_packet"
                || p.mediaType === "accept_transfer" || p.mediaType === "decline_transfer"
                || p.mediaType === "accept_payment_request" || p.mediaType === "decline_payment_request") {
                if (p.mediaType === "decline_red_packet" || p.mediaType === "decline_transfer" || p.mediaType === "decline_payment_request") {
                    hasDecline = true;
                }
                throwIfGenerationStopped(options);
                handleAIMediaAction(p.mediaType, charN, userN);
                continue;
            }
            // Music: convert to plain text [音乐:xxx] (stays in history for AI), auto-play
            if (p.mediaType === "music") {
                const mTitle = p.mediaData?.musicTitle || p.mediaData?.label;
                if (mTitle) {
                    pushFilteredPart(
                        { content: `[音乐:${mTitle}]` },
                        () => autoPlayMusic(mTitle, charN, p.mediaData?.musicArtist || undefined),
                    );
                    continue;
                }
            }
            // Poke: keep mediaType so UI renders it as a system notice, while preserving response order.
            if (p.mediaType === "poke") {
                const pokeSender = (p.mediaData?.pokeSender === "我" ? charN : p.mediaData?.pokeSender) || charN;
                const pokeTarget = p.mediaData?.pokeTarget || userN;
                pushFilteredPart({
                    content: `${pokeSender} 拍了拍 ${pokeTarget}`,
                    mediaType: "poke",
                    mediaData: { pokeSender, pokeTarget },
                });
                continue;
            }
            // 真实账户系统：AI 发出的红包/转账/代付请求/借条须经代码严格校验，不合理则纯剧情不动钱
            if (!session.isGroup && session.contactId && (p.mediaType === "red_packet" || p.mediaType === "transfer" || p.mediaType === "payment_request" || p.mediaType === "iou")) {
                const charAcctId = getCharAccountId(session.contactId);
                const sessOwnerEntityId = resolveSessionTargetOwnerEntityId(session);
                const targetUserAcctId = sessOwnerEntityId ? resolveEffectiveUserAccountId(sessOwnerEntityId) : activeUserAccountId;
                const rawAmount = Math.round(Number(p.mediaData?.amount ?? 0));
                if (p.mediaType === "red_packet") {
                    const checked = validateAndApplyAiProposal({
                        kind: "red_packet_to_user",
                        charAccountId: charAcctId,
                        targetUserAccountId: targetUserAcctId,
                        amount: rawAmount,
                        note: p.mediaData?.label,
                    });
                    pushFilteredPart({
                        ...p,
                        mediaData: {
                            ...p.mediaData,
                            ...(checked.applied && checked.tx
                                ? { accountTxId: checked.tx.id }
                                : { walletTransactionId: "story_only" }),
                        },
                    });
                    continue;
                }
                if (p.mediaType === "transfer") {
                    const checked = validateAndApplyAiProposal({
                        kind: "transfer_to_user",
                        charAccountId: charAcctId,
                        targetUserAccountId: targetUserAcctId,
                        amount: rawAmount,
                        note: p.mediaData?.label,
                    });
                    pushFilteredPart({
                        ...p,
                        mediaData: {
                            ...p.mediaData,
                            ...(checked.applied && checked.tx
                                ? { accountTxId: checked.tx.id }
                                : { walletTransactionId: "story_only" }),
                        },
                    });
                    continue;
                }
                if (p.mediaType === "payment_request") {
                    validateAndApplyAiProposal({
                        kind: "request_user_payment",
                        charAccountId: charAcctId,
                        targetUserAccountId: targetUserAcctId,
                        amount: rawAmount,
                        requestKind: "pay_for_me",
                        title: p.mediaData?.paymentRequestItemsText?.slice(0, 24) || "代付请求",
                        note: p.mediaData?.label,
                    });
                    pushFilteredPart(p);
                    continue;
                }
                if (p.mediaType === "iou") {
                    const isCharLending = p.mediaData?.iouDirection === "lend";
                    const checked = validateAndApplyAiProposal({
                        kind: "propose_iou",
                        charAccountId: charAcctId,
                        targetUserAccountId: targetUserAcctId,
                        direction: isCharLending ? "char_lends" : "char_borrows",
                        amount: rawAmount,
                        annualRate: p.mediaData?.iouAnnualRate ?? 0,
                        termDays: p.mediaData?.iouTermDays ?? 30,
                        note: p.mediaData?.label,
                    });
                    pushFilteredPart({
                        ...p,
                        mediaData: {
                            ...p.mediaData,
                            status: checked.iouContract ? "accepted" : "pending",
                            ...(checked.iouProposal ? {
                                iouProposalId: checked.iouProposal.id,
                                iouLenderId: checked.iouProposal.lenderAccountId,
                                iouLenderName: checked.iouProposal.lenderName,
                                iouBorrowerId: checked.iouProposal.borrowerAccountId,
                                iouBorrowerName: checked.iouProposal.borrowerName,
                            } : {}),
                            ...(checked.iouContract ? {
                                iouContractId: checked.iouContract.id,
                                iouDueDate: checked.iouContract.endDate,
                            } : {}),
                            ...(!checked.applied ? { walletTransactionId: "story_only" } : {}),
                        },
                    });
                    continue;
                }
            }
            pushFilteredPart(p);
        }

        if (filteredParts.length === 0) {
            // Silence: only status panel / inner monologue / reasoning, no visible chat text
            if (statusPanel || innerMonologue || options?.reasoningText) {
                throwIfGenerationStopped(options);
                const aiMsg = pushChatMessage({
                    sessionId: session.id,
                    role: "assistant",
                    content: "",
                    responseBatchId,
                    rawResponseText,
                    statusPanel,
                    statusRegionMode: customStatusActive && statusPanel ? "custom" as const : undefined,
                    innerMonologue,
                    reasoningText: options?.reasoningText,
                    stateValues: stateValues.length > 0 ? stateValues : undefined,
                    freshStateValues,
                });
                setMessages(prev => [...prev, aiMsg]);
            }
            void processChatAutomation(automaticActions,responseBatchId);
            return { hasVisible: false, stateValues, triggerCall, hasDecline };
        }

        // Build rich-media drafts first, then publish them in the same order as the UI display.
        const messageDrafts: Array<{ draft: AssistantMessageDraft; afterPublish?: (message: ChatMessage) => Promise<unknown> | void }> = [];
        const imageReplacementTasks: Promise<unknown>[] = [];
        // 面板挂到第一条能显示它的消息上；全是拍一拍等系统样式时补空消息驮面板
        let metaIdx = filteredParts.findIndex(canCarryFoldedPanel);
        if (metaIdx === -1 && (statusPanel || innerMonologue || stateValues.length > 0)) {
            pushFilteredPart({ content: "" });
            metaIdx = filteredParts.length - 1;
        }
        for (let idx = 0; idx < filteredParts.length; idx += 1) {
            throwIfGenerationStopped(options);
            const part = filteredParts[idx];
            const mediaType = part.mediaType;
            const draft = buildAssistantMessageDraft(part, {
                sessionId: session.id,
                role: "assistant",
                content: part.content,
                mediaType,
                mediaData: part.mediaData,
                responseBatchId,
                rawResponseText: idx === 0 ? rawResponseText : undefined,
                statusPanel: idx === metaIdx && statusPanel ? statusPanel : undefined,
                statusRegionMode: customStatusActive && idx === metaIdx && statusPanel ? "custom" as const : undefined,
                innerMonologue: idx === metaIdx && innerMonologue ? innerMonologue : undefined,
                reasoningText: idx === metaIdx ? options?.reasoningText : undefined,
                stateValues: idx === metaIdx && stateValues.length > 0 ? stateValues : undefined,
                freshStateValues: idx === metaIdx ? freshStateValues : undefined,
            }, options);
            throwIfGenerationStopped(options);
            messageDrafts.push({
                draft,
                afterPublish: isPendingChatGeneratedImageMessage(draft)
                    ? (message) => scheduleGeneratedImageReplacement(message, session.contactId, options)
                    : afterPublishEffects[idx],
            });
        }

        const mediaLabels: Record<string, string> = {
            red_packet: "发了一个红包",
            transfer: "发了一笔转账",
            payment_request: "发起了代付请求",
            iou: "发来一张借条",
            sticker: "发了一个表情",
            image: "发了一张照片",
            location: "分享了位置",
            audio: "发了一条语音",
            music_share: "分享了音乐",
            xiaohongshu_note_share: "分享了一条小红书帖子",
            shop_product_share: "分享了一件商品",
            app_card: "分享了一张应用卡片",
            quote: "引用回复",
        };
        const getNoticeBody = (m: ChatMessage): string => {
            const text = m.content.trim();
            if (text) return text;
            if (!m.mediaType) return "";
            if (m.mediaType === "sticker") return `发了一个表情 ${m.mediaData?.label || ""}`.trim();
            if (m.mediaType === "image") return m.mediaData?.label ? `发了一张照片: ${m.mediaData.label}` : "发了一张照片";
            if (m.mediaType === "media_file" && m.mediaData?.fileType === "image") {
                return m.mediaData?.label ? `发了一张照片: ${m.mediaData.label}` : "发了一张照片";
            }
            if (m.mediaType === "location") return `分享了位置: ${m.mediaData?.label || ""}`.trim();
            if (m.mediaType === "audio") return `发了一条语音: ${m.mediaData?.label || ""}`.trim();
            if (m.mediaType === "music_share") return `分享了音乐: ${m.mediaData?.musicTitle || ""}`.trim();
            if (m.mediaType === "xiaohongshu_note_share") return `分享了一条小红书帖子: ${m.mediaData?.xiaohongshuTitle || ""}`.trim();
            if (m.mediaType === "shop_product_share") return `分享了商品: ${m.mediaData?.shopProductShare?.name || m.mediaData?.label || ""}`.trim();
            if (m.mediaType === "app_card") return `分享了${m.mediaData?.appName || "APP"}卡片: ${m.mediaData?.appCardTitle || m.mediaData?.appCardSummary || ""}`.trim();
            if (m.mediaType === "quote") return `引用回复: ${m.mediaData?.quotePreview || ""}`.trim();
            if (m.mediaType === "payment_request") return `发起了代付请求: ${m.mediaData?.paymentRequestAmountLabel || m.mediaData?.amount || ""}`.trim();
            return mediaLabels[m.mediaType] || "";
        };
        const dispatchVisibleNotice = (m: ChatMessage): void => {
            const body = getNoticeBody(m);
            if (!body) return;
            dispatchChatMessageNotice({
                sessionId: session.id,
                senderName: charN,
                avatar: effectiveCharacterAvatar || null,
                body: body.slice(0, 80),
            });
        };

        const publishVisibleMessage = (entry: { draft: AssistantMessageDraft; afterPublish?: (message: ChatMessage) => void }): ChatMessage => {
            throwIfGenerationStopped(options);
            const msg = pushChatMessage(entry.draft);
            setMessages(prev => [...prev, msg]);
            dispatchVisibleNotice(msg);
            const body = getNoticeBody(msg);
            if (body) {
                sendBrowserNotification(charN, { body: body.slice(0, 60), icon: effectiveCharacterAvatar || undefined });
            }
            const afterPublishResult = entry.afterPublish?.(msg);
            if (afterPublishResult) imageReplacementTasks.push(Promise.resolve(afterPublishResult));
            return msg;
        };

        // Display messages one by one with staggered delays; update preview and notice with the same rhythm.
        // 流式预览已经按段展示过一遍时（instantReveal）直接全部放出，避免二次「重播」。
        if (messageDrafts.length <= 1 || options?.instantReveal) {
            messageDrafts.forEach(publishVisibleMessage);
        } else {
            publishVisibleMessage(messageDrafts[0]);
            for (let i = 1; i < messageDrafts.length; i++) {
                await abortableDelay(800, options?.signal);
                throwIfGenerationStopped(options);
                publishVisibleMessage(messageDrafts[i]);
            }
        }
        if (imageReplacementTasks.length > 0) {
            await Promise.allSettled(imageReplacementTasks);
            throwIfGenerationStopped(options);
        }
        void processChatAutomation(automaticActions,responseBatchId);
        return { hasVisible: true, stateValues, triggerCall, hasDecline };
    };

    // Helper: handle AI-triggered call from splitAndSaveAIMessages result
    const handleCallTrigger = (triggerCall?: "voice" | "video") => {
        if (!triggerCall) return;
        setCallInitiator("character");
        if (triggerCall === "voice") setShowVoiceCall(true);
        else setShowVideoCall(true);
    };

    const persistHiddenToolResult = (content?: string, toolExecutionId?: string) => {
        if (!content) return;
        pushChatMessage({
            sessionId: session.id,
            role: "tool",
            content,
            mediaType: "tool_result",
            toolExecutionId,
        });
    };

    const persistHiddenAssistantToolCall = (content?: string, options?: {
        responseBatchId?: string;
        responseRoundId?: string;
        senderCharacterId?: string;
        senderName?: string;
    }) => {
        if (!content) return;
        pushChatMessage({
            sessionId: session.id,
            role: "assistant",
            content,
            mediaType: "tool_call",
            responseBatchId: options?.responseBatchId,
            responseRoundId: options?.responseRoundId,
            senderCharacterId: options?.senderCharacterId,
            senderName: options?.senderName,
        });
    };

    const persistToolNotice = (content?: string) => {
        if (!content) return;
        const msg = pushChatMessage({
            sessionId: session.id,
            role: "system",
            content,
            mediaType: "tool_notice",
        });
        setMessages(prev => [...prev, msg]);
    };

    const finishMomentsCoverChange = async (change: ChatCompletionResult["coverChange"], guard: GenerationRunGuard) => {
        if (!change) return;
        try {
            throwIfGenerationStopped(guard);
            if (change.action.kind === "generate") showChatToast("正在生成朋友圈封面…");
            const applied = await applyChatMomentsCover(session, change.request, change.action, guard.signal);
            if (applied) persistToolNotice("已更换朋友圈封面");
        } catch (error) {
            if (!guard.signal?.aborted && !isAbortLikeError(error)) {
                persistToolNotice(`朋友圈封面更新失败：${error instanceof Error ? error.message : "请稍后重试"}`);
            }
        }
    };

    const appendTransientMessage = (
        role: ChatMessage["role"],
        content: string,
        mediaType?: ChatMessage["mediaType"],
        mediaData?: ChatMessage["mediaData"],
    ) => {
        const transientMsg: ChatMessage = {
            id: `${TRANSIENT_MESSAGE_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            sessionId: session.id,
            role,
            content,
            status: "sent",
            createdAt: new Date().toISOString(),
            ...(mediaType ? { mediaType } : {}),
            ...(mediaData ? { mediaData } : {}),
        };
        setTransientMessages(prev => [...prev, transientMsg]);
    };

    const updateTransientMessage = (msgId: string, updater: (msg: ChatMessage) => ChatMessage) => {
        setTransientMessages(prev => prev.map(msg => msg.id === msgId ? updater(msg) : msg));
    };

    const removeTransientMessage = (msgId: string) => {
        setTransientMessages(prev => prev.filter(msg => msg.id !== msgId));
    };

    const handleToolExecution = (results: ToolResult[], guard?: GenerationRunGuard, toolExecutionId?: string) => {
        throwIfGenerationStopped(guard);
        const pending = results.find(result => result.pendingApproval && result.pendingRequest);
        if (pending?.pendingRequest) {
            throwIfGenerationStopped(guard);
            appendTransientMessage("system", pending.pendingRequest.content, "memory_write_request", {
                memoryContent: pending.pendingRequest.content,
                memoryReason: pending.pendingRequest.reason,
                memoryImportance: pending.pendingRequest.importance,
                memoryRequestStatus: "pending",
            });
        }
        for (const result of results) {
            for (const att of result.mediaAttachments || []) {
                throwIfGenerationStopped(guard);
                const msg = pushChatMessage({
                    sessionId: session.id,
                    role: "assistant",
                    content: att.title || "",
                    mediaType: "media_file",
                    mediaUrl: att.url,
                    mediaData: { fileType: att.type, fileName: att.title },
                    toolExecutionId,
                    ...(session.isGroup ? {
                        senderCharacterId: result.actorCharacterId,
                        senderName: result.actorName,
                    } : {}),
                });
                setMessages(prev => [...prev, msg]);
            }
        }
    };

    const handleApproveMemoryWrite = async (msg: ChatMessage) => {
        if (msg.mediaType !== "memory_write_request") return;
        persistHiddenToolResult("确认写入记忆");
        const request: MemoryWriteRequest = {
            capabilityId: "memory_write",
            sessionId: session.id,
            characterId: session.contactId,
            content: msg.mediaData?.memoryContent || msg.content,
            importance: msg.mediaData?.memoryImportance ?? 0.8,
            ...(msg.mediaData?.memoryReason ? { reason: msg.mediaData.memoryReason } : {}),
        };

        const result = await approveMemoryWriteRequest(request);
        if (result.success) {
            updateTransientMessage(msg.id, current => ({
                ...current,
                mediaData: {
                    ...current.mediaData,
                    memoryRequestStatus: "approved",
                },
            }));
        }

        persistToolNotice(result.userNotice || (result.success ? "已写入长期记忆" : (result.error || "记忆写入失败")));
    };

    const handleIgnoreMemoryWrite = (msg: ChatMessage) => {
        if (msg.mediaType !== "memory_write_request") return;
        persistHiddenToolResult("忽略写入记忆");
        updateTransientMessage(msg.id, current => ({
            ...current,
            mediaData: {
                ...current.mediaData,
                memoryRequestStatus: "ignored",
            },
        }));
        persistToolNotice("已忽略本次记忆写入");
    };

    // Helper: transform stored system message to UI display text
    // Stored (prompt): [XX向YY发起了语音通话] / [我向XX发起了语音通话]
    // UI: XX向群聊发起了视频通话 / 你向XX发起了语音通话 / XX向你发起了语音通话
    const formatSysMsgForUI = (content: string, msg?: ChatMessage): string => {
        let text = content;
        const charN = character?.name || "对方";
        const userN = userIdentity?.name;
        // Call initiation: [我向XX发起了语音/视频通话]
        text = text.replace(/\[我向(.+?)发起了((?:群?(?:语音|视频)通话))\]/, (_, target, callType) => {
            // 单聊：target=用户名 → 角色发起；target=角色名 → 用户发起
            // 群聊：target=群聊，用 role 判断
            if (userN && target === userN) return `${charN}向你发起了${callType}`;
            if (target === "群聊" && msg?.role === "assistant") {
                const sender = msg.senderName || charN;
                return `${sender}向群聊发起了${callType}`;
            }
            return `你向${target}发起了${callType}`;
        });
        // Follow-up AI initiated: [我发起了语音/视频通话]
        text = text.replace(/\[我发起了((?:语音|视频)通话)\]/, `${charN}发起了$1`);
        // Hangup: [我挂断了XX通话] (duration now in mediaData, not content)
        text = text.replace(/\[我挂断了(.+?通话)\](?:\(时长\s*(.+?)\))?/, (_, callType, dur) =>
            dur ? `你挂断了${callType}，时长 ${dur}` : `你挂断了${callType}`
        );
        // Reject: [我拒绝了XX通话]
        text = text.replace(/\[我拒绝了(.+?通话)\]/, `你拒绝了$1`);
        // Cancel: [我取消了XX通话]
        text = text.replace(/\[我取消了(.+?通话)\]/, `你取消了$1`);
        // General user name → "你"
        if (userN) text = text.replace(new RegExp(userN, "g"), "你");
        // Friend add normalization
        text = text.replace(/^.+(?=已添加了)/, "你");
        text = text.replace(/^.+向(.+)发起了好友申请\n.+通过了好友申请$/, "你已添加了$1，现在可以开始聊天了。");
        text = text.replace(/，备注：[\s\S]*$/, "");
        return text;
    };

    // QQ 式头衔徽标：群主/管理员，按当前群身份实时计算（被踢/卸任后旧消息不再显示）
    const renderGroupRoleBadge = (senderCharacterId?: string) => {
        if (!session.isGroup || !senderCharacterId) return null;
        if (!(session.participantIds || []).includes(senderCharacterId)) return null;
        const role = getGroupRole(session, senderCharacterId);
        if (role === "owner") return <span className="chat-role-badge chat-role-badge-owner">群主</span>;
        if (role === "admin") return <span className="chat-role-badge chat-role-badge-admin">管理员</span>;
        return null;
    };

    const runManagedGeneration = async ({
        history,
        errorPrefix = "发送失败",
        onDecline,
        retryInstruction,
    }: ManagedGenerationOptions) => {
        if (inspection || reversePhone || reverseInvitation || isUserPeerSession) return;
        if (isGeneratingRef.current) {
            if (activeGenerationRuns.has(session.id)) return;
            // 上一轮被外部取消/顶替后收尾提前返回过，标记已是陈旧状态：复位后继续本次请求
            isGeneratingRef.current = false;
            setIsGenerating(false);
            clearGenerationLock(session.id);
        }

        const generationRun = createGenerationRun(session.id);
        const generationRunId = generationRun.runId;
        const isCurrentGeneration = () => isGenerationRunActive(session.id, generationRunId);
        const generationGuard: GenerationRunGuard = { signal: generationRun.controller.signal, isActive: isCurrentGeneration };
        let shouldRunDeclineReply = false;

        isGeneratingRef.current = true;
        setIsGenerating(true);
        setGenerationLock(session.id);

        try {
            // 先让输入区与生成状态完成绘制，再开始本地上下文装配。
            await new Promise<void>(resolve => requestAnimationFrame(() => { setTimeout(resolve, 0); }));
            if (!isCurrentGeneration()) return;
            const trimmedRetryInstruction = retryInstruction?.trim();
            let generationHistory: ChatMessage[] = trimmedRetryInstruction
                ? [...history, {
                    id: `_instruction_retry_${Date.now()}`,
                    sessionId: session.id,
                    role: "system",
                    content: `【本次重新生成额外要求】\n${trimmedRetryInstruction}\n只在本次重新生成中遵守；不要复述、解释或向用户展示这段隐藏要求。`,
                    status: "sent",
                    createdAt: new Date().toISOString(),
                }]
                : history;
            const latestSession = loadChatSessions().find((item) => item.id === session.id);
            if (!session.isGroup && latestSession) {
                generationHistory = [...generationHistory, {
                    id: `_forced_story_capability_${Date.now()}`,
                    sessionId: session.id,
                    role: "system",
                    content: chatAutomationPrompt(latestSession),
                    status: "sent",
                    createdAt: new Date().toISOString(),
                }];
            }
            if (session.isGroup) {
                let roundReasoning: string | undefined;
                const results = await generateGroupChatCompletion(
                    session,
                    generationHistory,
                    {
                        onReasoning: (t) => { roundReasoning = t; },
                        onStreamDelta: (delta) => {
                            if (!isCurrentGeneration()) return;
                            streamAccumRef.current += delta;
                            // 群聊全文解析与滚底回流前置 100ms 节流，不再每 16ms 帧空转
                            const runGroupStreamParse = () => {
                                if (!isCurrentGeneration()) return;
                                lastGroupStreamParseAtRef.current = Date.now();
                                const nameToId = new Map(groupCharacters.map(item => [item.name, item.id]));
                                const rawParts = parseGroupChatResponse(streamAccumRef.current, nameToId);
                                const parts = rawParts
                                    .filter(item => item.responseText.trim())
                                    .map(item => ({
                                        characterId: item.characterId,
                                        characterName: item.characterName,
                                        texts: splitStreamPreviewSegments(cleanStreamText(item.responseText, { stripXmlTags: streamPreviewTagConfig.online, stripLiterals: streamPreviewTagConfig.stripTexts })),
                                    }));
                                updateChatStreamPreview(session.id, { parts }, lowMemoryProtection);
                                followStreamScroll();
                            };
                            const now = Date.now();
                            const elapsed = now - lastGroupStreamParseAtRef.current;
                            if (elapsed >= 100 && groupStreamThrottleTimerRef.current === null) {
                                runGroupStreamParse();
                                return;
                            }
                            if (groupStreamThrottleTimerRef.current === null) {
                                const waitMs = Math.max(16, 100 - elapsed);
                                groupStreamThrottleTimerRef.current = setTimeout(() => {
                                    groupStreamThrottleTimerRef.current = null;
                                    runGroupStreamParse();
                                }, waitMs);
                            }
                        },
                        onTextPart: () => {
                            if (streamParseFrameRef.current) {
                                cancelAnimationFrame(streamParseFrameRef.current);
                                streamParseFrameRef.current = 0;
                            }
                            if (groupStreamThrottleTimerRef.current !== null) {
                                clearTimeout(groupStreamThrottleTimerRef.current);
                                groupStreamThrottleTimerRef.current = null;
                            }
                            streamAccumRef.current = "";
                            clearChatStreamPreview(session.id);
                        },
                    },
                    {
                        signal: generationRun.controller.signal,
                        appTags: theaterMode ? ["group_chat"] : undefined,
                    },
                );
                if (!isCurrentGeneration()) return;
                // 群聊统一稳态非流式生成 + 一次性批量落盘；低内存模式一步合并上屏，避免连续多次整页重算与回流
                await processGroupParts(results, setMessages, generationGuard, roundReasoning, { instantReveal: lowMemoryProtection });
            } else {
                let capturedReasoning: string | undefined;
                const cr = await generateChatCompletion(
                    session,
                    generationHistory,
                    {
                        appTags: theaterMode ? ["chat"] : ["chat", "text"],
                        allowMomentsCoverChange: true,
                        signal: generationRun.controller.signal,
                    },
                    {
                        onReasoning: (t) => { capturedReasoning = t; },
                        onStreamDelta: (delta) => {
                            if (!isCurrentGeneration()) return;
                            streamAccumRef.current += delta;
                            // 预览更新合并到 rAF 下一帧：每帧最多一次全文净化+setState，避免高频增量卡顿
                            if (streamParseFrameRef.current) return;
                            streamParseFrameRef.current = window.requestAnimationFrame(() => {
                                streamParseFrameRef.current = 0;
                                if (!isCurrentGeneration()) return;
                                updateChatStreamPreview(
                                    session.id,
                                    { texts: splitStreamPreviewSegments(cleanStreamText(stripForcedStoryPreview(streamAccumRef.current), { stripXmlTags: streamPreviewTagConfig.online, stripLiterals: streamPreviewTagConfig.stripTexts })) },
                                    lowMemoryProtection,
                                );
                                followStreamScroll();
                            });
                        },
                        onTextPart: () => {
                            if (streamParseFrameRef.current) {
                                cancelAnimationFrame(streamParseFrameRef.current);
                                streamParseFrameRef.current = 0;
                            }
                            streamAccumRef.current = "";
                            clearChatStreamPreview(session.id);
                        },
                    },
                );
                if (!isCurrentGeneration()) return;
                const result = await splitAndSaveAIMessages(flattenCompletionResult(cr), { ...generationGuard, reasoningText: capturedReasoning, instantReveal: isSessionStreamingEnabled(session, true) });
                await finishMomentsCoverChange(cr.coverChange, generationGuard);
                if (!isCurrentGeneration()) return;
                scheduleFollowUp(session.id, 0, result.stateValues);
                handleCallTrigger(result.triggerCall);
                shouldRunDeclineReply = Boolean(result.hasDecline);
            }
        } catch (error: any) {
            if (!isCurrentGeneration() || isAbortLikeError(error)) return;
            const detail = error?.message || String(error);
            showChatToast(`${errorPrefix}：${detail}`, 3500);
            const errorMsg = pushChatMessage({
                sessionId: session.id,
                role: "system",
                content: `⚠️ ${errorPrefix}: ${detail}`,
            });
            setMessages(prev => [...prev, errorMsg]);
        } finally {
            if (streamParseFrameRef.current) {
                cancelAnimationFrame(streamParseFrameRef.current);
                streamParseFrameRef.current = 0;
            }
            if (groupStreamThrottleTimerRef.current !== null) {
                clearTimeout(groupStreamThrottleTimerRef.current);
                groupStreamThrottleTimerRef.current = null;
            }
            streamAccumRef.current = "";
            clearChatStreamPreview(session.id);
            if (finishGenerationRun(session.id, generationRunId)) {
                isGeneratingRef.current = false;
                setIsGenerating(false);
                clearGenerationLock(session.id);
                if (!mountedRef.current) {
                    window.dispatchEvent(new CustomEvent(CHAT_BG_COMPLETE, { detail: { sessionId: session.id } }));
                }
            } else if (!activeGenerationRuns.has(session.id)) {
                // 本轮被外部取消且没有新一轮接手：仍需复位，否则「生成中」标记永久卡死，
                // 后续联动/追问的回复请求会被静默吞掉
                isGeneratingRef.current = false;
                setIsGenerating(false);
                clearGenerationLock(session.id);
            }
        }

        if (shouldRunDeclineReply && onDecline) await onDecline();
    };

    // Helper: trigger one AI reply based on current chat history (for events like call connect/hangup, decline)
    const triggerReply = async () => {
        const latestMessages = loadChatMessages(session.id);
        applyStoredMessageWindow(latestMessages);
        await runManagedGeneration({ history: latestMessages });
    };

    // ── Rich media send helpers ──
    const getMoneyMediaAmount = (mediaData: ChatMessage["mediaData"]): number => {
        const amount = Number(mediaData?.amount ?? 0);
        return Number.isFinite(amount) ? Math.max(0, Math.round(amount * 100) / 100) : 0;
    };

    const debitOutgoingMoneyMessage = (
        mediaType: ChatMessage["mediaType"],
        mediaData: ChatMessage["mediaData"],
        funding?: MoneyFundingSelection,
    ): { ok: boolean; mediaData?: ChatMessage["mediaData"] } => {
        if (mediaType !== "red_packet" && mediaType !== "transfer") return { ok: true, mediaData };
        const amount = Math.round(getMoneyMediaAmount(mediaData));
        if (amount <= 0) {
            showChatToast("金额需为正整数");
            return { ok: false };
        }
        const isRedPacket = mediaType === "red_packet";
        const senderDisplay = userIdentity?.name || activeChatActor.identity?.name || "你";
        const fundingParams = funding
            ? {
                fundingSource: funding.fundingSource,
                fromCardId: funding.fromCardId,
                cardPassword: funding.cardPassword,
                allowPrivateStash: funding.allowPrivateStash,
            }
            : {};

        // 私聊（角色单聊或用户间单聊）走真实账户统一交易账本（严格守恒：先入在途，对方领取入账/拒收或超24h自动退回）
        if (!session.isGroup && (session.contactId || peerUserAccountId)) {
            const toAccountId = isUserPeerSession
                ? (peerUserAccountId || resolveRoomEffectiveUserAccountId(session.contactId))
                : getCharAccountId(session.contactId);
            if (!toAccountId || toAccountId === activeUserAccountId) {
                showChatToast("无法向自己发起资金往来");
                return { ok: false };
            }
            const res = isRedPacket
                ? sendRealRedPacket({
                    fromAccountId: activeUserAccountId,
                    toAccountId,
                    amount,
                    note: mediaData?.label,
                    ...fundingParams,
                })
                : sendRealTransfer({
                    fromAccountId: activeUserAccountId,
                    toAccountId,
                    amount,
                    note: mediaData?.label,
                    requireAcceptance: true,
                    ...fundingParams,
                });
            if (!res.ok || !res.tx) {
                showChatToast(res.error ?? "余额不足");
                return { ok: false };
            }
            return {
                ok: true,
                mediaData: {
                    ...mediaData,
                    amount,
                    senderName: mediaData?.senderName || senderDisplay,
                    ...(isUserPeerSession ? { recipientName: mediaData?.recipientName || peerDisplayName } : {}),
                    accountTxId: res.tx.id,
                    walletTransactionId: res.tx.id,
                },
            };
        }
        // 群聊拼手气红包：改走统一在途账本（支持钱包零钱或名下银行卡）
        if (session.isGroup && isRedPacket) {
            const count = Math.max(1, Math.round(Number(mediaData?.count) || 1));
            const res = sendRealGroupRedPacket({
                fromAccountId: activeUserAccountId,
                amount,
                count,
                groupId: session.id,
                groupName: session.groupName || "群聊",
                note: mediaData?.label,
                ...fundingParams,
            });
            if (!res.ok || !res.tx) {
                showChatToast(res.error ?? "余额不足");
                return { ok: false };
            }
            return {
                ok: true,
                mediaData: {
                    ...mediaData,
                    amount,
                    count,
                    senderName: mediaData?.senderName || senderDisplay,
                    accountTxId: res.tx.id,
                    walletTransactionId: res.tx.id,
                },
            };
        }
        // 群聊定向转账（支持转给另一位用户或群内角色，均走统一账本与银行卡/大额阈值规则）
        if (session.isGroup && !isRedPacket && mediaData?.recipientId) {
            const toAccountId = mediaData.recipientId.startsWith("user:")
                ? resolveRoomEffectiveUserAccountId(mediaData.recipientId)
                : getCharAccountId(mediaData.recipientId);
            if (!toAccountId || toAccountId === activeUserAccountId) {
                showChatToast("无法向自己转账");
                return { ok: false };
            }
            const res = sendRealTransfer({
                fromAccountId: activeUserAccountId,
                toAccountId,
                amount,
                note: mediaData?.label,
                requireAcceptance: true,
                ...fundingParams,
            });
            if (!res.ok || !res.tx) {
                showChatToast(res.error ?? "余额不足");
                return { ok: false };
            }
            return {
                ok: true,
                mediaData: {
                    ...mediaData,
                    amount,
                    senderName: mediaData?.senderName || senderDisplay,
                    accountTxId: res.tx.id,
                    walletTransactionId: res.tx.id,
                },
            };
        }
        const result = payWithWalletBalance({
            amount,
            title: isRedPacket ? "发红包" : "发转账",
            detail: `${session.groupName || "群聊"}：${isRedPacket ? "发红包" : "发转账"} ¥${amount}`,
            category: isRedPacket ? "红包" : "转账",
        });
        if (!result.ok || !result.transaction) {
            showChatToast(result.error ?? "余额不足");
            return { ok: false };
        }
        return {
            ok: true,
            mediaData: {
                ...mediaData,
                amount,
                senderName: mediaData?.senderName || senderDisplay,
                walletTransactionId: result.transaction.id,
            },
        };
    };

    const refundOutgoingMoneyMessage = (msg: ChatMessage, reason: "红包退回" | "转账退回"): ChatMessage["mediaData"] => {
        const data = msg.mediaData;
        if (!data?.walletTransactionId || data.walletRefundTransactionId) return data;
        const amount = Math.round(getMoneyMediaAmount(data));
        if (amount <= 0) return data;
        const result = creditWalletBalance(amount, reason, `${reason}：${data.label || msg.content || "聊天款项"}`, "聊天退款");
        if (!result.ok || !result.transaction) return data;
        return {
            ...data,
            walletRefundTransactionId: result.transaction.id,
        };
    };

    const settleIncomingMoneyMessage = (msg: ChatMessage, actionType: string): ChatMessage => {
        const data = msg.mediaData;
        const groupPoolTx = data?.accountTxId ? getGroupRedPacketTx(data.accountTxId) : undefined;
        if (actionType === "decline_red_packet" || actionType === "decline_transfer") {
            if (data?.accountTxId && !groupPoolTx) {
                declineUnifiedTx(data.accountTxId, activeUserAccountId);
            }
            return msg;
        }
        if (actionType !== "accept_red_packet" && actionType !== "accept_transfer") return msg;
        // 群聊新式拼手气红包已在 MediaDetailModal 中通过 claimGroupRedPacket 按各自账户幂等入账，此处不重复记账
        if (actionType === "accept_red_packet" && groupPoolTx?.isGroupPool) {
            return msg;
        }
        if (data?.walletDepositTransactionId) return msg;
        // 校验未通过的 AI 提议：视为纯剧情，不动真实账户资金
        if (data?.walletTransactionId === "story_only") {
            showChatToast("该笔超出角色当前现金校验，仅作剧情互动");
            return msg;
        }
        // 私聊或群内用户定向转账的统一账本交易：领取时从在途入当前用户账，确保钱守恒
        if (data?.accountTxId) {
            const res = acceptUnifiedTx(data.accountTxId, activeUserAccountId);
            if (!res.ok) {
                showChatToast(res.error || "该笔款项已处理或已超时退回");
                if (res.expired) {
                    const expiredData = { ...data, status: "expired" as const };
                    updateMessageMediaData(msg.id, expiredData);
                    return { ...msg, mediaData: expiredData };
                }
                return msg;
            }
            const updatedData = {
                ...data,
                walletDepositTransactionId: `acct_claim_${data.accountTxId}`,
            };
            updateMessageMediaData(msg.id, updatedData);
            return { ...msg, mediaData: updatedData };
        }
        // 群聊或旧版兼容
        if (!session.isGroup) return msg;
        const userName = userIdentity?.name || "你";
        const amount = actionType === "accept_red_packet"
            ? Number(data?.claimedAmounts?.[userName] ?? data?.amount ?? 0)
            : Number(data?.amount ?? 0);
        const safeAmount = Math.round(Number.isFinite(amount) ? Math.max(0, amount) : 0);
        if (safeAmount <= 0) return msg;
        const result = creditWalletBalance(
            safeAmount,
            actionType === "accept_red_packet" ? "领取红包" : "收款",
            `${actionType === "accept_red_packet" ? "领取红包" : "收款"}：${data?.label || msg.content || "聊天款项"}`,
            actionType === "accept_red_packet" ? "红包" : "转账",
        );
        if (!result.ok || !result.transaction) return msg;
        const updatedData = {
            ...data,
            walletDepositTransactionId: result.transaction.id,
        };
        updateMessageMediaData(msg.id, updatedData);
        return { ...msg, mediaData: updatedData };
    };

    const sendRichMessage = (mediaType: ChatMessage["mediaType"], mediaData: ChatMessage["mediaData"], content: string = "", mediaUrl?: string, funding?: MoneyFundingSelection): boolean => {
        if (!ensureGroupSpeakPermission()) return false;
        if (isGenerating) {
            showChatToast("请先等待对方回复");
            return false;
        }
        cancelFollowUp(session.id);

        const senderDisplayName = userIdentity?.name || activeChatActor.identity?.name || "你";
        if (mediaType === "poke") {
            const pokeSender = senderDisplayName;
            const pokeTarget = mediaData?.pokeTarget || (isUserPeerSession ? peerDisplayName : (character?.name || "对方"));
            const sysMsg = pushChatMessage({
                sessionId: session.id,
                role: "user",
                content: `${pokeSender} 拍了拍 ${pokeTarget}`,
                mediaType: "poke",
                mediaData: { pokeSender, pokeTarget },
                ...(currentActorEntityId ? { senderEntityId: currentActorEntityId } : {}),
                senderName: senderDisplayName,
            });
            setMessages(prev => [...prev, sysMsg]);
            if (!isUserPeerSession) setPendingGenerate(true);
            return true;
        }

        const walletDebit = debitOutgoingMoneyMessage(mediaType, mediaData, funding);
        if (!walletDebit.ok) return false;

        const newMsg = pushChatMessage({
            sessionId: session.id,
            role: "user",
            content,
            mediaType,
            mediaData: walletDebit.mediaData,
            ...(mediaUrl ? { mediaUrl } : {}),
            ...(currentActorEntityId ? { senderEntityId: currentActorEntityId } : {}),
            senderName: senderDisplayName,
        });
        setMessages(prev => [...prev, newMsg]);
        onUserMessageSent?.(newMsg);
        if (!isUserPeerSession) setPendingGenerate(true);
        return true;
    };

    const sendSystemInstruction = (content: string): boolean => {
        if (isGenerating) {
            showChatToast("请先等待对方回复");
            return false;
        }
        const trimmed = content.trim();
        if (!trimmed) return false;

        cancelFollowUp(session.id);
        setQuotingMessage(null);

        const newMsg = pushChatMessage({
            sessionId: session.id,
            role: "system",
            content: trimmed,
            mediaType: "system_instruction",
        });
        setMessages(prev => [...prev, newMsg]);
        setPendingGenerate(true);
        return true;
    };

    const handleOpenCustomPlusAction = useCallback((action: RegisteredCustomAppChatPlusAction) => {
        setShowPlusMenu(false);
        setShowEmojiPanel(false);
        setShowStickerPanel(false);
        setRichModal(null);
        const app = getInstalledCustomApp(action.appId);
        if (!app) {
            showChatToast("这个自定义 APP 已不存在");
            setCustomPlusActions(loadCustomAppChatPlusActions());
            return;
        }
        const presentation = getCustomChatPlusPresentation(action);
        const launchContext = {
            source: "chat_plus_action",
            sessionId: session.id,
            characterId: session.contactId,
            characterName: character?.name,
            isGroup: Boolean(session.isGroup),
            groupName: session.groupName,
            participantIds: session.participantIds ?? [],
            participants: groupCharacters.map(item => ({ id: item.id, name: item.name })),
            actionId: action.id,
            actionLabel: action.label,
            entry: action.entry,
            directiveId: action.directiveId,
            sceneId: action.sceneId,
            sceneTag: action.sceneTag,
            appTags: action.tags,
            data: action.data,
            presentation,
            panelHeight: action.panelHeight,
            appId: action.appId,
            appName: action.appName,
        };
        if (presentation === "fullscreen") {
            window.dispatchEvent(new CustomEvent("open-app", {
                detail: {
                    appId: toCustomAppIconId(action.appId),
                    launchContext,
                },
            }));
            return;
        }
        setActiveCustomChatPlus({
            app,
            action,
            presentation,
            launchContext,
        });
    }, [character?.name, groupCharacters, session.contactId, session.groupName, session.id, session.isGroup, session.participantIds]);

    const sendShoppingGiftMessage = (gift: ShoppingGiftCandidate, recipient?: Character, userRecipient?: GiftUserRecipient): boolean => {
        if (session.isGroup && !recipient && !userRecipient) {
            showChatToast("请选择收礼对象");
            return false;
        }
        const recipientMeta = userRecipient
            ? { recipientId: makeRoomUserEntityId(userRecipient.id), recipientName: userRecipient.name }
            : recipient
                ? { recipientId: recipient.id, recipientName: recipient.name }
                : (isUserPeerSession && peerUserIdentity
                    ? { recipientId: makeRoomUserEntityId(peerUserIdentity.id), recipientName: peerUserIdentity.name }
                    : {});
        const sent = sendRichMessage("gift", {
            label: gift.productName,
            giftName: gift.productName,
            shoppingGiftId: gift.id,
            giftOrderId: gift.orderId,
            giftItemId: gift.itemId,
            giftMerchantLabel: gift.merchantLabel,
            giftPriceLabel: gift.priceLabel,
            giftPreviewIcon: gift.previewIcon,
            giftTone: gift.tone,
            giftDeliveredAt: gift.deliveredAt,
            giftSentAt: new Date().toISOString(),
            senderName: userIdentity?.name || "你",
            ...recipientMeta,
        });
        if (sent) showChatToast("礼物已送出");
        return sent;
    };

    const triggerAIResponse = async (options?: { bypassUnreachable?: boolean }) => {
        if (inspection || reversePhone || reverseInvitation || isUserPeerSession) return;
        if (!session.isGroup && !options?.bypassUnreachable) {
            const block = getActiveUnreachableBlock(session.contactId);
            if (block.blocked && block.status) {
                setLifeState(loadCharacterLifeState(session.contactId));
                showChatToast(`${character?.name || "对方"}正在${block.status.activity}，暂时没看到手机，可点击上方「跳过等待」`);
                return;
            }
        }
        if (isGeneratingRef.current) {
            if (activeGenerationRuns.has(session.id)) return;
            // 上一轮被外部取消/顶替后收尾提前返回过，标记已是陈旧状态：复位后继续本次请求
            isGeneratingRef.current = false;
            setIsGenerating(false);
            clearGenerationLock(session.id);
        }
        const generationRun = createGenerationRun(session.id);
        const generationRunId = generationRun.runId;
        const isCurrentGeneration = () => isGenerationRunActive(session.id, generationRunId);
        const generationGuard: GenerationRunGuard = { signal: generationRun.controller.signal, isActive: isCurrentGeneration };
        let shouldRunDeclineReply = false;
        isGeneratingRef.current = true;
        setIsGenerating(true);
        setPendingGenerate(false);
        setGenerationLock(session.id);
        streamAccumRef.current = "";
        clearChatStreamPreview(session.id);
        try {
            let latestMessages = loadChatMessages(session.id);
            const latestSession = loadChatSessions().find((item) => item.id === session.id);
            if (!session.isGroup && latestSession) {
                latestMessages = [...latestMessages, {
                    id: `_forced_story_capability_${Date.now()}`,
                    sessionId: session.id,
                    role: "system",
                    content: chatAutomationPrompt(latestSession),
                    status: "sent",
                    createdAt: new Date().toISOString(),
                }];
            }
            if (session.isGroup) {
                const streamedImageReplacementTasks: Promise<unknown>[] = [];
                // 每轮 LLM 调用的思维链：中间轮挂到该轮首条气泡，最终轮传给 processGroupParts
                let pendingGroupReasoning: string | undefined;
                const attachedEditableRoundIds = new Set<string>();
                const results = await generateGroupChatCompletion(session, latestMessages, {
                    onReasoning: (t) => { pendingGroupReasoning = t; },
                    onStreamDelta: (delta) => {
                        if (!isCurrentGeneration()) return;
                        streamAccumRef.current += delta;
                        // 群聊全文解析与滚底回流前置 100ms 节流，不再每 16ms 帧空转
                        const runGroupStreamParse = () => {
                            if (!isCurrentGeneration()) return;
                            lastGroupStreamParseAtRef.current = Date.now();
                            const nameToId = new Map(groupCharacters.map(item => [item.name, item.id]));
                            const rawParts = parseGroupChatResponse(streamAccumRef.current, nameToId);
                            const parts = rawParts
                                .filter(item => item.responseText.trim())
                                .map(item => ({
                                    characterId: item.characterId,
                                    characterName: item.characterName,
                                    texts: splitStreamPreviewSegments(cleanStreamText(item.responseText, { stripXmlTags: streamPreviewTagConfig.online, stripLiterals: streamPreviewTagConfig.stripTexts })),
                                }));
                            updateChatStreamPreview(session.id, { parts }, lowMemoryProtection);
                            followStreamScroll();
                        };
                        const now = Date.now();
                        const elapsed = now - lastGroupStreamParseAtRef.current;
                        if (elapsed >= 100 && groupStreamThrottleTimerRef.current === null) {
                            runGroupStreamParse();
                            return;
                        }
                        if (groupStreamThrottleTimerRef.current === null) {
                            const waitMs = Math.max(16, 100 - elapsed);
                            groupStreamThrottleTimerRef.current = setTimeout(() => {
                                groupStreamThrottleTimerRef.current = null;
                                runGroupStreamParse();
                            }, waitMs);
                        }
                    },
                    onTextPart: async (text, senderInfo, options) => {
                        if (!isCurrentGeneration()) return;
                        // 本轮群聊内容经 onTextPart 落库后重置，供下一轮（工具轮）重新预览
                        if (streamParseFrameRef.current) {
                            cancelAnimationFrame(streamParseFrameRef.current);
                            streamParseFrameRef.current = 0;
                        }
                        if (groupStreamThrottleTimerRef.current !== null) {
                            clearTimeout(groupStreamThrottleTimerRef.current);
                            groupStreamThrottleTimerRef.current = null;
                        }
                        streamAccumRef.current = "";
                        clearChatStreamPreview(session.id);
                        if (!text.trim() || !senderInfo) return;
                        const cleanedEditableText = cleanEditableAssistantText(text);
                        if (!cleanedEditableText) return;
                        const roundReasoning = pendingGroupReasoning;
                        pendingGroupReasoning = undefined;
                        const responseBatchId = options?.responseBatchId || createResponseBatchId();
                        const rawResponseText = options?.rawResponseText ?? text;
                        const responseRoundId = senderInfo.responseRoundId || createResponseRoundId();
                        const editableResponseText = senderInfo.editableResponseText || `[${senderInfo.characterName}]: ${cleanedEditableText}`;
                        let batchRawAttached = !rawResponseText;
                        const takeBatchRawText = (): string | undefined => {
                            if (batchRawAttached) return undefined;
                            batchRawAttached = true;
                            return rawResponseText;
                        };
                        const takeRoundEditableText = (): string | undefined => {
                            if (!editableResponseText || attachedEditableRoundIds.has(responseRoundId)) return undefined;
                            attachedEditableRoundIds.add(responseRoundId);
                            return editableResponseText;
                        };
                        const previousState = getLatestCharacterStateValues(senderInfo.characterId);
                        const { parts: rawParts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseAIResponse(text, previousState);
                        const parts = stripInvalidStickerParts(rawParts, senderInfo.characterId);
                        let attachedState = false;
                        const partDrafts: AssistantMessageDraft[] = [];
                        for (const part of parts) {
                            throwIfGenerationStopped(generationGuard);
                            if (!part.content.trim() && !part.mediaType) continue;
                            const draft = buildAssistantMessageDraft(part, {
                                sessionId: session.id,
                                role: "assistant",
                                content: part.content,
                                mediaType: part.mediaType,
                                mediaData: part.mediaData,
                                responseBatchId,
                                rawResponseText: takeBatchRawText(),
                                responseRoundId,
                                editableResponseText: takeRoundEditableText(),
                                statusPanel: !attachedState && statusPanel ? statusPanel : undefined,
                                statusRegionMode: customStatusActive && !attachedState && statusPanel ? "custom" as const : undefined,
                                innerMonologue: !attachedState && innerMonologue ? innerMonologue : undefined,
                                reasoningText: !attachedState ? roundReasoning : undefined,
                                stateValues: !attachedState && stateValues.length > 0 ? stateValues : undefined,
                                freshStateValues: !attachedState ? freshStateValues : undefined,
                                senderCharacterId: senderInfo.characterId,
                                senderName: senderInfo.characterName,
                            }, generationGuard);
                            throwIfGenerationStopped(generationGuard);
                            partDrafts.push(draft);
                            attachedState = true;
                        }
                        if (partDrafts.length === 0 && (statusPanel || innerMonologue || roundReasoning)) {
                            throwIfGenerationStopped(generationGuard);
                            partDrafts.push({
                                sessionId: session.id,
                                role: "assistant",
                                content: "",
                                mediaType: undefined,
                                responseBatchId,
                                rawResponseText: takeBatchRawText(),
                                responseRoundId,
                                editableResponseText: takeRoundEditableText(),
                                statusPanel,
                                statusRegionMode: customStatusActive && statusPanel ? "custom" as const : undefined,
                                innerMonologue,
                                reasoningText: roundReasoning,
                                stateValues: stateValues.length > 0 ? stateValues : undefined,
                                freshStateValues,
                                senderCharacterId: senderInfo.characterId,
                                senderName: senderInfo.characterName,
                            });
                        }
                        if (partDrafts.length > 0) {
                            const savedMsgs = pushChatMessagesBatch(partDrafts);
                            for (const saved of savedMsgs) {
                                if (isPendingChatGeneratedImageMessage(saved)) {
                                    streamedImageReplacementTasks.push(scheduleGeneratedImageReplacement(saved, senderInfo.characterId, generationGuard));
                                }
                            }
                            setMessages(prev => [...prev, ...savedMsgs]);
                        }
                    },
                    onToolNotice: (notice) => {
                        if (!isCurrentGeneration()) return;
                        persistToolNotice(notice);
                    },
                    onToolResult: (content, options) => {
                        if (!isCurrentGeneration()) return;
                        pushChatMessage({
                            sessionId: session.id,
                            role: "tool",
                            content,
                            mediaType: "tool_result",
                            toolExecutionId: options?.toolExecutionId,
                        });
                    },
                    onToolAssistantTurn: (content, options) => {
                        if (!isCurrentGeneration()) return;
                        persistHiddenAssistantToolCall(content, options);
                    },
                    onToolExecution: (results, _historyContent, options) => {
                        if (!isCurrentGeneration()) return;
                        handleToolExecution(results, generationGuard, options?.toolExecutionId);
                    },
                    onNativeToolAssistantTurn: async ({ content, rawContent, reasoning, openRouterReasoningDetails, toolCalls }) => {
                        if (!isCurrentGeneration()) return;
                        const nameToId = new Map(groupCharacters.map(item => [item.name, item.id]));
                        const visibleResults = parseGroupChatResponse(content, nameToId)
                            .filter(item => item.responseText.trim());
                        if (visibleResults.length > 0) {
                            await processGroupParts(visibleResults, setMessages, generationGuard, reasoning, { instantReveal: lowMemoryProtection });
                        }

                        throwIfGenerationStopped(generationGuard);
                        const firstActorName = typeof toolCalls[0]?.args?.actorName === "string"
                            ? toolCalls[0].args.actorName.trim()
                            : "";
                        const firstActor = groupCharacters.find(item => item.name === firstActorName);
                        pushChatMessage({
                            sessionId: session.id,
                            role: "assistant",
                            content: "",
                            rawResponseText: rawContent,
                            nativeToolCalls: toolCalls,
                            nativeToolReasoning: reasoning,
                            nativeToolOpenRouterReasoningDetails: openRouterReasoningDetails,
                            senderCharacterId: firstActor?.id,
                            senderName: firstActorName || firstActor?.name,
                        });
                        trackNativeToolCalls(session.id, generationRunId, toolCalls.map(call => ({ id: call.id, name: call.name })));
                    },
                    onNativeToolResult: ({ toolCallId, name, content, toolExecutionId }) => {
                        if (!isCurrentGeneration()) return;
                        pushChatMessage({
                            sessionId: session.id,
                            role: "tool",
                            content,
                            mediaType: "tool_result",
                            toolExecutionId,
                            nativeToolResult: { toolCallId, name, content },
                        });
                        resolveNativeToolCall(session.id, generationRunId, toolCallId);
                    },
                }, {
                    signal: generationRun.controller.signal,
                    appTags: theaterMode ? ["group_chat"] : undefined,
                });
                if (!isCurrentGeneration()) return;
                if (streamedImageReplacementTasks.length > 0) {
                    await Promise.allSettled(streamedImageReplacementTasks);
                    throwIfGenerationStopped(generationGuard);
                }
                await processGroupParts(results, setMessages, generationGuard, pendingGroupReasoning, { instantReveal: lowMemoryProtection });
            } else {
                let lastSendResult: Awaited<ReturnType<typeof splitAndSaveAIMessages>> | undefined;
                // 每轮 LLM 调用的思维链，onReasoning 先于该轮 onTextPart 触发
                let pendingReasoning: string | undefined;

                const result = await generateChatCompletion(session, latestMessages, {
                    appTags: theaterMode ? ["chat"] : ["chat", "text"],
                    allowMomentsCoverChange: true,
                    signal: generationRun.controller.signal,
                }, {
                    onReasoning: (t) => { pendingReasoning = t; },
                    onStreamDelta: (delta) => {
                        if (!isCurrentGeneration()) return;
                        streamAccumRef.current += delta;
                        // 预览更新合并到 rAF 下一帧：每帧最多一次全文净化+setState，避免高频增量卡顿
                        if (streamParseFrameRef.current) return;
                        streamParseFrameRef.current = window.requestAnimationFrame(() => {
                            streamParseFrameRef.current = 0;
                            if (!isCurrentGeneration()) return;
                            updateChatStreamPreview(
                                session.id,
                                { texts: splitStreamPreviewSegments(cleanStreamText(stripForcedStoryPreview(streamAccumRef.current), { stripXmlTags: streamPreviewTagConfig.online, stripLiterals: streamPreviewTagConfig.stripTexts })) },
                                lowMemoryProtection,
                            );
                            followStreamScroll();
                        });
                    },
                    onTextPart: async (text, _senderInfo, options) => {
                        if (!isCurrentGeneration()) return;
                        // 本轮流式已结束且内容经 splitAndSaveAIMessages 落库：清掉预览、重置累积，
                        // 供下一轮（工具轮）重新累积预览
                        if (streamParseFrameRef.current) {
                            cancelAnimationFrame(streamParseFrameRef.current);
                            streamParseFrameRef.current = 0;
                        }
                        streamAccumRef.current = "";
                        clearChatStreamPreview(session.id);
                        if (text.trim()) {
                            const reasoningText = pendingReasoning;
                            pendingReasoning = undefined;
                            lastSendResult = await splitAndSaveAIMessages(text, { ...options, ...generationGuard, reasoningText, instantReveal: isSessionStreamingEnabled(session, true) });
                        }
                    },
                    onToolNotice: (notice) => {
                        if (!isCurrentGeneration()) return;
                        persistToolNotice(notice);
                    },
                    onToolResult: (content, options) => {
                        if (!isCurrentGeneration()) return;
                        // Persist to history for future LLM context, hidden from UI
                        persistHiddenToolResult(content, options?.toolExecutionId);
                    },
                    onToolAssistantTurn: (content, options) => {
                        if (!isCurrentGeneration()) return;
                        persistHiddenAssistantToolCall(content, options);
                    },
                    onNativeToolAssistantTurn: async ({ content, rawContent, reasoning, openRouterReasoningDetails, toolCalls }) => {
                        if (!isCurrentGeneration()) return;
                        // Publish the visible turn (text + stickers / images / red packets /
                        // etc.) through the same splitter as normal replies, so rich media
                        // isn't dropped and blank-line-separated text becomes separate
                        // bubbles. The native tool-call metadata then rides on a separate
                        // empty carrier message — mirroring the group-chat path above.
                        if (content.trim()) {
                            await splitAndSaveAIMessages(content, { ...generationGuard, reasoningText: reasoning, instantReveal: isSessionStreamingEnabled(session, true) });
                        }
                        if (!isCurrentGeneration()) return;
                        const carrier = pushChatMessage({
                            sessionId: session.id,
                            role: "assistant",
                            content: "",
                            rawResponseText: rawContent,
                            nativeToolCalls: toolCalls,
                            nativeToolReasoning: reasoning,
                            nativeToolOpenRouterReasoningDetails: openRouterReasoningDetails,
                        });
                        setMessages(prev => [...prev, carrier]);
                        trackNativeToolCalls(session.id, generationRunId, toolCalls.map(call => ({ id: call.id, name: call.name })));
                    },
                    onNativeToolResult: ({ toolCallId, name, content, toolExecutionId }) => {
                        if (!isCurrentGeneration()) return;
                        const msg = pushChatMessage({
                            sessionId: session.id,
                            role: "tool",
                            content,
                            mediaType: "tool_result",
                            toolExecutionId,
                            nativeToolResult: { toolCallId, name, content },
                        });
                        setMessages(prev => [...prev, msg]);
                        resolveNativeToolCall(session.id, generationRunId, toolCallId);
                    },
                    onToolExecution: (results, _historyContent, options) => {
                        if (!isCurrentGeneration()) return;
                        handleToolExecution(results, generationGuard, options?.toolExecutionId);
                    },
                });
                if (!isCurrentGeneration()) return;

                await finishMomentsCoverChange(result.coverChange, generationGuard);
                if (!isCurrentGeneration()) return;

                if (lastSendResult) {
                    scheduleFollowUp(session.id, 0, lastSendResult.stateValues);
                    const isHidden = !mountedRef.current || !isChatRoomElementVisible(wrapperRef.current);
                    if (isHidden && lastSendResult.triggerCall) {
                        window.dispatchEvent(new CustomEvent("ai-call-trigger", {
                            detail: { sessionId: session.id, type: lastSendResult.triggerCall },
                        }));
                    } else {
                        handleCallTrigger(lastSendResult.triggerCall);
                    }
                    shouldRunDeclineReply = Boolean(lastSendResult.hasDecline);
                }
            }
        } catch (error: any) {
            if (!isCurrentGeneration() || isAbortLikeError(error)) return;
            const detail = error?.message || String(error);
            showChatToast(`生成失败：${detail}`, 3500);
            const errorMsg = pushChatMessage({
                sessionId: session.id,
                role: "system",
                content: `⚠️ 发送失败: ${detail}`
            });
            setMessages(prev => [...prev, errorMsg]);
        } finally {
            if (streamParseFrameRef.current) {
                cancelAnimationFrame(streamParseFrameRef.current);
                streamParseFrameRef.current = 0;
            }
            if (groupStreamThrottleTimerRef.current !== null) {
                clearTimeout(groupStreamThrottleTimerRef.current);
                groupStreamThrottleTimerRef.current = null;
            }
            streamAccumRef.current = "";
            clearChatStreamPreview(session.id);
            if (finishGenerationRun(session.id, generationRunId)) {
                isGeneratingRef.current = false;
                setIsGenerating(false);
                clearGenerationLock(session.id);
                if (!mountedRef.current) {
                    window.dispatchEvent(new CustomEvent(CHAT_BG_COMPLETE, { detail: { sessionId: session.id } }));
                }
                // 生成期间被丢弃的回复请求（拉黑/解除拉黑等系统事件）优先补跑一轮，
                // 保证角色不会对生成期间发生的事件浑然不知；这类请求不满足下面
                // 「最后一条是用户消息」的 pendingGenerate 兜底条件，必须单独处理
                if (pendingReplyRequestRef.current) {
                    pendingReplyRequestRef.current = false;
                    void triggerAIResponse();
                } else {
                    // If user sent more messages while AI was generating, show the generate button again
                    const last = getLastSessionMessage(session.id);
                    if (last && last.role === "user") {
                        setPendingGenerate(true);
                    }
                }
            } else if (!activeGenerationRuns.has(session.id)) {
                // 本轮被外部取消且没有新一轮接手：仍需复位，否则「生成中」标记永久卡死，
                // 后续联动/追问的回复请求会被静默吞掉
                isGeneratingRef.current = false;
                setIsGenerating(false);
                clearGenerationLock(session.id);
            }
        }
        if (shouldRunDeclineReply) await triggerReply();
    };

    // 收起键盘（或关掉表情/加号面板）并安静 N 秒后自动触发回复，
    // 等价于替用户点一次「触发回复」。判定全在 hook 内部，配置关掉后与手动模式一致。
    useKeyboardDismissAutoSend(wrapperRef, {
        active: !inspection && !reversePhone && !reverseInvitation && !offlineMode && !isMultiSelectMode && !isUserPeerSession,
        pending: pendingGenerate,
        generating: isGenerating,
        panelOpen: showEmojiPanel || showStickerPanel || showPlusMenu,
        sessionId: session.id,
        onTrigger: () => { void triggerAIResponse(); },
    });

    useEffect(() => {
        const handleCustomAppReplyRequest = (event: Event) => {
            const detail = (event as CustomEvent<{
                sessionId?: string;
                characterId?: string;
                handled?: boolean;
                busy?: boolean;
            }>).detail;
            const requestSessionId = typeof detail?.sessionId === "string" ? detail.sessionId : "";
            const requestCharacterId = typeof detail?.characterId === "string" ? detail.characterId : "";
            const matches = requestSessionId
                ? requestSessionId === session.id
                : Boolean(requestCharacterId && !session.isGroup && requestCharacterId === session.contactId);
            if (!matches || detail?.handled) return;

            if (detail) detail.handled = true;
            syncMessagesFromStorage();
            // 真在生成中：如实告知调用方（避免记成「已生成回应」）。
            // 注意：pendingGenerate 兜底只在「最后一条是用户消息」时才会补触发（见 finally 块），
            // 拉黑/解除拉黑等系统事件触发的回复请求最后一条是 role:"system"，走不到那条兜底——
            // 若这里直接丢弃，角色就会对生成期间发生的拉黑事件浑然不知（旧回复照常送达，
            // 且不会再补一轮「知情反应」）。用 pendingReplyRequestRef 记一笔，本轮结束后强制补跑。
            if (isGeneratingRef.current && activeGenerationRuns.has(session.id)) {
                if (detail) detail.busy = true;
                pendingReplyRequestRef.current = true;
                return;
            }
            void triggerAIResponse();
        };

        window.addEventListener(CHAT_REQUEST_REPLY_EVENT, handleCustomAppReplyRequest);
        return () => window.removeEventListener(CHAT_REQUEST_REPLY_EVENT, handleCustomAppReplyRequest);
    }, [session.contactId, session.id, session.isGroup, syncMessagesFromStorage, triggerAIResponse]);

    // 围观群/被禁言时用户不能发言
    const ensureGroupSpeakPermission = (): boolean => {
        if (!session.isGroup) return true;
        if (session.isSpectator) {
            showChatToast("围观群不能发言，只能点生成");
            return false;
        }
        const muteMs = getGroupMuteRemainingMs(session, GROUP_SELF_KEY);
        if (muteMs > 0) {
            showChatToast(`你已被禁言，剩余${formatMuteRemainingLabel(muteMs)}`);
            return false;
        }
        return true;
    };

    const handleSendText = (text: string, options?: { autoReply?: boolean }): boolean => {
        if (!ensureGroupSpeakPermission()) return false;
        if (isGenerating) {
            showChatToast("请先等待对方回复");
            return false;
        }
        const trimmed = text.trim();
        if (!trimmed) return false;

        // Cancel any pending follow-up for this session
        cancelFollowUp(session.id);

        // If quoting a message, send as quote type
        const isQuoting = !!quotingMessage;
        const quoteData = quotingMessage ? {
            quoteMessageId: quotingMessage.id,
            quotePreview: getQuotePreview(quotingMessage),
            quoteRole: quotingMessage.role,
        } : undefined;
        setQuotingMessage(null);

        const commitSendText = (currentText: string) => {
            // 掷骰子：整条消息就是骰子图标时，发骰子气泡（内容仅图标），
            // 点数由系统旁白公布——避免结果挂在 user 消息上被角色模仿格式
            const diceOnly = !isQuoting && isDiceOnlyMessage(currentText);
            const diceFace = diceOnly ? rollChatDiceFace() : 0;

            const newMsg = pushChatMessage({
                sessionId: session.id,
                role: "user",
                content: currentText,
                mediaType: diceOnly ? "dice" : isQuoting ? "quote" : undefined,
                mediaData: diceOnly ? { diceFace } : isQuoting ? quoteData : undefined,
                ...(currentActorEntityId ? { senderEntityId: currentActorEntityId } : {}),
                senderName: userIdentity?.name || activeChatActor.identity?.name || undefined,
            });

            setMessages(prev => [...prev, newMsg]);
            if (diceOnly) {
                const diceAside = pushChatMessage({
                    sessionId: session.id,
                    role: "system",
                    content: formatChatDiceResultMessage(diceFace),
                });
                setMessages(prev => [...prev, diceAside]);
            }
            if (isUserPeerSession) {
                setPendingGenerate(false);
                return;
            }
            if (!session.isGroup) {
                const block = getActiveUnreachableBlock(session.contactId);
                if (block.blocked) {
                    noteUserMessageWhileUnreachable(session.contactId);
                    setLifeState(loadCharacterLifeState(session.contactId));
                    setPendingGenerate(false);
                    return;
                }
            }
            setPendingGenerate(true);
            // 按回复键发送：消息落库后立即触发模型回复（无论插件是否异步改写，
            // 都在消息真正写入后触发，避免回复基于旧上下文）
            if (options?.autoReply) requestAnimationFrame(() => { void triggerAIResponse(); });
        };

        // 聊天插件织入点 user.beforeSend：无插件时走原同步路径，
        // 有插件时输入框先清空，改写/取消在异步续体里完成
        if (getChatPluginHookBus().hasHandlers("user.beforeSend")) {
            void runChatPluginTransform("user.beforeSend", {
                text: trimmed,
                sessionId: session.id,
                isGroup: !!session.isGroup,
                cancelled: false,
            }).then(payload => {
                if (payload.cancelled) return;
                const finalText = typeof payload.text === "string" ? payload.text.trim() : trimmed;
                if (finalText) commitSendText(finalText);
            });
        } else {
            commitSendText(trimmed);
        }
        return true;
    };

    const handleMeetingInviteAction = async (invite: ChatMessage, action: "accept" | "decline") => {
        if (invite.mediaData?.meetingInviteStatus && invite.mediaData.meetingInviteStatus !== "pending") return;
        const resolvedAt = new Date().toISOString();
        if (action === "decline") {
            const nextMediaData: ChatMessage["mediaData"] = {
                ...invite.mediaData,
                meetingInviteStatus: "declined",
                meetingInviteResolvedAt: resolvedAt,
            };
            updateMessageMediaData(invite.id, nextMediaData);
            setMessages((current) => current.map((item) => item.id === invite.id ? { ...item, mediaData: nextMediaData } : item));
            // 按普通用户消息落库并立即触发回复，让角色真实收到拒绝而不是只改卡片外观。
            handleSendText("不同意", { autoReply: true });
            return;
        }

        try {
            await hydrateStoryStorage();
            const characterId = invite.mediaData?.meetingInviteCharacterId || session.contactId;
            const characterName = invite.mediaData?.meetingInviteCharacterName || character?.name || "角色";
            const mainSession = loadStorySessionsForOwner("single", characterId)
                .find((item) => (item.branchId || "main") === "main")
                || createOrGetStorySession(characterId, { ownerType: "single", ownerId: characterId, branchId: "main" });
            const now = new Date();
            const branchName = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
            const storySession = createOrGetStorySession(characterId, {
                ownerType: "single",
                ownerId: characterId,
                participantIds: [characterId],
                branchId: `invite_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                branchName,
                inheritRecentMemory: true,
                independentStory: false,
                baseSession: mainSession,
            });
            const acceptedReaction = invite.mediaData?.meetingInviteAcceptResponse?.trim();
            const meetingDescription = invite.mediaData?.meetingInviteDescription?.trim();
            const launchPrompt = `${characterName}在线上邀请${userIdentity?.name || "用户"}线下见面，用户已经同意。${meetingDescription ? `邀请说明：${meetingDescription}。` : ""}${acceptedReaction ? `${characterName}对此的反应是：${acceptedReaction}。` : ""}请由${characterName}根据刚才的私聊语境自然开启这次见面剧情。`;
            updateStorySession(storySession.id, {
                autoStartPrompt: launchPrompt,
                autoStartRequestedAt: resolvedAt,
            });
            const nextStorySession = {
                ...storySession,
                autoStartPrompt: launchPrompt,
                autoStartRequestedAt: resolvedAt,
            };
            saveStoryLaunchTarget(nextStorySession);

            const nextMediaData: ChatMessage["mediaData"] = {
                ...invite.mediaData,
                meetingInviteStatus: "accepted",
                meetingInviteResolvedAt: resolvedAt,
                meetingInviteStorySessionId: storySession.id,
            };
            updateMessageMediaData(invite.id, nextMediaData);
            setMessages((current) => current.map((item) => item.id === invite.id ? { ...item, mediaData: nextMediaData } : item));
            window.dispatchEvent(new CustomEvent("open-app", { detail: { appId: "story" } }));
        } catch (error) {
            showChatToast(error instanceof Error ? error.message : "创建见面剧情失败，请稍后再试");
        }
    };

    // 线下 XML 构造与提示词查看器共用 lib/offline-prompt-builder（社区 #108），
    // 保证「预览 = 真实发出的提示词」；此处仅包一层稳定引用。
    // 自定义状态栏：custom 生效时新消息盖戳，折叠区改走用户渲染代码；旧消息按原生渲染
    const statusRegionCfg = getStatusRegionConfig(session.id, !session.isGroup);
    const customStatusActive = isCustomStatusRegionActive(statusRegionCfg);

    const formatOfflineTurnXml = useCallback((turn: ChatOfflineTurn): string => formatOfflineTurnXmlShared(turn), []);

    const buildOfflinePromptHistory = (turns: ChatOfflineTurn[], pendingUserContent: string): ChatMessage[] =>
        buildOfflinePromptHistoryShared(session, turns, pendingUserContent);
    const getOfflineCopyText = (turn: ChatOfflineTurn, role: OfflineActionTarget["role"]): string => {
        if (role === "user") return turn.userContent;
        return formatOfflineTurnXml(turn);
    };

    const getOfflineDisplayText = useCallback((turn: ChatOfflineTurn) => {
        const rawSource = formatOfflineTurnXml(turn);
        const rawDisplay = renderDisplayText(rawSource, 2, true);
        const parsed = rawDisplay !== rawSource
            ? parseOfflineResponse(rawDisplay, turn.summaryTag || "summary")
            : null;
        const hasParsedDisplay = Boolean(parsed?.content.trim() || parsed?.summary.trim());
        return {
            userContent: renderDisplayText(turn.userContent, 1, true),
            assistantContent: hasParsedDisplay
                ? (parsed!.content.trim() || renderDisplayText(turn.assistantContent, 2, true))
                : renderDisplayText(turn.assistantContent, 2, true),
            summary: hasParsedDisplay
                ? (parsed!.summary.trim() || renderDisplayText(turn.summary, 2, true))
                : renderDisplayText(turn.summary, 2, true),
        };
    }, [formatOfflineTurnXml, renderDisplayText]);

    const visibleOfflineTurns = useMemo(() => {
        return offlineTurns.slice(-offlineVisibleCount);
    }, [offlineTurns, offlineVisibleCount]);

    const hasMoreOfflineTurns = visibleOfflineTurns.length < offlineTurns.length;

    const offlineDisplayByTurnId = useMemo(() => {
        const map = new Map<string, ReturnType<typeof getOfflineDisplayText>>();
        for (const turn of visibleOfflineTurns) {
            map.set(turn.id, getOfflineDisplayText(turn));
        }
        return map;
    }, [getOfflineDisplayText, visibleOfflineTurns]);

    const loadMoreOfflineTurns = useCallback(() => {
        if (!hasMoreOfflineTurns) return;
        const el = scrollRef.current;
        if (el) {
            offlineLoadMoreRestoreRef.current = {
                scrollHeight: el.scrollHeight,
                scrollTop: el.scrollTop,
            };
        }
        setOfflineVisibleCount(count => Math.min(count + OFFLINE_LOAD_MORE_COUNT, offlineTurns.length));
    }, [hasMoreOfflineTurns, offlineTurns.length]);

    useLayoutEffect(() => {
        const restore = offlineLoadMoreRestoreRef.current;
        const el = scrollRef.current;
        if (!restore || !el) return;
        el.scrollTop = restore.scrollTop + (el.scrollHeight - restore.scrollHeight);
        offlineLoadMoreRestoreRef.current = null;
    }, [visibleOfflineTurns.length]);

    const handleOfflinePointerDown = (e: React.PointerEvent, target: OfflineActionTarget) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        e.preventDefault();
        const anchor = { x: e.clientX, y: e.clientY };
        startPosRef.current = anchor;
        longPressTriggeredRef.current = false;
        if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = setTimeout(() => {
            longPressTriggeredRef.current = true;
            openOfflineContextMenu(target, anchor);
            longPressTimerRef.current = null;
        }, 500);
    };

    const handleOfflineEditStart = (turn: ChatOfflineTurn, role: OfflineActionTarget["role"]) => {
        setActiveOfflineTarget(null);
        setEditingOfflineTarget({ turnId: turn.id, role });
        setEditingOfflineContent(role === "user" ? turn.userContent : formatOfflineTurnXml(turn));
    };

    const openStoryEntry = async (migration: "summary" | "branch" | "none") => {
        const launch = () => window.dispatchEvent(new CustomEvent("open-app", {
            detail: { appId: "story", returnChatSessionId: session.id },
        }));
        if (session.isGroup) {
            launch();
            return;
        }
        try {
            await hydrateStoryStorage();
            const characterId = session.contactId;
            const mainSession = loadStorySessionsForOwner("single", characterId)
                .find((item) => (item.branchId || "main") === "main")
                || createOrGetStorySession(characterId, { ownerType: "single", ownerId: characterId, branchId: "main" });
            const turns = loadChatOfflineTurns(session.id);
            let targetSession = mainSession;
            if (migration === "summary") {
                preserveChatOfflineSummaries(session.id);
                clearChatOfflineTurns(session.id);
            } else if (migration === "branch" && turns.length) {
                const now = new Date();
                const branchName = `旧线下记录 ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
                targetSession = createOrGetStorySession(characterId, {
                    ownerType: "single",
                    ownerId: characterId,
                    participantIds: [characterId],
                    branchId: `offline_migration_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                    branchName,
                    inheritRecentMemory: true,
                    independentStory: false,
                    baseSession: mainSession,
                });
                const migratedMessages: StoryMessage[] = turns.flatMap((turn, index) => {
                    const baseTime = new Date(turn.createdAt).getTime();
                    const userCreatedAt = Number.isFinite(baseTime) ? new Date(baseTime).toISOString() : turn.createdAt;
                    const assistantCreatedAt = Number.isFinite(baseTime) ? new Date(baseTime + 1).toISOString() : turn.createdAt;
                    return [
                        {
                            id: `story_offline_user_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
                            sessionId: targetSession.id,
                            role: "user" as const,
                            rawContent: turn.userContent,
                            createdAt: userCreatedAt,
                        },
                        {
                            id: `story_offline_assistant_${Date.now()}_${index}_${Math.random().toString(36).slice(2, 6)}`,
                            sessionId: targetSession.id,
                            role: "assistant" as const,
                            rawContent: turn.assistantContent,
                            storySummary: turn.summary || undefined,
                            createdAt: assistantCreatedAt,
                        },
                    ];
                });
                replaceStoryMessages(targetSession.id, migratedMessages);
                const last = migratedMessages[migratedMessages.length - 1];
                if (last) {
                    updateStorySession(targetSession.id, {
                        lastMessageId: last.id,
                        lastMessagePreview: last.rawContent.replace(/\s+/g, " ").trim().slice(0, 64),
                        lastMessageAt: last.createdAt,
                        updatedAt: last.createdAt,
                    });
                }
                clearChatOfflineTurns(session.id);
            }
            saveStoryLaunchTarget(targetSession);
            setStoryEntryMigrationOpen(false);
            setOfflineTurns([]);
            launch();
        } catch (error) {
            showChatToast(error instanceof Error ? error.message : "进入剧情失败，请稍后再试");
        }
    };

    const toggleOfflineMode = () => {
        if (storyEntryEnabled && !offlineMode) {
            if (isGenerating) {
                showChatToast("请先等待对方回复");
                return;
            }
            const turns = loadChatOfflineTurns(session.id);
            if (turns.length) setStoryEntryMigrationOpen(true);
            else void openStoryEntry("none");
            return;
        }
        if (!offlineMode && isGenerating) {
            showChatToast("请先等待对方回复");
            return;
        }
        if (offlineMode && isOfflineGenerating) {
            showChatToast("线下回复生成中");
            return;
        }
        cancelFollowUp(session.id);
        setShowPlusMenu(false);
        setShowEmojiPanel(false);
        setShowStickerPanel(false);
        setRichModal(null);
        setQuotingMessage(null);
        setActiveOfflineTarget(null);
        setOfflineTurns(loadChatOfflineTurns(session.id));
        setOfflineVisibleCount(OFFLINE_INITIAL_LOAD);
        setOfflineMode(prev => {
            const next = !prev;
            kvSet(CHAT_OFFLINE_MODE_PREFIX + session.id, next ? "1" : "0");
            return next;
        });
    };

    const handleChatBack = () => {
        if (offlineMode && !inspection) {
            toggleOfflineMode();
            return;
        }
        onBack();
    };

    const toggleTheaterMode = () => {
        setShowPlusMenu(false);
        setShowEmojiPanel(false);
        setShowStickerPanel(false);
        setTheaterMode(prev => {
            const next = !prev;
            if (next) kvSet(CHAT_THEATER_MODE_PREFIX + session.id, "1");
            else kvRemove(CHAT_THEATER_MODE_PREFIX + session.id);
            return next;
        });
    };

    const closeTheaterMode = () => {
        kvRemove(CHAT_THEATER_MODE_PREFIX + session.id);
        setTheaterMode(false);
    };

    const handleOfflineSend = (inputText: string): boolean => {
        if (isOfflineGenerating) {
            showChatToast("线下回复生成中");
            return false;
        }
        const currentText = inputText.trim();
        if (!currentText && !(session.isGroup && session.isSpectator)) return false;

        cancelFollowUp(session.id);
        setShowPlusMenu(false);
        setShowEmojiPanel(false);
        setShowStickerPanel(false);
        setRichModal(null);
        setPendingOfflineUserText(currentText);
        offlineGenerationInputRef.current = currentText;
        setIsOfflineGenerating(true);
        offlineStreamAccumRef.current = "";
        setOfflineStreamPreview(null);
        const offlineRun = createOfflineGenerationRun(session.id);
        const offlineRunId = offlineRun.runId;
        const isCurrentOfflineRun = () => isOfflineGenerationRunActive(session.id, offlineRunId);

        void (async () => {
            try {
                const history = buildOfflinePromptHistory(offlineTurns, currentText);
                const onOfflineDelta = (delta: string) => {
                    if (!isCurrentOfflineRun()) return;
                    offlineStreamAccumRef.current += delta;
                    // 线下预览解析合并到 rAF 下一帧：每帧最多一次全文解析+setState
                    if (offlineStreamFrameRef.current) return;
                    offlineStreamFrameRef.current = window.requestAnimationFrame(() => {
                        offlineStreamFrameRef.current = 0;
                        if (!isCurrentOfflineRun()) return;
                        // 与引擎顺序一致：先按预设 strip_texts 清洗原文，再解析（避免剔除文本影响 XML 结构时预览与最终结果不一致）
                        const previewRaw = stripLiteralTexts(offlineStreamAccumRef.current, streamPreviewTagConfig.stripTexts);
                        const parsed = parseOfflineResponse(previewRaw, streamPreviewTagConfig.summaryTag);
                        // 流式碎片阶段 XML 标签可能未闭合：content 提取不到时，剥掉开标签残片直接显示原文；
                        // 思维链/自定义摘要标签按当前预设整块隐藏，避免生成过程中闪现（与引擎最终清洗同源）
                        const previewContent = (parsed.content
                            ? stripXmlTagBlocks(parsed.content, [streamPreviewTagConfig.summaryTag, ...streamPreviewTagConfig.offlineThinking])
                            : stripXmlTagBlocks(previewRaw, [streamPreviewTagConfig.summaryTag, ...streamPreviewTagConfig.offlineThinking])
                                .replace(/<\/?(?:content|summary|thinking|thought|think)>/gi, "")
                                .replace(/<[^>]+>/g, "")
                        ).trim();
                        setOfflineStreamPreview({ content: previewContent, summary: parsed.summary });
                    });
                };
                const result = session.isGroup
                    ? await generateGroupOfflineChatCompletion(session, history, { signal: offlineRun.controller.signal, onStreamDelta: onOfflineDelta })
                    : await generateOfflineChatCompletion(session, history, { signal: offlineRun.controller.signal, onStreamDelta: onOfflineDelta });
                if (!isCurrentOfflineRun()) return;
                const assistantContent = result.content.trim() || result.rawText.trim();
                if (!assistantContent) throw new Error("AI 没有返回线下正文");
                if (!result.summary.trim()) showChatToast(`未提取到 <${result.summaryTag}> 摘要`);
                const saved = appendChatOfflineTurn({
                    sessionId: session.id,
                    userContent: currentText,
                    assistantContent,
                    summary: result.summary.trim(),
                    summaryTag: result.summaryTag,
                    rawText: result.rawText,
                    reasoningText: result.reasoning,
                    thinkingText: result.thinking,
                    thinkingTag: result.thinkingTag,
                });
                setOfflineTurns(prev => [...prev, saved]);
            } catch (error: any) {
                if (!isCurrentOfflineRun() || isAbortLikeError(error)) return;
                offlineTextInputRef.current?.setText(currentText);
                showChatToast(`线下生成失败: ${error?.message || String(error)}`, 3000);
            } finally {
                if (!finishOfflineGenerationRun(session.id, offlineRunId)) return;
                setPendingOfflineUserText("");
                offlineGenerationInputRef.current = "";
                setIsOfflineGenerating(false);
                offlineStreamAccumRef.current = "";
                setOfflineStreamPreview(null);
            }
        })();
        return true;
    };

    const handleOfflineEditSave = () => {
        if (!editingOfflineTarget) return;
        const content = editingOfflineContent.trim();
        const turn = offlineTurns.find(item => item.id === editingOfflineTarget.turnId);
        if (!turn) {
            setEditingOfflineTarget(null);
            setEditingOfflineContent("");
            return;
        }
        if (!content) {
            showChatToast("编辑内容不能为空");
            return;
        }

        if (editingOfflineTarget.role === "user") {
            const nextContent = applyEditTextRegex(content, 1, true);
            const updated = updateChatOfflineTurn(session.id, turn.id, { userContent: nextContent });
            if (updated) setOfflineTurns(prev => prev.map(item => item.id === updated.id ? updated : item));
            setEditingOfflineTarget(null);
            setEditingOfflineContent("");
            return;
        }

        const nextContent = applyEditTextRegex(content, 2, true);
        const parsed = parseOfflineResponse(nextContent, turn.summaryTag || "summary");
        const assistantContent = parsed.content.trim() || parsed.rawText.trim();
        if (!assistantContent) {
            showChatToast("没有解析到线下正文");
            return;
        }
        if (!parsed.summary.trim()) showChatToast(`未提取到 <${parsed.summaryTag}> 摘要`);
        // 思维链：parseOfflineResponse 已回归官方两参数（不再提取 thinking）。
        // 若该条原本带标签思维链（预设开启线下标签解析），按原标签从编辑后的正文重新提取，否则保持无。
        const editedThinking = turn.thinkingText !== undefined
            ? (extractThinkingTag(nextContent, turn.thinkingTag) || undefined)
            : undefined;
        const updated = updateChatOfflineTurn(session.id, turn.id, {
            assistantContent,
            summary: parsed.summary.trim(),
            summaryTag: parsed.summaryTag,
            rawText: parsed.rawText,
            thinkingText: editedThinking,
            thinkingTag: editedThinking !== undefined ? turn.thinkingTag : undefined,
        });
        if (updated) setOfflineTurns(prev => prev.map(item => item.id === updated.id ? updated : item));
        setEditingOfflineTarget(null);
        setEditingOfflineContent("");
    };

    const handleOfflineDeleteTurn = (turnId: string) => {
        setOfflineTurns(deleteChatOfflineTurn(session.id, turnId));
        setActiveOfflineTarget(null);
    };

    const handleOfflineDeleteTurnsFrom = (turnId: string) => {
        setOfflineTurns(deleteChatOfflineTurnsFrom(session.id, turnId));
        setActiveOfflineTarget(null);
    };

    const handleOfflineRetryFrom = async (turnId: string) => {
        if (isOfflineGenerating) {
            showChatToast("线下回复生成中");
            return;
        }
        const idx = offlineTurns.findIndex(turn => turn.id === turnId);
        if (idx < 0) return;
        const targetTurn = offlineTurns[idx];
        const baseTurns = offlineTurns.slice(0, idx);
        const retryInput = targetTurn.userContent.trim();
        if (!retryInput) {
            showChatToast("这一轮没有可重试的用户输入");
            return;
        }

        cancelFollowUp(session.id);
        setActiveOfflineTarget(null);
        setShowPlusMenu(false);
        setShowEmojiPanel(false);
        setShowStickerPanel(false);
        setRichModal(null);
        saveChatOfflineTurns(session.id, baseTurns);
        setOfflineTurns(baseTurns);
        setPendingOfflineUserText(retryInput);
        offlineGenerationInputRef.current = retryInput;
        setIsOfflineGenerating(true);
        offlineStreamAccumRef.current = "";
        setOfflineStreamPreview(null);
        const offlineRun = createOfflineGenerationRun(session.id);
        const offlineRunId = offlineRun.runId;
        const isCurrentOfflineRun = () => isOfflineGenerationRunActive(session.id, offlineRunId);

        try {
            const history = buildOfflinePromptHistory(baseTurns, retryInput);
            const onOfflineDelta = (delta: string) => {
                if (!isCurrentOfflineRun()) return;
                offlineStreamAccumRef.current += delta;
                // 线下预览解析合并到 rAF 下一帧：每帧最多一次全文解析+setState（与首次发送路径对齐）
                if (offlineStreamFrameRef.current) return;
                offlineStreamFrameRef.current = window.requestAnimationFrame(() => {
                    offlineStreamFrameRef.current = 0;
                    if (!isCurrentOfflineRun()) return;
                    // 与引擎顺序一致：先按预设 strip_texts 清洗原文，再解析（避免剔除文本影响 XML 结构时预览与最终结果不一致）
                    const previewRaw = stripLiteralTexts(offlineStreamAccumRef.current, streamPreviewTagConfig.stripTexts);
                    const parsed = parseOfflineResponse(previewRaw, streamPreviewTagConfig.summaryTag);
                    // 流式碎片阶段 XML 标签可能未闭合：content 提取不到时，剥掉开标签残片直接显示原文；
                    // 思维链/自定义摘要标签按当前预设整块隐藏，避免生成过程中闪现（与引擎最终清洗同源）
                    const previewContent = (parsed.content
                        ? stripXmlTagBlocks(parsed.content, [streamPreviewTagConfig.summaryTag, ...streamPreviewTagConfig.offlineThinking])
                        : stripXmlTagBlocks(previewRaw, [streamPreviewTagConfig.summaryTag, ...streamPreviewTagConfig.offlineThinking])
                            .replace(/<\/?(?:content|summary|thinking|thought|think)>/gi, "")
                            .replace(/<[^>]+>/g, "")
                    ).trim();
                    setOfflineStreamPreview({ content: previewContent, summary: parsed.summary });
                });
            };
            const result = session.isGroup
                ? await generateGroupOfflineChatCompletion(session, history, { signal: offlineRun.controller.signal, onStreamDelta: onOfflineDelta })
                : await generateOfflineChatCompletion(session, history, { signal: offlineRun.controller.signal, onStreamDelta: onOfflineDelta });
            if (!isCurrentOfflineRun()) return;
            const assistantContent = result.content.trim() || result.rawText.trim();
            if (!assistantContent) throw new Error("AI 没有返回线下正文");
            if (!result.summary.trim()) showChatToast(`未提取到 <${result.summaryTag}> 摘要`);
            const saved = appendChatOfflineTurn({
                sessionId: session.id,
                userContent: retryInput,
                assistantContent,
                summary: result.summary.trim(),
                summaryTag: result.summaryTag,
                rawText: result.rawText,
                reasoningText: result.reasoning,
                thinkingText: result.thinking,
                thinkingTag: result.thinkingTag,
            });
            setOfflineTurns([...baseTurns, saved]);
        } catch (error: any) {
            if (!isCurrentOfflineRun() || isAbortLikeError(error)) return;
            offlineTextInputRef.current?.setText(retryInput);
            showChatToast(`线下重试失败: ${error?.message || String(error)}`, 3000);
        } finally {
            if (!finishOfflineGenerationRun(session.id, offlineRunId)) return;
            setPendingOfflineUserText("");
            offlineGenerationInputRef.current = "";
            setIsOfflineGenerating(false);
            offlineStreamAccumRef.current = "";
            setOfflineStreamPreview(null);
        }
    };

    const handleRetry = async (msgId: string, retryInstruction?: string) => {
        if (isGeneratingRef.current) return;
        const msgIndex = messages.findIndex(m => m.id === msgId);
        if (msgIndex === -1 || messages[msgIndex].role !== "assistant") return;

        const contextMessages = messages.slice(0, msgIndex);

        // Delete this message and everything after it (retry discards old drafts; do not preserve them as short-term memory)
        deleteChatMessagesFrom(msgId, { preserveShortTermMemory: false });
        setMessages(prev => prev.slice(0, msgIndex));
        setActiveMessageId(null);

        // Cancel any pending follow-up for this session
        cancelFollowUp(session.id);

        await runManagedGeneration({
            history: contextMessages,
            errorPrefix: "重试失败",
            onDecline: triggerReply,
            retryInstruction,
        });
    };

    const handleRetractMessage = (msgId: string) => {
        retractChatMessage(msgId);
        setMessages(prev => prev.map(m => m.id === msgId ? { ...m, isRetracted: true } : m));
        setActiveMessageId(null);
    };

    const handleEditMessageStart = (msg: ChatMessage) => {
        setEditingResponseBatchId(null);
        setEditingResponseRoundId(null);
        setEditingResponseContent("");
        setEditingMessageId(msg.id);
        // 语音条的文字存在 mediaData.label 里，content 是空的
        setEditingContent(msg.mediaType === "audio" ? (msg.mediaData?.label || msg.content) : msg.content);
        setActiveMessageId(null);
    };

    const handleEditMessageSave = () => {
        if (!editingMessageId || !editingContent.trim()) {
            setEditingMessageId(null);
            setEditingContent("");
            return;
        }

        const originalMessage = messages.find(m => m.id === editingMessageId) || loadChatMessages(session.id).find(m => m.id === editingMessageId);
        const isEditingSystemInstruction = originalMessage ? isSystemInstructionMessage(originalMessage) : false;
        const placement = originalMessage?.role === "user" ? 1 : 2;
        const nextContent = isEditingSystemInstruction
            ? editingContent.trim()
            : applyEditTextRegex(editingContent.trim(), placement, false);
        if (originalMessage?.mediaType === "audio") {
            // 语音条的显示文字和 AI 上下文都读 mediaData.label，改 content 不生效；
            // synthesizedFromText 保留旧值，AI 语音会因文字不一致自动重新合成
            const nextMediaData = { ...originalMessage.mediaData, label: nextContent };
            updateMessageMediaData(editingMessageId, nextMediaData);
            setMessages(prev => prev.map(m => m.id === editingMessageId ? { ...m, mediaData: nextMediaData } : m));
        } else {
            editChatMessage(editingMessageId, nextContent);
            setMessages(prev => prev.map(m => m.id === editingMessageId ? { ...m, content: nextContent } : m));
        }
        setEditingMessageId(null);
        setEditingContent("");
        const ta = document.querySelector<HTMLTextAreaElement>(".chat-input-textarea");
        if (ta) ta.style.height = "auto";
    };

    const normalizeEditedAssistantParts = (
        parts: ReturnType<typeof parseAIResponse>["parts"],
        senderNameOverride?: string,
        options?: { omitHandledFinancialActions?: boolean },
    ) => {
        return parts.flatMap(part => {
            if (part.mediaType === "music") {
                const title = part.mediaData?.musicTitle || part.mediaData?.label || "未知歌曲";
                const artist = part.mediaData?.musicArtist ? `-${part.mediaData.musicArtist}` : "";
                return [{ content: `[音乐:${title}${artist}]` }];
            }
            if (part.mediaType === "voice_call") {
                return [{ content: "[我发起了语音通话]" }];
            }
            if (part.mediaType === "video_call") {
                return [{ content: "[我发起了视频通话]" }];
            }
            if (
                options?.omitHandledFinancialActions &&
                (
                    part.mediaType === "accept_red_packet" ||
                    part.mediaType === "decline_red_packet" ||
                    part.mediaType === "accept_transfer" ||
                    part.mediaType === "decline_transfer" ||
                    part.mediaType === "accept_payment_request" ||
                    part.mediaType === "decline_payment_request" ||
                    part.mediaType === "accept_iou" ||
                    part.mediaType === "decline_iou" ||
                    part.mediaType === "forgive_iou"
                )
            ) {
                return [];
            }
            if (part.mediaType === "accept_red_packet") {
                return [{ content: "[领取红包]" }];
            }
            if (part.mediaType === "decline_red_packet") {
                return [{ content: "[拒收红包]" }];
            }
            if (part.mediaType === "accept_transfer") {
                return [{ content: "[领取转账]" }];
            }
            if (part.mediaType === "decline_transfer") {
                return [{ content: "[拒收转账]" }];
            }
            if (part.mediaType === "accept_payment_request") {
                return [{ content: "[接受代付]" }];
            }
            if (part.mediaType === "decline_payment_request") {
                return [{ content: "[拒绝代付]" }];
            }
            if (part.mediaType === "accept_iou") {
                return [{ content: "[同意借条]" }];
            }
            if (part.mediaType === "decline_iou") {
                return [{ content: "[拒绝借条]" }];
            }
            if (part.mediaType === "forgive_iou") {
                return [{ content: "[免除借条]" }];
            }
            if (part.mediaType === "poke") {
                const sender = (part.mediaData?.pokeSender === "我" ? senderNameOverride : part.mediaData?.pokeSender)
                    || senderNameOverride
                    || (character?.name || "对方");
                const target = part.mediaData?.pokeTarget || (userIdentity?.name || "你");
                return [{
                    content: `${sender} 拍了拍 ${target}`,
                    mediaType: "poke" as const,
                    mediaData: { pokeSender: sender, pokeTarget: target },
                }];
            }
            return [part];
        }).filter(part => part.mediaType || part.content.trim());
    };

    const handleEditResponseStart = (msg: ChatMessage) => {
        const roundEditableText = session.isGroup && msg.responseRoundId
            ? resolveRoundEditableResponseText(msg)
            : undefined;
        if (session.isGroup && msg.responseRoundId && roundEditableText) {
            setEditingMessageId(null);
            setEditingContent("");
            setEditingResponseBatchId(null);
            setEditingResponseRoundId(msg.responseRoundId);
            setEditingResponseContent(roundEditableText);
            setActiveMessageId(null);
            return;
        }
        const batchRawText = msg.responseBatchId ? resolveBatchRawResponseText(msg) : msg.rawResponseText;
        if (!msg.responseBatchId || !batchRawText) {
            handleEditMessageStart(msg);
            return;
        }
        setEditingMessageId(null);
        setEditingContent("");
        setEditingResponseBatchId(msg.responseBatchId);
        setEditingResponseRoundId(null);
        setEditingResponseContent(batchRawText);
        setActiveMessageId(null);
    };

    const handleEditResponseSave = () => {
        if (!editingResponseContent.trim()) {
            setEditingResponseBatchId(null);
            setEditingResponseRoundId(null);
            setEditingResponseContent("");
            return;
        }

        const editedResponseContent = applyEditTextRegex(editingResponseContent.trim(), 2, false);

        if (session.isGroup && editingResponseRoundId) {
            const storedMessages = loadChatMessages(session.id);
            const roundMessages = storedMessages.filter(msg => msg.responseRoundId === editingResponseRoundId);
            if (roundMessages.length === 0) {
                showChatToast("没有找到这轮群聊回复");
                setEditingResponseRoundId(null);
                setEditingResponseContent("");
                return;
            }

            const firstRoundIndex = storedMessages.findIndex(msg => msg.id === roundMessages[0].id);
            const stateCutoff = storedMessages[firstRoundIndex];

            const nameToId = new Map<string, string>();
            groupCharacters.forEach((groupCharacter) => {
                nameToId.set(groupCharacter.name, groupCharacter.id);
            });
            if (!hasKnownGroupSenderPrefix(editedResponseContent)) {
                showChatToast("群聊编辑内容需要保留 [角色名]: 前缀");
                return;
            }
            const segments = parseGroupChatResponse(editedResponseContent, nameToId);
            if (segments.length === 0) {
                showChatToast("没有识别到可编辑的群聊成员前缀");
                return;
            }

            const replacementMessages: Array<{
                content: string;
                mediaType?: ChatMessage["mediaType"];
                mediaData?: ChatMessage["mediaData"];
                rawResponseText?: string;
                responseBatchId?: string;
                statusPanel?: string;
                statusRegionMode?: "custom";
                innerMonologue?: string;
                stateValues?: StateValue[];
                freshStateValues?: StateValue[];
                senderCharacterId?: string;
                senderName?: string;
            }> = [];

            const currentStateByCharacter = new Map<string, StateValue[]>();
            const getCurrentStateForCharacter = (characterId: string): StateValue[] => {
                const cached = currentStateByCharacter.get(characterId);
                if (cached) return cached;
                const latest = getLatestCharacterStateValues(characterId, stateCutoff ? { before: stateCutoff } : undefined);
                currentStateByCharacter.set(characterId, latest);
                return latest;
            };
            for (const segment of segments) {
                const responseBatchId = createResponseBatchId();
                const { parts: rawParts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseAIResponse(segment.responseText, getCurrentStateForCharacter(segment.characterId));
                const parts = stripInvalidStickerParts(rawParts, segment.characterId);
                const normalizedParts = normalizeEditedAssistantParts(parts, segment.characterName, {
                    omitHandledFinancialActions: true,
                });
                let attachedState = false;
                for (const part of normalizedParts) {
                    if (!part.content.trim() && !part.mediaType && (!(statusPanel || innerMonologue) || attachedState)) continue;
                    // 面板只挂到能显示它的正常气泡上（拍一拍/通话留痕是系统小字）
                    const attachHere = !attachedState && canCarryFoldedPanel(part);
                    replacementMessages.push({
                        content: part.content,
                        mediaType: part.mediaType,
                        mediaData: part.mediaData,
                        rawResponseText: segment.responseText,
                        responseBatchId,
                        statusPanel: attachHere && statusPanel ? statusPanel : undefined,
                        statusRegionMode: customStatusActive && attachHere && statusPanel ? "custom" as const : undefined,
                        innerMonologue: attachHere && innerMonologue ? innerMonologue : undefined,
                        stateValues: attachHere && stateValues.length > 0 ? stateValues : undefined,
                        freshStateValues: attachHere ? freshStateValues : undefined,
                        senderCharacterId: segment.characterId,
                        senderName: segment.characterName,
                    });
                    if (attachHere) attachedState = true;
                }
                if (!attachedState && (statusPanel || innerMonologue || stateValues.length > 0)) {
                    replacementMessages.push({
                        content: "",
                        rawResponseText: segment.responseText,
                        responseBatchId,
                        statusPanel,
                        statusRegionMode: customStatusActive && statusPanel ? "custom" as const : undefined,
                        innerMonologue,
                        stateValues: stateValues.length > 0 ? stateValues : undefined,
                        freshStateValues,
                        senderCharacterId: segment.characterId,
                        senderName: segment.characterName,
                    });
                    attachedState = true;
                }
                const toolCallContent = extractTextToolDirectiveText(segment.responseText);
                if (toolCallContent) {
                    replacementMessages.push({
                        content: toolCallContent,
                        mediaType: "tool_call",
                        responseBatchId,
                        senderCharacterId: segment.characterId,
                        senderName: segment.characterName,
                    });
                }
                if (stateValues.length > 0) {
                    currentStateByCharacter.set(segment.characterId, stateValues);
                }
            }

            if (replacementMessages.length === 0) {
                showChatToast("编辑后的群聊回复没有可显示内容");
                return;
            }

            replaceGroupResponseRound(
                session.id,
                editingResponseRoundId,
                editedResponseContent,
                replacementMessages,
            );
            syncMessagesFromStorage();
            setEditingResponseBatchId(null);
            setEditingResponseRoundId(null);
            setEditingResponseContent("");
            setActiveMessageId(null);
            return;
        }

        if (!editingResponseBatchId) {
            setEditingResponseBatchId(null);
            setEditingResponseRoundId(null);
            setEditingResponseContent("");
            return;
        }

        const storedMessages = loadChatMessages(session.id);
        const batchMessages = storedMessages.filter(msg => msg.responseBatchId === editingResponseBatchId);
        if (batchMessages.length === 0) {
            showChatToast("没有找到这次回复的原始内容");
            setEditingResponseBatchId(null);
            setEditingResponseRoundId(null);
            setEditingResponseContent("");
            return;
        }

        const firstBatchIndex = storedMessages.findIndex(msg => msg.id === batchMessages[0].id);
        const stateCutoff = storedMessages[firstBatchIndex];
        const previousState = session.isGroup
            ? getLatestStateValues(session.id)
            : getLatestCharacterStateValues(session.contactId, stateCutoff ? { before: stateCutoff } : undefined);

        const { parts: rawParts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseAIResponse(editedResponseContent, previousState);
        const parts = stripInvalidStickerParts(rawParts);
        const normalizedParts = normalizeEditedAssistantParts(parts);
        if (normalizedParts.length === 0 && (statusPanel || innerMonologue)) {
            normalizedParts.push({ content: "" });
        }
        if (normalizedParts.length === 0) {
            showChatToast("编辑后的回复没有可显示内容");
            return;
        }
        // 面板挂到第一条能显示它的消息上（编辑后第一条可能是拍一拍或通话留痕，
        // 那类系统小字不显示面板）；全是系统样式时补空消息驮面板
        let metaPartIndex = normalizedParts.findIndex(canCarryFoldedPanel);
        if (metaPartIndex === -1) {
            if (statusPanel || innerMonologue || stateValues.length > 0) {
                normalizedParts.push({ content: "" });
                metaPartIndex = normalizedParts.length - 1;
            } else {
                metaPartIndex = 0;
            }
        }

        // 编辑只改文字，不改这批消息生成时所处的状态栏模式——沿用原戳，
        // 否则编辑一次就退回原生渲染，而且切回原生后再编辑又会反向串档。
        const originalStatusRegionMode = batchMessages.find(m => m.statusRegionMode === "custom")?.statusRegionMode;

        replaceResponseBatchWithParts(
            session.id,
            editingResponseBatchId,
            editedResponseContent,
            normalizedParts,
            {
                statusPanel,
                statusRegionMode: originalStatusRegionMode,
                innerMonologue,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
                metaPartIndex,
                toolCallContent: extractTextToolDirectiveText(editedResponseContent),
            },
        );
        syncMessagesFromStorage();
        setEditingResponseBatchId(null);
        setEditingResponseRoundId(null);
        setEditingResponseContent("");
        setActiveMessageId(null);
    };

    const handleMessagePointerDown = (e: React.PointerEvent, msgId: string) => {
        if (isMultiSelectMode) return;
        // Prevent right click from triggering the timer, as it has its own context menu handler
        if (e.pointerType === 'mouse' && e.button !== 0) return;

        // Prevent text selection on long press
        e.preventDefault();

        const anchor = { x: e.clientX, y: e.clientY };
        startPosRef.current = anchor;
        longPressTriggeredRef.current = false;

        if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = setTimeout(() => {
            longPressTriggeredRef.current = true;
            openMessageContextMenu(msgId, anchor);
            longPressTimerRef.current = null;
        }, 500); // 500ms long press
    };

    const handleMessagePointerUp = (e: React.PointerEvent) => {
        startPosRef.current = null;
        if (longPressTimerRef.current) {
            clearTimeout(longPressTimerRef.current);
            longPressTimerRef.current = null;
        }
        // If a long press just triggered, stop the event from becoming a click
        if (longPressTriggeredRef.current) {
            e.stopPropagation();
            e.preventDefault();
            longPressTriggeredRef.current = false;
        }
    };

    const handleMessagePointerCancel = () => {
        startPosRef.current = null;
        longPressTriggeredRef.current = false;
        if (longPressTimerRef.current) {
            clearTimeout(longPressTimerRef.current);
            longPressTimerRef.current = null;
        }
    };

    const deleteWeixinCloudBeforeLocal = async (
        targetMessages: ChatMessage[],
        applyLocalDelete: () => void,
        successText?: string,
    ) => {
        if (cloudDeletePending) {
            showChatToast("正在删除云端记录，请稍候");
            return;
        }
        const cloudTargetCount = getWeixinCloudDeleteTargetCount(targetMessages);
        if (cloudTargetCount <= 0) {
            applyLocalDelete();
            if (successText) showChatToast(successText);
            return;
        }

        setCloudDeletePending({ count: cloudTargetCount });
        try {
            const deletedCount = await withTimeout(
                deleteWeixinCloudMessagesFromCloud(targetMessages),
                WEIXIN_CLOUD_DELETE_TIMEOUT_MS,
                "云端删除超时，请检查网络后重试。",
            );
            if (deletedCount < cloudTargetCount) {
                throw new Error("云端记录没有完全删除，请检查同步设置后重试。");
            }
            applyLocalDelete();
            if (successText) showChatToast(successText);
            // 删消息对象只解决"消息目录"这一半：删掉的历史早就烘焙进云端运行包的
            // bakedHistory 里，不重烘焙的话云端助手（微信）照样记得刚删的内容。
            // 事件监听那条重同步是 3 秒防抖，这里显式先跑；成功无感，失败必须报。
            void syncAllWeixinBotRuntimesToCloud()
                .catch(() => {
                    emitWeixinSyncToast("微信运行包同步失败：角色可能还记得刚删的内容，请到「设置 → 微信」手动同步运行包。", { id: "weixin-runtime", duration: 4500 });
                });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            showChatToast(`云端删除失败：${message}`, 3500);
        } finally {
            setCloudDeletePending(null);
        }
    };

    const handleDeleteMessage = (msgId: string) => {
        if (isTransientMessage(msgId)) {
            removeTransientMessage(msgId);
            setActiveMessageId(null);
            return;
        }
        setActiveMessageId(null);
        const targetMsg = loadChatMessages(session.id).find(m => m.id === msgId);
        if (!targetMsg) return;
        void deleteWeixinCloudBeforeLocal([targetMsg], () => {
            deleteChatMessage(msgId);
            syncMessagesFromStorage();
        });
    };

    const handleDeleteMessagesFrom = (msgId: string) => {
        if (isTransientMessage(msgId)) {
            setTransientMessages(prev => {
                const idx = prev.findIndex(m => m.id === msgId);
                return idx >= 0 ? prev.slice(0, idx) : prev;
            });
            setActiveMessageId(null);
            return;
        }
        setActiveMessageId(null);
        const storedMessages = loadChatMessages(session.id);
        const targetMsg = storedMessages.find(m => m.id === msgId);
        if (!targetMsg) return;
        const targetMessages = storedMessages.filter(m => (
            m.sessionId === session.id && compareChatMessages(m, targetMsg) >= 0
        ));
        void deleteWeixinCloudBeforeLocal(targetMessages, () => {
            deleteChatMessagesFrom(msgId);
            syncMessagesFromStorage();
        });
    };

    const renderOfflineContextMenu = (turn: ChatOfflineTurn, role: OfflineActionTarget["role"]) => {
        const menu = (
            <div
                onPointerDown={e => e.stopPropagation()}
                ref={positionFloatingContextMenu}
                style={getContextMenuInitialStyle()}
                className="ctx-menu chat-floating-ctx-menu flex flex-col items-center gap-[6px] py-[4px] px-0"
                data-role={role}
            >
                <div className="flex">
                    <button onClick={() => { copyTextToClipboard(getOfflineCopyText(turn, role)); setActiveOfflineTarget(null); }} className="ctx-menu-btn">复制</button>
                    <button onClick={() => handleOfflineEditStart(turn, role)} className="ctx-menu-btn">编辑</button>
                    <button onClick={() => void handleOfflineRetryFrom(turn.id)} className="ctx-menu-btn ctx-menu-btn-danger">重试以下</button>
                </div>
                <div className="flex">
                    <button onClick={() => handleOfflineDeleteTurn(turn.id)} className="ctx-menu-btn ctx-menu-btn-danger">删除</button>
                    <button onClick={() => handleOfflineDeleteTurnsFrom(turn.id)} className="ctx-menu-btn ctx-menu-btn-danger">删除以下</button>
                </div>
                <div data-menu-triangle className="ctx-menu-triangle absolute -top-[6px] w-0 h-0" />
            </div>
        );
        return wrapperRef.current ? createPortal(menu, wrapperRef.current) : menu;
    };

    const getStoredActionMessageId = (msg: ChatMessage | RenderChatMessage): string => {
        return "displaySourceId" in msg && msg.displaySourceId ? msg.displaySourceId : msg.id;
    };

    const favoriteStoredMessages = async (messageIds: string[]) => {
        const targets = new Set(messageIds);
        const storedMessages = loadChatMessages(session.id).filter(message => targets.has(message.id));
        if (storedMessages.length === 0) {
            showChatToast("没有找到可收藏的消息");
            return;
        }
        try {
            await addChatFavorite({ session, messages: storedMessages });
            showChatToast(storedMessages.length > 1 ? `已收藏 ${storedMessages.length} 条消息` : "已收藏");
        } catch (error) {
            showChatToast(error instanceof Error ? error.message : "收藏失败");
        }
    };

    /** Reusable context menu for user/assistant bubbles */
    const renderBubbleContextMenu = (m: ChatMessage, options?: { allowMultiSelect?: boolean }) => {
        const storedMessageId = getStoredActionMessageId(m);
        const isSelfMsg = isSelfAuthoredMessage(m);
        const isAiMsg = m.role === "assistant";
        const menu = (
            <div
                onPointerDown={e => e.stopPropagation()}
                ref={positionFloatingContextMenu}
                style={getContextMenuInitialStyle()}
                className="ctx-menu chat-floating-ctx-menu flex flex-col items-center gap-[6px] py-[4px] px-0"
                data-role={getEffectiveUiRole(m)}>
                <div className="flex">
                    <button onClick={() => {
                        const text = m.content;
                        const fallbackCopy = () => {
                            const ta = document.createElement("textarea");
                            ta.value = text;
                            ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0";
                            document.body.appendChild(ta);
                            ta.focus();
                            ta.select();
                            try { document.execCommand("copy"); } catch {}
                            document.body.removeChild(ta);
                        };
                        if (navigator.clipboard?.writeText) {
                            navigator.clipboard.writeText(text).catch(fallbackCopy);
                        } else {
                            fallbackCopy();
                        }
                        setActiveMessageId(null);
                    }} className="ctx-menu-btn">复制</button>
                    <button onClick={() => (isAiMsg ? handleEditResponseStart(m) : handleEditMessageStart(m))} className="ctx-menu-btn">
                        {isAiMsg && (m.rawResponseText || m.editableResponseText || resolveBatchRawResponseText(m) || resolveRoundEditableResponseText(m)) ? "编辑回复" : "编辑"}
                    </button>
                    {m.mediaType === "audio" && m.mediaData?.label && (
                        <button onClick={() => { setVoiceTextIds(prev => { const next = new Set(prev); if (next.has(m.id)) next.delete(m.id); else next.add(m.id); return next; }); setActiveMessageId(null); }} className="ctx-menu-btn">转文字</button>
                    )}
                    {isSelfMsg && (
                        <button onClick={() => handleRetractMessage(storedMessageId)} className="ctx-menu-btn">撤回消息</button>
                    )}
                    {isAiMsg && !isUserPeerSession && (
                        <>
                            <button onClick={() => handleRetry(storedMessageId)} className="ctx-menu-btn ctx-menu-btn-danger">重试以下</button>
                            <button onClick={() => { setInstructionRetryTargetId(storedMessageId); setInstructionRetryDraft(""); setActiveMessageId(null); }} className="ctx-menu-btn">指令重试</button>
                        </>
                    )}
                </div>
                <div className="flex">
                    <button onClick={() => { setQuotingMessage(m); setActiveMessageId(null); }} className="ctx-menu-btn">引用</button>
                    <button onClick={() => { setActiveMessageId(null); void favoriteStoredMessages([storedMessageId]); }} className="ctx-menu-btn">收藏</button>
                    {options?.allowMultiSelect !== false && (
                        <button onClick={() => startMultiSelectFromMessage(m)} className="ctx-menu-btn">多选</button>
                    )}
                    <button onClick={() => handleDeleteMessage(storedMessageId)} className="ctx-menu-btn ctx-menu-btn-danger">删除</button>
                    <button onClick={() => handleDeleteMessagesFrom(storedMessageId)} className="ctx-menu-btn ctx-menu-btn-danger">删除以下</button>
                </div>
                {(() => {
                    // 聊天插件注册的消息操作菜单项
                    const pluginActions = getChatPluginRuntime().getMessageActions(m);
                    if (pluginActions.length === 0) return null;
                    return (
                        <div className="flex">
                            {pluginActions.map(action => (
                                <button
                                    key={`${action.pluginId}:${action.id}`}
                                    className="ctx-menu-btn"
                                    onClick={() => {
                                        getChatPluginRuntime().runMessageAction(action, m);
                                        setActiveMessageId(null);
                                    }}
                                >{action.label}</button>
                            ))}
                        </div>
                    );
                })()}
                <div data-menu-triangle className="ctx-menu-triangle absolute -top-[6px] w-0 h-0" />
            </div>
        );
        return wrapperRef.current ? createPortal(menu, wrapperRef.current) : menu;
    };

    const renderDeleteOnlyContextMenu = (onDelete: () => void, onMultiSelect?: () => void) => {
        const menu = (
            <div
                onPointerDown={e => e.stopPropagation()}
                ref={positionFloatingContextMenu}
                style={getContextMenuInitialStyle()}
                className="ctx-menu chat-floating-ctx-menu flex py-[6px] px-0"
            >
                {onMultiSelect && (
                    <button
                        onClick={(e) => {
                            e.stopPropagation();
                            onMultiSelect();
                        }}
                        className="ctx-menu-btn"
                    >多选</button>
                )}
                <button
                    onClick={(e) => {
                        e.stopPropagation();
                        onDelete();
                        closeContextMenu();
                    }}
                    className="ctx-menu-btn ctx-menu-btn-danger"
                >删除</button>
                <div data-menu-triangle className="ctx-menu-triangle absolute -top-[6px] w-0 h-0" />
            </div>
        );
        return wrapperRef.current ? createPortal(menu, wrapperRef.current) : menu;
    };

    const renderSystemContextMenu = (msg: ChatMessage) => {
        const storedMessageId = getStoredActionMessageId(msg);
        if (isSystemInstructionMessage(msg)) {
            const instructionMenu = (
                <div
                    onPointerDown={e => e.stopPropagation()}
                    ref={positionFloatingContextMenu}
                    style={getContextMenuInitialStyle()}
                    className="ctx-menu chat-floating-ctx-menu flex py-[6px] px-0"
                >
                    <button
                        onClick={() => {
                            copyTextToClipboard(msg.content);
                            closeContextMenu();
                        }}
                        className="ctx-menu-btn"
                    >复制</button>
                    <button
                        onClick={() => {
                            handleEditMessageStart(msg);
                        }}
                        className="ctx-menu-btn"
                    >编辑</button>
                    <button
                        onClick={() => {
                            handleDeleteMessage(storedMessageId);
                            closeContextMenu();
                        }}
                        className="ctx-menu-btn ctx-menu-btn-danger"
                    >删除</button>
                    <div data-menu-triangle className="ctx-menu-triangle absolute -top-[6px] w-0 h-0" />
                </div>
            );
            return wrapperRef.current ? createPortal(instructionMenu, wrapperRef.current) : instructionMenu;
        }

        const menu = (
            <div
                onPointerDown={e => e.stopPropagation()}
                ref={positionFloatingContextMenu}
                style={getContextMenuInitialStyle()}
                className="ctx-menu chat-floating-ctx-menu flex py-[6px] px-0"
            >
                <button
                    onClick={() => {
                        const text = msg.mediaType === "memory_write_request"
                            ? (msg.mediaData?.memoryContent || msg.content)
                            : msg.content;
                        copyTextToClipboard(text);
                        closeContextMenu();
                    }}
                    className="ctx-menu-btn"
                >复制</button>
                {(msg.rawResponseText || msg.responseBatchId || msg.editableResponseText || msg.responseRoundId) && (
                    <button
                        onClick={() => {
                            handleEditResponseStart(msg);
                        }}
                        className="ctx-menu-btn"
                    >编辑</button>
                )}
                <button
                    onClick={() => {
                        startMultiSelectFromMessage(msg);
                    }}
                    className="ctx-menu-btn"
                >多选</button>
                <button
                    onClick={() => {
                        handleDeleteMessage(storedMessageId);
                        closeContextMenu();
                    }}
                    className="ctx-menu-btn ctx-menu-btn-danger"
                >删除</button>
                <div data-menu-triangle className="ctx-menu-triangle absolute -top-[6px] w-0 h-0" />
            </div>
        );
        return wrapperRef.current ? createPortal(menu, wrapperRef.current) : menu;
    };

    // ── Voice call message grouping ──────────────────
    // Deduplicate messages (staggered timeouts + concurrent reloads can cause duplicates)
    const dedupedMessages = useMemo(() => {
        const seen = new Set<string>();
        return displayMessages.filter(m => {
            if (isReadingDiscussMessage(m)) return false;
            if (seen.has(m.id)) return false;
            seen.add(m.id);
            return true;
        });
    }, [displayMessages]);

    const projectedMessages = useMemo<RenderChatMessage[]>(() => {
        const rawByBatchId = new Map<string, string>();
        for (const msg of dedupedMessages) {
            if (!msg.responseBatchId || rawByBatchId.has(msg.responseBatchId)) continue;
            const trimmed = msg.rawResponseText?.trim();
            if (trimmed) rawByBatchId.set(msg.responseBatchId, trimmed);
        }
        const getBatchRaw = (msg: ChatMessage): string => {
            if (!msg.responseBatchId) return "";
            const cached = rawByBatchId.get(msg.responseBatchId);
            if (cached !== undefined) return cached;
            const resolved = resolveBatchRawResponseText(msg)?.trim() || "";
            rawByBatchId.set(msg.responseBatchId, resolved);
            return resolved;
        };
        const isBatchProjectionMember = (msg: ChatMessage): boolean => (
            msg.role === "assistant"
            && Boolean(msg.responseBatchId)
            && msg.mediaType !== "tool_call"
            && msg.mediaType !== "tool_result"
            && msg.mediaType !== "tool_notice"
        );

        const batches = new Map<string, ChatMessage[]>();
        for (const msg of dedupedMessages) {
            if (!isBatchProjectionMember(msg)) continue;
            const raw = getBatchRaw(msg);
            if (!raw) continue;
            const key = `${msg.responseRoundId || ""}\x1f${msg.responseBatchId}\x1f${raw}`;
            const batch = batches.get(key) || [];
            batch.push(msg);
            batches.set(key, batch);
        }

        const projected: RenderChatMessage[] = [];
        const consumedBatchKeys = new Set<string>();
        for (const msg of dedupedMessages) {
            const raw = isBatchProjectionMember(msg) ? getBatchRaw(msg) : "";
            const batchKey = raw
                ? `${msg.responseRoundId || ""}\x1f${msg.responseBatchId}\x1f${raw}`
                : "";
            if (!batchKey) {
                projected.push(msg);
                continue;
            }
            if (consumedBatchKeys.has(batchKey)) continue;
            consumedBatchKeys.add(batchKey);

            const batch = batches.get(batchKey) || [msg];
            if (!raw) {
                projected.push(...batch);
                continue;
            }
            const displayRaw = renderDisplayText(raw, 2, false);
            if (displayRaw === raw) {
                projected.push(...batch);
                continue;
            }
            const parsed = parseAIResponse(displayRaw, []);
            const parts = normalizeDisplayParts(parsed.parts);
            // 面板投影到第一条能显示它的消息上（拍一拍/通话留痕是系统小字，没有面板入口）
            const displayMetaIdx = parts.findIndex(canCarryFoldedPanel);
            const storedMeta = batch.find(m => m.statusPanel || m.innerMonologue || m.reasoningText || (m.stateValues && m.stateValues.length > 0));
            let metaProjected = false;
            parts.forEach((part, index) => {
                const base = batch[Math.min(index, batch.length - 1)] || batch[0];
                if (!base) return;
                const sourceId = base.id;
                const id = index < batch.length ? sourceId : `${batch[0].id}__display_${index}`;
                const isMetaSlot = index === displayMetaIdx;
                const statusPanelHere = isMetaSlot ? (parsed.statusPanel || storedMeta?.statusPanel) : undefined;
                // 面板从 storedMeta 挪到了别的槽位，戳要跟着面板走：光靠 ...base 展开会取到
                // 槽位那条消息的戳（多半是空的），投影后状态栏就退回原生渲染了。
                const statusRegionModeHere = isMetaSlot && statusPanelHere
                    ? (storedMeta?.statusRegionMode ?? base.statusRegionMode)
                    : undefined;
                const innerMonologueHere = isMetaSlot ? (parsed.innerMonologue || storedMeta?.innerMonologue) : undefined;
                const reasoningTextHere = isMetaSlot ? storedMeta?.reasoningText : undefined;
                const stateValuesHere = isMetaSlot ? storedMeta?.stateValues : undefined;
                const freshStateValuesHere = isMetaSlot ? storedMeta?.freshStateValues : undefined;
                if (isMetaSlot && (statusPanelHere || innerMonologueHere || reasoningTextHere || (stateValuesHere && stateValuesHere.length > 0))) {
                    metaProjected = true;
                }
                // 语音条的 mediaData 里存着播放必需的状态（synthesizedFromText/voiceDuration），
                // 直接用重解析结果整体替换会把它们丢掉，导致气泡永远判定"待重合成"而点不响。
                // 双方都是语音条时按存储值打底、重解析字段覆盖。
                const mediaData = ((part.mediaType === "audio" && base.mediaType === "audio") || (part.mediaType === "location" && base.mediaType === "location")) && base.mediaData
                    ? { ...base.mediaData, ...part.mediaData }
                    : part.mediaData;
                projected.push({
                    ...base,
                    id,
                    content: part.content,
                    mediaType: part.mediaType,
                    mediaData,
                    statusPanel: statusPanelHere,
                    statusRegionMode: statusRegionModeHere,
                    innerMonologue: innerMonologueHere,
                    reasoningText: reasoningTextHere,
                    stateValues: stateValuesHere,
                    freshStateValues: freshStateValuesHere,
                    displayProjected: true,
                    displaySourceId: sourceId,
                });
            });
            // 投影后没有任何消息驮面板（比如整段只剩拍一拍/通话留痕）→ 补一条空投影消息
            if (!metaProjected && storedMeta) {
                projected.push({
                    ...storedMeta,
                    id: `${batch[0].id}__display_meta`,
                    content: "",
                    mediaType: undefined,
                    mediaData: undefined,
                    displayProjected: true,
                    displaySourceId: storedMeta.id,
                });
            }
        }
        return projected;
    }, [dedupedMessages, normalizeDisplayParts, renderDisplayText]);

    // Build a map: startMsgId → { startIdx, endIdx, duration }
    // and a set of all message indices that belong to a voice call group
    const voiceCallGroups = useMemo(() => {
        const groups: { startId: string; startIdx: number; endIdx: number; duration: string; callType: "voice" | "video" }[] = [];
        const memberSet = new Set<number>();

        let i = 0;
        while (i < projectedMessages.length) {
            const msg = projectedMessages[i];
            if (uiRole(msg) !== "system") { i++; continue; }
            // Detect call START precisely: "发起了语音通话" / "发起了视频通话"
            const isVoiceStart = msg.content.includes("发起了语音通话");
            const isVideoStart = msg.content.includes("发起了视频通话");
            if (isVoiceStart || isVideoStart) {
                const callType = isVideoStart ? "video" : "voice";
                const kw = isVideoStart ? "视频通话" : "语音通话";
                let endIdx = -1;
                let duration = "";
                for (let j = i + 1; j < projectedMessages.length; j++) {
                    if (uiRole(projectedMessages[j]) !== "system") continue;
                    const c = projectedMessages[j].content;
                    // Another call start → separate call, stop
                    if (c.includes("发起了语音通话") || c.includes("发起了视频通话")) break;
                    // Call end: 挂断/拒绝/取消（兼容"群语音通话"/"群视频通话"）
                    if (c.includes(`挂断了${kw}`) || c.includes(`挂断了群${kw}`) || c.includes(`拒绝了${kw}`) || c.includes(`拒绝了群${kw}`) || c.includes(`取消了${kw}`) || c.includes(`取消了群${kw}`)) {
                        endIdx = j;
                        const match = c.match(/时长\s*(\d+:\d+)/);
                        duration = match ? match[1] : "";
                        break;
                    }
                }
                if (endIdx > i) {
                    groups.push({ startId: msg.id, startIdx: i, endIdx, duration, callType });
                    for (let k = i; k <= endIdx; k++) memberSet.add(k);
                    i = endIdx + 1;
                    continue;
                }
            }
            i++;
        }
        return { groups, memberSet };
    }, [projectedMessages]);

    const getSelectableStoredMessageId = useCallback((msg: RenderChatMessage): string | null => {
        const id = msg.displaySourceId || msg.id;
        if (!id || id.startsWith("vc-") || isTransientMessage(id)) return null;
        return id;
    }, []);

    // 单次正反线性扫描预计算每条消息的展示文案、隐藏标记及相邻可见消息，
    // 消除渲染循环内每条消息向前/向后嵌套扫描并重复执行显示正则的 O(N²) CPU 尖峰。
    const projectedMessageRenderMeta = useMemo(() => {
        const count = projectedMessages.length;
        const displayContents = new Array<string>(count);
        const hiddenFlags = new Array<boolean>(count);
        const prevVisible = new Array<RenderChatMessage | null>(count).fill(null);
        const nextVisible = new Array<RenderChatMessage | null>(count).fill(null);

        let lastVisible: RenderChatMessage | null = null;
        for (let i = 0; i < count; i += 1) {
            const m = projectedMessages[i];
            if (voiceCallGroups.memberSet.has(i)) {
                displayContents[i] = "";
                hiddenFlags[i] = true;
                prevVisible[i] = lastVisible;
                continue;
            }
            const dc = getMessageDisplayContent(m);
            const hidden = isHiddenChatFlowMessage(m, dc);
            displayContents[i] = dc;
            hiddenFlags[i] = hidden;
            prevVisible[i] = lastVisible;
            if (!hidden) lastVisible = m;
        }

        let upcomingVisible: RenderChatMessage | null = null;
        for (let i = count - 1; i >= 0; i -= 1) {
            nextVisible[i] = upcomingVisible;
            if (!voiceCallGroups.memberSet.has(i) && !hiddenFlags[i]) {
                upcomingVisible = projectedMessages[i];
            }
        }

        return { displayContents, hiddenFlags, prevVisible, nextVisible };
    }, [getMessageDisplayContent, projectedMessages, voiceCallGroups.memberSet]);

    const visibleSelectableMessageIds = useMemo(() => {
        const ids: string[] = [];
        const seen = new Set<string>();
        projectedMessages.forEach((msg, idx) => {
            if (voiceCallGroups.memberSet.has(idx)) return;
            const storedId = getSelectableStoredMessageId(msg);
            if (!storedId || seen.has(storedId)) return;
            if (projectedMessageRenderMeta.hiddenFlags[idx]) return;
            seen.add(storedId);
            ids.push(storedId);
        });
        return ids;
    }, [getSelectableStoredMessageId, projectedMessageRenderMeta.hiddenFlags, projectedMessages, voiceCallGroups.memberSet]);

    const multiDeleteTargetIds = useMemo(() => {
        if (selectedMessageIds.size === 0) return [];
        const storedMessages = loadChatMessages(session.id);
        const storedIndexById = new Map(storedMessages.map((msg, index) => [msg.id, index]));
        const targets = new Set<string>();

        selectedMessageIds.forEach(id => {
            if (storedIndexById.has(id)) targets.add(id);
        });

        for (let i = 0; i < visibleSelectableMessageIds.length - 1; i += 1) {
            const leftId = visibleSelectableMessageIds[i];
            const rightId = visibleSelectableMessageIds[i + 1];
            if (!selectedMessageIds.has(leftId) || !selectedMessageIds.has(rightId)) continue;

            const leftIndex = storedIndexById.get(leftId);
            const rightIndex = storedIndexById.get(rightId);
            if (leftIndex === undefined || rightIndex === undefined || rightIndex <= leftIndex) continue;

            for (let storedIndex = leftIndex + 1; storedIndex < rightIndex; storedIndex += 1) {
                targets.add(storedMessages[storedIndex].id);
            }
        }

        return [...targets];
    }, [selectedMessageIds, session.id, visibleSelectableMessageIds]);

    const cancelMultiSelect = useCallback(() => {
        setIsMultiSelectMode(false);
        setSelectedMessageIds(new Set());
        setShowConfirmMultiDelete(false);
    }, []);

    const toggleMultiSelectedMessage = useCallback((messageId: string) => {
        setSelectedMessageIds(prev => {
            const next = new Set(prev);
            if (next.has(messageId)) next.delete(messageId);
            else next.add(messageId);
            return next;
        });
    }, []);

    const startMultiSelectFromMessage = useCallback((msg: RenderChatMessage) => {
        const storedId = getSelectableStoredMessageId(msg);
        if (!storedId) return;
        closeContextMenu();
        setShowEmojiPanel(false);
        setShowStickerPanel(false);
        setShowPlusMenu(false);
        setIsMultiSelectMode(true);
        setSelectedMessageIds(new Set([storedId]));
    }, [getSelectableStoredMessageId]);

    const confirmMultiDelete = useCallback(() => {
        if (multiDeleteTargetIds.length === 0) {
            showChatToast("请选择要删除的消息");
            return;
        }
        setShowConfirmMultiDelete(true);
    }, [multiDeleteTargetIds.length]);

    const handleMultiDeleteConfirmed = () => {
        const targetIds = new Set(multiDeleteTargetIds);
        const targetMessages = loadChatMessages(session.id).filter(msg => targetIds.has(msg.id));
        setShowConfirmMultiDelete(false);
        void deleteWeixinCloudBeforeLocal(targetMessages, () => {
            const deletedCount = deleteChatMessagesByIds(session.id, multiDeleteTargetIds);
            syncMessagesFromStorage();
            cancelMultiSelect();
            if (deletedCount > 0) showChatToast(`已删除 ${deletedCount} 条历史`);
        });
    };

    /* Settings panel is rendered as an overlay (not early return) to preserve chat scroll position */

    const jumpToStoredMessage = useCallback((messageId: string) => {
        const allMsgs = loadChatMessages(session.id);
        const targetIndex = allMsgs.findIndex(msg => msg.id === messageId);
        if (targetIndex < 0) return;

        let nextCount = Math.min(INITIAL_LOAD, allMsgs.length);
        while (allMsgs.length - nextCount > targetIndex) {
            nextCount = Math.min(allMsgs.length, nextCount + LOAD_MORE_COUNT);
        }
        const computedStartIndex = Math.max(0, allMsgs.length - nextCount);
        const currentFirstVisibleId = visibleMessagesRef.current.find(msg => !isTransientMessage(msg))?.id;
        const currentStartIndex = currentFirstVisibleId
            ? allMsgs.findIndex(msg => msg.id === currentFirstVisibleId)
            : -1;
        const startIndex = currentStartIndex >= 0
            ? Math.min(computedStartIndex, currentStartIndex)
            : computedStartIndex;
        const nextMessages = allMsgs.slice(startIndex);
        const targetMsg = allMsgs[targetIndex];
        const targetIsBatchMember = Boolean(
            targetMsg
            && targetMsg.role === "assistant"
            && targetMsg.responseBatchId
            && targetMsg.mediaType !== "tool_call"
            && targetMsg.mediaType !== "tool_result"
            && targetMsg.mediaType !== "tool_notice"
        );
        const targetBatchRaw = targetIsBatchMember && targetMsg
            ? (resolveBatchRawResponseText(targetMsg)?.trim() || "")
            : "";
        const fallbackMessageId = targetBatchRaw && targetMsg
            ? nextMessages.find(msg => (
                msg.role === "assistant" &&
                msg.mediaType !== "tool_call" &&
                msg.mediaType !== "tool_result" &&
                msg.mediaType !== "tool_notice" &&
                msg.responseBatchId === targetMsg.responseBatchId &&
                (msg.responseRoundId || "") === (targetMsg.responseRoundId || "")
            ))?.id
            : undefined;

        stopLoadMoreAnchorTracking();
        loadMoreScrollRestoreRef.current = null;
        loadingMoreRef.current = false;
        initialScrollVersionRef.current += 1;
        needsInitialScrollRef.current = false;
        pendingSearchJumpRef.current = {
            messageId,
            ...(fallbackMessageId && fallbackMessageId !== messageId ? { fallbackMessageId } : {}),
        };

        const nextHasMore = startIndex > 0;
        visibleMessagesRef.current = nextMessages;
        hasMoreRef.current = nextHasMore;
        setHasMore(nextHasMore);
        setMessages(nextMessages);
    }, [session.id, stopLoadMoreAnchorTracking]);

    const showTopUnreachableBanner = Boolean(
        !inspection && !offlineMode && !isMultiSelectMode && isUnreachableBlocked && effectiveLifeStatus
    );

    const handleSkipUnreachableWait = () => {
        const updated = recoverFromUnreachableNow(session.contactId);
        setLifeState(updated);
        setShowLifeStatusModal(false);
        if (isGeneratingRef.current) {
            showChatToast("已跳过等待，对方正在回复中…");
            return;
        }
        showChatToast("已跳过等待，正在请对方回复…");
        void triggerAIResponse({ bypassUnreachable: true });
    };

    // 动态同步顶栏与顶部忙碌横幅的真实高度，兼容自定义美化 CSS 修改顶栏高度/内边距/定位
    useLayoutEffect(() => {
        if (typeof window === "undefined") return;
        const wrapper = wrapperRef.current;
        if (!wrapper) return;

        let frame = 0;
        let observer: ResizeObserver | null = null;

        const findDirectChild = (predicate: (el: HTMLElement) => boolean): HTMLElement | null => {
            for (const child of Array.from(wrapper.children)) {
                if (child instanceof HTMLElement && predicate(child)) return child;
            }
            return null;
        };

        const measure = () => {
            frame = 0;
            const wrapperRect = wrapper.getBoundingClientRect();
            const header = findDirectChild(el => el.dataset.ui === "header" || el.classList.contains("page-header"));
            const topBanner = findDirectChild(el => el.dataset.ui === "top-banner");

            if (header) {
                let headerBottom = header.getBoundingClientRect().bottom;
                const extraTargets = header.querySelectorAll<HTMLElement>(
                    ".page-header-content, .imessage-contact-card, .chat-life-status-pill"
                );
                extraTargets.forEach(node => {
                    const rect = node.getBoundingClientRect();
                    if (rect.height > 0 && rect.bottom > headerBottom) {
                        headerBottom = rect.bottom;
                    }
                });
                const measuredHeaderHeight = Math.max(
                    Math.ceil(header.offsetHeight || 0),
                    Math.ceil(headerBottom - wrapperRect.top),
                );
                if (measuredHeaderHeight > 0) {
                    wrapper.style.setProperty("--chat-header-actual-height", `${measuredHeaderHeight}px`);
                }
            } else {
                wrapper.style.removeProperty("--chat-header-actual-height");
            }

            if (topBanner) {
                const bannerHeight = Math.ceil(topBanner.offsetHeight || topBanner.getBoundingClientRect().height);
                if (bannerHeight > 0) {
                    wrapper.style.setProperty("--chat-life-banner-height", `${bannerHeight}px`);
                } else {
                    wrapper.style.removeProperty("--chat-life-banner-height");
                }
            } else {
                wrapper.style.removeProperty("--chat-life-banner-height");
            }
        };

        const requestMeasure = () => {
            if (frame) window.cancelAnimationFrame(frame);
            frame = window.requestAnimationFrame(measure);
        };

        if (typeof ResizeObserver !== "undefined") {
            observer = new ResizeObserver(requestMeasure);
            const header = findDirectChild(el => el.dataset.ui === "header" || el.classList.contains("page-header"));
            const topBanner = findDirectChild(el => el.dataset.ui === "top-banner");
            if (header) {
                observer.observe(header);
                const card = header.querySelector<HTMLElement>(".imessage-contact-card");
                if (card) observer.observe(card);
            }
            if (topBanner) observer.observe(topBanner);
        }

        measure();
        const delayedTimer = window.setTimeout(requestMeasure, 120);
        window.addEventListener("resize", requestMeasure);
        window.visualViewport?.addEventListener("resize", requestMeasure);

        return () => {
            window.clearTimeout(delayedTimer);
            if (frame) window.cancelAnimationFrame(frame);
            observer?.disconnect();
            window.removeEventListener("resize", requestMeasure);
            window.visualViewport?.removeEventListener("resize", requestMeasure);
            wrapper.style.removeProperty("--chat-header-actual-height");
            wrapper.style.removeProperty("--chat-life-banner-height");
        };
    }, [
        session.id,
        isIMessage,
        offlineMode,
        showTopUnreachableBanner,
        Boolean(effectiveLifeStatus),
        effectiveLifeStatus?.activity,
        effectiveLifeStatus?.availability,
        liveCSS,
        globalChatCSS,
    ]);

    // Shared handler: reload messages + re-trigger scroll-to-bottom after call ends
    const returnFromCall = (hide: () => void) => {
        hide();
        setCallMinimized(false);
        needsInitialScrollRef.current = true;
        prevMsgCountRef.current = 0;
        syncMessagesFromStorage();
        triggerReply();
    };

    const editingMessage = editingMessageId ? messages.find(m => m.id === editingMessageId) : null;
    const editingSystemInstruction = editingMessage ? isSystemInstructionMessage(editingMessage) : false;

    const renderCharacterAvatar = (className: string) => (
        <button type="button" className={className} aria-label={`查看${character?.name || "角色"}的朋友圈`}
            onClick={event => {
                if (isMultiSelectMode || !character) return;
                if (avatarClickTimer.current !== null) clearTimeout(avatarClickTimer.current);
                const open = () => {
                    avatarClickTimer.current = null;
                    closeContextMenu();
                    setShowCharacterMoments(true);
                };
                if (event.detail === 0 || offlineMode) open();
                else avatarClickTimer.current = setTimeout(open, 300);
            }}
            onDoubleClick={() => {
                if (avatarClickTimer.current !== null) clearTimeout(avatarClickTimer.current);
                avatarClickTimer.current = null;
                if (character && !offlineMode && !isMultiSelectMode) sendRichMessage("poke", { pokeTarget: character.name });
            }}
        >
            {effectiveCharacterAvatar ? <img src={resolveBubbleAvatarUrl(`chat-char:${character?.id || session.contactId}`, effectiveCharacterAvatar)} className="w-full h-full object-cover" alt="" decoding="async" /> : <ChatFallbackAvatar />}
        </button>
    );

    // 群聊通话没有缩小悬浮窗，维持原有的整屏早退渲染
    if (showVoiceCall && session.isGroup && groupCharacters.length > 0) {
        return (
            <GroupCallScreen
                type="voice"
                session={session}
                characters={groupCharacters}
                initiator={callInitiator}
                initiatorName={callInitiatorName}
                onEnd={() => returnFromCall(() => setShowVoiceCall(false))}
            />
        );
    }

    if (showVideoCall && session.isGroup && groupCharacters.length > 0) {
        return (
            <GroupCallScreen
                type="video"
                session={session}
                characters={groupCharacters}
                initiator={callInitiator}
                initiatorName={callInitiatorName}
                onEnd={() => returnFromCall(() => setShowVideoCall(false))}
            />
        );
    }
    // 单聊语音/视频通话改为在下方主返回内联渲染（而非提前 return），
    // 这样缩小为悬浮窗时聊天页与通话组件可以同时挂载，通话状态（计时/字幕）不会丢失。

    const chatRoomBackgroundStyle = bgImageResolved ? {
        backgroundColor: "#fff",
        backgroundImage: `url(${bgImageResolved})`,
        backgroundPosition: "center",
        backgroundSize: "cover",
        backgroundRepeat: "no-repeat",
    } : undefined;

    return (
        <div
            ref={wrapperRef}
            className={`session-${session.id} chat-room-wrapper page-shell inset-0 flex flex-col z-20`}
            style={chatRoomBackgroundStyle}
            {...(isIMessage ? { "data-imessage-private": "" } : {})}
            {...(isIMessage && beautyPreset === "glass" ? { "data-glass-bubbles": "" } : {})}
            data-beauty-preset={beautyPreset}
            data-chat-dark={!inspection && chatAppearance.dark || undefined}
            data-dark-wallpaper={chatAppearance.darkWallpaper || undefined}
            {...(isIMessage && session.isGroup ? { "data-imessage-group": "" } : {})}
            {...(isIMessage && quotingMessage ? { "data-imessage-quote-compose": "" } : {})}
            {...(isIMessage && activeMessageId && contextMenuAnchor ? { "data-imessage-context-open": "" } : {})}
            {...(bgLoading ? { "data-loading": "" } : {})}
            {...(bgImageResolved ? { "data-has-bg-image": "" } : {})}
            {...(showSettings ? { "data-settings-open": "" } : {})}
            {...(lowMemoryProtection ? { "data-low-memory-mode": "true" } : {})}
            {...(lowMemoryProtection && (isGenerating || isOfflineGenerating) ? { "data-low-memory-generating": "true" } : {})}
            onPointerDown={(e) => {
                const target = e.target as HTMLElement;
                if (showHeaderCallMenu && !target.closest(".imessage-header-call-control")) {
                    setShowHeaderCallMenu(false);
                }
            }}
        >
            {/* CSS priority: session > global chat info > homepage appearance CSS. */}
            {globalChatCSS && (
                <SessionCustomCSS css={globalChatCSS} scope={`.session-${session.id}`} priority />
            )}
            {liveCSS && (
                <SessionCustomCSS css={liveCSS} scope={`.session-${session.id}`} priority />
            )}

            {/* 全屏特效层（表情雨/礼花），不拦截任何触摸操作 */}
            <ChatScreenEffectOverlay active={activeScreenEffect} onDone={() => setActiveScreenEffect(null)} />
            {/* Header */}
            <header className="page-header chat-room-main-pane" data-ui="header">
                <div className="page-header-safe-area" />
                {isIMessage ? (
                    <div className="page-header-content imessage-private-header">
                        <ChatUnreadPill sessionId={session.id} onBack={handleChatBack} />
                        <div className="imessage-contact-card">
                            <button className="imessage-contact-avatar" type="button" onClick={() => setShowSettings(true)} aria-label={session.isGroup ? "群聊设置" : "联系人详情"}>
                                {effectivePeerAvatar ? <img src={effectivePeerAvatar} alt="" /> : <ChatFallbackAvatar />}
                            </button>
                            <button className="imessage-contact-name" type="button" onClick={() => setShowSettings(true)} aria-label={session.isGroup ? "群聊设置" : "联系人详情"}>
                                <span className="imessage-contact-name-text">
                                    {session.isGroup ? (session.groupName || "群聊") : peerDisplayName}
                                </span>
                                <span className="imessage-contact-chevron" aria-hidden="true">›</span>
                            </button>
                            {!session.isGroup && !isUserPeerSession && effectiveLifeStatus && (
                                <ChatLifeStatusPill
                                    status={effectiveLifeStatus}
                                    compact
                                    onClick={() => setShowLifeStatusModal(true)}
                                />
                            )}
                        </div>
                        {!isUserPeerSession && <div className="imessage-header-call-control">
                            <button
                                className="imessage-header-button imessage-header-video"
                                type="button"
                                onClick={() => setShowHeaderCallMenu(open => !open)}
                                aria-label="选择通话方式"
                                aria-haspopup="menu"
                                aria-expanded={showHeaderCallMenu}
                            >
                                <HeaderVideoIcon />
                            </button>
                            {showHeaderCallMenu && (
                                <div className="imessage-header-call-menu" role="menu" aria-label="通话方式">
                                    <button
                                        type="button"
                                        className="imessage-header-call-option"
                                        role="menuitem"
                                        aria-label="语音通话"
                                        title="语音通话"
                                        onClick={() => {
                                            cancelFollowUp(session.id);
                                            setShowHeaderCallMenu(false);
                                            setCallInitiator("user");
                                            setShowVoiceCall(true);
                                        }}
                                    >
                                        <svg viewBox="0 0 24 24" aria-hidden="true">
                                            <path fill="currentColor" d="M6.62 10.79a15.46 15.46 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.02-.24c1.12.37 2.33.57 3.57.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1.02Z" />
                                        </svg>
                                    </button>
                                    <button
                                        type="button"
                                        className="imessage-header-call-option"
                                        role="menuitem"
                                        aria-label="视频通话"
                                        title="视频通话"
                                        onClick={() => {
                                            cancelFollowUp(session.id);
                                            setShowHeaderCallMenu(false);
                                            setCallInitiator("user");
                                            setShowVideoCall(true);
                                        }}
                                    >
                                        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="12" height="12" rx="3" /><path d="m15 10 5-3v10l-5-3Z" /></svg>
                                    </button>
                                </div>
                            )}
                        </div>}
                    </div>
                ) : (
                    <div className="page-header-content">
                        <button className="page-back-btn" type="button" data-reverse-target="back" onClick={handleChatBack} aria-label="返回">
                            <ChevronLeft size={24} strokeWidth={1.5} />
                        </button>
                        <span className="page-title chat-header-title-group">
                            <span className="chat-header-title-text">
                                {offlineMode ? "线下 · " : ""}
                                {session.isGroup
                                    ? `${session.groupName || "群聊"}(${groupMemberCount})`
                                    : peerDisplayName}
                            </span>
                            {!session.isGroup && !offlineMode && effectiveLifeStatus && !(isGenerating || isOfflineGenerating) && (
                                <ChatLifeStatusPill
                                    status={effectiveLifeStatus}
                                    onClick={() => setShowLifeStatusModal(true)}
                                />
                            )}
                            {(isGenerating || isOfflineGenerating) && (
                                <span className="chat-typing-indicator">
                                    {offlineMode ? "线下生成中" : "对方正在输入"}<span className="chat-typing-dots"><i/><i/><i/></span>
                                </span>
                            )}
                        </span>
                        <span className="page-header-right" style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                            <button className="page-back-btn" type="button" onClick={() => setShowSettings(true)} aria-label="更多">
                                <MoreHorizontal size={22} strokeWidth={1.5} />
                            </button>
                        </span>
                    </div>
                )}
            </header>
            <ChatPluginSlot
                name="chat.header"
                slotProps={{ sessionId: session.id, isGroup: !!session.isGroup }}
                className="chat-plugin-header chat-room-main-pane"
            />
            {showTopUnreachableBanner && effectiveLifeStatus && (
                <div className="chat-top-banner-stack chat-room-main-pane" data-ui="top-banner">
                    <ChatLifeUnreachableBanner
                        characterName={session.alias || character?.name || "对方"}
                        status={effectiveLifeStatus}
                        pendingCount={lifeState?.unreachableNotice.pendingCount || 0}
                        onOpenDetail={() => setShowLifeStatusModal(true)}
                        onSkipWait={handleSkipUnreachableWait}
                    />
                </div>
            )}

            {/* Message List */}
            <div
                ref={scrollRef}
                data-reverse-chat-scroll=""
                className="page-body chat-room-main-pane flex flex-col gap-4 chat-scroll-anchored"
                onScroll={(e) => {
                    if (activeMessageId || activeOfflineTarget) closeContextMenu();
                }}
                onPointerDown={(e) => {
                    if (activeMessageId || activeOfflineTarget) closeContextMenu();
                    if (showEmojiPanel) setShowEmojiPanel(false);
                    if (showStickerPanel) setShowStickerPanel(false);
                    if (showPlusMenu) setShowPlusMenu(false);
                }}
            >
                {offlineMode && (
                    <div className="chat-offline-body">
                        {offlineTurns.length === 0 && !pendingOfflineUserText ? (
                            <div className="chat-offline-empty">
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M21 10c0 7-9 13-9 13S3 17 3 10a9 9 0 0 1 18 0Z" /><circle cx="12" cy="10" r="3" /></svg>
                                线下模式
                            </div>
                        ) : null}
                        {hasMoreOfflineTurns && (
                            <button
                                type="button"
                                className="chat-sys-msg chat-load-more-button"
                                onClick={loadMoreOfflineTurns}
                            >
                                <span>查看更多线下记录</span>
                                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                    <polyline points="18 15 12 9 6 15" />
                                </svg>
                            </button>
                        )}
                        {visibleOfflineTurns.map((turn, turnIdx) => {
                            const offlineDisplay = offlineDisplayByTurnId.get(turn.id) ?? getOfflineDisplayText(turn);
                            const assistantHasHtmlPreview = hasOfflineHtmlPreview(offlineDisplay.assistantContent);
                            const prevTime = turnIdx > 0 ? visibleOfflineTurns[turnIdx - 1].createdAt : null;
                            const showTime = !prevTime || shouldShowTimestamp(turn.createdAt, prevTime);
                            return (
                            <Fragment key={turn.id}>
                            {showTime && <div className="chat-offline-time">{formatChatUiTime(turn.createdAt)}</div>}
                            <div className="chat-offline-turn">
                                <div className="chat-offline-entry" data-role="user" style={offlineDisplay.userContent.trim() ? undefined : { display: "none" }}>
                                    {/* 头像占位：默认 display:none（见 chat.css），供自定义 CSS 显示 */}
                                    <div className="chat-offline-avatar" aria-hidden="true">
                                        {effectiveUserAvatar ? <img src={effectiveUserAvatar} alt="" /> : <User size={18} color="var(--c-text)" />}
                                    </div>
                                    <div className="chat-offline-label">你</div>
                                    <div
                                        className="chat-offline-text"
                                        onPointerDown={(e) => { e.stopPropagation(); handleOfflinePointerDown(e, { turnId: turn.id, role: "user" }); }}
                                        onPointerUp={(e) => handleMessagePointerUp(e)}
                                        onPointerCancel={handleMessagePointerCancel}
                                        onPointerLeave={handleMessagePointerCancel}
                                        onPointerMove={(e) => {
                                            if (startPosRef.current) {
                                                const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                            }
                                        }}
                                        onContextMenu={(e) => { e.preventDefault(); openOfflineContextMenu({ turnId: turn.id, role: "user" }, { x: e.clientX, y: e.clientY }); }}
                                        {...(activeOfflineTarget?.turnId === turn.id && activeOfflineTarget.role === "user" ? { "data-active": "" } : {})}
                                    >
                                        {activeOfflineTarget?.turnId === turn.id && activeOfflineTarget.role === "user" && renderOfflineContextMenu(turn, "user")}
                                        <BilingualTextBlock
                                            text={offlineDisplay.userContent}
                                            mode="markdown"
                                            defaultExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                        />
                                    </div>
                                </div>
                                <div className="chat-offline-entry" data-role="assistant">
                                    {/* 头像占位：默认 display:none（见 chat.css），供自定义 CSS 显示 */}
                                    {character && !session.isGroup ? renderCharacterAvatar("chat-offline-avatar") : <div className="chat-offline-avatar" aria-hidden="true">
                                        {effectiveCharacterAvatar ? <img src={effectiveCharacterAvatar} alt="" /> : <ChatFallbackAvatar />}
                                    </div>}
                                    <div className="chat-offline-label-row">
                                        <div className="chat-offline-label">{session.isGroup ? (session.groupName || "群聊") : (character?.name || "对方")}</div>
                                        {assistantHasHtmlPreview ? (
                                            <button
                                                type="button"
                                                className="chat-offline-menu-trigger"
                                                aria-label="线下回复操作"
                                                title="线下回复操作"
                                                onPointerDown={(e) => {
                                                    e.stopPropagation();
                                                    handleMessagePointerCancel();
                                                }}
                                                onClick={(e) => {
                                                    e.preventDefault();
                                                    e.stopPropagation();
                                                    const rect = e.currentTarget.getBoundingClientRect();
                                                    openOfflineContextMenu({ turnId: turn.id, role: "assistant" }, {
                                                        x: rect.left + rect.width / 2,
                                                        y: rect.bottom,
                                                    });
                                                }}
                                            >
                                                <MoreHorizontal size={16} strokeWidth={2} />
                                            </button>
                                        ) : null}
                                    </div>
                                    {/* 思维链触发条（线下模式，Claude app 风格）：优先展示预设格式 <thinking> 解析结果，缺省回退模型 API 原生思考 */}
                                    {(turn.thinkingText || turn.reasoningText) && (
                                        <button
                                            type="button"
                                            className="chat-reasoning-trigger"
                                            onClick={(e) => { e.stopPropagation(); setReasoningSheetText(turn.thinkingText || turn.reasoningText || null); }}
                                            aria-label="查看思考过程"
                                        >
                                            <Clock size={13} strokeWidth={1.8} className="chat-reasoning-trigger-icon" />
                                            <span className="chat-reasoning-trigger-text">{reasoningPreviewLine(turn.thinkingText || turn.reasoningText || "")}</span>
                                            <ChevronRight size={14} strokeWidth={1.8} className="chat-reasoning-trigger-icon" />
                                        </button>
                                    )}
                                    <div
                                        className="chat-offline-text"
                                        onPointerDown={(e) => { e.stopPropagation(); handleOfflinePointerDown(e, { turnId: turn.id, role: "assistant" }); }}
                                        onPointerUp={(e) => handleMessagePointerUp(e)}
                                        onPointerCancel={handleMessagePointerCancel}
                                        onPointerLeave={handleMessagePointerCancel}
                                        onPointerMove={(e) => {
                                            if (startPosRef.current) {
                                                const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                            }
                                        }}
                                        onContextMenu={(e) => { e.preventDefault(); openOfflineContextMenu({ turnId: turn.id, role: "assistant" }, { x: e.clientX, y: e.clientY }); }}
                                        {...(activeOfflineTarget?.turnId === turn.id && activeOfflineTarget.role === "assistant" ? { "data-active": "" } : {})}
                                    >
                                        {activeOfflineTarget?.turnId === turn.id && activeOfflineTarget.role === "assistant" && renderOfflineContextMenu(turn, "assistant")}
                                        <OfflineAssistantTextBlock
                                            text={offlineDisplay.assistantContent}
                                            defaultExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                        />
                                    </div>
                                    {turn.summary.trim() && (
                                        <details className="chat-offline-summary-fold">
                                            <summary>摘要（{turn.summaryTag || "summary"}）</summary>
                                            <div className="chat-offline-summary-content">
                                                <BilingualTextBlock
                                                    text={offlineDisplay.summary}
                                                    mode="markdown"
                                                    defaultExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                                />
                                            </div>
                                        </details>
                                    )}
                                </div>
                            </div>
                            </Fragment>
                            );
                        })}
                        {(pendingOfflineUserText || isOfflineGenerating) && (
                            <div className="chat-offline-turn">
                                <div className="chat-offline-entry" data-role="user" style={pendingOfflineUserText ? undefined : { display: "none" }}>
                                    {/* 头像占位：默认 display:none（见 chat.css），供自定义 CSS 显示 */}
                                    <div className="chat-offline-avatar" aria-hidden="true">
                                        {effectiveUserAvatar ? <img src={effectiveUserAvatar} alt="" /> : <User size={18} color="var(--c-text)" />}
                                    </div>
                                    <div className="chat-offline-label">你</div>
                                    <div className="chat-offline-text">
                                        <BilingualTextBlock
                                            text={renderDisplayText(pendingOfflineUserText, 1, true)}
                                            mode="markdown"
                                            defaultExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                        />
                                    </div>
                                </div>
                                {offlineStreamPreview?.content ? (
                                    /* 流式预览原地长出：与正式剧情正文同结构（头像/角色名/正文区），
                                       正文用轻量 pre-wrap 渲染（避免每帧 markdown/双语解析），落库时原地换成正式排版 */
                                    <div className="chat-offline-entry" data-role="assistant">
                                        {character && !session.isGroup ? renderCharacterAvatar("chat-offline-avatar") : <div className="chat-offline-avatar" aria-hidden="true">
                                            {effectiveCharacterAvatar ? <img src={effectiveCharacterAvatar} alt="" /> : <ChatFallbackAvatar />}
                                        </div>}
                                        <div className="chat-offline-label-row">
                                            <div className="chat-offline-label">{session.isGroup ? (session.groupName || "群聊") : (character?.name || "对方")}</div>
                                        </div>
                                        <div className="chat-offline-text">
                                            <div className="chat-stream-text whitespace-pre-wrap break-words">{offlineStreamPreview.content}</div>
                                            <span className="chat-stream-cursor" aria-hidden="true" />
                                        </div>
                                    </div>
                                ) : (
                                    <div className="chat-offline-generating">
                                        <span>线下回复生成中</span>
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                )}
                {!offlineMode && hasMore && (
                    <button
                        type="button"
                        className="chat-sys-msg chat-load-more-button"
                        onClick={loadMore}
                    >
                        <span>查看更多消息</span>
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="18 15 12 9 6 15" />
                        </svg>
                    </button>
                )}
                {!offlineMode && projectedMessages.map((msg, idx) => {
                    // ── Voice call group: collapsed widget ──
                    const vcGroup = voiceCallGroups.groups.find(g => g.startIdx === idx);
                    if (vcGroup) {
                        const isExpanded = expandedVoiceCallIds.has(vcGroup.startId);
                        const groupMessages = projectedMessages.slice(vcGroup.startIdx, vcGroup.endIdx + 1);
                        const chatCount = groupMessages.filter(m => uiRole(m) !== "system").length;
                        return (
                            <div key={`vc-${vcGroup.startId}`} className="flex flex-col gap-2">
                                <div
                                    onPointerDown={(e) => { e.stopPropagation(); handleMessagePointerDown(e, `vc-${vcGroup.startId}`); }}
                                    onPointerUp={(e) => handleMessagePointerUp(e)}
                                    onPointerCancel={handleMessagePointerCancel}
                                    onPointerLeave={handleMessagePointerCancel}
                                    onPointerMove={(e) => {
                                        if (startPosRef.current) {
                                            const dx = Math.abs(e.clientX - startPosRef.current.x);
                                            const dy = Math.abs(e.clientY - startPosRef.current.y);
                                            if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                        }
                                    }}
                                    onContextMenu={(e) => { e.preventDefault(); openMessageContextMenu(`vc-${vcGroup.startId}`, { x: e.clientX, y: e.clientY }); }}
                                    onClick={() => {
                                        if (activeMessageId === `vc-${vcGroup.startId}`) return;
                                        setExpandedVoiceCallIds(prev => {
                                            const next = new Set(prev);
                                            if (next.has(vcGroup.startId)) next.delete(vcGroup.startId);
                                            else next.add(vcGroup.startId);
                                            return next;
                                        });
                                    }}
                                    className="chat-sys-msg flex items-center justify-center gap-[6px] py-[6px] px-[14px] mx-auto rounded-2xl cursor-pointer relative"
                                    {...(activeMessageId === `vc-${vcGroup.startId}` ? { "data-active": "" } : {})}
                                >
                                    {vcGroup.callType === "video" ? (
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M23 7l-7 5 7 5V7z" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
                                        </svg>
                                    ) : (
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                                            <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z" />
                                        </svg>
                                    )}
                                    <span>{vcGroup.callType === "video" ? "视频通话" : "语音通话"}{vcGroup.duration ? ` ${vcGroup.duration}` : ""}{chatCount > 0 ? ` · ${chatCount}条消息` : ""}</span>
                                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
                                        className="ui-chevron-down-flip" {...(isExpanded ? { "data-open": "" } : {})}>
                                        <polyline points="6 9 12 15 18 9" />
                                    </svg>
                                    {activeMessageId === `vc-${vcGroup.startId}` && renderDeleteOnlyContextMenu(() => {
                                        const groupMsgIds = groupMessages.map(m => m.id);
                                        void deleteWeixinCloudBeforeLocal(groupMessages, () => {
                                            groupMsgIds.forEach(id => deleteChatMessage(id));
                                            setMessages(prev => prev.filter(m => !groupMsgIds.includes(m.id)));
                                        });
                                    })}
                                </div>
                                {isExpanded && (
                                    <div className="chat-vc-group-border">
                                        {groupMessages.map((gMsg) => (
                                            uiRole(gMsg) === "system" ? (
                                                <div key={gMsg.id} className="flex justify-center">
                                                    <div
                                                        onPointerDown={(e) => { e.stopPropagation(); handleMessagePointerDown(e, gMsg.id); }}
                                                        onPointerUp={(e) => handleMessagePointerUp(e)}
                                                        onPointerCancel={handleMessagePointerCancel}
                                                        onPointerLeave={handleMessagePointerCancel}
                                                        onPointerMove={(e) => {
                                                            if (startPosRef.current) {
                                                                const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                                const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                                if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                                            }
                                                        }}
                                                        onContextMenu={(e) => { e.preventDefault(); openMessageContextMenu(gMsg.id, { x: e.clientX, y: e.clientY }); }}
                                                        className="chat-sys-msg relative cursor-pointer"
                                                        {...(activeMessageId === gMsg.id ? { "data-active": "" } : {})}
                                                    >
                                                        {formatSysMsgForUI(gMsg.content, gMsg)}
                                                        {activeMessageId === gMsg.id && renderDeleteOnlyContextMenu(() => handleDeleteMessage(getStoredActionMessageId(gMsg)))}
                                                    </div>
                                                </div>
                                            ) : (
                                                <div key={gMsg.id} className={`flex ${isSelfAuthoredMessage(gMsg) ? "justify-end" : "justify-start"}`}>
                                                    <div className="flex flex-col min-w-0 max-w-[75%]">
                                                        {session.isGroup && !isSelfAuthoredMessage(gMsg) && (
                                                            <span className="chat-group-sender-name">{resolveOtherUserSender(gMsg)?.name || gMsg.senderName || ""}{renderGroupRoleBadge(gMsg.senderCharacterId)}</span>
                                                        )}
                                                        <div
                                                            onPointerDown={(e) => { e.stopPropagation(); handleMessagePointerDown(e, gMsg.id); }}
                                                            onPointerUp={(e) => handleMessagePointerUp(e)}
                                                            onPointerCancel={handleMessagePointerCancel}
                                                            onPointerLeave={handleMessagePointerCancel}
                                                            onPointerMove={(e) => {
                                                                if (startPosRef.current) {
                                                                    const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                                    const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                                    if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                                                }
                                                            }}
                                                            onContextMenu={(e) => { e.preventDefault(); openMessageContextMenu(gMsg.id, { x: e.clientX, y: e.clientY }); }}
                                                            className={`chat-bubble-role-${gMsg.role} py-2 px-3 rounded-md break-words relative cursor-pointer`}
                                                            {...(activeMessageId === gMsg.id ? { "data-active": "" } : {})}
                                                        >
                                                            <BilingualTextBlock
                                                                text={gMsg.displayProjected ? gMsg.content : renderDisplayText(gMsg.content, gMsg.role === "user" ? 1 : 2, false)}
                                                                mode="markdown"
                                                                defaultExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                                            />
                                                            {activeMessageId === gMsg.id && renderBubbleContextMenu(gMsg, { allowMultiSelect: false })}
                                                        </div>
                                                    </div>
                                                </div>
                                            )
                                        ))}
                                    </div>
                                )}
                            </div>
                        );
                    }

                    // Skip messages that belong to a voice call group (rendered above)
                    if (voiceCallGroups.memberSet.has(idx)) return null;

                    const renderMsg = msg;
                    const isSystemInstruction = isSystemInstructionMessage(renderMsg);
                    const isCompactSystemInstruction = isSystemInstruction && renderMsg.mediaData?.compactSystemInstruction === true;
                    const bubbleDisplayContent = projectedMessageRenderMeta.displayContents[idx] ?? getMessageDisplayContent(renderMsg);
                    const prevVisibleMsg = projectedMessageRenderMeta.prevVisible[idx] ?? null;
                    const msgUiRole = getEffectiveUiRole(msg);
                    const isSelfMsg = isSelfAuthoredMessage(msg);
                    const otherUserSender = resolveOtherUserSender(msg);
                    const showTime = shouldShowTimestamp(msg.createdAt, prevVisibleMsg?.createdAt ?? null);
                    const isConsecutive = prevVisibleMsg && !showTime && getEffectiveUiRole(prevVisibleMsg) === msgUiRole && msgUiRole !== "system"
                        && (!session.isGroup || (prevVisibleMsg.senderCharacterId === msg.senderCharacterId && prevVisibleMsg.senderEntityId === msg.senderEntityId));
                    // Hide bubbles with no visible content (empty text, stripped music tags, etc.)
                    const visibleContent = getChatFlowVisibleContent(renderMsg, bubbleDisplayContent);
                    const isVisualMedia = isChatVisualMedia(renderMsg);
                    const hiddenEmpty = projectedMessageRenderMeta.hiddenFlags[idx] ?? isHiddenChatFlowMessage(renderMsg, bubbleDisplayContent);
                    const hasFoldedPanel = !!(renderMsg.statusPanel || renderMsg.innerMonologue);
                    // 内心卡片只展示本轮实际输出的状态值；旧数据没有 freshStateValues 时回退到合并快照
                    const cardStateValues = msg.freshStateValues ?? msg.stateValues;
                    const isSilentThought = !visibleContent && !renderMsg.mediaType && hasFoldedPanel && msg.role !== "user";
                    const isStandaloneHtmlPreview = !renderMsg.mediaType && isStandaloneHtmlPreviewContent(bubbleDisplayContent);
                    const isMediaBubble = (renderMsg.mediaType && CHAT_MEDIA_BUBBLE_TYPES.has(renderMsg.mediaType)) || isStandaloneHtmlPreview;
                    // Empty bubble: no visible content AND no visual media AND no folded panel.
                    const isEmptyBubble = !isVisualMedia && !visibleContent && msgUiRole !== "system" && !hasFoldedPanel;
                    const selectableStoredId = getSelectableStoredMessageId(msg);
                    const isMultiSelectable = isMultiSelectMode && !!selectableStoredId && !hiddenEmpty;
                    const isMultiSelected = !!selectableStoredId && selectedMessageIds.has(selectableStoredId);
                    const blacklistEvent = msg.mediaData?.blacklistEvent;
                    const isBlacklistEventExpanded = Boolean(blacklistEvent && expandedBlacklistEventIds.has(msg.id));
                    const nextVisibleMsg = projectedMessageRenderMeta.nextVisible[idx] ?? null;
                    const nextIsSameSpeaker = nextVisibleMsg && getEffectiveUiRole(nextVisibleMsg) === msgUiRole && msgUiRole !== "system"
                        && (!session.isGroup || (nextVisibleMsg.senderCharacterId === msg.senderCharacterId && nextVisibleMsg.senderEntityId === msg.senderEntityId));
                    const isTail = !nextVisibleMsg || !nextIsSameSpeaker || shouldShowTimestamp(nextVisibleMsg.createdAt, msg.createdAt);
                    const multiSelectWrapperProps = isMultiSelectable ? {
                        onClickCapture: (e: React.MouseEvent) => {
                            e.preventDefault();
                            e.stopPropagation();
                            toggleMultiSelectedMessage(selectableStoredId!);
                        },
                        "data-multi-select": "",
                        ...(isMultiSelected ? { "data-selected": "" } : {}),
                    } : {};

                    return (
                        <div key={msg.id} className="flex flex-col gap-4" {...(hiddenEmpty ? { style: { display: "none" } } : {})} {...(isEmptyBubble && renderMsg.reasoningText && !showTime ? { "data-reasoning-only": "" } : {})}>
                            {showTime && (
                                <div className="flex justify-center w-full">
                                    <span className="chat-sys-msg py-[2px] px-2 rounded select-none">
                                        {formatChatUiTime(msg.createdAt)}
                                    </span>
                                </div>
                            )}
                            {/* 思维链触发条（Claude app 风格）：点击打开底部弹窗 */}
                            {renderMsg.reasoningText && msg.role !== "user" && uiRole(msg) !== "system" && (
                                <div className="chat-msg-wrapper" data-role={uiRole(msg)} data-reasoning-row="" style={{ marginBottom: -8 }}>
                                    <div className="w-[40px] shrink-0" />
                                    <button
                                        type="button"
                                        className="chat-reasoning-trigger"
                                        onClick={(e) => { e.stopPropagation(); setReasoningSheetText(renderMsg.reasoningText || null); }}
                                        aria-label="查看思考过程"
                                    >
                                        <Clock size={13} strokeWidth={1.8} className="chat-reasoning-trigger-icon" />
                                        <span className="chat-reasoning-trigger-text">{reasoningPreviewLine(renderMsg.reasoningText)}</span>
                                        <ChevronRight size={14} strokeWidth={1.8} className="chat-reasoning-trigger-icon" />
                                    </button>
                                </div>
                            )}
                            <div
                                id={`message-${msg.id}`}
                                className="chat-msg-wrapper"
                                data-role={msgUiRole}
                                {...(isIMessage && isTail ? { "data-imessage-tail": "" } : {})}
                                {...(isEmptyBubble && renderMsg.reasoningText ? { "data-reasoning-empty": "" } : {})}
                                {...(isConsecutive ? { "data-consecutive": "" } : {})}
                                {...(activeMessageId === msg.id ? { "data-active": "" } : {})}
                                {...(highlightMessageId === msg.id ? { "data-highlight": "" } : {})}
                                {...multiSelectWrapperProps}
                            >
                                {isMultiSelectable && (
                                    <span className="chat-multi-select-check" aria-hidden="true">
                                        {isMultiSelected && <Check size={14} strokeWidth={2.5} />}
                                    </span>
                                )}
                                {uiRole(msg) === "system" ? (
                                    <div
                                        onPointerDown={(e) => { e.stopPropagation(); handleMessagePointerDown(e, msg.id); }}
                                        onPointerUp={(e) => {
                                            const wasLongPress = longPressTriggeredRef.current;
                                            handleMessagePointerUp(e);
                                            if (blacklistEvent && !wasLongPress) {
                                                setExpandedBlacklistEventIds(prev => {
                                                    const next = new Set(prev);
                                                    if (next.has(msg.id)) next.delete(msg.id);
                                                    else next.add(msg.id);
                                                    return next;
                                                });
                                            }
                                        }}
                                        onPointerCancel={handleMessagePointerCancel}
                                        onPointerLeave={handleMessagePointerCancel}
                                        onPointerMove={(e) => {
                                            if (startPosRef.current) {
                                                const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                            }
                                        }}
                                        onContextMenu={(e) => { e.preventDefault(); openMessageContextMenu(msg.id, { x: e.clientX, y: e.clientY }); }}
                                        className={isCompactSystemInstruction
                                            ? "chat-sys-msg break-all max-w-[90%] relative cursor-pointer"
                                            : isSystemInstruction
                                            ? "chat-system-instruction-card relative cursor-pointer"
                                            : `chat-sys-msg break-all max-w-[90%] relative cursor-pointer${blacklistEvent ? " chat-blacklist-event" : ""}${
                                                // 骰子旁白：等骰子落定再淡入，避免剧透点数
                                                msg.content.startsWith("🎲 掷出了") && Date.now() - new Date(msg.createdAt).getTime() < 6000
                                                    ? " dice-aside-reveal"
                                                    : ""
                                            }`}
                                        {...(activeMessageId === msg.id ? { "data-active": "" } : {})}
                                    >
                                        {isCompactSystemInstruction ? (
                                            <span>{getSystemInstructionDisplayContent(msg.content)}</span>
                                        ) : isSystemInstruction ? (
                                            <SystemInstructionCard content={msg.content} />
                                        ) : msg.mediaType === "memory_write_request" ? (
                                            <MemoryWriteRequestCard
                                                msg={msg}
                                                onApprove={handleApproveMemoryWrite}
                                                onIgnore={handleIgnoreMemoryWrite}
                                            />
                                        ) : blacklistEvent ? (
                                            <div className="chat-blacklist-event-content">
                                                <span className="chat-blacklist-event-summary">
                                                    {blacklistEvent === "block"
                                                        ? `${msg.mediaData?.blacklistCharacterName || character?.name || "对方"}被你拉黑了`
                                                        : `你解除了对${msg.mediaData?.blacklistCharacterName || character?.name || "对方"}的拉黑`}
                                                </span>
                                                {isBlacklistEventExpanded && (
                                                    <span className="chat-blacklist-event-detail">
                                                        <span>时间：{formatChatUiTime(msg.createdAt)}</span>
                                                        <span>{blacklistEvent === "block"
                                                            ? `${msg.mediaData?.blacklistUserName || userIdentity?.name || "用户"}把${msg.mediaData?.blacklistCharacterName || character?.name || "对方"}私聊拉黑了，${msg.mediaData?.blacklistCharacterName || character?.name || "对方"}发出的消息会被拒收`
                                                            : `${msg.mediaData?.blacklistUserName || userIdentity?.name || "用户"}解除了对${msg.mediaData?.blacklistCharacterName || character?.name || "对方"}的私聊拉黑，${msg.mediaData?.blacklistCharacterName || character?.name || "对方"}发出的消息恢复正常接收`}</span>
                                                    </span>
                                                )}
                                            </div>
                                        ) : (
                                            <>
                                                {msg.mediaType === "poke"
                                                    ? (() => {
                                                        const sender = msg.mediaData?.pokeSender || (msg.role === "user" ? "你" : (character?.name || "对方"));
                                                        const target = msg.mediaData?.pokeTarget || (msg.role === "user" ? (character?.name || "对方") : "你");
                                                        const displaySender = sender === userIdentity?.name ? "你" : sender;
                                                        const displayTarget = target === userIdentity?.name ? "你" : target;
                                                        return `${displaySender} 拍了拍 ${displayTarget}`;
                                                    })()
                                                    : formatSysMsgForUI(msg.content, msg)}
                                            </>
                                        )}
                                        {activeMessageId === msg.id && renderSystemContextMenu(msg)}
                                    </div>
                                ) : msg.isRetracted ? (
                                    <div
                                        onPointerDown={(e) => { e.stopPropagation(); handleMessagePointerDown(e, msg.id); }}
                                        onPointerUp={(e) => handleMessagePointerUp(e)}
                                        onPointerCancel={handleMessagePointerCancel}
                                        onPointerLeave={handleMessagePointerCancel}
                                        onPointerMove={(e) => {
                                            if (startPosRef.current) {
                                                const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                            }
                                        }}
                                        onContextMenu={(e) => { e.preventDefault(); openMessageContextMenu(msg.id, { x: e.clientX, y: e.clientY }); }}
                                        className="chat-sys-msg mx-auto relative cursor-pointer"
                                        {...(activeMessageId === msg.id ? { "data-active": "" } : {})}
                                    >
                                        {isSelfMsg ? "你" : (otherUserSender?.name || msg.senderName || peerDisplayName)}撤回了一条消息
                                        {activeMessageId === msg.id && renderDeleteOnlyContextMenu(() => handleDeleteMessage(getStoredActionMessageId(msg)), () => startMultiSelectFromMessage(msg))}
                                    </div>
                                ) : (
                                    <>
                                        {!isSelfMsg && !isEmptyBubble && (
                                            isSilentThought ? (
                                                /* Silent + inner monologue: no avatar, just heart */
                                                <div
                                                    onPointerDown={(e) => { e.stopPropagation(); handleMessagePointerDown(e, msg.id); }}
                                                    onPointerUp={(e) => handleMessagePointerUp(e)}
                                                    onPointerCancel={handleMessagePointerCancel}
                                                    onPointerLeave={handleMessagePointerCancel}
                                                    onPointerMove={(e) => {
                                                        if (startPosRef.current) {
                                                            const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                            const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                            if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                                        }
                                                    }}
                                                    onContextMenu={(e) => { e.preventDefault(); openMessageContextMenu(msg.id, { x: e.clientX, y: e.clientY }); }}
                                                    onClick={(e) => {
                                                        if (activeMessageId === msg.id) return;
                                                        e.stopPropagation();
                                                        setExpandedThinkingId(prev => prev === msg.id ? null : msg.id);
                                                    }}
                                                    className="chat-monologue-heart flex items-center justify-center shrink-0 w-[40px] h-[24px] relative cursor-pointer"
                                                    title={session.isGroup ? `${msg.senderName || "群成员"}的折叠状态` : "查看折叠状态"}
                                                    aria-label={session.isGroup ? `${msg.senderName || "群成员"}的折叠状态` : "查看折叠状态"}
                                                    {...(activeMessageId === msg.id ? { "data-active": "" } : {})}
                                                >
                                                    <span className="chat-monologue-heart ts-18 leading-none inline-block" {...(expandedMonologueId === msg.id ? { "data-active": "" } : {})}><svg viewBox="0 0 16 16" width="18" height="18" style={{display:"block"}}><path d="M8 14s-6-4-6-8c0-2.5 1.5-4 3.5-4 1 0 2 .5 2.5 1.5C8.5 2.5 9.5 2 10.5 2 12.5 2 14 3.5 14 6c0 4-6 8-6 8z" fill="currentColor"/></svg></span>
                                                    {activeMessageId === msg.id && renderDeleteOnlyContextMenu(() => handleDeleteMessage(getStoredActionMessageId(msg)), () => startMultiSelectFromMessage(msg))}
                                                </div>
                                            ) : (
                                                <div className="chat-msg-avatar flex flex-col items-center gap-1 shrink-0">
                                                    {otherUserSender ? (
                                                        <div
                                                            onDoubleClick={() => {
                                                                if (!offlineMode && !isMultiSelectMode) {
                                                                    sendRichMessage("poke", { pokeTarget: otherUserSender.name });
                                                                }
                                                            }}
                                                            className="w-[40px] h-[40px] rounded-[20px] bg-[var(--c-input)] overflow-hidden cursor-pointer flex items-center justify-center"
                                                        >
                                                            {otherUserSender.avatarUrl ? (
                                                                <img src={resolveBubbleAvatarUrl(`chat-user:${otherUserSender.id}`, otherUserSender.avatarUrl)} className="w-full h-full object-cover" alt={otherUserSender.name} decoding="async" />
                                                            ) : (
                                                                <User size={20} color="var(--c-text)" />
                                                            )}
                                                        </div>
                                                    ) : character && !session.isGroup
                                                        ? renderCharacterAvatar("chat-avatar-moments-btn w-[40px] h-[40px] rounded-[20px] bg-[var(--c-input)] overflow-hidden")
                                                        : (() => {
                                                            const sender = (msg.senderCharacterId && groupCharMap.get(msg.senderCharacterId)) || character;
                                                            const rawAvatar = resolveChatCharacterAvatar(sender);
                                                            const avatar = rawAvatar ? resolveBubbleAvatarUrl(`chat-char:${sender?.id || msg.senderCharacterId || session.contactId}`, rawAvatar) : "";
                                                            return <div onDoubleClick={() => {
                                                                if (sender) sendRichMessage("poke", { pokeTarget: sender.name });
                                                            }} className="w-[40px] h-[40px] rounded-[20px] bg-[var(--c-input)] overflow-hidden cursor-pointer">
                                                                {avatar ? <img src={avatar} className="w-full h-full object-cover" alt="" decoding="async" /> : <ChatFallbackAvatar />}
                                                            </div>;
                                                        })()}
                                                </div>
                                            )
                                        )}
                                        {!isSilentThought && !isEmptyBubble && <div
                                            className={`chat-msg-content-wrap flex flex-col min-w-0 max-w-[70%] ${isStandaloneHtmlPreview ? "chat-msg-content-wrap-html" : ""}`}
                                            {...(isStandaloneHtmlPreview ? { "data-html": "true" } : {})}
                                        >
                                            {session.isGroup && !isSelfMsg && (
                                                <span className="chat-group-sender-name">
                                                    {otherUserSender ? otherUserSender.name : (msg.senderName || "")}
                                                    {otherUserSender ? <span className="chat-role-badge">用户</span> : renderGroupRoleBadge(msg.senderCharacterId)}
                                                </span>
                                            )}
                                            <div
                                            {...(editingMessageId !== msg.id ? {
                                                onPointerDown: (e: React.PointerEvent) => { e.stopPropagation(); handleMessagePointerDown(e, msg.id); },
                                                onPointerUp: (e: React.PointerEvent) => handleMessagePointerUp(e),
                                                onPointerCancel: handleMessagePointerCancel,
                                                onPointerLeave: handleMessagePointerCancel,
                                                onPointerMove: (e: React.PointerEvent) => {
                                                    if (startPosRef.current) {
                                                        const dx = Math.abs(e.clientX - startPosRef.current.x);
                                                        const dy = Math.abs(e.clientY - startPosRef.current.y);
                                                        if (dx > 10 || dy > 10) handleMessagePointerCancel();
                                                    }
                                                },
                                                onContextMenu: (e: React.MouseEvent) => { e.preventDefault(); openMessageContextMenu(msg.id, { x: e.clientX, y: e.clientY }); },
                                            } : {})}
                                            className={`chat-bubble-role-${isSelfMsg ? "user" : "assistant"} ${isMediaBubble ? "chat-bubble-media" : ""} ${isStandaloneHtmlPreview ? "chat-bubble-html-preview" : ""} ${renderMsg.mediaType === "music_share" ? "chat-bubble-music-share" : ""} ${renderMsg.mediaType === "gift" || renderMsg.mediaType === "image" || renderMsg.mediaType === "shop_product_share" || isStandaloneHtmlPreview ? "rounded-none" : "rounded-md"} break-words relative cursor-pointer select-none`}
                                            style={isStandaloneHtmlPreview ? STANDALONE_CARD_BUBBLE_STYLE : undefined}
                                            data-ui={isSelfMsg ? "bubble-user" : "bubble-bot"}
                                            data-msg-id={msg.id}
                                            data-media-type={renderMsg.mediaType || "text"}
                                            {...(activeMessageId === msg.id ? { "data-active": "" } : {})}
                                            >
                                            {/* Message Actions Popup */}
                                            {activeMessageId === msg.id && renderBubbleContextMenu(msg)}

                                            {(!renderMsg.mediaType || String(renderMsg.mediaType) === "text" || renderMsg.mediaType === "audio") && (
                                                <span className="imessage-bubble-surface" aria-hidden="true" />
                                            )}

                                            <MessageBubble
                                                msg={renderMsg}
                                                quoteSource={renderMsg.mediaType === "quote" ? messages.find(source => source.id === renderMsg.mediaData?.quoteMessageId) : undefined}
                                                displayContent={msg.displayProjected ? undefined : bubbleDisplayContent}
                                                charName={isUserPeerSession ? peerDisplayName : (otherUserSender?.name || character?.name)}
                                                userName={userIdentity?.name || "你"}
                                                isSelfMessage={isSelfMsg}
                                                currentUserAccountId={activeUserAccountId}
                                                groupSize={session.isGroup ? groupMemberCount : undefined}
                                                onShowDetail={setMediaDetailMsg}
                                                characterId={msg.senderCharacterId || session.contactId}
                                                onFavoriteMedia={() => void favoriteStoredMessages([getStoredActionMessageId(msg)])}
                                                onUpdate={(updated) => setMessages(prev => prev.map(m => m.id === updated.id ? updated : m))}
                                                onSystemMessage={(text) => {
                                                    const sysMsg = pushChatMessage({
                                                        sessionId: session.id,
                                                        role: "system",
                                                        content: text,
                                                    });
                                                    setMessages(prev => [...prev, sysMsg]);
                                                }}
                                                onMusicPlay={handleMusicCardPlay}
                                                onActionSelect={(text) => chatTextInputRef.current?.appendText(text)}
                                                onMeetingInviteAction={handleMeetingInviteAction}
                                                defaultTranslationExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                                isIMessage={isIMessage}
                                            />
                                            {renderMsg.mediaData?.tapback && (
                                                <IMessageTapbackBadge
                                                    tapback={renderMsg.mediaData.tapback}
                                                    tapbackBy={renderMsg.mediaData.tapbackBy || "user"}
                                                    reactions={renderMsg.mediaData.tapbacks}
                                                />
                                            )}
                                        </div>
                                        </div>}
                                        {msg.role !== "user" && !isSilentThought && !isEmptyBubble && hasFoldedPanel && (
                                            <button
                                                onClick={(e) => { e.stopPropagation(); setExpandedThinkingId(prev => prev === msg.id ? null : msg.id); }}
                                                className="chat-monologue-heart bg-none border-none cursor-pointer p-1 ts-14 leading-none self-end shrink-0 -ml-2"
                                                {...(expandedMonologueId === msg.id ? { "data-active": "" } : {})}
                                                title="查看折叠状态"
                                                aria-label="查看折叠状态"
                                            >
                                                <svg viewBox="0 0 16 16" width="14" height="14" style={{display:"block"}}>
                                                    <path d="M8 14s-6-4-6-8c0-2.5 1.5-4 3.5-4 1 0 2 .5 2.5 1.5C8.5 2.5 9.5 2 10.5 2 12.5 2 14 3.5 14 6c0 4-6 8-6 8z" fill="currentColor"/>
                                                </svg>
                                            </button>
                                        )}
                                        {/* 仿真拉黑：角色消息被用户拒收的仿微信红色感叹号（角色气泡右侧） */}
                                        {msg.role === "assistant" && !isSilentThought && !isEmptyBubble && msg.status === "rejected" && (
                                            <span
                                                className="chat-msg-rejected-mark"
                                                role="img"
                                                aria-label="消息已发出，但被对方拒收了"
                                                title="消息已发出，但被对方拒收了"
                                            >
                                                <svg viewBox="0 0 20 20" width="18" height="18" style={{ display: "block" }}>
                                                    <circle cx="10" cy="10" r="9" fill="#fa5151" />
                                                    <rect x="9" y="4.6" width="2" height="7.4" rx="1" fill="#fff" />
                                                    <circle cx="10" cy="14.9" r="1.15" fill="#fff" />
                                                </svg>
                                            </span>
                                        )}
                                        {isSelfMsg && !isEmptyBubble && (
                                            <div className="chat-msg-avatar w-[40px] h-[40px] rounded-[20px] bg-[var(--c-page-body-bg)] shrink-0 flex items-center justify-center overflow-hidden">
                                                {effectiveUserAvatar ? (
                                                    <img src={resolveBubbleAvatarUrl(`chat-user:${currentUserId || "self"}`, effectiveUserAvatar)} alt="Me" className="w-full h-full object-cover rounded-[20px]" decoding="async" />
                                                ) : (
                                                    <User size={20} color="var(--c-text)" />
                                                )}
                                            </div>
                                        )}
                                    </>
                                )}
                            </div>
                            {/* 仿真拉黑：拒收提示（仿微信灰字，靠角色一侧） */}
                            {msg.role === "assistant" && msg.status === "rejected" && (
                                <div className="chat-msg-rejected-note">消息已发出，但被对方拒收了</div>
                            )}
                            {/* Voice message: text transcription bubble */}
                            {renderMsg.mediaType === "audio" && voiceTextIds.has(msg.id) && renderMsg.mediaData?.label && (
                                <div className={`chat-msg-wrapper`} data-role={msgUiRole} style={{ marginTop: -12 }}>
                                    {!isSelfMsg && <div className="w-[40px] shrink-0" />}
                                    <div className="voice-msg-text-bubble">
                                        <BilingualTextBlock
                                            text={msg.displayProjected ? (renderMsg.mediaData?.label || "") : renderDisplayText(renderMsg.mediaData?.label || "", msg.role === "user" ? 1 : 2, false)}
                                            mode="markdown"
                                            defaultExpanded={session.collapseBilingualTranslation !== false ? false : true}
                                        />
                                    </div>
                                    {isSelfMsg && <div className="w-[40px] shrink-0" />}
                                </div>
                            )}
                            {/* 状态栏：一律裸渲染，不套便利贴外框（自定义模式下交给用户的渲染代码，
                                否则 [状态栏] 原文直接走 markdown/内联 HTML，让 AI 直出的卡片自己当外框）。
                                状态值跟内心独白走（留在便利贴里）；这轮没有内心独白时便利贴不出现，
                                数值裸放在状态栏上方。 */}
                            {hasFoldedPanel && expandedMonologueId === msg.id
                                && (renderMsg.statusPanel || (!renderMsg.innerMonologue && cardStateValues && cardStateValues.length > 0)) && (
                                <div className="chat-status-bare">
                                    {!renderMsg.innerMonologue && cardStateValues && cardStateValues.length > 0 && (
                                        <StateValuesPanel stateValues={cardStateValues} />
                                    )}
                                    {renderMsg.statusPanel && (
                                        msg.statusRegionMode === "custom" && statusRegionCfg.renderHtml.trim() ? (
                                            <CustomStatusFrame html={statusRegionCfg.renderHtml} raw={renderMsg.statusPanel} />
                                        ) : (
                                            <BilingualTextBlock text={msg.displayProjected ? renderMsg.statusPanel : renderDisplayText(renderMsg.statusPanel, 6, false)} mode="markdown" defaultExpanded={session.collapseBilingualTranslation !== false ? false : true} />
                                        )
                                    )}
                                </div>
                            )}
                            {/* Inner monologue card (sticky note / journal style) */}
                            {hasFoldedPanel && expandedMonologueId === msg.id && renderMsg.innerMonologue && (
                                <div className="chat-thought-card">
                                    {/* Decorative washi tape */}
                                    <div className="chat-thought-tape-left" />
                                    <div className="chat-thought-tape-right" />
                                    {/* Title */}
                                    <div className="chat-thought-title">
                                        💭 内心独白
                                    </div>
                                    {/* State values panel */}
                                    {cardStateValues && cardStateValues.length > 0 && (
                                        <StateValuesPanel stateValues={cardStateValues} />
                                    )}
                                    <div className="chat-thought-body">
                                        <BilingualTextBlock text={msg.displayProjected ? renderMsg.innerMonologue : renderDisplayText(renderMsg.innerMonologue, 6, false)} mode="markdown" defaultExpanded={session.collapseBilingualTranslation !== false ? false : true} />
                                    </div>
                                    {/* Signature */}
                                    <div className="chat-thought-sig">
                                        — {session.isGroup ? (msg.senderName || "群成员") : (character?.name || "TA")}
                                    </div>
                                </div>
                            )}
                        </div>
                    );
                })}
                {/* 独立隔离的流式生成预览：通过外部 store 订阅，流式吐字期间 ChatRoom 与历史列表 0 重绘 */}
                {!offlineMode && (
                    <ChatStreamPreview
                        sessionId={session.id}
                        isGroup={session.isGroup}
                        resolveGroupAvatar={(charId) => {
                            const sender = groupCharMap.get(charId) || character;
                            const raw = resolveChatCharacterAvatar(sender);
                            return raw ? resolveBubbleAvatarUrl(`chat-char:${sender?.id || charId}`, raw) : "";
                        }}
                        renderSingleAvatar={() =>
                            character && !session.isGroup
                                ? renderCharacterAvatar("chat-avatar-moments-btn w-[40px] h-[40px] rounded-[20px] bg-[var(--c-input)] overflow-hidden")
                                : (
                                    <div className="w-[40px] h-[40px] rounded-[20px] bg-[var(--c-input)] overflow-hidden">
                                        {effectiveCharacterAvatar ? <img src={resolveBubbleAvatarUrl(`chat-char:${character?.id || session.contactId}`, effectiveCharacterAvatar)} className="w-full h-full object-cover" alt="" decoding="async" /> : <ChatFallbackAvatar />}
                                    </div>
                                )
                        }
                        fallbackAvatar={<ChatFallbackAvatar />}
                    />
                )}
                {/* Scroll anchor: browser keeps this in view when content above changes height */}
                <div style={{ overflowAnchor: 'auto', height: 1 }} />
            </div>

            {/* Input Bar — absolute at bottom, same layer as header */}
            {isMultiSelectMode && !offlineMode && (
                <div className="chat-multi-select-bar chat-room-main-pane" data-ui="multi-select">
                    <button
                        type="button"
                        className="chat-multi-select-icon-btn"
                        onClick={cancelMultiSelect}
                        aria-label="退出多选"
                        title="退出多选"
                    >
                        <X size={20} strokeWidth={1.8} />
                    </button>
                    <div className="chat-multi-select-summary">
                        <strong>已选 {selectedMessageIds.size} 条</strong>
                        <span>
                            {multiDeleteTargetIds.length > selectedMessageIds.size
                                ? `实际删除 ${multiDeleteTargetIds.length} 条，含隐藏历史`
                                : `实际删除 ${multiDeleteTargetIds.length} 条`}
                        </span>
                    </div>
                    <button
                        type="button"
                        className="chat-multi-select-delete-btn chat-multi-select-favorite-btn"
                        disabled={selectedMessageIds.size === 0}
                        onClick={async () => {
                            await favoriteStoredMessages(Array.from(selectedMessageIds));
                            cancelMultiSelect();
                        }}
                    >
                        <Bookmark size={18} strokeWidth={1.8} />
                        收藏
                    </button>
                    <button
                        type="button"
                        className="chat-multi-select-delete-btn"
                        disabled={selectedMessageIds.size === 0 || multiDeleteTargetIds.length === 0}
                        onClick={confirmMultiDelete}
                    >
                        <Trash2 size={18} strokeWidth={1.8} />
                        删除
                    </button>
                </div>
            )}
            {reverseInvitation && !inspection && <ReversePhoneInvitation key={reverseInvitation.resumeId ?? "new-invitation"} characterId={session.contactId} chatSessionId={session.id} resumeSessionId={reverseInvitation.resumeId}
                onAccepted={resumeId => { setReverseInvitation(null); setReversePhone({ resumeId, autoContinue: true }); }} onClose={() => setReverseInvitation(null)} />}
            {showLifeStatusModal && !session.isGroup && lifeState && (
                <ChatLifeStatusModal
                    characterName={session.alias || character?.name || "对方"}
                    state={lifeState}
                    status={effectiveLifeStatus}
                    onSyncNow={async () => {
                        const res = await simulateCharacterLifeToNow(session.contactId, { force: true });
                        if (res.success && res.state) {
                            setLifeState(res.state);
                            showChatToast(res.addedCount ? `已补全 ${res.addedCount} 段生活轨迹` : "生活状态已同步到此刻");
                        } else if (res.error) {
                            showChatToast(res.error);
                        }
                    }}
                    onRecoverNow={handleSkipUnreachableWait}
                    onClose={() => setShowLifeStatusModal(false)}
                />
            )}
            {inspection ? <div className="chat-input-bar rp-chat-draft" data-reverse-target="draft">
                <span>{inspection.typing ? "他正在打字中" : "手机正在被他控制～"}</span>
                <textarea aria-label="角色代回复内容" value={inspection.draft ?? ""} readOnly />
                <button type="button" data-reverse-target="send" className={inspection.sending ? "rp-send-active" : ""}>发送</button>
            </div> : !isMultiSelectMode && (offlineMode ? (
                <OfflineTextInputBar
                    key={session.id}
                    ref={offlineTextInputRef}
                    isOfflineGenerating={isOfflineGenerating}
                    isSpectator={!!session.isGroup && !!session.isSpectator}
                    showEmojiPanel={showEmojiPanel}
                    enterToSendEnabled={enterToSendEnabled}
                    onToggleOfflineMode={toggleOfflineMode}
                    onCloseEmojiPanel={() => setShowEmojiPanel(false)}
                    onToggleEmojiPanel={() => { setShowEmojiPanel(!showEmojiPanel); setShowStickerPanel(false); setShowPlusMenu(false); }}
                    onSendText={handleOfflineSend}
                    onStopGeneration={clearOfflineGeneration}
                />
            ) : (
            <ChatTextInputBar
                ref={chatTextInputRef}
                characterName={isUserPeerSession ? peerDisplayName : (character?.name || "对方")}
                characterId={session.contactId}
                isIMessage={isIMessage}
                isUserPeer={isUserPeerSession}
	                stickerCharacterIds={session.isGroup ? session.participantIds : undefined}
	                isGroup={!!session.isGroup}
	                isSpectator={!!session.isGroup && !!session.isSpectator}
	                muteUntilMs={session.isGroup && session.groupMutes?.[GROUP_SELF_KEY] ? new Date(session.groupMutes[GROUP_SELF_KEY]).getTime() : 0}
	                isGenerating={isGenerating}
	                theaterMode={theaterMode}
	                enterToSendEnabled={enterToSendEnabled}
	                storyEntryEnabled={storyEntryEnabled}
	                quotingMessage={quotingMessage}
                showEmojiPanel={showEmojiPanel}
                showStickerPanel={showStickerPanel}
                showPlusMenu={showPlusMenu}
                customPlusActions={customPlusActions}
                onClearQuote={() => setQuotingMessage(null)}
                onToggleOfflineMode={toggleOfflineMode}
                onClosePanels={() => { setShowEmojiPanel(false); setShowStickerPanel(false); setShowPlusMenu(false); }}
	                onToggleEmojiPanel={() => { setShowEmojiPanel(!showEmojiPanel); setShowStickerPanel(false); setShowPlusMenu(false); }}
	                onToggleStickerPanel={() => { setShowStickerPanel(!showStickerPanel); setShowEmojiPanel(false); setShowPlusMenu(false); }}
	                onTogglePlusMenu={() => { setShowPlusMenu(!showPlusMenu); setShowEmojiPanel(false); setShowStickerPanel(false); }}
	                onToggleTheaterMode={toggleTheaterMode}
	                onCloseTheaterMode={closeTheaterMode}
	                onOpenRichModal={(modal) => { setShowPlusMenu(false); if ((modal as string) === "listening") setShowMusicPanel(true); else setRichModal(modal); }}
                onOpenCustomPlusAction={handleOpenCustomPlusAction}
                onStartVideoCall={() => { cancelFollowUp(session.id); setShowPlusMenu(false); setCallInitiator("user"); setShowVideoCall(true); }}
                onStartVoiceCall={() => { cancelFollowUp(session.id); setShowPlusMenu(false); setCallInitiator("user"); setShowVoiceCall(true); }}
                onReversePhone={() => { cancelFollowUp(session.id); clearStuckGeneration(); setShowPlusMenu(false); if (!reverseInvitation) setReverseInvitation({}); }}
                onSendText={handleSendText}
                onStopGeneration={clearStuckGeneration}
                onTriggerAIResponse={triggerAIResponse}
                onSendSticker={(name, url) => { setShowStickerPanel(false); sendRichMessage("sticker", { label: name, stickerUrl: url }); }}
            />
            ))}

            {showConfirmMultiDelete && (
                <ConfirmDialog
                    title="删除选中消息？"
                    message={
                        multiDeleteTargetIds.length > selectedMessageIds.size
                            ? `将删除已选消息，并一并删除相邻已选消息之间的隐藏历史。实际删除 ${multiDeleteTargetIds.length} 条，删除后无法恢复。`
                            : `将删除已选的 ${multiDeleteTargetIds.length} 条消息，删除后无法恢复。`
                    }
                    icon={AlertCircle}
                    variant="danger"
                    confirmLabel="删除"
                    cancelLabel="取消"
                    onConfirm={handleMultiDeleteConfirmed}
                    onCancel={() => setShowConfirmMultiDelete(false)}
                />
            )}

            {showCharacterMoments && character && wrapperRef.current?.parentElement && createPortal(
                <div className="chat-settings-layer absolute inset-0 z-50 bg-[var(--c-page-body-bg)]">
                    <MomentsFeed profileCharacterId={character.id} profileChatAccountId={session.chatAccountId ?? null} onCloseApp={() => setShowCharacterMoments(false)} />
                </div>,
                wrapperRef.current.parentElement
            )}

            {/* Settings Panel — portaled outside session-scoped CSS, preserves chat room mount */}
            {showSettings && wrapperRef.current?.parentElement && createPortal(
                <div className="chat-settings-layer absolute inset-0 z-50">
                    <ChatSettingsPanel
                        session={session}
                        onClose={() => {
                            setShowSettings(false);
                            // Reload messages and offline turns in case history was cleared or trimmed
                            syncMessagesFromStorage();
                            setOfflineTurns(loadChatOfflineTurns(session.id));
                        }}
                        onJumpToMessage={(messageId) => {
                            setShowSettings(false);
                            jumpToStoredMessage(messageId);
                        }}
                        onToolHistoryCleared={() => {
                            syncMessagesFromStorage();
                            setOfflineTurns(loadChatOfflineTurns(session.id));
                        }}
                        offlineHistoryBusy={isOfflineGenerating}
                        onOfflineHistoryCleared={() => {
                            setOfflineTurns([]);
                            setOfflineVisibleCount(OFFLINE_INITIAL_LOAD);
                            setPendingOfflineUserText("");
                            offlineGenerationInputRef.current = "";
                            setActiveOfflineTarget(null);
                            setContextMenuAnchor(null);
                            setEditingOfflineTarget(null);
                            setEditingOfflineContent("");
                            showChatToast("已清空线下聊天记录");
                        }}
                        onDeleteFriend={() => onBack()}
                        onSessionDeleted={() => {
                            setShowSettings(false);
                            (onDeleted ?? onBack)();
                        }}
                    />
                </div>,
                wrapperRef.current.parentElement
            )}

            {!inspection && !session.isGroup && !isUserPeerSession && <ReversePhoneNotice key={session.id} characterId={session.contactId} blocked={!!reversePhone || !!reverseInvitation || showSettings || showVoiceCall || showVideoCall || forcedStoryTransition} onView={id=>setReversePhone({replayId:id})} />}
            {reversePhone && !inspection && <ReversePhoneLayer><ReversePhoneApp initialCharacterId={session.contactId} resumeSessionId={reversePhone.resumeId} autoContinue={reversePhone.autoContinue} initialReplayId={reversePhone.replayId} initialPanel={reversePhone.replayId || reversePhone.openHistory ? "history" : undefined} onClose={closeReversePhone} /></ReversePhoneLayer>}
            {activeCustomChatPlus && activeCustomChatPlus.presentation === "none" && (
                <div className="chat-custom-app-headless" aria-hidden="true">
                    <CustomAppRunner
                        app={activeCustomChatPlus.app}
                        launchContext={activeCustomChatPlus.launchContext}
                        embedded
                        onClose={() => setActiveCustomChatPlus(null)}
                        onNotice={showChatToast}
                    />
                </div>
            )}

            {activeCustomChatPlus && activeCustomChatPlus.presentation !== "none" && (
                <div
                    className={`chat-custom-app-layer is-${activeCustomChatPlus.presentation}`}
                    role="presentation"
                    onClick={() => setActiveCustomChatPlus(null)}
                >
                    <div
                        className="chat-custom-app-shell"
                        role="dialog"
                        aria-modal="true"
                        aria-label={activeCustomChatPlus.action.label}
                        style={{
                            "--chat-custom-app-panel-height": normalizeCustomPanelHeight(activeCustomChatPlus.action.panelHeight) ?? undefined,
                        } as React.CSSProperties}
                        onClick={event => event.stopPropagation()}
                    >
                        <div className="chat-custom-app-head">
                            <div className="chat-custom-app-title">
                                <span className="chat-custom-app-icon" aria-hidden="true">
                                    {activeCustomChatPlus.app.iconDataUrl ? <img src={activeCustomChatPlus.app.iconDataUrl} alt="" /> : <Blocks size={18} />}
                                </span>
                                <span>{activeCustomChatPlus.action.label}</span>
                            </div>
                            <button
                                type="button"
                                className="chat-custom-app-close"
                                onClick={() => setActiveCustomChatPlus(null)}
                                aria-label="关闭"
                            >
                                <X size={18} strokeWidth={2} />
                            </button>
                        </div>
                        <div className="chat-custom-app-body">
                            <CustomAppForegroundBoundary
                                key={activeCustomChatPlus.app.id}
                                appName={activeCustomChatPlus.app.name}
                                appId={activeCustomChatPlus.app.id}
                                appVersion={activeCustomChatPlus.app.version}
                                manifestId={activeCustomChatPlus.app.manifest?.id}
                                closeLabel="返回聊天"
                                onClose={() => setActiveCustomChatPlus(null)}
                            >
                                <CustomAppRunner
                                    app={activeCustomChatPlus.app}
                                    launchContext={activeCustomChatPlus.launchContext}
                                    embedded
                                    onClose={() => setActiveCustomChatPlus(null)}
                                    onNotice={showChatToast}
                                />
                            </CustomAppForegroundBoundary>
                        </div>
                    </div>
                </div>
            )}

            {/* Rich Media Input Modals */}
            {richModal === "voice_msg" && (
                <VoiceRecordModal
                    characterId={session.contactId}
                    onSend={(text, audioDataUrl) => {
                        setRichModal(null);
                        sendRichMessage("audio", { label: text }, "", audioDataUrl);
                    }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "text_photo" && (
                <TextPhotoModal
                    onSend={(text) => { setRichModal(null); sendRichMessage("image", { label: text }); }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "photo" && (
                <PhotoInputModal
                    onSend={(desc, imageDataUrl) => { setRichModal(null); sendRichMessage("image", { label: desc }, "", imageDataUrl); }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "gift" && (
                <GiftPickerModal
                    gifts={availableShoppingGifts}
                    isGroup={session.isGroup}
                    recipients={groupCharacters}
                    userRecipients={groupOtherUsers}
                    onSend={(gift, recipient, userRecipient) => {
                        const sent = sendShoppingGiftMessage(gift, recipient, userRecipient);
                        if (sent) setRichModal(null);
                    }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "red_packet" && (
                <RedPacketModal
                    mode="red_packet"
                    isGroup={session.isGroup}
                    senderAccountId={activeUserAccountId}
                    onSend={(amount, label, count, funding) => {
                        const sent = sendRichMessage("red_packet", { amount, label, status: "pending", count: count || 1 }, "", undefined, funding);
                        if (sent) setRichModal(null);
                    }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "transfer_target" && session.isGroup && (
                <TransferTargetModal
                    participants={groupCharacters}
                    userParticipants={groupOtherUsers}
                    onSelect={(char) => {
                        setTransferUserTarget(null);
                        setTransferTarget(char);
                        setRichModal("transfer");
                    }}
                    onSelectUser={(user) => {
                        setTransferTarget(null);
                        setTransferUserTarget(user);
                        setRichModal("transfer");
                    }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "transfer" && (
                <RedPacketModal
                    mode="transfer"
                    senderAccountId={activeUserAccountId}
                    onSend={(amount, label, _count, funding) => {
                        if (session.isGroup && transferUserTarget) {
                            const sent = sendRichMessage("transfer", {
                                amount, label, status: "pending",
                                senderName: userIdentity?.name || "你",
                                recipientId: makeRoomUserEntityId(transferUserTarget.id),
                                recipientName: transferUserTarget.name,
                            }, "", undefined, funding);
                            if (sent) {
                                setRichModal(null);
                                setTransferUserTarget(null);
                            }
                        } else if (session.isGroup && transferTarget) {
                            const sent = sendRichMessage("transfer", {
                                amount, label, status: "pending",
                                senderName: userIdentity?.name || "你",
                                recipientId: transferTarget.id,
                                recipientName: transferTarget.name,
                            }, "", undefined, funding);
                            if (sent) {
                                setRichModal(null);
                                setTransferTarget(null);
                            }
                        } else {
                            const sent = sendRichMessage("transfer", { amount, label, status: "pending" }, "", undefined, funding);
                            if (sent) setRichModal(null);
                        }
                    }}
                    onClose={() => { setRichModal(null); setTransferTarget(null); setTransferUserTarget(null); }}
                />
            )}
            {richModal === "location" && (
                <LocationInputModal
                    characterId={session.isGroup ? undefined : session.contactId}
                    characterName={session.isGroup ? undefined : (character?.name || "对方")}
                    identityId={userIdentity?.id ?? null}
                    isGroup={session.isGroup}
                    onSend={(payload: LocationSendPayload) => {
                        setRichModal(null);
                        const resolved = resolveOrAutoPlaceLocationForChat({
                            label: payload.label,
                            role: "user",
                            characterId: session.isGroup ? undefined : session.contactId,
                            characterName: session.isGroup ? undefined : (character?.name || "对方"),
                            identityId: userIdentity?.id ?? null,
                            userName: userIdentity?.name || "你",
                            explicit: payload.explicit,
                        });
                        sendRichMessage("location", {
                            label: resolved.location.name || payload.label,
                            ...(resolved.location.atlasId ? { locationAtlasId: resolved.location.atlasId } : {}),
                            ...(resolved.location.atlasName ? { locationAtlasName: resolved.location.atlasName } : {}),
                            ...(resolved.location.pageId ? { locationPageId: resolved.location.pageId } : {}),
                            ...(resolved.location.placeId ? { locationPlaceId: resolved.location.placeId } : {}),
                            ...(typeof resolved.location.x === "number" ? { locationX: Math.round(resolved.location.x) } : {}),
                            ...(typeof resolved.location.y === "number" ? { locationY: Math.round(resolved.location.y) } : {}),
                            ...(resolved.location.address ? { locationAddress: resolved.location.address } : {}),
                            ...(resolved.location.district ? { locationDistrict: resolved.location.district } : {}),
                            ...(resolved.distance && resolved.distance.meters >= 0 ? {
                                locationDistanceMeters: resolved.distance.meters,
                                locationDistanceText: resolved.distance.text,
                                locationDistanceTargetName: resolved.distanceTargetName,
                                locationDistanceDetail: resolved.distance.detail,
                            } : {}),
                        });
                    }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "iou" && !session.isGroup && (session.contactId || peerUserAccountId) && (
                <IouInputModal
                    characterName={isUserPeerSession ? peerDisplayName : (character?.name || "对方")}
                    onSend={({ direction, amount, termDays, annualRate, repaymentMode, note }) => {
                        const peerAcctId = isUserPeerSession
                            ? (peerUserAccountId || resolveRoomEffectiveUserAccountId(session.contactId))
                            : getCharAccountId(session.contactId);
                        if (!peerAcctId || peerAcctId === activeUserAccountId) {
                            showChatToast("无法向自己发起借条");
                            return;
                        }
                        const res = proposeIou({
                            proposerAccountId: activeUserAccountId,
                            lenderAccountId: direction === "lend" ? activeUserAccountId : peerAcctId,
                            borrowerAccountId: direction === "lend" ? peerAcctId : activeUserAccountId,
                            principal: amount,
                            annualRate,
                            termDays,
                            repaymentMode,
                            note,
                            autoConfirmIfCharLender: false,
                        });
                        if (!res.ok) {
                            showChatToast(res.error || "发起借条失败");
                            return;
                        }
                        const dirLabel = direction === "lend" ? "借出" : "借入";
                        const rateLabel = `${Number((annualRate * 100).toFixed(1))}%`;
                        const sent = sendRichMessage("iou", {
                            amount,
                            label: note,
                            status: "pending",
                            iouDirection: direction,
                            iouAnnualRate: annualRate,
                            iouTermDays: termDays,
                            iouRepaymentMode: repaymentMode,
                            ...(res.proposal ? {
                                iouProposalId: res.proposal.id,
                                iouLenderId: res.proposal.lenderAccountId,
                                iouLenderName: res.proposal.lenderName,
                                iouBorrowerId: res.proposal.borrowerAccountId,
                                iouBorrowerName: res.proposal.borrowerName,
                            } : {}),
                        }, `[借条:${dirLabel}:${amount}:${termDays}:${rateLabel}:${note}]`);
                        if (sent) setRichModal(null);
                    }}
                    onClose={() => setRichModal(null)}
                />
            )}
            {richModal === "system_instruction" && (
                <SystemInstructionModal
                    onSend={(text) => {
                        const sent = sendSystemInstruction(text);
                        if (sent) setRichModal(null);
                    }}
                    onClose={() => setRichModal(null)}
                />
            )}

            {instructionRetryTargetId && (
                <div className="modal-overlay" data-ui="modal" role="dialog" aria-modal="true" aria-label="指令重试" onClick={() => setInstructionRetryTargetId(null)}>
                    <div className="modal-dialog" onClick={event => event.stopPropagation()}>
                        <span className="modal-header-title">指令重试</span>
                        <p className="menu-desc">填写希望下一句怎样改变。内容只作为本次重新生成的隐藏提示词，不会出现在聊天记录里。</p>
                        <textarea
                            autoFocus
                            className="ui-textarea min-h-[110px] w-full"
                            value={instructionRetryDraft}
                            onChange={event => setInstructionRetryDraft(event.target.value)}
                            placeholder="例如：语气更克制，不要道歉；结合刚才的图片主动追问细节"
                        />
                        <div className="grid w-full grid-cols-2 gap-2">
                            <button type="button" className="ui-btn ui-btn-ghost" onClick={() => setInstructionRetryTargetId(null)}>取消</button>
                            <button
                                type="button"
                                className="ui-btn ui-btn-primary"
                                disabled={!instructionRetryDraft.trim()}
                                onClick={() => {
                                    const targetId = instructionRetryTargetId;
                                    const instruction = instructionRetryDraft.trim();
                                    setInstructionRetryTargetId(null);
                                    setInstructionRetryDraft("");
                                    void handleRetry(targetId, instruction);
                                }}
                            >重新生成</button>
                        </div>
                    </div>
                </div>
            )}

            {storyEntryMigrationOpen && (
                <div className="modal-overlay" data-ui="modal" role="dialog" aria-modal="true" aria-label="迁移旧线下消息" onClick={() => setStoryEntryMigrationOpen(false)}>
                    <div className="modal-dialog" onClick={event => event.stopPropagation()}>
                        <span className="modal-header-title">检测到旧线下模式消息</span>
                        <p className="menu-desc">进入剧情前请选择处理方式。处理成功后旧线下正文会从聊天页清空。</p>
                        <button type="button" className="menu-item w-full text-left" onClick={() => void openStoryEntry("summary")}>
                            <span className="menu-label-group"><span className="menu-label">只保留摘要在短期记忆</span><span className="menu-desc">清空旧线下正文，但保留已有摘要供角色记忆调用</span></span>
                        </button>
                        <button type="button" className="menu-item w-full text-left" onClick={() => void openStoryEntry("branch")}>
                            <span className="menu-label-group"><span className="menu-label">传送到新的剧情分线</span><span className="menu-desc">完整迁移用户与角色消息；不推荐再合并进主线</span></span>
                        </button>
                        <button type="button" className="ui-btn ui-btn-ghost w-full" onClick={() => setStoryEntryMigrationOpen(false)}>取消</button>
                    </div>
                </div>
            )}

            {forcedStoryTransition && (
                <div className="modal-overlay" data-ui="modal" role="dialog" aria-modal="true" aria-label="正在进入线下剧情">
                    <div className="modal-dialog items-center text-center">
                        <Loader2 size={30} className="animate-spin text-[var(--c-accent)]" />
                        <span className="modal-header-title">正在自动进入剧情</span>
                        <p className="menu-desc">承接当前见面，进入剧情 APP……</p>
                        <button className="ui-btn ui-btn-ghost" onClick={()=>{if(storyTransitionTimer.current)clearTimeout(storyTransitionTimer.current);storyTransitionTimer.current=undefined;forcedStoryLaunchingRef.current=false;setForcedStoryTransition(false);}}>本次取消</button>
                    </div>
                </div>
            )}

            {/* 思维链底部弹窗（Claude app 风格） */}
            {reasoningSheetText !== null && (
                <div
                    className="modal-overlay modal-overlay-bottom"
                    data-ui="modal"
                    role="dialog"
                    aria-modal="true"
                    aria-label="思考过程"
                    onClick={() => setReasoningSheetText(null)}
                >
                    <div className="modal-sheet chat-reasoning-sheet" onClick={(e) => e.stopPropagation()}>
                        <div className="chat-reasoning-sheet-handle" />
                        <div className="chat-reasoning-sheet-header">
                            <button
                                type="button"
                                className="chat-reasoning-sheet-close"
                                onClick={handleTranslateReasoning}
                                aria-label={reasoningTranslation ? "隐藏译文" : "翻译思考过程"}
                                title={reasoningTranslation ? "隐藏译文" : "翻译思考过程"}
                            >
                                {reasoningTranslating
                                    ? <Loader2 size={18} strokeWidth={2} className="animate-spin" />
                                    : <Languages size={18} strokeWidth={2} {...(reasoningTranslation ? { color: "var(--c-icon-active)" } : {})} />}
                            </button>
                            <span className="chat-reasoning-sheet-title">思考过程</span>
                            <button
                                type="button"
                                className="chat-reasoning-sheet-close"
                                onClick={() => setReasoningSheetText(null)}
                                aria-label="关闭"
                            >
                                <X size={18} strokeWidth={2} />
                            </button>
                        </div>
                        <div className="chat-reasoning-sheet-body">
                            {reasoningTranslateError && (
                                <div className="chat-reasoning-translate-error">{reasoningTranslateError}</div>
                            )}
                            {reasoningTranslation && (
                                <div className="chat-reasoning-view-switch">
                                    {([["zh", "中文"], ["orig", "原文"], ["both", "对照"]] as const).map(([mode, text]) => (
                                        <button
                                            key={mode}
                                            type="button"
                                            className="chat-reasoning-view-btn"
                                            {...(reasoningViewMode === mode ? { "data-active": "" } : {})}
                                            onClick={() => setReasoningViewMode(mode)}
                                        >{text}</button>
                                    ))}
                                </div>
                            )}
                            {reasoningTranslation && reasoningViewMode !== "orig" && (
                                <div className={reasoningViewMode === "both" ? "chat-reasoning-translation" : undefined}>
                                    <BilingualTextBlock text={reasoningTranslation} mode="markdown" defaultExpanded />
                                </div>
                            )}
                            {(reasoningViewMode !== "zh" || !reasoningTranslation) && (
                                <BilingualTextBlock text={reasoningSheetText} mode="markdown" defaultExpanded />
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* Red Packet / Transfer Detail Modal */}
            {mediaDetailMsg && (
                <MediaDetailModal
                    msg={mediaDetailMsg}
                    userName={userIdentity?.name || "你"}
                    isFromSelf={isSelfAuthoredMessage(mediaDetailMsg)}
                    currentUserAccountId={activeUserAccountId}
                    groupSize={session.isGroup ? groupMemberCount : undefined}
                    onAccept={(updatedMsg, sysText, actionType) => {
                        const walletUpdatedMsg = !isSelfAuthoredMessage(updatedMsg)
                            ? settleIncomingMoneyMessage(updatedMsg, actionType)
                            : updatedMsg;
                        setMessages(prev => prev.map(m => m.id === walletUpdatedMsg.id ? walletUpdatedMsg : m));
                        setMediaDetailMsg(null);
                        const claimerN = userIdentity?.name || "你";
                        const ownerN = walletUpdatedMsg.mediaData?.senderName
                            || walletUpdatedMsg.senderName
                            || (walletUpdatedMsg.role === "assistant" ? (character?.name || "对方") : peerDisplayName);
                        const sysMsg = pushChatMessage({
                            sessionId: session.id,
                            role: "user",
                            content: sysText,
                            mediaType: actionType as ChatMessage["mediaType"],
                            ...(currentActorEntityId ? { senderEntityId: currentActorEntityId } : {}),
                            senderName: claimerN,
                            ...(session.isGroup ? { mediaData: { claimer: claimerN, owner: ownerN } } : {}),
                        });
                        setMessages(prev => [...prev, sysMsg]);
                    }}
                    onClose={() => setMediaDetailMsg(null)}
                />
            )}

            {editingOfflineTarget && (
                <div className="chat-html-overlay" onClick={() => { setEditingOfflineTarget(null); setEditingOfflineContent(""); }}>
                    <div
                        className="g-card w-[min(84vw,420px)] max-h-[78vh] p-4 flex flex-col gap-3"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between gap-3">
                            <div className="flex flex-col gap-1">
                                <span className="menu-label">
                                    {editingOfflineTarget.role === "user" ? "编辑线下输入" : "编辑线下回复"}
                                </span>
                                <span className="menu-desc !mt-0">
                                    {editingOfflineTarget.role === "user"
                                        ? "保存后会更新这一轮线下历史"
                                        : "保存后会重新解析 content 和摘要，并更新短期记忆事件流"}
                                </span>
                            </div>
                            <button
                                onClick={() => { setEditingOfflineTarget(null); setEditingOfflineContent(""); }}
                                className="ui-bare-btn text-[var(--c-icon)] ts-18 leading-none"
                                type="button"
                            >✕</button>
                        </div>
                        <textarea
                            autoFocus
                            value={editingOfflineContent}
                            onChange={(e) => setEditingOfflineContent(e.target.value)}
                            className="w-full min-h-[220px] max-h-[52vh] resize-none rounded-2xl border border-[var(--c-border)] bg-[var(--c-input)] px-4 py-3 ts-14 text-[var(--c-text)] outline-none"
                        />
                        <div className="flex justify-end gap-2">
                            <button
                                onClick={() => { setEditingOfflineTarget(null); setEditingOfflineContent(""); }}
                                className="ui-btn ui-btn-outline"
                                type="button"
                            >取消</button>
                            <button
                                onClick={handleOfflineEditSave}
                                disabled={!editingOfflineContent.trim()}
                                className="ui-btn ui-btn-primary"
                                type="button"
                            >保存</button>
                        </div>
                    </div>
                </div>
            )}

            {editingMessageId && (
                <div className="chat-html-overlay" onClick={() => { setEditingMessageId(null); setEditingContent(""); }}>
                    <div
                        className="g-card w-[min(84vw,420px)] max-h-[78vh] p-4 flex flex-col gap-3"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between gap-3">
                            <div className="flex flex-col gap-1">
                                <span className="menu-label">{editingSystemInstruction ? "编辑系统指令" : "编辑消息"}</span>
                                <span className="menu-desc !mt-0">{editingSystemInstruction ? "保存后会按当前位置更新后续上下文" : "保存后会同步更新聊天记录和后续上下文"}</span>
                            </div>
                            <button
                                onClick={() => { setEditingMessageId(null); setEditingContent(""); }}
                                className="ui-bare-btn text-[var(--c-icon)] ts-18 leading-none"
                                type="button"
                            >✕</button>
                        </div>
                        <textarea
                            autoFocus
                            value={editingContent}
                            onChange={(e) => setEditingContent(e.target.value)}
                            className="w-full min-h-[180px] max-h-[52vh] resize-none rounded-2xl border border-[var(--c-border)] bg-[var(--c-input)] px-4 py-3 ts-14 text-[var(--c-text)] outline-none"
                        />
                        <div className="flex justify-end gap-2">
                            <button
                                onClick={() => { setEditingMessageId(null); setEditingContent(""); }}
                                className="ui-btn ui-btn-outline"
                                type="button"
                            >取消</button>
                            <button
                                onClick={handleEditMessageSave}
                                disabled={!editingContent.trim()}
                                className="ui-btn ui-btn-primary"
                                type="button"
                            >保存</button>
                        </div>
                    </div>
                </div>
            )}

            {(editingResponseBatchId || editingResponseRoundId) && (
                <div className="chat-html-overlay" onClick={() => { setEditingResponseBatchId(null); setEditingResponseRoundId(null); setEditingResponseContent(""); }}>
                    <div
                        className="g-card w-[min(84vw,420px)] max-h-[78vh] p-4 flex flex-col gap-3"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="flex items-center justify-between gap-3">
                            <div className="flex flex-col gap-1">
                                <span className="menu-label">编辑本次回复</span>
                                <span className="menu-desc !mt-0">保存后会按新的编辑文本重新拆分这次 AI 回复</span>
                            </div>
                            <button
                                onClick={() => { setEditingResponseBatchId(null); setEditingResponseRoundId(null); setEditingResponseContent(""); }}
                                className="ui-bare-btn text-[var(--c-icon)] ts-18 leading-none"
                                type="button"
                            >✕</button>
                        </div>
                        <textarea
                            autoFocus
                            value={editingResponseContent}
                            onChange={(e) => setEditingResponseContent(e.target.value)}
                            className="w-full min-h-[220px] max-h-[52vh] resize-none rounded-2xl border border-[var(--c-border)] bg-[var(--c-input)] px-4 py-3 ts-14 text-[var(--c-text)] outline-none"
                        />
                        <div className="flex justify-end gap-2">
                            <button
                                onClick={() => { setEditingResponseBatchId(null); setEditingResponseRoundId(null); setEditingResponseContent(""); }}
                                className="ui-btn ui-btn-outline"
                                type="button"
                            >取消</button>
                            <button
                                onClick={handleEditResponseSave}
                                disabled={!editingResponseContent.trim()}
                                className="ui-btn ui-btn-primary"
                                type="button"
                            >保存</button>
                        </div>
                    </div>
                </div>
            )}

            {cloudDeletePending && (
                <div className="modal-overlay" data-ui="modal" role="alertdialog" aria-modal="true" aria-label="正在删除云端记录">
                    <div className="modal-dialog" data-ui="modal-dialog" onClick={(e) => e.stopPropagation()}>
                        <Loader2 size={30} className="animate-spin text-[var(--c-accent)]" />
                        <div className="flex flex-col items-center gap-2 text-center">
                            <h3 className="modal-title">正在删除云端记录</h3>
                            <p className="menu-desc !mt-0">
                                正在删除 {cloudDeletePending.count} 条微信云端记录，请不要关闭页面。
                            </p>
                            <p className="menu-desc !mt-0">
                                超过 {Math.round(WEIXIN_CLOUD_DELETE_TIMEOUT_MS / 1000)} 秒未完成会自动判定失败。
                            </p>
                        </div>
                    </div>
                </div>
            )}

            {imageGenerationFailure && (
                <GeneratedImageErrorDialog
                    message={imageGenerationFailure}
                    onClose={() => setImageGenerationFailure(null)}
                />
            )}

            {/* Chat toast notification (overlay, does not affect layout) */}
            {chatToast && (
                <div className="chat-toast-overlay">
                    <div className="wp-toast chat-toast-floating">
                        {chatToast === "加载音乐中..." ? (
                            <span className="ui-loading-toast-content">
                                <span className="ui-loading-spinner" />
                                <span>{chatToast}</span>
                            </span>
                        ) : chatToast}
                    </div>
                </div>
            )}

            {/* 单聊语音/视频通话：内联挂载（而非提前 return），使缩小为悬浮窗时通话组件
                不被卸载，计时/字幕等状态得以保留；组件内部依据 minimized 决定渲染
                全屏界面还是左侧悬浮窗 */}
            {/* 通话层挂到聊天室的父容器，脱离 session 自定义 CSS 的作用域。
                这样用户美化 header/footer、定位和 z-index 时不会遮挡通话顶栏/底栏。 */}
            {wrapperRef.current?.parentElement && showVoiceCall && character && createPortal(
                <VoiceCallScreen
                    session={session}
                    character={character}
                    initiator={callInitiator}
                    minimized={callMinimized}
                    onMinimize={() => setCallMinimized(true)}
                    onRestore={() => setCallMinimized(false)}
                    onEnd={() => returnFromCall(() => setShowVoiceCall(false))}
                />,
                wrapperRef.current.parentElement,
            )}
            {wrapperRef.current?.parentElement && showVideoCall && character && createPortal(
                <VideoCallScreen
                    session={session}
                    character={character}
                    initiator={callInitiator}
                    minimized={callMinimized}
                    onMinimize={() => setCallMinimized(true)}
                    onRestore={() => setCallMinimized(false)}
                    onEnd={() => returnFromCall(() => setShowVideoCall(false))}
                />,
                wrapperRef.current.parentElement,
            )}

            {!inspection && !offlineMode && <ListeningStatus sessionId={session.id} name={session.isGroup ? session.groupName || "群聊" : character?.name || "对方"} avatar={effectiveCharacterAvatar || undefined} onOpen={() => setShowMusicPanel(true)} />}
            {showMusicPanel && !inspection && wrapperRef.current?.parentElement && createPortal(
                <ChatMusicPanel sessionId={session.id} characterId={session.contactId}
                    name={session.isGroup ? session.groupName || "群聊" : character?.name || "对方"}
                    avatar={effectiveCharacterAvatar || undefined} onClose={() => setShowMusicPanel(false)} />,
                wrapperRef.current.parentElement,
            )}

        </div >
    );
}
