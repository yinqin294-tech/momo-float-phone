// lib/account-settlement.ts
// 惰性结算引擎（40天补算上限、周期跳跃、零碎周合并、三餐规则、阶层模板、意外开支、中国节日收入、月度汇总）

import { getRealCalendarDayContext } from "./calendar-china";
import { formatIsoDate, getWeekStartIso, parseIsoDate } from "./calendar-utils";
import { ensureAccountInitialized } from "./account-profile-engine";
import {
  ACCOUNT_MAX_MONTHLY_SUMMARIES,
  computeNonCashTotal,
  emitAccountNotice,
  formatCnyInt,
  generateAccountRecordId,
  getSpendableBankSummary,
  loadAccountHot,
  loadAccountProfileCold,
  resolveStorageAccountId,
  saveAccountHot,
  seededInt,
  seededRandom,
  toPositiveInt,
  triggerFinanceLazySettlement,
  tryAutoCoverCashFromDemand,
  tryDebitBankCardForSpend,
  tryPayBySubCardFallback,
  tryRefundBankCardTransfer,
} from "./account-storage";
import {
  parseAccountId,
  type AccountEarnInput,
  type AccountHotState,
  type AccountLedgerEntry,
  type AccountLifeEffectSummary,
  type AccountMutationResult,
  type AccountPayInput,
  type DailyMealState,
  type MealSlot,
  type MealTier,
  type MonthlySummary,
  type RecurringItem,
  type RecurringItemState,
  type SubCard,
  type UnifiedTransaction,
  type WealthTierTag,
} from "./account-types";

const MAX_OFFLINE_BACKFILL_DAYS = 40;
const MERGE_LEDGER_THRESHOLD = 12;
const PENDING_TX_EXPIRE_MS = 24 * 60 * 60 * 1000;

function isPendingMoneyTxExpired(tx: Pick<UnifiedTransaction, "type" | "status" | "expiresAt" | "createdAt">, nowMs: number): boolean {
  if (tx.status !== "pending") return false;
  if (tx.type !== "red_packet" && tx.type !== "transfer") return false;
  if (tx.expiresAt) {
    const expMs = Date.parse(tx.expiresAt);
    if (Number.isFinite(expMs)) return expMs <= nowMs;
  }
  const createdMs = Date.parse(tx.createdAt);
  return Number.isFinite(createdMs) && createdMs + PENDING_TX_EXPIRE_MS <= nowMs;
}

// ── 日期工具 ─────────────────────────────

function addDaysIso(iso: string, days: number): string {
  const d = parseIsoDate(iso);
  d.setDate(d.getDate() + days);
  return formatIsoDate(d);
}

function diffDaysIso(fromIso: string, toIso: string): number {
  const a = parseIsoDate(fromIso).getTime();
  const b = parseIsoDate(toIso).getTime();
  return Math.round((b - a) / 86_400_000);
}

function advanceDueDate(dueIso: string, period: RecurringItem["period"]): string {
  const d = parseIsoDate(dueIso);
  if (period === "daily") d.setDate(d.getDate() + 1);
  else if (period === "weekly") d.setDate(d.getDate() + 7);
  else if (period === "monthly") d.setMonth(d.getMonth() + 1);
  else d.setFullYear(d.getFullYear() + 1);
  return formatIsoDate(d);
}

