// lib/account-storage.ts
// 冷热分离持久化：acct:<id>（热数据 ≤8KB，600ms 防抖写盘）与 prof:<id>（冷数据，仅创建/编辑写）

import { kvGet, kvKeysWithPrefix, kvRemove, kvSet, registerDynamicPrefix, registerKvMigration } from "./kv-db";
import { loadBindingConfig, loadUserIdentities } from "./settings-storage";
import {
  USER_ACCOUNT_ID,
  parseAccountId,
  type AccountHotState,
  type AccountLedgerEntry,
  type AccountNoticeDetail,
  type AccountProfileCold,
  type NonCashAsset,
  type SubCardActivityBannerDetail,
} from "./account-types";

export const ACCOUNT_HOT_PREFIX = "acct:";
export const ACCOUNT_COLD_PREFIX = "prof:";

export const ACCOUNT_UPDATED_EVENT = "account-system-updated";
export const ACCOUNT_NOTICE_EVENT = "account-system-notice";
export const ACCOUNT_CARD_DECLINED_EVENT = "account-card-declined";
export const ACCOUNT_SUBCARD_BANNER_EVENT = "account-subcard-activity-banner";

export const ACCOUNT_MAX_LEDGER = 60;
export const ACCOUNT_MAX_MONTHLY_SUMMARIES = 6;
export const ACCOUNT_MAX_ACCESS_LOGS = 10;
export const ACCOUNT_MAX_NON_CASH = 8;
export const ACCOUNT_HOT_TARGET_BYTES = 8192;
const WRITE_DEBOUNCE_MS = 600;

registerDynamicPrefix(ACCOUNT_HOT_PREFIX);
registerDynamicPrefix(ACCOUNT_COLD_PREFIX);

// ── 内存缓存 & 600ms 防抖写盘队列 ─────────────────────────────

const hotCache = new Map<string, AccountHotState>();
const coldCache = new Map<string, AccountProfileCold>();
const pendingHotTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingHotWrites = new Map<string, string>();

// ── 种子随机（FNV-1a + Mulberry32，同一 seed 永远返回同一结果） ──

export function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function seededRandom(seed: string): number {
  let a = hashSeed(seed);
  a |= 0;
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export function seededInt(seed: string, min: number, max: number): number {
  const lo = Math.min(Math.round(min), Math.round(max));
  const hi = Math.max(Math.round(min), Math.round(max));
  if (lo === hi) return lo;
  return lo + Math.floor(seededRandom(seed) * (hi - lo + 1));
}

export function generateAccountRecordId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

// ── 金额工具与格式化 ─────────────────────────────

export function toPositiveInt(value: unknown): number {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(/[¥￥元,\s]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.round(n));
}

export function toNonNegativeInt(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(/[¥￥元,\s]/g, ""));
  if (!Number.isFinite(n) || n < 0) return Math.max(0, Math.round(fallback));
  return Math.round(n);
}

// ── 阶段 0：金融系统引用估值桥接器（引用而非复制，避免循环依赖） ─────────────────────────────

export type FinanceRefValueResolver = (
  asset: NonCashAsset,
  accountId?: string,
) => number | null;

export type FinanceAccountExtraAssetsResolver = (
  accountId: string,
) => { demandDeposit: number; liabilities: number };

export type FinanceDemandAutoCoverFn = (
  accountId: string,
  shortfall: number,
  reason: string,
) => { covered: number; ledgerEntry?: AccountLedgerEntry };

export type FinanceLazySettlerFn = (accountId: string, now?: Date) => void;

export type BankCardTransferRefundFn = (params: {
  accountId: string;
  cardId?: string;
  amount: number;
  title: string;
  txId: string;
}) => { ok: boolean; refundedToBankCard: boolean; cardLabel?: string };

export type BankCardDirectSpendFn = (params: {
  accountId: string;
  cardId?: string;
  amount: number;
  title: string;
  category?: string;
  cardTag?: string;
  txId?: string;
}) => {
  ok: boolean;
  error?: string;
  cardId?: string;
  cardLabel?: string;
  balanceAfter?: number;
};

