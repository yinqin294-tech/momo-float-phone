
// lib/finance-bank-engine.ts
// 阶段 A：银行与借条核心引擎
// - 全局银行画像 AI 生成与合理范围夹取（fin:bankprof）
// - 银行卡管理（6位密码校验/修改，主卡活期余额与自动补扣钩子）
// - 活期（按日计息、每月结息、取出结息、自动补扣）
// - 定期（非现金引用、提前支取按活期计息、到期转活期或自动续存）
// - 贷款（信用贷 vs 抵押贷额度计算、明细试算、抵押资产锁定、按月或到期一次还清、提前还款按实际天数计息）
// - 借条（向谁借/借给谁、0利率支持、提议->确认、还款、出借方免除转赠与记录、双方余额守恒）
// - 逾期与三档信用印象推导（每日罚息+本金比例封顶、离线35+天跳跃补算、查手机短信去重封顶）
// - 万事通客户经理咨询（点开才调独立 API 并缓存）
// - 财务画像生成时的金融初始化种子钩子（char + user 银行卡/密码/初始存款/贷款/公司/投资风格）

import { jsonrepair } from "jsonrepair";
import { formatIsoDate, parseIsoDate } from "./calendar-utils";
import { registerFinanceProfileSeedHook } from "./account-profile-engine";
import { earn, pay, settleAccountLazily } from "./account-settlement";
import { loadCharacters } from "./character-storage";
import {
  computeNonCashTotal,
  computeTotalAssets,
  formatCnyInt,
  generateAccountRecordId,
  loadAccountHot,
  loadAccountProfileCold,
  registerBankCardDirectSpendHook,
  registerBankCardTransferRefundHook,
  registerDemandAutoCover,
  registerFinanceLazySettler,
  registerSpendableBankSummaryHook,
  resolveNonCashAssetValue,
  saveAccountHot,
  saveAccountProfileCold,
  seededInt,
  toNonNegativeInt,
  toPositiveInt,
} from "./account-storage";
import { getCharAccountId, parseAccountId, USER_ACCOUNT_ID, type AccountLedgerEntry, type SubCard } from "./account-types";
import {
  auditAndRepairAccountFinance,
  computeHistoricalCardCreatedAt,
  distributeDemandByWeights,
  getTargetCardCountRange,
  inferOwnerAgeYears,
  synthesizeHistoricalMonthlySummaries,
  synthesizeRecentTemplateLedger,
} from "./finance-audit";
import { registerCompanyEntry } from "./finance-company-engine";
import { runCharacterDailyStockRebalance, settleStockMarketLazily } from "./finance-market-engine";
import {
  MAX_BANK_CARD_LEDGER,
  MAX_IOU_CONTRACTS,
  MAX_LOAN_CONTRACTS,
  MAX_TERM_CONTRACTS,
  appendFinanceSmsToCharacterPhone,
  buildDefaultBankProfile,
  buildInitialBankCard,
  buildOfficialBankCardLabel,
  clampNumber,
  computeAccountDemandTotal,
  computeAccountLiabilities,
  emitFinanceDomainEvent,
  findDailyBankCardIndex,
  getBankCardDisplayName,
  isPrivateStashCard,
  listNpcQuotaPoolCardsForHolder,
  loadAccountFinanceHot,
  loadBankProfile,
  loadFinanceGlobalSettings,
  replaceNpcQuotaPoolCardsForHolder,
  resolveFinanceApiConfig,
  saveAccountFinanceHot,
  saveBankProfile,
  syncAccountNonCashReferences,
} from "./finance-storage";
import type {
  AccountFinanceHot,
  BankCardItem,
  BankCardLedgerEntry,
  BankCardPurpose,
  BankCardTier,
  BankCardVisibility,
  BankProfileCold,
  CompanyScale,
  CreditImpression,
  FinanceContract,
  FinancePromptEventNote,
  InvestmentStyle,
  IouProposal,
  NpcQuotaPoolCard,
  RepaymentMode,
} from "./finance-types";
import { publishPrivateStashDiscoveredWorldEvent } from "./world-finance-bridge";

const MAX_FINANCE_BACKFILL_DAYS = 120;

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

function pushPromptEvent(
  events: FinancePromptEventNote[],
  note: FinancePromptEventNote,
): FinancePromptEventNote[] {
  const filtered = events.filter(e => !(e.kind === note.kind && e.fact === note.fact));
  return [note, ...filtered].slice(0, 4);
}

/** 统一写入单张银行卡紧凑流水（最多保留 15 条，守住 fin:<id> 6KB 红线） */
function appendBankCardLedger(
  card: BankCardItem,
  entry: {
    direction: "in" | "out";
    amount: number;
    note: string;
    category?: string;
    balanceAfter: number;
    cardTag?: string;
    atIso?: string;
  },
): BankCardItem {
  const record: BankCardLedgerEntry = {
    id: generateAccountRecordId("bc"),
    t: entry.atIso || new Date().toISOString(),
    d: entry.direction,
    a: Math.max(0, Math.round(entry.amount)),
    n: (entry.note || "银行卡交易").trim().slice(0, 26),
    c: (entry.category || "银行卡").trim().slice(0, 10),
    bal: Math.max(0, Math.round(entry.balanceAfter)),
    ...(entry.cardTag ? { card: entry.cardTag.slice(0, 16) } : {}),
  };
  return {
    ...card,
    demandBalance: Math.max(0, Math.round(entry.balanceAfter)),
    recentEntries: [record, ...(card.recentEntries || [])].slice(0, MAX_BANK_CARD_LEDGER),
  };
}

// ── 阶段 A.1：银行画像 AI 生成（全局一份，数值夹取，失败兜底） ─────────────────────────────

export async function generateBankProfileWithAI(): Promise<{
  ok: boolean;
  profile: BankProfileCold;
  error?: string;
}> {
  const api = resolveFinanceApiConfig();
  if (!api) {
    const def = saveBankProfile(buildDefaultBankProfile());
    return { ok: false, profile: def, error: "未配置可用 API，已使用默认银行画像。" };
  }
  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const raw = await sendLLMRequest(
      api,
      null,
      [
        {
          role: "system",
          content: [
            "你是虚拟手机金融系统的商业银行参数设定器。请生成一份写实且有都市格调的商业银行画像 JSON。",
            "数值参考范围：活期年化 0.002~0.006；定期 3 档（90天/180天/365天，年化 0.014~0.035）；信用贷年化区间 [0.05, 0.12]；抵押贷年化区间 [0.032, 0.06]；逾期日罚息率 0.0004~0.0008；罚息封顶占本金比例 0.25~0.35；客户经理名字与说话语气。",
            '只输出严格 JSON：{"bankName":"银行名称","demandAnnualRate":0.0035,"termTiers":[{"id":"term_3m","label":"3个月定期","days":90,"annualRate":0.0165},{"id":"term_6m","label":"6个月定期","days":180,"annualRate":0.0215},{"id":"term_1y","label":"1年期整存整取","days":365,"annualRate":0.0265}],"creditLoanRateRange":[0.055,0.115],"mortgageLoanRateRange":[0.035,0.058],"dailyPenaltyRate":0.0005,"penaltyCapRatio":0.3,"loanQuotaMultiplierRange":[0.35,0.75],"managerName":"姓名","managerTone":"语气描述"}',
          ].join("\n"),
        },
        { role: "user", content: "请生成全局商业银行画像 JSON。" },
      ],
      [],
      { characterName: "银行系统" },
      { appId: "finance_bank_profile", skipOutputRegex: true },
    );
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const parsed = JSON.parse(jsonrepair(cleaned)) as Partial<BankProfileCold>;
    const saved = saveBankProfile({
      ...buildDefaultBankProfile(),
      ...parsed,
      generatedBy: "ai",
      updatedAt: new Date().toISOString(),
    });
    return { ok: true, profile: saved };
  } catch (err) {
    const def = saveBankProfile(buildDefaultBankProfile());
    return {
      ok: false,
      profile: def,
      error: err instanceof Error ? err.message : "生成银行画像失败，已使用默认画像。",
    };
  }
}

// ── 银行卡与 6 位密码管理 ─────────────────────────────

export function verifyBankCardPassword(
  accountId: string,
  cardId: string,
  inputPassword: string,
): { ok: boolean; error?: string; card?: BankCardItem } {
  const fin = loadAccountFinanceHot(accountId);
  const card = fin.bankCards.find(c => c.id === cardId) || fin.bankCards[0];
  if (!card) return { ok: false, error: "未找到银行卡。" };
  if (card.password.trim() !== inputPassword.trim()) {
    return { ok: false, error: "银行卡 6 位密码不正确。" };
  }
  return { ok: true, card };
}

export function updateBankCardPassword(params: {
  accountId: string;
  cardId: string;
  newPassword: string;
  passwordHint?: string;
}): { ok: boolean; error?: string } {
  const clean = params.newPassword.replace(/\D/g, "");
  if (clean.length !== 6) {
    return { ok: false, error: "银行卡密码必须是 6 位纯数字。" };
  }
  const fin = loadAccountFinanceHot(params.accountId);
  const idx = fin.bankCards.findIndex(c => c.id === params.cardId);
  if (idx < 0) return { ok: false, error: "未找到对应银行卡。" };
  const nextCards = [...fin.bankCards];
  nextCards[idx] = {
    ...nextCards[idx],
    password: clean,
    ...(params.passwordHint !== undefined ? { passwordHint: params.passwordHint.trim().slice(0, 32) } : {}),
  };
  saveAccountFinanceHot({ ...fin, bankCards: nextCards }, { immediate: true });
  return { ok: true };
}

export function addBankCardToAccount(params: {
  accountId: string;
  cardLabel?: string;
  alias?: string;
  purpose?: BankCardPurpose;
  visibility?: BankCardVisibility;
  password: string;
  passwordHint?: string;
  cardTier?: BankCardTier;
}): { ok: boolean; card?: BankCardItem; error?: string } {
  const fin = loadAccountFinanceHot(params.accountId);
  const cleanPwd = params.password.replace(/\D/g, "");
  if (cleanPwd.length !== 6) {
    return { ok: false, error: "银行卡密码需为 6 位数字。" };
  }
  const bank = loadBankProfile();
  const purpose: BankCardPurpose = params.purpose ?? (fin.bankCards.length === 0 ? "daily" : "savings");
  const visibility: BankCardVisibility = params.visibility ?? (purpose === "stash" ? "private" : "normal");
  const rawLabel = (params.cardLabel || "").trim();
  const inferredTier: BankCardTier =
    params.cardTier ??
    (/黑卡|黑金|百夫长|私行|无限/.test(rawLabel)
      ? "black"
      : /白金|尊享|钻石|金卡/.test(rawLabel)
        ? "platinum"
        : "standard");
  const officialLabel = buildOfficialBankCardLabel(bank, inferredTier, purpose);
  const alias = (params.alias || (rawLabel && rawLabel !== officialLabel ? rawLabel : "")).trim().slice(0, 10) || undefined;
  const tail = String(seededInt(`${params.accountId}:card:${Date.now()}:${fin.bankCards.length}`, 1001, 9998));
  const card: BankCardItem = {
    id: generateAccountRecordId("card"),
    bankName: bank.bankName,
    cardNumber: inferredTier === "black" ? `6228 88** **** ${tail}` : `6228 **** ${tail}`,
    cardLabel: officialLabel,
    ...(alias ? { alias } : {}),
    purpose,
    visibility,
    ...(visibility === "private" ? { discovered: false } : {}),
    isStoryNewCard: true,
    cardTier: inferredTier,
    demandBalance: 0,
    unsettledInterest: 0,
    password: cleanPwd,
    passwordHint: (params.passwordHint || "").trim().slice(0, 32),
    isPrimary: fin.bankCards.length === 0,
    createdAt: new Date().toISOString(),
  };
  saveAccountFinanceHot({ ...fin, bankCards: [...fin.bankCards, card] }, { immediate: true });
  return { ok: true, card };
}

/** 解锁/发现角色的私房卡（验证 6 位密码后标记已发现并触发剧情候选事件，密码绝不进提示词） */
export function unlockPrivateStashCard(params: {
  accountId: string;
  cardId: string;
  password: string;
  discovererName?: string;
}): { ok: boolean; card?: BankCardItem; error?: string } {
  const fin = loadAccountFinanceHot(params.accountId);
  const idx = fin.bankCards.findIndex(c => c.id === params.cardId);
  if (idx < 0) return { ok: false, error: "未找到该银行卡。" };
  const target = fin.bankCards[idx];
  if (target.password.trim() !== params.password.trim()) {
    return { ok: false, error: "私房卡 6 位密码不正确。" };
  }
  const wasDiscovered = Boolean(target.discovered);
  const updated: BankCardItem = { ...target, discovered: true };
  const nextCards = fin.bankCards.map((c, i) => (i === idx ? updated : c));
  const parsed = parseAccountId(params.accountId);
  let nextEvents = [...fin.recentEvents];
  if (!wasDiscovered && parsed.kind === "character" && parsed.characterId) {
    const hot = loadAccountHot(params.accountId);
    const label = updated.alias || updated.cardLabel;
    nextEvents = pushPromptEvent(nextEvents, {
      kind: "stash_discovered",
      date: formatIsoDate(new Date()),
      fact: `藏起来的私房卡「${label.slice(0, 10)}」被发现了`,
    });
    publishPrivateStashDiscoveredWorldEvent({
      characterId: parsed.characterId,
      characterName: hot?.ownerName || "角色",
      cardAliasOrLabel: label,
      discovererName: params.discovererName,
    });
  }
  saveAccountFinanceHot({ ...fin, bankCards: nextCards, recentEvents: nextEvents }, { immediate: true });
  return { ok: true, card: updated };
}

