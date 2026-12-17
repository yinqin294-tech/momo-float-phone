// lib/wallet-storage.ts
// 兼容适配层：将旧钱包余额读写、扣款、入账统一归口到真实账户系统（acct:user），并彻底移除旧银行卡功能

import {
  ACCOUNT_UPDATED_EVENT,
  formatCnyInt,
  resolveEffectiveUserAccountId,
  toPositiveInt,
} from "./account-storage";
import { earn, pay, settleAccountLazily } from "./account-settlement";
import { USER_ACCOUNT_ID, type AccountHotState } from "./account-types";
import { ACTIVE_USER_UPDATED_EVENT, getActiveUserEntityId } from "./chat-scope-storage";

function getActiveWalletAccountId(): string {
  return resolveEffectiveUserAccountId(getActiveUserEntityId()) || USER_ACCOUNT_ID;
}
import type {
  WalletCard,
  WalletPaymentInput,
  WalletPaymentResult,
  WalletState,
  WalletTransaction,
} from "./wallet-types";

export const WALLET_BALANCE_ACCOUNT_ID = "wallet_balance_account";
export const WALLET_UPDATED_EVENT = "wallet-state-updated";

function mapAccountHotToWalletState(hot: AccountHotState): WalletState {
  const transactions: WalletTransaction[] = hot.ledger.map(entry => {
    const signedAmount = entry.d === "in" ? entry.a : -entry.a;
    const kind: WalletTransaction["kind"] =
      entry.d === "in"
        ? entry.c.includes("退")
          ? "refund"
          : "transfer_in"
        : entry.src === "transfer" || entry.src === "red_packet"
          ? "transfer_out"
          : "payment";
    return {
      id: entry.id,
      cardId: WALLET_BALANCE_ACCOUNT_ID,
      accountType: "balance",
      title: entry.n,
      amount: signedAmount,
      kind,
      category: entry.c,
      createdAt: entry.t,
      detail: entry.card ? `${entry.card} · ${entry.n}` : entry.n,
      balanceAfter: hot.cash,
      ...(entry.txId ? { relatedOrderId: entry.txId } : {}),
    };
  });

  return {
    balance: hot.cash,
    cards: [],
    transactions,
    defaultCardId: "",
    updatedAt: hot.updatedAt,
  };
}

let bridgeInstalled = false;
function ensureAccountToWalletBridge(): void {
  if (bridgeInstalled || typeof window === "undefined") return;
  bridgeInstalled = true;
  window.addEventListener(ACCOUNT_UPDATED_EVENT, (event: Event) => {
    const detail = (event as CustomEvent<{ accountId?: string }>).detail;
    const activeAcctId = getActiveWalletAccountId();
    if (!detail?.accountId || detail.accountId === activeAcctId || detail.accountId === USER_ACCOUNT_ID) {
      const state = loadWalletState();
      window.dispatchEvent(new CustomEvent(WALLET_UPDATED_EVENT, { detail: state }));
    }
  });
  window.addEventListener(ACTIVE_USER_UPDATED_EVENT, () => {
    const state = loadWalletState();
    window.dispatchEvent(new CustomEvent(WALLET_UPDATED_EVENT, { detail: state }));
  });
}

export function createDefaultWalletState(): WalletState {
  return {
    balance: 0,
    cards: [],
    transactions: [],
    defaultCardId: "",
    updatedAt: new Date().toISOString(),
  };
}

export function loadWalletState(): WalletState {
  if (typeof window === "undefined") return createDefaultWalletState();
  ensureAccountToWalletBridge();
  const hot = settleAccountLazily(getActiveWalletAccountId());
  return mapAccountHotToWalletState(hot);
}

export function saveWalletState(state: WalletState): WalletState {
  // 真实账户系统的资金只能由受控业务接口改动，此处只返回最新真实状态
  if (typeof window === "undefined") return state;
  return loadWalletState();
}

export function formatWalletAmount(amount: number): string {
  return formatCnyInt(Math.round(Number.isFinite(amount) ? amount : 0));
}

export function getWalletBalance(state: WalletState): number {
  return Math.max(0, Math.round(Number.isFinite(state.balance) ? state.balance : 0));
}

export function getWalletTotalBalance(state: WalletState): number {
  return getWalletBalance(state);
}

