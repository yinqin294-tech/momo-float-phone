"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownLeft,
  ArrowUpRight,
  BarChart3,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Gift,
  KeyRound,
  Landmark,
  Loader2,
  Lock,
  Send,
  Settings,
  Sparkles,
  Utensils,
  Wallet,
} from "lucide-react";

import {
  ACCOUNT_UPDATED_EVENT,
  computeNetAssets,
  computeNonCashTotal,
  computeTotalAssets,
  formatCnyInt,
  loadAccountProfileCold,
} from "@/lib/account-storage";
import {
  SPENDING_PERSONALITY_LABELS,
  buildDefaultSpendingProfile,
  generateAccountProfileWithAI,
  generateSpendingProfileWithAI,
  updateSpendingProfileManually,
} from "@/lib/account-profile-engine";
import { FINANCE_UPDATED_EVENT, isPrivateStashCard, loadAccountFinanceHot } from "@/lib/finance-storage";
import { settleFinanceLazily } from "@/lib/finance-bank-engine";
import {
  getMealSlotLabel,
  payMealManually,
  payOverdueBill,
  settleAccountLazily,
} from "@/lib/account-settlement";
import { settleAllExpiredPendingMoney } from "@/lib/money-expiry-settlement";
import {
  acceptUnifiedTx,
  declineUnifiedTx,
  getAccountAccessStatus,
  isSubCardInactive,
  listSubCardsHeldBy,
  lockAccountNow,
  respondToPaymentRequest,
  respondToSubCardProposal,
  verifyAccountPassword,
} from "@/lib/account-transactions";
import {
  USER_ACCOUNT_ID,
  type AccountHotState,
  type MealSlot,
  type MealTier,
} from "@/lib/account-types";
import {
  AccountSettingsAndProfileModal,
  MonthlySummaryModal,
  NonCashAssetsModal,
  QuickMoneyActionModal,
  SubCardsModal,
} from "./account-wallet-modals";

const LEDGER_PAGE_SIZE = 20;
const MEAL_SLOTS: MealSlot[] = ["breakfast", "lunch", "dinner"];

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "刚刚";
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export type RealAccountWalletViewProps = {
  accountId: string;
  /** 角色账户（含查手机资产页）为只读模式：不可替角色发红包/转账/消费，但允许查账、看月结、设置画像/密码 */
  readOnly?: boolean;
  /** 是否处于角色反查手机查看模式（反查模式下即使用户开启了本人免密也必须输密码） */
  isReverseInspection?: boolean;
  /** 是否在顶部展示切换查看他人钱包的插槽 */
  topHeaderExtra?: React.ReactNode;
  /** 反查手机内点击金融中心入口时的路由回调（不传则走全局 open-app 事件） */
  onOpenFinance?: () => void;
  /** 顶部资产卡下方的附加互动插槽（如反查模式下角色主动向用户转账） */
  extraActionSlot?: React.ReactNode;
};

