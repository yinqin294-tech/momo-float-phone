// lib/account-transactions.ts
// 统一交易账本（转账/红包/礼物资金守恒）、副卡与 payByCard、AI 提议校验器、收款待确认请求、密码锁定门禁

import { formatIsoDate } from "./calendar-utils";
import { ensureAccountInitialized } from "./account-profile-engine";
import { pay, settleAccountLazily } from "./account-settlement";
import {
  ACCOUNT_MAX_ACCESS_LOGS,
  emitAccountNotice,
  emitCardDeclinedEvent,
  emitSubCardActivityBanner,
  formatCnyInt,
  generateAccountRecordId,
  getDefaultBoundUserIdForAccountAlias,
  listAllAccountIds,
  loadAccountHot,
  loadAccountProfileCold,
  registerSubCardFallbackPayHook,
  resolveEffectiveUserAccountId,
  resolveStorageAccountId,
  saveAccountHot,
  saveAccountProfileCold,
  seededInt,
  toPositiveInt,
  triggerSubCardCharacterSms,
} from "./account-storage";
import {
  USER_ACCOUNT_ID,
  parseAccountId,
  type AccountHotState,
  type AccountLedgerEntry,
  type AccountMutationResult,
  type AccountPayInput,
  type SubCard,
  type SubCardHolderType,
  type SubCardProposal,
  type UnifiedTransaction,
  type UserPaymentRequest,
} from "./account-types";
import { getActiveUserEntityId, resolveStrictCharacterBoundUserId } from "./chat-scope-storage";
import { dedupeEntityIds, makeCharEntityId, makeUserEntityId } from "./entity-id";
import {
  confirmIouProposal,
  creditBankCardForTransfer,
  debitBankCardForSpend,
  debitBankCardForTransfer,
  depositToDemand,
  forgiveIouContract,
  proposeIou,
  refundBankCardForTransfer,
  withdrawFromDemand,
} from "./finance-bank-engine";
import { reduceOwnerCompanyStake } from "./finance-company-engine";
import { buyStock, estimateStockTrade, sellStock } from "./finance-market-engine";
import {
  computeAccountDemandTotal,
  computeSpendableBankDemandTotal,
  isPrivateStashCard,
  listNpcQuotaPoolCardsForHolder,
  listSpendableBankCards,
  loadAccountFinanceHot,
  loadCompanyRegistry,
  loadFinanceGlobalSettings,
  saveAccountFinanceHot,
  upsertNpcQuotaPoolCard,
} from "./finance-storage";
import type { FinanceContract, IouProposal, NpcQuotaPoolCard } from "./finance-types";
import { tryAutoCoverCashFromDemand } from "./account-storage";
import { maybePublishSubCardAuditWorldEvent } from "./world-finance-bridge";

const RED_PACKET_EXPIRE_MS = 24 * 60 * 60 * 1000;
const PASSWORD_MAX_FAILS = 3;
const PASSWORD_LOCK_MS = 10 * 60 * 1000;
const PASSWORD_UNLOCK_WINDOW_MS = 15 * 60 * 1000;

// ── 统一交易账本：转账 / 红包 / 礼物（严格资金守恒） ─────────────────────────────

/** 将账户 ID（含旧 "user" 与新 "user:<id>" / "char:<id>"）解析为规范实体 ID，供新写入交易记录参与方。 */
function resolveTxEntityId(accountId: string): string | undefined {
  const parsed = parseAccountId(accountId);
  if (parsed.kind === "character" && parsed.characterId) {
    return makeCharEntityId(parsed.characterId);
  }
  if (parsed.kind === "user" && parsed.userId) {
    return makeUserEntityId(parsed.userId);
  }
  return getActiveUserEntityId() || undefined;
}

function buildTxOwnershipFields(fromAccountId: string, toAccountId: string): {
  fromEntityId?: string;
  toEntityId?: string;
  participantIds?: string[];
} {
  const fromEntityId = resolveTxEntityId(fromAccountId);
  const toEntityId = resolveTxEntityId(toAccountId);
  const participantIds = dedupeEntityIds([fromEntityId, toEntityId]);
  return {
    ...(fromEntityId ? { fromEntityId } : {}),
    ...(toEntityId ? { toEntityId } : {}),
    ...(participantIds.length ? { participantIds } : {}),
  };
}

export type SendTransactionResult = {
  ok: boolean;
  error?: string;
  expired?: boolean;
  tx?: UnifiedTransaction;
  senderCashAfter?: number;
  receiverCashAfter?: number;
};

/** 判断在途红包/转账是否已超 24 小时（兼容历史无 expiresAt 的待领转账）。 */
export function isPendingTxExpired(
  tx: Pick<UnifiedTransaction, "type" | "status" | "expiresAt" | "createdAt">,
  nowMs: number = Date.now(),
): boolean {
  if (tx.status !== "pending") return false;
  if (tx.type !== "red_packet" && tx.type !== "transfer") return false;
  if (tx.expiresAt) {
    const expMs = Date.parse(tx.expiresAt);
    if (Number.isFinite(expMs)) return expMs <= nowMs;
  }
  const createdMs = Date.parse(tx.createdAt);
  return Number.isFinite(createdMs) && createdMs + RED_PACKET_EXPIRE_MS <= nowMs;
}

/**
 * 发起转账：
 * - user -> char（或 char -> char）：立即划转，双方各记流水，资金守恒。
 * - char -> user：默认需 user 手动领取或拒收（先从 char 扣入在途，领取入 user 账，拒收退回 char）。
 */
export function sendTransfer(params: {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  note?: string;
  messageId?: string;
  requireAcceptance?: boolean;
  /** 扣款来源：wallet=钱包零钱（超阈值禁止）；bank_card=银行卡活期 */
  fundingSource?: "wallet" | "bank_card";
  fromCardId?: string;
  cardPassword?: string;
  allowPrivateStash?: boolean;
  skipPasswordCheck?: boolean;
}): SendTransactionResult {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, error: "转账金额必须是正整数。" };
  if (resolveStorageAccountId(params.fromAccountId) === resolveStorageAccountId(params.toAccountId)) {
    return { ok: false, error: "不能给自己转账。" };
  }

  const globalSettings = loadFinanceGlobalSettings();
  const largeThreshold = globalSettings.largeTransferThreshold || 5000;
  const fromHot = settleAccountLazily(params.fromAccountId);
  const toHot = settleAccountLazily(params.toAccountId);
  const isCharacterSender = parseAccountId(fromHot.id).kind === "character";

  let fundingSource: "wallet" | "bank_card" = params.fundingSource ?? (params.fromCardId ? "bank_card" : "wallet");
  // 角色未显式指定渠道且零钱不足（或大额）时，自动切换至非私房银行卡渠道
  if (
    !params.fundingSource
    && !params.fromCardId
    && isCharacterSender
    && (amount > largeThreshold || fromHot.cash < amount)
  ) {
    fundingSource = "bank_card";
  }

  // 大额转账强制走银行卡渠道，禁止绕过限制使用钱包零钱
  if (amount > largeThreshold && fundingSource !== "bank_card") {
    return {
      ok: false,
      error: `单笔超过 ${formatCnyInt(largeThreshold)} 的大额转账不支持钱包零钱，请切换为银行卡渠道完成。`,
    };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const txId = generateAccountRecordId("tx");
  const note = (params.note || "转账").trim().slice(0, 40);

  let debitedCardId: string | undefined;
  let debitedCardLabel: string | undefined;
  let debitedCardBalAfter: number | undefined;
  if (fundingSource === "bank_card") {
    const debitRes = debitBankCardForTransfer({
      accountId: fromHot.id,
      cardId: params.fromCardId,
      amount,
      cardPassword: params.cardPassword,
      allowPrivateStash: params.allowPrivateStash ?? false,
      skipPasswordCheck: params.skipPasswordCheck ?? isCharacterSender,
      note: `转账给${toHot.ownerName}`,
      txId,
    });
    if (!debitRes.ok || !debitRes.card) {
      return { ok: false, error: debitRes.error || "银行卡扣款失败。" };
    }
    debitedCardId = debitRes.card.id;
    debitedCardLabel = debitRes.cardDisplayLabel;
    debitedCardBalAfter = debitRes.card.demandBalance;
  } else if (fromHot.cash < amount) {
    return { ok: false, error: `余额不足，当前现金 ${formatCnyInt(fromHot.cash)}。` };
  }

  const fromParsed = parseAccountId(fromHot.id);
  const toParsed = parseAccountId(toHot.id);
  const isUserToUser = fromParsed.kind === "user" && toParsed.kind === "user";
  const needsAccept = isUserToUser
    ? true
    : (params.requireAcceptance ?? (fromParsed.kind !== "user" && toParsed.kind === "user"));
  // 所有待领取转账（单聊/群聊、用户↔角色、用户↔用户）统一 24 小时有效期，超时自动退回发起方
  const expiresAt = needsAccept ? new Date(nowMs + RED_PACKET_EXPIRE_MS).toISOString() : undefined;
  const txOwnership = buildTxOwnershipFields(fromHot.id, toHot.id);
  const settlementChannel: "wallet" | "bank_card" = fundingSource === "bank_card" ? "bank_card" : "wallet";

  if (needsAccept) {
    const tx: UnifiedTransaction = {
      id: txId,
      fromAccountId: fromHot.id,
      toAccountId: toHot.id,
      ...txOwnership,
      fromName: fromHot.ownerName,
      toName: toHot.ownerName,
      amount,
      type: "transfer",
      note,
      status: "pending",
      createdAt: nowIso,
      fundingSource,
      ...(debitedCardId ? { fromCardId: debitedCardId } : {}),
      ...(debitedCardLabel ? { fromCardLabel: debitedCardLabel } : {}),
      settlementChannel,
      ...(expiresAt ? { expiresAt } : {}),
      ...(params.messageId ? { messageId: params.messageId } : {}),
    };
    const outEntry: AccountLedgerEntry = {
      id: generateAccountRecordId("tr"),
      t: nowIso,
      d: "out",
      a: amount,
      c: fundingSource === "bank_card" ? "银行卡转账" : "转账",
      n: `${fundingSource === "bank_card" ? "银行卡" : ""}转账给${toHot.ownerName}（待领）`.slice(0, 28),
      src: fundingSource === "bank_card" ? "bank" : "transfer",
      ...(debitedCardLabel ? { card: debitedCardLabel.slice(0, 16) } : {}),
      ...(debitedCardId ? { bankCardId: debitedCardId } : {}),
      ...(typeof debitedCardBalAfter === "number" ? { bal: debitedCardBalAfter } : {}),
      txId,
      ...(txOwnership.toEntityId ? { cp: txOwnership.toEntityId } : {}),
      ...(txOwnership.participantIds ? { participantIds: txOwnership.participantIds } : {}),
    };
    const savedFrom = saveAccountHot(
      {
        ...fromHot,
        cash: fundingSource === "bank_card" ? fromHot.cash : fromHot.cash - amount,
        ledger: [outEntry, ...fromHot.ledger],
        pendingTxs: [tx, ...fromHot.pendingTxs],
      },
      { immediate: true },
    );
    saveAccountHot(
      {
        ...toHot,
        pendingTxs: [tx, ...toHot.pendingTxs],
      },
      { immediate: true },
    );
    emitAccountNotice({
      accountId: toHot.id,
      title: fundingSource === "bank_card" ? "收到一笔银行卡转账" : "收到一笔转账",
      message: `${fromHot.ownerName}给你转了 ${formatCnyInt(amount)}，待领取`,
      kind: "income",
    });
    return { ok: true, tx, senderCashAfter: savedFrom.cash, receiverCashAfter: toHot.cash };
  }

  let toCardId: string | undefined;
  let creditedToBankCard = false;
  if (settlementChannel === "bank_card") {
    const creditRes = creditBankCardForTransfer({
      accountId: toHot.id,
      amount,
      note: `收到${fromHot.ownerName}银行卡转账`,
      txId,
    });
    if (creditRes.ok && creditRes.creditedToBankCard) {
      creditedToBankCard = true;
      toCardId = creditRes.card?.id;
    }
  }

  const tx: UnifiedTransaction = {
    id: txId,
    fromAccountId: fromHot.id,
    toAccountId: toHot.id,
    ...txOwnership,
    fromName: fromHot.ownerName,
    toName: toHot.ownerName,
    amount,
    type: "transfer",
    note,
    status: "completed",
    createdAt: nowIso,
    resolvedAt: nowIso,
    fundingSource,
    ...(debitedCardId ? { fromCardId: debitedCardId } : {}),
    ...(debitedCardLabel ? { fromCardLabel: debitedCardLabel } : {}),
    settlementChannel,
    ...(toCardId ? { toCardId } : {}),
    ...(params.messageId ? { messageId: params.messageId } : {}),
  };
  const outEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("tr"),
    t: nowIso,
    d: "out",
    a: amount,
    c: fundingSource === "bank_card" ? "银行卡转账" : "转账",
    n: `${fundingSource === "bank_card" ? "银行卡" : ""}转账给${toHot.ownerName}${note && note !== "转账" ? `·${note}` : ""}`.slice(0, 28),
    src: fundingSource === "bank_card" ? "bank" : "transfer",
    ...(debitedCardLabel ? { card: debitedCardLabel.slice(0, 16) } : {}),
    ...(debitedCardId ? { bankCardId: debitedCardId } : {}),
    ...(typeof debitedCardBalAfter === "number" ? { bal: debitedCardBalAfter } : {}),
    txId,
    ...(txOwnership.toEntityId ? { cp: txOwnership.toEntityId } : {}),
    ...(txOwnership.participantIds ? { participantIds: txOwnership.participantIds } : {}),
  };
  const inEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("tr"),
    t: nowIso,
    d: "in",
    a: amount,
    c: creditedToBankCard ? "银行卡收款" : "转账",
    n: `收到${fromHot.ownerName}${creditedToBankCard ? "银行卡" : ""}转账${note && note !== "转账" ? `·${note}` : ""}`.slice(0, 28),
    src: creditedToBankCard ? "bank" : "transfer",
    txId,
    ...(txOwnership.fromEntityId ? { cp: txOwnership.fromEntityId } : {}),
    ...(txOwnership.participantIds ? { participantIds: txOwnership.participantIds } : {}),
  };
  const savedFrom = saveAccountHot(
    {
      ...fromHot,
      cash: fundingSource === "bank_card" ? fromHot.cash : fromHot.cash - amount,
      ledger: [outEntry, ...fromHot.ledger],
    },
    { immediate: true },
  );
  const savedTo = saveAccountHot(
    {
      ...toHot,
      cash: creditedToBankCard ? toHot.cash : toHot.cash + amount,
      ledger: [inEntry, ...toHot.ledger],
    },
    { immediate: true },
  );
  return { ok: true, tx, senderCashAfter: savedFrom.cash, receiverCashAfter: savedTo.cash };
}

/**
 * 发红包：立即扣发起方现金进入在途（24h 有效期），领取入账，拒收或超 24h 惰性退回。
 */
