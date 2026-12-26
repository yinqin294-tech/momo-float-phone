// lib/chat-generation-context.ts
// 后台聊天生成上下文快照（多用户隔离铁律核心）与基础气泡动作处理器（零 React / DOM 依赖）。
// 铁律：任务启动瞬间冻结 sessionId、ownerUserId、actorEntityId、targetUserAccountId 与成员快照，
// 后续一切异步回调、落盘与副作用严格使用此快照，严禁回查全局当前活跃账号。

import {
    type ChatMessage,
    type ChatSession,
    createResponseBatchId,
    getActiveChatSessionId,
    isLowMemoryProtectionEnabled,
    loadChatAppSettings,
    loadChatMessages,
    loadChatSessions,
    pushChatMessage,
    resolveChatCharacterAvatar,
    resolveSessionTargetOwnerEntityId,
    updateMessageMediaData,
} from "./chat-storage";
import type { ParsedMessagePart } from "./rich-message-parser";
import { isKnownStickerLabel } from "./sticker-data";
import { extractChatAutomation } from "./chat-automation";
import { getStatusRegionConfig, isCustomStatusRegionActive } from "./chat-status-region";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import {
    loadBindingConfig,
    loadPresets,
    loadUserIdentities,
    resolveBinding,
} from "./settings-storage";
import { resolveChineseThinkingPrompt, withChineseThinkingPrompt } from "./chinese-thinking-prompt";
import {
    getActiveChatActor,
    resolveChatAccountUserIdentity,
} from "./chat-scope-storage";
import { findChatAltAccount } from "./chat-alt-account-storage";
import { parseActionTags } from "./action-parser";
import { creditWalletBalance } from "./wallet-storage";
import { resolveEffectiveUserAccountId } from "./account-storage";
import { earn as earnRealAccount } from "./account-settlement";
import {
    acceptUnifiedTx,
    claimGroupRedPacket as claimRealGroupRedPacket,
    declineUnifiedTx,
    getGroupRedPacketTx,
    resolvePendingTxByFallback,
} from "./account-transactions";
import { getCharAccountId } from "./account-types";
import { settleShoppingPaymentRequest } from "./shopping-payment-request";
import { throwIfAborted } from "./abort-utils";
import {
    applyGroupAdminAction,
    buildGroupAdminNoticeText,
    canGroupAdminAct,
    getGroupMemberDisplayName,
    resolveGroupMemberKeyByName,
    type GroupAdminAction,
} from "./group-admin";
import { extractRawUserId, makeUserEntityId, parseEntityId } from "./entity-id";
import { resolveSessionOwnership } from "./data-access";