export type AccountSpendableBankSummaryFn = (
  accountId: string,
) => {
  spendableBankBalance: number;
  cards: Array<{ id: string; label: string; tail: string; balance: number }>;
};

export type SubCardFallbackPayFn = (params: {
  actorAccountId: string;
  amount: number;
  title: string;
  category?: string;
  giftName?: string;
  subCardOwnerAccountId?: string;
  subCardId?: string;
  activeUserAccountId?: string;
  preferActiveChoice?: boolean;
}) => {
  ok: boolean;
  error?: string;
  entry?: AccountLedgerEntry;
  cashAfter?: number;
};

export type SubCardMonthlyStatementHookFn = (params: {
  ownerStorageAccountId: string;
  month: string;
  hot: AccountHotState;
}) => void | Promise<void>;

export type SubCardCharacterSmsHookFn = (params: {
  accountId: string;
  eventDedupKey: string;
  senderName?: string;
  text: string;
  dateIso?: string;
}) => void | Promise<void>;

let financeRefResolver: FinanceRefValueResolver | null = null;
let financeExtraResolver: FinanceAccountExtraAssetsResolver | null = null;
let financeDemandAutoCover: FinanceDemandAutoCoverFn | null = null;
let financeLazySettler: FinanceLazySettlerFn | null = null;
let bankCardTransferRefundHook: BankCardTransferRefundFn | null = null;
let bankCardDirectSpendHook: BankCardDirectSpendFn | null = null;
let spendableBankSummaryHook: AccountSpendableBankSummaryFn | null = null;
let subCardFallbackPayHook: SubCardFallbackPayFn | null = null;
let subCardMonthlyStatementHook: SubCardMonthlyStatementHookFn | null = null;
let subCardCharacterSmsHook: SubCardCharacterSmsHookFn | null = null;
const activeFinanceSettleIds = new Set<string>();

export function registerFinanceValuators(
  refResolver: FinanceRefValueResolver,
  extraResolver?: FinanceAccountExtraAssetsResolver,
): void {
  financeRefResolver = refResolver;
  if (extraResolver) financeExtraResolver = extraResolver;
}

export function registerDemandAutoCover(fn: FinanceDemandAutoCoverFn): void {
  financeDemandAutoCover = fn;
}

export function tryAutoCoverCashFromDemand(
  accountId: string,
  shortfall: number,
  reason: string,
): { covered: number; ledgerEntry?: AccountLedgerEntry } {
  if (!financeDemandAutoCover || shortfall <= 0) return { covered: 0 };
  try {
    return financeDemandAutoCover(accountId, Math.max(1, Math.round(shortfall)), reason);
  } catch {
    return { covered: 0 };
  }
}

export function registerFinanceLazySettler(fn: FinanceLazySettlerFn): void {
  financeLazySettler = fn;
}

export function registerBankCardTransferRefundHook(fn: BankCardTransferRefundFn): void {
  bankCardTransferRefundHook = fn;
}

export function tryRefundBankCardTransfer(params: {
  accountId: string;
  cardId?: string;
  amount: number;
  title: string;
  txId: string;
}): { ok: boolean; refundedToBankCard: boolean; cardLabel?: string } {
  if (!bankCardTransferRefundHook || params.amount <= 0) {
    return { ok: false, refundedToBankCard: false };
  }
  try {
    return bankCardTransferRefundHook(params);
  } catch {
    return { ok: false, refundedToBankCard: false };
  }
}

export function registerBankCardDirectSpendHook(fn: BankCardDirectSpendFn): void {
  bankCardDirectSpendHook = fn;
}

