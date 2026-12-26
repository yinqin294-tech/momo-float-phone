// lib/chat-living-reeval.ts
// 角色反向拉黑期间的跨 APP 哄人 / 托人说情后台重评引擎。
// 铁律：
// 1. 严格按 ownerScopeId + characterId 隔离（主号 "user:<id>" / 小号 "alt:<id>"），严禁回查全局活跃账号；
// 2. 严格走 enqueueWorldLlmTask(priority: "other") 避让前台聊天 + 标准 assemblePromptPayload（完整人设/记忆/世界书/心结，零硬截断）；
// 3. 事件 ID 去重 + 冷却节流 + 内存并发锁 + 落盘前二次核验；
// 4. 绝不强制原谅、绝不强行洗白、绝不弹游戏化提示框。

import { jsonrepair } from "jsonrepair";
import type { UserIdentity } from "@/components/settings/user-identity";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { getCharacterWorldGroupId, listAllRelationsForNode } from "./character-world-storage";
import { sendBrowserNotification } from "./browser-notification";
import { buildCalendarScheduleMarker } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { findChatAltAccount, resolveChatAltAccountIdentity } from "./chat-alt-account-storage";
import { sendLLMRequest } from "./chat-engine";
import { dispatchChatMessageNotice } from "./chat-notification-events";
import { getActiveChatActor } from "./chat-scope-storage";
import {
    loadChatAppSettings,
    loadChatMessages,
    loadChatSessions,
    pushChatMessage,
    resolveChatCharacterAvatar,
    type ChatMessage,
    type ChatSession,
} from "./chat-storage";
import { resolveSessionOwnership } from "./data-access";
import { loadDwellingLayout } from "./dwelling-storage";
import {
    extractRawUserId,
    makeCharEntityId,
    makeUserEntityId,
    parseEntityId,
} from "./entity-id";
import { buildEffectiveCurrentScheduleText } from "./life-engine-storage";
import { assemblePromptPayload, type AssemblerInput } from "./llm-prompt-assembler";
import {
    dispatchMailIncomingNotice,
    loadMailThreadById,
    loadMailThreadMessages,
    resolveActiveUserMailAccountId,
    sendMailBetweenAccounts,
    toMailParticipantFromAccount,
} from "./mail-storage";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { loadMemoryConfig } from "./memory-storage";
import {
    loadApiConfigs,
    loadBindingConfig,
    loadPresets,
    loadRegexes,
    loadUserIdentities,
    loadWorldBooks,
    resolveBinding,
} from "./settings-storage";
import type { RegexConfig, WorldBookConfig } from "./settings-types";
import { prepareShortTermContext } from "./short-term-assembler";
import { cleanStreamText } from "./stream-preview";
import { stripChatLiveStateTags } from "./rich-message-parser";
import { enqueueWorldLlmTask, WorldQuotaExceededError } from "./world-llm-queue";
import {
    buildChatEmotionalResidueMacroText,
    getChatLivingRelationState,
    listBlockedByCharacterStatesForOwner,
    makeLivingRelationKey,
    recordReevalEventHandled,
    resolveLivingRelationScopeId,
    setBlockedByCharacter,
    setEmotionalResidue,
    setMomentsBlockedByCharacter,
} from "./chat-living-state";

export type LivingReevalSource = "mail" | "shop_gift" | "intercession";

const COOLDOWN_MS_BY_SOURCE: Record<LivingReevalSource, number> = {
    mail: 25_000,
    shop_gift: 180_000,
    intercession: 180_000,
};

const INTERCESSION_INTENT_RE = /拉黑|黑名单|被拒收|拒收|发不出消息|联系不上|说情|求情|劝劝|劝一下|帮我说说|帮我说|带句话|带个话|转告|代为转达|传话|道歉|赔不是|哄哄|原谅|和好|消气|别生气|别气了|气消/;

const inFlightPairs = new Set<string>();

interface ParsedReevalDecision {
    decision: "keep_blocked" | "unblock";
    residue?: string;
    unblockMoments?: boolean;
    chatMessage?: string;
    replyMailSubject?: string;
    replyMailBody?: string;
}

