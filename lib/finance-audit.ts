// lib/finance-audit.ts
// 金融系统 v2：一致性审计与无损自动修复、历史感合成（开卡/存单/月度汇总/近期模板流水）、旧账户备份与一键整理

import { formatIsoDate, parseIsoDate } from "./calendar-utils";
import { loadCharacters } from "./character-storage";
import { kvGet, kvSet } from "./kv-db";
import {
  ACCOUNT_COLD_PREFIX,
  ACCOUNT_HOT_PREFIX,
  ACCOUNT_MAX_MONTHLY_SUMMARIES,
  computeNonCashTotal,
  generateAccountRecordId,
  loadAccountHot,
  loadAccountProfileCold,
  resolveStorageAccountId,
  saveAccountHot,
  saveAccountProfileCold,
  seededInt,
  seededRandom,
  toNonNegativeInt,
} from "./account-storage";
import {
  parseAccountId,
  type AccountHotState,
  type AccountLedgerEntry,
  type AccountProfileCold,
  type MonthlySummary,
  type SubCard,
  type WealthTierTag,
} from "./account-types";
import {
  FIN_ACCOUNT_PREFIX,
  buildInitialBankCard,
  buildOfficialBankCardLabel,
  computeAccountDemandTotal,
  findDailyBankCardIndex,
  invalidateAccountFinanceCache,
  isPrivateStashCard,
  listNpcQuotaPoolCardsForHolder,
  loadAccountFinanceBackups,
  loadAccountFinanceHot,
  loadBankProfile,
  loadCompanyRegistry,
  loadFinanceGlobalSettings,
  replaceNpcQuotaPoolCardsForHolder,
  saveAccountFinanceBackup,
  saveAccountFinanceHot,
  syncAccountNonCashReferences,
} from "./finance-storage";
import type {
  AccountFinanceBackupSnapshot,
  AccountFinanceHot,
  BankCardItem,
  BankCardPurpose,
  BankCardTier,
  FinanceAuditIssue,
  FinanceAuditReport,
  FinanceContract,
  NpcQuotaPoolCard,
} from "./finance-types";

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

/** 从人设或用户资料提取大致年龄（供开卡日期回溯使用） */
export function inferOwnerAgeYears(accountId: string, personaHint?: string): number {
  const text = personaHint || "";
  const m = text.match(/(?:年龄[：:\s]*|现年|今年|岁数[：:\s]*)(\d{2})|(\d{2})\s*岁/);
  const parsedAge = Number(m?.[1] || m?.[2] || 0);
  if (Number.isFinite(parsedAge) && parsedAge >= 18 && parsedAge <= 80) {
    return parsedAge;
  }
  const parsed = parseAccountId(accountId);
  if (parsed.kind === "character" && parsed.characterId) {
    const ch = loadCharacters().find(c => c.id === parsed.characterId);
    const cm = (ch?.persona || "").match(/(?:年龄[：:\s]*|现年|今年)(\d{2})|(\d{2})\s*岁/);
    const cAge = Number(cm?.[1] || cm?.[2] || 0);
    if (Number.isFinite(cAge) && cAge >= 18 && cAge <= 80) return cAge;
  }
  return seededInt(`${accountId}:age_est`, 23, 36);
}

/** 按年龄、阶层和卡片序号推算合理的历史开卡 ISO 时间（早于今天且早于最早流水） */
export function computeHistoricalCardCreatedAt(params: {
  accountId: string;
  tierTag: WealthTierTag;
  purpose: BankCardPurpose;
  index: number;
  ageYears?: number;
  earliestLedgerDate?: string;
}): string {
  const todayIso = formatIsoDate(new Date());
  const age = params.ageYears ?? inferOwnerAgeYears(params.accountId);
  const adultYears = Math.max(1, Math.min(25, age - 18));
  const maxDaysBack = Math.min(adultYears * 365, params.tierTag === "wealthy" ? 3650 : 2190);
  const minDaysBack =
    params.purpose === "daily"
      ? Math.min(maxDaysBack, 365)
      : params.purpose === "stash"
        ? Math.min(maxDaysBack, 90)
        : Math.min(maxDaysBack, 180);

  let daysBack = seededInt(
    `${params.accountId}:card_hist:${params.purpose}:${params.index}`,
    Math.min(minDaysBack, maxDaysBack),
    Math.max(minDaysBack, maxDaysBack),
  );
  // 日常卡通常比其他卡更早开立
  if (params.purpose === "daily" && daysBack < 240 && maxDaysBack >= 240) {
    daysBack = Math.min(maxDaysBack, daysBack + 180);
  }
  let dateIso = addDaysIso(todayIso, -Math.max(15, daysBack));
  if (params.earliestLedgerDate && dateIso > params.earliestLedgerDate) {
    dateIso = addDaysIso(params.earliestLedgerDate, -seededInt(`${params.accountId}:card_before_lg:${params.index}`, 30, 180));
  }
  if (dateIso >= todayIso) {
    dateIso = addDaysIso(todayIso, -30);
  }
  return `${dateIso}T09:30:00.000Z`;
}