export function tryDebitBankCardForSpend(params: {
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
  if (!bankCardDirectSpendHook || params.amount <= 0) {
    return { ok: false, error: "银行卡扣款服务暂不可用。" };
  }
  try {
    return bankCardDirectSpendHook(params);
  } catch {
    return { ok: false, error: "银行卡扣款执行异常。" };
  }
}

export function registerSpendableBankSummaryHook(fn: AccountSpendableBankSummaryFn): void {
  spendableBankSummaryHook = fn;
}

export function getSpendableBankSummary(accountId: string): {
  spendableBankBalance: number;
  cards: Array<{ id: string; label: string; tail: string; balance: number }>;
} {
  if (!spendableBankSummaryHook) return { spendableBankBalance: 0, cards: [] };
  try {
    return spendableBankSummaryHook(accountId);
  } catch {
    return { spendableBankBalance: 0, cards: [] };
  }
}

export function registerSubCardFallbackPayHook(fn: SubCardFallbackPayFn): void {
  subCardFallbackPayHook = fn;
}

export function tryPayBySubCardFallback(params: {
  actorAccountId: string;
  amount: number;
  title: string;
  category?: string;
  giftName?: string;
  subCardOwnerAccountId?: string;
  subCardId?: string;
  activeUserAccountId?: string;
  preferActiveChoice?: boolean;
}): {
  ok: boolean;
  error?: string;
  entry?: AccountLedgerEntry;
  cashAfter?: number;
} {
  if (!subCardFallbackPayHook || params.amount <= 0) {
    return { ok: false, error: "无可用副卡。" };
  }
  try {
    return subCardFallbackPayHook(params);
  } catch {
    return { ok: false, error: "副卡支付异常。" };
  }
}

export function registerSubCardMonthlyStatementHook(fn: SubCardMonthlyStatementHookFn): void {
  subCardMonthlyStatementHook = fn;
}

export function triggerSubCardMonthlyStatement(params: {
  ownerStorageAccountId: string;
  month: string;
  hot: AccountHotState;
}): void {
  if (!subCardMonthlyStatementHook) return;
  try {
    void Promise.resolve(subCardMonthlyStatementHook(params)).catch(() => undefined);
  } catch {
    // ignore
  }
}

export function registerSubCardCharacterSmsHook(fn: SubCardCharacterSmsHookFn): void {
  subCardCharacterSmsHook = fn;
}

export function triggerSubCardCharacterSms(params: {
  accountId: string;
  eventDedupKey: string;
  senderName?: string;
  text: string;
  dateIso?: string;
}): void {
  if (!subCardCharacterSmsHook) return;
  try {
    void Promise.resolve(subCardCharacterSmsHook(params)).catch(() => undefined);
  } catch {
    // ignore
  }
}

export function triggerFinanceLazySettlement(accountId: string, now?: Date): void {
  if (!financeLazySettler || activeFinanceSettleIds.has(accountId)) return;
  activeFinanceSettleIds.add(accountId);
  try {
    financeLazySettler(accountId, now);
  } catch {
    // ignore finance settle failure to avoid breaking account path
  } finally {
    activeFinanceSettleIds.delete(accountId);
  }
}

export function resolveNonCashAssetValue(asset: NonCashAsset, accountId?: string): number {
  if (asset.refType && asset.refId && financeRefResolver) {
    const resolved = financeRefResolver(asset, accountId);
    if (typeof resolved === "number" && Number.isFinite(resolved) && resolved >= 0) {
      return Math.round(resolved);
    }
  }
  return toNonNegativeInt(asset.value);
}

export function computeNonCashTotal(assets: NonCashAsset[], accountId?: string): number {
  return assets.reduce((sum, item) => sum + resolveNonCashAssetValue(item, accountId), 0);
}

export function computeTotalAssets(hot: Pick<AccountHotState, "cash" | "nonCash"> & { id?: string }): number {
  const extra = hot.id && financeExtraResolver ? financeExtraResolver(hot.id).demandDeposit : 0;
  return toNonNegativeInt(hot.cash) + toNonNegativeInt(extra) + computeNonCashTotal(hot.nonCash, hot.id);
}

export function computeNetAssets(hot: Pick<AccountHotState, "cash" | "nonCash"> & { id?: string }): {
  totalAssets: number;
  demandDeposit: number;
  liabilities: number;
  netAssets: number;
} {
  const extra = hot.id && financeExtraResolver
    ? financeExtraResolver(hot.id)
    : { demandDeposit: 0, liabilities: 0 };
  const totalAssets = toNonNegativeInt(hot.cash) + toNonNegativeInt(extra.demandDeposit) + computeNonCashTotal(hot.nonCash, hot.id);
  const liabilities = toNonNegativeInt(extra.liabilities);
  return {
    totalAssets,
    demandDeposit: toNonNegativeInt(extra.demandDeposit),
    liabilities,
    netAssets: totalAssets - liabilities,
  };
}

export function formatCnyInt(amount: number): string {
  const safe = Math.round(Number.isFinite(amount) ? amount : 0);
  const sign = safe < 0 ? "-" : "";
  return `${sign}¥${Math.abs(safe).toLocaleString("zh-CN")}`;
}

/** 提示词用的模糊量感表述（约几百/约几万/约几百万/约上亿），不暴露死板精算数字 */
export function formatFuzzyAmount(amount: number): string {
  const n = Math.max(0, Math.round(amount));
  if (n < 100) return "几十元";
  if (n < 1000) return `约${Math.round(n / 100)}百`;
  if (n < 10_000) return `约${Math.max(1, Math.round(n / 1000))}千`;
  if (n < 100_000) return `约${Math.max(1, Math.round(n / 10_000))}万`;
  if (n < 1_000_000) return `约${Math.round(n / 10_000)}万`;
  if (n < 10_000_000) return `约${Math.max(1, Math.round(n / 1_000_000))}百万`;
  if (n < 100_000_000) return `约${Math.max(1, Math.round(n / 10_000_000))}千万`;
  const yi = n / 100_000_000;
  return yi >= 10 ? `约${Math.round(yi)}亿` : `约${yi.toFixed(1).replace(/\.0$/, "")}亿`;
}

// ── 热数据裁剪与 8KB 体积守卫 ─────────────────────────────

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return str.length * 2;
}

