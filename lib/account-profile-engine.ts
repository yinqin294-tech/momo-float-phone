// lib/account-profile-engine.ts
// 财务画像 AI 生成、严格代码校验、默认画像兜底、冷热数据初始化与月度小结 AI 点评

import { jsonrepair } from "jsonrepair";
import { loadCharacters } from "./character-storage";
import { formatIsoDate } from "./calendar-utils";
import { loadMemoryEntries } from "./memory-storage";
import { loadUserIdentities, resolveUserIdentity } from "./settings-storage";
import type { UserIdentity } from "@/components/settings/user-identity";
import { getActiveChatActor } from "./chat-scope-storage";
import { resolveFinanceApiConfig } from "./finance-storage";
import {
  ACCOUNT_MAX_NON_CASH,
  computeNonCashTotal,
  generateAccountRecordId,
  getDefaultBoundUserIdForAccountAlias,
  loadAccountHot,
  loadAccountProfileCold,
  readLegacyWalletCashForMigration,
  saveAccountHot,
  saveAccountProfileCold,
  seededInt,
  toNonNegativeInt,
  toPositiveInt,
} from "./account-storage";

/** 按具体账户 ID 解析对应的用户身份（多用户隔离：旧 "user" 别名严格走统一的锁定归属解析函数）。 */
function resolveUserIdentityForAccount(accountId: string): UserIdentity | null {
  const parsed = parseAccountId(accountId);
  if (parsed.kind !== "user") return null;
  const identities = loadUserIdentities();
  if (parsed.userId) {
    const matched = identities.find(item => item.id === parsed.userId);
    if (matched) return matched;
  }
  const lockedAliasOwnerId = getDefaultBoundUserIdForAccountAlias();
  if (parsed.isLegacyUser) {
    if (lockedAliasOwnerId) {
      const aliasIdentity = identities.find(item => item.id === lockedAliasOwnerId);
      if (aliasIdentity) return aliasIdentity;
    }
  }
  const activeActor = getActiveChatActor();
  return activeActor.ownerIdentity ?? resolveUserIdentity();
}
import {
  parseAccountId,
  type AccountHotState,
  type AccountProfileCold,
  type AccountSpendingProfile,
  type EssentialBillKind,
  type HousingKind,
  type MealMode,
  type MonthlySummary,
  type NonCashAsset,
  type NonCashAssetKind,
  type RecurringItem,
  type RecurringItemState,
  type RecurringPeriod,
  type SpendingPersonality,
  type SubCard,
  type WealthTierTag,
} from "./account-types";

const MAX_RECURRING_ITEMS = 16;

const VALID_TIERS = new Set<WealthTierTag>(["tight", "modest", "comfortable", "affluent", "wealthy"]);
const VALID_HOUSING = new Set<HousingKind>(["own", "rent", "family", "dorm", "none"]);
const VALID_MEAL_MODES = new Set<MealMode>(["self_buy", "home_cook", "canteen", "dine_out"]);
const VALID_ASSET_KINDS = new Set<NonCashAssetKind>(["property", "equity", "vehicle", "collection", "other"]);
const VALID_PERIODS = new Set<RecurringPeriod>(["daily", "weekly", "monthly", "yearly"]);
const VALID_BILL_KINDS = new Set<EssentialBillKind>(["rent", "water", "electricity", "utility", "property", "tuition", "loan", "other"]);

function cleanStr(value: unknown, maxLen: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, maxLen) : "";
}

function normalizePassword(value: unknown, fallbackSeed?: string): string | undefined {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length >= 4 && digits.length <= 6) return digits;
  if (!fallbackSeed) return undefined;
  return String(seededInt(`${fallbackSeed}:pwd`, 100000, 999999));
}

function inferTierTagFromAssets(cash: number, nonCashTotal: number): WealthTierTag {
  const total = cash + nonCashTotal;
  if (total >= 10_000_000) return "wealthy";
  if (total >= 1_500_000) return "affluent";
  if (total >= 150_000) return "comfortable";
  if (total >= 20_000) return "modest";
  return "tight";
}

function estimateMonthlySpend(items: RecurringItem[], mealMode: MealMode, mealPrices: { low: number; mid: number; high: number }, initialCash: number): number {
  let monthly = 0;
  for (const item of items) {
    if (item.direction !== "out") continue;
    const avgAmt = (item.minAmount + item.maxAmount) / 2;
    const avgCnt = (item.minCount + item.maxCount) / 2;
    if (item.period === "daily") monthly += avgAmt * avgCnt * 30;
    else if (item.period === "weekly") monthly += avgAmt * avgCnt * 4.3;
    else if (item.period === "monthly") monthly += avgAmt * avgCnt;
    else if (item.period === "yearly") monthly += (avgAmt * avgCnt) / 12;
  }
  if (mealMode === "self_buy" || mealMode === "dine_out") {
    monthly += mealPrices.mid * 3 * 30;
  }
  if (monthly <= 0) {
    monthly = Math.max(1500, Math.round(initialCash * 0.12));
  }
  return Math.max(600, Math.round(monthly));
}

