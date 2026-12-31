/**
 * Background follow-up service.
 * Runs independently of any React component — fires follow-ups
 * even when the user is not inside the chat room.
 * Messages are saved to storage; UI is notified via CustomEvent.
 */

import {
    loadChatAppSettings,
    loadChatSessions,
    loadChatMessages,
    pushChatMessage,
    findOrCreateCharacterSessionForOwner,
    resolveSessionTargetOwnerEntityId,
    loadAllFollowUpSchedules,
    saveFollowUpSchedule,
    clearFollowUpSchedule,
    updateMessageMediaStatus,
    updateMessageMediaData,
    createResponseBatchId,
    getLatestCharacterStateValues,
} from "./chat-storage";
import type { ChatMessage, StateValue } from "./chat-storage";
import { generateChatCompletion, flattenCompletionResult } from "./chat-engine";
import { recordBlackbox } from "./crash-blackbox";
import { applyListeningRoomReply } from "./listen-together";
import { armFollowUpBailout, armIdleReconnectBailout, cancelBailoutKey, cancelBailoutPrefix, cancelFollowUpBailout, startBailoutHeartbeat } from "./push-bailout-client";
import { isWithinPushQuietHours } from "./push-client";
import {
    IDLE_RECONNECT_MAX_CONSECUTIVE,
    loadIdleReconnectRules,
    markIdleReconnectFired,
    resetIdleReconnectForSession,
    suppressIdleReconnectUntil,
    updateIdleReconnectRuleSession,
    type IdleReconnectRule,
} from "./idle-reconnect-storage";
import { loadFollowUpConfig } from "./settings-storage";
import { parseAIResponse } from "./rich-message-parser";
import type { ParsedMessagePart } from "./rich-message-parser";
import { consumeJustRecoveredContext, getProactiveScheduleBlock, recordChatLifeDecision } from "./life-engine-storage";
import { proposeScheduleChangeFromInteraction } from "./world-schedule-engine";
import { getStatusRegionConfig, isCustomStatusRegionActive } from "./chat-status-region";
import { isKnownStickerLabel } from "./sticker-data";
import { loadCharacters } from "./character-storage";
import { bgSetInterval, bgSetTimeout } from "./bg-timer";
import { dispatchChatMessageNotice } from "./chat-notification-events";
import { settleShoppingPaymentRequest } from "./shopping-payment-request";
import {
    createCharPayForMeRequest,
    executeCharCancelOrderProposal,
    executeCharGiftToUserProposal,
    executeCharRefundProposal,
    executeCharShopBuyProposal,
} from "./shop-char-life-engine";
import { acceptUnifiedTx, declineUnifiedTx, resolvePendingTxByFallback, validateAndApplyAiProposal } from "./account-transactions";
import { earn as earnRealAccount } from "./account-settlement";
import { resolveEffectiveUserAccountId } from "./account-storage";
import { getCharAccountId, USER_ACCOUNT_ID } from "./account-types";
import { resolveSessionOwnership, resolveSessionTargetScope } from "./data-access";
import { getActiveUserEntityId, resolveDefaultUserIdForCharacter } from "./chat-scope-storage";
import { getChatLivingRelationState, resolveLivingRelationScopeId } from "./chat-living-state";
import { extractRawUserId, makeUserEntityId } from "./entity-id";
import {
    createPendingChatGeneratedImageData,
    generateAndApplyChatGeneratedImage,
    isPendingChatGeneratedImageMessage,
} from "./generated-image-retry";
import {
    loadTimedWakeSchedules,
    removeTimedWakeSchedule,
    type TimedWakeSchedule,
} from "./timed-wake-storage";
import {
    getMenstrualPeriodCareEvent,
    hasMenstrualPeriodCareTriggered,
    loadMenstrualConfig,
    loadMenstrualRecords,
    saveMenstrualPeriodCareTrigger,
    type MenstrualPeriodCareEvent,
} from "./menstrual-storage";

// ── Constants ──────────────────────────────────────────────
const MAX_FOLLOW_UPS = 10;
const POLL_INTERVAL_MS = 3000; // check every 3 s
const PERIOD_CARE_POLL_INTERVAL_MS = 60_000;
const BACKGROUND_MESSAGE_STAGGER_MS = 800;
const SCHEDULED_OUTBOX_GRACE_MS = 8000;

function isSessionBlockedByCharacter(session: ReturnType<typeof loadChatSessions>[number] | undefined): boolean {
    if (!session || session.isGroup || session.peerKind === "user" || !session.contactId) return false;
    if (loadChatAppSettings().livingInteractionEnabled === false) return false;
    const ownership = resolveSessionOwnership(session);
    const livingScopeId = resolveLivingRelationScopeId({
        chatAccountId: session.chatAccountId,
        ownerUserEntityId: ownership.ownerUserIds[0],
    });
    return getChatLivingRelationState(livingScopeId, session.contactId).blockedByCharacter === true;
}

function resolveFollowUpSenderName(sessionId: string): string {
    const sess = loadChatSessions().find(s => s.id === sessionId);
    if (!sess) return "角色";
    if (sess.isGroup) return sess.groupName?.trim() || "群聊";
    const alias = sess.alias?.trim();
    if (alias) return alias;
    return loadCharacters().find(character => character.id === sess.contactId)?.name?.trim() || "角色";
}

function resolveTimedWakeElapsedMinutes(sched: TimedWakeSchedule, history: ChatMessage[], atMs: number): number {
    if (sched.source === "user") {
        const lastUser = [...history].reverse().find(message => message.role === "user");
        const lastUserAt = lastUser ? Date.parse(lastUser.createdAt) : sched.createdAt;
        return Math.max(1, Math.round((atMs - lastUserAt) / 60000));
    }
    return Math.max(1, Math.round((atMs - sched.createdAt) / 60000));
}

// ── Module state ───────────────────────────────────────────
let stopInterval: (() => void) | null = null;
let periodCareUpdateHandler: (() => void) | null = null;
const firingSet = new Set<string>(); // sessions currently mid-API-call
const cancelledWhileFiring = new Set<string>(); // cancelled during in-flight API call
const timedWakeFiringSet = new Set<string>();
const periodCareFiringSet = new Set<string>();
const backgroundReplyFiringSet = new Set<string>();
// 正在后台生成回复的会话（追问/定时唤醒/经期关心/统一后台回复）。
// 聊天室挂载时查询它：中途进入也能立刻显示「正在输入」，补上事件错过的缝
const backgroundGeneratingSessions = new Set<string>();
const cancelledBackgroundSessions = new Set<string>();
const backgroundAbortControllers = new Map<string, AbortController>();
// 记录因日程「睡觉/不可触达」而撤销过云端兜底的 key，避免轮询期间重复发 DELETE
const blockedBailoutCancelledKeys = new Set<string>();

type BackgroundGenerationStateListener = (sessionId: string, generating: boolean) => void;
const backgroundGenerationStateListeners = new Set<BackgroundGenerationStateListener>();

function notifyBackgroundGenerationState(sessionId: string, generating: boolean): void {
    backgroundGenerationStateListeners.forEach((listener) => {
        try {
            listener(sessionId, generating);
        } catch {
            // ignore listener errors
        }
    });
}

function isSessionBackgroundBusy(sessionId: string): boolean {
    return backgroundGeneratingSessions.has(sessionId)
        || firingSet.has(sessionId)
        || backgroundReplyFiringSet.has(sessionId);
}

function beginBackgroundApiRun(sessionId: string): AbortController {
    backgroundAbortControllers.get(sessionId)?.abort();
    const controller = new AbortController();
    backgroundAbortControllers.set(sessionId, controller);
    cancelledBackgroundSessions.delete(sessionId);
    const wasGenerating = backgroundGeneratingSessions.has(sessionId);
    backgroundGeneratingSessions.add(sessionId);
    if (!wasGenerating) {
        notifyBackgroundGenerationState(sessionId, true);
    }
    return controller;
}

function finishBackgroundApiRun(sessionId: string, controller: AbortController | null): void {
    if (controller && backgroundAbortControllers.get(sessionId) === controller) {
        backgroundAbortControllers.delete(sessionId);
        const hadGenerating = backgroundGeneratingSessions.delete(sessionId);
        cancelledBackgroundSessions.delete(sessionId);
        if (hadGenerating) {
            notifyBackgroundGenerationState(sessionId, false);
        }
    }
}

function isAbortLikeError(error: unknown): boolean {
    if (!error) return false;
    if (error instanceof DOMException && error.name === "AbortError") return true;
    return error instanceof Error && (error.name === "AbortError" || /aborted|abort/i.test(error.message));
}

/** 该会话是否正有后台回复在生成（聊天室中途挂载时用来恢复输入中状态）。 */
export function isBackgroundReplyGenerating(sessionId: string): boolean {
    return backgroundGeneratingSessions.has(sessionId);
}