function compactLedgerEntry(entry: AccountLedgerEntry): AccountLedgerEntry {
  return {
    id: entry.id.slice(0, 24),
    t: entry.t,
    d: entry.d === "in" ? "in" : "out",
    a: Math.max(0, Math.round(entry.a)),
    c: (entry.c || "日常").slice(0, 12),
    n: (entry.n || "流水").slice(0, 28),
    ...(entry.src ? { src: entry.src } : {}),
    ...(entry.card ? { card: entry.card.slice(0, 16) } : {}),
    ...(entry.bankCardId ? { bankCardId: entry.bankCardId.slice(0, 32) } : {}),
    ...(typeof entry.bal === "number" && Number.isFinite(entry.bal) ? { bal: Math.max(0, Math.round(entry.bal)) } : {}),
    ...(entry.subCardDirection ? { subCardDirection: entry.subCardDirection } : {}),
    ...(entry.txId ? { txId: entry.txId.slice(0, 24) } : {}),
    ...(entry.gift ? { gift: entry.gift.slice(0, 20) } : {}),
    ...(entry.cp ? { cp: entry.cp.slice(0, 40) } : {}),
    ...(entry.participantIds?.length ? { participantIds: entry.participantIds.slice(0, 4) } : {}),
  };
}

function trimHotStateToBudget(state: AccountHotState): AccountHotState {
  const nowMs = Date.now();
  const sevenDaysMs = 7 * 86_400_000;
  const keepRecentResolved = <T extends { status: string; resolvedAt?: string; createdAt: string }>(list: T[], limit: number): T[] => {
    // 严格保护全部 status==="pending" 的在途交易不被裁掉，避免超 12 笔待领时丢失 24h 退回凭据
    const active = list.filter(item => item.status === "pending");
    const resolvedCap = Math.max(0, limit - active.length);
    const resolved = resolvedCap > 0
      ? list
          .filter(item => item.status !== "pending")
          .filter(item => {
            const ts = Date.parse(item.resolvedAt || item.createdAt || "");
            return !Number.isFinite(ts) || nowMs - ts <= sevenDaysMs;
          })
          .slice(0, resolvedCap)
      : [];
    return [...active, ...resolved];
  };

  // 保护金融引用项不被实体资产 8 项上限挤掉（实体最多 8 项，引用项单独保留最多 8 项）
  const physicalNonCash = state.nonCash.filter(item => !item.refType).slice(0, ACCOUNT_MAX_NON_CASH);
  const refNonCash = state.nonCash.filter(item => Boolean(item.refType)).slice(0, 8);
  const preservedNonCash = [...physicalNonCash, ...refNonCash];

  let trimmed: AccountHotState = {
    ...state,
    cash: toNonNegativeInt(state.cash),
    nonCash: preservedNonCash.map(item => ({
      id: item.id.slice(0, 22),
      name: item.name.slice(0, 24),
      kind: item.kind,
      // 引用项不冗余存估值数字（存 0，读取时由金融系统实时计算）
      value: item.refType && item.refId ? 0 : toNonNegativeInt(item.value),
      ...(item.refType ? { refType: item.refType } : {}),
      ...(item.refId ? { refId: item.refId.slice(0, 24) } : {}),
      ...(item.pledgedByContractId ? { pledgedByContractId: item.pledgedByContractId.slice(0, 24) } : {}),
    })),
    ledger: state.ledger.slice(0, ACCOUNT_MAX_LEDGER).map(compactLedgerEntry),
    monthlySummaries: state.monthlySummaries.slice(0, ACCOUNT_MAX_MONTHLY_SUMMARIES).map(m => ({
      ...m,
      topCategories: m.topCategories.slice(0, 3),
      ...(m.aiComment ? { aiComment: m.aiComment.slice(0, 180) } : {}),
    })),
    subCards: [
      ...state.subCards.filter(c => c.status !== "revoked" && c.status !== "expired").slice(0, 8),
      ...state.subCards.filter(c => c.status === "revoked" || c.status === "expired").slice(0, 6),
    ],
    subCardProposals: keepRecentResolved(state.subCardProposals, 6),
    pendingTxs: keepRecentResolved(state.pendingTxs, 12),
    paymentRequests: keepRecentResolved(state.paymentRequests, 8),
    accessLogs: state.accessLogs.slice(0, ACCOUNT_MAX_ACCESS_LOGS),
    alerts: state.alerts.slice(0, 5),
  };

  // 硬性 8KB 体积守卫：极端情况下逐步缩短流水条数直到 ≤ 8KB
  let serialized = JSON.stringify(trimmed);
  if (utf8ByteLength(serialized) > ACCOUNT_HOT_TARGET_BYTES) {
    let cap = trimmed.ledger.length;
    while (cap > 15 && utf8ByteLength(serialized) > ACCOUNT_HOT_TARGET_BYTES) {
      cap = Math.max(15, cap - 5);
      trimmed = { ...trimmed, ledger: trimmed.ledger.slice(0, cap) };
      serialized = JSON.stringify(trimmed);
    }
    if (utf8ByteLength(serialized) > ACCOUNT_HOT_TARGET_BYTES && trimmed.monthlySummaries.length > 3) {
      trimmed = {
        ...trimmed,
        monthlySummaries: trimmed.monthlySummaries.map((m, idx) => idx >= 2 ? { ...m, aiComment: undefined } : m),
      };
    }
  }
  return trimmed;
}

