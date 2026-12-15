// lib/finance-market-engine.ts
// 阶段 C：股票市场引擎（fin:mkt ≤ 10KB，池子封顶 20 只）
// - 锚点股（注册表已上市公司，永不换血）+ 路人股（AI 生成或兜底）
// - 每日惰性更新一次行情：种子随机游走 + 趋势偏移，单日涨跌幅 ±10%，离线最多补 30 天
// - 买卖走 account-settlement 的 pay / earn，手续费默认 0.1%，单股每日交易次数上限默认 10
// - char 按投资风格每日惰性小幅调仓（不调 AI，老板不炒自家股）
// - 简报缓存 3 天，点开才调独立 API 生成 JSON

import { jsonrepair } from "jsonrepair";
import { formatIsoDate, parseIsoDate } from "./calendar-utils";
import {
  formatCnyInt,
  listAllAccountIds,
  loadAccountHot,
  seededInt,
  seededRandom,
  toPositiveInt,
} from "./account-storage";
import { earn, pay } from "./account-settlement";
import { driftPrivateCompanyValuations, syncListedCompaniesToStockPool } from "./finance-company-engine";
import {
  MAX_STOCK_POOL,
  appendFinanceSmsToCharacterPhone,
  clampNumber,
  emitFinanceDomainEvent,
  emitFinanceUpdated,
  generateUniqueStockCode,
  loadAccountFinanceHot,
  loadCompanyRegistry,
  loadStockMarket,
  resolveFinanceApiConfig,
  saveAccountFinanceHot,
  saveStockMarket,
  syncAccountNonCashReferences,
} from "./finance-storage";
import type {
  AccountFinanceHot,
  FinancePromptEventNote,
  StockItem,
  StockMarketState,
} from "./finance-types";

const MAX_MARKET_BACKFILL_DAYS = 30;
const BRIEF_CACHE_MS = 3 * 24 * 60 * 60 * 1000;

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

const PASSERBY_NAME_POOL: Array<{ name: string; industry: string; basePrice: number; shares: number }> = [
  { name: "青岚储能", industry: "新能源", basePrice: 36.4, shares: 55_000_000 },
  { name: "辰星航空", industry: "高端制造", basePrice: 27.9, shares: 90_000_000 },
  { name: "明眸光学", industry: "精密电子", basePrice: 54.2, shares: 38_000_000 },
  { name: "栖云药业", industry: "生物医药", basePrice: 41.5, shares: 48_000_000 },
  { name: "丰禾食品", industry: "消费食品", basePrice: 18.6, shares: 85_000_000 },
  { name: "昆仑算力", industry: "云计算", basePrice: 73.8, shares: 32_000_000 },
  { name: "沧澜航运", industry: "物流航运", basePrice: 12.4, shares: 130_000_000 },
  { name: "微光设计", industry: "文化创意", basePrice: 22.1, shares: 42_000_000 },
  { name: "凌云机器人", industry: "智能装备", basePrice: 61.5, shares: 40_000_000 },
  { name: "琥珀美妆", industry: "新消费", basePrice: 33.2, shares: 52_000_000 },
  { name: "磐石建材", industry: "基础设施", basePrice: 9.8, shares: 160_000_000 },
  { name: "鲸跃游戏", industry: "数字娱乐", basePrice: 45.6, shares: 44_000_000 },
];

function collectHeldStockCodes(): Set<string> {
  const held = new Set<string>();
  for (const id of listAllAccountIds()) {
    const fin = loadAccountFinanceHot(id);
    for (const h of fin.holdings) {
      if (h.shares > 0) held.add(h.code);
    }
  }
  return held;
}