export function setDemandAutoCoverEnabled(accountId: string, enabled: boolean): AccountFinanceHot {
  const fin = loadAccountFinanceHot(accountId);
  return saveAccountFinanceHot(
    {
      ...fin,
      settings: { ...fin.settings, autoCoverFromDemand: enabled },
    },
    { immediate: true },
  );
}

// ── 阶段 A.3：活期存款（随存随取、取出时结息、自动补扣） ─────────────────────────────

export function depositToDemand(params: {
  accountId: string;
  amount: number;
  cardId?: string;
  note?: string;
}): { ok: boolean; error?: string; demandBalanceAfter?: number; cashAfter?: number } {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, error: "存入金额必须是正整数。" };

  const hot = settleAccountLazily(params.accountId);
  if (hot.cash < amount) {
    return { ok: false, error: `钱包可用现金不足（当前 ${formatCnyInt(hot.cash)}）。` };
  }

  const fin = settleFinanceLazily(params.accountId);
  const cards = fin.bankCards.length ? [...fin.bankCards] : [buildInitialBankCard(params.accountId, 0)];
  const targetIdx = params.cardId ? Math.max(0, cards.findIndex(c => c.id === params.cardId)) : 0;
  const card = cards[targetIdx];

  const payRes = pay(params.accountId, {
    amount,
    title: params.note || `转入${card.bankName}活期(${card.cardNumber.slice(-4)})`,
    category: "银行存取",
    source: "bank",
    paymentMethod: "wallet",
  });
  if (!payRes.ok) return { ok: false, error: payRes.error };

  const nextBal = card.demandBalance + amount;
  cards[targetIdx] = appendBankCardLedger(card, {
    direction: "in",
    amount,
    note: params.note || "钱包转入活期",
    category: "存款",
    balanceAfter: nextBal,
  });
  const savedFin = saveAccountFinanceHot({ ...fin, bankCards: cards }, { immediate: true });
  return {
    ok: true,
    demandBalanceAfter: computeAccountDemandTotal(savedFin),
    cashAfter: payRes.cashAfter,
  };
}

export function withdrawFromDemand(params: {
  accountId: string;
  amount: number;
  cardId?: string;
  cardPassword?: string;
  skipPasswordCheck?: boolean;
  note?: string;
}): {
  ok: boolean;
  error?: string;
  settledInterest?: number;
  demandBalanceAfter?: number;
  cashAfter?: number;
} {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, error: "取出金额必须是正整数。" };

  const fin = settleFinanceLazily(params.accountId);
  const cards = [...fin.bankCards];
  const targetIdx = params.cardId ? cards.findIndex(c => c.id === params.cardId) : 0;
  const card = cards[targetIdx >= 0 ? targetIdx : 0];
  if (!card) return { ok: false, error: "未找到银行卡。" };

  if (!params.skipPasswordCheck && params.cardPassword !== undefined) {
    if (card.password.trim() !== params.cardPassword.trim()) {
      return { ok: false, error: "银行卡 6 位密码错误，无法取出。" };
    }
  }

  if (card.demandBalance < amount) {
    return { ok: false, error: `该卡活期余额不足（当前 ${formatCnyInt(card.demandBalance)}）。` };
  }

  const idx = targetIdx >= 0 ? targetIdx : 0;
  const settledInterest = Math.floor(card.unsettledInterest || 0);
  const remainUnsettled = Math.max(0, (card.unsettledInterest || 0) - settledInterest);

  const nextBal = card.demandBalance - amount;
  cards[idx] = {
    ...appendBankCardLedger(card, {
      direction: "out",
      amount,
      note: params.note || "活期取出至钱包",
      category: "取款",
      balanceAfter: nextBal,
    }),
    unsettledInterest: remainUnsettled,
  };

  saveAccountFinanceHot({ ...fin, bankCards: cards }, { immediate: true });

  const earnRes = earn(params.accountId, {
    amount,
    title: params.note || `从${card.bankName}(${card.cardNumber.slice(-4)})取出活期`,
    category: "银行存取",
    source: "bank",
  });

  if (settledInterest >= 1) {
    earn(params.accountId, {
      amount: settledInterest,
      title: `${card.bankName}活期支取结息`,
      category: "银行利息",
      source: "bank",
    });
  }

  return {
    ok: true,
    settledInterest,
    demandBalanceAfter: cards.reduce((s, c) => s + c.demandBalance, 0),
    cashAfter: (earnRes.cashAfter || 0) + settledInterest,
  };
}

// ── 银行卡真实转账原子接口（扣款、日常卡入账、原路退卡 + 查手机动账短信） ─────────────────────────────

/** 从指定银行卡（或自动路由日常卡/普通活期卡）扣款用于转账/红包 */
export function debitBankCardForTransfer(params: {
  accountId: string;
  cardId?: string;
  amount: number;
  cardPassword?: string;
  allowPrivateStash?: boolean;
  skipPasswordCheck?: boolean;
  note: string;
  txId: string;
}): {
  ok: boolean;
  error?: string;
  card?: BankCardItem;
  cardDisplayLabel?: string;
  demandTotalAfter?: number;
} {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, error: "扣款金额必须是正整数。" };

  const fin = settleFinanceLazily(params.accountId);
  const cards = [...fin.bankCards];
  if (cards.length === 0) return { ok: false, error: "当前账户尚未开通银行卡。" };

  let targetIdx = -1;
  if (params.cardId) {
    targetIdx = cards.findIndex(c => c.id === params.cardId);
    if (targetIdx < 0) return { ok: false, error: "未找到所选银行卡。" };
  } else {
    // 未指定卡时优先路由日常卡，再回退其他非私房活期卡（余额够者优先）
    const dailyIdx = findDailyBankCardIndex(cards);
    if (dailyIdx >= 0 && !isPrivateStashCard(cards[dailyIdx]) && cards[dailyIdx].demandBalance >= amount) {
      targetIdx = dailyIdx;
    } else {
      targetIdx = cards.findIndex(c => !isPrivateStashCard(c) && c.demandBalance >= amount);
      if (targetIdx < 0) targetIdx = dailyIdx >= 0 ? dailyIdx : 0;
    }
  }

  const card = cards[targetIdx];
  if (isPrivateStashCard(card)) {
    if (!params.allowPrivateStash) {
      return { ok: false, error: "私房卡受保护，不参与自动扣款或默认渠道，需本人手动选择并验证密码。" };
    }
    if (!params.skipPasswordCheck) {
      if (!params.cardPassword || card.password.trim() !== params.cardPassword.trim()) {
        return { ok: false, error: "动用私房卡需要输入正确的 6 位卡片密码。" };
      }
    }
  }

  if (card.demandBalance < amount) {
    return {
      ok: false,
      error: `${getBankCardDisplayName(card)} 余额不足（当前 ${formatCnyInt(card.demandBalance)}）。`,
    };
  }

  const updatedCard: BankCardItem = appendBankCardLedger(card, {
    direction: "out",
    amount,
    note: params.note || "银行卡转出",
    category: "银行卡转账",
    balanceAfter: card.demandBalance - amount,
  });
  cards[targetIdx] = updatedCard;
  const savedFin = saveAccountFinanceHot({ ...fin, bankCards: cards }, { immediate: true });

  const tail = card.cardNumber.slice(-4);
  void appendFinanceSmsToCharacterPhone({
    accountId: params.accountId,
    eventDedupKey: `card_out:${params.txId}`,
    senderName: card.bankName,
    text: `【${card.bankName}】您尾号${tail}的${card.cardLabel}支取${formatCnyInt(amount)}（${params.note.slice(0, 14)}），当前活期余额${formatCnyInt(updatedCard.demandBalance)}。`,
  });

  return {
    ok: true,
    card: updatedCard,
    cardDisplayLabel: getBankCardDisplayName(updatedCard),
    demandTotalAfter: computeAccountDemandTotal(savedFin),
  };
}

/** 银行渠道转账收款：默认入账对方日常卡（无卡则回退钱包零钱） */
export function creditBankCardForTransfer(params: {
  accountId: string;
  amount: number;
  note: string;
  txId: string;
  preferredCardId?: string;
}): {
  ok: boolean;
  creditedToBankCard: boolean;
  card?: BankCardItem;
  cardDisplayLabel?: string;
} {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, creditedToBankCard: false };

  const fin = settleFinanceLazily(params.accountId);
  if (fin.bankCards.length === 0) {
    return { ok: true, creditedToBankCard: false };
  }
  const cards = [...fin.bankCards];
  let targetIdx = params.preferredCardId ? cards.findIndex(c => c.id === params.preferredCardId) : -1;
  if (targetIdx < 0) {
    targetIdx = findDailyBankCardIndex(cards);
  }
  if (targetIdx < 0) {
    return { ok: true, creditedToBankCard: false };
  }

  const card = cards[targetIdx];
  const updatedCard: BankCardItem = appendBankCardLedger(card, {
    direction: "in",
    amount,
    note: params.note || "银行卡入账",
    category: "银行卡收款",
    balanceAfter: card.demandBalance + amount,
  });
  cards[targetIdx] = updatedCard;
  saveAccountFinanceHot({ ...fin, bankCards: cards }, { immediate: true });

  const tail = card.cardNumber.slice(-4);
  void appendFinanceSmsToCharacterPhone({
    accountId: params.accountId,
    eventDedupKey: `card_in:${params.txId}`,
    senderName: card.bankName,
    text: `【${card.bankName}】您尾号${tail}的${card.cardLabel}入账${formatCnyInt(amount)}（${params.note.slice(0, 14)}），当前活期余额${formatCnyInt(updatedCard.demandBalance)}。`,
  });

  return {
    ok: true,
    creditedToBankCard: true,
    card: updatedCard,
    cardDisplayLabel: getBankCardDisplayName(updatedCard),
  };
}

/** 银行卡转账拒收/24h超时原路退回原卡（原卡不存在则退回日常卡） */
export function refundBankCardForTransfer(params: {
  accountId: string;
  cardId?: string;
  amount: number;
  title: string;
  txId: string;
}): { ok: boolean; refundedToBankCard: boolean; cardLabel?: string } {
  const res = creditBankCardForTransfer({
    accountId: params.accountId,
    amount: params.amount,
    note: params.title,
    txId: `rf_${params.txId}`,
    preferredCardId: params.cardId,
  });
  return {
    ok: res.ok,
    refundedToBankCard: res.creditedToBankCard,
    cardLabel: res.cardDisplayLabel,
  };
}

registerBankCardTransferRefundHook(refundBankCardForTransfer);

// 自动补扣：严格只从日常卡与普通活期卡取，私房卡永不参与自动补扣
registerDemandAutoCover((accountId, shortfall, reason) => {
  const fin = loadAccountFinanceHot(accountId);
  if (!fin.settings.autoCoverFromDemand) return { covered: 0 };

  const eligibleIndices: number[] = [];
  const dailyIdx = findDailyBankCardIndex(fin.bankCards);
  if (dailyIdx >= 0 && !isPrivateStashCard(fin.bankCards[dailyIdx])) {
    eligibleIndices.push(dailyIdx);
  }
  fin.bankCards.forEach((card, idx) => {
    if (idx !== dailyIdx && !isPrivateStashCard(card)) {
      eligibleIndices.push(idx);
    }
  });

  const eligibleTotal = eligibleIndices.reduce((s, idx) => s + toNonNegativeInt(fin.bankCards[idx].demandBalance), 0);
  if (eligibleTotal < shortfall) return { covered: 0 };

  let remainingToCover = shortfall;
  const nowIso = new Date().toISOString();
  const isSubCardCover = reason.startsWith("副卡·");
  const cardTag = isSubCardCover ? reason.slice(0, 16) : undefined;
  let primaryCoveredCard: BankCardItem | undefined;
  const nextCards = fin.bankCards.map(c => ({ ...c }));
  for (const idx of eligibleIndices) {
    if (remainingToCover <= 0) break;
    const card = nextCards[idx];
    if (card.demandBalance <= 0) continue;
    const deduct = Math.min(card.demandBalance, remainingToCover);
    remainingToCover -= deduct;
    const updated = appendBankCardLedger(card, {
      direction: "out",
      amount: deduct,
      note: isSubCardCover ? `${reason}消费扣款` : `自动补扣（${reason.slice(0, 12)}）`,
      category: isSubCardCover ? "副卡支出" : "活期补扣",
      balanceAfter: card.demandBalance - deduct,
      cardTag,
      atIso: nowIso,
    });
    nextCards[idx] = updated;
    if (!primaryCoveredCard) primaryCoveredCard = updated;
  }

  if (remainingToCover > 0) return { covered: 0 };

  saveAccountFinanceHot({ ...fin, bankCards: nextCards }, { immediate: true });
  const ledgerEntry: AccountLedgerEntry = {
    id: generateAccountRecordId("cov"),
    t: nowIso,
    d: "in",
    a: shortfall,
    c: "活期补扣",
    n: `日常活期卡自动补扣（${reason.slice(0, 10)}）`,
    src: "bank",
    ...(primaryCoveredCard ? { bankCardId: primaryCoveredCard.id, bal: primaryCoveredCard.demandBalance } : {}),
  };
  return { covered: shortfall, ledgerEntry };
});

