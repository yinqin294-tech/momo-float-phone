// lib/account-prompt.ts
// 财务状态极简提示词注入：user 与 char 各一行，合计严格 ≤ 150 字，金额模糊为量感，绝不泄露密码

import {
  computeNetAssets,
  formatFuzzyAmount,
  loadAccountProfileCold,
  resolveEffectiveUserAccountId,
} from "./account-storage";
import { getAccountLifeEffectSummary, settleAccountLazily } from "./account-settlement";
import {
  doesSubCardBelongToHolder,
  getSpendableAssetsSnapshot,
  isSubCardInactive,
} from "./account-transactions";
import { getCharAccountId, USER_ACCOUNT_ID, type AccountHotState } from "./account-types";
import { getActiveUserEntityId } from "./chat-scope-storage";
import { extractRawUserId, makeUserEntityId } from "./entity-id";
import { settleFinanceLazily } from "./finance-bank-engine";
import {
  computeAccountLiabilities,
  computeAccountTermTotal,
  computeSpendableBankDemandTotal,
  loadCompanyRegistry,
  loadStockMarket,
} from "./finance-storage";
import type { AccountFinanceHot } from "./finance-types";
import { settleCharShoppingLifeLazily } from "./shop-char-life-engine";
import { buildShopEventPromptNote, buildShopOneLineStatus } from "./shop-order-engine";
import { loadShopConfig } from "./shop-storage";
import { buildWorldDynamicsPromptNote } from "./world-finance-bridge";
import { buildIntelPromptNote } from "./intel-engine";

const MAX_SHOP_EVENT_CHARS = 60;
const MAX_FIN_EVENT_CHARS = 110;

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

// 一行状态不报卡数、卡号、单卡余额等卡片细节；仅在事件段出现副卡动态/查岗/私房卡发现时追加一小段
function sanitizePromptSecrets(text: string): string {
  return text
    .replace(/\b62\d{2}[\s*\d]{6,16}\b/g, "****")
    .replace(/(?:密码|pin)[：:\s]*\d{4,6}/gi, "密码****");
}

function buildFinanceBriefParts(accountId: string, fin: AccountFinanceHot, options?: { skipDemand?: boolean }): string[] {
  const parts: string[] = [];
  // 严格保护私房卡：仅统计非私房活期，绝不把未公开私房卡余额混入提示词
  const demandTotal = computeSpendableBankDemandTotal(fin);
  const termTotal = computeAccountTermTotal(fin);
  const totalDeposit = (options?.skipDemand ? 0 : demandTotal) + termTotal;
  if (totalDeposit > 0) {
    parts.push(options?.skipDemand ? `定期${formatFuzzyAmount(termTotal)}` : `存款${formatFuzzyAmount(totalDeposit)}`);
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
  targetUserAccountId: string,
  targetUserEntityId?: string | null,
): string | null {
  const facts: string[] = [];
  // 用户若使用了角色签发的副卡，角色必定能看到这部分副卡消费流水（独立注入，避免被截断）
  // 阶段 B1 多用户隔离：仅匹配当前对话目标用户持有的副卡，不把其他用户的副卡消费混进提示词
  const sevenDaysAgo = Date.now() - 7 * 86_400_000;
  const nowMs = Date.now();
  const holderKey = targetUserEntityId || targetUserAccountId;
  const userSubCards = charHot.subCards.filter(c => {
    if (c.status !== "active" || isSubCardInactive(c, nowMs)) return false;
    if (c.holderType !== "user" && c.holderId !== USER_ACCOUNT_ID && !c.holderId.startsWith("user:")) return false;
    return doesSubCardBelongToHolder(c, holderKey)
      || (targetUserAccountId !== holderKey && doesSubCardBelongToHolder(c, targetUserAccountId));
  });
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
    const safeFact = sanitizePromptSecrets(ev.fact);
    if (safeFact && !facts.some(f => f.includes(safeFact))) {
      facts.push(safeFact);
    }
  }
  if (facts.length === 0) return null;
  return truncateSmart(sanitizePromptSecrets(`金融与副卡动态(已知事实)：${facts.join("；")}`), MAX_FIN_EVENT_CHARS);
}