export function sendRedPacket(params: {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  note?: string;
  messageId?: string;
  fundingSource?: "wallet" | "bank_card";
  fromCardId?: string;
  cardPassword?: string;
  allowPrivateStash?: boolean;
  skipPasswordCheck?: boolean;
}): SendTransactionResult {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, error: "红包金额必须是正整数。" };
  if (resolveStorageAccountId(params.fromAccountId) === resolveStorageAccountId(params.toAccountId)) {
    return { ok: false, error: "不能给自己发红包。" };
  }

  const fromHot = settleAccountLazily(params.fromAccountId);
  const toHot = settleAccountLazily(params.toAccountId);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + RED_PACKET_EXPIRE_MS).toISOString();
  const txId = generateAccountRecordId("rp");
  const note = (params.note || "恭喜发财，大吉大利").trim().slice(0, 40);
  const isCharacterSender = parseAccountId(fromHot.id).kind === "character";
  let fundingSource: "wallet" | "bank_card" = params.fundingSource ?? (params.fromCardId ? "bank_card" : "wallet");
  if (!params.fundingSource && !params.fromCardId && isCharacterSender && fromHot.cash < amount) {
    fundingSource = "bank_card";
  }

  let debitedCardId: string | undefined;
  let debitedCardLabel: string | undefined;
  let debitedCardBalAfter: number | undefined;
  if (fundingSource === "bank_card") {
    const debitRes = debitBankCardForTransfer({
      accountId: fromHot.id,
      cardId: params.fromCardId,
      amount,
      cardPassword: params.cardPassword,
      allowPrivateStash: params.allowPrivateStash ?? false,
      skipPasswordCheck: params.skipPasswordCheck ?? isCharacterSender,
      note: `发红包给${toHot.ownerName}`,
      txId,
    });
    if (!debitRes.ok || !debitRes.card) {
      return { ok: false, error: debitRes.error || "银行卡扣款失败。" };
    }
    debitedCardId = debitRes.card.id;
    debitedCardLabel = debitRes.cardDisplayLabel;
    debitedCardBalAfter = debitRes.card.demandBalance;
  } else if (fromHot.cash < amount) {
    return { ok: false, error: `余额不足，当前现金 ${formatCnyInt(fromHot.cash)}。` };
  }

  const txOwnership = buildTxOwnershipFields(fromHot.id, toHot.id);
  const tx: UnifiedTransaction = {
    id: txId,
    fromAccountId: fromHot.id,
    toAccountId: toHot.id,
    ...txOwnership,
    fromName: fromHot.ownerName,
    toName: toHot.ownerName,
    amount,
    type: "red_packet",
    note,
    status: "pending",
    createdAt: nowIso,
    expiresAt,
    fundingSource,
    ...(debitedCardId ? { fromCardId: debitedCardId } : {}),
    ...(debitedCardLabel ? { fromCardLabel: debitedCardLabel } : {}),
    settlementChannel: "wallet",
    ...(params.messageId ? { messageId: params.messageId } : {}),
  };

  const outEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("rp"),
    t: nowIso,
    d: "out",
    a: amount,
    c: "红包",
    n: `${fundingSource === "bank_card" ? "银行卡" : ""}发红包给${toHot.ownerName}（待领）`.slice(0, 28),
    src: fundingSource === "bank_card" ? "bank" : "red_packet",
    ...(debitedCardLabel ? { card: debitedCardLabel.slice(0, 16) } : {}),
    ...(debitedCardId ? { bankCardId: debitedCardId } : {}),
    ...(typeof debitedCardBalAfter === "number" ? { bal: debitedCardBalAfter } : {}),
    txId,
    ...(txOwnership.toEntityId ? { cp: txOwnership.toEntityId } : {}),
    ...(txOwnership.participantIds ? { participantIds: txOwnership.participantIds } : {}),
  };

  const savedFrom = saveAccountHot(
    {
      ...fromHot,
      cash: fundingSource === "bank_card" ? fromHot.cash : fromHot.cash - amount,
      ledger: [outEntry, ...fromHot.ledger],
      pendingTxs: [tx, ...fromHot.pendingTxs],
    },
    { immediate: true },
  );
  saveAccountHot(
    {
      ...toHot,
      pendingTxs: [tx, ...toHot.pendingTxs],
    },
    { immediate: true },
  );

  if (parseAccountId(toHot.id).kind === "user") {
    emitAccountNotice({
      accountId: toHot.id,
      title: "收到一个红包",
      message: `${fromHot.ownerName}发来红包 ${formatCnyInt(amount)}（24小时内有效）`,
      kind: "income",
    });
  }

  return { ok: true, tx, senderCashAfter: savedFrom.cash, receiverCashAfter: toHot.cash };
}

export type ClaimGroupRedPacketResult = {
  ok: boolean;
  error?: string;
  alreadyClaimed?: boolean;
  expired?: boolean;
  exhausted?: boolean;
  claimedAmount?: number;
  remainingAmount?: number;
  remainingCount?: number;
  tx?: UnifiedTransaction;
  claimerCashAfter?: number;
};

function findGroupRedPacketOwnerAccountId(txId: string, preferredFromAccountId?: string): string | null {
  if (preferredFromAccountId) {
    const preferredHot = loadAccountHot(preferredFromAccountId);
    if (preferredHot?.pendingTxs.some(item => item.id === txId && item.isGroupPool)) {
      return preferredHot.id;
    }
  }
  for (const acctId of listAllAccountIds()) {
    const h = loadAccountHot(acctId);
    if (h?.pendingTxs.some(item => item.id === txId && item.isGroupPool)) {
      return h.id;
    }
  }
  return null;
}

/**
 * 群聊拼手气红包（走统一在途账本，严格资金守恒）：
 * - 发起时全额扣除发送者现金并冻结在发送方 pendingTxs（isGroupPool=true, remainingAmount=amount, 24h 有效期）；
 * - 要求总额与份数均为正整数且总额 >= 份数（保证每份至少 ¥1 且整数份额总和精确等于总额）；
 * - 超过 24 小时未领完的 remainingAmount 由 settleAccountLazily 自动退回发送者。
 */
export function sendGroupRedPacket(params: {
  fromAccountId: string;
  amount: number;
  count: number;
  groupId: string;
  groupName?: string;
  note?: string;
  messageId?: string;
  fundingSource?: "wallet" | "bank_card";
  fromCardId?: string;
  cardPassword?: string;
  allowPrivateStash?: boolean;
  skipPasswordCheck?: boolean;
}): SendTransactionResult {
  const amount = toPositiveInt(params.amount);
  const count = Math.max(1, Math.round(Number(params.count) || 1));
  if (amount <= 0) return { ok: false, error: "红包金额必须是正整数。" };
  if (amount < count) {
    return { ok: false, error: `拼手气红包每人至少 ¥1，总额不能小于红包个数（${count}个）。` };
  }

  const fromHot = settleAccountLazily(params.fromAccountId);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + RED_PACKET_EXPIRE_MS).toISOString();
  const txId = generateAccountRecordId("grp");
  const note = (params.note || "恭喜发财，大吉大利").trim().slice(0, 40);
  const groupLabel = (params.groupName || "群聊").trim().slice(0, 20) || "群聊";
  const fromEntityId = resolveTxEntityId(fromHot.id);
  const isCharacterSender = parseAccountId(fromHot.id).kind === "character";
  let fundingSource: "wallet" | "bank_card" = params.fundingSource ?? (params.fromCardId ? "bank_card" : "wallet");
  if (!params.fundingSource && !params.fromCardId && isCharacterSender && fromHot.cash < amount) {
    fundingSource = "bank_card";
  }

  let debitedCardId: string | undefined;
  let debitedCardLabel: string | undefined;
  let debitedCardBalAfter: number | undefined;
  if (fundingSource === "bank_card") {
    const debitRes = debitBankCardForTransfer({
      accountId: fromHot.id,
      cardId: params.fromCardId,
      amount,
      cardPassword: params.cardPassword,
      allowPrivateStash: params.allowPrivateStash ?? false,
      skipPasswordCheck: params.skipPasswordCheck ?? isCharacterSender,
      note: `群红包·${groupLabel}`,
      txId,
    });
    if (!debitRes.ok || !debitRes.card) {
      return { ok: false, error: debitRes.error || "银行卡扣款失败。" };
    }
    debitedCardId = debitRes.card.id;
    debitedCardLabel = debitRes.cardDisplayLabel;
    debitedCardBalAfter = debitRes.card.demandBalance;
  } else if (fromHot.cash < amount) {
    return { ok: false, error: `余额不足，当前现金 ${formatCnyInt(fromHot.cash)}。` };
  }

  const tx: UnifiedTransaction = {
    id: txId,
    fromAccountId: fromHot.id,
    toAccountId: `group:${params.groupId}`,
    ...(fromEntityId ? { fromEntityId, participantIds: [fromEntityId] } : {}),
    fromName: fromHot.ownerName,
    toName: groupLabel,
    amount,
    type: "red_packet",
    note,
    status: "pending",
    createdAt: nowIso,
    expiresAt,
    fundingSource,
    ...(debitedCardId ? { fromCardId: debitedCardId } : {}),
    ...(debitedCardLabel ? { fromCardLabel: debitedCardLabel } : {}),
    settlementChannel: "wallet",
    isGroupPool: true,
    totalCount: count,
    claimedCount: 0,
    remainingAmount: amount,
    claimedMap: {},
    ...(params.messageId ? { messageId: params.messageId } : {}),
  };

  const outEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("grp"),
    t: nowIso,
    d: "out",
    a: amount,
    c: "红包",
    n: `${fundingSource === "bank_card" ? "银行卡" : ""}发群红包·${groupLabel}（待领）`.slice(0, 28),
    src: fundingSource === "bank_card" ? "bank" : "red_packet",
    ...(debitedCardLabel ? { card: debitedCardLabel.slice(0, 16) } : {}),
    ...(debitedCardId ? { bankCardId: debitedCardId } : {}),
    ...(typeof debitedCardBalAfter === "number" ? { bal: debitedCardBalAfter } : {}),
    txId,
    ...(fromEntityId ? { participantIds: [fromEntityId] } : {}),
  };

  const savedFrom = saveAccountHot(
    {
      ...fromHot,
      cash: fundingSource === "bank_card" ? fromHot.cash : fromHot.cash - amount,
      ledger: [outEntry, ...fromHot.ledger],
      pendingTxs: [tx, ...fromHot.pendingTxs],
    },
    { immediate: true },
  );

  return { ok: true, tx, senderCashAfter: savedFrom.cash };
}

/** 只读查询群拼手气红包最新状态（若已超 24h 会惰性触发发送方余额退回）。 */
export function getGroupRedPacketTx(txId: string, preferredFromAccountId?: string): UnifiedTransaction | undefined {
  const ownerId = findGroupRedPacketOwnerAccountId(txId, preferredFromAccountId);
  if (!ownerId) return undefined;
  const hot = loadAccountHot(ownerId);
  const rawTx = hot?.pendingTxs.find(item => item.id === txId && item.isGroupPool);
  if (!rawTx) return undefined;
  const nowIso = new Date().toISOString();
  if (rawTx.status === "pending" && rawTx.expiresAt && rawTx.expiresAt <= nowIso) {
    const settled = settleAccountLazily(ownerId);
    return settled.pendingTxs.find(item => item.id === txId && item.isGroupPool);
  }
  return rawTx;
}

/**
 * 领取群聊拼手气红包（严格幂等 + 整数精确分配 + 资金守恒）：
 * - 同一账户（AI 或多个用户各自账户）重复调用不会重复入账，直接返回已领金额；
 * - 份额为正整数（二倍均值），最后一份精确等于 remainingAmount，总和严格等于总额；
 * - 超过 24 小时自动结算退回未领完余额并拒绝继续领取。
 */
export function claimGroupRedPacket(params: {
  txId: string;
  fromAccountId?: string;
  claimerAccountId: string;
  claimerName?: string;
}): ClaimGroupRedPacketResult {
  const ownerAccountId = findGroupRedPacketOwnerAccountId(params.txId, params.fromAccountId);
  if (!ownerAccountId) {
    return { ok: false, error: "未找到该群红包的在途账本记录。" };
  }

  // 先触发发送方惰性结算，确保超过 24h 的群红包已自动退回剩余金额
  const senderHot = settleAccountLazily(ownerAccountId);
  const tx = senderHot.pendingTxs.find(item => item.id === params.txId && item.isGroupPool);
  if (!tx) {
    return { ok: false, error: "未找到该群红包的在途账本记录。" };
  }

  const claimerStorageId = resolveStorageAccountId(params.claimerAccountId);
  const totalCount = Math.max(1, Math.round(tx.totalCount ?? 1));
  const claimedCount = Math.max(0, Math.round(tx.claimedCount ?? 0));
  const remAmount = Math.max(0, Math.round(tx.remainingAmount ?? 0));
  const claimedMap = tx.claimedMap ?? {};

  // 严格幂等：同一账户已领取过，直接返回历史金额，绝不重复入账
  if (Object.prototype.hasOwnProperty.call(claimedMap, claimerStorageId)) {
    const prevAmount = claimedMap[claimerStorageId];
    return {
      ok: true,
      alreadyClaimed: true,
      claimedAmount: prevAmount,
      remainingAmount: remAmount,
      remainingCount: Math.max(0, totalCount - claimedCount),
      tx,
      claimerCashAfter: loadAccountHot(claimerStorageId)?.cash,
    };
  }

  const nowIso = new Date().toISOString();
  if (tx.status === "expired_refund" || (tx.expiresAt && tx.expiresAt <= nowIso)) {
    return {
      ok: false,
      expired: true,
      remainingAmount: 0,
      remainingCount: 0,
      tx,
      error: "该红包已超过 24 小时，未领完余额已自动退回发送者。",
    };
  }

  const remCount = totalCount - claimedCount;
  if (tx.status !== "pending" || remCount <= 0 || remAmount <= 0) {
    return {
      ok: false,
      exhausted: true,
      remainingAmount: 0,
      remainingCount: 0,
      tx,
      error: "手慢了，红包已被领完。",
    };
  }

  // 整数二倍均值分配：每份 >= 1，最后一份精确拿走全部 remainingAmount，总和严格等于总额
  let share: number;
  if (remCount <= 1) {
    share = remAmount;
  } else {
    const maxAllowed = Math.max(1, remAmount - (remCount - 1));
    const twoAvgMax = Math.max(1, Math.min(maxAllowed, Math.floor((remAmount / remCount) * 2)));
    share = Math.min(maxAllowed, Math.max(1, 1 + Math.floor(Math.random() * twoAvgMax)));
  }

  const nextClaimedCount = claimedCount + 1;
  const nextRemainingAmount = remAmount - share;
  const isFinished = nextRemainingAmount <= 0 || nextClaimedCount >= totalCount;
  const claimerEntityId = resolveTxEntityId(claimerStorageId);
  const nextParticipants = dedupeEntityIds([...(tx.participantIds ?? []), tx.fromEntityId, claimerEntityId]);

  const updatedTx: UnifiedTransaction = {
    ...tx,
    claimedCount: nextClaimedCount,
    remainingAmount: nextRemainingAmount,
    claimedMap: { ...claimedMap, [claimerStorageId]: share },
    ...(nextParticipants.length ? { participantIds: nextParticipants } : {}),
    status: isFinished ? "completed" : "pending",
    ...(isFinished ? { resolvedAt: nowIso } : {}),
  };

  const inEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("grc"),
    t: nowIso,
    d: "in",
    a: share,
    c: "红包",
    n: `抢到${tx.fromName}的群红包`.slice(0, 28),
    src: "red_packet",
    txId: tx.id,
    ...(tx.fromEntityId ? { cp: tx.fromEntityId } : {}),
    ...(nextParticipants.length ? { participantIds: nextParticipants } : {}),
  };

  const updatedSenderLedger = isFinished
    ? senderHot.ledger.map(entry => {
        if (entry.txId !== tx.id) return entry;
        if (entry.n.includes("（待领）")) {
          return { ...entry, n: entry.n.replace("（待领）", "（已领完）").slice(0, 28) };
        }
        return entry;
      })
    : senderHot.ledger;

  if (senderHot.id === claimerStorageId) {
    // 发送者本人领取自己发的群红包：单次原子写盘，保证资金守恒且无覆盖
    const savedSelf = saveAccountHot(
      {
        ...senderHot,
        cash: senderHot.cash + share,
        ledger: [inEntry, ...updatedSenderLedger],
        pendingTxs: senderHot.pendingTxs.map(item => (item.id === tx.id ? updatedTx : item)),
      },
      { immediate: true },
    );
    return {
      ok: true,
      alreadyClaimed: false,
      claimedAmount: share,
      remainingAmount: nextRemainingAmount,
      remainingCount: Math.max(0, totalCount - nextClaimedCount),
      tx: updatedTx,
      claimerCashAfter: savedSelf.cash,
    };
  }

  const claimerHot = settleAccountLazily(claimerStorageId);
  saveAccountHot(
    {
      ...senderHot,
      ledger: updatedSenderLedger,
      pendingTxs: senderHot.pendingTxs.map(item => (item.id === tx.id ? updatedTx : item)),
    },
    { immediate: true },
  );
  const savedClaimer = saveAccountHot(
    {
      ...claimerHot,
      cash: claimerHot.cash + share,
      ledger: [inEntry, ...claimerHot.ledger],
    },
    { immediate: true },
  );

  return {
    ok: true,
    alreadyClaimed: false,
    claimedAmount: share,
    remainingAmount: nextRemainingAmount,
    remainingCount: Math.max(0, totalCount - nextClaimedCount),
    tx: updatedTx,
    claimerCashAfter: savedClaimer.cash,
  };
}

