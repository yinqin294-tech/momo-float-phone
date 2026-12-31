"use client";

import { useMemo, useState } from "react";
import {
  CreditCard,
  Gift,
  Lock,
  Plus,
  RefreshCw,
  Send,
  Shield,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";

import { loadCharacters } from "@/lib/character-storage";
import { loadUserIdentities } from "@/lib/settings-storage";
import { getActiveChatActor } from "@/lib/chat-scope-storage";
import { resolveEffectiveUserAccountId } from "@/lib/account-storage";
import { makeUserEntityId } from "@/lib/entity-id";
import {
  applyProfileToAccount,
  generateAccountProfileWithAI,
  generateMonthlySummaryComment,
} from "@/lib/account-profile-engine";
import {
  ACCOUNT_MAX_NON_CASH,
  computeNonCashTotal,
  formatCnyInt,
  generateAccountRecordId,
  loadAccountProfileCold,
  resolveNonCashAssetValue,
  saveAccountHot,
  toNonNegativeInt,
  toPositiveInt,
} from "@/lib/account-storage";
import {
  cleanupLegacySubCard,
  isSubCardInactive,
  issueSubCard,
  listSubCardsHeldBy,
  payByCard,
  payByNpcSubCard,
  sendGift,
  sendRedPacket,
  sendTransfer,
  setAccountPassword,
  setUserSelfPasswordFree,
  updateSubCard,
} from "@/lib/account-transactions";
import {
  getBankCardDisplayName,
  isPrivateStashCard,
  listNpcQuotaPoolCardsForHolder,
  loadAccountFinanceBackups,
  loadAccountFinanceHot,
  loadFinanceGlobalSettings,
} from "@/lib/finance-storage";
import {
  reorganizeExistingAccountFinance,
  restoreAccountFinanceFromBackup,
} from "@/lib/finance-audit";
import {
  getCharAccountId,
  USER_ACCOUNT_ID,
  type AccountHotState,
  type AccountProfileCold,
  type HousingKind,
  type MealMode,
  type NonCashAsset,
  type NonCashAssetKind,
  type RecurringItem,
  type RecurringPeriod,
} from "@/lib/account-types";

const ASSET_KIND_LABELS: Record<NonCashAssetKind, string> = {
  property: "房产",
  equity: "股权",
  vehicle: "车辆",
  collection: "收藏",
  term_deposit: "定期存单",
  stock: "股票持仓",
  receivable: "应收款项",
  other: "其他",
};

const HOUSING_LABELS: Record<HousingKind, string> = {
  own: "自有房产",
  rent: "租房（含房租）",
  family: "住家里",
  dorm: "宿舍",
  none: "无固定住处",
};

const MEAL_MODE_LABELS: Record<MealMode, string> = {
  self_buy: "自己买（按餐扣钱）",
  home_cook: "家里做（走采买条目）",
  canteen: "食堂用餐",
  dine_out: "天天下馆子",
};

const PERIOD_LABELS: Record<RecurringPeriod, string> = {
  daily: "每天",
  weekly: "每周",
  monthly: "每月",
  yearly: "每年",
};

// ── 通用悬浮弹窗壳（位置上提 + 全屏灰色遮罩到底部 + 外壳与标题栏固定 + 内部内容超出自动滑动） ─────────────────────────────

function SheetShell({
  title,
  subtitle,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-[150] flex items-center justify-center px-3 pt-10 pb-8"
      style={{ background: "rgba(0,0,0,0.45)" }}
      role="presentation"
      onClick={onClose}
    >
      <div
        className="w-full max-h-[80%] rounded-[26px] bg-[var(--c-card)] border border-[var(--c-card-border)] shadow-2xl flex flex-col overflow-hidden"
        style={{
          marginBottom: "env(safe-area-inset-bottom, 8px)",
        }}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={e => e.stopPropagation()}
      >
        <div className="px-4 pt-4 pb-3 border-b border-[color-mix(in_srgb,var(--c-card-border)_55%,transparent)] flex items-start justify-between gap-3 shrink-0 bg-[var(--c-card)]">
          <div className="min-w-0">
            <div className="ts-16 font-bold text-[var(--c-text-title)]">{title}</div>
            {subtitle ? <div className="ts-11 text-[var(--c-text)] opacity-60 mt-0.5">{subtitle}</div> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-input)] text-[var(--c-text)] shrink-0"
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </div>
        <div className="p-4 flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 bg-[var(--c-page-body-bg)]">
          {children}
        </div>
      </div>
    </div>
  );
}

// ── 非现金资产分项弹窗 ─────────────────────────────

