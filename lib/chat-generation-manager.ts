// lib/chat-generation-manager.ts
// 独立后台聊天任务管理器（完全脱离 React 组件生命周期）。
// 支持多单聊/群聊真并发生成、流式/非流式/线下模式、工具调用与审批卡暂存、
// follow-up-service 后台状态桥接，以及 useSyncExternalStore 不可变快照订阅。
//
// 多用户隔离铁律：
// 在 startOnlineGeneration / startOfflineGeneration 启动瞬间即调用 captureChatGenerationContext
// 冻结该次任务的 sessionId、ownerUserId、actorEntityId、targetUserAccountId 等完整身份快照，
// 后续一切流式、落盘、金融、日历、记忆与生图回调严禁再回查全局当前活跃账号。

import {
    CHAT_REQUEST_REPLY_EVENT,
    type ChatMessage,
    type ChatSession,
    createResponseBatchId,
    createResponseRoundId,
    getLastSessionMessage,
    getLatestCharacterStateValues,
    isSessionStreamingEnabled,
    loadChatAppSettings,
    loadChatMessages,
    loadChatSessions,
    pushChatMessage,
    pushChatMessagesBatch,
} from "./chat-storage";
import { getChatLivingRelationState, resolveLivingRelationScopeId } from "./chat-living-state";
import { loadChatScope, sessionMatchesChatScope } from "./chat-scope-storage";
import {
    generateChatCompletion,
    generateOfflineChatCompletion,
    flattenCompletionResult,
} from "./chat-engine";
import {
    generateGroupChatCompletion,
    generateGroupOfflineChatCompletion,
    parseGroupChatResponse,
} from "./group-chat-engine";
import {
    appendChatOfflineTurn,
    loadChatOfflineTurns,
    parseOfflineResponse,
    saveChatOfflineTurns,
    type ChatOfflineTurn,
} from "./chat-offline-storage";
import { buildOfflinePromptHistory } from "./offline-prompt-builder";
import {
    cleanStreamText,
    splitStreamPreviewSegments,
    stripLiteralTexts,
    stripXmlTagBlocks,
} from "./stream-preview";
import { chatAutomationPrompt, extractChatAutomation } from "./chat-automation";
import { getActiveUnreachableBlock } from "./life-engine-storage";
import {
    cancelBackgroundGeneration,
    cancelFollowUp,
    getBackgroundGeneratingSessionIds,
    isBackgroundReplyGenerating,
    scheduleFollowUp,
    subscribeBackgroundGenerationState,
} from "./follow-up-service";
import { cancelBailoutKey } from "./push-bailout-client";
import { recordBlackbox } from "./crash-blackbox";
import { enterActiveChatGenerationWindow } from "./world-llm-queue";
import {
    clearChatStreamPreview,
    updateChatStreamPreview,
} from "@/components/chat/chat-stream-preview";
import { parseAIResponse } from "./rich-message-parser";
import { isPendingChatGeneratedImageMessage } from "./generated-image-retry";
import {
    buildAssistantMessageDraft,
    canCarryFoldedPanel,
    captureChatGenerationContext,
    cleanEditableAssistantText,
    expandAssistantDraftWithDiceIfNeeded,
    finishMomentsCoverChange,
    handleToolExecution,
    isAbortLikeError,
    isSessionForegroundVisible,
    persistHiddenAssistantToolCall,
    persistHiddenToolResult,
    persistToolNotice,
    processGroupParts,
    scheduleGeneratedImageReplacement,
    splitAndSaveAIMessages,
    stripInvalidStickerParts,
    throwIfGenerationStopped,
    type AssistantMessageDraft,
    type ChatGenerationContextSnapshot,
    type ChatProcessorHooks,
    type GenerationRunGuard,
} from "./chat-response-processor";

export type ChatGenerationStatus = "idle" | "generating" | "error";

export interface OfflineStreamPreviewSnapshot {
    readonly content: string;
    readonly summary: string;
}

export interface ChatSessionGenerationSnapshot {
    readonly sessionId: string;
    readonly status: ChatGenerationStatus;
    readonly isGenerating: boolean;
    readonly isOfflineGenerating: boolean;
    readonly isFollowUpGenerating: boolean;
    readonly mode: "online" | "offline" | null;
    readonly runId: string | null;
    readonly lastError: string | null;
    readonly pendingOfflineUserText: string;
    readonly offlineStreamPreview: OfflineStreamPreviewSnapshot | null;
    readonly transientMessages: readonly ChatMessage[];
    readonly imageGenerationFailure: string | null;
    readonly updatedAt: number;
}

export type ChatGenerationEvent =
    | { type: "started"; sessionId: string; mode: "online" | "offline"; runId: string }
    | { type: "completed"; sessionId: string; mode: "online" | "offline"; runId: string }
    | { type: "stopped"; sessionId: string; mode: "online" | "offline" }
    | { type: "error"; sessionId: string; mode: "online" | "offline"; message: string }
    | { type: "toast"; sessionId: string; text: string; durationMs?: number }
    | { type: "call_trigger"; sessionId: string; callType: "voice" | "video"; characterName?: string }
    | {
        type: "automation";
        sessionId: string;
        source: string;
        actions: ReturnType<typeof extractChatAutomation>;
        ctx: ChatGenerationContextSnapshot;
    }
    | {
        type: "go_offline";
        sessionId: string;
        source: string;
        description: string;
        ctx: ChatGenerationContextSnapshot;
    }
    | { type: "messages_persisted"; sessionId: string; messages: ChatMessage[] }
    | { type: "offline_turn_saved"; sessionId: string; turn: ChatOfflineTurn }
    | { type: "offline_failed_restore_input"; sessionId: string; text: string };

export interface StartOnlineGenerationOptions {
    /** 显式历史（如重试、好友首聊）；缺省实时从 chat-storage 读取最新历史 */
    history?: ChatMessage[];
    /** 错误提示前缀，默认 "发送失败" */
    errorPrefix?: string;
    /** 仅本次生成使用的隐藏指令（指令重试） */
    retryInstruction?: string;
    /** 是否处于番外指令模式 */
    theaterMode?: boolean;
    /** 是否启用完整工具调用回调（默认 true；轻量首聊/重试可传 false 与旧 runManagedGeneration 对齐） */
    enableTools?: boolean;
    /** 是否跳过不可触达拦截（如用户点了「跳过等待」） */
    bypassUnreachable?: boolean;
    /** 角色拒收红包/转账/代付后是否自动补跑一轮回复（默认 true） */
    autoReplyOnDecline?: boolean;
    /** 可选兜底会话对象 */
    sessionFallback?: ChatSession;
}

export interface StartOfflineGenerationOptions {
    inputText: string;
    /** 强硬人设 <go_offline> 直切线下时的对质/找上门场景衔接（允许 inputText 为空直接由角色开场） */
    openingScenePrompt?: string;
    /** 指定基准 turns；缺省从 chat-offline-storage 读取 */
    turns?: ChatOfflineTurn[];
    /** 若指定 turnId，则截断该轮及之后记录后重试 */
    retryFromTurnId?: string;
    sessionFallback?: ChatSession;
}

