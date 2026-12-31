import { groupListeningRoomPrompt, CHARACTER_LISTENING_INVITE_PROTOCOL } from "./listen-together";
import { MUSIC_LISTENING_INSTRUCTION } from "./music-listening";
// lib/group-chat-engine.ts
// Group chat engine: single API call for all characters.

import { ChatSession, ChatMessage, loadChatAppSettings, createResponseBatchId, createResponseRoundId, createToolExecutionId, loadChatSessions, getLatestCharacterStateValuesBatch, isLowMemoryProtectionEnabled, resolveVisionImagePromptLimit } from "./chat-storage";
import { enqueuePostReplyTask } from "./post-reply-queue";
import { recordBlackbox } from "./crash-blackbox";
import { extractTextToolDirectiveText } from "./text-tool-protocol";
import type { ApiConfig, PresetConfig, RegexConfig } from "./settings-types";
import { loadCharacters } from "./character-storage";
import { loadUserIdentities } from "./settings-storage";
import { findChatAltAccount } from "./chat-alt-account-storage";
import { parseEntityId } from "./entity-id";
import { videoCallActionInstruction } from "./call-action-text";
import { buildScreenEffectPromptHint } from "./chat-screen-effects";
import { runChatPluginTransform } from "./chat-plugin-hooks";
import { buildChatPluginPromptFragments } from "./chat-plugin-storage";
import {
    sendLLMRequest,
    sendLLMToolRequest,
    ChatEngineError,
    buildMusicLocalMacro,
    buildMusicCloudMacro,
    buildChatBilingualInstruction,
    buildOfflineBilingualInstruction,
    previewMessagesForApi,
    applyVisionImagePromptLimit,
    resolveCompressedImageDataUrl,
    prepareVisionPromptImageMessage,
    buildNativeChatTools,
    formatNativeChatToolResult,
    formatNativeLoaderToolResult,
    isNativeSingleTool,
    nativeToolSourceKey,
    normalizeNativeExpandedToolSourceIds,
    persistNativeExpandedToolSourceIds,
    publishDebugPromptSnapshot,
    touchNativeExpandedToolSource,
    appendEmptyGenerateGuardMessage,
    applyCustomPromptProfileToPreset,
    stripOnlineThinkingTag,
    stripPresetTexts,
    type ChatCompletionCallbacks,
    type NativeChatToolBundle,
} from "./chat-engine";
import type { CustomAppPromptProfile } from "./custom-app-types";
import { isNeteaseConfigured } from "./music-service";
import { buildCalendarScheduleMarker, getCurrentCalendarScheduleForPrompt, isCalendarLinkedToApps } from "./calendar-storage";
import { buildCalendarReminderPromptRule } from "./life-memory-bridge";
import { getWeekStartIso } from "./calendar-utils";
import {
    resolveBinding,
    loadBindingConfig,
    loadApiConfigs,
    loadPresets,
    loadWorldBooks,
    loadRegexes,
} from "./settings-storage";
import { getActiveChatActor, getActiveUserEntityId, resolveChatAccountUserIdentity } from "./chat-scope-storage";
import { resolveSessionOwnership } from "./data-access";
import { dedupeEntityIds } from "./entity-id";
import { buildChineseThinkingPrompt, resolveChineseThinkingPrompt, withChineseThinkingPrompt } from "./chinese-thinking-prompt";
import {
    assembleGroupPromptPayload,
    formatRichMediaForHistory,
    type LLMMessage,
    type GroupMemberData,
} from "./llm-prompt-assembler";
import {
    getStatusRegionConfig,
    resolveStatusRegionSection,
    resolveStatusRegionExampleLine,
    resolveStatusRegionComposition,
    resolveStatusRegionFullExample,
} from "./chat-status-region";
import { loadMemoryConfig, incrementEventCounter, getLastSummarizedTimestamp } from "./memory-storage";
import { retrieveCharacterMemoriesBundle } from "./memory-service";
import { generateEmbedding, resolveEmbeddingModel } from "./memory-embedding";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { maybeRunSummarization } from "./memory-summarizer";
import { loadNativeTimelineAsync, prepareGroupShortTermContext, type NativeTimelineEntry } from "./short-term-assembler";
import { parseActionTags, dispatchActions } from "./action-parser";
import { getCustomStickerExample, loadCustomStickers } from "./custom-sticker-storage";
import { formatCustomAppChatDirectivesForPrompt } from "./custom-app-chat-directives";
import { findEnabledToolForSchema, getEnabledTools } from "./tool-storage";
import { formatToolsForPrompt, formatGroupToolsForPrompt, formatToolSchema } from "./tool-prompt";
import { parseToolCalls, parseToolFetches, executeToolCalls, formatToolResults, type ToolCall } from "./tool-executor";
import { stripStateAndInnerForPrompt } from "./prompt-sanitizer";
import {
    buildXhsHotTrendsPromptBlock,
    isCharacterInXhsWorld,
    resolveCurrentXhsOwnerUserId,
    resolveXhsWorldviewIdForOwner,
} from "./xiaohongshu-v2-storage";
import { buildGroupRosterMacro } from "./group-admin";
import { parseOfflineResponse, extractThinkingTag, type ParsedOfflineResponse } from "./chat-offline-storage";
import { buildProviderRequest, nativeToolProtocolForConfig, toLlmRequestMessages, type LlmRequestMessage, type LlmToolCall } from "./llm-provider-adapter";
import type { DebugPromptSnapshot } from "./debug-store";
import { throwIfAborted } from "./abort-utils";
import { buildCharacterTimeContext, buildGroupTimeContext } from "./character-time";
import { getPromptTimestampOptionsForTimeContext } from "./prompt-time";
import {
    buildGroupActivityPromptContext,
    resolveGroupActivityProtocolInstruction,
} from "./group-activity";

function stripGroupFinancialActionsForMetadataRepair(text: string): string {
    return stripStateAndInnerForPrompt(text)
        .replace(/\[[^\]\n]+领取了[^\]\n]+的红包\]/g, "")
        .replace(/\[[^\]\n]+退回了[^\]\n]+的红包\]/g, "")
        .replace(/\[[^\]\n]+(?:接受|领取)了[^\]\n]+的转账\]/g, "")
        .replace(/\[[^\]\n]+(?:拒收|退回)了[^\]\n]+的转账\]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/**
 * Annotate chat history messages with sender name prefixes for group context.
 * Transforms message content so each message is prefixed with "[SenderName]: ".
 */
export function annotateGroupHistory(
    messages: ChatMessage[],
    participantIds: string[],
    userName: string,
    fallbackOwnerUserName?: string,
): ChatMessage[] {
    const chars = loadCharacters();
    const charMap = new Map(chars.map(c => [c.id, c.name]));
    const userMap = new Map(loadUserIdentities().map(u => [u.id, u.name || "用户"]));

    return messages.map(msg => {
        if (msg.role === "system") return msg;

        let senderName: string;
        if (msg.role === "user") {
            // 阶段 B2 多用户群聊：每条用户消息按真实 senderId 解析发言人名字；
            // 旧群消息缺少 senderId 时，临时按会话所有者归属（精确回填留到阶段 C），不一律写成当前发言人
            if (msg.senderId) {
                const parsed = parseEntityId(msg.senderId);
                if (parsed.kind === "user") {
                    senderName = userMap.get(parsed.rawId) || msg.senderName || fallbackOwnerUserName || userName;
                } else if (parsed.kind === "alt") {
                    senderName = findChatAltAccount(parsed.rawId)?.nickname || msg.senderName || fallbackOwnerUserName || userName;
                } else {
                    senderName = msg.senderName || fallbackOwnerUserName || userName;
                }
            } else {
                senderName = msg.senderName || fallbackOwnerUserName || userName;
            }
        } else {
            // assistant message — use senderName or look up from senderCharacterId
            senderName = msg.senderName || charMap.get(msg.senderCharacterId || "") || "未知";
        }

        // For rich-media messages, resolve content from mediaType/mediaData
        // charName = the "other party": for user msgs use recipient or "群聊", for AI msgs use the character's own name
        let content = msg.content;
        if (msg.mediaType) {
            const charName = msg.role === "user"
                ? (msg.mediaData?.recipientName || "群聊")
                : senderName;
            content = formatRichMediaForHistory(msg, userName, charName, true);
        }

        return {
            ...msg,
            content: `[${senderName}]: ${content}`,
        };
    });
}

/**
 * Parse the LLM output in [角色名]: format into per-character results.
 * Falls back: if no known name prefix found, assigns entire output to the first member.
 */