/** 获取当前所有正在由 follow-up-service 后台生成的会话 ID 列表（供后台任务管理器桥接同步）。 */
export function getBackgroundGeneratingSessionIds(): string[] {
    return Array.from(backgroundGeneratingSessions);
}

/** 订阅 follow-up-service 后台生成状态变化（轻量桥接，不影响现有事件流）。 */
export function subscribeBackgroundGenerationState(
    listener: BackgroundGenerationStateListener,
): () => void {
    backgroundGenerationStateListeners.add(listener);
    return () => {
        backgroundGenerationStateListeners.delete(listener);
    };
}

export function cancelBackgroundGeneration(sessionId: string): void {
    const controller = backgroundAbortControllers.get(sessionId);
    if (!backgroundGeneratingSessions.has(sessionId) && !firingSet.has(sessionId) && !controller) return;
    cancelledBackgroundSessions.add(sessionId);
    if (firingSet.has(sessionId)) cancelledWhileFiring.add(sessionId);
    controller?.abort();
    cancelFollowUpBailout(sessionId);
}

function isBackgroundGenerationCancelled(sessionId: string): boolean {
    return cancelledBackgroundSessions.has(sessionId);
}
let lastPeriodCarePollAt = 0;
let scheduledOutboxGraceUntil = 0;
let scheduledOutboxVisibilityHandler: (() => void) | null = null;
let scheduledOutboxFocusHandler: (() => void) | null = null;
let scheduledOutboxPageShowHandler: (() => void) | null = null;

function extendScheduledOutboxGrace(): void {
    scheduledOutboxGraceUntil = Math.max(scheduledOutboxGraceUntil, Date.now() + SCHEDULED_OUTBOX_GRACE_MS);
}

// ── Public API ─────────────────────────────────────────────

export function startFollowUpService() {
    if (stopInterval) return; // already running
    console.log("[FollowUp] Service started, polling every", POLL_INTERVAL_MS, "ms");
    extendScheduledOutboxGrace();
    stopInterval = bgSetInterval(pollSchedules, POLL_INTERVAL_MS);
    if (typeof window !== "undefined") {
        periodCareUpdateHandler = () => {
            lastPeriodCarePollAt = 0;
            pollMenstrualPeriodCare(Date.now());
        };
        window.addEventListener("menstrual-period-care-updated", periodCareUpdateHandler);
        scheduledOutboxVisibilityHandler = () => {
            if (!document.hidden) extendScheduledOutboxGrace();
        };
        scheduledOutboxFocusHandler = extendScheduledOutboxGrace;
        scheduledOutboxPageShowHandler = extendScheduledOutboxGrace;
        document.addEventListener("visibilitychange", scheduledOutboxVisibilityHandler);
        window.addEventListener("focus", scheduledOutboxFocusHandler);
        window.addEventListener("pageshow", scheduledOutboxPageShowHandler);
    }
}

export function stopFollowUpService() {
    if (stopInterval) { stopInterval(); stopInterval = null; }
    if (typeof window !== "undefined" && periodCareUpdateHandler) {
        window.removeEventListener("menstrual-period-care-updated", periodCareUpdateHandler);
        periodCareUpdateHandler = null;
    }
    if (typeof window !== "undefined") {
        if (scheduledOutboxVisibilityHandler) {
            document.removeEventListener("visibilitychange", scheduledOutboxVisibilityHandler);
            scheduledOutboxVisibilityHandler = null;
        }
        if (scheduledOutboxFocusHandler) {
            window.removeEventListener("focus", scheduledOutboxFocusHandler);
            scheduledOutboxFocusHandler = null;
        }
        if (scheduledOutboxPageShowHandler) {
            window.removeEventListener("pageshow", scheduledOutboxPageShowHandler);
            scheduledOutboxPageShowHandler = null;
        }
    }
}

/** Schedule a follow-up for a session (called by ChatRoom after AI replies).
 *  Purely anxiety-driven: no anxiety field or below threshold → no follow-up. */
export function scheduleFollowUp(sessionId: string, count: number, stateValues?: StateValue[]) {
    const config = loadFollowUpConfig();
    const targetSession = loadChatSessions().find(session => session.id === sessionId);
    if (
        !targetSession
        || isSessionBlockedByCharacter(targetSession)
        || (config.disableAllCharacters && !config.allowCharacterIds.includes(targetSession.contactId))
    ) {
        clearFollowUpSchedule(sessionId);
        cancelFollowUpBailout(sessionId);
        return;
    }

    if (!stateValues || stateValues.length === 0) {
        console.log(`[FollowUp] No state values, not scheduling.`);
        clearFollowUpSchedule(sessionId);
        cancelFollowUpBailout(sessionId);
        return;
    }

    const anxietyEntry = stateValues.find(sv => sv.name === config.anxietyFieldName);
    if (!anxietyEntry) {
        console.log(`[FollowUp] No "${config.anxietyFieldName}" field found, not scheduling.`);
        clearFollowUpSchedule(sessionId);
        cancelFollowUpBailout(sessionId);
        return;
    }

    if (anxietyEntry.value < config.anxietyThreshold) {
        console.log(`[FollowUp] Anxiety ${anxietyEntry.value} < threshold ${config.anxietyThreshold}, not scheduling.`);
        clearFollowUpSchedule(sessionId);
        cancelFollowUpBailout(sessionId);
        return;
    }

    // Linear interpolation: threshold → maxDelay, 100 → minDelay
    const range = 100 - config.anxietyThreshold;
    const t = range > 0 ? (anxietyEntry.value - config.anxietyThreshold) / range : 1;
    const delaySec = Math.round(config.anxietyMaxDelay + t * (config.anxietyMinDelay - config.anxietyMaxDelay));
    const fireAt = Date.now() + delaySec * 1000;
    console.log(`[FollowUp] Anxiety-driven: value=${anxietyEntry.value}, delay=${delaySec}s, session=${sessionId}, count=${count}`);
    saveFollowUpSchedule({ sessionId, fireAt, count, delaySec });
    // 离线推送兜底：把本轮追问的完整请求快照预约到服务端，App 被杀时由服务端接管
    void armFollowUpBailout(sessionId, count, delaySec, fireAt);
}

export async function requestBackgroundChatReply(sessionId: string): Promise<{ ok: boolean; skipped?: string }> {
    if (backgroundReplyFiringSet.has(sessionId)) return { ok: false, skipped: "already_running" };
    const session = loadChatSessions().find(s => s.id === sessionId);
    if (!session) return { ok: false, skipped: "missing_session" };
    if (isSessionBlockedByCharacter(session)) return { ok: false, skipped: "blocked_by_character" };

    backgroundReplyFiringSet.add(sessionId);
    let backgroundController: AbortController | null = null;
    try {
        const latestMessages = loadChatMessages(session.id);
        backgroundController = beginBackgroundApiRun(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        if (session.isGroup) {
            const { generateGroupChatCompletion } = await import("./group-chat-engine");
            const replies = await generateGroupChatCompletion(
                session,
                latestMessages,
                undefined,
                { signal: backgroundController.signal },
            );
            const listeningRoundId = `background-${Date.now()}-${Math.random().toString(36).slice(2)}`;
            for (const reply of replies) {
                if (isBackgroundGenerationCancelled(session.id)) return { ok: false, skipped: "cancelled" };
                const cleanedText = applyListeningRoomReply(reply.responseText, session.id, reply.characterId, listeningRoundId);
                await saveBackgroundCompletionRounds(
                    [{ text: cleanedText, rawResponseText: reply.responseText }],
                    session.id,
                    0,
                    undefined,
                    latestMessages,
                    { senderCharacterId: reply.characterId, senderName: reply.characterName },
                );
            }
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return { ok: true };
        }

        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            { appTags: ["chat", "text"], signal: backgroundController.signal },
        );
        if (isBackgroundGenerationCancelled(session.id)) return { ok: false, skipped: "cancelled" };

        const processedRounds = rounds.map(r => ({
            ...r,
            text: applyListeningRoomReply(r.text, session.id, session.contactId, r.responseBatchId),
        }));

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            processedRounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        if (hasVisible) scheduleFollowUp(session.id, 0, stateValues);
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
        return { ok: true };
    } catch (error: any) {
        if (isAbortLikeError(error) || isBackgroundGenerationCancelled(sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId } }));
            return { ok: false, skipped: "cancelled" };
        }
        console.error("[BackgroundReply] Error:", error);
        pushChatMessage({
            sessionId,
            role: "system",
            content: `⚠️ 后台回复失败: ${error?.message || String(error)}`,
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId } }));
        return { ok: false };
    } finally {
        finishBackgroundApiRun(sessionId, backgroundController);
        backgroundReplyFiringSet.delete(sessionId);
    }
}

