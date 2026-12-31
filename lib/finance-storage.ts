// lib/finance-storage.ts
// 金融系统存储与体积守卫：fin:<id> (≤6KB), fin:co (≤20KB), fin:mkt (≤10KB), fin:bankprof (冷数据), fin:api_bind
// 同时向 account-storage 注册引用估值解析器（引用而非复制）与查手机金融短信写入器

import { formatIsoDate } from "./calendar-utils";
import { loadPhoneSnapshot, savePhoneSnapshot } from "./checkphone-storage";
import type { CheckPhoneMessageBubble, CheckPhoneMessageThread, CheckPhoneMessagesPayload, CheckPhoneSnapshot } from "./checkphone-config";
import { kvGet, kvSet, registerDynamicPrefix } from "./kv-db";
import { loadApiConfigs, loadBindingConfig, resolveBinding } from "./settings-storage";
import type { ApiConfig } from "./settings-types";
import {
  emitAccountUpdated,
  generateAccountRecordId,
  loadAccountHot,
  registerFinanceValuators,
  registerSubCardCharacterSmsHook,
  resolveStorageAccountId,
  saveAccountHot,
  seededInt,
  toNonNegativeInt,
} from "./account-storage";
import { parseAccountId, type NonCashAsset } from "./account-types";
import type {
  AccountFinanceBackupSnapshot,
  AccountFinanceHot,
  BankCardItem,
  BankCardLedgerEntry,
  BankCardPurpose,
  BankCardSeriesConfig,
  BankCardTier,
  BankProfileCold,
  CompanyRegistryEntry,
  CompanyRegistryState,
  CompanyScale,
  FinanceApiBindConfig,
  FinanceContract,
  FinanceEventKind,
  FinanceGlobalSettings,
  NpcQuotaPoolCard,
  StockItem,
  StockMarketState,
} from "./finance-types";

export const FIN_ACCOUNT_PREFIX = "fin:";
export const FIN_COMPANY_KEY = "fin:co";
export const FIN_MARKET_KEY = "fin:mkt";
export const FIN_BANK_PROFILE_KEY = "fin:bankprof";
export const FIN_API_BIND_KEY = "fin:api_bind";
export const FIN_SETTINGS_KEY = "fin:settings";
export const FIN_NPC_SUBCARDS_KEY = "fin:npc_subcards";
export const FIN_BACKUP_PREFIX = "fin_backup:";
export const FIN_SMS_DEDUP_PREFIX = "fin_sms:";

export const FINANCE_UPDATED_EVENT = "finance-system-updated";
export const FINANCE_EVENT_DISPATCH = "finance-domain-event";

export const FIN_HOT_TARGET_BYTES = 6144; // 6KB
export const FIN_CO_TARGET_BYTES = 20480; // 20KB
export const FIN_MKT_TARGET_BYTES = 10240; // 10KB
export const MAX_NPC_QUOTA_POOL_CARDS = 40;

export const MAX_COMPANIES = 60;
export const MAX_STOCK_POOL = 20;
export const MAX_TERM_CONTRACTS = 5;
export const MAX_LOAN_CONTRACTS = 3;
export const MAX_IOU_CONTRACTS = 5;
export const MAX_FINANCE_SMS_PER_CHAR = 50;
export const MAX_BANK_CARD_LEDGER = 15;

const WRITE_DEBOUNCE_MS = 600;

registerDynamicPrefix(FIN_ACCOUNT_PREFIX);
registerDynamicPrefix(FIN_SMS_DEDUP_PREFIX);
registerDynamicPrefix(FIN_BACKUP_PREFIX);

// ── 内存缓存与 600ms 防抖队列 ─────────────────────────────

const finHotCache = new Map<string, AccountFinanceHot>();
const finHotTimers = new Map<string, ReturnType<typeof setTimeout>>();
let bankProfileCache: BankProfileCold | null = null;
let companyRegistryCache: CompanyRegistryState | null = null;
let stockMarketCache: StockMarketState | null = null;
let financeSettingsCache: FinanceGlobalSettings | null = null;
let npcQuotaPoolCache: NpcQuotaPoolCard[] | null = null;
let coTimer: ReturnType<typeof setTimeout> | null = null;
let mktTimer: ReturnType<typeof setTimeout> | null = null;

export function invalidateAccountFinanceCache(accountId?: string): void {
  if (accountId) {
    const storageId = resolveStorageAccountId(accountId);
    const t = finHotTimers.get(storageId);
    if (t) clearTimeout(t);
    finHotTimers.delete(storageId);
    finHotCache.delete(storageId);
  } else {
    for (const t of finHotTimers.values()) clearTimeout(t);
    finHotTimers.clear();
    finHotCache.clear();
  }
  npcQuotaPoolCache = null;
}

/** 立即刷出金融存储防抖队列（导出/云端备份前调用，确保 600ms 窗口内变更不漏）。 */
export function flushFinanceStorage(): void {
  if (typeof window === "undefined") return;
  for (const [storageId, timer] of Array.from(finHotTimers.entries())) {
    clearTimeout(timer);
    finHotTimers.delete(storageId);
    const latest = finHotCache.get(storageId);
    if (latest) kvSet(FIN_ACCOUNT_PREFIX + storageId, JSON.stringify(latest));
  }
  if (coTimer) {
    clearTimeout(coTimer);
    coTimer = null;
    if (companyRegistryCache) kvSet(FIN_COMPANY_KEY, JSON.stringify(companyRegistryCache));
  }
  if (mktTimer) {
    clearTimeout(mktTimer);
    mktTimer = null;
    if (stockMarketCache) kvSet(FIN_MARKET_KEY, JSON.stringify(stockMarketCache));
  }
}

function utf8Bytes(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return str.length * 2;
}

export function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function emitFinanceUpdated(accountId?: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(FINANCE_UPDATED_EVENT, { detail: { accountId } }));
  if (accountId) emitAccountUpdated(accountId);
}

export function emitFinanceDomainEvent(
  kind: FinanceEventKind,
  detail: { accountId?: string; summary: string; extra?: Record<string, unknown> },
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(FINANCE_EVENT_DISPATCH, {
      detail: { kind, ...detail, at: new Date().toISOString() },
    }),
  );
}

// ── 独立金融 AI 接口设置（联动「设置 → API 设置」） ─────────────────────────────

