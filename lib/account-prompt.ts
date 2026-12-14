// lib/account-prompt.ts
// 财务状态极简提示词注入：user 与 char 各一行，合计严格 ≤ 150 字，金额模糊为量感，绝不泄露密码

import { computeTotalAssets, formatFuzzyAmount, loadAccountProfileCold } from "./account-storage";
import { getAccountLifeEffectSummary, settleAccountLazily } from "./account-settlement";
import { listSubCardsHeldBy } from "./account-transactions";
import { getCharAccountId, USER_ACCOUNT_ID, type AccountHotState } from "./account-types";

const MAX_TOTAL_PROMPT_CHARS = 150;
const MAX_LINE_CHARS = 73;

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
    return used > 0 ? `副卡本月用${formatFuzzyAmount(used)}` : `开有${activeIssued.length}张副卡`;
  }
  const held = listSubCardsHeldBy(hot.ownerKind === "user" ? USER_ACCOUNT_ID : hot.id.replace(/^char:/, ""));
  if (held.length > 0) {
    return `持${held[0].ownerName.slice(0, 4)}副卡`;
  }
  return null;
}

function buildOneAccountLine(
  accountId: string,
  rolePrefix: string,
  options?: { includeSecurityHint?: boolean },
): string {
  const hot = settleAccountLazily(accountId);
  const life = getAccountLifeEffectSummary(accountId);
  const totalAssets = computeTotalAssets(hot);
  const tierShort = hot.tierLabel.slice(0, 8);

  const parts: string[] = [];
  parts.push(`${tierShort}`);
  parts.push(`现金${formatFuzzyAmount(hot.cash)}`);
  if (totalAssets > hot.cash * 1.35) {
    parts.push(`总资产${formatFuzzyAmount(totalAssets)}`);
  }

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

  if (options?.includeSecurityHint) {
    const recentFail = hot.accessLogs.slice(0, 5).some(log => !log.ok);
    if (recentFail) {
      parts.push("有人试错查账密码");
    }
    // 严格规则：绝不读取或注入 cold.password，仅可注入 passwordHint 线索
    const cold = loadAccountProfileCold(accountId);
    const hint = cold?.passwordHint?.replace(/\d{4,6}/g, "****").trim();
    if (hint) {
      parts.push(`密索:${hint.slice(0, 12)}`);
    }
  }

  return truncateSmart(`${rolePrefix}：${parts.join("，")}`, MAX_LINE_CHARS);
}

/**
 * 构建注入到系统提示词的真实账户状态（user 与 char 各一行，合计严格 ≤ 150 字）。
 * 严禁包含任何账户密码明文。
 */
export function buildAccountPromptContext(characterId?: string, characterName?: string): string {
  try {
    const userLine = buildOneAccountLine(USER_ACCOUNT_ID, "用户财务");
    if (!characterId) {
      return truncateSmart(userLine, MAX_TOTAL_PROMPT_CHARS);
    }
    const charAccountId = getCharAccountId(characterId);
    const charLabel = `${(characterName || "角色").slice(0, 4)}财务`;
    const charLine = buildOneAccountLine(charAccountId, charLabel, { includeSecurityHint: true });

    const combined = `${userLine}\n${charLine}`;
    if (combined.length <= MAX_TOTAL_PROMPT_CHARS) {
      return combined;
    }
    const half = Math.floor((MAX_TOTAL_PROMPT_CHARS - 1) / 2);
    return `${truncateSmart(userLine, half)}\n${truncateSmart(charLine, half)}`;
  } catch {
    return "";
  }
}
