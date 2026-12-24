// lib/mail-engine.ts
// 邮箱 (mail) AI 回复引擎：
// 1. 严格走标准 assemblePromptPayload（完整支持预设所有 Marker：人设、记忆、世界书、关系、栖所、日程、账户状态）；
// 2. 全量读取命中的无标签通用条目与 mail 子标签条目，绝不加额外字数硬截断；
// 3. 后台自动触发走 enqueueWorldLlmTask 避让前台聊天；用户手动点击「让对方立刻回复」走即时请求。

import { jsonrepair } from "jsonrepair";
import type { UserIdentity } from "@/components/settings/user-identity";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { sendLLMRequest } from "./chat-engine";
import { getActiveChatActor } from "./chat-scope-storage";
import { buildCalendarScheduleMarker } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { loadDwellingLayout } from "./dwelling-storage";
import { extractRawCharId, extractRawUserId, makeCharEntityId, makeUserEntityId, parseEntityId } from "./entity-id";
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
import { enqueueWorldLlmTask } from "./world-llm-queue";
import {
  ensureMailAccountProfile,
  loadMailThreadById,
  loadMailThreadMessages,
  sendMailBetweenAccounts,
  toMailParticipantFromAccount,
} from "./mail-storage";
import type { MailMessage, MailOriginKind, MailParticipant, MailProxyMeta, MailThread } from "./mail-types";

export type MailReplySubTag = "reply" | "blacklist_reachout" | "proxy_reply";

export type MailLlmParsedResult = {
  subject: string;
  body: string;
  saveAsDraft?: boolean;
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
      const body = typeof parsed.body === "string" ? parsed.body.trim() : "";
      if (body) {
        return {
          subject,
          body,
          saveAsDraft: parsed.saveAsDraft === true,
        };
      }
    } catch {
      // fall through to plain text fallback
    }
  }

  return {
    subject: fallbackSubject,
    body: cleaned || "已收到你的邮件，稍后详复。",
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
      const assembled = await assembleMailPromptForCharacter({
        character,
        subTag,
        recipient: ownerParticipant,
        threadMessages: nonDrafts,
        sceneHint: params.sceneHint,
        targetUserId: thread.ownerUserId ?? (parseEntityId(ownerAccountId).kind === "user" ? ownerAccountId : null),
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
      return parseMailLlmJson(raw, fallbackSubject);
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