function buildOnePasserbyStock(
  seedKey: string,
  usedCodes: Set<string>,
  usedNames: Set<string>,
  custom?: { name: string; industry: string; basePrice?: number },
): StockItem {
  const pick =
    PASSERBY_NAME_POOL.find(p => !usedNames.has(p.name)) ||
    PASSERBY_NAME_POOL[seededInt(seedKey, 0, PASSERBY_NAME_POOL.length - 1)];
  const name = (custom?.name || pick.name).trim().slice(0, 14);
  const industry = (custom?.industry || pick.industry).trim().slice(0, 12);
  usedNames.add(name);
  const code = generateUniqueStockCode(usedCodes, `${name}:${seedKey}`);
  const targetPrice = clampNumber(
    custom?.basePrice ?? pick.basePrice * (0.85 + seededRandom(`${seedKey}:bp`) * 0.3),
    4,
    240,
    25,
  );
  const history30: number[] = [];
  let p = targetPrice * 0.96;
  for (let i = 0; i < 29; i += 1) {
    const delta = clampNumber((seededRandom(`${code}:h:${i}`) - 0.495) * 0.06, -0.1, 0.1, 0);
    p = Math.max(1.5, Number((p * (1 + delta)).toFixed(2)));
    history30.push(p);
  }
  const finalPrice = Math.max(1.5, Number(targetPrice.toFixed(2)));
  history30.push(finalPrice);
  return {
    code,
    name,
    industry,
    isAnchor: false,
    totalShares: pick.shares,
    price: finalPrice,
    prevClose: history30[history30.length - 2] ?? finalPrice,
    history30,
    trendBias: Number(((seededRandom(`${code}:bias`) - 0.5) * 0.012).toFixed(4)),
    heat: seededInt(`${code}:heat`, 38, 78),
  };
}

let sessionPriceEventFiredDate: string | null = null;

/**
 * 每日惰性推进股票行情（种子随机游走 + 趋势偏移，单日涨跌幅严格 ±10%，离线最多补 30 天）。
 * 同步检查：锚点股入池、低热度无人持仓路人股自动换血、可选分红、大涨大跌券商短信与事件段。
 */