// ── 事件通知 ─────────────────────────────

export function emitAccountUpdated(accountId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(ACCOUNT_UPDATED_EVENT, { detail: { accountId } }));
}

export function emitAccountNotice(detail: AccountNoticeDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(ACCOUNT_NOTICE_EVENT, { detail }));
}

export function emitSubCardActivityBanner(detail: SubCardActivityBannerDetail): void {
  if (typeof window === "undefined") return;
  if (!detail.ownerAccountId || !detail.body?.trim()) return;
  window.dispatchEvent(new CustomEvent(ACCOUNT_SUBCARD_BANNER_EVENT, { detail }));
}

export function emitCardDeclinedEvent(detail: {
  ownerAccountId: string;
  ownerName: string;
  cardId: string;
  holderId: string;
  holderName: string;
  amount: number;
  reason: string;
  title: string;
}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(ACCOUNT_CARD_DECLINED_EVENT, { detail }));
  emitAccountNotice({
    accountId: detail.ownerAccountId,
    title: "副卡交易被拒",
    message: `${detail.holderName}的副卡消费 ${formatCnyInt(detail.amount)}（${detail.title}）失败：${detail.reason}`,
    kind: "card_declined",
  });
}

// ── 阶段 B 账户别名映射（旧固定 "user" 账户永久锁定到「升级时的默认绑定用户」，之后改全局默认用户不带走旧余额） ──

