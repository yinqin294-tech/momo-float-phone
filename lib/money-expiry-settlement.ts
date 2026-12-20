// lib/money-expiry-settlement.ts
// 单聊 + 群聊红包与转账 24h 过期惰性自动退回 + 聊天消息卡片状态同步（防重复退回、严格资金守恒）

import {
  emitAccountNotice,
  formatCnyInt,
  listAllAccountIds,
  loadAccountHot,
  resolveEffectiveUserAccountId,
  resolveStorageAccountId,
} from "./account-storage";
import { earn, settleAccountLazily } from "./account-settlement";
import { getUnifiedTxById, isPendingTxExpired } from "./account-transactions";
import { getCharAccountId, parseAccountId } from "./account-types";
import {
  loadChatMessages,
  loadChatSessions,
  updateMessageMediaData,
  type ChatMessage,
  type ChatSession,
} from "./chat-storage";
import { resolveSessionOwnership } from "./data-access";
import { resolveOwnerUserEntityId } from "./entity-id";

const EXPIRE_MS = 24 * 60 * 60 * 1000;
const GLOBAL_SCAN_COOLDOWN_MS = 15_000;
let lastGlobalScanAt = 0;

function isMessageOver24h(msg: Pick<ChatMessage, "createdAt">, nowMs: number): boolean {
  const ts = Date.parse(msg.createdAt);
  return Number.isFinite(ts) && ts + EXPIRE_MS <= nowMs;
}

/**
 * 解析历史旧消息（无 accountTxId）的发起方账户 ID：
 * - 用户发出的：优先按 msg.senderEntityId → 会话显式 ownerUserIds；绝不串用当前全局操作用户；
 * - 角色发出的：按 msg.senderCharacterId → 单聊 session.contactId。
 */
function resolveLegacySenderAccountId(msg: ChatMessage, session: ChatSession): string | null {
  if (msg.role === "user") {
    const senderOwner = msg.senderEntityId ? resolveOwnerUserEntityId(msg.senderEntityId) : null;
    if (senderOwner) return resolveEffectiveUserAccountId(senderOwner);
    const sessionOwners = resolveSessionOwnership(session).ownerUserIds;
    if (sessionOwners.length > 0) return resolveEffectiveUserAccountId(sessionOwners[0]);
    return null;
  }
  if (msg.role === "assistant") {
    const charId = msg.senderCharacterId || (!session.isGroup && session.peerKind !== "user" ? session.contactId : "");
    if (charId && !charId.startsWith("user:") && !charId.startsWith("group_")) {
      return getCharAccountId(charId);
    }
  }
  return null;
}

/**
 * 全量/单会话惰性结算 24 小时超时未领的红包与转账，并同步聊天消息卡片为「已过期已退回」：
 * 1. 扫描全部账户待处理交易，对存在超 24h 未领红包/转账的发起方触发 settleAccountLazily（含单聊红包、单聊转账、群聊普通/拼手气红包、群聊定向转账，严格区分用户/角色发起方与银行卡/零钱原路退回）；
 * 2. 扫描聊天消息，将账本已 expired_refund 的 pending 卡片同步更新为 status: "expired"；
 * 3. 兼容历史无 accountTxId 但有旧扣款流水（walletTransactionId）且超 24h 未领/未退回的红包与转账，按发起方真实账户幂等退回（以 exp_msg_<id> 防重）并更新卡片。
 */