export function loadFinanceApiBind(): FinanceApiBindConfig {
  if (typeof window === "undefined") return { mode: "follow_chat" };
  const raw = kvGet(FIN_API_BIND_KEY);
  if (!raw) return { mode: "follow_chat" };
  try {
    const parsed = JSON.parse(raw) as FinanceApiBindConfig;
    if (parsed && (parsed.mode === "custom" || parsed.mode === "follow_chat")) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return { mode: "follow_chat" };
}

export function saveFinanceApiBind(config: FinanceApiBindConfig): FinanceApiBindConfig {
  if (typeof window !== "undefined") {
    kvSet(FIN_API_BIND_KEY, JSON.stringify(config));
    emitFinanceUpdated();
  }
  return config;
}

/** 解析金融/账户模块调用 AI 时使用的 ApiConfig（支持独立绑定「设置 → API 设置」中的任意接口与模型） */
export function resolveFinanceApiConfig(characterId?: string): ApiConfig | undefined {
  const configs = loadApiConfigs();
  if (configs.length === 0) return undefined;
  const bind = loadFinanceApiBind();
  if (bind.mode === "custom" && bind.apiConfigId) {
    const target = configs.find(c => c.id === bind.apiConfigId);
    if (target) {
      if (bind.modelOverride?.trim()) {
        return { ...target, model: bind.modelOverride.trim() };
      }
      return target;
    }
  }
  const bindings = loadBindingConfig();
  const slot = resolveBinding(bindings, characterId, "chat");
  const bound = configs.find(c => c.id === slot.apiConfigId);
  return bound ?? configs.find(c => c.apiKey?.trim() || c.baseUrl?.trim()) ?? configs[0];
}

// ── v2 全局金融设置（fin:settings）与银行卡命名规范 ─────────────────────────────

export const DEFAULT_FINANCE_GLOBAL_SETTINGS: FinanceGlobalSettings = {
  richCardTendency: "normal",
  largeTransferThreshold: 5000,
  enableSubCardNetwork: true,
  enablePrivateStashCard: true,
  historySummaryMonths: 4,
  subCardAuditTendency: "normal",
  auditFailureStrategy: "regenerate",
  updatedAt: new Date().toISOString(),
};

export function loadFinanceGlobalSettings(): FinanceGlobalSettings {
  if (financeSettingsCache) return financeSettingsCache;
  if (typeof window === "undefined") return DEFAULT_FINANCE_GLOBAL_SETTINGS;
  const raw = kvGet(FIN_SETTINGS_KEY);
  if (!raw) {
    financeSettingsCache = { ...DEFAULT_FINANCE_GLOBAL_SETTINGS };
    return financeSettingsCache;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<FinanceGlobalSettings>;
    const normalized: FinanceGlobalSettings = {
      richCardTendency:
        parsed.richCardTendency === "few" || parsed.richCardTendency === "many"
          ? parsed.richCardTendency
          : "normal",
      largeTransferThreshold: Math.round(clampNumber(parsed.largeTransferThreshold, 500, 100_000, 5000)),
      enableSubCardNetwork: parsed.enableSubCardNetwork !== false,
      enablePrivateStashCard: parsed.enablePrivateStashCard !== false,
      historySummaryMonths: Math.round(clampNumber(parsed.historySummaryMonths, 3, 6, 4)),
      subCardAuditTendency:
        parsed.subCardAuditTendency === "off" ||
        parsed.subCardAuditTendency === "low" ||
        parsed.subCardAuditTendency === "high"
          ? parsed.subCardAuditTendency
          : "normal",
      auditFailureStrategy: parsed.auditFailureStrategy === "fallback" ? "fallback" : "regenerate",
      updatedAt: parsed.updatedAt || new Date().toISOString(),
    };
    financeSettingsCache = normalized;
    return normalized;
  } catch {
    financeSettingsCache = { ...DEFAULT_FINANCE_GLOBAL_SETTINGS };
    return financeSettingsCache;
  }
}

export function saveFinanceGlobalSettings(patch: Partial<FinanceGlobalSettings>): FinanceGlobalSettings {
  const cur = loadFinanceGlobalSettings();
  const next: FinanceGlobalSettings = {
    richCardTendency:
      patch.richCardTendency === "few" || patch.richCardTendency === "normal" || patch.richCardTendency === "many"
        ? patch.richCardTendency
        : cur.richCardTendency,
    largeTransferThreshold: Math.round(
      clampNumber(patch.largeTransferThreshold ?? cur.largeTransferThreshold, 500, 100_000, 5000),
    ),
    enableSubCardNetwork:
      patch.enableSubCardNetwork !== undefined ? Boolean(patch.enableSubCardNetwork) : cur.enableSubCardNetwork,
    enablePrivateStashCard:
      patch.enablePrivateStashCard !== undefined ? Boolean(patch.enablePrivateStashCard) : cur.enablePrivateStashCard,
    historySummaryMonths: Math.round(
      clampNumber(patch.historySummaryMonths ?? cur.historySummaryMonths, 3, 6, 4),
    ),
    subCardAuditTendency:
      patch.subCardAuditTendency === "off" ||
      patch.subCardAuditTendency === "low" ||
      patch.subCardAuditTendency === "normal" ||
      patch.subCardAuditTendency === "high"
        ? patch.subCardAuditTendency
        : cur.subCardAuditTendency,
    auditFailureStrategy:
      patch.auditFailureStrategy === "fallback" || patch.auditFailureStrategy === "regenerate"
        ? patch.auditFailureStrategy
        : cur.auditFailureStrategy,
    updatedAt: new Date().toISOString(),
  };
  financeSettingsCache = next;
  if (typeof window !== "undefined") {
    kvSet(FIN_SETTINGS_KEY, JSON.stringify(next));
    emitFinanceUpdated();
  }
  return next;
}

export const BANK_CARD_PURPOSE_LABELS: Record<BankCardPurpose, string> = {
  daily: "日常卡",
  savings: "储蓄卡",
  stash: "私房卡",
  corporate: "公务卡",
  investment: "投资卡",
};

export function buildBankSeriesFromName(bankName: string): BankCardSeriesConfig {
  const clean = (bankName || "星海联合商业银行")
    .replace(/(?:联合|商业|股份|私人|国际|都市|国民)?银行.*$/, "")
    .trim();
  const prefix = (clean || "星海").slice(0, 4);
  return {
    standard: `${prefix}借记`,
    platinum: `${prefix}白金`,
    black: `${prefix}黑金`,
    corporate: `${prefix}对公`,
  };
}

/** 正式卡名由银行产品系列 + 用途组成，杜绝 AI 写戏剧化长句 */
export function buildOfficialBankCardLabel(
  bank: Pick<BankProfileCold, "bankName" | "cardSeries">,
  tier: BankCardTier,
  purpose: BankCardPurpose,
): string {
  const series = bank.cardSeries || buildBankSeriesFromName(bank.bankName);
  const seriesName =
    purpose === "corporate"
      ? (series.corporate || `${buildBankSeriesFromName(bank.bankName).corporate}`)
      : tier === "black"
        ? series.black
        : tier === "platinum"
          ? series.platinum
          : series.standard;
  const purposeLabel = purpose === "stash" ? "储蓄卡" : BANK_CARD_PURPOSE_LABELS[purpose] || "储蓄卡";
  return `${seriesName}·${purposeLabel}`.slice(0, 16);
}

export function isPrivateStashCard(card: Pick<BankCardItem, "purpose" | "visibility">): boolean {
  return card.visibility === "private" || card.purpose === "stash";
}

export function getBankCardDisplayName(card: Pick<BankCardItem, "cardLabel" | "alias" | "cardNumber">): string {
  const tail = card.cardNumber.slice(-4);
  if (card.alias?.trim()) {
    return `${card.alias.trim()}（${card.cardLabel}·${tail}）`;
  }
  return `${card.cardLabel}（尾号${tail}）`;
}

export function findDailyBankCardIndex(cards: BankCardItem[]): number {
  if (cards.length === 0) return -1;
  const dailyIdx = cards.findIndex(c => c.purpose === "daily" && !isPrivateStashCard(c));
  if (dailyIdx >= 0) return dailyIdx;
  const primaryNormalIdx = cards.findIndex(c => c.isPrimary && !isPrivateStashCard(c));
  if (primaryNormalIdx >= 0) return primaryNormalIdx;
  const normalIdx = cards.findIndex(c => !isPrivateStashCard(c));
  return normalIdx >= 0 ? normalIdx : 0;
}

// ── NPC 轻量副卡额度池（fin:npc_subcards，绝不给 NPC 开账户） ─────────────────────────────

export function loadNpcQuotaPoolCards(): NpcQuotaPoolCard[] {
  if (npcQuotaPoolCache) return npcQuotaPoolCache;
  if (typeof window === "undefined") return [];
  const raw = kvGet(FIN_NPC_SUBCARDS_KEY);
  if (!raw) {
    npcQuotaPoolCache = [];
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      npcQuotaPoolCache = parsed.slice(0, MAX_NPC_QUOTA_POOL_CARDS) as NpcQuotaPoolCard[];
      return npcQuotaPoolCache;
    }
  } catch {
    // ignore
  }
  npcQuotaPoolCache = [];
  return [];
}

