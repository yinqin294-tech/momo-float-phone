// lib/mail-storage.ts
// 邮箱 (mail) APP 存储层：
// - 邮件主体存于独立 Dexie IndexedDB（AiPhoneMailDB），不挤占 KV / localStorage 空间；
// - 邮箱地址簿与系统模板去重键存在 KV（体积 < 4KB）；
// - 严格单邮箱容量上限（80 封消息 / 60 条线索），超限优先清理最旧已读非星标系统通知；
// - 严格遵循多用户隔离（ownerAccountId + ownerUserId + participantIds + CharacterObserver）。

import Dexie from "dexie";
import { kvEstimateDiskBytesByKeys, kvGet, kvRemove, kvSet, registerKvMigration } from "./kv-db";
import { estimateValueBytes } from "./data-management/serializers";
import { loadCharacters } from "./character-storage";
import { getCharacterWorldGroup } from "./character-world-storage";
import { loadUserIdentities } from "./settings-storage";
import { getActiveChatActor } from "./chat-scope-storage";
import type { CheckPhoneEmailPayload } from "./checkphone-config";
import { recordMailMemoryProjection } from "./mail-memory";
import {
  dedupeEntityIds,
  extractOwnerUserEntityIds,
  extractRawCharId,
  extractRawUserId,
  makeCharEntityId,
  makeUserEntityId,
  parseEntityId,
} from "./entity-id";
import {
  createCharacterObserver,
  evaluateRecordVisibility,
  type VisibilityDecision,
} from "./data-access";
import type {
  MailAccountProfile,
  MailCategory,
  MailFolder,
  MailMessage,
  MailOriginKind,
  MailParticipant,
  MailProxyMeta,
  MailQueryFilter,
  MailThread,
  MailboxStats,
} from "./mail-types";

const MAIL_PROFILES_KEY = "mail:profiles_v1";
const MAIL_DEDUP_KEY = "mail:dedup_v1";

registerKvMigration(MAIL_PROFILES_KEY);
registerKvMigration(MAIL_DEDUP_KEY);

export const MAIL_UPDATED_EVENT = "mail-system-updated";
export const MAIL_INCOMING_NOTICE_EVENT = "mail-incoming-notice";

export type MailIncomingNoticeDetail = {
  threadId: string;
  ownerAccountId: string;
  senderName: string;
  subject: string;
  snippet: string;
  avatar?: string | null;
  isBlacklistReachout?: boolean;
};

export function dispatchMailIncomingNotice(detail: MailIncomingNoticeDetail): void {
  if (typeof window === "undefined") return;
  if (!detail.threadId || !detail.ownerAccountId) return;
  window.dispatchEvent(new CustomEvent(MAIL_INCOMING_NOTICE_EVENT, { detail }));
}

/** 单邮箱硬性容量上限：守住本地存储与内存红线 */
export const MAX_MAIL_MESSAGES_PER_OWNER = 80;
export const MAX_MAIL_THREADS_PER_OWNER = 60;
const MAX_DEDUP_KEYS = 240;

class MailDatabase extends Dexie {
  threads!: Dexie.Table<MailThread, string>;
  messages!: Dexie.Table<MailMessage, string>;

  constructor() {
    super("AiPhoneMailDB");
    this.version(1).stores({
      threads:
        "id, conversationKey, ownerAccountId, folder, category, updatedAt, [ownerAccountId+folder], [ownerAccountId+updatedAt], [ownerAccountId+conversationKey]",
      messages:
        "id, threadId, conversationKey, ownerAccountId, createdAt, [ownerAccountId+threadId], [ownerAccountId+createdAt]",
    });
  }
}

const mailDb = new MailDatabase();

const AVATAR_COLORS = [
  "#EA4335",
  "#4285F4",
  "#34A853",
  "#FBBC04",
  "#AB47BC",
  "#00ACC1",
  "#FF7043",
  "#5C6BC0",
  "#26A69A",
  "#8D6E63",
];

const MAIL_DOMAINS = [
  "lumina.mail",
  "cloudpost.me",
  "velvetmail.io",
  "northstar.mail",
  "atelier.co",
];