/**
 * 送礼物：发起方扣款购买礼物，双方各记带商品名的流水。
 * - char -> user：默认需 user 手动收下或拒收（拒收原额退回 char）；
 * - 收下礼物不凭空给收礼方增加可花现金，保持系统资金严格守恒。
 */
export function sendGift(params: {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  giftName: string;
  note?: string;
  messageId?: string;
  requireAcceptance?: boolean;
  fundingSource?: "wallet" | "bank_card";
  fromCardId?: string;
}): SendTransactionResult {
  const amount = toPositiveInt(params.amount);
  const giftName = (params.giftName || "心意礼物").trim().slice(0, 20);
  if (amount <= 0) return { ok: false, error: "礼物金额必须是正整数。" };
  if (resolveStorageAccountId(params.fromAccountId) === resolveStorageAccountId(params.toAccountId)) {
    return { ok: false, error: "不能给自己送礼。" };
  }

  const fromHot = settleAccountLazily(params.fromAccountId);
  const toHot = settleAccountLazily(params.toAccountId);
  const isCharacterSender = parseAccountId(fromHot.id).kind === "character";
  let fundingSource: "wallet" | "bank_card" = params.fundingSource ?? (params.fromCardId ? "bank_card" : "wallet");
  if (!params.fundingSource && !params.fromCardId && isCharacterSender && fromHot.cash < amount) {
    fundingSource = "bank_card";
  }

  const nowIso = new Date().toISOString();
  const txId = generateAccountRecordId("gf");
  let debitedCardId: string | undefined;
  let debitedCardLabel: string | undefined;
  let debitedCardBalAfter: number | undefined;
  if (fundingSource === "bank_card") {
    const debitRes = debitBankCardForSpend({
      accountId: fromHot.id,
      cardId: params.fromCardId,
      amount,
      title: `送${toHot.ownerName}·${giftName}`,
      category: "礼物",
      txId,
    });
    if (!debitRes.ok) {
      return { ok: false, error: debitRes.error || "银行卡余额不足。" };
    }
    debitedCardId = debitRes.cardId;
    debitedCardLabel = debitRes.cardLabel;
    debitedCardBalAfter = debitRes.balanceAfter;
  } else if (fromHot.cash < amount) {
    return { ok: false, error: `余额不足，当前现金 ${formatCnyInt(fromHot.cash)}。` };
  }

  const note = (params.note || `送你${giftName}`).trim().slice(0, 40);
  const needsAccept =
    params.requireAcceptance ?? (params.fromAccountId !== USER_ACCOUNT_ID && params.toAccountId === USER_ACCOUNT_ID);
  const txOwnership = buildTxOwnershipFields(fromHot.id, toHot.id);

  const outEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("gf"),
    t: nowIso,
    d: "out",
    a: amount,
    c: "礼物",
    n: `送${toHot.ownerName}·${giftName}`.slice(0, 28),
    src: "gift",
    ...(debitedCardLabel ? { card: debitedCardLabel.slice(0, 16) } : {}),
    ...(debitedCardId ? { bankCardId: debitedCardId } : {}),
    ...(typeof debitedCardBalAfter === "number" ? { bal: debitedCardBalAfter } : {}),
    txId,
    gift: giftName,
    ...(txOwnership.toEntityId ? { cp: txOwnership.toEntityId } : {}),
    ...(txOwnership.participantIds ? { participantIds: txOwnership.participantIds } : {}),
  };

  if (needsAccept) {
    const tx: UnifiedTransaction = {
      id: txId,
      fromAccountId: fromHot.id,
      toAccountId: toHot.id,
      ...txOwnership,
      fromName: fromHot.ownerName,
      toName: toHot.ownerName,
      amount,
      type: "gift",
      note,
      giftName,
      status: "pending",
      createdAt: nowIso,
      fundingSource,
      ...(debitedCardId ? { fromCardId: debitedCardId } : {}),
      ...(debitedCardLabel ? { fromCardLabel: debitedCardLabel } : {}),
      ...(params.messageId ? { messageId: params.messageId } : {}),
    };
    const savedFrom = saveAccountHot(
      {
        ...fromHot,
        cash: fundingSource === "bank_card" ? fromHot.cash : fromHot.cash - amount,
        ledger: [outEntry, ...fromHot.ledger],
        pendingTxs: [tx, ...fromHot.pendingTxs],
      },
      { immediate: true },
    );
    saveAccountHot(
      {
        ...toHot,
        pendingTxs: [tx, ...toHot.pendingTxs],
      },
      { immediate: true },
    );
    emitAccountNotice({
      accountId: toHot.id,
      title: "收到一份礼物",
      message: `${fromHot.ownerName}送来「${giftName}」（约 ${formatCnyInt(amount)}），待收下`,
      kind: "info",
    });
    return { ok: true, tx, senderCashAfter: savedFrom.cash, receiverCashAfter: toHot.cash };
  }

  const tx: UnifiedTransaction = {
    id: txId,
    fromAccountId: fromHot.id,
    toAccountId: toHot.id,
    ...txOwnership,
    fromName: fromHot.ownerName,
    toName: toHot.ownerName,
    amount,
    type: "gift",
    note,
    giftName,
    status: "completed",
    createdAt: nowIso,
    resolvedAt: nowIso,
    ...(params.messageId ? { messageId: params.messageId } : {}),
  };
  const inEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("gf"),
    t: nowIso,
    d: "in",
    a: 0,
    c: "礼物",
    n: `收到${fromHot.ownerName}礼物·${giftName}`,
    src: "gift",
    txId,
    gift: giftName,
    ...(txOwnership.fromEntityId ? { cp: txOwnership.fromEntityId } : {}),
    ...(txOwnership.participantIds ? { participantIds: txOwnership.participantIds } : {}),
  };
  const savedFrom = saveAccountHot(
    {
      ...fromHot,
      cash: fundingSource === "bank_card" ? fromHot.cash : fromHot.cash - amount,
      ledger: [outEntry, ...fromHot.ledger],
    },
    { immediate: true },
  );
  const savedTo = saveAccountHot(
    {
      ...toHot,
      ledger: [inEntry, ...toHot.ledger],
    },
    { immediate: true },
  );
  return { ok: true, tx, senderCashAfter: savedFrom.cash, receiverCashAfter: savedTo.cash };
}

function locatePendingTx(txId: string, receiverAccountId: string): UnifiedTransaction | undefined {
  const receiverHot = loadAccountHot(receiverAccountId);
  const direct = receiverHot?.pendingTxs.find(item => item.id === txId);
  if (direct) return direct;
  // 若收款方热态 pendingTxs 因上限被裁掉，兜底在全部账户中按 txId 查找发起方记录，避免发起方24h误退回
  for (const acctId of listAllAccountIds()) {
    const h = loadAccountHot(acctId);
    const hit = h?.pendingTxs.find(item => item.id === txId && item.toAccountId === receiverAccountId);
    if (hit) return hit;
  }
  return undefined;
}

/** 领取待处理转账 / 红包 / 礼物 */
export function acceptUnifiedTx(txId: string, receiverAccountId: string): SendTransactionResult {
  const receiverHot = settleAccountLazily(receiverAccountId);
  const tx = locatePendingTx(txId, receiverAccountId);
  if (!tx) return { ok: false, error: "未找到该笔待处理交易。" };
  if (tx.toAccountId !== receiverAccountId) return { ok: false, error: "你不是该笔交易的收款方。" };
  if (tx.status !== "pending") return { ok: false, error: "该交易已处理或已过期。" };

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  if (isPendingTxExpired(tx, nowMs)) {
    // 触发发起方惰性退回，防止过期红包/待领转账被领取
    settleAccountLazily(tx.fromAccountId);
    return {
      ok: false,
      expired: true,
      error: tx.type === "red_packet" ? "该红包已超过 24 小时并自动退回。" : "该笔转账已超过 24 小时并自动退回。",
    };
  }

  const senderHot = settleAccountLazily(tx.fromAccountId);
  const senderTx = senderHot.pendingTxs.find(item => item.id === tx.id);
  if (senderTx && senderTx.status !== "pending") {
    return { ok: false, error: "该交易已处理或已过期。" };
  }
  const cashGain = tx.type === "gift" ? 0 : tx.amount;
  let creditedToBankCard = false;
  let toCardId: string | undefined;
  if (cashGain > 0 && tx.type === "transfer" && tx.settlementChannel === "bank_card") {
    const creditRes = creditBankCardForTransfer({
      accountId: receiverHot.id,
      amount: cashGain,
      note: `收到${tx.fromName}银行卡转账`,
      txId: tx.id,
    });
    if (creditRes.ok && creditRes.creditedToBankCard) {
      creditedToBankCard = true;
      toCardId = creditRes.card?.id;
    }
  }

  const updatedTx: UnifiedTransaction = {
    ...tx,
    status: "completed",
    resolvedAt: nowIso,
    ...(toCardId ? { toCardId } : {}),
  };

  const inEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("rc"),
    t: nowIso,
    d: "in",
    a: cashGain,
    c: tx.type === "red_packet" ? "红包" : tx.type === "gift" ? "礼物" : creditedToBankCard ? "银行卡收款" : "转账",
    n:
      tx.type === "gift"
        ? `收下${tx.fromName}礼物·${tx.giftName || "礼物"}`
        : tx.type === "red_packet"
          ? `领取${tx.fromName}红包`
          : creditedToBankCard
            ? `收${tx.fromName}银行卡转账(入日常卡)`.slice(0, 28)
            : `领取${tx.fromName}转账`,
    src: creditedToBankCard ? "bank" : tx.type,
    txId: tx.id,
    ...(tx.giftName ? { gift: tx.giftName } : {}),
    ...(tx.fromEntityId ? { cp: tx.fromEntityId } : {}),
    ...(tx.participantIds?.length ? { participantIds: tx.participantIds } : {}),
  };

  const hasReceiverPending = receiverHot.pendingTxs.some(item => item.id === tx.id);
  const savedReceiver = saveAccountHot(
    {
      ...receiverHot,
      cash: creditedToBankCard ? receiverHot.cash : receiverHot.cash + cashGain,
      ledger: [inEntry, ...receiverHot.ledger],
      pendingTxs: hasReceiverPending
        ? receiverHot.pendingTxs.map(item => (item.id === tx.id ? updatedTx : item))
        : receiverHot.pendingTxs,
    },
    { immediate: true },
  );
  const doneSuffix = tx.type === "red_packet" ? "（对方已领）" : "（对方已收）";
  const updatedSenderLedger = senderHot.ledger.map(entry => {
    if (entry.txId !== tx.id) return entry;
    if (entry.n.includes("（待领）")) {
      return { ...entry, n: entry.n.replace("（待领）", doneSuffix).slice(0, 28) };
    }
    if (!entry.n.includes("已领") && !entry.n.includes("已收")) {
      return { ...entry, n: `${entry.n}${doneSuffix}`.slice(0, 28) };
    }
    return entry;
  });
  const savedSender = saveAccountHot(
    {
      ...senderHot,
      ledger: updatedSenderLedger,
      pendingTxs: senderHot.pendingTxs.map(item => (item.id === tx.id ? updatedTx : item)),
    },
    { immediate: true },
  );
  return { ok: true, tx: updatedTx, senderCashAfter: savedSender.cash, receiverCashAfter: savedReceiver.cash };
}

/** 拒收待处理转账 / 红包 / 礼物（原额退回发起方，资金守恒） */
export function declineUnifiedTx(txId: string, receiverAccountId: string): SendTransactionResult {
  const receiverHot = settleAccountLazily(receiverAccountId);
  const tx = locatePendingTx(txId, receiverAccountId);
  if (!tx) return { ok: false, error: "未找到该笔待处理交易。" };
  if (tx.toAccountId !== receiverAccountId) return { ok: false, error: "你不是该笔交易的收款方。" };
  if (tx.status !== "pending") return { ok: false, error: "该交易已处理或已过期。" };

  const nowIso = new Date().toISOString();
  const senderHot = settleAccountLazily(tx.fromAccountId);
  const senderTx = senderHot.pendingTxs.find(item => item.id === tx.id);
  if (senderTx && senderTx.status !== "pending") {
    return { ok: false, error: "该交易已处理或已过期。" };
  }
  const updatedTx: UnifiedTransaction = { ...tx, status: "declined", resolvedAt: nowIso };

  let refundedToBankCard = false;
  if (tx.fundingSource === "bank_card") {
    const rfRes = refundBankCardForTransfer({
      accountId: senderHot.id,
      cardId: tx.fromCardId,
      amount: tx.amount,
      title: `${tx.toName}拒收原路退回`,
      txId: tx.id,
    });
    refundedToBankCard = rfRes.ok && rfRes.refundedToBankCard;
  }

  const refundEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("rf"),
    t: nowIso,
    d: "in",
    a: tx.amount,
    c: tx.type === "red_packet" ? "红包退回" : tx.type === "gift" ? "礼物退回" : "转账退回",
    n: refundedToBankCard ? `${tx.toName}拒收·退回原卡`.slice(0, 28) : `${tx.toName}拒收·原路退回`,
    src: refundedToBankCard ? "bank" : tx.type,
    txId: tx.id,
    ...(tx.giftName ? { gift: tx.giftName } : {}),
    ...(tx.toEntityId ? { cp: tx.toEntityId } : {}),
    ...(tx.participantIds?.length ? { participantIds: tx.participantIds } : {}),
  };

  const updatedSenderLedger = senderHot.ledger.map(entry => {
    if (entry.txId !== tx.id) return entry;
    if (entry.n.includes("（待领）")) {
      return { ...entry, n: entry.n.replace("（待领）", "（对方拒收）").slice(0, 28) };
    }
    return entry;
  });
  const savedSender = saveAccountHot(
    {
      ...senderHot,
      cash: refundedToBankCard ? senderHot.cash : senderHot.cash + tx.amount,
      ledger: [refundEntry, ...updatedSenderLedger],
      pendingTxs: senderHot.pendingTxs.map(item => (item.id === tx.id ? updatedTx : item)),
    },
    { immediate: true },
  );
  const savedReceiver = saveAccountHot(
    {
      ...receiverHot,
      pendingTxs: receiverHot.pendingTxs.map(item => (item.id === tx.id ? updatedTx : item)),
    },
    { immediate: true },
  );

  return { ok: true, tx: updatedTx, senderCashAfter: savedSender.cash, receiverCashAfter: savedReceiver.cash };
}