export function parseGroupChatResponse(
    text: string,
    nameToId: Map<string, string>,
): { characterId: string; characterName: string; responseText: string }[] {
    const names = [...nameToId.keys()];
    // 通用切分：任何 [名字]: 行都开启新段落——包括被踢成员、冒用的用户名或
    // 幻觉名字。未知名字的段落随后被 nameToId 校验整段丢弃，防止其内容以
    // 字面文本粘进上一个合法角色的气泡（或经兜底逻辑错挂到第一个成员头上）。
    const pattern = /^\[([^\]\n]{1,32})\]:\s*/;

    const segments: { name: string; lines: string[] }[] = [];
    let currentName: string | null = null;

    for (const line of text.split("\n")) {
        const match = line.match(pattern);
        if (match) {
            const name = match[1].trim();
            const rest = line.slice(match[0].length);
            currentName = name;
            segments.push({ name, lines: [rest] });
        } else if (currentName && segments.length > 0) {
            segments[segments.length - 1].lines.push(line);
        }
    }

    if (segments.length === 0) {
        // Fallback: no [Name]: prefix found — assign to first member
        const firstName = names[0];
        if (!firstName) return [];
        const charId = nameToId.get(firstName)!;
        return [{ characterId: charId, characterName: firstName, responseText: text.trim() }];
    }

    const rawResults: { characterId: string; characterName: string; responseText: string }[] = [];
    for (const seg of segments) {
        const content = seg.lines.join("\n").trim();
        if (!content) continue;
        const charId = nameToId.get(seg.name);
        if (!charId) continue;
        rawResults.push({ characterId: charId, characterName: seg.name, responseText: content });
    }

    // Preserve original segment order, but repair a common format slip:
    // [Name]: [state][inner] followed by another [Name]: actual message.
    // The first block may include a handled financial action like [A领取了B的红包].
    // Without this, the metadata block becomes a separate silent heart row.
    const results: { characterId: string; characterName: string; responseText: string }[] = [];
    for (let i = 0; i < rawResults.length; i += 1) {
        const current = rawResults[i];
        const next = rawResults[i + 1];
        if (
            next &&
            current.characterId === next.characterId &&
            stripGroupFinancialActionsForMetadataRepair(current.responseText) === ""
        ) {
            rawResults[i + 1] = {
                ...next,
                responseText: `${current.responseText}\n${next.responseText}`.trim(),
            };
            continue;
        }
        results.push(current);
    }

    return results;
}

function stripToolTags(text: string): string {
    return text
        .replace(/\[[^\]]*?(?:获取指令|获取工具)[:：][^\]]*\]/g, "")
        .replace(/\[[^\]]*?(?:执行动作|工具调用)[:：][^\]]*?[（(][\s\S]*?[)）]\]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function resolveGroupToolActor(
    actor: string | undefined,
    nameToId: Map<string, string>,
): { actorName: string; characterId: string } | { actorName: string; error: string } {
    const actorName = actor?.trim() || "";
    if (!actorName) {
        return { actorName, error: "群聊动作必须标注执行角色，请使用当前群成员名。" };
    }
    const characterId = nameToId.get(actorName);
    if (!characterId) {
        return { actorName, error: `群聊成员「${actorName}」不存在，请从当前群成员中选择。` };
    }
    return { actorName, characterId };
}

function attachGroupToolActor<T extends Awaited<ReturnType<typeof executeToolCalls>>[number]>(
    result: T,
    actor: { actorName: string; characterId: string },
): T {
    return {
        ...result,
        actorName: actor.actorName,
        actorCharacterId: actor.characterId,
    };
}

export function buildEditableGroupRoundText(
    results: { characterName: string; responseText: string }[],
): string {
    return results
        .map((result) => {
            const { cleanText } = parseActionTags(result.responseText);
            const cleaned = stripToolTags(cleanText).trim();
            return cleaned ? `[${result.characterName}]: ${cleaned}` : "";
        })
        .filter(Boolean)
        .join("\n\n");
}

function scheduleGroupMemorySummarization(
    sessionId: string,
    participantIds: string[],
    chars: ReturnType<typeof loadCharacters>,
    history: ChatMessage[],
    replyCount: number,
    targetUserId?: string | null,
): void {
    const lastMessage = history[history.length - 1];
    const userEventCount = lastMessage?.role === "user" ? 1 : 0;
    const totalNewEvents = userEventCount + replyCount;
    if (totalNewEvents <= 0) return;

    const uniqueParticipantIds = [...new Set(participantIds)];
    const lockedTargetUserId = targetUserId || "";
    const memConfig = loadMemoryConfig();
    const lowMemoryMode = isLowMemoryProtectionEnabled();

    type SummaryCandidate = {
        characterId: string;
        characterName: string;
        counter: number;
    };
    const candidates: SummaryCandidate[] = [];

    for (const characterId of uniqueParticipantIds) {
        const character = chars.find(c => c.id === characterId);
        if (!character) continue;

        // 合并为单次计数落盘，避免 N 成员 × M 条消息产生数十次同步 kvSet 写盘；
        // 低内存限流时也必须全员累加计数，保证未轮到的成员下轮顺位触发、不丢事件。
        const nextCounter = incrementEventCounter(characterId, totalNewEvents);
        candidates.push({
            characterId,
            characterName: character.name,
            counter: nextCounter,
        });
    }

    if (!memConfig.autoSummarizeEnabled || candidates.length === 0) return;

    const enqueueMemberSummary = (candidate: SummaryCandidate) => {
        const { characterId, characterName } = candidate;
        // 长期记忆总结迁入回复后错峰队列（串行执行 + 延迟 2.5s），
        // 避免在群聊气泡显现瞬间并发全库扫时间线并发起多路总结请求触发内存峰值
        enqueuePostReplyTask({
            id: `group-memory-summary:${sessionId}:${characterId}`,
            dedupeKey: `group-memory-summary:${characterId}`,
            delayMs: 2500,
            scope: {
                sessionId,
                characterId,
                targetUserId: lockedTargetUserId,
            },
            run: async (scope) => {
                await maybeRunSummarization(
                    scope.characterId,
                    characterName,
                    scope.targetUserId ? { targetUserId: scope.targetUserId } : undefined,
                );
            },
        });
    };

    if (lowMemoryMode) {
        // 低内存模式：群聊每轮最多排 1 个达到阈值的角色入队，避免多角色背靠背总结抬高内存底噪；
        // 其余已达标成员保留计数器水位，下一轮回复自动轮转总结。
        const reached = candidates.filter(item => item.counter >= memConfig.summarizationEventInterval);
        if (reached.length === 0) return;
        reached.sort((a, b) => {
            if (b.counter !== a.counter) return b.counter - a.counter;
            const aTs = getLastSummarizedTimestamp(a.characterId) || "";
            const bTs = getLastSummarizedTimestamp(b.characterId) || "";
            return aTs.localeCompare(bTs);
        });
        enqueueMemberSummary(reached[0]);
        if (reached.length > 1) {
            recordBlackbox(
                "group:mem_sum_throttled",
                `sid=${sessionId.slice(-8)},picked=${reached[0].characterName.slice(0, 12)},reached=${reached.length}`,
            );
        }
        return;
    }

    for (const candidate of candidates) {
        enqueueMemberSummary(candidate);
    }
}

/**
 * Shared prompt builder for group chat — used by both generate and preview.
 */
export type GroupChatPromptBuildOptions = {
    appTags?: string[];
    excludeOfflineSessionId?: string;
    disableTools?: boolean;
    promptProfile?: CustomAppPromptProfile | null;
    apiConfigId?: string;
};