export function buildDefaultAccountProfile(accountId: string, ownerName: string): AccountProfileCold {
  const parsed = parseAccountId(accountId);
  const now = new Date().toISOString();
  const isUser = parsed.kind === "user";
  // 仅旧固定 "user" 别名账户继承旧版钱包余额，其他独立用户身份不串入默认用户余额
  const legacyCash = isUser && parsed.isLegacyUser ? readLegacyWalletCashForMigration() : null;
  const initialCash = legacyCash ?? (isUser ? 12000 : seededInt(`${accountId}:init_cash`, 8000, 26000));

  const recurringItems: RecurringItem[] = [
    {
      id: "rec_rent",
      name: "房租",
      direction: "out",
      minAmount: 2400,
      maxAmount: 2400,
      period: "monthly",
      minCount: 1,
      maxCount: 1,
      category: "住房",
      payer: "self",
      isEssentialBill: true,
      billKind: "rent",
    },
    {
      id: "rec_utility",
      name: "水电燃气费",
      direction: "out",
      minAmount: 180,
      maxAmount: 320,
      period: "monthly",
      minCount: 1,
      maxCount: 1,
      category: "水电",
      payer: "self",
      isEssentialBill: true,
      billKind: "utility",
    },
    {
      id: "rec_phone",
      name: "话费宽带",
      direction: "out",
      minAmount: 88,
      maxAmount: 128,
      period: "monthly",
      minCount: 1,
      maxCount: 1,
      category: "通讯",
      payer: "self",
      isEssentialBill: false,
      billKind: "other",
    },
  ];

  // 未经 AI 结合人设与记忆生成角色画像前，不预设密码；
  // 首次点进角色钱包后自动调用 AI 生成画像与密码，生成完毕再立刻加锁。
  return {
    id: accountId,
    ownerKind: parsed.kind,
    ownerName,
    tierDescription: isUser ? "普通都市生活，收支稳健，日常精打细算。" : "普通都市白领/学生生活水平，现金流相对平稳。",
    tierTag: "modest",
    initialCash,
    nonCash: [],
    housing: "rent",
    mealMode: "self_buy",
    mealPrices: { low: 18, mid: 35, high: 80 },
    recurringItems,
    password: undefined,
    passwordHint: undefined,
    generatedBy: "default",
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 严格校验并规整 AI 或手动编辑输入的财务画像 JSON：
 * - 金额一律非负整数，异常值拦截纠正
 * - 非现金资产封顶 8 项，周期条目封顶 16 项
 * - 非租房住房情况自动剔除房租条目
 * - 缺失字段自动使用合理默认值兜底
 */
export function validateAndNormalizeProfile(
  raw: unknown,
  accountId: string,
  ownerName: string,
  generatedBy: AccountProfileCold["generatedBy"] = "ai",
): AccountProfileCold {
  const fallback = buildDefaultAccountProfile(accountId, ownerName);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const data = raw as Record<string, unknown>;
  const parsedId = parseAccountId(accountId);
  const now = new Date().toISOString();

  const initialCash = toNonNegativeInt(
    data.initialCash ?? data.cash,
    fallback.initialCash,
  );

  // 非现金资产（最多 8 项）
  const rawNonCash = Array.isArray(data.nonCash) ? data.nonCash : [];
  const nonCash: NonCashAsset[] = [];
  for (let i = 0; i < rawNonCash.length && nonCash.length < ACCOUNT_MAX_NON_CASH; i += 1) {
    const item = rawNonCash[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = cleanStr(obj.name, 28);
    const value = toPositiveInt(obj.value);
    if (!name || value <= 0) continue;
    const rawKind = cleanStr(obj.kind, 20) as NonCashAssetKind;
    const kind: NonCashAssetKind = VALID_ASSET_KINDS.has(rawKind) ? rawKind : "other";
    nonCash.push({
      id: cleanStr(obj.id, 20) || `asset_${i + 1}`,
      name,
      kind,
      value,
    });
  }

  const rawHousing = cleanStr(data.housing, 20) as HousingKind;
  const housing: HousingKind = VALID_HOUSING.has(rawHousing) ? rawHousing : fallback.housing;

  const rawMealMode = cleanStr(data.mealMode, 20) as MealMode;
  const mealMode: MealMode = VALID_MEAL_MODES.has(rawMealMode) ? rawMealMode : fallback.mealMode;

  const rawPrices = (data.mealPrices && typeof data.mealPrices === "object" && !Array.isArray(data.mealPrices))
    ? (data.mealPrices as Record<string, unknown>)
    : {};
  const pLow = Math.max(5, toPositiveInt(rawPrices.low) || fallback.mealPrices.low);
  const pMid = Math.max(pLow, toPositiveInt(rawPrices.mid) || Math.max(pLow, Math.round(pLow * 1.8)));
  const pHigh = Math.max(pMid, toPositiveInt(rawPrices.high) || Math.max(pMid, Math.round(pMid * 2.4)));
  const mealPrices = { low: pLow, mid: pMid, high: pHigh };

  const rawTier = cleanStr(data.tierTag, 20) as WealthTierTag;
  const tierTag: WealthTierTag = VALID_TIERS.has(rawTier)
    ? rawTier
    : inferTierTagFromAssets(initialCash, computeNonCashTotal(nonCash));

  const tierDescription = cleanStr(data.tierDescription, 80) || fallback.tierDescription;

  // 周期性条目（最多 16 项）
  const rawItems = Array.isArray(data.recurringItems) ? data.recurringItems : [];
  const recurringItems: RecurringItem[] = [];
  for (let i = 0; i < rawItems.length && recurringItems.length < MAX_RECURRING_ITEMS; i += 1) {
    const entry = rawItems[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const name = cleanStr(obj.name, 24);
    if (!name) continue;
    const direction = obj.direction === "in" ? "in" : "out";
    // 工资不放在画像里（由未来工作模块通过 earn 写入）
    if (direction === "in" && /^(?:工资|月薪|薪水|底薪)$/.test(name)) continue;
    // 非租房情况不产生房租支出条目
    const isRentExpense = direction === "out" && (/房租|租金/.test(name) || obj.billKind === "rent");
    if (isRentExpense && housing !== "rent") continue;

    const minA = toPositiveInt(obj.minAmount ?? obj.amount);
    const maxA = toPositiveInt(obj.maxAmount ?? obj.amount ?? minA);
    if (minA <= 0 && maxA <= 0) continue;
    const minAmount = Math.min(minA || maxA, maxA || minA);
    const maxAmount = Math.max(minA || maxA, maxA || minA);

    const rawPeriod = cleanStr(obj.period, 16) as RecurringPeriod;
    const period: RecurringPeriod = VALID_PERIODS.has(rawPeriod) ? rawPeriod : "monthly";
    const minC = Math.max(1, Math.min(30, toPositiveInt(obj.minCount) || 1));
    const maxC = Math.max(minC, Math.min(30, toPositiveInt(obj.maxCount) || minC));
    const category = cleanStr(obj.category, 14) || (direction === "in" ? "被动收入" : "固定开销");
    const payer = cleanStr(obj.payer, 24) || "self";

    const rawBillKind = cleanStr(obj.billKind, 20) as EssentialBillKind;
    let billKind: EssentialBillKind | undefined = VALID_BILL_KINDS.has(rawBillKind) ? rawBillKind : undefined;
    if (!billKind && direction === "out") {
      if (/房租|租金/.test(name)) billKind = "rent";
      else if (/水电|燃气/.test(name)) billKind = "utility";
      else if (/水费/.test(name)) billKind = "water";
      else if (/电费/.test(name)) billKind = "electricity";
      else if (/物业/.test(name)) billKind = "property";
      else if (/学费/.test(name)) billKind = "tuition";
      else if (/房贷|车贷|还贷/.test(name)) billKind = "loan";
    }
    const isEssentialBill = direction === "out" && (obj.isEssentialBill === true || Boolean(billKind && billKind !== "other"));

    recurringItems.push({
      id: cleanStr(obj.id, 24) || `rec_${i + 1}`,
      name,
      direction,
      minAmount,
      maxAmount,
      period,
      minCount: minC,
      maxCount: maxC,
      category,
      payer,
      ...(isEssentialBill ? { isEssentialBill: true } : {}),
      ...(billKind ? { billKind } : {}),
    });
  }

  // 若租房却完全没生成房租条目，补一条温和默认值；若家里做却没采买条目，补一条采买条目
  const finalItems = recurringItems.length > 0 ? recurringItems : fallback.recurringItems.filter(item => housing === "rent" || item.billKind !== "rent");

  const birthdayRaw = cleanStr(data.birthday, 10);
  const birthday = /^\d{2}-\d{2}$/.test(birthdayRaw) ? birthdayRaw : undefined;

  const password = parsedId.kind === "character"
    ? normalizePassword(data.password, accountId)
    : (data.password ? normalizePassword(data.password) : undefined);
  const passwordHint = parsedId.kind === "character"
    ? (cleanStr(data.passwordHint, 50) || fallback.passwordHint)
    : (cleanStr(data.passwordHint, 50) || undefined);

  return {
    id: accountId,
    ownerKind: parsedId.kind,
    ownerName,
    tierDescription,
    tierTag,
    initialCash,
    nonCash,
    housing,
    mealMode,
    mealPrices,
    recurringItems: finalItems,
    ...(birthday ? { birthday } : {}),
    ...(password ? { password } : {}),
    ...(passwordHint ? { passwordHint } : {}),
    generatedBy,
    createdAt: now,
    updatedAt: now,
  };
}

function buildInitialItemStates(items: RecurringItem[], todayIso: string, accountId: string): RecurringItemState[] {
  const today = new Date(`${todayIso}T00:00:00`);
  return items.map(item => {
    const next = new Date(today);
    if (item.period === "daily") {
      next.setDate(next.getDate() + 1);
    } else if (item.period === "weekly") {
      next.setDate(next.getDate() + seededInt(`${accountId}:${item.id}:init_w`, 1, 7));
    } else if (item.period === "monthly") {
      next.setDate(next.getDate() + seededInt(`${accountId}:${item.id}:init_m`, 3, 25));
    } else {
      next.setDate(next.getDate() + seededInt(`${accountId}:${item.id}:init_y`, 15, 180));
    }
    return {
      id: item.id,
      nextDueDate: formatIsoDate(next),
      overdueAmount: 0,
      overdueDays: 0,
    };
  });
}

function buildInitialNpcSubCards(profile: AccountProfileCold, existingSubCards: SubCard[]): { subCards: SubCard[]; items: RecurringItem[] } {
  const subCards = [...existingSubCards];
  const now = new Date().toISOString();
  const currentMonth = now.slice(0, 7);
  const items = profile.recurringItems.map(item => {
    if (item.direction !== "out") return item;
    // 若 AI 把保姆/司机/管家采买标注为 npc 付款，或名称含「保姆采买/家政采买/司机/管家」，自动配一张 NPC 副卡并绑定
    const needsNpcCard = (item.payer && item.payer !== "self" && !subCards.some(c => c.id === item.payer))
      || (profile.mealMode === "home_cook" && /保姆|阿姨|家政|采买|买菜/.test(item.name));
    if (!needsNpcCard) return item;
    const npcName = /司机/.test(item.name) ? "专职司机" : /管家/.test(item.name) ? "家庭管家" : "家政阿姨";
    const existingNpc = subCards.find(c => c.holderType === "npc" && c.holderName === npcName);
    if (existingNpc) {
      return { ...item, payer: existingNpc.id };
    }
    const estMonthly = Math.max(2000, Math.round(item.maxAmount * item.maxCount * (item.period === "weekly" ? 5 : item.period === "daily" ? 32 : 1.5)));
    const card: SubCard = {
      id: generateAccountRecordId("sc"),
      cardNumber: `6222 **** ${String(seededInt(`${profile.id}:${npcName}`, 1000, 9999))}`,
      holderType: "npc",
      holderId: `npc_${npcName}`,
      holderName: npcName,
      monthlyLimit: estMonthly,
      singleLimit: Math.max(500, Math.round(item.maxAmount * 1.4)),
      monthlyUsed: 0,
      resetDay: 1,
      lastResetMonth: currentMonth,
      status: "active",
      createdAt: now,
    };
    subCards.push(card);
    return { ...item, payer: card.id };
  });
  return { subCards, items };
}

/** 将冷数据财务画像落地，并初始化或平滑更新对应的热数据（冷热分离写入）。 */
export function applyProfileToAccount(
  profile: AccountProfileCold,
  options?: { resetCashToProfile?: boolean },
): { hot: AccountHotState; cold: AccountProfileCold } {
  const existingHot = loadAccountHot(profile.id);
  const todayIso = formatIsoDate(new Date());
  const nowIso = new Date().toISOString();

  const prevCold = loadAccountProfileCold(profile.id);
  const { subCards, items: linkedItems } = buildInitialNpcSubCards(profile, existingHot?.subCards ?? []);
  const finalCold = saveAccountProfileCold({
    ...profile,
    userSelfPasswordFree: profile.userSelfPasswordFree ?? prevCold?.userSelfPasswordFree,
    recurringItems: linkedItems,
  });

  const cash = !existingHot || options?.resetCashToProfile ? finalCold.initialCash : existingHot.cash;
  const estMonthlySpend = estimateMonthlySpend(finalCold.recurringItems, finalCold.mealMode, finalCold.mealPrices, cash);
  const nonCashTotal = computeNonCashTotal(finalCold.nonCash);

  const existingStateMap = new Map((existingHot?.itemStates ?? []).map(s => [s.id, s]));
  const defaultStates = buildInitialItemStates(finalCold.recurringItems, todayIso, finalCold.id);
  const itemStates = defaultStates.map(def => existingStateMap.get(def.id) ?? def);

  const hot: AccountHotState = {
    id: finalCold.id,
    ownerKind: finalCold.ownerKind,
    ownerName: finalCold.ownerName,
    cash,
    nonCash: finalCold.nonCash,
    tierTag: finalCold.tierTag,
    tierLabel: finalCold.tierDescription.slice(0, 26),
    mealMode: finalCold.mealMode,
    mealPrices: finalCold.mealPrices,
    estMonthlySpend,
    itemStates,
    todayMeals: existingHot?.todayMeals ?? {
      date: todayIso,
      missedStreak: 0,
      remindedSlots: [],
    },
    ledger: existingHot?.ledger ?? [{
      id: generateAccountRecordId("lg"),
      t: nowIso,
      d: "in",
      a: cash,
      c: "期初",
      n: "账户启用期初现金",
      src: "manual",
    }],
    monthlySummaries: existingHot?.monthlySummaries ?? [],
    subCards,
    subCardProposals: existingHot?.subCardProposals ?? [],
    pendingTxs: existingHot?.pendingTxs ?? [],
    paymentRequests: existingHot?.paymentRequests ?? [],
    accessLogs: existingHot?.accessLogs ?? [],
    failedAttempts: 0,
    lockUntil: existingHot?.lockUntil,
    // 角色画像生成完毕后立即重置解锁窗口，使密码门禁立刻生效（先点击 -> 自动生成 -> 立即需要密码 -> 去问角色）
    unlockedUntil: finalCold.ownerKind === "character" ? undefined : existingHot?.unlockedUntil,
    hasPassword: Boolean(finalCold.password),
    aiDailyProposal: existingHot?.aiDailyProposal ?? { date: todayIso, total: 0 },
    lastUnexpectedMonth: existingHot?.lastUnexpectedMonth,
    lastSettledDate: existingHot?.lastSettledDate ?? todayIso,
    lastSummaryMonth: existingHot?.lastSummaryMonth ?? todayIso.slice(0, 7),
    monthStartCash: existingHot?.monthStartCash ?? cash,
    monthStartNonCash: existingHot?.monthStartNonCash ?? nonCashTotal,
    settings: existingHot?.settings ?? {
      lazyMealMode: false,
      autoPayBills: true,
      aiMaxSingleRatio: 0.2,
      aiDailyCapRatio: 0.4,
    },
    alerts: existingHot?.alerts ?? [],
    updatedAt: nowIso,
  };

  return {
    hot: saveAccountHot(hot, { immediate: true }),
    cold: finalCold,
  };
}

/** 同步确保账户已初始化（无数据则立即用默认画像创建，不阻塞 UI、不自动调 AI）。 */
export function ensureAccountInitialized(accountId: string, ownerNameHint?: string): AccountHotState {
  const existing = loadAccountHot(accountId);
  if (existing) return existing;
  const parsed = parseAccountId(accountId);
  let resolvedName = ownerNameHint?.trim() || "";
  if (!resolvedName) {
    if (parsed.kind === "character" && parsed.characterId) {
      resolvedName = loadCharacters().find(c => c.id === parsed.characterId)?.name || "角色";
    } else {
      resolvedName = resolveUserIdentityForAccount(accountId)?.name?.trim() || "我";
    }
  }
  const cold = loadAccountProfileCold(accountId) ?? buildDefaultAccountProfile(accountId, resolvedName);
  return applyProfileToAccount(cold, { resetCashToProfile: true }).hot;
}

export type FinanceProfileSeedHook = (
  accountId: string,
  ownerName: string,
  rawProfileJson: Record<string, unknown>,
  profile: AccountProfileCold,
) => void;

let financeProfileSeedHook: FinanceProfileSeedHook | null = null;

export function registerFinanceProfileSeedHook(hook: FinanceProfileSeedHook): void {
  financeProfileSeedHook = hook;
}

function resolveAccountTextApi(characterId?: string) {
  return resolveFinanceApiConfig(characterId);
}

async function buildCharacterMemoryDigest(characterId: string): Promise<string> {
  try {
    const entries = await loadMemoryEntries(characterId);
    if (!entries.length) return "";
    const core = entries.filter(e => e.type === "core").slice(-6);
    const recentLong = entries
      .filter(e => e.type !== "core")
      .sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0) || b.createdAt.localeCompare(a.createdAt))
      .slice(0, 10);
    const lines = [...core, ...recentLong]
      .map(e => `- ${String(e.content || "").replace(/\s+/g, " ").trim().slice(0, 120)}`)
      .filter(line => line.length > 2);
    return lines.join("\n").slice(0, 1400);
  } catch {
    return "";
  }
}

/** 主动触发：让 AI 阅读人设与记忆生成一份财务与金融画像 JSON，经严格代码校验后写入冷热数据；失败自动兜底默认画像。 */
export async function generateAccountProfileWithAI(
  accountId: string,
  options?: { resetCashToProfile?: boolean },
): Promise<{ ok: boolean; hot: AccountHotState; cold: AccountProfileCold; fallbackUsed: boolean; error?: string }> {
  const parsed = parseAccountId(accountId);
  const character = parsed.kind === "character" && parsed.characterId
    ? loadCharacters().find(c => c.id === parsed.characterId)
    : undefined;
  const userIdentity = parsed.kind === "user" ? resolveUserIdentityForAccount(accountId) : null;
  const ownerName = character?.name || userIdentity?.name?.trim() || (parsed.kind === "user" ? "我" : "角色");

  const memoryDigest = parsed.kind === "character" && parsed.characterId
    ? await buildCharacterMemoryDigest(parsed.characterId)
    : "";

  const personaText = parsed.kind === "character"
    ? [
      character?.persona?.slice(0, 2400) || `角色名：${ownerName}`,
      memoryDigest ? `\n【该角色与用户的相关记忆（供决定密码、财务变动与背景参考）】\n${memoryDigest}` : "",
    ].filter(Boolean).join("\n")
    : [
      `姓名：${ownerName}`,
      userIdentity?.occupation ? `职业：${userIdentity.occupation}` : "",
      userIdentity?.age ? `年龄：${userIdentity.age}` : "",
      userIdentity?.bio ? `简介：${userIdentity.bio}` : "",
      userIdentity?.customSettings ? `补充设定：${userIdentity.customSettings.slice(0, 1200)}` : "",
    ].filter(Boolean).join("\n");

  const api = resolveAccountTextApi(parsed.characterId);
  if (!api) {
    const fallback = buildDefaultAccountProfile(accountId, ownerName);
    const applied = applyProfileToAccount(fallback, { resetCashToProfile: options?.resetCashToProfile ?? true });
    return { ok: false, ...applied, fallbackUsed: true, error: "未配置可用文字 API，请在设置 → API 设置或金融设置中配置接口。" };
  }

  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const systemPrompt = [
      "你是虚拟手机真实账户与金融系统的财务画像生成器。请根据人物设定与相关记忆，输出一份真实可信的财务与银行/公司/投资画像 JSON。",
      "要求：",
      "1. 所有金额必须是正整数或 0（单位：人民币元），完全根据人设自行判断真实量级，收支大致自洽即可。",
      "2. nonCash 非现金实体资产（房产 property / 车辆 vehicle / 收藏 collection / 其他 other）最多 8 项，不可直接花钱；公司股权请放在 companies 字段，不要重复写进 nonCash。",
      "3. housing 住房情况必须是 own(自有) / rent(租房) / family(住家里) / dorm(宿舍) / none(无固定住处) 之一。只有 housing 为 rent 时，recurringItems 才应包含房租支出。",
      "4. recurringItems 中只放：非工作收入（分红、租金、家里生活费等，不要放工资）和固定开销（房租、水电、物业、保姆、司机、会员费、学费、食堂等）。",
      "5. mealMode 必须是 self_buy / home_cook / canteen / dine_out 之一；mealPrices 给出 low/mid/high 三档单餐整数价格。",
      parsed.kind === "character"
        ? "6. 必须结合角色人设与记忆生成一个有意义的 6 位数字钱包密码（password）以及一条自然贴合人设/记忆的密码线索（passwordHint，例如「和我们的纪念日有关」或「我最珍视的那个日子」）。"
        : "6. 用户本人钱包默认不设密码（password 留空，或按人设可留空），但可以给主银行卡生成卡类标签与 6 位银行卡密码。",
      "7. finance 金融画像字段（同时适用于角色与用户）：",
      "   - demandDeposit：活期银行卡存款总额（非负整数；单卡余额由代码按占比分配，AI 绝不要写单卡 balance）",
      "   - cardPlan：卡组合数组（普通人 1~2 张，富裕/富豪 2~5 张；每张必须有存在理由）：",
      "     * purpose：daily(日常主卡，必须有1张) | savings(储蓄卡) | stash(私房卡，可选) | corporate(公务/对公卡) | investment(投资关联卡)",
      "     * weight：占活期总额的权重（如 50/30/20，代码按此分配余额）",
      "     * alias：简短个性化别名（可选，≤8字，如「家用卡」「私房钱」，不要写长句）",
      "     * tierHint：standard | platinum | black；visibility：normal | private（私房卡用 private）",
      "     * passwordHint：密码线索（不要写明文密码）",
      "   - subCardNetwork：结合社会关系判断副卡网（没有合理关系就留空数组，绝不硬塞；也不要预设给玩家/用户）：",
      "     * issued：发出给谁的副卡（保姆/司机/助理/家人等，{holderName, holderType:'npc'|'character', roleLabel, monthlyLimit, singleLimit}）",
      "     * heldFrom：自己持有的他人副卡（家族长辈额度卡、公司公务卡、配偶卡等，{issuerName, relation, monthlyLimit, singleLimit}）",
      "   - termDeposits：0~2 笔初始定期存款（principal 金额，days 存期如 90/180/365）",
      "   - loans：0~1 笔初始银行贷款（如确实有经营贷/周转贷才填，principal 金额，termDays 期限，note 事由；没有则 []）",
      "   - investmentStyle：投资风格（none 不炒股 | conservative 保守 | aggressive 激进 | insider 消息灵通）",
      "   - companies：若人物名下有公司/工作室/店铺/集团，给出 0~2 条（name 名称，industry 行业，scale 规模 individual|micro|medium|large|group，ownerStake 持股比例 0.1~1.0，valuation 估值整数元）；没有则 []。",
      "8. 只返回严格合法的 JSON，不要附加任何解释或 markdown。",
      'JSON 结构：{"tierDescription":"一句话阶层描述","tierTag":"tight|modest|comfortable|affluent|wealthy","initialCash":25000,"nonCash":[{"name":"名称","kind":"property|vehicle|collection|other","value":1200000}],"housing":"own|rent|family|dorm|none","mealMode":"self_buy|home_cook|canteen|dine_out","mealPrices":{"low":20,"mid":45,"high":120},"birthday":"MM-DD或空","password":"6位数字或空","passwordHint":"线索或空","recurringItems":[{"name":"条目名","direction":"in|out","minAmount":1000,"maxAmount":1500,"period":"daily|weekly|monthly|yearly","minCount":1,"maxCount":1,"category":"分类","payer":"self或npc","isEssentialBill":true,"billKind":"rent|water|electricity|utility|property|tuition|loan|other"}],"finance":{"demandDeposit":50000,"cardPlan":[{"purpose":"daily","weight":60,"alias":"日常主卡","tierHint":"standard","visibility":"normal","passwordHint":"线索"},{"purpose":"savings","weight":40,"alias":"备用储蓄","tierHint":"standard","visibility":"normal"}],"subCardNetwork":{"issued":[],"heldFrom":[]},"termDeposits":[{"principal":100000,"days":180}],"loans":[],"investmentStyle":"conservative","companies":[]}}',
    ].join("\n");

    const rawText = await sendLLMRequest(
      api,
      null,
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: `请为以下人物生成完整财务与金融画像：\n${personaText}` },
      ],
      [],
      { characterName: ownerName },
      { appId: "account_profile", skipOutputRegex: true },
    );
    const cleaned = rawText.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const parsedJson = JSON.parse(jsonrepair(cleaned)) as Record<string, unknown>;
    const normalized = validateAndNormalizeProfile(parsedJson, accountId, ownerName, "ai");
    if (!normalized.spendingProfile) {
      normalized.spendingProfile = buildDefaultSpendingProfile(normalized.tierTag, personaText);
    }
    const applied = applyProfileToAccount(normalized, { resetCashToProfile: options?.resetCashToProfile ?? true });
    if (financeProfileSeedHook) {
      try {
        financeProfileSeedHook(accountId, ownerName, parsedJson, applied.cold);
      } catch (seedErr) {
        console.warn("[AccountProfile] finance seed hook error:", seedErr);
      }
    }
    const finalHot = loadAccountHot(accountId) ?? applied.hot;
    const finalCold = loadAccountProfileCold(accountId) ?? applied.cold;
    return { ok: true, hot: finalHot, cold: finalCold, fallbackUsed: false };
  } catch (err) {
    const fallback = buildDefaultAccountProfile(accountId, ownerName);
    const applied = applyProfileToAccount(fallback, { resetCashToProfile: options?.resetCashToProfile ?? true });
    return {
      ok: false,
      ...applied,
      fallbackUsed: true,
      error: err instanceof Error ? `AI 画像生成失败，已启用默认画像兜底：${err.message}` : "AI 画像生成失败，已启用默认画像兜底。",
    };
  }
}

