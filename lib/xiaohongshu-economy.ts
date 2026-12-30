// lib/xiaohongshu-economy.ts
// 小红书 Phase 4 真实经济闭环与财富等级体系（严格资金守恒，零假余额）：
// 1. 1 元（CNY）= 10 薯币；主播收礼按 50% 平台分成折算为可提现收益；
// 2. 充值真实调用 account-settlement.ts 的 pay()（支持钱包零钱或名下非私房银行卡）；
// 3. 提现真实调用 earn()（入钱包零钱）或 creditBankCardForTransfer()（入指定银行卡）并广播 ACCOUNT_UPDATED_EVENT；
// 4. 角色直播间打赏真实调用 pay("char:<id>", ...)，并受角色真实资产与阶层画像约束（绝不 OOC 狂刷）。

import { earn, pay, settleAccountLazily } from "./account-settlement";
import {
  emitAccountUpdated,
  resolveEffectiveUserAccountId,
} from "./account-storage";
import { getCharAccountId, type WealthTierTag } from "./account-types";
import { creditBankCardForTransfer } from "./finance-bank-engine";
import { listSpendableBankCards, loadAccountFinanceHot } from "./finance-storage";
import {
  getActiveXhsUserAccount,
  loadXhsAccountsBucket,
  loadXhsEconomyBucket,
  resolveCurrentXhsOwnerUserId,
  saveXhsAccountsBucket,
  saveXhsEconomyBucket,
} from "./xiaohongshu-v2-storage";
import type { XhsEconomyBucket, XhsGiftDefinition } from "./xiaohongshu-v2-types";

export const XHS_COINS_PER_CNY = 10;
export const XHS_HOST_SHARE_RATIO = 0.5;

export const XHS_LIVE_GIFTS: XhsGiftDefinition[] = [
  { id: "gift_heart", name: "小红心", icon: "❤️", coins: 1, effectTier: "normal", accentColor: "#ff4d6d" },
  { id: "gift_coffee", name: "冰美式", icon: "🧋", coins: 9, effectTier: "normal", accentColor: "#f59e0b" },
  { id: "gift_glowstick", name: "应援棒", icon: "✨", coins: 52, effectTier: "normal", accentColor: "#ec4899" },
  { id: "gift_firework", name: "浪漫烟花", icon: "🎆", coins: 199, effectTier: "banner", accentColor: "#f97316" },
  { id: "gift_sportscar", name: "炽红超跑", icon: "🏎️", coins: 520, effectTier: "banner", accentColor: "#ef4444" },
  { id: "gift_yacht", name: "星空游轮", icon: "🛳️", coins: 1888, effectTier: "fullscreen", accentColor: "#38bdf8" },
  { id: "gift_castle", name: "梦幻城堡", icon: "🏰", coins: 5200, effectTier: "fullscreen", accentColor: "#a855f7" },
  { id: "gift_carnival", name: "星河嘉年华", icon: "🎡", coins: 9999, effectTier: "fullscreen", accentColor: "#eab308" },
];

export function findXhsGiftById(giftId?: string): XhsGiftDefinition {
  return XHS_LIVE_GIFTS.find(g => g.id === giftId) ?? XHS_LIVE_GIFTS[0];
}

// ── 财富等级 Lv.1 ~ Lv.60 平滑递增经验表 ──────────────────────────────────────

const WEALTH_LEVEL_THRESHOLDS: number[] = (() => {
  const arr: number[] = [0]; // index 0 -> Lv.1 需要 0 薯币
  for (let lv = 2; lv <= 60; lv += 1) {
    // Lv.2=10, Lv.10≈1800, Lv.30≈42000, Lv.46≈170000, Lv.60≈480000
    const req = Math.round(10 * Math.pow(lv - 1, 2.65));
    arr.push(req);
  }
  return arr;
})();