export const LEGACY_USER_ACCOUNT_OWNER_KEY = "ai_phone_legacy_user_account_owner_v1";
const LEGACY_USER_ACCOUNT_RETIRED = "__retired__";
registerKvMigration(LEGACY_USER_ACCOUNT_OWNER_KEY);

let cachedLockedLegacyUserOwnerId: string | null | undefined;

/**
 * 内部读取旧固定 "user" 存储键的锁定归属 ID（仅当该锁定用户仍然存在于身份列表且未退役时有效）。
 * 删除旧默认用户后该锁置为 "__retired__"，从而绝不把其他已有独立账户的自定义用户错映射回 "acct:user"。
 */
export function getLockedLegacyAccountAliasOwnerId(): string | null {
  if (typeof window === "undefined") return null;
  const identities = loadUserIdentities();
  const validIds = new Set(identities.map(item => item.id));

  if (cachedLockedLegacyUserOwnerId === LEGACY_USER_ACCOUNT_RETIRED) return null;
  if (cachedLockedLegacyUserOwnerId && validIds.has(cachedLockedLegacyUserOwnerId)) {
    return cachedLockedLegacyUserOwnerId;
  }

  const persisted = kvGet(LEGACY_USER_ACCOUNT_OWNER_KEY)?.trim();
  if (persisted === LEGACY_USER_ACCOUNT_RETIRED) {
    cachedLockedLegacyUserOwnerId = LEGACY_USER_ACCOUNT_RETIRED;
    return null;
  }
  if (persisted) {
    if (validIds.has(persisted)) {
      cachedLockedLegacyUserOwnerId = persisted;
      return persisted;
    }
    // 持久化锁指向的用户已被删除：自动退役，防止继续把已删 ID 当成有效归属
    cachedLockedLegacyUserOwnerId = LEGACY_USER_ACCOUNT_RETIRED;
    try {
      kvSet(LEGACY_USER_ACCOUNT_OWNER_KEY, LEGACY_USER_ACCOUNT_RETIRED);
    } catch {
      // ignore
    }
    return null;
  }

  if (identities.length === 0) return null;
  const boundId = loadBindingConfig().globalDefaults.userIdentityId;
  const initialOwnerId = (boundId && validIds.has(boundId))
    ? boundId
    : (identities[0]?.id ?? null);

  if (initialOwnerId) {
    cachedLockedLegacyUserOwnerId = initialOwnerId;
    try {
      kvSet(LEGACY_USER_ACCOUNT_OWNER_KEY, initialOwnerId);
    } catch {
      // ignore storage write failure; in-memory lock still protects current session
    }
  }
  return initialOwnerId;
}

/** 安全删除旧默认用户时调用：退役旧固定 "user" 账户别名锁，防止后续把其他独立用户错映射回 acct:user。 */
export function retireLegacyUserAccountOwner(deletedIdentityId: string): void {
  if (typeof window === "undefined") return;
  const persisted = kvGet(LEGACY_USER_ACCOUNT_OWNER_KEY)?.trim();
  if (persisted === deletedIdentityId || cachedLockedLegacyUserOwnerId === deletedIdentityId) {
    cachedLockedLegacyUserOwnerId = LEGACY_USER_ACCOUNT_RETIRED;
    try {
      kvSet(LEGACY_USER_ACCOUNT_OWNER_KEY, LEGACY_USER_ACCOUNT_RETIRED);
    } catch {
      // ignore
    }
  }
}