function resolveUserContextForScope(ownerScopeId: string): {
    ownerUserEntityId: string | null;
    userIdentity: UserIdentity | null;
    userName: string;
    altAccountId: string | null;
} {
    const parsed = parseEntityId(ownerScopeId);
    if (parsed.kind === "alt" && parsed.rawId) {
        const alt = findChatAltAccount(parsed.rawId);
        const ownerIdentity = alt
            ? loadUserIdentities().find(u => u.id === alt.userIdentityId) ?? null
            : null;
        const ownerUserEntityId = alt?.userIdentityId ? makeUserEntityId(alt.userIdentityId) : null;
        const altIdentity = resolveChatAltAccountIdentity(parsed.rawId) ?? ownerIdentity;
        return {
            ownerUserEntityId,
            userIdentity: altIdentity,
            userName: alt?.nickname || ownerIdentity?.name || "对方",
            altAccountId: parsed.rawId,
        };
    }

    const rawUid = extractRawUserId(ownerScopeId) || (parsed.kind === "user" ? parsed.rawId : "");
    const identity = rawUid ? loadUserIdentities().find(u => u.id === rawUid) ?? null : null;
    return {
        ownerUserEntityId: rawUid ? makeUserEntityId(rawUid) : null,
        userIdentity: identity,
        userName: identity?.name?.trim() || "对方",
        altAccountId: null,
    };
}

function findPrivateSessionForLivingScope(ownerScopeId: string, characterId: string): ChatSession | null {
    const parsed = parseEntityId(ownerScopeId);
    const sessions = loadChatSessions();
    if (parsed.kind === "alt" && parsed.rawId) {
        return sessions.find(s => (
            !s.isGroup
            && s.peerKind !== "user"
            && s.contactId === characterId
            && s.chatAccountId === parsed.rawId
        )) ?? null;
    }

    const canonicalUser = parsed.kind === "user" && parsed.rawId
        ? makeUserEntityId(parsed.rawId)
        : (extractRawUserId(ownerScopeId) ? makeUserEntityId(extractRawUserId(ownerScopeId)!) : ownerScopeId);

    for (const s of sessions) {
        if (s.isGroup || s.peerKind === "user" || s.chatAccountId || s.contactId !== characterId) continue;
        const ownership = resolveSessionOwnership(s);
        if (ownership.ownerUserIds.length === 1 && ownership.ownerUserIds[0] === canonicalUser) {
            return s;
        }
    }
    return null;
}

function isScopeCurrentlyActiveInUi(ownerScopeId: string): boolean {
    if (typeof window === "undefined") return false;
    try {
        const active = getActiveChatActor();
        const activeScope = resolveLivingRelationScopeId({
            chatAccountId: active.chatAccountId,
            ownerUserEntityId: active.ownerUserEntityId,
            ownerUserId: active.ownerUserId,
        });
        return activeScope === ownerScopeId;
    } catch {
        return false;
    }
}

function formatRecentPrivateChatExcerpt(
    sessionId: string | null,
    characterName: string,
    userName: string,
): string {
    if (!sessionId) return "（暂无近期私聊记录）";
    const msgs = loadChatMessages(sessionId, 20)
        .filter(m => !m.isRetracted && m.mediaType !== "tool_call" && m.mediaType !== "tool_result")
        .slice(-14);
    if (msgs.length === 0) return "（暂无近期私聊记录）";
    return msgs
        .map(m => {
            const time = m.createdAt ? m.createdAt.replace("T", " ").slice(5, 16) : "";
            const text = stripChatLiveStateTags(String(m.content || "")).replace(/\s+/g, " ").trim().slice(0, 160);
            if (m.role === "system") return `[${time} 系统] ${text}`;
            const speaker = m.role === "user" ? userName : characterName;
            const rejectedTag = m.status === "rejected" ? "（你已拉黑对方，此消息被拒收）" : "";
            return `[${time} ${speaker}]${rejectedTag}：${text || "[富媒体消息]"}`;
        })
        .join("\n");
}