async function buildGroupChatPromptMessages(
    session: ChatSession,
    history: ChatMessage[],
    options?: GroupChatPromptBuildOptions,
): Promise<{ llmMessages: LLMMessage[]; config: ApiConfig; preset: PresetConfig | null; regexes: RegexConfig[]; nameToId: Map<string, string>; memberNames: string[]; enabledTools: import("./tool-storage").EnabledTool[]; userName: string; targetUserEntityId: string | null; appTags: string[] }> {
    session = loadChatSessions().find(item => item.id === session.id) ?? session;
    const chars = loadCharacters();
    const charMap = new Map(chars.map(c => [c.id, c]));
    const participantIds = session.participantIds || [];

    const bindings = loadBindingConfig();
    const activeSlot = resolveBinding(bindings, undefined, "group_chat");

    const apiConfigs = loadApiConfigs();
    const boundConfigId = options?.apiConfigId || activeSlot.apiConfigId;
    if (!boundConfigId) throw new ChatEngineError("No API Configuration bound for group chat.");
    const config = apiConfigs.find(c => c.id === boundConfigId);
    if (!config) throw new ChatEngineError("API Configuration not found for group chat.");

    const presets = loadPresets();
    let preset = activeSlot.presetId ? presets.find(p => p.id === activeSlot.presetId) || null : null;
    if (!preset) preset = presets.find(p => p.builtIn) ?? null;
    const promptProfile = options?.promptProfile ?? undefined;
    if (preset && promptProfile) {
        preset = applyCustomPromptProfileToPreset(preset, promptProfile);
    }

    const allRegexes = loadRegexes();
    const regexes = promptProfile?.enableRegexes === false
        ? []
        : (activeSlot.regexIds || []).map(id => allRegexes.find(r => r.id === id)).filter(Boolean) as typeof allRegexes;

    const activeActor = getActiveChatActor();
    const sessionOwnership = resolveSessionOwnership(session);
    const activeUserEntityId = getActiveUserEntityId();
    // 群聊目标用户：若当前操作用户本来就在该群归属内，优先用当前操作用户（支持多用户群）；
    // 若当前操作用户不在群归属内（例如后台群聊回复时用户已切号），严格锁定回群原归属用户，不串户。
    const activeInGroup = Boolean(
        activeUserEntityId
        && (sessionOwnership.ownerUserIds.length === 0 || sessionOwnership.ownerUserIds.includes(activeUserEntityId)),
    );
    const targetUserEntityId = session.chatAccountId
        ? (sessionOwnership.ownerUserIds[0] || activeActor.ownerUserEntityId)
        : (activeInGroup
            ? (activeUserEntityId || sessionOwnership.ownerUserIds[0] || null)
            : (sessionOwnership.ownerUserIds[0] || activeUserEntityId || null));
    const allowedUserIds = dedupeEntityIds([
        ...sessionOwnership.ownerUserIds,
        ...(targetUserEntityId ? [targetUserEntityId] : []),
    ]);
    const targetRawUid = targetUserEntityId ? parseEntityId(targetUserEntityId).rawId : null;
    const lockedOwnerIdentity = targetRawUid
        ? (loadUserIdentities().find(u => u.id === targetRawUid) ?? null)
        : null;
    const userIdentity = session.chatAccountId
        ? resolveChatAccountUserIdentity(session.chatAccountId, undefined, "group_chat")
        : (lockedOwnerIdentity || activeActor.ownerIdentity || resolveChatAccountUserIdentity(session.chatAccountId, undefined, "group_chat"));
    const userName = userIdentity?.name ?? "用户";
    const baseAppTags = options?.appTags ?? ["group_chat", "text"];
    // 围观群：追加 spectator tag 激活围观语境条目（tags 子集过滤，老条目不受影响）。
    // 只在宿主群聊链路追加——自定义 APP 的纯 appTags 生成（generateGroupRawCompletion）不掺宿主场景 tag。
    const activeAppTags = session.isSpectator && baseAppTags.includes("group_chat") && !baseAppTags.includes("spectator")
        ? [...baseAppTags, "spectator"]
        : baseAppTags;
    const isOfflineMode = activeAppTags.includes("offline");
    const chineseThinking = resolveChineseThinkingPrompt(session, loadChatAppSettings());
    const chineseThinkingEnabled = chineseThinking.enabled && !isOfflineMode && !promptProfile
        && activeAppTags.includes("group_chat");
    preset = withChineseThinkingPrompt(preset, chineseThinkingEnabled);

    const memConfig = loadMemoryConfig();
    const allWorldBooks = loadWorldBooks();

    const now = new Date();
    const memberTimeContexts: Record<string, ReturnType<typeof buildCharacterTimeContext>> = {};
    const timelines = new Map<string, NativeTimelineEntry[]>();
    const validParticipantIds = participantIds.filter(charId => charMap.has(charId));
    const latestStateByChar = getLatestCharacterStateValuesBatch(validParticipantIds);
    const calendarLinked = isCalendarLinkedToApps();
    const weekStartIso = calendarLinked ? getWeekStartIso(now) : "";
    const lowMemoryMode = isLowMemoryProtectionEnabled();
    const memberCount = Math.max(1, validParticipantIds.length);
    // 群聊记忆分摊护栏：避免默认 100k 预算在多人成员块下按人头乘 N 导致提示词与堆内存暴涨；
    // 若用户手动调得更低则尊重用户的更低值。
    const effectiveMemberMemConfig = lowMemoryMode
        ? {
            ...memConfig,
            coreMemoryTokenBudget: Math.min(
                memConfig.coreMemoryTokenBudget,
                Math.max(1500, Math.floor(12_000 / memberCount)),
            ),
            longTermTokenBudget: Math.min(
                memConfig.longTermTokenBudget,
                Math.max(2000, Math.floor(16_000 / memberCount)),
            ),
        }
        : memConfig;
    const recentHistoryActivation = history
        .slice(-10)
        .map(m => m.content)
        .filter(Boolean)
        .join("\n");

    // 群聊共享单次 Embedding 懒查询：全员共用同一份最近群聊上下文向量（4 次请求 → 最多 1 次，且 6s 超时自动降级时间排序）
    let sharedQueryEmbeddingPromise: Promise<number[] | null> | null = null;
    let didCallSharedEmbedding = false;
    let sharedEmbeddingMs = 0;
    const resolveSharedGroupQueryEmbedding = (): Promise<number[] | null> => {
        if (sharedQueryEmbeddingPromise) return sharedQueryEmbeddingPromise;
        const embeddingApiConfig = effectiveMemberMemConfig.vectorRecallEnabled
            ? resolveAuxiliaryApiConfig("embeddingApiConfigId")
            : null;
        if (!embeddingApiConfig || !resolveEmbeddingModel(embeddingApiConfig) || !recentHistoryActivation.trim()) {
            sharedQueryEmbeddingPromise = Promise.resolve(null);
            return sharedQueryEmbeddingPromise;
        }
        didCallSharedEmbedding = true;
        const embStart = Date.now();
        sharedQueryEmbeddingPromise = generateEmbedding(recentHistoryActivation, embeddingApiConfig, {
            timeoutMs: 6000,
        })
            .catch(() => null)
            .finally(() => {
                sharedEmbeddingMs = Date.now() - embStart;
            });
        return sharedQueryEmbeddingPromise;
    };

    // 低内存模式下对单个成员的原始时间线只保留最近尾部窗口，防止 4 人全量历史在 timelines Map 中长期滞留
    const MEMBER_TIMELINE_TAIL_CAP = lowMemoryMode ? 120 : 400;
    const genStartAt = Date.now();
    let totalTimelineEntries = 0;
    let totalTimelineMs = 0;
    let totalMemoryMs = 0;

    const buildMemberData = async (charId: string): Promise<GroupMemberData | null> => {
        const character = charMap.get(charId);
        if (!character) return null;
        const memberTimeContext = buildCharacterTimeContext(character.timeZone, now);
        memberTimeContexts[charId] = memberTimeContext;
        const scheduleSummary = calendarLinked ? buildCalendarScheduleMarker("character", charId, weekStartIso) : "";
        const currentSchedule = calendarLinked ? getCurrentCalendarScheduleForPrompt("character", charId, now) : "";
        const charSlot = resolveBinding(bindings, charId, "group_chat");
        const worldBooks = promptProfile?.enableWorldBooks === false
            ? []
            : (charSlot.worldBookIds || []).map(id => allWorldBooks.find(w => w.id === id)).filter(Boolean) as typeof allWorldBooks;
        const tlStart = Date.now();
        const rawTimeline = await loadNativeTimelineAsync(charId, {
            appId: "group_chat", userName,
            excludeGroupSessionId: isOfflineMode ? undefined : session.id,
            excludeOfflineSessionId: options?.excludeOfflineSessionId,
            promptTimestampOptions: getPromptTimestampOptionsForTimeContext(memberTimeContext),
            targetUserId: targetUserEntityId,
            allowedUserIds,
            allowedSources: memConfig.shortTermAllowedSources,
            ...(lowMemoryMode ? { perSessionMessageLimit: MEMBER_TIMELINE_TAIL_CAP, maxMomentsPosts: 60 } : {}),
        });
        totalTimelineMs += Date.now() - tlStart;
        const timeline = rawTimeline.length > MEMBER_TIMELINE_TAIL_CAP
            ? rawTimeline.slice(-MEMBER_TIMELINE_TAIL_CAP)
            : rawTimeline;
        totalTimelineEntries += timeline.length;
        timelines.set(charId, timeline);
        // 直接从时间线末尾提取检索上下文，消除此前每人重复跑完整 prepareShortTermContext 的冗余分配
        const memberActivationContext = [
            timeline.slice(-10).map(e => e.content).join("\n"),
            recentHistoryActivation,
        ].filter(Boolean).join("\n");
        let coreMemories = "", longTermMemories = "";
        const memStart = Date.now();
        try {
            // 单次打开 IndexedDB 同时读取 core + long_term，且复用共享群聊 queryEmbedding（最多 1 次请求 + 6s 超时）
            const { coreMemories: coreResults, longTermMemories: results } = await retrieveCharacterMemoriesBundle(
                charId,
                memberActivationContext,
                effectiveMemberMemConfig,
                {
                    targetUserId: targetUserEntityId,
                    resolveQueryEmbedding: resolveSharedGroupQueryEmbedding,
                    embeddingTimeoutMs: 6000,
                },
            );
            coreMemories = formatCoreMemories(coreResults);
            longTermMemories = formatLongTermMemories(results);
        } catch { /* ignore */ }
        totalMemoryMs += Date.now() - memStart;
        return {
            character,
            worldBooks,
            scheduleSummary,
            currentSchedule,
            coreMemories,
            longTermMemories,
            currentStateValues: latestStateByChar.get(charId) || [],
        };
    };

    recordBlackbox("group:gen_start", `members=${validParticipantIds.length},hist=${history.length},lm=${lowMemoryMode ? 1 : 0}`);
    // 低内存模式下串行逐人加载（并发=1），确保前一个成员的 1536 维全量记忆数组立刻出作用域释放，不再双份并发驻留
    const MEMBER_LOAD_CONCURRENCY = lowMemoryMode ? 1 : 2;
    const memberResults: Array<GroupMemberData | null> = new Array(validParticipantIds.length).fill(null);
    for (let start = 0; start < validParticipantIds.length; start += MEMBER_LOAD_CONCURRENCY) {
        const chunk = validParticipantIds.slice(start, start + MEMBER_LOAD_CONCURRENCY);
        const chunkResults = await Promise.all(chunk.map(buildMemberData));
        for (let offset = 0; offset < chunkResults.length; offset += 1) {
            memberResults[start + offset] = chunkResults[offset];
        }
    }
    const members = memberResults.filter(Boolean) as GroupMemberData[];
    const totalPrepMs = Date.now() - genStartAt;
    recordBlackbox("group:tl_done", `members=${members.length},entries=${totalTimelineEntries},ms=${totalTimelineMs}`);
    recordBlackbox("group:mem_done", `members=${members.length},tls=${timelines.size},emb=${didCallSharedEmbedding ? 1 : 0},embMs=${sharedEmbeddingMs},ms=${totalMemoryMs},tot=${totalPrepMs}`);
    if (members.length === 0) throw new ChatEngineError("No valid group members found.");

    const nameToId = new Map<string, string>();
    const memberNames: string[] = [];
    for (const m of members) { nameToId.set(m.character.name, m.character.id); memberNames.push(m.character.name); }
    const groupTimeContext = buildGroupTimeContext(
        members.map(m => ({ name: m.character.name, timeZone: m.character.timeZone })),
        now,
    );
    const groupPromptTimestampOptions = getPromptTimestampOptionsForTimeContext(groupTimeContext);

    const enabledTools = options?.disableTools ? [] : getEnabledTools("group_chat");
    const usesNativeActions = Boolean(nativeToolProtocolForConfig(config) && enabledTools.length > 0);
    const sessionOwnerEntityId = session.createdByUserId || session.ownerUserIds?.[0] || sessionOwnership.ownerUserIds[0] || null;
    const sessionOwnerUserId = sessionOwnerEntityId ? parseEntityId(sessionOwnerEntityId).rawId : null;
    const fallbackOwnerUserName = sessionOwnerUserId
        ? loadUserIdentities().find(u => u.id === sessionOwnerUserId)?.name || undefined
        : undefined;
    const annotatedHistory = annotateGroupHistory(history, participantIds, userName, fallbackOwnerUserName);
    const {
        truncatedHistory: truncatedAnnotatedHistory,
        wbActivationContext,
        unifiedRecentItems,
    } = prepareGroupShortTermContext(participantIds, annotatedHistory, {
        timelines,
        userName,
        excludeGroupSessionId: isOfflineMode ? undefined : session.id,
        excludeOfflineSessionId: options?.excludeOfflineSessionId,
        includeNativeToolHistory: usesNativeActions,
        chatAccountId: session.chatAccountId || null,
        promptTimestampOptions: groupPromptTimestampOptions,
        targetUserId: targetUserEntityId,
        allowedUserIds,
    });
    // 尽早释放多人原始全量时间线 Map 引用，降低发包前堆常驻体积
    timelines.clear();
    const promptHistory = applyVisionImagePromptLimit(
        truncatedAnnotatedHistory.map(msg => ({ ...msg })),
        resolveVisionImagePromptLimit(session),
    );
    if (config.enableImageRecognition) {
        for (const msg of promptHistory) {
            await prepareVisionPromptImageMessage(msg);
        }
    }

    const stickerRows = members.map(m => {
        const names = loadCustomStickers(m.character.id).map(sticker => sticker.name).filter(Boolean);
        return `${m.character.name}：${names.length > 0 ? names.join("，") : "无"}`;
    });
    const hasAnySticker = stickerRows.some(row => !row.endsWith("：无"));
    const allStickerNames = hasAnySticker
        ? `每个角色只能使用自己名下的表情包：\n${stickerRows.join("\n")}`
        : "无可用表情包，该功能不可用";
    const firstExample = members.map(m => getCustomStickerExample(m.character.id)).find(Boolean) || "";
    const [musicLocal, musicCloud] = await Promise.all([buildMusicLocalMacro(), buildMusicCloudMacro()]);
    const activeMemberSchedules = members
        .map(m => ({ name: m.character.name, schedule: m.currentSchedule?.trim() || "" }))
        .filter(item => item.schedule && item.schedule !== "无");
    const currentSchedule = activeMemberSchedules.length > 0
        ? activeMemberSchedules.map(item => `${item.name}：${item.schedule}`).join("；")
        : "无";
    const musicOnlineHint = isNeteaseConfigured() ? "- 你可以推荐任何歌曲，系统会在线搜索并播放。不局限于用户本地音乐库。\n" : "\n";
    const pluginPrompt = await runChatPluginTransform("prompt.system", {
        sessionId: session.id,
        isGroup: true,
        hint: buildChatPluginPromptFragments(session.id),
    });
    const pluginPromptHint = pluginPrompt.hint?.trim() ? `\n\n### 扩展插件\n${pluginPrompt.hint.trim()}\n` : "";
    const customAppRichMediaDirectives = formatCustomAppChatDirectivesForPrompt({ group: true }) + buildScreenEffectPromptHint() + pluginPromptHint;
    const toolsPrompt = usesNativeActions
        ? "需要动作时使用可用动作接口。"
        : formatToolsForPrompt(enabledTools);
    const groupToolsPrompt = usesNativeActions
        ? `需要动作时使用可用动作接口，并填写执行成员 actorName。可选成员：${memberNames.join("、")}`
        : formatGroupToolsForPrompt(enabledTools);
    // 状态区（自定义状态栏）：群聊与单聊同一套配置，按会话存；群聊变体的 native 原文
    // 与单聊不同，custom 挡还会补一条"每个发言角色各出一份"的群规则。
    const statusRegionCfg = getStatusRegionConfig(session.id, false);
    const chatBilingualInstruction = buildChatBilingualInstruction(
        session.bilingualTranslationEnabled !== false,
        "group",
        session.bilingualTranslationPrompt,
    );
    const offlineBilingualInstruction = buildOfflineBilingualInstruction(
        session.bilingualTranslationEnabled !== false,
        "group",
        session.offlineBilingualTranslationPrompt,
    );
    const groupRoster = buildGroupRosterMacro(
        session,
        members.map(m => ({ id: m.character.id, name: m.character.name })),
        userName,
    );

    const llmMessages = assembleGroupPromptPayload({
        members,
        history: promptHistory,
        preset,
        regexes,
        appTags: activeAppTags,
        userIdentity,
        userName,
        targetUserId: targetUserEntityId,
        allowedUserIds,
        groupName: session.groupName,
        memberNames: memberNames.join("、"),
        worldBookActivationContext: wbActivationContext,
        unifiedRecentItems,
        customStickerNames: allStickerNames,
        customStickerExample: firstExample,
        musicLocal,
        musicCloud,
        currentSchedule,
        musicOnlineHint,
        timeContext: groupTimeContext,
        memberTimeContexts,
        promptTimestampOptions: groupPromptTimestampOptions,
        enableVision: config.enableImageRecognition,
        timeAware: loadChatAppSettings().timeAware,
        tools: toolsPrompt,
        groupTools: groupToolsPrompt,
        groupRoster,
        customAppRichMediaDirectives,
        chatBilingualInstruction,
        statusRegionSection: resolveStatusRegionSection(statusRegionCfg, "group"),
        statusRegionExampleLine: resolveStatusRegionExampleLine(statusRegionCfg),
        statusRegionComposition: resolveStatusRegionComposition(statusRegionCfg),
        statusRegionFullExample: resolveStatusRegionFullExample(statusRegionCfg),
        offlineBilingualInstruction,
        offlineSummaryTag: preset?.story_summary_tag?.trim() || "summary",
        nativeToolHistory: usesNativeActions,
    });
    if (!isOfflineMode) {
        llmMessages.push({role: "system", content: CHARACTER_LISTENING_INVITE_PROTOCOL + "\n" + MUSIC_LISTENING_INSTRUCTION});
        const listening = groupListeningRoomPrompt(session.id, participantIds);
        if (listening) llmMessages.push({role: "system", content: listening});
        if (isCalendarLinkedToApps()) {
            llmMessages.push({
                role: "system",
                content: `${buildCalendarReminderPromptRule(now)}\n- 群聊中由提出或敲定该约定的角色在自己发言末尾附带上述标记即可，系统会自动同步记到参与成员与用户的日历备忘录里。`,
            });
        }
        // 小红书当前世界实时热搜背景（仅当群内全部参演角色均参与当前小红书世界且未关闭小红书记忆源时注入）
        if (loadMemoryConfig().shortTermAllowedSources?.xiaohongshu !== false) {
            const xhsGroupOwnerId = targetRawUid || sessionOwnerUserId || resolveCurrentXhsOwnerUserId();
            const xhsWorldviewId = resolveXhsWorldviewIdForOwner(xhsGroupOwnerId);
            if (members.length > 0 && members.every(m => isCharacterInXhsWorld(xhsWorldviewId, m.character.id))) {
                const xhsHotTrendsBg = buildXhsHotTrendsPromptBlock(xhsWorldviewId, {
                    limit: 5,
                    mode: "chat_background",
                });
                if (xhsHotTrendsBg) {
                    llmMessages.push({
                        role: "system",
                        content: xhsHotTrendsBg,
                        _debugMeta: { marker: "xhs_hot_trends_background" },
                    });
                }
            }
        }
        const groupActivityOwnerUserId = targetRawUid || sessionOwnerUserId || null;
        const groupActivityContext = buildGroupActivityPromptContext(
            groupActivityOwnerUserId,
            "chat_group",
            session.id,
        );
        if (groupActivityContext.hasActive) {
            const protocol = resolveGroupActivityProtocolInstruction(preset);
            if (protocol.enabled) {
                llmMessages.push({
                    role: "system",
                    content: `${protocol.ruleText}\n\n${groupActivityContext.contextText}`,
                });
            }
        }
    }

    if (chineseThinkingEnabled) {
        llmMessages.push({ role: "system", content: buildChineseThinkingPrompt(
            userName, preset?.online_thinking_tag?.trim() || "thinking", memberNames,
            chineseThinking.length,
        ) });
    }
    if (promptProfile?.output === "plain_text") {
        llmMessages.push({
            role: "system",
            content: "本次自定义 APP AI 任务只输出纯文本结果。每个角色的发言以 [角色名]: 开头，除此之外不要输出聊天富媒体指令、状态面板、内心想法、XML 包裹或 Markdown 代码块。",
        });
    } else if (promptProfile?.output === "json") {
        llmMessages.push({
            role: "system",
            content: "本次自定义 APP AI 任务只输出严格 JSON。不要输出 Markdown 代码块、解释文字或聊天富媒体指令。",
        });
    }
    if (!isOfflineMode && activeAppTags.includes("video")) {
        llmMessages.push({ role: "system", content: videoCallActionInstruction(session.videoCallActions === true) });
    }
    appendEmptyGenerateGuardMessage(llmMessages, config, history);

    return { llmMessages, config, preset, regexes, nameToId, memberNames, enabledTools, userName, targetUserEntityId, appTags: activeAppTags };
}