/** 从非私房银行卡直接消费扣款并写入该卡流水（严格保护私房卡，绝不参与默认或自动消费扣款） */
export function debitBankCardForSpend(params: {
  accountId: string;
  cardId?: string;
  amount: number;
  title: string;
  category?: string;
  cardTag?: string;
  txId?: string;
}): {
  ok: boolean;
  error?: string;
  cardId?: string;
  cardLabel?: string;
  balanceAfter?: number;
} {
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) return { ok: false, error: "扣款金额必须是正整数。" };

  const fin = settleFinanceLazily(params.accountId);
  const cards = [...fin.bankCards];
  if (cards.length === 0) return { ok: false, error: "当前账户尚未开通银行卡。" };

  let targetIdx = -1;
  if (params.cardId) {
    targetIdx = cards.findIndex(c => c.id === params.cardId);
    if (targetIdx < 0) return { ok: false, error: "未找到所选银行卡。" };
    if (isPrivateStashCard(cards[targetIdx])) {
      return { ok: false, error: "私房卡受保护，不参与消费自动扣款。" };
    }
  } else {
    const dailyIdx = findDailyBankCardIndex(cards);
    if (dailyIdx >= 0 && !isPrivateStashCard(cards[dailyIdx]) && cards[dailyIdx].demandBalance >= amount) {
      targetIdx = dailyIdx;
    } else {
      // 其余非私房卡按余额从高到低优先挑余额充足的卡
      let bestIdx = -1;
      let bestBal = -1;
      cards.forEach((c, idx) => {
        if (!isPrivateStashCard(c) && c.demandBalance >= amount && c.demandBalance > bestBal) {
          bestIdx = idx;
          bestBal = c.demandBalance;
        }
      });
      targetIdx = bestIdx;
    }
  }

  if (targetIdx < 0) {
    return { ok: false, error: "可用银行卡余额不足。" };
  }

  const card = cards[targetIdx];
  if (isPrivateStashCard(card)) {
    return { ok: false, error: "私房卡受保护，不参与消费自动扣款。" };
  }
  if (card.demandBalance < amount) {
    return {
      ok: false,
      error: `${getBankCardDisplayName(card)} 余额不足（当前 ${formatCnyInt(card.demandBalance)}）。`,
    };
  }

  const nowIso = new Date().toISOString();
  const nextBal = card.demandBalance - amount;
  const updatedCard = appendBankCardLedger(card, {
    direction: "out",
    amount,
    note: params.cardTag ? `${params.cardTag}·${params.title}` : params.title,
    category: params.cardTag ? "副卡支出" : (params.category || "银行卡消费"),
    balanceAfter: nextBal,
    cardTag: params.cardTag,
    atIso: nowIso,
  });
  cards[targetIdx] = updatedCard;
  saveAccountFinanceHot({ ...fin, bankCards: cards }, { immediate: true });

  const tail = card.cardNumber.slice(-4);
  void appendFinanceSmsToCharacterPhone({
    accountId: params.accountId,
    eventDedupKey: `card_spend:${params.txId || updatedCard.recentEntries?.[0]?.id || Date.now()}`,
    senderName: card.bankName,
    text: `【${card.bankName}】您尾号${tail}的${card.cardLabel}${params.cardTag ? `(${params.cardTag})` : ""}消费支出${formatCnyInt(amount)}（${params.title.slice(0, 14)}），当前活期余额${formatCnyInt(nextBal)}。`,
  });

  return {
    ok: true,
    cardId: updatedCard.id,
    cardLabel: getBankCardDisplayName(updatedCard),
    balanceAfter: nextBal,
  };
}

registerBankCardDirectSpendHook(debitBankCardForSpend);

registerSpendableBankSummaryHook(accountId => {
  const fin = loadAccountFinanceHot(accountId);
  const spendableCards = fin.bankCards
    .filter(c => !isPrivateStashCard(c))
    .map(c => ({
      id: c.id,
      label: c.alias?.trim() || c.cardLabel,
      tail: c.cardNumber.slice(-4),
      balance: toNonNegativeInt(c.demandBalance),
    }));
  const spendableBankBalance = spendableCards.reduce((sum, c) => sum + c.balance, 0);
  return { spendableBankBalance, cards: spendableCards };
});

// ── 阶段 A.4：定期存款（非现金类引用、提前取出只给活期利息、到期转活期或自动续存） ─────────────────────────────

export function createTermDeposit(params: {
  accountId: string;
  amount: number;
  tierId: string;
  autoRollover?: boolean;
  fromSource?: "demand" | "cash";
}): { ok: boolean; contract?: FinanceContract; error?: string } {
  const amount = toPositiveInt(params.amount);
  if (amount < 100) return { ok: false, error: "定期存款起存金额为 ¥100。" };

  const bank = loadBankProfile();
  const tier = bank.termTiers.find(t => t.id === params.tierId) || bank.termTiers[0];
  if (!tier) return { ok: false, error: "未找到定期存期档位。" };

  const fin = settleFinanceLazily(params.accountId);
  const activeTermCount = fin.contracts.filter(c => c.kind === "term" && c.status === "active").length;
  if (activeTermCount >= MAX_TERM_CONTRACTS) {
    return { ok: false, error: `每个账户最多同时持有 ${MAX_TERM_CONTRACTS} 笔定期存单。` };
  }

  const todayIso = formatIsoDate(new Date());
  const useDemand = params.fromSource !== "cash" && computeAccountDemandTotal(fin) >= amount;

  let nextCards = [...fin.bankCards];
  if (useDemand) {
    let rem = amount;
    nextCards = nextCards.map(c => {
      if (rem <= 0 || c.demandBalance <= 0) return c;
      const cut = Math.min(c.demandBalance, rem);
      rem -= cut;
      return { ...c, demandBalance: c.demandBalance - cut };
    });
  } else {
    const hot = settleAccountLazily(params.accountId);
    if (hot.cash < amount) {
      return { ok: false, error: `可用现金与活期余额均不足 ${formatCnyInt(amount)}。` };
    }
    const payRes = pay(params.accountId, {
      amount,
      title: `办理${bank.bankName}${tier.label}`,
      category: "定期存款",
      source: "bank",
    });
    if (!payRes.ok) return { ok: false, error: payRes.error };
  }

  const endDate = addDaysIso(todayIso, tier.days);
  const contract: FinanceContract = {
    id: generateAccountRecordId("term"),
    kind: "term",
    counterpartyKind: "bank",
    counterpartyId: "bank",
    counterpartyName: bank.bankName,
    principal: amount,
    remainingPrincipal: amount,
    annualRate: tier.annualRate,
    startDate: todayIso,
    endDate,
    repaymentMode: "lump_sum",
    status: "active",
    accruedInterest: 0,
    overdueDays: 0,
    penaltyInterest: 0,
    autoRollover: Boolean(params.autoRollover),
    termTierId: tier.id,
    note: tier.label,
    lastAccruedDate: todayIso,
  };

  saveAccountFinanceHot(
    {
      ...fin,
      bankCards: nextCards,
      contracts: [contract, ...fin.contracts],
    },
    { immediate: true },
  );
  syncAccountNonCashReferences(params.accountId);
  emitFinanceDomainEvent("contract", {
    accountId: params.accountId,
    summary: `新建${tier.label} ${formatCnyInt(amount)}，到期日 ${endDate}`,
  });
  return { ok: true, contract };
}

export function toggleTermAutoRollover(
  accountId: string,
  contractId: string,
  autoRollover: boolean,
): { ok: boolean; error?: string } {
  const fin = loadAccountFinanceHot(accountId);
  const idx = fin.contracts.findIndex(c => c.id === contractId && c.kind === "term");
  if (idx < 0) return { ok: false, error: "未找到该定期存单。" };
  const next = [...fin.contracts];
  next[idx] = { ...next[idx], autoRollover };
  saveAccountFinanceHot({ ...fin, contracts: next }, { immediate: true });
  return { ok: true };
}

export function redeemTermDeposit(params: {
  accountId: string;
  contractId: string;
  toCashDirectly?: boolean;
}): { ok: boolean; principal?: number; interest?: number; isEarly?: boolean; error?: string } {
  const fin = settleFinanceLazily(params.accountId);
  const idx = fin.contracts.findIndex(c => c.id === params.contractId && c.kind === "term" && c.status === "active");
  if (idx < 0) return { ok: false, error: "定期存单不存在或已支取。" };

  const contract = fin.contracts[idx];
  const isPledged = fin.contracts.some(
    c => c.kind === "loan" && (c.status === "active" || c.status === "overdue") && c.collateralAssetId === "ref_term_all",
  );
  if (isPledged) {
    return { ok: false, error: "定期存单当前处于抵押贷款锁定状态，还清抵押贷款前不可提前支取。" };
  }

  const bank = loadBankProfile();
  const todayIso = formatIsoDate(new Date());
  const isEarly = todayIso < contract.endDate;
  const heldDays = Math.max(1, diffDaysIso(contract.startDate, isEarly ? todayIso : contract.endDate));
  const effectiveRate = isEarly ? bank.demandAnnualRate : contract.annualRate;
  const interest = Math.max(0, Math.round(contract.principal * (effectiveRate / 365) * heldDays));
  const totalPayout = contract.principal + interest;

  const nextContracts = [...fin.contracts];
  nextContracts[idx] = {
    ...contract,
    remainingPrincipal: 0,
    accruedInterest: interest,
    status: "settled",
    lastAccruedDate: todayIso,
  };

  let nextCards = [...fin.bankCards];
  if (params.toCashDirectly) {
    earn(params.accountId, {
      amount: totalPayout,
      title: `${contract.note || "定期存单"}${isEarly ? "提前支取" : "到期兑付"}(含息${formatCnyInt(interest)})`,
      category: "定期兑付",
      source: "bank",
    });
  } else {
    if (!nextCards.length) nextCards = [buildInitialBankCard(params.accountId, 0)];
    nextCards[0] = {
      ...nextCards[0],
      demandBalance: nextCards[0].demandBalance + totalPayout,
    };
    if (interest > 0) {
      const hot = loadAccountHot(params.accountId);
      if (hot) {
        const noteEntry: AccountLedgerEntry = {
          id: generateAccountRecordId("tm"),
          t: new Date().toISOString(),
          d: "in",
          a: interest,
          c: "定期结息",
          n: `${contract.note || "定期"}${isEarly ? "提前支取(活期息)" : "到期"}本息转入活期卡`,
          src: "bank",
        };
        saveAccountHot({ ...hot, ledger: [noteEntry, ...hot.ledger] });
      }
    }
  }

  saveAccountFinanceHot(
    {
      ...fin,
      bankCards: nextCards,
      contracts: nextContracts,
    },
    { immediate: true },
  );
  syncAccountNonCashReferences(params.accountId);
  emitFinanceDomainEvent("contract", {
    accountId: params.accountId,
    summary: `定期存单${isEarly ? "提前支取" : "到期结清"}，本金 ${formatCnyInt(contract.principal)}，利息 ${formatCnyInt(interest)}`,
  });
  return { ok: true, principal: contract.principal, interest, isEarly };
}

// ── 阶段 A.5：贷款（信用贷 vs 抵押贷、额度计算、借款前试算明细、提前还款） ─────────────────────────────

export type LoanQuotaSummary = {
  creditImpression: CreditImpression;
  totalAssets: number;
  unpledgedNonCashValue: number;
  annualStableIncome: number;
  /** 总贷款授信额度上限（所有未还贷款本金合计不可超过此值） */
  maxTotalLoanQuota: number;
  /** 信用贷可用上限（额度较小） */
  maxCreditLoanQuota: number;
  /** 当前已用未还贷款本金 */
  currentLoanPrincipal: number;
  /** 剩余可借总额度 */
  remainingTotalQuota: number;
  /** 剩余可借信用贷额度 */
  remainingCreditQuota: number;
  /** 当前适用的信用贷年化利率 */
  creditAnnualRate: number;
  /** 当前适用的抵押贷年化利率 */
  mortgageAnnualRate: number;
};

export function computeLoanQuotaSummary(accountId: string): LoanQuotaSummary {
  const hot = settleAccountLazily(accountId);
  const cold = loadAccountProfileCold(accountId);
  const fin = loadAccountFinanceHot(accountId);
  const bank = loadBankProfile();

  const totalAssets = computeTotalAssets(hot);
  const unpledgedNonCashValue = hot.nonCash
    .filter(a => !a.pledgedByContractId)
    .reduce((s, a) => s + resolveNonCashAssetValue(a, accountId), 0);

  let annualIn = 0;
  if (cold?.recurringItems) {
    for (const item of cold.recurringItems) {
      if (item.direction !== "in") continue;
      const avg = (item.minAmount + item.maxAmount) / 2;
      const cnt = (item.minCount + item.maxCount) / 2;
      if (item.period === "daily") annualIn += avg * cnt * 365;
      else if (item.period === "weekly") annualIn += avg * cnt * 52;
      else if (item.period === "monthly") annualIn += avg * cnt * 12;
      else annualIn += avg * cnt;
    }
  }
  const annualStableIncome = Math.max(annualIn, hot.estMonthlySpend * 12);

  const [minMult, maxMult] = bank.loanQuotaMultiplierRange;
  const creditFactor =
    fin.creditImpression === "good"
      ? maxMult
      : fin.creditImpression === "normal"
        ? (minMult + maxMult) / 2
        : minMult * 0.55;

  const basePool = annualStableIncome * 0.8 + totalAssets * 0.65;
  const maxTotalLoanQuota = Math.max(5000, Math.round(basePool * creditFactor));
  const maxCreditLoanQuota = Math.max(
    2000,
    Math.min(Math.round(maxTotalLoanQuota * 0.35), Math.round(annualStableIncome * 0.45 * (creditFactor / maxMult))),
  );

  const currentLoanPrincipal = fin.contracts
    .filter(c => c.kind === "loan" && (c.status === "active" || c.status === "overdue"))
    .reduce((s, c) => s + toNonNegativeInt(c.remainingPrincipal), 0);

  const remainingTotalQuota = Math.max(0, maxTotalLoanQuota - currentLoanPrincipal);
  const currentCreditLoanPrincipal = fin.contracts
    .filter(c => c.kind === "loan" && !c.collateralAssetId && (c.status === "active" || c.status === "overdue"))
    .reduce((s, c) => s + toNonNegativeInt(c.remainingPrincipal), 0);
  const remainingCreditQuota = Math.max(0, Math.min(remainingTotalQuota, maxCreditLoanQuota - currentCreditLoanPrincipal));

  const pickRate = (range: [number, number]): number => {
    if (fin.creditImpression === "good") return range[0];
    if (fin.creditImpression === "normal") return Number(((range[0] + range[1]) / 2).toFixed(4));
    return range[1];
  };

  return {
    creditImpression: fin.creditImpression,
    totalAssets,
    unpledgedNonCashValue,
    annualStableIncome: Math.round(annualStableIncome),
    maxTotalLoanQuota,
    maxCreditLoanQuota,
    currentLoanPrincipal,
    remainingTotalQuota,
    remainingCreditQuota,
    creditAnnualRate: pickRate(bank.creditLoanRateRange),
    mortgageAnnualRate: pickRate(bank.mortgageLoanRateRange),
  };
}

