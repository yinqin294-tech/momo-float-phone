// lib/mail-engine.ts
// 邮箱 (mail) AI 回复引擎：
// 1. 严格走标准 assemblePromptPayload（完整支持预设所有 Marker：人设、记忆、世界书、关系、栖所、日程、账户状态）；
// 2. 全量读取命中的无标签通用条目与 mail 子标签条目，绝不加额外字数硬截断；
// 3. 后台自动触发走 enqueueWorldLlmTask 避让前台聊天；用户手动点击「让对方立刻回复」走即时请求。

import { jsonrepair } from "jsonrepair";
import type { UserIdentity } from "@/components/settings/user-identity";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { sendBrowserNotification } from "./browser-notification";
import { sendLLMRequest } from "./chat-engine";
import { getActiveChatActor } from "./chat-scope-storage";
import { loadChatAppSettings, loadChatMessages, loadChatSessions, type ChatSession } from "./chat-storage";
import {
  buildChatEmotionalResidueMacroText,
  getChatLivingRelationState,
  recordReevalEventHandled,
  resolveLivingRelationScopeId,
  setBlockedByCharacter,
  setEmotionalResidue,
  setMomentsBlockedByCharacter,
} from "./chat-living-state";
import { stripChatLiveStateTags } from "./rich-message-parser";
import { buildCalendarScheduleMarker } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { resolveSessionOwnership } from "./data-access";
import { loadDwellingLayout } from "./dwelling-storage";
import { extractRawCharId, extractRawUserId, makeCharEntityId, makeUserEntityId, parseEntityId } from "./entity-id";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { buildEffectiveCurrentScheduleText } from "./life-engine-storage";
import { assemblePromptPayload, type AssemblerInput, type LLMMessage } from "./llm-prompt-assembler";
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
import type { ApiConfig, PresetConfig, RegexConfig, WorldBookConfig } from "./settings-types";
import { prepareShortTermContext } from "./short-term-assembler";
import { cleanStreamText } from "./stream-preview";
import {
  enqueueWorldLlmTask,
  isChatGenerationOrLlmBusy,
  WorldQuotaExceededError,
} from "./world-llm-queue";
import { loadWorldScheduleSettings } from "./world-schedule-settings";
import { deriveCharacterLocationFromSchedule } from "./world-timeline-query";
import {
  dispatchMailIncomingNotice,
  ensureMailAccountProfile,
  findRecentMailThreadsBetweenPair,
  loadMailThreadById,
  loadMailThreadMessages,
  resolveActiveUserMailAccountId,
  saveMailDraft,
  sendMailBetweenAccounts,
  toMailParticipantFromAccount,
} from "./mail-storage";
import type { MailMessage, MailOriginKind, MailParticipant, MailProxyMeta, MailThread } from "./mail-types";

export type MailReplySubTag = "reply" | "blacklist_reachout" | "proxy_reply";

export type MailLlmParsedResult = {
  subject: string;
  body: string;
  saveAsDraft?: boolean;
  unblockChat?: boolean;
  unblockMoments?: boolean;
  residue?: string;
};

function formatThreadForPrompt(messages: MailMessage[]): string {
  if (messages.length === 0) return "（新邮件，无历史往来）";
  return messages
    .filter(m => !m.isDraft)
    .map((m, idx) => {
      const toLine = m.to.map(t => `${t.name}<${t.address}>`).join("、");
      const timeStr = m.createdAt.replace("T", " ").slice(0, 16);
      const proxyNote = m.proxyMeta
        ? ` [内部注：此封由${m.proxyMeta.actualActorName}代发]`
        : "";
      return [
        `--- 第 ${idx + 1} 封 (${timeStr})${proxyNote} ---`,
        `发件人：${m.from.name} <${m.from.address}>`,
        `收件人：${toLine}`,
        `主题：${m.subject}`,
        `正文：\n${m.body}`,
      ].join("\n");
    })
    .join("\n\n");
}

function parseMailLlmJson(raw: string, fallbackSubject: string): MailLlmParsedResult {
  const cleaned = cleanStreamText(raw, {
    stripXmlTags: ["think", "thinking", "analysis", "reasoning"],
  })
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(jsonrepair(cleaned.slice(start, end + 1))) as Record<string, unknown>;
      const subject =
        typeof parsed.subject === "string" && parsed.subject.trim()
          ? parsed.subject.trim().slice(0, 120)
          : fallbackSubject;
      const body = typeof parsed.body === "string" ? stripChatLiveStateTags(parsed.body).trim() : "";
      const residue = typeof parsed.residue === "string" ? parsed.residue.trim() : undefined;
      if (body) {
        return {
          subject,
          body,
          saveAsDraft: parsed.saveAsDraft === true,
          ...(parsed.unblockChat === true ? { unblockChat: true } : {}),
          ...(parsed.unblockMoments === true ? { unblockMoments: true } : {}),
          ...(residue !== undefined ? { residue } : {}),
        };
      }
    } catch {
      // fall through to plain text fallback
    }
  }

  return {
    subject: fallbackSubject,
    body: stripChatLiveStateTags(cleaned).trim() || "已收到你的邮件，稍后详复。",
  };
}

function resolveUserIdentityForTarget(targetUserId?: string | null): UserIdentity | null {
  const rawUid = targetUserId ? extractRawUserId(targetUserId) : null;
  if (rawUid) {
    const found = loadUserIdentities().find(u => u.id === rawUid);
    if (found) return found;
  }
  return getActiveChatActor().ownerIdentity ?? null;
}

/**
 * 标准邮箱预设装配管线（严格遵循预设无硬截断与多用户隔离）：
 * - 按单角色解析 mail APP 绑定（角色 mail 覆盖 > 角色默认 > mail APP 绑定 > 全局绑定）；
 * - 完整注入所有预设 Marker 与命中的无标签通用条目 / mail 子标签条目；
 * - 绝不对预设条目做额外字数硬截断。
 */