export interface StartGenerationResult {
    started: boolean;
    skippedReason?: "missing_session" | "user_peer" | "unreachable" | "blocked_by_character" | "already_running" | "empty_input" | "missing_turn";
    runId?: string;
}

interface PendingNativeToolCall {
    id: string;
    name: string;
}

interface InternalOnlineRun {
    runId: string;
    sessionId: string;
    controller: AbortController;
    ctx: ChatGenerationContextSnapshot;
    pendingNativeToolCalls: PendingNativeToolCall[];
    streamAccum: string;
    streamTimer: ReturnType<typeof setTimeout> | null;
    lastStreamParseAt: number;
    pendingReplyRequest: boolean;
    releaseBusyWindow: () => void;
}

interface InternalOfflineRun {
    runId: string;
    sessionId: string;
    controller: AbortController;
    ctx: ChatGenerationContextSnapshot;
    inputText: string;
    streamAccum: string;
    streamTimer: ReturnType<typeof setTimeout> | null;
    lastStreamParseAt: number;
    releaseBusyWindow: () => void;
}

interface MutableSessionState {
    sessionId: string;
    onlineRunId: string | null;
    offlineRunId: string | null;
    followUpGenerating: boolean;
    lastError: string | null;
    pendingOfflineUserText: string;
    offlineStreamPreview: OfflineStreamPreviewSnapshot | null;
    transientMessages: ChatMessage[];
    imageGenerationFailure: string | null;
    updatedAt: number;
    snapshot: ChatSessionGenerationSnapshot;
}

export const CHAT_GENERATION_EVENT = "chat-generation-manager-event";

const activeOnlineRuns = new Map<string, InternalOnlineRun>();
const activeOfflineRuns = new Map<string, InternalOfflineRun>();
const sessionStates = new Map<string, MutableSessionState>();
const idleSnapshotsCache = new Map<string, ChatSessionGenerationSnapshot>();

const sessionSubscribers = new Map<string, Set<() => void>>();
const globalSubscribers = new Set<() => void>();
const eventSubscribers = new Set<(event: ChatGenerationEvent) => void>();

let allSnapshotsCache: ReadonlyMap<string, ChatSessionGenerationSnapshot> = new Map();
let followUpBridgeInitialized = false;
let replyRequestListenerBound = false;

function buildSnapshotFromState(state: MutableSessionState): ChatSessionGenerationSnapshot {
    const isOnlineGenerating = Boolean(state.onlineRunId);
    const isOfflineGenerating = Boolean(state.offlineRunId);
    const isFollowUpGenerating = state.followUpGenerating;
    const isGenerating = isOnlineGenerating || isFollowUpGenerating;
    const anyGenerating = isGenerating || isOfflineGenerating;
    const status: ChatGenerationStatus = anyGenerating
        ? "generating"
        : (state.lastError ? "error" : "idle");
    const mode: "online" | "offline" | null = isOnlineGenerating || isFollowUpGenerating
        ? "online"
        : (isOfflineGenerating ? "offline" : null);

    return Object.freeze({
        sessionId: state.sessionId,
        status,
        isGenerating,
        isOfflineGenerating,
        isFollowUpGenerating,
        mode,
        runId: state.onlineRunId || state.offlineRunId || null,
        lastError: state.lastError,
        pendingOfflineUserText: state.pendingOfflineUserText,
        offlineStreamPreview: state.offlineStreamPreview
            ? Object.freeze({ ...state.offlineStreamPreview })
            : null,
        transientMessages: Object.freeze([...state.transientMessages]),
        imageGenerationFailure: state.imageGenerationFailure,
        updatedAt: state.updatedAt,
    });
}

function getOrCreateIdleSnapshot(sessionId: string): ChatSessionGenerationSnapshot {
    let cached = idleSnapshotsCache.get(sessionId);
    if (!cached) {
        cached = Object.freeze({
            sessionId,
            status: "idle" as const,
            isGenerating: false,
            isOfflineGenerating: false,
            isFollowUpGenerating: false,
            mode: null,
            runId: null,
            lastError: null,
            pendingOfflineUserText: "",
            offlineStreamPreview: null,
            transientMessages: Object.freeze([]),
            imageGenerationFailure: null,
            updatedAt: 0,
        });
        idleSnapshotsCache.set(sessionId, cached);
    }
    return cached;
}

function getOrCreateSessionState(sessionId: string): MutableSessionState {
    let state = sessionStates.get(sessionId);
    if (!state) {
        const base: MutableSessionState = {
            sessionId,
            onlineRunId: null,
            offlineRunId: null,
            followUpGenerating: isBackgroundReplyGenerating(sessionId),
            lastError: null,
            pendingOfflineUserText: "",
            offlineStreamPreview: null,
            transientMessages: [],
            imageGenerationFailure: null,
            updatedAt: Date.now(),
            snapshot: getOrCreateIdleSnapshot(sessionId),
        };
        base.snapshot = buildSnapshotFromState(base);
        sessionStates.set(sessionId, base);
        state = base;
    }
    return state;
}

function rebuildAllSnapshotsCache(): void {
    const next = new Map<string, ChatSessionGenerationSnapshot>();
    for (const [sid, st] of sessionStates.entries()) {
        next.set(sid, st.snapshot);
    }
    allSnapshotsCache = next;
}

function notifySessionChanged(sessionId: string): void {
    const scoped = sessionSubscribers.get(sessionId);
    if (scoped) {
        scoped.forEach((listener) => {
            try { listener(); } catch { /* ignore */ }
        });
    }
    globalSubscribers.forEach((listener) => {
        try { listener(); } catch { /* ignore */ }
    });
}

function commitSessionState(sessionId: string, mutate: (state: MutableSessionState) => void): void {
    const state = getOrCreateSessionState(sessionId);
    mutate(state);
    state.updatedAt = Date.now();
    state.snapshot = buildSnapshotFromState(state);

    // 若该会话完全回归空闲且无任何残留错误/审批卡/生图错误，适时回收内存槽位
    const canEvict =
        !state.onlineRunId
        && !state.offlineRunId
        && !state.followUpGenerating
        && !state.lastError
        && !state.pendingOfflineUserText
        && !state.offlineStreamPreview
        && state.transientMessages.length === 0
        && !state.imageGenerationFailure;
    if (canEvict) {
        sessionStates.delete(sessionId);
    }
    rebuildAllSnapshotsCache();
    notifySessionChanged(sessionId);
}

function emitEvent(event: ChatGenerationEvent): void {
    eventSubscribers.forEach((listener) => {
        try { listener(event); } catch { /* ignore */ }
    });
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(CHAT_GENERATION_EVENT, { detail: event }));
    }
}