export type LoanPreviewDetail = {
  principal: number;
  termDays: number;
  annualRate: number;
  repaymentMode: RepaymentMode;
  totalInterest: number;
  totalRepayment: number;
  periods: number;
  perPeriodPayment: number;
  collateralMaxLoan?: number;
};

/** 借款前先展示明细：本金、利息、到期总额、每期还款 */
export function previewLoanDetail(params: {
  accountId: string;
  principal: number;
  termDays: number;
  repaymentMode: RepaymentMode;
  collateralAssetId?: string;
}): LoanPreviewDetail {
  const quota = computeLoanQuotaSummary(params.accountId);
  const principal = Math.max(0, Math.round(params.principal));
  const termDays = Math.max(30, Math.round(params.termDays || 180));
  const isMortgage = Boolean(params.collateralAssetId);
  const annualRate = isMortgage ? quota.mortgageAnnualRate : quota.creditAnnualRate;

  const totalInterest = Math.max(1, Math.round(principal * (annualRate / 365) * termDays));
  const totalRepayment = principal + totalInterest;
  const periods = params.repaymentMode === "monthly" ? Math.max(1, Math.round(termDays / 30)) : 1;
  const perPeriodPayment = Math.ceil(totalRepayment / periods);

  let collateralMaxLoan: number | undefined;
  if (params.collateralAssetId) {
    const hot = loadAccountHot(params.accountId);
    const asset = hot?.nonCash.find(a => a.id === params.collateralAssetId);
    if (asset) {
      const val = resolveNonCashAssetValue(asset, params.accountId);
      collateralMaxLoan = Math.min(quota.remainingTotalQuota, Math.round(val * 0.7));
    }
  }

  return {
    principal,
    termDays,
    annualRate,
    repaymentMode: params.repaymentMode,
    totalInterest,
    totalRepayment,
    periods,
    perPeriodPayment,
    collateralMaxLoan,
  };
}

/** 确认申请银行贷款（信用贷或抵押贷，抵押期间对应非现金资产标记“已抵押”不可减持） */
export function applyForBankLoan(params: {
  accountId: string;
  principal: number;
  termDays: number;
  repaymentMode: RepaymentMode;
  collateralAssetId?: string;
  note?: string;
}): { ok: boolean; contract?: FinanceContract; error?: string } {
  const principal = toPositiveInt(params.principal);
  if (principal < 500) return { ok: false, error: "贷款最低申请本金为 ¥500。" };

  const fin = settleFinanceLazily(params.accountId);
  const activeLoans = fin.contracts.filter(
    c => c.kind === "loan" && (c.status === "active" || c.status === "overdue"),
  );
  if (activeLoans.length >= MAX_LOAN_CONTRACTS) {
    return { ok: false, error: `在途贷款笔数已达上限（最多 ${MAX_LOAN_CONTRACTS} 笔）。` };
  }

  const quota = computeLoanQuotaSummary(params.accountId);
  if (principal > quota.remainingTotalQuota) {
    return {
      ok: false,
      error: `申请金额超出剩余授信总额度（当前可借上限 ${formatCnyInt(quota.remainingTotalQuota)}）。`,
    };
  }

  const hot = settleAccountLazily(params.accountId);
  let collateralName: string | undefined;
  let collateralValue: number | undefined;

  if (params.collateralAssetId) {
    const asset = hot.nonCash.find(a => a.id === params.collateralAssetId);
    if (!asset) return { ok: false, error: "未找到所选抵押资产。" };
    if (asset.pledgedByContractId) {
      return { ok: false, error: `资产「${asset.name}」已在抵押中，不可重复抵押。` };
    }
    const val = resolveNonCashAssetValue(asset, params.accountId);
    const maxMortgage = Math.round(val * 0.7);
    if (principal > maxMortgage) {
      return {
        ok: false,
        error: `抵押贷金额不能超过该抵押物评估价的 70%（最高 ${formatCnyInt(maxMortgage)}）。`,
      };
    }
    collateralName = asset.name;
    collateralValue = val;
  } else {
    if (principal > quota.remainingCreditQuota) {
      return {
        ok: false,
        error: `信用贷额度不足（剩余信用贷上限 ${formatCnyInt(quota.remainingCreditQuota)}），大额资金周转建议使用非现金资产申请抵押贷。`,
      };
    }
  }

  const bank = loadBankProfile();
  const todayIso = formatIsoDate(new Date());
  const termDays = Math.max(30, Math.min(1095, Math.round(params.termDays || 180)));
  const endDate = addDaysIso(todayIso, termDays);
  const annualRate = params.collateralAssetId ? quota.mortgageAnnualRate : quota.creditAnnualRate;

  const contract: FinanceContract = {
    id: generateAccountRecordId("loan"),
    kind: "loan",
    counterpartyKind: "bank",
    counterpartyId: "bank",
    counterpartyName: bank.bankName,
    direction: "borrow",
    principal,
    remainingPrincipal: principal,
    annualRate,
    startDate: todayIso,
    endDate,
    repaymentMode: params.repaymentMode,
    status: "active",
    accruedInterest: 0,
    overdueDays: 0,
    penaltyInterest: 0,
    ...(params.collateralAssetId
      ? {
          collateralAssetId: params.collateralAssetId,
          collateralAssetName: collateralName,
          collateralValue,
        }
      : {}),
    note:
      params.note?.trim() ||
      (params.collateralAssetId ? `抵押贷款(${collateralName})` : "个人信用贷款"),
    lastAccruedDate: todayIso,
    lastMonthlyPaidYm: todayIso.slice(0, 7),
  };

  saveAccountFinanceHot(
    {
      ...fin,
      contracts: [contract, ...fin.contracts],
    },
    { immediate: true },
  );

  syncAccountNonCashReferences(params.accountId);

  earn(params.accountId, {
    amount: principal,
    title: `${bank.bankName}${params.collateralAssetId ? "抵押贷" : "信用贷"}放款`,
    category: "银行贷款",
    source: "bank",
  });

  emitFinanceDomainEvent("contract", {
    accountId: params.accountId,
    summary: `获批${params.collateralAssetId ? "抵押贷款" : "信用贷款"} ${formatCnyInt(principal)}`,
  });

  void appendFinanceSmsToCharacterPhone({
    accountId: params.accountId,
    eventDedupKey: `loan_new:${contract.id}`,
    senderName: bank.bankName,
    text: `【${bank.bankName}】您的${params.collateralAssetId ? `抵押贷款（抵押物：${collateralName}）` : "信用贷款"}${formatCnyInt(principal)}已放款至账户，年化利率${(annualRate * 100).toFixed(2)}%，到期日${endDate}。`,
    dateIso: todayIso,
  });

  return { ok: true, contract };
}

/**
 * 还款（支持银行贷款与借条；允许提前还款或部分/全额还款，提前还款按实际天数计息，结清后自动解除抵押标记）
 */
export function repayContract(params: {
  accountId: string;
  contractId: string;
  payPrincipal?: number;
}): {
  ok: boolean;
  paidTotal?: number;
  paidPrincipal?: number;
  paidInterest?: number;
  settled?: boolean;
  error?: string;
} {
  const fin = settleFinanceLazily(params.accountId);
  const idx = fin.contracts.findIndex(
    c =>
      c.id === params.contractId &&
      (c.kind === "loan" || (c.kind === "iou" && c.direction !== "lend")) &&
      (c.status === "active" || c.status === "overdue"),
  );
  if (idx < 0) return { ok: false, error: "未找到待还贷款或借条合约。" };

  const ct = fin.contracts[idx];
  const todayIso = formatIsoDate(new Date());

  const daysSinceAccrued = Math.max(0, diffDaysIso(ct.lastAccruedDate || ct.startDate, todayIso));
  const extraInterest =
    daysSinceAccrued > 0
      ? Math.round(ct.remainingPrincipal * (ct.annualRate / 365) * daysSinceAccrued)
      : 0;
  const totalInterestDue = toNonNegativeInt(ct.accruedInterest) + extraInterest + toNonNegativeInt(ct.penaltyInterest);

  const requestedPrincipal = params.payPrincipal
    ? Math.min(ct.remainingPrincipal, toPositiveInt(params.payPrincipal))
    : ct.remainingPrincipal;
  const totalToPay = requestedPrincipal + totalInterestDue;
  if (totalToPay <= 0) return { ok: false, error: "当前无待还金额。" };

  const payRes = pay(params.accountId, {
    amount: totalToPay,
    title: `偿还${ct.counterpartyName}${ct.kind === "loan" ? "贷款" : "借条"}(本金${formatCnyInt(requestedPrincipal)}${totalInterestDue > 0 ? `+息${formatCnyInt(totalInterestDue)}` : ""})`,
    category: ct.kind === "loan" ? "贷款还款" : "借条还款",
    source: ct.kind === "loan" ? "bank" : "iou",
  });
  if (!payRes.ok) {
    return { ok: false, error: payRes.error || "账户余额不足以偿还该笔款项。" };
  }

  if (ct.kind === "iou" && (ct.counterpartyId === USER_ACCOUNT_ID || ct.counterpartyId.startsWith("char:"))) {
    earn(ct.counterpartyId, {
      amount: totalToPay,
      title: `收到${loadAccountHot(params.accountId)?.ownerName || "对方"}归还借条`,
      category: "借条回款",
      source: "iou",
    });
    const lenderFin = loadAccountFinanceHot(ct.counterpartyId);
    const lenderContracts = lenderFin.contracts.map(lc => {
      if (lc.id !== ct.id) return lc;
      const nextRem = Math.max(0, lc.remainingPrincipal - requestedPrincipal);
      return {
        ...lc,
        remainingPrincipal: nextRem,
        accruedInterest: 0,
        penaltyInterest: 0,
        overdueDays: 0,
        status: nextRem === 0 ? ("settled" as const) : ("active" as const),
        lastAccruedDate: todayIso,
      };
    });
    saveAccountFinanceHot({ ...lenderFin, contracts: lenderContracts }, { immediate: true });
    syncAccountNonCashReferences(ct.counterpartyId);
  }

  const nextRemaining = Math.max(0, ct.remainingPrincipal - requestedPrincipal);
  const isSettled = nextRemaining === 0;
  const nextContracts = [...fin.contracts];
  nextContracts[idx] = {
    ...ct,
    remainingPrincipal: nextRemaining,
    accruedInterest: 0,
    penaltyInterest: 0,
    overdueDays: 0,
    status: isSettled ? "settled" : "active",
    lastAccruedDate: todayIso,
  };

  saveAccountFinanceHot({ ...fin, contracts: nextContracts }, { immediate: true });
  syncAccountNonCashReferences(params.accountId);

  emitFinanceDomainEvent("contract", {
    accountId: params.accountId,
    summary: `${ct.kind === "loan" ? "贷款" : "借条"}${isSettled ? "已结清" : "部分还款"} ${formatCnyInt(totalToPay)}`,
  });

  return {
    ok: true,
    paidTotal: totalToPay,
    paidPrincipal: requestedPrincipal,
    paidInterest: totalInterestDue,
    settled: isSettled,
  };
}

// ── 阶段 A.6：借条（向谁借/借给谁、利率可为 0、提议->确认、免除转赠与记录） ─────────────────────────────

/**
 * 发起借条提议（用户或角色均可发起，待对方确认或代码校验后生成双向合约并划转资金）
 */