/** 按阶层与全局设置计算合理银行卡数量范围 */
export function getTargetCardCountRange(tierTag: WealthTierTag): { min: number; max: number } {
  const settings = loadFinanceGlobalSettings();
  if (tierTag === "wealthy") {
    if (settings.richCardTendency === "few") return { min: 2, max: 3 };
    if (settings.richCardTendency === "many") return { min: 4, max: 6 };
    return { min: 3, max: 5 };
  }
  if (tierTag === "affluent") {
    if (settings.richCardTendency === "few") return { min: 2, max: 2 };
    if (settings.richCardTendency === "many") return { min: 3, max: 4 };
    return { min: 2, max: 3 };
  }
  if (tierTag === "comfortable") return { min: 1, max: 2 };
  return { min: 1, max: 2 };
}

/** 按权重将总活期余额整数分配到各卡（总和严格守恒；富人/富裕阶层每张非剧情卡保证 > 0） */
export function distributeDemandByWeights(
  totalDemand: number,
  weights: number[],
  tierTag: WealthTierTag,
): number[] {
  const total = toNonNegativeInt(totalDemand);
  const n = weights.length;
  if (n === 0) return [];
  if (n === 1) return [total];

  const safeWeights = weights.map(w => (Number.isFinite(w) && w > 0 ? w : 1));
  const sumW = safeWeights.reduce((s, w) => s + w, 0) || n;
  const alloc = safeWeights.map(w => Math.floor((total * w) / sumW));
  let remainder = total - alloc.reduce((s, v) => s + v, 0);
  if (remainder > 0) {
    alloc[0] += remainder;
  }

  // 富裕/富豪阶层且总活期足够时，禁止出现 0 元卡
  const isRich = tierTag === "wealthy" || tierTag === "affluent";
  if (isRich && total >= n * 1000) {
    const floorMin = Math.min(Math.floor(total / (n * 4)), tierTag === "wealthy" ? 10_000 : 2_000);
    for (let i = 0; i < n; i += 1) {
      if (alloc[i] >= floorMin && alloc[i] > 0) continue;
      const need = Math.max(100, floorMin) - alloc[i];
      // 从余额最大的卡借调，总和严格守恒
      let donorIdx = -1;
      let donorMax = -1;
      for (let j = 0; j < n; j += 1) {
        if (j !== i && alloc[j] > donorMax && alloc[j] - need >= floorMin) {
          donorMax = alloc[j];
          donorIdx = j;
        }
      }
      if (donorIdx >= 0) {
        alloc[donorIdx] -= need;
        alloc[i] += need;
      }
    }
  }
  return alloc;
}

// ── 历史感合成（零额外 AI 调用） ─────────────────────────────

/** 合成过去 N 个月的月度汇总（3~6 个月，不生成明细流水，严守热态 8KB 红线） */
export function synthesizeHistoricalMonthlySummaries(
  hot: AccountHotState,
  cold: AccountProfileCold | null,
  monthsCount?: number,
): MonthlySummary[] {
  const settings = loadFinanceGlobalSettings();
  const count = Math.min(
    ACCOUNT_MAX_MONTHLY_SUMMARIES,
    Math.max(3, Math.round(monthsCount ?? settings.historySummaryMonths ?? 4)),
  );
  const now = new Date();
  const baseOut = Math.max(800, hot.estMonthlySpend || 3000);
  const baseIn =
    hot.tierTag === "wealthy"
      ? Math.round(baseOut * 2.2)
      : hot.tierTag === "affluent"
        ? Math.round(baseOut * 1.55)
        : hot.tierTag === "comfortable"
          ? Math.round(baseOut * 1.25)
          : Math.round(baseOut * 1.1);

  const recurringCats = (cold?.recurringItems || [])
    .filter(i => i.direction === "out")
    .map(i => i.category)
    .filter(Boolean);
  const fallbackCats =
    hot.tierTag === "wealthy" || hot.tierTag === "affluent"
      ? ["生活服务", "社交餐饮", "出行养护", "家政采买"]
      : ["餐饮", "住房", "日用", "通勤"];
  const catPool = Array.from(new Set([...recurringCats, ...fallbackCats])).slice(0, 4);

  const summaries: MonthlySummary[] = [];
  for (let mOffset = 1; mOffset <= count; mOffset += 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - mOffset, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    const inJitter = 0.85 + seededRandom(`${hot.id}:hist_in:${ym}`) * 0.35;
    const outJitter = 0.82 + seededRandom(`${hot.id}:hist_out:${ym}`) * 0.36;
    const totalIn = Math.max(500, Math.round(baseIn * inJitter));
    const totalOut = Math.max(400, Math.round(baseOut * outJitter));
    const diningTotal = Math.round(totalOut * (0.18 + seededRandom(`${hot.id}:hist_din:${ym}`) * 0.14));

    const c1 = Math.round(totalOut * 0.36);
    const c2 = Math.round(totalOut * 0.24);
    const c3 = Math.max(100, Math.round(totalOut * 0.16));
    const topCategories = [
      { c: catPool[0] || "餐饮", a: c1 },
      { c: catPool[1] || "日常", a: c2 },
      { c: catPool[2] || "出行", a: c3 },
    ];
    const maxOut = Math.max(200, Math.round(totalOut * 0.32));
    summaries.push({
      month: ym,
      totalIn,
      totalOut,
      topCategories,
      maxTx: { n: `${topCategories[0].c}月度支出`, a: maxOut, d: "out" },
      diningTotal,
      cashDelta: totalIn - totalOut,
      nonCashDelta: 0,
    });
  }
  return summaries;
}