const CALL_SYS_RE = /\[我(?:向.+)?(?:发起了|挂断了|拒绝了|取消了)(?:群?(?:语音|视频)通话)/;
export const TRANSIENT_MESSAGE_PREFIX = "ui-transient-";

export type AssistantMessageDraft = Omit<ChatMessage, "id" | "createdAt" | "status"> & {
    status?: ChatMessage["status"];
};

export interface GenerationRunGuard {
    signal?: AbortSignal;
    isActive?: () => boolean;
}

export interface LockedGroupUserEntry {
    readonly id: string;
    readonly entityId: string;
    readonly ownerUserId: string;
    readonly name: string;
    readonly avatarUrl?: string;
}

export interface LockedStreamPreviewTagConfig {
    readonly online: readonly string[];
    readonly offlineThinking: readonly string[];
    readonly summaryTag: string;
    readonly stripTexts: readonly string[];
}

/**
 * 启动瞬间冻结的不可变生成上下文快照。
 * 贯穿单次生成任务的流式预览、气泡解析、金融账本、日历、生图与记忆队列，
 * 杜绝用户在生成中途切换主号/小号或切换聊天室导致的串户与陈旧闭包。
 */
export interface ChatGenerationContextSnapshot {
    readonly sessionId: string;
    readonly isGroup: boolean;
    readonly isSpectator: boolean;
    readonly isUserPeer: boolean;
    readonly contactId: string;
    readonly chatAccountId: string | null;
    readonly groupName: string;
    readonly participantIds: readonly string[];
    readonly discardInvalidStickers: boolean;
    readonly streamOnline: boolean;
    readonly streamOffline: boolean;
    readonly sessionSnapshot: Readonly<ChatSession>;
    /** 锁定的目标主用户裸 ID（绝不回查全局当前活跃账号） */
    readonly ownerUserId: string | null;
    /** 锁定的目标主用户规范实体 ID（"user:<id>"） */
    readonly ownerUserEntityId: string | null;
    /** 锁定的发言参与方实体 ID（主号为 "user:<id>"，小号为 "alt:<id>"） */
    readonly actorEntityId: string | null;
    /** 锁定的用户金融账户 ID（红包/转账/代付/借条/商城消费统一使用此账号） */
    readonly targetUserAccountId: string;
    /** 锁定的用户身份快照 */
    readonly userIdentityId: string | null;
    readonly userName: string;
    /** 单聊角色快照 */
    readonly characterId: string;
    readonly characterName: string;
    readonly characterAvatar: string;
    /** 群聊成员快照 */
    readonly groupCharacters: readonly Character[];
    readonly groupNameToId: ReadonlyMap<string, string>;
    readonly groupUsers: readonly LockedGroupUserEntry[];
    /** 启动时锁定的自定义状态栏与低内存开关 */
    readonly customStatusActive: boolean;
    readonly lowMemoryProtection: boolean;
    readonly streamPreviewTagConfig: LockedStreamPreviewTagConfig;
    readonly capturedAt: number;
}

export interface ChatProcessorHooks {
    onToast?: (text: string, durationMs?: number) => void;
    onImageGenerationFailure?: (reason: string) => void;
    onTransientMessage?: (msg: ChatMessage) => void;
    onCallTrigger?: (detail: {
        sessionId: string;
        type: "voice" | "video";
        characterName?: string;
    }) => void;
    onAutomationActions?: (detail: {
        sessionId: string;
        source: string;
        actions: ReturnType<typeof extractChatAutomation>;
        ctx: ChatGenerationContextSnapshot;
    }) => void;
    onGoOffline?: (detail: {
        sessionId: string;
        source: string;
        description: string;
        ctx: ChatGenerationContextSnapshot;
    }) => void;
    onMessagesPersisted?: (messages: ChatMessage[]) => void;
}

export function canCarryFoldedPanel(part: {
    content?: string;
    mediaType?: ChatMessage["mediaType"];
}): boolean {
    if (part.mediaType === "poke" || part.mediaType === "group_admin_notice") return false;
    return !CALL_SYS_RE.test(part.content || "");
}

export function isAbortLikeError(error: unknown): boolean {
    if (!error) return false;
    if (error instanceof DOMException && error.name === "AbortError") return true;
    if (error instanceof Error) {
        return error.name === "AbortError" || /aborted|abort/i.test(error.message);
    }
    return false;
}

export function throwIfGenerationStopped(guard?: GenerationRunGuard): void {
    throwIfAborted(guard?.signal);
    if (guard?.isActive && !guard.isActive()) {
        throw new DOMException("Aborted", "AbortError");
    }
}

export function stripEditableToolTags(text: string): string {
    return text
        .replace(/\[[^\]]*?(?:获取指令|获取工具)[:：][^\]]*\]/g, "")
        .replace(/\[[^\]]*?(?:执行动作|工具调用)[:：][^\]]*?[（(][\s\S]*?[)）]\]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export function cleanEditableAssistantText(text: string): string {
    const { cleanText } = parseActionTags(text);
    return stripEditableToolTags(cleanText);
}

/** 判断指定会话当前是否正处于前台可见聊天室。 */
export function isSessionForegroundVisible(sessionId: string): boolean {
    if (getActiveChatSessionId() !== sessionId) return false;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
    return true;
}