function nativeGroupToolCallToTextCall(call: LlmToolCall, bundle: NativeChatToolBundle): ToolCall {
    const actorName = typeof call.args.actorName === "string" ? call.args.actorName.trim() : "";
    const rawArgs = call.args.args;
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? rawArgs as Record<string, unknown>
        : {};
    return {
        name: bundle.nameMap.get(call.name) || call.name,
        args,
        actor: actorName,
    };
}

function getNativeGroupActorName(call: LlmToolCall): string {
    return typeof call.args.actorName === "string" ? call.args.actorName.trim() : "";
}

async function appendNativeMediaContext(
    requestMessages: LlmRequestMessage[],
    results: Awaited<ReturnType<typeof executeToolCalls>>,
    enableVision: boolean | undefined,
    signal?: AbortSignal,
): Promise<void> {
    throwIfAborted(signal);
    if (!enableVision) return;
    for (const result of results) {
        for (const att of result.mediaAttachments || []) {
            throwIfAborted(signal);
            if (att.type !== "image" || !att.url) continue;
            const dataUrl = await resolveCompressedImageDataUrl(att.url);
            throwIfAborted(signal);
            if (!dataUrl) continue;
            if (!dataUrl.startsWith("data:image/")) continue;
            requestMessages.push({
                role: "user",
                content: [
                    { type: "text", text: "系统记录：这是你刚才生成的图片。" },
                    { type: "image_url", image_url: { url: dataUrl, detail: "low" } },
                ],
            });
        }
    }
}