export function proposeIou(params: {
  proposerAccountId: string;
  lenderAccountId: string;
  borrowerAccountId: string;
  principal: number;
  annualRate?: number;
  termDays?: number;
  repaymentMode?: RepaymentMode;
  note?: string;
  messageId?: string;
  /** 若由 AI 提议且 char 是出借人，代码校验 char 现金足够后可直接生效 */
  autoConfirmIfCharLender?: boolean;
}): {
  ok: boolean;
  proposal?: IouProposal;
  contract?: FinanceContract;
  error?: string;
} {
  const principal = toPositiveInt(params.principal);
  if (principal <= 0) return { ok: false, error: "借条金额必须是正整数。" };
  if (params.lenderAccountId === params.borrowerAccountId) {
    return { ok: false, error: "出借人与借款人不能是同一账户。" };
  }

  const lenderFin = loadAccountFinanceHot(params.lenderAccountId);
  const borrowerFin = loadAccountFinanceHot(params.borrowerAccountId);
  const activeBorrowerIous = borrowerFin.contracts.filter(
    c => c.kind === "iou" && (c.status === "active" || c.status === "overdue"),
  ).length;
  const activeLenderIous = lenderFin.contracts.filter(
    c => c.kind === "iou" && (c.status === "active" || c.status === "overdue"),
  ).length;
  if (activeBorrowerIous >= MAX_IOU_CONTRACTS || activeLenderIous >= MAX_IOU_CONTRACTS) {
    return { ok: false, error: `借条合约数量已达上限（每个账户最多 ${MAX_IOU_CONTRACTS} 笔）。` };
  }

  const lenderHot = settleAccountLazily(params.lenderAccountId);
  const borrowerHot = settleAccountLazily(params.borrowerAccountId);
  const proposerName =
    params.proposerAccountId === params.lenderAccountId ? lenderHot.ownerName : borrowerHot.ownerName;

  const annualRate = Number(clampNumber(params.annualRate ?? 0, 0, 0.24, 0).toFixed(4));
  const termDays = Math.max(1, Math.min(1095, Math.round(params.termDays || 30)));
  const repaymentMode: RepaymentMode = params.repaymentMode || "lump_sum";
  const note = (params.note || "日常周转借条").trim().slice(0, 36);

  const proposal: IouProposal = {
    id: generateAccountRecordId("ioup"),
    proposerAccountId: params.proposerAccountId,
    proposerName,
    lenderAccountId: params.lenderAccountId,
    lenderName: lenderHot.ownerName,
    borrowerAccountId: params.borrowerAccountId,
    borrowerName: borrowerHot.ownerName,
    principal,
    annualRate,
    termDays,
    repaymentMode,
    note,
    status: "pending",
    createdAt: new Date().toISOString(),
    ...(params.messageId ? { messageId: params.messageId } : {}),
  };

  // 将待确认借条写入双方 fin:<id>
  saveAccountFinanceHot(
    { ...lenderFin, iouProposals: [proposal, ...lenderFin.iouProposals] },
    { immediate: true },
  );
  const latestBorrowerFin = loadAccountFinanceHot(params.borrowerAccountId);
  saveAccountFinanceHot(
    { ...latestBorrowerFin, iouProposals: [proposal, ...latestBorrowerFin.iouProposals] },
    { immediate: true },
  );

  // 若 char 同意借钱给 user（AI 提议），代码校验 char 余额足够后立即生效
  if (params.autoConfirmIfCharLender && params.lenderAccountId.startsWith("char:")) {
    return confirmIouProposal({
      proposalId: proposal.id,
      actorAccountId: params.lenderAccountId,
      accept: true,
    });
  }

  return { ok: true, proposal };
}

/**
 * 确认或拒绝借条提议（确认时校验出借方现金/活期足够，扣出借方钱并入借款方账，双方各生成一张同 ID 借条合约）
 */
export function confirmIouProposal(params: {
  proposalId: string;
  actorAccountId: string;
  accept: boolean;
}): {
  ok: boolean;
  contract?: FinanceContract;
  proposal?: IouProposal;
  error?: string;
} {
  const actorFin = loadAccountFinanceHot(params.actorAccountId);
  const proposal = actorFin.iouProposals.find(p => p.id === params.proposalId);
  if (!proposal) return { ok: false, error: "未找到该借条提议。" };
  if (proposal.status !== "pending") {
    return { ok: false, error: `该借条已${proposal.status === "accepted" ? "生效" : "被拒绝"}。` };
  }

  const updateBothProposals = (nextStatus: "accepted" | "declined") => {
    for (const acctId of [proposal.lenderAccountId, proposal.borrowerAccountId]) {
      const f = loadAccountFinanceHot(acctId);
      saveAccountFinanceHot(
        {
          ...f,
          iouProposals: f.iouProposals.map(p =>
            p.id === proposal.id ? { ...p, status: nextStatus } : p,
          ),
        },
        { immediate: true },
      );
    }
  };

  if (!params.accept) {
    updateBothProposals("declined");
    return { ok: true, proposal: { ...proposal, status: "declined" } };
  }

  const lenderFin = loadAccountFinanceHot(proposal.lenderAccountId);
  const borrowerFin = loadAccountFinanceHot(proposal.borrowerAccountId);
  const lenderIous = lenderFin.contracts.filter(
    c => c.kind === "iou" && (c.status === "active" || c.status === "overdue"),
  ).length;
  const borrowerIous = borrowerFin.contracts.filter(
    c => c.kind === "iou" && (c.status === "active" || c.status === "overdue"),
  ).length;
  if (lenderIous >= MAX_IOU_CONTRACTS || borrowerIous >= MAX_IOU_CONTRACTS) {
    return { ok: false, error: `借条合约数已满（上限 ${MAX_IOU_CONTRACTS} 笔）。` };
  }

  // 扣出借方资金（走 pay，支持活期自动补扣）
  const payRes = pay(proposal.lenderAccountId, {
    amount: proposal.principal,
    title: `借出款项给${proposal.borrowerName}（${proposal.note}）`,
    category: "借条出借",
    source: "iou",
  });
  if (!payRes.ok) {
    return {
      ok: false,
      error: `${proposal.lenderName}可用余额不足 ${formatCnyInt(proposal.principal)}，借条无法生效。`,
    };
  }

  // 入账借款方资金
  earn(proposal.borrowerAccountId, {
    amount: proposal.principal,
    title: `向${proposal.lenderName}借入款项（${proposal.note}）`,
    category: "借条借入",
    source: "iou",
  });

  const todayIso = formatIsoDate(new Date());
  const endDate = addDaysIso(todayIso, proposal.termDays);
  const contractId = generateAccountRecordId("iou");

  const borrowerContract: FinanceContract = {
    id: contractId,
    kind: "iou",
    counterpartyKind: proposal.lenderAccountId === USER_ACCOUNT_ID ? "user" : "character",
    counterpartyId: proposal.lenderAccountId,
    counterpartyName: proposal.lenderName,
    direction: "borrow",
    principal: proposal.principal,
    remainingPrincipal: proposal.principal,
    annualRate: proposal.annualRate,
    startDate: todayIso,
    endDate,
    repaymentMode: proposal.repaymentMode,
    status: "active",
    accruedInterest: 0,
    overdueDays: 0,
    penaltyInterest: 0,
    note: proposal.note,
    lastAccruedDate: todayIso,
  };

  const lenderContract: FinanceContract = {
    ...borrowerContract,
    counterpartyKind: proposal.borrowerAccountId === USER_ACCOUNT_ID ? "user" : "character",
    counterpartyId: proposal.borrowerAccountId,
    counterpartyName: proposal.borrowerName,
    direction: "lend",
  };

  const freshBorrowerFin = loadAccountFinanceHot(proposal.borrowerAccountId);
  saveAccountFinanceHot(
    {
      ...freshBorrowerFin,
      contracts: [borrowerContract, ...freshBorrowerFin.contracts],
      iouProposals: freshBorrowerFin.iouProposals.filter(p => p.id !== proposal.id),
      recentEvents: pushPromptEvent(freshBorrowerFin.recentEvents, {
        kind: "contract",
        date: todayIso,
        fact: `与${proposal.lenderName}达成借条(借入)，到期日${endDate}`,
      }),
    },
    { immediate: true },
  );

  const freshLenderFin = loadAccountFinanceHot(proposal.lenderAccountId);
  saveAccountFinanceHot(
    {
      ...freshLenderFin,
      contracts: [lenderContract, ...freshLenderFin.contracts],
      iouProposals: freshLenderFin.iouProposals.filter(p => p.id !== proposal.id),
      recentEvents: pushPromptEvent(freshLenderFin.recentEvents, {
        kind: "contract",
        date: todayIso,
        fact: `借给${proposal.borrowerName}一笔款项，到期日${endDate}`,
      }),
    },
    { immediate: true },
  );

  // 同步刷新双方非现金资产引用（债主资产增加「应收款项」，借款方同步更新负债与资产快照）
  syncAccountNonCashReferences(proposal.borrowerAccountId);
  syncAccountNonCashReferences(proposal.lenderAccountId);

  // 写入角色查手机短信
  for (const acctId of [proposal.borrowerAccountId, proposal.lenderAccountId]) {
    if (acctId.startsWith("char:")) {
      const isBorrower = acctId === proposal.borrowerAccountId;
      void appendFinanceSmsToCharacterPhone({
        accountId: acctId,
        eventDedupKey: `iou_active:${contractId}`,
        senderName: loadBankProfile().bankName,
        text: `【电子借条凭证】您与${isBorrower ? proposal.lenderName : proposal.borrowerName}的借条已生效（${isBorrower ? "借入" : "出借"}本金${formatCnyInt(proposal.principal)}，年化${(proposal.annualRate * 100).toFixed(1)}%，到期日${endDate}）。`,
        dateIso: todayIso,
      });
    }
  }

  emitFinanceDomainEvent("contract", {
    accountId: proposal.borrowerAccountId,
    summary: `借条已生效：${proposal.borrowerName}向${proposal.lenderName}借款 ${formatCnyInt(proposal.principal)}`,
  });

  return {
    ok: true,
    contract: borrowerContract,
    proposal: { ...proposal, status: "accepted" },
  };
}

/**
 * 出借方免除借条：将借条标记为 forgiven，双方各写入一条“借条免除转赠与”记录，不额外增减现金（出借时已完成资金划转，双方余额严格守恒）
 */
export function forgiveIouContract(params: {
  lenderAccountId: string;
  contractId: string;
}): { ok: boolean; forgivenAmount?: number; error?: string } {
  const lenderFin = settleFinanceLazily(params.lenderAccountId);
  const idx = lenderFin.contracts.findIndex(
    c =>
      c.id === params.contractId &&
      c.kind === "iou" &&
      c.direction === "lend" &&
      (c.status === "active" || c.status === "overdue"),
  );
  if (idx < 0) return { ok: false, error: "只有该笔借条的出借方可以免除未结清借条。" };

  const contract = lenderFin.contracts[idx];
  const forgivenAmount =
    toNonNegativeInt(contract.remainingPrincipal) +
    toNonNegativeInt(contract.accruedInterest) +
    toNonNegativeInt(contract.penaltyInterest);
  const borrowerAccountId = contract.counterpartyId;
  const todayIso = formatIsoDate(new Date());
  const nowIso = new Date().toISOString();

  // 更新出借方合约为 forgiven
  const nextLenderContracts = [...lenderFin.contracts];
  nextLenderContracts[idx] = {
    ...contract,
    remainingPrincipal: 0,
    accruedInterest: 0,
    penaltyInterest: 0,
    overdueDays: 0,
    status: "forgiven",
    lastAccruedDate: todayIso,
  };
  saveAccountFinanceHot(
    {
      ...lenderFin,
      contracts: nextLenderContracts,
      recentEvents: pushPromptEvent(lenderFin.recentEvents, {
        kind: "contract",
        date: todayIso,
        fact: `免除了${contract.counterpartyName}的借条，转为赠与`,
      }),
    },
    { immediate: true },
  );

  // 更新借款方合约为 forgiven
  const borrowerFin = loadAccountFinanceHot(borrowerAccountId);
  const nextBorrowerContracts = borrowerFin.contracts.map(c =>
    c.id === contract.id
      ? {
          ...c,
          remainingPrincipal: 0,
          accruedInterest: 0,
          penaltyInterest: 0,
          overdueDays: 0,
          status: "forgiven" as const,
          lastAccruedDate: todayIso,
        }
      : c,
  );
  saveAccountFinanceHot(
    {
      ...borrowerFin,
      contracts: nextBorrowerContracts,
      recentEvents: pushPromptEvent(borrowerFin.recentEvents, {
        kind: "contract",
        date: todayIso,
        fact: `${loadAccountHot(params.lenderAccountId)?.ownerName || "对方"}免除了你的借条，转为赠与`,
      }),
    },
    { immediate: true },
  );

  // 在双方账户流水各写一条 0 现金变动的“借条免除转赠与”凭证记录（保证双方现金余额绝对守恒）
  const lenderHot = loadAccountHot(params.lenderAccountId);
  if (lenderHot) {
    const giftRecord: AccountLedgerEntry = {
      id: generateAccountRecordId("fgv"),
      t: nowIso,
      d: "out",
      a: forgivenAmount,
      c: "借条转赠与",
      n: `免除${contract.counterpartyName}借条转赠与(已借出款项免还)`,
      src: "iou",
    };
    saveAccountHot({ ...lenderHot, ledger: [giftRecord, ...lenderHot.ledger] }, { immediate: true });
  }

  const borrowerHot = loadAccountHot(borrowerAccountId);
  if (borrowerHot) {
    const giftRecord: AccountLedgerEntry = {
      id: generateAccountRecordId("fgv"),
      t: nowIso,
      d: "in",
      a: forgivenAmount,
      c: "借条转赠与",
      n: `${lenderHot?.ownerName || "对方"}免除借条转为赠与`,
      src: "iou",
    };
    saveAccountHot({ ...borrowerHot, ledger: [giftRecord, ...borrowerHot.ledger] }, { immediate: true });
  }

  syncAccountNonCashReferences(params.lenderAccountId);
  syncAccountNonCashReferences(borrowerAccountId);

  emitFinanceDomainEvent("contract", {
    accountId: borrowerAccountId,
    summary: `借条已免除并转为赠与记录（金额 ${formatCnyInt(forgivenAmount)}）`,
  });

  return { ok: true, forgivenAmount };
}