/** Cancel any pending follow-up for a session (called when user sends a message). */
export function cancelFollowUp(sessionId: string) {
    clearFollowUpSchedule(sessionId);
    cancelFollowUpBailout(sessionId);
    // 用户发了消息：冷场重连计数清零，按新周期重挂服务端预约
    const idleRule = resetIdleReconnectForSession(sessionId);
    if (idleRule) void armIdleReconnectBailout({ ...idleRule, consecutiveCount: 0 });
    // If an API call is already in-flight, mark it for cancellation
    if (firingSet.has(sessionId)) {
        cancelledWhileFiring.add(sessionId);
    }
    // 用户刚发新消息时，顺带中止仍在飞行中的冷场重连/定时唤醒/经期关心（不动显式后台回复）
    if (!backgroundReplyFiringSet.has(sessionId) && backgroundGeneratingSessions.has(sessionId)) {
        cancelBackgroundGeneration(sessionId);
    }
}

// ── Internals ──────────────────────────────────────────────

function delay(ms: number): Promise<void> {
    // Worker 定时器：iOS 后台会冻结主线程 setTimeout，逐条弹出的间隔若用它，
    // 多气泡回复的保存流程会卡在后台直到回前台
    return new Promise<void>(resolve => { bgSetTimeout(resolve, ms); });
}

async function dispatchBackgroundMessagesOneByOne(sessionId: string, messages: ChatMessage[], immediate = false) {
    for (let index = 0; index < messages.length; index += 1) {
        if (index > 0 && !immediate) await delay(BACKGROUND_MESSAGE_STAGGER_MS);
        window.dispatchEvent(new CustomEvent("followup-message-saved", {
            detail: { sessionId, message: messages[index] },
        }));
    }
}

type BackgroundCompletionRound = {
    text: string;
    responseBatchId?: string;
    rawResponseText?: string;
    reasoningText?: string;
};

async function generateBackgroundCompletionRounds(
    session: Parameters<typeof generateChatCompletion>[0],
    messages: Parameters<typeof generateChatCompletion>[1],
    options: Parameters<typeof generateChatCompletion>[2],
): Promise<BackgroundCompletionRound[]> {
    const rounds: BackgroundCompletionRound[] = [];
    // 每轮 LLM 调用的思维链：onReasoning 先于该轮 onTextPart 触发，挂到该轮文本上
    let pendingReasoning: string | undefined;
    const result = await generateChatCompletion(session, messages, options, {
        onReasoning: (t) => { pendingReasoning = t; },
        onTextPart: (text, _senderInfo, meta) => {
            if (!text.trim()) return;
            const reasoningText = pendingReasoning;
            pendingReasoning = undefined;
            rounds.push({
                text,
                responseBatchId: meta?.responseBatchId,
                rawResponseText: meta?.rawResponseText ?? text,
                reasoningText,
            });
        },
    });
    if (rounds.length === 0) {
        const fallback = flattenCompletionResult(result);
        if (fallback.trim()) rounds.push({ text: fallback, rawResponseText: fallback, reasoningText: pendingReasoning });
    }
    return rounds;
}

async function saveBackgroundCompletionRounds(
    rounds: BackgroundCompletionRound[],
    sessionId: string,
    currentCount: number,
    followUpIndex: number | undefined,
    contextMessages: ChatMessage[],
    options?: { senderCharacterId?: string; senderName?: string; silent?: boolean },
): Promise<{ hasVisible: boolean; newCount: number; stateValues: StateValue[] }> {
    let hasVisible = false;
    let newCount = currentCount;
    let stateValues: StateValue[] = [];
    for (const round of rounds) {
        const result = await parseAndSaveResponse(
            round.text,
            sessionId,
            currentCount,
            followUpIndex,
            contextMessages,
            {
                ...options,
                responseBatchId: round.responseBatchId,
                rawResponseText: round.rawResponseText,
                reasoningText: round.reasoningText,
            },
        );
        if (result.hasVisible) {
            hasVisible = true;
            newCount = result.newCount;
        } else if (!hasVisible) {
            newCount = result.newCount;
        }
        if (result.stateValues.length > 0) {
            stateValues = result.stateValues;
        }
    }
    return { hasVisible, newCount, stateValues };
}

function pollSchedules() {
    try {
        const schedules = loadAllFollowUpSchedules();
        const now = Date.now();
        const allSessions = schedules.length > 0 ? loadChatSessions() : [];
        for (const sched of schedules) {
            if (sched.fireAt > now) {
                const remainSec = Math.round((sched.fireAt - now) / 1000);
                if (remainSec % 10 === 0) console.log(`[FollowUp] Waiting: session=${sched.sessionId}, ${remainSec}s remaining`);
                continue;
            }
            if (now < scheduledOutboxGraceUntil) continue;
            if (isSessionBackgroundBusy(sched.sessionId)) continue; // 同会话已有后台生成在跑
            const schedSession = allSessions.find(s => s.id === sched.sessionId);
            const blockKey = `followup:${sched.sessionId}:${sched.count + 1}`;
            if (schedSession && !schedSession.isGroup && getProactiveScheduleBlock(schedSession.contactId, new Date(now)).blocked) {
                if (!blockedBailoutCancelledKeys.has(blockKey)) {
                    blockedBailoutCancelledKeys.add(blockKey);
                    cancelFollowUpBailout(sched.sessionId, sched.count + 1);
                }
                continue;
            }
            blockedBailoutCancelledKeys.delete(blockKey);
            console.log(`[FollowUp] Firing now for session=${sched.sessionId}, count=${sched.count}`);
            fireFollowUp(sched); // intentionally not awaited — fire & forget
        }
        pollTimedWakeSchedules(now);
        pollMenstrualPeriodCare(now);
        pollIdleReconnect(now);
    } catch (e) {
        console.error("[FollowUp] pollSchedules error:", e);
    }
}

function pollTimedWakeSchedules(now: number) {
    const schedules = loadTimedWakeSchedules();
    for (const sched of schedules) {
        if (sched.fireAt > now) continue;
        if (timedWakeFiringSet.has(sched.id)) continue;
        if (now < scheduledOutboxGraceUntil) continue;
        if (isSessionBackgroundBusy(sched.sessionId)) continue;
        const blockKey = `timedwake:${sched.id}`;
        if (getProactiveScheduleBlock(sched.characterId, new Date(now)).blocked) {
            if (!blockedBailoutCancelledKeys.has(blockKey)) {
                blockedBailoutCancelledKeys.add(blockKey);
                cancelBailoutKey(blockKey);
            }
            continue;
        }
        blockedBailoutCancelledKeys.delete(blockKey);
        console.log(`[TimedWake] Firing now for session=${sched.sessionId}`);
        fireTimedWake(sched);
    }
}

function pollMenstrualPeriodCare(now: number) {
    if (now - lastPeriodCarePollAt < PERIOD_CARE_POLL_INTERVAL_MS) return;
    lastPeriodCarePollAt = now;

    const config = loadMenstrualConfig();
    if (!config.periodCareEnabled || config.periodCareCharacterIds.length === 0) return;

    const records = loadMenstrualRecords();
    const event = getMenstrualPeriodCareEvent(records, config);
    if (!event) return;

    const selectedIds = new Set(config.periodCareCharacterIds);
    const sessions = loadChatSessions()
        .filter(session => !session.isGroup && !session.chatAccountId && selectedIds.has(session.contactId))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const latestSessionByCharacter = new Map<string, (typeof sessions)[number]>();
    for (const characterId of selectedIds) {
        const candidates = sessions.filter(s => s.contactId === characterId);
        if (candidates.length === 0) continue;
        // 铁律 B：后台经期关心严格锁定角色显式绑定用户，未绑定则跳过，绝不兜底当前操作用户或任意会话
        const boundUid = resolveDefaultUserIdForCharacter(characterId, "chat");
        if (!boundUid) continue;
        const expectedOwner = makeUserEntityId(boundUid);
        const ownerMatched = candidates.find(s => resolveSessionOwnership(s).ownerUserIds.includes(expectedOwner));
        if (ownerMatched) {
            latestSessionByCharacter.set(characterId, ownerMatched);
        }
    }

    for (const characterId of selectedIds) {
        if (hasMenstrualPeriodCareTriggered(characterId, event.cycleKey)) continue;
        const session = latestSessionByCharacter.get(characterId);
        if (!session) continue;
        const firingKey = `${characterId}:${event.cycleKey}`;
        if (periodCareFiringSet.has(firingKey)) continue;
        if (isSessionBackgroundBusy(session.id)) continue;
        const blockKey = `periodcare:${characterId}:${event.cycleKey}`;
        if (getProactiveScheduleBlock(characterId, new Date(now)).blocked) {
            if (!blockedBailoutCancelledKeys.has(blockKey)) {
                blockedBailoutCancelledKeys.add(blockKey);
                cancelBailoutKey(blockKey);
            }
            continue;
        }
        blockedBailoutCancelledKeys.delete(blockKey);
        console.log(`[PeriodCare] Firing now for session=${session.id}, cycle=${event.cycleKey}`);
        fireMenstrualPeriodCare({
            sessionId: session.id,
            characterId,
            event,
        });
    }
}