function parseReevalDecisionJson(raw: string): ParsedReevalDecision | null {
    const cleaned = cleanStreamText(raw, {
        stripXmlTags: ["think", "thinking", "analysis", "reasoning", "chat_live_state"],
    })
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();

    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end <= start) return null;

    try {
        const parsed = JSON.parse(jsonrepair(cleaned.slice(start, end + 1))) as Record<string, unknown>;
        const rawDecision = typeof parsed.decision === "string" ? parsed.decision.trim().toLowerCase() : "";
        const decision: "keep_blocked" | "unblock" =
            rawDecision === "unblock" || parsed.unblock === true || parsed.unblockChat === true
                ? "unblock"
                : "keep_blocked";

        const residue = typeof parsed.residue === "string" ? parsed.residue.trim() : undefined;
        const unblockMoments = parsed.unblockMoments === true;
        const chatMessage = typeof parsed.chatMessage === "string"
            ? stripChatLiveStateTags(parsed.chatMessage).trim().slice(0, 240)
            : "";
        const replyMailSubject = typeof parsed.replyMailSubject === "string"
            ? parsed.replyMailSubject.trim().slice(0, 120)
            : "";
        const replyMailBody = typeof parsed.replyMailBody === "string"
            ? stripChatLiveStateTags(parsed.replyMailBody).trim()
            : "";

        return {
            decision,
            ...(residue !== undefined ? { residue } : {}),
            ...(unblockMoments ? { unblockMoments: true } : {}),
            ...(chatMessage ? { chatMessage } : {}),
            ...(replyMailSubject ? { replyMailSubject } : {}),
            ...(replyMailBody ? { replyMailBody } : {}),
        };
    } catch {
        return null;
    }
}

function canReevalNow(
    ownerScopeId: string,
    characterId: string,
    eventId: string,
    source: LivingReevalSource,
): boolean {
    if (typeof window === "undefined") return false;
    if (loadChatAppSettings().livingInteractionEnabled === false) return false;
    if (!ownerScopeId || !characterId || !eventId) return false;

    const state = getChatLivingRelationState(ownerScopeId, characterId);
    if (!state.blockedByCharacter) return false;
    if (state.processedReevalEventIds?.includes(eventId)) return false;

    const pairKey = makeLivingRelationKey(ownerScopeId, characterId);
    if (inFlightPairs.has(pairKey)) return false;

    if (state.lastReevalAt) {
        const lastMs = Date.parse(state.lastReevalAt);
        const cooldownMs = COOLDOWN_MS_BY_SOURCE[source];
        if (Number.isFinite(lastMs) && Date.now() - lastMs < cooldownMs) {
            return false;
        }
    }
    return true;
}