export function saveNpcQuotaPoolCards(cards: NpcQuotaPoolCard[]): NpcQuotaPoolCard[] {
  const normalized = cards.slice(0, MAX_NPC_QUOTA_POOL_CARDS).map(c => ({
    ...c,
    issuerNpcName: (c.issuerNpcName || "家族").trim().slice(0, 14),
    issuerRelation: (c.issuerRelation || "家族额度卡").trim().slice(0, 14),
    holderName: (c.holderName || "持卡人").trim().slice(0, 14),
    monthlyLimit: Math.max(100, Math.round(c.monthlyLimit || 5000)),
    singleLimit: Math.max(50, Math.min(Math.round(c.monthlyLimit || 5000), Math.round(c.singleLimit || 2000))),
    monthlyUsed: Math.max(0, Math.round(c.monthlyUsed || 0)),
    resetDay: Math.min(28, Math.max(1, Math.round(c.resetDay || 1))),
    status: c.status === "frozen" ? ("frozen" as const) : ("active" as const),
    recentEntries: (c.recentEntries || []).slice(0, 6).map(e => ({
      id: e.id.slice(0, 22),
      t: e.t,
      a: Math.max(1, Math.round(e.a)),
      n: (e.n || "副卡消费").slice(0, 24),
      c: (e.c || "消费").slice(0, 10),
    })),
  }));
  npcQuotaPoolCache = normalized;
  if (typeof window !== "undefined") {
    kvSet(FIN_NPC_SUBCARDS_KEY, JSON.stringify(normalized));
    emitFinanceUpdated();
  }
  return normalized;
}

export function resetNpcQuotaPoolCardsIfCrossedMonth(todayIso: string): NpcQuotaPoolCard[] {
  const cards = loadNpcQuotaPoolCards();
  if (cards.length === 0) return cards;
  const ym = todayIso.slice(0, 7);
  const day = Number(todayIso.slice(8, 10)) || 1;
  let changed = false;
  const next = cards.map(c => {
    if (c.lastResetMonth !== ym && day >= Math.min(28, Math.max(1, c.resetDay))) {
      changed = true;
      return { ...c, monthlyUsed: 0, lastResetMonth: ym };
    }
    return c;
  });
  return changed ? saveNpcQuotaPoolCards(next) : cards;
}

export function listNpcQuotaPoolCardsForHolder(holderAccountId: string): NpcQuotaPoolCard[] {
  const storageId = resolveStorageAccountId(holderAccountId);
  const cards = resetNpcQuotaPoolCardsIfCrossedMonth(formatIsoDate(new Date()));
  return cards.filter(c => resolveStorageAccountId(c.holderAccountId) === storageId || c.holderAccountId === holderAccountId);
}

export function upsertNpcQuotaPoolCard(card: NpcQuotaPoolCard): NpcQuotaPoolCard[] {
  const all = loadNpcQuotaPoolCards();
  const idx = all.findIndex(c => c.id === card.id);
  const next = idx >= 0 ? all.map((c, i) => (i === idx ? card : c)) : [card, ...all];
  return saveNpcQuotaPoolCards(next);
}

export function removeNpcQuotaPoolCard(cardId: string): NpcQuotaPoolCard[] {
  const all = loadNpcQuotaPoolCards();
  return saveNpcQuotaPoolCards(all.filter(c => c.id !== cardId));
}

export function replaceNpcQuotaPoolCardsForHolder(
  holderAccountId: string,
  newCards: NpcQuotaPoolCard[],
): NpcQuotaPoolCard[] {
  const storageId = resolveStorageAccountId(holderAccountId);
  const others = loadNpcQuotaPoolCards().filter(
    c => resolveStorageAccountId(c.holderAccountId) !== storageId && c.holderAccountId !== holderAccountId,
  );
  return saveNpcQuotaPoolCards([...newCards, ...others]);
}

// ── 旧账户整理备份读写（fin_backup:<storageId>） ─────────────────────────────

export function saveAccountFinanceBackup(snapshot: AccountFinanceBackupSnapshot): void {
  if (typeof window === "undefined") return;
  const storageId = resolveStorageAccountId(snapshot.accountId);
  const key = `${FIN_BACKUP_PREFIX}${storageId}`;
  let list: AccountFinanceBackupSnapshot[] = [];
  try {
    const raw = kvGet(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed as AccountFinanceBackupSnapshot[];
    }
  } catch {
    list = [];
  }
  const next = [snapshot, ...list].slice(0, 2);
  kvSet(key, JSON.stringify(next));
}

export function loadAccountFinanceBackups(accountId: string): AccountFinanceBackupSnapshot[] {
  if (typeof window === "undefined") return [];
  const storageId = resolveStorageAccountId(accountId);
  const raw = kvGet(`${FIN_BACKUP_PREFIX}${storageId}`);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AccountFinanceBackupSnapshot[]) : [];
  } catch {
    return [];
  }
}

// ── 阶段 A.1：银行画像（fin:bankprof，冷数据，全局一份） ─────────────────────────────

export function buildDefaultBankProfile(): BankProfileCold {
  const bankName = "星海联合商业银行";
  return {
    bankName,
    demandAnnualRate: 0.0035,
    termTiers: [
      { id: "term_3m", label: "3个月定期", days: 90, annualRate: 0.016 },
      { id: "term_6m", label: "6个月定期", days: 180, annualRate: 0.021 },
      { id: "term_1y", label: "1年期整存整取", days: 365, annualRate: 0.026 },
    ],
    creditLoanRateRange: [0.055, 0.12],
    mortgageLoanRateRange: [0.036, 0.065],
    dailyPenaltyRate: 0.0005,
    penaltyCapRatio: 0.3,
    loanQuotaMultiplierRange: [0.35, 0.75],
    managerName: "林致远",
    managerTone: "专业稳重、分寸感极强，既懂私人银行资产配置，也会温和提醒现金流风险。",
    cardSeries: buildBankSeriesFromName(bankName),
    generatedBy: "default",
    updatedAt: new Date().toISOString(),
  };
}

export function loadBankProfile(): BankProfileCold {
  if (bankProfileCache) return bankProfileCache;
  if (typeof window === "undefined") return buildDefaultBankProfile();
  const raw = kvGet(FIN_BANK_PROFILE_KEY);
  if (!raw) {
    const def = buildDefaultBankProfile();
    bankProfileCache = def;
    kvSet(FIN_BANK_PROFILE_KEY, JSON.stringify(def));
    return def;
  }
  try {
    const parsed = JSON.parse(raw) as BankProfileCold;
    if (parsed && typeof parsed.bankName === "string" && Array.isArray(parsed.termTiers)) {
      bankProfileCache = parsed;
      return parsed;
    }
  } catch {
    // ignore
  }
  const def = buildDefaultBankProfile();
  bankProfileCache = def;
  return def;
}