export function settleStockMarketLazily(now: Date = new Date()): StockMarketState {
  syncListedCompaniesToStockPool();
  let market = loadStockMarket();
  const todayIso = formatIsoDate(now);
  const rawGap = diffDaysIso(market.lastPriceDate || todayIso, todayIso);
  const gapDays = Math.max(0, Math.min(MAX_MARKET_BACKFILL_DAYS, rawGap));

  if (gapDays === 0) {
    // 每次打开最多一次 price 事件
    if (sessionPriceEventFiredDate !== todayIso) {
      sessionPriceEventFiredDate = todayIso;
      emitFinanceDomainEvent("price", {
        summary: `股市行情已同步至 ${todayIso}`,
      });
    }
    return market;
  }

  const startIso = addDaysIso(todayIso, -gapDays + 1);
  let stocks = market.stocks.map(s => ({ ...s, history30: [...s.history30] }));

  for (let d = 0; d < gapDays; d += 1) {
    const dayIso = addDaysIso(startIso, d);
    stocks = stocks.map(stock => {
      const prev = stock.price;
      // 种子随机游走 + 趋势偏移，严格夹取在 [-10%, +10%]
      const r1 = seededRandom(`mkt:${stock.code}:${dayIso}:1`);
      const r2 = seededRandom(`mkt:${stock.code}:${dayIso}:2`);
      const gaussianLike = (r1 + r2 - 1) * 0.068; // 约 -6.8% ~ +6.8% 为主，偶尔触及涨跌停
      const rawChange = gaussianLike + stock.trendBias;
      const pct = clampNumber(rawChange, -0.1, 0.1, 0);
      const nextPrice = Math.max(1.0, Number((prev * (1 + pct)).toFixed(2)));
      const nextHistory = [...stock.history30, nextPrice].slice(-30);
      // 趋势倾向每日自然向 0 衰减，避免长期单边暴走
      const nextBias = Number((stock.trendBias * 0.92).toFixed(4));
      const heatDelta = Math.abs(pct) >= 0.05 ? 8 : Math.round((r1 - 0.52) * 8);
      const nextHeat = Math.round(clampNumber(stock.heat + heatDelta, 10, 100, 50));
      return {
        ...stock,
        prevClose: prev,
        price: nextPrice,
        history30: nextHistory,
        trendBias: nextBias,
        heat: nextHeat,
      };
    });
  }

  // 自动换血：没人持有且热度 <= 22 的路人股自动退市补新
  const heldCodes = collectHeldStockCodes();
  const usedCodes = new Set(stocks.map(s => s.code));
  const usedNames = new Set(stocks.map(s => s.name));
  stocks = stocks.map((stock, idx) => {
    if (!stock.isAnchor && !heldCodes.has(stock.code) && stock.heat <= 22) {
      return buildOnePasserbyStock(`auto_rep:${todayIso}:${idx}`, usedCodes, usedNames);
    }
    return stock;
  });

  // 若池子不足 10 只，自动补足路人股（不超过 maxPoolSize）
  const targetMin = Math.min(market.maxPoolSize, 10);
  let padIdx = 0;
  while (stocks.length < targetMin && padIdx < 12) {
    stocks.push(buildOnePasserbyStock(`pad:${todayIso}:${padIdx}`, usedCodes, usedNames));
    padIdx += 1;
  }

  market = saveStockMarket(
    {
      ...market,
      lastPriceDate: todayIso,
      stocks,
    },
    { immediate: true },
  );

  // 同步非上市公司小幅波动 & 上市公司最新市值
  driftPrivateCompanyValuations(todayIso);

  // 可选分红：极低概率（每只上市公司约每季度 1 次，基于日期种子）给持仓者发分红
  for (const stock of market.stocks) {
    if (seededRandom(`div:${stock.code}:${todayIso}`) < 0.012) {
      distributeStockDividend(stock, todayIso);
    }
  }

  // 检查大涨大跌（单日 >= 6%），写入相关角色的查手机券商短信与提示词事件段
  notifyMajorStockMoves(market.stocks, todayIso);

  if (sessionPriceEventFiredDate !== todayIso) {
    sessionPriceEventFiredDate = todayIso;
    emitFinanceDomainEvent("price", {
      summary: `股市完成 ${gapDays} 日行情结算（${todayIso}）`,
    });
  }

  return market;
}

function distributeStockDividend(stock: StockItem, todayIso: string): void {
  const dividendPerShare = Math.max(0.05, Number((stock.price * 0.015).toFixed(2)));
  for (const accountId of listAllAccountIds()) {
    const fin = loadAccountFinanceHot(accountId);
    const holding = fin.holdings.find(h => h.code === stock.code && h.shares > 0);
    if (!holding) continue;
    const payout = Math.round(holding.shares * dividendPerShare);
    if (payout < 1) continue;
    earn(accountId, {
      amount: payout,
      title: `${stock.name}现金分红`,
      category: "股票分红",
      source: "dividend",
    });
    void appendFinanceSmsToCharacterPhone({
      accountId,
      eventDedupKey: `div:${stock.code}`,
      senderName: "星海证券",
      text: `【星海证券】您持有的${stock.name}(${stock.code})派发现金红利${formatCnyInt(payout)}，已入账可用现金。`,
      dateIso: todayIso,
    });
  }
}

function pushFinanceEventNote(fin: AccountFinanceHot, note: FinancePromptEventNote): AccountFinanceHot {
  const dedup = fin.recentEvents.filter(e => !(e.kind === note.kind && e.date === note.date && e.fact === note.fact));
  return {
    ...fin,
    recentEvents: [note, ...dedup].slice(0, 4),
  };
}