/** 聊天兜底核销：当消息缺少 accountTxId 或传参偏差时，按发起方+收款方+类型+金额匹配最新一笔在途交易并核销，防止已领取仍被 24h 超时退回 */
export function resolvePendingTxByFallback(params: {
  fromAccountId: string;
  toAccountId: string;
  type: "red_packet" | "transfer" | "gift";
  amount?: number;
  accept: boolean;
}): SendTransactionResult {
  const fromHot = loadAccountHot(params.fromAccountId);
  const toHot = loadAccountHot(params.toAccountId);
  const targetAmt = params.amount ? toPositiveInt(params.amount) : 0;
  const pool = [...(fromHot?.pendingTxs ?? []), ...(toHot?.pendingTxs ?? [])];
  const matched = pool.find(
    tx =>
      tx.status === "pending" &&
      tx.fromAccountId === params.fromAccountId &&
      tx.toAccountId === params.toAccountId &&
      tx.type === params.type &&
      (targetAmt <= 0 || tx.amount === targetAmt),
  );
  if (!matched) return { ok: false, error: "未找到匹配的在途交易。" };
  return params.accept
    ? acceptUnifiedTx(matched.id, params.toAccountId)
    : declineUnifiedTx(matched.id, params.toAccountId);
}

export function findUnifiedTxByMessageId(accountId: string, messageId: string): UnifiedTransaction | undefined {
  const hot = loadAccountHot(accountId);
  return hot?.pendingTxs.find(tx => tx.messageId === messageId);
}

/** 查询单笔在途交易的最新状态（单聊红包/转账与群聊转账通用；若已超 24h 会惰性触发发起方退回）。 */
export function getUnifiedTxById(txId: string, preferredAccountId?: string): UnifiedTransaction | undefined {
  if (!txId) return undefined;
  let found: UnifiedTransaction | undefined;
  if (preferredAccountId) {
    found = loadAccountHot(preferredAccountId)?.pendingTxs.find(item => item.id === txId);
  }
  if (!found) {
    for (const acctId of listAllAccountIds()) {
      const hit = loadAccountHot(acctId)?.pendingTxs.find(item => item.id === txId);
      if (hit) {
        found = hit;
        break;
      }
    }
  }
  if (!found) return undefined;
  if (isPendingTxExpired(found, Date.now())) {
    const settled = settleAccountLazily(found.fromAccountId);
    return settled.pendingTxs.find(item => item.id === txId) ?? { ...found, status: "expired_refund" };
  }
  return found;
}

// ── 副卡管理与 payByCard ─────────────────────────────

function makeMaskedCardNumber(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) % 10000;
  }
  const tail = String(Math.abs(hash)).padStart(4, "0");
  return `6222 **** ${tail}`;
}

export function getSubCardTag(card: Pick<SubCard, "holderName">): string {
  return `副卡·${card.holderName}`.slice(0, 16);
}

/** 判定副卡是否已过期（显式 expired 或已超过 expiresAt）。 */
export function isSubCardExpired(card: Pick<SubCard, "status" | "expiresAt">, nowMs: number = Date.now()): boolean {
  if (card.status === "expired") return true;
  if (!card.expiresAt) return false;
  const raw = card.expiresAt.trim();
  if (!raw) return false;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? Date.parse(`${raw}T23:59:59.999Z`)
    : Date.parse(raw);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

/** 判定副卡是否已失效（已撤销或已过期，不应再出现在双方活跃副卡列表中）。 */
export function isSubCardInactive(card: Pick<SubCard, "status" | "expiresAt">, nowMs: number = Date.now()): boolean {
  return card.status === "revoked" || isSubCardExpired(card, nowMs);
}

/** 解析用户副卡或查询键对应的规范裸 userId（旧占位 "user"/"self" 映射到锁定别名用户）。 */
export function resolveCanonicalSubCardUserId(rawId: string | undefined | null): string | null {
  const clean = typeof rawId === "string" ? rawId.trim() : "";
  if (!clean) return null;
  if (clean.startsWith("char:") || clean.startsWith("npc:") || clean.startsWith("npc_")) return null;
  if (clean === USER_ACCOUNT_ID || clean === "self") {
    return getDefaultBoundUserIdForAccountAlias();
  }
  if (clean.startsWith("user:")) {
    const uid = clean.slice(5).trim();
    return uid || null;
  }
  return clean;
}

/** 统一判定某张副卡是否归属于指定持卡人键（兼容 user:<id> / 裸 userId / 旧 "user" / char:<id> / 裸 charId）。 */
export function doesSubCardBelongToHolder(
  card: Pick<SubCard, "holderType" | "holderId">,
  holderKey: string,
): boolean {
  const cleanKey = (holderKey || "").trim();
  const cleanCardId = (card.holderId || "").trim();
  if (!cleanKey || !cleanCardId) return false;
  if (cleanCardId === cleanKey) return true;

  if (card.holderType === "character") {
    const cardCid = cleanCardId.replace(/^char:/, "");
    const keyCid = cleanKey.replace(/^char:/, "");
    return Boolean(cardCid && cardCid === keyCid);
  }

  if (card.holderType === "user") {
    const cardUid = resolveCanonicalSubCardUserId(cleanCardId);
    const keyUid = resolveCanonicalSubCardUserId(cleanKey);
    if (cardUid && keyUid) return cardUid === keyUid;
    return false;
  }

  return false;
}

/** 清理冷数据周期支出条目中指向失效/已删副卡的悬空 payer 引用（置回 "self"）。 */
function detachSubCardFromRecurringItems(ownerAccountId: string, cardId: string): void {
  const cold = loadAccountProfileCold(ownerAccountId);
  if (!cold || !cold.recurringItems.some(item => item.payer === cardId)) return;
  saveAccountProfileCold({
    ...cold,
    recurringItems: cold.recurringItems.map(item =>
      item.payer === cardId ? { ...item, payer: "self" } : item,
    ),
  });
}

/** 主账户本人直接签发一张副卡（user 给别人开卡，或副卡提议被接受后落地） */
export function issueSubCard(params: {
  ownerAccountId: string;
  holderType: SubCardHolderType;
  holderId: string;
  holderName: string;
  monthlyLimit: number;
  singleLimit: number;
  resetDay?: number;
  expiresAt?: string;
  roleLabel?: string;
  autoSpendEnabled?: boolean;
}): { ok: boolean; card?: SubCard; error?: string } {
  const monthlyLimit = toPositiveInt(params.monthlyLimit);
  const singleLimit = Math.min(monthlyLimit, toPositiveInt(params.singleLimit));
  if (monthlyLimit <= 0 || singleLimit <= 0) {
    return { ok: false, error: "月额度与单笔上限必须为正整数。" };
  }
  const ownerHot = settleAccountLazily(params.ownerAccountId);
  const activeCount = ownerHot.subCards.filter(c => !isSubCardInactive(c)).length;
  if (activeCount >= 8) {
    return { ok: false, error: "单个主账户最多挂载 8 张有效副卡。" };
  }
  const nowIso = new Date().toISOString();
  const id = generateAccountRecordId("sc");
  const normalizedHolderId = params.holderType === "user"
    ? (() => {
        const uid = resolveCanonicalSubCardUserId(params.holderId);
        return uid ? makeUserEntityId(uid) : params.holderId;
      })()
    : params.holderId;
  const ownerEntity = resolveTxEntityId(ownerHot.id);
  const holderEntity = params.holderType === "user"
    ? (() => {
        const uid = resolveCanonicalSubCardUserId(normalizedHolderId);
        return uid ? makeUserEntityId(uid) : undefined;
      })()
    : params.holderType === "character" && params.holderId
      ? makeCharEntityId(params.holderId.replace(/^char:/, ""))
      : undefined;
  const participantIds = dedupeEntityIds([ownerEntity, holderEntity]);
  const card: SubCard = {
    id,
    cardNumber: makeMaskedCardNumber(`${ownerHot.id}:${normalizedHolderId}:${id}`),
    holderType: params.holderType,
    holderId: normalizedHolderId,
    holderName: params.holderName.trim().slice(0, 16) || "持卡人",
    ...(participantIds.length ? { participantIds } : {}),
    monthlyLimit,
    singleLimit,
    monthlyUsed: 0,
    resetDay: Math.min(28, Math.max(1, Math.round(params.resetDay ?? 1))),
    lastResetMonth: nowIso.slice(0, 7),
    status: "active",
    ...(params.roleLabel?.trim() ? { roleLabel: params.roleLabel.trim().slice(0, 16) } : {}),
    ...(params.holderType === "npc" ? { autoSpendEnabled: params.autoSpendEnabled !== false } : {}),
    ...(params.expiresAt ? { expiresAt: params.expiresAt } : {}),
    createdAt: nowIso,
  };
  saveAccountHot({ ...ownerHot, subCards: [card, ...ownerHot.subCards] }, { immediate: true });
  return { ok: true, card };
}

/** 发起副卡提议（接受后才正式生效；绝不未经 user 确认直接给 user 开卡或从 user 账户签发副卡） */
export function proposeSubCard(params: {
  ownerAccountId: string;
  holderType: SubCardHolderType;
  holderId: string;
  holderName: string;
  monthlyLimit: number;
  singleLimit: number;
  note?: string;
}): { ok: boolean; proposal?: SubCardProposal; error?: string } {
  const monthlyLimit = toPositiveInt(params.monthlyLimit);
  const singleLimit = Math.min(monthlyLimit, toPositiveInt(params.singleLimit));
  if (monthlyLimit <= 0 || singleLimit <= 0) {
    return { ok: false, error: "副卡额度必须是正整数。" };
  }
  const ownerHot = settleAccountLazily(params.ownerAccountId);
  const nowIso = new Date().toISOString();
  const proposal: SubCardProposal = {
    id: generateAccountRecordId("scp"),
    ownerAccountId: ownerHot.id,
    ownerName: ownerHot.ownerName,
    holderType: params.holderType,
    holderId: params.holderId,
    holderName: params.holderName.trim().slice(0, 16) || "持卡人",
    monthlyLimit,
    singleLimit,
    note: (params.note || "为你开通一张副卡").trim().slice(0, 50),
    status: "pending",
    createdAt: nowIso,
  };

  // 写入主账户
  saveAccountHot(
    { ...ownerHot, subCardProposals: [proposal, ...ownerHot.subCardProposals] },
    { immediate: true },
  );

  // 若涉及 user（user 是持卡人或主账户），确保目标用户账户待办可见
  const holderUserAcctId = params.holderType === "user"
    ? resolveEffectiveUserAccountId(params.holderId)
    : null;
  if (params.holderType === "user" && holderUserAcctId && ownerHot.id !== holderUserAcctId) {
    const userHot = settleAccountLazily(holderUserAcctId);
    saveAccountHot(
      { ...userHot, subCardProposals: [proposal, ...userHot.subCardProposals] },
      { immediate: true },
    );
    emitAccountNotice({
      accountId: holderUserAcctId,
      title: "收到副卡提议",
      message: `${ownerHot.ownerName}提议给你开通副卡（月额 ${formatCnyInt(monthlyLimit)}），待你确认`,
      kind: "info",
    });
  } else if (parseAccountId(ownerHot.id).kind === "user") {
    emitAccountNotice({
      accountId: ownerHot.id,
      title: "副卡开通请求",
      message: `${proposal.holderName}希望开通你的副卡（月额 ${formatCnyInt(monthlyLimit)}），待你确认`,
      kind: "warning",
    });
  }

  return { ok: true, proposal };
}

/** 接受或拒绝副卡提议 */
export function respondToSubCardProposal(
  proposalId: string,
  actorAccountId: string,
  accept: boolean,
): { ok: boolean; card?: SubCard; error?: string } {
  const actorHot = settleAccountLazily(actorAccountId);
  const proposal = actorHot.subCardProposals.find(p => p.id === proposalId);
  if (!proposal) return { ok: false, error: "未找到该副卡提议。" };
  if (proposal.status !== "pending") return { ok: false, error: "该副卡提议已处理。" };

  let issuedCard: SubCard | undefined;
  if (accept) {
    const res = issueSubCard({
      ownerAccountId: proposal.ownerAccountId,
      holderType: proposal.holderType,
      holderId: proposal.holderId,
      holderName: proposal.holderName,
      monthlyLimit: proposal.monthlyLimit,
      singleLimit: proposal.singleLimit,
    });
    if (!res.ok) return { ok: false, error: res.error };
    issuedCard = res.card;
  }

  const nextStatus: SubCardProposal["status"] = accept ? "accepted" : "declined";
  const affectedIds = new Set<string>([actorAccountId, proposal.ownerAccountId]);
  if (proposal.holderType === "user") affectedIds.add(resolveEffectiveUserAccountId(proposal.holderId));

  for (const id of affectedIds) {
    const h = loadAccountHot(id);
    if (!h) continue;
    saveAccountHot(
      {
        ...h,
        subCardProposals: h.subCardProposals.map(p => (p.id === proposalId ? { ...p, status: nextStatus } : p)),
      },
      { immediate: true },
    );
  }
  return { ok: true, card: issuedCard };
}

export function updateSubCard(
  ownerAccountId: string,
  cardId: string,
  patch: Partial<Pick<SubCard, "status" | "monthlyLimit" | "singleLimit" | "resetDay" | "expiresAt" | "roleLabel" | "autoSpendEnabled">>,
): { ok: boolean; card?: SubCard; error?: string } {
  const hot = settleAccountLazily(ownerAccountId);
  const target = hot.subCards.find(c => c.id === cardId);
  if (!target) return { ok: false, error: "未找到该副卡。" };
  const targetInactive = isSubCardInactive(target);
  if (targetInactive && patch.status && patch.status !== "revoked" && patch.status !== "expired") {
    return { ok: false, error: "该副卡已停用或过期，请重新签发新卡。" };
  }
  const nextMonthly = patch.monthlyLimit !== undefined ? toPositiveInt(patch.monthlyLimit) : target.monthlyLimit;
  const nextSingle = Math.min(
    nextMonthly,
    patch.singleLimit !== undefined ? toPositiveInt(patch.singleLimit) : target.singleLimit,
  );
  if (nextMonthly <= 0 || nextSingle <= 0) return { ok: false, error: "额度必须为正整数。" };

  const nextStatus = patch.status ?? target.status;
  const nowIso = new Date().toISOString();
  const updated: SubCard = {
    ...target,
    status: nextStatus,
    ...(nextStatus === "revoked" ? { revokedAt: target.revokedAt || nowIso } : {}),
    ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt || undefined } : {}),
    ...(patch.roleLabel !== undefined ? { roleLabel: patch.roleLabel.trim().slice(0, 16) || undefined } : {}),
    ...(patch.autoSpendEnabled !== undefined ? { autoSpendEnabled: patch.autoSpendEnabled } : {}),
    monthlyLimit: nextMonthly,
    singleLimit: nextSingle,
    resetDay: patch.resetDay !== undefined ? Math.min(28, Math.max(1, Math.round(patch.resetDay))) : target.resetDay,
  };
  if (nextStatus === "revoked" || nextStatus === "expired") {
    detachSubCardFromRecurringItems(hot.id, cardId);
  }
  saveAccountHot(
    { ...hot, subCards: hot.subCards.map(c => (c.id === cardId ? updated : c)) },
    { immediate: true },
  );
  return { ok: true, card: updated };
}