export async function assembleMailPromptForCharacter(params: {
  character: Character;
  subTag: MailReplySubTag;
  recipient: MailParticipant;
  threadMessages: MailMessage[];
  sceneHint?: string;
  targetUserId?: string | null;
}): Promise<{
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  llmMessages: LLMMessage[];
  userName: string;
} | null> {
  const { character, subTag, recipient, threadMessages, sceneHint, targetUserId } = params;
  const bindings = loadBindingConfig();
  const activeSlot = resolveBinding(bindings, character.id, "mail");
  const apiConfigs = loadApiConfigs();
  const fallbackSlot = !activeSlot.apiConfigId ? resolveBinding(bindings, undefined, "mail") : null;

  const apiConfig =
    (activeSlot.apiConfigId ? apiConfigs.find(entry => entry.id === activeSlot.apiConfigId) ?? null : null) ??
    (fallbackSlot?.apiConfigId ? apiConfigs.find(entry => entry.id === fallbackSlot.apiConfigId) ?? null : null) ??
    apiConfigs[0] ??
    null;
  if (!apiConfig) return null;

  const presets = loadPresets();
  let preset = activeSlot.presetId
    ? presets.find(entry => entry.id === activeSlot.presetId) ?? null
    : fallbackSlot?.presetId
      ? presets.find(entry => entry.id === fallbackSlot.presetId) ?? null
      : null;
  if (!preset) preset = presets.find(entry => entry.builtIn) ?? null;

  const allWorldBooks = loadWorldBooks();
  const worldBooks = (activeSlot.worldBookIds || [])
    .map(id => allWorldBooks.find(entry => entry.id === id))
    .filter(Boolean) as WorldBookConfig[];

  const allRegexes = loadRegexes();
  const regexes = (activeSlot.regexIds || [])
    .map(id => allRegexes.find(entry => entry.id === id))
    .filter(Boolean) as RegexConfig[];

  const userIdentity = resolveUserIdentityForTarget(targetUserId);
  const effectiveTargetUserId = targetUserId
    ? makeUserEntityId(extractRawUserId(targetUserId) || targetUserId)
    : userIdentity?.id
      ? makeUserEntityId(userIdentity.id)
      : null;

  const threadText = formatThreadForPrompt(threadMessages);
  const memConfig = loadMemoryConfig();
  const prepared = prepareShortTermContext(character.id, "mail", {
    history: [],
    ...(effectiveTargetUserId ? { targetUserId: effectiveTargetUserId } : {}),
  });
  const combinedActivationContext = [
    threadText,
    sceneHint,
    prepared.wbActivationContext,
  ]
    .filter(Boolean)
    .join("\n");

  const [coreResults, longResults] = await Promise.all([
    retrieveCoreMemoriesForPrompt(character.id, memConfig, { targetUserId: effectiveTargetUserId }).catch(() => []),
    retrieveMemoriesForPrompt(character.id, combinedActivationContext, memConfig, {
      targetUserId: effectiveTargetUserId,
    }).catch(() => []),
    loadDwellingLayout(character.id).catch(() => null),
  ]);

  const now = new Date();
  const coreMemories = formatCoreMemories(coreResults);
  const longTermMemories = formatLongTermMemories(longResults);
  const scheduleSummary = buildCalendarScheduleMarker("character", character.id, getWeekStartIso(now));
  const currentSchedule = buildEffectiveCurrentScheduleText(character.id, now, { ignoreLinkSwitch: true });

  const senderProfile = ensureMailAccountProfile(makeCharEntityId(character.id), character.name);
  const appTags = ["mail", subTag];
  const chatEmotionalResidue = effectiveTargetUserId
    ? buildChatEmotionalResidueMacroText(
        resolveLivingRelationScopeId({ ownerUserEntityId: effectiveTargetUserId }),
        character.id,
        userIdentity?.name || recipient.name,
      )
    : "";

  const llmMessages = assemblePromptPayload({
    character,
    history: [],
    preset,
    worldBooks,
    regexes,
    userIdentity,
    targetUserId: effectiveTargetUserId,
    appId: "mail",
    appTags,
    scheduleSummary,
    currentSchedule,
    coreMemories,
    longTermMemories,
    chatEmotionalResidue,
    worldBookActivationContext: combinedActivationContext || undefined,
    recentBlocks: prepared.recentBlocks,
    unifiedRecentItems: prepared.unifiedRecentItems,
    mailThreadContext: threadText,
    mailSceneHint: sceneHint || "",
    mailRecipientInfo: recipient.name,
    mailSenderAddress: senderProfile.address,
    mailRecipientAddress: recipient.address,
  } as AssemblerInput);

  // 若用户自定义预设里完全未包含任何带 mail 内容的 user 触发指令，做轻量安全补尾，保证模型一定知道要回哪封信
  const hasUserPrompt = llmMessages.some(m => m.role === "user");
  if (!hasUserPrompt) {
    llmMessages.push({
      role: "user",
      content: [
        `收件方：${recipient.name} <${recipient.address}>`,
        sceneHint ? `当前情境：${sceneHint}` : "",
        `历史邮件：\n${threadText}`,
        '请以你的真实身份写一封自然回信，严格输出 JSON：{"subject":"主题","body":"正文"}',
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  }

  return {
    apiConfig,
    preset,
    regexes,
    llmMessages,
    userName: userIdentity?.name?.trim() || "用户",
  };
}

/**
 * 为某条邮件线索触发对方立即回信（支持角色或 NPC）：
 * - background=false（默认）：用户手动点击「⚡ 让对方立刻回复」，走即时请求；
 * - background=true：后台自动触发（如拉黑破冰），走 enqueueWorldLlmTask 避让前台聊天。
 */
export async function generateMailReplyForThread(params: {
  threadId: string;
  /** 可选指定回信方；缺省自动从线索中推断对方（非当前邮箱主人） */
  responder?: MailParticipant;
  sceneHint?: string;
  subTag?: MailReplySubTag;
  originKind?: MailOriginKind;
  proxyMeta?: MailProxyMeta;
  background?: boolean;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; replyMessage?: MailMessage; error?: string }> {
  const thread = await loadMailThreadById(params.threadId);
  if (!thread) return { ok: false, error: "未找到对应邮件线索。" };

  const messages = await loadMailThreadMessages(thread.id);
  const nonDrafts = messages.filter(m => !m.isDraft);
  if (nonDrafts.length === 0) return { ok: false, error: "该线索下没有可回复的正文邮件。" };

  const ownerAccountId = thread.ownerAccountId;
  const ownerParticipant = toMailParticipantFromAccount(ownerAccountId);

  // 推断回信者（优先显式指定 > 线索中非本邮箱主人的最近一方）
  const responder: MailParticipant | undefined =
    params.responder ??
    (() => {
      for (let i = nonDrafts.length - 1; i >= 0; i -= 1) {
        const msg = nonDrafts[i];
        if (msg.from.entityId && msg.from.entityId !== ownerAccountId) return msg.from;
        const otherTo = msg.to.find(t => t.entityId && t.entityId !== ownerAccountId);
        if (otherTo) return otherTo;
      }
      return thread.participants.find(p => p.entityId !== ownerAccountId);
    })();

  if (!responder) {
    return { ok: false, error: "无法识别这封邮件的对方联系人。" };
  }

  const parsedResponder = parseEntityId(responder.entityId);
  const fallbackSubject = thread.subject.startsWith("Re:") ? thread.subject : `Re: ${thread.subject}`;

  const executeLlm = async (): Promise<MailLlmParsedResult> => {
    // 情况 1：对方是真实角色 -> 100% 走标准 assemblePromptPayload（全量预设 + 记忆 + 世界书）
    if (parsedResponder.kind === "character") {
      const charId = extractRawCharId(responder.entityId);
      const character = charId ? loadCharacters().find(c => c.id === charId) ?? null : null;
      if (!character) throw new Error("未找到对应的角色资料。");

      const ownerIsChar = parseEntityId(ownerAccountId).kind === "character";
      const subTag: MailReplySubTag = params.subTag ?? (ownerIsChar ? "proxy_reply" : "reply");
      const targetUserId = thread.ownerUserId ?? (parseEntityId(ownerAccountId).kind === "user" ? ownerAccountId : null);
      const livingScopeId = !ownerIsChar && targetUserId && loadChatAppSettings().livingInteractionEnabled !== false
        ? resolveLivingRelationScopeId({ ownerUserEntityId: targetUserId })
        : null;
      const livingStateBefore = livingScopeId ? getChatLivingRelationState(livingScopeId, character.id) : null;
      const isCharBlockingUser = Boolean(livingStateBefore?.blockedByCharacter);

      let effectiveSceneHint = params.sceneHint;
      if (isCharBlockingUser) {
        const blockHint = [
          `你之前在私聊里把对方拉黑了（对方发私聊都会被拒收），所以对方改用电子邮件来联系你。`,
          livingStateBefore?.blockedByCharacterReason
            ? `当时拉黑的原因/心结：${livingStateBefore.blockedByCharacterReason}`
            : "",
          `请完全忠于你的人设与当下真实情绪决定如何回信，绝不勉强原谅或强行洗白。`,
          `在返回的 JSON 中，除 subject 与 body 外，可按真实决定附带可选字段："unblockChat": true/false（仅在发自内心决定把对方移出私聊黑名单时设为 true，否则省略或 false）、"unblockMoments": true/false（是否同时解除朋友圈屏蔽）、"residue": "可选：1~2句更新后的心里话，翻篇写 clear"。`,
        ]
          .filter(Boolean)
          .join("\n");
        effectiveSceneHint = effectiveSceneHint ? `${effectiveSceneHint}\n\n${blockHint}` : blockHint;
      }

      const assembled = await assembleMailPromptForCharacter({
        character,
        subTag,
        recipient: ownerParticipant,
        threadMessages: nonDrafts,
        sceneHint: effectiveSceneHint,
        targetUserId,
      });
      if (!assembled) throw new Error("请先在「设置 → API 设置 / 绑定设置」中为邮箱配置文字 API。");

      const raw = await sendLLMRequest(
        assembled.apiConfig,
        assembled.preset,
        assembled.llmMessages,
        assembled.regexes,
        { characterName: character.name, userName: assembled.userName },
        {
          appId: "mail",
          appTags: ["mail", subTag],
          skipOutputRegex: true,
          signal: params.signal,
        },
      );
      const parsedReply = parseMailLlmJson(raw, fallbackSubject);
      if (isCharBlockingUser && livingScopeId) {
        const latestLiving = getChatLivingRelationState(livingScopeId, character.id);
        if (latestLiving.blockedByCharacter) {
          const latestMsgId = nonDrafts[nonDrafts.length - 1]?.id || thread.id;
          recordReevalEventHandled(livingScopeId, character.id, `mail:${latestMsgId}`, "mail");
          if (parsedReply.residue !== undefined) {
            setEmotionalResidue(livingScopeId, character.id, parsedReply.residue || null);
          }
          if (parsedReply.unblockMoments) {
            setMomentsBlockedByCharacter(livingScopeId, character.id, false);
          }
          if (parsedReply.unblockChat) {
            setBlockedByCharacter(livingScopeId, character.id, false);
          }
        }
      }
      return parsedReply;
    }

    // 情况 2：对方是 NPC / 外部发件人 -> 结合邮箱绑定世界书与线索上下文生成自然回信（无额外字数硬截断）
    const bindings = loadBindingConfig();
    const ownerParsed = parseEntityId(ownerAccountId);
    const ownerCharId = ownerParsed.kind === "character" ? ownerParsed.rawId : undefined;
    const ownerSlot = ownerCharId ? resolveBinding(bindings, ownerCharId, "mail") : null;
    const mailSlot = resolveBinding(bindings, undefined, "mail");
    const apiConfigs = loadApiConfigs();
    const apiConfig =
      (ownerSlot?.apiConfigId ? apiConfigs.find(c => c.id === ownerSlot.apiConfigId) : null) ??
      (mailSlot.apiConfigId ? apiConfigs.find(c => c.id === mailSlot.apiConfigId) : null) ??
      apiConfigs[0];
    if (!apiConfig) throw new Error("请先在「设置 → API 设置」中配置可用的文字 API。");

    const presets = loadPresets();
    const preset =
      (ownerSlot?.presetId ? presets.find(p => p.id === ownerSlot.presetId) ?? null : null) ??
      (mailSlot.presetId ? presets.find(p => p.id === mailSlot.presetId) ?? null : null);

    const threadText = formatThreadForPrompt(nonDrafts);
    const activationHaystack = `${responder.name} ${ownerParticipant.name} ${params.sceneHint || ""} ${threadText}`.toLowerCase();

    // 收集绑定世界书（角色 mail 绑定 + 全局 mail 绑定），常驻条目 + 命中关键词条目全量注入
    const worldBookIds = Array.from(
      new Set([...(ownerSlot?.worldBookIds ?? []), ...(mailSlot.worldBookIds ?? [])]),
    );
    const allWorldBooks = loadWorldBooks();
    const worldLoreBlocks: string[] = [];
    for (const wbId of worldBookIds) {
      const wb = allWorldBooks.find(book => book.id === wbId);
      if (!wb) continue;
      for (const entry of wb.entries) {
        if (entry.disable || !entry.content?.trim()) continue;
        if (entry.constant) {
          worldLoreBlocks.push(entry.content.trim());
          continue;
        }
        const keys = String(entry.key || "")
          .split(/[,，\n]/)
          .map(k => k.trim())
          .filter(Boolean);
        const matched = keys.some(k => {
          if (entry.use_regex) {
            try {
              return new RegExp(k, "i").test(activationHaystack);
            } catch {
              return false;
            }
          }
          return activationHaystack.includes(k.toLowerCase());
        });
        if (matched) {
          worldLoreBlocks.push(entry.content.trim());
        }
      }
    }

    const ownerChar = ownerCharId ? loadCharacters().find(c => c.id === ownerCharId) ?? null : null;
    const raw = await sendLLMRequest(
      apiConfig,
      preset,
      [
        {
          role: "system",
          content: [
            `你现在扮演邮件往来中的外部联系人/NPC「${responder.name}」（邮箱：${responder.address}）。`,
            `你正在给「${ownerParticipant.name}」（${ownerParticipant.address}）回复电子邮件。`,
            ownerChar ? `收件人「${ownerChar.name}」的公开背景参考：${ownerChar.persona?.trim() || "（无）"}` : "",
            worldLoreBlocks.length > 0 ? `相关世界设定：\n${worldLoreBlocks.join("\n\n")}` : "",
            "请完全符合该联系人身份、语气、世界观与上下文事实，自然回复邮件，不要跳出角色或暴露 AI 身份。",
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
        {
          role: "user",
          content: [
            params.sceneHint ? `背景说明：${params.sceneHint}` : "",
            `历史往来邮件：\n${threadText}`,
            '请严格输出 JSON：{"subject":"回复主题","body":"邮件正文"}',
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
      ],
      [],
      { characterName: responder.name, userName: ownerParticipant.name },
      { appId: "mail", appTags: ["mail", "proxy_reply"], skipOutputRegex: true, signal: params.signal },
    );
    return parseMailLlmJson(raw, fallbackSubject);
  };

  try {
    const parsed = params.background
      ? await enqueueWorldLlmTask({
          priority: "other",
          quotaKind: "other",
          label: `mail:${params.subTag ?? "reply"}`,
          run: executeLlm,
        })
      : await executeLlm();

    const responderAccountId =
      parsedResponder.kind === "character" && parsedResponder.rawId
        ? makeCharEntityId(parsedResponder.rawId)
        : `npc:${responder.name}`;

    const sent = await sendMailBetweenAccounts({
      senderAccountId: responderAccountId,
      senderParticipant: responder,
      to: [ownerParticipant],
      subject: parsed.subject,
      body: parsed.body,
      conversationKey: thread.conversationKey,
      category: thread.category,
      originKind: params.originKind ?? (thread.isBlacklistReachout ? "blacklist_reachout" : "normal"),
      proxyMeta: params.proxyMeta,
      ownerUserId: thread.ownerUserId,
    });

    const deliveredToOwner = sent.recipientDeliveries.find(d => d.ownerAccountId === ownerAccountId);
    return {
      ok: true,
      replyMessage: deliveredToOwner?.message ?? sent.senderMessage,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "生成回信失败，请检查 API 配置后重试。";
    return { ok: false, error: message };
  }
}

/** 辅助判定某线索是否可以点击「⚡ 让对方立刻回复」（系统纯模板广播或对方是真实用户本人时，不走 AI 代回） */
export function canTriggerInstantMailReply(thread: MailThread | null, messages: MailMessage[]): boolean {
  if (!thread || messages.length === 0) return false;
  if (thread.isSystemOnly) return false;
  if (thread.folder === "trash" || thread.folder === "spam_blocked") return false;
  const nonDrafts = messages.filter(m => !m.isDraft);
  if (nonDrafts.length === 0) return false;
  return thread.participants.some(p => {
    if (!p.entityId) return true; // 自定义外部地址允许 NPC 回信
    if (p.entityId === thread.ownerAccountId) return false;
    if (p.entityId.startsWith("sys:")) return false;
    // 查手机模式下角色给真实用户发信已直接双写投递至用户收件箱，不替用户生成 AI 回信
    if (p.entityId.startsWith("user:") || p.entityId.startsWith("alt:")) return false;
    return true;
  });
}

// ── Phase 4：聊天拉黑破冰发邮件通道 + 后台避让调度 ──────────────────────────────────

const MAIL_BLACKLIST_REACHOUT_STATE_KEY = "mail:blacklist_reachout_v1";
registerKvMigration(MAIL_BLACKLIST_REACHOUT_STATE_KEY);

const MAX_UNANSWERED_BLACKLIST_REACHOUTS = 5;
const SCHEDULER_TICK_MIN_SCAN_GAP_MS = 10 * 60_000;

export type BlacklistReachoutTriggerSource = "schedule_roll" | "sudden_event" | "scheduler_tick";

type BlacklistReachoutRecord = {
  lastAttemptAtMs: number;
  lastSentAtMs: number;
  lastDraftAtMs: number;
  unansweredSentCount: number;
  lastThreadId?: string;
};

export type BlacklistMailTarget = {
  character: Character;
  ownerUserId: string;
  userIdentity: UserIdentity;
  session: ChatSession;
};

export type BlacklistMailReachoutResult = {
  triggered: boolean;
  outcome: "sent" | "draft" | "skipped";
  reason?: string;
  threadId?: string;
  messageId?: string;
};

let blacklistReachoutInFlight = false;
let lastSchedulerScanAtMs = 0;

function makeReachoutPairKey(characterId: string, ownerUserId: string): string {
  const cleanChar = extractRawCharId(characterId) || characterId.trim();
  const cleanUser = extractRawUserId(ownerUserId) || ownerUserId.trim();
  return `${cleanChar}::user:${cleanUser}`;
}

function loadBlacklistReachoutStateMap(): Record<string, BlacklistReachoutRecord> {
  if (typeof window === "undefined") return {};
  try {
    const raw = kvGet(MAIL_BLACKLIST_REACHOUT_STATE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, BlacklistReachoutRecord>;
  } catch {
    return {};
  }
}

function saveBlacklistReachoutStateMap(map: Record<string, BlacklistReachoutRecord>): void {
  if (typeof window === "undefined") return;
  kvSet(MAIL_BLACKLIST_REACHOUT_STATE_KEY, JSON.stringify(map));
}

/** 当用户在邮箱回复了角色的拉黑挽回邮件时调用，清零连续未回复计数，形成完整破冰闭环 */
export function resetBlacklistReachoutStreak(characterId: string, ownerUserId: string): void {
  if (typeof window === "undefined" || !characterId || !ownerUserId) return;
  const key = makeReachoutPairKey(characterId, ownerUserId);
  const map = loadBlacklistReachoutStateMap();
  const prev = map[key];
  if (!prev) return;
  map[key] = {
    ...prev,
    unansweredSentCount: 0,
  };
  saveBlacklistReachoutStateMap(map);
}

/**
 * 查找所有「在针对某特定 ownerUserId 的私聊中被拉黑」的合法角色-用户对：
 * - 严格多用户隔离：只认 resolveSessionOwnership 产出唯一主用户的私聊会话，绝不读全局当前用户兜底。
 */
export function findBlacklistedPrivateTargets(characterId?: string): BlacklistMailTarget[] {
  if (typeof window === "undefined") return [];
  const sessions = loadChatSessions();
  const charMap = new Map(loadCharacters().map(c => [c.id, c]));
  const userMap = new Map(loadUserIdentities().map(u => [u.id, u]));
  const targets: BlacklistMailTarget[] = [];
  const seen = new Set<string>();

  for (const session of sessions) {
    if (session.isGroup) continue;
    if (session.peerKind === "user") continue;
    if (session.chatAccountId) continue;
    if (session.isBlacklisted !== true) continue;
    if (characterId && session.contactId !== characterId) continue;

    const character = charMap.get(session.contactId);
    if (!character) continue;

    const ownership = resolveSessionOwnership(session);
    if (ownership.ownerUserIds.length !== 1) continue;
    const ownerUserId = ownership.ownerUserIds[0];
    const rawUserId = extractRawUserId(ownerUserId);
    if (!rawUserId) continue;
    const userIdentity = userMap.get(rawUserId);
    if (!userIdentity) continue;

    const dedupKey = makeReachoutPairKey(character.id, ownerUserId);
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    targets.push({
      character,
      ownerUserId: makeUserEntityId(rawUserId),
      userIdentity,
      session,
    });
  }

  return targets;
}

/** 判断指定角色是否正被指定主用户拉黑（供日程提示与邮箱回信上下文复用） */
export function isCharacterBlacklistedByUser(characterId: string, ownerUserId?: string | null): boolean {
  if (!characterId || !ownerUserId) return false;
  const rawUserId = extractRawUserId(ownerUserId);
  if (!rawUserId) return false;
  const canonicalUserId = makeUserEntityId(rawUserId);
  return findBlacklistedPrivateTargets(characterId).some(t => t.ownerUserId === canonicalUserId);
}

function computePersonaReachoutProfile(character: Character): {
  cooldownMultiplier: number;
  triggerProbability: Record<BlacklistReachoutTriggerSource, number>;
  nightOwl: boolean;
  toneHint: string;
} {
  const text = `${character.persona || ""} ${character.personality || ""} ${character.briefPersona || ""}`;
  const highInitiative = /黏人|偏执|病娇|深情|执着|冲动|敏感|焦虑|话痨|主动|爱撒娇|坦诚|直球|离不开|占有欲|害怕失去/.test(text);
  const restrained = /高冷|傲娇|嘴硬|疏离|克制|面子薄|骄傲|冷淡|内敛|寡言|理性|冷静|隐忍/.test(text);
  const nightOwl = /熬夜|夜猫子|失眠|通宵|夜间|深夜/.test(text);

  if (highInitiative && !restrained) {
    return {
      cooldownMultiplier: 0.85,
      triggerProbability: { sudden_event: 0.85, schedule_roll: 0.55, scheduler_tick: 0.38 },
      nightOwl,
      toneHint: "你在被拉黑后情绪起伏明显，很难忍住不去联系对方，可能会认真道歉、追问或写下压抑许久的长文；若实在犹豫也可能先存草稿。",
    };
  }
  if (restrained && !highInitiative) {
    return {
      cooldownMultiplier: 1.2,
      triggerProbability: { sudden_event: 0.6, schedule_roll: 0.35, scheduler_tick: 0.24 },
      nightOwl,
      toneHint: "你平时偏克制或拉不下脸，可能会借着公事/还东西/确认近况作由头试探联系，或者写了一半反复斟酌后先存进草稿箱（saveAsDraft: true）。",
    };
  }
  return {
    cooldownMultiplier: 1.0,
    triggerProbability: { sudden_event: 0.72, schedule_roll: 0.45, scheduler_tick: 0.3 },
    nightOwl,
    toneHint: "请完全顺应你与对方当下的关系张力与情绪：既可以真正发出道歉信、解释长文或公事试探，也可以因为顾虑而先写一半存进草稿箱（saveAsDraft: true）。",
  };
}

function getRequiredCooldownMs(
  record: BlacklistReachoutRecord | undefined,
  triggerSource: BlacklistReachoutTriggerSource,
  cooldownMultiplier: number,
): number {
  const streak = record?.unansweredSentCount ?? 0;
  let baseHours = 6;
  if (triggerSource === "sudden_event") {
    baseHours = streak === 0 ? 3 : streak === 1 ? 6 : 12;
  } else if (triggerSource === "schedule_roll") {
    baseHours = streak === 0 ? 6 : streak === 1 ? 12 : streak === 2 ? 24 : 36;
  } else {
    baseHours = streak === 0 ? 8 : streak === 1 ? 16 : streak === 2 ? 24 : 36;
  }
  // 如果上次只存了草稿还没发出去，允许稍快一步（至少间隔 4 小时）
  if (record && record.lastDraftAtMs > record.lastSentAtMs && streak === 0) {
    baseHours = Math.min(baseHours, 4);
  }
  return Math.round(baseHours * 3_600_000 * cooldownMultiplier);
}

function formatRecentBlacklistedChatSummary(sessionId: string, characterName: string, userName: string): string {
  const rawMsgs = loadChatMessages(sessionId, 18);
  const visible = rawMsgs
    .filter(m => !m.isRetracted && m.mediaType !== "tool_call" && m.mediaType !== "tool_result")
    .slice(-12);
  if (visible.length === 0) return "（私聊记录较空，双方目前处于被拉黑状态）";
  return visible
    .map(m => {
      const time = m.createdAt ? m.createdAt.replace("T", " ").slice(5, 16) : "";
      const text = String(m.content || "").replace(/\s+/g, " ").trim().slice(0, 140);
      if (m.role === "system") return `[${time} 系统] ${text}`;
      const speaker = m.role === "user" ? userName : characterName;
      const rejectedMark = m.status === "rejected" ? "（已发出但被对方拒收）" : "";
      return `[${time} ${speaker}]${rejectedMark}：${text || "[富媒体消息]"}`;
    })
    .join("\n");
}

function isCharacterSleepingNow(characterId: string, now: Date, nightOwl: boolean): boolean {
  try {
    const derived = deriveCharacterLocationFromSchedule(characterId, now);
    if (derived.activityState === "sleeping") return true;
  } catch {
    // ignore schedule query errors
  }
  const hour = now.getHours();
  if (!nightOwl && hour >= 1 && hour < 6) {
    return true;
  }
  return false;
}

/**
 * 执行一次拉黑破冰发邮件（或存角色邮箱草稿箱）：
 * - 严格走标准 assembleMailPromptForCharacter（tags: ["mail", "blacklist_reachout"]，无字数硬截断）；
 * - 严格走 enqueueWorldLlmTask({ priority: "other", label: "mail:blacklist_reachout" }) 避让前台聊天；
 * - 严格按目标私聊的 ownerUserId 隔离落盘；仅当收件人等于当前活跃用户时弹出桌面轻通知。
 */
export async function executeBlacklistMailReachout(params: {
  target: BlacklistMailTarget;
  triggerSource: BlacklistReachoutTriggerSource;
  triggerContext?: string;
  now?: Date;
  bypassQueue?: boolean;
}): Promise<BlacklistMailReachoutResult> {
  if (typeof window === "undefined") {
    return { triggered: false, outcome: "skipped", reason: "ssr" };
  }

  const now = params.now ?? new Date();
  const { character, ownerUserId, userIdentity, session } = params.target;
  const charAccountId = makeCharEntityId(character.id);
  const pairKey = makeReachoutPairKey(character.id, ownerUserId);

  // 触发前确认私聊仍处于拉黑状态
  const latestSessionBefore = loadChatSessions().find(s => s.id === session.id);
  if (!latestSessionBefore?.isBlacklisted) {
    return { triggered: false, outcome: "skipped", reason: "not_blacklisted" };
  }

  const userParticipant = toMailParticipantFromAccount(ownerUserId, userIdentity.name);
  const charParticipant = toMailParticipantFromAccount(charAccountId, character.name);
  const personaProfile = computePersonaReachoutProfile(character);

  // 读取该角色与该主用户之间已有的近期邮件线索（严格隔离）
  const recentPairThreads = await findRecentMailThreadsBetweenPair(charAccountId, ownerUserId, 5);
  const latestReachoutThread = recentPairThreads.find(t => t.isBlacklistReachout) ?? recentPairThreads[0] ?? null;
  const existingThreadMessages = latestReachoutThread
    ? await loadMailThreadMessages(latestReachoutThread.id)
    : [];

  // 若最新线索仅有未发出的破冰草稿，或用户已在该线索中回复过，沿用其 conversationKey
  const latestExistingDraft = existingThreadMessages.find(m => m.isDraft && m.originKind === "blacklist_reachout");
  const userHasRepliedInThread = existingThreadMessages.some(
    m => !m.isDraft && (m.from.entityId === ownerUserId || m.from.entityId?.startsWith("user:")),
  );
  const reuseConversationKey =
    latestReachoutThread && (latestExistingDraft || userHasRepliedInThread)
      ? latestReachoutThread.conversationKey
      : undefined;

  const recentChatText = formatRecentBlacklistedChatSummary(
    session.id,
    character.name,
    userIdentity.name || "对方",
  );
  const sceneHint = [
    `当前情境：你在私聊里被「${userIdentity.name || "对方"}」拉黑了，发过去的消息一直被拒收。你想起还能通过电子邮件联系对方。`,
    params.triggerContext ? `当下触发契机：${params.triggerContext}` : "",
    `人设与心理参考：${personaProfile.toneHint}`,
    `被拉黑前的最近私聊片段：\n${recentChatText}`,
    "注意：如果此刻你拉不下脸、一时不知道该怎么发送、或写到一半犹豫退缩，请把 saveAsDraft 设为 true，这封信会静静留在你的邮箱草稿箱里（不会发出）；如果你决定真正发出，请将 saveAsDraft 设为 false。",
  ]
    .filter(Boolean)
    .join("\n\n");

  const assembled = await assembleMailPromptForCharacter({
    character,
    subTag: "blacklist_reachout",
    recipient: userParticipant,
    threadMessages: existingThreadMessages.filter(m => !m.isDraft),
    sceneHint,
    targetUserId: ownerUserId,
  });

  if (!assembled) {
    return { triggered: false, outcome: "skipped", reason: "no_api_config" };
  }

  const runLlm = () =>
    sendLLMRequest(
      assembled.apiConfig,
      assembled.preset,
      assembled.llmMessages,
      assembled.regexes,
      { characterName: character.name, userName: assembled.userName },
      {
        appId: "mail",
        appTags: ["mail", "blacklist_reachout"],
        skipOutputRegex: true,
      },
    );

  let rawResponse = "";
  try {
    rawResponse = params.bypassQueue
      ? await runLlm()
      : await enqueueWorldLlmTask({
          priority: "other",
          quotaKind: "other",
          label: "mail:blacklist_reachout",
          run: runLlm,
        });
  } catch (err) {
    if (err instanceof WorldQuotaExceededError) {
      return { triggered: false, outcome: "skipped", reason: "quota_exceeded" };
    }
    console.warn("[MailBlacklistReachout] LLM failed:", err);
    return { triggered: false, outcome: "skipped", reason: "llm_failed" };
  }

  // 落盘前二次核验：若等待/生成期间用户已解除拉黑，则静默放弃
  const latestSessionAfter = loadChatSessions().find(s => s.id === session.id);
  if (!latestSessionAfter?.isBlacklisted) {
    return { triggered: false, outcome: "skipped", reason: "unblacklisted_during_generation" };
  }

  const fallbackSubject = `想和你说几句话`;
  const parsed = parseMailLlmJson(rawResponse, fallbackSubject);
  if (!parsed.body.trim()) {
    return { triggered: false, outcome: "skipped", reason: "empty_body" };
  }

  const stateMap = loadBlacklistReachoutStateMap();
  const prevState = stateMap[pairKey] ?? {
    lastAttemptAtMs: 0,
    lastSentAtMs: 0,
    lastDraftAtMs: 0,
    unansweredSentCount: 0,
  };
  const nowMs = now.getTime();

  // 分支 A：先存进角色自己的邮箱草稿箱（isDraft: true），留给查手机时偶然发现
  if (parsed.saveAsDraft === true) {
    const draftRes = await saveMailDraft({
      ownerAccountId: charAccountId,
      draftMessageId: latestExistingDraft?.id,
      conversationKey: reuseConversationKey,
      to: [userParticipant],
      subject: parsed.subject,
      body: parsed.body,
      originKind: "blacklist_reachout",
      ownerUserId,
    });
    stateMap[pairKey] = {
      ...prevState,
      lastAttemptAtMs: nowMs,
      lastDraftAtMs: nowMs,
      lastThreadId: draftRes.thread.id,
    };
    saveBlacklistReachoutStateMap(stateMap);
    return {
      triggered: true,
      outcome: "draft",
      threadId: draftRes.thread.id,
      messageId: draftRes.message.id,
    };
  }

  // 分支 B：真正发出拉黑挽回邮件（跨邮箱双写落盘 + 自动写入记忆 + 桌面轻通知）
  const sentRes = await sendMailBetweenAccounts({
    senderAccountId: charAccountId,
    senderParticipant: charParticipant,
    to: [userParticipant],
    subject: parsed.subject,
    body: parsed.body,
    conversationKey: reuseConversationKey,
    category: "primary",
    originKind: "blacklist_reachout",
    draftMessageId: latestExistingDraft?.id,
    ownerUserId,
  });

  const deliveredToUser = sentRes.recipientDeliveries.find(d => d.ownerAccountId === ownerUserId);

  stateMap[pairKey] = {
    ...prevState,
    lastAttemptAtMs: nowMs,
    lastSentAtMs: nowMs,
    unansweredSentCount: prevState.unansweredSentCount + 1,
    lastThreadId: deliveredToUser?.thread.id ?? sentRes.senderThread.id,
  };
  saveBlacklistReachoutStateMap(stateMap);

  // 严格多用户隔离：仅当收件人正是当前活跃操作用户时才弹出桌面轻通知，绝不跨用户弹窗泄密
  if (deliveredToUser && ownerUserId === resolveActiveUserMailAccountId()) {
    dispatchMailIncomingNotice({
      threadId: deliveredToUser.thread.id,
      ownerAccountId: ownerUserId,
      senderName: character.name,
      subject: parsed.subject,
      snippet: deliveredToUser.message.snippet,
      avatar: character.avatar ?? null,
      isBlacklistReachout: true,
    });
    sendBrowserNotification(`新邮件 · ${character.name}`, {
      body: `《${parsed.subject}》${deliveredToUser.message.snippet}`,
      icon: character.avatar || undefined,
    });
  }

  return {
    triggered: true,
    outcome: "sent",
    threadId: deliveredToUser?.thread.id ?? sentRes.senderThread.id,
    messageId: deliveredToUser?.message.id ?? sentRes.senderMessage.id,
  };
}

/**
 * 供世界滚动日程 / 突发事件完成时调用的拉黑破冰调度入口：
 * - 严格按冷却、连续未回复上限与人设概率裁定；
 * - 异步后台入队（priority="other"），绝不阻塞日程滚动或抢占前台聊天。
 */
export function maybeScheduleBlacklistMailReachoutForCharacter(params: {
  characterId: string;
  triggerSource: BlacklistReachoutTriggerSource;
  triggerContext?: string;
  now?: Date;
}): boolean {
  if (typeof window === "undefined") return false;
  if (blacklistReachoutInFlight) return false;
  if (isChatGenerationOrLlmBusy()) return false;

  const now = params.now ?? new Date();
  const targets = findBlacklistedPrivateTargets(params.characterId);
  if (targets.length === 0) return false;

  const stateMap = loadBlacklistReachoutStateMap();
  const nowMs = now.getTime();

  for (const target of targets) {
    const pairKey = makeReachoutPairKey(target.character.id, target.ownerUserId);
    const record = stateMap[pairKey];
    if ((record?.unansweredSentCount ?? 0) >= MAX_UNANSWERED_BLACKLIST_REACHOUTS) continue;

    const profile = computePersonaReachoutProfile(target.character);
    if (isCharacterSleepingNow(target.character.id, now, profile.nightOwl)) continue;

    const requiredCooldownMs = getRequiredCooldownMs(record, params.triggerSource, profile.cooldownMultiplier);
    const lastActionMs = Math.max(record?.lastAttemptAtMs ?? 0, record?.lastSentAtMs ?? 0, record?.lastDraftAtMs ?? 0);
    if (lastActionMs > 0 && nowMs - lastActionMs < requiredCooldownMs) continue;

    const probability = profile.triggerProbability[params.triggerSource];
    if (Math.random() > probability) {
      // 未掷中时记录轻量退避（1 小时内不重复掷骰）
      stateMap[pairKey] = {
        lastAttemptAtMs: nowMs - requiredCooldownMs + 3_600_000,
        lastSentAtMs: record?.lastSentAtMs ?? 0,
        lastDraftAtMs: record?.lastDraftAtMs ?? 0,
        unansweredSentCount: record?.unansweredSentCount ?? 0,
        lastThreadId: record?.lastThreadId,
      };
      saveBlacklistReachoutStateMap(stateMap);
      continue;
    }

    blacklistReachoutInFlight = true;
    void executeBlacklistMailReachout({
      target,
      triggerSource: params.triggerSource,
      triggerContext: params.triggerContext,
      now,
    })
      .catch(err => {
        console.warn("[MailBlacklistReachout] scheduled execution error:", err);
      })
      .finally(() => {
        blacklistReachoutInFlight = false;
      });
    return true;
  }

  return false;
}

/**
 * 供 WorldTimelineScheduler 每分钟低优兜底巡检：
 * - 尊重世界日程后台总开关；
 * - 严格避让活跃前台聊天与高优生成；
 * - 每轮扫描间隔 ≥10 分钟且单轮最多触发 1 位被拉黑角色，防止后台并发争抢。
 */
export async function evaluateBlacklistMailReachoutTick(options?: {
  now?: Date;
  forceScan?: boolean;
}): Promise<BlacklistMailReachoutResult> {
  if (typeof window === "undefined") {
    return { triggered: false, outcome: "skipped", reason: "ssr" };
  }
  const settings = loadWorldScheduleSettings();
  if (!settings.enabled && !options?.forceScan) {
    return { triggered: false, outcome: "skipped", reason: "scheduler_disabled" };
  }
  if (blacklistReachoutInFlight) {
    return { triggered: false, outcome: "skipped", reason: "in_flight" };
  }
  if (isChatGenerationOrLlmBusy()) {
    return { triggered: false, outcome: "skipped", reason: "chat_busy" };
  }

  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  if (!options?.forceScan && nowMs - lastSchedulerScanAtMs < SCHEDULER_TICK_MIN_SCAN_GAP_MS) {
    return { triggered: false, outcome: "skipped", reason: "scan_throttled" };
  }
  lastSchedulerScanAtMs = nowMs;

  const targets = findBlacklistedPrivateTargets();
  if (targets.length === 0) {
    return { triggered: false, outcome: "skipped", reason: "no_blacklisted_targets" };
  }

  const stateMap = loadBlacklistReachoutStateMap();
  // 按上次联系时间最久远优先排序，避免总是同一角色占坑
  const orderedTargets = [...targets].sort((a, b) => {
    const recA = stateMap[makeReachoutPairKey(a.character.id, a.ownerUserId)];
    const recB = stateMap[makeReachoutPairKey(b.character.id, b.ownerUserId)];
    return (recA?.lastAttemptAtMs ?? 0) - (recB?.lastAttemptAtMs ?? 0);
  });

  for (const target of orderedTargets) {
    const pairKey = makeReachoutPairKey(target.character.id, target.ownerUserId);
    const record = stateMap[pairKey];
    if ((record?.unansweredSentCount ?? 0) >= MAX_UNANSWERED_BLACKLIST_REACHOUTS) continue;

    const profile = computePersonaReachoutProfile(target.character);
    if (isCharacterSleepingNow(target.character.id, now, profile.nightOwl)) continue;

    const requiredCooldownMs = getRequiredCooldownMs(record, "scheduler_tick", profile.cooldownMultiplier);
    const lastActionMs = Math.max(record?.lastAttemptAtMs ?? 0, record?.lastSentAtMs ?? 0, record?.lastDraftAtMs ?? 0);
    if (lastActionMs > 0 && nowMs - lastActionMs < requiredCooldownMs) continue;

    if (!options?.forceScan && Math.random() > profile.triggerProbability.scheduler_tick) {
      stateMap[pairKey] = {
        lastAttemptAtMs: nowMs - requiredCooldownMs + 3_600_000,
        lastSentAtMs: record?.lastSentAtMs ?? 0,
        lastDraftAtMs: record?.lastDraftAtMs ?? 0,
        unansweredSentCount: record?.unansweredSentCount ?? 0,
        lastThreadId: record?.lastThreadId,
      };
      saveBlacklistReachoutStateMap(stateMap);
      continue;
    }

    blacklistReachoutInFlight = true;
    try {
      return await executeBlacklistMailReachout({
        target,
        triggerSource: "scheduler_tick",
        triggerContext: "独自闲下来时想起被拉黑这件事，决定打开邮箱写点什么。",
        now,
      });
    } finally {
      blacklistReachoutInFlight = false;
    }
  }

  return { triggered: false, outcome: "skipped", reason: "cooldown_or_roll_skipped" };
}