function createRunId(): string {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function stripForcedStoryPreview(text: string): string {
    return extractChatAutomation(text).text;
}

function clearOnlineRunTimers(run: InternalOnlineRun): void {
    if (run.streamTimer !== null) {
        clearTimeout(run.streamTimer);
        run.streamTimer = null;
    }
    run.streamAccum = "";
}

function clearOfflineRunTimers(run: InternalOfflineRun): void {
    if (run.streamTimer !== null) {
        clearTimeout(run.streamTimer);
        run.streamTimer = null;
    }
    run.streamAccum = "";
}

function isOnlineRunCurrent(sessionId: string, runId: string): boolean {
    const run = activeOnlineRuns.get(sessionId);
    return Boolean(run && run.runId === runId && !run.controller.signal.aborted);
}

function isOfflineRunCurrent(sessionId: string, runId: string): boolean {
    const run = activeOfflineRuns.get(sessionId);
    return Boolean(run && run.runId === runId && !run.controller.signal.aborted);
}

function trackNativeToolCalls(
    sessionId: string,
    runId: string,
    calls: PendingNativeToolCall[],
): void {
    const run = activeOnlineRuns.get(sessionId);
    if (!run || run.runId !== runId) return;
    const existingIds = new Set(run.pendingNativeToolCalls.map(c => c.id));
    for (const call of calls) {
        if (call.id && !existingIds.has(call.id)) {
            run.pendingNativeToolCalls.push(call);
            existingIds.add(call.id);
        }
    }
}

function resolveNativeToolCall(sessionId: string, runId: string, toolCallId: string): void {
    const run = activeOnlineRuns.get(sessionId);
    if (!run || run.runId !== runId) return;
    run.pendingNativeToolCalls = run.pendingNativeToolCalls.filter(call => call.id !== toolCallId);
}

function buildProcessorHooks(sessionId: string): ChatProcessorHooks {
    return {
        onToast: (text, durationMs) => {
            emitEvent({ type: "toast", sessionId, text, durationMs });
        },
        onImageGenerationFailure: (reason) => {
            commitSessionState(sessionId, (state) => {
                if (!state.imageGenerationFailure) {
                    state.imageGenerationFailure = reason;
                }
            });
        },
        onTransientMessage: (msg) => {
            commitSessionState(sessionId, (state) => {
                state.transientMessages = [...state.transientMessages, msg];
            });
        },
        onCallTrigger: (detail) => {
            emitEvent({
                type: "call_trigger",
                sessionId: detail.sessionId,
                callType: detail.type,
                characterName: detail.characterName,
            });
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("ai-call-trigger", {
                    detail: {
                        sessionId: detail.sessionId,
                        type: detail.type,
                        ...(detail.characterName ? { characterName: detail.characterName } : {}),
                    },
                }));
            }
        },
        onAutomationActions: (detail) => {
            emitEvent({
                type: "automation",
                sessionId: detail.sessionId,
                source: detail.source,
                actions: detail.actions,
                ctx: detail.ctx,
            });
        },
        onGoOffline: (detail) => {
            emitEvent({
                type: "go_offline",
                sessionId: detail.sessionId,
                source: detail.source,
                description: detail.description,
                ctx: detail.ctx,
            });
        },
        onMessagesPersisted: (messages) => {
            if (messages.length > 0) {
                emitEvent({ type: "messages_persisted", sessionId, messages });
            }
        },
    };
}

function resolveReplyRequestTargetSession(
    requestSessionId: string,
    requestCharacterId: string,
): ChatSession | null {
    const sessions = loadChatSessions();
    if (requestSessionId) {
        return sessions.find(item => item.id === requestSessionId) ?? null;
    }
    if (!requestCharacterId) return null;
    const scope = loadChatScope();
    const scopedMatch = sessions.find(item => (
        !item.isGroup
        && item.contactId === requestCharacterId
        && sessionMatchesChatScope(item, scope)
    ));
    if (scopedMatch) return scopedMatch;
    return sessions.find(item => !item.isGroup && item.contactId === requestCharacterId) ?? null;
}

/**
 * 幂等初始化全局后台桥接：
 * 1. 订阅 follow-up-service 后台生成状态并投影到 manager 快照；
 * 2. 全局接管 CHAT_REQUEST_REPLY_EVENT（防双触发 + 支持未挂载聊天室时后台响应）。
 */
export function ensureChatGenerationManagerBridge(): void {
    if (!followUpBridgeInitialized) {
        followUpBridgeInitialized = true;

        for (const sid of getBackgroundGeneratingSessionIds()) {
            commitSessionState(sid, (state) => {
                state.followUpGenerating = true;
            });
        }

        subscribeBackgroundGenerationState((sessionId, generating) => {
            commitSessionState(sessionId, (state) => {
                state.followUpGenerating = generating;
            });
        });
    }

    if (!replyRequestListenerBound && typeof window !== "undefined") {
        replyRequestListenerBound = true;
        window.addEventListener(CHAT_REQUEST_REPLY_EVENT, (event: Event) => {
            const detail = (event as CustomEvent<{
                sessionId?: string;
                characterId?: string;
                handled?: boolean;
                busy?: boolean;
            }>).detail;
            if (!detail || detail.handled) return;

            const requestSessionId = typeof detail.sessionId === "string" ? detail.sessionId : "";
            const requestCharacterId = typeof detail.characterId === "string" ? detail.characterId : "";
            const targetSession = resolveReplyRequestTargetSession(requestSessionId, requestCharacterId);
            if (!targetSession) return;

            // 先标 handled，杜绝同一事件被任何后续监听器重复处理
            detail.handled = true;

            if (activeOnlineRuns.has(targetSession.id) || isBackgroundReplyGenerating(targetSession.id)) {
                detail.busy = true;
                markPendingReplyRequestIfBusy(targetSession.id);
                return;
            }

            void startOnlineGeneration(targetSession.id, {
                enableTools: true,
                sessionFallback: targetSession,
            });
        });
    }
}

if (typeof window !== "undefined") {
    ensureChatGenerationManagerBridge();
}

// ── 订阅与查询 API（严格满足 useSyncExternalStore 不可变引用契约） ──

export function subscribeSessionGeneration(
    sessionId: string,
    listener: () => void,
): () => void {
    ensureChatGenerationManagerBridge();
    if (!sessionId) {
        globalSubscribers.add(listener);
        return () => { globalSubscribers.delete(listener); };
    }
    let scoped = sessionSubscribers.get(sessionId);
    if (!scoped) {
        scoped = new Set();
        sessionSubscribers.set(sessionId, scoped);
    }
    scoped.add(listener);
    return () => {
        const current = sessionSubscribers.get(sessionId);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) sessionSubscribers.delete(sessionId);
    };
}

export function getSessionGenerationSnapshot(sessionId: string): ChatSessionGenerationSnapshot {
    ensureChatGenerationManagerBridge();
    if (!sessionId) return getOrCreateIdleSnapshot("");
    const state = sessionStates.get(sessionId);
    if (state) return state.snapshot;
    if (isBackgroundReplyGenerating(sessionId)) {
        return getOrCreateSessionState(sessionId).snapshot;
    }
    return getOrCreateIdleSnapshot(sessionId);
}