function notifyMajorStockMoves(stocks: StockItem[], todayIso: string): void {
  const accountIds = listAllAccountIds();
  for (const stock of stocks) {
    const pct = stock.prevClose > 0 ? (stock.price - stock.prevClose) / stock.prevClose : 0;
    if (Math.abs(pct) < 0.06) continue;
    const pctStr = `${pct >= 0 ? "+" : ""}${(pct * 100).toFixed(1)}%`;
    const dirWord = pct >= 0 ? "大涨" : "大跌";

    // 1. 通知自家上市公司的老板
    if (stock.ownerId && !stock.ownerId.startsWith("npc:")) {
      let fin = loadAccountFinanceHot(stock.ownerId);
      const fact = `自家公司${stock.name}今日股价${dirWord}${pctStr}`;
      fin = pushFinanceEventNote(fin, { kind: "price", date: todayIso, fact });
      saveAccountFinanceHot(fin);
      void appendFinanceSmsToCharacterPhone({
        accountId: stock.ownerId,
        eventDedupKey: `own_move:${stock.code}`,
        senderName: "星海证券",
        text: `【星海证券】您控股的${stock.name}(${stock.code})今日${dirWord}${pctStr}，现价¥${stock.price.toFixed(2)}，请关注市值波动。`,
        dateIso: todayIso,
      });
    }

    // 2. 通知重仓该股的账户
    for (const accountId of accountIds) {
      if (accountId === stock.ownerId) continue;
      let fin = loadAccountFinanceHot(accountId);
      const holding = fin.holdings.find(h => h.code === stock.code && h.shares > 0);
      if (!holding) continue;
      const mv = Math.round(holding.shares * stock.price);
      if (mv < 3000) continue;
      const fact = `持仓${stock.name}今日${dirWord}${pctStr}`;
      fin = pushFinanceEventNote(fin, { kind: "price", date: todayIso, fact });
      saveAccountFinanceHot(fin);
      void appendFinanceSmsToCharacterPhone({
        accountId,
        eventDedupKey: `hold_move:${stock.code}`,
        senderName: "星海证券",
        text: `【星海证券】您持仓的${stock.name}(${stock.code})今日${dirWord}${pctStr}，现价¥${stock.price.toFixed(2)}。`,
        dateIso: todayIso,
      });
    }
  }
}

// ── 换一批路人股（只换未持仓且非锚点的路人股，保留全部持仓和锚点股） ─────────────────────────────

export async function refreshPasserbyStocks(): Promise<{
  ok: boolean;
  replacedCount: number;
  stocks: StockItem[];
  error?: string;
}> {
  syncListedCompaniesToStockPool();
  const market = loadStockMarket();
  const heldCodes = collectHeldStockCodes();

  const kept = market.stocks.filter(s => s.isAnchor || heldCodes.has(s.code));
  const replaceableCount = Math.max(0, Math.min(market.maxPoolSize - kept.length, Math.max(4, market.stocks.length - kept.length)));
  if (replaceableCount === 0) {
    return { ok: true, replacedCount: 0, stocks: market.stocks };
  }

  const usedCodes = new Set(kept.map(s => s.code));
  const usedNames = new Set(kept.map(s => s.name));
  const nowTag = `${Date.now().toString(36)}`;

  let aiCandidates: Array<{ name: string; industry: string; basePrice?: number }> = [];
  const api = resolveFinanceApiConfig();
  if (api) {
    try {
      const { sendLLMRequest } = await import("./chat-engine");
      const raw = await sendLLMRequest(
        api,
        null,
        [
          {
            role: "system",
            content: `你是虚构股市板块生成器。生成 ${replaceableCount} 家风格各异的虚构A股风格上市公司 JSON 数组：[{"name":"4字以内简称","industry":"行业","basePrice":32.5}]。不要与已有名称重复，只输出严格 JSON 数组。`,
          },
          {
            role: "user",
            content: `已有股票名称（勿重复）：${Array.from(usedNames).join("、") || "无"}`,
          },
        ],
        [],
        { characterName: "股票市场" },
        { appId: "finance_stock_refresh", skipOutputRegex: true },
      );
      const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
      const parsed = JSON.parse(jsonrepair(cleaned));
      if (Array.isArray(parsed)) {
        aiCandidates = parsed
          .filter(x => x && typeof x === "object" && typeof (x as Record<string, unknown>).name === "string")
          .map(x => {
            const obj = x as Record<string, unknown>;
            return {
              name: String(obj.name).trim().slice(0, 12),
              industry: String(obj.industry || "综合产业").trim().slice(0, 10),
              basePrice: Number(obj.basePrice) || undefined,
            };
          })
          .filter(x => x.name && !usedNames.has(x.name));
      }
    } catch {
      // 失败静默兜底本地模板池
    }
  }

  const freshPasserby: StockItem[] = [];
  for (let i = 0; i < replaceableCount; i += 1) {
    const custom = aiCandidates[i];
    freshPasserby.push(buildOnePasserbyStock(`refresh:${nowTag}:${i}`, usedCodes, usedNames, custom));
  }

  const saved = saveStockMarket(
    {
      ...market,
      stocks: [...kept, ...freshPasserby].slice(0, market.maxPoolSize),
    },
    { immediate: true },
  );
  return { ok: true, replacedCount: freshPasserby.length, stocks: saved.stocks };
}