/** 用本地模板合成 5~7 条近期符合阶层的流水（含已绑定副卡的近期消费，不改变当前现金总额） */
export function synthesizeRecentTemplateLedger(params: {
  hot: AccountHotState;
  cold: AccountProfileCold | null;
  subCards: SubCard[];
  npcCards: NpcQuotaPoolCard[];
}): { entries: AccountLedgerEntry[]; updatedSubCards: SubCard[]; updatedNpcCards: NpcQuotaPoolCard[] } {
  const { hot, cold } = params;
  const todayIso = formatIsoDate(new Date());
  const baseSpend = Math.max(1000, hot.estMonthlySpend || 3000);
  const isRich = hot.tierTag === "wealthy" || hot.tierTag === "affluent";

  const templates: Array<{ n: string; c: string; ratio: number; d: "in" | "out" }> = isRich
    ? [
        { n: "私宴与会所餐饮", c: "餐饮", ratio: 0.06, d: "out" },
        { n: "专车养护与油费", c: "出行", ratio: 0.04, d: "out" },
        { n: "精品生鲜与酒水", c: "生活品质", ratio: 0.05, d: "out" },
        { n: "衣物洗护与定制打理", c: "生活服务", ratio: 0.03, d: "out" },
        { n: "理财与分红入账", c: "被动收入", ratio: 0.18, d: "in" },
      ]
    : [
        { n: "商超日用采买", c: "日用", ratio: 0.04, d: "out" },
        { n: "工作餐与饮品", c: "餐饮", ratio: 0.025, d: "out" },
        { n: "通勤打车出行", c: "出行", ratio: 0.02, d: "out" },
        { n: "水电通讯缴费", c: "账单", ratio: 0.05, d: "out" },
        { n: "兼职或补贴入账", c: "收入", ratio: 0.15, d: "in" },
      ];

  const entries: AccountLedgerEntry[] = [];
  for (let i = 0; i < templates.length; i += 1) {
    const tpl = templates[i];
    const daysAgo = seededInt(`${hot.id}:tpl_day:${i}`, 1, 12);
    const dayIso = addDaysIso(todayIso, -daysAgo);
    const hour = String(seededInt(`${hot.id}:tpl_hr:${i}`, 9, 20)).padStart(2, "0");
    const amt = Math.max(18, Math.round(baseSpend * tpl.ratio * (0.8 + seededRandom(`${hot.id}:tpl_r:${i}`) * 0.4)));
    entries.push({
      id: generateAccountRecordId("his"),
      t: `${dayIso}T${hour}:18:00.000Z`,
      d: tpl.d,
      a: amt,
      c: tpl.c,
      n: tpl.n,
      src: tpl.d === "in" ? "recurring" : "lifestyle",
    });
  }

  // 若名下有发出的活跃副卡（保姆/司机/助理等），合成 1~2 条带「副卡·持卡人」的近期消费，让副卡从第一天就有流水
  const updatedSubCards = params.subCards.map(c => ({ ...c }));
  for (let i = 0; i < updatedSubCards.length && i < 2; i += 1) {
    const sc = updatedSubCards[i];
    if (sc.status !== "active" || sc.monthlyUsed > 0) continue;
    const linkedItem = cold?.recurringItems.find(it => it.payer === sc.id);
    const amt = Math.min(
      sc.singleLimit,
      sc.monthlyLimit,
      Math.max(80, Math.round((linkedItem ? (linkedItem.minAmount + linkedItem.maxAmount) / 2 : sc.singleLimit * 0.35))),
    );
    const daysAgo = seededInt(`${hot.id}:sc_his:${sc.id}`, 1, 6);
    const dayIso = addDaysIso(todayIso, -daysAgo);
    sc.monthlyUsed = Math.min(sc.monthlyLimit, sc.monthlyUsed + amt);
    entries.push({
      id: generateAccountRecordId("sc"),
      t: `${dayIso}T11:20:00.000Z`,
      d: "out",
      a: amt,
      c: linkedItem?.category || "副卡消费",
      n: linkedItem?.name || `${sc.holderName}日常采买`,
      src: "subcard",
      card: `副卡·${sc.holderName}`.slice(0, 16),
    });
  }

  // 若持有 NPC 额度池副卡（家族卡/公务卡），也合成 1 条近期消费
  const updatedNpcCards = params.npcCards.map(c => ({ ...c, recentEntries: [...(c.recentEntries || [])] }));
  if (updatedNpcCards.length > 0) {
    const nc = updatedNpcCards[0];
    if (nc.status === "active" && nc.monthlyUsed === 0) {
      const amt = Math.min(nc.singleLimit, nc.monthlyLimit, Math.max(120, Math.round(nc.singleLimit * 0.28)));
      const dayIso = addDaysIso(todayIso, -seededInt(`${hot.id}:npc_his:${nc.id}`, 1, 5));
      const tIso = `${dayIso}T15:40:00.000Z`;
      nc.monthlyUsed = amt;
      nc.recentEntries = [
        { id: generateAccountRecordId("npc"), t: tIso, a: amt, n: `${nc.issuerRelation}消费`, c: "副卡消费" },
        ...(nc.recentEntries || []),
      ].slice(0, 6);
      entries.push({
        id: generateAccountRecordId("sc"),
        t: tIso,
        d: "out",
        a: amt,
        c: "副卡消费",
        n: `${nc.issuerRelation}日常消费`,
        src: "subcard",
        card: `副卡·${nc.issuerNpcName}`.slice(0, 16),
      });
    }
  }

  entries.sort((a, b) => b.t.localeCompare(a.t));
  return { entries, updatedSubCards, updatedNpcCards };
}