export function computeWealthLevelFromSpent(totalSpentCoins: number): number {
  const safe = Math.max(0, Math.round(Number(totalSpentCoins) || 0));
  let level = 1;
  for (let i = 1; i < WEALTH_LEVEL_THRESHOLDS.length; i += 1) {
    if (safe >= WEALTH_LEVEL_THRESHOLDS[i]) level = i + 1;
    else break;
  }
  return Math.max(1, Math.min(60, level));
}

export function getWealthLevelProgress(totalSpentCoins: number): {
  level: number;
  currentCoins: number;
  currentLevelFloor: number;
  nextLevelCoins: number | null;
  percent: number;
} {
  const safe = Math.max(0, Math.round(Number(totalSpentCoins) || 0));
  const level = computeWealthLevelFromSpent(safe);
  const floor = WEALTH_LEVEL_THRESHOLDS[level - 1] ?? 0;
  const next = level < 60 ? WEALTH_LEVEL_THRESHOLDS[level] : null;
  const percent = next === null
    ? 100
    : Math.min(100, Math.max(0, Math.round(((safe - floor) / Math.max(1, next - floor)) * 100)));
  return {
    level,
    currentCoins: safe,
    currentLevelFloor: floor,
    nextLevelCoins: next,
    percent,
  };
}

export function getWealthBadgeTier(level: number): {
  tier: "bronze" | "silver" | "gold" | "diamond" | "supreme";
  label: string;
  hasVipEntry: boolean;
} {
  if (level >= 46) return { tier: "supreme", label: "至尊神豪", hasVipEntry: true };
  if (level >= 31) return { tier: "diamond", label: "鎏金大佬", hasVipEntry: true };
  if (level >= 18) return { tier: "gold", label: "尊享贵宾", hasVipEntry: true };
  if (level >= 8) return { tier: "silver", label: "活跃观众", hasVipEntry: false };
  return { tier: "bronze", label: "初来乍到", hasVipEntry: false };
}

export function computeWithdrawableCny(beans: number): number {
  const safe = Math.max(0, Math.round(Number(beans) || 0));
  return Math.floor((safe * XHS_HOST_SHARE_RATIO) / XHS_COINS_PER_CNY);
}

// ── 真实钱包 & 银行卡读取 ────────────────────────────────────────────────────

export type RealFundingBankCardSummary = {
  id: string;
  bankName: string;
  cardLabel: string;
  tail: string;
  demandBalance: number;
};

export function getUserRealFundingSnapshot(ownerUserId = resolveCurrentXhsOwnerUserId()): {
  accountId: string;
  walletCash: number;
  bankCards: RealFundingBankCardSummary[];
} {
  let accountId = "user";
  try {
    accountId = resolveEffectiveUserAccountId(ownerUserId) || "user";
  } catch {
    accountId = "user";
  }
  let walletCash = 0;
  try {
    const hot = settleAccountLazily(accountId);
    const rawCash = Number(hot?.cash);
    walletCash = Number.isFinite(rawCash) ? Math.max(0, Math.round(rawCash)) : 0;
  } catch {
    walletCash = 0;
  }
  let cards: RealFundingBankCardSummary[] = [];
  try {
    const fin = loadAccountFinanceHot(accountId);
    const spendable = fin && Array.isArray(fin.bankCards) ? listSpendableBankCards(fin) : [];
    cards = spendable
      .filter((c): c is NonNullable<typeof c> => Boolean(c && c.id))
      .map(c => ({
        id: String(c.id),
        bankName: String(c.bankName || "银行"),
        cardLabel: String(c.cardLabel || "储蓄卡"),
        tail: String(c.cardNumber || "0000").slice(-4),
        demandBalance: Math.max(0, Math.round(Number(c.demandBalance) || 0)),
      }));
  } catch {
    cards = [];
  }
  return {
    accountId,
    walletCash,
    bankCards: cards,
  };
}

function makeLedgerId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