// ── 股票买卖（严格走 pay / earn、手续费、单股每日次数上限、引用同步） ─────────────────────────────

export function estimateStockTrade(code: string, side: "buy" | "sell", shares: number): {
  ok: boolean;
  price: number;
  grossAmount: number;
  fee: number;
  netCashImpact: number;
  error?: string;
} {
  const market = loadStockMarket();
  const stock = market.stocks.find(s => s.code === code);
  const safeShares = toPositiveInt(shares);
  if (!stock) return { ok: false, price: 0, grossAmount: 0, fee: 0, netCashImpact: 0, error: "股票不存在。" };
  if (safeShares <= 0) return { ok: false, price: stock.price, grossAmount: 0, fee: 0, netCashImpact: 0, error: "股数须为正整数。" };

  const grossAmount = Math.max(1, Math.round(stock.price * safeShares));
  const fee = Math.max(1, Math.round(grossAmount * (market.feeRate || 0.001)));
  const netCashImpact = side === "buy" ? grossAmount + fee : Math.max(1, grossAmount - fee);
  return { ok: true, price: stock.price, grossAmount, fee, netCashImpact };
}

export function buyStock(accountId: string, code: string, shares: number): {
  ok: boolean;
  cost?: number;
  fee?: number;
  error?: string;
} {
  const market = settleStockMarketLazily();
  const stock = market.stocks.find(s => s.code === code);
  if (!stock) return { ok: false, error: "股票不存在或已退市。" };
  const safeShares = toPositiveInt(shares);
  if (safeShares <= 0) return { ok: false, error: "买入股数必须是正整数。" };

  const todayIso = formatIsoDate(new Date());
  const fin = loadAccountFinanceHot(accountId);
  const existing = fin.holdings.find(h => h.code === code);
  const todayCount = existing?.todayTradeDate === todayIso ? (existing.todayTradeCount || 0) : 0;
  if (todayCount >= market.dailyTradeLimitPerStock) {
    return { ok: false, error: `今日该股交易次数已达上限（${market.dailyTradeLimitPerStock} 次）。` };
  }

  const est = estimateStockTrade(code, "buy", safeShares);
  const payRes = pay(accountId, {
    amount: est.netCashImpact,
    title: `买入${stock.name} ${safeShares}股(含费¥${est.fee})`,
    category: "股票交易",
    source: "stock",
  });
  if (!payRes.ok) {
    return { ok: false, error: payRes.error || "现金余额不足。" };
  }

  const nextHoldings = [...fin.holdings];
  if (existing) {
    const totalShares = existing.shares + safeShares;
    const nextAvg = Number(
      ((existing.shares * existing.avgCost + est.netCashImpact) / totalShares).toFixed(2),
    );
    const idx = nextHoldings.findIndex(h => h.code === code);
    nextHoldings[idx] = {
      ...existing,
      name: stock.name,
      shares: totalShares,
      avgCost: nextAvg,
      todayTradeDate: todayIso,
      todayTradeCount: todayCount + 1,
    };
  } else {
    nextHoldings.unshift({
      code: stock.code,
      name: stock.name,
      shares: safeShares,
      avgCost: Number((est.netCashImpact / safeShares).toFixed(2)),
      todayTradeDate: todayIso,
      todayTradeCount: 1,
    });
  }

  saveAccountFinanceHot({ ...fin, holdings: nextHoldings }, { immediate: true });
  syncAccountNonCashReferences(accountId);
  emitFinanceUpdated(accountId);
  return { ok: true, cost: est.netCashImpact, fee: est.fee };
}

