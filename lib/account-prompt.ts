// lib/account-prompt.ts
// 财务状态极简提示词注入：user 与 char 各一行，合计严格 ≤ 150 字，金额模糊为量感，绝不泄露密码

import { computeNetAssets, formatFuzzyAmount, loadAccountProfileCold } from "./account-storage";
import { getAccountLifeEffectSummary, settleAccountLazily } from "./account-settlement";
import { listSubCardsHeldBy } from "./account-transactions";
import { getCharAccountId, USER_ACCOUNT_ID, type AccountHotState } from "./account-types";
import { settleFinanceLazily } from "./finance-bank-engine";
import {
  computeAccountDemandTotal,
  computeAccountLiabilities,
  computeAccountTermTotal,
  loadCompanyRegistry,
  loadStockMarket,
} from "./finance-storage";
import type { AccountFinanceHot } from "./finance-types";
import { settleCharShoppingLifeLazily } from "./shop-char-life-engine";
import { buildShopEventPromptNote, buildShopOneLineStatus } from "./shop-order-engine";

const MAX_TOTAL_PROMPT_CHARS = 440;
const MAX_LINE_CHARS = 135;
const MAX_FIN_EVENT_CHARS = 120;

function truncateSmart(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

function buildMealBrief(hot: AccountHotState): string {
  const streak = hot.todayMeals.missedStreak || 0;
  if (streak >= 2) return `连漏${streak}餐`;
  if (streak === 1) return "漏了1餐";
  const meals = hot.todayMeals;
  const doneCount = [meals.breakfast, meals.lunch, meals.dinner].filter(
    m => m && (m.status === "paid" || m.status === "fed"),
  ).length;
  if (hot.mealMode === "home_cook") return "家里做饭";
  if (hot.mealMode === "canteen") return "食堂用餐";
  return doneCount > 0 ? `今吃${doneCount}餐` : "今日未用餐";
}

function findRecentLargeEntry(hot: AccountHotState): string | null {
  const threshold = Math.max(200, Math.round(hot.estMonthlySpend * 0.15));
  const sevenDaysAgo = Date.now() - 7 * 86_400_000;
  for (const entry of hot.ledger.slice(0, 12)) {
    const ts = Date.parse(entry.t);
    if (Number.isFinite(ts) && ts < sevenDaysAgo) break;
    if (entry.a >= threshold) {
      const verb = entry.d === "in" ? "入账" : "花了";
      return `近${verb}${formatFuzzyAmount(entry.a)}(${entry.n.slice(0, 6)})`;
    }
  }
  return null;
}

function buildSubCardBrief(hot: AccountHotState): string | null {
  const activeIssued = hot.subCards.filter(c => c.status === "active");
  if (activeIssued.length > 0) {
    const used = activeIssued.reduce((s, c) => s + c.monthlyUsed, 0);
    const latestSubEntry = hot.ledger.find(e => e.src === "subcard");
    if (latestSubEntry) {
      return `副卡近用${formatFuzzyAmount(latestSubEntry.a)}(${latestSubEntry.n.slice(0, 6)})`;
    }
    return used > 0 ? `副卡本月用${formatFuzzyAmount(used)}` : `开有${activeIssued.length}张副卡`;
  }
  const held = listSubCardsHeldBy(hot.ownerKind === "user" ? USER_ACCOUNT_ID : hot.id.replace(/^char:/, ""));
  if (held.length > 0) {
    return `持${held[0].ownerName.slice(0, 4)}副卡`;
  }
  return null;
}

function buildFinanceBriefParts(accountId: string, fin: AccountFinanceHot): string[] {
  const parts: string[] = [];
  const demandTotal = computeAccountDemandTotal(fin);
  const termTotal = computeAccountTermTotal(fin);
  const totalDeposit = demandTotal + termTotal;
  if (totalDeposit > 0) {
    parts.push(`存款${formatFuzzyAmount(totalDeposit)}`);
  }

  const liabilities = computeAccountLiabilities(fin);
  if (liabilities > 0) {
    parts.push(`有负债(${formatFuzzyAmount(liabilities)})`);
  } else {
    parts.push("无负债");
  }

  const creditLabel =
    fin.creditImpression === "good" ? "信用好" : fin.creditImpression === "normal" ? "信用一般" : "信用差";
  parts.push(creditLabel);

  // 阶段 C：重仓股涨跌感 & 自家公司股价异动
  const market = loadStockMarket();
  if (fin.holdings.length > 0) {
    let topHolding = fin.holdings[0];
    let topVal = 0;
    for (const h of fin.holdings) {
      const st = market.stocks.find(s => s.code === h.code);
      const val = (st?.price ?? h.avgCost) * h.shares;
      if (val > topVal) {
        topVal = val;
        topHolding = h;
      }
    }
    const st = market.stocks.find(s => s.code === topHolding.code);
    if (st && topHolding.avgCost > 0) {
      const pnlPct = ((st.price - topHolding.avgCost) / topHolding.avgCost) * 100;
      const feel =
        pnlPct >= 10 ? "大赚" : pnlPct >= 2 ? "小涨" : pnlPct <= -10 ? "深套" : pnlPct <= -2 ? "浮亏" : "持平";
      parts.push(`重仓${st.name.slice(0, 4)}${feel}`);
    }
  }

  const registry = loadCompanyRegistry();
  const ownListed = registry.companies.find(c => c.ownerId === accountId && c.isListed && c.stockCode);
  if (ownListed?.stockCode) {
    const st = market.stocks.find(s => s.code === ownListed.stockCode);
    if (st && st.prevClose > 0) {
      const dayPct = ((st.price - st.prevClose) / st.prevClose) * 100;
      if (Math.abs(dayPct) >= 4) {
        parts.push(`自家${ownListed.name.slice(0, 4)}股价${dayPct > 0 ? "大涨" : "大跌"}`);
      }
    }
  }

  return parts;
}

function buildRecentFinanceEventNote(
  charHot: AccountHotState,
  charFin: AccountFinanceHot,
  userFin: AccountFinanceHot,
): string | null {
  const facts: string[] = [];
  // 用户若使用了角色签发的副卡，角色必定能看到这部分副卡消费流水（独立注入，避免被截断）
  const sevenDaysAgo = Date.now() - 7 * 86_400_000;
  const userSubCards = charHot.subCards.filter(c => c.holderType === "user" || c.holderId === USER_ACCOUNT_ID);
  if (userSubCards.length > 0) {
    const userTags = new Set(userSubCards.map(c => `副卡·${c.holderName}`.slice(0, 16)));
    const recentSubEntries = charHot.ledger
      .filter(e => {
        if (e.src !== "subcard") return false;
        if (e.card && !userTags.has(e.card)) return false;
        const ts = Date.parse(e.t);
        return !Number.isFinite(ts) || ts >= sevenDaysAgo;
      })
      .slice(0, 3);
    if (recentSubEntries.length > 0) {
      const items = recentSubEntries
        .map(e => `「${e.n.slice(0, 10)}」${formatFuzzyAmount(e.a)}`)
        .join("、");
      facts.push(`对方近期刷了你的副卡：${items}`);
    }
  }
  const recent = [...charFin.recentEvents.slice(0, 2), ...userFin.recentEvents.slice(0, 1)];
  for (const ev of recent) {
    if (!facts.some(f => f.includes(ev.fact))) {
      facts.push(ev.fact);
    }
  }
  if (facts.length === 0) return null;
  return truncateSmart(`金融与副卡动态(已知事实)：${facts.join("；")}`, MAX_FIN_EVENT_CHARS);
}

function buildOneAccountLine(
  accountId: string,
  rolePrefix: string,
  options?: { includeSecurityHint?: boolean },
): { line: string; hot: AccountHotState; fin: AccountFinanceHot } {
  const hot = settleAccountLazily(accountId);
  const fin = settleFinanceLazily(accountId);
  const life = getAccountLifeEffectSummary(accountId);
  const netInfo = computeNetAssets(hot);
  const tierShort = hot.tierLabel.slice(0, 8);

  const parts: string[] = [];
  parts.push(`${tierShort}`);
  parts.push(`现金${formatFuzzyAmount(hot.cash)}`);
  if (netInfo.netAssets > hot.cash * 1.35) {
    parts.push(`净资产${formatFuzzyAmount(netInfo.netAssets)}`);
  }

  parts.push(...buildFinanceBriefParts(accountId, fin));
  parts.push(buildMealBrief(hot));

  if (life.hasWaterOrPowerCut) {
    parts.push("欠水电已停");
  } else if (life.hasOverdueBills) {
    parts.push(`待缴${life.overdueBillNames[0]?.slice(0, 4) || "账单"}`);
  }

  const big = findRecentLargeEntry(hot);
  if (big) parts.push(big);

  const cardBrief = buildSubCardBrief(hot);
  if (cardBrief) parts.push(cardBrief);

  const shopBrief = buildShopOneLineStatus(accountId);
  if (shopBrief) parts.push(shopBrief);

  if (options?.includeSecurityHint) {
    const recentFail = hot.accessLogs.slice(0, 5).some(log => !log.ok);
    if (recentFail) {
      parts.push("有人试错查账密码");
    }
    // 严格规则：绝不读取或注入 cold.password 与银行卡 password，仅可注入 passwordHint 线索
    const cold = loadAccountProfileCold(accountId);
    const hint = cold?.passwordHint?.replace(/\d{4,6}/g, "****").trim();
    if (hint) {
      parts.push(`密索:${hint.slice(0, 12)}`);
    }
  }

  return {
    line: truncateSmart(`${rolePrefix}：${parts.join("，")}`, MAX_LINE_CHARS),
    hot,
    fin,
  };
}

/**
 * 构建注入到系统提示词的真实账户与金融状态（平时一人一行，触发事件/副卡消费时追加事件段）。
 * 严禁包含任何账户或银行卡密码明文。
 */
export function buildAccountPromptContext(characterId?: string, characterName?: string): string {
  try {
    const userRes = buildOneAccountLine(USER_ACCOUNT_ID, "用户财务");
    if (!characterId) {
      return truncateSmart(userRes.line, MAX_TOTAL_PROMPT_CHARS);
    }
    // 惰性触发角色购物生活与日程购买提取（零轮询，按日程 ID 与日期去重）
    void settleCharShoppingLifeLazily(characterId);

    const charAccountId = getCharAccountId(characterId);
    const charLabel = `${(characterName || "角色").slice(0, 4)}财务`;
    const charRes = buildOneAccountLine(charAccountId, charLabel, { includeSecurityHint: true });

    const eventNote = buildRecentFinanceEventNote(charRes.hot, charRes.fin, userRes.fin);
    const shopEventNote = buildShopEventPromptNote(characterId);
    const hasParcelSignal = Boolean(shopEventNote) || /包裹|待评价/.test(userRes.line) || /包裹|待评价/.test(charRes.line);
    const parcelRuleHint = hasParcelSignal
      ? "规则：快递、代收、异常与已签收礼物为已知事实，依人设反应；标注保密的在途惊喜严禁剧透商品名；网购提议可用[网购:商品名:金额]/[网购送礼:商品名:金额:留言]/[帮我付:商品名:金额:备注]。"
      : null;
    const lines = [
      userRes.line,
      charRes.line,
      ...(shopEventNote ? [truncateSmart(shopEventNote, 88)] : []),
      ...(eventNote ? [eventNote] : []),
      ...(parcelRuleHint ? [parcelRuleHint] : []),
    ];
    return truncateSmart(lines.join("\n"), MAX_TOTAL_PROMPT_CHARS + (parcelRuleHint ? 60 : 0));
  } catch {
    return "";
  }
}