// ── 充值薯币（钱包零钱 / 名下非私房银行卡 真实扣款） ─────────────────────────

export function rechargeXhsCoinsFromRealAccount(params: {
  ownerUserId?: string;
  cnyAmount: number;
  channel: "wallet" | "bank_card";
  bankCardId?: string;
}): { ok: boolean; error?: string; economy?: XhsEconomyBucket; addedCoins?: number } {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const cny = Math.round(Number(params.cnyAmount) || 0);
  if (cny <= 0) return { ok: false, error: "充值金额必须是正整数元。" };

  const accountId = resolveEffectiveUserAccountId(ownerUserId);
  const coins = cny * XHS_COINS_PER_CNY;
  const txId = makeLedgerId("xhs_rcg");

  const payRes = pay(accountId, {
    amount: cny,
    title: `小红书充值${coins}薯币`,
    category: "小红书充值",
    source: params.channel === "bank_card" ? "bank" : "pay",
    paymentMethod: params.channel === "bank_card" ? "bank_card" : "wallet",
    bankCardId: params.channel === "bank_card" ? params.bankCardId : undefined,
    txId,
  });

  if (!payRes.ok) {
    return { ok: false, error: payRes.error || "余额不足，充值失败。" };
  }

  const economy = loadXhsEconomyBucket(ownerUserId);
  const nextEconomy = saveXhsEconomyBucket(ownerUserId, {
    ...economy,
    coins: economy.coins + coins,
    ledger: [
      {
        id: txId,
        kind: "recharge",
        coins,
        cnyAmount: cny,
        channel: params.channel,
        note: params.channel === "bank_card" ? `银行卡充值 ¥${cny}` : `钱包零钱充值 ¥${cny}`,
        createdAt: new Date().toISOString(),
      },
      ...economy.ledger,
    ].slice(0, 80),
  });

  emitAccountUpdated(accountId);
  return { ok: true, economy: nextEconomy, addedCoins: coins };
}

// ── 主播收益提现（50% 分成 -> 钱包零钱 earn() / 指定银行卡 creditBankCardForTransfer()） ──

export function withdrawHostEarningsToRealAccount(params: {
  ownerUserId?: string;
  cnyAmount?: number;
  channel: "wallet" | "bank_card";
  bankCardId?: string;
}): { ok: boolean; error?: string; economy?: XhsEconomyBucket; withdrawnCny?: number; channelLabel?: string } {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const economy = loadXhsEconomyBucket(ownerUserId);
  const maxCny = computeWithdrawableCny(economy.withdrawableBeans);
  if (maxCny < 1) {
    return { ok: false, error: "当前可提现收益不足 ¥1（满 20 薯币打赏即可提现 ¥1）。" };
  }

  const targetCny = params.cnyAmount !== undefined
    ? Math.min(maxCny, Math.max(1, Math.round(params.cnyAmount)))
    : maxCny;
  const beansNeeded = Math.round((targetCny * XHS_COINS_PER_CNY) / XHS_HOST_SHARE_RATIO);
  if (beansNeeded > economy.withdrawableBeans) {
    return { ok: false, error: "可提现打赏收益不足。" };
  }

  const accountId = resolveEffectiveUserAccountId(ownerUserId);
  const txId = makeLedgerId("xhs_wd");
  let channelLabel = "钱包零钱";

  if (params.channel === "bank_card") {
    const creditRes = creditBankCardForTransfer({
      accountId,
      amount: targetCny,
      note: "小红书直播收益提现",
      txId,
      preferredCardId: params.bankCardId,
    });
    if (!creditRes.ok || !creditRes.creditedToBankCard) {
      return { ok: false, error: "当前名下暂无可入账的银行卡，请先在金融 APP 开卡或改提现到钱包零钱。" };
    }
    channelLabel = creditRes.cardDisplayLabel || "银行卡";
  } else {
    const earnRes = earn(accountId, {
      amount: targetCny,
      title: "小红书直播收益提现",
      category: "直播收入",
      source: "earn",
      txId,
    }, { immediate: true });
    if (!earnRes.ok) {
      return { ok: false, error: earnRes.error || "提现入账钱包失败。" };
    }
  }

  const nextEconomy = saveXhsEconomyBucket(ownerUserId, {
    ...economy,
    withdrawableBeans: Math.max(0, economy.withdrawableBeans - beansNeeded),
    ledger: [
      {
        id: txId,
        kind: "withdraw",
        coins: beansNeeded,
        cnyAmount: targetCny,
        channel: params.channel,
        note: `直播收益提现 ¥${targetCny} → ${channelLabel}`,
        createdAt: new Date().toISOString(),
      },
      ...economy.ledger,
    ].slice(0, 80),
  });

  emitAccountUpdated(accountId);
  return { ok: true, economy: nextEconomy, withdrawnCny: targetCny, channelLabel };
}