// ── 阶段 A.7 & A.13：逾期罚息封顶、三档信用印象推导、离线跳跃补算 ─────────────────────────────

export function deriveCreditImpression(
  contracts: FinanceContract[],
  overdueHistoryCount: number,
  lastOverdueDate: string | undefined,
  todayIso: string,
): CreditImpression {
  const borrowerContracts = contracts.filter(c => c.kind === "loan" || c.direction !== "lend");
  const hasCurrentOverdue = borrowerContracts.some(c => c.status === "overdue" && c.overdueDays > 0);
  if (hasCurrentOverdue) {
    const maxOverdue = Math.max(...borrowerContracts.map(c => c.overdueDays || 0));
    return maxOverdue >= 5 || overdueHistoryCount >= 2 ? "bad" : "normal";
  }
  if (!overdueHistoryCount || !lastOverdueDate) return "good";
  const cleanDays = Math.max(0, diffDaysIso(lastOverdueDate, todayIso));
  // 随无逾期时间缓慢恢复：超过 45 天恢复为好，15~45 天为一般，15 天内 jika 历史逾期多则为差/一般
  if (cleanDays >= 45) return "good";
  if (cleanDays >= 15) return "normal";
  return overdueHistoryCount >= 2 ? "bad" : "normal";
}

/**
 * 金融系统惰性离线补算（支持离线 35+ 天零卡顿跳跃补算）：
 * 1. 推进全局股市每日行情（最多补 30 天）与非上市公司估值微幅波动
 * 2. 活期按日计息，跨月或每月结息日入账一条活期结息流水并写查手机短信
 * 3. 定期存单到期按到期日直接跳转（转入活期或自动续存，不逐日空转扫描）
 * 4. 贷款与借条：按实际天数补算利息；按月还款跨月自动尝还；到期未还次日起每日加罚息并遵守 penaltyCapRatio * principal 封顶
 * 5. 到期前 3 天内、逾期、结息、定期到期写入查手机短信（同事件同日去重、50 条封顶）与提示词事件段
 * 6. 触发角色每日惰性炒股调仓（不调 AI）
 */
export function settleFinanceLazily(accountId: string, now: Date = new Date()): AccountFinanceHot {
  settleStockMarketLazily(now);

  let fin = loadAccountFinanceHot(accountId);
  const bank = loadBankProfile();
  const todayIso = formatIsoDate(now);
  const todayYm = todayIso.slice(0, 7);

  const rawGap = diffDaysIso(fin.lastSettledDate || todayIso, todayIso);
  const gapDays = Math.max(0, Math.min(MAX_FINANCE_BACKFILL_DAYS, rawGap));

  let changed = false;
  let nextCards = fin.bankCards.length
    ? fin.bankCards.map(c => ({ ...c }))
    : [buildInitialBankCard(accountId, 0)];
  let nextContracts = fin.contracts.map(c => ({ ...c }));
  let nextEvents = [...fin.recentEvents];
  let overdueHistoryCount = fin.overdueHistoryCount || 0;
  let lastOverdueDate = fin.lastOverdueDate;

  // 1. 活期按天数补算利息
  if (gapDays > 0) {
    const dailyDemandRate = bank.demandAnnualRate / 365;
    nextCards = nextCards.map(card => {
      if (card.demandBalance <= 0) return card;
      const added = card.demandBalance * dailyDemandRate * gapDays;
      return {
        ...card,
        unsettledInterest: Number(((card.unsettledInterest || 0) + added).toFixed(4)),
      };
    });
    changed = true;
  }

  // 1b. 活期每月结息一次（跨月时将满 1 元的累计利息入账主卡活期，并记一条流水 + 短信）
  if (fin.lastInterestSettledYm !== todayYm) {
    let totalSettledInterest = 0;
    nextCards = nextCards.map(card => {
      const whole = Math.floor(card.unsettledInterest || 0);
      if (whole >= 1) {
        totalSettledInterest += whole;
        return {
          ...card,
          demandBalance: card.demandBalance + whole,
          unsettledInterest: Number(((card.unsettledInterest || 0) - whole).toFixed(4)),
        };
      }
      return card;
    });
    if (totalSettledInterest >= 1) {
      const hot = loadAccountHot(accountId);
      if (hot) {
        const entry: AccountLedgerEntry = {
          id: generateAccountRecordId("int"),
          t: `${todayIso}T09:00:00.000Z`,
          d: "in",
          a: totalSettledInterest,
          c: "银行结息",
          n: `${bank.bankName}活期月度结息入账`,
          src: "bank",
        };
        saveAccountHot({ ...hot, ledger: [entry, ...hot.ledger] });
      }
      void appendFinanceSmsToCharacterPhone({
        accountId,
        eventDedupKey: `demand_int:${todayYm}`,
        senderName: bank.bankName,
        text: `【${bank.bankName}】您尾号${nextCards[0]?.cardNumber.slice(-4) || "8888"}储蓄卡完成月度活期结息，入账利息${formatCnyInt(totalSettledInterest)}。`,
        dateIso: todayIso,
      });
    }
    changed = true;
  }

  // 2. 定期存单到期跳跃结算（按到期日直接跳转，支持离线跨多期续存）
  for (let i = 0; i < nextContracts.length; i += 1) {
    let ct = nextContracts[i];
    if (ct.kind !== "term" || ct.status !== "active") continue;

    let safety = 0;
    while (ct.status === "active" && todayIso >= ct.endDate && safety < 6) {
      safety += 1;
      const termDays = Math.max(1, diffDaysIso(ct.startDate, ct.endDate));
      const maturityInterest = Math.max(1, Math.round(ct.principal * (ct.annualRate / 365) * termDays));
      const maturityDate = ct.endDate;

      const dailyCardIdx = Math.max(0, findDailyBankCardIndex(nextCards));
      if (ct.autoRollover) {
        // 自动续存：利息转入日常卡，本金按原档期起算下一期
        nextCards[dailyCardIdx] = {
          ...nextCards[dailyCardIdx],
          demandBalance: nextCards[dailyCardIdx].demandBalance + maturityInterest,
        };
        const nextEnd = addDaysIso(maturityDate, termDays);
        ct = {
          ...ct,
          startDate: maturityDate,
          endDate: nextEnd,
          accruedInterest: 0,
          lastAccruedDate: maturityDate,
        };
        nextEvents = pushPromptEvent(nextEvents, {
          kind: "contract",
          date: maturityDate,
          fact: `一笔定期存单到期已自动续存，结息已入日常卡`,
        });
      } else {
        // 默认到期本息转入日常卡
        const payout = ct.principal + maturityInterest;
        nextCards[dailyCardIdx] = {
          ...nextCards[dailyCardIdx],
          demandBalance: nextCards[dailyCardIdx].demandBalance + payout,
        };
        ct = {
          ...ct,
          remainingPrincipal: 0,
          accruedInterest: maturityInterest,
          status: "settled",
          lastAccruedDate: maturityDate,
        };
        nextEvents = pushPromptEvent(nextEvents, {
          kind: "contract",
          date: maturityDate,
          fact: `一笔定期存单已到期，本息已自动转入活期账户`,
        });
      }

      const hot = loadAccountHot(accountId);
      if (hot) {
        const entry: AccountLedgerEntry = {
          id: generateAccountRecordId("tmat"),
          t: `${maturityDate}T09:15:00.000Z`,
          d: "in",
          a: maturityInterest,
          c: "定期结息",
          n: `${ct.note || "定期存单"}到期${ct.autoRollover ? "续存结息" : "本息转活期"}`,
          src: "bank",
        };
        saveAccountHot({ ...hot, ledger: [entry, ...hot.ledger] });
      }

      void appendFinanceSmsToCharacterPhone({
        accountId,
        eventDedupKey: `term_mat:${ct.id}:${maturityDate}`,
        senderName: bank.bankName,
        text: `【${bank.bankName}】您的「${ct.note || "定期存单"}」（本金${formatCnyInt(ct.principal)}）已于${maturityDate}到期，结息${formatCnyInt(maturityInterest)}，已${ct.autoRollover ? "自动续存" : "本息转入活期账户"}。`,
        dateIso: maturityDate,
      });

      emitFinanceDomainEvent("contract", {
        accountId,
        summary: `定期存单到期${ct.autoRollover ? "续存" : "转活期"}`,
      });
      changed = true;
    }
    nextContracts[i] = ct;
  }

  // 3. 贷款与借条：按天数补算正常利息、按月分期自动扣款、到期逾期天数与罚息封顶跳跃补算
  for (let i = 0; i < nextContracts.length; i += 1) {
    let ct = nextContracts[i];
    if ((ct.kind !== "loan" && ct.kind !== "iou") || (ct.status !== "active" && ct.status !== "overdue")) {
      continue;
    }

    const lastAccrued = ct.lastAccruedDate || ct.startDate;
    const elapsed = Math.max(0, diffDaysIso(lastAccrued, todayIso));

    if (elapsed > 0) {
      // 3a. 正常计息只计到 min(todayIso, endDate)
      const normalEnd = todayIso <= ct.endDate ? todayIso : ct.endDate;
      const normalDays = Math.max(0, diffDaysIso(lastAccrued, normalEnd));
      if (normalDays > 0 && ct.annualRate > 0) {
        const addInt = Math.round(ct.remainingPrincipal * (ct.annualRate / 365) * normalDays);
        ct = {
          ...ct,
          accruedInterest: toNonNegativeInt(ct.accruedInterest) + addInt,
        };
      }
      ct = { ...ct, lastAccruedDate: todayIso };
      changed = true;
    }

    // 3b. 按月还款（repaymentMode === "monthly"）且本账户是借款人时，跨月自动尝试扣一期
    const isBorrower = ct.kind === "loan" || ct.direction !== "lend";
    if (isBorrower && ct.repaymentMode === "monthly" && ct.lastMonthlyPaidYm !== todayYm && todayIso <= ct.endDate) {
      const totalDays = Math.max(30, diffDaysIso(ct.startDate, ct.endDate));
      const totalMonths = Math.max(1, Math.round(totalDays / 30));
      const monthPrincipal = Math.min(ct.remainingPrincipal, Math.ceil(ct.principal / totalMonths));
      const monthDue = monthPrincipal + toNonNegativeInt(ct.accruedInterest);
      if (monthDue > 0) {
        // 先落盘当期已结息/定期转活期的卡余额，确保自动补扣读到最新活期且不被后续覆盖
        fin = saveAccountFinanceHot({ ...fin, bankCards: nextCards, contracts: nextContracts });
        const payRes = pay(accountId, {
          amount: monthDue,
          title: `${ct.counterpartyName}${ct.kind === "loan" ? "贷款" : "借条"}月供扣款`,
          category: "月供还款",
          source: ct.kind === "loan" ? "bank" : "iou",
        });
        fin = loadAccountFinanceHot(accountId);
        nextCards = fin.bankCards.map(c => ({ ...c }));
        if (payRes.ok) {
          const nextRem = Math.max(0, ct.remainingPrincipal - monthPrincipal);
          ct = {
            ...ct,
            remainingPrincipal: nextRem,
            accruedInterest: 0,
            lastMonthlyPaidYm: todayYm,
            status: nextRem === 0 ? "settled" : ct.status,
          };
          if (ct.kind === "iou" && ct.counterpartyId) {
            earn(ct.counterpartyId, {
              amount: monthDue,
              title: "收到借条月供回款",
              category: "借条回款",
              source: "iou",
            });
            const lenderFin = loadAccountFinanceHot(ct.counterpartyId);
            const lenderContracts = lenderFin.contracts.map(lc => {
              if (lc.id !== ct.id) return lc;
              const lenderRem = Math.max(0, lc.remainingPrincipal - monthPrincipal);
              return {
                ...lc,
                remainingPrincipal: lenderRem,
                accruedInterest: 0,
                lastMonthlyPaidYm: todayYm,
                status: lenderRem === 0 ? ("settled" as const) : lc.status,
                lastAccruedDate: todayIso,
              };
            });
            saveAccountFinanceHot({ ...lenderFin, contracts: lenderContracts }, { immediate: true });
            syncAccountNonCashReferences(ct.counterpartyId);
          }
          changed = true;
        }
      }
    }

    // 3c. 到期临近提醒（距离到期 1~3 天内）
    if (ct.status === "active") {
      const daysToMaturity = diffDaysIso(todayIso, ct.endDate);
      if (daysToMaturity >= 0 && daysToMaturity <= 3 && isBorrower) {
        const label = ct.kind === "loan" ? `${bank.bankName}贷款` : `与${ct.counterpartyName}的借条`;
        nextEvents = pushPromptEvent(nextEvents, {
          kind: "contract",
          date: todayIso,
          fact: `${label}将在${daysToMaturity === 0 ? "今日" : `${daysToMaturity}天后`}到期`,
        });
        void appendFinanceSmsToCharacterPhone({
          accountId,
          eventDedupKey: `due_soon:${ct.id}:${ct.endDate}`,
          senderName: ct.kind === "loan" ? bank.bankName : "客户经理",
          text: `【到期提醒】您有一笔${label}（待还本金${formatCnyInt(ct.remainingPrincipal)}）将于${ct.endDate}到期，请提前备足资金。`,
          dateIso: todayIso,
        });
        changed = true;
      }
    }

    // 3d. 逾期判定与罚息封顶补算（到期次日开始每天加罚息，累计罚息封顶 = penaltyCapRatio * principal）
    if (ct.status !== "settled" && todayIso > ct.endDate && ct.remainingPrincipal > 0) {
      const totalOverdueDays = Math.max(1, diffDaysIso(ct.endDate, todayIso));
      const penaltyCap = Math.round(ct.principal * bank.penaltyCapRatio);
      const rawPenalty = Math.round(ct.remainingPrincipal * bank.dailyPenaltyRate * totalOverdueDays);
      const cappedPenalty = Math.min(penaltyCap, rawPenalty);

      const wasOverdue = ct.status === "overdue";
      ct = {
        ...ct,
        status: "overdue",
        overdueDays: totalOverdueDays,
        penaltyInterest: cappedPenalty,
      };

      if (!wasOverdue && isBorrower) {
        overdueHistoryCount += 1;
        lastOverdueDate = addDaysIso(ct.endDate, 1);
        emitFinanceDomainEvent("overdue", {
          accountId,
          summary: `${ct.kind === "loan" ? "银行贷款" : "借条"}已逾期 ${totalOverdueDays} 天`,
        });
      }

      if (isBorrower) {
        const label = ct.kind === "loan" ? "银行贷款" : `对${ct.counterpartyName}的借条`;
        nextEvents = pushPromptEvent(nextEvents, {
          kind: "overdue",
          date: todayIso,
          fact: `${label}已逾期${totalOverdueDays}天，正在计收逾期罚息`,
        });

        const isSevere = totalOverdueDays >= 7;
        void appendFinanceSmsToCharacterPhone({
          accountId,
          eventDedupKey: `${isSevere ? "urge" : "overdue"}:${ct.id}:${todayIso}`,
          senderName: ct.kind === "loan" ? bank.managerName || "客户经理" : bank.bankName,
          text: isSevere
            ? `【催收函】${bank.bankName}客户经理${bank.managerName}提醒您：您的${label}已逾期${totalOverdueDays}天，累计罚息${formatCnyInt(cappedPenalty)}${cappedPenalty >= penaltyCap ? "(已达封顶)" : ""}，请尽快处理以免影响信用评估。`
            : `【逾期提醒】您的${label}已逾期${totalOverdueDays}天，当前待还本金${formatCnyInt(ct.remainingPrincipal)}，罚息${formatCnyInt(cappedPenalty)}，请及时还款。`,
          dateIso: todayIso,
        });
      } else {
        nextEvents = pushPromptEvent(nextEvents, {
          kind: "overdue",
          date: todayIso,
          fact: `${ct.counterpartyName}借你的借条已逾期${totalOverdueDays}天`,
        });
      }
      changed = true;
    }

    nextContracts[i] = ct;
  }

  // 4. 推导三档信用印象（好 / 一般 / 差）
  const nextCredit = deriveCreditImpression(
    nextContracts,
    overdueHistoryCount,
    lastOverdueDate,
    todayIso,
  );
  if (nextCredit !== fin.creditImpression || overdueHistoryCount !== fin.overdueHistoryCount) {
    changed = true;
  }

  if (changed || fin.lastSettledDate !== todayIso || fin.lastInterestSettledYm !== todayYm) {
    fin = saveAccountFinanceHot(
      {
        ...fin,
        bankCards: nextCards,
        contracts: nextContracts,
        creditImpression: nextCredit,
        overdueHistoryCount,
        lastOverdueDate,
        recentEvents: nextEvents,
        lastSettledDate: todayIso,
        lastInterestSettledYm: todayYm,
      },
      { immediate: gapDays > 0 },
    );
    syncAccountNonCashReferences(accountId);
  }

  // 5. 若跨天，执行角色每日惰性炒股调仓（不调 AI）
  if (gapDays > 0 && accountId !== USER_ACCOUNT_ID) {
    runCharacterDailyStockRebalance(accountId, todayIso);
  }

  return fin;
}

