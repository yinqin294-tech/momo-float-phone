
// lib/chat-response-processor.ts
// 纯后台聊天回复解析、气泡动作副作用执行与落盘引擎（零 React / DOM 依赖）。
// 铁律：一切身份、用户账号、群成员与配置均从启动瞬间冻结的 ChatGenerationContextSnapshot 读取，
// 严禁在异步回调中重新读取全局当前活跃账号，确保生成中途切号/切房间绝对零串户。

import {
    type ChatMessage,
    type StateValue,
    createResponseBatchId,
    createResponseRoundId,
    getLatestCharacterStateValues,
    getLatestCharacterStateValuesBatch,
    getLatestStateValues,
    loadChatAppSettings,
    loadChatMessages,
    loadChatSessions,
    markSessionUserMessagesRead,
    pushChatMessage,
    pushChatMessagesBatch,
    resolveChatCharacterAvatar,
    retractChatMessage,
    saveChatSessions,
    syncGroupActivityMessageSnapshot,
} from "./chat-storage";
import { applyGroupActivityOpsFromAI } from "./group-activity";
import {
    resolveLivingRelationScopeId,
    setBlockedByCharacter,
    setEmotionalResidue,
    setMomentsBlockedByCharacter,
} from "./chat-living-state";
import { maybeScheduleIntercessionReevalFromChat } from "./chat-living-reeval";
import { parseAIResponse, type ParsedMessagePart } from "./rich-message-parser";
import { resolveOrAutoPlaceLocationForChat } from "./facing-map-location";
import { extractChatAutomation } from "./chat-automation";
import { applyListeningRoomReply } from "./listen-together";
import { isCalendarLinkedToApps } from "./calendar-storage";
import {
    consumeJustRecoveredContext,
    recordChatLifeDecision,
    upsertLifeCommitment,
} from "./life-engine-storage";
import { recordCalendarRemindersFromInteraction } from "./life-memory-bridge";
import { proposeScheduleChangeFromInteraction } from "./world-schedule-engine";
import { setCharacterLocationShared } from "./world-schedule-settings";
import { sendBrowserNotification } from "./browser-notification";
import { dispatchChatMessageNotice } from "./chat-notification-events";
import { buildEditableGroupRoundText } from "./group-chat-engine";
import { recordBlackbox } from "./crash-blackbox";
import { enqueuePostReplyTask } from "./post-reply-queue";
import { getMusicControlBridge } from "./music-control-bridge";
import { findPlayableMatch, getNeteaseLyrics, getNeteaseSongDetail } from "./music-service";
import type { ToolResult } from "./tool-executor";
import { resolveEffectiveUserAccountId } from "./account-storage";
import {
    createCharPayForMeRequest,
    executeCharCancelOrderProposal,
    executeCharGiftToUserProposal,
    executeCharRefundProposal,
    executeCharShopBuyProposal,
} from "./shop-char-life-engine";
import {
    formatShopProductShareForPrompt,
    resolveRealShopProductForCharacterShare,
} from "./shop-chat-share";
import {
    sendGroupRedPacket as sendRealGroupRedPacket,
    sendTransfer as sendRealTransfer,
    validateAndApplyAiProposal,
} from "./account-transactions";
import { getCharAccountId } from "./account-types";
import {
    createPendingChatGeneratedImageData,
    generateAndApplyChatGeneratedImage,
    isPendingChatGeneratedImageMessage,
} from "./generated-image-retry";
import { applyChatMomentsCover } from "./chat-moments-cover";
import type { ChatCompletionResult } from "./chat-engine";
import {
    formatChatDiceResultMessage,
    matchChatScreenEffectRule,
    rollChatDiceFace,
} from "./chat-screen-effects";
import { abortableDelay } from "./abort-utils";
import { isGroupMuted } from "./group-admin";
import { makeUserEntityId } from "./entity-id";
import { applyAiIntelProposal } from "./intel-engine";
import {
    TRANSIENT_MESSAGE_PREFIX,
    applyAIGroupAdminAction,
    canCarryFoldedPanel,
    handleAIMediaAction,
    handleGroupPaymentRequestAction,
    handleGroupRedPacketAction,
    handleGroupTransferAction,
    isAbortLikeError,
    isSessionForegroundVisible,
    stripInvalidStickerParts,
    throwIfGenerationStopped,
    type AssistantMessageDraft,
    type ChatGenerationContextSnapshot,
    type ChatProcessorHooks,
    type GenerationRunGuard,
} from "./chat-generation-context";

export * from "./chat-generation-context";

/**
 * 骰子前移落盘升级：
 * 若角色发送的纯文本气泡命中内置骰子规则（整条消息就是 🎲），直接在落盘阶段原地转为
 * mediaType="dice" + diceFace，并紧随其后追加系统点数旁白消息。
 * 这样即便用户在生成期间切走并卸载聊天室，骰子点数与旁白也绝不丢失、绝不重复落盘。
 */
export function expandAssistantDraftWithDiceIfNeeded(
    sessionId: string,
    draft: AssistantMessageDraft,
): AssistantMessageDraft[] {
    if (draft.role !== "assistant" || draft.mediaType || !draft.content) {
        return [draft];
    }
    const hit = matchChatScreenEffectRule(draft.content);
    if (!hit || hit.effect !== "dice") {
        return [draft];
    }
    const face = rollChatDiceFace();
    const diceDraft: AssistantMessageDraft = {
        ...draft,
        mediaType: "dice",
        mediaData: {
            ...draft.mediaData,
            diceFace: face,
        },
    };
    const asideDraft: AssistantMessageDraft = {
        sessionId,
        role: "system",
        content: formatChatDiceResultMessage(face),
    };
    return [diceDraft, asideDraft];
}