export const SPENDING_PERSONALITY_LABELS: Record<SpendingPersonality, string> = {
  frugal: "节俭克制型",
  rational: "理性精明型",
  indulgent: "品质享乐型",
  impulsive: "情绪冲动型",
};

export function buildDefaultSpendingProfile(tierTag: WealthTierTag, personaHint = ""): AccountSpendingProfile {
  let personality: SpendingPersonality =
    tierTag === "tight" ? "frugal"
    : tierTag === "wealthy" ? "indulgent"
    : "rational";
  if (/省钱|节俭|拮据|抠门|精打细算|清贫/.test(personaHint)) personality = "frugal";
  else if (/冲动|剁手|买买买|情绪消费|爱逛街|囤货/.test(personaHint)) personality = "impulsive";
  else if (/奢华|讲究|精致|挥霍|富豪|收藏|品味/.test(personaHint)) personality = "indulgent";

  const stockupTendency =
    personality === "impulsive" ? "high"
    : personality === "frugal" ? "low"
    : "medium";
  const summaryMap: Record<SpendingPersonality, string> = {
    frugal: "花钱精打细算，只在刚需和真低价时出手，不轻易被大促带节奏。",
    rational: "注重性价比与实用度，大促会列清单比价后再按需购入。",
    indulgent: "在意生活质感与情绪价值，遇到心头好或好物礼遇愿意爽快买单。",
    impulsive: "容易被限时折扣和氛围种草，大促期间经常忍不住囤上一波。",
  };
  return {
    personality,
    stockupTendency,
    preferredCategories: tierTag === "wealthy" || tierTag === "affluent"
      ? ["礼赠轻奢", "家居生活", "美妆个护"]
      : ["食品生鲜", "数码电子", "家居生活"],
    summary: summaryMap[personality],
    generatedBy: "default",
    updatedAt: new Date().toISOString(),
  };
}