async function runNativeGroupToolLoop(params: {
    session: ChatSession;
    llmMessages: LLMMessage[];
    config: ApiConfig;
    preset: PresetConfig | null;
    regexes: RegexConfig[];
    nameToId: Map<string, string>;
    memberNames: string[];
    enabledTools: ReturnType<typeof getEnabledTools>;
    userName: string;
    appTags: string[];
    signal?: AbortSignal;
    callbacks?: ChatCompletionCallbacks;
}): Promise<string> {
    const { session, llmMessages, config, preset, regexes, nameToId, memberNames, enabledTools, appTags, signal, callbacks } = params;
    const MAX_TOOL_ROUNDS = 5;
    const onlineThinkingEnabled = preset?.online_thinking_enabled === true;
    const onlineThinkingTag = preset?.online_thinking_tag?.trim() || "thinking";
    const persistedSession = loadChatSessions().find(item => item.id === session.id);
    let expandedSourceIds = normalizeNativeExpandedToolSourceIds(
        persistedSession?.nativeExpandedToolSourceIds || session.nativeExpandedToolSourceIds,
        enabledTools,
    );
    const nativeToolBuildOptions = {
        actorNames: memberNames,
        characterName: `群聊:${session.groupName || "群聊"}`,
        userName: params.userName,
    };
    let nativeBundle = buildNativeChatTools(enabledTools, expandedSourceIds, nativeToolBuildOptions);
    const requestMessages: LlmRequestMessage[] = toLlmRequestMessages(llmMessages);
    const meta = { characterName: `群聊:${session.groupName || "群聊"}`, userName: params.userName };
    const expandableSourceKeys = new Set(enabledTools.filter(tool => !isNativeSingleTool(tool)).map(nativeToolSourceKey));
    let finalRawOutput = "";

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
        let result: Awaited<ReturnType<typeof sendLLMToolRequest>>;
        try {
            // 群聊统一采用稳态非流式请求，无论是否开启低内存保护都不走高频吐字解析与回流
            result = await sendLLMToolRequest(config, preset, requestMessages, nativeBundle.definitions, regexes, meta, {
                appId: "group_chat",
                appTags,
                debugSessionId: session.id,
                signal,
            });
        } catch (err) {
            if (finalRawOutput) {
                throwIfAborted(signal);
                callbacks?.onToolNotice?.(`⚠️ 回复生成失败: ${err instanceof Error ? err.message : String(err)}`);
                break;
            }
            throw err;
        }
        throwIfAborted(signal);

        // 线上思维链标签解析：开启时每轮从正文提取 <tag> 思维链（覆盖原生），并剥离标签后再做后续解析
        let displayContent = result.content;
        if (onlineThinkingEnabled) {
            const tagThinking = extractThinkingTag(displayContent, onlineThinkingTag);
            if (tagThinking) callbacks?.onReasoning?.(tagThinking);
            displayContent = stripOnlineThinkingTag(displayContent, onlineThinkingTag);
        }
        // 剔除预设配置的文本片段（<思考结束> 等残留标签）
        displayContent = stripPresetTexts(displayContent, preset);
        const assistantForToolContext = stripStateAndInnerForPrompt(displayContent);
        if (result.toolCalls.length === 0) {
            throwIfAborted(signal);
            // 无工具调用的最终轮：把解析到的思维链交给回调（随后由 processGroupParts 挂到本轮首条气泡）
            // 标签解析开启时已用标签思维链覆盖，此处不再重复喂原生
            if (result.reasoning && !onlineThinkingEnabled) callbacks?.onReasoning?.(result.reasoning);
            finalRawOutput = displayContent;
            break;
        }

        throwIfAborted(signal);
        await callbacks?.onNativeToolAssistantTurn?.({
            content: displayContent,
            rawContent: displayContent,
            reasoning: onlineThinkingEnabled ? (extractThinkingTag(result.content, onlineThinkingTag) || undefined) : result.reasoning,
            openRouterReasoningDetails: onlineThinkingEnabled ? undefined : result.openRouterReasoningDetails,
            toolCalls: result.toolCalls,
        });

        const loaderCalls = result.toolCalls
            .map(call => ({ call, loader: nativeBundle.loaderMap.get(call.name) }))
            .filter((item): item is { call: LlmToolCall; loader: { sourceKey: string; label: string } } => Boolean(item.loader));
        const realNativeCalls = result.toolCalls.filter(call => !nativeBundle.loaderMap.has(call.name));
        const textCalls = realNativeCalls.map(call => nativeGroupToolCallToTextCall(call, nativeBundle));
        const actorNames = [...new Set([
            ...loaderCalls.map(item => getNativeGroupActorName(item.call)),
            ...textCalls.map(call => call.actor),
        ].map(name => name?.trim()).filter(Boolean))].join("、") || "未标注角色";
        const displayedActionNames = [
            ...loaderCalls.map(item => `展开「${item.loader.label}」动作说明`),
            ...realNativeCalls.map(call => nativeBundle.displayNameMap.get(call.name) || nativeBundle.nameMap.get(call.name) || call.name),
        ];
        if (displayedActionNames.length > 0) callbacks?.onToolNotice?.(`${actorNames}正在${displayedActionNames.join("、")}...`);

        let realResults: Awaited<ReturnType<typeof executeToolCalls>> = [];
        try {
            realResults = await Promise.all(textCalls.map(async (call) => {
                throwIfAborted(signal);
                const actor = resolveGroupToolActor(call.actor, nameToId);
                if ("error" in actor) {
                    return { name: call.name, success: false, error: actor.error, actorName: actor.actorName };
                }
                const [toolResult] = await executeToolCalls([call], {
                    appId: "group_chat",
                    sessionId: session.id,
                    characterId: actor.characterId,
                    sourceEngine: "group_chat",
                    signal,
                });
                throwIfAborted(signal);
                return attachGroupToolActor(toolResult!, actor);
            }));
        } catch (err) {
            throwIfAborted(signal);
            callbacks?.onToolNotice?.(`⚠️ 动作执行失败: ${err instanceof Error ? err.message : String(err)}`);
            break;
        }

        const outcomes: Array<{
            nativeCall: LlmToolCall;
            result: Awaited<ReturnType<typeof executeToolCalls>>[number];
            formattedContent: string;
        }> = [];
        let realResultIndex = 0;
        let expandedChanged = false;

        for (const nativeCall of result.toolCalls) {
            const loader = nativeBundle.loaderMap.get(nativeCall.name);
            if (loader) {
                expandedSourceIds = touchNativeExpandedToolSource(expandedSourceIds, loader.sourceKey);
                expandedChanged = true;
                const content = formatNativeLoaderToolResult(loader.label);
                outcomes.push({
                    nativeCall,
                    result: {
                        name: loader.label,
                        success: true,
                        data: content,
                        userNotice: content,
                        continueConversation: true,
                    },
                    formattedContent: content,
                });
                continue;
            }

            const realResult = realResults[realResultIndex] || {
                name: nativeBundle.nameMap.get(nativeCall.name) || nativeCall.name,
                success: false,
                error: "动作结果缺失。",
                userNotice: `✗ ${nativeBundle.nameMap.get(nativeCall.name) || nativeCall.name}: 动作结果缺失。`,
            };
            realResultIndex += 1;
            const sourceKey = nativeBundle.realToolSourceMap.get(nativeCall.name);
            if (sourceKey && expandableSourceKeys.has(sourceKey)) {
                expandedSourceIds = touchNativeExpandedToolSource(expandedSourceIds, sourceKey);
                expandedChanged = true;
            }
            outcomes.push({
                nativeCall,
                result: realResult,
                formattedContent: formatNativeChatToolResult(realResult),
            });
        }

        if (expandedChanged) {
            expandedSourceIds = normalizeNativeExpandedToolSourceIds(expandedSourceIds, enabledTools);
            persistNativeExpandedToolSourceIds(session.id, expandedSourceIds);
            nativeBundle = buildNativeChatTools(enabledTools, expandedSourceIds, nativeToolBuildOptions);
        }

        const notices = outcomes.map(item => (
            item.result.userNotice || (item.result.success ? `✓ ${item.result.name} 执行成功` : `✗ ${item.result.name}: ${item.result.error}`)
        )).filter(Boolean).join("；");
        throwIfAborted(signal);
        if (notices) callbacks?.onToolNotice?.(notices);

        throwIfAborted(signal);
        requestMessages.push({
            role: "assistant",
            content: assistantForToolContext,
            reasoning: onlineThinkingEnabled ? (extractThinkingTag(result.content, onlineThinkingTag) || undefined) : result.reasoning,
            openRouterReasoningDetails: onlineThinkingEnabled ? undefined : result.openRouterReasoningDetails,
            toolCalls: result.toolCalls,
        });
        const toolExecutionId = createToolExecutionId();
        for (const outcome of outcomes) {
            throwIfAborted(signal);
            callbacks?.onNativeToolResult?.({
                toolCallId: outcome.nativeCall.id,
                name: outcome.nativeCall.name,
                content: outcome.formattedContent,
                toolExecutionId,
            });
            requestMessages.push({
                role: "tool",
                name: outcome.nativeCall.name,
                toolCallId: outcome.nativeCall.id,
                content: outcome.formattedContent,
            });
        }

        const resultsForHistory = realResults.filter(result => result.persistToHistory !== false);
        const toolResultContent = resultsForHistory.length > 0 ? formatToolResults(resultsForHistory) : "";
        throwIfAborted(signal);
        if (realResults.length > 0) {
            callbacks?.onToolExecution?.(realResults, toolResultContent || undefined, { toolExecutionId });
        }

        await appendNativeMediaContext(requestMessages, realResults, config.enableImageRecognition, signal);

        if (outcomes.filter(item => item.result.continueConversation !== false).length === 0) {
            break;
        }
    }

    return finalRawOutput;
}