function buildLockedStreamPreviewTagConfig(
    session: ChatSession,
    appSettings: ReturnType<typeof loadChatAppSettings>,
): LockedStreamPreviewTagConfig {
    const bindings = loadBindingConfig();
    const slot = resolveBinding(
        bindings,
        session.isGroup ? undefined : session.contactId,
        session.isGroup ? "group_chat" : "chat",
    );
    const presets = loadPresets();
    const globalThinkingEnabled = appSettings.globalChineseThinkingPromptEnabled === true;
    const preset = withChineseThinkingPrompt(
        presets.find(item => item.id === slot.presetId) || presets.find(item => item.builtIn) || null,
        resolveChineseThinkingPrompt(session, { globalChineseThinkingPromptEnabled: globalThinkingEnabled }).enabled,
    );
    const withThoughtCompat = (tag: string): string[] => (tag === "thinking" ? ["thinking", "thought", "think"] : [tag]);
    return Object.freeze({
        online: Object.freeze(
            preset?.online_thinking_enabled === true
                ? withThoughtCompat(preset.online_thinking_tag?.trim() || "thinking")
                : [],
        ),
        offlineThinking: Object.freeze(
            preset?.offline_thinking_enabled === true
                ? withThoughtCompat(preset.thinking_tag?.trim() || "thinking")
                : [],
        ),
        summaryTag: preset?.story_summary_tag?.trim() || "summary",
        stripTexts: Object.freeze((preset?.strip_texts || []).filter(Boolean)),
    });
}

function buildLockedGroupUsers(session: ChatSession): readonly LockedGroupUserEntry[] {
    if (!session.isGroup) return Object.freeze([]);
    const identities = loadUserIdentities();
    const byKey = new Map<string, LockedGroupUserEntry>();

    const registerUser = (rawId: string) => {
        if (!rawId) return;
        const found = identities.find(u => u.id === rawId);
        if (!found) return;
        const entityId = makeUserEntityId(found.id);
        if (byKey.has(entityId)) return;
        byKey.set(entityId, Object.freeze({
            id: found.id,
            entityId,
            ownerUserId: found.id,
            name: found.name,
            avatarUrl: found.avatarUrl,
        }));
    };

    for (const eid of session.entityParticipantIds || []) {
        const parsed = parseEntityId(eid);
        if (parsed.kind === "user" && parsed.rawId) {
            registerUser(parsed.rawId);
        } else if (parsed.kind === "alt" && parsed.rawId) {
            const alt = findChatAltAccount(parsed.rawId);
            if (alt && !byKey.has(parsed.canonicalId)) {
                byKey.set(parsed.canonicalId, Object.freeze({
                    id: alt.userIdentityId,
                    entityId: parsed.canonicalId,
                    ownerUserId: alt.userIdentityId,
                    name: alt.name,
                    avatarUrl: alt.avatarUrl,
                }));
            }
        }
    }
    for (const uid of session.ownerUserIds || []) {
        const parsed = parseEntityId(uid);
        registerUser(parsed.kind === "user" ? parsed.rawId : uid);
    }
    if (session.createdByUserId) {
        const parsed = parseEntityId(session.createdByUserId);
        registerUser(parsed.kind === "user" ? parsed.rawId : session.createdByUserId);
    }
    return Object.freeze(Array.from(byKey.values()));
}

/**
 * 启动瞬间抓取并冻结当前会话的完整上下文快照（多用户隔离铁律核心入口）。
 */