async function executeLivingReeval(params: {
    ownerScopeId: string;
    characterId: string;
    eventId: string;
    source: LivingReevalSource;
    bindingAppId: "mail" | "chat";
    eventDescription: string;
    activationExcerpt: string;
    mailContext?: {
        threadId: string;
        conversationKey: string;
        subject: string;
        ownerAccountId: string;
    };
}): Promise<{ ok: boolean; decision?: "keep_blocked" | "unblock"; skippedReason?: string }> {
    const { ownerScopeId, characterId, eventId, source } = params;
    if (!canReevalNow(ownerScopeId, characterId, eventId, source)) {
        return { ok: false, skippedReason: "gated" };
    }

    const pairKey = makeLivingRelationKey(ownerScopeId, characterId);
    inFlightPairs.add(pairKey);

    try {
        const result = await enqueueWorldLlmTask({
            priority: "other",
            quotaKind: "other",
            label: `chat:living_reeval:${source}`,
            run: async () => {
                // 排队结束后二次核验状态，防止期间已手动解黑仍浪费 API
                if (loadChatAppSettings().livingInteractionEnabled === false) {
                    return { ok: false, skippedReason: "disabled" as const };
                }
                const currentState = getChatLivingRelationState(ownerScopeId, characterId);
                if (!currentState.blockedByCharacter) {
                    return { ok: false, skippedReason: "not_blocked" as const };
                }
                if (currentState.processedReevalEventIds?.includes(eventId)) {
                    return { ok: false, skippedReason: "dedup" as const };
                }

                const character = loadCharacters().find(c => c.id === characterId) ?? null;
                if (!character) {
                    return { ok: false, skippedReason: "missing_character" as const };
                }

                const userCtx = resolveUserContextForScope(ownerScopeId);
                const bindings = loadBindingConfig();
                const primarySlot = resolveBinding(bindings, character.id, params.bindingAppId);
                const fallbackSlot = !primarySlot.apiConfigId
                    ? resolveBinding(bindings, character.id, "chat")
                    : null;
                const globalSlot = !primarySlot.apiConfigId && !fallbackSlot?.apiConfigId
                    ? resolveBinding(bindings, undefined, "chat")
                    : null;

                const apiConfigs = loadApiConfigs();
                const apiConfig =
                    (primarySlot.apiConfigId ? apiConfigs.find(c => c.id === primarySlot.apiConfigId) ?? null : null)
                    ?? (fallbackSlot?.apiConfigId ? apiConfigs.find(c => c.id === fallbackSlot.apiConfigId) ?? null : null)
                    ?? (globalSlot?.apiConfigId ? apiConfigs.find(c => c.id === globalSlot.apiConfigId) ?? null : null)
                    ?? apiConfigs[0]
                    ?? null;
                if (!apiConfig) {
                    return { ok: false, skippedReason: "no_api_config" as const };
                }

                const presets = loadPresets();
                const preset =
                    (primarySlot.presetId ? presets.find(p => p.id === primarySlot.presetId) ?? null : null)
                    ?? (fallbackSlot?.presetId ? presets.find(p => p.id === fallbackSlot.presetId) ?? null : null)
                    ?? presets.find(p => p.builtIn)
                    ?? null;

                const allWorldBooks = loadWorldBooks();
                const effectiveSlot = primarySlot.worldBookIds?.length ? primarySlot : (fallbackSlot ?? primarySlot);
                const worldBooks = (effectiveSlot.worldBookIds || [])
                    .map(id => allWorldBooks.find(wb => wb.id === id))
                    .filter(Boolean) as WorldBookConfig[];

                const allRegexes = loadRegexes();
                const regexes = (effectiveSlot.regexIds || [])
                    .map(id => allRegexes.find(r => r.id === id))
                    .filter(Boolean) as RegexConfig[];

                const privateSession = findPrivateSessionForLivingScope(ownerScopeId, characterId);
                const recentChatText = formatRecentPrivateChatExcerpt(
                    privateSession?.id ?? null,
                    character.name,
                    userCtx.userName,
                );
                const residueMacro = buildChatEmotionalResidueMacroText(ownerScopeId, characterId, userCtx.userName);

                const memConfig = loadMemoryConfig();
                const prepared = prepareShortTermContext(character.id, "chat", {
                    history: [],
                    ...(userCtx.ownerUserEntityId ? { targetUserId: userCtx.ownerUserEntityId } : {}),
                });
                const combinedActivation = [
                    params.activationExcerpt,
                    params.eventDescription,
                    residueMacro,
                    prepared.wbActivationContext,
                ]
                    .filter(Boolean)
                    .join("\n");

                const [coreResults, longResults] = await Promise.all([
                    retrieveCoreMemoriesForPrompt(character.id, memConfig, {
                        targetUserId: userCtx.ownerUserEntityId,
                    }).catch(() => []),
                    retrieveMemoriesForPrompt(character.id, combinedActivation, memConfig, {
                        targetUserId: userCtx.ownerUserEntityId,
                    }).catch(() => []),
                    loadDwellingLayout(character.id).catch(() => null),
                ]);

                const now = new Date();
                const coreMemories = formatCoreMemories(coreResults);
                const longTermMemories = formatLongTermMemories(longResults);
                const scheduleSummary = buildCalendarScheduleMarker("character", character.id, getWeekStartIso(now));
                const currentSchedule = buildEffectiveCurrentScheduleText(character.id, now, { ignoreLinkSwitch: true });

                const llmMessages = assemblePromptPayload({
                    character,
                    history: [],
                    preset,
                    worldBooks,
                    regexes,
                    userIdentity: userCtx.userIdentity,
                    targetUserId: userCtx.ownerUserEntityId,
                    appId: params.bindingAppId,
                    appTags: [params.bindingAppId, "living_reeval"],
                    scheduleSummary,
                    currentSchedule,
                    coreMemories,
                    longTermMemories,
                    chatEmotionalResidue: residueMacro,
                    worldBookActivationContext: combinedActivation || undefined,
                    recentBlocks: prepared.recentBlocks,
                    unifiedRecentItems: prepared.unifiedRecentItems,
                } as AssemblerInput);

                const mailReplyHint = source === "mail"
                    ? ',"replyMailSubject":"若你想回这封邮件则写主题，不想回留空字符串","replyMailBody":"若你想回这封邮件则写正文，不想回留空字符串"'
                    : "";

                llmMessages.push({
                    role: "user",
                    content: [
                        `【当前真实处境】`,
                        `你之前在私聊里把「${userCtx.userName}」拉黑了（对方发来的私聊消息都会被直接拒收）。`,
                        currentState.blockedByCharacterReason
                            ? `你当时拉黑对方的心结/原因：${currentState.blockedByCharacterReason}`
                            : "",
                        currentState.emotionalResidue
                            ? `你眼下心里还惦记着的那根刺：${currentState.emotionalResidue}`
                            : "",
                        `【被拉黑前后的近期私聊片段】\n${recentChatText}`,
                        `【刚刚通过其他渠道发生的事】\n${params.eventDescription}`,
                        `【请完全忠于你的人设与当下真实情绪做决定】`,
                        `1. 绝不要勉强原谅或强行洗白。如果你还没消气、觉得这点诚意不够、或者你的性格本就记仇/慢热/冷硬，请坦然保持拉黑（"decision": "keep_blocked"）。`,
                        `2. 即使继续拉黑，如果心里那根刺松动了一点、或者反而更烦了，可以在 "residue" 里用 1~2 句你自己的口吻更新；无变化可省略该字段；彻底翻篇可写 "clear"。`,
                        `3. 只有当你发自内心觉得气消了、或想给个台阶下时，才把 "decision" 设为 "unblock"；如果同时想恢复对方看你朋友圈的权限，可设 "unblockMoments": true。`,
                        `4. 若你决定移出黑名单（"unblock"），且想在私聊主动给对方发一句符合人设的短消息，请填在 "chatMessage"；也可以静悄悄解黑不主动发消息（"chatMessage": ""）。`,
                        `请严格只输出一个 JSON 对象，不要附加任何解释或系统口吻：`,
                        `{"decision":"keep_blocked 或 unblock","residue":"可选：1~2句心里话或 clear","unblockMoments":false,"chatMessage":"仅在 unblock 且想主动发一句私聊时填写，否则留空"${mailReplyHint}}`,
                    ]
                        .filter(Boolean)
                        .join("\n\n"),
                });

                const raw = await sendLLMRequest(
                    apiConfig,
                    preset,
                    llmMessages,
                    regexes,
                    { characterName: character.name, userName: userCtx.userName },
                    {
                        appId: params.bindingAppId,
                        appTags: [params.bindingAppId, "living_reeval"],
                        skipOutputRegex: true,
                    },
                );

                const parsed = parseReevalDecisionJson(raw);
                if (!parsed) {
                    recordReevalEventHandled(ownerScopeId, characterId, eventId, source);
                    return { ok: false, skippedReason: "invalid_json" as const };
                }

                // 落盘前二次核验：若排队/生成期间用户已在逃生舱手动解黑，则不再覆盖
                const latestState = getChatLivingRelationState(ownerScopeId, characterId);
                if (!latestState.blockedByCharacter || loadChatAppSettings().livingInteractionEnabled === false) {
                    return { ok: false, skippedReason: "state_changed_during_generation" as const };
                }

                recordReevalEventHandled(ownerScopeId, characterId, eventId, source);

                if (parsed.residue !== undefined) {
                    setEmotionalResidue(ownerScopeId, characterId, parsed.residue || null);
                }
                if (parsed.unblockMoments) {
                    setMomentsBlockedByCharacter(ownerScopeId, characterId, false);
                }

                if (parsed.decision === "unblock") {
                    setBlockedByCharacter(ownerScopeId, characterId, false);

                    if (parsed.chatMessage && privateSession) {
                        const savedMsg = pushChatMessage({
                            sessionId: privateSession.id,
                            role: "assistant",
                            content: parsed.chatMessage,
                            senderCharacterId: character.id,
                            senderName: character.name,
                        });
                        if (typeof window !== "undefined") {
                            window.dispatchEvent(new CustomEvent("chat-messages-updated", {
                                detail: { sessionId: privateSession.id },
                            }));
                        }
                        if (isScopeCurrentlyActiveInUi(ownerScopeId)) {
                            const avatar = resolveChatCharacterAvatar(character) || null;
                            dispatchChatMessageNotice({
                                sessionId: privateSession.id,
                                senderName: character.name,
                                avatar,
                                body: savedMsg.content.slice(0, 80),
                            });
                            sendBrowserNotification(character.name, {
                                body: savedMsg.content.slice(0, 60),
                                icon: avatar || undefined,
                            });
                        }
                    }
                }

                // 邮箱认错信渠道：若角色决定顺便写一封回信，双写投递到原邮件线索
                if (source === "mail" && params.mailContext && parsed.replyMailBody) {
                    const charAccountId = makeCharEntityId(character.id);
                    const charParticipant = toMailParticipantFromAccount(charAccountId, character.name);
                    const userParticipant = toMailParticipantFromAccount(params.mailContext.ownerAccountId, userCtx.userName);
                    const replySubject = parsed.replyMailSubject
                        || (params.mailContext.subject.startsWith("Re:")
                            ? params.mailContext.subject
                            : `Re: ${params.mailContext.subject}`);
                    const sentRes = await sendMailBetweenAccounts({
                        senderAccountId: charAccountId,
                        senderParticipant: charParticipant,
                        to: [userParticipant],
                        subject: replySubject,
                        body: parsed.replyMailBody,
                        conversationKey: params.mailContext.conversationKey,
                        category: "primary",
                        originKind: "normal",
                        ownerUserId: params.mailContext.ownerAccountId,
                    });
                    const deliveredToUser = sentRes.recipientDeliveries.find(
                        d => d.ownerAccountId === params.mailContext?.ownerAccountId,
                    );
                    if (deliveredToUser && params.mailContext.ownerAccountId === resolveActiveUserMailAccountId()) {
                        dispatchMailIncomingNotice({
                            threadId: deliveredToUser.thread.id,
                            ownerAccountId: params.mailContext.ownerAccountId,
                            senderName: character.name,
                            subject: replySubject,
                            snippet: deliveredToUser.message.snippet,
                            avatar: character.avatar ?? null,
                        });
                        sendBrowserNotification(`新邮件 · ${character.name}`, {
                            body: `《${replySubject}》${deliveredToUser.message.snippet}`,
                            icon: character.avatar || undefined,
                        });
                    }
                }

                return { ok: true, decision: parsed.decision };
            },
        });
        return result;
    } catch (err) {
        if (err instanceof WorldQuotaExceededError) {
            return { ok: false, skippedReason: "quota_exceeded" };
        }
        console.warn("[ChatLivingReeval] background reeval failed:", err);
        return { ok: false, skippedReason: "llm_failed" };
    } finally {
        inFlightPairs.delete(pairKey);
    }
}