export function buildAssistantMessageDraft(
    ctx: ChatGenerationContextSnapshot,
    part: ParsedMessagePart,
    draft: AssistantMessageDraft,
    guard?: GenerationRunGuard,
): AssistantMessageDraft {
    if (draft.mediaType === "tool_notice") return draft;

    if (part.mediaType === "location") {
        const rawLabel = part.mediaData?.label?.trim();
        if (!rawLabel) return draft;
        const resolved = resolveOrAutoPlaceLocationForChat({
            label: rawLabel,
            role: "assistant",
            characterId: draft.senderCharacterId || ctx.contactId,
            characterName: draft.senderName || ctx.characterName || "对方",
            identityId: ctx.userIdentityId,
            userName: ctx.userName || "你",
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
}

export function scheduleGeneratedImageReplacement(
    ctx: ChatGenerationContextSnapshot,
    message: ChatMessage,
    characterId?: string,
    guard?: GenerationRunGuard,
    hooks?: ChatProcessorHooks,
): Promise<ChatMessage | null> {
    if (!isPendingChatGeneratedImageMessage(message)) return Promise.resolve(null);
    return generateAndApplyChatGeneratedImage(message, characterId || ctx.contactId, { signal: guard?.signal })
        .catch(error => {
            if (!isAbortLikeError(error)) {
                console.warn("[ImageGeneration] Failed to generate chat image:", error);
                const reason = error instanceof Error ? error.message : String(error);
                hooks?.onImageGenerationFailure?.(reason);
            }
            return null;
        });
}

export async function autoPlayMusic(
    ctx: ChatGenerationContextSnapshot,
    title: string,
    charName: string,
    artist?: string,
    hooks?: ChatProcessorHooks,
): Promise<void> {
    const musicBridge = getMusicControlBridge();
    if (!musicBridge) {
        console.warn("[AutoPlay] MusicPlayer not available");
        return;
    }
    try {
        const found = await findPlayableMatch(title, artist);
        if (!found) {
            const playMsg = pushChatMessage({
                sessionId: ctx.sessionId,
                role: "system",
                content: `${charName}播放了「${title}」`,
                mediaType: "music_notify",
            });
            const failMsg = pushChatMessage({
                sessionId: ctx.sessionId,
                role: "system",
                content: "没有找到这个音乐哦~",
                mediaType: "music_not_found",
                mediaData: { musicTitle: title },
            });
            hooks?.onMessagesPersisted?.([playMsg, failMsg]);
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
        const okMsg = pushChatMessage({
            sessionId: ctx.sessionId,
            role: "system",
            content: `${charName}播放了「${playedTitle}」`,
            mediaType: "music_notify",
        });
        hooks?.onMessagesPersisted?.([okMsg]);
    } catch (err) {
        console.warn("[AutoPlay] Failed:", err);
        const playMsg = pushChatMessage({
            sessionId: ctx.sessionId,
            role: "system",
            content: `${charName}播放了「${title}」`,
            mediaType: "music_notify",
        });
        const failMsg = pushChatMessage({
            sessionId: ctx.sessionId,
            role: "system",
            content: "没有找到这个音乐哦~",
        });
        hooks?.onMessagesPersisted?.([playMsg, failMsg]);
    }
}

export function persistHiddenToolResult(
    sessionId: string,
    content?: string,
    toolExecutionId?: string,
): void {
    if (!content) return;
    pushChatMessage({
        sessionId,
        role: "tool",
        content,
        mediaType: "tool_result",
        toolExecutionId,
    });
}

export function persistHiddenAssistantToolCall(
    sessionId: string,
    content?: string,
    options?: {
        responseBatchId?: string;
        responseRoundId?: string;
        senderCharacterId?: string;
        senderName?: string;
    },
): void {
    if (!content) return;
    pushChatMessage({
        sessionId,
        role: "assistant",
        content,
        mediaType: "tool_call",
        responseBatchId: options?.responseBatchId,
        responseRoundId: options?.responseRoundId,
        senderCharacterId: options?.senderCharacterId,
        senderName: options?.senderName,
    });
}

export function persistToolNotice(
    sessionId: string,
    content?: string,
    hooks?: ChatProcessorHooks,
): ChatMessage | null {
    if (!content) return null;
    const msg = pushChatMessage({
        sessionId,
        role: "system",
        content,
        mediaType: "tool_notice",
    });
    hooks?.onMessagesPersisted?.([msg]);
    return msg;
}

export async function finishMomentsCoverChange(
    ctx: ChatGenerationContextSnapshot,
    change: ChatCompletionResult["coverChange"],
    guard: GenerationRunGuard,
    hooks?: ChatProcessorHooks,
): Promise<void> {
    if (!change) return;
    try {
        throwIfGenerationStopped(guard);
        if (change.action.kind === "generate") {
            hooks?.onToast?.("正在生成朋友圈封面…");
        }
        const applied = await applyChatMomentsCover({ ...ctx.sessionSnapshot }, change.request, change.action, guard.signal);
        if (applied) persistToolNotice(ctx.sessionId, "已更换朋友圈封面", hooks);
    } catch (error) {
        if (!guard.signal?.aborted && !isAbortLikeError(error)) {
            persistToolNotice(
                ctx.sessionId,
                `朋友圈封面更新失败：${error instanceof Error ? error.message : "请稍后重试"}`,
                hooks,
            );
        }
    }
}

export function handleToolExecution(
    ctx: ChatGenerationContextSnapshot,
    results: ToolResult[],
    guard?: GenerationRunGuard,
    toolExecutionId?: string,
    hooks?: ChatProcessorHooks,
): void {
    throwIfGenerationStopped(guard);
    const pending = results.find(result => result.pendingApproval && result.pendingRequest);
    if (pending?.pendingRequest) {
        throwIfGenerationStopped(guard);
        const transientMsg: ChatMessage = {
            id: `${TRANSIENT_MESSAGE_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            sessionId: ctx.sessionId,
            role: "system",
            content: pending.pendingRequest.content,
            status: "sent",
            createdAt: new Date().toISOString(),
            mediaType: "memory_write_request",
            mediaData: {
                memoryContent: pending.pendingRequest.content,
                memoryReason: pending.pendingRequest.reason,
                memoryImportance: pending.pendingRequest.importance,
                memoryRequestStatus: "pending",
            },
        };
        hooks?.onTransientMessage?.(transientMsg);
    }
    const persistedAttachments: ChatMessage[] = [];
    for (const result of results) {
        for (const att of result.mediaAttachments || []) {
            throwIfGenerationStopped(guard);
            const msg = pushChatMessage({
                sessionId: ctx.sessionId,
                role: "assistant",
                content: att.title || "",
                mediaType: "media_file",
                mediaUrl: att.url,
                mediaData: { fileType: att.type, fileName: att.title },
                toolExecutionId,
                ...(ctx.isGroup ? {
                    senderCharacterId: result.actorCharacterId,
                    senderName: result.actorName,
                } : {}),
            });
            persistedAttachments.push(msg);
        }
    }
    if (persistedAttachments.length > 0) {
        hooks?.onMessagesPersisted?.(persistedAttachments);
    }
}

/**
 * 群聊一轮回复解析、气泡动作副作用执行与批量落盘（纯后台，不依赖 ChatRoom 是否挂载）。
 */
export async function processGroupParts(
    ctx: ChatGenerationContextSnapshot,
    results: { characterId: string; characterName: string; responseText: string }[],
    guard?: GenerationRunGuard,
    options?: {
        roundReasoning?: string;
        instantReveal?: boolean;
    },
    hooks?: ChatProcessorHooks,
): Promise<{ totalPersistedCount: number }> {
    throwIfGenerationStopped(guard);
    const responseRoundId = createResponseRoundId();
    const editableResponseText = buildEditableGroupRoundText(results);
    let roundEditableAttached = !editableResponseText;
    const takeRoundEditableText = (): string | undefined => {
        if (roundEditableAttached) return undefined;
        roundEditableAttached = true;
        return editableResponseText;
    };
    let reasoningAttached = !options?.roundReasoning;
    const takeRoundReasoning = (): string | undefined => {
        if (reasoningAttached) return undefined;
        reasoningAttached = true;
        return options?.roundReasoning;
    };

    const pendingImageTasks: Array<{ message: ChatMessage; characterId: string }> = [];
    const currentStateByCharacter = getLatestCharacterStateValuesBatch(results.map(r => r.characterId));
    const getCurrentStateForCharacter = (characterId: string): StateValue[] => (
        currentStateByCharacter.get(characterId) || []
    );

    type PendingGroupPersistItem = {
        draft: AssistantMessageDraft;
        characterId: string;
        noticeSender?: string;
        noticeBody?: string;
    };
    const pendingPersistItems: PendingGroupPersistItem[] = [];
    const noticeQueue: Array<{ noticeBody?: string }> = [];
    let totalPersistedCount = 0;

    const flushPendingPersistItems = () => {
        if (pendingPersistItems.length === 0) return;
        const batchSnapshot = pendingPersistItems.splice(0, pendingPersistItems.length);
        const savedList = pushChatMessagesBatch(batchSnapshot.map(item => item.draft));
        totalPersistedCount += savedList.length;
        for (let i = 0; i < savedList.length; i += 1) {
            const saved = savedList[i];
            const meta = batchSnapshot[i];
            if (isPendingChatGeneratedImageMessage(saved)) {
                pendingImageTasks.push({ message: saved, characterId: meta.characterId });
            }
            const noticeText = meta.noticeBody
                ? `${meta.noticeSender || saved.senderName || "群成员"}: ${meta.noticeBody}`.slice(0, 80)
                : undefined;
            noticeQueue.push({ noticeBody: noticeText });
        }
        if (savedList.length > 0) {
            hooks?.onMessagesPersisted?.(savedList);
        }
    };

    const latestSession = loadChatSessions().find(item => item.id === ctx.sessionId) ?? ctx.sessionSnapshot;

    for (const r of results) {
        throwIfGenerationStopped(guard);
        if (!(latestSession.participantIds || ctx.participantIds).includes(r.characterId)) continue;
        if (isGroupMuted(latestSession, r.characterId)) continue;

        const responseBatchId = createResponseBatchId();
        let batchRawAttached = !r.responseText;
        const takeBatchRawText = (): string | undefined => {
            if (batchRawAttached) return undefined;
            batchRawAttached = true;
            return r.responseText;
        };
        const groupResponseText = applyListeningRoomReply(r.responseText, ctx.sessionId, r.characterId, responseBatchId);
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
            groupChainOps,
            groupPollOps,
        } = parseAIResponse(groupResponseText, getCurrentStateForCharacter(r.characterId));

        if ((groupChainOps && groupChainOps.length > 0) || (groupPollOps && groupPollOps.length > 0)) {
            const actorChar = ctx.groupCharacters.find(c => c.id === r.characterId);
            const appliedActivities = applyGroupActivityOpsFromAI({
                ownerUserId: ctx.ownerUserId,
                scopeKind: "chat_group",
                scopeId: ctx.sessionId,
                actorId: r.characterId,
                actorName: r.characterName,
                actorAvatar: resolveChatCharacterAvatar(actorChar) || undefined,
                actorKind: "character",
                chainOps: groupChainOps || [],
                pollOps: groupPollOps || [],
            });
            for (const updatedChain of appliedActivities.updatedChains) {
                syncGroupActivityMessageSnapshot(ctx.sessionId, "chain", updatedChain);
            }
            for (const updatedPoll of appliedActivities.updatedPolls) {
                syncGroupActivityMessageSnapshot(ctx.sessionId, "poll", updatedPoll);
            }
        }

        const groupShopShareParts: ParsedMessagePart[] = [];
        if (groupAccountProposals && groupAccountProposals.length > 0) {
            for (const prop of groupAccountProposals) {
                if (prop.kind === "shop_share_product") {
                    const snap = resolveRealShopProductForCharacterShare(prop.query, r.characterId, prop.skuHint);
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
            const lockedGroupSessionId = ctx.sessionId;
            const lockedGroupCharId = r.characterId;
            // 严守多用户隔离铁律：直接使用启动时冻结的 ownerUserEntityId / ownerUserId
            const lockedGroupTargetUserId = ctx.ownerUserEntityId || ctx.ownerUserId || "";
            const lockedGroupName = ctx.groupName || "群聊";
            const lockedParticipantIds = [...(ctx.participantIds.length ? ctx.participantIds : [r.characterId])].filter(Boolean);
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
                        if (count > 0 && isSessionForegroundVisible(scope.sessionId)) {
                            hooks?.onToast?.(`📌 已记入日历备忘：${remindersToSave[0].date.slice(5)} ${remindersToSave[0].title}`);
                        }
                    }
                },
            });
        }

        const parts = [...stripInvalidStickerParts(ctx, rawParts, r.characterId), ...groupShopShareParts];
        let attachedState = false;
        for (const part of parts) {
            throwIfGenerationStopped(guard);
            if (part.mediaType === "voice_call" || part.mediaType === "video_call") {
                if (ctx.isSpectator) continue;
                const callType = part.mediaType === "voice_call" ? "voice" : "video";
                hooks?.onCallTrigger?.({
                    sessionId: ctx.sessionId,
                    type: callType,
                    characterName: r.characterName,
                });
                continue;
            }
            if (part.mediaType === "accept_red_packet") {
                throwIfGenerationStopped(guard);
                flushPendingPersistItems();
                const claimer = part.mediaData?.claimer || r.characterName;
                const owner = part.mediaData?.owner;
                handleGroupRedPacketAction(ctx, "accept", claimer, owner, claimer === r.characterName ? r.characterId : undefined, hooks);
                continue;
            }
            if (part.mediaType === "decline_red_packet") {
                throwIfGenerationStopped(guard);
                flushPendingPersistItems();
                const claimer = part.mediaData?.claimer || r.characterName;
                const owner = part.mediaData?.owner;
                handleGroupRedPacketAction(ctx, "decline", claimer, owner, claimer === r.characterName ? r.characterId : undefined, hooks);
                continue;
            }
            if (part.mediaType === "accept_transfer") {
                throwIfGenerationStopped(guard);
                flushPendingPersistItems();
                const claimer = part.mediaData?.claimer || r.characterName;
                const owner = part.mediaData?.owner;
                handleGroupTransferAction(ctx, "accept", claimer, owner, claimer === r.characterName ? r.characterId : undefined, hooks);
                continue;
            }
            if (part.mediaType === "decline_transfer") {
                throwIfGenerationStopped(guard);
                flushPendingPersistItems();
                const claimer = part.mediaData?.claimer || r.characterName;
                const owner = part.mediaData?.owner;
                handleGroupTransferAction(ctx, "decline", claimer, owner, claimer === r.characterName ? r.characterId : undefined, hooks);
                continue;
            }
            if (part.mediaType === "accept_payment_request") {
                throwIfGenerationStopped(guard);
                flushPendingPersistItems();
                const claimer = part.mediaData?.claimer || r.characterName;
                const owner = part.mediaData?.owner;
                handleGroupPaymentRequestAction(ctx, "accept", claimer, owner, hooks);
                continue;
            }
            if (part.mediaType === "decline_payment_request") {
                throwIfGenerationStopped(guard);
                flushPendingPersistItems();
                const claimer = part.mediaData?.claimer || r.characterName;
                const owner = part.mediaData?.owner;
                handleGroupPaymentRequestAction(ctx, "decline", claimer, owner, hooks);
                continue;
            }
            if (part.mediaType === "group_admin_notice") {
                throwIfGenerationStopped(guard);
                const applied = applyAIGroupAdminAction(ctx, r.characterId, part.mediaData);
                if (!applied) continue;
                pendingPersistItems.push({
                    characterId: r.characterId,
                    draft: {
                        sessionId: ctx.sessionId,
                        role: "assistant",
                        content: applied.content,
                        mediaType: "group_admin_notice",
                        mediaData: applied.mediaData,
                        responseBatchId,
                        rawResponseText: takeBatchRawText(),
                        responseRoundId,
                        editableResponseText: takeRoundEditableText(),
                        senderCharacterId: r.characterId,
                        senderName: applied.senderName,
                    },
                });
                continue;
            }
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
                        sessionId: ctx.sessionId,
                        role: "assistant",
                        content: pokeContent,
                        mediaType: "poke",
                        mediaData: { pokeSender, pokeTarget },
                        responseBatchId,
                        rawResponseText: takeBatchRawText(),
                        responseRoundId,
                        editableResponseText: takeRoundEditableText(),
                        senderCharacterId: r.characterId,
                        senderName: pokeSender,
                    },
                });
                continue;
            }

            throwIfGenerationStopped(guard);
            let effectivePartMediaData = part.mediaData;
            if (part.mediaType === "red_packet") {
                const rawAmount = Math.round(Number(part.mediaData?.amount ?? 0));
                const rawCount = Math.max(1, Math.round(Number(part.mediaData?.count) || 1));
                const poolRes = rawAmount > 0 && rawAmount >= rawCount
                    ? sendRealGroupRedPacket({
                        fromAccountId: getCharAccountId(r.characterId),
                        amount: rawAmount,
                        count: rawCount,
                        groupId: ctx.sessionId,
                        groupName: ctx.groupName || "群聊",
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
            if (part.mediaType === "transfer") {
                const rawAmount = Math.round(Number(part.mediaData?.amount ?? 0));
                const recipientName = part.mediaData?.recipientName?.trim();
                const matchedChar = recipientName ? ctx.groupCharacters.find(c => c.name === recipientName) : undefined;
                const matchedUser = !matchedChar && recipientName
                    ? ctx.groupUsers.find(u => u.name === recipientName)
                    : (!matchedChar && (!recipientName || recipientName === ctx.userName || recipientName === "你")
                        ? { ownerUserId: ctx.ownerUserId || "", name: ctx.userName || "你" }
                        : undefined);
                const toAccountId = matchedChar
                    ? getCharAccountId(matchedChar.id)
                    : (matchedUser?.ownerUserId
                        ? resolveEffectiveUserAccountId(matchedUser.ownerUserId)
                        : (matchedUser ? ctx.targetUserAccountId : null));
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
                    ...(matchedUser?.ownerUserId ? { recipientId: makeUserEntityId(matchedUser.ownerUserId), recipientName: matchedUser.name } : {}),
                    ...(trRes.ok && trRes.tx
                        ? { accountTxId: trRes.tx.id, walletTransactionId: trRes.tx.id }
                        : { walletTransactionId: "story_only" }),
                };
            }

            const attachHere = !attachedState && canCarryFoldedPanel(part);
            const draft = buildAssistantMessageDraft(ctx, part, {
                sessionId: ctx.sessionId,
                role: "assistant",
                content: part.content,
                mediaType: part.mediaType,
                mediaData: effectivePartMediaData,
                responseBatchId,
                rawResponseText: takeBatchRawText(),
                responseRoundId,
                editableResponseText: takeRoundEditableText(),
                statusPanel: attachHere && statusPanel ? statusPanel : undefined,
                statusRegionMode: ctx.customStatusActive && attachHere && statusPanel ? "custom" as const : undefined,
                innerMonologue: attachHere && innerMonologue ? innerMonologue : undefined,
                reasoningText: takeRoundReasoning(),
                stateValues: attachHere && stateValues.length > 0 ? stateValues : undefined,
                freshStateValues: attachHere ? freshStateValues : undefined,
                senderCharacterId: r.characterId,
                senderName: r.characterName,
            }, guard);
            throwIfGenerationStopped(guard);
            if (attachHere) attachedState = true;
            const expandedDrafts = expandAssistantDraftWithDiceIfNeeded(ctx.sessionId, draft);
            for (let di = 0; di < expandedDrafts.length; di += 1) {
                const itemDraft = expandedDrafts[di];
                const body = di === 0
                    ? (itemDraft.content.trim()
                        || (itemDraft.mediaType === "media_file" && itemDraft.mediaData?.fileType === "image" && itemDraft.mediaData?.label
                            ? `发了一张照片: ${itemDraft.mediaData.label}`
                            : (itemDraft.mediaType ? "发来一条消息" : "")))
                    : "";
                pendingPersistItems.push({
                    characterId: r.characterId,
                    noticeSender: r.characterName,
                    noticeBody: body || undefined,
                    draft: itemDraft,
                });
            }
        }

        if (!attachedState && (statusPanel || innerMonologue || stateValues.length > 0)) {
            throwIfGenerationStopped(guard);
            pendingPersistItems.push({
                characterId: r.characterId,
                draft: {
                    sessionId: ctx.sessionId,
                    role: "assistant",
                    content: "",
                    responseBatchId,
                    rawResponseText: takeBatchRawText(),
                    responseRoundId,
                    editableResponseText: takeRoundEditableText(),
                    statusPanel,
                    statusRegionMode: ctx.customStatusActive && statusPanel ? "custom" as const : undefined,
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

    flushPendingPersistItems();
    const effectiveInstantReveal = ctx.lowMemoryProtection || Boolean(options?.instantReveal);
    recordBlackbox(
        "group:save_done",
        `msgs=${totalPersistedCount},reveal=${noticeQueue.length},instant=${effectiveInstantReveal ? 1 : 0}`,
    );

    const lastNoticeBody = [...noticeQueue].reverse().find(item => item.noticeBody)?.noticeBody;
    if (lastNoticeBody) {
        dispatchChatMessageNotice({
            sessionId: ctx.sessionId,
            senderName: ctx.groupName || "群聊",
            body: lastNoticeBody,
            isGroup: true,
            ownerUserId: ctx.ownerUserId,
            chatAccountId: ctx.chatAccountId,
        });
    }

    if (pendingImageTasks.length > 0) {
        for (const task of pendingImageTasks) {
            throwIfGenerationStopped(guard);
            await scheduleGeneratedImageReplacement(ctx, task.message, task.characterId, guard, hooks);
        }
        throwIfGenerationStopped(guard);
    }

    // 跨 APP 托人说情重评（群聊）：严格使用启动冻结的 ownerScopeId，无拉黑关系时 O(1) 跳过
    if (totalPersistedCount > 0 && !ctx.isSpectator && loadChatAppSettings().livingInteractionEnabled !== false) {
        const livingScopeId = resolveLivingRelationScopeId({
            chatAccountId: ctx.chatAccountId,
            ownerUserEntityId: ctx.ownerUserEntityId,
            ownerUserId: ctx.ownerUserId,
        });
        const latestRepliesSummary = results
            .map(item => `${item.characterName}：${item.responseText}`)
            .join("\n");
        maybeScheduleIntercessionReevalFromChat({
            ownerScopeId: livingScopeId,
            sessionId: ctx.sessionId,
            isGroup: true,
            groupName: ctx.groupName,
            groupParticipantIds: ctx.participantIds,
            recentMessages: loadChatMessages(ctx.sessionId, 10),
            latestAssistantText: latestRepliesSummary,
            batchId: responseRoundId,
            mediatorLabel: ctx.groupName || "群聊",
        });
    }

    return { totalPersistedCount };
}

/**
 * 单聊回复拆分、气泡动作副作用执行与落盘（纯后台，零 React 依赖）。
 */
export async function splitAndSaveAIMessages(
    ctx: ChatGenerationContextSnapshot,
    aiResponseText: string,
    options?: {
        responseBatchId?: string;
        rawResponseText?: string;
        reasoningText?: string;
        instantReveal?: boolean;
    } & GenerationRunGuard,
    hooks?: ChatProcessorHooks,
): Promise<{ hasVisible: boolean; stateValues: StateValue[]; triggerCall?: "voice" | "video"; hasDecline?: boolean; readOnly?: boolean; blockedUserNow?: boolean; goOffline?: string }> {
    throwIfGenerationStopped(options);
    const responseBatchId = options?.responseBatchId || createResponseBatchId();
    const automaticActions = extractChatAutomation(aiResponseText);
    aiResponseText = automaticActions.text;
    aiResponseText = applyListeningRoomReply(aiResponseText, ctx.sessionId, ctx.contactId, responseBatchId);
    const rawResponseText = options?.rawResponseText
        ? extractChatAutomation(options.rawResponseText).text
        : aiResponseText;
    const previousState = ctx.isGroup
        ? getLatestStateValues(ctx.sessionId)
        : getLatestCharacterStateValues(ctx.contactId);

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
        liveStateOps,
    } = parseAIResponse(aiResponseText, previousState);

    const livingEnabled = !ctx.isGroup && Boolean(ctx.contactId) && loadChatAppSettings().livingInteractionEnabled !== false;
    const isReadOnlyRequested = livingEnabled && Boolean(liveStateOps?.readOnly);
    const blockedUserNow = livingEnabled && liveStateOps?.blockUser === "block";
    const goOfflineScene = livingEnabled ? (liveStateOps?.goOffline?.trim() || undefined) : undefined;
    const livingScopeId = livingEnabled
        ? resolveLivingRelationScopeId({
            chatAccountId: ctx.chatAccountId,
            ownerUserEntityId: ctx.ownerUserEntityId,
            ownerUserId: ctx.ownerUserId,
        })
        : null;
    if (livingEnabled && livingScopeId && liveStateOps) {
        if (liveStateOps.residue !== undefined) {
            setEmotionalResidue(livingScopeId, ctx.contactId, liveStateOps.residue || null);
        }
        if (liveStateOps.moments) {
            setMomentsBlockedByCharacter(livingScopeId, ctx.contactId, liveStateOps.moments === "block");
        }
        if (liveStateOps.blockUser) {
            setBlockedByCharacter(
                livingScopeId,
                ctx.contactId,
                liveStateOps.blockUser === "block",
                liveStateOps.residue || undefined,
            );
        }
        if (isReadOnlyRequested) {
            markSessionUserMessagesRead(ctx.sessionId);
        }
    }

    const charN = ctx.characterName;
    const userN = ctx.userName;
    const targetUserAcctId = ctx.targetUserAccountId;
    const validatedShopShareParts: ParsedMessagePart[] = [];

    if (!ctx.isGroup && ctx.contactId && accountProposals && accountProposals.length > 0) {
        const charAcctId = getCharAccountId(ctx.contactId);
        for (const prop of accountProposals) {
            if (prop.kind === "spend") {
                validateAndApplyAiProposal({
                    kind: "spend",
                    charAccountId: charAcctId,
                    targetUserAccountId: targetUserAcctId,
                    amount: prop.amount,
                    title: prop.title,
                    category: prop.category,
                    ...(prop.paymentHint ? { paymentHint: prop.paymentHint } : {}),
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
                    hooks?.onToast?.(`💳 ${charN}提议为你开通副卡，请到钱包确认`);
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
                    hooks?.onToast?.(`💰 ${charN}发起收款请求，请到钱包确认`);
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
                    characterId: ctx.contactId,
                    productName: prop.productName,
                    amount: prop.amount,
                    targetUserAccountId: targetUserAcctId,
                    ...(prop.paymentHint ? { paymentHint: prop.paymentHint } : {}),
                });
                if (buyRes.ok && buyRes.order) {
                    hooks?.onToast?.(`🛍️ ${charN}下单购买了「${prop.productName}」`);
                }
            } else if (prop.kind === "shop_gift") {
                const giftRes = await executeCharGiftToUserProposal({
                    characterId: ctx.contactId,
                    productName: prop.productName,
                    amount: prop.amount,
                    giftNote: prop.giftNote,
                    targetUserAccountId: targetUserAcctId,
                });
                if (giftRes.ok && giftRes.order) {
                    hooks?.onToast?.(`🎁 ${charN}给你寄出了一份神秘礼物包裹，可在商城订单查看物流`);
                }
            } else if (prop.kind === "shop_pay_for_me") {
                const pfmRes = createCharPayForMeRequest({
                    characterId: ctx.contactId,
                    productName: prop.productName,
                    amount: prop.amount,
                    note: prop.note,
                    targetUserAccountId: targetUserAcctId,
                });
                if (pfmRes.ok) {
                    hooks?.onToast?.(`💳 ${charN}发起了「${prop.productName}」代付请求，请到商城/钱包确认`);
                }
            } else if (prop.kind === "shop_cancel") {
                const cancelRes = executeCharCancelOrderProposal({
                    characterId: ctx.contactId,
                    keyword: prop.keyword,
                });
                if (cancelRes.ok) {
                    hooks?.onToast?.(`📦 ${charN}已取消未发货订单`);
                }
            } else if (prop.kind === "shop_refund") {
                const refundRes = await executeCharRefundProposal({
                    characterId: ctx.contactId,
                    keyword: prop.keyword,
                    reasonDetail: prop.reason,
                });
                if (refundRes.ok) {
                    hooks?.onToast?.(`↩️ ${charN}已提交售后退款申请`);
                }
            } else if (prop.kind === "shop_share_product") {
                const snap = resolveRealShopProductForCharacterShare(prop.query, ctx.contactId, prop.skuHint);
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
                    clientCharacterId: ctx.contactId,
                    targetName: prop.targetName,
                    channelHint: prop.channelHint,
                    gradeHint: prop.gradeHint,
                    executorHint: prop.executorHint,
                });
                if (intelRes.ok && intelRes.commission) {
                    hooks?.onToast?.(`🕵️ ${charN}已委托${intelRes.commission.executorName}调查「${intelRes.commission.targetName}」（预计 ${intelRes.commission.durationHours}h）`);
                }
            }
        }
    }

    if (!ctx.isGroup && isCalendarLinkedToApps()) {
        consumeJustRecoveredContext(ctx.contactId);
        if (locationShareUpdate !== undefined) {
            setCharacterLocationShared(ctx.contactId, locationShareUpdate);
            hooks?.onToast?.(locationShareUpdate ? `📍 ${charN}已向你开启地图位置共享` : `📍 ${charN}已关闭地图位置共享`);
        }
        if (lifeStatusUpdate) {
            recordChatLifeDecision(ctx.contactId, lifeStatusUpdate);
        }
        const changeProposal = scheduleChangeProposal ?? lifeStatusUpdate;
        if (changeProposal?.activity) {
            proposeScheduleChangeFromInteraction({
                characterId: ctx.contactId,
                source: "chat",
                activity: changeProposal.activity,
                location: changeProposal.location,
                availability: changeProposal.availability,
                durationMinutes: changeProposal.durationMinutes,
                note: scheduleChangeProposal?.note,
            });
        }
        if (lifeCommitmentUpdate) {
            upsertLifeCommitment(ctx.contactId, lifeCommitmentUpdate);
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
                characterIds: [ctx.contactId],
                reminders: remindersToSave,
                source: "chat",
                alsoWriteUserCalendar: true,
                sourceLabel: `与${charN}的约定`,
            });
            for (const rem of remindersToSave) {
                upsertLifeCommitment(ctx.contactId, {
                    kind: "once",
                    title: rem.title,
                    targetDate: rem.date,
                    detail: rem.location ? `地点：${rem.location}` : undefined,
                });
            }
            if (count > 0) {
                hooks?.onToast?.(`📌 已记入日历备忘：${remindersToSave[0].date.slice(5)} ${remindersToSave[0].title}`);
            }
        }
    }

    if (!ctx.isGroup && characterRemarkForUser) {
        const normalizedRemark = characterRemarkForUser.replace(/[\r\n]/g, " ").trim().slice(0, 20);
        if (normalizedRemark) {
            const updatedAt = new Date().toISOString();
            const sessions = loadChatSessions();
            const index = sessions.findIndex(item => item.id === ctx.sessionId);
            if (index >= 0) {
                sessions[index] = {
                    ...sessions[index],
                    characterRemarkForUser: normalizedRemark,
                    characterRemarkForUserUpdatedAt: updatedAt,
                };
                saveChatSessions(sessions);
            }
            if (typeof window !== "undefined") {
                window.dispatchEvent(new CustomEvent("chat-character-remark-updated", {
                    detail: { sessionId: ctx.sessionId, remark: normalizedRemark, updatedAt },
                }));
            }
        }
    }

    const parts = [...stripInvalidStickerParts(ctx, rawParts), ...validatedShopShareParts];
    throwIfGenerationStopped(options);

    if (isReadOnlyRequested) {
        // 合法「已读不回」静默拦截：不要求 filteredParts.length === 0（兼容自定义预设输出 <STATE> 等残余数值行）。
        // 先保留退还/拒收红包转账等无气泡动作，并正常落盘本轮 [状态栏] / [内心] / 状态值更新（无气泡静默载体）；
        // 丢弃本轮全部气泡正文，绝不写入 assistant 聊天气泡。
        let readOnlyHasDecline = false;
        for (const p of parts) {
            throwIfGenerationStopped(options);
            if (
                p.mediaType === "accept_red_packet" || p.mediaType === "decline_red_packet"
                || p.mediaType === "accept_transfer" || p.mediaType === "decline_transfer"
                || p.mediaType === "accept_payment_request" || p.mediaType === "decline_payment_request"
            ) {
                if (
                    p.mediaType === "decline_red_packet"
                    || p.mediaType === "decline_transfer"
                    || p.mediaType === "decline_payment_request"
                ) {
                    readOnlyHasDecline = true;
                }
                handleAIMediaAction(ctx, p.mediaType, hooks);
            }
        }
        markSessionUserMessagesRead(ctx.sessionId);
        if (statusPanel || innerMonologue || options?.reasoningText || freshStateValues.length > 0) {
            throwIfGenerationStopped(options);
            const silentStatusMsg = pushChatMessage({
                sessionId: ctx.sessionId,
                role: "assistant",
                content: "",
                responseBatchId,
                mediaData: { readOnlySilentStatus: true },
                statusPanel: statusPanel || undefined,
                statusRegionMode: ctx.customStatusActive && statusPanel ? "custom" as const : undefined,
                innerMonologue: innerMonologue || undefined,
                reasoningText: options?.reasoningText,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
            });
            hooks?.onMessagesPersisted?.([silentStatusMsg]);
        }
        hooks?.onAutomationActions?.({
            sessionId: ctx.sessionId,
            source: responseBatchId,
            actions: automaticActions,
            ctx,
        });
        if (goOfflineScene) {
            hooks?.onGoOffline?.({
                sessionId: ctx.sessionId,
                source: responseBatchId,
                description: goOfflineScene,
                ctx,
            });
        }
        return {
            hasVisible: false,
            stateValues,
            triggerCall: undefined,
            hasDecline: readOnlyHasDecline,
            readOnly: true,
            blockedUserNow,
            goOffline: goOfflineScene,
        };
    }

    let triggerCall: "voice" | "video" | undefined;
    let hasDecline = false;
    const filteredParts: typeof parts = [];
    const afterPublishEffects: Array<((message: ChatMessage) => Promise<unknown> | void) | undefined> = [];
    const pushFilteredPart = (
        part: (typeof parts)[number],
        afterPublish?: (message: ChatMessage) => Promise<unknown> | void,
    ) => {
        filteredParts.push(part);
        afterPublishEffects.push(afterPublish);
    };

    for (const p of parts) {
        throwIfGenerationStopped(options);
        if (p.mediaType === "voice_call") { triggerCall = "voice"; continue; }
        if (p.mediaType === "video_call") { triggerCall = "video"; continue; }
        if (p.mediaType === "meeting_invite") {
            if (ctx.isGroup) continue;
            pushFilteredPart({
                ...p,
                content: p.content || `${charN}发出了线下见面邀请`,
                mediaData: {
                    ...p.mediaData,
                    meetingInviteStatus: "pending",
                    meetingInviteCharacterId: ctx.contactId,
                    meetingInviteCharacterName: charN,
                },
            });
            continue;
        }
        if (p.mediaType === "accept_iou" || p.mediaType === "decline_iou" || p.mediaType === "forgive_iou") {
            if (!ctx.isGroup && ctx.contactId) {
                const charAcctId = getCharAccountId(ctx.contactId);
                if (p.mediaType === "forgive_iou") {
                    const res = validateAndApplyAiProposal({
                        kind: "forgive_iou",
                        charAccountId: charAcctId,
                    });
                    if (res.applied) {
                        const sys = pushChatMessage({
                            sessionId: ctx.sessionId,
                            role: "system",
                            content: `${charN}免除了借条，转为赠与记录`,
                        });
                        hooks?.onMessagesPersisted?.([sys]);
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
                            sessionId: ctx.sessionId,
                            role: "system",
                            content: accept ? `${charN}已确认借条，借条正式生效` : `${charN}拒绝了借条提议`,
                        });
                        hooks?.onMessagesPersisted?.([sys]);
                    }
                }
            }
            continue;
        }
        if (
            p.mediaType === "accept_red_packet" || p.mediaType === "decline_red_packet"
            || p.mediaType === "accept_transfer" || p.mediaType === "decline_transfer"
            || p.mediaType === "accept_payment_request" || p.mediaType === "decline_payment_request"
        ) {
            if (
                p.mediaType === "decline_red_packet"
                || p.mediaType === "decline_transfer"
                || p.mediaType === "decline_payment_request"
            ) {
                hasDecline = true;
            }
            throwIfGenerationStopped(options);
            handleAIMediaAction(ctx, p.mediaType, hooks);
            continue;
        }
        if (p.mediaType === "music") {
            const mTitle = p.mediaData?.musicTitle || p.mediaData?.label;
            if (mTitle) {
                pushFilteredPart(
                    { content: `[音乐:${mTitle}]` },
                    () => autoPlayMusic(ctx, mTitle, charN, p.mediaData?.musicArtist || undefined, hooks),
                );
                continue;
            }
        }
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
        if (
            !ctx.isGroup && ctx.contactId
            && (p.mediaType === "red_packet" || p.mediaType === "transfer" || p.mediaType === "payment_request" || p.mediaType === "iou")
        ) {
            const charAcctId = getCharAccountId(ctx.contactId);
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

    // 角色短时撤回（<recall>...</recall>）：前台短暂呈现约 1.8s 后自动变为撤回灰条，
    // 后台或低内存保护模式直接落盘为撤回态；原文本保留供下轮上下文感知。
    if (livingEnabled && liveStateOps?.recalls?.length) {
        for (const recallText of liveStateOps.recalls) {
            pushFilteredPart({ content: recallText }, (message) => {
                const canAnimateRecall = typeof window !== "undefined"
                    && !ctx.lowMemoryProtection
                    && isSessionForegroundVisible(ctx.sessionId);
                if (canAnimateRecall) {
                    window.setTimeout(() => {
                        retractChatMessage(message.id, { bypassTimeLimit: true, retractedBy: "assistant" });
                    }, 1800);
                } else {
                    retractChatMessage(message.id, { bypassTimeLimit: true, retractedBy: "assistant" });
                }
            });
        }
    }

    if (filteredParts.length === 0) {
        if (statusPanel || innerMonologue || options?.reasoningText) {
            throwIfGenerationStopped(options);
            const aiMsg = pushChatMessage({
                sessionId: ctx.sessionId,
                role: "assistant",
                content: "",
                responseBatchId,
                rawResponseText,
                statusPanel,
                statusRegionMode: ctx.customStatusActive && statusPanel ? "custom" as const : undefined,
                innerMonologue,
                reasoningText: options?.reasoningText,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
            });
            hooks?.onMessagesPersisted?.([aiMsg]);
        }
        hooks?.onAutomationActions?.({
            sessionId: ctx.sessionId,
            source: responseBatchId,
            actions: automaticActions,
            ctx,
        });
        if (goOfflineScene) {
            hooks?.onGoOffline?.({
                sessionId: ctx.sessionId,
                source: responseBatchId,
                description: goOfflineScene,
                ctx,
            });
        }
        return { hasVisible: false, stateValues, triggerCall, hasDecline, readOnly: false, blockedUserNow, goOffline: goOfflineScene };
    }

    const messageDrafts: Array<{
        draft: AssistantMessageDraft;
        asideDraft?: AssistantMessageDraft;
        afterPublish?: (message: ChatMessage) => Promise<unknown> | void;
    }> = [];
    const imageReplacementTasks: Promise<unknown>[] = [];

    let metaIdx = filteredParts.findIndex(canCarryFoldedPanel);
    if (metaIdx === -1 && (statusPanel || innerMonologue || stateValues.length > 0)) {
        pushFilteredPart({ content: "" });
        metaIdx = filteredParts.length - 1;
    }

    for (let idx = 0; idx < filteredParts.length; idx += 1) {
        throwIfGenerationStopped(options);
        const part = filteredParts[idx];
        const draft = buildAssistantMessageDraft(ctx, part, {
            sessionId: ctx.sessionId,
            role: "assistant",
            content: part.content,
            mediaType: part.mediaType,
            mediaData: part.mediaData,
            responseBatchId,
            rawResponseText: idx === 0 ? rawResponseText : undefined,
            statusPanel: idx === metaIdx && statusPanel ? statusPanel : undefined,
            statusRegionMode: ctx.customStatusActive && idx === metaIdx && statusPanel ? "custom" as const : undefined,
            innerMonologue: idx === metaIdx && innerMonologue ? innerMonologue : undefined,
            reasoningText: idx === metaIdx ? options?.reasoningText : undefined,
            stateValues: idx === metaIdx && stateValues.length > 0 ? stateValues : undefined,
            freshStateValues: idx === metaIdx ? freshStateValues : undefined,
        }, options);
        throwIfGenerationStopped(options);
        const expanded = expandAssistantDraftWithDiceIfNeeded(ctx.sessionId, draft);
        messageDrafts.push({
            draft: expanded[0],
            asideDraft: expanded[1],
            afterPublish: isPendingChatGeneratedImageMessage(expanded[0])
                ? (message) => scheduleGeneratedImageReplacement(ctx, message, ctx.contactId, options, hooks)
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
        dice: "掷出了骰子",
        group_chain: "发起了群接龙",
        group_poll: "发起了群投票",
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

    const publishVisibleMessage = (entry: (typeof messageDrafts)[number]): ChatMessage => {
        throwIfGenerationStopped(options);
        const savedBatch: ChatMessage[] = [];
        const msg = pushChatMessage(entry.draft);
        savedBatch.push(msg);
        if (entry.asideDraft) {
            savedBatch.push(pushChatMessage(entry.asideDraft));
        }
        hooks?.onMessagesPersisted?.(savedBatch);

        const body = getNoticeBody(msg);
        if (body) {
            dispatchChatMessageNotice({
                sessionId: ctx.sessionId,
                senderName: charN,
                avatar: ctx.characterAvatar || null,
                body: body.slice(0, 80),
                ownerUserId: ctx.ownerUserId,
                chatAccountId: ctx.chatAccountId,
            });
            sendBrowserNotification(charN, {
                body: body.slice(0, 60),
                icon: ctx.characterAvatar || undefined,
                sessionId: ctx.sessionId,
                ownerUserId: ctx.ownerUserId,
                chatAccountId: ctx.chatAccountId,
            });
        }
        const afterPublishResult = entry.afterPublish?.(msg);
        if (afterPublishResult) imageReplacementTasks.push(Promise.resolve(afterPublishResult));
        return msg;
    };

    // 流式输出、低内存模式或会话已退到后台时立即落盘，避免无意义的 800ms 延迟与切出中途丢气泡
    const instantPublish = Boolean(options?.instantReveal)
        || ctx.lowMemoryProtection
        || !isSessionForegroundVisible(ctx.sessionId);

    if (messageDrafts.length <= 1 || instantPublish) {
        messageDrafts.forEach(publishVisibleMessage);
    } else {
        publishVisibleMessage(messageDrafts[0]);
        for (let i = 1; i < messageDrafts.length; i += 1) {
            await abortableDelay(800, options?.signal);
            throwIfGenerationStopped(options);
            publishVisibleMessage(messageDrafts[i]);
        }
    }

    if (imageReplacementTasks.length > 0) {
        await Promise.allSettled(imageReplacementTasks);
        throwIfGenerationStopped(options);
    }

    hooks?.onAutomationActions?.({
        sessionId: ctx.sessionId,
        source: responseBatchId,
        actions: automaticActions,
        ctx,
    });
    if (goOfflineScene) {
        hooks?.onGoOffline?.({
            sessionId: ctx.sessionId,
            source: responseBatchId,
            description: goOfflineScene,
            ctx,
        });
    }

    // 跨 APP 托人说情重评（与其他角色私聊）：严格按冻结 ownerScopeId 隔离，无被拉黑角色时 O(1) 跳过
    if (livingEnabled && livingScopeId) {
        const visibleTextSummary = messageDrafts
            .map(entry => entry.draft.content)
            .filter(Boolean)
            .join("\n");
        maybeScheduleIntercessionReevalFromChat({
            ownerScopeId: livingScopeId,
            sessionId: ctx.sessionId,
            isGroup: false,
            contactId: ctx.contactId,
            recentMessages: loadChatMessages(ctx.sessionId, 10),
            latestAssistantText: visibleTextSummary,
            batchId: responseBatchId,
            mediatorLabel: ctx.characterName || "对方",
        });
    }

    return { hasVisible: true, stateValues, triggerCall, hasDecline, readOnly: false, blockedUserNow, goOffline: goOfflineScene };
}