function buildOneAccountLine(
  accountId: string,
  rolePrefix: string,
  options?: { includeSecurityHint?: boolean; includeSpendableCards?: boolean; activeUserAccountId?: string | null },
): { line: string; hot: AccountHotState; fin: AccountFinanceHot } {
  const hot = settleAccountLazily(accountId);
  const fin = settleFinanceLazily(accountId);
  const life = getAccountLifeEffectSummary(accountId);
  const netInfo = computeNetAssets(hot);
  const tierShort = hot.tierLabel.slice(0, 8);

  const parts: string[] = [];
  parts.push(`${tierShort}`);
  if (options?.includeSpendableCards) {
    const snap = getSpendableAssetsSnapshot(accountId, options.activeUserAccountId ?? null);
    parts.push(`零钱${formatFuzzyAmount(snap.walletCash)}`);
    if (snap.bankTotal > 0 && snap.bankCards.length > 0) {
      const cardBrief = snap.bankCards
        .slice(0, 2)
        .map(c => `${c.label.slice(0, 6)}${formatFuzzyAmount(c.balance)}`)
        .join("/");
      parts.push(`银行卡${formatFuzzyAmount(snap.bankTotal)}(${cardBrief})`);
    }
    if (snap.subCardTotal > 0 && snap.subCards.length > 0) {
      const subBrief = snap.subCards
        .slice(0, 2)
        .map(s => `${s.ownerName.slice(0, 5)}余${formatFuzzyAmount(s.remainingMonthly)}`)
        .join("/");
      parts.push(`可用副卡${formatFuzzyAmount(snap.subCardTotal)}(${subBrief})`);
    }
    parts.push(`总可用${formatFuzzyAmount(snap.totalSpendable)}`);
  } else {
    parts.push(`现金${formatFuzzyAmount(hot.cash)}`);
  }
  if (netInfo.netAssets > hot.cash * 1.35) {
    parts.push(`净资产${formatFuzzyAmount(netInfo.netAssets)}`);
  }

  parts.push(...buildFinanceBriefParts(accountId, fin, { skipDemand: Boolean(options?.includeSpendableCards) }));
  parts.push(buildMealBrief(hot));

  if (life.hasWaterOrPowerCut) {
    parts.push("欠水电已停");
  } else if (life.hasOverdueBills) {
    parts.push(`待缴${life.overdueBillNames[0]?.slice(0, 4) || "账单"}`);
  }

  const big = findRecentLargeEntry(hot);
  if (big) parts.push(big);

  // 一行状态不报卡细节（副卡/查岗/私房卡动态统一放在事件段按需追加）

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
    line: `${rolePrefix}：${parts.join("，")}`,
    hot,
    fin,
  };
}

/**
 * 阶段 D 收尾：构建整个经济系统（账户 + 金融 + 购物）的系统提示词注入。
 * - 总预算由 loadShopConfig().economyPromptBudget 可配置控制（默认 460 字，范围 240~900）；
 * - 严格保证【事件段优先于一行状态】：先保留购物事件段（≤60字）与金融副卡事件段，再按剩余预算分配 user/char 一行状态；
 * - 严禁泄露任何账户/银行卡密码明文、具体收货门牌或未签收神秘礼物商品名。
 */