// ── 用户在直播间刷礼物（扣薯币 + 升财富等级） ───────────────────────────────

export function spendUserCoinsForLiveGift(params: {
  ownerUserId?: string;
  gift: XhsGiftDefinition;
  count?: number;
  hostNickname: string;
}): { ok: boolean; error?: string; economy?: XhsEconomyBucket; leveledUp?: boolean; newLevel?: number } {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const count = Math.max(1, Math.min(99, Math.round(params.count ?? 1)));
  const totalCoins = params.gift.coins * count;
  const economy = loadXhsEconomyBucket(ownerUserId);

  if (economy.coins < totalCoins) {
    return {
      ok: false,
      error: `薯币不足（需要 ${totalCoins} 薯币，当前 ${economy.coins} 薯币），请先充值。`,
    };
  }

  const nextTotalSpent = economy.totalSpentCoins + totalCoins;
  const prevLevel = economy.wealthLevel;
  const nextLevel = computeWealthLevelFromSpent(nextTotalSpent);

  const nextEconomy = saveXhsEconomyBucket(ownerUserId, {
    ...economy,
    coins: economy.coins - totalCoins,
    totalSpentCoins: nextTotalSpent,
    wealthLevel: nextLevel,
    ledger: [
      {
        id: makeLedgerId("xhs_gift_out"),
        kind: "gift_out",
        coins: totalCoins,
        note: `打赏 ${params.hostNickname}：${params.gift.name} ×${count}`,
        createdAt: new Date().toISOString(),
      },
      ...economy.ledger,
    ].slice(0, 80),
  });

  // 同步当前用户小红书账号的财富等级
  const activeUserAcc = getActiveXhsUserAccount(ownerUserId);
  if (activeUserAcc && activeUserAcc.wealthLevel !== nextLevel) {
    const accountsBucket = loadXhsAccountsBucket(ownerUserId);
    if (accountsBucket.accounts[activeUserAcc.id]) {
      accountsBucket.accounts[activeUserAcc.id] = {
        ...accountsBucket.accounts[activeUserAcc.id],
        wealthLevel: nextLevel,
      };
      saveXhsAccountsBucket(ownerUserId, accountsBucket);
    }
  }

  return {
    ok: true,
    economy: nextEconomy,
    leveledUp: nextLevel > prevLevel,
    newLevel: nextLevel,
  };
}

// ── 主播收到打赏入账待提现收益池 ─────────────────────────────────────────────

export function creditHostBeansForLiveGift(params: {
  ownerUserId?: string;
  beans: number;
  senderName: string;
  giftName: string;
  count?: number;
}): XhsEconomyBucket {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const safeBeans = Math.max(0, Math.round(params.beans));
  const economy = loadXhsEconomyBucket(ownerUserId);
  if (safeBeans <= 0) return economy;

  return saveXhsEconomyBucket(ownerUserId, {
    ...economy,
    withdrawableBeans: economy.withdrawableBeans + safeBeans,
    ledger: [
      {
        id: makeLedgerId("xhs_gift_in"),
        kind: "gift_in",
        coins: safeBeans,
        note: `收到 ${params.senderName} 打赏：${params.giftName}${params.count && params.count > 1 ? ` ×${params.count}` : ""}`,
        createdAt: new Date().toISOString(),
      },
      ...economy.ledger,
    ].slice(0, 80),
  });
}

