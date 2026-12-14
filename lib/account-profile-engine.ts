// lib/account-profile-engine.ts
// 财务画像 AI 生成、严格代码校验、默认画像兜底、冷热数据初始化与月度小结 AI 点评

import { jsonrepair } from "jsonrepair";
import { loadCharacters } from "./character-storage";
import { formatIsoDate } from "./calendar-utils";
import { loadApiConfigs, loadBindingConfig, resolveBinding, resolveUserIdentity } from "./settings-storage";
import {
  ACCOUNT_MAX_NON_CASH,
  computeNonCashTotal,
  generateAccountRecordId,
  loadAccountHot,
  loadAccountProfileCold,
  readLegacyWalletCashForMigration,
  saveAccountHot,
  saveAccountProfileCold,
  seededInt,
  toNonNegativeInt,
  toPositiveInt,
} from "./account-storage";
import {
  parseAccountId,
  type AccountHotState,
  type AccountProfileCold,
  type EssentialBillKind,
  type HousingKind,
  type MealMode,
  type MonthlySummary,
  type NonCashAsset,
  type NonCashAssetKind,
  type RecurringItem,
  type RecurringItemState,
  type RecurringPeriod,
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
  const legacyCash = isUser ? readLegacyWalletCashForMigration() : null;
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

  const defaultPwd = isUser ? undefined : normalizePassword("", accountId);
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
    password: defaultPwd,
    passwordHint: isUser ? undefined : "一个对我很重要的六位数字",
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

  const { subCards, items: linkedItems } = buildInitialNpcSubCards(profile, existingHot?.subCards ?? []);
  const finalCold = saveAccountProfileCold({
    ...profile,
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
    failedAttempts: existingHot?.failedAttempts ?? 0,
    lockUntil: existingHot?.lockUntil,
    unlockedUntil: existingHot?.unlockedUntil,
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
      resolvedName = resolveUserIdentity()?.name?.trim() || "我";
    }
  }
  const cold = loadAccountProfileCold(accountId) ?? buildDefaultAccountProfile(accountId, resolvedName);
  return applyProfileToAccount(cold, { resetCashToProfile: true }).hot;
}

function resolveAccountTextApi(characterId?: string) {
  const configs = loadApiConfigs();
  const bindings = loadBindingConfig();
  const slot = resolveBinding(bindings, characterId, "chat");
  const bound = configs.find(c => c.id === slot.apiConfigId);
  return bound ?? configs.find(c => c.apiKey?.trim() || c.baseUrl?.trim()) ?? configs[0];
}

/** 主动触发：让 AI 阅读人设生成一份财务画像 JSON，经严格代码校验后写入冷热数据；失败自动兜底默认画像。 */
export async function generateAccountProfileWithAI(
  accountId: string,
  options?: { resetCashToProfile?: boolean },
): Promise<{ ok: boolean; hot: AccountHotState; cold: AccountProfileCold; fallbackUsed: boolean; error?: string }> {
  const parsed = parseAccountId(accountId);
  const character = parsed.kind === "character" && parsed.characterId
    ? loadCharacters().find(c => c.id === parsed.characterId)
    : undefined;
  const userIdentity = parsed.kind === "user" ? resolveUserIdentity() : null;
  const ownerName = character?.name || userIdentity?.name?.trim() || (parsed.kind === "user" ? "我" : "角色");

  const personaText = parsed.kind === "character"
    ? (character?.persona?.slice(0, 2600) || `角色名：${ownerName}`)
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
    return { ok: false, ...applied, fallbackUsed: true, error: "未配置可用文字 API，已使用通用默认画像。" };
  }

  try {
    const { sendLLMRequest } = await import("./chat-engine");
    const systemPrompt = [
      "你是虚拟手机真实账户系统的财务画像生成器。请根据人物设定，输出一份真实可信的财务画像 JSON。",
      "要求：",
      "1. 所有金额必须是正整数或 0（单位：人民币元），完全根据人设自行判断真实量级，收支大致自洽即可。",
      "2. nonCash 非现金资产（房产 property / 股权 equity / 车辆 vehicle / 收藏 collection / 其他 other）最多 8 项，不可直接花钱；没有就填 []。",
      "3. housing 住房情况必须是 own(自有) / rent(租房) / family(住家里) / dorm(宿舍) / none(无固定住处) 之一。只有 housing 为 rent 时，recurringItems 才应包含房租支出；是否拥有出租房产收租按人设判断，不是人人都有。",
      "4. recurringItems 中只放：非工作收入（分红、租金、家里生活费、投资收益，不要放工资）和固定开销（房租、水电、物业、保姆工资、保姆采买、司机、会员费、学费、还贷、食堂等）。",
      "5. mealMode 吃饭方式必须是 self_buy(自己买，按餐扣钱) / home_cook(家里做，走保姆采买条目) / canteen(食堂) / dine_out(天天下馆子) 之一；mealPrices 给出该人设对应的 low/mid/high 三档单餐整数价格。",
      parsed.kind === "character"
        ? "6. 必须为该角色生成一个 6 位数字钱包密码（password）以及一条自然贴合人设的密码线索（passwordHint，例如「和我的生日有关」或「出道纪念日」）。"
        : "6. 用户本人默认不设密码（password 留空）。",
      "7. 只返回严格合法的 JSON，不要附加任何解释或 markdown。",
      'JSON 结构：{"tierDescription":"一句话阶层描述","tierTag":"tight|modest|comfortable|affluent|wealthy","initialCash":25000,"nonCash":[{"name":"名称","kind":"property|equity|vehicle|collection|other","value":1200000}],"housing":"own|rent|family|dorm|none","mealMode":"self_buy|home_cook|canteen|dine_out","mealPrices":{"low":20,"mid":45,"high":120},"birthday":"MM-DD或空","password":"6位数字或空","passwordHint":"线索或空","recurringItems":[{"name":"条目名","direction":"in|out","minAmount":1000,"maxAmount":1500,"period":"daily|weekly|monthly|yearly","minCount":1,"maxCount":1,"category":"分类","payer":"self或npc","isEssentialBill":true,"billKind":"rent|water|electricity|utility|property|tuition|loan|other"}]}',
    ].join("\n");

    const rawText = await sendLLMRequest(
      api,
      null,
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: `请为以下人物生成财务画像：\n${personaText}` },
      ],
      [],
      { characterName: ownerName },
      { appId: "account_profile", skipOutputRegex: true },
    );
    const cleaned = rawText.replace(/^```(?:json)?\s*|\s*```$/gi, "").trim();
    const parsedJson = JSON.parse(jsonrepair(cleaned));
    const normalized = validateAndNormalizeProfile(parsedJson, accountId, ownerName, "ai");
    const applied = applyProfileToAccount(normalized, { resetCashToProfile: options?.resetCashToProfile ?? true });
    return { ok: true, ...applied, fallbackUsed: false };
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