/**
 * 渠道 ①：邮箱认错信触发后台重评（当用户给正在拉黑自己的角色发了邮件且未点立即回复时）。
 */
export function scheduleMailLivingReeval(params: {
    ownerUserId: string;
    characterId: string;
    threadId: string;
    messageId: string;
    subject: string;
    body: string;
    conversationKey: string;
}): void {
    const rawUser = extractRawUserId(params.ownerUserId);
    if (!rawUser || !params.characterId) return;
    const ownerScopeId = makeUserEntityId(rawUser);
    const eventId = `mail:${params.messageId}`;
    if (!canReevalNow(ownerScopeId, params.characterId, eventId, "mail")) return;

    void (async () => {
        let threadText = `主题：${params.subject}\n正文：\n${params.body}`;
        try {
            const thread = await loadMailThreadById(params.threadId);
            if (thread) {
                const msgs = (await loadMailThreadMessages(thread.id)).filter(m => !m.isDraft).slice(-6);
                if (msgs.length > 0) {
                    threadText = msgs
                        .map(m => `[${m.from.name}] 主题：${m.subject}\n${m.body}`)
                        .join("\n\n---\n\n");
                }
            }
        } catch {
            // fallback to current message body
        }

        await executeLivingReeval({
            ownerScopeId,
            characterId: params.characterId,
            eventId,
            source: "mail",
            bindingAppId: "mail",
            eventDescription: `对方见私聊发不过去，改用电子邮件给你写了一封信：\n${threadText}`,
            activationExcerpt: `${params.subject}\n${params.body}`,
            mailContext: {
                threadId: params.threadId,
                conversationKey: params.conversationKey,
                subject: params.subject,
                ownerAccountId: ownerScopeId,
            },
        });
    })();
}