export function sellStock(accountId: string, code: string, shares: number): {
  ok: boolean;
  proceeds?: number;
  fee?: number;
  error?: string;
} {
  const market = settleStockMarketLazily();
  const stock = market.stocks.find(s => s.code === code);
  if (!stock) return { ok: false, error: "股票不存在。" };
  const safeShares = toPositiveInt(shares);
  if (safeShares <= 0) return { ok: false, error: "卖出股数必须是正整数。" };

  const todayIso = formatIsoDate(new Date());
  const fin = loadAccountFinanceHot(accountId);
  const idx = fin.holdings.findIndex(h => h.code === code);
  if (idx < 0 || fin.holdings[idx].shares < safeShares) {
    return { ok: false, error: "持仓股数不足。" };
  }
  const existing = fin.holdings[idx];
  const todayCount = existing.todayTradeDate === todayIso ? (existing.todayTradeCount || 0) : 0;
  if (todayCount >= market.dailyTradeLimitPerStock) {
    return { ok: false, error: `今日该股交易次数已达上限（${market.dailyTradeLimitPerStock} 次）。` };
  }

  // 若股票持仓整体被抵押，清仓全部股票前提示阻止
  const hot = loadAccountHot(accountId);
  const stockRef = hot?.nonCash.find(a => a.refType === "stock_holding");
  const totalSharesAcrossAll = fin.holdings.reduce((s, h) => s + h.shares, 0);
  if (stockRef?.pledgedByContractId && totalSharesAcrossAll <= safeShares) {
    return { ok: false, error: "你的股票持仓正在抵押贷款中，抵押期间不可清空持仓。" };
  }

  const est = estimateStockTrade(code, "sell", safeShares);
  const earnRes = earn(accountId, {
    amount: est.netCashImpact,
    title: `卖出${stock.name} ${safeShares}股(扣费¥${est.fee})`,
    category: "股票交易",
    source: "stock",
  });
  if (!earnRes.ok) return { ok: false, error: earnRes.error || "卖出入账失败。" };

  const remain = existing.shares - safeShares;
  const nextHoldings = [...fin.holdings];
  if (remain > 0) {
    nextHoldings[idx] = {
      ...existing,
      shares: remain,
      todayTradeDate: todayIso,
      todayTradeCount: todayCount + 1,
    };
  } else {
    nextHoldings.splice(idx, 1);
  }

  saveAccountFinanceHot({ ...fin, holdings: nextHoldings }, { immediate: true });
  syncAccountNonCashReferences(accountId);
  emitFinanceUpdated(accountId);
  return { ok: true, proceeds: est.netCashImpact, fee: est.fee };
}

// ── char 按投资风格每日惰性小幅调仓（绝不调 AI，老板不炒自家股） ─────────────────────────────