// ── 旧银行卡功能已按要求移除（保留兼容空实现避免旧引用报错） ─────────────────────────────

export function createWalletCard(
  _input?: Partial<Pick<WalletCard, "title" | "bankLabel" | "maskedNumber" | "cardStyle" | "balance" | "note" | "accentLabel">>,
): WalletState {
  return loadWalletState();
}

export function deleteWalletCard(_cardId: string): { ok: boolean; state: WalletState; error?: string } {
  return { ok: false, state: loadWalletState(), error: "银行卡功能已下线，请使用真实账户系统与副卡。" };
}

export function setDefaultWalletCard(_cardId: string): WalletState {
  return loadWalletState();
}

export function transferCardToWalletBalance(
  _cardId: string,
  _amount: number,
): { ok: boolean; state: WalletState; transactions?: WalletTransaction[]; error?: string } {
  return { ok: false, state: loadWalletState(), error: "银行卡功能已下线。" };
}

export function transferWalletBalanceToCard(
  _cardId: string,
  _amount: number,
): { ok: boolean; state: WalletState; transactions?: WalletTransaction[]; error?: string } {
  return { ok: false, state: loadWalletState(), error: "银行卡功能已下线。" };
}

export function adjustWalletCardAccount(
  _cardId: string,
  _amount: number,
  _direction: "in" | "out",
): { ok: boolean; state: WalletState; transaction?: WalletTransaction; error?: string } {
  return { ok: false, state: loadWalletState(), error: "银行卡功能已下线。" };
}

// ── 统一归口到真实账户系统（acct:user）的收付款接口 ─────────────────────────────

export function creditWalletBalance(
  amount: number,
  title: string,
  detail: string,
  category = "入账",
): WalletPaymentResult {
  const safeAmount = toPositiveInt(amount);
  if (safeAmount <= 0) {
    return { ok: false, state: loadWalletState(), error: "入账金额必须是正整数。" };
  }
  const res = earn(getActiveWalletAccountId(), {
    amount: safeAmount,
    title: title || detail || "余额入账",
    category,
    source: "earn",
  });
  const state = loadWalletState();
  if (!res.ok || !res.entry) {
    return { ok: false, state, error: res.error ?? "入账失败。" };
  }
  const transaction: WalletTransaction = {
    id: res.entry.id,
    cardId: WALLET_BALANCE_ACCOUNT_ID,
    accountType: "balance",
    title: res.entry.n,
    amount: res.entry.a,
    kind: category.includes("退") ? "refund" : "transfer_in",
    category: res.entry.c,
    createdAt: res.entry.t,
    detail: detail || res.entry.n,
    balanceAfter: res.cashAfter ?? state.balance,
  };
  return { ok: true, state, transaction };
}

export function payWithWalletAccount(input: WalletPaymentInput): WalletPaymentResult {
  const safeAmount = toPositiveInt(input.amount);
  if (safeAmount <= 0) {
    return { ok: false, state: loadWalletState(), error: "付款金额必须是正整数。" };
  }
  const res = pay(getActiveWalletAccountId(), {
    amount: safeAmount,
    title: input.title || input.detail || "消费支出",
    category: input.category || "消费",
    source: "pay",
    txId: input.relatedOrderId,
  });
  const state = loadWalletState();
  if (!res.ok || !res.entry) {
    return { ok: false, state, error: res.error ?? "现金余额不足，无法完成付款。" };
  }
  const transaction: WalletTransaction = {
    id: res.entry.id,
    cardId: WALLET_BALANCE_ACCOUNT_ID,
    accountType: "balance",
    title: res.entry.n,
    amount: -res.entry.a,
    kind: "payment",
    category: res.entry.c,
    createdAt: res.entry.t,
    detail: input.detail || res.entry.n,
    balanceAfter: res.cashAfter ?? state.balance,
    relatedOrderId: input.relatedOrderId,
  };
  return { ok: true, state, transaction };
}

export function payWithWalletBalance(input: Omit<WalletPaymentInput, "accountId" | "cardId">): WalletPaymentResult {
  return payWithWalletAccount(input);
}

export function payWithWalletCard(input: WalletPaymentInput): WalletPaymentResult {
  return payWithWalletAccount(input);
}