export function subscribeAllGenerations(listener: () => void): () => void {
    ensureChatGenerationManagerBridge();
    globalSubscribers.add(listener);
    return () => {
        globalSubscribers.delete(listener);
    };
}

export function getAllGenerationSnapshots(): ReadonlyMap<string, ChatSessionGenerationSnapshot> {
    ensureChatGenerationManagerBridge();
    return allSnapshotsCache;
}

export function subscribeChatGenerationEvents(
    listener: (event: ChatGenerationEvent) => void,
): () => void {
    eventSubscribers.add(listener);
    return () => {
        eventSubscribers.delete(listener);
    };
}

export function isSessionGenerating(sessionId: string): boolean {
    ensureChatGenerationManagerBridge();
    return activeOnlineRuns.has(sessionId) || isBackgroundReplyGenerating(sessionId);
}

export function isSessionOfflineGenerating(sessionId: string): boolean {
    return activeOfflineRuns.has(sessionId);
}

export function getActiveGeneratingSessionIds(): string[] {
    ensureChatGenerationManagerBridge();
    const ids = new Set<string>();
    for (const sid of activeOnlineRuns.keys()) ids.add(sid);
    for (const sid of activeOfflineRuns.keys()) ids.add(sid);
    for (const sid of getBackgroundGeneratingSessionIds()) ids.add(sid);
    return Array.from(ids);
}

/** 若某会话当前正在生成，登记一次补跑请求（例如生成中途收到拉黑/解除拉黑系统事件）。 */
export function markPendingReplyRequestIfBusy(sessionId: string): boolean {
    const run = activeOnlineRuns.get(sessionId);
    if (!run || run.controller.signal.aborted) return false;
    run.pendingReplyRequest = true;
    return true;
}

// ── 临时审批卡 / 错误状态维护（跨卸载保留，供 UI 消费） ──

export function updateSessionTransientMessage(
    sessionId: string,
    msgId: string,
    updater: (msg: ChatMessage) => ChatMessage,
): void {
    if (!sessionStates.has(sessionId)) return;
    commitSessionState(sessionId, (state) => {
        state.transientMessages = state.transientMessages.map(m => (m.id === msgId ? updater(m) : m));
    });
}

export function removeSessionTransientMessage(sessionId: string, msgId: string): void {
    if (!sessionStates.has(sessionId)) return;
    commitSessionState(sessionId, (state) => {
        state.transientMessages = state.transientMessages.filter(m => m.id !== msgId);
    });
}

export function clearSessionTransientMessages(sessionId: string): void {
    if (!sessionStates.has(sessionId)) return;
    commitSessionState(sessionId, (state) => {
        state.transientMessages = [];
    });
}

export function clearSessionImageFailure(sessionId: string): void {
    if (!sessionStates.has(sessionId)) return;
    commitSessionState(sessionId, (state) => {
        state.imageGenerationFailure = null;
    });
}

export function clearSessionError(sessionId: string): void {
    if (!sessionStates.has(sessionId)) return;
    commitSessionState(sessionId, (state) => {
        state.lastError = null;
    });
}

// ── 核心任务调度：线上生成（单聊 / 群聊真并发） ──