export function NonCashAssetsModal({
  hot,
  onClose,
}: {
  hot: AccountHotState;
  onClose: () => void;
}) {
  const nonCashTotal = computeNonCashTotal(hot.nonCash, hot.id);
  return (
    <SheetShell
      title="非现金与金融资产分项"
      subtitle={`合计实时估值 ${formatCnyInt(nonCashTotal)} · 定期/股票/公司股权/应收款项由金融中心实时引用估值`}
      onClose={onClose}
    >
      {hot.nonCash.length === 0 ? (
        <div className="rounded-2xl bg-[var(--c-card)] p-6 text-center ts-13 text-[var(--c-text)] opacity-60">
          暂无登记的非现金资产
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {hot.nonCash.map(asset => {
            const liveVal = resolveNonCashAssetValue(asset, hot.id);
            return (
              <div
                key={asset.id}
                className="rounded-2xl bg-[var(--c-card)] px-4 py-3 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="ts-14 font-semibold text-[var(--c-text-title)] flex items-center gap-1.5 flex-wrap">
                    <span className="truncate">{asset.name}</span>
                    {asset.pledgedByContractId ? (
                      <span className="px-1.5 py-0.5 rounded-md ts-10 text-white bg-[var(--c-danger)] shrink-0">
                        已抵押
                      </span>
                    ) : null}
                  </div>
                  <div className="ts-11 text-[var(--c-text)] opacity-60 mt-0.5">
                    {ASSET_KIND_LABELS[asset.kind] || "其他"}
                    {asset.refType ? " · 金融实时估值" : ""}
                  </div>
                </div>
                <div className="ts-14 font-bold text-[var(--c-text-title)] shrink-0">
                  {formatCnyInt(liveVal)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </SheetShell>
  );
}

// ── 发起转账 / 发红包 / 送礼物弹窗 ─────────────────────────────

export function QuickMoneyActionModal({
  mode,
  hot,
  onDone,
  onClose,
}: {
  mode: "transfer" | "red_packet" | "gift";
  hot: AccountHotState;
  onDone: (msg: string) => void;
  onClose: () => void;
}) {
  const characters = useMemo(() => loadCharacters(), []);
  const activeActor = useMemo(() => getActiveChatActor(), []);
  const otherUsers = useMemo(
    () => loadUserIdentities().filter(u => resolveEffectiveUserAccountId(u.id) !== hot.id && u.id !== activeActor.ownerUserId),
    [hot.id, activeActor.ownerUserId],
  );
  const targetOptions = useMemo(() => [
    ...otherUsers.map(u => ({
      value: `user:${u.id}`,
      label: `用户 · ${u.name || "未命名用户"}`,
      isUser: true,
      name: u.name || "用户",
      accountId: resolveEffectiveUserAccountId(u.id),
    })),
    ...characters.map(c => ({
      value: `char:${c.id}`,
      label: `角色 · ${c.name}`,
      isUser: false,
      name: c.name,
      accountId: getCharAccountId(c.id),
    })),
  ], [otherUsers, characters]);
  const [selectedTarget, setSelectedTarget] = useState(targetOptions[0]?.value || "");
  const [amountText, setAmountText] = useState(mode === "red_packet" ? "200" : "100");
  const [giftName, setGiftName] = useState("鲜花礼盒");
  const [note, setNote] = useState("");
  const [fundingKey, setFundingKey] = useState<string>("wallet");
  const [stashPwd, setStashPwd] = useState("");
  const [error, setError] = useState<string | null>(null);

  const largeThreshold = useMemo(() => loadFinanceGlobalSettings().largeTransferThreshold || 5000, []);
  const bankCards = useMemo(() => loadAccountFinanceHot(hot.id).bankCards, [hot.id, hot.updatedAt]);
  const normalCards = useMemo(() => bankCards.filter(c => !isPrivateStashCard(c)), [bankCards]);
  const privateCards = useMemo(() => bankCards.filter(c => isPrivateStashCard(c)), [bankCards]);
  const parsedAmount = toPositiveInt(amountText);
  const exceedsLarge = mode === "transfer" && parsedAmount > largeThreshold;
  const selectedCard = fundingKey.startsWith("card:") ? bankCards.find(c => c.id === fundingKey.slice(5)) : undefined;
  const isSelectedPrivate = Boolean(selectedCard && isPrivateStashCard(selectedCard));

  const titleMap = {
    transfer: "发起转账",
    red_packet: "发红包（24h有效）",
    gift: "送出礼物",
  };

  function handleSubmit() {
    const target = targetOptions.find(opt => opt.value === selectedTarget);
    if (!target) {
      setError("请先选择一个接收对象。");
      return;
    }
    const amount = toPositiveInt(amountText);
    if (amount <= 0) {
      setError("金额必须是正整数。");
      return;
    }
    if (mode === "transfer" && amount > largeThreshold && !selectedCard) {
      if (normalCards.length > 0) {
        setFundingKey(`card:${normalCards[0].id}`);
        setError(`单笔超过 ${formatCnyInt(largeThreshold)} 须走银行卡渠道，已为您切换银行卡，请再次点击确认。`);
      } else {
        setError(`单笔超过 ${formatCnyInt(largeThreshold)} 须走银行卡渠道，请先在银行开通银行卡。`);
      }
      return;
    }
    const toAccountId = target.accountId;
    const fromAccountId = hot.id;
    const cardFunding = selectedCard
      ? {
          fundingSource: "bank_card" as const,
          fromCardId: selectedCard.id,
          ...(isSelectedPrivate ? { allowPrivateStash: true, cardPassword: stashPwd.replace(/\D/g, "") } : {}),
        }
      : { fundingSource: "wallet" as const };
    const res =
      mode === "transfer"
        ? sendTransfer({
            fromAccountId,
            toAccountId,
            amount,
            note: note.trim() || "钱包转账",
            requireAcceptance: target.isUser ? true : false,
            ...cardFunding,
          })
        : mode === "red_packet"
          ? sendRedPacket({
              fromAccountId,
              toAccountId,
              amount,
              note: note.trim() || "恭喜发财，大吉大利",
              ...cardFunding,
            })
          : sendGift({
              fromAccountId,
              toAccountId,
              amount,
              giftName: giftName.trim() || "心意礼物",
              note: note.trim() || undefined,
              requireAcceptance: target.isUser ? true : false,
            });
    if (!res.ok) {
      setError(res.error || "操作失败");
      return;
    }
    onDone(
      mode === "transfer"
        ? target.isUser
          ? `已向 ${target.name} 发起转账 ${formatCnyInt(amount)}（待对方切换身份领取，24h未领自动退回）`
          : `已向 ${target.name} 转账 ${formatCnyInt(amount)}`
        : mode === "red_packet"
          ? `已向 ${target.name} 发红包 ${formatCnyInt(amount)}（24h未领自动退回）`
          : `已向 ${target.name} 送出「${giftName.trim() || "心意礼物"}」（${formatCnyInt(amount)}）`,
    );
    onClose();
  }

  return (
    <SheetShell
      title={titleMap[mode]}
      subtitle={`当前可用现金 ${formatCnyInt(hot.cash)} · 金额仅支持正整数`}
      onClose={onClose}
    >
      {targetOptions.length === 0 ? (
        <div className="rounded-2xl bg-[var(--c-card)] p-5 text-center ts-13 text-[var(--c-text)] opacity-60">
          暂无可互动的用户或角色，请先创建角色卡或新增用户身份。
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className="ts-12 font-semibold text-[var(--c-text-title)]">接收对象（支持用户与角色）</span>
            <select
              value={selectedTarget}
              onChange={e => setSelectedTarget(e.target.value)}
              className="w-full rounded-xl px-3 py-2.5 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
            >
              {targetOptions.map(opt => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          {mode === "gift" ? (
            <label className="flex flex-col gap-1">
              <span className="ts-12 font-semibold text-[var(--c-text-title)]">礼物名称</span>
              <input
                type="text"
                value={giftName}
                onChange={e => setGiftName(e.target.value)}
                maxLength={20}
                placeholder="例如：手工巧克力、腕表、香水"
                className="w-full rounded-xl px-3 py-2.5 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
              />
            </label>
          ) : null}

          <label className="flex flex-col gap-1">
            <span className="ts-12 font-semibold text-[var(--c-text-title)]">金额（元，正整数）</span>
            <input
              type="number"
              min={1}
              step={1}
              value={amountText}
              onChange={e => setAmountText(e.target.value)}
              className="w-full rounded-xl px-3 py-2.5 ts-14 font-semibold bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
            />
          </label>

          {mode !== "gift" ? (
            <div className="flex flex-col gap-1.5">
              <span className="ts-12 font-semibold text-[var(--c-text-title)]">资金来源</span>
              <select
                value={fundingKey}
                onChange={e => {
                  setFundingKey(e.target.value);
                  setStashPwd("");
                }}
                className="w-full rounded-xl px-3 py-2.5 ts-12 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
              >
                <option value="wallet" disabled={exceedsLarge}>
                  钱包零钱（{formatCnyInt(hot.cash)}）{exceedsLarge ? " - 超限不可用" : ""}
                </option>
                {normalCards.map(c => (
                  <option key={c.id} value={`card:${c.id}`}>
                    {getBankCardDisplayName(c)} · {formatCnyInt(c.demandBalance)}
                  </option>
                ))}
                {privateCards.map(c => (
                  <option key={c.id} value={`card:${c.id}`}>
                    🔒 私房卡·{getBankCardDisplayName(c)} · {formatCnyInt(c.demandBalance)}
                  </option>
                ))}
              </select>
              {exceedsLarge ? (
                <div className="ts-11 text-[var(--c-danger)]">
                  单笔超过 {formatCnyInt(largeThreshold)} 须走银行卡渠道，对方收款默认入日常卡。
                </div>
              ) : null}
              {isSelectedPrivate ? (
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  value={stashPwd}
                  onChange={e => setStashPwd(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="动用私房卡需输入 6 位密码"
                  className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                />
              ) : null}
            </div>
          ) : null}

          <label className="flex flex-col gap-1">
            <span className="ts-12 font-semibold text-[var(--c-text-title)]">备注 / 留言（可选）</span>
            <input
              type="text"
              value={note}
              onChange={e => setNote(e.target.value)}
              maxLength={40}
              placeholder="写一句话..."
              className="w-full rounded-xl px-3 py-2.5 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
            />
          </label>

          {error ? <div className="ts-12 text-[var(--c-danger)]">{error}</div> : null}

          <button
            type="button"
            onClick={handleSubmit}
            className="w-full min-h-[44px] rounded-2xl ts-14 font-bold text-white flex items-center justify-center gap-2"
            style={{ background: "var(--c-icon-active)" }}
          >
            {mode === "gift" ? <Gift size={16} /> : <Send size={16} />}
            确认{mode === "transfer" ? "转账" : mode === "red_packet" ? "发出红包" : "送礼"}
          </button>
        </div>
      )}
    </SheetShell>
  );
}

// ── 副卡管理弹窗（主账户签发 + 持卡人视角互不越权） ─────────────────────────────

export function SubCardsModal({
  hot,
  readOnly,
  isReverseInspection = false,
  onChanged,
  onClose,
}: {
  hot: AccountHotState;
  readOnly: boolean;
  isReverseInspection?: boolean;
  onChanged: (msg?: string) => void;
  onClose: () => void;
}) {
  const characters = useMemo(() => loadCharacters(), []);
  const activeActor = useMemo(() => getActiveChatActor(), []);
  const otherUsers = useMemo(
    () => loadUserIdentities().filter(u => resolveEffectiveUserAccountId(u.id) !== hot.id && u.id !== activeActor.ownerUserId),
    [hot.id, activeActor.ownerUserId],
  );
  const holderKeys = useMemo(() => {
    if (hot.ownerKind !== "user") return [hot.id.replace(/^char:/, "")];
    const keys = [hot.id];
    if (activeActor.ownerUserEntityId && !keys.includes(activeActor.ownerUserEntityId)) keys.push(activeActor.ownerUserEntityId);
    if (activeActor.ownerUserId && !keys.includes(activeActor.ownerUserId)) keys.push(activeActor.ownerUserId);
    if (hot.id === USER_ACCOUNT_ID && !keys.includes(USER_ACCOUNT_ID)) keys.push(USER_ACCOUNT_ID);
    return keys;
  }, [hot.ownerKind, hot.id, activeActor.ownerUserEntityId, activeActor.ownerUserId]);
  const heldCards = useMemo(() => {
    const seen = new Set<string>();
    const list: ReturnType<typeof listSubCardsHeldBy> = [];
    for (const key of holderKeys) {
      for (const item of listSubCardsHeldBy(key)) {
        const uid = `${item.ownerAccountId}:${item.card.id}`;
        if (seen.has(uid)) continue;
        seen.add(uid);
        list.push(item);
      }
    }
    return list;
  }, [holderKeys, hot.updatedAt]);
  const heldNpcCards = useMemo(() => listNpcQuotaPoolCardsForHolder(hot.id), [hot.id, hot.updatedAt]);
  const activeIssuedCards = useMemo(
    () => hot.subCards.filter(card => !isSubCardInactive(card)),
    [hot.subCards],
  );
  const inactiveIssuedCards = useMemo(
    () => hot.subCards.filter(card => isSubCardInactive(card)),
    [hot.subCards],
  );
  const canCleanupSubCards = !isReverseInspection;

  const [tab, setTab] = useState<"issued" | "held">("issued");
  const [showInactiveIssued, setShowInactiveIssued] = useState(false);
  const [holderType, setHolderType] = useState<"user" | "character" | "npc">("character");
  const [selectedUserId, setSelectedUserId] = useState(otherUsers[0]?.id || "");
  const [selectedCharId, setSelectedCharId] = useState(characters[0]?.id || "");
  const [npcName, setNpcName] = useState("保姆");
  const [npcRoleLabel, setNpcRoleLabel] = useState("");
  const [monthlyLimit, setMonthlyLimit] = useState("3000");
  const [singleLimit, setSingleLimit] = useState("1000");
  const [payAmount, setPayAmount] = useState("120");
  const [payTitle, setPayTitle] = useState("日常购物");
  const [activePayCardKey, setActivePayCardKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  function handleIssue() {
    setError(null);
    const hName =
      holderType === "user"
        ? otherUsers.find(u => u.id === selectedUserId)?.name || ""
        : holderType === "character"
          ? characters.find(c => c.id === selectedCharId)?.name || ""
          : npcName.trim();
    const hId =
      holderType === "user"
        ? (selectedUserId ? makeUserEntityId(selectedUserId) : "")
        : holderType === "character"
          ? selectedCharId
          : `npc_${hName}`;
    if (!hName || !hId) {
      setError("请选择持卡用户/角色或填写持卡人称呼。");
      return;
    }
    const res = issueSubCard({
      ownerAccountId: hot.id,
      holderType,
      holderId: hId,
      holderName: hName,
      monthlyLimit: toPositiveInt(monthlyLimit),
      singleLimit: toPositiveInt(singleLimit),
      ...(holderType === "npc" && npcRoleLabel.trim() ? { roleLabel: npcRoleLabel.trim() } : {}),
      ...(holderType === "npc" ? { autoSpendEnabled: true } : {}),
    });
    if (!res.ok) {
      setError(res.error || "开卡失败");
      return;
    }
    if (holderType === "npc") setNpcRoleLabel("");
    onChanged(`已为 ${hName} 开通副卡`);
  }

  function handlePayByHeldCard(ownerAccountId: string, cardId: string) {
    setError(null);
    const res = payByCard(ownerAccountId, cardId, {
      amount: toPositiveInt(payAmount),
      title: payTitle.trim() || "副卡消费",
      category: "副卡消费",
    });
    if (!res.ok) {
      setError(res.error || "刷卡被拒");
      onChanged();
      return;
    }
    setActivePayCardKey(null);
    onChanged(`副卡消费 ${formatCnyInt(toPositiveInt(payAmount))} 成功`);
  }

  return (
    <SheetShell
      title="副卡管理"
      subtitle="副卡挂在主账户上消费，持卡人仅可见自己副卡额度与该卡流水，看不到主账户余额"
      onClose={onClose}
    >
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => setTab("issued")}
          className="min-h-[36px] rounded-xl ts-12 font-semibold"
          style={{
            background: tab === "issued" ? "var(--c-icon-active)" : "var(--c-card)",
            color: tab === "issued" ? "#fff" : "var(--c-text-title)",
          }}
        >
          我名下的副卡（{activeIssuedCards.length}）
        </button>
        <button
          type="button"
          onClick={() => setTab("held")}
          className="min-h-[36px] rounded-xl ts-12 font-semibold"
          style={{
            background: tab === "held" ? "var(--c-icon-active)" : "var(--c-card)",
            color: tab === "held" ? "#fff" : "var(--c-text-title)",
          }}
        >
          我持有的副卡（{heldCards.length + heldNpcCards.length}）
        </button>
      </div>

      {error ? <div className="ts-12 text-[var(--c-danger)]">{error}</div> : null}

      {tab === "issued" ? (
        <div className="flex flex-col gap-3">
          {activeIssuedCards.length === 0 ? (
            <div className="rounded-2xl bg-[var(--c-card)] p-5 text-center ts-12 text-[var(--c-text)] opacity-60">
              暂无有效签发副卡
            </div>
          ) : (
            activeIssuedCards.map(card => (
              <div key={card.id} className="rounded-2xl bg-[var(--c-card)] p-3.5 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <CreditCard size={16} className="text-[var(--c-icon-active)] shrink-0" />
                    <span className="ts-14 font-bold text-[var(--c-text-title)] truncate">
                      {card.holderName}
                    </span>
                    {card.roleLabel ? (
                      <span className="ts-10 px-2 py-0.5 rounded-full bg-[var(--c-input)] text-[var(--c-text)] opacity-85 truncate max-w-[96px]">
                        {card.roleLabel}
                      </span>
                    ) : null}
                    <span className="ts-10 px-2 py-0.5 rounded-full bg-[var(--c-input)] text-[var(--c-text)] shrink-0">
                      {card.status === "frozen" ? "已冻结" : "使用中"}
                    </span>
                  </div>
                  <span className="ts-11 text-[var(--c-text)] opacity-60">{card.cardNumber}</span>
                </div>
                <div className="ts-12 text-[var(--c-text)] opacity-80 flex flex-wrap gap-x-4 gap-y-1">
                  <span>月额 {formatCnyInt(card.monthlyLimit)}</span>
                  <span>单笔上限 {formatCnyInt(card.singleLimit)}</span>
                  <span>本月已用 {formatCnyInt(card.monthlyUsed)}</span>
                  <span>每月 {card.resetDay} 日重置</span>
                  {card.expiresAt ? <span>有效期至 {card.expiresAt.slice(0, 10)}</span> : null}
                  {card.holderType === "npc" ? (
                    <span>自动日常消费：{card.autoSpendEnabled === false ? "已关闭" : "已开启"}</span>
                  ) : null}
                </div>
                {canCleanupSubCards ? (
                  <div className="flex items-center flex-wrap gap-2 pt-1">
                    {!readOnly ? (
                      <button
                        type="button"
                        onClick={() => {
                          const res = updateSubCard(hot.id, card.id, {
                            status: card.status === "frozen" ? "active" : "frozen",
                          });
                          if (!res.ok) {
                            setError(res.error || "更新副卡状态失败");
                            return;
                          }
                          onChanged(card.status === "frozen" ? "副卡已解冻" : "副卡已冻结");
                        }}
                        className="px-3 py-1.5 rounded-xl ts-11 font-semibold bg-[var(--c-input)] text-[var(--c-text-title)]"
                      >
                        {card.status === "frozen" ? "解冻" : "冻结"}
                      </button>
                    ) : null}
                    {!readOnly && card.holderType === "npc" ? (
                      <button
                        type="button"
                        onClick={() => {
                          const nextEnabled = card.autoSpendEnabled === false;
                          const res = updateSubCard(hot.id, card.id, {
                            autoSpendEnabled: nextEnabled,
                          });
                          if (!res.ok) {
                            setError(res.error || "更新自动日常消费开关失败");
                            return;
                          }
                          onChanged(nextEnabled ? "已开启 NPC 副卡自动日常消费" : "已暂停 NPC 副卡自动日常消费");
                        }}
                        className="px-3 py-1.5 rounded-xl ts-11 font-semibold bg-[var(--c-input)] text-[var(--c-text-title)]"
                      >
                        {card.autoSpendEnabled === false ? "开启自动日常消费" : "关闭自动日常消费"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        const res = cleanupLegacySubCard(hot.id, card.id, { mode: "revoke" });
                        if (!res.ok) {
                          setError(res.error || "撤销副卡失败");
                          return;
                        }
                        onChanged("副卡已撤销停用，双边活跃列表已同步退出");
                      }}
                      className="px-3 py-1.5 rounded-xl ts-11 font-semibold bg-[var(--c-input)] text-[var(--c-danger)]"
                    >
                      撤销停用
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        cleanupLegacySubCard(hot.id, card.id, { mode: "remove" });
                        onChanged("副卡已彻底移除");
                      }}
                      className="px-2.5 py-1.5 rounded-xl ts-11 font-medium text-[var(--c-text)] opacity-70 bg-[var(--c-input)]"
                    >
                      彻底移除
                    </button>
                  </div>
                ) : null}
              </div>
            ))
          )}

          {inactiveIssuedCards.length > 0 ? (
            <div className="rounded-2xl bg-[var(--c-card)] p-3 flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setShowInactiveIssued(v => !v)}
                className="flex items-center justify-between gap-2 text-left"
              >
                <span className="ts-12 font-semibold text-[var(--c-text)] opacity-75">
                  已停用 / 已过期副卡（{inactiveIssuedCards.length}）
                </span>
                <span className="ts-11 opacity-60">{showInactiveIssued ? "收起" : "展开查看"}</span>
              </button>
              {showInactiveIssued ? (
                <div className="flex flex-col gap-2 pt-1">
                  {inactiveIssuedCards.map(card => (
                    <div
                      key={card.id}
                      className="rounded-xl bg-[var(--c-input)] px-3 py-2 flex flex-col gap-1.5 opacity-80"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="ts-12 font-semibold text-[var(--c-text-title)] truncate">
                            {card.holderName}
                          </span>
                          <span className="ts-10 px-1.5 py-0.5 rounded-full bg-[var(--c-card)] text-[var(--c-text)] opacity-80">
                            {card.status === "revoked" ? "已撤销" : "已过期"}
                          </span>
                        </div>
                        <span className="ts-10 opacity-60">{card.cardNumber}</span>
                      </div>
                      <div className="ts-11 text-[var(--c-text)] opacity-70 flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>原月额 {formatCnyInt(card.monthlyLimit)}</span>
                        {card.revokedAt ? <span>撤销于 {card.revokedAt.slice(0, 10)}</span> : null}
                        {card.expiresAt ? <span>到期 {card.expiresAt.slice(0, 10)}</span> : null}
                      </div>
                      {canCleanupSubCards ? (
                        <div className="flex items-center justify-end">
                          <button
                            type="button"
                            onClick={() => {
                              cleanupLegacySubCard(hot.id, card.id, { mode: "remove" });
                              onChanged("已从历史记录中彻底移除该副卡");
                            }}
                            className="px-2.5 py-1 rounded-lg ts-10 font-semibold text-[var(--c-danger)] bg-[var(--c-card)]"
                          >
                            彻底移除
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {!readOnly ? (
            <div className="rounded-2xl bg-[var(--c-card)] p-3.5 flex flex-col gap-2.5">
              <div className="ts-13 font-bold text-[var(--c-text-title)] flex items-center gap-1.5">
                <Plus size={14} /> 签发新副卡
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                <button
                  type="button"
                  onClick={() => setHolderType("user")}
                  className="py-1.5 rounded-xl ts-12 font-semibold"
                  style={{
                    background: holderType === "user" ? "var(--c-icon-active)" : "var(--c-input)",
                    color: holderType === "user" ? "#fff" : "var(--c-text)",
                  }}
                >
                  给用户开卡
                </button>
                <button
                  type="button"
                  onClick={() => setHolderType("character")}
                  className="py-1.5 rounded-xl ts-12 font-semibold"
                  style={{
                    background: holderType === "character" ? "var(--c-icon-active)" : "var(--c-input)",
                    color: holderType === "character" ? "#fff" : "var(--c-text)",
                  }}
                >
                  给角色开卡
                </button>
                <button
                  type="button"
                  onClick={() => setHolderType("npc")}
                  className="py-1.5 rounded-xl ts-12 font-semibold"
                  style={{
                    background: holderType === "npc" ? "var(--c-icon-active)" : "var(--c-input)",
                    color: holderType === "npc" ? "#fff" : "var(--c-text)",
                  }}
                >
                  给 NPC
                </button>
              </div>
              {holderType === "user" ? (
                otherUsers.length > 0 ? (
                  <select
                    value={selectedUserId}
                    onChange={e => setSelectedUserId(e.target.value)}
                    className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                  >
                    {otherUsers.map(u => (
                      <option key={u.id} value={u.id}>
                        {u.name || "未命名用户"}
                      </option>
                    ))}
                  </select>
                ) : (
                  <div className="ts-12 text-[var(--c-text)] opacity-60 px-1">暂无其他用户身份，请先在设置中新增。</div>
                )
              ) : holderType === "character" ? (
                <select
                  value={selectedCharId}
                  onChange={e => setSelectedCharId(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                >
                  {characters.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="flex flex-col gap-2">
                  <input
                    type="text"
                    value={npcName}
                    onChange={e => setNpcName(e.target.value)}
                    placeholder="持卡人称呼（如：家政阿姨、司机、助理）"
                    className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                  />
                  <input
                    type="text"
                    value={npcRoleLabel}
                    onChange={e => setNpcRoleLabel(e.target.value)}
                    maxLength={16}
                    placeholder="用途/身份备注（可选，如：家政买菜、司机油费）"
                    className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                  />
                </div>
              )}
              <div className="grid grid-cols-2 gap-2">
                <label className="flex flex-col gap-1">
                  <span className="ts-11 opacity-65">月额度（元）</span>
                  <input
                    type="number"
                    min={1}
                    value={monthlyLimit}
                    onChange={e => setMonthlyLimit(e.target.value)}
                    className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="ts-11 opacity-65">单笔上限（元）</span>
                  <input
                    type="number"
                    min={1}
                    value={singleLimit}
                    onChange={e => setSingleLimit(e.target.value)}
                    className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                  />
                </label>
              </div>
              <button
                type="button"
                onClick={handleIssue}
                className="min-h-[38px] rounded-xl ts-12 font-bold text-white"
                style={{ background: "var(--c-icon-active)" }}
              >
                确认签发副卡
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {heldNpcCards.map(nc => {
            const cardKey = `npc:${nc.id}`;
            const paying = activePayCardKey === cardKey;
            const remaining = Math.max(0, nc.monthlyLimit - nc.monthlyUsed);
            return (
              <div key={cardKey} className="rounded-2xl bg-[var(--c-card)] p-3.5 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="ts-14 font-bold text-[var(--c-text-title)]">
                    {nc.issuerNpcName} · {nc.issuerRelation}
                  </span>
                  <span className="ts-11 opacity-65">{nc.cardNumber}</span>
                </div>
                <div className="ts-12 text-[var(--c-text)] opacity-80 flex flex-wrap gap-x-4 gap-y-1">
                  <span>本月剩余 {formatCnyInt(remaining)} / {formatCnyInt(nc.monthlyLimit)}</span>
                  <span>单笔上限 {formatCnyInt(nc.singleLimit)}</span>
                  <span>每月 {nc.resetDay} 日重置</span>
                  <span>状态：{nc.status === "frozen" ? "已冻结" : "正常"}</span>
                </div>
                {!readOnly ? (
                  paying ? (
                    <div className="flex flex-col gap-2 pt-1">
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="number"
                          min={1}
                          value={payAmount}
                          onChange={e => setPayAmount(e.target.value)}
                          placeholder="消费金额"
                          className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                        />
                        <input
                          type="text"
                          value={payTitle}
                          onChange={e => setPayTitle(e.target.value)}
                          placeholder="用途说明"
                          className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                        />
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setError(null);
                            const amt = toPositiveInt(payAmount);
                            const res = payByNpcSubCard(hot.id, nc.id, {
                              amount: amt,
                              title: payTitle.trim() || "副卡消费",
                              category: "副卡消费",
                            });
                            if (!res.ok) {
                              setError(res.error || "刷卡被拒");
                              return;
                            }
                            setActivePayCardKey(null);
                            onChanged(`已刷${nc.issuerRelation} ${formatCnyInt(amt)}`);
                          }}
                          className="flex-1 py-2 rounded-xl ts-12 font-semibold text-white"
                          style={{ background: "var(--c-icon-active)" }}
                        >
                          确认刷卡
                        </button>
                        <button
                          type="button"
                          onClick={() => setActivePayCardKey(null)}
                          className="px-3 py-2 rounded-xl ts-12 bg-[var(--c-input)]"
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setActivePayCardKey(cardKey)}
                      className="self-start px-3 py-1.5 rounded-xl ts-11 font-semibold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      用此副卡消费
                    </button>
                  )
                ) : null}
                {(nc.recentEntries?.length || 0) > 0 ? (
                  <div className="pt-2 border-t border-[var(--c-card-border)] flex flex-col gap-1.5">
                    <div className="ts-11 opacity-60">本卡最近流水</div>
                    {nc.recentEntries!.slice(0, 5).map(item => (
                      <div key={item.id} className="flex items-center justify-between ts-12">
                        <span className="truncate">{item.n}</span>
                        <span className="font-semibold text-[var(--c-danger)]">-{formatCnyInt(item.a)}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}

          {heldCards.length === 0 && heldNpcCards.length === 0 ? (
            <div className="rounded-2xl bg-[var(--c-card)] p-5 text-center ts-12 text-[var(--c-text)] opacity-60">
              当前未持有他人签发的副卡
            </div>
          ) : (
            heldCards.map(view => {
              const cardKey = `${view.ownerAccountId}:${view.card.id}`;
              const paying = activePayCardKey === cardKey;
              return (
                <div key={cardKey} className="rounded-2xl bg-[var(--c-card)] p-3.5 flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="ts-14 font-bold text-[var(--c-text-title)]">
                      {view.ownerName} 签发的副卡
                    </span>
                    <span className="ts-11 opacity-65">{view.card.cardNumber}</span>
                  </div>
                  <div className="ts-12 text-[var(--c-text)] opacity-80 flex flex-wrap gap-x-4 gap-y-1">
                    <span>本月剩余 {formatCnyInt(view.remainingMonthly)} / {formatCnyInt(view.card.monthlyLimit)}</span>
                    <span>单笔上限 {formatCnyInt(view.card.singleLimit)}</span>
                    <span>状态：{view.card.status === "frozen" ? "已冻结" : "正常"}</span>
                  </div>
                  {!readOnly ? (
                    paying ? (
                      <div className="flex flex-col gap-2 pt-1">
                        <div className="grid grid-cols-2 gap-2">
                          <input
                            type="number"
                            min={1}
                            value={payAmount}
                            onChange={e => setPayAmount(e.target.value)}
                            placeholder="消费金额"
                            className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                          />
                          <input
                            type="text"
                            value={payTitle}
                            onChange={e => setPayTitle(e.target.value)}
                            placeholder="用途说明"
                            className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                          />
                        </div>
                        <div className="flex gap-2">
                          <button
                            type="button"
                            onClick={() => handlePayByHeldCard(view.ownerAccountId, view.card.id)}
                            className="flex-1 py-2 rounded-xl ts-12 font-semibold text-white"
                            style={{ background: "var(--c-icon-active)" }}
                          >
                            确认刷副卡
                          </button>
                          <button
                            type="button"
                            onClick={() => setActivePayCardKey(null)}
                            className="px-3 py-2 rounded-xl ts-12 bg-[var(--c-input)]"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setActivePayCardKey(cardKey)}
                        className="self-start px-3 py-1.5 rounded-xl ts-11 font-semibold text-white"
                        style={{ background: "var(--c-icon-active)" }}
                      >
                        用此副卡消费
                      </button>
                    )
                  ) : null}

                  {view.cardLedger.length > 0 ? (
                    <div className="pt-2 border-t border-[var(--c-card-border)] flex flex-col gap-1.5">
                      <div className="ts-11 opacity-60">本卡最近流水</div>
                      {view.cardLedger.slice(0, 6).map(item => (
                        <div key={item.id} className="flex items-center justify-between ts-12">
                          <span className="truncate">{item.n}</span>
                          <span className="font-semibold text-[var(--c-danger)]">-{formatCnyInt(item.a)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      )}
    </SheetShell>
  );
}

// ── 月度小结弹窗（本地汇总 + 点击按需生成 AI 点评并缓存） ─────────────────────────────

export function MonthlySummaryModal({
  hot,
  onChanged,
  onClose,
}: {
  hot: AccountHotState;
  onChanged: () => void;
  onClose: () => void;
}) {
  const [selectedMonth, setSelectedMonth] = useState(hot.monthlySummaries[0]?.month || "");
  const [loadingMonth, setLoadingMonth] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const selected = hot.monthlySummaries.find(m => m.month === selectedMonth) ?? hot.monthlySummaries[0];

  async function handleGenerateComment(month: string) {
    setLoadingMonth(month);
    setError(null);
    const res = await generateMonthlySummaryComment(hot.id, month);
    setLoadingMonth(null);
    if (!res.ok) {
      setError(res.error || "生成点评失败");
      return;
    }
    onChanged();
  }

  return (
    <SheetShell
      title="月度小结"
      subtitle="每月 1 号本地自动汇总上月数据（保留最近 6 个月），AI 点评仅在点击时按需生成并缓存"
      onClose={onClose}
    >
      {hot.monthlySummaries.length === 0 ? (
        <div className="rounded-2xl bg-[var(--c-card)] p-6 text-center ts-13 text-[var(--c-text)] opacity-65">
          暂无跨月小结记录（进入下个月 1 号后将自动汇总本月收支）。
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex gap-2 overflow-x-auto pb-1">
            {hot.monthlySummaries.map(m => (
              <button
                key={m.month}
                type="button"
                onClick={() => setSelectedMonth(m.month)}
                className="px-3 py-1.5 rounded-full ts-12 font-semibold shrink-0"
                style={{
                  background: selected?.month === m.month ? "var(--c-icon-active)" : "var(--c-card)",
                  color: selected?.month === m.month ? "#fff" : "var(--c-text-title)",
                }}
              >
                {m.month}
              </button>
            ))}
          </div>

          {selected ? (
            <div className="rounded-2xl bg-[var(--c-card)] p-4 flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <div className="ts-11 opacity-60">总收入</div>
                  <div className="ts-18 font-bold text-[var(--c-success)]">+{formatCnyInt(selected.totalIn)}</div>
                </div>
                <div>
                  <div className="ts-11 opacity-60">总支出</div>
                  <div className="ts-18 font-bold text-[var(--c-danger)]">-{formatCnyInt(selected.totalOut)}</div>
                </div>
                <div>
                  <div className="ts-11 opacity-60">餐饮合计</div>
                  <div className="ts-14 font-semibold text-[var(--c-text-title)]">{formatCnyInt(selected.diningTotal)}</div>
                </div>
                <div>
                  <div className="ts-11 opacity-60">现金净变化</div>
                  <div className="ts-14 font-semibold text-[var(--c-text-title)]">
                    {selected.cashDelta >= 0 ? "+" : ""}
                    {formatCnyInt(selected.cashDelta)}
                  </div>
                </div>
              </div>

              {selected.topCategories.length > 0 ? (
                <div className="pt-2 border-t border-[var(--c-card-border)]">
                  <div className="ts-11 opacity-60 mb-1.5">支出分类前三</div>
                  <div className="flex flex-wrap gap-2">
                    {selected.topCategories.map(cat => (
                      <span key={cat.c} className="px-2.5 py-1 rounded-lg bg-[var(--c-input)] ts-12">
                        {cat.c} · {formatCnyInt(cat.a)}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {selected.maxTx ? (
                <div className="ts-12 text-[var(--c-text)] opacity-75">
                  最大单笔：{selected.maxTx.n}（{selected.maxTx.d === "in" ? "+" : "-"}
                  {formatCnyInt(selected.maxTx.a)}）
                </div>
              ) : null}

              <div className="pt-2 border-t border-[var(--c-card-border)] flex flex-col gap-2">
                <div className="ts-12 font-semibold text-[var(--c-text-title)] flex items-center gap-1.5">
                  <Sparkles size={14} className="text-[var(--c-icon-active)]" />
                  AI 月度点评
                </div>
                {selected.aiComment ? (
                  <p className="ts-13 text-[var(--c-text)] leading-relaxed">{selected.aiComment}</p>
                ) : (
                  <button
                    type="button"
                    disabled={loadingMonth === selected.month}
                    onClick={() => void handleGenerateComment(selected.month)}
                    className="self-start px-3.5 py-2 rounded-xl ts-12 font-semibold text-white"
                    style={{ background: "var(--c-icon-active)" }}
                  >
                    {loadingMonth === selected.month ? "正在生成点评..." : "生成 AI 点评（仅此次调用）"}
                  </button>
                )}
                {error ? <div className="ts-12 text-[var(--c-danger)]">{error}</div> : null}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </SheetShell>
  );
}

// ── 账户设置 + 财务画像编辑 / AI 重生成 / 密码设置 ─────────────────────────────

export function AccountSettingsAndProfileModal({
  hot,
  onChanged,
  onClose,
}: {
  hot: AccountHotState;
  onChanged: (msg?: string) => void;
  onClose: () => void;
}) {
  const coldInit = useMemo(() => loadAccountProfileCold(hot.id), [hot.id, hot.updatedAt]);
  const [section, setSection] = useState<"settings" | "profile" | "security">("settings");

  // Settings state
  const [lazyMealMode, setLazyMealMode] = useState(hot.settings.lazyMealMode);
  const [autoPayBills, setAutoPayBills] = useState(hot.settings.autoPayBills);
  const [aiRatioPct, setAiRatioPct] = useState(String(Math.round((hot.settings.aiMaxSingleRatio || 0.2) * 100)));

  // Profile editor state
  const [tierDesc, setTierDesc] = useState(coldInit?.tierDescription || hot.tierLabel);
  const [cashText, setCashText] = useState(String(hot.cash));
  const [housing, setHousing] = useState<HousingKind>(coldInit?.housing || "rent");
  const [mealMode, setMealMode] = useState<MealMode>(coldInit?.mealMode || hot.mealMode);
  const [mealLow, setMealLow] = useState(String(hot.mealPrices.low));
  const [mealMid, setMealMid] = useState(String(hot.mealPrices.mid));
  const [mealHigh, setMealHigh] = useState(String(hot.mealPrices.high));
  const [nonCash, setNonCash] = useState<NonCashAsset[]>(coldInit?.nonCash || hot.nonCash);
  const [newAssetName, setNewAssetName] = useState("");
  const [newAssetKind, setNewAssetKind] = useState<NonCashAssetKind>("property");
  const [newAssetVal, setNewAssetVal] = useState("");
  const [recurringItems, setRecurringItems] = useState<RecurringItem[]>(coldInit?.recurringItems || []);
  const [regenerating, setRegenerating] = useState(false);

  // Security state
  const [newPwd, setNewPwd] = useState("");
  const [pwdHint, setPwdHint] = useState(coldInit?.passwordHint || "");
  const [userSelfFree, setUserSelfFree] = useState(Boolean(coldInit?.userSelfPasswordFree));
  const [feedback, setFeedback] = useState<string | null>(null);

  function saveBasicSettings() {
    const ratio = Math.min(0.8, Math.max(0.05, (Number(aiRatioPct) || 20) / 100));
    saveAccountHot(
      {
        ...hot,
        settings: {
          ...hot.settings,
          lazyMealMode,
          autoPayBills,
          aiMaxSingleRatio: ratio,
          aiDailyCapRatio: Math.max(ratio, Math.min(1, ratio * 2)),
        },
      },
      { immediate: true },
    );
    setFeedback("设置已保存");
    onChanged("账户设置已保存");
  }

  function handleSaveProfile() {
    if (!coldInit) return;
    const low = Math.max(1, toPositiveInt(mealLow) || 15);
    const mid = Math.max(low, toPositiveInt(mealMid) || 35);
    const high = Math.max(mid, toPositiveInt(mealHigh) || 90);
    const nextCash = toNonNegativeInt(cashText, hot.cash);
    const updatedCold: AccountProfileCold = {
      ...coldInit,
      tierDescription: tierDesc.trim().slice(0, 60) || coldInit.tierDescription,
      initialCash: nextCash,
      housing,
      mealMode,
      mealPrices: { low, mid, high },
      nonCash: nonCash.slice(0, ACCOUNT_MAX_NON_CASH),
      recurringItems,
      generatedBy: "manual",
    };
    applyProfileToAccount(updatedCold, { resetCashToProfile: true });
    setFeedback("财务画像已保存生效");
    onChanged("财务画像已更新");
  }

  async function handleRegenerateWithAI() {
    setRegenerating(true);
    setFeedback(null);
    const res = await generateAccountProfileWithAI(hot.id, { resetCashToProfile: true });
    setRegenerating(false);
    setTierDesc(res.cold.tierDescription);
    setCashText(String(res.hot.cash));
    setHousing(res.cold.housing);
    setMealMode(res.cold.mealMode);
    setMealLow(String(res.cold.mealPrices.low));
    setMealMid(String(res.cold.mealPrices.mid));
    setMealHigh(String(res.cold.mealPrices.high));
    setNonCash(res.cold.nonCash);
    setRecurringItems(res.cold.recurringItems);
    setPwdHint(res.cold.passwordHint || "");
    setFeedback(res.ok ? "AI 已根据人设重新生成财务画像" : res.error || "已启用默认画像兜底");
    onChanged(res.ok ? "已重生成财务画像" : undefined);
  }

  function handleSavePassword() {
    const res = setAccountPassword(hot.id, newPwd, pwdHint);
    if (!res.ok) {
      setFeedback(res.error || "密码更新失败");
      return;
    }
    setNewPwd("");
    setFeedback(newPwd.trim() ? "密码已更新（仅存本地，绝不进入提示词）" : "密码已清除");
    onChanged("安全设置已更新");
  }

  return (
    <SheetShell
      title={`${hot.ownerName} · 账户设置与画像`}
      subtitle={coldInit ? `画像来源：${coldInit.generatedBy === "ai" ? "AI 生成" : coldInit.generatedBy === "manual" ? "手动编辑" : "默认兜底"}` : undefined}
      onClose={onClose}
    >
      <div className="grid grid-cols-3 gap-2">
        {([
          ["settings", "常规设置"],
          ["profile", "财务画像"],
          ["security", "密码与记录"],
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => {
              setSection(key);
              setFeedback(null);
            }}
            className="min-h-[34px] rounded-xl ts-12 font-semibold"
            style={{
              background: section === key ? "var(--c-icon-active)" : "var(--c-card)",
              color: section === key ? "#fff" : "var(--c-text-title)",
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {feedback ? (
        <div className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] text-[var(--c-icon-active)] font-medium">
          {feedback}
        </div>
      ) : null}

      {section === "settings" ? (
        <div className="rounded-2xl bg-[var(--c-card)] p-4 flex flex-col gap-3">
          {hot.ownerKind === "user" ? (
            <label className="flex items-center justify-between gap-3">
              <div>
                <div className="ts-13 font-semibold text-[var(--c-text-title)]">三餐懒人模式</div>
                <div className="ts-11 opacity-60">开启后饭点自动按默认档扣餐费，关闭则手动点选</div>
              </div>
              <input
                type="checkbox"
                checked={lazyMealMode}
                onChange={e => setLazyMealMode(e.target.checked)}
                className="w-5 h-5"
              />
            </label>
          ) : null}

          <label className="flex items-center justify-between gap-3">
            <div>
              <div className="ts-13 font-semibold text-[var(--c-text-title)]">自动缴纳到期必要账单</div>
              <div className="ts-11 opacity-60">关闭后到期房租/水电会进入待办，逾期将影响生活状态</div>
            </div>
            <input
              type="checkbox"
              checked={autoPayBills}
              onChange={e => setAutoPayBills(e.target.checked)}
              className="w-5 h-5"
            />
          </label>

          {hot.ownerKind === "character" ? (
            <label className="flex flex-col gap-1">
              <span className="ts-12 font-semibold text-[var(--c-text-title)]">
                AI 单笔资金提议上限（占当前现金 %）
              </span>
              <input
                type="number"
                min={5}
                max={80}
                value={aiRatioPct}
                onChange={e => setAiRatioPct(e.target.value)}
                className="rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)] text-[var(--c-text-title)]"
              />
            </label>
          ) : null}

          <button
            type="button"
            onClick={saveBasicSettings}
            className="min-h-[40px] rounded-xl ts-13 font-bold text-white"
            style={{ background: "var(--c-icon-active)" }}
          >
            保存设置
          </button>
        </div>
      ) : null}

      {section === "profile" ? (
        <div className="flex flex-col gap-3">
          <button
            type="button"
            disabled={regenerating}
            onClick={() => void handleRegenerateWithAI()}
            className="w-full min-h-[40px] rounded-2xl ts-13 font-bold text-white flex items-center justify-center gap-2"
            style={{ background: "var(--c-icon-active)" }}
          >
            <RefreshCw size={15} className={regenerating ? "animate-spin" : ""} />
            {regenerating ? "AI 正在读取人设生成画像..." : "让 AI 按当前人设重新生成财务画像"}
          </button>

          <div className="rounded-2xl bg-[var(--c-card)] p-3 flex flex-col gap-2 border border-[var(--c-card-border)]">
            <div className="ts-12 font-bold text-[var(--c-text-title)]">重新整理该账户金融数据（不重调 AI）</div>
            <div className="ts-11 opacity-70 leading-snug">
              按新规则修复空卡、按用途重分活期、回溯开卡/存单日期并补齐月度汇总。执行前自动备份，且现金与活期总额严格守恒。
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => {
                  if (typeof window !== "undefined" && !window.confirm(`确认备份并重新整理「${hot.ownerName}」的金融数据？现金与活期总额将严格守恒。`)) {
                    return;
                  }
                  const res = reorganizeExistingAccountFinance(hot.id);
                  setFeedback(res.summary);
                  onChanged(res.ok ? "已完成金融数据整理（总额守恒）" : "已整理并留存备份");
                }}
                className="flex-1 py-2 rounded-xl ts-12 font-semibold bg-[var(--c-input)] text-[var(--c-icon-active)]"
              >
                备份并重新整理
              </button>
              {loadAccountFinanceBackups(hot.id).length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    const res = restoreAccountFinanceFromBackup(hot.id);
                    setFeedback(res.ok ? "已回滚到最近一次整理前备份" : res.error || "恢复失败");
                    if (res.ok) onChanged("已恢复整理前备份");
                  }}
                  className="px-3 py-2 rounded-xl ts-12 font-semibold bg-[var(--c-input)] text-[var(--c-text)]"
                >
                  恢复备份
                </button>
              ) : null}
            </div>
          </div>

          <div className="rounded-2xl bg-[var(--c-card)] p-4 flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="ts-12 font-semibold">阶层描述</span>
              <input
                type="text"
                value={tierDesc}
                onChange={e => setTierDesc(e.target.value)}
                className="rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)] text-[var(--c-text-title)]"
              />
            </label>

            <label className="flex flex-col gap-1">
              <span className="ts-12 font-semibold">现金校准（非负整数，元）</span>
              <input
                type="number"
                min={0}
                step={1}
                value={cashText}
                onChange={e => setCashText(e.target.value)}
                className="rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)] text-[var(--c-text-title)]"
              />
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label className="flex flex-col gap-1">
                <span className="ts-12 font-semibold">住房情况</span>
                <select
                  value={housing}
                  onChange={e => setHousing(e.target.value as HousingKind)}
                  className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                >
                  {(Object.keys(HOUSING_LABELS) as HousingKind[]).map(k => (
                    <option key={k} value={k}>
                      {HOUSING_LABELS[k]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex flex-col gap-1">
                <span className="ts-12 font-semibold">吃饭方式</span>
                <select
                  value={mealMode}
                  onChange={e => setMealMode(e.target.value as MealMode)}
                  className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                >
                  {(Object.keys(MEAL_MODE_LABELS) as MealMode[]).map(k => (
                    <option key={k} value={k}>
                      {MEAL_MODE_LABELS[k]}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <label className="flex flex-col gap-1">
                <span className="ts-11 opacity-70">简餐(元)</span>
                <input
                  type="number"
                  min={1}
                  value={mealLow}
                  onChange={e => setMealLow(e.target.value)}
                  className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="ts-11 opacity-70">常规(元)</span>
                <input
                  type="number"
                  min={1}
                  value={mealMid}
                  onChange={e => setMealMid(e.target.value)}
                  className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="ts-11 opacity-70">丰盛(元)</span>
                <input
                  type="number"
                  min={1}
                  value={mealHigh}
                  onChange={e => setMealHigh(e.target.value)}
                  className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)]"
                />
              </label>
            </div>

            {/* 非现金资产增删 */}
            <div className="pt-2 border-t border-[var(--c-card-border)] flex flex-col gap-2">
              <div className="ts-12 font-semibold">
                非现金资产（{nonCash.length}/{ACCOUNT_MAX_NON_CASH}）
              </div>
              {nonCash.map(asset => (
                <div key={asset.id} className="flex items-center justify-between gap-2 text-xs bg-[var(--c-input)] rounded-xl px-3 py-2">
                  <span className="truncate">
                    {asset.name}（{ASSET_KIND_LABELS[asset.kind]} · {formatCnyInt(asset.value)}）
                  </span>
                  <button
                    type="button"
                    onClick={() => setNonCash(prev => prev.filter(a => a.id !== asset.id))}
                    className="text-[var(--c-danger)] shrink-0"
                    aria-label="删除资产"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
              {nonCash.length < ACCOUNT_MAX_NON_CASH ? (
                <div className="grid grid-cols-12 gap-1.5">
                  <input
                    type="text"
                    placeholder="资产名"
                    value={newAssetName}
                    onChange={e => setNewAssetName(e.target.value)}
                    className="col-span-5 rounded-xl px-2.5 py-1.5 ts-12 bg-[var(--c-input)]"
                  />
                  <select
                    value={newAssetKind}
                    onChange={e => setNewAssetKind(e.target.value as NonCashAssetKind)}
                    className="col-span-3 rounded-xl px-1.5 py-1.5 ts-11 bg-[var(--c-input)]"
                  >
                    {(Object.keys(ASSET_KIND_LABELS) as NonCashAssetKind[]).map(k => (
                      <option key={k} value={k}>
                        {ASSET_KIND_LABELS[k]}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min={0}
                    placeholder="估值"
                    value={newAssetVal}
                    onChange={e => setNewAssetVal(e.target.value)}
                    className="col-span-3 rounded-xl px-2 py-1.5 ts-12 bg-[var(--c-input)]"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      const val = toNonNegativeInt(newAssetVal, -1);
                      if (!newAssetName.trim() || val < 0) return;
                      setNonCash(prev => [
                        ...prev,
                        { id: generateAccountRecordId("nc"), name: newAssetName.trim().slice(0, 24), kind: newAssetKind, value: val },
                      ]);
                      setNewAssetName("");
                      setNewAssetVal("");
                    }}
                    className="col-span-1 rounded-xl flex items-center justify-center text-white"
                    style={{ background: "var(--c-icon-active)" }}
                  >
                    <Plus size={14} />
                  </button>
                </div>
              ) : null}
            </div>

            {/* 周期性收支条目概览 */}
            <div className="pt-2 border-t border-[var(--c-card-border)] flex flex-col gap-1.5">
              <div className="ts-12 font-semibold">周期性收支条目（{recurringItems.length}）</div>
              {recurringItems.map(item => (
                <div key={item.id} className="flex items-center justify-between gap-2 bg-[var(--c-input)] rounded-xl px-3 py-2 ts-12">
                  <div className="min-w-0">
                    <span className="font-medium">{item.name}</span>
                    <span className="opacity-65 ml-1.5">
                      {PERIOD_LABELS[item.period]} · {item.direction === "in" ? "+" : "-"}
                      {item.minAmount === item.maxAmount ? formatCnyInt(item.minAmount) : `${formatCnyInt(item.minAmount)}~${formatCnyInt(item.maxAmount)}`}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setRecurringItems(prev => prev.filter(i => i.id !== item.id))}
                    className="text-[var(--c-danger)] shrink-0"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>

            <button
              type="button"
              onClick={handleSaveProfile}
              className="min-h-[40px] rounded-xl ts-13 font-bold text-white"
              style={{ background: "var(--c-icon-active)" }}
            >
              保存财务画像
            </button>
          </div>
        </div>
      ) : null}

      {section === "security" ? (
        <div className="flex flex-col gap-3">
          <div className="rounded-2xl bg-[var(--c-card)] p-4 flex flex-col gap-3">
            <div className="ts-13 font-bold text-[var(--c-text-title)] flex items-center gap-1.5">
              <Lock size={15} /> 查看密码设置
            </div>
            <div className="ts-11 opacity-65">
              当前状态：{hot.hasPassword ? "已开启密码保护（连错 3 次锁定 10 分钟）" : "未设置密码"}
            </div>
            <input
              type="password"
              inputMode="numeric"
              maxLength={6}
              value={newPwd}
              onChange={e => setNewPwd(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="输入 4~6 位数字新密码（留空保存即取消密码）"
              className="rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)] text-[var(--c-text-title)]"
            />
            <input
              type="text"
              maxLength={60}
              value={pwdHint}
              onChange={e => setPwdHint(e.target.value)}
              placeholder="密码线索（可让角色在聊天中暗示，不要直接写数字密码）"
              className="rounded-xl px-3 py-2 ts-13 bg-[var(--c-input)] text-[var(--c-text-title)]"
            />
            <button
              type="button"
              onClick={handleSavePassword}
              className="min-h-[38px] rounded-xl ts-12 font-bold text-white"
              style={{ background: "var(--c-icon-active)" }}
            >
              保存密码与线索
            </button>

            {hot.ownerKind === "user" ? (
              <label className="flex items-center justify-between gap-3 pt-2 border-t border-[var(--c-card-border)]">
                <div className="min-w-0">
                  <div className="ts-12 font-semibold text-[var(--c-text-title)]">本人免密码进入</div>
                  <div className="ts-10 opacity-65">
                    开启后你自己打开钱包无需输入密码；但角色反查你的手机查看钱包时，仍必须输入密码。
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={userSelfFree}
                  onChange={e => {
                    const checked = e.target.checked;
                    setUserSelfFree(checked);
                    setUserSelfPasswordFree(checked, hot.id);
                    setFeedback(checked ? "已开启本人免密进入（反查手机仍需密码）" : "已关闭本人免密进入");
                    onChanged("免密设置已更新");
                  }}
                  className="w-4 h-4 accent-[var(--c-icon-active)] shrink-0"
                />
              </label>
            ) : null}
          </div>

          <div className="rounded-2xl bg-[var(--c-card)] p-4 flex flex-col gap-2">
            <div className="ts-13 font-bold text-[var(--c-text-title)] flex items-center gap-1.5">
              <Shield size={15} /> 最近查看记录（最多 10 条）
            </div>
            {hot.accessLogs.length === 0 ? (
              <div className="ts-12 opacity-60 py-2">暂无密码校验记录</div>
            ) : (
              hot.accessLogs.map((log, idx) => (
                <div key={`${log.t}-${idx}`} className="flex items-center justify-between ts-12 py-1 border-t border-[var(--c-card-border)]">
                  <span>
                    {log.by} · {new Date(log.t).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
                  </span>
                  <span className={log.ok ? "text-[var(--c-success)] font-semibold" : "text-[var(--c-danger)] font-semibold"}>
                    {log.ok ? "验证通过" : "密码错误"}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </SheetShell>
  );
}