/**
 * 获取旧固定 "user" 账户别名所绑定的用户裸 ID（全局唯一权威解析函数）：
 * - 若旧默认用户尚未删除，锁定返回升级时绑定的用户 ID（修改全局默认用户不会带走旧 "user" 余额）；
 * - 若旧默认用户已安全删除（锁已退役），动态回退到当前现存首位有效用户，绝不返回已删除的幽灵 ID。
 */
export function getDefaultBoundUserIdForAccountAlias(): string | null {
  if (typeof window === "undefined") return null;
  const locked = getLockedLegacyAccountAliasOwnerId();
  if (locked) return locked;
  const identities = loadUserIdentities();
  return identities[0]?.id ?? null;
}

/**
 * 阶段 B 期间的存储账户 ID 归一：
 * - 若传入的账户是「升级时锁定且仍存活的默认绑定用户」的 "user:<lockedId>"，映射回旧固定键 "user"，
 *   确保现有余额/流水/密码原样延续且后续切换全局默认用户不会带走旧余额；
 * - 旧默认用户删除退役后，所有现存自定义用户稳定保持各自独立键 "user:<otherId>"；角色保持 "char:<id>"。
 */
export function resolveStorageAccountId(accountId: string): string {
  const parsed = parseAccountId(accountId);
  if (parsed.kind !== "user") return accountId;
  if (parsed.isLegacyUser || !parsed.userId) return USER_ACCOUNT_ID;
  const lockedLegacyOwnerId = getLockedLegacyAccountAliasOwnerId();
  if (lockedLegacyOwnerId && parsed.userId === lockedLegacyOwnerId) {
    return USER_ACCOUNT_ID;
  }
  return `user:${parsed.userId}`;
}

/** 根据用户裸 ID 或实体 ID 解析其阶段 B 生效的存储账户 ID（默认用户返回 "user"，其他用户返回 "user:<id>"）。 */
export function resolveEffectiveUserAccountId(userIdOrEntity?: string | null): string {
  const clean = typeof userIdOrEntity === "string" ? userIdOrEntity.trim() : "";
  if (!clean || clean === USER_ACCOUNT_ID) return USER_ACCOUNT_ID;
  const normalized = clean.startsWith("user:") ? clean : `user:${clean}`;
  return resolveStorageAccountId(normalized);
}

// ── 读写 API（热数据 600ms 防抖，冷数据即时写） ─────────────────────────────

export function loadAccountHot(accountId: string): AccountHotState | null {
  const storageId = resolveStorageAccountId(accountId);
  const cached = hotCache.get(storageId);
  if (cached) return cached;
  if (typeof window === "undefined") return null;
  const raw = kvGet(ACCOUNT_HOT_PREFIX + storageId);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AccountHotState;
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") return null;
    hotCache.set(storageId, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function saveAccountHot(state: AccountHotState, options?: { immediate?: boolean }): AccountHotState {
  const storageId = resolveStorageAccountId(state.id);
  const normalized = trimHotStateToBudget({
    ...state,
    id: storageId,
    updatedAt: new Date().toISOString(),
  });
  hotCache.set(normalized.id, normalized);
  const serialized = JSON.stringify(normalized);
  const key = ACCOUNT_HOT_PREFIX + normalized.id;

  if (typeof window !== "undefined") {
    if (options?.immediate) {
      const existingTimer = pendingHotTimers.get(normalized.id);
      if (existingTimer) {
        clearTimeout(existingTimer);
        pendingHotTimers.delete(normalized.id);
      }
      pendingHotWrites.delete(normalized.id);
      kvSet(key, serialized);
    } else {
      pendingHotWrites.set(normalized.id, serialized);
      const existingTimer = pendingHotTimers.get(normalized.id);
      if (existingTimer) clearTimeout(existingTimer);
      const timer = setTimeout(() => {
        pendingHotTimers.delete(normalized.id);
        const latest = pendingHotWrites.get(normalized.id);
        pendingHotWrites.delete(normalized.id);
        if (latest !== undefined) {
          kvSet(key, latest);
        }
      }, WRITE_DEBOUNCE_MS);
      pendingHotTimers.set(normalized.id, timer);
    }
    emitAccountUpdated(normalized.id);
  }
  return normalized;
}

export function flushAccountStorage(accountId?: string): void {
  if (typeof window === "undefined") return;
  const ids = accountId ? [resolveStorageAccountId(accountId)] : Array.from(pendingHotWrites.keys());
  for (const id of ids) {
    const timer = pendingHotTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      pendingHotTimers.delete(id);
    }
    const payload = pendingHotWrites.get(id);
    pendingHotWrites.delete(id);
    if (payload !== undefined) {
      kvSet(ACCOUNT_HOT_PREFIX + id, payload);
    }
  }
}

export function loadAccountProfileCold(accountId: string): AccountProfileCold | null {
  const storageId = resolveStorageAccountId(accountId);
  const cached = coldCache.get(storageId);
  if (cached) return cached;
  if (typeof window === "undefined") return null;
  const raw = kvGet(ACCOUNT_COLD_PREFIX + storageId);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AccountProfileCold;
    if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") return null;
    coldCache.set(storageId, parsed);
    return parsed;
  } catch {
    return null;
  }
}