/**
 * 渠道 ②：商城下单送礼触发后台重评（当用户给正在拉黑自己的角色下单寄礼物/商品时）。
 */
export function scheduleShopGiftLivingReeval(params: {
    ownerUserId: string;
    characterId: string;
    orderId: string;
    itemSummary: string;
    storeName: string;
    paidAmount: number;
    isGift?: boolean;
    giftNote?: string;
}): void {
    const rawUser = extractRawUserId(params.ownerUserId);
    if (!rawUser || !params.characterId) return;
    const ownerScopeId = makeUserEntityId(rawUser);
    const eventId = `shop:${params.orderId}`;
    if (!canReevalNow(ownerScopeId, params.characterId, eventId, "shop_gift")) return;

    const noteLine = params.giftNote?.trim() ? `，并附了留言卡片：「${params.giftNote.trim()}」` : "";
    const giftWord = params.isGift ? "一份礼物订单" : "一笔寄给你的商城订单";
    const desc = `你的手机收到了商城物流/订单通知：对方在「${params.storeName}」给你下单了${giftWord}——「${params.itemSummary}」（实付 ¥${params.paidAmount}）${noteLine}。`;

    void executeLivingReeval({
        ownerScopeId,
        characterId: params.characterId,
        eventId,
        source: "shop_gift",
        bindingAppId: "chat",
        eventDescription: desc,
        activationExcerpt: `${params.storeName} ${params.itemSummary} ${params.giftNote || ""}`,
    });
}

