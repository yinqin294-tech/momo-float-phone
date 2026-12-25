// lib/mail-memory.ts
// 邮箱记忆投影存储与过滤：
// 1. 仅沉淀有剧情价值的真实交互邮件（普通往来、拉黑挽回、查/反查手机代回埋点），
//    自动过滤纯系统账单 / 股票 / 借条 / 世界简报 / 购物 VIP 推广 / 草稿 / 静态快照被动迁移；
// 2. 每条投影严格携带 ownerUserId 与规范 participantIds，无缝接入 short-term-assembler 多用户隔离闸门；
// 3. 同步读写 KV（单角色上限 40 条，每条精简摘要），确保 assembleNativeTimeline 同步生成器零阻塞读取。

import { loadCharacters } from "./character-storage";
import {
  dedupeEntityIds,
  extractOwnerUserEntityIds,
  extractRawCharId,
  extractRawUserId,
  makeCharEntityId,
  makeUserEntityId,
  parseEntityId,
} from "./entity-id";
import { kvGet, kvRemove, kvSet, registerDynamicPrefix } from "./kv-db";
import type { MailMessage, MailOriginKind } from "./mail-types";

export const MAIL_MEMORY_PREFIX = "mail:mem_v1:";
const MAX_MAIL_MEMORY_ENTRIES_PER_CHARACTER = 40;

registerDynamicPrefix(MAIL_MEMORY_PREFIX);

export type MailProjectionEntry = {
  id: string;
  characterId: string;
  threadId: string;
  conversationKey: string;
  timestamp: string;
  authorType: "user" | "character" | "npc";
  content: string;
  /** 严格多用户隔离字段：涉及主用户时绑定 "user:<id>" */
  ownerUserId?: string;
  /** 全部规范参与方实体 ID（如 ["char:c1", "user:u1"]） */
  participantIds: string[];
  originKind?: MailOriginKind;
  proxyMode?: "user_as_char" | "char_as_user";
};

const SYSTEM_EXCLUDED_ORIGINS = new Set<MailOriginKind>([
  "finance_stock",
  "finance_bill",
  "finance_iou",
  "world_finance",
  "shop_vip",
  "checkphone_migrated",
]);

function storageKey(characterId: string): string {
  return `${MAIL_MEMORY_PREFIX}${characterId}`;
}