export async function startOnlineGeneration(
    sessionId: string,
    options?: StartOnlineGenerationOptions,
): Promise<StartGenerationResult> {
    ensureChatGenerationManagerBridge();
    const ctx = captureChatGenerationContext(sessionId, options?.sessionFallback);
    if (!ctx) return { started: false, skippedReason: "missing_session" };
    if (ctx.isUserPeer) return { started: false, skippedReason: "user_peer" };

    // 角色反向拉黑当前用户期间：消息已被拒收，不触发 AI 聊天生成，也不安排追发
    if (!ctx.isGroup && ctx.contactId && loadChatAppSettings().livingInteractionEnabled !== false) {
        const livingScopeId = resolveLivingRelationScopeId({
            chatAccountId: ctx.chatAccountId,
            ownerUserEntityId: ctx.ownerUserEntityId,
            ownerUserId: ctx.ownerUserId,
        });
        if (getChatLivingRelationState(livingScopeId, ctx.contactId).blockedByCharacter) {
            cancelFollowUp(sessionId);
            return { started: false, skippedReason: "blocked_by_character" };
        }
    }

    if (!ctx.isGroup && !options?.bypassUnreachable) {
        const block = getActiveUnreachableBlock(ctx.contactId);
        if (block.blocked && block.status) {
            emitEvent({
                type: "toast",
                sessionId,
                text: `${ctx.characterName}正在${block.status.activity}，暂时没看到手机，可点击上方「跳过等待」`,
                durationMs: 2500,
            });
            return { started: false, skippedReason: "unreachable" };
        }
    }

    if (activeOnlineRuns.has(sessionId)) {
        return { started: false, skippedReason: "already_running" };
    }

    const runId = createRunId();
    const controller = new AbortController();
    const releaseBusyWindow = enterActiveChatGenerationWindow();
    const run: InternalOnlineRun = {
        runId,
        sessionId,
        controller,
        ctx,
        pendingNativeToolCalls: [],
        streamAccum: "",
        streamTimer: null,
        lastStreamParseAt: 0,
        pendingReplyRequest: false,
        releaseBusyWindow,
    };
    activeOnlineRuns.set(sessionId, run);
    clearChatStreamPreview(sessionId);

    commitSessionState(sessionId, (state) => {
        state.onlineRunId = runId;
        state.lastError = null;
    });
    emitEvent({ type: "started", sessionId, mode: "online", runId });
    recordBlackbox(
        "chat_bg:start",
        `sid=${sessionId.slice(-8)},group=${ctx.isGroup ? 1 : 0},active=${activeOnlineRuns.size},lm=${ctx.lowMemoryProtection ? 1 : 0}`,
    );

    const isCurrent = () => isOnlineRunCurrent(sessionId, runId);
    const guard: GenerationRunGuard = { signal: controller.signal, isActive: isCurrent };
    const hooks = buildProcessorHooks(sessionId);
    const enableTools = options?.enableTools !== false;
    const errorPrefix = options?.errorPrefix || "发送失败";
    const theaterMode = Boolean(options?.theaterMode);
    let shouldRunDeclineReply = false;
    let shouldTriggerPendingReplay = false;

    const scheduleSingleStreamPreview = (delta: string) => {
        if (!isCurrent()) return;
        run.streamAccum += delta;
        const intervalMs = ctx.lowMemoryProtection ? 100 : 50;
        const flush = () => {
            if (!isCurrent()) return;
            run.lastStreamParseAt = Date.now();
            updateChatStreamPreview(
                sessionId,
                {
                    texts: splitStreamPreviewSegments(
                        cleanStreamText(stripForcedStoryPreview(run.streamAccum), {
                            stripXmlTags: [...ctx.streamPreviewTagConfig.online],
                            stripLiterals: [...ctx.streamPreviewTagConfig.stripTexts],
                        }),
                    ),
                },
                ctx.lowMemoryProtection,
            );
        };
        const now = Date.now();
        const elapsed = now - run.lastStreamParseAt;
        if (elapsed >= intervalMs && run.streamTimer === null) {
            flush();
            return;
        }
        if (run.streamTimer === null) {
            const waitMs = Math.max(16, intervalMs - elapsed);
            run.streamTimer = setTimeout(() => {
                run.streamTimer = null;
                flush();
            }, waitMs);
        }
    };

    const scheduleGroupStreamPreview = (delta: string) => {
        if (!isCurrent()) return;
        run.streamAccum += delta;
        const flush = () => {
            if (!isCurrent()) return;
            run.lastStreamParseAt = Date.now();
            const rawParts = parseGroupChatResponse(run.streamAccum, new Map(ctx.groupNameToId));
            const parts = rawParts
                .filter(item => item.responseText.trim())
                .map(item => ({
                    characterId: item.characterId,
                    characterName: item.characterName,
                    texts: splitStreamPreviewSegments(
                        cleanStreamText(item.responseText, {
                            stripXmlTags: [...ctx.streamPreviewTagConfig.online],
                            stripLiterals: [...ctx.streamPreviewTagConfig.stripTexts],
                        }),
                    ),
                }));
            updateChatStreamPreview(sessionId, { parts }, ctx.lowMemoryProtection);
        };
        const now = Date.now();
        const elapsed = now - run.lastStreamParseAt;
        if (elapsed >= 100 && run.streamTimer === null) {
            flush();
            return;
        }
        if (run.streamTimer === null) {
            const waitMs = Math.max(16, 100 - elapsed);
            run.streamTimer = setTimeout(() => {
                run.streamTimer = null;
                flush();
            }, waitMs);
        }
    };

    const resetStreamBuffer = () => {
        clearOnlineRunTimers(run);
        clearChatStreamPreview(sessionId);
    };

    // 异步后台执行体：完全脱离任何 React 生命周期，切走/卸载 ChatRoom 仍完整运行到落盘
    void (async () => {
        try {
            // 让出 1 帧给 UI 绘制「生成中」状态后再做同步提示词装配
            await new Promise<void>(resolve => setTimeout(resolve, 16));
            if (!isCurrent()) return;

            let generationHistory: ChatMessage[] = options?.history
                ? [...options.history]
                : loadChatMessages(sessionId);
            const trimmedRetryInstruction = options?.retryInstruction?.trim();
            if (trimmedRetryInstruction) {
                generationHistory = [
                    ...generationHistory,
                    {
                        id: `_instruction_retry_${Date.now()}`,
                        sessionId,
                        role: "system",
                        content: `【本次重新生成额外要求】\n${trimmedRetryInstruction}\n只在本次重新生成中遵守；不要复述、解释或向用户展示这段隐藏要求。`,
                        status: "sent",
                        createdAt: new Date().toISOString(),
                    },
                ];
            }
            if (!ctx.isGroup) {
                const automationHint = chatAutomationPrompt({ ...ctx.sessionSnapshot });
                if (automationHint) {
                    generationHistory = [
                        ...generationHistory,
                        {
                            id: `_forced_story_capability_${Date.now()}`,
                            sessionId,
                            role: "system",
                            content: automationHint,
                            status: "sent",
                            createdAt: new Date().toISOString(),
                        },
                    ];
                }
            }

            if (ctx.isGroup) {
                const streamedImageReplacementTasks: Promise<unknown>[] = [];
                let pendingGroupReasoning: string | undefined;
                const attachedEditableRoundIds = new Set<string>();

                const results = await generateGroupChatCompletion(
                    { ...ctx.sessionSnapshot },
                    generationHistory,
                    {
                        onReasoning: (t) => { pendingGroupReasoning = t; },
                        onStreamDelta: scheduleGroupStreamPreview,
                        onTextPart: async (text, senderInfo, partOptions) => {
                            if (!isCurrent()) return;
                            resetStreamBuffer();
                            if (!enableTools || !text.trim() || !senderInfo) return;
                            const cleanedEditableText = cleanEditableAssistantText(text);
                            if (!cleanedEditableText) return;
                            const roundReasoning = pendingGroupReasoning;
                            pendingGroupReasoning = undefined;
                            const responseBatchId = partOptions?.responseBatchId || createResponseBatchId();
                            const rawResponseText = partOptions?.rawResponseText ?? text;
                            const responseRoundId = senderInfo.responseRoundId || createResponseRoundId();
                            const editableResponseText = senderInfo.editableResponseText
                                || `[${senderInfo.characterName}]: ${cleanedEditableText}`;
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
                            const {
                                parts: rawParts,
                                stateValues,
                                freshStateValues,
                                statusPanel,
                                innerMonologue,
                            } = parseAIResponse(text, previousState);
                            const parts = stripInvalidStickerParts(ctx, rawParts, senderInfo.characterId);
                            let attachedState = false;
                            const partDrafts: AssistantMessageDraft[] = [];
                            for (const part of parts) {
                                throwIfGenerationStopped(guard);
                                if (!part.content.trim() && !part.mediaType) continue;
                                const attachHere = !attachedState && canCarryFoldedPanel(part);
                                const draft = buildAssistantMessageDraft(ctx, part, {
                                    sessionId,
                                    role: "assistant",
                                    content: part.content,
                                    mediaType: part.mediaType,
                                    mediaData: part.mediaData,
                                    responseBatchId,
                                    rawResponseText: takeBatchRawText(),
                                    responseRoundId,
                                    editableResponseText: takeRoundEditableText(),
                                    statusPanel: attachHere && statusPanel ? statusPanel : undefined,
                                    statusRegionMode: ctx.customStatusActive && attachHere && statusPanel ? "custom" as const : undefined,
                                    innerMonologue: attachHere && innerMonologue ? innerMonologue : undefined,
                                    reasoningText: attachHere ? roundReasoning : undefined,
                                    stateValues: attachHere && stateValues.length > 0 ? stateValues : undefined,
                                    freshStateValues: attachHere ? freshStateValues : undefined,
                                    senderCharacterId: senderInfo.characterId,
                                    senderName: senderInfo.characterName,
                                }, guard);
                                throwIfGenerationStopped(guard);
                                partDrafts.push(...expandAssistantDraftWithDiceIfNeeded(sessionId, draft));
                                if (attachHere) attachedState = true;
                            }
                            if (!attachedState && (statusPanel || innerMonologue || roundReasoning || stateValues.length > 0)) {
                                throwIfGenerationStopped(guard);
                                partDrafts.push({
                                    sessionId,
                                    role: "assistant",
                                    content: "",
                                    mediaType: undefined,
                                    responseBatchId,
                                    rawResponseText: takeBatchRawText(),
                                    responseRoundId,
                                    editableResponseText: takeRoundEditableText(),
                                    statusPanel,
                                    statusRegionMode: ctx.customStatusActive && statusPanel ? "custom" as const : undefined,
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
                                        streamedImageReplacementTasks.push(
                                            scheduleGeneratedImageReplacement(ctx, saved, senderInfo.characterId, guard, hooks),
                                        );
                                    }
                                }
                                hooks.onMessagesPersisted?.(savedMsgs);
                            }
                        },
                        ...(enableTools ? {
                            onToolNotice: (notice) => {
                                if (!isCurrent()) return;
                                persistToolNotice(sessionId, notice, hooks);
                            },
                            onToolResult: (content, toolOpts) => {
                                if (!isCurrent()) return;
                                persistHiddenToolResult(sessionId, content, toolOpts?.toolExecutionId);
                            },
                            onToolAssistantTurn: (content, turnOpts) => {
                                if (!isCurrent()) return;
                                persistHiddenAssistantToolCall(sessionId, content, turnOpts);
                            },
                            onToolExecution: (toolResults, _historyContent, execOpts) => {
                                if (!isCurrent()) return;
                                handleToolExecution(ctx, toolResults, guard, execOpts?.toolExecutionId, hooks);
                            },
                            onNativeToolAssistantTurn: async ({
                                content,
                                rawContent,
                                reasoning,
                                openRouterReasoningDetails,
                                toolCalls,
                            }) => {
                                if (!isCurrent()) return;
                                const visibleResults = parseGroupChatResponse(content, new Map(ctx.groupNameToId))
                                    .filter(item => item.responseText.trim());
                                if (visibleResults.length > 0) {
                                    await processGroupParts(
                                        ctx,
                                        visibleResults,
                                        guard,
                                        { roundReasoning: reasoning, instantReveal: ctx.lowMemoryProtection },
                                        hooks,
                                    );
                                }
                                throwIfGenerationStopped(guard);
                                const firstActorName = typeof toolCalls[0]?.args?.actorName === "string"
                                    ? toolCalls[0].args.actorName.trim()
                                    : "";
                                const firstActor = ctx.groupCharacters.find(item => item.name === firstActorName);
                                pushChatMessage({
                                    sessionId,
                                    role: "assistant",
                                    content: "",
                                    rawResponseText: rawContent,
                                    nativeToolCalls: toolCalls,
                                    nativeToolReasoning: reasoning,
                                    nativeToolOpenRouterReasoningDetails: openRouterReasoningDetails,
                                    senderCharacterId: firstActor?.id,
                                    senderName: firstActorName || firstActor?.name,
                                });
                                trackNativeToolCalls(
                                    sessionId,
                                    runId,
                                    toolCalls.map(call => ({ id: call.id, name: call.name })),
                                );
                            },
                            onNativeToolResult: ({ toolCallId, name, content, toolExecutionId }) => {
                                if (!isCurrent()) return;
                                pushChatMessage({
                                    sessionId,
                                    role: "tool",
                                    content,
                                    mediaType: "tool_result",
                                    toolExecutionId,
                                    nativeToolResult: { toolCallId, name, content },
                                });
                                resolveNativeToolCall(sessionId, runId, toolCallId);
                            },
                        } : {}),
                    },
                    {
                        signal: controller.signal,
                        appTags: theaterMode ? ["group_chat"] : undefined,
                    },
                );
                if (!isCurrent()) return;
                if (streamedImageReplacementTasks.length > 0) {
                    await Promise.allSettled(streamedImageReplacementTasks);
                    throwIfGenerationStopped(guard);
                }
                await processGroupParts(
                    ctx,
                    results,
                    guard,
                    { roundReasoning: pendingGroupReasoning, instantReveal: ctx.lowMemoryProtection },
                    hooks,
                );
            } else {
                let lastSendResult: Awaited<ReturnType<typeof splitAndSaveAIMessages>> | undefined;
                let pendingReasoning: string | undefined;
                const streamOnline = isSessionStreamingEnabled(ctx.sessionSnapshot, true);

                const cr = await generateChatCompletion(
                    { ...ctx.sessionSnapshot },
                    generationHistory,
                    {
                        appTags: theaterMode ? ["chat"] : ["chat", "text"],
                        allowMomentsCoverChange: true,
                        signal: controller.signal,
                    },
                    {
                        onReasoning: (t) => { pendingReasoning = t; },
                        onStreamDelta: scheduleSingleStreamPreview,
                        onTextPart: async (text, _senderInfo, partOpts) => {
                            if (!isCurrent()) return;
                            resetStreamBuffer();
                            if (!enableTools) return;
                            if (text.trim()) {
                                const reasoningText = pendingReasoning;
                                pendingReasoning = undefined;
                                lastSendResult = await splitAndSaveAIMessages(
                                    ctx,
                                    text,
                                    { ...partOpts, ...guard, reasoningText, instantReveal: streamOnline },
                                    hooks,
                                );
                            }
                        },
                        ...(enableTools ? {
                            onToolNotice: (notice) => {
                                if (!isCurrent()) return;
                                persistToolNotice(sessionId, notice, hooks);
                            },
                            onToolResult: (content, toolOpts) => {
                                if (!isCurrent()) return;
                                persistHiddenToolResult(sessionId, content, toolOpts?.toolExecutionId);
                            },
                            onToolAssistantTurn: (content, turnOpts) => {
                                if (!isCurrent()) return;
                                persistHiddenAssistantToolCall(sessionId, content, turnOpts);
                            },
                            onNativeToolAssistantTurn: async ({
                                content,
                                rawContent,
                                reasoning,
                                openRouterReasoningDetails,
                                toolCalls,
                            }) => {
                                if (!isCurrent()) return;
                                if (content.trim()) {
                                    await splitAndSaveAIMessages(
                                        ctx,
                                        content,
                                        { ...guard, reasoningText: reasoning, instantReveal: streamOnline },
                                        hooks,
                                    );
                                }
                                if (!isCurrent()) return;
                                const carrier = pushChatMessage({
                                    sessionId,
                                    role: "assistant",
                                    content: "",
                                    rawResponseText: rawContent,
                                    nativeToolCalls: toolCalls,
                                    nativeToolReasoning: reasoning,
                                    nativeToolOpenRouterReasoningDetails: openRouterReasoningDetails,
                                });
                                hooks.onMessagesPersisted?.([carrier]);
                                trackNativeToolCalls(
                                    sessionId,
                                    runId,
                                    toolCalls.map(call => ({ id: call.id, name: call.name })),
                                );
                            },
                            onNativeToolResult: ({ toolCallId, name, content, toolExecutionId }) => {
                                if (!isCurrent()) return;
                                const msg = pushChatMessage({
                                    sessionId,
                                    role: "tool",
                                    content,
                                    mediaType: "tool_result",
                                    toolExecutionId,
                                    nativeToolResult: { toolCallId, name, content },
                                });
                                hooks.onMessagesPersisted?.([msg]);
                                resolveNativeToolCall(sessionId, runId, toolCallId);
                            },
                            onToolExecution: (toolResults, _historyContent, execOpts) => {
                                if (!isCurrent()) return;
                                handleToolExecution(ctx, toolResults, guard, execOpts?.toolExecutionId, hooks);
                            },
                        } : {}),
                    },
                );
                if (!isCurrent()) return;

                if (!enableTools) {
                    lastSendResult = await splitAndSaveAIMessages(
                        ctx,
                        flattenCompletionResult(cr),
                        { ...guard, reasoningText: pendingReasoning, instantReveal: streamOnline },
                        hooks,
                    );
                }

                await finishMomentsCoverChange(ctx, cr.coverChange, guard, hooks);
                if (!isCurrent()) return;

                if (lastSendResult) {
                    // 合法「已读不回」、刚刚拉黑用户、或直切线下时：切断客服反射，不安排追发并取消既有追发
                    if (lastSendResult.readOnly || lastSendResult.blockedUserNow || lastSendResult.goOffline) {
                        cancelFollowUp(sessionId);
                    } else {
                        scheduleFollowUp(sessionId, 0, lastSendResult.stateValues);
                    }
                    if (lastSendResult.triggerCall) {
                        hooks.onCallTrigger?.({
                            sessionId,
                            type: lastSendResult.triggerCall,
                            characterName: ctx.characterName,
                        });
                    }
                    // 退还转账/红包防破功：本轮已附带可见气泡或明确已读不回时，绝不强制补跑第二轮
                    shouldRunDeclineReply = Boolean(lastSendResult.hasDecline)
                        && !lastSendResult.hasVisible
                        && !lastSendResult.readOnly
                        && options?.autoReplyOnDecline !== false;
                }
            }

            recordBlackbox(
                "chat_bg:done",
                `sid=${sessionId.slice(-8)},group=${ctx.isGroup ? 1 : 0},fg=${isSessionForegroundVisible(sessionId) ? 1 : 0}`,
            );
            emitEvent({ type: "completed", sessionId, mode: "online", runId });
        } catch (error: unknown) {
            if (!isCurrent() || isAbortLikeError(error)) return;
            const detail = error instanceof Error ? error.message : String(error);
            recordBlackbox("chat_bg:error", `sid=${sessionId.slice(-8)},err=${detail.slice(0, 60)}`);
            commitSessionState(sessionId, (state) => {
                state.lastError = detail;
            });
            emitEvent({ type: "toast", sessionId, text: `${errorPrefix}：${detail}`, durationMs: 3500 });
            emitEvent({ type: "error", sessionId, mode: "online", message: detail });
            const errorMsg = pushChatMessage({
                sessionId,
                role: "system",
                content: `⚠️ ${errorPrefix}: ${detail}`,
            });
            hooks.onMessagesPersisted?.([errorMsg]);
        } finally {
            resetStreamBuffer();
            const currentRun = activeOnlineRuns.get(sessionId);
            if (currentRun && currentRun.runId === runId) {
                shouldTriggerPendingReplay = currentRun.pendingReplyRequest;
                activeOnlineRuns.delete(sessionId);
                commitSessionState(sessionId, (state) => {
                    if (state.onlineRunId === runId) state.onlineRunId = null;
                });
            } else if (!activeOnlineRuns.has(sessionId)) {
                commitSessionState(sessionId, (state) => {
                    state.onlineRunId = null;
                });
            }
            releaseBusyWindow();
        }

        if (shouldTriggerPendingReplay) {
            void startOnlineGeneration(sessionId, { theaterMode, enableTools: true });
        } else if (shouldRunDeclineReply) {
            void startOnlineGeneration(sessionId, {
                history: loadChatMessages(sessionId),
                theaterMode,
                enableTools: false,
                autoReplyOnDecline: false,
            });
        }
    })();

    return { started: true, runId };
}