export function captureChatGenerationContext(
    sessionId: string,
    fallbackSession?: ChatSession,
): ChatGenerationContextSnapshot | null {
    const stored = loadChatSessions().find(item => item.id === sessionId) ?? fallbackSession;
    if (!stored) return null;

    const sessionSnapshot: Readonly<ChatSession> = Object.freeze({
        ...stored,
        participantIds: stored.participantIds ? [...stored.participantIds] : undefined,
        ownerUserIds: stored.ownerUserIds ? [...stored.ownerUserIds] : undefined,
        entityParticipantIds: stored.entityParticipantIds ? [...stored.entityParticipantIds] : undefined,
    });

    const isGroup = Boolean(sessionSnapshot.isGroup);
    const isUserPeer = !isGroup && (sessionSnapshot.peerKind === "user" || sessionSnapshot.contactId.startsWith("user:"));
    const activeActor = getActiveChatActor();
    const ownership = resolveSessionOwnership(sessionSnapshot);
    const targetOwnerEntityFromStorage = resolveSessionTargetOwnerEntityId(sessionSnapshot);

    let lockedOwnerEntityId: string | null = null;
    if (sessionSnapshot.chatAccountId || !isGroup) {
        lockedOwnerEntityId = targetOwnerEntityFromStorage
            || ownership.ownerUserIds[0]
            || activeActor.ownerUserEntityId
            || null;
    } else {
        const activeEntity = activeActor.ownerUserEntityId;
        const activeInGroup = Boolean(
            activeEntity && (ownership.ownerUserIds.length === 0 || ownership.ownerUserIds.includes(activeEntity)),
        );
        lockedOwnerEntityId = activeInGroup
            ? (activeEntity || targetOwnerEntityFromStorage || ownership.ownerUserIds[0] || null)
            : (targetOwnerEntityFromStorage || ownership.ownerUserIds[0] || activeEntity || null);
    }

    const lockedOwnerRawId = lockedOwnerEntityId
        ? (extractRawUserId(lockedOwnerEntityId) || null)
        : (activeActor.ownerUserId || null);
    const normalizedOwnerEntityId = lockedOwnerEntityId
        || (lockedOwnerRawId ? makeUserEntityId(lockedOwnerRawId) : null);

    const actorEntityId = sessionSnapshot.chatAccountId
        ? `alt:${sessionSnapshot.chatAccountId}`
        : (normalizedOwnerEntityId || activeActor.actorEntityId || null);

    const identities = loadUserIdentities();
    const lockedUserIdentity = sessionSnapshot.chatAccountId
        ? resolveChatAccountUserIdentity(
            sessionSnapshot.chatAccountId,
            isGroup ? undefined : sessionSnapshot.contactId,
            isGroup ? "group_chat" : "chat",
        )
        : ((lockedOwnerRawId ? identities.find(u => u.id === lockedOwnerRawId) : null)
            || activeActor.ownerIdentity
            || activeActor.identity
            || resolveChatAccountUserIdentity(
                sessionSnapshot.chatAccountId,
                isGroup ? undefined : sessionSnapshot.contactId,
                isGroup ? "group_chat" : "chat",
            ));

    const targetUserAccountId = resolveEffectiveUserAccountId(
        normalizedOwnerEntityId || lockedOwnerRawId || undefined,
    );

    const allChars = loadCharacters();
    const character = !isGroup && !isUserPeer
        ? (allChars.find(c => c.id === sessionSnapshot.contactId) || null)
        : null;
    const participantIds = Object.freeze([...(sessionSnapshot.participantIds || [])]);
    const groupCharactersList: Character[] = [];
    const groupNameToId = new Map<string, string>();
    if (isGroup) {
        for (const id of participantIds) {
            const c = allChars.find(item => item.id === id);
            if (c) {
                groupCharactersList.push(c);
                groupNameToId.set(c.name, c.id);
            }
        }
    }

    const appSettings = loadChatAppSettings();
    const statusRegionCfg = getStatusRegionConfig(sessionSnapshot.id, !isGroup);

    return Object.freeze({
        sessionId: sessionSnapshot.id,
        isGroup,
        isSpectator: Boolean(sessionSnapshot.isSpectator),
        isUserPeer,
        contactId: sessionSnapshot.contactId,
        chatAccountId: sessionSnapshot.chatAccountId || null,
        groupName: sessionSnapshot.groupName || "群聊",
        participantIds,
        discardInvalidStickers: sessionSnapshot.discardInvalidStickers === true,
        streamOnline: sessionSnapshot.streamOnline === true,
        streamOffline: sessionSnapshot.streamOffline === true,
        sessionSnapshot,
        ownerUserId: lockedOwnerRawId,
        ownerUserEntityId: normalizedOwnerEntityId,
        actorEntityId,
        targetUserAccountId,
        userIdentityId: lockedUserIdentity?.id ?? lockedOwnerRawId ?? null,
        userName: lockedUserIdentity?.name || sessionSnapshot.userNickname || "你",
        characterId: character?.id || sessionSnapshot.contactId,
        characterName: character?.name || sessionSnapshot.alias || "对方",
        characterAvatar: resolveChatCharacterAvatar(character),
        groupCharacters: Object.freeze(groupCharactersList),
        groupNameToId,
        groupUsers: buildLockedGroupUsers(sessionSnapshot),
        customStatusActive: isCustomStatusRegionActive(statusRegionCfg),
        lowMemoryProtection: isLowMemoryProtectionEnabled(appSettings),
        streamPreviewTagConfig: buildLockedStreamPreviewTagConfig(sessionSnapshot, appSettings),
        capturedAt: Date.now(),
    });
}