// 注册金融惰性结算器到 account-storage，使每次账户结算自动联动金融结算
registerFinanceLazySettler((accountId, now) => {
  settleFinanceLazily(accountId, now);
});

// ── 阶段 A.10：万事通客户经理咨询（点开才调独立 API 并缓存） ─────────────────────────────

export async function askBankManagerAdvice(params: {
  accountId: string;
  question?: string;
}): Promise<{ ok: boolean; managerName: string; answer: string; error?: string }> {
  const bank = loadBankProfile();
  const fin = settleFinanceLazily(params.accountId);
  const hot = settleAccountLazily(params.accountId);
  const quota = computeLoanQuotaSummary(params.accountId);
  const q = (params.question || "请帮我评估当前资产配置、存贷结构与现金流风险").trim().slice(0, 60);

  const api = resolveFinanceApiConfig();
  if (!api) {
    const demand = computeAccountDemandTotal(fin);
    const liab = computeAccountLiabilities(fin);
    const fallbackAnswer = `您好，我是${bank.bankName}客户经理${bank.managerName}。您当前可用现金${formatCnyInt(hot.cash)}，活期存款${formatCnyInt(demand)}，总负债${formatCnyInt(liab)}，信用印象为「${fin.creditImpression === "good" ? "良好" : fin.creditImpression === "normal" ? "一般" : "偏紧"}」。建议保持活期自动补扣开启以防账单逾期，闲置资金可配置${bank.termTiers[1]?.label || "定期存单"}。`;
    saveAccountFinanceHot({
      ...fin,
      managerAdviceCache: { question: q, answer: fallbackAnswer, at: new Date().toISOString() },
    });
    return { ok: true, managerName: bank.managerName, answer: fallbackAnswer };
  }

  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const contextSummary = {
      客户姓名: hot.ownerName,
      阶层: hot.tierLabel,
      可用现金: hot.cash,
      银行卡活期存款: computeAccountDemandTotal(fin),
      总资产: quota.totalAssets,
      当前负债: computeAccountLiabilities(fin),
      信用印象: fin.creditImpression,
      可借总额度: quota.remainingTotalQuota,
      在途合约数: fin.contracts.filter(c => c.status === "active" || c.status === "overdue").length,
      客户咨询问题: q,
    };
    const raw = await sendLLMRequest(
      api,
      null,
      [
        {
          role: "system",
          content: `你是「${bank.bankName}」的专属万事通客户经理「${bank.managerName}」。说话风格：${bank.managerTone}。请根据客户的真实资产与合约数据，用 2~3 句话给出专业、贴心、具体的财务或信贷建议（不超过 150 字），不要使用 markdown 列表。`,
        },
        { role: "user", content: JSON.stringify(contextSummary) },
      ],
      [],
      { characterName: bank.managerName },
      { appId: "finance_manager_consult", skipOutputRegex: true },
    );
    const answer = raw.replace(/[\r\n]+/g, " ").trim().slice(0, 210);
    saveAccountFinanceHot(
      {
        ...fin,
        managerAdviceCache: { question: q, answer, at: new Date().toISOString() },
      },
      { immediate: true },
    );
    return { ok: true, managerName: bank.managerName, answer };
  } catch (err) {
    return {
      ok: false,
      managerName: bank.managerName,
      answer: fin.managerAdviceCache?.answer || "客户经理线路繁忙，请稍后再试。",
      error: err instanceof Error ? err.message : "咨询失败",
    };
  }
}

// ── 阶段 A.9 & B.2 & C.5：财务画像生成时的金融初始化种子钩子（char + user 联动） ─────────────────────────────