export function saveBankProfile(profile: BankProfileCold): BankProfileCold {
  const normalized: BankProfileCold = {
    bankName: (profile.bankName || "星海联合商业银行").trim().slice(0, 20),
    demandAnnualRate: Number(clampNumber(profile.demandAnnualRate, 0.001, 0.015, 0.0035).toFixed(4)),
    termTiers: (profile.termTiers?.length ? profile.termTiers : buildDefaultBankProfile().termTiers)
      .slice(0, 4)
      .map((t, idx) => ({
        id: t.id || `term_${idx + 1}`,
        label: (t.label || `${t.days || 90}天定期`).slice(0, 14),
        days: Math.round(clampNumber(t.days, 30, 1095, 90 * (idx + 1))),
        annualRate: Number(clampNumber(t.annualRate, 0.01, 0.06, 0.02).toFixed(4)),
      })),
    creditLoanRateRange: [
      Number(clampNumber(profile.creditLoanRateRange?.[0], 0.04, 0.12, 0.055).toFixed(4)),
      Number(clampNumber(profile.creditLoanRateRange?.[1], 0.06, 0.18, 0.12).toFixed(4)),
    ],
    mortgageLoanRateRange: [
      Number(clampNumber(profile.mortgageLoanRateRange?.[0], 0.025, 0.06, 0.036).toFixed(4)),
      Number(clampNumber(profile.mortgageLoanRateRange?.[1], 0.035, 0.09, 0.065).toFixed(4)),
    ],
    dailyPenaltyRate: Number(clampNumber(profile.dailyPenaltyRate, 0.0002, 0.0015, 0.0005).toFixed(5)),
    penaltyCapRatio: Number(clampNumber(profile.penaltyCapRatio, 0.15, 0.5, 0.3).toFixed(2)),
    loanQuotaMultiplierRange: [
      Number(clampNumber(profile.loanQuotaMultiplierRange?.[0], 0.2, 0.6, 0.35).toFixed(2)),
      Number(clampNumber(profile.loanQuotaMultiplierRange?.[1], 0.4, 0.9, 0.75).toFixed(2)),
    ],
    managerName: (profile.managerName || "林致远").trim().slice(0, 12),
    managerTone: (profile.managerTone || "专业稳重、温和得体").trim().slice(0, 80),
    cardSeries: (() => {
      const baseSeries = buildBankSeriesFromName(profile.bankName || "星海联合商业银行");
      return {
        standard: (profile.cardSeries?.standard || baseSeries.standard).trim().slice(0, 10),
        platinum: (profile.cardSeries?.platinum || baseSeries.platinum).trim().slice(0, 10),
        black: (profile.cardSeries?.black || baseSeries.black).trim().slice(0, 10),
        corporate: (profile.cardSeries?.corporate || baseSeries.corporate).trim().slice(0, 10),
      };
    })(),
    generatedBy: profile.generatedBy || "default",
    updatedAt: new Date().toISOString(),
  };
  if (normalized.creditLoanRateRange[1] < normalized.creditLoanRateRange[0]) {
    normalized.creditLoanRateRange[1] = normalized.creditLoanRateRange[0] + 0.03;
  }
  if (normalized.mortgageLoanRateRange[1] < normalized.mortgageLoanRateRange[0]) {
    normalized.mortgageLoanRateRange[1] = normalized.mortgageLoanRateRange[0] + 0.02;
  }
  bankProfileCache = normalized;
  if (typeof window !== "undefined") {
    kvSet(FIN_BANK_PROFILE_KEY, JSON.stringify(normalized));
    emitFinanceUpdated();
  }
  return normalized;
}

// ── 阶段 B：公司注册表（fin:co，单条 < 300B，总数 ≤ 60，≤ 20KB） ─────────────────────────────

export const SCALE_ORDER: Record<CompanyScale, number> = {
  individual: 1,
  micro: 2,
  medium: 3,
  large: 4,
  group: 5,
};

export const SCALE_LABELS: Record<CompanyScale, string> = {
  individual: "个体",
  micro: "小微",
  medium: "中型",
  large: "大型",
  group: "集团",
};

export function loadCompanyRegistry(): CompanyRegistryState {
  if (companyRegistryCache) return companyRegistryCache;
  const fallback: CompanyRegistryState = {
    listingMinScale: "large",
    companies: [],
    updatedAt: new Date().toISOString(),
  };
  if (typeof window === "undefined") return fallback;
  const raw = kvGet(FIN_COMPANY_KEY);
  if (!raw) {
    companyRegistryCache = fallback;
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw) as CompanyRegistryState;
    if (parsed && Array.isArray(parsed.companies)) {
      companyRegistryCache = {
        listingMinScale: parsed.listingMinScale || "large",
        companies: parsed.companies.slice(0, MAX_COMPANIES),
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
      return companyRegistryCache;
    }
  } catch {
    // ignore
  }
  companyRegistryCache = fallback;
  return fallback;
}

export function saveCompanyRegistry(state: CompanyRegistryState, options?: { immediate?: boolean }): CompanyRegistryState {
  const compactCompanies: CompanyRegistryEntry[] = state.companies.slice(0, MAX_COMPANIES).map(c => {
    const canList = SCALE_ORDER[c.scale] >= SCALE_ORDER[state.listingMinScale || "large"];
    const isListed = Boolean(c.isListed && canList);
    return {
      id: c.id.slice(0, 20),
      name: c.name.trim().slice(0, 18),
      industry: (c.industry || "综合商业").trim().slice(0, 12),
      scale: c.scale,
      ownerId: c.ownerId.slice(0, 28),
      ownerName: c.ownerName.trim().slice(0, 12),
      ownerStake: Number(clampNumber(c.ownerStake, 0.01, 1, 0.6).toFixed(2)),
      valuation: Math.max(50_000, Math.round(c.valuation || 1_000_000)),
      isListed,
      ...(isListed && c.stockCode ? { stockCode: c.stockCode.slice(0, 8) } : {}),
      ...(isListed && c.totalShares ? { totalShares: Math.max(10_000, Math.round(c.totalShares)) } : {}),
      ...(c.relatedCharacterId ? { relatedCharacterId: c.relatedCharacterId.slice(0, 28) } : {}),
    };
  });

  let normalized: CompanyRegistryState = {
    listingMinScale: state.listingMinScale || "large",
    companies: compactCompanies,
    updatedAt: new Date().toISOString(),
  };

  let serialized = JSON.stringify(normalized);
  if (utf8Bytes(serialized) > FIN_CO_TARGET_BYTES) {
    normalized = {
      ...normalized,
      companies: normalized.companies.slice(0, 45),
    };
    serialized = JSON.stringify(normalized);
  }

  companyRegistryCache = normalized;
  if (typeof window !== "undefined") {
    if (coTimer) clearTimeout(coTimer);
    if (options?.immediate) {
      kvSet(FIN_COMPANY_KEY, serialized);
    } else {
      coTimer = setTimeout(() => {
        coTimer = null;
        kvSet(FIN_COMPANY_KEY, serialized);
      }, WRITE_DEBOUNCE_MS);
    }
    emitFinanceUpdated();
  }
  return normalized;
}

export function generateUniqueStockCode(existingCodes: Set<string>, seedName: string): string {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const num = seededInt(`${seedName}:code:${attempt}`, 100, 999);
    const code = `SH${num}`;
    if (!existingCodes.has(code)) {
      existingCodes.add(code);
      return code;
    }
  }
  const fallback = `SH${Math.floor(100 + Math.random() * 899)}`;
  existingCodes.add(fallback);
  return fallback;
}

// ── 阶段 C：股票行情（fin:mkt，池子 ≤ 20 只，≤ 10KB） ─────────────────────────────