export function stripInvalidStickerParts(
    ctx: ChatGenerationContextSnapshot,
    parts: ParsedMessagePart[],
    senderCharacterId?: string,
): ParsedMessagePart[] {
    if (!ctx.discardInvalidStickers) return parts;
    const characterIds = senderCharacterId
        ? [senderCharacterId]
        : (ctx.isGroup ? [...ctx.participantIds] : [ctx.contactId]);
    return parts.filter(part => part.mediaType !== "sticker"
        || isKnownStickerLabel(part.mediaData?.label || "", characterIds));
}

function getMoneyMediaAmount(mediaData: ChatMessage["mediaData"]): number {
    const amount = Number(mediaData?.amount ?? 0);
    return Number.isFinite(amount) ? Math.max(0, Math.round(amount * 100) / 100) : 0;
}

export function refundOutgoingMoneyMessage(
    msg: ChatMessage,
    reason: "红包退回" | "转账退回",
): ChatMessage["mediaData"] {
    const data = msg.mediaData;
    if (!data?.walletTransactionId || data.walletRefundTransactionId) return data;
    const amount = Math.round(getMoneyMediaAmount(data));
    if (amount <= 0) return data;
    const result = creditWalletBalance(
        amount,
        reason,
        `${reason}：${data.label || msg.content || "聊天款项"}`,
        "聊天退款",
    );
    if (!result.ok || !result.transaction) return data;
    return {
        ...data,
        walletRefundTransactionId: result.transaction.id,
    };
}

function buildAssistantActionEditMeta(rawResponseText: string) {
    return {
        responseBatchId: createResponseBatchId(),
        rawResponseText,
    };
}

function getMsgSenderName(ctx: ChatGenerationContextSnapshot, msg: ChatMessage): string {
    return msg.role === "user" ? (msg.senderName || ctx.userName || "你") : (msg.senderName || "未知");
}

function calcRedPacketShare(
    totalAmount: number,
    claimedAmounts: Record<string, number>,
    totalRecipients: number,
): number {
    const claimedTotal = Object.values(claimedAmounts).reduce((s, v) => s + v, 0);
    const remaining = totalAmount - claimedTotal;
    const claimedCount = Object.keys(claimedAmounts).length;
    const leftCount = totalRecipients - claimedCount;
    if (leftCount <= 1) return Math.round(remaining * 100) / 100;
    const avg = remaining / leftCount;
    const max = avg * 2;
    const share = Math.max(0.01, Math.random() * max);
    return Math.round(Math.min(share, remaining - 0.01 * (leftCount - 1)) * 100) / 100;
}

export function handleAIMediaAction(
    ctx: ChatGenerationContextSnapshot,
    actionType: string,
    hooks?: ChatProcessorHooks,
): void {
    const charN = ctx.characterName;
    const userN = ctx.userName;
    const targetMediaType = actionType.includes("payment_request")
        ? "payment_request"
        : actionType.includes("red_packet") ? "red_packet" : "transfer";
    const latestSessionMsgs = loadChatMessages(ctx.sessionId);
    const targetMsg = [...latestSessionMsgs].reverse().find(
        m => m.role === "user" && m.mediaType === targetMediaType && m.mediaData?.status === "pending",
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
            payerCharacterId: ctx.contactId,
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
            payerCharacterId: ctx.contactId,
            payerCharacterName: charN,
        });
    } else {
        newStatus = "declined";
        sysText = `${charN}拒收了${userN}的转账`;
        rawResponseText = `[${charN}拒收了${userN}的转账]`;
    }

    const refundReason = actionType === "decline_red_packet"
        ? "红包退回"
        : actionType === "decline_transfer" ? "转账退回" : null;
    const charAccountId = !ctx.isGroup && ctx.contactId ? getCharAccountId(ctx.contactId) : null;
    const accountTxId = targetMsg.mediaData?.accountTxId || targetMsg.mediaData?.walletTransactionId;
    const txType: "red_packet" | "transfer" = targetMediaType === "red_packet" ? "red_packet" : "transfer";
    const rawAmt = Math.round(Number(targetMsg.mediaData?.amount ?? 0));
    let nextBaseMediaData = targetMsg.mediaData;
    const senderUserAccountId = targetMsg.senderEntityId
        ? resolveEffectiveUserAccountId(targetMsg.senderEntityId)
        : ctx.targetUserAccountId;

    if (charAccountId && (actionType === "accept_red_packet" || actionType === "accept_transfer")) {
        let settled: { ok: boolean; expired?: boolean } = accountTxId
            ? acceptUnifiedTx(accountTxId, charAccountId)
            : { ok: false };
        if (!settled.ok && settled.expired) {
            updateMessageMediaData(targetMsg.id, { ...targetMsg.mediaData, status: "expired" as const });
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
            }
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
                updateMessageMediaData(targetMsg.id, { ...targetMsg.mediaData, status: "expired" as const });
                if (typeof window !== "undefined") {
                    window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
                }
                return;
            }
        }
        if (!settled.ok && !accountTxId && rawAmt > 0) {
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
            nextBaseMediaData = {
                ...targetMsg.mediaData,
                walletRefundTransactionId: `acct_refund_${accountTxId || "fallback"}`,
            };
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
            paymentPayerId: ctx.contactId,
            paymentPayerName: charN,
        } : {}),
    };
    updateMessageMediaData(targetMsg.id, updatedMediaData);

    const effectiveMediaType =
        actionType === "accept_payment_request" && newStatus === "declined"
            ? "decline_payment_request"
            : actionType;
    const sysMsg = pushChatMessage({
        sessionId: ctx.sessionId,
        role: "assistant",
        content: sysText,
        mediaType: effectiveMediaType as ChatMessage["mediaType"],
        ...buildAssistantActionEditMeta(rawResponseText),
    });
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
    }
    hooks?.onMessagesPersisted?.([sysMsg]);
}