/** 钱包内独立触发：调用角色人设与记忆（或用户资料）由 AI 生成消费画像，联动商城大促囤货与金融习惯 */
export async function generateSpendingProfileWithAI(
  accountId: string,
): Promise<{ ok: boolean; spendingProfile: AccountSpendingProfile; error?: string }> {
  const hot = ensureAccountInitialized(accountId);
  const cold = loadAccountProfileCold(accountId) ?? buildDefaultAccountProfile(accountId, hot.ownerName);
  const parsed = parseAccountId(accountId);
  const character = parsed.kind === "character" && parsed.characterId
    ? loadCharacters().find(c => c.id === parsed.characterId)
    : undefined;
  const userIdentity = parsed.kind === "user" ? resolveUserIdentityForAccount(accountId) : null;
  const memoryDigest = parsed.kind === "character" && parsed.characterId
    ? await buildCharacterMemoryDigest(parsed.characterId)
    : "";

  const personaContext = parsed.kind === "character"
    ? [
        `人物：${hot.ownerName}（阶层：${hot.tierLabel}，现现金约 ${hot.cash} 元）`,
        character?.persona ? `人设：${character.persona.slice(0, 1400)}` : "",
        character?.personality ? `性格：${character.personality.slice(0, 400)}` : "",
        memoryDigest ? `近期与核心记忆：\n${memoryDigest}` : "",
      ].filter(Boolean).join("\n")
    : [
        `用户：${hot.ownerName}（阶层：${hot.tierLabel}，现现金约 ${hot.cash} 元）`,
        userIdentity?.occupation ? `职业：${userIdentity.occupation}` : "",
        userIdentity?.bio ? `简介：${userIdentity.bio}` : "",
      ].filter(Boolean).join("\n");

  const api = resolveAccountTextApi(parsed.characterId);
  if (!api) {
    const def = buildDefaultSpendingProfile(cold.tierTag, personaContext);
    saveAccountProfileCold({ ...cold, spendingProfile: def });
    return { ok: false, spendingProfile: def, error: "未配置可用文字 API，已按人设生成默认消费画像。" };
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
            "你是虚拟手机的消费心理与消费画像分析师。请结合人物设定、性格、财务阶层和记忆，生成一份真实的消费画像 JSON。",
            "personality 只能取以下 4 个枚举之一：frugal(节俭克制型) | rational(理性精明型) | indulgent(品质享乐型) | impulsive(情绪冲动型)。",
            "stockupTendency（大促囤货倾向）只能取 low | medium | high。",
            "preferredCategories 为 2~3 个偏好的商城类目名（如 数码电子/服饰穿搭/美妆个护/家居生活/食品生鲜/运动户外/文创兴趣/礼赠轻奢）。",
            "summary 为 40 字以内贴合该人物的一句话消费观。",
            '只输出严格 JSON：{"personality":"rational","stockupTendency":"medium","preferredCategories":["家居生活","食品生鲜"],"summary":"..."}',
          ].join("\n"),
        },
        { role: "user", content: personaContext },
      ],
      [],
      { characterName: hot.ownerName },
      { appId: "account_spending_profile", skipOutputRegex: true },
    );
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const obj = JSON.parse(jsonrepair(cleaned)) as Record<string, unknown>;
    const validP = new Set<SpendingPersonality>(["frugal", "rational", "indulgent", "impulsive"]);
    const rawP = String(obj.personality ?? "").trim().toLowerCase() as SpendingPersonality;
    const personality: SpendingPersonality = validP.has(rawP) ? rawP : buildDefaultSpendingProfile(cold.tierTag, personaContext).personality;
    const rawStock = String(obj.stockupTendency ?? "").trim().toLowerCase();
    const stockupTendency = rawStock === "low" || rawStock === "high" ? rawStock : "medium";
    const cats = Array.isArray(obj.preferredCategories)
      ? obj.preferredCategories.map(c => cleanStr(c, 12)).filter(Boolean).slice(0, 3)
      : ["家居生活", "食品生鲜"];
    const summary = cleanStr(obj.summary, 60) || buildDefaultSpendingProfile(cold.tierTag, personaContext).summary;

    const nextProfile: AccountSpendingProfile = {
      personality,
      stockupTendency,
      preferredCategories: cats.length > 0 ? cats : ["家居生活"],
      summary,
      generatedBy: "ai",
      updatedAt: new Date().toISOString(),
    };
    saveAccountProfileCold({ ...cold, spendingProfile: nextProfile });
    return { ok: true, spendingProfile: nextProfile };
  } catch (err) {
    const def = buildDefaultSpendingProfile(cold.tierTag, personaContext);
    saveAccountProfileCold({ ...cold, spendingProfile: def });
    return {
      ok: false,
      spendingProfile: def,
      error: err instanceof Error ? `消费画像 AI 生成失败，已回退默认：${err.message}` : "消费画像生成失败，已回退默认。",
    };
  }
}