function isSubCardPastExpiresAt(expiresAt: string | undefined, nowMs: number): boolean {
  if (!expiresAt) return false;
  const raw = expiresAt.trim();
  if (!raw) return false;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? Date.parse(`${raw}T23:59:59.999Z`)
    : Date.parse(raw);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

function resetSubCardsIfCrossedMonth(subCards: SubCard[], todayIso: string, nowMs: number = Date.now()): SubCard[] {
  const ym = todayIso.slice(0, 7);
  const day = Number(todayIso.slice(8, 10)) || 1;
  return subCards.map(card => {
    if (card.status === "revoked" || card.status === "expired") {
      return card;
    }
    if (isSubCardPastExpiresAt(card.expiresAt, nowMs)) {
      return { ...card, status: "expired" as const };
    }
    if (card.lastResetMonth !== ym && day >= Math.min(28, Math.max(1, card.resetDay))) {
      return { ...card, monthlyUsed: 0, lastResetMonth: ym };
    }
    return card;
  });
}

// ── 阶层日常模板池（按月均支出比例缩放，不写死绝对数字） ─────────────────────────────

type LifestyleTemplate = {
  id: string;
  name: string;
  category: string;
  tiers: WealthTierTag[];
  minRatio: number;
  maxRatio: number;
};

const LIFESTYLE_POOL: LifestyleTemplate[] = [
  { id: "commute", name: "地铁公交通勤", category: "通勤", tiers: ["tight", "modest", "comfortable"], minRatio: 0.0015, maxRatio: 0.004 },
  { id: "milktea", name: "奶茶咖啡", category: "饮品", tiers: ["tight", "modest", "comfortable", "affluent"], minRatio: 0.003, maxRatio: 0.008 },
  { id: "daily_goods", name: "便利店日用品", category: "日用", tiers: ["tight", "modest", "comfortable"], minRatio: 0.004, maxRatio: 0.012 },
  { id: "taxi", name: "打车出行", category: "出行", tiers: ["modest", "comfortable", "affluent"], minRatio: 0.006, maxRatio: 0.016 },
  { id: "fruit", name: "生鲜水果", category: "日常", tiers: ["modest", "comfortable", "affluent"], minRatio: 0.006, maxRatio: 0.015 },
  { id: "dryclean", name: "衣物护理干洗", category: "生活服务", tiers: ["comfortable", "affluent", "wealthy"], minRatio: 0.006, maxRatio: 0.018 },
  { id: "driver_fuel", name: "专车加油养护", category: "出行", tiers: ["affluent", "wealthy"], minRatio: 0.008, maxRatio: 0.022 },
  { id: "butler_misc", name: "管家杂项代付", category: "家政", tiers: ["affluent", "wealthy"], minRatio: 0.01, maxRatio: 0.028 },
  { id: "flowers", name: "鲜花与居家布置", category: "生活品质", tiers: ["comfortable", "affluent", "wealthy"], minRatio: 0.006, maxRatio: 0.016 },
  { id: "club", name: "会所轻食与茶歇", category: "社交", tiers: ["affluent", "wealthy"], minRatio: 0.012, maxRatio: 0.03 },
];

// ── 意外开支池（按月均支出比例缩放，富人可由助理/保姆代办） ─────────────────────────────

type UnexpectedTemplate = {
  id: string;
  name: string;
  wealthyName: string;
  category: string;
  minRatio: number;
  maxRatio: number;
};

const UNEXPECTED_POOL: UnexpectedTemplate[] = [
  { id: "clinic", name: "感冒看诊购药", wealthyName: "私人医生上门问诊（助理代办）", category: "医疗", minRatio: 0.04, maxRatio: 0.12 },
  { id: "phone_fix", name: "手机磕碰换屏", wealthyName: "数码设备紧急换新（助理代办）", category: "维修", minRatio: 0.06, maxRatio: 0.16 },
  { id: "gift_money", name: "朋友喜事随份子", wealthyName: "商业伙伴礼尚往来礼金", category: "人情", minRatio: 0.08, maxRatio: 0.2 },
  { id: "ticket", name: "交通违章罚款", wealthyName: "车辆违章代缴处理（司机代办）", category: "杂项", minRatio: 0.03, maxRatio: 0.08 },
  { id: "home_fix", name: "家里管道电器临时维修", wealthyName: "宅邸设施应急检修（管家代办）", category: "居家", minRatio: 0.05, maxRatio: 0.14 },
];

// ── 三餐规则工具 ─────────────────────────────

const MEAL_WINDOWS: Record<MealSlot, { startMin: number; endMin: number; label: string }> = {
  breakfast: { startMin: 6 * 60 + 30, endMin: 10 * 60, label: "早餐" },
  lunch: { startMin: 11 * 60, endMin: 14 * 60, label: "午餐" },
  dinner: { startMin: 17 * 60 + 30, endMin: 21 * 60, label: "晚餐" },
};

const MEAL_SLOTS: MealSlot[] = ["breakfast", "lunch", "dinner"];

export function getActiveMealSlot(now: Date = new Date()): MealSlot | null {
  const mins = now.getHours() * 60 + now.getMinutes();
  for (const slot of MEAL_SLOTS) {
    if (mins >= MEAL_WINDOWS[slot].startMin && mins <= MEAL_WINDOWS[slot].endMin) {
      return slot;
    }
  }
  return null;
}

export function getMealSlotLabel(slot: MealSlot): string {
  return MEAL_WINDOWS[slot].label;
}

function getMealPrice(prices: { low: number; mid: number; high: number }, tier: MealTier): number {
  return Math.max(1, Math.round(prices[tier] || prices.mid || 25));
}

function resolveAffordableMealTier(
  cash: number,
  prices: { low: number; mid: number; high: number },
  preferred: MealTier,
): { tier: MealTier; price: number } | null {
  const order: MealTier[] = preferred === "high"
    ? ["high", "mid", "low"]
    : preferred === "mid"
      ? ["mid", "low"]
      : ["low"];
  for (const tier of order) {
    const price = getMealPrice(prices, tier);
    if (cash >= price) return { tier, price };
  }
  return null;
}

function ensureTodayMealState(hot: AccountHotState, todayIso: string): DailyMealState {
  if (hot.todayMeals.date === todayIso) return { ...hot.todayMeals, remindedSlots: [...hot.todayMeals.remindedSlots] };
  return {
    date: todayIso,
    missedStreak: hot.todayMeals.missedStreak,
    remindedSlots: [],
  };
}

function settleOneMealOnState(
  hot: AccountHotState,
  slot: MealSlot,
  preferredTier: MealTier,
  nowIso: string,
  options?: { allowMissed?: boolean; markQuiet?: boolean },
): AccountHotState {
  const todayIso = nowIso.slice(0, 10);
  const meals = ensureTodayMealState(hot, todayIso);
  if (meals[slot]) return { ...hot, todayMeals: meals };

  let currentCash = hot.cash;
  let extraLedger: AccountLedgerEntry[] = [];
  let affordable = resolveAffordableMealTier(currentCash, hot.mealPrices, preferredTier);
  if (!affordable) {
    const need = getMealPrice(hot.mealPrices, preferredTier) - currentCash;
    if (need > 0) {
      const covered = tryAutoCoverCashFromDemand(hot.id, need, `${MEAL_WINDOWS[slot].label}餐饮补扣`);
      if (covered.covered > 0) {
        currentCash += covered.covered;
        if (covered.ledgerEntry) extraLedger.push(covered.ledgerEntry);
        affordable = resolveAffordableMealTier(currentCash, hot.mealPrices, preferredTier);
      }
    }
  }
  if (!affordable) {
    if (options?.allowMissed === false) {
      return {
        ...hot,
        cash: currentCash,
        ledger: extraLedger.length ? [...extraLedger, ...hot.ledger] : hot.ledger,
        todayMeals: meals,
      };
    }
    const nextStreak = Math.min(9, (meals.missedStreak || 0) + 1);
    return {
      ...hot,
      cash: currentCash,
      ledger: extraLedger.length ? [...extraLedger, ...hot.ledger] : hot.ledger,
      todayMeals: {
        ...meals,
        [slot]: { status: "missed", at: nowIso },
        missedStreak: nextStreak,
      },
    };
  }

  const label = MEAL_WINDOWS[slot].label;
  const tierText = affordable.tier === "high" ? "丰盛" : affordable.tier === "low" ? "简餐" : "常规";
  const entry: AccountLedgerEntry = {
    id: generateAccountRecordId("ml"),
    t: nowIso,
    d: "out",
    a: affordable.price,
    c: "餐饮",
    n: options?.markQuiet ? `${label}（默认扣款）` : `${label}·${tierText}`,
    src: "meal",
  };
  return {
    ...hot,
    cash: currentCash - affordable.price,
    todayMeals: {
      ...meals,
      [slot]: { status: "paid", tier: affordable.tier, amount: affordable.price, at: nowIso },
      missedStreak: 0,
    },
    ledger: [entry, ...extraLedger, ...hot.ledger],
  };
}

/** 用户手动在钱包页点选三餐档位付款 */
export function payMealManually(accountId: string, slot: MealSlot, tier: MealTier): AccountMutationResult {
  let hot = ensureAccountInitialized(accountId);
  const nowIso = new Date().toISOString();
  const todayIso = nowIso.slice(0, 10);
  const meals = ensureTodayMealState(hot, todayIso);
  if (meals[slot]?.status === "paid" || meals[slot]?.status === "fed") {
    return { ok: true, cashAfter: hot.cash };
  }
  let affordable = resolveAffordableMealTier(hot.cash, hot.mealPrices, tier);
  if (!affordable) {
    const need = getMealPrice(hot.mealPrices, tier) - hot.cash;
    if (need > 0) {
      const covered = tryAutoCoverCashFromDemand(hot.id, need, `${MEAL_WINDOWS[slot].label}补扣`);
      if (covered.covered > 0) {
        hot = {
          ...hot,
          cash: hot.cash + covered.covered,
          ledger: covered.ledgerEntry ? [covered.ledgerEntry, ...hot.ledger] : hot.ledger,
        };
        affordable = resolveAffordableMealTier(hot.cash, hot.mealPrices, tier);
      }
    }
  }
  if (!affordable) {
    const nextStreak = Math.min(9, (meals.missedStreak || 0) + 1);
    hot = saveAccountHot({
      ...hot,
      todayMeals: {
        ...meals,
        [slot]: { status: "missed", at: nowIso },
        missedStreak: nextStreak,
      },
    });
    return { ok: false, code: "INSUFFICIENT_CASH", error: "现金与活期存款均不足以支付最低档餐饮，已记录一次漏餐。", cashAfter: hot.cash };
  }
  const updated = settleOneMealOnState(hot, slot, tier, nowIso);
  const saved = saveAccountHot(updated);
  return { ok: true, entry: saved.ledger[0], cashAfter: saved.cash };
}

/**
 * 标准预留接口 fed()：
 * 商城外卖等其他模块已付过餐费时调用，仅标记本餐已吃，绝不重复扣款，并清零连续漏餐计数。
 */
export function fed(accountId: string, slot?: MealSlot, now: Date = new Date()): AccountHotState {
  const hot = ensureAccountInitialized(accountId);
  const nowIso = now.toISOString();
  const todayIso = formatIsoDate(now);
  const meals = ensureTodayMealState(hot, todayIso);
  const targetSlot = slot ?? getActiveMealSlot(now) ?? (now.getHours() < 11 ? "breakfast" : now.getHours() < 16 ? "lunch" : "dinner");
  const nextMeals: DailyMealState = {
    ...meals,
    [targetSlot]: { status: "fed", at: nowIso },
    missedStreak: 0,
  };
  return saveAccountHot({ ...hot, todayMeals: nextMeals });
}

// ── 预留标准接口 pay() 与 earn() ─────────────────────────────

/** 预留标准扣款接口（供商城、聊天、日常消费等模块统一调用；支持指定支付方式与智能兜底路由） */
export function pay(accountId: string, input: AccountPayInput): AccountMutationResult {
  const amount = toPositiveInt(input.amount);
  if (amount <= 0) {
    return { ok: false, code: "INVALID_AMOUNT", error: "金额必须是正整数。" };
  }
  let hot = ensureAccountInitialized(accountId);
  const nowIso = new Date().toISOString();
  const method = input.paymentMethod ?? (input.source === "bank" ? "wallet" : "auto");

  const markMealFedIfNeeded = (state: AccountHotState): AccountHotState => {
    if (!input.mealSlot) return state;
    const meals = ensureTodayMealState(state, nowIso.slice(0, 10));
    return {
      ...state,
      todayMeals: {
        ...meals,
        [input.mealSlot]: { status: "fed", at: nowIso },
        missedStreak: 0,
      },
    };
  };

  // 1) 显式指定副卡支付
  if (method === "subcard") {
    const subRes = tryPayBySubCardFallback({
      actorAccountId: hot.id,
      amount,
      title: input.title || "副卡消费",
      category: input.category || "副卡消费",
      giftName: input.giftName,
      subCardOwnerAccountId: input.subCardOwnerAccountId,
      subCardId: input.subCardId,
      activeUserAccountId: input.activeUserAccountId,
    });
    if (!subRes.ok) {
      return { ok: false, code: "INSUFFICIENT_CASH", error: subRes.error || "副卡支付失败。", cashAfter: hot.cash };
    }
    if (input.mealSlot) {
      const latest = loadAccountHot(hot.id) ?? hot;
      saveAccountHot(markMealFedIfNeeded(latest));
    }
    return { ok: true, entry: subRes.entry, cashAfter: subRes.cashAfter ?? hot.cash };
  }

  // 2) 显式指定银行卡支付（直接扣非私房银行卡并写银行卡流水）
  if (method === "bank_card") {
    const bankRes = tryDebitBankCardForSpend({
      accountId: hot.id,
      cardId: input.bankCardId,
      amount,
      title: input.title || "银行卡消费",
      category: input.category || "消费",
      txId: input.txId,
    });
    if (!bankRes.ok) {
      return { ok: false, code: "INSUFFICIENT_CASH", error: bankRes.error || "银行卡余额不足。", cashAfter: hot.cash };
    }
    const entry: AccountLedgerEntry = {
      id: generateAccountRecordId("py"),
      t: nowIso,
      d: "out",
      a: amount,
      c: input.category || "消费",
      n: input.title || "银行卡消费",
      src: input.source || "bank",
      card: bankRes.cardLabel ? bankRes.cardLabel.slice(0, 16) : "银行卡",
      ...(bankRes.cardId ? { bankCardId: bankRes.cardId } : {}),
      ...(typeof bankRes.balanceAfter === "number" ? { bal: bankRes.balanceAfter } : {}),
      ...(input.txId ? { txId: input.txId } : {}),
      ...(input.giftName ? { gift: input.giftName } : {}),
    };
    hot = markMealFedIfNeeded({
      ...hot,
      ledger: [entry, ...hot.ledger],
    });
    const saved = saveAccountHot(hot);
    return { ok: true, entry, cashAfter: saved.cash };
  }

  // 3) 钱包零钱支付（wallet 仅扣零钱；auto 零钱够用优先扣零钱，零钱不足时智能兜底：直接刷银行卡 → 活期补扣 → 持有的有效副卡）
  if (hot.cash >= amount) {
    const entry: AccountLedgerEntry = {
      id: generateAccountRecordId("py"),
      t: nowIso,
      d: "out",
      a: amount,
      c: input.category || "消费",
      n: input.title || "消费支出",
      src: input.source || "pay",
      ...(input.txId ? { txId: input.txId } : {}),
      ...(input.giftName ? { gift: input.giftName } : {}),
    };
    hot = markMealFedIfNeeded({
      ...hot,
      cash: hot.cash - amount,
      ledger: [entry, ...hot.ledger],
    });
    const saved = saveAccountHot(hot);
    return { ok: true, entry, cashAfter: saved.cash };
  }

  if (method === "wallet") {
    return { ok: false, code: "INSUFFICIENT_CASH", error: "现金余额不足。", cashAfter: hot.cash };
  }

  // auto 兜底 A：直接从非私房银行卡扣全额（零钱为 0 或不够时最干净，银行卡账单直接留规范消费流水）
  if (input.source !== "bank") {
    const bankDirect = tryDebitBankCardForSpend({
      accountId: hot.id,
      cardId: input.bankCardId,
      amount,
      title: input.title || "消费支出",
      category: input.category || "消费",
      txId: input.txId,
    });
    if (bankDirect.ok) {
      const entry: AccountLedgerEntry = {
        id: generateAccountRecordId("py"),
        t: nowIso,
        d: "out",
        a: amount,
        c: input.category || "消费",
        n: input.title || "银行卡消费",
        src: input.source || "bank",
        card: bankDirect.cardLabel ? bankDirect.cardLabel.slice(0, 16) : "银行卡",
        ...(bankDirect.cardId ? { bankCardId: bankDirect.cardId } : {}),
        ...(typeof bankDirect.balanceAfter === "number" ? { bal: bankDirect.balanceAfter } : {}),
        ...(input.txId ? { txId: input.txId } : {}),
        ...(input.giftName ? { gift: input.giftName } : {}),
      };
      hot = markMealFedIfNeeded({
        ...hot,
        ledger: [entry, ...hot.ledger],
      });
      const saved = saveAccountHot(hot);
      return { ok: true, entry, cashAfter: saved.cash };
    }
  }

  // auto 兜底 B：零钱 + 多张非私房银行卡组合补扣（解决单卡不够但零钱+多卡合计足够的情况）
  const autoCoverEntries: AccountLedgerEntry[] = [];
  if (hot.cash < amount && input.source !== "bank") {
    const covered = tryAutoCoverCashFromDemand(accountId, amount - hot.cash, input.title || "消费补扣");
    if (covered.covered > 0) {
      hot = { ...hot, cash: hot.cash + covered.covered };
      if (covered.ledgerEntry) autoCoverEntries.push(covered.ledgerEntry);
    }
  }
  if (hot.cash >= amount) {
    const entry: AccountLedgerEntry = {
      id: generateAccountRecordId("py"),
      t: nowIso,
      d: "out",
      a: amount,
      c: input.category || "消费",
      n: input.title || "消费支出",
      src: input.source || "pay",
      ...(input.txId ? { txId: input.txId } : {}),
      ...(input.giftName ? { gift: input.giftName } : {}),
    };
    hot = markMealFedIfNeeded({
      ...hot,
      cash: hot.cash - amount,
      ledger: [entry, ...autoCoverEntries, ...hot.ledger],
    });
    const saved = saveAccountHot(hot);
    return { ok: true, entry, cashAfter: saved.cash };
  }

  // auto 兜底 C：零钱与银行卡均不足时，尝试本人持有的有效副卡（严格多用户隔离）
  if (input.source !== "bank") {
    const subRes = tryPayBySubCardFallback({
      actorAccountId: hot.id,
      amount,
      title: input.title || "消费支出",
      category: input.category || "副卡消费",
      giftName: input.giftName,
      subCardOwnerAccountId: input.subCardOwnerAccountId,
      subCardId: input.subCardId,
      activeUserAccountId: input.activeUserAccountId,
    });
    if (subRes.ok) {
      if (input.mealSlot) {
        const latest = loadAccountHot(hot.id) ?? hot;
        saveAccountHot(markMealFedIfNeeded(latest));
      }
      return { ok: true, entry: subRes.entry, cashAfter: subRes.cashAfter ?? hot.cash };
    }
  }

  if (autoCoverEntries.length > 0) {
    hot = saveAccountHot({ ...hot, ledger: [...autoCoverEntries, ...hot.ledger] });
  }
  return { ok: false, code: "INSUFFICIENT_CASH", error: "零钱、银行卡及可用副卡余额均不足。", cashAfter: hot.cash };
}

/** 预留标准入账接口（供未来工作模块发工资、兼职、退款等统一调用） */
export function earn(accountId: string, input: AccountEarnInput, options?: { immediate?: boolean }): AccountMutationResult {
  const amount = toPositiveInt(input.amount);
  if (amount <= 0) {
    return { ok: false, code: "INVALID_AMOUNT", error: "入账金额必须是正整数。" };
  }
  const hot = ensureAccountInitialized(accountId);
  const nowIso = new Date().toISOString();
  const entry: AccountLedgerEntry = {
    id: generateAccountRecordId("en"),
    t: nowIso,
    d: "in",
    a: amount,
    c: input.category || "收入",
    n: input.title || "收入入账",
    src: input.source || "earn",
    ...(input.txId ? { txId: input.txId } : {}),
  };
  const saved = saveAccountHot({
    ...hot,
    cash: hot.cash + amount,
    ledger: [entry, ...hot.ledger],
  }, options?.immediate ? { immediate: true } : undefined);
  return { ok: true, entry, cashAfter: saved.cash };
}

// ── 离线零碎自动流水按周合并 ─────────────────────────────

function mergeBackfillEntriesIfNeeded(entries: AccountLedgerEntry[]): AccountLedgerEntry[] {
  if (entries.length <= MERGE_LEDGER_THRESHOLD) return entries;
  const important: AccountLedgerEntry[] = [];
  const weeklyBuckets = new Map<string, { weekStart: string; dir: "in" | "out"; total: number; count: number; latestIso: string; sampleNames: string[] }>();

  for (const e of entries) {
    // 意外开支与节日收入保持单条清晰展示，其余零碎自动流水按周聚合
    if (e.src === "unexpected" || e.src === "holiday") {
      important.push(e);
      continue;
    }
    const isoDate = e.t.slice(0, 10);
    const weekStart = getWeekStartIso(parseIsoDate(isoDate));
    const key = `${weekStart}:${e.d}`;
    const bucket = weeklyBuckets.get(key) ?? {
      weekStart,
      dir: e.d,
      total: 0,
      count: 0,
      latestIso: e.t,
      sampleNames: [],
    };
    bucket.total += e.a;
    bucket.count += 1;
    if (e.t > bucket.latestIso) bucket.latestIso = e.t;
    if (bucket.sampleNames.length < 2 && !bucket.sampleNames.includes(e.n)) {
      bucket.sampleNames.push(e.n);
    }
    weeklyBuckets.set(key, bucket);
  }

  const merged: AccountLedgerEntry[] = [...important];
  for (const bucket of weeklyBuckets.values()) {
    const label = bucket.dir === "in" ? "周自动收入汇总" : "周自动支出汇总";
    merged.push({
      id: generateAccountRecordId("mg"),
      t: bucket.latestIso,
      d: bucket.dir,
      a: bucket.total,
      c: bucket.dir === "in" ? "汇总收入" : "汇总支出",
      n: `${bucket.weekStart.slice(5)} ${label}(${bucket.count}笔)`,
      src: "merged",
    });
  }
  return merged.sort((a, b) => b.t.localeCompare(a.t));
}

// ── 月度本地汇总（每月 1 号跨月生成，保留最近 6 个月） ─────────────────────────────

function buildMonthlySummary(month: string, hot: AccountHotState): MonthlySummary {
  const monthEntries = hot.ledger.filter(e => e.t.startsWith(month));
  let totalIn = 0;
  let totalOut = 0;
  let diningTotal = 0;
  let maxTx: MonthlySummary["maxTx"];
  const catTotals = new Map<string, number>();

  for (const e of monthEntries) {
    // 刷他人/NPC 副卡的消费由主卡出账，不重复计入本人零钱支出统计
    if (e.src === "subcard" && e.subCardDirection === "held") continue;
    if (e.d === "in") {
      totalIn += e.a;
    } else {
      totalOut += e.a;
      catTotals.set(e.c, (catTotals.get(e.c) || 0) + e.a);
      if (e.c === "餐饮" || e.src === "meal" || /餐|饭|饮|外卖|采买/.test(e.n)) {
        diningTotal += e.a;
      }
    }
    if (!maxTx || e.a > maxTx.a) {
      maxTx = { n: e.n, a: e.a, d: e.d };
    }
  }

  const topCategories = Array.from(catTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([c, a]) => ({ c, a }));

  const curNonCash = computeNonCashTotal(hot.nonCash, hot.id);
  return {
    month,
    totalIn,
    totalOut,
    topCategories,
    ...(maxTx ? { maxTx } : {}),
    diningTotal,
    cashDelta: hot.cash - hot.monthStartCash,
    nonCashDelta: curNonCash - hot.monthStartNonCash,
  };
}

// ── 逾期账单手动补缴 ─────────────────────────────

export function payOverdueBill(accountId: string, itemId: string): AccountMutationResult {
  let hot = ensureAccountInitialized(accountId);
  const cold = loadAccountProfileCold(accountId);
  const st = hot.itemStates.find(s => s.id === itemId);
  if (!st || st.overdueAmount <= 0) {
    return { ok: true, cashAfter: hot.cash };
  }
  const item = cold?.recurringItems.find(i => i.id === itemId);
  const autoCoverEntries: AccountLedgerEntry[] = [];
  if (hot.cash < st.overdueAmount) {
    const covered = tryAutoCoverCashFromDemand(accountId, st.overdueAmount - hot.cash, `补缴${item?.name || "逾期账单"}自动补扣`);
    if (covered.covered > 0) {
      hot = { ...hot, cash: hot.cash + covered.covered };
      if (covered.ledgerEntry) autoCoverEntries.push(covered.ledgerEntry);
    }
  }
  if (hot.cash < st.overdueAmount) {
    if (autoCoverEntries.length > 0) {
      hot = saveAccountHot({ ...hot, ledger: [...autoCoverEntries, ...hot.ledger] }, { immediate: true });
    }
    return { ok: false, code: "INSUFFICIENT_CASH", error: `现金不足，需 ${formatCnyInt(st.overdueAmount)}。`, cashAfter: hot.cash };
  }
  const nowIso = new Date().toISOString();
  const entry: AccountLedgerEntry = {
    id: generateAccountRecordId("bl"),
    t: nowIso,
    d: "out",
    a: st.overdueAmount,
    c: item?.category || "账单",
    n: `补缴·${item?.name || "逾期账单"}`,
    src: "recurring",
  };
  const nextStates = hot.itemStates.map(s =>
    s.id === itemId ? { ...s, overdueAmount: 0, overdueDays: 0, alert: undefined } : s,
  );
  const saved = saveAccountHot({
    ...hot,
    cash: hot.cash - st.overdueAmount,
    itemStates: nextStates,
    ledger: [entry, ...autoCoverEntries, ...hot.ledger],
  }, { immediate: true });
  return { ok: true, entry, cashAfter: saved.cash };
}

// ── 主入口：惰性结算（打开页面、聊天前、读状态前按需触发，绝不轮询） ─────────────────────────────

export function settleAccountLazily(accountId: string, now: Date = new Date()): AccountHotState {
  let hot = ensureAccountInitialized(accountId);
  const cold = loadAccountProfileCold(accountId);
  const todayIso = formatIsoDate(now);
  const nowIso = now.toISOString();
  const currentMonth = todayIso.slice(0, 7);

  let changed = false;
  const generatedEntries: AccountLedgerEntry[] = [];
  const nextAlerts: string[] = [];

  // 0. 副卡过期自动失效 + 跨月副卡额度重置
  const resetCards = resetSubCardsIfCrossedMonth(hot.subCards, todayIso, now.getTime());
  if (
    resetCards.some(
      (c, idx) =>
        c.status !== hot.subCards[idx]?.status
        || c.monthlyUsed !== hot.subCards[idx]?.monthlyUsed
        || c.lastResetMonth !== hot.subCards[idx]?.lastResetMonth,
    )
  ) {
    hot = { ...hot, subCards: resetCards };
    changed = true;
  }

  // 0.5 单聊/群聊在途红包及全部待领转账 24 小时超时惰性退回（严格幂等防重 + 资金守恒 + 立即落盘）
  const normalizedSelfId = resolveStorageAccountId(accountId);
  const nowMs = now.getTime();
  const expiredPendingTxs = hot.pendingTxs.filter(
    tx =>
      resolveStorageAccountId(tx.fromAccountId) === normalizedSelfId
      && isPendingMoneyTxExpired(tx, nowMs),
  );
  let hasExpiredRefund = false;
  if (expiredPendingTxs.length > 0) {
    let refundCash = 0;
    const refundEntries: AccountLedgerEntry[] = [];
    const expiredIds = new Set<string>();
    const existingRefundTxIds = new Set(
      hot.ledger
        .filter(entry => entry.txId && entry.d === "in" && (entry.c.includes("退") || entry.n.includes("退回")))
        .map(entry => entry.txId!),
    );
    for (const tx of expiredPendingTxs) {
      expiredIds.add(tx.id);
      const refundAmount = tx.isGroupPool
        ? Math.max(0, Math.round(tx.remainingAmount ?? 0))
        : tx.amount;
      // 幂等保护：若账本中已存在同 txId 的退回入账流水，仅更新状态绝不重复退款
      const alreadyRefunded = existingRefundTxIds.has(tx.id);
      if (refundAmount > 0 && !alreadyRefunded) {
        existingRefundTxIds.add(tx.id);
        const isTransfer = tx.type === "transfer";
        const refundTitle = tx.isGroupPool
          ? `群红包余额超时退回·${tx.toName}`.slice(0, 28)
          : isTransfer
            ? `转账超时退回·${tx.toName}`.slice(0, 28)
            : `红包超时退回·${tx.toName}`.slice(0, 28);
        let refundedToCard = false;
        if (tx.fundingSource === "bank_card") {
          const cardRef = tryRefundBankCardTransfer({
            accountId: hot.id,
            cardId: tx.fromCardId,
            amount: refundAmount,
            title: refundTitle,
            txId: tx.id,
          });
          refundedToCard = cardRef.ok && cardRef.refundedToBankCard;
        }
        if (!refundedToCard) {
          refundCash += refundAmount;
        }
        refundEntries.push({
          id: generateAccountRecordId("rf"),
          t: nowIso,
          d: "in",
          a: refundAmount,
          c: isTransfer ? "转账退回" : "红包退回",
          n: refundedToCard ? `${refundTitle}(退原卡)`.slice(0, 28) : refundTitle,
          src: refundedToCard ? "bank" : (isTransfer ? "transfer" : "red_packet"),
          txId: tx.id,
          ...(tx.toEntityId ? { cp: tx.toEntityId } : {}),
          ...(tx.participantIds?.length ? { participantIds: tx.participantIds } : {}),
        });
        if (parseAccountId(hot.id).kind === "user") {
          emitAccountNotice({
            accountId: hot.id,
            title: isTransfer ? "转账超时已退回" : "红包超时已退回",
            message: `${refundTitle} ${formatCnyInt(refundAmount)}${refundedToCard ? "（已退回原银行卡）" : "（已退回钱包）"}`,
            kind: "income",
          });
        }
      }
      // 同步把收款方热态里的该笔在途交易标为 expired_refund（群拼手气红包的 group: 虚拟目标不创建账户）
      if (!tx.isGroupPool && !tx.toAccountId.startsWith("group:")) {
        const receiverHot = loadAccountHot(tx.toAccountId);
        if (receiverHot) {
          const nextReceiverTxs = receiverHot.pendingTxs.map(item =>
            item.id === tx.id ? { ...item, status: "expired_refund" as const, resolvedAt: nowIso } : item,
          );
          saveAccountHot({ ...receiverHot, pendingTxs: nextReceiverTxs }, { immediate: true });
        }
      }
    }
    const updatedSenderLedger = hot.ledger.map(entry => {
      if (!entry.txId || !expiredIds.has(entry.txId)) return entry;
      if (entry.n.includes("（待领）")) {
        return { ...entry, n: entry.n.replace("（待领）", "（已退回）").slice(0, 28) };
      }
      return entry;
    });
    hot = {
      ...hot,
      cash: hot.cash + refundCash,
      pendingTxs: hot.pendingTxs.map(tx =>
        expiredIds.has(tx.id)
          ? {
              ...tx,
              status: "expired_refund" as const,
              resolvedAt: nowIso,
              ...(tx.isGroupPool ? { remainingAmount: 0 } : {}),
            }
          : tx,
      ),
      ledger: [...refundEntries, ...updatedSenderLedger],
    };
    hasExpiredRefund = true;
    changed = true;
  }

  // 1. 计算离线补算区间（严格上限 40 天）
  const rawGapDays = diffDaysIso(hot.lastSettledDate || todayIso, todayIso);
  const effectiveGapDays = Math.max(0, Math.min(MAX_OFFLINE_BACKFILL_DAYS, rawGapDays));
  const backfillStartIso = effectiveGapDays > 0 ? addDaysIso(todayIso, -effectiveGapDays + 1) : todayIso;

  // 2. 周期性条目惰性推进（直接按 nextDueDate 跳跃，绝不逐日扫描）
  if (cold && cold.recurringItems.length > 0) {
    const stateMap = new Map(hot.itemStates.map(s => [s.id, { ...s }]));
    let cash = hot.cash;
    let subCards = [...hot.subCards];

    for (const item of cold.recurringItems) {
      const st: RecurringItemState = stateMap.get(item.id) ?? {
        id: item.id,
        nextDueDate: todayIso,
        overdueAmount: 0,
        overdueDays: 0,
      };

      // 若上次到期日早于 40 天窗口起点，直接快进到窗口起点附近
      if (diffDaysIso(st.nextDueDate, backfillStartIso) > 0) {
        let guard = 0;
        while (st.nextDueDate < backfillStartIso && guard < 120) {
          st.nextDueDate = advanceDueDate(st.nextDueDate, item.period);
          guard += 1;
        }
      }

      let steps = 0;
      while (st.nextDueDate <= todayIso && steps < 45) {
        steps += 1;
        const dueDate = st.nextDueDate;
        const count = seededInt(`${accountId}:${item.id}:${dueDate}:cnt`, item.minCount, item.maxCount);
        for (let cIdx = 0; cIdx < count; cIdx += 1) {
          const amt = seededInt(`${accountId}:${item.id}:${dueDate}:amt:${cIdx}`, item.minAmount, item.maxAmount);
          const txTime = `${dueDate}T${String(seededInt(`${accountId}:${item.id}:${dueDate}:h:${cIdx}`, 8, 20)).padStart(2, "0")}:15:00.000Z`;
          if (item.direction === "in") {
            cash += amt;
            generatedEntries.push({
              id: generateAccountRecordId("rc"),
              t: txTime,
              d: "in",
              a: amt,
              c: item.category,
              n: item.name,
              src: "recurring",
            });
          } else {
            // 支出：优先检查是否关闭自动缴费（仅对非自动账单生效），再检查副卡与现金
            const cardIdx = item.payer && item.payer !== "self"
              ? subCards.findIndex(c => c.id === item.payer)
              : -1;
            const linkedCard = cardIdx >= 0 ? subCards[cardIdx] : undefined;
            const shouldAttemptAutoPay = !item.isEssentialBill || hot.settings.autoPayBills !== false || hot.ownerKind === "character";

            if (!shouldAttemptAutoPay) {
              st.overdueAmount += amt;
              st.overdueDays = Math.max(1, diffDaysIso(dueDate, todayIso));
              st.alert = "overdue";
            } else if (linkedCard) {
              const withinCardLimits = linkedCard.status === "active"
                && amt <= linkedCard.singleLimit
                && linkedCard.monthlyUsed + amt <= linkedCard.monthlyLimit;
              if (withinCardLimits && cash < amt) {
                // 副卡周期开销若主卡现金不足，允许从主卡日常/普通活期卡自动补扣（绝不碰私房卡）
                const covered = tryAutoCoverCashFromDemand(accountId, amt - cash, `副卡·${linkedCard.holderName}`);
                if (covered.covered > 0) {
                  cash += covered.covered;
                  if (covered.ledgerEntry) generatedEntries.push(covered.ledgerEntry);
                }
              }
              if (withinCardLimits && cash >= amt) {
                cash -= amt;
                subCards[cardIdx] = { ...linkedCard, monthlyUsed: linkedCard.monthlyUsed + amt };
                generatedEntries.push({
                  id: generateAccountRecordId("rc"),
                  t: txTime,
                  d: "out",
                  a: amt,
                  c: item.category,
                  n: item.name,
                  src: "subcard",
                  card: `副卡·${linkedCard.holderName}`.slice(0, 16),
                });
              } else if (item.isEssentialBill) {
                st.overdueAmount += amt;
                st.overdueDays = Math.max(1, diffDaysIso(dueDate, todayIso));
                st.alert = "overdue";
              }
            } else {
              if (cash < amt) {
                const covered = tryAutoCoverCashFromDemand(accountId, amt - cash, `${item.name}自动补扣`);
                if (covered.covered > 0) {
                  cash += covered.covered;
                  if (covered.ledgerEntry) generatedEntries.push(covered.ledgerEntry);
                }
              }
              if (cash >= amt) {
                cash -= amt;
                generatedEntries.push({
                  id: generateAccountRecordId("rc"),
                  t: txTime,
                  d: "out",
                  a: amt,
                  c: item.category,
                  n: item.name,
                  src: "recurring",
                });
              } else if (item.isEssentialBill) {
                st.overdueAmount += amt;
                st.overdueDays = Math.max(1, diffDaysIso(dueDate, todayIso));
                st.alert = "overdue";
              }
            }
          }
        }
        st.nextDueDate = advanceDueDate(dueDate, item.period);
        changed = true;
      }

      // 账单快到期提醒（3 天内到期且为必要账单）
      const daysUntilDue = diffDaysIso(todayIso, st.nextDueDate);
      if (st.overdueAmount > 0) {
        st.overdueDays = Math.max(1, st.overdueDays);
        st.alert = "overdue";
        nextAlerts.push(`${item.name}已逾期未缴 ${formatCnyInt(st.overdueAmount)}`);
      } else if (item.isEssentialBill && daysUntilDue >= 0 && daysUntilDue <= 3) {
        st.alert = "upcoming";
        nextAlerts.push(`${item.name}将于 ${daysUntilDue === 0 ? "今日" : `${daysUntilDue}天后`} 到期`);
      } else {
        st.alert = undefined;
      }
      stateMap.set(item.id, st);
    }

    hot = {
      ...hot,
      cash,
      subCards,
      itemStates: Array.from(stateMap.values()),
    };
  }

  // 3. 阶层模板日常流水 + 中国节日/生日收入 + 意外开支（按 40 天内跨天补算，基于种子随机确定性生成）
  if (effectiveGapDays > 0) {
    let cash = hot.cash;
    const eligibleLifestyle = LIFESTYLE_POOL.filter(t => t.tiers.includes(hot.tierTag));
    const seenUnexpectedMonths = new Set<string>(hot.lastUnexpectedMonth ? [hot.lastUnexpectedMonth] : []);
    let latestUnexpectedMonth = hot.lastUnexpectedMonth;

    for (let offset = 0; offset < effectiveGapDays; offset += 1) {
      const dayIso = addDaysIso(backfillStartIso, offset);
      const dayYm = dayIso.slice(0, 7);

      // 3a. 阶层日常零星消费（每日约 32% 概率发生 1 笔，金额严格按月均支出比例缩放；零钱不足自动从日常活期卡补扣）
      if (eligibleLifestyle.length > 0 && seededRandom(`${accountId}:life_p:${dayIso}`) < 0.32) {
        const tpl = eligibleLifestyle[seededInt(`${accountId}:life_idx:${dayIso}`, 0, eligibleLifestyle.length - 1)];
        const ratio = tpl.minRatio + seededRandom(`${accountId}:life_r:${dayIso}`) * (tpl.maxRatio - tpl.minRatio);
        const amt = Math.max(5, Math.round(hot.estMonthlySpend * ratio));
        if (cash < amt) {
          const covered = tryAutoCoverCashFromDemand(accountId, amt - cash, tpl.name);
          if (covered.covered > 0) {
            cash += covered.covered;
            if (covered.ledgerEntry) generatedEntries.push(covered.ledgerEntry);
          }
        }
        if (cash >= amt) {
          cash -= amt;
          generatedEntries.push({
            id: generateAccountRecordId("ls"),
            t: `${dayIso}T14:20:00.000Z`,
            d: "out",
            a: amt,
            c: tpl.category,
            n: tpl.name,
            src: "lifestyle",
          });
        }
      }

      // 3b. 节日与生日收入（直接复用 lib/calendar-china.ts）
      const calCtx = getRealCalendarDayContext(dayIso, { includeSchoolBreak: false });
      const prevCalCtx = getRealCalendarDayContext(addDaysIso(dayIso, -1), { includeSchoolBreak: false });
      const isHolidayFirstDay = Boolean(calCtx.holidayName && calCtx.holidayName !== prevCalCtx.holidayName);
      const isBirthday = Boolean(cold?.birthday && dayIso.slice(5) === cold.birthday);

      if (isHolidayFirstDay && /春节|元旦|中秋|国庆/.test(calCtx.holidayName || "")) {
        const bonusMult = /春节/.test(calCtx.holidayName || "") ? 0.28 : 0.08;
        const amt = Math.max(88, Math.round(hot.estMonthlySpend * bonusMult * (0.7 + seededRandom(`${accountId}:hol:${dayIso}`) * 0.6)));
        cash += amt;
        const title = `${calCtx.holidayName}红包礼金`;
        generatedEntries.push({
          id: generateAccountRecordId("hl"),
          t: `${dayIso}T10:00:00.000Z`,
          d: "in",
          a: amt,
          c: "节日礼金",
          n: title,
          src: "holiday",
        });
        if (dayIso === todayIso) {
          emitAccountNotice({
            accountId,
            title: "节日收入到账",
            message: `${hot.ownerName}收到「${title}」${formatCnyInt(amt)}`,
            kind: "income",
          });
        }
      }

      if (isBirthday) {
        const amt = Math.max(200, Math.round(hot.estMonthlySpend * 0.22 * (0.8 + seededRandom(`${accountId}:bday:${dayIso}`) * 0.5)));
        cash += amt;
        generatedEntries.push({
          id: generateAccountRecordId("bd"),
          t: `${dayIso}T09:30:00.000Z`,
          d: "in",
          a: amt,
          c: "生日礼金",
          n: "生日红包与礼金",
          src: "holiday",
        });
        if (dayIso === todayIso) {
          emitAccountNotice({
            accountId,
            title: "生日礼金到账",
            message: `${hot.ownerName}收到生日礼金 ${formatCnyInt(amt)}`,
            kind: "income",
          });
        }
      }

      // 3c. 意外开支池（每月最多 1 次，种子随机概率约 40%，按月均支出缩放）
      if (!seenUnexpectedMonths.has(dayYm) && seededRandom(`${accountId}:unexp_m:${dayYm}`) < 0.4) {
        const triggerDay = seededInt(`${accountId}:unexp_d:${dayYm}`, 4, 24);
        if (Number(dayIso.slice(8, 10)) === triggerDay) {
          seenUnexpectedMonths.add(dayYm);
          latestUnexpectedMonth = dayYm;
          const tpl = UNEXPECTED_POOL[seededInt(`${accountId}:unexp_i:${dayYm}`, 0, UNEXPECTED_POOL.length - 1)];
          const ratio = tpl.minRatio + seededRandom(`${accountId}:unexp_r:${dayYm}`) * (tpl.maxRatio - tpl.minRatio);
          const amt = Math.max(50, Math.round(hot.estMonthlySpend * ratio));
          const isWealthy = hot.tierTag === "affluent" || hot.tierTag === "wealthy";
          const label = isWealthy ? tpl.wealthyName : tpl.name;
          if (cash < amt) {
            const covered = tryAutoCoverCashFromDemand(accountId, amt - cash, label);
            if (covered.covered > 0) {
              cash += covered.covered;
              if (covered.ledgerEntry) generatedEntries.push(covered.ledgerEntry);
            }
          }
          if (cash >= amt) {
            cash -= amt;
            generatedEntries.push({
              id: generateAccountRecordId("ux"),
              t: `${dayIso}T16:10:00.000Z`,
              d: "out",
              a: amt,
              c: tpl.category,
              n: label,
              src: "unexpected",
            });
            if (diffDaysIso(dayIso, todayIso) <= 2) {
              emitAccountNotice({
                accountId,
                title: "意外开支提醒",
                message: `${hot.ownerName}发生意外支出「${label}」${formatCnyInt(amt)}`,
                kind: "expense",
              });
            }
          }
        }
      }
    }

    hot = {
      ...hot,
      cash,
      lastUnexpectedMonth: latestUnexpectedMonth,
      lastSettledDate: todayIso,
    };
    changed = true;
  }

  // 4. 合并离线补算期间过多的零碎自动流水（按周合并）
  if (generatedEntries.length > 0) {
    const compacted = mergeBackfillEntriesIfNeeded(generatedEntries);
    hot = {
      ...hot,
      ledger: [...compacted, ...hot.ledger].sort((a, b) => b.t.localeCompare(a.t)),
    };
    changed = true;
  }

  // 5. 三餐惰性评估（仅 self_buy / dine_out 生效；home_cook / canteen 不逐餐扣钱）
  const meals = ensureTodayMealState(hot, todayIso);
  if (meals.date !== hot.todayMeals.date) {
    hot = { ...hot, todayMeals: meals };
    changed = true;
  }
  if (hot.mealMode === "self_buy" || hot.mealMode === "dine_out") {
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const preferred: MealTier = hot.mealMode === "dine_out"
      ? "high"
      : hot.tierTag === "wealthy" || hot.tierTag === "affluent"
        ? "high"
        : hot.tierTag === "tight"
          ? "low"
          : "mid";
    const isAutoMeal = hot.ownerKind === "character" || hot.settings.lazyMealMode;

    for (const slot of MEAL_SLOTS) {
      const win = MEAL_WINDOWS[slot];
      const existingMeal = hot.todayMeals[slot];
      if (existingMeal) continue;

      if (nowMins > win.endMin) {
        // 饭点已过
        if (isAutoMeal) {
          hot = settleOneMealOnState(hot, slot, preferred, nowIso, { allowMissed: true });
          changed = true;
        } else {
          const wasReminded = hot.todayMeals.remindedSlots.includes(slot);
          if (!wasReminded) {
            // user 整个饭点都没上线（没收到过提醒）：按默认中档悄悄扣，不算漏餐
            hot = settleOneMealOnState(hot, slot, "mid", nowIso, { allowMissed: false, markQuiet: true });
            changed = true;
          } else {
            // 提醒过但未付款：记漏餐
            const nextStreak = Math.min(9, (hot.todayMeals.missedStreak || 0) + 1);
            hot = {
              ...hot,
              todayMeals: {
                ...hot.todayMeals,
                [slot]: { status: "missed", at: nowIso },
                missedStreak: nextStreak,
              },
            };
            changed = true;
          }
        }
      } else if (nowMins >= win.startMin && nowMins <= win.endMin) {
        // 当前正处于饭点内
        if (isAutoMeal) {
          hot = settleOneMealOnState(hot, slot, preferred, nowIso, { allowMissed: true });
          changed = true;
        } else if (!hot.todayMeals.remindedSlots.includes(slot)) {
          hot = {
            ...hot,
            todayMeals: {
              ...hot.todayMeals,
              remindedSlots: [...hot.todayMeals.remindedSlots, slot],
            },
          };
          nextAlerts.push(`到了${win.label}时间，记得选档用餐`);
          changed = true;
        } else {
          nextAlerts.push(`${win.label}尚未付款`);
        }
      }
    }
  }

  // 6. 跨月（每月 1 号及之后首次进入）本地生成上月月度小结
  if (hot.lastSummaryMonth && hot.lastSummaryMonth < currentMonth) {
    const summary = buildMonthlySummary(hot.lastSummaryMonth, hot);
    const filtered = hot.monthlySummaries.filter(m => m.month !== summary.month);
    hot = {
      ...hot,
      monthlySummaries: [summary, ...filtered].slice(0, ACCOUNT_MAX_MONTHLY_SUMMARIES),
      lastSummaryMonth: currentMonth,
      monthStartCash: hot.cash,
      monthStartNonCash: computeNonCashTotal(hot.nonCash, hot.id),
    };
    changed = true;
  } else if (!hot.lastSummaryMonth) {
    hot = { ...hot, lastSummaryMonth: currentMonth };
    changed = true;
  }

  if (JSON.stringify(hot.alerts) !== JSON.stringify(nextAlerts.slice(0, 5))) {
    hot = { ...hot, alerts: nextAlerts.slice(0, 5) };
    changed = true;
  }

  const finalHot = changed ? saveAccountHot(hot, hasExpiredRefund ? { immediate: true } : undefined) : hot;
  triggerFinanceLazySettlement(accountId, now);
  return loadAccountHot(accountId) ?? finalHot;
}

/** 供日历/生活系统读取的只读财务影响状态（漏餐、欠缴账单、停水停电、现金吃紧） */
export function getAccountLifeEffectSummary(accountId: string): AccountLifeEffectSummary {
  const hot = loadAccountHot(accountId);
  const cold = loadAccountProfileCold(accountId);
  if (!hot) {
    return {
      accountId,
      missedMealsStreak: 0,
      hasOverdueBills: false,
      overdueBillNames: [],
      hasWaterOrPowerCut: false,
      isCashTight: false,
      summaryNote: "",
    };
  }
  const overdueItems = hot.itemStates.filter(s => s.overdueAmount > 0);
  const overdueBillNames: string[] = [];
  let hasWaterOrPowerCut = false;

  for (const st of overdueItems) {
    const def = cold?.recurringItems.find(i => i.id === st.id);
    const name = def?.name || "账单";
    overdueBillNames.push(name);
    if ((def?.billKind === "water" || def?.billKind === "electricity" || def?.billKind === "utility") && st.overdueDays >= 3) {
      hasWaterOrPowerCut = true;
    }
  }

  const missedMealsStreak = hot.todayMeals.missedStreak || 0;
  const bankSummary = getSpendableBankSummary(hot.id);
  const liquidAvailable = hot.cash + bankSummary.spendableBankBalance;
  const isCashTight = liquidAvailable < Math.max(120, Math.round(hot.estMonthlySpend * 0.1));

  const notes: string[] = [];
  if (missedMealsStreak >= 2) notes.push(`连续漏餐${missedMealsStreak}顿，体力与精力下降`);
  else if (missedMealsStreak === 1) notes.push("刚刚漏了一顿饭，有些饿");
  if (hasWaterOrPowerCut) notes.push("因水电费逾期未缴，住所目前停水停电");
  else if (overdueBillNames.length > 0) notes.push(`有待缴逾期账单（${overdueBillNames.slice(0, 2).join("、")}）`);
  if (isCashTight) notes.push("手头现金吃紧，需要精打细算");

  return {
    accountId,
    missedMealsStreak,
    hasOverdueBills: overdueBillNames.length > 0,
    overdueBillNames,
    hasWaterOrPowerCut,
    isCashTight,
    summaryNote: notes.join("；"),
  };
}