export function handleGroupRedPacketAction(
    ctx: ChatGenerationContextSnapshot,
    action: "accept" | "decline",
    claimerName: string,
    ownerName?: string,
    claimerCharacterId?: string,
    hooks?: ChatProcessorHooks,
): void {
    const freshMessages = loadChatMessages(ctx.sessionId);
    const targetMsg = [...freshMessages].reverse().find(m => {
        if (m.mediaType !== "red_packet") return false;
        if (m.mediaData?.status !== "pending" && m.mediaData?.status !== "opened") return false;
        if (m.mediaData?.status === "opened") {
            const cnt = m.mediaData?.count || 1;
            if ((m.mediaData?.claimedBy?.length || 0) >= cnt) return false;
        }
        if (!ownerName) return true;
        return getMsgSenderName(ctx, m) === ownerName;
    });
    if (!targetMsg) return;
    if (targetMsg.mediaData?.claimedBy?.includes(claimerName)) return;
    const owner = ownerName || getMsgSenderName(ctx, targetMsg);
    const ownerDisplay = owner === ctx.userName ? "你" : owner;
    if (claimerName === owner) return;
    const totalRecipients = targetMsg.mediaData?.count || 1;
    if ((targetMsg.mediaData?.claimedBy?.length || 0) >= totalRecipients) return;

    if (action === "accept") {
        const prevAmounts = targetMsg.mediaData?.claimedAmounts || {};
        const poolTx = targetMsg.mediaData?.accountTxId
            ? getGroupRedPacketTx(targetMsg.mediaData.accountTxId)
            : undefined;
        let share: number;
        let allClaimed: boolean;
        if (poolTx?.isGroupPool) {
            const resolvedCharId = claimerCharacterId || ctx.groupCharacters.find(c => c.name === claimerName)?.id;
            if (!resolvedCharId) return;
            const claimRes = claimRealGroupRedPacket({
                txId: poolTx.id,
                fromAccountId: poolTx.fromAccountId,
                claimerAccountId: getCharAccountId(resolvedCharId),
                claimerName,
            });
            if (!claimRes.ok) {
                if (claimRes.expired) {
                    updateMessageMediaData(targetMsg.id, { ...targetMsg.mediaData, status: "expired" as const });
                    if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
                    }
                } else if (claimRes.exhausted) {
                    updateMessageMediaData(targetMsg.id, { ...targetMsg.mediaData, status: "opened" as const });
                    if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
                    }
                }
                return;
            }
            if (claimRes.alreadyClaimed) return;
            share = claimRes.claimedAmount ?? 0;
            allClaimed = (claimRes.remainingCount ?? 0) <= 0
                || ((targetMsg.mediaData?.claimedBy?.length || 0) + 1) >= totalRecipients;
        } else {
            share = calcRedPacketShare(targetMsg.mediaData?.amount || 0, prevAmounts, totalRecipients);
            allClaimed = ((targetMsg.mediaData?.claimedBy?.length || 0) + 1) >= totalRecipients;
        }
        const claimedBy = [...(targetMsg.mediaData?.claimedBy || []), claimerName];
        const claimedAmounts = { ...prevAmounts, [claimerName]: share };
        const newStatus = allClaimed ? "opened" as const : "pending" as const;
        updateMessageMediaData(targetMsg.id, { ...targetMsg.mediaData, status: newStatus, claimedBy, claimedAmounts });
        const sysMsg = pushChatMessage({
            sessionId: ctx.sessionId,
            role: "assistant",
            content: `${claimerName}领取了${ownerDisplay}的红包，金额:${share}元`,
            mediaType: "accept_red_packet",
            mediaData: { claimer: claimerName, owner: ownerDisplay },
            senderName: claimerName,
            ...buildAssistantActionEditMeta(`[${claimerName}领取了${ownerDisplay}的红包]`),
        });
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
        }
        hooks?.onMessagesPersisted?.([sysMsg]);
    } else {
        const sysMsg = pushChatMessage({
            sessionId: ctx.sessionId,
            role: "assistant",
            content: `${claimerName}退回了${ownerDisplay}的红包`,
            mediaType: "decline_red_packet",
            mediaData: { claimer: claimerName, owner: ownerDisplay },
            senderName: claimerName,
            ...buildAssistantActionEditMeta(`[${claimerName}退回了${ownerDisplay}的红包]`),
        });
        hooks?.onMessagesPersisted?.([sysMsg]);
    }
}