// ── 生成后一致性审计与无损自动修复（毫秒级、零 AI 调用） ─────────────────────────────

export function auditAndRepairAccountFinance(
  accountId: string,
  options?: { autoRepair?: boolean; personaHint?: string },
): FinanceAuditReport {
  const autoRepair = options?.autoRepair !== false;
  const issues: FinanceAuditIssue[] = [];
  const repairsApplied: string[] = [];
  const todayIso = formatIsoDate(new Date());

  const hot = loadAccountHot(accountId);
  const cold = loadAccountProfileCold(accountId);
  let fin = loadAccountFinanceHot(accountId);
  const bank = loadBankProfile();
  const registry = loadCompanyRegistry();

  if (!hot) {
    return {
      ok: false,
      issues: [{ code: "MISSING_ACCOUNT_HOT", severity: "error", message: "账户热数据不存在" }],
      repaired: false,
      repairsApplied: [],
    };
  }

  let finDirty = false;
  let hotDirty = false;
  let coldDirty = false;

  let cards = fin.bankCards.map(c => ({ ...c }));
  let contracts = fin.contracts.map(c => ({ ...c }));
  let subCards = hot.subCards.map(c => ({ ...c }));
  let npcCards = listNpcQuotaPoolCardsForHolder(accountId).map(c => ({ ...c }));

  // 1. 至少应有一张日常卡
  if (cards.length === 0) {
    issues.push({ code: "NO_BANK_CARD", severity: "error", message: "账户名下没有任何银行卡" });
    if (autoRepair) {
      cards = [buildInitialBankCard(accountId, 0)];
      repairsApplied.push("补建默认日常银行卡");
      finDirty = true;
    }
  }

  // 2. 规范正式卡名、去重卡号与别名
  const seenCardNumbers = new Set<string>();
  const seenAliases = new Set<string>();
  const earliestLedgerDate = hot.ledger.length > 0 ? hot.ledger[hot.ledger.length - 1].t.slice(0, 10) : undefined;
  const ageYears = inferOwnerAgeYears(accountId, options?.personaHint);

  cards = cards.map((card, idx) => {
    const next = { ...card };
    const purpose: BankCardPurpose =
      next.purpose ||
      (idx === 0 ? "daily" : isPrivateStashCard(next) ? "stash" : "savings");
    const visibility = next.visibility || (purpose === "stash" ? "private" : "normal");
    const tier: BankCardTier =
      next.cardTier ||
      (/黑卡|黑金|私行|无限/.test(next.cardLabel)
        ? "black"
        : /白金|尊享|钻石/.test(next.cardLabel)
          ? "platinum"
          : "standard");

    const officialLabel = buildOfficialBankCardLabel(bank, tier, purpose);
    const isDramaticName = !next.cardLabel || next.cardLabel.length > 14 || /[，。！？“”""「」的之]/.test(next.cardLabel);
    if (isDramaticName || !next.purpose) {
      if (isDramaticName) {
        issues.push({ code: "DRAMATIC_CARD_NAME", severity: "warn", message: `卡名「${next.cardLabel}」不规范` });
      }
      if (autoRepair) {
        next.purpose = purpose;
        next.visibility = visibility;
        next.cardTier = tier;
        next.cardLabel = officialLabel;
        repairsApplied.push(`规范卡名为「${officialLabel}」`);
        finDirty = true;
      }
    }

    // 卡号去重
    if (!next.cardNumber || seenCardNumbers.has(next.cardNumber)) {
      issues.push({ code: "DUP_CARD_NUMBER", severity: "warn", message: "存在重复或缺失卡号" });
      if (autoRepair) {
        let tail = seededInt(`${accountId}:fix_tail:${idx}:${Date.now()}`, 1001, 9998);
        let candidate = tier === "black" ? `6228 88** **** ${tail}` : `6228 **** ${tail}`;
        while (seenCardNumbers.has(candidate)) {
          tail = ((tail + 137) % 8997) + 1001;
          candidate = tier === "black" ? `6228 88** **** ${tail}` : `6228 **** ${tail}`;
        }
        next.cardNumber = candidate;
        repairsApplied.push("修复重复卡号");
        finDirty = true;
      }
    }
    seenCardNumbers.add(next.cardNumber);

    // 别名去重
    if (next.alias?.trim()) {
      const cleanAlias = next.alias.trim().slice(0, 10);
      if (seenAliases.has(cleanAlias)) {
        issues.push({ code: "DUP_CARD_ALIAS", severity: "warn", message: `卡片别名「${cleanAlias}」重复` });
        if (autoRepair) {
          next.alias = `${cleanAlias.slice(0, 8)}${idx + 1}`;
          repairsApplied.push("去重卡片别名");
          finDirty = true;
        }
      } else {
        seenAliases.add(cleanAlias);
      }
    }

    // 开卡日期合理性：不晚于今天且早于最早流水
    const createdDay = (next.createdAt || "").slice(0, 10);
    if (!createdDay || createdDay >= todayIso || (earliestLedgerDate && createdDay > earliestLedgerDate)) {
      issues.push({ code: "INVALID_CARD_DATE", severity: "warn", message: `卡片「${next.cardLabel}」开卡日期不合理(${createdDay || "空"})` });
      if (autoRepair) {
        next.createdAt = computeHistoricalCardCreatedAt({
          accountId,
          tierTag: hot.tierTag,
          purpose,
          index: idx + 1,
          ageYears,
          earliestLedgerDate,
        });
        repairsApplied.push(`回溯「${next.cardLabel}」开卡日期`);
        finDirty = true;
      }
    }
    return next;
  });

  // 3. 富人无 0 元卡（剧情/手动新开卡除外）+ 活期总额守恒
  const isRich = hot.tierTag === "wealthy" || hot.tierTag === "affluent";
  const demandContract = contracts.find(c => c.kind === "demand");
  const cardSum = cards.reduce((s, c) => s + toNonNegativeInt(c.demandBalance), 0);
  const contractDemand = demandContract ? toNonNegativeInt(demandContract.remainingPrincipal) : cardSum;
  const authoritativeTotal = Math.max(cardSum, contractDemand);

  if (demandContract && cardSum !== contractDemand) {
    issues.push({
      code: "DEMAND_SUM_MISMATCH",
      severity: "error",
      message: `各卡余额之和(${cardSum})与活期合约(${contractDemand})不一致`,
    });
  }

  const zeroNonStoryCards = cards.filter(c => c.demandBalance <= 0 && !c.isStoryNewCard);
  if ((isRich && zeroNonStoryCards.length > 0 && authoritativeTotal > 0) || (demandContract && cardSum !== contractDemand)) {
    if (isRich && zeroNonStoryCards.length > 0) {
      issues.push({
        code: "RICH_ZERO_CARD",
        severity: "error",
        message: `富裕/富豪名下存在 ${zeroNonStoryCards.length} 张 0 元卡`,
      });
    }
    if (autoRepair) {
      const targetCards = cards.filter(c => !c.isStoryNewCard);
      const weights = targetCards.map(c =>
        c.purpose === "daily" ? 45 : c.purpose === "savings" ? 25 : c.purpose === "investment" ? 15 : 15,
      );
      const alloc = distributeDemandByWeights(authoritativeTotal, weights, hot.tierTag);
      let k = 0;
      cards = cards.map(c => {
        if (c.isStoryNewCard) return c;
        const bal = alloc[k] ?? 0;
        k += 1;
        return { ...c, demandBalance: bal };
      });
      repairsApplied.push(`按占比重新分配活期存款（总额守恒 ¥${authoritativeTotal.toLocaleString("zh-CN")}）`);
      finDirty = true;
    }
  }

  // 4. 定期存单 & 贷款日期与利息/额度校验
  const totalAssetsEst = Math.max(
    50_000,
    hot.cash + computeAccountDemandTotal({ ...fin, bankCards: cards }) + computeNonCashTotal(hot.nonCash, accountId),
  );
  const maxSafeLoan = Math.round(totalAssetsEst * 0.65);

  contracts = contracts.map(ct => {
    const next = { ...ct };
    if (next.kind === "term" && next.status === "active") {
      if (!next.startDate || next.startDate > todayIso || !next.endDate || next.endDate <= next.startDate) {
        issues.push({ code: "INVALID_TERM_DATE", severity: "warn", message: `定期存单「${next.note || next.id}」起息/到期日不合理` });
        if (autoRepair) {
          const termDays = Math.max(30, diffDaysIso(next.startDate || todayIso, next.endDate || addDaysIso(todayIso, 180)) || 180);
          const backDays = seededInt(`${accountId}:term_back:${next.id}`, 15, Math.max(20, Math.round(termDays * 0.75)));
          next.startDate = addDaysIso(todayIso, -backDays);
          next.endDate = addDaysIso(next.startDate, termDays);
          next.lastAccruedDate = todayIso;
          repairsApplied.push("回溯定期存单起息与到期日");
          finDirty = true;
        }
      }
      const elapsedDays = Math.max(0, diffDaysIso(next.startDate, todayIso));
      const expectedInterest = Math.round(next.remainingPrincipal * (next.annualRate / 365) * elapsedDays);
      if (elapsedDays >= 5 && Math.abs((next.accruedInterest || 0) - expectedInterest) > Math.max(5, expectedInterest * 0.25)) {
        issues.push({ code: "TERM_INTEREST_MISMATCH", severity: "warn", message: "定期存单累计利息与起息天数不匹配" });
        if (autoRepair) {
          next.accruedInterest = expectedInterest;
          next.lastAccruedDate = todayIso;
          repairsApplied.push("校准定期存单累计利息");
          finDirty = true;
        }
      }
    } else if (next.kind === "loan" && (next.status === "active" || next.status === "overdue")) {
      if (next.remainingPrincipal > maxSafeLoan) {
        issues.push({ code: "LOAN_EXCEEDS_QUOTA", severity: "warn", message: "贷款金额超出资产量级合理授信" });
        if (autoRepair) {
          next.principal = Math.min(next.principal, maxSafeLoan);
          next.remainingPrincipal = Math.min(next.remainingPrincipal, maxSafeLoan);
          repairsApplied.push("夹取贷款金额至合理授信范围");
          finDirty = true;
        }
      }
      if (!next.startDate || next.startDate > todayIso || !next.endDate || next.endDate <= next.startDate) {
        issues.push({ code: "INVALID_LOAN_DATE", severity: "warn", message: "贷款起借/到期日不合理" });
        if (autoRepair) {
          next.startDate = addDaysIso(todayIso, -seededInt(`${accountId}:loan_back:${next.id}`, 20, 120));
          next.endDate = addDaysIso(next.startDate, 365);
          next.lastAccruedDate = todayIso;
          repairsApplied.push("修复贷款起借与到期日");
          finDirty = true;
        }
      }
    }
    return next;
  });

  // 5. 副卡额度与周期条目引用校验
  const maxSubCardMonthly = Math.max(5_000, Math.round(totalAssetsEst * 0.25));
  subCards = subCards.map(sc => {
    if (sc.monthlyLimit > maxSubCardMonthly || sc.singleLimit > sc.monthlyLimit) {
      issues.push({ code: "SUBCARD_LIMIT_MISMATCH", severity: "warn", message: `副卡(${sc.holderName})额度超出资产量级` });
      if (autoRepair) {
        const clampedMonthly = Math.min(sc.monthlyLimit, maxSubCardMonthly);
        const clampedSingle = Math.min(sc.singleLimit, clampedMonthly);
        hotDirty = true;
        repairsApplied.push(`校准副卡(${sc.holderName})额度`);
        return { ...sc, monthlyLimit: clampedMonthly, singleLimit: clampedSingle };
      }
    }
    return sc;
  });

  const validSubCardIds = new Set([...subCards.map(c => c.id), ...npcCards.map(c => c.id)]);
  let nextRecurring = cold?.recurringItems ? [...cold.recurringItems] : [];
  if (cold && nextRecurring.some(it => it.payer && it.payer !== "self" && !validSubCardIds.has(it.payer))) {
    issues.push({ code: "BROKEN_RECURRING_PAYER", severity: "warn", message: "存在引用了不存在副卡的周期支出条目" });
    if (autoRepair) {
      nextRecurring = nextRecurring.map(it =>
        it.payer && it.payer !== "self" && !validSubCardIds.has(it.payer) ? { ...it, payer: "self" } : it,
      );
      coldDirty = true;
      repairsApplied.push("修复周期条目的悬空副卡引用");
    }
  }

  // 6. 非现金金融引用有效性检查
  const companyIds = new Set(registry.companies.map(c => c.id));
  const brokenRefs = hot.nonCash.filter(
    a => a.refType === "company_equity" && a.refId && !companyIds.has(a.refId),
  );
  if (brokenRefs.length > 0) {
    issues.push({ code: "BROKEN_NONCASH_REF", severity: "warn", message: "非现金资产存在悬空公司股权引用" });
    if (autoRepair) {
      repairsApplied.push("清理悬空非现金引用");
      hotDirty = true;
    }
  }

  // 落盘修复
  if (finDirty) {
    fin = saveAccountFinanceHot({ ...fin, bankCards: cards, contracts }, { immediate: true });
  }
  if (coldDirty && cold) {
    saveAccountProfileCold({ ...cold, recurringItems: nextRecurring });
  }
  if (hotDirty) {
    const cleanedNonCash = hot.nonCash.filter(
      a => !(a.refType === "company_equity" && a.refId && !companyIds.has(a.refId)),
    );
    saveAccountHot({ ...hot, subCards, nonCash: cleanedNonCash }, { immediate: true });
  }
  if (finDirty || hotDirty) {
    syncAccountNonCashReferences(accountId);
  }

  const hasHardErrorAfterRepair = autoRepair
    ? (isRich && cards.some(c => c.demandBalance <= 0 && !c.isStoryNewCard) && computeAccountDemandTotal(fin) > 0)
    : issues.some(i => i.severity === "error");

  return {
    ok: !hasHardErrorAfterRepair,
    issues,
    repaired: repairsApplied.length > 0,
    repairsApplied,
  };
}