/**
 * Single API call group chat generation.
 * All characters' data is assembled into one prompt, AI responds as all characters.
 */
export async function generateGroupChatCompletion(
    session: ChatSession,
    history: ChatMessage[],
    callbacks?: ChatCompletionCallbacks,
    options?: GroupChatPromptBuildOptions & { signal?: AbortSignal; skipMemorySummarization?: boolean },
): Promise<{ characterId: string; characterName: string; responseText: string }[]> {
    const { llmMessages, config, preset, regexes, nameToId, memberNames, enabledTools, userName, targetUserEntityId, appTags } = await buildGroupChatPromptMessages(session, history, {
        appTags: options?.appTags,
        disableTools: options?.disableTools,
        promptProfile: options?.promptProfile,
        apiConfigId: options?.apiConfigId,
    });
    const chars = loadCharacters();
    const participantIds = session.participantIds || [];

    const MAX_TOOL_ROUNDS = 5;
    const meta = { characterName: `群聊:${session.groupName || "群聊"}` };
    let finalRawOutput = "";
    // 线上思维链标签解析：预设开启时从正文提取 <tag> 思维链（覆盖原生），并剥离标签后再做后续解析
    const onlineThinkingEnabled = preset?.online_thinking_enabled === true;
    const onlineThinkingTag = preset?.online_thinking_tag?.trim() || "thinking";

    if (nativeToolProtocolForConfig(config) && enabledTools.length > 0) {
        finalRawOutput = await runNativeGroupToolLoop({
            session,
            llmMessages,
            config,
            preset,
            regexes,
            nameToId,
            memberNames,
            enabledTools,
            userName,
            appTags,
            signal: options?.signal,
            callbacks,
        });
    } else {

    const findInsertIdx = () => {
        for (let i = llmMessages.length - 1; i >= 0; i--) {
            if (llmMessages[i]._debugMeta?._fromHistory) return i + 1;
        }
        return llmMessages.length;
    };

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        let filteredOutput: string;
        try {
            // 群聊统一采用稳态非流式请求，无论是否开启低内存保护都不走高频吐字解析与回流
            filteredOutput = await sendLLMRequest(config, preset, llmMessages, regexes, meta, {
                appId: "group_chat",
                appTags,
                debugSessionId: session.id,
                signal: options?.signal,
                // 预设开启「线上标签解析」时不透传原生思维链（改由下方标签提取）
                onReasoning: onlineThinkingEnabled ? undefined : callbacks?.onReasoning,
            });
        } catch (err) {
            if (finalRawOutput) {
                throwIfAborted(options?.signal);
                callbacks?.onToolNotice?.(`⚠️ 回复生成失败: ${err instanceof Error ? err.message : String(err)}`);
                break;
            }
            throw err;
        }
        throwIfAborted(options?.signal);

        // 线上思维链标签解析：开启时每轮从正文提取 <tag> 思维链（覆盖原生），并剥离标签后再做后续解析
        if (onlineThinkingEnabled) {
            const tagThinking = extractThinkingTag(filteredOutput, onlineThinkingTag);
            if (tagThinking) callbacks?.onReasoning?.(tagThinking);
            filteredOutput = stripOnlineThinkingTag(filteredOutput, onlineThinkingTag);
        }
        // 剔除预设配置的文本片段（<思考结束> 等残留标签），不进入消息/提示词
        filteredOutput = stripPresetTexts(filteredOutput, preset);

        const toolFetches = parseToolFetches(filteredOutput);
        const { toolCalls } = parseToolCalls(filteredOutput);
        const assistantForToolContext = stripStateAndInnerForPrompt(filteredOutput);

        if (toolFetches.length === 0 && toolCalls.length === 0) {
            throwIfAborted(options?.signal);
            finalRawOutput = filteredOutput;
            break;
        }

        // Push text to UI immediately before tool execution (parse per-character for proper avatar/name)
        if (callbacks?.onTextPart) {
            throwIfAborted(options?.signal);
            const intermediateResults = parseGroupChatResponse(filteredOutput, nameToId);
            const responseRoundId = createResponseRoundId();
            const editableResponseText = buildEditableGroupRoundText(intermediateResults);
            for (const r of intermediateResults) {
                throwIfAborted(options?.signal);
                if (r.responseText.trim()) {
                    const responseBatchId = createResponseBatchId();
                    await callbacks.onTextPart(r.responseText, {
                        characterId: r.characterId,
                        characterName: r.characterName,
                        responseRoundId,
                        editableResponseText,
                    }, {
                        responseBatchId,
                        rawResponseText: r.responseText,
                    });
                    const directiveText = extractTextToolDirectiveText(r.responseText);
                    if (directiveText) {
                        callbacks.onToolAssistantTurn?.(directiveText, {
                            responseBatchId,
                            responseRoundId,
                            senderCharacterId: r.characterId,
                            senderName: r.characterName,
                        });
                    }
                }
            }
        }

        // Handle [获取指令:xxx]
        if (toolFetches.length > 0) {
            for (const fetch of toolFetches) {
                throwIfAborted(options?.signal);
                const actor = resolveGroupToolActor(fetch.actor, nameToId);
                const actorName = actor.actorName || "未标注角色";
                callbacks?.onToolNotice?.(`${actorName}正在获取「${fetch.name}」指令...`);

                let schemaContent: string;
                if ("error" in actor) {
                    schemaContent = `以下是你获取指令的返回结果：\n${actor.error}`;
                } else {
                    const tool = findEnabledToolForSchema(fetch.name, "group_chat", {
                        characterName: actorName,
                        userName,
                    });
                    schemaContent = tool
                        ? formatToolSchema(tool, {
                            characterName: actorName,
                            userName,
                        })
                        : `以下是你获取指令的返回结果：\n动作类别「${fetch.name}」未找到。`;
                }

                throwIfAborted(options?.signal);
                callbacks?.onToolResult?.(schemaContent);
                const idx = findInsertIdx();
                llmMessages.splice(idx, 0,
                    { role: "assistant", content: assistantForToolContext, _debugMeta: { _fromHistory: true } },
                    { role: "user", content: schemaContent, _debugMeta: { _fromHistory: true } },
                );
            }
            continue;
        }

        // Handle [执行动作:xxx({...})]
        if (toolCalls.length > 0) {
            const actorNames = [...new Set(toolCalls.map(t => t.actor?.trim()).filter(Boolean))].join("、") || "未标注角色";
            callbacks?.onToolNotice?.(`${actorNames}正在${toolCalls.map(t => t.name).join("、")}...`);

            let results: Awaited<ReturnType<typeof executeToolCalls>>;
            try {
                results = await Promise.all(toolCalls.map(async (call) => {
                    throwIfAborted(options?.signal);
                    const actor = resolveGroupToolActor(call.actor, nameToId);
                    if ("error" in actor) {
                        return { name: call.name, success: false, error: actor.error, actorName: actor.actorName };
                    }
                    const [result] = await executeToolCalls([call], {
                        appId: "group_chat",
                        sessionId: session.id,
                        characterId: actor.characterId,
                        sourceEngine: "group_chat",
                        signal: options?.signal,
                    });
                    throwIfAborted(options?.signal);
                    return attachGroupToolActor(result!, actor);
                }));
                throwIfAborted(options?.signal);
                const notices = results.map(r => r.userNotice || (r.success ? `✓ ${r.name} 执行成功` : `✗ ${r.name}: ${r.error}`)).join("；");
                callbacks?.onToolNotice?.(notices);
            } catch (err) {
                throwIfAborted(options?.signal);
                callbacks?.onToolNotice?.(`⚠️ 动作执行失败: ${err instanceof Error ? err.message : String(err)}`);
                break;
            }

            const resultsForHistory = results.filter(r => r.persistToHistory !== false);
            const resultsForContinuation = results.filter(r => r.continueConversation !== false);
            const toolResultContent = resultsForHistory.length > 0 ? formatToolResults(resultsForHistory) : "";
            throwIfAborted(options?.signal);
            const toolExecutionId = createToolExecutionId();
            callbacks?.onToolExecution?.(results, toolResultContent || undefined, { toolExecutionId });

            if (toolResultContent && resultsForContinuation.length > 0) {
                throwIfAborted(options?.signal);
                callbacks?.onToolResult?.(toolResultContent, { toolExecutionId });
                const idx = findInsertIdx();
                llmMessages.splice(idx, 0,
                    { role: "assistant", content: assistantForToolContext, _debugMeta: { _fromHistory: true } },
                    { role: "user", content: toolResultContent, _debugMeta: { _fromHistory: true } },
                );
            }

            if (resultsForContinuation.length === 0) {
                break;
            }

            if (round === MAX_TOOL_ROUNDS - 1) {
                try {
                    // 群聊统一采用稳态非流式请求，无论是否开启低内存保护都不走高频吐字解析与回流
                    finalRawOutput = await sendLLMRequest(config, preset, llmMessages, regexes, meta, {
                        appId: "group_chat",
                        appTags,
                        debugSessionId: session.id,
                        signal: options?.signal,
                        // 预设开启「线上标签解析」时不透传原生思维链（改由下方标签提取）
                        onReasoning: onlineThinkingEnabled ? undefined : callbacks?.onReasoning,
                    });
                    throwIfAborted(options?.signal);
                    // 线上思维链标签解析：开启时从正文提取 <tag> 思维链并剥离标签
                    if (onlineThinkingEnabled) {
                        const tagThinking = extractThinkingTag(finalRawOutput, onlineThinkingTag);
                        if (tagThinking) callbacks?.onReasoning?.(tagThinking);
                        finalRawOutput = stripOnlineThinkingTag(finalRawOutput, onlineThinkingTag);
                    }
                    // 剔除预设配置的文本片段（<思考结束> 等残留标签）
                    finalRawOutput = stripPresetTexts(finalRawOutput, preset);
                } catch {
                    throwIfAborted(options?.signal);
                    /* use last output */
                }
            }
        }
    }
    }

    // Parse final output into per-character results
    throwIfAborted(options?.signal);
    const parsed = parseGroupChatResponse(finalRawOutput, nameToId);

    const finalResults: typeof parsed = [];
    for (const r of parsed) {
        const { cleanText, actions } = parseActionTags(r.responseText);
        if (actions.length > 0) {
            throwIfAborted(options?.signal);
            dispatchActions(actions, {
                characterId: r.characterId,
                sessionId: session.id,
                ownerUserId: targetUserEntityId,
                sourceEngine: "group_chat",
                signal: options?.signal,
            }).catch(err => console.warn("[GroupChat] Action dispatch failed:", err));
        }
        if (cleanText.trim()) {
            finalResults.push({ ...r, responseText: cleanText });
        }
    }

    recordBlackbox("group:reply_done", `members=${memberNames.length},replies=${finalResults.length}`);
    if (!options?.skipMemorySummarization) {
        scheduleGroupMemorySummarization(session.id, participantIds, chars, history, finalResults.length, targetUserEntityId);
    }

    return finalResults;
}