export function handleGroupTransferAction(
    ctx: ChatGenerationContextSnapshot,
    action: "accept" | "decline",
    claimerName: string,
    ownerName?: string,
    claimerCharacterId?: string,
    hooks?: ChatProcessorHooks,
): void {
    const freshMessages = loadChatMessages(ctx.sessionId);
    const targetMsg = [...freshMessages].reverse().find(m => {
        if (m.mediaType !== "transfer" || m.mediaData?.status !== "pending") return false;
        if (!ownerName) return true;
        const sender = m.mediaData?.senderName || getMsgSenderName(ctx, m);
        return sender === ownerName;
    });
    if (!targetMsg) return;
    const recipient = targetMsg.mediaData?.recipientName;
    if (recipient && recipient !== claimerName) return;
    const owner = ownerName || targetMsg.mediaData?.senderName || getMsgSenderName(ctx, targetMsg);
    const ownerDisplay = owner === ctx.userName ? "你" : owner;
    const isAccept = action === "accept";
    const accountTxId = targetMsg.mediaData?.accountTxId;
    const resolvedCharId = claimerCharacterId
        || (targetMsg.mediaData?.recipientId && !targetMsg.mediaData.recipientId.startsWith("user:")
            ? targetMsg.mediaData.recipientId
            : undefined)
        || ctx.groupCharacters.find(c => c.name === claimerName)?.id;
    const receiverAccountId = resolvedCharId ? getCharAccountId(resolvedCharId) : null;

    let nextBaseMediaData = targetMsg.mediaData;
    if (accountTxId && receiverAccountId) {
        if (isAccept) {
            const res = acceptUnifiedTx(accountTxId, receiverAccountId);
            if (!res.ok) {
                if (res.expired) {
                    updateMessageMediaData(targetMsg.id, { ...targetMsg.mediaData, status: "expired" as const });
                    if (typeof window !== "undefined") {
                        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
                    }
                }
                return;
            }
        } else {
            const res = declineUnifiedTx(accountTxId, receiverAccountId);
            if (res.ok) {
                nextBaseMediaData = {
                    ...targetMsg.mediaData,
                    walletRefundTransactionId: `acct_refund_${accountTxId}`,
                };
            }
        }
    } else if (!isAccept && targetMsg.role === "user" && !accountTxId) {
        nextBaseMediaData = refundOutgoingMoneyMessage(targetMsg, "转账退回");
    }

    const newStatus = isAccept ? "received" as const : "declined" as const;
    updateMessageMediaData(targetMsg.id, { ...nextBaseMediaData, status: newStatus });
    const sysText = isAccept
        ? `${claimerName}领取了${ownerDisplay}的转账`
        : `${claimerName}退回了${ownerDisplay}的转账`;
    const sysMsg = pushChatMessage({
        sessionId: ctx.sessionId,
        role: "assistant",
        content: sysText,
        mediaType: isAccept ? "accept_transfer" : "decline_transfer",
        mediaData: { claimer: claimerName, owner: ownerDisplay },
        senderName: claimerName,
        ...buildAssistantActionEditMeta(
            isAccept
                ? `[${claimerName}领取了${ownerDisplay}的转账]`
                : `[${claimerName}退回了${ownerDisplay}的转账]`,
        ),
    });
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
    }
    hooks?.onMessagesPersisted?.([sysMsg]);
}