async function fireFollowUp(sched: { sessionId: string; count: number; delaySec?: number }) {
    if (sched.count >= MAX_FOLLOW_UPS) {
        clearFollowUpSchedule(sched.sessionId);
        return;
    }

    firingSet.add(sched.sessionId);
    clearFollowUpSchedule(sched.sessionId); // clear before firing
    recordBlackbox("bg:followup", `sid=${sched.sessionId.slice(-8)},n=${sched.count + 1}`);
    let backgroundController: AbortController | null = null;

    try {
        const sessions = loadChatSessions();
        const session = sessions.find(s => s.id === sched.sessionId);
        if (!session || isSessionBlockedByCharacter(session)) return;
        const followUpConfig = loadFollowUpConfig();
        if (followUpConfig.disableAllCharacters && !followUpConfig.allowCharacterIds.includes(session.contactId)) return;

        const latestMessages = loadChatMessages(session.id);

        const count = sched.count + 1;

        // Find the last user message timestamp to calculate silence duration
        const lastUserMsg = [...latestMessages].reverse().find(m => m.role === "user");
        const lastUserTime = lastUserMsg ? new Date(lastUserMsg.createdAt).getTime() : Date.now();

        // Build message list with follow-up round markers so AI knows its history
        const annotatedMessages: ChatMessage[] = [];
        let currentRound = 0;
        for (const msg of latestMessages) {
            // When we encounter a new follow-up round, insert a marker
            if (msg.role === "assistant" && msg.followUpIndex && msg.followUpIndex > currentRound) {
                currentRound = msg.followUpIndex;
                const markerTime = new Date(msg.createdAt).getTime();
                const silenceSec = Math.round((markerTime - lastUserTime) / 1000);
                annotatedMessages.push({
                    id: `_marker_${currentRound}_${Date.now()}`,
                    sessionId: session.id,
                    role: "user",
                    content: `[对方没有回复你的消息，距上次回复已过约${silenceSec}秒]`,
                    status: "sent",
                    createdAt: msg.createdAt,
                });
            }
            annotatedMessages.push(msg);
        }

        const nowMs = Date.now();
        const finalSilenceSec = Math.round((nowMs - lastUserTime) / 1000);
        const messagesWithHint: ChatMessage[] = [
            ...annotatedMessages,
            {
                id: `_silence_${nowMs}`,
                sessionId: session.id,
                role: "system",
                content: `[对方没有回复你的消息，距上次回复已过约${finalSilenceSec}秒]`,
                status: "sent",
                createdAt: new Date().toISOString(),
            },
        ];

        // Notify UI that follow-up generation is starting (typing indicator)
        console.log("[FollowUp] Dispatching followup-started for session:", session.id);
        backgroundController = beginBackgroundApiRun(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        // 本地生成期间给本轮兜底预约续命：慢生成不会被服务端误判为"客户端已死"
        const stopBailoutHeartbeat = startBailoutHeartbeat(`followup:${session.id}:${count}`);
        let rounds: BackgroundCompletionRound[];
        try {
            rounds = await generateBackgroundCompletionRounds(
                session,
                messagesWithHint,
                { followUpCount: count, followUpDelay: sched.delaySec ?? 60, appTags: ["chat", "text", "followup"], signal: backgroundController.signal },
            );
        } finally {
            stopBailoutHeartbeat();
        }

        // User sent a message while we were waiting for the API — discard result
        if (cancelledWhileFiring.has(sched.sessionId) || isBackgroundGenerationCancelled(sched.sessionId)) {
            console.log(`[FollowUp] Cancelled during API call, discarding result for session=${sched.sessionId}`);
            cancelledWhileFiring.delete(sched.sessionId);
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
            return;
        }

        const { hasVisible, newCount, stateValues } = await saveBackgroundCompletionRounds(rounds, session.id, sched.count, count, latestMessages);
        console.log(`[FollowUp] Result: hasVisible=${hasVisible}, newCount=${newCount}`);

        // 本地已完成这一轮，撤销服务端对应的兜底预约（只撤本轮的精确键，
        // 不用前缀删，避免误删 scheduleFollowUp 马上要挂的下一轮）
        cancelFollowUpBailout(session.id, count);

        if (hasVisible && newCount < MAX_FOLLOW_UPS) {
            scheduleFollowUp(session.id, newCount, stateValues);
        }

        // Notify any mounted UI
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));

    } catch (error: any) {
        if (isAbortLikeError(error) || isBackgroundGenerationCancelled(sched.sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
            return;
        }
        console.error(`[FollowUp] Error:`, error);
        pushChatMessage({
            sessionId: sched.sessionId,
            role: "system",
            content: `⚠️ 追发失败: ${error?.message || String(error)}`,
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
    } finally {
        finishBackgroundApiRun(sched.sessionId, backgroundController);
        firingSet.delete(sched.sessionId);
        cancelledWhileFiring.delete(sched.sessionId);
    }
}

// ── 冷场重连：用户长时间没消息 → 角色主动发一次（连发上限内可重复） ──

const idleReconnectFiringSet = new Set<string>();
let lastIdleReconnectPollAt = 0;
const IDLE_RECONNECT_POLL_INTERVAL_MS = 60_000;
const IDLE_RECONNECT_STAGGER_NEXT_MS = 10_000;
const IDLE_RECONNECT_ERROR_BACKOFF_MS = 5 * 60_000;

/**
 * 存量冷场重连规则会话自愈：
 * 若规则绑定的 sessionId 无任何用户消息（例如早先在错误用户视角下创建了空会话），
 * 自动反查该角色显式绑定用户的真实活跃主号私聊并原地纠偏，避免该角色永久被静默跳过。
 */
function resolveOrRepairIdleReconnectSession(rule: IdleReconnectRule): {
    rule: IdleReconnectRule;
    lastUser: ChatMessage;
} | null {
    const currentMsgs = loadChatMessages(rule.sessionId);
    const currentLastUser = [...currentMsgs].reverse().find(m => m.role === "user");
    if (currentLastUser) {
        return { rule, lastUser: currentLastUser };
    }

    const boundUid = rule.ownerUserId || resolveDefaultUserIdForCharacter(rule.characterId, "chat");
    const sessions = loadChatSessions();
    const candidates = sessions.filter(s => (
        !s.isGroup
        && !s.chatAccountId
        && s.peerKind !== "user"
        && !s.contactId.startsWith("user:")
        && s.contactId === rule.characterId
        && s.id !== rule.sessionId
    ));
    let targetSession = boundUid
        ? candidates.find(s => resolveSessionOwnership(s).ownerUserIds.includes(makeUserEntityId(boundUid)))
        : undefined;
    if (!targetSession && candidates.length === 1) {
        targetSession = candidates[0];
    }
    if (!targetSession && boundUid) {
        const resolved = findOrCreateCharacterSessionForOwner(rule.characterId, {
            ownerUserId: boundUid,
            preferExistingSession: true,
        });
        if (resolved && resolved.id !== rule.sessionId) {
            targetSession = resolved;
        }
    }
    if (!targetSession) return null;

    const targetMsgs = loadChatMessages(targetSession.id);
    const targetLastUser = [...targetMsgs].reverse().find(m => m.role === "user");
    if (!targetLastUser) return null;

    const ownerEntity = resolveSessionTargetOwnerEntityId(targetSession);
    const rawOwnerUid = ownerEntity ? extractRawUserId(ownerEntity) : boundUid;
    const repaired = updateIdleReconnectRuleSession(rule.id, targetSession.id, rawOwnerUid) ?? {
        ...rule,
        sessionId: targetSession.id,
        ...(rawOwnerUid ? { ownerUserId: rawOwnerUid } : {}),
    };
    console.log(`[IdleReconnect] Auto-repaired session for char=${rule.characterId}: ${rule.sessionId} -> ${targetSession.id}`);
    void armIdleReconnectBailout(repaired);
    return { rule: repaired, lastUser: targetLastUser };
}

function pollIdleReconnect(now: number) {
    // 先判宽限期再推进轮询时间戳，避免刚回前台宽限期内命中导致白耗一整个 60s 周期
    if (now < scheduledOutboxGraceUntil) return;
    if (now - lastIdleReconnectPollAt < IDLE_RECONNECT_POLL_INTERVAL_MS) return;
    lastIdleReconnectPollAt = now;
    if (isWithinPushQuietHours(now)) return; // 安静时段本地也不打扰，出时段后自然触发

    const followUpSchedules = loadAllFollowUpSchedules();
    const dueCandidates: Array<{
        rule: IdleReconnectRule;
        lastUserAt: number;
        nextDueAt: number;
        fairnessKey: number;
    }> = [];

    for (const rawRule of loadIdleReconnectRules()) {
        if (idleReconnectFiringSet.has(rawRule.id)) continue;

        const resolved = resolveOrRepairIdleReconnectSession(rawRule);
        if (!resolved) continue;
        const { rule, lastUser } = resolved;

        if (isSessionBackgroundBusy(rule.sessionId)) continue;
        // 追问链正在管这个会话时不叠加打扰
        if (followUpSchedules.some(sched => sched.sessionId === rule.sessionId)) continue;

        const lastUserAt = new Date(lastUser.createdAt).getTime();
        if (!Number.isFinite(lastUserAt)) continue;

        const effectiveConsecutive = rule.lastFiredAt && rule.lastFiredAt > lastUserAt ? rule.consecutiveCount : 0;
        if (effectiveConsecutive >= IDLE_RECONNECT_MAX_CONSECUTIVE) continue;

        const intervalMs = Math.max(1, rule.intervalMinutes) * 60_000;
        const nextDueAt = Math.max(
            lastUserAt + intervalMs,
            rule.lastFiredAt ? rule.lastFiredAt + intervalMs : 0,
            rule.suppressedUntil ?? 0,
        );
        if (now < nextDueAt) continue;

        const blockKey = `idle:${rule.id}`;
        if (getProactiveScheduleBlock(rule.characterId, new Date(now)).blocked) {
            if (!blockedBailoutCancelledKeys.has(blockKey)) {
                blockedBailoutCancelledKeys.add(blockKey);
                void cancelBailoutPrefix(`idle:${rule.id}:`);
            }
            continue;
        }
        blockedBailoutCancelledKeys.delete(blockKey);

        dueCandidates.push({
            rule,
            lastUserAt,
            nextDueAt,
            fairnessKey: Math.min(rule.lastFiredAt ?? 0, nextDueAt),
        });
    }

    if (dueCandidates.length === 0) return;

    // 公平轮转：按「最久未发 / 最早到期」升序挑选，单次轮询最多派发 1 条，避免固定顺序饿死或并发限流
    dueCandidates.sort((a, b) => (
        a.fairnessKey - b.fairnessKey
        || a.nextDueAt - b.nextDueAt
        || a.rule.createdAt - b.rule.createdAt
    ));

    const picked = dueCandidates[0];
    // 若还有其他到期规则排队，10s 后错峰进入下一轮，避免多等整整 60s
    if (dueCandidates.length > 1) {
        lastIdleReconnectPollAt = now - IDLE_RECONNECT_POLL_INTERVAL_MS + IDLE_RECONNECT_STAGGER_NEXT_MS;
    }

    console.log(`[IdleReconnect] Firing for session=${picked.rule.sessionId}, idle=${Math.round((now - picked.lastUserAt) / 60000)}min (due=${dueCandidates.length})`);
    void fireIdleReconnect(picked.rule, picked.lastUserAt);
}

async function fireIdleReconnect(rule: IdleReconnectRule, lastUserAt: number) {
    idleReconnectFiringSet.add(rule.id);
    recordBlackbox("bg:idle_reconnect", `sid=${rule.sessionId.slice(-8)},char=${rule.characterId.slice(-8)}`);
    let backgroundController: AbortController | null = null;
    const suppressAfterCancel = () => {
        const intervalMs = Math.max(1, rule.intervalMinutes) * 60_000;
        const suppressed = suppressIdleReconnectUntil(rule.id, Date.now() + intervalMs);
        if (suppressed) void armIdleReconnectBailout(suppressed);
    };
    try {
        const session = loadChatSessions().find(s => s.id === rule.sessionId);
        if (!session || session.isGroup || session.contactId !== rule.characterId || isSessionBlockedByCharacter(session)) {
            suppressIdleReconnectUntil(rule.id, Date.now() + IDLE_RECONNECT_ERROR_BACKOFF_MS);
            return;
        }

        // 本地接手当前这次生成，先撤销服务端同规则排队任务；生成成功后才记连发次数。
        void cancelBailoutPrefix(`idle:${rule.id}:`);

        const latestMessages = loadChatMessages(session.id);
        const elapsedMinutes = Math.max(1, Math.round((Date.now() - lastUserAt) / 60000));

        backgroundController = beginBackgroundApiRun(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            {
                appTags: ["chat", "text", "idle_wake"],
                timedWakeElapsedMinutes: elapsedMinutes,
                signal: backgroundController.signal,
            },
        );

        if (isBackgroundGenerationCancelled(session.id)) {
            suppressAfterCancel();
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return;
        }

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        markIdleReconnectFired(rule.id, Date.now());
        if (hasVisible) scheduleFollowUp(session.id, 0, stateValues);
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));

        // 下一发（连发上限内）重新挂到服务端
        const refreshed = loadIdleReconnectRules().find(item => item.id === rule.id);
        if (refreshed) void armIdleReconnectBailout(refreshed);
    } catch (error: unknown) {
        if (isAbortLikeError(error) || isBackgroundGenerationCancelled(rule.sessionId)) {
            suppressAfterCancel();
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: rule.sessionId } }));
            return;
        }
        // 请求失败写入 5 分钟退避，避免单角色故障持续抢占轮询名额
        suppressIdleReconnectUntil(rule.id, Date.now() + IDLE_RECONNECT_ERROR_BACKOFF_MS);
        console.error("[IdleReconnect] Error (backed off 5m):", error);
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: rule.sessionId } }));
    } finally {
        finishBackgroundApiRun(rule.sessionId, backgroundController);
        idleReconnectFiringSet.delete(rule.id);
    }
}