// ── 旧账户一键重新整理（先自动备份、现金与活期总额严格守恒、支持回滚） ─────────────────────────────

export function backupAccountFinanceBeforeReorganize(accountId: string, reason = "重新整理金融数据前自动备份"): AccountFinanceBackupSnapshot {
  const storageId = resolveStorageAccountId(accountId);
  const snapshot: AccountFinanceBackupSnapshot = {
    backupId: generateAccountRecordId("fbak"),
    accountId: storageId,
    createdAt: new Date().toISOString(),
    reason,
    hotJson: typeof window !== "undefined" ? kvGet(ACCOUNT_HOT_PREFIX + storageId) : null,
    coldJson: typeof window !== "undefined" ? kvGet(ACCOUNT_COLD_PREFIX + storageId) : null,
    finJson: typeof window !== "undefined" ? kvGet(FIN_ACCOUNT_PREFIX + storageId) : null,
    npcCardsJson: JSON.stringify(listNpcQuotaPoolCardsForHolder(storageId)),
  };
  saveAccountFinanceBackup(snapshot);
  return snapshot;
}

export function restoreAccountFinanceFromBackup(accountId: string, backupId?: string): { ok: boolean; error?: string } {
  const backups = loadAccountFinanceBackups(accountId);
  const target = backupId ? backups.find(b => b.backupId === backupId) : backups[0];
  if (!target) return { ok: false, error: "未找到可恢复的备份快照。" };
  const storageId = resolveStorageAccountId(accountId);
  if (typeof window !== "undefined") {
    if (target.hotJson) kvSet(ACCOUNT_HOT_PREFIX + storageId, target.hotJson);
    if (target.coldJson) kvSet(ACCOUNT_COLD_PREFIX + storageId, target.coldJson);
    if (target.finJson) kvSet(FIN_ACCOUNT_PREFIX + storageId, target.finJson);
    try {
      const npcCards = JSON.parse(target.npcCardsJson) as NpcQuotaPoolCard[];
      if (Array.isArray(npcCards)) replaceNpcQuotaPoolCardsForHolder(storageId, npcCards);
    } catch {
      // ignore
    }
  }
  invalidateAccountFinanceCache(storageId);
  return { ok: true };
}