export function handleGroupPaymentRequestAction(
    ctx: ChatGenerationContextSnapshot,
    action: "accept" | "decline",
    claimerName: string,
    ownerName?: string,
    hooks?: ChatProcessorHooks,
): void {
    const freshMessages = loadChatMessages(ctx.sessionId);
    const targetMsg = [...freshMessages].reverse().find(m => {
        if (m.mediaType !== "payment_request" || m.mediaData?.status !== "pending") return false;
        if (!ownerName) return true;
        const sender = m.mediaData?.paymentRequesterName || m.mediaData?.senderName || getMsgSenderName(ctx, m);
        return sender === ownerName;
    });
    if (!targetMsg) return;
    const owner = ownerName
        || targetMsg.mediaData?.paymentRequesterName
        || targetMsg.mediaData?.senderName
        || getMsgSenderName(ctx, targetMsg);
    const ownerDisplay = owner === ctx.userName ? "你" : owner;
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
    updateMessageMediaData(targetMsg.id, {
        ...targetMsg.mediaData,
        status: effectivePaid ? "paid" as const : "declined" as const,
        paymentResolvedAt: new Date().toISOString(),
        paymentPayerName: claimerName,
    });
    const sysText = paymentInsufficient
        ? `${claimerName}尝试接受${ownerDisplay}的代付请求，但余额不足扣款失败`
        : isAccept
            ? `${claimerName}接受了${ownerDisplay}的代付请求`
            : `${claimerName}拒绝了${ownerDisplay}的代付请求`;
    const sysMsg = pushChatMessage({
        sessionId: ctx.sessionId,
        role: "assistant",
        content: sysText,
        mediaType: isAccept ? "accept_payment_request" : "decline_payment_request",
        mediaData: { claimer: claimerName, owner: ownerDisplay },
        senderName: claimerName,
        ...buildAssistantActionEditMeta(
            isAccept
                ? `[${claimerName}接受了${ownerDisplay}的代付]`
                : `[${claimerName}拒绝了${ownerDisplay}的代付]`,
        ),
    });
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: ctx.sessionId } }));
    }
    hooks?.onMessagesPersisted?.([sysMsg]);
}

export function applyAIGroupAdminAction(
    ctx: ChatGenerationContextSnapshot,
    actorCharacterId: string,
    data: ChatMessage["mediaData"],
): { content: string; mediaData: ChatMessage["mediaData"]; senderName: string } | null {
    const latestSession: ChatSession = loadChatSessions().find(item => item.id === ctx.sessionId)
        ?? { ...ctx.sessionSnapshot };
    if (!latestSession.isGroup || !data?.adminAction) return null;
    const action = data.adminAction as GroupAdminAction;
    const userN = ctx.userName || "用户";
    const actorKey = resolveGroupMemberKeyByName(latestSession, data.adminActorName || "", userN);
    if (!actorKey || actorKey !== actorCharacterId) return null;
    const targetKey = resolveGroupMemberKeyByName(
        latestSession,
        data.adminTargetName || "",
        userN,
        { includeOutsiders: action === "invite" },
    );
    if (!targetKey) return null;
    if (!canGroupAdminAct(latestSession, actorKey, action, targetKey)) return null;
    applyGroupAdminAction(latestSession, action, actorKey, targetKey, data.adminMuteMinutes);
    const actorDisplay = getGroupMemberDisplayName(actorKey, userN);
    const targetDisplay = getGroupMemberDisplayName(targetKey, userN);
    return {
        content: buildGroupAdminNoticeText(action, actorDisplay, targetDisplay, data.adminMuteMinutes),
        mediaData: {
            adminAction: action,
            adminActorName: actorDisplay,
            adminTargetName: targetDisplay,
            ...(action === "mute" ? { adminMuteMinutes: data.adminMuteMinutes || 10 } : {}),
        },
        senderName: actorDisplay,
    };
}