registerFinanceProfileSeedHook((accountId, ownerName, rawJson, profile) => {
  const finRaw =
    rawJson.finance && typeof rawJson.finance === "object" && !Array.isArray(rawJson.finance)
      ? (rawJson.finance as Record<string, unknown>)
      : {};
  const bank = loadBankProfile();
  const globalSettings = loadFinanceGlobalSettings();
  const todayIso = formatIsoDate(new Date());
  const currentYm = todayIso.slice(0, 7);
  let fin = loadAccountFinanceHot(accountId);
  const ageYears = inferOwnerAgeYears(accountId);

  // 1. 银行卡组合：AI 仅给用途/占比/别名，代码按占比分配活期余额、组装正式卡名并回溯开卡日期
  const demandDeposit = toNonNegativeInt(
    finRaw.demandDeposit,
    profile.tierTag === "wealthy"
      ? 1_200_000
      : profile.tierTag === "affluent"
        ? 180_000
        : profile.tierTag === "comfortable"
          ? 35_000
          : 5_000,
  );

  const validPurposes = new Set<BankCardPurpose>(["daily", "savings", "stash", "corporate", "investment"]);
  const rawPlan = Array.isArray(finRaw.cardPlan)
    ? finRaw.cardPlan
    : Array.isArray(finRaw.bankCards)
      ? finRaw.bankCards
      : [];

  type DraftCardSpec = {
    purpose: BankCardPurpose;
    weight: number;
    alias?: string;
    tier: BankCardTier;
    visibility: BankCardVisibility;
    password: string;
    passwordHint: string;
  };

  const range = getTargetCardCountRange(profile.tierTag);
  const draftSpecs: DraftCardSpec[] = [];
  for (let i = 0; i < rawPlan.length && draftSpecs.length < range.max; i += 1) {
    const item = rawPlan[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawPurpose = String(obj.purpose || "").trim().toLowerCase() as BankCardPurpose;
    const purpose: BankCardPurpose = validPurposes.has(rawPurpose)
      ? rawPurpose
      : i === 0
        ? "daily"
        : i === 1
          ? "savings"
          : "investment";
    if (purpose === "stash" && !globalSettings.enablePrivateStashCard) continue;
    const visibility: BankCardVisibility =
      obj.visibility === "private" || purpose === "stash" ? "private" : "normal";
    if (visibility === "private" && !globalSettings.enablePrivateStashCard) continue;

    const rawTier = String(obj.tierHint || obj.cardTier || "").trim().toLowerCase();
    const tier: BankCardTier =
      rawTier === "black"
        ? "black"
        : rawTier === "platinum"
          ? "platinum"
          : rawTier === "standard"
            ? "standard"
            : profile.tierTag === "wealthy"
              ? (purpose === "daily" ? "black" : "platinum")
              : profile.tierTag === "affluent"
                ? "platinum"
                : "standard";
    const weight = Math.max(5, Math.min(100, Number(obj.weight) || (purpose === "daily" ? 50 : 25)));
    const rawAlias = String(obj.alias || "").trim().replace(/[，。！？“”""]/g, "").slice(0, 10);
    const rawPwd = String(obj.password ?? "").replace(/\D/g, "");
    const pwd =
      rawPwd.length === 6
        ? rawPwd
        : visibility === "private"
          ? String(seededInt(`${accountId}:stash_pwd:${i}`, 100000, 999999))
          : profile.password && /^\d{6}$/.test(profile.password)
            ? profile.password
            : String(seededInt(`${accountId}:card_pwd:${i}`, 100000, 999999));

    draftSpecs.push({
      purpose,
      weight,
      ...(rawAlias ? { alias: rawAlias } : {}),
      tier,
      visibility,
      password: pwd,
      passwordHint: String(obj.passwordHint || profile.passwordHint || "与重要纪念日或生日有关").trim().slice(0, 32),
    });
  }

  // 确保至少有一张 daily 日常卡
  if (!draftSpecs.some(s => s.purpose === "daily")) {
    draftSpecs.unshift({
      purpose: "daily",
      weight: 50,
      tier: profile.tierTag === "wealthy" ? "black" : profile.tierTag === "affluent" ? "platinum" : "standard",
      visibility: "normal",
      password:
        profile.password && /^\d{6}$/.test(profile.password)
          ? profile.password
          : String(seededInt(`${accountId}:card_pwd:0`, 100000, 999999)),
      passwordHint: profile.passwordHint || "与生日或幸运数字有关",
    });
  }

  // 富裕/富豪阶层若卡数低于下限且活期足够，按用途补齐
  const fillPurposes: BankCardPurpose[] = ["savings", "investment", "corporate", "stash"];
  for (const fp of fillPurposes) {
    if (draftSpecs.length >= range.min) break;
    if (fp === "stash" && !globalSettings.enablePrivateStashCard) continue;
    if (draftSpecs.some(s => s.purpose === fp)) continue;
    draftSpecs.push({
      purpose: fp,
      weight: fp === "savings" ? 28 : fp === "stash" ? 12 : 20,
      ...(fp === "stash" ? { alias: "私房钱" } : {}),
      tier: profile.tierTag === "wealthy" ? "platinum" : "standard",
      visibility: fp === "stash" ? "private" : "normal",
      password: String(seededInt(`${accountId}:card_pwd:${fp}`, 100000, 999999)),
      passwordHint: fp === "stash" ? "只有自己知道的秘密数字" : (profile.passwordHint || "与生日有关"),
    });
  }

  const finalSpecs = draftSpecs.slice(0, range.max);
  const balances = distributeDemandByWeights(
    demandDeposit,
    finalSpecs.map(s => s.weight),
    profile.tierTag,
  );

  const usedTails = new Set<string>();
  const nextCards: BankCardItem[] = finalSpecs.map((spec, idx) => {
    let tailNum = seededInt(`${accountId}:card_tail:${idx}`, 1001, 9998);
    while (usedTails.has(String(tailNum))) {
      tailNum = ((tailNum + 137) % 8997) + 1001;
    }
    const tail = String(tailNum);
    usedTails.add(tail);
    const createdAt = computeHistoricalCardCreatedAt({
      accountId,
      tierTag: profile.tierTag,
      purpose: spec.purpose,
      index: idx + 1,
      ageYears,
    });
    return {
      id: `card_${accountId.replace(/[^a-zA-Z0-9]/g, "_")}_${idx + 1}`,
      bankName: bank.bankName,
      cardNumber: spec.tier === "black" ? `6228 88** **** ${tail}` : `6228 **** ${tail}`,
      cardLabel: buildOfficialBankCardLabel(bank, spec.tier, spec.purpose),
      ...(spec.alias ? { alias: spec.alias } : {}),
      purpose: spec.purpose,
      visibility: spec.visibility,
      ...(spec.visibility === "private" ? { discovered: false } : {}),
      cardTier: spec.tier,
      demandBalance: balances[idx] ?? 0,
      unsettledInterest: 0,
      password: spec.password,
      passwordHint: spec.passwordHint,
      isPrimary: spec.purpose === "daily" && idx === finalSpecs.findIndex(s => s.purpose === "daily"),
      createdAt,
    };
  });

  // 2. 初始定期存单（最多 2 笔，起息日回溯到过去并计算对应天数累计利息）
  const nextContracts: FinanceContract[] = fin.contracts.filter(c => c.kind === "demand");
  const rawTerms = Array.isArray(finRaw.termDeposits) ? finRaw.termDeposits : [];
  for (let i = 0; i < rawTerms.length && i < 2; i += 1) {
    const item = rawTerms[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const p = toPositiveInt(obj.principal);
    if (p < 1000) continue;
    const days = Number(obj.days) || 180;
    const tier =
      bank.termTiers.find(t => Math.abs(t.days - days) <= 45) ||
      bank.termTiers[1] ||
      bank.termTiers[0];
    const termDays = tier?.days || 180;
    const annualRate = tier?.annualRate || 0.021;
    const backDays = seededInt(`${accountId}:term_hist:${i}`, Math.max(15, Math.round(termDays * 0.15)), Math.max(25, Math.round(termDays * 0.8)));
    const startDate = addDaysIso(todayIso, -backDays);
    const endDate = addDaysIso(startDate, termDays);
    const accruedInterest = Math.max(1, Math.round(p * (annualRate / 365) * backDays));
    nextContracts.push({
      id: generateAccountRecordId("term"),
      kind: "term",
      counterpartyKind: "bank",
      counterpartyId: "bank",
      counterpartyName: bank.bankName,
      principal: p,
      remainingPrincipal: p,
      annualRate,
      startDate,
      endDate,
      repaymentMode: "lump_sum",
      status: "active",
      accruedInterest,
      overdueDays: 0,
      penaltyInterest: 0,
      autoRollover: true,
      termTierId: tier?.id,
      note: tier?.label || "定期存款",
      lastAccruedDate: todayIso,
    });
  }

  // 3. 初始历史贷款合约（经代码额度校验，最多 1 笔，起借日回溯到过去）
  const rawLoans = Array.isArray(finRaw.loans) ? finRaw.loans : [];
  if (rawLoans.length > 0 && typeof rawLoans[0] === "object" && rawLoans[0]) {
    const lObj = rawLoans[0] as Record<string, unknown>;
    const rawLoanP = toPositiveInt(lObj.principal);
    const maxSafeLoan = Math.max(20_000, Math.round((profile.initialCash + demandDeposit + computeNonCashTotal(profile.nonCash)) * 0.45));
    const clampedP = Math.min(rawLoanP, maxSafeLoan);
    if (clampedP >= 1000) {
      const lDays = Math.max(60, Math.min(720, Number(lObj.termDays) || 365));
      const backDays = seededInt(`${accountId}:loan_hist`, 20, Math.max(30, Math.round(lDays * 0.45)));
      const startDate = addDaysIso(todayIso, -backDays);
      const endDate = addDaysIso(startDate, lDays);
      const rate = bank.creditLoanRateRange[0];
      const accruedInterest = Math.round(clampedP * (rate / 365) * Math.min(30, backDays));
      nextContracts.push({
        id: generateAccountRecordId("loan"),
        kind: "loan",
        counterpartyKind: "bank",
        counterpartyId: "bank",
        counterpartyName: bank.bankName,
        direction: "borrow",
        principal: clampedP,
        remainingPrincipal: clampedP,
        annualRate: rate,
        startDate,
        endDate,
        repaymentMode: "monthly",
        status: "active",
        accruedInterest,
        overdueDays: 0,
        penaltyInterest: 0,
        note: String(lObj.note || "经营周转贷款").trim().slice(0, 24),
        lastAccruedDate: todayIso,
      });
    }
  }

  // 4. 投资风格
  const validStyles = new Set<InvestmentStyle>(["none", "conservative", "aggressive", "insider"]);
  const rawStyle = String(finRaw.investmentStyle || "") as InvestmentStyle;
  const investmentStyle: InvestmentStyle = validStyles.has(rawStyle)
    ? rawStyle
    : profile.tierTag === "wealthy" || profile.tierTag === "affluent"
      ? "conservative"
      : "none";

  fin = saveAccountFinanceHot(
    {
      ...fin,
      bankCards: nextCards,
      contracts: nextContracts,
      investmentStyle,
    },
    { immediate: true },
  );

  // 5. 公司注册表条目写入（阶段 B）
  const rawCompanies = Array.isArray(finRaw.companies) ? finRaw.companies : [];
  for (let i = 0; i < rawCompanies.length && i < 2; i += 1) {
    const cItem = rawCompanies[i];
    if (!cItem || typeof cItem !== "object") continue;
    const cObj = cItem as Record<string, unknown>;
    const cName = String(cObj.name || "").trim();
    if (!cName) continue;
    registerCompanyEntry({
      name: cName,
      industry: String(cObj.industry || "综合商业"),
      scale: (String(cObj.scale || "medium") as CompanyScale),
      ownerId: accountId,
      ownerName,
      ownerStake: Number(cObj.ownerStake) || 0.75,
      valuation: toPositiveInt(cObj.valuation),
      wantListed: true,
    });
  }

  // 6. 副卡网生成落地（受全局开关控制；绝不未经人设明确说明就预设给 user；NPC 仅用轻量额度池）
  const hot = loadAccountHot(accountId);
  if (hot) {
    let nextSubCards: SubCard[] = [...hot.subCards];
    let nextNpcCards: NpcQuotaPoolCard[] = listNpcQuotaPoolCardsForHolder(accountId);
    const totalAssetsEst = Math.max(
      20_000,
      hot.cash + demandDeposit + computeNonCashTotal(profile.nonCash),
    );
    const maxIssuedMonthly = Math.max(5_000, Math.round(totalAssetsEst * 0.2));

    if (globalSettings.enableSubCardNetwork && finRaw.subCardNetwork && typeof finRaw.subCardNetwork === "object") {
      const net = finRaw.subCardNetwork as Record<string, unknown>;
      const allChars = loadCharacters();

      // 6a. 我发出的副卡（给保姆/司机/助理/家人/同世界角色）
      const rawIssued = Array.isArray(net.issued) ? net.issued : [];
      for (let i = 0; i < rawIssued.length && nextSubCards.length < 6; i += 1) {
        const it = rawIssued[i];
        if (!it || typeof it !== "object") continue;
        const obj = it as Record<string, unknown>;
        const holderName = String(obj.holderName || "").trim().slice(0, 14);
        const rawType = String(obj.holderType || "npc").trim().toLowerCase();
        // 红线：给用户（玩家）的副卡不在生成时预设，必须由聊天提议接受后产生
        if (!holderName || rawType === "user" || /^用户|玩家|我$/.test(holderName)) continue;

        const matchedChar = allChars.find(c => c.name === holderName && getCharAccountId(c.id) !== accountId);
        const holderType = matchedChar ? ("character" as const) : ("npc" as const);
        const holderId = matchedChar ? matchedChar.id : `npc_${holderName}`;
        if (nextSubCards.some(c => c.holderId === holderId || c.holderName === holderName)) continue;

        const monthlyLimit = Math.min(
          maxIssuedMonthly,
          Math.max(1000, toPositiveInt(obj.monthlyLimit) || Math.round(hot.estMonthlySpend * 0.4)),
        );
        const singleLimit = Math.min(
          monthlyLimit,
          Math.max(300, toPositiveInt(obj.singleLimit) || Math.round(monthlyLimit * 0.35)),
        );
        const roleLabel = String(obj.roleLabel || obj.relation || "日常副卡").trim().slice(0, 12);
        const tail = String(seededInt(`${accountId}:sub_iss:${holderName}:${i}`, 1001, 9998));
        nextSubCards.push({
          id: generateAccountRecordId("sc"),
          cardNumber: `6222 **** ${tail}`,
          holderType,
          holderId,
          holderName,
          roleLabel,
          monthlyLimit,
          singleLimit,
          monthlyUsed: 0,
          resetDay: seededInt(`${accountId}:sub_rst:${i}`, 1, 20),
          lastResetMonth: currentYm,
          status: "active",
          createdAt: computeHistoricalCardCreatedAt({
            accountId,
            tierTag: profile.tierTag,
            purpose: "savings",
            index: 10 + i,
            ageYears,
          }),
        });
      }

      // 6b. 我持有的 NPC 轻量额度池副卡（家族额度卡、公司公务卡、长辈/配偶卡等，不给 NPC 开账户）
      const rawHeld = Array.isArray(net.heldFrom) ? net.heldFrom : [];
      const builtNpcCards: NpcQuotaPoolCard[] = [];
      for (let i = 0; i < rawHeld.length && builtNpcCards.length < 3; i += 1) {
        const it = rawHeld[i];
        if (!it || typeof it !== "object") continue;
        const obj = it as Record<string, unknown>;
        const issuerName = String(obj.issuerName || "").trim().slice(0, 14);
        if (!issuerName || issuerName === ownerName) continue;
        const relation = String(obj.relation || "家族额度卡").trim().slice(0, 14);
        const defaultLimit = profile.tierTag === "wealthy" ? 200_000 : profile.tierTag === "affluent" ? 50_000 : 15_000;
        const monthlyLimit = Math.max(2000, Math.min(2_000_000, toPositiveInt(obj.monthlyLimit) || defaultLimit));
        const singleLimit = Math.min(monthlyLimit, Math.max(500, toPositiveInt(obj.singleLimit) || Math.round(monthlyLimit * 0.4)));
        const tail = String(seededInt(`${accountId}:npc_sub:${issuerName}:${i}`, 1001, 9998));
        builtNpcCards.push({
          id: generateAccountRecordId("npcc"),
          cardNumber: `6225 **** ${tail}`,
          issuerNpcName: issuerName,
          issuerRelation: relation,
          holderAccountId: accountId,
          holderName: ownerName,
          monthlyLimit,
          singleLimit,
          monthlyUsed: 0,
          resetDay: 1,
          lastResetMonth: currentYm,
          status: "active",
          createdAt: computeHistoricalCardCreatedAt({
            accountId,
            tierTag: profile.tierTag,
            purpose: "corporate",
            index: 20 + i,
            ageYears,
          }),
          recentEntries: [],
        });
      }
      if (builtNpcCards.length > 0) {
        nextNpcCards = builtNpcCards;
        replaceNpcQuotaPoolCardsForHolder(accountId, builtNpcCards);
      }
    }

    // 将周期条目自动绑定到匹配的副卡（如保姆采买/司机用车/助理公务）
    const cold = loadAccountProfileCold(accountId);
    if (cold && nextSubCards.length > 0) {
      let recurringChanged = false;
      const linkedRecurring = cold.recurringItems.map(item => {
        if (item.direction !== "out") return item;
        if (item.payer && item.payer !== "self" && nextSubCards.some(c => c.id === item.payer)) return item;
        const matched = nextSubCards.find(sc => {
          const kw = `${sc.holderName} ${sc.roleLabel || ""}`;
          return (
            (/保姆|阿姨|家政/.test(kw) && /保姆|阿姨|家政|采买|买菜/.test(item.name)) ||
            (/司机/.test(kw) && /司机|油|车|养护/.test(item.name)) ||
            (/助理|秘书/.test(kw) && /助理|秘书|公务|差旅|办公/.test(item.name)) ||
            (/管家/.test(kw) && /管家|物业|宅|家政/.test(item.name))
          );
        });
        if (matched) {
          recurringChanged = true;
          return { ...item, payer: matched.id };
        }
        return item;
      });
      if (recurringChanged) {
        saveAccountProfileCold({ ...cold, recurringItems: linkedRecurring });
      }
    }

    // 7. 历史感合成：过去 3~6 个月月度汇总 + 少量近期符合阶层的本地模板流水（零 AI 调用）
    const nextSummaries =
      hot.monthlySummaries.length < 3
        ? synthesizeHistoricalMonthlySummaries(hot, loadAccountProfileCold(accountId))
        : hot.monthlySummaries;
    let nextLedger = [...hot.ledger];
    if (nextLedger.length <= 2) {
      const synth = synthesizeRecentTemplateLedger({
        hot,
        cold: loadAccountProfileCold(accountId),
        subCards: nextSubCards,
        npcCards: nextNpcCards,
      });
      nextLedger = [...synth.entries, ...nextLedger].sort((a, b) => b.t.localeCompare(a.t));
      nextSubCards = synth.updatedSubCards;
      if (synth.updatedNpcCards.length > 0) {
        replaceNpcQuotaPoolCardsForHolder(accountId, synth.updatedNpcCards);
      }
    }

    saveAccountHot(
      {
        ...hot,
        subCards: nextSubCards,
        monthlySummaries: nextSummaries,
        ledger: nextLedger,
      },
      { immediate: true },
    );
  }

  syncAccountNonCashReferences(accountId);
  // 8. 生成后一致性审计与代码自动修复
  auditAndRepairAccountFinance(accountId, { autoRepair: true });
});