export function buildAccountPromptContext(
  characterId?: string,
  characterName?: string,
  targetUserId?: string | null,
): string {
  try {
    const totalBudget = Math.min(900, Math.max(240, loadShopConfig().economyPromptBudget || 460));
    const resolvedRawUid = targetUserId ? extractRawUserId(targetUserId) : null;
    const targetUserEntity = resolvedRawUid ? makeUserEntityId(resolvedRawUid) : getActiveUserEntityId();
    // 阶段 B 期间：默认绑定用户别名映射到旧 "user" 账户，非默认用户使用各自独立账户 "user:<id>"
    const effectiveUserAccountId = resolveEffectiveUserAccountId(targetUserEntity);
    const userRes = buildOneAccountLine(effectiveUserAccountId, "用户经济");
    if (!characterId) {
      return truncateSmart(userRes.line, totalBudget);
    }

    // 惰性触发角色购物生活、全日程购买提取与大促囤货（零轮询）
    void settleCharShoppingLifeLazily(characterId);

    const charAccountId = getCharAccountId(characterId);
    const charLabel = `${(characterName || "角色").slice(0, 4)}经济`;
    const charRes = buildOneAccountLine(charAccountId, charLabel, {
      includeSecurityHint: true,
      includeSpendableCards: true,
      activeUserAccountId: effectiveUserAccountId,
    });

    // 1. 优先构建事件段（事件段优先于一行状态）
    const shopEvent = buildShopEventPromptNote(characterId, effectiveUserAccountId);
    const shopEventLine = shopEvent ? truncateSmart(shopEvent, MAX_SHOP_EVENT_CHARS) : null;
    const finEventLine = buildRecentFinanceEventNote(
      charRes.hot,
      charRes.fin,
      userRes.fin,
      effectiveUserAccountId,
      targetUserEntity,
    );
    // 阶段 C：有世界事件触发时才追加一小段「世界动态」，严格 ≤ 60 字
    const worldDynamicsLine = buildWorldDynamicsPromptNote(characterId) || null;
    // 阶段 E：有情报委托/档案/风声时才追加一小段（严格 ≤ 110 字）
    const intelRaw = buildIntelPromptNote(characterId, targetUserEntity);
    const intelLine = intelRaw ? truncateSmart(intelRaw, 110) : null;

    const hasShopContext = Boolean(shopEventLine) || /包裹|待评|大促|近购/.test(userRes.line) || /包裹|待评|大促|近购/.test(charRes.line);
    const payGuideLine = "支付规则：零钱不足或大额消费可直接刷银行卡或可用副卡（勿因零钱为0就以为没钱），[账户花销:额:事由:分类:银行卡/副卡]可指定方式。";
    const ruleLine = hasShopContext
      ? `${payGuideLine}快递/礼物/大促为事实，保密惊喜禁剧透；指令[网购:名:额][网购送礼:名:额:语][帮我付:名:额:语][取消订单:名][申请退款:名:因][分享商品:名]由代码校验。`
      : payGuideLine;

    const priorityBlocks: string[] = [];
    if (worldDynamicsLine) priorityBlocks.push(worldDynamicsLine);
    if (intelLine) priorityBlocks.push(intelLine);
    if (shopEventLine) priorityBlocks.push(shopEventLine);
    if (finEventLine) priorityBlocks.push(finEventLine);
    if (ruleLine) priorityBlocks.push(ruleLine);

    const priorityChars = priorityBlocks.reduce((s, b) => s + b.length + 1, 0);
    const remainingForLines = Math.max(100, totalBudget - priorityChars);
    // 角色行包含零钱+银行卡+副卡+总可用完整资产视野，优先分配 62% 行预算避免银行卡/副卡信息被截断
    const charLineBudget = Math.max(70, Math.floor((remainingForLines - 2) * 0.62));
    const userLineBudget = Math.max(36, remainingForLines - charLineBudget - 2);

    const finalLines = [
      ...priorityBlocks,
      truncateSmart(charRes.line, charLineBudget),
      truncateSmart(userRes.line, userLineBudget),
    ];
    return truncateSmart(sanitizePromptSecrets(finalLines.join("\n")), totalBudget);
  } catch {
    return "";
  }
}