async function fireTimedWake(sched: TimedWakeSchedule) {
    timedWakeFiringSet.add(sched.id);
    let backgroundController: AbortController | null = null;
    removeTimedWakeSchedule(sched.id);
    // 本地接手触发：撤销服务端兜底预约（生成中被杀由发送保险单接管）
    cancelBailoutKey(`timedwake:${sched.id}`);

    try {
        const sessions = loadChatSessions();
        const session = sessions.find(s => s.id === sched.sessionId);
        if (!session || session.contactId !== sched.characterId) return;

        const latestMessages = loadChatMessages(session.id);
        const elapsedMinutes = resolveTimedWakeElapsedMinutes(sched, latestMessages, Date.now());

        console.log("[TimedWake] Dispatching followup-started for session:", session.id);
        backgroundController = beginBackgroundApiRun(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        // 用户创建的定时只提供沉默时长语境；角色工具约的保留"你当时想着"视角。
        const wakeTag = sched.source === "user" ? "user_timed_wake" : "timed_wake";
        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            {
                appTags: ["chat", "text", wakeTag],
                timedWakeElapsedMinutes: elapsedMinutes,
                timedWakeIntent: sched.intent,
                signal: backgroundController.signal,
            },
        );

        if (isBackgroundGenerationCancelled(session.id)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return;
        }

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        console.log(`[TimedWake] Result: hasVisible=${hasVisible}`);

        if (hasVisible) {
            scheduleFollowUp(session.id, 0, stateValues);
        }

        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
    } catch (error: any) {
        if (isAbortLikeError(error) || isBackgroundGenerationCancelled(sched.sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
            return;
        }
        console.error("[TimedWake] Error:", error);
        const failureLabel = sched.source === "user" ? "定时主动消息" : "稍后主动联系";
        pushChatMessage({
            sessionId: sched.sessionId,
            role: "system",
            content: `⚠️ ${failureLabel}失败: ${error?.message || String(error)}`,
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: sched.sessionId } }));
    } finally {
        finishBackgroundApiRun(sched.sessionId, backgroundController);
        timedWakeFiringSet.delete(sched.id);
    }
}

async function fireMenstrualPeriodCare(input: {
    sessionId: string;
    characterId: string;
    event: MenstrualPeriodCareEvent;
}) {
    const firingKey = `${input.characterId}:${input.event.cycleKey}`;
    periodCareFiringSet.add(firingKey);
    let backgroundController: AbortController | null = null;

    try {
        const sessions = loadChatSessions();
        const session = sessions.find(s => s.id === input.sessionId);
        if (!session || session.isGroup || session.contactId !== input.characterId) return;
        if (hasMenstrualPeriodCareTriggered(input.characterId, input.event.cycleKey)) return;

        const latestMessages = loadChatMessages(session.id);

        console.log("[PeriodCare] Dispatching followup-started for session:", session.id);
        backgroundController = beginBackgroundApiRun(session.id);
        window.dispatchEvent(new CustomEvent("followup-started", { detail: { sessionId: session.id } }));

        const rounds = await generateBackgroundCompletionRounds(
            session,
            latestMessages,
            {
                appTags: ["chat", "text", "period_care"],
                periodCareContext: input.event.context,
                signal: backgroundController.signal,
            },
        );

        if (isBackgroundGenerationCancelled(session.id)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
            return;
        }

        const { hasVisible, stateValues } = await saveBackgroundCompletionRounds(
            rounds,
            session.id,
            0,
            undefined,
            latestMessages,
        );
        saveMenstrualPeriodCareTrigger({
            characterId: input.characterId,
            sessionId: session.id,
            cycleKey: input.event.cycleKey,
        });
        cancelBailoutKey(`periodcare:${input.characterId}:${input.event.cycleKey}`);
        console.log(`[PeriodCare] Result: hasVisible=${hasVisible}`);

        if (hasVisible) {
            scheduleFollowUp(session.id, 0, stateValues);
        }

        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: session.id } }));
    } catch (error: any) {
        if (isAbortLikeError(error) || isBackgroundGenerationCancelled(input.sessionId)) {
            window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: input.sessionId } }));
            return;
        }
        console.error("[PeriodCare] Error:", error);
        pushChatMessage({
            sessionId: input.sessionId,
            role: "system",
            content: `⚠️ 经期关心失败: ${error?.message || String(error)}`,
        });
        window.dispatchEvent(new CustomEvent("followup-fired", { detail: { sessionId: input.sessionId } }));
    } finally {
        finishBackgroundApiRun(input.sessionId, backgroundController);
        periodCareFiringSet.delete(firingKey);
    }
}