// ── 核心任务调度：线下模式生成（单聊 / 群聊真并发） ──

export async function startOfflineGeneration(
    sessionId: string,
    options: StartOfflineGenerationOptions,
): Promise<StartGenerationResult> {
    ensureChatGenerationManagerBridge();
    const ctx = captureChatGenerationContext(sessionId, options.sessionFallback);
    if (!ctx) return { started: false, skippedReason: "missing_session" };
    if (activeOfflineRuns.has(sessionId)) {
        return { started: false, skippedReason: "already_running" };
    }

    let baseTurns = options.turns ? [...options.turns] : loadChatOfflineTurns(sessionId);
    let currentText = options.inputText.trim();
    const openingScenePrompt = options.openingScenePrompt?.trim() || "";

    if (options.retryFromTurnId) {
        const idx = baseTurns.findIndex(t => t.id === options.retryFromTurnId);
        if (idx < 0) return { started: false, skippedReason: "missing_turn" };
        const targetTurn = baseTurns[idx];
        currentText = targetTurn.userContent.trim();
        if (!currentText) return { started: false, skippedReason: "empty_input" };
        baseTurns = baseTurns.slice(0, idx);
        saveChatOfflineTurns(sessionId, baseTurns);
    } else if (!currentText && !openingScenePrompt && !(ctx.isGroup && ctx.isSpectator)) {
        return { started: false, skippedReason: "empty_input" };
    }

    const runId = createRunId();
    const controller = new AbortController();
    const releaseBusyWindow = enterActiveChatGenerationWindow();
    const run: InternalOfflineRun = {
        runId,
        sessionId,
        controller,
        ctx,
        inputText: currentText,
        streamAccum: "",
        streamTimer: null,
        lastStreamParseAt: 0,
        releaseBusyWindow,
    };
    activeOfflineRuns.set(sessionId, run);

    commitSessionState(sessionId, (state) => {
        state.offlineRunId = runId;
        state.pendingOfflineUserText = currentText;
        state.offlineStreamPreview = null;
        state.lastError = null;
    });
    emitEvent({ type: "started", sessionId, mode: "offline", runId });

    const isCurrent = () => isOfflineRunCurrent(sessionId, runId);

    const onOfflineDelta = (delta: string) => {
        if (!isCurrent()) return;
        run.streamAccum += delta;
        const intervalMs = ctx.lowMemoryProtection ? 100 : 50;
        const flush = () => {
            if (!isCurrent()) return;
            run.lastStreamParseAt = Date.now();
            const previewRaw = stripLiteralTexts(run.streamAccum, [...ctx.streamPreviewTagConfig.stripTexts]);
            const parsed = parseOfflineResponse(previewRaw, ctx.streamPreviewTagConfig.summaryTag);
            const hideTags = [ctx.streamPreviewTagConfig.summaryTag, ...ctx.streamPreviewTagConfig.offlineThinking];
            const previewContent = (parsed.content
                ? stripXmlTagBlocks(parsed.content, hideTags)
                : stripXmlTagBlocks(previewRaw, hideTags)
                    .replace(/<\/?(?:content|summary|thinking|thought|think)>/gi, "")
                    .replace(/<[^>]+>/g, "")
            ).trim();
            commitSessionState(sessionId, (state) => {
                if (state.offlineRunId === runId) {
                    state.offlineStreamPreview = { content: previewContent, summary: parsed.summary };
                }
            });
        };
        const now = Date.now();
        const elapsed = now - run.lastStreamParseAt;
        if (elapsed >= intervalMs && run.streamTimer === null) {
            flush();
            return;
        }
        if (run.streamTimer === null) {
            const waitMs = Math.max(16, intervalMs - elapsed);
            run.streamTimer = setTimeout(() => {
                run.streamTimer = null;
                flush();
            }, waitMs);
        }
    };

    void (async () => {
        try {
            const mutableSession: ChatSession = { ...ctx.sessionSnapshot };
            let history = buildOfflinePromptHistory(mutableSession, baseTurns, currentText);
            if (openingScenePrompt) {
                const recentOnline = loadChatMessages(sessionId)
                    .filter(m => (m.role === "user" || m.role === "assistant") && !m.isRetracted && m.content.trim())
                    .slice(-12)
                    .map(m => `${m.role === "user" ? ctx.userName : ctx.characterName}：${m.content.replace(/\s+/g, " ").trim().slice(0, 240)}`)
                    .join("\n");
                history = [
                    ...history,
                    {
                        id: `_go_offline_scene_${Date.now()}`,
                        sessionId,
                        role: "system",
                        content: [
                            `【承接线上对话直切线下现场】`,
                            `你刚刚决定不再隔着手机拉扯，而是直接切入线下当面对质/见面。`,
                            `现场衔接：${openingScenePrompt}`,
                            recentOnline ? `刚才线上最近的对话：\n${recentOnline}` : "",
                            `请直接以角色视角写出线下见面/找上门的这一幕开场，自然承接刚才的情绪与冲突；不要替${ctx.userName}决定言行或反应，也不要提及任何系统提示。`,
                        ].filter(Boolean).join("\n"),
                        status: "sent",
                        createdAt: new Date().toISOString(),
                    },
                ];
            }
            const result = ctx.isGroup
                ? await generateGroupOfflineChatCompletion(mutableSession, history, {
                    signal: controller.signal,
                    onStreamDelta: onOfflineDelta,
                })
                : await generateOfflineChatCompletion(mutableSession, history, {
                    signal: controller.signal,
                    onStreamDelta: onOfflineDelta,
                });
            if (!isCurrent()) return;

            const assistantContent = result.content.trim() || result.rawText.trim();
            if (!assistantContent) throw new Error("AI 没有返回线下正文");
            if (!result.summary.trim()) {
                emitEvent({ type: "toast", sessionId, text: `未提取到 <${result.summaryTag}> 摘要` });
            }
            const saved = appendChatOfflineTurn({
                sessionId,
                userContent: currentText,
                assistantContent,
                summary: result.summary.trim(),
                summaryTag: result.summaryTag,
                rawText: result.rawText,
                reasoningText: result.reasoning,
                thinkingText: result.thinking,
                thinkingTag: result.thinkingTag,
            });
            emitEvent({ type: "offline_turn_saved", sessionId, turn: saved });
            emitEvent({ type: "completed", sessionId, mode: "offline", runId });
        } catch (error: unknown) {
            if (!isCurrent() || isAbortLikeError(error)) return;
            const detail = error instanceof Error ? error.message : String(error);
            commitSessionState(sessionId, (state) => {
                state.lastError = detail;
            });
            emitEvent({ type: "offline_failed_restore_input", sessionId, text: currentText });
            emitEvent({
                type: "toast",
                sessionId,
                text: `${options.retryFromTurnId ? "线下重试失败" : "线下生成失败"}: ${detail}`,
                durationMs: 3000,
            });
            emitEvent({ type: "error", sessionId, mode: "offline", message: detail });
        } finally {
            clearOfflineRunTimers(run);
            const current = activeOfflineRuns.get(sessionId);
            if (current && current.runId === runId) {
                activeOfflineRuns.delete(sessionId);
                commitSessionState(sessionId, (state) => {
                    if (state.offlineRunId === runId) {
                        state.offlineRunId = null;
                        state.pendingOfflineUserText = "";
                        state.offlineStreamPreview = null;
                    }
                });
            }
            releaseBusyWindow();
        }
    })();

    return { started: true, runId };
}