export function runCharacterDailyStockRebalance(accountId: string, todayIso: string): void {
  if (accountId === "user") return;
  const fin = loadAccountFinanceHot(accountId);
  if (fin.investmentStyle === "none") return;
  const hot = loadAccountHot(accountId);
  if (!hot || hot.cash < 2000) return;

  // 每天按概率触发（保守低频、激进高频）
  const triggerProb =
    fin.investmentStyle === "aggressive"
      ? 0.35
      : fin.investmentStyle === "insider"
        ? 0.25
        : 0.14;
  if (seededRandom(`rebal:${accountId}:${todayIso}`) > triggerProb) return;

  const market = loadStockMarket();
  // 老板不炒自家股
  const candidates = market.stocks.filter(s => s.ownerId !== accountId);
  if (candidates.length === 0) return;

  // 若已有持仓且盈利超 8% 或亏损超 8%，有机会止盈/调仓卖出
  for (const h of fin.holdings) {
    const st = candidates.find(s => s.code === h.code);
    if (!st || h.shares < 10) continue;
    const pnlPct = h.avgCost > 0 ? (st.price - h.avgCost) / h.avgCost : 0;
    const shouldSell =
      (fin.investmentStyle === "conservative" && (pnlPct > 0.08 || pnlPct < -0.06)) ||
      (fin.investmentStyle === "aggressive" && (pnlPct > 0.18 || pnlPct < -0.12)) ||
      (fin.investmentStyle === "insider" && st.trendBias < -0.005);
    if (shouldSell) {
      const sellQty = Math.max(1, Math.round(h.shares * 0.4));
      sellStock(accountId, st.code, sellQty);
      return;
    }
  }

  // 小幅买入：受现金比例严格限制（保守 ≤8%、消息灵通 ≤12%、激进 ≤16%）
  const maxCashRatio =
    fin.investmentStyle === "aggressive" ? 0.16 : fin.investmentStyle === "insider" ? 0.12 : 0.08;
  const budget = Math.floor(hot.cash * maxCashRatio * (0.4 + seededRandom(`bud:${accountId}:${todayIso}`) * 0.6));
  if (budget < 500) return;

  // 消息灵通偏好正向 trendBias；保守偏好低波动；激进偏好高热度
  const sorted = [...candidates].sort((a, b) => {
    if (fin.investmentStyle === "insider") return b.trendBias - a.trendBias;
    if (fin.investmentStyle === "aggressive") return b.heat - a.heat;
    return Math.abs(a.trendBias) - Math.abs(b.trendBias);
  });
  const chosen = sorted[seededInt(`pick:${accountId}:${todayIso}`, 0, Math.min(2, sorted.length - 1))];
  if (!chosen || chosen.price <= 0) return;
  const shares = Math.floor(budget / (chosen.price * (1 + (market.feeRate || 0.001))));
  if (shares >= 10) {
    buyStock(accountId, chosen.code, shares);
  }
}

// ── 点开详情才调独立 API 生成简报（缓存 3 天）与新闻 ─────────────────────────────