/** 撤销停用副卡（默认停用路径：标为 revoked 并清理悬空周期项引用，双边活跃列表立即同步退出、历史流水完整保留） */
export function revokeSubCard(
  ownerAccountId: string,
  cardId: string,
): { ok: boolean; card?: SubCard; error?: string } {
  const hot = settleAccountLazily(ownerAccountId);
  const target = hot.subCards.find(c => c.id === cardId);
  if (!target) return { ok: false, error: "未找到该副卡。" };
  if (target.status === "revoked") {
    detachSubCardFromRecurringItems(hot.id, cardId);
    return { ok: true, card: target };
  }
  const nowIso = new Date().toISOString();
  const updated: SubCard = {
    ...target,
    status: "revoked",
    revokedAt: nowIso,
  };
  detachSubCardFromRecurringItems(hot.id, cardId);
  saveAccountHot(
    { ...hot, subCards: hot.subCards.map(c => (c.id === cardId ? updated : c)) },
    { immediate: true },
  );
  return { ok: true, card: updated };
}

/** 彻底移除副卡记录（同时清理冷数据周期项中的悬空引用） */
export function removeSubCard(ownerAccountId: string, cardId: string): { ok: boolean } {
  const hot = ensureAccountInitialized(ownerAccountId);
  detachSubCardFromRecurringItems(hot.id, cardId);
  saveAccountHot({ ...hot, subCards: hot.subCards.filter(c => c.id !== cardId) }, { immediate: true });
  return { ok: true };
}

/** 清理旧遗留/异常副卡：默认标记已撤销（revoked）同步退出双边活跃列表并保留历史记录；传 mode="remove" 可彻底移除 */
export function cleanupLegacySubCard(
  ownerAccountId: string,
  cardId: string,
  options?: { mode?: "revoke" | "remove" },
): { ok: boolean; mode: "revoke" | "remove"; card?: SubCard; error?: string } {
  const mode = options?.mode === "remove" ? "remove" : "revoke";
  if (mode === "remove") {
    const res = removeSubCard(ownerAccountId, cardId);
    return { ok: res.ok, mode };
  }
  const res = revokeSubCard(ownerAccountId, cardId);
  return { ok: res.ok, mode, card: res.card, error: res.error };
}

/** 持卡人视角：只返回自己持有的副卡信息与该卡相关流水，绝不暴露主账户余额与密码 */
export type HeldSubCardView = {
  ownerAccountId: string;
  ownerName: string;
  card: SubCard;
  remainingMonthly: number;
  cardLedger: AccountLedgerEntry[];
};

/**
 * 多用户隔离底线校验：判断一张由 ownerAccountId 签发的副卡，在当前用户会话 activeUserAccountId 下是否允许访问或扣款。
 * - 若主卡人是角色/NPC：允许；
 * - 若主卡人是用户（user / user:<id>）：必须与当前 activeUserAccountId 匹配（若未传 activeUserAccountId 则仅限活跃用户）。
 */
export function isSubCardOwnerAccessibleInUserScope(
  ownerAccountId: string,
  activeUserAccountId?: string | null,
): boolean {
  const parsedOwner = parseAccountId(ownerAccountId);
  if (parsedOwner.kind !== "user") return true;
  const effectiveActive = resolveEffectiveUserAccountId(activeUserAccountId || getActiveUserEntityId());
  return resolveStorageAccountId(ownerAccountId) === resolveStorageAccountId(effectiveActive);
}

export function listSubCardsHeldBy(
  holderId: string,
  options?: { includeInactive?: boolean; activeUserAccountId?: string | null },
): HeldSubCardView[] {
  const includeInactive = Boolean(options?.includeInactive);
  const nowMs = Date.now();
  const result: HeldSubCardView[] = [];
  for (const acctId of listAllAccountIds()) {
    if (options?.activeUserAccountId !== undefined && !isSubCardOwnerAccessibleInUserScope(acctId, options.activeUserAccountId)) {
      continue;
    }
    const hot = loadAccountHot(acctId);
    if (!hot || hot.subCards.length === 0) continue;
    for (const card of hot.subCards) {
      if (!doesSubCardBelongToHolder(card, holderId)) continue;
      if (!includeInactive && isSubCardInactive(card, nowMs)) continue;
      const tag = getSubCardTag(card);
      result.push({
        ownerAccountId: hot.id,
        ownerName: hot.ownerName,
        card,
        remainingMonthly: Math.max(0, card.monthlyLimit - card.monthlyUsed),
        cardLedger: hot.ledger.filter(entry => entry.card === tag),
      });
    }
  }
  return result;
}

/** 角色/账户可支配资产完整快照（严格排除未公开私房卡，且严格遵守多用户副卡隔离） */
export type SpendableAssetsSnapshot = {
  accountId: string;
  walletCash: number;
  bankCards: Array<{
    id: string;
    label: string;
    tail: string;
    balance: number;
    purpose?: string;
  }>;
  bankTotal: number;
  subCards: Array<{
    kind: "account" | "npc";
    ownerAccountId: string;
    ownerName: string;
    cardId: string;
    remainingMonthly: number;
    singleLimit: number;
  }>;
  subCardTotal: number;
  totalSpendable: number;
};

export function getSpendableAssetsSnapshot(
  accountId: string,
  activeUserAccountId?: string | null,
): SpendableAssetsSnapshot {
  const hot = loadAccountHot(accountId) ?? settleAccountLazily(accountId);
  const fin = loadAccountFinanceHot(hot.id);
  const spendableBankCards = listSpendableBankCards(fin).map(c => ({
    id: c.id,
    label: c.alias?.trim() || c.cardLabel,
    tail: c.cardNumber.slice(-4),
    balance: Math.max(0, Math.round(c.demandBalance || 0)),
    purpose: c.purpose,
  }));
  const bankTotal = spendableBankCards.reduce((sum, c) => sum + c.balance, 0);

  const holderKey = hot.ownerKind === "character" ? hot.id.replace(/^char:/, "") : hot.id;
  const heldAccountCards = listSubCardsHeldBy(holderKey, { activeUserAccountId: activeUserAccountId ?? null })
    .filter(v => v.card.status === "active" && v.remainingMonthly > 0)
    .map(v => ({
      kind: "account" as const,
      ownerAccountId: v.ownerAccountId,
      ownerName: v.ownerName,
      cardId: v.card.id,
      remainingMonthly: v.remainingMonthly,
      singleLimit: v.card.singleLimit,
    }));
  const heldNpcCards = listNpcQuotaPoolCardsForHolder(hot.id)
    .filter(c => c.status === "active" && c.monthlyLimit > c.monthlyUsed)
    .map(c => ({
      kind: "npc" as const,
      ownerAccountId: `npc:${c.issuerNpcName}`,
      ownerName: `${c.issuerNpcName}·${c.issuerRelation}`,
      cardId: c.id,
      remainingMonthly: Math.max(0, c.monthlyLimit - c.monthlyUsed),
      singleLimit: c.singleLimit,
    }));

  const subCards = [...heldAccountCards, ...heldNpcCards];
  const subCardTotal = subCards.reduce((sum, c) => sum + c.remainingMonthly, 0);
  const walletCash = Math.max(0, Math.round(hot.cash || 0));
  return {
    accountId: hot.id,
    walletCash,
    bankCards: spendableBankCards,
    bankTotal,
    subCards,
    subCardTotal,
    totalSpendable: walletCash + bankTotal + subCardTotal,
  };
}

function resolveSubCardHolderAccountId(card: Pick<SubCard, "holderType" | "holderId">): string | null {
  if (card.holderType === "character" && card.holderId) {
    const cid = card.holderId.replace(/^char:/, "").trim();
    return cid ? `char:${cid}` : null;
  }
  if (card.holderType === "user" && card.holderId) {
    return resolveEffectiveUserAccountId(card.holderId);
  }
  return null;
}

/**
 * 标准预留接口 payByCard()：
 * 使用主账户签发的副卡消费；校验状态、单笔上限、本月剩余额度、主卡银行卡/余额，
 * 并严格双向记账：主卡人记支出（含银行卡流水），持卡人同步记一笔「刷副卡（未扣本人零钱）」明细。
 */
export function payByCard(
  ownerAccountId: string,
  cardId: string,
  input: AccountPayInput,
): AccountMutationResult {
  const amount = toPositiveInt(input.amount);
  if (amount <= 0) {
    return { ok: false, code: "INVALID_AMOUNT", error: "消费金额必须是正整数。" };
  }

  if (input.activeUserAccountId && !isSubCardOwnerAccessibleInUserScope(ownerAccountId, input.activeUserAccountId)) {
    return { ok: false, code: "CARD_NOT_FOUND", error: "无权跨用户使用该副卡。" };
  }

  const ownerHot = settleAccountLazily(ownerAccountId);
  const card = ownerHot.subCards.find(c => c.id === cardId);
  if (!card) {
    return { ok: false, code: "CARD_NOT_FOUND", error: "副卡不存在。" };
  }

  const title = (input.title || "副卡消费").trim().slice(0, 28);
  const decline = (code: AccountMutationResult["code"], reason: string): AccountMutationResult => {
    emitCardDeclinedEvent({
      ownerAccountId: ownerHot.id,
      ownerName: ownerHot.ownerName,
      cardId: card.id,
      holderId: card.holderId,
      holderName: card.holderName,
      amount,
      reason,
      title,
    });
    return { ok: false, code, error: reason };
  };

  if (card.status === "revoked") {
    return decline("CARD_REVOKED", "该副卡已撤销停用");
  }
  if (isSubCardExpired(card)) {
    return decline("CARD_EXPIRED", "该副卡已过期失效");
  }
  if (card.status === "frozen") {
    return decline("CARD_FROZEN", "该副卡已被冻结");
  }
  if (amount > card.singleLimit) {
    return decline("CARD_SINGLE_LIMIT", `超过单笔上限 ${formatCnyInt(card.singleLimit)}`);
  }
  if (card.monthlyUsed + amount > card.monthlyLimit) {
    const left = Math.max(0, card.monthlyLimit - card.monthlyUsed);
    return decline("CARD_MONTHLY_LIMIT", `超出本月剩余额度（仅剩 ${formatCnyInt(left)}）`);
  }

  const tag = getSubCardTag(card);
  const nowIso = new Date().toISOString();
  let effectiveOwnerCash = ownerHot.cash;
  let paidDirectlyFromBankCard = false;
  let debitedBankCardId: string | undefined;
  let debitedBankBalanceAfter: number | undefined;
  const extraCoverEntries: AccountLedgerEntry[] = [];

  // 1) 若副卡绑定了主卡人的非私房银行卡，优先直接从该主卡银行卡扣款并写带副卡标记的银行卡流水
  if (card.linkedBankCardId) {
    const bankDebit = debitBankCardForSpend({
      accountId: ownerHot.id,
      cardId: card.linkedBankCardId,
      amount,
      title,
      category: "副卡支出",
      cardTag: tag,
      txId: input.txId,
    });
    if (bankDebit.ok) {
      paidDirectlyFromBankCard = true;
      debitedBankCardId = bankDebit.cardId;
      debitedBankBalanceAfter = bankDebit.balanceAfter;
    }
  }

  // 2) 未绑定卡或绑定卡不足时，走主卡零钱；零钱不足再从主卡非私房银行卡直接扣款或组合补扣
  if (!paidDirectlyFromBankCard && effectiveOwnerCash < amount) {
    const bankDebit = debitBankCardForSpend({
      accountId: ownerHot.id,
      amount,
      title,
      category: "副卡支出",
      cardTag: tag,
      txId: input.txId,
    });
    if (bankDebit.ok) {
      paidDirectlyFromBankCard = true;
      debitedBankCardId = bankDebit.cardId;
      debitedBankBalanceAfter = bankDebit.balanceAfter;
    } else {
      const covered = tryAutoCoverCashFromDemand(ownerHot.id, amount - effectiveOwnerCash, tag);
      if (covered.covered > 0) {
        effectiveOwnerCash += covered.covered;
        if (covered.ledgerEntry) extraCoverEntries.push(covered.ledgerEntry);
      }
    }
  }

  if (!paidDirectlyFromBankCard && effectiveOwnerCash < amount) {
    return decline("INSUFFICIENT_CASH", "主账户现金与日常活期余额不足");
  }

  const ownerEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("sc"),
    t: nowIso,
    d: "out",
    a: amount,
    c: input.category || "副卡消费",
    n: title,
    src: "subcard",
    card: tag,
    subCardDirection: "issued",
    ...(debitedBankCardId ? { bankCardId: debitedBankCardId } : {}),
    ...(typeof debitedBankBalanceAfter === "number" ? { bal: debitedBankBalanceAfter } : {}),
    ...(input.giftName ? { gift: input.giftName } : {}),
  };

  const nextSubCards = ownerHot.subCards.map(c =>
    c.id === card.id ? { ...c, monthlyUsed: c.monthlyUsed + amount } : c,
  );
  const saved = saveAccountHot(
    {
      ...ownerHot,
      cash: paidDirectlyFromBankCard ? ownerHot.cash : effectiveOwnerCash - amount,
      subCards: nextSubCards,
      ledger: [ownerEntry, ...extraCoverEntries, ...ownerHot.ledger],
    },
    { immediate: true },
  );

  // 双向记账：持卡人（角色或用户）账户流水同步记一笔刷副卡明细（不扣持卡人自己零钱）
  const holderAccountId = resolveSubCardHolderAccountId(card);
  let holderEntry: AccountLedgerEntry | undefined;
  if (holderAccountId && resolveStorageAccountId(holderAccountId) !== resolveStorageAccountId(ownerHot.id)) {
    const holderHot = loadAccountHot(holderAccountId);
    if (holderHot) {
      holderEntry = {
        id: generateAccountRecordId("sch"),
        t: nowIso,
        d: "out",
        a: amount,
        c: input.category || "副卡消费",
        n: title,
        src: "subcard",
        card: `副卡·${ownerHot.ownerName}`.slice(0, 16),
        subCardDirection: "held",
        ...(input.giftName ? { gift: input.giftName } : {}),
      };
      saveAccountHot(
        {
          ...holderHot,
          ledger: [holderEntry, ...holderHot.ledger],
        },
        { immediate: true },
      );
    }
  }

  const tail = card.cardNumber.slice(-4);
  const noticeMsg = `${card.holderName}使用尾号 ${tail} 副卡消费 ${formatCnyInt(amount)}（${title}）`;
  const todayIso = nowIso.slice(0, 10);

  // 分渠道动账提醒：
  // 1) 主卡为用户：发账户通知 + 桌面顶部轻量化动账横幅（正式汇总走月结邮件）；
  // 2) 主卡为角色：写角色金融动态事件 + 查手机银行动账短信；
  // 3) 持卡人为角色（且非本人主卡）：补充持卡方动账短信（同日同单去重）。
  if (ownerHot.ownerKind === "user") {
    emitAccountNotice({
      accountId: ownerHot.id,
      title: "副卡消费提醒",
      message: noticeMsg,
      kind: "expense",
    });
    emitSubCardActivityBanner({
      ownerAccountId: ownerHot.id,
      title: "副卡动账提醒",
      body: noticeMsg,
      totalAmount: amount,
      count: 1,
    });
  } else if (ownerHot.ownerKind === "character") {
    const ownerFin = loadAccountFinanceHot(ownerHot.id);
    const fact = `${card.holderName}刷副卡消费${formatCnyInt(amount)}（${title}）`.slice(0, 56);
    const nextEvents = [
      { kind: "contract" as const, date: todayIso, fact },
      ...ownerFin.recentEvents.filter(e => e.fact !== fact),
    ].slice(0, 4);
    saveAccountFinanceHot({ ...ownerFin, recentEvents: nextEvents });
    triggerSubCardCharacterSms({
      accountId: ownerHot.id,
      eventDedupKey: `sub_issued:${ownerEntry.id}`,
      text: `【副卡动账】${noticeMsg}，已从主卡账户扣款。`,
      dateIso: todayIso,
    });
  }

  if (holderAccountId && parseAccountId(holderAccountId).kind === "character" && resolveStorageAccountId(holderAccountId) !== resolveStorageAccountId(ownerHot.id)) {
    triggerSubCardCharacterSms({
      accountId: holderAccountId,
      eventDedupKey: `sub_held:${holderEntry?.id || ownerEntry.id}`,
      text: `【副卡消费】您使用${ownerHot.ownerName}签发的尾号${tail}副卡消费${formatCnyInt(amount)}（${title}），本月剩余额度${formatCnyInt(Math.max(0, card.monthlyLimit - (card.monthlyUsed + amount)))}。`,
      dateIso: todayIso,
    });
  }

  return { ok: true, entry: holderEntry ?? ownerEntry, cashAfter: saved.cash };
}