export function buildDefaultPasserbyStocks(): StockItem[] {
  const templates: Array<{ code: string; name: string; industry: string; price: number; shares: number; bias: number }> = [
    { code: "SH101", name: "云端智算", industry: "人工智能", price: 42.5, shares: 50_000_000, bias: 0.004 },
    { code: "SH102", name: "星河生物", industry: "医药健康", price: 28.8, shares: 40_000_000, bias: 0.002 },
    { code: "SH103", name: "南山新材", industry: "新能源材料", price: 19.4, shares: 80_000_000, bias: -0.001 },
    { code: "SH104", name: "锦鲤文旅", industry: "消费文旅", price: 14.2, shares: 60_000_000, bias: 0.001 },
    { code: "SH105", name: "极光半导", industry: "芯片制造", price: 68.0, shares: 35_000_000, bias: 0.005 },
    { code: "SH106", name: "清泉饮品", industry: "食品饮料", price: 31.6, shares: 70_000_000, bias: 0.002 },
    { code: "SH107", name: "海岳重工", industry: "高端装备", price: 11.8, shares: 120_000_000, bias: 0.0 },
    { code: "SH108", name: "幻境互娱", industry: "数字传媒", price: 24.5, shares: 45_000_000, bias: -0.002 },
  ];
  return templates.map(t => {
    const history30: number[] = [];
    let p = t.price * 0.94;
    for (let i = 0; i < 29; i += 1) {
      const delta = (seededInt(`${t.code}:h:${i}`, -35, 38) / 1000) + t.bias;
      p = Math.max(1.5, Number((p * (1 + delta)).toFixed(2)));
      history30.push(p);
    }
    history30.push(t.price);
    const prevClose = history30[history30.length - 2] ?? t.price;
    return {
      code: t.code,
      name: t.name,
      industry: t.industry,
      isAnchor: false,
      totalShares: t.shares,
      price: t.price,
      prevClose,
      history30,
      trendBias: t.bias,
      heat: seededInt(`${t.code}:heat`, 40, 82),
    };
  });
}