export function updateSpendingProfileManually(
  accountId: string,
  patch: Partial<Pick<AccountSpendingProfile, "personality" | "stockupTendency" | "summary">>,
): AccountSpendingProfile {
  const hot = ensureAccountInitialized(accountId);
  const cold = loadAccountProfileCold(accountId) ?? buildDefaultAccountProfile(accountId, hot.ownerName);
  const base = cold.spendingProfile ?? buildDefaultSpendingProfile(cold.tierTag);
  const next: AccountSpendingProfile = {
    ...base,
    ...patch,
    generatedBy: "manual",
    updatedAt: new Date().toISOString(),
  };
  saveAccountProfileCold({ ...cold, spendingProfile: next });
  return next;
}

/** 仅在用户点开月度小结时按需调用 AI 生成一句点评并缓存到热数据中（可用角色口吻）。 */
export async function generateMonthlySummaryComment(
  accountId: string,
  month: string,
  speakerCharacterId?: string,
): Promise<{ ok: boolean; comment?: string; error?: string }> {
  const hot = loadAccountHot(accountId);
  if (!hot) return { ok: false, error: "账户不存在" };
  const target = hot.monthlySummaries.find(m => m.month === month);
  if (!target) return { ok: false, error: "未找到该月小结" };
  if (target.aiComment?.trim()) return { ok: true, comment: target.aiComment };

  const parsed = parseAccountId(accountId);
  const speakerId = speakerCharacterId || parsed.characterId;
  const speaker = speakerId ? loadCharacters().find(c => c.id === speakerId) : undefined;
  const api = resolveAccountTextApi(speakerId);
  if (!api) return { ok: false, error: "未配置可用文字 API" };

  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const speakerDesc = speaker
      ? `请以角色「${speaker.name}」的口吻（人设简摘：${speaker.persona?.slice(0, 400) || "自然温和"}）`
      : "请以自然亲切、像私人财务管家一样的口吻";
    const summaryInput = {
      月份: target.month,
      账户归属: hot.ownerName,
      阶层: hot.tierLabel,
      总收入: target.totalIn,
      总支出: target.totalOut,
      分类前三: target.topCategories,
      最大单笔: target.maxTx,
      餐饮合计: target.diningTotal,
      现金净变化: target.cashDelta,
    };
    const raw = await sendLLMRequest(
      api,
      null,
      [
        {
          role: "system",
          content: `${speakerDesc}，根据提供的月度账单汇总写一段 1~2 句话的简短点评（不超过 90 字），自然贴合人物口吻，不要用列表或标题。`,
        },
        { role: "user", content: JSON.stringify(summaryInput) },
      ],
      [],
      { characterName: speaker?.name || hot.ownerName },
      { appId: "account_monthly_comment", skipOutputRegex: true },
    );
    const comment = raw.replace(/[\r\n]+/g, " ").trim().slice(0, 140);
    if (!comment) return { ok: false, error: "未生成有效点评" };

    const updatedSummaries: MonthlySummary[] = hot.monthlySummaries.map(m =>
      m.month === month ? { ...m, aiComment: comment } : m,
    );
    saveAccountHot({ ...hot, monthlySummaries: updatedSummaries }, { immediate: true });
    return { ok: true, comment };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "生成月度点评失败" };
  }
}