/**
 * 自定义 APP 的多角色"通用条目"补全：共用群聊的多人资料包组装（<member> 人设块、
 * 用户身份、记忆等结构化内容），但内容条目只按调用方给的 appTags 命中——不强塞
 * "text"/"offline" 等宿主内置场景 tag，APP 拿不到内置 APP 的格式条目。
 * 输出格式由 APP 自己的预设条目约定，返回原始文本，不经过群聊线上解析器
 * （parseGroupChatResponse）与动作标签剥离，由 APP 自行解析。
 */
export async function generateGroupRawCompletion(
    session: ChatSession,
    history: ChatMessage[],
    options?: GroupChatPromptBuildOptions & { signal?: AbortSignal; appId?: string },
): Promise<{ text: string; model: string; presetName: string }> {
    const { llmMessages, config, preset, regexes } = await buildGroupChatPromptMessages(
        session,
        history,
        {
            appTags: options?.appTags ?? [],
            disableTools: true,
            promptProfile: options?.promptProfile,
            apiConfigId: options?.apiConfigId,
        },
    );
    const rawOutput = await sendLLMRequest(config, preset, llmMessages, regexes, {
        characterName: `群聊:${session.groupName || "群聊"}`,
    }, {
        appId: options?.appId ?? "group_chat",
        appTags: options?.appTags ?? [],
        debugSessionId: session.id,
        signal: options?.signal,
    });
    return {
        text: rawOutput,
        model: config.defaultModel,
        presetName: preset?.name || "默认预设",
    };
}