export function loadStockMarket(): StockMarketState {
  if (stockMarketCache) return stockMarketCache;
  const todayIso = formatIsoDate(new Date());
  const fallback: StockMarketState = {
    maxPoolSize: MAX_STOCK_POOL,
    feeRate: 0.001,
    dailyTradeLimitPerStock: 10,
    lastPriceDate: todayIso,
    stocks: buildDefaultPasserbyStocks(),
    updatedAt: new Date().toISOString(),
  };
  if (typeof window === "undefined") return fallback;
  const raw = kvGet(FIN_MARKET_KEY);
  if (!raw) {
    stockMarketCache = fallback;
    kvSet(FIN_MARKET_KEY, JSON.stringify(fallback));
    return fallback;
  }
  try {
    const parsed = JSON.parse(raw) as StockMarketState;
    if (parsed && Array.isArray(parsed.stocks)) {
      stockMarketCache = {
        maxPoolSize: clampNumber(parsed.maxPoolSize, 8, MAX_STOCK_POOL, MAX_STOCK_POOL),
        feeRate: clampNumber(parsed.feeRate, 0, 0.01, 0.001),
        dailyTradeLimitPerStock: Math.round(clampNumber(parsed.dailyTradeLimitPerStock, 1, 50, 10)),
        lastPriceDate: parsed.lastPriceDate || todayIso,
        lastSessionTag: parsed.lastSessionTag,
        stocks: parsed.stocks.slice(0, MAX_STOCK_POOL),
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
      return stockMarketCache;
    }
  } catch {
    // ignore
  }
  stockMarketCache = fallback;
  return fallback;
}

export function saveStockMarket(state: StockMarketState, options?: { immediate?: boolean }): StockMarketState {
  const maxPool = Math.min(MAX_STOCK_POOL, Math.max(8, state.maxPoolSize || MAX_STOCK_POOL));
  let stocks = state.stocks.slice(0, maxPool).map(s => ({
    code: s.code.slice(0, 8),
    name: s.name.trim().slice(0, 16),
    industry: (s.industry || "综合").trim().slice(0, 12),
    isAnchor: Boolean(s.isAnchor),
    ...(s.companyId ? { companyId: s.companyId } : {}),
    ...(s.ownerId ? { ownerId: s.ownerId } : {}),
    ...(s.ownerName ? { ownerName: s.ownerName.slice(0, 12) } : {}),
    totalShares: Math.max(10_000, Math.round(s.totalShares || 10_000_000)),
    price: Number(Math.max(0.5, s.price).toFixed(2)),
    prevClose: Number(Math.max(0.5, s.prevClose || s.price).toFixed(2)),
    history30: (s.history30 || [s.price]).slice(-30).map(n => Number(Number(n).toFixed(2))),
    trendBias: Number(clampNumber(s.trendBias, -0.03, 0.03, 0).toFixed(4)),
    heat: Math.round(clampNumber(s.heat, 1, 100, 50)),
    ...(s.brief ? { brief: s.brief.slice(0, 110) } : {}),
    ...(s.news?.length ? { news: s.news.slice(0, 2).map(n => n.slice(0, 48)) } : {}),
    ...(s.briefCachedAt ? { briefCachedAt: s.briefCachedAt } : {}),
  }));

  let normalized: StockMarketState = {
    maxPoolSize: maxPool,
    feeRate: Number(clampNumber(state.feeRate, 0, 0.01, 0.001).toFixed(4)),
    dailyTradeLimitPerStock: Math.round(clampNumber(state.dailyTradeLimitPerStock, 1, 50, 10)),
    lastPriceDate: state.lastPriceDate,
    lastSessionTag: state.lastSessionTag,
    stocks,
    updatedAt: new Date().toISOString(),
  };

  let serialized = JSON.stringify(normalized);
  if (utf8Bytes(serialized) > FIN_MKT_TARGET_BYTES) {
    // 超出 10KB 时优先剥离非锚点股的缓存简报与新闻
    stocks = stocks.map(s => (s.isAnchor ? s : { ...s, brief: undefined, news: undefined, briefCachedAt: undefined }));
    normalized = { ...normalized, stocks };
    serialized = JSON.stringify(normalized);
  }

  stockMarketCache = normalized;
  if (typeof window !== "undefined") {
    if (mktTimer) clearTimeout(mktTimer);
    if (options?.immediate) {
      kvSet(FIN_MARKET_KEY, serialized);
    } else {
      mktTimer = setTimeout(() => {
        mktTimer = null;
        kvSet(FIN_MARKET_KEY, serialized);
      }, WRITE_DEBOUNCE_MS);
    }
    emitFinanceUpdated();
  }
  return normalized;
}

// ── 每个账户的金融热数据（fin:<id>，≤ 6KB） ─────────────────────────────

export function buildInitialBankCard(
  accountId: string,
  initialDemandBalance = 0,
  password?: string,
  passwordHint?: string,
  options?: {
    purpose?: BankCardPurpose;
    visibility?: "normal" | "private";
    alias?: string;
    cardTier?: BankCardTier;
    createdAtIso?: string;
    index?: number;
  },
): BankCardItem {
  const bank = loadBankProfile();
  const idx = options?.index ?? 1;
  const purpose: BankCardPurpose = options?.purpose ?? "daily";
  const visibility = options?.visibility ?? (purpose === "stash" ? "private" : "normal");
  const tail = String(seededInt(`${accountId}:card_tail:${idx}`, 1001, 9998));
  const pwd = password && /^\d{6}$/.test(password)
    ? password
    : String(seededInt(`${accountId}:card_pwd:${idx}`, 100000, 999999));
  const cardTier: BankCardTier =
    options?.cardTier ??
    (initialDemandBalance >= 500_000 ? "black" : initialDemandBalance >= 50_000 ? "platinum" : "standard");
  // 默认回溯到过去 1~4 年内，避免新账户开卡日永远是今天
  const fallbackDaysAgo = seededInt(`${accountId}:card_age:${idx}`, 180, 1460);
  const createdAt =
    options?.createdAtIso ||
    new Date(Date.now() - fallbackDaysAgo * 86_400_000).toISOString();
  return {
    id: `card_${accountId.replace(/[^a-zA-Z0-9]/g, "_")}_${idx}`,
    bankName: bank.bankName,
    cardNumber: cardTier === "black" ? `6228 88** **** ${tail}` : `6228 **** ${tail}`,
    cardLabel: buildOfficialBankCardLabel(bank, cardTier, purpose),
    ...(options?.alias?.trim() ? { alias: options.alias.trim().slice(0, 10) } : {}),
    purpose,
    visibility,
    ...(visibility === "private" ? { discovered: false } : {}),
    cardTier,
    demandBalance: toNonNegativeInt(initialDemandBalance),
    unsettledInterest: 0,
    password: pwd,
    passwordHint: passwordHint || "与生日或幸运数字有关",
    isPrimary: purpose === "daily" || idx === 1,
    createdAt,
  };
}

export function createDefaultAccountFinanceHot(accountId: string): AccountFinanceHot {
  const todayIso = formatIsoDate(new Date());
  const hotAcct = loadAccountHot(accountId);
  // 根据阶层默认给主银行卡配置一点活期底金（不改变账户现金，作为初始银行卡存款）
  const initDemand = hotAcct
    ? hotAcct.tierTag === "wealthy"
      ? seededInt(`${accountId}:init_demand`, 600_000, 2_500_000)
      : hotAcct.tierTag === "affluent"
        ? seededInt(`${accountId}:init_demand`, 80_000, 350_000)
        : hotAcct.tierTag === "comfortable"
          ? seededInt(`${accountId}:init_demand`, 15_000, 60_000)
          : hotAcct.tierTag === "modest"
            ? seededInt(`${accountId}:init_demand`, 2_000, 10_000)
            : 500
    : 3000;

  const primaryCard = buildInitialBankCard(accountId, initDemand);
  const demandContract: FinanceContract = {
    id: `ct_demand_${accountId.replace(/[^a-zA-Z0-9]/g, "_")}`,
    kind: "demand",
    counterpartyKind: "bank",
    counterpartyId: "bank",
    counterpartyName: primaryCard.bankName,
    principal: primaryCard.demandBalance,
    remainingPrincipal: primaryCard.demandBalance,
    annualRate: loadBankProfile().demandAnnualRate,
    startDate: todayIso,
    endDate: "9999-12-31",
    repaymentMode: "lump_sum",
    status: "active",
    accruedInterest: 0,
    overdueDays: 0,
    penaltyInterest: 0,
    lastAccruedDate: todayIso,
  };

  return {
    accountId,
    bankCards: [primaryCard],
    contracts: [demandContract],
    iouProposals: [],
    holdings: [],
    creditImpression: "good",
    overdueHistoryCount: 0,
    investmentStyle: hotAcct?.tierTag === "wealthy" || hotAcct?.tierTag === "affluent" ? "conservative" : "none",
    settings: {
      autoCoverFromDemand: true,
    },
    recentEvents: [],
    lastSettledDate: todayIso,
    lastInterestSettledYm: todayIso.slice(0, 7),
    updatedAt: new Date().toISOString(),
  };
}

function trimFinanceHotToBudget(state: AccountFinanceHot): AccountFinanceHot {
  // 严格执行合约数量上限：活期 1，定期 5，贷款 3，借条 5（优先保留 active / overdue）
  const activeFirst = [...state.contracts].sort((a, b) => {
    const score = (s: FinanceContract["status"]) => (s === "overdue" ? 0 : s === "active" ? 1 : 2);
    return score(a.status) - score(b.status);
  });
  const demandList = activeFirst.filter(c => c.kind === "demand").slice(0, 1);
  const termList = activeFirst.filter(c => c.kind === "term").slice(0, MAX_TERM_CONTRACTS);
  const loanList = activeFirst.filter(c => c.kind === "loan").slice(0, MAX_LOAN_CONTRACTS);
  const iouList = activeFirst.filter(c => c.kind === "iou").slice(0, MAX_IOU_CONTRACTS);

  const normalizeCardEntries = (entries: BankCardLedgerEntry[] | undefined, limit: number): BankCardLedgerEntry[] | undefined => {
    if (!entries || entries.length === 0) return undefined;
    return entries.slice(0, limit).map(e => ({
      id: e.id.slice(0, 22),
      t: e.t,
      d: e.d === "in" ? "in" : "out",
      a: Math.max(0, Math.round(e.a)),
      n: (e.n || "银行卡交易").slice(0, 26),
      c: (e.c || "银行卡").slice(0, 10),
      bal: Math.max(0, Math.round(e.bal)),
      ...(e.card ? { card: e.card.slice(0, 16) } : {}),
    }));
  };

  let trimmed: AccountFinanceHot = {
    ...state,
    bankCards: state.bankCards.map(c => {
      const normalized = normalizeCardEntries(c.recentEntries, MAX_BANK_CARD_LEDGER);
      return normalized ? { ...c, recentEntries: normalized } : { ...c, recentEntries: undefined };
    }),
    contracts: [...demandList, ...termList, ...loanList, ...iouList],
    iouProposals: state.iouProposals.filter(p => p.status === "pending").slice(0, 6),
    holdings: state.holdings.filter(h => h.shares > 0).slice(0, 12),
    recentEvents: state.recentEvents.slice(0, 4).map(e => ({
      ...e,
      fact: e.fact.slice(0, 56),
    })),
    ...(state.managerAdviceCache
      ? {
          managerAdviceCache: {
            question: state.managerAdviceCache.question.slice(0, 40),
            answer: state.managerAdviceCache.answer.slice(0, 220),
            at: state.managerAdviceCache.at,
          },
        }
      : {}),
  };

  let serialized = JSON.stringify(trimmed);
  if (utf8Bytes(serialized) > FIN_HOT_TARGET_BYTES) {
    // 超出 6KB 时优先去掉已结清/已免除的历史合约与客户经理问答缓存
    trimmed = {
      ...trimmed,
      managerAdviceCache: undefined,
      contracts: trimmed.contracts.filter(c => c.status === "active" || c.status === "overdue" || c.kind === "demand"),
    };
    serialized = JSON.stringify(trimmed);
  }
  // 若多卡流水仍导致超 6KB 红线，按档位温和压缩单卡保留条数（15 → 8 → 5）
  for (const cap of [8, 5]) {
    if (utf8Bytes(serialized) <= FIN_HOT_TARGET_BYTES) break;
    trimmed = {
      ...trimmed,
      bankCards: trimmed.bankCards.map(c => ({
        ...c,
        recentEntries: normalizeCardEntries(c.recentEntries, cap),
      })),
    };
    serialized = JSON.stringify(trimmed);
  }
  return trimmed;
}

export function loadAccountFinanceHot(accountId: string): AccountFinanceHot {
  const storageId = resolveStorageAccountId(accountId);
  const cached = finHotCache.get(storageId);
  if (cached) return cached;
  if (typeof window === "undefined") return createDefaultAccountFinanceHot(storageId);
  const raw = kvGet(FIN_ACCOUNT_PREFIX + storageId);
  if (!raw) {
    const created = createDefaultAccountFinanceHot(storageId);
    finHotCache.set(storageId, created);
    kvSet(FIN_ACCOUNT_PREFIX + storageId, JSON.stringify(created));
    return created;
  }
  try {
    const parsed = JSON.parse(raw) as AccountFinanceHot;
    if (parsed && typeof parsed.accountId === "string" && Array.isArray(parsed.contracts)) {
      finHotCache.set(storageId, parsed);
      return parsed;
    }
  } catch {
    // ignore
  }
  const created = createDefaultAccountFinanceHot(storageId);
  finHotCache.set(storageId, created);
  return created;
}

export function saveAccountFinanceHot(
  state: AccountFinanceHot,
  options?: { immediate?: boolean },
): AccountFinanceHot {
  const storageId = resolveStorageAccountId(state.accountId);
  // 保持活期合约本金与所有银行卡的活期存款合计同步
  const demandTotal = state.bankCards.reduce((s, c) => s + toNonNegativeInt(c.demandBalance), 0);
  const syncedContracts = state.contracts.map(c =>
    c.kind === "demand"
      ? { ...c, principal: demandTotal, remainingPrincipal: demandTotal }
      : c,
  );
  const normalized = trimFinanceHotToBudget({
    ...state,
    accountId: storageId,
    contracts: syncedContracts,
    updatedAt: new Date().toISOString(),
  });
  finHotCache.set(normalized.accountId, normalized);
  const serialized = JSON.stringify(normalized);
  const key = FIN_ACCOUNT_PREFIX + normalized.accountId;

  if (typeof window !== "undefined") {
    const prevTimer = finHotTimers.get(normalized.accountId);
    if (prevTimer) clearTimeout(prevTimer);
    if (options?.immediate) {
      finHotTimers.delete(normalized.accountId);
      kvSet(key, serialized);
    } else {
      const timer = setTimeout(() => {
        finHotTimers.delete(normalized.accountId);
        kvSet(key, serialized);
      }, WRITE_DEBOUNCE_MS);
      finHotTimers.set(normalized.accountId, timer);
    }
    emitFinanceUpdated(normalized.accountId);
  }
  return normalized;
}

// ── 阶段 0：同步账户非现金引用项（定期存款、公司股权、股票持仓）与动态估值 ─────────────────────────────

export function computeAccountDemandTotal(fin: AccountFinanceHot): number {
  return fin.bankCards.reduce((sum, c) => sum + toNonNegativeInt(c.demandBalance), 0);
}

/** 仅计算非私房银行卡的可用活期总额（严格排除未公开私房卡） */
export function computeSpendableBankDemandTotal(fin: AccountFinanceHot): number {
  return fin.bankCards
    .filter(c => !isPrivateStashCard(c))
    .reduce((sum, c) => sum + toNonNegativeInt(c.demandBalance), 0);
}

/** 获取账户下可供日常消费与资产快照展示的非私房银行卡列表（严格排除私房卡） */
export function listSpendableBankCards(fin: AccountFinanceHot): BankCardItem[] {
  return fin.bankCards.filter(c => !isPrivateStashCard(c));
}

export function computeAccountTermTotal(fin: AccountFinanceHot): number {
  return fin.contracts
    .filter(c => c.kind === "term" && c.status === "active")
    .reduce((sum, c) => sum + toNonNegativeInt(c.remainingPrincipal), 0);
}

export function computeAccountStockMarketValue(fin: AccountFinanceHot): number {
  if (!fin.holdings.length) return 0;
  const market = loadStockMarket();
  const priceMap = new Map(market.stocks.map(s => [s.code, s.price]));
  return fin.holdings.reduce((sum, h) => {
    const price = priceMap.get(h.code) ?? h.avgCost;
    return sum + Math.round(h.shares * price);
  }, 0);
}

export function computeAccountLiabilities(fin: AccountFinanceHot): number {
  return fin.contracts
    .filter(
      c =>
        (c.kind === "loan" || (c.kind === "iou" && c.direction !== "lend")) &&
        (c.status === "active" || c.status === "overdue"),
    )
    .reduce(
      (sum, c) =>
        sum +
        toNonNegativeInt(c.remainingPrincipal) +
        toNonNegativeInt(c.accruedInterest) +
        toNonNegativeInt(c.penaltyInterest),
      0,
    );
}

/** 计算本账户作为债主（出借方）尚未收回的借条应收款项总额（剩余本金 + 应计利息 + 罚息） */
export function computeAccountIouReceivables(fin: AccountFinanceHot): number {
  return fin.contracts
    .filter(
      c =>
        c.kind === "iou" &&
        c.direction === "lend" &&
        (c.status === "active" || c.status === "overdue"),
    )
    .reduce(
      (sum, c) =>
        sum +
        toNonNegativeInt(c.remainingPrincipal) +
        toNonNegativeInt(c.accruedInterest) +
        toNonNegativeInt(c.penaltyInterest),
      0,
    );
}

export function computeCompanyEquityValue(companyId: string, accountId?: string): number {
  const registry = loadCompanyRegistry();
  const co = registry.companies.find(c => c.id === companyId);
  if (!co) return 0;
  let companyMarketCap = co.valuation;
  if (co.isListed && co.stockCode) {
    const market = loadStockMarket();
    const stock = market.stocks.find(s => s.code === co.stockCode);
    if (stock) {
      companyMarketCap = Math.round(stock.price * (stock.totalShares || co.totalShares || 10_000_000));
    }
  }
  const stake = accountId && co.ownerId !== accountId ? 0.1 : co.ownerStake;
  return Math.max(0, Math.round(companyMarketCap * stake));
}

/** 同步某个账户热数据 nonCash 中的金融引用条目（引用而非复制，账户内 value 置 0，估值由金融系统实时算） */
export function syncAccountNonCashReferences(accountId: string): void {
  const hot = loadAccountHot(accountId);
  if (!hot) return;
  const fin = loadAccountFinanceHot(accountId);
  const registry = loadCompanyRegistry();

  // 1. 保留原有的非引用实体资产（房产、车辆、收藏等），同步抵押状态
  const activeMortgageMap = new Map<string, string>();
  for (const ct of fin.contracts) {
    if (ct.kind === "loan" && (ct.status === "active" || ct.status === "overdue") && ct.collateralAssetId) {
      activeMortgageMap.set(ct.collateralAssetId, ct.id);
    }
  }

  const baseAssets: NonCashAsset[] = hot.nonCash
    .filter(a => !a.refType)
    .map(a => ({
      ...a,
      pledgedByContractId: activeMortgageMap.get(a.id),
    }));

  const refAssets: NonCashAsset[] = [];

  // 2. 公司股权引用（来自注册表）
  const ownedCompanies = registry.companies.filter(c => c.ownerId === accountId);
  for (const co of ownedCompanies) {
    const refAssetId = `ref_co_${co.id}`;
    refAssets.push({
      id: refAssetId,
      name: `${co.name}(${Math.round(co.ownerStake * 100)}%股权)`,
      kind: "equity",
      value: 0,
      refType: "company_equity",
      refId: co.id,
      pledgedByContractId: activeMortgageMap.get(refAssetId),
    });
  }

  // 3. 定期存款汇总引用（若有在途定期存单）
  const activeTerms = fin.contracts.filter(c => c.kind === "term" && c.status === "active");
  if (activeTerms.length > 0) {
    const refTermId = "ref_term_all";
    refAssets.push({
      id: refTermId,
      name: `定期存单(${activeTerms.length}笔)`,
      kind: "term_deposit",
      value: 0,
      refType: "term_deposit",
      refId: accountId,
      pledgedByContractId: activeMortgageMap.get(refTermId),
    });
  }

  // 4. 股票持仓汇总引用（若有股票持仓）
  const activeHoldings = fin.holdings.filter(h => h.shares > 0);
  if (activeHoldings.length > 0) {
    const refStockId = "ref_stock_all";
    refAssets.push({
      id: refStockId,
      name: `股票持仓(${activeHoldings.length}只)`,
      kind: "stock",
      value: 0,
      refType: "stock_holding",
      refId: accountId,
      pledgedByContractId: activeMortgageMap.get(refStockId),
    });
  }

  // 5. 借条应收款项引用（债主出借给他人、尚未收回的债权，计入非现金资产，保证借出后资产守恒）
  const activeLendIous = fin.contracts.filter(
    c => c.kind === "iou" && c.direction === "lend" && (c.status === "active" || c.status === "overdue"),
  );
  if (activeLendIous.length > 0) {
    const refIouId = "ref_iou_recv_all";
    const names = Array.from(new Set(activeLendIous.map(c => c.counterpartyName))).slice(0, 2).join("、");
    refAssets.push({
      id: refIouId,
      name: activeLendIous.length === 1 ? `应收款项·${names}` : `应收款项(${activeLendIous.length}笔)`,
      kind: "receivable",
      value: 0,
      refType: "iou_receivable",
      refId: accountId,
      pledgedByContractId: activeMortgageMap.get(refIouId),
    });
  }

  // 实体资产最多保留 8 项，金融引用项独立追加（最多 8 项），避免互相截断
  const combined = [...baseAssets.slice(0, 8), ...refAssets.slice(0, 8)];
  saveAccountHot({ ...hot, nonCash: combined });
}

// 注册估值器到 account-storage
registerFinanceValuators(
  (asset, accountId) => {
    if (asset.refType === "company_equity" && asset.refId) {
      return computeCompanyEquityValue(asset.refId, accountId);
    }
    if (asset.refType === "term_deposit") {
      const targetId = asset.refId || accountId;
      if (!targetId) return 0;
      return computeAccountTermTotal(loadAccountFinanceHot(targetId));
    }
    if (asset.refType === "stock_holding") {
      const targetId = asset.refId || accountId;
      if (!targetId) return 0;
      return computeAccountStockMarketValue(loadAccountFinanceHot(targetId));
    }
    if (asset.refType === "iou_receivable") {
      const targetId = asset.refId || accountId;
      if (!targetId) return 0;
      return computeAccountIouReceivables(loadAccountFinanceHot(targetId));
    }
    return null;
  },
  accountId => {
    const fin = loadAccountFinanceHot(accountId);
    return {
      demandDeposit: computeAccountDemandTotal(fin),
      liabilities: computeAccountLiabilities(fin),
    };
  },
);

// ── 查手机联动：金融事件本地模板生成短信（不调 AI、同事件同日去重、每角色最多保留 50 条金融短信） ─────────────────────────────

export async function appendFinanceSmsToCharacterPhone(params: {
  accountId: string;
  eventDedupKey: string;
  senderName: string;
  text: string;
  dateIso?: string;
}): Promise<void> {
  if (typeof window === "undefined") return;
  const parsed = parseAccountId(params.accountId);
  if (parsed.kind !== "character" || !parsed.characterId) return;
  const characterId = parsed.characterId;
  const dayIso = (params.dateIso || formatIsoDate(new Date())).slice(0, 10);

  // 同一事件同一天只生成一条
  const dedupStorageKey = `${FIN_SMS_DEDUP_PREFIX}${characterId}`;
  let dedupList: string[] = [];
  try {
    const raw = kvGet(dedupStorageKey);
    if (raw) dedupList = JSON.parse(raw) as string[];
  } catch {
    dedupList = [];
  }
  const fullEventKey = `${dayIso}:${params.eventDedupKey}`;
  if (dedupList.includes(fullEventKey)) return;
  dedupList = [fullEventKey, ...dedupList].slice(0, 80);
  kvSet(dedupStorageKey, JSON.stringify(dedupList));

  try {
    const existing = await loadPhoneSnapshot<CheckPhoneMessagesPayload>(characterId, "messages");
    const nowIso = new Date().toISOString();
    const nowDate = new Date();
    const timeLabel = `${dayIso.slice(5)} ${String(nowDate.getHours()).padStart(2, "0")}:${String(nowDate.getMinutes()).padStart(2, "0")}`;
    const newMsg: CheckPhoneMessageBubble = {
      id: generateAccountRecordId("fsms"),
      text: params.text,
      timeLabel,
      direction: "incoming",
    };

    const threads: CheckPhoneMessageThread[] = existing?.payload?.threads ? [...existing.payload.threads] : [];
    const threadId = `fin_thread_${params.senderName}`;
    const existingThreadIdx = threads.findIndex(t => t.id === threadId || t.sender === params.senderName);

    if (existingThreadIdx >= 0) {
      const target = threads[existingThreadIdx];
      const nextMsgs = [...(target.messages || []), newMsg].slice(-MAX_FINANCE_SMS_PER_CHAR);
      threads.splice(existingThreadIdx, 1);
      threads.unshift({
        ...target,
        kind: "transaction",
        preview: params.text.slice(0, 42),
        timeLabel,
        unread: true,
        messages: nextMsgs,
      });
    } else {
      threads.unshift({
        id: threadId,
        sender: params.senderName,
        kind: "transaction",
        preview: params.text.slice(0, 42),
        timeLabel,
        unread: true,
        messages: [newMsg],
      });
    }

    // 限制该角色所有金融短信总条数 ≤ 50 条
    let finSmsCount = 0;
    const cappedThreads = threads.map(t => {
      if (!t.id.startsWith("fin_thread_") && t.kind !== "transaction") return t;
      const kept: CheckPhoneMessageBubble[] = [];
      for (let i = t.messages.length - 1; i >= 0; i -= 1) {
        if (finSmsCount < MAX_FINANCE_SMS_PER_CHAR) {
          kept.unshift(t.messages[i]);
          finSmsCount += 1;
        }
      }
      return { ...t, messages: kept };
    }).filter(t => t.messages.length > 0);

    const nextSnapshot: CheckPhoneSnapshot<CheckPhoneMessagesPayload> = {
      id: `${characterId}:messages`,
      characterId,
      appId: "messages",
      generatedAt: existing?.generatedAt ?? nowIso,
      updatedAt: nowIso,
      summary: existing?.summary ?? `${params.senderName}发来金融通知`,
      payload: {
        headerTitle: existing?.payload?.headerTitle || "信息",
        headerSubtitle: existing?.payload?.headerSubtitle || "通知与短信",
        featuredThreadId: existing?.payload?.featuredThreadId,
        threads: cappedThreads,
      },
    };
    // 静默写入查手机短信，不触发“偷窥手机”事件进提示词
    await savePhoneSnapshot(nextSnapshot, { silent: true });
  } catch (err) {
    console.warn("[FinanceSMS] write checkphone sms failed:", err);
  }
}

registerSubCardCharacterSmsHook(params => {
  const bankName = params.senderName || loadBankProfile().bankName || "星海商业银行";
  return appendFinanceSmsToCharacterPhone({
    accountId: params.accountId,
    eventDedupKey: params.eventDedupKey,
    senderName: bankName,
    text: params.text,
    dateIso: params.dateIso,
  });
});
