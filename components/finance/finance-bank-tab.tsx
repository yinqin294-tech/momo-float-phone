"use client";

import { useMemo, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Building2,
  CreditCard,
  Crown,
  KeyRound,
  Landmark,
  Lock,
  MessageSquareText,
  Plus,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";

import {
  computeNonCashTotal,
  formatCnyInt,
  resolveNonCashAssetValue,
  toPositiveInt,
} from "@/lib/account-storage";
import type { AccountHotState } from "@/lib/account-types";
import { loadCharacters } from "@/lib/character-storage";
import { loadUserIdentities } from "@/lib/settings-storage";
import { resolveEffectiveUserAccountId } from "@/lib/account-storage";
import { getCharAccountId, USER_ACCOUNT_ID } from "@/lib/account-types";
import {
  cleanupLegacySubCard,
  isSubCardInactive,
  listSubCardsHeldBy,
  sendTransfer,
} from "@/lib/account-transactions";
import {
  addBankCardToAccount,
  applyForBankLoan,
  askBankManagerAdvice,
  computeLoanQuotaSummary,
  createTermDeposit,
  depositToDemand,
  previewLoanDetail,
  redeemTermDeposit,
  repayContract,
  setDemandAutoCoverEnabled,
  toggleTermAutoRollover,
  unlockPrivateStashCard,
  updateBankCardPassword,
  withdrawFromDemand,
} from "@/lib/finance-bank-engine";
import {
  BANK_CARD_PURPOSE_LABELS,
  computeAccountDemandTotal,
  computeAccountTermTotal,
  getBankCardDisplayName,
  isPrivateStashCard,
  listNpcQuotaPoolCardsForHolder,
  loadAccountFinanceBackups,
  loadBankProfile,
} from "@/lib/finance-storage";
import {
  reorganizeExistingAccountFinance,
  restoreAccountFinanceFromBackup,
} from "@/lib/finance-audit";
import type {
  AccountFinanceHot,
  BankCardItem,
  BankCardPurpose,
  BankCardTier,
  RepaymentMode,
} from "@/lib/finance-types";

type FinanceBankTabProps = {
  accountId: string;
  hot: AccountHotState;
  fin: AccountFinanceHot;
  readOnly: boolean;
  /** 反查手机视角：默认完全隐藏未解锁的私房卡（不暴露卡片、张数和余额），且隐藏重新整理入口 */
  isReverseInspection?: boolean;
  onChanged: (msg?: string) => void;
};

const CREDIT_BADGE: Record<AccountFinanceHot["creditImpression"], { label: string; color: string }> = {
  good: { label: "信用良好", color: "var(--c-success)" },
  normal: { label: "信用一般", color: "#d97706" },
  bad: { label: "信用较差", color: "var(--c-danger)" },
};

export function FinanceBankTab({
  accountId,
  hot,
  fin,
  readOnly,
  isReverseInspection = false,
  onChanged,
}: FinanceBankTabProps) {
  const bank = useMemo(() => loadBankProfile(), [fin.updatedAt]);
  const quota = useMemo(() => computeLoanQuotaSummary(accountId), [accountId, hot.updatedAt, fin.updatedAt]);
  const displayedBankCards = useMemo(
    () =>
      isReverseInspection
        ? fin.bankCards.filter(card => !isPrivateStashCard(card) || Boolean(card.discovered))
        : fin.bankCards,
    [fin.bankCards, isReverseInspection],
  );
  const demandTotal = isReverseInspection
    ? displayedBankCards.reduce((sum, card) => sum + Math.max(0, Math.round(card.demandBalance || 0)), 0)
    : computeAccountDemandTotal(fin);
  const termTotal = computeAccountTermTotal(fin);
  const creditInfo = CREDIT_BADGE[fin.creditImpression] || CREDIT_BADGE.good;

  const activeTerms = useMemo(
    () => fin.contracts.filter(c => c.kind === "term" && c.status === "active"),
    [fin.contracts],
  );
  const activeLoans = useMemo(
    () => fin.contracts.filter(c => c.kind === "loan" && (c.status === "active" || c.status === "overdue")),
    [fin.contracts],
  );
  const unpledgedAssets = useMemo(
    () =>
      hot.nonCash
        .filter(a => !a.pledgedByContractId)
        .map(a => ({ asset: a, value: resolveNonCashAssetValue(a, accountId) }))
        .filter(item => item.value >= 1000),
    [hot.nonCash, accountId],
  );

  // 活期存取与银行卡直接转账操作状态
  const [activeCardAction, setActiveCardAction] = useState<{
    card: BankCardItem;
    mode: "deposit" | "withdraw" | "password" | "transfer";
  } | null>(null);
  const [cardAmountText, setCardAmountText] = useState("1000");
  const [cardPwdInput, setCardPwdInput] = useState("");
  const [newCardPwd, setNewCardPwd] = useState("");
  const [newCardHint, setNewCardHint] = useState("");
  const [transferTargetAcctId, setTransferTargetAcctId] = useState("");
  const [transferNoteText, setTransferNoteText] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  // 私房卡解锁弹窗（角色只读页查看私房卡）
  const [unlockTargetCard, setUnlockTargetCard] = useState<BankCardItem | null>(null);
  const [unlockPwdInput, setUnlockPwdInput] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);

  // 旧账户一键重新整理确认弹窗
  const [showReorgConfirm, setShowReorgConfirm] = useState(false);
  const backups = useMemo(() => loadAccountFinanceBackups(accountId), [accountId, fin.updatedAt, hot.updatedAt]);

  // 银行卡转账可选收款人
  const transferRecipients = useMemo(() => {
    const chars = loadCharacters().map(c => ({
      accountId: getCharAccountId(c.id),
      label: `角色 · ${c.name}`,
      isUser: false,
    }));
    const users = loadUserIdentities()
      .map(u => ({
        accountId: resolveEffectiveUserAccountId(u.id),
        label: `用户 · ${u.name || "未命名用户"}`,
        isUser: true,
      }))
      .filter(u => u.accountId !== accountId);
    return [...users, ...chars.filter(c => c.accountId !== accountId)];
  }, [accountId]);

  // 副卡展示（我发出的有效卡 + 历史失效卡折叠 + 我持有的有效卡（含 NPC 额度池））
  const activeIssuedSubCards = useMemo(
    () => hot.subCards.filter(sc => !isSubCardInactive(sc)),
    [hot.subCards],
  );
  const inactiveIssuedSubCards = useMemo(
    () => hot.subCards.filter(sc => isSubCardInactive(sc)),
    [hot.subCards],
  );
  const [showInactiveSubCards, setShowInactiveSubCards] = useState(false);
  const heldSubCards = useMemo(() => {
    const holderKey = hot.ownerKind === "user" ? hot.id : hot.id.replace(/^char:/, "");
    return listSubCardsHeldBy(holderKey);
  }, [hot.id, hot.ownerKind, hot.updatedAt]);
  const heldNpcCards = useMemo(() => listNpcQuotaPoolCardsForHolder(accountId), [accountId, fin.updatedAt, hot.updatedAt]);

  // 新增银行卡（不限数量，支持黑卡/白金/标准与用途/别名）
  const [showAddCard, setShowAddCard] = useState(false);
  const [addCardTier, setAddCardTier] = useState<BankCardTier>("standard");
  const [addCardPurpose, setAddCardPurpose] = useState<BankCardPurpose>("savings");
  const [addCardLabel, setAddCardLabel] = useState("");
  const [addCardPwd, setAddCardPwd] = useState("");
  const [addCardHint, setAddCardHint] = useState("");
  const [detailCard, setDetailCard] = useState<BankCardItem | null>(null);

  // 新开定期
  const [showNewTerm, setShowNewTerm] = useState(false);
  const [termTierId, setTermTierId] = useState(bank.termTiers[0]?.id || "term_3m");
  const [termAmountText, setTermAmountText] = useState("5000");
  const [termAutoRollover, setTermAutoRollover] = useState(false);
  const [termFromSource, setTermFromSource] = useState<"demand" | "cash">("demand");

  // 申请贷款
  const [showNewLoan, setShowNewLoan] = useState(false);
  const [loanKind, setLoanKind] = useState<"credit" | "mortgage">("credit");
  const [loanAmountText, setLoanAmountText] = useState("5000");
  const [loanTermDays, setLoanTermDays] = useState("180");
  const [loanRepayMode, setLoanRepayMode] = useState<RepaymentMode>("monthly");
  const [loanCollateralId, setLoanCollateralId] = useState("");
  const [loanNote, setLoanNote] = useState("");

  // 部分还款弹窗状态
  const [repayLoanId, setRepayLoanId] = useState<string | null>(null);
  const [repayPartText, setRepayPartText] = useState("");

  // 客户经理咨询
  const [managerQuestion, setManagerQuestion] = useState("");
  const [askingManager, setAskingManager] = useState(false);
  const [managerAnswer, setManagerAnswer] = useState<string | null>(
    fin.managerAdviceCache?.answer || null,
  );

  const loanPreview = useMemo(() => {
    const p = toPositiveInt(loanAmountText);
    if (p <= 0) return null;
    return previewLoanDetail({
      accountId,
      principal: p,
      termDays: Number(loanTermDays) || 180,
      repaymentMode: loanRepayMode,
      collateralAssetId: loanKind === "mortgage" && loanCollateralId ? loanCollateralId : undefined,
    });
  }, [accountId, loanAmountText, loanTermDays, loanRepayMode, loanKind, loanCollateralId]);

  function handleCardActionSubmit() {
    if (!activeCardAction) return;
    setActionError(null);
    const { card, mode } = activeCardAction;
    if (mode === "deposit") {
      const amount = toPositiveInt(cardAmountText);
      const res = depositToDemand({ accountId, cardId: card.id, amount });
      if (!res.ok) {
        setActionError(res.error || "存入失败");
        return;
      }
      setActiveCardAction(null);
      onChanged(`已存入活期 ${formatCnyInt(amount)}`);
      return;
    }
    if (mode === "withdraw") {
      const amount = toPositiveInt(cardAmountText);
      const res = withdrawFromDemand({
        accountId,
        cardId: card.id,
        amount,
        cardPassword: cardPwdInput,
      });
      if (!res.ok) {
        setActionError(res.error || "支取失败");
        return;
      }
      setActiveCardAction(null);
      setCardPwdInput("");
      const intTip = res.settledInterest ? `（同步结息 ${formatCnyInt(res.settledInterest)}）` : "";
      onChanged(`已取出活期 ${formatCnyInt(amount)}${intTip}`);
      return;
    }
    if (mode === "transfer") {
      const targetId = transferTargetAcctId || transferRecipients[0]?.accountId;
      if (!targetId) {
        setActionError("请先选择收款人。");
        return;
      }
      const amount = toPositiveInt(cardAmountText);
      const isStash = isPrivateStashCard(card);
      const targetObj = transferRecipients.find(r => r.accountId === targetId);
      const res = sendTransfer({
        fromAccountId: accountId,
        toAccountId: targetId,
        amount,
        note: transferNoteText.trim() || "银行卡转账",
        requireAcceptance: Boolean(targetObj?.isUser),
        fundingSource: "bank_card",
        fromCardId: card.id,
        allowPrivateStash: isStash,
        cardPassword: isStash ? cardPwdInput : undefined,
      });
      if (!res.ok) {
        setActionError(res.error || "银行卡转账失败");
        return;
      }
      setActiveCardAction(null);
      setCardPwdInput("");
      setTransferNoteText("");
      onChanged(`已通过${getBankCardDisplayName(card)}转出 ${formatCnyInt(amount)}`);
      return;
    }
    if (mode === "password") {
      const res = updateBankCardPassword({
        accountId,
        cardId: card.id,
        newPassword: newCardPwd,
        passwordHint: newCardHint,
      });
      if (!res.ok) {
        setActionError(res.error || "修改失败");
        return;
      }
      setActiveCardAction(null);
      setNewCardPwd("");
      onChanged("银行卡密码已更新");
    }
  }

  function handleAddCard() {
    const res = addBankCardToAccount({
      accountId,
      alias: addCardLabel,
      purpose: addCardPurpose,
      visibility: addCardPurpose === "stash" ? "private" : "normal",
      password: addCardPwd,
      passwordHint: addCardHint,
      cardTier: addCardTier,
    });
    if (!res.ok) {
      onChanged(res.error || "开卡失败");
      return;
    }
    setShowAddCard(false);
    setAddCardLabel("");
    setAddCardPwd("");
    setAddCardHint("");
    onChanged(`已办理 ${res.card?.cardLabel || "新银行卡"}`);
  }

  function handleUnlockStashSubmit() {
    if (!unlockTargetCard) return;
    setUnlockError(null);
    const res = unlockPrivateStashCard({
      accountId,
      cardId: unlockTargetCard.id,
      password: unlockPwdInput,
      discovererName: "你",
    });
    if (!res.ok) {
      setUnlockError(res.error || "密码错误");
      return;
    }
    setUnlockTargetCard(null);
    setUnlockPwdInput("");
    onChanged(`已解锁私房卡「${res.card?.alias || res.card?.cardLabel}」`);
  }

  function handleConfirmReorganize() {
    const res = reorganizeExistingAccountFinance(accountId);
    setShowReorgConfirm(false);
    onChanged(
      res.ok
        ? `整理完成（活期守恒 ${formatCnyInt(res.demandAfter)}）：${res.summary}`
        : `已执行整理并留存备份：${res.summary}`,
    );
  }

  function handleCreateTerm() {
    const amount = toPositiveInt(termAmountText);
    const res = createTermDeposit({
      accountId,
      amount,
      tierId: termTierId,
      autoRollover: termAutoRollover,
      fromSource: termFromSource,
    });
    if (!res.ok) {
      onChanged(res.error || "办理定期失败");
      return;
    }
    setShowNewTerm(false);
    onChanged(`已办理定期存单 ${formatCnyInt(amount)}`);
  }

  function handleApplyLoan() {
    const principal = toPositiveInt(loanAmountText);
    const res = applyForBankLoan({
      accountId,
      principal,
      termDays: Number(loanTermDays) || 180,
      repaymentMode: loanRepayMode,
      collateralAssetId: loanKind === "mortgage" && loanCollateralId ? loanCollateralId : undefined,
      note: loanNote,
    });
    if (!res.ok) {
      onChanged(res.error || "贷款申请未通过");
      return;
    }
    setShowNewLoan(false);
    setLoanNote("");
    onChanged(`贷款 ${formatCnyInt(principal)} 已获批放款`);
  }

  async function handleAskManager() {
    if (!managerQuestion.trim()) return;
    setAskingManager(true);
    const res = await askBankManagerAdvice({ accountId, question: managerQuestion.trim() });
    setAskingManager(false);
    setManagerAnswer(res.answer);
    if (!res.ok && res.error) {
      onChanged(res.error);
    } else {
      onChanged();
    }
  }

  return (
    <div className="flex flex-col gap-3 pb-4">
      {/* ── 角色银行详情档案头（查看角色时展示完整银行客户详情页） ── */}
      {readOnly ? (
        <section
          className="rounded-3xl border p-4 flex flex-col gap-2.5"
          style={{
            background: "linear-gradient(145deg, color-mix(in srgb, var(--c-icon-active) 12%, var(--c-card)), var(--c-card))",
            borderColor: "var(--c-card-border)",
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="ts-15 font-bold text-[var(--c-text-title)]">{hot.ownerName}的银行详情页</span>
                <span className="ts-10 px-2 py-0.5 rounded-full bg-[var(--c-input)] font-semibold">
                  {hot.tierLabel || "常规客户"}
                </span>
                {displayedBankCards.some(c => c.cardTier === "black" || /黑卡|黑金|私行|无限/.test(c.cardLabel)) ? (
                  <span className="ts-10 px-2 py-0.5 rounded-full font-bold bg-[#18181b] text-[#f5d08a] inline-flex items-center gap-0.5">
                    <Crown size={10} /> 黑卡贵宾
                  </span>
                ) : null}
              </div>
              <div className="ts-11 opacity-65 mt-0.5">
                开户行：{bank.bankName} · 持有 {displayedBankCards.length} 张银行卡 · 定期 {activeTerms.length} 笔 · 贷款 {activeLoans.length} 笔
              </div>
            </div>
            {!isReverseInspection ? (
              <button
                type="button"
                onClick={() => setShowReorgConfirm(true)}
                className="px-2.5 py-1.5 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] shrink-0"
              >
                重新整理
              </button>
            ) : null}
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div className="rounded-2xl bg-[var(--c-input)] px-2.5 py-2">
              <div className="ts-10 opacity-60">银行总存款</div>
              <div className="ts-13 font-bold text-[var(--c-text-title)] truncate">
                {formatCnyInt(demandTotal + termTotal)}
              </div>
            </div>
            <div className="rounded-2xl bg-[var(--c-input)] px-2.5 py-2">
              <div className="ts-10 opacity-60">总授信额度</div>
              <div className="ts-13 font-bold text-[var(--c-text-title)] truncate">
                {formatCnyInt(quota.totalLoanQuota)}
              </div>
            </div>
            <div className="rounded-2xl bg-[var(--c-input)] px-2.5 py-2">
              <div className="ts-10 opacity-60">投资偏好</div>
              <div className="ts-13 font-bold text-[var(--c-text-title)] truncate">
                {fin.investmentStyle === "aggressive"
                  ? "激进型"
                  : fin.investmentStyle === "insider"
                    ? "消息灵通"
                    : fin.investmentStyle === "conservative"
                      ? "稳健型"
                      : "保守观望"}
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {/* ── 银行总览卡 ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 ts-15 font-bold text-[var(--c-text-title)]">
              <Landmark size={16} className="text-[var(--c-icon-active)] shrink-0" />
              <span className="truncate">{bank.bankName}</span>
            </div>
            <div className="ts-11 text-[var(--c-text)] opacity-60 mt-0.5">
              活期年化 {(bank.demandAnnualRate * 100).toFixed(2)}% · 逾期日罚息 {(bank.dailyPenaltyRate * 100).toFixed(2)}%
            </div>
          </div>
          <span
            className="px-2.5 py-1 rounded-full ts-11 font-bold shrink-0"
            style={{
              color: creditInfo.color,
              background: `color-mix(in srgb, ${creditInfo.color} 12%, var(--c-input))`,
            }}
          >
            {creditInfo.label}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="rounded-2xl bg-[var(--c-input)] px-3 py-2.5">
            <div className="ts-11 opacity-65">银行活期存款</div>
            <div className="ts-18 font-extrabold text-[var(--c-text-title)] mt-0.5">
              {formatCnyInt(demandTotal)}
            </div>
          </div>
          <div className="rounded-2xl bg-[var(--c-input)] px-3 py-2.5">
            <div className="ts-11 opacity-65">在途定期存款</div>
            <div className="ts-18 font-extrabold text-[var(--c-text-title)] mt-0.5">
              {formatCnyInt(termTotal)}
            </div>
          </div>
        </div>

        {!readOnly ? (
          <label className="flex items-center justify-between gap-2 pt-1 border-t border-[color-mix(in_srgb,var(--c-card-border)_50%,transparent)]">
            <div className="min-w-0">
              <div className="ts-12 font-semibold text-[var(--c-text-title)]">现金不足时活期自动补扣</div>
              <div className="ts-10 opacity-60">吃饭或缴固定账单现金不够时自动从银行卡活期划转</div>
            </div>
            <input
              type="checkbox"
              checked={fin.settings.autoCoverFromDemand}
              onChange={e => {
                setDemandAutoCoverEnabled(accountId, e.target.checked);
                onChanged(e.target.checked ? "已开启活期自动补扣" : "已关闭活期自动补扣");
              }}
              className="w-4 h-4 accent-[var(--c-icon-active)] shrink-0"
            />
          </label>
        ) : null}
      </section>

      {/* ── 银行卡与活期存取（不限卡数，支持黑卡/白金/标准，点击卡片可查详情） ── */}
      <section data-rp-target="finance:cards" className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
            <CreditCard size={15} className="text-[var(--c-icon-active)]" />
            名下银行卡（{displayedBankCards.length} 张）
          </div>
          {!readOnly ? (
            <button
              type="button"
              onClick={() => setShowAddCard(v => !v)}
              className="px-2.5 py-1 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] flex items-center gap-1"
            >
              <Plus size={12} /> 办新卡
            </button>
          ) : null}
        </div>

        {showAddCard && !readOnly ? (
          <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2">
            <div className="grid grid-cols-3 gap-1.5">
              {([
                ["standard", "标准储蓄卡", "备用储蓄卡"],
                ["platinum", "尊享白金卡", "尊享白金储蓄卡"],
                ["black", "无限黑卡", "私人银行无限黑卡"],
              ] as const).map(([tier, label, presetName]) => (
                <button
                  key={tier}
                  type="button"
                  onClick={() => {
                    setAddCardTier(tier);
                    setAddCardLabel(presetName);
                  }}
                  className="py-1.5 px-2 rounded-xl ts-11 font-bold border"
                  style={
                    addCardTier === tier
                      ? tier === "black"
                        ? { background: "linear-gradient(135deg,#18181b,#27272a)", color: "#f5d08a", borderColor: "#b48a3e" }
                        : { background: "var(--c-icon-active)", color: "#fff", borderColor: "transparent" }
                      : { background: "var(--c-card)", color: "var(--c-text-title)", borderColor: "var(--c-card-border)" }
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            <input
              type="text"
              value={addCardLabel}
              onChange={e => setAddCardLabel(e.target.value)}
              maxLength={16}
              placeholder="卡片标签（如：私人银行无限黑卡）"
              className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="password"
                inputMode="numeric"
                maxLength={6}
                value={addCardPwd}
                onChange={e => setAddCardPwd(e.target.value.replace(/\D/g, "").slice(0, 6))}
                placeholder="6 位数字密码"
                className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
              <input
                type="text"
                value={addCardHint}
                onChange={e => setAddCardHint(e.target.value)}
                maxLength={24}
                placeholder="密码提示（可选）"
                className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
            </div>
            <button
              type="button"
              onClick={handleAddCard}
              className="py-2 rounded-xl ts-12 font-bold text-white"
              style={{ background: "var(--c-icon-active)" }}
            >
              确认办卡
            </button>
          </div>
        ) : null}

        {displayedBankCards.map(card => {
          const isBlack = card.cardTier === "black" || /黑卡|黑金|百夫长|私行|无限/.test(card.cardLabel);
          const isPlatinum = !isBlack && (card.cardTier === "platinum" || /白金|尊享|钻石/.test(card.cardLabel));
          const isStash = isPrivateStashCard(card);
          const isHiddenStash = readOnly && isStash && !card.discovered;

          if (isHiddenStash) {
            return (
              <div
                key={card.id}
                className="rounded-2xl p-3 flex items-center justify-between gap-2 border border-dashed border-[var(--c-card-border)] bg-[var(--c-input)]"
              >
                <div className="min-w-0">
                  <div className="ts-13 font-bold text-[var(--c-text-title)] flex items-center gap-1.5">
                    <Lock size={13} className="text-[var(--c-icon-active)] shrink-0" />
                    <span>加密私房卡（未解锁）</span>
                  </div>
                  <div className="ts-11 opacity-65 mt-0.5">
                    需要独立 6 位密码查看 · 线索：{card.passwordHint || "暂无线索"}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setUnlockTargetCard(card);
                    setUnlockPwdInput("");
                    setUnlockError(null);
                  }}
                  className="px-3 py-1.5 rounded-xl ts-11 font-bold text-white shrink-0"
                  style={{ background: "var(--c-icon-active)" }}
                >
                  输入密码
                </button>
              </div>
            );
          }

          return (
          <div
            key={card.id}
            className="rounded-2xl p-3 flex flex-col gap-2 border"
            style={
              isBlack
                ? {
                    background: "linear-gradient(135deg, #111114 0%, #23201b 55%, #16161a 100%)",
                    borderColor: "rgba(217, 175, 97, 0.55)",
                    color: "#f8ecd1",
                  }
                : isPlatinum
                  ? {
                      background: "linear-gradient(135deg, color-mix(in srgb, var(--c-input) 88%, #cbd5e1), var(--c-input))",
                      borderColor: "color-mix(in srgb, var(--c-card-border) 85%, #94a3b8)",
                    }
                  : {
                      background: "var(--c-input)",
                      borderColor: "transparent",
                    }
            }
          >
            <button
              type="button"
              data-rp-target={`finance:card:${card.id}`}
              onClick={() => setDetailCard(card)}
              className="w-full flex items-start justify-between gap-2 text-left"
            >
              <div className="min-w-0">
                <div
                  className="flex items-center gap-1.5 ts-13 font-bold flex-wrap"
                  style={{ color: isBlack ? "#f5d08a" : "var(--c-text-title)" }}
                >
                  {isBlack ? <Crown size={13} className="shrink-0" /> : null}
                  <span>{card.alias ? `${card.alias} · ${card.cardLabel}` : card.cardLabel}</span>
                  {isStash ? (
                    <span className="px-1.5 py-0.5 rounded-md ts-10 font-bold bg-amber-500/20 text-amber-600">
                      私房卡
                    </span>
                  ) : card.purpose ? (
                    <span className="px-1.5 py-0.5 rounded-md ts-10 bg-[var(--c-card)] text-[var(--c-text)] opacity-80">
                      {BANK_CARD_PURPOSE_LABELS[card.purpose]}
                    </span>
                  ) : null}
                  {isBlack ? (
                    <span className="px-1.5 py-0.5 rounded-md ts-10 font-extrabold tracking-wider bg-[#f5d08a]/15 text-[#f5d08a] border border-[#f5d08a]/40">
                      BLACK
                    </span>
                  ) : null}
                  {card.isPrimary ? (
                    <span
                      className="px-1.5 py-0.5 rounded-md ts-10"
                      style={
                        isBlack
                          ? { background: "rgba(255,255,255,0.12)", color: "#fff" }
                          : { background: "var(--c-card)", color: "var(--c-icon-active)" }
                      }
                    >
                      主卡
                    </span>
                  ) : null}
                </div>
                <div className="ts-11 mt-0.5" style={{ opacity: isBlack ? 0.8 : 0.65 }}>
                  {card.bankName} · {card.cardNumber}
                </div>
              </div>
              <div className="text-right shrink-0">
                <div
                  className="ts-15 font-extrabold"
                  style={{ color: isBlack ? "#fff7e6" : "var(--c-text-title)" }}
                >
                  {formatCnyInt(card.demandBalance)}
                </div>
                {card.unsettledInterest >= 0.01 ? (
                  <div className="ts-10" style={{ opacity: isBlack ? 0.72 : 0.6 }}>
                    待结息 ¥{card.unsettledInterest.toFixed(2)}
                  </div>
                ) : null}
              </div>
            </button>

            {!readOnly ? (
              <div className="grid grid-cols-4 gap-1.5 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    setActiveCardAction({ card, mode: "deposit" });
                    setCardAmountText("1000");
                    setActionError(null);
                  }}
                  className="py-1.5 rounded-xl bg-[var(--c-card)] ts-11 font-semibold text-[var(--c-text-title)] flex items-center justify-center gap-1 border border-[var(--c-card-border)]"
                >
                  <ArrowDownToLine size={12} /> 存入
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveCardAction({ card, mode: "withdraw" });
                    setCardAmountText(String(Math.min(1000, card.demandBalance || 1000)));
                    setCardPwdInput("");
                    setActionError(null);
                  }}
                  className="py-1.5 rounded-xl bg-[var(--c-card)] ts-11 font-semibold text-[var(--c-text-title)] flex items-center justify-center gap-1 border border-[var(--c-card-border)]"
                >
                  <ArrowUpFromLine size={12} /> 取出
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveCardAction({ card, mode: "transfer" });
                    setCardAmountText(String(Math.min(5000, card.demandBalance || 1000)));
                    setTransferTargetAcctId(transferRecipients[0]?.accountId || "");
                    setCardPwdInput("");
                    setTransferNoteText("");
                    setActionError(null);
                  }}
                  className="py-1.5 rounded-xl bg-[var(--c-card)] ts-11 font-semibold text-[var(--c-icon-active)] flex items-center justify-center gap-1 border border-[var(--c-card-border)]"
                >
                  转账
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveCardAction({ card, mode: "password" });
                    setNewCardPwd("");
                    setNewCardHint(card.passwordHint || "");
                    setActionError(null);
                  }}
                  className="py-1.5 rounded-xl bg-[var(--c-card)] ts-11 font-semibold text-[var(--c-text)] flex items-center justify-center gap-1 border border-[var(--c-card-border)]"
                >
                  <KeyRound size={12} /> 改密
                </button>
              </div>
            ) : null}

            {activeCardAction && activeCardAction.card.id === card.id ? (
              <div className="rounded-xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-2.5 flex flex-col gap-2 mt-1">
                <div className="ts-12 font-bold text-[var(--c-text-title)]">
                  {activeCardAction.mode === "deposit"
                    ? `存入活期（可用现金 ${formatCnyInt(hot.cash)}）`
                    : activeCardAction.mode === "withdraw"
                      ? `取出活期（卡内 ${formatCnyInt(card.demandBalance)}）`
                      : activeCardAction.mode === "transfer"
                        ? `银行卡转账（卡内 ${formatCnyInt(card.demandBalance)}，对方默认入日常卡）`
                        : "重置 6 位银行卡密码"}
                </div>

                {activeCardAction.mode === "transfer" ? (
                  <div className="flex flex-col gap-1.5">
                    <select
                      value={transferTargetAcctId || transferRecipients[0]?.accountId || ""}
                      onChange={e => setTransferTargetAcctId(e.target.value)}
                      className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                    >
                      {transferRecipients.map(r => (
                        <option key={r.accountId} value={r.accountId}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={transferNoteText}
                      onChange={e => setTransferNoteText(e.target.value)}
                      maxLength={30}
                      placeholder="转账备注（可选）"
                      className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                    />
                  </div>
                ) : null}

                {activeCardAction.mode !== "password" ? (
                  <input
                    type="number"
                    min={1}
                    step={1}
                    value={cardAmountText}
                    onChange={e => setCardAmountText(e.target.value)}
                    placeholder="正整数金额"
                    className="w-full rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)] text-[var(--c-text-title)]"
                  />
                ) : null}

                {(activeCardAction.mode === "withdraw" || (activeCardAction.mode === "transfer" && isStash)) ? (
                  <div className="flex flex-col gap-1">
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      value={cardPwdInput}
                      onChange={e => setCardPwdInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
                      placeholder={isStash ? "动用私房卡需输入 6 位密码" : "输入 6 位银行卡密码"}
                      className="w-full rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)] text-[var(--c-text-title)]"
                    />
                    {card.passwordHint ? (
                      <div className="ts-10 opacity-60">密码线索：{card.passwordHint}</div>
                    ) : null}
                  </div>
                ) : null}

                {activeCardAction.mode === "password" ? (
                  <div className="flex flex-col gap-1.5">
                    <input
                      type="password"
                      inputMode="numeric"
                      maxLength={6}
                      value={newCardPwd}
                      onChange={e => setNewCardPwd(e.target.value.replace(/\D/g, "").slice(0, 6))}
                      placeholder="输入新的 6 位数字密码"
                      className="w-full rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)]"
                    />
                    <input
                      type="text"
                      value={newCardHint}
                      onChange={e => setNewCardHint(e.target.value)}
                      maxLength={32}
                      placeholder="密码线索（可选，绝不透露明文）"
                      className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)]"
                    />
                  </div>
                ) : null}

                {actionError ? <div className="ts-11 text-[var(--c-danger)]">{actionError}</div> : null}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setActiveCardAction(null)}
                    className="flex-1 py-1.5 rounded-xl bg-[var(--c-input)] ts-12 font-semibold"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={handleCardActionSubmit}
                    className="flex-1 py-1.5 rounded-xl ts-12 font-bold text-white"
                    style={{ background: "var(--c-icon-active)" }}
                  >
                    确认
                  </button>
                </div>
              </div>
            ) : null}
          </div>
          );
        })}
      </section>

      {/* ── 单张银行卡详情弹窗（用户/角色均支持点击卡片查看完整卡面详情） ── */}
      {detailCard ? (
        <div
          className="fixed inset-0 z-[165] flex items-center justify-center px-4"
          style={{ background: "rgba(0,0,0,0.48)" }}
          onClick={() => setDetailCard(null)}
        >
          <div
            className="w-full max-w-[360px] rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-3 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="ts-15 font-bold text-[var(--c-text-title)]">
                {hot.ownerName} · 银行卡详情
              </div>
              <button
                type="button"
                onClick={() => setDetailCard(null)}
                className="w-7 h-7 rounded-full flex items-center justify-center bg-[var(--c-input)]"
                aria-label="关闭"
              >
                <X size={14} />
              </button>
            </div>
            {(() => {
              const isBlack = detailCard.cardTier === "black" || /黑卡|黑金|百夫长|私行|无限/.test(detailCard.cardLabel);
              return (
                <div
                  className="rounded-2xl p-4 flex flex-col gap-3 border"
                  style={
                    isBlack
                      ? {
                          background: "linear-gradient(135deg, #0d0d10 0%, #262015 55%, #111115 100%)",
                          borderColor: "rgba(217, 175, 97, 0.65)",
                          color: "#f8ecd1",
                        }
                      : {
                          background: "linear-gradient(135deg, color-mix(in srgb, var(--c-icon-active) 16%, var(--c-card)), var(--c-input))",
                          borderColor: "var(--c-card-border)",
                        }
                  }
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="ts-13 font-bold flex items-center gap-1" style={{ color: isBlack ? "#f5d08a" : "var(--c-text-title)" }}>
                      {isBlack ? <Crown size={14} /> : <CreditCard size={14} />}
                      {detailCard.cardLabel}
                    </span>
                    <span className="ts-10 px-2 py-0.5 rounded-full" style={isBlack ? { background: "rgba(245,208,138,0.18)", color: "#f5d08a" } : { background: "var(--c-card)" }}>
                      {isBlack ? "BLACK CARD" : detailCard.isPrimary ? "主结算卡" : "储蓄卡"}
                    </span>
                  </div>
                  <div className="ts-16 font-mono font-bold tracking-widest">
                    {detailCard.cardNumber}
                  </div>
                  <div className="flex items-end justify-between gap-2 pt-1">
                    <div>
                      <div className="ts-10 opacity-70">卡内活期余额</div>
                      <div className="ts-20 font-extrabold">{formatCnyInt(detailCard.demandBalance)}</div>
                    </div>
                    <div className="text-right ts-10 opacity-75">
                      <div>{detailCard.bankName}</div>
                      <div>持卡人：{hot.ownerName}</div>
                    </div>
                  </div>
                </div>
              );
            })()}
            <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-1.5 ts-12">
              <div className="flex justify-between gap-2">
                <span className="opacity-65">累计待结息</span>
                <span className="font-semibold">¥{(detailCard.unsettledInterest || 0).toFixed(2)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="opacity-65">开卡日期</span>
                <span className="font-semibold">{(detailCard.createdAt || "").slice(0, 10) || "已开户"}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="opacity-65">密码线索</span>
                <span className="font-semibold truncate max-w-[190px]">{detailCard.passwordHint || "未设置线索"}</span>
              </div>
            </div>
            <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="ts-12 font-bold text-[var(--c-text-title)]">近期卡账流水</span>
                <span className="ts-10 opacity-60">最近 {(detailCard.recentEntries || []).length} 笔</span>
              </div>
              {(!detailCard.recentEntries || detailCard.recentEntries.length === 0) ? (
                <div className="ts-11 opacity-55 text-center py-2">暂无该银行卡交易流水</div>
              ) : (
                <div className="flex flex-col gap-1.5 max-h-[210px] overflow-y-auto pr-0.5">
                  {detailCard.recentEntries.map(item => {
                    const isOut = item.d === "out";
                    const timeText = (() => {
                      const d = new Date(item.t);
                      if (Number.isNaN(d.getTime())) return item.t.slice(5, 16).replace("T", " ");
                      return d.toLocaleString("zh-CN", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      });
                    })();
                    return (
                      <div
                        key={item.id}
                        className="rounded-xl bg-[var(--c-card)] px-2.5 py-2 flex items-center justify-between gap-2 border border-[var(--c-card-border)]"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="ts-12 font-semibold text-[var(--c-text-title)] truncate flex items-center gap-1">
                            <span className="truncate">{item.n}</span>
                            {item.card ? (
                              <span className="ts-10 px-1.5 py-0.5 rounded-md bg-[var(--c-input)] text-[var(--c-icon-active)] shrink-0">
                                {item.card}
                              </span>
                            ) : null}
                          </div>
                          <div className="ts-10 opacity-60 truncate mt-0.5">
                            {timeText} · {item.c} · 余额 {formatCnyInt(item.bal)}
                          </div>
                        </div>
                        <div
                          className={`ts-12 font-bold shrink-0 ${
                            isOut ? "text-[var(--c-danger)]" : "text-[var(--c-success)]"
                          }`}
                        >
                          {isOut ? "-" : "+"}{formatCnyInt(item.a)}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* ── 副卡区（我发出的有效卡 + 我持有的有效卡，含 NPC 轻量额度池；已撤销/已过期不滞留活跃列表） ── */}
      {(activeIssuedSubCards.length > 0 || inactiveIssuedSubCards.length > 0 || heldSubCards.length > 0 || heldNpcCards.length > 0) ? (
        <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
              <CreditCard size={15} className="text-[var(--c-icon-active)]" />
              副卡网络（发出 {activeIssuedSubCards.length} · 持有 {heldSubCards.length + heldNpcCards.length}）
            </div>
            {inactiveIssuedSubCards.length > 0 ? (
              <button
                type="button"
                onClick={() => setShowInactiveSubCards(v => !v)}
                className="ts-10 px-2 py-0.5 rounded-full bg-[var(--c-input)] text-[var(--c-text)] opacity-75"
              >
                {showInactiveSubCards ? "收起" : `已失效 ${inactiveIssuedSubCards.length}`}
              </button>
            ) : null}
          </div>

          {activeIssuedSubCards.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="ts-11 font-semibold opacity-65">发出的副卡</div>
              {activeIssuedSubCards.map(sc => (
                <div key={sc.id} className="rounded-2xl bg-[var(--c-input)] px-3 py-2 flex flex-col gap-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ts-12 font-bold text-[var(--c-text-title)]">
                      {sc.holderName}
                      {sc.roleLabel ? <span className="ts-10 font-normal opacity-70 ml-1">({sc.roleLabel})</span> : null}
                    </span>
                    <span className="ts-10 opacity-65">
                      {sc.status === "frozen" ? "已冻结" : `每月${sc.resetDay}日重置`}
                    </span>
                  </div>
                  <div className="ts-11 opacity-75 flex flex-wrap gap-x-3">
                    <span>已用 {formatCnyInt(sc.monthlyUsed)} / {formatCnyInt(sc.monthlyLimit)}</span>
                    <span>单笔上限 {formatCnyInt(sc.singleLimit)}</span>
                    {sc.expiresAt ? <span>到期 {sc.expiresAt.slice(0, 10)}</span> : null}
                  </div>
                  {!isReverseInspection ? (
                    <div className="flex items-center justify-end gap-2 pt-0.5">
                      <button
                        type="button"
                        onClick={() => {
                          const res = cleanupLegacySubCard(hot.id, sc.id, { mode: "revoke" });
                          onChanged(res.ok ? `已撤销停用「${sc.holderName}」的副卡` : res.error || "撤销副卡失败");
                        }}
                        className="ts-10 px-2.5 py-1 rounded-lg bg-[var(--c-card)] text-[var(--c-danger)] font-semibold"
                      >
                        撤销停用
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          cleanupLegacySubCard(hot.id, sc.id, { mode: "remove" });
                          onChanged(`已彻底移除「${sc.holderName}」的副卡`);
                        }}
                        className="ts-10 px-2 py-1 rounded-lg bg-[var(--c-card)] text-[var(--c-text)] opacity-70"
                      >
                        彻底移除
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {showInactiveSubCards && inactiveIssuedSubCards.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <div className="ts-11 font-semibold opacity-65">已停用 / 已过期副卡</div>
              {inactiveIssuedSubCards.map(sc => (
                <div key={sc.id} className="rounded-2xl bg-[var(--c-input)] px-3 py-2 flex flex-col gap-1 opacity-75">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ts-12 font-semibold text-[var(--c-text-title)]">
                      {sc.holderName}
                    </span>
                    <span className="ts-10 px-1.5 py-0.5 rounded-full bg-[var(--c-card)]">
                      {sc.status === "revoked" ? "已撤销" : "已过期"}
                    </span>
                  </div>
                  <div className="ts-11 opacity-75 flex items-center justify-between gap-2 flex-wrap">
                    <span>
                      原月额 {formatCnyInt(sc.monthlyLimit)}
                      {sc.revokedAt ? ` · 撤销于 ${sc.revokedAt.slice(0, 10)}` : ""}
                      {sc.expiresAt ? ` · 到期 ${sc.expiresAt.slice(0, 10)}` : ""}
                    </span>
                    {!isReverseInspection ? (
                      <button
                        type="button"
                        onClick={() => {
                          cleanupLegacySubCard(hot.id, sc.id, { mode: "remove" });
                          onChanged(`已彻底移除历史副卡「${sc.holderName}」`);
                        }}
                        className="ts-10 px-2 py-0.5 rounded-lg bg-[var(--c-card)] text-[var(--c-danger)] font-semibold"
                      >
                        彻底移除
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          {(heldSubCards.length > 0 || heldNpcCards.length > 0) ? (
            <div className="flex flex-col gap-1.5">
              <div className="ts-11 font-semibold opacity-65">持有的副卡</div>
              {heldSubCards.map(v => (
                <div key={`${v.ownerAccountId}:${v.card.id}`} className="rounded-2xl bg-[var(--c-input)] px-3 py-2 flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ts-12 font-bold text-[var(--c-text-title)]">{v.ownerName}签发的副卡</span>
                    <span className="ts-10 opacity-65">{v.card.status === "frozen" ? "已冻结" : `每月${v.card.resetDay}日重置`}</span>
                  </div>
                  <div className="ts-11 opacity-75">
                    已用 {formatCnyInt(v.card.monthlyUsed)} / {formatCnyInt(v.card.monthlyLimit)} · 单笔上限 {formatCnyInt(v.card.singleLimit)}
                  </div>
                </div>
              ))}
              {heldNpcCards.map(nc => (
                <div key={nc.id} className="rounded-2xl bg-[var(--c-input)] px-3 py-2 flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ts-12 font-bold text-[var(--c-text-title)]">
                      {nc.issuerNpcName} · {nc.issuerRelation}
                    </span>
                    <span className="ts-10 opacity-65">{nc.status === "frozen" ? "已冻结" : `每月${nc.resetDay}日重置`}</span>
                  </div>
                  <div className="ts-11 opacity-75">
                    已用 {formatCnyInt(nc.monthlyUsed)} / {formatCnyInt(nc.monthlyLimit)} · 单笔上限 {formatCnyInt(nc.singleLimit)}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* ── 私房卡解锁弹窗 ── */}
      {unlockTargetCard ? (
        <div
          className="fixed inset-0 z-[170] flex items-center justify-center px-4"
          style={{ background: "rgba(0,0,0,0.5)" }}
          onClick={() => setUnlockTargetCard(null)}
        >
          <div
            className="w-full max-w-[330px] rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-3 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="ts-15 font-bold text-[var(--c-text-title)]">解锁私房卡</div>
            <div className="ts-12 opacity-70">
              线索：{unlockTargetCard.passwordHint || "需输入独立 6 位数字密码"}
            </div>
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={unlockPwdInput}
              onChange={e => setUnlockPwdInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="输入 6 位数字密码"
              className="w-full rounded-xl px-3 py-2.5 ts-14 text-center tracking-[0.3em] bg-[var(--c-input)]"
            />
            {unlockError ? <div className="ts-11 text-[var(--c-danger)]">{unlockError}</div> : null}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setUnlockTargetCard(null)}
                className="flex-1 py-2 rounded-xl bg-[var(--c-input)] ts-12 font-semibold"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleUnlockStashSubmit}
                disabled={unlockPwdInput.length !== 6}
                className="flex-1 py-2 rounded-xl ts-12 font-bold text-white disabled:opacity-45"
                style={{ background: "var(--c-icon-active)" }}
              >
                确认解锁
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ── 重新整理金融数据确认弹窗（自动备份 + 总额守恒） ── */}
      {showReorgConfirm ? (
        <div
          className="fixed inset-0 z-[170] flex items-center justify-center px-4"
          style={{ background: "rgba(0,0,0,0.5)" }}
          onClick={() => setShowReorgConfirm(false)}
        >
          <div
            className="w-full max-w-[350px] rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-3 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="ts-15 font-bold text-[var(--c-text-title)]">重新整理{hot.ownerName}的金融数据</div>
            <div className="ts-12 text-[var(--c-text)] opacity-80 leading-relaxed">
              将按新规则修复空卡、按用途占比重分活期余额、规范卡名、回溯开卡与存单日期、补齐月度汇总。执行前会先自动备份一份，且严格保证现金（{formatCnyInt(hot.cash)}）与银行活期总额（{formatCnyInt(demandTotal)}）守恒。
            </div>
            {backups.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  const res = restoreAccountFinanceFromBackup(accountId, backups[0].backupId);
                  setShowReorgConfirm(false);
                  onChanged(res.ok ? "已回滚到最近一次整理前备份" : res.error || "恢复失败");
                }}
                className="py-1.5 px-3 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-text-title)] text-left"
              >
                恢复上次备份（{backups[0].createdAt.slice(0, 16).replace("T", " ")}）
              </button>
            ) : null}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setShowReorgConfirm(false)}
                className="flex-1 py-2 rounded-xl bg-[var(--c-input)] ts-12 font-semibold"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmReorganize}
                className="flex-1 py-2 rounded-xl ts-12 font-bold text-white"
                style={{ background: "var(--c-icon-active)" }}
              >
                备份并整理
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* ── 定期存单 ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
            <ShieldCheck size={15} className="text-[var(--c-icon-active)]" />
            定期存单（{activeTerms.length}/5）
          </div>
          {!readOnly ? (
            <button
              type="button"
              onClick={() => setShowNewTerm(v => !v)}
              className="px-2.5 py-1 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] flex items-center gap-1"
            >
              <Plus size={12} /> 存一笔定期
            </button>
          ) : null}
        </div>

        {showNewTerm && !readOnly ? (
          <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2.5">
            <div className="grid grid-cols-3 gap-1.5">
              {bank.termTiers.map(tier => (
                <button
                  key={tier.id}
                  type="button"
                  onClick={() => setTermTierId(tier.id)}
                  className="rounded-xl p-2 text-left border"
                  style={{
                    background: termTierId === tier.id ? "var(--c-icon-active)" : "var(--c-card)",
                    color: termTierId === tier.id ? "#fff" : "var(--c-text-title)",
                    borderColor: termTierId === tier.id ? "transparent" : "var(--c-card-border)",
                  }}
                >
                  <div className="ts-11 font-bold truncate">{tier.label}</div>
                  <div className="ts-10 opacity-85">{(tier.annualRate * 100).toFixed(2)}%</div>
                </button>
              ))}
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min={100}
                step={100}
                value={termAmountText}
                onChange={e => setTermAmountText(e.target.value)}
                placeholder="起存 ¥100"
                className="rounded-xl px-3 py-2 ts-13 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
              <select
                value={termFromSource}
                onChange={e => setTermFromSource(e.target.value as "demand" | "cash")}
                className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              >
                <option value="demand">优先扣活期 ({formatCnyInt(demandTotal)})</option>
                <option value="cash">从钱包现金 ({formatCnyInt(hot.cash)})</option>
              </select>
            </div>
            <label className="flex items-center gap-2 ts-12">
              <input
                type="checkbox"
                checked={termAutoRollover}
                onChange={e => setTermAutoRollover(e.target.checked)}
                className="accent-[var(--c-icon-active)]"
              />
              到期自动续存（利息自动转活期）
            </label>
            <button
              type="button"
              onClick={handleCreateTerm}
              className="py-2 rounded-xl ts-12 font-bold text-white"
              style={{ background: "var(--c-icon-active)" }}
            >
              确认存入定期
            </button>
          </div>
        ) : null}

        {activeTerms.length === 0 ? (
          <div className="ts-12 opacity-60 text-center py-2">暂无在途定期存单</div>
        ) : (
          activeTerms.map(ct => (
            <div key={ct.id} className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-1.5">
              <div className="flex items-center justify-between gap-2">
                <div className="ts-13 font-bold text-[var(--c-text-title)]">
                  {ct.note || "定期存单"} · {(ct.annualRate * 100).toFixed(2)}%
                </div>
                <div className="ts-14 font-extrabold text-[var(--c-text-title)]">
                  {formatCnyInt(ct.principal)}
                </div>
              </div>
              <div className="ts-11 opacity-65">
                {ct.startDate} 起息 · {ct.endDate} 到期
              </div>
              {!readOnly ? (
                <div className="flex items-center justify-between gap-2 pt-1">
                  <label className="flex items-center gap-1.5 ts-11">
                    <input
                      type="checkbox"
                      checked={Boolean(ct.autoRollover)}
                      onChange={e => {
                        toggleTermAutoRollover(accountId, ct.id, e.target.checked);
                        onChanged(e.target.checked ? "已开启自动续存" : "已关闭自动续存");
                      }}
                      className="accent-[var(--c-icon-active)]"
                    />
                    自动续存
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      const res = redeemTermDeposit({ accountId, contractId: ct.id });
                      if (!res.ok) {
                        onChanged(res.error || "支取失败");
                        return;
                      }
                      onChanged(
                        `${res.isEarly ? "提前支取(活期息)" : "到期兑付"}：本金 ${formatCnyInt(res.principal || 0)} + 息 ${formatCnyInt(res.interest || 0)}`,
                      );
                    }}
                    className="px-2.5 py-1 rounded-xl bg-[var(--c-card)] ts-11 font-semibold text-[var(--c-text-title)] border border-[var(--c-card-border)]"
                  >
                    提前支取
                  </button>
                </div>
              ) : null}
            </div>
          ))
        )}
      </section>

      {/* ── 银行贷款（信用贷 / 抵押贷） ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
            <Building2 size={15} className="text-[var(--c-icon-active)]" />
            银行贷款（{activeLoans.length}/3）
          </div>
          {!readOnly ? (
            <button
              type="button"
              onClick={() => setShowNewLoan(v => !v)}
              className="px-2.5 py-1 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] flex items-center gap-1"
            >
              <Plus size={12} /> 申请贷款
            </button>
          ) : null}
        </div>

        <div className="grid grid-cols-2 gap-2 ts-11">
          <div className="rounded-xl bg-[var(--c-input)] px-3 py-2">
            <div className="opacity-65">信用贷剩余额度</div>
            <div className="ts-13 font-bold text-[var(--c-text-title)] mt-0.5">
              {formatCnyInt(quota.remainingCreditQuota)}
            </div>
            <div className="ts-10 opacity-60">年化 {(quota.creditAnnualRate * 100).toFixed(2)}%</div>
          </div>
          <div className="rounded-xl bg-[var(--c-input)] px-3 py-2">
            <div className="opacity-65">总授信剩余额度</div>
            <div className="ts-13 font-bold text-[var(--c-text-title)] mt-0.5">
              {formatCnyInt(quota.remainingTotalQuota)}
            </div>
            <div className="ts-10 opacity-60">抵押年化 {(quota.mortgageAnnualRate * 100).toFixed(2)}%</div>
          </div>
        </div>

        {showNewLoan && !readOnly ? (
          <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2.5">
            <div className="grid grid-cols-2 gap-1.5">
              {([
                ["credit", "信用贷款"],
                ["mortgage", "抵押贷款(70%)"],
              ] as const).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => {
                    setLoanKind(k);
                    if (k === "mortgage" && !loanCollateralId && unpledgedAssets[0]) {
                      setLoanCollateralId(unpledgedAssets[0].asset.id);
                    }
                  }}
                  className="py-1.5 rounded-xl ts-12 font-semibold"
                  style={{
                    background: loanKind === k ? "var(--c-icon-active)" : "var(--c-card)",
                    color: loanKind === k ? "#fff" : "var(--c-text-title)",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            {loanKind === "mortgage" ? (
              unpledgedAssets.length === 0 ? (
                <div className="ts-11 text-[var(--c-danger)]">暂无未抵押的非现金资产可用作抵押物。</div>
              ) : (
                <select
                  value={loanCollateralId}
                  onChange={e => setLoanCollateralId(e.target.value)}
                  className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                >
                  {unpledgedAssets.map(({ asset, value }) => (
                    <option key={asset.id} value={asset.id}>
                      {asset.name}（估值 {formatCnyInt(value)}，最高可贷 {formatCnyInt(Math.round(value * 0.7))}）
                    </option>
                  ))}
                </select>
              )
            ) : null}

            <div className="grid grid-cols-3 gap-2">
              <input
                type="number"
                min={500}
                step={500}
                value={loanAmountText}
                onChange={e => setLoanAmountText(e.target.value)}
                placeholder="贷款本金"
                className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
              <select
                value={loanTermDays}
                onChange={e => setLoanTermDays(e.target.value)}
                className="rounded-xl px-2 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              >
                <option value="90">90天(3月)</option>
                <option value="180">180天(6月)</option>
                <option value="365">365天(1年)</option>
                <option value="730">730天(2年)</option>
              </select>
              <select
                value={loanRepayMode}
                onChange={e => setLoanRepayMode(e.target.value as RepaymentMode)}
                className="rounded-xl px-2 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              >
                <option value="monthly">按月分期</option>
                <option value="lump_sum">到期还清</option>
              </select>
            </div>

            <input
              type="text"
              value={loanNote}
              onChange={e => setLoanNote(e.target.value)}
              maxLength={24}
              placeholder="用途说明（可选）"
              className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
            />

            {loanPreview ? (
              <div className="rounded-xl bg-[var(--c-card)] px-3 py-2 ts-11 flex flex-col gap-0.5 border border-[var(--c-card-border)]">
                <div className="font-semibold text-[var(--c-text-title)]">
                  借款试算：年化 {(loanPreview.annualRate * 100).toFixed(2)}% · 预计总息 {formatCnyInt(loanPreview.totalInterest)}
                </div>
                <div className="opacity-75">
                  到期应还合计 {formatCnyInt(loanPreview.totalRepayment)}
                  {loanPreview.repaymentMode === "monthly"
                    ? `（共 ${loanPreview.periods} 期，每期约 ${formatCnyInt(loanPreview.perPeriodPayment)}）`
                    : "（到期一次性还本付息，支持提前还款按实计息）"}
                </div>
              </div>
            ) : null}

            <button
              type="button"
              onClick={handleApplyLoan}
              className="py-2 rounded-xl ts-12 font-bold text-white"
              style={{ background: "var(--c-icon-active)" }}
            >
              确认借款并放款
            </button>
          </div>
        ) : null}

        {activeLoans.length === 0 ? (
          <div className="ts-12 opacity-60 text-center py-2">当前无在途贷款</div>
        ) : (
          activeLoans.map(ct => {
            const totalDue = ct.remainingPrincipal + ct.accruedInterest + ct.penaltyInterest;
            return (
              <div key={ct.id} className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="ts-13 font-bold text-[var(--c-text-title)] flex items-center gap-1.5 flex-wrap">
                      <span>{ct.note || "银行贷款"}</span>
                      {ct.status === "overdue" ? (
                        <span className="px-1.5 py-0.5 rounded-md ts-10 text-white bg-[var(--c-danger)]">
                          逾期 {ct.overdueDays} 天
                        </span>
                      ) : null}
                      {ct.collateralAssetName ? (
                        <span className="px-1.5 py-0.5 rounded-md ts-10 bg-[var(--c-card)] text-[var(--c-icon-active)] inline-flex items-center gap-0.5">
                          <Lock size={10} /> 抵押:{ct.collateralAssetName}
                        </span>
                      ) : null}
                    </div>
                    <div className="ts-11 opacity-65 mt-0.5">
                      年化 {(ct.annualRate * 100).toFixed(2)}% · 到期 {ct.endDate} · {ct.repaymentMode === "monthly" ? "按月" : "到期一次"}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="ts-14 font-extrabold text-[var(--c-danger)]">
                      待还 {formatCnyInt(totalDue)}
                    </div>
                    <div className="ts-10 opacity-65">
                      本金 {formatCnyInt(ct.remainingPrincipal)}
                      {ct.accruedInterest + ct.penaltyInterest > 0
                        ? ` + 息罚 ${formatCnyInt(ct.accruedInterest + ct.penaltyInterest)}`
                        : ""}
                    </div>
                  </div>
                </div>

                {!readOnly ? (
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        const res = repayContract({ accountId, contractId: ct.id });
                        onChanged(
                          res.ok
                            ? `已结清贷款，共支付 ${formatCnyInt(res.paidTotal || 0)}`
                            : res.error || "还款失败",
                        );
                      }}
                      className="flex-1 py-1.5 rounded-xl ts-11 font-bold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      全额结清
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRepayLoanId(repayLoanId === ct.id ? null : ct.id);
                        setRepayPartText(String(Math.min(1000, ct.remainingPrincipal)));
                      }}
                      className="px-3 py-1.5 rounded-xl bg-[var(--c-card)] ts-11 font-semibold border border-[var(--c-card-border)]"
                    >
                      部分还款
                    </button>
                  </div>
                ) : null}

                {repayLoanId === ct.id && !readOnly ? (
                  <div className="flex items-center gap-2 pt-1">
                    <input
                      type="number"
                      min={1}
                      max={ct.remainingPrincipal}
                      value={repayPartText}
                      onChange={e => setRepayPartText(e.target.value)}
                      placeholder="本次归还本金"
                      className="flex-1 rounded-xl px-3 py-1.5 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const res = repayContract({
                          accountId,
                          contractId: ct.id,
                          payPrincipal: toPositiveInt(repayPartText),
                        });
                        if (res.ok) setRepayLoanId(null);
                        onChanged(
                          res.ok
                            ? `已还款 ${formatCnyInt(res.paidTotal || 0)}`
                            : res.error || "还款失败",
                        );
                      }}
                      className="px-3 py-1.5 rounded-xl ts-12 font-bold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      确认还
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </section>

      {/* ── 万事通客户经理 AI 咨询 ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
            <MessageSquareText size={15} className="text-[var(--c-icon-active)]" />
            私人客户经理 · {bank.managerName}
          </div>
          <span className="ts-10 opacity-55">点选提问时才调用 AI</span>
        </div>
        <div className="ts-11 opacity-65">
          {bank.managerTone}（总非现金估值 {formatCnyInt(computeNonCashTotal(hot.nonCash, accountId))}）
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            value={managerQuestion}
            onChange={e => setManagerQuestion(e.target.value)}
            placeholder="例如：帮我评估一下当前负债和定期配置..."
            className="flex-1 rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
          />
          <button
            type="button"
            disabled={askingManager || !managerQuestion.trim()}
            onClick={() => void handleAskManager()}
            className="px-3.5 py-2 rounded-xl ts-12 font-bold text-white disabled:opacity-50 shrink-0 inline-flex items-center gap-1"
            style={{ background: "var(--c-icon-active)" }}
          >
            <Sparkles size={13} />
            {askingManager ? "咨询中" : "咨询"}
          </button>
        </div>

        {managerAnswer ? (
          <div className="rounded-2xl bg-[var(--c-input)] p-3 ts-12 text-[var(--c-text)] leading-relaxed whitespace-pre-wrap">
            {managerAnswer}
          </div>
        ) : null}
      </section>
    </div>
  );
}