/** 冷数据只在创建与编辑画像/密码时写入 */
export function saveAccountProfileCold(profile: AccountProfileCold): AccountProfileCold {
  const storageId = resolveStorageAccountId(profile.id);
  const next: AccountProfileCold = {
    ...profile,
    id: storageId,
    nonCash: profile.nonCash.slice(0, ACCOUNT_MAX_NON_CASH),
    updatedAt: new Date().toISOString(),
  };
  coldCache.set(next.id, next);
  if (typeof window !== "undefined") {
    kvSet(ACCOUNT_COLD_PREFIX + next.id, JSON.stringify(next));
    emitAccountUpdated(next.id);
  }
  return next;
}

export function deleteAccountData(accountId: string): void {
  const storageId = resolveStorageAccountId(accountId);
  hotCache.delete(storageId);
  coldCache.delete(storageId);
  const timer = pendingHotTimers.get(storageId);
  if (timer) {
    clearTimeout(timer);
    pendingHotTimers.delete(storageId);
  }
  pendingHotWrites.delete(storageId);
  if (typeof window !== "undefined") {
    kvRemove(ACCOUNT_HOT_PREFIX + storageId);
    kvRemove(ACCOUNT_COLD_PREFIX + storageId);
    emitAccountUpdated(storageId);
  }
}

export function listAllAccountIds(): string[] {
  const ids = new Set<string>(hotCache.keys());
  if (typeof window !== "undefined") {
    for (const key of kvKeysWithPrefix(ACCOUNT_HOT_PREFIX)) {
      ids.add(key.slice(ACCOUNT_HOT_PREFIX.length));
    }
  }
  return Array.from(ids);
}

/** 返回该账户热数据当前 UTF-8 字节数（自测 8KB 红线用） */
export function getAccountHotBytes(accountId: string): number {
  const hot = loadAccountHot(accountId);
  if (!hot) return 0;
  return utf8ByteLength(JSON.stringify(hot));
}

/** 从旧版钱包存储读取一次性平滑迁移的 user 余额（不破坏旧数据，仅首次建 user 账户时参考） */
export function readLegacyWalletCashForMigration(): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = kvGet("ai_phone_wallet_state_v1");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { balance?: number; cards?: Array<{ balance?: number }> };
    const cash = typeof parsed.balance === "number" && Number.isFinite(parsed.balance) ? parsed.balance : 0;
    const cardSum = Array.isArray(parsed.cards)
      ? parsed.cards.reduce((s, c) => s + (typeof c?.balance === "number" && Number.isFinite(c.balance) ? c.balance : 0), 0)
      : 0;
    const total = Math.round(cash + cardSum);
    return total > 0 ? total : null;
  } catch {
    return null;
  }
}