/**
 * 使用 NPC 轻量额度池副卡（家族额度卡、公司公务卡等）消费：
 * - 不给 NPC 开账户，只校验冻结状态、单笔上限、本月剩余额度；
 * - 消费记入持卡人流水（标注 副卡·发卡人）与额度池最近记录，不扣持卡人自己现金；
 * - 角色大额或高频刷卡时按冷却与概率向世界事件总线提交「副卡查岗」候选。
 */
export function payByNpcSubCard(
  holderAccountId: string,
  npcCardId: string,
  input: AccountPayInput,
): AccountMutationResult & { auditTriggered?: boolean } {
  const amount = toPositiveInt(input.amount);
  if (amount <= 0) {
    return { ok: false, code: "INVALID_AMOUNT", error: "消费金额必须是正整数。" };
  }
  const holderHot = settleAccountLazily(holderAccountId);
  const poolCards = listNpcQuotaPoolCardsForHolder(holderHot.id);
  const card = poolCards.find(c => c.id === npcCardId);
  if (!card) {
    return { ok: false, code: "CARD_NOT_FOUND", error: "未找到该 NPC 副卡。" };
  }

  const title = (input.title || "副卡消费").trim().slice(0, 28);
  const decline = (code: AccountMutationResult["code"], reason: string): AccountMutationResult => {
    emitCardDeclinedEvent({
      ownerAccountId: `npc:${card.issuerNpcName}`,
      ownerName: card.issuerNpcName,
      cardId: card.id,
      holderId: holderHot.id,
      holderName: holderHot.ownerName,
      amount,
      reason,
      title,
    });
    return { ok: false, code, error: reason };
  };

  if (card.status === "frozen") {
    return decline("CARD_FROZEN", "该副卡已被发卡方冻结");
  }
  if (amount > card.singleLimit) {
    return decline("CARD_SINGLE_LIMIT", `超过单笔上限 ${formatCnyInt(card.singleLimit)}`);
  }
  if (card.monthlyUsed + amount > card.monthlyLimit) {
    const left = Math.max(0, card.monthlyLimit - card.monthlyUsed);
    return decline("CARD_MONTHLY_LIMIT", `超出本月剩余额度（仅剩 ${formatCnyInt(left)}）`);
  }

  const nowIso = new Date().toISOString();
  const nextUsed = card.monthlyUsed + amount;
  const poolEntry = {
    id: generateAccountRecordId("npc"),
    t: nowIso,
    a: amount,
    n: title.slice(0, 24),
    c: (input.category || "副卡消费").slice(0, 10),
  };
  const updatedCard: NpcQuotaPoolCard = {
    ...card,
    monthlyUsed: nextUsed,
    recentEntries: [poolEntry, ...(card.recentEntries || [])].slice(0, 6),
  };
  upsertNpcQuotaPoolCard(updatedCard);

  const ledgerEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("sc"),
    t: nowIso,
    d: "out",
    a: amount,
    c: input.category || "副卡消费",
    n: title,
    src: "subcard",
    card: `副卡·${card.issuerNpcName}`.slice(0, 16),
    subCardDirection: "held",
    ...(input.giftName ? { gift: input.giftName } : {}),
  };
  saveAccountHot(
    {
      ...holderHot,
      ledger: [ledgerEntry, ...holderHot.ledger],
    },
    { immediate: true },
  );

  // 若持卡人是角色且主卡人是 NPC，检查是否触发「副卡查岗」世界事件候选
  let auditTriggered = false;
  const parsed = parseAccountId(holderHot.id);
  if (parsed.kind === "character" && parsed.characterId) {
    const tail = card.cardNumber.slice(-4);
    const todayIso = nowIso.slice(0, 10);
    triggerSubCardCharacterSms({
      accountId: holderHot.id,
      eventDedupKey: `npc_sub_held:${ledgerEntry.id}`,
      text: `【副卡消费】您使用${card.issuerNpcName}（${card.issuerRelation}）尾号${tail}副卡消费${formatCnyInt(amount)}（${title}），本月剩余额度${formatCnyInt(Math.max(0, card.monthlyLimit - nextUsed))}。`,
      dateIso: todayIso,
    });
    const auditRes = maybePublishSubCardAuditWorldEvent({
      characterId: parsed.characterId,
      characterName: holderHot.ownerName,
      issuerNpcName: card.issuerNpcName,
      issuerRelation: card.issuerRelation,
      amount,
      title,
      monthlyUsed: nextUsed,
      monthlyLimit: card.monthlyLimit,
      singleLimit: card.singleLimit,
    });
    if (auditRes.published && auditRes.summary) {
      auditTriggered = true;
      const fin = loadAccountFinanceHot(holderHot.id);
      const nextEvents = [
        { kind: "subcard_audit" as const, date: nowIso.slice(0, 10), fact: auditRes.summary.slice(0, 55) },
        ...fin.recentEvents.filter(e => e.fact !== auditRes.summary?.slice(0, 55)),
      ].slice(0, 4);
      saveAccountFinanceHot({ ...fin, recentEvents: nextEvents });
    }
  }

  return { ok: true, entry: ledgerEntry, cashAfter: holderHot.cash, auditTriggered };
}

// 注册副卡兜底支付钩子给 pay() 使用（严格校验副卡归属与多用户隔离）
registerSubCardFallbackPayHook(params => {
  const actorHot = loadAccountHot(params.actorAccountId);
  if (!actorHot) return { ok: false, error: "账户不存在。" };
  const holderKey = actorHot.ownerKind === "character" ? actorHot.id.replace(/^char:/, "") : actorHot.id;

  // 1) 若显式指定了副卡 ID，则只校验并扣该张副卡
  if (params.subCardId) {
    if (params.subCardOwnerAccountId?.startsWith("npc:")) {
      return payByNpcSubCard(actorHot.id, params.subCardId, {
        amount: params.amount,
        title: params.title,
        category: params.category,
        giftName: params.giftName,
      });
    }
    const heldList = listSubCardsHeldBy(holderKey, { activeUserAccountId: params.activeUserAccountId ?? null });
    const target = heldList.find(
      v =>
        v.card.id === params.subCardId
        && (!params.subCardOwnerAccountId || resolveStorageAccountId(v.ownerAccountId) === resolveStorageAccountId(params.subCardOwnerAccountId)),
    );
    if (target) {
      return payByCard(target.ownerAccountId, target.card.id, {
        amount: params.amount,
        title: params.title,
        category: params.category,
        giftName: params.giftName,
        activeUserAccountId: params.activeUserAccountId,
      });
    }
    const npcCard = listNpcQuotaPoolCardsForHolder(actorHot.id).find(c => c.id === params.subCardId);
    if (npcCard) {
      return payByNpcSubCard(actorHot.id, npcCard.id, {
        amount: params.amount,
        title: params.title,
        category: params.category,
        giftName: params.giftName,
      });
    }
    return { ok: false, error: "未找到有权限使用的指定副卡。" };
  }

  // 2) 未指定具体副卡时：覆盖全部 3 类合法副卡来源（用户 U 副卡、其他角色副卡、NPC 额度卡）
  const effectiveScopeUser = params.activeUserAccountId
    ?? (actorHot.ownerKind === "character"
      ? (() => {
          const boundUid = resolveStrictCharacterBoundUserId(holderKey, "chat");
          return boundUid ? resolveEffectiveUserAccountId(boundUid) : undefined;
        })()
      : undefined);

  const npcCandidates = listNpcQuotaPoolCardsForHolder(actorHot.id)
    .filter(c => c.status === "active" && c.singleLimit >= params.amount && c.monthlyLimit - c.monthlyUsed >= params.amount)
    .sort((a, b) => (b.monthlyLimit - b.monthlyUsed) - (a.monthlyLimit - a.monthlyUsed));

  const heldCandidates = listSubCardsHeldBy(holderKey, { activeUserAccountId: effectiveScopeUser ?? null })
    .filter(v => v.card.status === "active" && v.card.singleLimit >= params.amount && v.remainingMonthly >= params.amount)
    .sort((a, b) => b.remainingMonthly - a.remainingMonthly);

  // 主动选用模式（preferActiveChoice）：在用户 U 副卡、其他角色副卡、NPC 额度卡之间按确定性轮换/优选，避免只刷某一类而忽略 U 副卡
  type UnifiedSubCardCandidate =
    | { kind: "account"; ownerAccountId: string; cardId: string; remaining: number }
    | { kind: "npc"; cardId: string; remaining: number };
  const allCandidates: UnifiedSubCardCandidate[] = [
    ...heldCandidates.map(hc => ({
      kind: "account" as const,
      ownerAccountId: hc.ownerAccountId,
      cardId: hc.card.id,
      remaining: hc.remainingMonthly,
    })),
    ...npcCandidates.map(nc => ({
      kind: "npc" as const,
      cardId: nc.id,
      remaining: Math.max(0, nc.monthlyLimit - nc.monthlyUsed),
    })),
  ];

  if (params.preferActiveChoice && allCandidates.length > 1) {
    const startIdx = seededInt(
      `sub_pick:${actorHot.id}:${params.amount}:${(params.title || "").slice(0, 12)}:${new Date().toISOString().slice(0, 13)}`,
      0,
      allCandidates.length - 1,
    );
    const rotated = [...allCandidates.slice(startIdx), ...allCandidates.slice(0, startIdx)];
    for (const cand of rotated) {
      const res = cand.kind === "npc"
        ? payByNpcSubCard(actorHot.id, cand.cardId, {
            amount: params.amount,
            title: params.title,
            category: params.category,
            giftName: params.giftName,
          })
        : payByCard(cand.ownerAccountId, cand.cardId, {
            amount: params.amount,
            title: params.title,
            category: params.category,
            giftName: params.giftName,
            activeUserAccountId: effectiveScopeUser,
          });
      if (res.ok) return res;
    }
    return { ok: false, error: "没有可用且额度充足的副卡。" };
  }

  for (const nc of npcCandidates) {
    const res = payByNpcSubCard(actorHot.id, nc.id, {
      amount: params.amount,
      title: params.title,
      category: params.category,
      giftName: params.giftName,
    });
    if (res.ok) return res;
  }

  for (const hc of heldCandidates) {
    const res = payByCard(hc.ownerAccountId, hc.card.id, {
      amount: params.amount,
      title: params.title,
      category: params.category,
      giftName: params.giftName,
      activeUserAccountId: effectiveScopeUser,
    });
    if (res.ok) return res;
  }

  return { ok: false, error: "没有可用且额度充足的副卡。" };
});

// ── AI 向 user 发起的收款/代付待确认请求（红线：绝不直接扣 user 钱） ─────────────────────────────

export function createUserPaymentRequest(params: {
  requesterAccountId: string;
  amount: number;
  kind: UserPaymentRequest["kind"];
  title: string;
  note?: string;
  targetUserAccountId?: string;
}): { ok: boolean; request?: UserPaymentRequest; error?: string } {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, error: "请求金额必须是正整数。" };

  const requesterHot = ensureAccountInitialized(params.requesterAccountId);
  const effectiveUserAcctId = resolveEffectiveUserAccountId(params.targetUserAccountId || undefined);
  const userHot = settleAccountLazily(effectiveUserAcctId);
  const nowIso = new Date().toISOString();
  const request: UserPaymentRequest = {
    id: generateAccountRecordId("pr"),
    requesterAccountId: requesterHot.id,
    requesterName: requesterHot.ownerName,
    amount,
    kind: params.kind,
    title: (params.title || "付款请求").trim().slice(0, 28),
    note: (params.note || "").trim().slice(0, 50),
    status: "pending",
    createdAt: nowIso,
  };

  saveAccountHot(
    { ...userHot, paymentRequests: [request, ...userHot.paymentRequests] },
    { immediate: true },
  );
  emitAccountNotice({
    accountId: effectiveUserAcctId,
    title: params.kind === "pay_for_me" ? "收到代付请求" : "收到收款请求",
    message: `${requesterHot.ownerName}请求你支付 ${formatCnyInt(amount)}（${request.title}），需你手动确认`,
    kind: "warning",
  });
  return { ok: true, request };
}