export async function loadOrGenerateStockBriefAndNews(
  code: string,
  forceRefresh = false,
): Promise<{ ok: boolean; stock?: StockItem; cached: boolean; error?: string }> {
  const market = loadStockMarket();
  const idx = market.stocks.findIndex(s => s.code === code);
  if (idx < 0) return { ok: false, cached: false, error: "股票不存在。" };
  const stock = market.stocks[idx];

  const cachedAtMs = stock.briefCachedAt ? Date.parse(stock.briefCachedAt) : 0;
  if (!forceRefresh && stock.brief && Number.isFinite(cachedAtMs) && Date.now() - cachedAtMs < BRIEF_CACHE_MS) {
    return { ok: true, stock, cached: true };
  }

  const registry = loadCompanyRegistry();
  const company = stock.companyId ? registry.companies.find(c => c.id === stock.companyId) : undefined;
  const pct = stock.prevClose > 0 ? ((stock.price - stock.prevClose) / stock.prevClose) * 100 : 0;

  const api = resolveFinanceApiConfig();
  if (!api) {
    const fallbackBrief = `${stock.name}深耕${stock.industry}领域，当前股价¥${stock.price.toFixed(2)}（${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%），市场关注度${stock.heat}。`;
    const fallbackNews = [
      `${stock.name}发布季度经营简报，${stock.industry}主营业务保持平稳运行`,
      `机构调研关注${stock.name}近期资金动向与估值变化`,
    ];
    const updated: StockItem = {
      ...stock,
      brief: fallbackBrief,
      news: fallbackNews,
      briefCachedAt: new Date().toISOString(),
    };
    const nextStocks = [...market.stocks];
    nextStocks[idx] = updated;
    saveStockMarket({ ...market, stocks: nextStocks });
    return { ok: true, stock: updated, cached: false };
  }

  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const factPrompt = [
      `股票代码：${stock.code}`,
      `名称：${stock.name}`,
      `行业：${stock.industry}`,
      company ? `老板：${company.ownerName}（持股 ${Math.round(company.ownerStake * 100)}%，规模：${company.scale}）` : "类型：市场公开上市公司",
      `当前股价：¥${stock.price.toFixed(2)}，今日涨跌幅：${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`,
    ].join("\n");

    const raw = await sendLLMRequest(
      api,
      null,
      [
        {
          role: "system",
          content:
            '你是虚拟手机财经终端分析师。请根据提供的真实公司与行情数据，输出严格 JSON：{"brief":"<=90字公司简报，须与行业老板规模一致","news":["<=42字近期快讯1","<=42字近期快讯2"],"trendHint":0.005}。其中 trendHint 为你对后续趋势的微调建议，范围必须在 -0.015 到 0.015 之间（价格仍由代码计算，你只写简报和新闻）。只输出 JSON。',
        },
        { role: "user", content: factPrompt },
      ],
      [],
      { characterName: "财经资讯" },
      { appId: "finance_stock_brief", skipOutputRegex: true },
    );
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const parsed = JSON.parse(jsonrepair(cleaned)) as Record<string, unknown>;
    const brief = typeof parsed.brief === "string" && parsed.brief.trim()
      ? parsed.brief.trim().slice(0, 110)
      : `${stock.name}主营${stock.industry}，当前市场交投活跃。`;
    const news = Array.isArray(parsed.news)
      ? parsed.news.map(n => String(n || "").trim().slice(0, 48)).filter(Boolean).slice(0, 2)
      : [];
    // 代码严格夹取 AI 提议的趋势倾向微调幅度
    const trendHint = clampNumber(parsed.trendHint, -0.015, 0.015, 0);
    const nextBias = Number(clampNumber(stock.trendBias + trendHint * 0.5, -0.025, 0.025, stock.trendBias).toFixed(4));

    const updated: StockItem = {
      ...stock,
      brief,
      news: news.length ? news : [`${stock.name}近期业务运行平稳，市场持续关注其后续表现`],
      trendBias: nextBias,
      briefCachedAt: new Date().toISOString(),
    };
    const nextStocks = [...market.stocks];
    nextStocks[idx] = updated;
    saveStockMarket({ ...market, stocks: nextStocks }, { immediate: true });
    return { ok: true, stock: updated, cached: false };
  } catch (err) {
    return {
      ok: false,
      stock,
      cached: false,
      error: err instanceof Error ? err.message : "生成简报失败",
    };
  }
}

/** 更新股票市场配置（手续费率、单股每日交易次数上限、池子上限） */
export function updateStockMarketSettings(patch: {
  feeRate?: number;
  dailyTradeLimitPerStock?: number;
  maxPoolSize?: number;
}): StockMarketState {
  const market = loadStockMarket();
  return saveStockMarket(
    {
      ...market,
      feeRate: patch.feeRate !== undefined ? clampNumber(patch.feeRate, 0, 0.01, market.feeRate) : market.feeRate,
      dailyTradeLimitPerStock:
        patch.dailyTradeLimitPerStock !== undefined
          ? Math.round(clampNumber(patch.dailyTradeLimitPerStock, 1, 50, market.dailyTradeLimitPerStock))
          : market.dailyTradeLimitPerStock,
      maxPoolSize:
        patch.maxPoolSize !== undefined
          ? Math.round(clampNumber(patch.maxPoolSize, 8, MAX_STOCK_POOL, market.maxPoolSize))
          : market.maxPoolSize,
    },
    { immediate: true },
  );
}