// ── 停止任务（线上 / 线下 / 联动 follow-up 后台生成） ──

export function stopSessionGeneration(
    sessionId: string,
    options?: { mode?: "online" | "offline" | "all"; silent?: boolean },
): boolean {
    const mode = options?.mode ?? "online";
    let stopped = false;

    if (mode === "online" || mode === "all") {
        const onlineRun = activeOnlineRuns.get(sessionId);
        if (onlineRun) {
            clearOnlineRunTimers(onlineRun);
            onlineRun.controller.abort();
            activeOnlineRuns.delete(sessionId);
            onlineRun.releaseBusyWindow();
            stopped = true;
            if (onlineRun.pendingNativeToolCalls.length > 0) {
                for (const call of onlineRun.pendingNativeToolCalls) {
                    pushChatMessage({
                        sessionId,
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
        }
        if (isBackgroundReplyGenerating(sessionId)) {
            stopped = true;
        }
        cancelBackgroundGeneration(sessionId);
        cancelBailoutKey(`reply:${sessionId}`);
        clearChatStreamPreview(sessionId);
        commitSessionState(sessionId, (state) => {
            state.onlineRunId = null;
            state.followUpGenerating = false;
        });
        if (stopped) {
            recordBlackbox("chat_bg:stop", `sid=${sessionId.slice(-8)},mode=online`);
            emitEvent({ type: "stopped", sessionId, mode: "online" });
            if (!options?.silent) {
                emitEvent({ type: "toast", sessionId, text: "已停止本轮生成" });
            }
        }
    }

    if (mode === "offline" || mode === "all") {
        const offlineRun = activeOfflineRuns.get(sessionId);
        if (offlineRun) {
            const restoreText = offlineRun.inputText;
            clearOfflineRunTimers(offlineRun);
            offlineRun.controller.abort();
            activeOfflineRuns.delete(sessionId);
            offlineRun.releaseBusyWindow();
            stopped = true;
            commitSessionState(sessionId, (state) => {
                state.offlineRunId = null;
                state.pendingOfflineUserText = "";
                state.offlineStreamPreview = null;
            });
            if (restoreText) {
                emitEvent({ type: "offline_failed_restore_input", sessionId, text: restoreText });
            }
            recordBlackbox("chat_bg:stop", `sid=${sessionId.slice(-8)},mode=offline`);
            emitEvent({ type: "stopped", sessionId, mode: "offline" });
            if (!options?.silent) {
                emitEvent({ type: "toast", sessionId, text: "已停止线下生成" });
            }
        }
    }

    return stopped;
}

/** 辅助查询：判断会话最后一条消息是否仍为待回复的用户消息（已读不回 / 被拒收均不再视为待回复）。 */
export function hasPendingUserMessageForReply(sessionId: string): boolean {
    const last = getLastSessionMessage(sessionId);
    if (!last || last.role !== "user") return false;
    if (last.status === "read" || last.status === "rejected") return false;
    return true;
}