// ── 角色空降直播间打赏真实扣款（受真实财务画像与阶层上限约束，防穷人设 OOC） ──

const TIER_MAX_SINGLE_GIFT_COINS: Record<WealthTierTag, number> = {
  tight: 52,        // 手头紧：最多刷 ¥5.2（应援棒）
  modest: 199,      // 节俭普通：最多刷 ¥20（烟花）
  comfortable: 520, // 宽裕小康：最多刷 ¥52（超跑）
  affluent: 5200,   // 富裕中产/老板：最多刷 ¥520（城堡）
  wealthy: 9999,    // 顶豪神豪：可刷 ¥1000（嘉年华）
};

export function chargeCharacterRealAccountForLiveGift(params: {
  characterId: string;
  desiredGiftId?: string;
  hostNickname: string;
}): {
  ok: boolean;
  gift?: XhsGiftDefinition;
  coins: number;
  cnyCost: number;
  characterTier: WealthTierTag;
} {
  const charAcctId = getCharAccountId(params.characterId);
  let hotCash = 0;
  let tierTag: WealthTierTag = "modest";
  try {
    const hot = settleAccountLazily(charAcctId);
    hotCash = Math.max(0, Number(hot?.cash) || 0);
    if (hot?.tierTag) tierTag = hot.tierTag;
  } catch {
    return { ok: false, coins: 0, cnyCost: 0, characterTier: tierTag };
  }
  let bankTotal = 0;
  try {
    const fin = loadAccountFinanceHot(charAcctId);
    const bankCards = fin && Array.isArray(fin.bankCards) ? listSpendableBankCards(fin) : [];
    bankTotal = bankCards.reduce((sum, c) => sum + Math.max(0, Number(c?.demandBalance) || 0), 0);
  } catch {
    bankTotal = 0;
  }
  const totalLiquidCny = hotCash + bankTotal;
  const tierMaxCoins = TIER_MAX_SINGLE_GIFT_COINS[tierTag] ?? 520;

  // 严格按角色财务阶层与真实流动资金夹取可负担礼物（绝不超过当前流动资产的 25%）
  const maxAffordableCoins = Math.min(tierMaxCoins, Math.floor(totalLiquidCny * 0.25 * XHS_COINS_PER_CNY));
  const desired = findXhsGiftById(params.desiredGiftId);

  let chosen: XhsGiftDefinition | undefined =
    desired.coins <= maxAffordableCoins ? desired : undefined;
  if (!chosen) {
    // 从高到低挑选一个在角色财力范围内的礼物
    const eligible = XHS_LIVE_GIFTS.filter(g => g.coins <= maxAffordableCoins);
    chosen = eligible[eligible.length - 1];
  }
  if (!chosen) {
    return { ok: false, coins: 0, cnyCost: 0, characterTier: tierTag };
  }

  const cnyCost = Math.max(1, Math.ceil(chosen.coins / XHS_COINS_PER_CNY));
  const payRes = pay(charAcctId, {
    amount: cnyCost,
    title: `小红书直播打赏${params.hostNickname}`,
    category: "直播打赏",
    source: "pay",
    paymentMethod: "auto",
    giftName: chosen.name,
  });

  if (!payRes.ok) {
    return { ok: false, coins: 0, cnyCost: 0, characterTier: tierTag };
  }

  emitAccountUpdated(charAcctId);
  return {
    ok: true,
    gift: chosen,
    coins: chosen.coins,
    cnyCost,
    characterTier: tierTag,
  };
}