export function RealAccountWalletView({
  accountId,
  readOnly = false,
  isReverseInspection = false,
  topHeaderExtra,
  onOpenFinance,
  extraActionSlot,
}: RealAccountWalletViewProps) {
  const [hot, setHot] = useState<AccountHotState>(() => settleAccountLazily(accountId));
  const [access, setAccess] = useState(() =>
    getAccountAccessStatus(accountId, Date.now(), { isReverseInspection }),
  );
  const [reverseSessionUnlocked, setReverseSessionUnlocked] = useState(false);
  const [pwdInput, setPwdInput] = useState("");
  const [pwdError, setPwdError] = useState<string | null>(null);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [toast, setToast] = useState<string | null>(null);
  const [autoGenerating, setAutoGenerating] = useState(false);
  const [autoGenError, setAutoGenError] = useState<string | null>(null);
  const autoGenAttemptedRef = useRef<Set<string>>(new Set());

  const [showNonCash, setShowNonCash] = useState(false);
  const [generatingSpending, setGeneratingSpending] = useState(false);
  const [spendingVersion, setSpendingVersion] = useState(0);
  const [quickModal, setQuickModal] = useState<"transfer" | "red_packet" | "gift" | null>(null);
  const [showSubCards, setShowSubCards] = useState(false);
  const [showMonthly, setShowMonthly] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const flashToast = useCallback((msg?: string) => {
    if (!msg) return;
    setToast(msg);
    setTimeout(() => {
      setToast(curr => (curr === msg ? null : curr));
    }, 2600);
  }, []);

  const refreshState = useCallback(() => {
    settleAllExpiredPendingMoney();
    settleFinanceLazily(accountId);
    setHot(settleAccountLazily(accountId));
    setAccess(getAccountAccessStatus(accountId, Date.now(), { isReverseInspection }));
  }, [accountId, isReverseInspection]);

  const runInitialCharacterProfileGeneration = useCallback(async () => {
    if (!accountId.startsWith("char:")) return;
    setAutoGenerating(true);
    setAutoGenError(null);
    const res = await generateAccountProfileWithAI(accountId, { resetCashToProfile: true });
    setAutoGenerating(false);
    if (!res.ok && res.error) {
      setAutoGenError(res.error);
    }
    refreshState();
  }, [accountId, refreshState]);

  // 角色账户首次点入（画像还是 default 未经 AI 生成）：先自动结合人设与记忆调 API 生成内容与密码，生成完后立即上锁
  useEffect(() => {
    if (!accountId.startsWith("char:")) return;
    const cold = loadAccountProfileCold(accountId);
    if (cold && cold.generatedBy !== "default") return;
    if (autoGenAttemptedRef.current.has(accountId)) return;
    autoGenAttemptedRef.current.add(accountId);
    void runInitialCharacterProfileGeneration();
  }, [accountId, runInitialCharacterProfileGeneration]);

  useEffect(() => {
    setLedgerPage(1);
    setPwdInput("");
    setPwdError(null);
    setReverseSessionUnlocked(false);
    refreshState();
  }, [accountId, isReverseInspection, refreshState]);

  useEffect(() => {
    const onUpdated = (e: Event) => {
      const detail = (e as CustomEvent<{ accountId?: string }>).detail;
      if (!detail?.accountId || detail.accountId === accountId || detail.accountId === USER_ACCOUNT_ID) {
        refreshState();
      }
    };
    window.addEventListener(ACCOUNT_UPDATED_EVENT, onUpdated);
    window.addEventListener(FINANCE_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(ACCOUNT_UPDATED_EVENT, onUpdated);
      window.removeEventListener(FINANCE_UPDATED_EVENT, onUpdated);
    };
  }, [accountId, refreshState]);

  const coldProfile = useMemo(() => loadAccountProfileCold(accountId), [accountId, hot.updatedAt]);
  const finHot = useMemo(() => loadAccountFinanceHot(accountId), [accountId, hot.updatedAt]);
  const visibleBankCards = useMemo(
    () =>
      isReverseInspection
        ? finHot.bankCards.filter(card => !isPrivateStashCard(card) || Boolean(card.discovered))
        : finHot.bankCards,
    [finHot.bankCards, isReverseInspection],
  );
  const hiddenStashDemand = useMemo(
    () =>
      isReverseInspection
        ? finHot.bankCards
            .filter(card => isPrivateStashCard(card) && !card.discovered)
            .reduce((sum, card) => sum + Math.max(0, Math.round(card.demandBalance || 0)), 0)
        : 0,
    [finHot.bankCards, isReverseInspection],
  );
  const totalAssets = useMemo(
    () => Math.max(0, computeTotalAssets(hot) - hiddenStashDemand),
    [hot, hiddenStashDemand],
  );
  const netAssetsInfo = useMemo(() => {
    const raw = computeNetAssets(hot);
    if (!hiddenStashDemand) return raw;
    const demandDeposit = Math.max(0, raw.demandDeposit - hiddenStashDemand);
    const adjTotal = Math.max(0, raw.totalAssets - hiddenStashDemand);
    return {
      totalAssets: adjTotal,
      demandDeposit,
      liabilities: raw.liabilities,
      netAssets: adjTotal - raw.liabilities,
    };
  }, [hot, hiddenStashDemand]);
  const nonCashTotal = useMemo(() => computeNonCashTotal(hot.nonCash, hot.id), [hot.nonCash, hot.id]);
  const activeIssuedSubCards = useMemo(
    () => hot.subCards.filter(card => !isSubCardInactive(card)),
    [hot.subCards],
  );
  const heldSubCards = useMemo(
    () => listSubCardsHeldBy(hot.ownerKind === "user" ? hot.id : hot.id.replace(/^char:/, "")),
    [hot.id, hot.ownerKind, hot.updatedAt],
  );

  const overdueItems = useMemo(
    () => hot.itemStates.filter(s => s.overdueAmount > 0),
    [hot.itemStates],
  );
  const pendingIncomingTxs = useMemo(
    () => hot.pendingTxs.filter(tx => tx.status === "pending" && tx.toAccountId === hot.id),
    [hot.id, hot.pendingTxs],
  );
  const pendingPaymentReqs = useMemo(
    () => hot.paymentRequests.filter(r => r.status === "pending"),
    [hot.paymentRequests],
  );
  const pendingSubCardProps = useMemo(
    () => hot.subCardProposals.filter(p => p.status === "pending"),
    [hot.subCardProposals],
  );

  const hasTodos =
    overdueItems.length > 0 ||
    pendingIncomingTxs.length > 0 ||
    pendingPaymentReqs.length > 0 ||
    pendingSubCardProps.length > 0 ||
    hot.alerts.length > 0;

  const totalPages = Math.max(1, Math.ceil(hot.ledger.length / LEDGER_PAGE_SIZE));
  const safePage = Math.min(ledgerPage, totalPages);
  const pageLedger = useMemo(() => {
    const start = (safePage - 1) * LEDGER_PAGE_SIZE;
    return hot.ledger.slice(start, start + LEDGER_PAGE_SIZE);
  }, [hot.ledger, safePage]);

  function handleUnlockSubmit(e: React.FormEvent) {
    e.preventDefault();
    const res = verifyAccountPassword(accountId, pwdInput, isReverseInspection ? "查手机访客" : "用户");
    setAccess(res.status);
    if (!res.ok) {
      setPwdError(res.error || "密码错误");
      setPwdInput("");
      return;
    }
    if (isReverseInspection) {
      setReverseSessionUnlocked(true);
    }
    setPwdError(null);
    setPwdInput("");
    refreshState();
  }

  function handleMealPay(slot: MealSlot, tier: MealTier) {
    const res = payMealManually(hot.id, slot, tier);
    refreshState();
    if (!res.ok) {
      flashToast(res.error || "用餐扣款失败");
      return;
    }
    flashToast(`${getMealSlotLabel(slot)}已支付 ${formatCnyInt(res.entry?.a || 0)}`);
  }

  // ── 角色首次进入钱包：先自动调用独立 API 根据人设与记忆生成真实财务画像与密码，生成完毕后立即触发密码锁 ──
  if (accountId.startsWith("char:") && (autoGenerating || (coldProfile?.generatedBy === "default" && autoGenError))) {
    return (
      <div className="h-full p-4 flex flex-col gap-4 overflow-hidden">
        {topHeaderExtra}
        <div className="rounded-3xl bg-[var(--c-card)] p-6 flex flex-col items-center text-center gap-4 border border-[var(--c-card-border)]">
          <div
            className="w-14 h-14 rounded-2xl flex items-center justify-center"
            style={{ background: "color-mix(in srgb, var(--c-icon-active) 12%, var(--c-card))", color: "var(--c-icon-active)" }}
          >
            {autoGenerating ? <Loader2 size={26} className="animate-spin" /> : <Sparkles size={26} />}
          </div>
          <div>
            <div className="ts-16 font-bold text-[var(--c-text-title)]">
              {autoGenerating ? `正在生成${hot.ownerName}的真实财务档案…` : "财务档案自动生成未完成"}
            </div>
            <div className="ts-12 text-[var(--c-text)] opacity-65 mt-1 leading-relaxed">
              {autoGenerating
                ? "正在结合角色人设与历史记忆生成资产、银行卡与安全密码，生成完成后将立即加密上锁。"
                : autoGenError || "请检查金融独立 API 或聊天 API 设置后重试。"}
            </div>
          </div>
          {!autoGenerating ? (
            <button
              type="button"
              onClick={() => void runInitialCharacterProfileGeneration()}
              className="px-4 py-2 rounded-2xl ts-13 font-bold text-white"
              style={{ background: "var(--c-icon-active)" }}
            >
              重新生成并加密
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  // ── 密码锁定门禁视图（查角色钱包 / 开启密码的用户钱包均生效） ─────────────────────────────
  const effectiveUnlocked = isReverseInspection
    ? (!access.requiresPassword || (reverseSessionUnlocked && !access.isLocked && Boolean(hot.unlockedUntil)))
    : access.isUnlocked;
  if (access.requiresPassword && !effectiveUnlocked) {
    const lockMins = Math.max(1, Math.ceil(access.lockRemainingSec / 60));
    return (
      <div className="h-full p-4 flex flex-col gap-4 overflow-hidden">
        {topHeaderExtra}
        <div className="rounded-3xl bg-[var(--c-card)] p-6 flex flex-col items-center text-center gap-4 border border-[var(--c-card-border)]">
          <div
            className="w-14 h-14 rounded-2xl flex items-center justify-center"
            style={{ background: "color-mix(in srgb, var(--c-icon-active) 12%, var(--c-card))", color: "var(--c-icon-active)" }}
          >
            <Lock size={26} />
          </div>
          <div>
            <div className="ts-16 font-bold text-[var(--c-text-title)]">
              {hot.ownerName}的钱包已加密
            </div>
            <div className="ts-12 text-[var(--c-text)] opacity-65 mt-1">
              {access.isLocked
                ? `连续输错密码，已暂时锁定（约 ${lockMins} 分钟后可再试）`
                : "查看资产与流水需要输入 4~6 位数字密码（线索可在聊天中向对方打听）"}
            </div>
          </div>

          {!access.isLocked ? (
            <form onSubmit={handleUnlockSubmit} className="w-full max-w-[260px] flex flex-col gap-3">
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={pwdInput}
                onChange={e => setPwdInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="输入钱包密码"
                className="w-full text-center tracking-[0.35em] ts-18 font-bold rounded-2xl px-4 py-3 bg-[var(--c-input)] text-[var(--c-text-title)] outline-none border border-[var(--c-card-border)]"
              />
              {pwdError ? <div className="ts-12 text-[var(--c-danger)]">{pwdError}</div> : null}
              <div className="ts-11 text-[var(--c-text)] opacity-55">
                已错 {access.failedAttempts} / {access.maxAttempts} 次 · 连错 3 次将锁定并留下查账记录
              </div>
              <button
                type="submit"
                disabled={pwdInput.length < 4}
                className="w-full min-h-[42px] rounded-2xl ts-14 font-bold text-white flex items-center justify-center gap-1.5 disabled:opacity-45"
                style={{ background: "var(--c-icon-active)" }}
              >
                <KeyRound size={16} />
                解锁查看
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={refreshState}
              className="px-4 py-2 rounded-xl ts-12 font-semibold bg-[var(--c-input)] text-[var(--c-text-title)]"
            >
              刷新锁定状态
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      data-rp-scroll="wallet"
      className="h-full overflow-y-auto relative"
      style={{ paddingBottom: "calc(20px + env(safe-area-inset-bottom, 0px))" }}
    >
      {/* ── 上半部分卡片区（随整体页面自然滑动，避免拥挤） ── */}
      <div className="px-4 pt-3 pb-3 flex flex-col gap-2.5">
        {topHeaderExtra}

        {toast ? (
          <div
            className="rounded-2xl px-3.5 py-2 ts-12 font-semibold text-white text-center"
            style={{ background: "var(--c-icon-active)" }}
          >
            {toast}
          </div>
        ) : null}

        {/* ── 顶部资产卡片（纯真实现金 + 总资产入口，无旧银行卡/无充值入口） ── */}
        <section
          className="rounded-3xl p-4 flex flex-col gap-3 border"
          style={{
            background: "linear-gradient(145deg, color-mix(in srgb, var(--c-icon-active) 14%, var(--c-card)), var(--c-card))",
            borderColor: "var(--c-card-border)",
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="ts-12 font-semibold text-[var(--c-text)] opacity-70">
                  {hot.ownerName} · 可用现金
                </span>
                <span className="ts-10 px-2 py-0.5 rounded-full bg-[var(--c-input)] text-[var(--c-text-title)] font-semibold">
                  {hot.tierLabel || "常规"}
                </span>
                {readOnly ? (
                  <span className="ts-10 px-2 py-0.5 rounded-full bg-[var(--c-input)] opacity-75">
                    只读查看
                  </span>
                ) : null}
              </div>
              <div className="ts-28 font-bold text-[var(--c-text-title)] mt-1 tracking-tight">
                {formatCnyInt(hot.cash)}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {access.requiresPassword && access.isUnlocked ? (
                <button
                  type="button"
                  onClick={() => {
                    lockAccountNow(accountId);
                    refreshState();
                  }}
                  className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-input)] text-[var(--c-text-title)]"
                  title="立即重新上锁"
                  aria-label="立即重新上锁"
                >
                  <Lock size={14} />
                </button>
              ) : null}
              <button
                type="button"
                data-rp-target="open:finance"
                onClick={() => {
                  if (onOpenFinance) {
                    onOpenFinance();
                    return;
                  }
                  window.dispatchEvent(
                    new CustomEvent("open-app", {
                      detail: { appId: "finance", accountId: hot.id, tab: "bank" },
                    }),
                  );
                }}
                className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-input)] text-[var(--c-icon-active)]"
                title="打开金融中心（银行/借条/股市/公司）"
                aria-label="打开金融中心"
              >
                <Landmark size={15} />
              </button>
              <button
                type="button"
                onClick={() => setShowMonthly(true)}
                className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-input)] text-[var(--c-text-title)]"
                title="月度小结"
                aria-label="月度小结"
              >
                <BarChart3 size={15} />
              </button>
              {!isReverseInspection ? (
                <button
                  type="button"
                  onClick={() => setShowSettings(true)}
                  className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-input)] text-[var(--c-text-title)]"
                  title="账户设置与画像"
                  aria-label="账户设置与画像"
                >
                  <Settings size={15} />
                </button>
              ) : null}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowNonCash(true)}
            className="w-full rounded-2xl px-3 py-2 bg-[var(--c-input)] flex items-center justify-between gap-2 text-left"
          >
            <div className="min-w-0">
              <div className="ts-11 text-[var(--c-text)] opacity-65">
                净资产 {formatCnyInt(netAssetsInfo.netAssets)}
                {netAssetsInfo.demandDeposit > 0 ? ` · 活期 ${formatCnyInt(netAssetsInfo.demandDeposit)}` : ""}
                {netAssetsInfo.liabilities > 0 ? ` · 负债 ${formatCnyInt(netAssetsInfo.liabilities)}` : ""}
              </div>
              <div className="ts-13 font-bold text-[var(--c-text-title)] mt-0.5 truncate">
                总资产 {formatCnyInt(totalAssets)}
                {nonCashTotal > 0 ? (
                  <span className="ts-11 font-normal opacity-65 ml-1.5">
                    含非现金 {formatCnyInt(nonCashTotal)}（{hot.nonCash.length}项）
                  </span>
                ) : null}
              </div>
            </div>
            <ChevronRight size={16} className="opacity-50 shrink-0" />
          </button>

          {/* ── 名下银行卡资产条（联动金融中心，点击可直达该账户银行详情页） ── */}
          {visibleBankCards.length > 0 ? (
            <button
              type="button"
              data-rp-target="wallet:bank"
              onClick={() => {
                if (onOpenFinance) {
                  onOpenFinance();
                  return;
                }
                window.dispatchEvent(
                  new CustomEvent("open-app", {
                    detail: { appId: "finance", accountId: hot.id, tab: "bank" },
                  }),
                );
              }}
              className="w-full rounded-2xl px-3 py-2 bg-[var(--c-input)] flex items-center justify-between gap-2 text-left"
            >
              <div className="flex items-center gap-2 min-w-0">
                <CreditCard size={15} className="text-[var(--c-icon-active)] shrink-0" />
                <div className="min-w-0">
                  <div className="ts-12 font-semibold text-[var(--c-text-title)] truncate">
                    {visibleBankCards[0].bankName} · {visibleBankCards[0].cardNumber}
                    {visibleBankCards.length > 1 ? ` 等${visibleBankCards.length}张卡` : ""}
                  </div>
                  <div className="ts-10 opacity-65">
                    银行活期 {formatCnyInt(netAssetsInfo.demandDeposit)} · 轻触进入{isReverseInspection ? `${hot.ownerName}的金融中心` : hot.ownerKind === "user" ? "银行/存取/借条/股市" : `${hot.ownerName}的银行详情页`}
                  </div>
                </div>
              </div>
              <ChevronRight size={15} className="opacity-50 shrink-0" />
            </button>
          ) : null}

          {/* ── 消费画像卡（阶段 D：由 AI 读人设+记忆生成，联动商城大促囤货与金融习惯） ── */}
          {(() => {
            void spendingVersion;
            const cold = loadAccountProfileCold(hot.id);
            const sp = cold?.spendingProfile ?? buildDefaultSpendingProfile(hot.tierTag);
            const tendencyMap = { low: "低囤货", medium: "适度囤货", high: "爱囤货" } as const;
            return (
              <div className="w-full rounded-2xl px-3 py-2.5 bg-[var(--c-input)] flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Sparkles size={13} className="text-[var(--c-icon-active)] shrink-0" />
                    <span className="ts-12 font-bold text-[var(--c-text-title)] truncate">
                      消费画像 · {SPENDING_PERSONALITY_LABELS[sp.personality]}
                    </span>
                    <span className="ts-10 px-1.5 py-0.5 rounded-full bg-[var(--c-card)] text-[var(--c-text)] opacity-80 shrink-0">
                      {tendencyMap[sp.stockupTendency]}
                    </span>
                  </div>
                  {!isReverseInspection ? (
                    <button
                      type="button"
                      disabled={generatingSpending}
                      onClick={async () => {
                        setGeneratingSpending(true);
                        const res = await generateSpendingProfileWithAI(hot.id);
                        setGeneratingSpending(false);
                        setSpendingVersion(v => v + 1);
                        flashToast(res.ok ? `已更新消费画像：${SPENDING_PERSONALITY_LABELS[res.spendingProfile.personality]}` : res.error);
                      }}
                      className="ts-10 px-2 py-1 rounded-lg bg-[var(--c-card)] border border-[var(--c-card-border)] text-[var(--c-icon-active)] font-semibold shrink-0 flex items-center gap-1"
                    >
                      {generatingSpending ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
                      {generatingSpending ? "生成中" : "AI 生成"}
                    </button>
                  ) : null}
                </div>
                <div className="ts-11 text-[var(--c-text)] opacity-80 leading-snug">
                  {sp.summary}
                </div>
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1 flex-wrap">
                    {sp.preferredCategories.map(cat => (
                      <span key={cat} className="ts-10 px-1.5 py-0.5 rounded-md bg-[var(--c-card)] opacity-75">
                        {cat}
                      </span>
                    ))}
                  </div>
                  {!isReverseInspection ? (
                    <div className="flex items-center gap-1">
                      {(["frugal", "rational", "indulgent", "impulsive"] as const).map(p => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => {
                            updateSpendingProfileManually(hot.id, {
                              personality: p,
                              stockupTendency: p === "impulsive" ? "high" : p === "frugal" ? "low" : "medium",
                            });
                            setSpendingVersion(v => v + 1);
                            flashToast(`已切换为${SPENDING_PERSONALITY_LABELS[p]}`);
                          }}
                          className="ts-10 px-1.5 py-0.5 rounded-md border"
                          style={{
                            background: sp.personality === p ? "var(--c-icon-active)" : "var(--c-card)",
                            color: sp.personality === p ? "#fff" : "var(--c-text)",
                            borderColor: sp.personality === p ? "transparent" : "var(--c-card-border)",
                          }}
                        >
                          {SPENDING_PERSONALITY_LABELS[p].slice(0, 2)}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            );
          })()}
        </section>

        {extraActionSlot}

        {/* ── 快捷入口（仅 user 自己钱包可用） ── */}
        {!readOnly ? (
          <section className="grid grid-cols-4 gap-2">
            <button
              type="button"
              onClick={() => setQuickModal("transfer")}
              className="rounded-2xl bg-[var(--c-card)] py-2.5 px-2 flex flex-col items-center gap-1 border border-[var(--c-card-border)]"
            >
              <Send size={17} className="text-[var(--c-icon-active)]" />
              <span className="ts-12 font-semibold text-[var(--c-text-title)]">转账</span>
            </button>
            <button
              type="button"
              onClick={() => setQuickModal("red_packet")}
              className="rounded-2xl bg-[var(--c-card)] py-2.5 px-2 flex flex-col items-center gap-1 border border-[var(--c-card-border)]"
            >
              <Wallet size={17} className="text-[var(--c-danger)]" />
              <span className="ts-12 font-semibold text-[var(--c-text-title)]">发红包</span>
            </button>
            <button
              type="button"
              onClick={() => setQuickModal("gift")}
              className="rounded-2xl bg-[var(--c-card)] py-2.5 px-2 flex flex-col items-center gap-1 border border-[var(--c-card-border)]"
            >
              <Gift size={17} className="text-[var(--c-icon-active)]" />
              <span className="ts-12 font-semibold text-[var(--c-text-title)]">送礼物</span>
            </button>
            <button
              type="button"
              onClick={() => setShowSubCards(true)}
              className="rounded-2xl bg-[var(--c-card)] py-2.5 px-2 flex flex-col items-center gap-1 border border-[var(--c-card-border)]"
            >
              <CreditCard size={17} className="text-[var(--c-icon-active)]" />
              <span className="ts-12 font-semibold text-[var(--c-text-title)]">
                副卡{activeIssuedSubCards.length + heldSubCards.length > 0 ? `(${activeIssuedSubCards.length + heldSubCards.length})` : ""}
              </span>
            </button>
          </section>
        ) : (
          <section className="grid grid-cols-2 gap-2">
            <button
              type="button"
              data-rp-target="wallet:subcards"
              onClick={() => setShowSubCards(true)}
              className="rounded-2xl bg-[var(--c-card)] py-2 px-3 flex items-center justify-center gap-2 border border-[var(--c-card-border)] ts-12 font-semibold text-[var(--c-text-title)]"
            >
              <CreditCard size={15} className="text-[var(--c-icon-active)]" />
              副卡动态（{activeIssuedSubCards.length}）
            </button>
            <button
              type="button"
              data-rp-target="wallet:monthly"
              onClick={() => setShowMonthly(true)}
              className="rounded-2xl bg-[var(--c-card)] py-2 px-3 flex items-center justify-center gap-2 border border-[var(--c-card-border)] ts-12 font-semibold text-[var(--c-text-title)]"
            >
              <BarChart3 size={15} className="text-[var(--c-icon-active)]" />
              月度小结（{hot.monthlySummaries.length}）
            </button>
          </section>
        )}

        {/* ── 今日三餐（紧凑固定卡片，仅吃饭方式为 self_buy / dine_out 时显示） ── */}
        {hot.mealMode === "self_buy" || hot.mealMode === "dine_out" ? (
          <section className="rounded-2xl bg-[var(--c-card)] px-3 py-2.5 flex flex-col gap-2 border border-[var(--c-card-border)]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 ts-12 font-bold text-[var(--c-text-title)]">
                <Utensils size={14} className="text-[var(--c-icon-active)]" />
                今日三餐
              </div>
              <div className="flex items-center gap-2">
                {hot.todayMeals.missedStreak > 0 ? (
                  <span className="ts-10 px-2 py-0.5 rounded-full text-[var(--c-danger)] font-semibold bg-[var(--c-input)]">
                    连续漏餐 {hot.todayMeals.missedStreak} 顿
                  </span>
                ) : null}
                <span className="ts-10 opacity-60">
                  {hot.ownerKind === "user"
                    ? hot.settings.lazyMealMode
                      ? "懒人自动扣"
                      : "手动选档"
                    : "自动用餐"}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-1.5">
              {MEAL_SLOTS.map(slot => {
                const rec = hot.todayMeals[slot];
                const label = getMealSlotLabel(slot);
                const done = rec?.status === "paid" || rec?.status === "fed";
                return (
                  <div
                    key={slot}
                    className="rounded-xl bg-[var(--c-input)] px-2 py-1.5 flex flex-col gap-1"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="ts-12 font-semibold text-[var(--c-text-title)]">{label}</span>
                      {rec?.status === "paid" ? (
                        <span className="ts-10 text-[var(--c-success)] font-semibold">
                          {formatCnyInt(rec.amount || 0)}
                        </span>
                      ) : rec?.status === "fed" ? (
                        <span className="ts-10 text-[var(--c-success)] font-semibold">已请</span>
                      ) : rec?.status === "missed" ? (
                        <span className="ts-10 text-[var(--c-danger)] font-semibold">漏餐</span>
                      ) : (
                        <span className="ts-10 opacity-60">未吃</span>
                      )}
                    </div>

                    {!readOnly && !done ? (
                      <div className="grid grid-cols-3 gap-1">
                        {([
                          ["low", "简", hot.mealPrices.low],
                          ["mid", "常", hot.mealPrices.mid],
                          ["high", "丰", hot.mealPrices.high],
                        ] as const).map(([tier, short, price]) => (
                          <button
                            key={tier}
                            type="button"
                            onClick={() => handleMealPay(slot, tier)}
                            title={`${short} ¥${price}`}
                            className="py-0.5 rounded-md ts-10 font-semibold bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
                          >
                            {short}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* ── 待办区（逾期账单 / 待领红包转账礼物 / AI收款代付请求 / 副卡提议） ── */}
        {hasTodos ? (
          <section className="rounded-2xl bg-[var(--c-card)] px-3 py-2.5 flex flex-col gap-1.5 border border-[var(--c-card-border)] max-h-[132px] overflow-y-auto">
            <div className="flex items-center gap-1.5 ts-12 font-bold text-[var(--c-text-title)]">
              <AlertTriangle size={14} className="text-[var(--c-danger)]" />
              待办与提醒
            </div>

            {overdueItems.map(st => {
              const def = coldProfile?.recurringItems.find(i => i.id === st.id);
              return (
                <div key={st.id} className="rounded-xl bg-[var(--c-input)] px-2.5 py-2 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="ts-12 font-semibold text-[var(--c-danger)] truncate">
                      逾期 · {def?.name || "固定支出"}（{formatCnyInt(st.overdueAmount)}）
                    </div>
                  </div>
                  {!readOnly ? (
                    <button
                      type="button"
                      onClick={() => {
                        const res = payOverdueBill(hot.id, st.id);
                        refreshState();
                        flashToast(res.ok ? `已补缴 ${def?.name || "账单"}` : res.error || "补缴失败");
                      }}
                      className="px-2.5 py-1 rounded-lg ts-11 font-bold text-white shrink-0"
                      style={{ background: "var(--c-danger)" }}
                    >
                      补缴
                    </button>
                  ) : null}
                </div>
              );
            })}

            {pendingIncomingTxs.map(tx => (
              <div key={tx.id} className="rounded-xl bg-[var(--c-input)] px-2.5 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="ts-12 font-semibold text-[var(--c-text-title)] truncate">
                    {tx.fromName} 发来
                    {tx.type === "red_packet" ? "红包" : tx.type === "gift" ? `礼物「${tx.giftName || "礼物"}」` : "转账"}
                    {" "}
                    {formatCnyInt(tx.amount)}
                  </div>
                  <div className="ts-10 opacity-65 truncate">
                    {tx.note}
                    {tx.type === "red_packet" ? " · 24h未领自动退回" : ""}
                  </div>
                </div>
                {!readOnly ? (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        const res = acceptUnifiedTx(tx.id, hot.id);
                        refreshState();
                        flashToast(res.ok ? "已领取入账" : res.error || "领取失败");
                      }}
                      className="px-2.5 py-1 rounded-lg ts-11 font-bold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      {tx.type === "gift" ? "收下" : "领取"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const res = declineUnifiedTx(tx.id, hot.id);
                        refreshState();
                        flashToast(res.ok ? "已退回对方账户" : res.error || "退回失败");
                      }}
                      className="px-2 py-1 rounded-lg ts-11 font-semibold bg-[var(--c-card)] text-[var(--c-text)]"
                    >
                      拒收
                    </button>
                  </div>
                ) : null}
              </div>
            ))}

            {pendingPaymentReqs.map(req => (
              <div key={req.id} className="rounded-xl bg-[var(--c-input)] px-2.5 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="ts-12 font-semibold text-[var(--c-text-title)] truncate">
                    {req.requesterName} 请求你{req.kind === "pay_for_me" ? "代付" : "付款"} {formatCnyInt(req.amount)}
                  </div>
                  <div className="ts-10 opacity-65 truncate">
                    {req.title}{req.note ? ` · ${req.note}` : ""}
                  </div>
                </div>
                {!readOnly ? (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        const res = respondToPaymentRequest(req.id, true, hot.id);
                        refreshState();
                        flashToast(res.ok ? `已确认支付 ${formatCnyInt(req.amount)}` : res.error || "支付失败");
                      }}
                      className="px-2.5 py-1 rounded-lg ts-11 font-bold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      确认付
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        respondToPaymentRequest(req.id, false, hot.id);
                        refreshState();
                        flashToast("已拒绝付款请求");
                      }}
                      className="px-2 py-1 rounded-lg ts-11 font-semibold bg-[var(--c-card)] text-[var(--c-text)]"
                    >
                      拒绝
                    </button>
                  </div>
                ) : null}
              </div>
            ))}

            {pendingSubCardProps.map(prop => (
              <div key={prop.id} className="rounded-xl bg-[var(--c-input)] px-2.5 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="ts-12 font-semibold text-[var(--c-text-title)] truncate">
                    {prop.ownerName} 提议开通副卡（月额 {formatCnyInt(prop.monthlyLimit)}）
                  </div>
                </div>
                {!readOnly ? (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        const res = respondToSubCardProposal(prop.id, hot.id, true);
                        refreshState();
                        flashToast(res.ok ? "副卡已开通生效" : res.error || "操作失败");
                      }}
                      className="px-2.5 py-1 rounded-lg ts-11 font-bold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      接受
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        respondToSubCardProposal(prop.id, hot.id, false);
                        refreshState();
                        flashToast("已拒绝副卡提议");
                      }}
                      className="px-2 py-1 rounded-lg ts-11 font-semibold bg-[var(--c-card)] text-[var(--c-text)]"
                    >
                      拒绝
                    </button>
                  </div>
                ) : null}
              </div>
            ))}

            {hot.alerts.map((alert, idx) => (
              <div key={`${alert}-${idx}`} className="ts-11 text-[var(--c-text)] opacity-80 px-1">
                • {alert}
              </div>
            ))}
          </section>
        ) : null}
      </div>

      {/* ── 下半部分流水卡片（与其他模块统一的圆润方形完整四边框，跟随页面自然滑动） ── */}
      <div className="px-4 pb-2">
        <section data-rp-target="wallet:ledger" className="rounded-3xl bg-[var(--c-card)] flex flex-col border border-[var(--c-card-border)] overflow-hidden">
          <div className="px-4 py-3 flex items-center justify-between gap-2 shrink-0 border-b border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)]">
            <h2 className="ts-14 font-bold text-[var(--c-text-title)]">账单流水</h2>
            <span className="ts-11 text-[var(--c-text)] opacity-55">
              共 {hot.ledger.length} 条 · 第 {safePage}/{totalPages} 页
            </span>
          </div>

          <div className="px-4 py-1">
            {pageLedger.length === 0 ? (
              <div className="py-8 text-center ts-12 text-[var(--c-text)] opacity-60">暂无流水记录</div>
            ) : (
              pageLedger.map((entry, idx) => {
                const isOut = entry.d === "out";
                const isHeldSubCard = entry.src === "subcard" && entry.subCardDirection === "held";
                const isIssuedSubCard = entry.src === "subcard" && entry.subCardDirection === "issued";
                const isBankCardSpend = Boolean(entry.bankCardId) && !isHeldSubCard;
                return (
                  <div
                    key={entry.id}
                    className={`py-2.5 flex items-center gap-3 ${
                      idx > 0 ? "border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)]" : ""
                    }`}
                  >
                    <div
                      className="w-8 h-8 rounded-2xl flex items-center justify-center shrink-0"
                      style={{
                        background: isHeldSubCard
                          ? "color-mix(in srgb, var(--c-icon-active) 14%, var(--c-card))"
                          : isOut
                            ? "color-mix(in srgb, var(--c-danger) 12%, var(--c-card))"
                            : "color-mix(in srgb, var(--c-success) 12%, var(--c-card))",
                        color: isHeldSubCard
                          ? "var(--c-icon-active)"
                          : isOut
                            ? "var(--c-danger)"
                            : "var(--c-success)",
                      }}
                    >
                      {isHeldSubCard ? (
                        <CreditCard size={15} />
                      ) : isOut ? (
                        <ArrowUpRight size={15} />
                      ) : (
                        <ArrowDownLeft size={15} />
                      )}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="ts-13 font-semibold text-[var(--c-text-title)] truncate flex items-center gap-1.5">
                        <span className="truncate">{entry.n}</span>
                        {isHeldSubCard ? (
                          <span className="ts-10 px-1.5 py-0.5 rounded-md bg-[var(--c-input)] text-[var(--c-icon-active)] font-semibold shrink-0">
                            刷副卡·未扣零钱
                          </span>
                        ) : isIssuedSubCard ? (
                          <span className="ts-10 px-1.5 py-0.5 rounded-md bg-[var(--c-input)] text-[var(--c-danger)] font-semibold shrink-0">
                            副卡支出
                          </span>
                        ) : isBankCardSpend ? (
                          <span className="ts-10 px-1.5 py-0.5 rounded-md bg-[var(--c-input)] text-[var(--c-text)] opacity-80 font-semibold shrink-0">
                            银行卡
                          </span>
                        ) : null}
                      </div>
                      <div className="ts-11 text-[var(--c-text)] opacity-60 truncate">
                        {formatShortTime(entry.t)} · {entry.c}
                        {entry.card ? ` · ${entry.card}` : ""}
                        {typeof entry.bal === "number" ? ` · 卡余${formatCnyInt(entry.bal)}` : ""}
                        {entry.gift ? ` · 🎁${entry.gift}` : ""}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      <div
                        className={`ts-14 font-bold ${
                          isHeldSubCard
                            ? "text-[var(--c-icon-active)]"
                            : isOut
                              ? "text-[var(--c-danger)]"
                              : "text-[var(--c-success)]"
                        }`}
                      >
                        {entry.a === 0 && entry.gift
                          ? "礼"
                          : isHeldSubCard
                            ? formatCnyInt(entry.a)
                            : `${isOut ? "-" : "+"}${formatCnyInt(entry.a)}`}
                      </div>
                      {isHeldSubCard ? (
                        <div className="ts-10 opacity-60">主卡出账</div>
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {totalPages > 1 ? (
            <div className="px-4 py-3 shrink-0 border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)] flex items-center justify-between bg-[var(--c-card)]">
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setLedgerPage(p => Math.max(1, p - 1))}
                className="px-3 py-1 rounded-xl ts-12 font-semibold bg-[var(--c-input)] disabled:opacity-40 flex items-center gap-1"
              >
                <ChevronLeft size={14} /> 上一页
              </button>
              <span className="ts-12 opacity-65">
                {safePage} / {totalPages}
              </span>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setLedgerPage(p => Math.min(totalPages, p + 1))}
                className="px-3 py-1 rounded-xl ts-12 font-semibold bg-[var(--c-input)] disabled:opacity-40 flex items-center gap-1"
              >
                下一页 <ChevronRight size={14} />
              </button>
            </div>
          ) : null}
        </section>
      </div>

      {/* ── 子弹窗 ── */}
      {showNonCash ? <NonCashAssetsModal hot={hot} onClose={() => setShowNonCash(false)} /> : null}
      {quickModal ? (
        <QuickMoneyActionModal
          mode={quickModal}
          hot={hot}
          onDone={msg => {
            refreshState();
            flashToast(msg);
          }}
          onClose={() => setQuickModal(null)}
        />
      ) : null}
      {showSubCards ? (
        <SubCardsModal
          hot={hot}
          readOnly={readOnly}
          isReverseInspection={isReverseInspection}
          onChanged={msg => {
            refreshState();
            flashToast(msg);
          }}
          onClose={() => setShowSubCards(false)}
        />
      ) : null}
      {showMonthly ? (
        <MonthlySummaryModal
          hot={hot}
          onChanged={refreshState}
          onClose={() => setShowMonthly(false)}
        />
      ) : null}
      {showSettings ? (
        <AccountSettingsAndProfileModal
          hot={hot}
          onChanged={msg => {
            refreshState();
            flashToast(msg);
          }}
          onClose={() => setShowSettings(false)}
        />
      ) : null}
    </div>
  );
}