export function respondToPaymentRequest(
  requestId: string,
  accept: boolean,
  targetUserAccountId?: string,
): { ok: boolean; error?: string; userCashAfter?: number } {
  const effectiveUserAcctId = resolveEffectiveUserAccountId(targetUserAccountId || getActiveUserEntityId());
  const userHot = settleAccountLazily(effectiveUserAcctId);
  const req = userHot.paymentRequests.find(r => r.id === requestId);
  if (!req) return { ok: false, error: "未找到该待确认请求。" };
  if (req.status !== "pending") return { ok: false, error: "该请求已处理。" };

  const nowIso = new Date().toISOString();
  if (!accept) {
    saveAccountHot(
      {
        ...userHot,
        paymentRequests: userHot.paymentRequests.map(r =>
          r.id === requestId ? { ...r, status: "declined", resolvedAt: nowIso } : r,
        ),
      },
      { immediate: true },
    );
    return { ok: true, userCashAfter: userHot.cash };
  }

  if (userHot.cash < req.amount) {
    return { ok: false, error: `你的现金余额不足（当前 ${formatCnyInt(userHot.cash)}）。` };
  }

  const outEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("pr"),
    t: nowIso,
    d: "out",
    a: req.amount,
    c: req.kind === "pay_for_me" ? "代付" : "转账",
    n: `${req.kind === "pay_for_me" ? "帮" : "付给"}${req.requesterName}·${req.title}`,
    src: "transfer",
  };
  const savedUser = saveAccountHot(
    {
      ...userHot,
      cash: userHot.cash - req.amount,
      ledger: [outEntry, ...userHot.ledger],
      paymentRequests: userHot.paymentRequests.map(r =>
        r.id === requestId ? { ...r, status: "paid", resolvedAt: nowIso } : r,
      ),
    },
    { immediate: true },
  );

  // collect 类型（char 向 user 收钱）守恒入 char 账户；pay_for_me 为替对方买单（对外商户支出）
  if (req.kind === "collect" && resolveStorageAccountId(req.requesterAccountId) !== resolveStorageAccountId(userHot.id)) {
    const reqHot = settleAccountLazily(req.requesterAccountId);
    const inEntry: AccountLedgerEntry = {
      id: generateAccountRecordId("pr"),
      t: nowIso,
      d: "in",
      a: req.amount,
      c: "收款",
      n: `${userHot.ownerName}付款·${req.title}`,
      src: "transfer",
    };
    saveAccountHot(
      {
        ...reqHot,
        cash: reqHot.cash + req.amount,
        ledger: [inEntry, ...reqHot.ledger],
      },
      { immediate: true },
    );
  }

  return { ok: true, userCashAfter: savedUser.cash };
}

// ── AI 提议总校验器（代码严格把关：金额正整数、char 现金够、单笔≤比例、日额上限、不合理纯剧情不动钱） ──

export type AiMoneyProposal =
  | {
      kind: "spend";
      charAccountId: string;
      targetUserAccountId?: string;
      amount: number;
      title: string;
      category?: string;
      paymentMethod?: "auto" | "wallet" | "bank_card" | "subcard";
      paymentHint?: string;
    }
  | {
      kind: "transfer_to_user";
      charAccountId: string;
      targetUserAccountId?: string;
      amount: number;
      note?: string;
      messageId?: string;
    }
  | {
      kind: "red_packet_to_user";
      charAccountId: string;
      targetUserAccountId?: string;
      amount: number;
      note?: string;
      messageId?: string;
    }
  | {
      kind: "gift_to_user";
      charAccountId: string;
      targetUserAccountId?: string;
      amount: number;
      giftName: string;
      note?: string;
      messageId?: string;
    }
  | {
      kind: "propose_subcard_to_user";
      charAccountId: string;
      targetUserAccountId?: string;
      monthlyLimit: number;
      singleLimit: number;
      note?: string;
    }
  | {
      kind: "request_user_payment";
      charAccountId: string;
      targetUserAccountId?: string;
      amount: number;
      requestKind: UserPaymentRequest["kind"];
      title: string;
      note?: string;
    }
  | {
      kind: "bank_deposit";
      charAccountId: string;
      amount: number;
    }
  | {
      kind: "bank_withdraw";
      charAccountId: string;
      amount: number;
    }
  | {
      kind: "propose_iou";
      charAccountId: string;
      targetUserAccountId?: string;
      /** "char_lends" = 角色借钱给用户；"char_borrows" = 角色向用户借钱 */
      direction: "char_lends" | "char_borrows";
      amount: number;
      termDays?: number;
      annualRate?: number;
      note?: string;
      messageId?: string;
    }
  | {
      kind: "respond_iou";
      charAccountId: string;
      accept: boolean;
      proposalId?: string;
    }
  | {
      kind: "forgive_iou";
      charAccountId: string;
      contractId?: string;
    }
  | {
      kind: "stock_buy";
      charAccountId: string;
      code: string;
      shares: number;
    }
  | {
      kind: "stock_sell";
      charAccountId: string;
      code: string;
      shares: number;
    }
  | {
      kind: "company_reduce_stake";
      charAccountId: string;
      companyNameOrId: string;
      reduceRatio: number;
    };

export type AiProposalValidationResult = {
  applied: boolean;
  treatedAsStoryOnly: boolean;
  reason?: string;
  tx?: UnifiedTransaction;
  proposal?: SubCardProposal;
  request?: UserPaymentRequest;
  iouProposal?: IouProposal;
  iouContract?: FinanceContract;
};

function resolveCharPaymentHint(
  charAccountId: string,
  paymentMethod?: "auto" | "wallet" | "bank_card" | "subcard",
  paymentHint?: string,
  activeUserAccountId?: string | null,
): {
  paymentMethod: "auto" | "wallet" | "bank_card" | "subcard";
  bankCardId?: string;
  subCardOwnerAccountId?: string;
  subCardId?: string;
} {
  const hint = (paymentHint || "").trim();
  let method: "auto" | "wallet" | "bank_card" | "subcard" = paymentMethod || "auto";
  if (method === "auto" && hint) {
    if (/副卡|亲情卡|家族卡|公务副卡/.test(hint)) method = "subcard";
    else if (/银行卡|储蓄卡|日常卡|黑卡|白金卡|刷卡|卡里/.test(hint)) method = "bank_card";
    else if (/零钱|钱包|现金/.test(hint)) method = "wallet";
  }

  if (method === "bank_card" && hint) {
    const fin = loadAccountFinanceHot(charAccountId);
    const spendable = listSpendableBankCards(fin);
    const matched = spendable.find(
      c =>
        c.id === hint
        || c.cardNumber.endsWith(hint)
        || (c.alias && hint.includes(c.alias))
        || hint.includes(c.cardLabel)
        || (c.purpose === "daily" && /日常/.test(hint))
        || (c.purpose === "savings" && /储蓄/.test(hint))
        || (c.purpose === "corporate" && /公务|对公/.test(hint)),
    );
    if (matched) return { paymentMethod: "bank_card", bankCardId: matched.id };
  }

  if (method === "subcard" && hint) {
    const snap = getSpendableAssetsSnapshot(charAccountId, activeUserAccountId);
    const matched = snap.subCards.find(
      s => s.cardId === hint || hint.includes(s.ownerName) || s.ownerName.includes(hint),
    );
    if (matched) {
      return {
        paymentMethod: "subcard",
        subCardOwnerAccountId: matched.ownerAccountId,
        subCardId: matched.cardId,
      };
    }
  }

  return { paymentMethod: method };
}

function checkCharAiProposalLimits(
  hot: AccountHotState,
  amount: number,
  todayIso: string,
  options?: {
    allowBankCard?: boolean;
    allowSubCard?: boolean;
    activeUserAccountId?: string | null;
  },
): { ok: boolean; reason?: string; spendableBase?: number } {
  if (amount <= 0) return { ok: false, reason: "金额不是正整数" };

  const allowBank = options?.allowBankCard !== false;
  const allowSub = Boolean(options?.allowSubCard);
  const snap = getSpendableAssetsSnapshot(hot.id, options?.activeUserAccountId ?? null);
  const availableFund = hot.cash
    + (allowBank ? snap.bankTotal : 0)
    + (allowSub ? snap.subCardTotal : 0);

  if (availableFund < amount) {
    return { ok: false, reason: "角色当前可用资金（零钱/银行卡/副卡）不足" };
  }

  const singleRatio = Math.min(1, Math.max(0.05, hot.settings.aiMaxSingleRatio || 0.2));
  const dailyRatio = Math.min(1, Math.max(singleRatio, hot.settings.aiDailyCapRatio || 0.4));

  const maxSingle = Math.max(100, Math.floor(availableFund * singleRatio));
  if (amount > maxSingle) {
    return { ok: false, reason: `单笔超过当前可用资金 ${Math.round(singleRatio * 100)}% 上限` };
  }

  const usedToday = hot.aiDailyProposal.date === todayIso ? hot.aiDailyProposal.total : 0;
  const dayStartEstimate = availableFund + usedToday;
  const dailyCap = Math.max(200, Math.floor(dayStartEstimate * dailyRatio));
  if (usedToday + amount > dailyCap) {
    return { ok: false, reason: `超出每日提议总额上限` };
  }
  return { ok: true, spendableBase: availableFund };
}

function recordAiDailyProposalUsage(accountId: string, amount: number, todayIso: string): void {
  const hot = loadAccountHot(accountId);
  if (!hot) return;
  const usedToday = hot.aiDailyProposal.date === todayIso ? hot.aiDailyProposal.total : 0;
  saveAccountHot({
    ...hot,
    aiDailyProposal: { date: todayIso, total: usedToday + amount },
  });
}

/**
 * 唯一入口：校验并执行 AI 在聊天中提议的资金动作。
 * - 任何不合理提议直接视为纯剧情，返回 treatedAsStoryOnly=true，不动任何资金；
 * - 涉及 user 扣款或副卡授权的，一律只生成待确认请求/提议，绝不直接扣 user 现金。
 */
