"use client";

import { useEffect, useMemo, useState } from "react";
import { ArrowRightLeft, CreditCard, Landmark, Send, Wallet, X } from "lucide-react";

import type { Character } from "@/lib/character-types";
import { ACCOUNT_UPDATED_EVENT, formatCnyInt, toPositiveInt } from "@/lib/account-storage";
import { FINANCE_UPDATED_EVENT } from "@/lib/finance-storage";
import {
  loadReverseCharacterFundsSummary,
  transferReverseCharacterToUser,
} from "@/lib/reverse-phone-actions";
import type { ReverseScope } from "@/lib/reverse-phone-types";

type ReverseCharacterTransferBarProps = {
  character?: Character;
  scope: ReverseScope;
  source: "wallet" | "finance";
  defaultChannel?: "wallet" | "bank_card";
  disabled?: boolean;
  onTransferred?: (summaryText: string) => void;
};

export function ReverseCharacterTransferBar({
  character,
  scope,
  source,
  defaultChannel = "wallet",
  disabled = false,
  onTransferred,
}: ReverseCharacterTransferBarProps) {
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const [channel, setChannel] = useState<"wallet" | "bank_card">(defaultChannel);
  const [amountText, setAmountText] = useState(defaultChannel === "bank_card" ? "6000" : "520");
  const [selectedCardId, setSelectedCardId] = useState<string>("");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    const sync = () => setTick(v => v + 1);
    window.addEventListener(ACCOUNT_UPDATED_EVENT, sync);
    window.addEventListener(FINANCE_UPDATED_EVENT, sync);
    return () => {
      window.removeEventListener(ACCOUNT_UPDATED_EVENT, sync);
      window.removeEventListener(FINANCE_UPDATED_EVENT, sync);
    };
  }, []);

  const funds = useMemo(() => {
    void tick;
    if (!character) return null;
    return loadReverseCharacterFundsSummary(character.id, character.name);
  }, [character, tick]);

  useEffect(() => {
    if (!funds) return;
    if (!selectedCardId || !funds.normalCards.some(c => c.id === selectedCardId)) {
      const preferred = funds.normalCards.find(c => c.purpose === "daily") || funds.normalCards[0];
      setSelectedCardId(preferred?.id || "");
    }
  }, [funds, selectedCardId]);

  if (!character || !funds) return null;

  const parsedAmount = toPositiveInt(amountText);
  const exceedsWalletThreshold = parsedAmount > funds.largeTransferThreshold;
  const effectiveChannel: "wallet" | "bank_card" = exceedsWalletThreshold ? "bank_card" : channel;
  const activeCard = funds.normalCards.find(c => c.id === selectedCardId) || funds.normalCards[0];

  function openModal(presetChannel: "wallet" | "bank_card") {
    if (disabled) return;
    setChannel(presetChannel);
    setAmountText(presetChannel === "bank_card" ? String(Math.max(funds!.largeTransferThreshold + 1000, 6000)) : "520");
    setError(null);
    setSuccessMsg(null);
    setOpen(true);
  }

  async function handleSubmit() {
    if (!character || !funds || submitting) return;
    setError(null);
    setSuccessMsg(null);
    if (parsedAmount <= 0) {
      setError("请输入大于 0 的整数金额。");
      return;
    }
    if (effectiveChannel === "wallet" && parsedAmount > funds.walletCash) {
      setError(`${character.name}钱包零钱不足（当前 ${formatCnyInt(funds.walletCash)}）。`);
      return;
    }
    if (effectiveChannel === "bank_card") {
      if (!activeCard) {
        setError(`${character.name}名下暂无可用于转账的普通银行卡。`);
        return;
      }
      if (parsedAmount > activeCard.demandBalance) {
        setError(`所选银行卡余额不足（当前 ${formatCnyInt(activeCard.demandBalance)}）。`);
        return;
      }
    }

    setSubmitting(true);
    try {
      const res = await transferReverseCharacterToUser({
        character,
        scope,
        channel: effectiveChannel,
        amount: parsedAmount,
        fromCardId: effectiveChannel === "bank_card" ? activeCard?.id : undefined,
        note: note.trim() || (effectiveChannel === "bank_card" ? "银行卡转账" : "零花钱"),
        source,
        enforcePermission: true,
      });
      if (!res.ok) {
        setError(res.error || "转账失败，请检查余额与权限。");
        return;
      }
      setTick(v => v + 1);
      setSuccessMsg(res.summaryText);
      setNote("");
      onTransferred?.(res.summaryText);
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "转账失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <section
        className="rounded-2xl border p-3 flex flex-col gap-2"
        style={{
          background: "linear-gradient(135deg, color-mix(in srgb, var(--c-icon-active) 10%, var(--c-card)), var(--c-card))",
          borderColor: "var(--c-card-border)",
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="ts-12 font-bold text-[var(--c-text-title)] flex items-center gap-1.5">
              <ArrowRightLeft size={13} className="text-[var(--c-icon-active)] shrink-0" />
              <span className="truncate">{character.name} 主动转给 {scope.userName}</span>
            </div>
            <div className="ts-10 opacity-70 mt-0.5 truncate">
              {character.name}可用：钱包 {formatCnyInt(funds.walletCash)} · 银行普通卡 {formatCnyInt(funds.normalDemandTotal)}
            </div>
          </div>
          {successMsg ? (
            <span className="ts-10 px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 font-semibold shrink-0">
              已到账
            </span>
          ) : null}
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={disabled}
            data-rp-target="transfer:wallet"
            onClick={() => openModal("wallet")}
            className="py-2 px-2.5 rounded-xl ts-12 font-semibold flex items-center justify-center gap-1.5 border border-[var(--c-card-border)] bg-[var(--c-card)] text-[var(--c-text-title)] active:scale-[0.98] transition"
          >
            <Wallet size={14} className="text-[var(--c-icon-active)]" />
            钱包零钱转账
          </button>
          <button
            type="button"
            disabled={disabled || funds.normalCards.length === 0}
            data-rp-target="transfer:bank_card"
            onClick={() => openModal("bank_card")}
            className="py-2 px-2.5 rounded-xl ts-12 font-semibold flex items-center justify-center gap-1.5 text-white active:scale-[0.98] transition disabled:opacity-45"
            style={{ background: "var(--c-icon-active)" }}
          >
            <Landmark size={14} />
            银行卡转账
          </button>
        </div>

        {successMsg ? (
          <div className="ts-11 text-emerald-700 bg-emerald-500/10 rounded-xl px-2.5 py-1.5 leading-relaxed">
            {successMsg}
          </div>
        ) : null}
      </section>

      {open ? (
        <div
          className="fixed inset-0 z-[185] flex items-center justify-center px-4"
          style={{ background: "rgba(0,0,0,0.48)" }}
          onClick={() => !submitting && setOpen(false)}
        >
          <div
            className="w-full max-w-[350px] rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-3 shadow-2xl"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="ts-15 font-bold text-[var(--c-text-title)]">
                {character.name} → {scope.userName} 转账
              </div>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setOpen(false)}
                className="w-7 h-7 rounded-full flex items-center justify-center bg-[var(--c-input)]"
                aria-label="关闭"
              >
                <X size={14} />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setChannel("wallet");
                  setError(null);
                }}
                className="py-2 rounded-xl ts-12 font-bold border flex items-center justify-center gap-1"
                style={{
                  background: effectiveChannel === "wallet" ? "var(--c-icon-active)" : "var(--c-input)",
                  color: effectiveChannel === "wallet" ? "#fff" : "var(--c-text-title)",
                  borderColor: "transparent",
                }}
              >
                <Wallet size={13} /> 钱包零钱
              </button>
              <button
                type="button"
                disabled={funds.normalCards.length === 0}
                onClick={() => {
                  setChannel("bank_card");
                  setError(null);
                }}
                className="py-2 rounded-xl ts-12 font-bold border flex items-center justify-center gap-1 disabled:opacity-40"
                style={{
                  background: effectiveChannel === "bank_card" ? "var(--c-icon-active)" : "var(--c-input)",
                  color: effectiveChannel === "bank_card" ? "#fff" : "var(--c-text-title)",
                  borderColor: "transparent",
                }}
              >
                <CreditCard size={13} /> 银行卡渠道
              </button>
            </div>

            <div className="rounded-2xl bg-[var(--c-input)] p-2.5 ts-11 flex flex-col gap-1">
              {effectiveChannel === "wallet" ? (
                <>
                  <div className="flex justify-between">
                    <span className="opacity-70">{character.name}钱包零钱</span>
                    <span className="font-bold text-[var(--c-text-title)]">{formatCnyInt(funds.walletCash)}</span>
                  </div>
                  <div className="opacity-65">
                    实时转入{scope.userName}钱包（单笔超 {formatCnyInt(funds.largeTransferThreshold)} 将自动切换银行卡）
                  </div>
                </>
              ) : (
                <>
                  <div className="opacity-70">选择{character.name}的付款银行卡（私房卡受保护不参与）</div>
                  {funds.normalCards.length === 0 ? (
                    <div className="text-[var(--c-danger)]">暂无可用普通银行卡</div>
                  ) : (
                    <select
                      value={selectedCardId}
                      onChange={e => setSelectedCardId(e.target.value)}
                      className="w-full rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)] text-[var(--c-text-title)] mt-0.5"
                    >
                      {funds.normalCards.map(card => (
                        <option key={card.id} value={card.id}>
                          {card.alias ? `${card.alias}·` : ""}{card.cardLabel}（尾号{card.tail4}）· 余额 {formatCnyInt(card.demandBalance)}
                        </option>
                      ))}
                    </select>
                  )}
                  <div className="opacity-65">实时入账至{scope.userName}的日常银行卡，双边活期总额守恒</div>
                </>
              )}
            </div>

            {exceedsWalletThreshold && channel === "wallet" ? (
              <div className="ts-11 text-amber-700 bg-amber-500/12 rounded-xl px-2.5 py-1.5">
                超过 {formatCnyInt(funds.largeTransferThreshold)} 属于大额转账，已自动切换为银行卡渠道。
              </div>
            ) : null}

            <div className="flex flex-col gap-2">
              <input
                type="number"
                min={1}
                step={1}
                value={amountText}
                onChange={e => {
                  setAmountText(e.target.value);
                  setError(null);
                }}
                placeholder="输入转账金额（正整数）"
                className="w-full rounded-xl px-3 py-2.5 ts-14 font-bold bg-[var(--c-input)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
              />
              <input
                type="text"
                maxLength={32}
                value={note}
                onChange={e => setNote(e.target.value)}
                placeholder="附言（可选，如：买点好吃的）"
                className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-input)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
              />
            </div>

            {error ? <div className="ts-11 text-[var(--c-danger)]">{error}</div> : null}

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setOpen(false)}
                className="flex-1 py-2.5 rounded-xl bg-[var(--c-input)] ts-12 font-semibold text-[var(--c-text-title)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={submitting || parsedAmount <= 0}
                onClick={() => void handleSubmit()}
                className="flex-1 py-2.5 rounded-xl ts-12 font-bold text-white flex items-center justify-center gap-1.5 disabled:opacity-45"
                style={{ background: "var(--c-icon-active)" }}
              >
                <Send size={13} />
                {submitting ? "转账中…" : `确认转出 ${parsedAmount > 0 ? formatCnyInt(parsedAmount) : ""}`}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