function compactText(text: string, maxLen = 140): string {
  const clean = String(text || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

/** 判定单封邮件是否具备剧情价值、应沉淀到记忆系统 */
export function shouldProjectMailToMemory(message: MailMessage): boolean {
  if (!message) return false;
  // 草稿不进记忆
  if (message.isDraft) return false;
  // 任意代发/代回埋点均具备高剧情价值（查手机代发 / 反查手机代回）
  if (message.proxyMeta) return true;
  // 纯代码零 Token 系统通知 / 账单 / 推广不进记忆
  if (message.isSystemTemplate) return false;
  if (message.from.entityId?.startsWith("sys:")) return false;
  if (message.originKind && SYSTEM_EXCLUDED_ORIGINS.has(message.originKind)) return false;
  // 必须有有效正文或主题
  if (!message.body.trim() && !message.subject.trim()) return false;
  return true;
}

function readRawEntries(characterId: string): MailProjectionEntry[] {
  if (typeof window === "undefined" || !characterId) return [];
  try {
    const raw = kvGet(storageKey(characterId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is MailProjectionEntry =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.characterId === "string" &&
          typeof item.timestamp === "string" &&
          typeof item.content === "string" &&
          Array.isArray(item.participantIds),
      )
      .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  } catch {
    return [];
  }
}

function writeRawEntries(characterId: string, entries: MailProjectionEntry[]): void {
  if (typeof window === "undefined" || !characterId) return;
  const compacted = [...entries]
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    .slice(-MAX_MAIL_MEMORY_ENTRIES_PER_CHARACTER);
  if (compacted.length === 0) {
    kvRemove(storageKey(characterId));
    return;
  }
  kvSet(storageKey(characterId), JSON.stringify(compacted));
}

function resolveAuthorType(message: MailMessage, charEntityId: string): "user" | "character" | "npc" {
  if (message.proxyMeta?.mode === "user_as_char") return "user";
  if (message.proxyMeta?.mode === "char_as_user") return "character";
  const fromParsed = parseEntityId(message.from.entityId);
  if (fromParsed.kind === "user" || fromParsed.kind === "alt") return "user";
  if (fromParsed.kind === "character" || message.from.entityId === charEntityId) return "character";
  return "npc";
}

function buildProjectionSentence(
  message: MailMessage,
  targetCharId: string,
  targetCharName: string,
): string {
  const charEntityId = makeCharEntityId(targetCharId);
  const subject = compactText(message.subject || "（无主题）", 48);
  const snippet = compactText(message.body || message.snippet, 150);
  const toNames =
    message.to
      .map(t => {
        const parsed = parseEntityId(t.entityId);
        if (parsed.kind === "user" || parsed.kind === "alt") return "{{user}}";
        if (t.entityId === charEntityId) return targetCharName;
        return t.name || t.address;
      })
      .filter(Boolean)
      .join("、") || "对方";

  const fromParsed = parseEntityId(message.from.entityId);
  const fromLabel =
    fromParsed.kind === "user" || fromParsed.kind === "alt"
      ? "{{user}}"
      : message.from.entityId === charEntityId
        ? targetCharName
        : message.from.name || message.from.address;

  if (message.proxyMeta?.mode === "user_as_char") {
    if (message.from.entityId === charEntityId) {
      return `{{user}}在查手机时以${targetCharName}的身份给${toNames}代发了邮件《${subject}》：${snippet}`;
    }
    return `${fromLabel}给${toNames}发来邮件《${subject}》（实由{{user}}代发）：${snippet}`;
  }

  if (message.proxyMeta?.mode === "char_as_user") {
    return `${message.proxyMeta.actualActorName}在反查手机时以{{user}}的身份给${toNames}代发了邮件《${subject}》：${snippet}`;
  }

  if (message.originKind === "blacklist_reachout") {
    if (fromParsed.kind === "user" || fromParsed.kind === "alt") {
      return `{{user}}回复了${toNames}在被拉黑期间发来的邮件《${subject}》：${snippet}`;
    }
    return `${fromLabel}在被拉黑状态下给${toNames}发送了挽回邮件《${subject}》：${snippet}`;
  }

  return `${fromLabel}给${toNames}发送了邮件《${subject}》：${snippet}`;
}

/**
 * 将一封有剧情价值的邮件投影到所有相关角色的记忆事件表（自动去重，跨邮箱双写只记一次）。
 */
export function recordMailMemoryProjection(message: MailMessage): void {
  if (typeof window === "undefined") return;
  if (!shouldProjectMailToMemory(message)) return;

  const participantIds = dedupeEntityIds([
    ...message.participantIds,
    message.ownerAccountId,
    message.from.entityId,
    ...message.to.map(t => t.entityId),
    message.proxyMeta?.actualActorEntityId,
  ]);

  // 找出所有涉及的真实角色 ID
  const charIds = new Set<string>();
  for (const pid of participantIds) {
    const parsed = parseEntityId(pid);
    if (parsed.kind === "character" && parsed.rawId) {
      charIds.add(parsed.rawId);
    }
  }
  if (charIds.size === 0) return;

  // 严格归属主用户实体 ID（若涉及任意用户或代发操作者为用户，必须标明 ownerUserId）
  const explicitRawUid = message.ownerUserId ? extractRawUserId(message.ownerUserId) : null;
  const inferredOwners = extractOwnerUserEntityIds(participantIds);
  const ownerUserId = explicitRawUid
    ? makeUserEntityId(explicitRawUid)
    : inferredOwners[0];

  const charMap = new Map(loadCharacters().map(c => [c.id, c.name]));
  const senderKey = (message.from.entityId || message.from.address || "unknown").toLowerCase();
  // 确定性去重 ID：跨邮箱双写投递同一封邮件时，conversationKey + createdAt + senderKey 相同，不会重复写入
  const stableId = `mail_${message.conversationKey}_${Date.parse(message.createdAt) || 0}_${senderKey}`;

  for (const charId of charIds) {
    const charEntityId = makeCharEntityId(charId);
    const charName = charMap.get(charId) || "角色";
    const entry: MailProjectionEntry = {
      id: stableId,
      characterId: charId,
      threadId: message.threadId,
      conversationKey: message.conversationKey,
      timestamp: message.createdAt,
      authorType: resolveAuthorType(message, charEntityId),
      content: buildProjectionSentence(message, charId, charName),
      ...(ownerUserId ? { ownerUserId } : {}),
      participantIds,
      originKind: message.originKind ?? "normal",
      ...(message.proxyMeta ? { proxyMode: message.proxyMeta.mode } : {}),
    };

    const existing = readRawEntries(charId);
    const next = [...existing.filter(item => item.id !== entry.id), entry];
    writeRawEntries(charId, next);
  }
}

/** 同步读取某角色的邮箱记忆投影（供 assembleNativeTimeline 调用） */
export function loadMailProjectionEntries(
  characterId: string,
  options?: { afterTimestamp?: string },
): MailProjectionEntry[] {
  const rawCharId = extractRawCharId(characterId) || characterId;
  const entries = readRawEntries(rawCharId);
  if (!options?.afterTimestamp) return entries;
  return entries.filter(e => e.timestamp > options.afterTimestamp!);
}

export function clearMailProjectionEntries(characterId: string): void {
  if (typeof window === "undefined" || !characterId) return;
  const rawCharId = extractRawCharId(characterId) || characterId;
  kvRemove(storageKey(rawCharId));
}