function areCharactersConnectedForIntercession(
    targetCharacterId: string,
    mediatorIds: string[],
    isGroup: boolean,
    groupParticipantIds: readonly string[],
): boolean {
    if (isGroup && groupParticipantIds.includes(targetCharacterId)) {
        return true;
    }
    const targetWorld = getCharacterWorldGroupId(targetCharacterId);
    const targetRelations = listAllRelationsForNode(targetCharacterId);
    const relatedIds = new Set<string>();
    for (const rel of targetRelations) {
        if (rel.fromCharacterId === targetCharacterId) relatedIds.add(rel.toCharacterId);
        if (rel.toCharacterId === targetCharacterId) relatedIds.add(rel.fromCharacterId);
    }

    for (const mid of mediatorIds) {
        if (!mid || mid === targetCharacterId) continue;
        if (relatedIds.has(mid)) return true;
        const mediatorWorld = getCharacterWorldGroupId(mid);
        if (targetWorld && mediatorWorld && targetWorld === mediatorWorld) {
            return true;
        }
    }
    return false;
}

/**
 * 渠道 ③：群聊或与其他角色私聊中托人说情触发后台重评。
 * 先做 O(1) 廉价检查：当前作用域没有任何被拉黑角色时立刻返回，零开销。
 */
export function maybeScheduleIntercessionReevalFromChat(params: {
    ownerScopeId: string;
    sessionId: string;
    isGroup: boolean;
    groupName?: string;
    /** 当前单聊对象 ID（单聊时传入） */
    contactId?: string;
    /** 群聊所有角色成员 ID（群聊时传入） */
    groupParticipantIds?: readonly string[];
    /** 本轮最新对话文本（用于匹配被拉黑角色姓名与说情意图） */
    recentMessages: ChatMessage[];
    /** 本轮刚落盘的回复文本 */
    latestAssistantText: string;
    /** 本轮唯一批次 ID（用于事件去重） */
    batchId: string;
    /** 中间人名称（单聊角色名或群名） */
    mediatorLabel: string;
}): void {
    if (typeof window === "undefined") return;
    if (loadChatAppSettings().livingInteractionEnabled === false) return;

    const blockedList = listBlockedByCharacterStatesForOwner(params.ownerScopeId);
    if (blockedList.length === 0) return;

    const recentSlice = params.recentMessages
        .filter(m => !m.isRetracted && (m.role === "user" || m.role === "assistant"))
        .slice(-6);
    const recentUserText = recentSlice
        .filter(m => m.role === "user")
        .map(m => String(m.content || ""))
        .join("\n");
    const combinedText = `${recentUserText}\n${params.latestAssistantText}`;
    if (!INTERCESSION_INTENT_RE.test(combinedText)) return;

    const allChars = loadCharacters();
    const charById = new Map<string, Character>(allChars.map(c => [c.id, c]));
    const mediatorIds = params.isGroup
        ? [...(params.groupParticipantIds ?? [])]
        : (params.contactId ? [params.contactId] : []);

    const excerpt = [
        ...recentSlice.map(m => `${m.senderName || (m.role === "user" ? "对方" : params.mediatorLabel)}：${stripChatLiveStateTags(String(m.content || "")).trim().slice(0, 140)}`),
        params.latestAssistantText.trim()
            ? `${params.mediatorLabel}：${stripChatLiveStateTags(params.latestAssistantText).trim().slice(0, 160)}`
            : "",
    ]
        .filter(Boolean)
        .join("\n");

    for (const blockedState of blockedList) {
        const targetId = blockedState.characterId;
        if (!targetId) continue;
        // 单聊中当前聊的不是自己，但做好防御
        if (!params.isGroup && params.contactId === targetId) continue;

        const targetChar = charById.get(targetId);
        if (!targetChar?.name?.trim()) continue;
        const targetName = targetChar.name.trim();
        if (!combinedText.includes(targetName)) continue;

        // 同世界 / 关系网校验：防止不同隔离世界的无关角色乱跨世界传话
        if (!areCharactersConnectedForIntercession(targetId, mediatorIds, params.isGroup, params.groupParticipantIds ?? [])) {
            continue;
        }

        const eventId = `intercession:${params.sessionId}:${params.batchId}:${targetId}`;
        if (!canReevalNow(params.ownerScopeId, targetId, eventId, "intercession")) continue;

        const sourcePlace = params.isGroup
            ? `群聊「${params.groupName || "群聊"}」里`
            : `共同认识的人「${params.mediatorLabel}」那里`;
        const desc = params.isGroup && (params.groupParticipantIds ?? []).includes(targetId)
            ? `你在${sourcePlace}看到了对方托人说情/提起你们闹矛盾的对话：\n${excerpt}`
            : `对方在${sourcePlace}提起了被你拉黑的事、想托人替自己说情或带句话给你。大致对话经过：\n${excerpt}`;

        void executeLivingReeval({
            ownerScopeId: params.ownerScopeId,
            characterId: targetId,
            eventId,
            source: "intercession",
            bindingAppId: "chat",
            eventDescription: desc,
            activationExcerpt: `${targetName}\n${excerpt}`,
        });
    }
}