function stableHash(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function getMailAvatarColor(seed: string): string {
  return AVATAR_COLORS[stableHash(seed || "mail") % AVATAR_COLORS.length];
}

export function makeMailRecordId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function buildMailSnippet(body: string, maxLen = 80): string {
  const plain = String(body || "")
    .replace(/\r\n?/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, maxLen - 1)}…`;
}

export function emitMailUpdated(detail?: { ownerAccountId?: string; threadId?: string }): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(MAIL_UPDATED_EVENT, { detail: detail ?? {} }));
}

// ── 1. 拟真邮箱地址生成与账号资料管理（KV 热存） ─────────────────────────────

function loadAllProfilesMap(): Record<string, MailAccountProfile> {
  if (typeof window === "undefined") return {};
  try {
    const raw = kvGet(MAIL_PROFILES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, MailAccountProfile>;
  } catch {
    return {};
  }
}

function saveAllProfilesMap(map: Record<string, MailAccountProfile>): void {
  if (typeof window === "undefined") return;
  kvSet(MAIL_PROFILES_KEY, JSON.stringify(map));
}

function sanitizeLocalPart(raw: string): string {
  const ascii = raw
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9._-]+/g, ".")
    .replace(/\.+/g, ".")
    .replace(/^\.|\.$/g, "")
    .toLowerCase();
  return ascii.slice(0, 20);
}

/** 根据人设或职业推导拟真邮箱域名与用户名 */
export function generateRealisticEmailAddress(params: {
  ownerAccountId: string;
  displayName: string;
  hintText?: string;
}): string {
  const cleanName = (params.displayName || "").trim();
  const hint = (params.hintText || "").toLowerCase();
  const hash = stableHash(`${params.ownerAccountId}:${cleanName}`);
  const suffix = String(10 + (hash % 89));

  let domain = MAIL_DOMAINS[hash % MAIL_DOMAINS.length];
  if (/总裁|ceo|集团|投行|金融|经理|合伙人|董事|律所|律师/.test(hint)) {
    domain = "crestline-corp.com";
  } else if (/医生|医院|教授|大学|学生|研究|实验室/.test(hint)) {
    domain = "campus-mail.edu";
  } else if (/设计|画|音乐|导演|摄影|作家|编辑|杂志|艺术/.test(hint)) {
    domain = "atelier.studio";
  } else if (/程序|开发|黑客|极客|科技|ai|工程/.test(hint)) {
    domain = "devpost.io";
  }

  const asciiLocal = sanitizeLocalPart(cleanName);
  if (asciiLocal.length >= 2) {
    return `${asciiLocal}.${suffix}@${domain}`;
  }
  const tagPrefixes = ["lin", "shen", "chen", "zhou", "su", "lu", "gu", "xu", "yu", "mo", "yan", "qi"];
  const prefix = tagPrefixes[hash % tagPrefixes.length];
  const tagWords = ["studio", "note", "work", "daily", "mail", "desk", "box", "m"];
  const mid = tagWords[(hash >>> 4) % tagWords.length];
  return `${prefix}.${mid}${suffix}@${domain}`;
}

/** 规范化当前主用户邮箱账户 ID："user:<activeUserId>" */
export function resolveActiveUserMailAccountId(): string {
  const actor = getActiveChatActor();
  if (actor.ownerUserEntityId) return actor.ownerUserEntityId;
  if (actor.ownerUserId) return makeUserEntityId(actor.ownerUserId);
  const first = loadUserIdentities()[0];
  if (first?.id) return makeUserEntityId(first.id);
  return "user:default";
}

/** 解析任意规范账户 ID（user:<id> / char:<id>）对应的邮箱资料，不存在则自动生成并保存 */
export function ensureMailAccountProfile(ownerAccountId: string, fallbackName?: string): MailAccountProfile {
  const cleanOwnerId = ownerAccountId.trim();
  const map = loadAllProfilesMap();
  const existing = map[cleanOwnerId];

  const parsed = parseEntityId(cleanOwnerId);
  let resolvedName = fallbackName?.trim() || "";
  let hintText = "";

  if (parsed?.kind === "character") {
    const ch = loadCharacters().find(c => c.id === parsed.rawId);
    if (ch) {
      resolvedName = ch.name?.trim() || resolvedName || "角色";
      hintText = `${ch.persona || ""} ${ch.personality || ""}`.slice(0, 400);
    }
  } else if (parsed?.kind === "user") {
    const u = loadUserIdentities().find(item => item.id === parsed.rawId);
    if (u) {
      resolvedName = u.name?.trim() || resolvedName || "我";
      hintText = `${u.occupation || ""} ${u.bio || ""}`.slice(0, 400);
    }
  }

  if (!resolvedName) {
    resolvedName = existing?.displayName || (parsed?.kind === "character" ? "角色" : "我");
  }

  if (existing) {
    // 若用户未手动改过且显示名发生变化，仅同步显示名
    if (!existing.customized && existing.displayName !== resolvedName) {
      const updated: MailAccountProfile = {
        ...existing,
        displayName: resolvedName,
        updatedAt: new Date().toISOString(),
      };
      map[cleanOwnerId] = updated;
      saveAllProfilesMap(map);
      return updated;
    }
    return existing;
  }

  const created: MailAccountProfile = {
    ownerAccountId: cleanOwnerId,
    address: generateRealisticEmailAddress({
      ownerAccountId: cleanOwnerId,
      displayName: resolvedName,
      hintText,
    }),
    displayName: resolvedName,
    signature: "",
    customized: false,
    updatedAt: new Date().toISOString(),
  };
  map[cleanOwnerId] = created;
  saveAllProfilesMap(map);
  return created;
}

export function updateMailAccountProfile(
  ownerAccountId: string,
  patch: Partial<Pick<MailAccountProfile, "address" | "displayName" | "signature">>,
): MailAccountProfile {
  const current = ensureMailAccountProfile(ownerAccountId);
  const nextAddress =
    typeof patch.address === "string" && patch.address.trim().includes("@")
      ? patch.address.trim().slice(0, 80)
      : current.address;
  const nextDisplayName =
    typeof patch.displayName === "string" && patch.displayName.trim()
      ? patch.displayName.trim().slice(0, 40)
      : current.displayName;
  const nextSignature =
    typeof patch.signature === "string" ? patch.signature.trim().slice(0, 200) : current.signature;

  const updated: MailAccountProfile = {
    ...current,
    address: nextAddress,
    displayName: nextDisplayName,
    signature: nextSignature,
    customized: true,
    updatedAt: new Date().toISOString(),
  };
  const map = loadAllProfilesMap();
  map[ownerAccountId] = updated;
  saveAllProfilesMap(map);
  emitMailUpdated({ ownerAccountId });
  return updated;
}

export function toMailParticipantFromAccount(ownerAccountId: string, fallbackName?: string): MailParticipant {
  const profile = ensureMailAccountProfile(ownerAccountId, fallbackName);
  return {
    entityId: profile.ownerAccountId,
    name: profile.displayName,
    address: profile.address,
    avatarText: profile.displayName.slice(0, 1) || "M",
    avatarColor: getMailAvatarColor(profile.ownerAccountId),
  };
}

/** 列出当前用户通讯录里可写信的对象（同世界/全部角色，自动生成拟真邮箱地址） */
export function listMailContactDirectory(): Array<MailParticipant & { characterId: string; avatarUrl?: string }> {
  return loadCharacters().map(ch => {
    const accountId = makeCharEntityId(ch.id);
    const p = toMailParticipantFromAccount(accountId, ch.name);
    return {
      ...p,
      characterId: ch.id,
      avatarUrl: ch.avatar,
    };
  });
}

// ── 2. 系统自动邮件去重缓存（KV 环形表，防重复投递） ─────────────────────────────

export function hasMailDedupKey(key: string): boolean {
  if (typeof window === "undefined" || !key) return false;
  try {
    const raw = kvGet(MAIL_DEDUP_KEY);
    if (!raw) return false;
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) && arr.includes(key);
  } catch {
    return false;
  }
}

export function markMailDedupKey(key: string): void {
  if (typeof window === "undefined" || !key) return;
  let arr: string[] = [];
  try {
    const raw = kvGet(MAIL_DEDUP_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        arr = parsed.filter((v): v is string => typeof v === "string");
      }
    }
  } catch {
    arr = [];
  }
  if (arr.includes(key)) return;
  const next = [key, ...arr].slice(0, MAX_DEDUP_KEYS);
  kvSet(MAIL_DEDUP_KEY, JSON.stringify(next));
}

// ── 3. 容量上限裁剪（单邮箱 ≤ 80 封消息 / ≤ 60 条线索） ─────────────────────────────

function computeEvictionScore(thread: MailThread): number {
  // 分值越低越优先淘汰：
  // 0: 垃圾箱/拦截箱中已读系统通知
  // 1: 垃圾箱/拦截箱普通邮件
  // 2: 任何箱中已读未星标系统模板通知（推广/金融/工作自动邮件）
  // 3: 未读未星标系统模板通知
  // 4: 普通未星标邮件
  // 5: 含草稿或代发埋点/拉黑挽回的未星标邮件
  // 6: 星标邮件（最后保护）
  if (thread.isStarred) return 60;
  if (thread.folder === "trash" || thread.folder === "spam_blocked") {
    return thread.isSystemOnly ? 0 : 10;
  }
  if (thread.isSystemOnly) {
    return thread.unreadCount === 0 ? 20 : 30;
  }
  if (thread.hasDraft || thread.hasProxyMessage || thread.isBlacklistReachout) {
    return 50;
  }
  return 40;
}

export async function enforceMailboxQuota(ownerAccountId: string): Promise<void> {
  if (typeof window === "undefined") return;
  const threads = await mailDb.threads.where("ownerAccountId").equals(ownerAccountId).toArray();
  const messages = await mailDb.messages.where("ownerAccountId").equals(ownerAccountId).toArray();

  if (threads.length <= MAX_MAIL_THREADS_PER_OWNER && messages.length <= MAX_MAIL_MESSAGES_PER_OWNER) {
    return;
  }

  // 按淘汰优先级升序，同级按更新时间升序（最旧先删）
  const sortedForEviction = [...threads].sort((a, b) => {
    const scoreDiff = computeEvictionScore(a) - computeEvictionScore(b);
    if (scoreDiff !== 0) return scoreDiff;
    return a.updatedAt.localeCompare(b.updatedAt);
  });

  let currentThreadCount = threads.length;
  let currentMsgCount = messages.length;
  const msgCountByThread = new Map<string, number>();
  for (const m of messages) {
    msgCountByThread.set(m.threadId, (msgCountByThread.get(m.threadId) ?? 0) + 1);
  }

  const threadIdsToDelete: string[] = [];
  for (const t of sortedForEviction) {
    if (currentThreadCount <= MAX_MAIL_THREADS_PER_OWNER && currentMsgCount <= MAX_MAIL_MESSAGES_PER_OWNER) {
      break;
    }
    // 至少保留最后 1 条线索，避免单条超长往来因超出 80 封被整条清空
    if (currentThreadCount <= 1) {
      break;
    }
    threadIdsToDelete.push(t.id);
    currentThreadCount -= 1;
    currentMsgCount -= msgCountByThread.get(t.id) ?? 0;
  }

  if (threadIdsToDelete.length > 0) {
    await mailDb.transaction("rw", mailDb.threads, mailDb.messages, async () => {
      await mailDb.threads.bulkDelete(threadIdsToDelete);
      for (const tid of threadIdsToDelete) {
        await mailDb.messages.where("threadId").equals(tid).delete();
      }
    });
  }

  // 单条线索本身消息数超过 80 封时，保留最新 80 封并重算线索元数据
  if (currentMsgCount > MAX_MAIL_MESSAGES_PER_OWNER) {
    const remainingMsgs = await mailDb.messages.where("ownerAccountId").equals(ownerAccountId).toArray();
    if (remainingMsgs.length > MAX_MAIL_MESSAGES_PER_OWNER) {
      const sortedMsgs = [...remainingMsgs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const excessCount = sortedMsgs.length - MAX_MAIL_MESSAGES_PER_OWNER;
      const toDrop = sortedMsgs.slice(0, excessCount);
      const affectedThreadIds = new Set(toDrop.map(m => m.threadId));
      await mailDb.messages.bulkDelete(toDrop.map(m => m.id));
      for (const tid of affectedThreadIds) {
        const thread = await mailDb.threads.get(tid);
        if (!thread) continue;
        const left = await mailDb.messages.where("threadId").equals(tid).toArray();
        if (left.length === 0) {
          await mailDb.threads.delete(tid);
        } else {
          await recomputeThreadFromMessages(thread, left);
        }
      }
    }
  }
}

// ── 4. 线索重算与底层写入 ────────────────────────────────────────────────────────

function inferOwnerUserId(ownerAccountId: string, participantIds: string[], explicit?: string): string | undefined {
  if (explicit) {
    const uid = extractRawUserId(explicit);
    return uid ? makeUserEntityId(uid) : explicit;
  }
  const ownerParsed = parseEntityId(ownerAccountId);
  if (ownerParsed?.kind === "user") return makeUserEntityId(ownerParsed.rawId);
  const owners = extractOwnerUserEntityIds(participantIds);
  return owners[0];
}

function mergeParticipants(list: MailParticipant[]): MailParticipant[] {
  const seen = new Set<string>();
  const out: MailParticipant[] = [];
  for (const p of list) {
    const key = (p.entityId || p.address || p.name).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...p,
      avatarText: p.avatarText || p.name.slice(0, 1) || "M",
      avatarColor: p.avatarColor || getMailAvatarColor(p.entityId || p.address || p.name),
    });
  }
  return out;
}

async function recomputeThreadFromMessages(
  thread: MailThread,
  msgs: MailMessage[],
  folderOverride?: MailFolder,
): Promise<MailThread> {
  const sorted = [...msgs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const latest = sorted[sorted.length - 1];
  const allParticipants = mergeParticipants(sorted.flatMap(m => [m.from, ...m.to]));
  const allEntityIds = dedupeEntityIds(sorted.flatMap(m => m.participantIds));
  const unreadCount = sorted.filter(m => !m.isRead && !m.isDraft).length;
  const hasDraft = sorted.some(m => Boolean(m.isDraft));
  const hasProxyMessage = sorted.some(m => Boolean(m.proxyMeta));
  const isBlacklistReachout =
    Boolean(thread.isBlacklistReachout) || sorted.some(m => m.originKind === "blacklist_reachout");
  const isSystemOnly = sorted.length > 0 && sorted.every(m => Boolean(m.isSystemTemplate));

  const nextFolder: MailFolder =
    folderOverride ??
    (thread.folder === "trash" || thread.folder === "spam_blocked"
      ? thread.folder
      : sorted.every(m => m.isDraft)
        ? "drafts"
        : thread.folder);

  const updated: MailThread = {
    ...thread,
    folder: nextFolder,
    subject: latest?.subject || thread.subject,
    participants: allParticipants.length ? allParticipants : thread.participants,
    snippet: latest ? latest.snippet : thread.snippet,
    messageCount: sorted.length,
    unreadCount,
    hasDraft,
    hasProxyMessage,
    isBlacklistReachout,
    isSystemOnly,
    ownerUserId: inferOwnerUserId(thread.ownerAccountId, allEntityIds, thread.ownerUserId),
    participantIds: allEntityIds.length ? allEntityIds : thread.participantIds,
    updatedAt: latest?.createdAt || thread.updatedAt,
  };
  await mailDb.threads.put(updated);
  return updated;
}

/** 往指定单个邮箱账户写入一条邮件（自动按 conversationKey 合并或创建 Thread） */
export async function deliverMessageToMailbox(params: {
  ownerAccountId: string;
  conversationKey: string;
  folder: MailFolder;
  category?: MailCategory;
  from: MailParticipant;
  to: MailParticipant[];
  subject: string;
  body: string;
  createdAt?: string;
  isRead?: boolean;
  isDraft?: boolean;
  isSystemTemplate?: boolean;
  originKind?: MailOriginKind;
  proxyMeta?: MailProxyMeta;
  sourceRef?: { kind: string; refId: string };
  ownerUserId?: string;
  participantIds?: string[];
}): Promise<{ thread: MailThread; message: MailMessage }> {
  const nowIso = params.createdAt || new Date().toISOString();
  const ownerAccountId = params.ownerAccountId.trim();
  const participantIds = dedupeEntityIds([
    ...(params.participantIds ?? []),
    params.from.entityId,
    ...params.to.map(t => t.entityId),
    ownerAccountId,
  ]);
  const resolvedOwnerUserId = inferOwnerUserId(ownerAccountId, participantIds, params.ownerUserId);

  const existingThread = await mailDb.threads
    .where("[ownerAccountId+conversationKey]")
    .equals([ownerAccountId, params.conversationKey])
    .first();

  const threadId = existingThread?.id || makeMailRecordId("mth");
  const cleanSubject = (params.subject || "（无主题）").trim().slice(0, 120) || "（无主题）";
  const cleanBody = String(params.body || "").trim();

  const message: MailMessage = {
    id: makeMailRecordId("mmsg"),
    threadId,
    conversationKey: params.conversationKey,
    ownerAccountId,
    from: {
      ...params.from,
      avatarText: params.from.avatarText || params.from.name.slice(0, 1) || "M",
      avatarColor: params.from.avatarColor || getMailAvatarColor(params.from.entityId || params.from.address),
    },
    to: params.to.map(t => ({
      ...t,
      avatarText: t.avatarText || t.name.slice(0, 1) || "M",
      avatarColor: t.avatarColor || getMailAvatarColor(t.entityId || t.address),
    })),
    subject: cleanSubject,
    body: cleanBody,
    snippet: buildMailSnippet(cleanBody || cleanSubject),
    createdAt: nowIso,
    isRead: params.isRead ?? params.folder === "sent",
    ...(params.isDraft ? { isDraft: true } : {}),
    ...(params.isSystemTemplate ? { isSystemTemplate: true } : {}),
    originKind: params.originKind ?? "normal",
    ...(params.proxyMeta ? { proxyMeta: params.proxyMeta } : {}),
    ...(resolvedOwnerUserId ? { ownerUserId: resolvedOwnerUserId } : {}),
    participantIds,
  };

  await mailDb.messages.put(message);

  let baseThread: MailThread;
  if (existingThread) {
    // 收到新回复时，若原线索在 sent/drafts，自动浮回 inbox（若对方发来）
    const nextFolder: MailFolder =
      params.folder === "inbox" && existingThread.folder !== "trash" && existingThread.folder !== "spam_blocked"
        ? "inbox"
        : existingThread.folder;
    const allMsgs = await mailDb.messages.where("threadId").equals(threadId).toArray();
    baseThread = await recomputeThreadFromMessages(existingThread, allMsgs, nextFolder);
  } else {
    baseThread = {
      id: threadId,
      conversationKey: params.conversationKey,
      ownerAccountId,
      folder: params.folder,
      category: params.category ?? "primary",
      subject: cleanSubject,
      participants: mergeParticipants([message.from, ...message.to]),
      snippet: message.snippet,
      messageCount: 1,
      unreadCount: message.isRead || message.isDraft ? 0 : 1,
      isStarred: false,
      hasDraft: Boolean(message.isDraft),
      hasProxyMessage: Boolean(message.proxyMeta),
      isBlacklistReachout: message.originKind === "blacklist_reachout",
      isSystemOnly: Boolean(message.isSystemTemplate),
      ...(params.sourceRef ? { sourceRef: params.sourceRef } : {}),
      ...(resolvedOwnerUserId ? { ownerUserId: resolvedOwnerUserId } : {}),
      participantIds,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await mailDb.threads.put(baseThread);
  }

  await enforceMailboxQuota(ownerAccountId);
  if (!message.isDraft && !message.isSystemTemplate) {
    recordMailMemoryProjection(message);
  }
  emitMailUpdated({ ownerAccountId, threadId: baseThread.id });
  return { thread: baseThread, message };
}

/**
 * 跨邮箱双写投递：
 * - 发送方邮箱落盘 sent（或合并至原线索）；
 * - 若收件方是真实账户（user:* 或 char:*），同步投递到对方 inbox 并共享同一 conversationKey；
 * - 若有 draftMessageId，发送成功后自动删除对应草稿。
 */
export async function sendMailBetweenAccounts(params: {
  senderAccountId: string;
  senderParticipant?: MailParticipant;
  to: MailParticipant[];
  subject: string;
  body: string;
  conversationKey?: string;
  category?: MailCategory;
  originKind?: MailOriginKind;
  proxyMeta?: MailProxyMeta;
  draftMessageId?: string;
  ownerUserId?: string;
}): Promise<{
  conversationKey: string;
  senderThread: MailThread;
  senderMessage: MailMessage;
  recipientDeliveries: Array<{ ownerAccountId: string; thread: MailThread; message: MailMessage }>;
}> {
  const conversationKey = params.conversationKey || makeMailRecordId("conv");
  const nowIso = new Date().toISOString();
  const sender = params.senderParticipant ?? toMailParticipantFromAccount(params.senderAccountId);
  const participantIds = dedupeEntityIds([
    params.senderAccountId,
    sender.entityId,
    ...params.to.map(r => r.entityId),
  ]);
  const ownerUserId = inferOwnerUserId(params.senderAccountId, participantIds, params.ownerUserId);

  if (params.draftMessageId) {
    await deleteMailMessage(params.draftMessageId);
  }

  const senderRes = await deliverMessageToMailbox({
    ownerAccountId: params.senderAccountId,
    conversationKey,
    folder: "sent",
    category: params.category ?? "primary",
    from: sender,
    to: params.to,
    subject: params.subject,
    body: params.body,
    createdAt: nowIso,
    isRead: true,
    originKind: params.originKind ?? "normal",
    proxyMeta: params.proxyMeta,
    ownerUserId,
    participantIds,
  });

  const recipientDeliveries: Array<{ ownerAccountId: string; thread: MailThread; message: MailMessage }> = [];
  const deliveredOwners = new Set<string>([params.senderAccountId]);

  for (const recipient of params.to) {
    const targetEntity = recipient.entityId?.trim();
    if (!targetEntity || deliveredOwners.has(targetEntity)) continue;
    const parsed = parseEntityId(targetEntity);
    if (!parsed || (parsed.kind !== "user" && parsed.kind !== "character")) continue;
    deliveredOwners.add(targetEntity);

    const recRes = await deliverMessageToMailbox({
      ownerAccountId: targetEntity,
      conversationKey,
      folder: "inbox",
      category: params.category ?? "primary",
      from: sender,
      to: params.to,
      subject: params.subject,
      body: params.body,
      createdAt: nowIso,
      isRead: false,
      originKind: params.originKind ?? "normal",
      proxyMeta: params.proxyMeta,
      ownerUserId,
      participantIds,
    });
    recipientDeliveries.push({
      ownerAccountId: targetEntity,
      thread: recRes.thread,
      message: recRes.message,
    });
  }

  return {
    conversationKey,
    senderThread: senderRes.thread,
    senderMessage: senderRes.message,
    recipientDeliveries,
  };
}

/** 保存或更新草稿（严格归属 ownerAccountId 与 ownerUserId） */
export async function saveMailDraft(params: {
  ownerAccountId: string;
  draftMessageId?: string;
  conversationKey?: string;
  to: MailParticipant[];
  subject: string;
  body: string;
  originKind?: MailOriginKind;
  ownerUserId?: string;
}): Promise<{ thread: MailThread; message: MailMessage }> {
  if (params.draftMessageId) {
    await deleteMailMessage(params.draftMessageId);
  }
  const sender = toMailParticipantFromAccount(params.ownerAccountId);
  const conversationKey = params.conversationKey || makeMailRecordId("conv");
  return deliverMessageToMailbox({
    ownerAccountId: params.ownerAccountId,
    conversationKey,
    folder: "drafts",
    category: "primary",
    from: sender,
    to: params.to,
    subject: params.subject || "（无主题草稿）",
    body: params.body,
    isRead: true,
    isDraft: true,
    originKind: params.originKind ?? "normal",
    ownerUserId: params.ownerUserId,
  });
}

// ── 5. 多用户严格隔离查询接口 ─────────────────────────────────────────────────────

function applyThreadFilter(threads: MailThread[], filter?: MailQueryFilter): MailThread[] {
  const folder = filter?.folder ?? "inbox";
  const category = filter?.category ?? "all";
  const q = (filter?.search || "").trim().toLowerCase();

  return threads
    .filter(t => {
      if (folder === "starred") {
        if (!t.isStarred || t.folder === "trash") return false;
      } else if (folder === "drafts") {
        if (!t.hasDraft || t.folder === "trash") return false;
      } else if (folder === "sent") {
        // 已发送：展示发件箱线索，或本人参与过回复的非垃圾线索
        if (t.folder === "trash" || t.folder === "spam_blocked") return false;
        if (t.folder !== "sent" && t.messageCount <= 1) return false;
      } else if (folder === "inbox") {
        if (t.folder !== "inbox") return false;
      } else if (folder === "trash" || folder === "spam_blocked") {
        if (t.folder !== folder) return false;
      }

      if (folder === "inbox" && category !== "all") {
        if (t.category !== category) return false;
      }

      if (q) {
        const hay = [
          t.subject,
          t.snippet,
          ...t.participants.map(p => `${p.name} ${p.address}`),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** 用户视角读取邮箱线索：严格只读当前 ownerAccountId 下的记录 */
export async function loadVisibleMailThreadsForUser(
  ownerAccountId: string,
  filter?: MailQueryFilter,
): Promise<MailThread[]> {
  if (typeof window === "undefined") return [];
  const all = await mailDb.threads.where("ownerAccountId").equals(ownerAccountId).toArray();
  // 双重保险：若记录标有其他主用户 ownerUserId，绝不向当前用户暴露
  const parsedOwner = parseEntityId(ownerAccountId);
  const isolated =
    parsedOwner?.kind === "user"
      ? all.filter(t => !t.ownerUserId || t.ownerUserId === ownerAccountId)
      : all;
  return applyThreadFilter(isolated, filter);
}

/**
 * 查手机角色视角读取邮箱线索（Phase 2 直接复用）：
 * - 涉及当前视角用户的邮件与草稿：full 可见；
 * - 涉及其他用户的邮件或写给其他用户的草稿：按 CharacterObserver 严格过滤（绝不泄露给错误用户）；
 * - 角色与其他角色 / NPC / 金融 / VIP 商家的邮件：正常可见。
 */
export async function loadVisibleMailThreadsForCharacter(
  characterId: string,
  contextUserId?: string | null,
  filter?: MailQueryFilter,
): Promise<Array<{ thread: MailThread; decision: VisibilityDecision }>> {
  if (typeof window === "undefined") return [];
  const charOwnerId = makeCharEntityId(extractRawCharId(characterId) || characterId);
  const all = await mailDb.threads.where("ownerAccountId").equals(charOwnerId).toArray();
  const observer = createCharacterObserver(characterId, contextUserId ?? null);

  const visibleThreads: MailThread[] = [];
  const decisionMap = new Map<string, VisibilityDecision>();

  for (const thread of all) {
    const involvesAnyUser =
      Boolean(thread.ownerUserId) ||
      thread.participantIds.some(pid => pid.startsWith("user:") || pid.startsWith("alt:"));

    if (!involvesAnyUser) {
      const fullDecision: VisibilityDecision = {
        visible: true,
        level: "full",
        isOwn: true,
        ownerUserIds: [],
        reason: "non_user_mail",
      };
      visibleThreads.push(thread);
      decisionMap.set(thread.id, fullDecision);
      continue;
    }

    const decision = evaluateRecordVisibility(
      {
        ownerUserId: thread.ownerUserId,
        participantIds: thread.participantIds,
        disableLegacyOwnerFallback: true,
      },
      observer,
    );
    // 多用户硬隔离底线：角色给用户A发的邮件或草稿，切到用户B时必须不可见（仅允许 full 且属于当前用户）
    if (decision.visible && decision.level === "full" && decision.isOwn) {
      visibleThreads.push(thread);
      decisionMap.set(thread.id, decision);
    }
  }

  return applyThreadFilter(visibleThreads, filter).map(thread => ({
    thread,
    decision: decisionMap.get(thread.id)!,
  }));
}

export async function loadMailThreadMessages(threadId: string): Promise<MailMessage[]> {
  if (typeof window === "undefined" || !threadId) return [];
  const list = await mailDb.messages.where("threadId").equals(threadId).toArray();
  return list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function loadMailThreadById(threadId: string): Promise<MailThread | null> {
  if (typeof window === "undefined" || !threadId) return null;
  return (await mailDb.threads.get(threadId)) ?? null;
}

/**
 * 查询某角色邮箱中严格归属指定主用户的近期非垃圾线索（含草稿），
 * 供拉黑破冰发邮件等后台流程读取真实往来上下文并严格守住多用户隔离。
 */
export async function findRecentMailThreadsBetweenPair(
  charAccountId: string,
  userAccountId: string,
  limit = 6,
): Promise<MailThread[]> {
  if (typeof window === "undefined" || !charAccountId || !userAccountId) return [];
  const all = await mailDb.threads.where("ownerAccountId").equals(charAccountId).toArray();
  return all
    .filter(t => {
      if (t.folder === "trash" || t.folder === "spam_blocked") return false;
      if (t.isSystemOnly) return false;
      if (t.ownerUserId) return t.ownerUserId === userAccountId;
      return t.participantIds.includes(userAccountId);
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Math.max(1, limit));
}

export async function getMailboxStats(ownerAccountId: string): Promise<MailboxStats> {
  if (typeof window === "undefined") {
    return {
      totalThreads: 0,
      totalMessages: 0,
      unreadInbox: 0,
      starredCount: 0,
      draftCount: 0,
      maxMessages: MAX_MAIL_MESSAGES_PER_OWNER,
      maxThreads: MAX_MAIL_THREADS_PER_OWNER,
    };
  }
  const [threads, msgCount] = await Promise.all([
    mailDb.threads.where("ownerAccountId").equals(ownerAccountId).toArray(),
    mailDb.messages.where("ownerAccountId").equals(ownerAccountId).count(),
  ]);
  const unreadInbox = threads
    .filter(t => t.folder === "inbox")
    .reduce((sum, t) => sum + (t.unreadCount > 0 ? 1 : 0), 0);
  const starredCount = threads.filter(t => t.isStarred && t.folder !== "trash").length;
  const draftCount = threads.filter(t => t.hasDraft && t.folder !== "trash").length;

  return {
    totalThreads: threads.length,
    totalMessages: msgCount,
    unreadInbox,
    starredCount,
    draftCount,
    maxMessages: MAX_MAIL_MESSAGES_PER_OWNER,
    maxThreads: MAX_MAIL_THREADS_PER_OWNER,
  };
}

/** 查手机角色视角统计（严格只统计 CharacterObserver 放行的可见线索，绝不泄露其他用户邮件/草稿数） */
export async function getVisibleCharacterMailboxStats(
  characterId: string,
  contextUserId?: string | null,
): Promise<MailboxStats> {
  if (typeof window === "undefined") {
    return {
      totalThreads: 0,
      totalMessages: 0,
      unreadInbox: 0,
      starredCount: 0,
      draftCount: 0,
      maxMessages: MAX_MAIL_MESSAGES_PER_OWNER,
      maxThreads: MAX_MAIL_THREADS_PER_OWNER,
    };
  }
  const visible = await loadVisibleMailThreadsForCharacter(characterId, contextUserId, { folder: "all" });
  const threads = visible.map(item => item.thread);
  const unreadInbox = threads
    .filter(t => t.folder === "inbox")
    .reduce((sum, t) => sum + (t.unreadCount > 0 ? 1 : 0), 0);
  const starredCount = threads.filter(t => t.isStarred && t.folder !== "trash").length;
  const draftCount = threads.filter(t => t.hasDraft && t.folder !== "trash").length;
  const totalMessages = threads.reduce((sum, t) => sum + t.messageCount, 0);

  return {
    totalThreads: threads.length,
    totalMessages,
    unreadInbox,
    starredCount,
    draftCount,
    maxMessages: MAX_MAIL_MESSAGES_PER_OWNER,
    maxThreads: MAX_MAIL_THREADS_PER_OWNER,
  };
}

/** 查手机代写邮件时的通讯录：当前操作用户排首位（双写投递至用户收件箱），其余为同世界角色 */
export function listCharacterMailContacts(
  characterId: string,
  activeUserAccountId: string,
): Array<MailParticipant & { kind: "user" | "character"; characterId?: string; avatarUrl?: string; tagLabel: string }> {
  const result: Array<
    MailParticipant & { kind: "user" | "character"; characterId?: string; avatarUrl?: string; tagLabel: string }
  > = [];

  const userPart = toMailParticipantFromAccount(activeUserAccountId);
  result.push({
    ...userPart,
    kind: "user",
    tagLabel: "投递到我的收件箱",
  });

  const allChars = loadCharacters();
  const world = getCharacterWorldGroup(characterId);
  const peers = allChars.filter(ch => {
    if (ch.id === characterId) return false;
    if (world?.memberIds?.length) return world.memberIds.includes(ch.id);
    return true;
  });

  for (const peer of peers) {
    const p = toMailParticipantFromAccount(makeCharEntityId(peer.id), peer.name);
    result.push({
      ...p,
      kind: "character",
      characterId: peer.id,
      avatarUrl: peer.avatar,
      tagLabel: world ? "同世界角色" : "角色",
    });
  }

  return result;
}

function parseLegacyCheckPhoneEmailTime(label: string, fallbackIso: string): string {
  const match = String(label || "").match(/(\d{1,2})月(\d{1,2})日\s+(\d{1,2}):(\d{2})/);
  if (!match) return fallbackIso;
  const now = new Date();
  let year = now.getFullYear();
  const month = Number(match[1]);
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4]);
  let candidate = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (Number.isNaN(candidate.getTime())) return fallbackIso;
  if (candidate.getTime() - now.getTime() > 36 * 60 * 60 * 1000) {
    year -= 1;
    candidate = new Date(year, month - 1, day, hour, minute, 0, 0);
  }
  return Number.isNaN(candidate.getTime()) ? fallbackIso : candidate.toISOString();
}

/**
 * 幂等无损迁移旧版查手机静态邮箱快照（CheckPhoneEmailPayload）到真实邮箱引擎 AiPhoneMailDB：
 * - 逐封按 dedupKey 去重，绝不重复导入；
 * - 标记 originKind="checkphone_migrated"，避免历史快照批量污染记忆库；
 * - 保留原发件人、主题、正文、未读与星标状态，迁移后可直接以角色身份回复与触发 AI 回信。
 */
export async function migrateLegacyCheckPhoneEmailSnapshot(
  characterId: string,
  payload: CheckPhoneEmailPayload | null | undefined,
  snapshotUpdatedAt?: string,
): Promise<number> {
  if (typeof window === "undefined" || !characterId || !payload?.emails?.length) return 0;
  const charOwnerId = makeCharEntityId(extractRawCharId(characterId) || characterId);
  const charParticipant = toMailParticipantFromAccount(charOwnerId);
  const allChars = loadCharacters();
  const fallbackIso = snapshotUpdatedAt || new Date().toISOString();
  let migratedCount = 0;

  for (let i = 0; i < payload.emails.length; i += 1) {
    const item = payload.emails[i];
    if (!item || (!item.subject?.trim() && !item.body?.trim())) continue;
    const dedupKey = `cp_email_mig:${characterId}:${item.id || `${i}_${item.subject?.slice(0, 24)}`}`;
    if (hasMailDedupKey(dedupKey)) continue;

    const cleanSenderName = (item.senderName || "外部发件人").trim();
    const matchedChar = allChars.find(
      c => c.id !== characterId && c.name.trim().toLowerCase() === cleanSenderName.toLowerCase(),
    );
    const senderAddress =
      item.senderAddress?.trim() && item.senderAddress.includes("@")
        ? item.senderAddress.trim()
        : matchedChar
          ? ensureMailAccountProfile(makeCharEntityId(matchedChar.id), matchedChar.name).address
          : generateRealisticEmailAddress({
              ownerAccountId: `npc:${cleanSenderName}`,
              displayName: cleanSenderName,
            });

    const senderParticipant: MailParticipant = matchedChar
      ? toMailParticipantFromAccount(makeCharEntityId(matchedChar.id), matchedChar.name)
      : {
          entityId: `npc:${cleanSenderName}`,
          name: cleanSenderName,
          address: senderAddress,
          avatarText: cleanSenderName.slice(0, 1) || "M",
          avatarColor: getMailAvatarColor(`npc:${cleanSenderName}`),
        };

    const bodyParts = [item.body?.trim() || item.preview?.trim() || ""];
    if (item.attachmentLabel?.trim()) {
      bodyParts.push(`\n[附件：${item.attachmentLabel.trim()}]`);
    }

    const createdAt = parseLegacyCheckPhoneEmailTime(item.timeLabel, fallbackIso);
    const res = await deliverMessageToMailbox({
      ownerAccountId: charOwnerId,
      conversationKey: `cp_mig_${characterId}_${item.id || i}`,
      folder: "inbox",
      category: /银行|账单|支付|证券|基金|财务/.test(`${cleanSenderName} ${item.subject}`)
        ? "finance"
        : /优惠|会员|促销|折扣|商城|店铺|品牌/.test(`${cleanSenderName} ${item.subject}`)
          ? "promotions"
          : /工作|会议|项目|合同|审批|hr|通知/i.test(`${cleanSenderName} ${item.subject}`)
            ? "work"
            : "primary",
      from: senderParticipant,
      to: [charParticipant],
      subject: item.subject?.trim() || "（无主题）",
      body: bodyParts.filter(Boolean).join("\n"),
      createdAt,
      isRead: item.unread !== true,
      originKind: "checkphone_migrated",
    });

    if (item.starred && !res.thread.isStarred) {
      await toggleMailThreadStar(res.thread.id);
    }

    markMailDedupKey(dedupKey);
    migratedCount += 1;
  }

  return migratedCount;
}

// ── 6. 交互状态变更（已读/星标/移动文件夹/删除） ───────────────────────────────────

export async function markMailThreadRead(threadId: string, isRead = true): Promise<MailThread | null> {
  const thread = await mailDb.threads.get(threadId);
  if (!thread) return null;
  const msgs = await mailDb.messages.where("threadId").equals(threadId).toArray();
  const updatedMsgs = msgs.map(m => (m.isDraft ? m : { ...m, isRead }));
  await mailDb.messages.bulkPut(updatedMsgs);
  const next = await recomputeThreadFromMessages(thread, updatedMsgs);
  emitMailUpdated({ ownerAccountId: thread.ownerAccountId, threadId });
  return next;
}

export async function toggleMailThreadStar(threadId: string): Promise<MailThread | null> {
  const thread = await mailDb.threads.get(threadId);
  if (!thread) return null;
  const next: MailThread = { ...thread, isStarred: !thread.isStarred };
  await mailDb.threads.put(next);
  emitMailUpdated({ ownerAccountId: thread.ownerAccountId, threadId });
  return next;
}

export async function moveMailThreadToFolder(threadId: string, folder: MailFolder): Promise<MailThread | null> {
  const thread = await mailDb.threads.get(threadId);
  if (!thread) return null;
  const next: MailThread = { ...thread, folder };
  await mailDb.threads.put(next);
  emitMailUpdated({ ownerAccountId: thread.ownerAccountId, threadId });
  return next;
}

export async function deleteMailThreadPermanently(threadId: string): Promise<void> {
  const thread = await mailDb.threads.get(threadId);
  if (!thread) return;
  await mailDb.transaction("rw", mailDb.threads, mailDb.messages, async () => {
    await mailDb.threads.delete(threadId);
    await mailDb.messages.where("threadId").equals(threadId).delete();
  });
  emitMailUpdated({ ownerAccountId: thread.ownerAccountId, threadId });
}

export async function deleteMailMessage(messageId: string): Promise<void> {
  const msg = await mailDb.messages.get(messageId);
  if (!msg) return;
  await mailDb.messages.delete(messageId);
  const remaining = await mailDb.messages.where("threadId").equals(msg.threadId).toArray();
  if (remaining.length === 0) {
    await mailDb.threads.delete(msg.threadId);
  } else {
    const thread = await mailDb.threads.get(msg.threadId);
    if (thread) {
      await recomputeThreadFromMessages(thread, remaining);
    }
  }
  emitMailUpdated({ ownerAccountId: msg.ownerAccountId, threadId: msg.threadId });
}

function isCleanableHistoricalThread(thread: MailThread): boolean {
  return !thread.isStarred && thread.unreadCount <= 0 && !thread.hasDraft;
}

/** 统计可安全清理的历史邮箱记录（已读且非星标、无草稿线索及对应消息 + mail:dedup_v1 去重索引）。 */
export async function getCleanableMailStorageStats(): Promise<{
  threadCount: number;
  messageCount: number;
  bytes: number;
}> {
  if (typeof window === "undefined" || typeof indexedDB === "undefined") {
    return { threadCount: 0, messageCount: 0, bytes: 0 };
  }
  const cleanableThreadIds = new Set<string>();
  let bytes = 0;

  await mailDb.threads.each((thread) => {
    if (!isCleanableHistoricalThread(thread)) return;
    cleanableThreadIds.add(thread.id);
    bytes += estimateValueBytes(thread);
  }).catch(() => undefined);

  let messageCount = 0;
  if (cleanableThreadIds.size > 0) {
    await mailDb.messages.each((msg) => {
      if (!cleanableThreadIds.has(msg.threadId)) return;
      messageCount += 1;
      bytes += estimateValueBytes(msg);
    }).catch(() => undefined);
  }

  const dedupRaw = kvGet(MAIL_DEDUP_KEY);
  if (dedupRaw) {
    const diskMap = await kvEstimateDiskBytesByKeys([MAIL_DEDUP_KEY]).catch(() => new Map<string, number>());
    bytes += diskMap.get(MAIL_DEDUP_KEY) ?? estimateValueBytes(dedupRaw);
  }

  return {
    threadCount: cleanableThreadIds.size,
    messageCount,
    bytes,
  };
}

/**
 * 按时间清理历史已读且非星标的邮件与线索 + 过期 mail:dedup_v1 去重索引。
 * 严格保留邮箱账号配置（mail:profiles_v1）、全部星标邮件、未读邮件与草稿。
 */
export async function clearHistoricalMailRecords(
  cutoffMs: number,
): Promise<{ cleared: number; freedBytes: number }> {
  if (typeof window === "undefined" || typeof indexedDB === "undefined") {
    return { cleared: 0, freedBytes: 0 };
  }
  const threads = await mailDb.threads.toArray().catch(() => [] as MailThread[]);
  const targetThreadIds: string[] = [];
  let freedBytes = 0;

  for (const thread of threads) {
    if (!isCleanableHistoricalThread(thread)) continue;
    const basis = thread.updatedAt || thread.createdAt;
    const ts = basis ? Date.parse(basis) : Number.NaN;
    const shouldDelete = !Number.isFinite(cutoffMs) || !Number.isFinite(ts) || ts < cutoffMs;
    if (!shouldDelete) continue;
    targetThreadIds.push(thread.id);
    freedBytes += estimateValueBytes(thread);
  }

  let clearedMessages = 0;
  if (targetThreadIds.length > 0) {
    const targetSet = new Set(targetThreadIds);
    const msgIdsToDelete: string[] = [];
    await mailDb.messages.each((msg) => {
      if (!targetSet.has(msg.threadId)) return;
      msgIdsToDelete.push(msg.id);
      freedBytes += estimateValueBytes(msg);
    }).catch(() => undefined);
    clearedMessages = msgIdsToDelete.length;

    await mailDb.transaction("rw", mailDb.threads, mailDb.messages, async () => {
      await mailDb.threads.bulkDelete(targetThreadIds);
      if (msgIdsToDelete.length > 0) {
        await mailDb.messages.bulkDelete(msgIdsToDelete);
      }
    }).catch(() => undefined);
  }

  // 清理过期去重缓存（全部清理或清理了历史邮件时一并回收，不触碰 mail:profiles_v1）
  const dedupRaw = kvGet(MAIL_DEDUP_KEY);
  let clearedDedup = 0;
  if (dedupRaw && (!Number.isFinite(cutoffMs) || targetThreadIds.length > 0)) {
    const diskMap = await kvEstimateDiskBytesByKeys([MAIL_DEDUP_KEY]).catch(() => new Map<string, number>());
    freedBytes += diskMap.get(MAIL_DEDUP_KEY) ?? estimateValueBytes(dedupRaw);
    kvRemove(MAIL_DEDUP_KEY);
    clearedDedup = 1;
  }

  if (targetThreadIds.length > 0 || clearedDedup > 0) {
    emitMailUpdated();
  }

  return {
    cleared: Math.max(clearedMessages, targetThreadIds.length) + (targetThreadIds.length === 0 ? clearedDedup : 0),
    freedBytes,
  };
}