/**
 * 对已生成过的账户执行「重新整理」：
 * 1. 先自动备份；
 * 2. 严格保持 cash 与 demandTotal 守恒；
 * 3. 按新规则修复空卡、规范卡名、回溯开卡/存单日期、补齐月度汇总与合理副卡网；
 * 4. 跑一次一致性审计并返回结果摘要。
 */
export function reorganizeExistingAccountFinance(accountId: string): {
  ok: boolean;
  backupId: string;
  cashBefore: number;
  cashAfter: number;
  demandBefore: number;
  demandAfter: number;
  summary: string;
  report: FinanceAuditReport;
} {
  const backup = backupAccountFinanceBeforeReorganize(accountId);
  const hot = loadAccountHot(accountId);
  const cold = loadAccountProfileCold(accountId);
  let fin = loadAccountFinanceHot(accountId);
  const bank = loadBankProfile();
  const settings = loadFinanceGlobalSettings();

  if (!hot) {
    return {
      ok: false,
      backupId: backup.backupId,
      cashBefore: 0,
      cashAfter: 0,
      demandBefore: 0,
      demandAfter: 0,
      summary: "账户尚未初始化，无法整理。",
      report: { ok: false, issues: [], repaired: false, repairsApplied: [] },
    };
  }

  const cashBefore = hot.cash;
  const demandBefore = computeAccountDemandTotal(fin);
  const actions: string[] = [];

  // 1. 卡片数量与用途整理（不增减总活期）
  const range = getTargetCardCountRange(hot.tierTag);
  let cards = fin.bankCards.map(c => ({ ...c }));
  if (cards.length < range.min && demandBefore >= range.min * 2000) {
    const desiredPurposes: BankCardPurpose[] = ["daily", "savings", "investment", "corporate", "stash"];
    const existingPurposes = new Set(cards.map(c => c.purpose).filter(Boolean));
    for (const p of desiredPurposes) {
      if (cards.length >= range.min) break;
      if (p === "stash" && !settings.enablePrivateStashCard) continue;
      if (existingPurposes.has(p)) continue;
      const tier: BankCardTier =
        hot.tierTag === "wealthy" ? (p === "daily" ? "black" : "platinum") : hot.tierTag === "affluent" ? "platinum" : "standard";
      cards.push(
        buildInitialBankCard(accountId, 0, undefined, cold?.passwordHint, {
          purpose: p,
          visibility: p === "stash" ? "private" : "normal",
          alias: p === "stash" ? "私房钱" : undefined,
          cardTier: tier,
          index: cards.length + 1,
        }),
      );
      existingPurposes.add(p);
    }
    actions.push(`补齐银行卡组合至 ${cards.length} 张`);
  }

  // 规范主卡与卡名，并按权重无损重分配活期总额
  const dailyIdx = findDailyBankCardIndex(cards);
  cards = cards.map((c, idx) => {
    const purpose: BankCardPurpose = c.purpose || (idx === dailyIdx ? "daily" : idx === 1 ? "savings" : "investment");
    const tier: BankCardTier =
      c.cardTier || (hot.tierTag === "wealthy" && idx === 0 ? "black" : hot.tierTag === "affluent" ? "platinum" : "standard");
    return {
      ...c,
      purpose,
      visibility: c.visibility || (purpose === "stash" ? "private" : "normal"),
      cardTier: tier,
      cardLabel: buildOfficialBankCardLabel(bank, tier, purpose),
      isPrimary: idx === dailyIdx,
    };
  });

  const weights = cards.map(c =>
    c.purpose === "daily" ? 45 : c.purpose === "savings" ? 25 : c.purpose === "stash" ? 12 : 18,
  );
  const alloc = distributeDemandByWeights(demandBefore, weights, hot.tierTag);
  cards = cards.map((c, idx) => ({ ...c, demandBalance: alloc[idx] ?? 0 }));
  fin = saveAccountFinanceHot({ ...fin, bankCards: cards }, { immediate: true });
  actions.push("按用途占比重新分配活期余额（总额守恒）");

  // 2. 补齐过去 N 个月月度汇总（若不足 3 个月）
  let nextSummaries = [...hot.monthlySummaries];
  if (nextSummaries.length < 3) {
    const synth = synthesizeHistoricalMonthlySummaries(hot, cold);
    const existingMonths = new Set(nextSummaries.map(m => m.month));
    for (const item of synth) {
      if (!existingMonths.has(item.month)) nextSummaries.push(item);
    }
    nextSummaries = nextSummaries.sort((a, b) => b.month.localeCompare(a.month)).slice(0, ACCOUNT_MAX_MONTHLY_SUMMARIES);
    actions.push(`补齐 ${nextSummaries.length} 个月历史月度汇总`);
  }

  // 3. 若流水只有 1~2 条（仅期初），补少量近期本地模板流水（不动余额）
  let nextLedger = [...hot.ledger];
  let nextSubCards = [...hot.subCards];
  let npcCards = listNpcQuotaPoolCardsForHolder(accountId);
  if (nextLedger.length <= 2) {
    const synth = synthesizeRecentTemplateLedger({ hot, cold, subCards: nextSubCards, npcCards });
    nextLedger = [...synth.entries, ...nextLedger].sort((a, b) => b.t.localeCompare(a.t));
    nextSubCards = synth.updatedSubCards;
    if (synth.updatedNpcCards.length > 0) {
      replaceNpcQuotaPoolCardsForHolder(accountId, synth.updatedNpcCards);
    }
    actions.push("补齐近期阶层模板流水");
  }

  saveAccountHot(
    {
      ...hot,
      cash: cashBefore,
      monthlySummaries: nextSummaries,
      ledger: nextLedger,
      subCards: nextSubCards,
    },
    { immediate: true },
  );

  // 4. 跑一致性审计与自动修复
  const report = auditAndRepairAccountFinance(accountId, { autoRepair: true });
  const finalHot = loadAccountHot(accountId);
  const finalFin = loadAccountFinanceHot(accountId);
  const cashAfter = finalHot?.cash ?? cashBefore;
  const demandAfter = computeAccountDemandTotal(finalFin);

  const summaryParts = [...actions, ...report.repairsApplied].slice(0, 5);
  return {
    ok: report.ok && cashAfter === cashBefore && demandAfter === demandBefore,
    backupId: backup.backupId,
    cashBefore,
    cashAfter,
    demandBefore,
    demandAfter,
    summary: summaryParts.length > 0 ? summaryParts.join("；") : "账户金融数据已符合新规范。",
    report,
  };
}