export type GroupOfflineChatCompletionResult = ParsedOfflineResponse & {
    /** 模型思维链（reasoning）内容，供线下记录展示 */
    reasoning?: string;
    model: string;
    presetName: string;
};

export async function generateGroupOfflineChatCompletion(
    session: ChatSession,
    history: ChatMessage[],
    options?: { signal?: AbortSignal; onStreamDelta?: (delta: string) => void },
): Promise<GroupOfflineChatCompletionResult> {
    const { llmMessages, config, preset, regexes } = await buildGroupChatPromptMessages(
        session,
        history,
        {
            appTags: ["group_chat", "offline"],
            excludeOfflineSessionId: session.id,
            disableTools: true,
        },
    );
    const summaryTag = preset?.story_summary_tag?.trim() || "summary";
    const thinkingTag = preset?.thinking_tag?.trim() || "thinking";
    const offlineTagEnabled = preset?.offline_thinking_enabled === true;
    let reasoning = "";
    const meta = { characterName: `群聊:${session.groupName || "群聊"}` };
    const requestOptions = {
        appId: "group_chat",
        appTags: ["group_chat", "offline"],
        debugSessionId: session.id,
        signal: options?.signal,
        onReasoning: (t: string) => { reasoning = t; },
    };
    // 群聊线下统一走稳态非流式请求，避免多人大提示词叠加吐字期高频解析与内存峰值
    let rawOutput: string = await sendLLMRequest(config, preset, llmMessages, regexes, meta, requestOptions);
    // 剔除预设配置的文本片段（<思考结束> 等残留标签），不进入记录/提示词
    rawOutput = stripPresetTexts(rawOutput, preset);
    let parsed = parseOfflineResponse(rawOutput, summaryTag);
    // 思维链：预设开启「线下标签解析」时从正文提取 <thinking> 标签；关闭时走模型原生 reasoning（官方默认行为）
    if (offlineTagEnabled) {
        const tagThinking = extractThinkingTag(rawOutput, thinkingTag);
        if (tagThinking) reasoning = tagThinking;
        // 模型漏写 <content> 时 parseOfflineResponse 兜底把全文当正文，thinking 块会残留其中：
        // 这里统一剥掉，避免思考过程既进思维链又出现在正文（默认标签 thinking 兼容 thought）
        let cleanedContent = parsed.content;
        for (const tag of (thinkingTag === "thinking" ? ["thinking", "thought", "think"] : [thinkingTag])) {
            cleanedContent = stripOnlineThinkingTag(cleanedContent, tag);
        }
        parsed = { ...parsed, content: cleanedContent };
    }

    // 摘要缺失时自动补提：只带最后一轮上下文（系统提示 + 最后一条用户消息 + 本次输出），
    // 要求模型补一段摘要，避免「静默结束」导致该轮线下记录没有摘要、进不了短期记忆事件流。
    // 不重发完整 llmMessages：长对话下 token/延迟成本高，且摘要本来就只针对本轮关键事件。
    // 会话里关了「摘要自动补提」就不再多发这一次请求：漏了就漏了，只调一次 API
    const MAX_SUMMARY_RETRY = session.offlineSummaryRetry === false ? 0 : 2;
    const lastUserMessage = [...llmMessages].reverse().find(m => m.role === "user");
    for (let attempt = 0; attempt < MAX_SUMMARY_RETRY; attempt += 1) {
        if (parsed.summary.trim()) break;
        if (!parsed.content.trim() && !rawOutput.trim()) break; // 连正文都没有，补提没有意义
        const retryMessages: LLMMessage[] = [
            ...(llmMessages[0]?.role === "system" ? [llmMessages[0]] : []),
            ...(lastUserMessage ? [lastUserMessage] : []),
            { role: "assistant", content: rawOutput },
            {
                role: "user",
                content: `刚才的回复里没有输出 <${summaryTag}> 摘要。请只针对上面这段对话的关键事件补一段第三人称摘要，严格按以下格式输出，不要输出任何其他内容：\n<${summaryTag}>一句话摘要</${summaryTag}>`,
            },
        ];
        throwIfAborted(options?.signal);
        // 补提请求不带 onReasoning：避免用补提请求的思维链覆盖主请求已累积的完整思维链
        const retryRaw = stripPresetTexts(await sendLLMRequest(config, preset, retryMessages, regexes, meta, { ...requestOptions, onReasoning: undefined }), preset);
        const retried = parseOfflineResponse(retryRaw, summaryTag);
        if (retried.summary.trim()) {
            parsed = { ...parsed, summary: retried.summary.trim() };
            break;
        }
    }

    return {
        ...parsed,
        // 标签解析开启时补 thinking/thinkingTag（供离线记录展示）；关闭时保持 undefined，思维链走 reasoning（模型原生）
        ...(offlineTagEnabled ? {
            thinking: extractThinkingTag(rawOutput, thinkingTag) || undefined,
            thinkingTag,
        } : {}),
        model: config.defaultModel,
        presetName: preset?.name || "默认预设",
        reasoning: reasoning || undefined,
    };
}

/**
 * Preview-only: assembles the full group prompt payload without sending an API request.
 */
export async function previewGroupPromptPayload(
    session: ChatSession,
    history: ChatMessage[],
): Promise<{ messages: LLMMessage[]; characterName: string; model: string; presetName: string }> {
    // Use the SAME shared builder as generateGroupChatCompletion
    const { llmMessages, config, preset } = await buildGroupChatPromptMessages(session, history);

    const apiMessages = previewMessagesForApi(config, preset, llmMessages);

    return {
        messages: apiMessages,
        characterName: `群聊:${session.groupName || "群聊"}`,
        model: config.defaultModel,
        presetName: preset?.name ?? "(无预设)",
    };
}

export async function previewGroupPromptRequestSnapshot(
    session: ChatSession,
    history: ChatMessage[],
    options?: GroupChatPromptBuildOptions,
): Promise<DebugPromptSnapshot> {
    const { llmMessages, config, preset, memberNames, enabledTools, userName, appTags } = await buildGroupChatPromptMessages(session, history, { ...options });
    const requestMessages = toLlmRequestMessages(llmMessages);
    const meta = { characterName: `群聊:${session.groupName || "群聊"}`, userName };

    if (nativeToolProtocolForConfig(config) && enabledTools.length > 0) {
        const persistedSession = loadChatSessions().find(item => item.id === session.id);
        const expandedSourceIds = normalizeNativeExpandedToolSourceIds(
            persistedSession?.nativeExpandedToolSourceIds || session.nativeExpandedToolSourceIds,
            enabledTools,
        );
        const nativeBundle = buildNativeChatTools(enabledTools, expandedSourceIds, {
            actorNames: memberNames,
            characterName: `群聊:${session.groupName || "群聊"}`,
            userName,
        });
        const request = buildProviderRequest(config, preset, requestMessages, { tools: nativeBundle.definitions });
        return publishDebugPromptSnapshot({
            request,
            config,
            preset,
            meta,
            options: {
                appId: "group_chat",
                appTags,
                debugSessionId: session.id,
            },
            requestKind: "native-tools",
            tools: nativeBundle.definitions,
            forceFullSnapshot: true,
        });
    }

    const request = buildProviderRequest(config, preset, requestMessages);
    return publishDebugPromptSnapshot({
        request,
        config,
        preset,
        meta,
        options: {
            appId: "group_chat",
            appTags,
            debugSessionId: session.id,
        },
        requestKind: "completion",
        forceFullSnapshot: true,
    });
}