// ── AI media action handler for follow-up context ──
// （现实桥的后台生成也复用它：收红包/收转账/收代付在后台同样真执行）

export function handleFollowUpMediaAction(
    actionType: string,
    sessionId: string,
    contextMessages: ChatMessage[],
) {
    const targetMediaType = actionType.includes("payment_request")
        ? "payment_request"
        : actionType.includes("red_packet") ? "red_packet" : "transfer";
    const targetMsg = [...contextMessages].reverse().find(
        m => m.role === "user" && m.mediaType === targetMediaType && m.mediaData?.status === "pending"
    );
    if (!targetMsg) return;

    const sess = loadChatSessions().find(s => s.id === sessionId);
    const charName = resolveFollowUpSenderName(sessionId);
    const userName = "你";
    const responseBatchId = createResponseBatchId();

    let newStatus: "opened" | "received" | "declined" | "paid";
    let sysText: string;
    let rawResponseText: string;
    if (actionType === "accept_red_packet") {
        newStatus = "opened";
        sysText = `${charName}领取了${userName}的红包`;
        rawResponseText = `[${charName}领取了${userName}的红包]`;
    } else if (actionType === "decline_red_packet") {
        newStatus = "declined";
        sysText = `${charName}退回了${userName}的红包`;
        rawResponseText = `[${charName}退回了${userName}的红包]`;
    } else if (actionType === "accept_transfer") {
        newStatus = "received";
        sysText = `${charName}已收款`;
        rawResponseText = `[${charName}领取了${userName}的转账]`;
    } else if (actionType === "accept_payment_request") {
        const settled = settleShoppingPaymentRequest({
            orderId: targetMsg.mediaData?.shoppingOrderId,
            requestId: targetMsg.mediaData?.paymentRequestId,
            accepted: true,
            payerCharacterId: sess && !sess.isGroup ? sess.contactId : undefined,
            payerCharacterName: charName,
        });
        if (settled && settled.paymentStatus !== "paid_by_character") {
            newStatus = "declined";
            sysText = `${charName}尝试代付但余额不足，代付未完成`;
            rawResponseText = `[${charName}代付失败：余额不足]`;
        } else {
            newStatus = "paid";
            sysText = `${charName}接受了${userName}的代付请求`;
            rawResponseText = `[${charName}接受了${userName}的代付]`;
        }
    } else if (actionType === "decline_payment_request") {
        newStatus = "declined";
        sysText = `${charName}拒绝了${userName}的代付请求`;
        rawResponseText = `[${charName}拒绝了${userName}的代付]`;
        settleShoppingPaymentRequest({
            orderId: targetMsg.mediaData?.shoppingOrderId,
            requestId: targetMsg.mediaData?.paymentRequestId,
            accepted: false,
            payerCharacterId: sess && !sess.isGroup ? sess.contactId : undefined,
            payerCharacterName: charName,
        });
    } else {
        newStatus = "declined";
        sysText = `${charName}退回了${userName}的转账`;
        rawResponseText = `[${charName}退回了${userName}的转账]`;
    }

    // 同步结算真实账户在途交易（严格按 accountTxId 或会话显式归属用户账户核销，禁止跨户捞默认 USER_ACCOUNT_ID）
    const charAccountId = sess && !sess.isGroup && sess.contactId ? getCharAccountId(sess.contactId) : null;
    const sessionOwnerEntity = sess ? resolveSessionOwnership(sess).ownerUserIds[0] : undefined;
    const fallbackUserAccountId = sessionOwnerEntity
        ? resolveEffectiveUserAccountId(sessionOwnerEntity)
        : null;
    const accountTxId = targetMsg.mediaData?.accountTxId || targetMsg.mediaData?.walletTransactionId;
    const txType: "red_packet" | "transfer" = targetMediaType === "red_packet" ? "red_packet" : "transfer";
    const amt = Math.round(Number(targetMsg.mediaData?.amount ?? 0));
    if (charAccountId && (actionType === "accept_red_packet" || actionType === "accept_transfer")) {
        let settled: { ok: boolean; expired?: boolean } = accountTxId ? acceptUnifiedTx(accountTxId, charAccountId) : { ok: false };
        if (!settled.ok && settled.expired) {
            updateMessageMediaStatus(targetMsg.id, "expired");
            return;
        }
        if (!settled.ok && fallbackUserAccountId) {
            settled = resolvePendingTxByFallback({
                fromAccountId: fallbackUserAccountId,
                toAccountId: charAccountId,
                type: txType,
                amount: amt,
                accept: true,
            });
            if (!settled.ok && settled.expired) {
                updateMessageMediaStatus(targetMsg.id, "expired");
                return;
            }
        }
        if (!settled.ok && !accountTxId && amt > 0) {
            earnRealAccount(charAccountId, {
                amount: amt,
                title: actionType === "accept_red_packet" ? `领取${userName}红包` : `收${userName}转账`,
                category: actionType === "accept_red_packet" ? "红包" : "转账",
                source: actionType === "accept_red_packet" ? "red_packet" : "transfer",
            });
        }
    } else if (charAccountId && (actionType === "decline_red_packet" || actionType === "decline_transfer")) {
        let declined = accountTxId ? declineUnifiedTx(accountTxId, charAccountId) : { ok: false };
        if (!declined.ok && fallbackUserAccountId) {
            declined = resolvePendingTxByFallback({
                fromAccountId: fallbackUserAccountId,
                toAccountId: charAccountId,
                type: txType,
                amount: amt,
                accept: false,
            });
        }
    }

    if (targetMediaType === "payment_request") {
        updateMessageMediaData(targetMsg.id, {
            ...targetMsg.mediaData,
            status: newStatus,
            paymentResolvedAt: new Date().toISOString(),
            paymentPayerName: charName,
        });
    } else {
        updateMessageMediaStatus(targetMsg.id, newStatus as "opened" | "received" | "declined");
    }
    pushChatMessage({
        sessionId,
        role: "system",
        content: sysText,
        responseBatchId,
        rawResponseText,
    });
}

// ── Response parser (uses shared parseAIResponse) ──

function buildGeneratedFollowUpImageMessage(
    part: ParsedMessagePart,
): Pick<ChatMessage, "content" | "mediaType" | "mediaUrl" | "mediaData"> {
    const base = {
        content: part.content,
        mediaType: part.mediaType,
        mediaData: part.mediaData,
    };
    if (part.mediaType !== "image") return base;

    const description = part.mediaData?.label?.trim();
    if (!description) return base;

    return {
        ...base,
        mediaData: createPendingChatGeneratedImageData(part.mediaData, description),
    };
}

function canCarryFollowUpPanel(part: ParsedMessagePart): boolean {
    return part.mediaType !== "poke" && part.mediaType !== "group_admin_notice";
}