export function settleAllExpiredPendingMoney(options?: {
  sessionId?: string;
  force?: boolean;
  now?: Date;
}): { settledAccounts: number; updatedMessages: number; legacyRefunded: number } {
  if (typeof window === "undefined") {
    return { settledAccounts: 0, updatedMessages: 0, legacyRefunded: 0 };
  }

  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const isGlobalScan = !options?.sessionId;
  if (isGlobalScan && !options?.force && nowMs - lastGlobalScanAt < GLOBAL_SCAN_COOLDOWN_MS) {
    return { settledAccounts: 0, updatedMessages: 0, legacyRefunded: 0 };
  }
  if (isGlobalScan) {
    lastGlobalScanAt = nowMs;
  }

  // 1. 收集全部存在已超 24h 在途红包/转账的发起方账户，统一触发惰性退回
  const expiredSenderAccountIds = new Set<string>();
  for (const acctId of listAllAccountIds()) {
    const hot = loadAccountHot(acctId);
    if (!hot || !hot.pendingTxs?.length) continue;
    for (const tx of hot.pendingTxs) {
      if (isPendingTxExpired(tx, nowMs)) {
        expiredSenderAccountIds.add(resolveStorageAccountId(tx.fromAccountId));
      }
    }
  }
  for (const senderId of expiredSenderAccountIds) {
    try {
      settleAccountLazily(senderId, now);
    } catch (err) {
      console.warn("[MoneyExpiry] settleAccountLazily failed:", senderId, err);
    }
  }

  // 2. 同步聊天消息卡片状态 + 兼容历史无 accountTxId 红包/转账幂等退回
  const allSessions = loadChatSessions();
  const targetSessions = options?.sessionId
    ? allSessions.filter(s => s.id === options.sessionId)
    : allSessions;

  let updatedMessages = 0;
  let legacyRefunded = 0;
  const touchedSessionIds = new Set<string>();

  for (const session of targetSessions) {
    const msgs = loadChatMessages(session.id);
    for (const msg of msgs) {
      if (msg.mediaType !== "red_packet" && msg.mediaType !== "transfer") continue;
      const d = msg.mediaData;
      if (!d || d.status !== "pending") continue;

      const isTransfer = msg.mediaType === "transfer";
      const accountTxId = d.accountTxId;

      if (accountTxId) {
        const tx = getUnifiedTxById(accountTxId);
        if (tx?.status === "expired_refund") {
          updateMessageMediaData(msg.id, { ...d, status: "expired" });
          updatedMessages += 1;
          touchedSessionIds.add(session.id);
        } else if (tx?.status === "completed") {
          updateMessageMediaData(msg.id, { ...d, status: isTransfer ? "received" : "opened" });
          updatedMessages += 1;
          touchedSessionIds.add(session.id);
        } else if (tx?.status === "declined") {
          updateMessageMediaData(msg.id, { ...d, status: "declined" });
          updatedMessages += 1;
          touchedSessionIds.add(session.id);
        } else if (!tx && isMessageOver24h(msg, nowMs)) {
          // 账本热态已清理（如超 7 天已完结）但卡片仍残留 pending：仅更正卡片为已过期，绝不重复退款
          updateMessageMediaData(msg.id, { ...d, status: "expired" });
          updatedMessages += 1;
          touchedSessionIds.add(session.id);
        }
        continue;
      }

      // 无 accountTxId 的历史旧消息或纯剧情卡片：超过 24 小时才处理
      if (!isMessageOver24h(msg, nowMs)) continue;

      const isStoryOnly = d.walletTransactionId === "story_only";
      const hasLegacyDebit = Boolean(d.walletTransactionId && !isStoryOnly);
      if (hasLegacyDebit && !d.walletRefundTransactionId) {
        const rawAmount = Math.round(Number(d.amount ?? 0));
        const claimedSum = !isTransfer && d.claimedAmounts
          ? Math.round(Object.values(d.claimedAmounts).reduce((s, v) => s + (Number(v) || 0), 0))
          : 0;
        const refundAmount = Math.max(0, rawAmount - claimedSum);
        const senderAccountId = resolveLegacySenderAccountId(msg, session);
        const legacyTxId = `exp_msg_${msg.id}`.slice(0, 24);

        if (refundAmount > 0 && senderAccountId) {
          const senderHot = settleAccountLazily(senderAccountId, now);
          const alreadyRefunded = senderHot.ledger.some(
            entry =>
              entry.d === "in"
              && (entry.txId === legacyTxId || entry.txId === d.walletTransactionId)
              && (entry.c.includes("退") || entry.n.includes("退回")),
          );
          if (!alreadyRefunded) {
            const label = isTransfer
              ? `转账超时退回·${session.isGroup ? (session.groupName || "群聊") : (d.recipientName || "对方")}`.slice(0, 28)
              : `${session.isGroup ? "群" : ""}红包超时退回·${session.isGroup ? (session.groupName || "群聊") : "对方"}`.slice(0, 28);
            const res = earn(
              senderAccountId,
              {
                amount: refundAmount,
                title: label,
                category: isTransfer ? "转账退回" : "红包退回",
                source: isTransfer ? "transfer" : "red_packet",
                txId: legacyTxId,
              },
              { immediate: true },
            );
            if (res.ok) {
              legacyRefunded += 1;
              if (parseAccountId(senderHot.id).kind === "user") {
                emitAccountNotice({
                  accountId: senderHot.id,
                  title: isTransfer ? "转账超时已退回" : "红包超时已退回",
                  message: `${label} ${formatCnyInt(refundAmount)}（已退回钱包）`,
                  kind: "income",
                });
              }
            }
          }
          updateMessageMediaData(msg.id, {
            ...d,
            status: "expired",
            walletRefundTransactionId: legacyTxId,
          });
          updatedMessages += 1;
          touchedSessionIds.add(session.id);
          continue;
        }
      }

      updateMessageMediaData(msg.id, { ...d, status: "expired" });
      updatedMessages += 1;
      touchedSessionIds.add(session.id);
    }
  }

  for (const sid of touchedSessionIds) {
    window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: sid } }));
  }

  return {
    settledAccounts: expiredSenderAccountIds.size,
    updatedMessages,
    legacyRefunded,
  };
}