export function validateAndApplyAiProposal(proposal: AiMoneyProposal): AiProposalValidationResult {
  const parsed = parseAccountId(proposal.charAccountId);
  if (parsed.kind !== "character") {
    return { applied: false, treatedAsStoryOnly: true, reason: "AI 提议不能直接修改 user 账户" };
  }

  const todayIso = formatIsoDate(new Date());
  const charHot = settleAccountLazily(proposal.charAccountId);

  if (proposal.kind === "request_user_payment") {
    const amount = toPositiveInt(proposal.amount);
    if (amount <= 0 || amount > 10_000_000) {
      return { applied: false, treatedAsStoryOnly: true, reason: "收款请求金额不合理" };
    }
    const created = createUserPaymentRequest({
      requesterAccountId: charHot.id,
      amount,
      kind: proposal.requestKind,
      title: proposal.title,
      note: proposal.note,
      targetUserAccountId: proposal.targetUserAccountId,
    });
    return created.ok
      ? { applied: true, treatedAsStoryOnly: false, request: created.request }
      : { applied: false, treatedAsStoryOnly: true, reason: created.error };
  }

  if (proposal.kind === "propose_subcard_to_user") {
    const monthlyLimit = toPositiveInt(proposal.monthlyLimit);
    const singleLimit = Math.min(monthlyLimit, toPositiveInt(proposal.singleLimit || Math.round(monthlyLimit * 0.4)));
    // 副卡月额上限结合角色零钱、非私房银行卡活期与月均支出合理量级（严禁把私房卡计入）
    const charFin = loadAccountFinanceHot(charHot.id);
    const spendableBank = computeSpendableBankDemandTotal(charFin);
    const ceiling = Math.max(charHot.cash + spendableBank, charHot.estMonthlySpend * 2, 1000);
    if (monthlyLimit <= 0 || monthlyLimit > ceiling) {
      return { applied: false, treatedAsStoryOnly: true, reason: "副卡提议额度超出角色财务量级" };
    }
    const targetUserEntity = proposal.targetUserAccountId || getActiveUserEntityId();
    const targetUserAcctId = resolveEffectiveUserAccountId(targetUserEntity);
    const userHot = ensureAccountInitialized(targetUserAcctId);
    const res = proposeSubCard({
      ownerAccountId: charHot.id,
      holderType: "user",
      holderId: targetUserEntity || targetUserAcctId,
      holderName: userHot.ownerName,
      monthlyLimit,
      singleLimit,
      note: proposal.note,
    });
    return res.ok
      ? { applied: true, treatedAsStoryOnly: false, proposal: res.proposal }
      : { applied: false, treatedAsStoryOnly: true, reason: res.error };
  }

  // ── 金融系统提议分支（存取、借条、买卖股票、减持股权） ──
  if (proposal.kind === "bank_deposit") {
    const depAmt = toPositiveInt(proposal.amount);
    const lim = checkCharAiProposalLimits(charHot, depAmt, todayIso, { allowBankCard: false, allowSubCard: false });
    if (!lim.ok) return { applied: false, treatedAsStoryOnly: true, reason: lim.reason };
    const res = depositToDemand({ accountId: charHot.id, amount: depAmt, note: "角色剧情存入活期" });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    recordAiDailyProposalUsage(charHot.id, depAmt, todayIso);
    return { applied: true, treatedAsStoryOnly: false };
  }

  if (proposal.kind === "bank_withdraw") {
    const wdAmt = toPositiveInt(proposal.amount);
    if (wdAmt <= 0) return { applied: false, treatedAsStoryOnly: true, reason: "取款金额不合法" };
    const res = withdrawFromDemand({
      accountId: charHot.id,
      amount: wdAmt,
      skipPasswordCheck: true,
      note: "角色剧情支取活期",
    });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    return { applied: true, treatedAsStoryOnly: false };
  }

  if (proposal.kind === "propose_iou") {
    const iouAmt = toPositiveInt(proposal.amount);
    if (iouAmt <= 0) return { applied: false, treatedAsStoryOnly: true, reason: "借条金额不合法" };
    const targetUserAcctId = resolveEffectiveUserAccountId(proposal.targetUserAccountId || getActiveUserEntityId());
    if (proposal.direction === "char_lends") {
      const lim = checkCharAiProposalLimits(charHot, iouAmt, todayIso);
      if (!lim.ok) return { applied: false, treatedAsStoryOnly: true, reason: lim.reason };
      const res = proposeIou({
        proposerAccountId: charHot.id,
        lenderAccountId: charHot.id,
        borrowerAccountId: targetUserAcctId,
        principal: iouAmt,
        annualRate: proposal.annualRate ?? 0,
        termDays: proposal.termDays ?? 30,
        note: proposal.note,
        messageId: proposal.messageId,
        autoConfirmIfCharLender: false,
      });
      if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
      recordAiDailyProposalUsage(charHot.id, iouAmt, todayIso);
      return { applied: true, treatedAsStoryOnly: false, iouProposal: res.proposal, iouContract: res.contract };
    } else {
      const res = proposeIou({
        proposerAccountId: charHot.id,
        lenderAccountId: targetUserAcctId,
        borrowerAccountId: charHot.id,
        principal: iouAmt,
        annualRate: proposal.annualRate ?? 0,
        termDays: proposal.termDays ?? 30,
        note: proposal.note,
        messageId: proposal.messageId,
      });
      if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
      return { applied: true, treatedAsStoryOnly: false, iouProposal: res.proposal };
    }
  }

  if (proposal.kind === "respond_iou") {
    const charFin = loadAccountFinanceHot(charHot.id);
    const pending = proposal.proposalId
      ? charFin.iouProposals.find(p => p.id === proposal.proposalId && p.status === "pending")
      : charFin.iouProposals.find(p => p.status === "pending");
    if (!pending) {
      return { applied: false, treatedAsStoryOnly: true, reason: "没有待确认的借条提议" };
    }
    if (proposal.accept && pending.lenderAccountId === charHot.id) {
      const lim = checkCharAiProposalLimits(charHot, pending.principal, todayIso);
      if (!lim.ok) return { applied: false, treatedAsStoryOnly: true, reason: lim.reason };
    }
    if (proposal.accept && parseAccountId(pending.lenderAccountId).kind === "user") {
      return { applied: false, treatedAsStoryOnly: true, reason: "用户出借须由用户本人点击确认" };
    }
    const res = confirmIouProposal({
      proposalId: pending.id,
      actorAccountId: charHot.id,
      accept: proposal.accept,
    });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    if (proposal.accept && pending.lenderAccountId === charHot.id) {
      recordAiDailyProposalUsage(charHot.id, pending.principal, todayIso);
    }
    return { applied: true, treatedAsStoryOnly: false, iouContract: res.contract, iouProposal: res.proposal };
  }

  if (proposal.kind === "forgive_iou") {
    const charFin = loadAccountFinanceHot(charHot.id);
    const targetCt = proposal.contractId
      ? charFin.contracts.find(c => c.id === proposal.contractId)
      : charFin.contracts.find(
          c => c.kind === "iou" && c.direction === "lend" && (c.status === "active" || c.status === "overdue"),
        );
    if (!targetCt) return { applied: false, treatedAsStoryOnly: true, reason: "没有可免除的出借借条" };
    const res = forgiveIouContract({ lenderAccountId: charHot.id, contractId: targetCt.id });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    return { applied: true, treatedAsStoryOnly: false };
  }

  if (proposal.kind === "stock_buy") {
    const shares = toPositiveInt(proposal.shares);
    if (shares <= 0) return { applied: false, treatedAsStoryOnly: true, reason: "买入股数非正整数" };
    const code = proposal.code.trim().toUpperCase();
    const est = estimateStockTrade(code, "buy", shares);
    if (!est.ok) return { applied: false, treatedAsStoryOnly: true, reason: est.error };
    const lim = checkCharAiProposalLimits(charHot, est.netCashImpact, todayIso);
    if (!lim.ok) return { applied: false, treatedAsStoryOnly: true, reason: lim.reason };
    const res = buyStock(charHot.id, code, shares);
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    recordAiDailyProposalUsage(charHot.id, res.cost || est.netCashImpact, todayIso);
    return { applied: true, treatedAsStoryOnly: false };
  }

  if (proposal.kind === "stock_sell") {
    const shares = toPositiveInt(proposal.shares);
    if (shares <= 0) return { applied: false, treatedAsStoryOnly: true, reason: "卖出股数非正整数" };
    const res = sellStock(charHot.id, proposal.code.trim().toUpperCase(), shares);
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    return { applied: true, treatedAsStoryOnly: false };
  }

  if (proposal.kind === "company_reduce_stake") {
    const registry = loadCompanyRegistry();
    const co = registry.companies.find(
      c => c.ownerId === charHot.id && (c.id === proposal.companyNameOrId || c.name.includes(proposal.companyNameOrId)),
    );
    if (!co) return { applied: false, treatedAsStoryOnly: true, reason: "未找到角色名下该公司" };
    const res = reduceOwnerCompanyStake({
      accountId: charHot.id,
      companyId: co.id,
      reduceRatio: proposal.reduceRatio,
    });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    return { applied: true, treatedAsStoryOnly: false };
  }

  // ── 常规现金花销与转账红包礼物提议（支持多用户隔离 + 大额转账自动路由日常/普通活期卡） ──
  const amount = toPositiveInt(proposal.amount);
  const explicitTarget = "targetUserAccountId" in proposal ? proposal.targetUserAccountId : undefined;
  const charBoundUserId = parsed.characterId ? resolveStrictCharacterBoundUserId(parsed.characterId, "chat") : null;
  const targetUserAcctId = resolveEffectiveUserAccountId(explicitTarget || charBoundUserId || getActiveUserEntityId()) || USER_ACCOUNT_ID;

  if (proposal.kind === "transfer_to_user") {
    const largeThreshold = loadFinanceGlobalSettings().largeTransferThreshold || 5000;
    const isLargeTransfer = amount > largeThreshold;
    if (isLargeTransfer) {
      const charFin = loadAccountFinanceHot(charHot.id);
      const spendableBank = computeSpendableBankDemandTotal(charFin);
      const singleRatio = Math.min(1, Math.max(0.05, charHot.settings.aiMaxSingleRatio || 0.2));
      const maxBankSingle = Math.max(largeThreshold, Math.floor((charHot.cash + spendableBank) * singleRatio));
      if (amount <= 0 || amount > maxBankSingle) {
        return { applied: false, treatedAsStoryOnly: true, reason: "大额转账超过角色单笔资金上限" };
      }
      // 角色大额转账自动路由日常卡/普通活期卡（绝不动私房卡，余额不足直接拒绝，不凭空生钱）
      const res = sendTransfer({
        fromAccountId: charHot.id,
        toAccountId: targetUserAcctId,
        amount,
        note: proposal.note,
        messageId: proposal.messageId,
        requireAcceptance: true,
        fundingSource: "bank_card",
        allowPrivateStash: false,
        skipPasswordCheck: true,
      });
      if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
      recordAiDailyProposalUsage(charHot.id, amount, todayIso);
      return { applied: true, treatedAsStoryOnly: false, tx: res.tx };
    }
    const check = checkCharAiProposalLimits(charHot, amount, todayIso, {
      allowBankCard: true,
      allowSubCard: false,
      activeUserAccountId: targetUserAcctId,
    });
    if (!check.ok) {
      return { applied: false, treatedAsStoryOnly: true, reason: check.reason };
    }
    const res = sendTransfer({
      fromAccountId: charHot.id,
      toAccountId: targetUserAcctId,
      amount,
      note: proposal.note,
      messageId: proposal.messageId,
      requireAcceptance: true,
      fundingSource: charHot.cash >= amount ? "wallet" : "bank_card",
      allowPrivateStash: false,
      skipPasswordCheck: true,
    });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    recordAiDailyProposalUsage(charHot.id, amount, todayIso);
    return { applied: true, treatedAsStoryOnly: false, tx: res.tx };
  }

  if (proposal.kind === "spend") {
    const check = checkCharAiProposalLimits(charHot, amount, todayIso, {
      allowBankCard: true,
      allowSubCard: true,
      activeUserAccountId: targetUserAcctId,
    });
    if (!check.ok) {
      return { applied: false, treatedAsStoryOnly: true, reason: check.reason };
    }
    const resolvedPay = resolveCharPaymentHint(
      charHot.id,
      proposal.paymentMethod,
      proposal.paymentHint,
      targetUserAcctId,
    );
    const payRes = pay(charHot.id, {
      amount,
      title: (proposal.title || "日常花销").trim().slice(0, 28),
      category: proposal.category || "剧情消费",
      source: "ai_proposal",
      paymentMethod: resolvedPay.paymentMethod,
      bankCardId: resolvedPay.bankCardId,
      subCardOwnerAccountId: resolvedPay.subCardOwnerAccountId,
      subCardId: resolvedPay.subCardId,
      activeUserAccountId: targetUserAcctId,
    });
    if (!payRes.ok) {
      return { applied: false, treatedAsStoryOnly: true, reason: payRes.error || "支付扣款失败" };
    }
    recordAiDailyProposalUsage(charHot.id, amount, todayIso);
    return { applied: true, treatedAsStoryOnly: false };
  }

  const check = checkCharAiProposalLimits(charHot, amount, todayIso, {
    allowBankCard: true,
    allowSubCard: false,
    activeUserAccountId: targetUserAcctId,
  });
  if (!check.ok) {
    return { applied: false, treatedAsStoryOnly: true, reason: check.reason };
  }

  if (proposal.kind === "red_packet_to_user") {
    const res = sendRedPacket({
      fromAccountId: charHot.id,
      toAccountId: targetUserAcctId,
      amount,
      note: proposal.note,
      messageId: proposal.messageId,
      fundingSource: charHot.cash >= amount ? "wallet" : "bank_card",
      allowPrivateStash: false,
      skipPasswordCheck: true,
    });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    recordAiDailyProposalUsage(charHot.id, amount, todayIso);
    return { applied: true, treatedAsStoryOnly: false, tx: res.tx };
  }

  if (proposal.kind === "gift_to_user") {
    const res = sendGift({
      fromAccountId: charHot.id,
      toAccountId: targetUserAcctId,
      amount,
      giftName: proposal.giftName,
      note: proposal.note,
      messageId: proposal.messageId,
      requireAcceptance: true,
      fundingSource: charHot.cash >= amount ? "wallet" : "bank_card",
    });
    if (!res.ok) return { applied: false, treatedAsStoryOnly: true, reason: res.error };
    recordAiDailyProposalUsage(charHot.id, amount, todayIso);
    return { applied: true, treatedAsStoryOnly: false, tx: res.tx };
  }

  return { applied: false, treatedAsStoryOnly: true, reason: "未知提议类型" };
}

// ── 查看权限与密码锁定门禁（绝不向提示词暴露密码） ─────────────────────────────

export type AccountAccessStatus = {
  requiresPassword: boolean;
  isLocked: boolean;
  lockRemainingSec: number;
  isUnlocked: boolean;
  unlockedRemainingSec: number;
  failedAttempts: number;
  maxAttempts: number;
  /** 用户本人是否开启了“免密码进入”（仅对用户本人打开自己钱包生效，角色反查手机时仍需密码） */
  userSelfPasswordFree?: boolean;
};

export function getAccountAccessStatus(
  accountId: string,
  nowMs: number = Date.now(),
  options?: { isReverseInspection?: boolean },
): AccountAccessStatus {
  const hot = ensureAccountInitialized(accountId);
  const cold = loadAccountProfileCold(accountId);
  const isUserAccount = parseAccountId(accountId).kind === "user";
  const hasPwd = Boolean(cold?.password && cold.password.trim());
  const userSelfFree = isUserAccount && Boolean(cold?.userSelfPasswordFree);

  if (!hasPwd) {
    return {
      requiresPassword: false,
      isLocked: false,
      lockRemainingSec: 0,
      isUnlocked: true,
      unlockedRemainingSec: 0,
      failedAttempts: 0,
      maxAttempts: PASSWORD_MAX_FAILS,
      userSelfPasswordFree: userSelfFree,
    };
  }

  const lockUntilMs = hot.lockUntil ? Date.parse(hot.lockUntil) : 0;
  const isLocked = Number.isFinite(lockUntilMs) && lockUntilMs > nowMs;
  const lockRemainingSec = isLocked ? Math.ceil((lockUntilMs - nowMs) / 1000) : 0;

  // 若是用户自己的钱包、非角色反查手机模式，且开启了“免密码进入”，则用户自己进入直接免密放行
  if (isUserAccount && !options?.isReverseInspection && userSelfFree && !isLocked) {
    return {
      requiresPassword: true,
      isLocked: false,
      lockRemainingSec: 0,
      isUnlocked: true,
      unlockedRemainingSec: 9999,
      failedAttempts: hot.failedAttempts || 0,
      maxAttempts: PASSWORD_MAX_FAILS,
      userSelfPasswordFree: true,
    };
  }

  const unlockedUntilMs = hot.unlockedUntil ? Date.parse(hot.unlockedUntil) : 0;
  const isUnlocked =
    !options?.isReverseInspection && !isLocked && Number.isFinite(unlockedUntilMs) && unlockedUntilMs > nowMs;
  const unlockedRemainingSec = isUnlocked ? Math.ceil((unlockedUntilMs - nowMs) / 1000) : 0;

  return {
    requiresPassword: true,
    isLocked,
    lockRemainingSec,
    isUnlocked,
    unlockedRemainingSec,
    failedAttempts: isLocked ? PASSWORD_MAX_FAILS : hot.failedAttempts || 0,
    maxAttempts: PASSWORD_MAX_FAILS,
    userSelfPasswordFree: userSelfFree,
  };
}

export function setUserSelfPasswordFree(enabled: boolean, targetUserAccountId?: string): { ok: boolean } {
  const effectiveAcctId = resolveEffectiveUserAccountId(targetUserAccountId || getActiveUserEntityId());
  ensureAccountInitialized(effectiveAcctId);
  const cold = loadAccountProfileCold(effectiveAcctId);
  if (!cold) return { ok: false };
  saveAccountProfileCold({
    ...cold,
    userSelfPasswordFree: enabled,
  });
  return { ok: true };
}

export function verifyAccountPassword(
  accountId: string,
  inputPassword: string,
  actorName = "用户",
): { ok: boolean; status: AccountAccessStatus; error?: string } {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const hot = ensureAccountInitialized(accountId);
  const cold = loadAccountProfileCold(accountId);
  const currentStatus = getAccountAccessStatus(accountId, nowMs);

  if (!currentStatus.requiresPassword) {
    return { ok: true, status: currentStatus };
  }
  if (currentStatus.isLocked) {
    const mins = Math.max(1, Math.ceil(currentStatus.lockRemainingSec / 60));
    return { ok: false, status: currentStatus, error: `密码连续错误次数过多，已锁定（约 ${mins} 分钟后重试）。` };
  }

  const expected = (cold?.password || "").trim();
  const normalizedInput = inputPassword.trim();
  const matched = Boolean(expected) && normalizedInput === expected;
  const nextLogs = [{ t: nowIso, ok: matched, by: actorName.slice(0, 12) }, ...hot.accessLogs].slice(0, ACCOUNT_MAX_ACCESS_LOGS);

  if (matched) {
    const unlockedUntil = new Date(nowMs + PASSWORD_UNLOCK_WINDOW_MS).toISOString();
    saveAccountHot(
      {
        ...hot,
        failedAttempts: 0,
        lockUntil: undefined,
        unlockedUntil,
        accessLogs: nextLogs,
      },
      { immediate: true },
    );
    return { ok: true, status: getAccountAccessStatus(accountId, nowMs) };
  }

  const nextFails = (hot.failedAttempts || 0) + 1;
  const lockedNow = nextFails >= PASSWORD_MAX_FAILS;
  const lockUntil = lockedNow ? new Date(nowMs + PASSWORD_LOCK_MS).toISOString() : undefined;

  saveAccountHot(
    {
      ...hot,
      failedAttempts: lockedNow ? 0 : nextFails,
      lockUntil,
      unlockedUntil: undefined,
      accessLogs: nextLogs,
    },
    { immediate: true },
  );

  const nextStatus = getAccountAccessStatus(accountId, nowMs);
  if (lockedNow) {
    emitAccountNotice({
      accountId,
      title: "钱包查看被锁定",
      message: `${hot.ownerName}的钱包连续输错 ${PASSWORD_MAX_FAILS} 次密码，已暂时锁定 10 分钟`,
      kind: "warning",
    });
    return { ok: false, status: nextStatus, error: `连续输错 ${PASSWORD_MAX_FAILS} 次，已锁定 10 分钟。` };
  }

  const left = PASSWORD_MAX_FAILS - nextFails;
  return { ok: false, status: nextStatus, error: `密码错误，还可尝试 ${left} 次。` };
}

export function setAccountPassword(
  accountId: string,
  newPassword: string,
  passwordHint?: string,
): { ok: boolean; error?: string } {
  const cleaned = newPassword.replace(/\s+/g, "");
  if (cleaned && !/^\d{4,6}$/.test(cleaned)) {
    return { ok: false, error: "密码需为 4~6 位数字（留空可取消密码）。" };
  }
  const hot = ensureAccountInitialized(accountId);
  const cold = loadAccountProfileCold(accountId);
  if (!cold) return { ok: false, error: "账户画像不存在。" };

  saveAccountProfileCold({
    ...cold,
    password: cleaned || undefined,
    passwordHint: cleaned ? (passwordHint ?? cold.passwordHint ?? "").trim().slice(0, 80) || undefined : undefined,
  });
  saveAccountHot(
    {
      ...hot,
      hasPassword: Boolean(cleaned),
      failedAttempts: 0,
      lockUntil: undefined,
      unlockedUntil: undefined,
    },
    { immediate: true },
  );
  return { ok: true };
}

export function lockAccountNow(accountId: string): void {
  const hot = loadAccountHot(accountId);
  if (!hot) return;
  saveAccountHot({ ...hot, unlockedUntil: undefined }, { immediate: true });
}