// 后台保存 AI 回复的统一实现：分条、状态栏/独白、拍一拍、来电、收红包类动作、
// 生图占位、横幅+系统弹窗、逐条弹出。追问/定时唤醒/经期关心/自定义APP/现实桥/
// 朋友圈动作标签都走这里；聊天室前台有自己的原生实现。
// options.senderCharacterId/senderName：群聊消息的发言角色（单聊不传）。
// options.silent：静默落账（离线推送回端合并用）——立即写入全部消息、立即派发事件，
// 不弹横幅/系统通知（推送在设备上已经弹过一遍了）。
export async function parseAndSaveResponse(
    rawText: string,
    sessionId: string,
    currentCount: number,
    followUpIndex: number | undefined,
    contextMessages: ChatMessage[],
    options?: {
        senderCharacterId?: string;
        senderName?: string;
        silent?: boolean;
        responseBatchId?: string;
        /** 离线回端时沿用云端生成时间，避免多轮补账被“当前时间”打乱因果顺序。 */
        createdAt?: string;
        rawResponseText?: string;
        reasoningText?: string;
        /** 这轮回复实际触发过的快捷动作标记：按 insertAt 在原始位置落一对
         *  tool_call（标记原文，组装器原样进上下文、气泡隐藏）+ tool_notice
         *  （可见灰条），与小手机内直接调用快捷动作的显示一致 */
        shortcutMarker?: { text: string; insertAt: number; name: string };
    },
): Promise<{ hasVisible: boolean; newCount: number; stateValues: StateValue[] }> {
    const responseBatchId = options?.responseBatchId || createResponseBatchId();
    const rawResponseText = options?.rawResponseText ?? rawText;
    const reasoningText = options?.reasoningText;
    void contextMessages;
    const sessions = loadChatSessions();
    const sess = sessions.find(s => s.id === sessionId);
    const previousState = sess && !sess.isGroup ? getLatestCharacterStateValues(sess.contactId) : [];

    const { parts, stateValues, freshStateValues, statusPanel, innerMonologue, accountProposals, lifeStatusUpdate, scheduleChangeProposal } = parseAIResponse(rawText, previousState);

    if (sess && !sess.isGroup && sess.contactId) {
        consumeJustRecoveredContext(sess.contactId);
        if (lifeStatusUpdate) {
            recordChatLifeDecision(sess.contactId, {
                activity: lifeStatusUpdate.activity,
                location: lifeStatusUpdate.location,
                availability: lifeStatusUpdate.availability,
                durationMinutes: lifeStatusUpdate.durationMinutes,
            });
        }
        const changeProposal = scheduleChangeProposal ?? lifeStatusUpdate;
        if (changeProposal?.activity) {
            proposeScheduleChangeFromInteraction({
                characterId: sess.contactId,
                source: "chat",
                activity: changeProposal.activity,
                location: changeProposal.location,
                availability: changeProposal.availability,
                durationMinutes: changeProposal.durationMinutes,
                note: scheduleChangeProposal?.note,
            });
        }
    }

    if (sess && !sess.isGroup && sess.contactId && accountProposals && accountProposals.length > 0) {
        const charAcctId = getCharAccountId(sess.contactId);
        const sessOwnerEntity = resolveSessionOwnership(sess).ownerUserIds[0];
        const targetUserAcctId = sessOwnerEntity ? resolveEffectiveUserAccountId(sessOwnerEntity) : undefined;
        for (const prop of accountProposals) {
            if (prop.kind === "spend") {
                validateAndApplyAiProposal({
                    kind: "spend",
                    charAccountId: charAcctId,
                    amount: prop.amount,
                    title: prop.title,
                    category: prop.category,
                });
            } else if (prop.kind === "propose_subcard" && targetUserAcctId) {
                validateAndApplyAiProposal({
                    kind: "propose_subcard_to_user",
                    charAccountId: charAcctId,
                    targetUserAccountId: targetUserAcctId,
                    monthlyLimit: prop.monthlyLimit,
                    singleLimit: prop.singleLimit,
                    note: prop.note,
                });
            } else if (prop.kind === "request_payment" && targetUserAcctId) {
                validateAndApplyAiProposal({
                    kind: "request_user_payment",
                    charAccountId: charAcctId,
                    targetUserAccountId: targetUserAcctId,
                    amount: prop.amount,
                    requestKind: prop.requestKind,
                    title: prop.title,
                    note: prop.note,
                });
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
                void executeCharShopBuyProposal({
                    characterId: sess.contactId,
                    productName: prop.productName,
                    amount: prop.amount,
                });
            } else if (prop.kind === "shop_gift" && targetUserAcctId) {
                void executeCharGiftToUserProposal({
                    characterId: sess.contactId,
                    productName: prop.productName,
                    amount: prop.amount,
                    giftNote: prop.giftNote,
                    targetUserAccountId: targetUserAcctId,
                });
            } else if (prop.kind === "shop_pay_for_me" && targetUserAcctId) {
                createCharPayForMeRequest({
                    characterId: sess.contactId,
                    productName: prop.productName,
                    amount: prop.amount,
                    note: prop.note,
                    targetUserAccountId: targetUserAcctId,
                });
            } else if (prop.kind === "shop_cancel") {
                executeCharCancelOrderProposal({
                    characterId: sess.contactId,
                    keyword: prop.keyword,
                });
            } else if (prop.kind === "shop_refund") {
                void executeCharRefundProposal({
                    characterId: sess.contactId,
                    keyword: prop.keyword,
                    reasonDetail: prop.reason,
                });
            }
        }
    }

    // 自定义状态栏渲染戳：追发/屏幕速聊/离线回传落库的消息此前从不盖
    // statusRegionMode，custom 模式下 [状态栏] 原文被当 markdown 渲染成一坨
    // "掉格式"（只有正常聊天路径盖了戳）。与 chat-room 一致：按当前会话配置盖。
    const statusRegionMode = statusPanel && isCustomStatusRegionActive(getStatusRegionConfig(sessionId))
        ? ("custom" as const)
        : undefined;

    // Detect call triggers and AI media actions, filter them out (not stored as messages)
    let triggerCall: "voice" | "video" | undefined;
    const charName = resolveFollowUpSenderName(sessionId);

    // 快捷动作配对消息：tool_call 存标记原文（组装器不跳过，历史上下文与模型当初
    // 的输出一致），tool_notice 是用户可见的灰条。按 insertAt 用游标扫描把配对
    // 插回标记原来所在的分条位置，不挪到末尾；找不到对应位置时兜底放在最后。
    const shortcutMarker = options?.shortcutMarker;
    const findShortcutMarkerPartIdx = (parts: ParsedMessagePart[]): number => {
        if (!shortcutMarker) return -1;
        let cursor = 0;
        for (let i = 0; i < parts.length; i++) {
            const probe = (parts[i].content || "").trim();
            const at = probe ? rawText.indexOf(probe, cursor) : -1;
            if (at >= 0) {
                if (at >= shortcutMarker.insertAt) return i;
                cursor = at + probe.length;
            }
        }
        return parts.length;
    };

    const filteredParts: ParsedMessagePart[] = [];
    for (const p of parts) {
        if (p.mediaType === "voice_call") { triggerCall = "voice"; continue; }
        if (p.mediaType === "video_call") { triggerCall = "video"; continue; }
        // 「丢弃角色输出的无效表情包」开关（主动消息路径）
        if (p.mediaType === "sticker" && sess?.discardInvalidStickers === true) {
            const senderIds = sess.isGroup ? (sess.participantIds ?? []) : [sess.contactId];
            if (!isKnownStickerLabel(p.mediaData?.label || "", senderIds)) continue;
        }
        if (p.mediaType === "accept_iou" || p.mediaType === "decline_iou" || p.mediaType === "forgive_iou") {
            if (sess && !sess.isGroup && sess.contactId) {
                const charAcctId = getCharAccountId(sess.contactId);
                if (p.mediaType === "forgive_iou") {
                    const res = validateAndApplyAiProposal({
                        kind: "forgive_iou",
                        charAccountId: charAcctId,
                    });
                    if (res.applied) {
                        pushChatMessage({
                            sessionId,
                            role: "system",
                            content: `${charName}免除了借条，转为赠与记录`,
                            responseBatchId,
                        });
                    }
                } else {
                    const accept = p.mediaType === "accept_iou";
                    const res = validateAndApplyAiProposal({
                        kind: "respond_iou",
                        charAccountId: charAcctId,
                        accept,
                    });
                    if (res.applied) {
                        pushChatMessage({
                            sessionId,
                            role: "system",
                            content: accept ? `${charName}已确认借条，借条正式生效` : `${charName}拒绝了借条提议`,
                            responseBatchId,
                        });
                    }
                }
            }
            continue;
        }
        if (p.mediaType === "accept_red_packet" || p.mediaType === "decline_red_packet"
            || p.mediaType === "accept_transfer" || p.mediaType === "decline_transfer"
            || p.mediaType === "accept_payment_request" || p.mediaType === "decline_payment_request") {
            handleFollowUpMediaAction(p.mediaType, sessionId, contextMessages);
            continue;
        }
        if (p.mediaType === "poke") {
            const pokeSender = (p.mediaData?.pokeSender === "我" ? charName : p.mediaData?.pokeSender) || charName;
            const pokeTarget = p.mediaData?.pokeTarget || "你";
            filteredParts.push({
                content: `${pokeSender} 拍了拍 ${pokeTarget}`,
                mediaType: "poke",
                mediaData: { pokeSender, pokeTarget },
            });
            continue;
        }
        if (sess && !sess.isGroup && sess.contactId && p.mediaType === "gift") {
            // 兼容聊天原有送礼物卡片：同步校验角色余额/额度并在商城生成可追踪的保密礼物订单（严格传会话归属用户）
            const giftTitle = (p.mediaData?.giftName || p.mediaData?.label || "心意礼物").trim();
            const giftOwnerEntity = resolveSessionOwnership(sess).ownerUserIds[0];
            const giftTargetUserAcctId = giftOwnerEntity ? resolveEffectiveUserAccountId(giftOwnerEntity) : undefined;
            if (giftTitle && giftTargetUserAcctId) {
                void executeCharGiftToUserProposal({
                    characterId: sess.contactId,
                    productName: giftTitle,
                    giftNote: p.mediaData?.label,
                    targetUserAccountId: giftTargetUserAcctId,
                });
            }
            filteredParts.push(p);
            continue;
        }
        if (sess && !sess.isGroup && sess.contactId && (p.mediaType === "red_packet" || p.mediaType === "transfer" || p.mediaType === "payment_request" || p.mediaType === "iou")) {
            const charAcctId = getCharAccountId(sess.contactId);
            const sessOwnerEntity = resolveSessionOwnership(sess).ownerUserIds[0];
            const targetUserAcctId = sessOwnerEntity ? resolveEffectiveUserAccountId(sessOwnerEntity) : undefined;
            const rawAmount = Math.round(Number(p.mediaData?.amount ?? 0));
            if (p.mediaType === "red_packet") {
                const checked = validateAndApplyAiProposal({
                    kind: "red_packet_to_user",
                    charAccountId: charAcctId,
                    targetUserAccountId: targetUserAcctId,
                    amount: rawAmount,
                    note: p.mediaData?.label,
                });
                filteredParts.push({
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
                filteredParts.push({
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
                createCharPayForMeRequest({
                    characterId: sess.contactId,
                    productName: p.mediaData?.paymentRequestItemsText?.slice(0, 24) || "代付商品",
                    amount: rawAmount,
                    note: p.mediaData?.label,
                    targetUserAccountId: targetUserAcctId,
                });
                filteredParts.push(p);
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
                filteredParts.push({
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
        filteredParts.push(p);
    }

    // Save call trigger as system message (persists even when user is not in chat room)
    if (triggerCall) {
        const callLabel = triggerCall === "voice" ? "语音通话" : "视频通话";
        pushChatMessage({
            sessionId,
            role: "system",
            content: `[我发起了${callLabel}]`,
            createdAt: options?.createdAt,
            responseBatchId: createResponseBatchId(),
            rawResponseText: `[我发起了${callLabel}]`,
        });
    }

    if (filteredParts.length === 0) {
        if (statusPanel || innerMonologue || reasoningText) {
            pushChatMessage({
                sessionId,
                role: "assistant",
                content: "",
                createdAt: options?.createdAt,
                responseBatchId,
                rawResponseText,
                statusPanel,
                statusRegionMode,
                innerMonologue,
                reasoningText,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
                ...(followUpIndex ? { followUpIndex } : {}),
            });
        }
        if (shortcutMarker) {
            const baseMs = options?.createdAt ? Date.parse(options.createdAt) : NaN;
            pushChatMessage({
                sessionId,
                role: "assistant",
                content: shortcutMarker.text,
                createdAt: Number.isFinite(baseMs) ? new Date(baseMs + 1).toISOString() : undefined,
                mediaType: "tool_call",
                responseBatchId,
                senderCharacterId: options?.senderCharacterId,
                senderName: options?.senderName,
            });
            pushChatMessage({
                sessionId,
                role: "system",
                content: `发出快捷动作「${shortcutMarker.name}」`,
                createdAt: Number.isFinite(baseMs) ? new Date(baseMs + 2).toISOString() : undefined,
                mediaType: "tool_notice",
            });
        }
        // Emit call trigger event for chat-room to pick up
        if (triggerCall && typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("ai-call-trigger", { detail: { sessionId, type: triggerCall } }));
        }
        return { hasVisible: false, newCount: MAX_FOLLOW_UPS, stateValues };
    }

    const savedMessages: ChatMessage[] = [];
    const imageReplacementTasks: Promise<unknown>[] = [];
    let metaIdx = filteredParts.findIndex(canCarryFollowUpPanel);
    if (metaIdx === -1 && (statusPanel || innerMonologue || reasoningText || stateValues.length > 0)) {
        filteredParts.push({ content: "" });
        metaIdx = filteredParts.length - 1;
    }
    const markerPartIdx = findShortcutMarkerPartIdx(filteredParts);
    // 时间戳按落库顺序递增（配对消息插在中间时也保持因果顺序）
    let timeSeq = 0;
    const nextCreatedAt = (): string | undefined => {
        const sourceCreatedAt = options?.createdAt ? Date.parse(options.createdAt) : NaN;
        const seq = timeSeq++;
        return Number.isFinite(sourceCreatedAt) ? new Date(sourceCreatedAt + seq).toISOString() : undefined;
    };
    const saveShortcutMarkerPair = () => {
        if (!shortcutMarker) return;
        savedMessages.push(pushChatMessage({
            sessionId,
            role: "assistant",
            content: shortcutMarker.text,
            createdAt: nextCreatedAt(),
            mediaType: "tool_call",
            responseBatchId,
            senderCharacterId: options?.senderCharacterId,
            senderName: options?.senderName,
        }));
        savedMessages.push(pushChatMessage({
            sessionId,
            role: "system",
            content: `发出快捷动作「${shortcutMarker.name}」`,
            createdAt: nextCreatedAt(),
            mediaType: "tool_notice",
        }));
    };
    for (let i = 0; i < filteredParts.length; i++) {
        if (i === markerPartIdx) saveShortcutMarkerPair();
        const generatedPart = buildGeneratedFollowUpImageMessage(filteredParts[i]);
        const createdAt = nextCreatedAt();
        const saved = pushChatMessage({
            sessionId,
            role: "assistant",
            content: generatedPart.content,
            createdAt,
            mediaType: generatedPart.mediaType,
            mediaUrl: generatedPart.mediaUrl,
            mediaData: generatedPart.mediaData,
            responseBatchId,
            rawResponseText: i === 0 ? rawResponseText : undefined,
            statusPanel: i === metaIdx && statusPanel ? statusPanel : undefined,
            statusRegionMode: i === metaIdx && statusPanel ? statusRegionMode : undefined,
            innerMonologue: i === metaIdx && innerMonologue ? innerMonologue : undefined,
            reasoningText: i === metaIdx ? reasoningText : undefined,
            stateValues: i === metaIdx && stateValues.length > 0 ? stateValues : undefined,
            freshStateValues: i === metaIdx ? freshStateValues : undefined,
            senderCharacterId: options?.senderCharacterId,
            senderName: options?.senderName,
            ...(followUpIndex ? { followUpIndex } : {}),
        });
        if (isPendingChatGeneratedImageMessage(saved)) {
            imageReplacementTasks.push(
                generateAndApplyChatGeneratedImage(saved, sess?.contactId)
                    .catch(error => {
                        console.warn("[FollowUp] Image generation failed:", error);
                        return null;
                    }),
            );
        }
        savedMessages.push(saved);
    }
    if (markerPartIdx >= filteredParts.length) saveShortcutMarkerPair();

    await dispatchBackgroundMessagesOneByOne(sessionId, savedMessages, options?.silent === true);
    if (imageReplacementTasks.length > 0) {
        await Promise.allSettled(imageReplacementTasks);
    }

    // 与聊天室前台切后台时同节奏的双通道提醒：横幅 + 系统弹窗成对、
    // 按 800ms 逐条发（与气泡逐条弹出同拍；Worker 定时器保证后台锁屏也按节奏到达）
    // 静默模式（回端合并）不再重复提醒——系统推送已经弹过了
    if (filteredParts.length > 0 && options?.silent !== true) {
        const isGroup = sess?.isGroup === true;
        const avatar = isGroup
            ? (options?.senderCharacterId
                ? loadCharacters().find(c => c.id === options.senderCharacterId)?.avatar || null
                : null)
            : (sess ? loadCharacters().find(c => c.id === sess.contactId)?.avatar || null : null);
        const bodyPrefix = isGroup && options?.senderName ? `${options.senderName}: ` : "";
        const partBody = (part: ParsedMessagePart) => bodyPrefix + ((part.content || "").trim()
            || (part.mediaType === "image" && part.mediaData?.label ? `发了一张照片: ${part.mediaData.label}` : "发来一条消息"));
        const { sendBrowserNotification } = await import("./browser-notification");
        const noticeScope = sess ? resolveSessionTargetScope(sess) : { ownerUserId: null, chatAccountId: null };
        filteredParts.forEach((part, index) => {
            bgSetTimeout(() => {
                dispatchChatMessageNotice({
                    sessionId,
                    senderName: charName,
                    body: partBody(part).slice(0, 80),
                    avatar,
                    ownerUserId: noticeScope.ownerUserId,
                    chatAccountId: noticeScope.chatAccountId,
                    ...(isGroup ? { isGroup: true } : {}),
                });
                sendBrowserNotification(charName, {
                    body: partBody(part).slice(0, 60),
                    icon: avatar || undefined,
                    sessionId,
                    ownerUserId: noticeScope.ownerUserId,
                    chatAccountId: noticeScope.chatAccountId,
                });
            }, index * BACKGROUND_MESSAGE_STAGGER_MS);
        });
    }

    // Emit call trigger event for chat-room to pick up
    if (triggerCall && typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("ai-call-trigger", { detail: { sessionId, type: triggerCall } }));
    }

    return { hasVisible: true, newCount: currentCount + 1, stateValues };
}
