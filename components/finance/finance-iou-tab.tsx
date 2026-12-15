"use client";

import { useMemo, useState } from "react";
import {
  Check,
  FileSignature,
  Gift,
  Plus,
  ScrollText,
  X,
} from "lucide-react";

import { loadCharacters } from "@/lib/character-storage";
import { formatCnyInt, toPositiveInt } from "@/lib/account-storage";
import { getCharAccountId, USER_ACCOUNT_ID } from "@/lib/account-types";
import {
  confirmIouProposal,
  forgiveIouContract,
  proposeIou,
  repayContract,
} from "@/lib/finance-bank-engine";
import type { AccountFinanceHot, RepaymentMode } from "@/lib/finance-types";

type FinanceIouTabProps = {
  accountId: string;
  fin: AccountFinanceHot;
  readOnly: boolean;
  onChanged: (msg?: string) => void;
};

export function FinanceIouTab({
  accountId,
  fin,
  readOnly,
  onChanged,
}: FinanceIouTabProps) {
  const characters = useMemo(() => loadCharacters(), []);

  const pendingProposals = useMemo(
    () => fin.iouProposals.filter(p => p.status === "pending"),
    [fin.iouProposals],
  );
  const activeIous = useMemo(
    () => fin.contracts.filter(c => c.kind === "iou" && (c.status === "active" || c.status === "overdue")),
    [fin.contracts],
  );
  const historyIous = useMemo(
    () => fin.contracts.filter(c => c.kind === "iou" && (c.status === "settled" || c.status === "forgiven")),
    [fin.contracts],
  );

  // 新建借条表单
  const [showCreate, setShowCreate] = useState(false);
  const [direction, setDirection] = useState<"borrow" | "lend">("lend");
  const [targetCharId, setTargetCharId] = useState(characters[0]?.id || "");
  const [amountText, setAmountText] = useState("1000");
  const [termDaysText, setTermDaysText] = useState("30");
  const [ratePctText, setRatePctText] = useState("0");
  const [repaymentMode, setRepaymentMode] = useState<RepaymentMode>("lump_sum");
  const [note, setNote] = useState("");

  // 部分还款展开态
  const [repayId, setRepayId] = useState<string | null>(null);
  const [repayAmtText, setRepayAmtText] = useState("");
  const [showHistory, setShowHistory] = useState(false);

  function handleCreateIou() {
    if (!targetCharId) {
      onChanged("请先选择角色对象");
      return;
    }
    const charAccountId = getCharAccountId(targetCharId);
    const principal = toPositiveInt(amountText);
    const termDays = Math.max(1, Math.min(1095, Number(termDaysText) || 30));
    const annualRate = Math.max(0, Math.min(0.24, (Number(ratePctText) || 0) / 100));

    const lenderAccountId = direction === "lend" ? USER_ACCOUNT_ID : charAccountId;
    const borrowerAccountId = direction === "lend" ? charAccountId : USER_ACCOUNT_ID;

    const res = proposeIou({
      proposerAccountId: USER_ACCOUNT_ID,
      lenderAccountId,
      borrowerAccountId,
      principal,
      annualRate,
      termDays,
      repaymentMode,
      note: note.trim() || "日常周转借条",
      autoConfirmIfCharLender: false,
    });
    if (!res.ok) {
      onChanged(res.error || "发起借条失败");
      return;
    }
    setShowCreate(false);
    setNote("");
    onChanged("借条提议已发起，等待确认生效");
  }

  return (
    <div className="flex flex-col gap-3 pb-4">
      {/* ── 顶部操作条 ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
            <FileSignature size={16} className="text-[var(--c-icon-active)]" />
            电子借条（{activeIous.length}/5）
          </div>
          {!readOnly ? (
            <button
              type="button"
              onClick={() => setShowCreate(v => !v)}
              className="px-3 py-1 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] flex items-center gap-1"
            >
              <Plus size={12} /> 立一张借条
            </button>
          ) : null}
        </div>
        <div className="ts-11 opacity-65">
          支持 0 利率免息与约定利率；生效时实时扣出借方、入借款方账，资金严格守恒；出借方可随时免除转为赠与记录。
        </div>

        {showCreate && !readOnly ? (
          <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2.5 mt-1">
            {characters.length === 0 ? (
              <div className="ts-12 opacity-65 text-center py-2">暂无可立借条的角色，请先创建角色卡。</div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-1.5">
                  {([
                    ["lend", "我借给 TA（出借）"],
                    ["borrow", "我向 TA 借（借入）"],
                  ] as const).map(([dir, label]) => (
                    <button
                      key={dir}
                      type="button"
                      onClick={() => setDirection(dir)}
                      className="py-1.5 rounded-xl ts-12 font-semibold"
                      style={{
                        background: direction === dir ? "var(--c-icon-active)" : "var(--c-card)",
                        color: direction === dir ? "#fff" : "var(--c-text-title)",
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                <select
                  value={targetCharId}
                  onChange={e => setTargetCharId(e.target.value)}
                  className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                >
                  {characters.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>

                <div className="grid grid-cols-3 gap-2">
                  <label className="flex flex-col gap-0.5">
                    <span className="ts-10 opacity-65">金额(元)</span>
                    <input
                      type="number"
                      min={1}
                      step={1}
                      value={amountText}
                      onChange={e => setAmountText(e.target.value)}
                      className="rounded-xl px-2.5 py-1.5 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="ts-10 opacity-65">期限(天)</span>
                    <input
                      type="number"
                      min={1}
                      max={1095}
                      value={termDaysText}
                      onChange={e => setTermDaysText(e.target.value)}
                      className="rounded-xl px-2.5 py-1.5 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                    />
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="ts-10 opacity-65">年化%(0免息)</span>
                    <input
                      type="number"
                      min={0}
                      max={24}
                      step={0.5}
                      value={ratePctText}
                      onChange={e => setRatePctText(e.target.value)}
                      className="rounded-xl px-2.5 py-1.5 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                    />
                  </label>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={repaymentMode}
                    onChange={e => setRepaymentMode(e.target.value as RepaymentMode)}
                    className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                  >
                    <option value="lump_sum">到期一次性还清</option>
                    <option value="monthly">按月分期还款</option>
                  </select>
                  <input
                    type="text"
                    value={note}
                    onChange={e => setNote(e.target.value)}
                    maxLength={30}
                    placeholder="事由备注"
                    className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                  />
                </div>

                <button
                  type="button"
                  onClick={handleCreateIou}
                  className="py-2 rounded-xl ts-12 font-bold text-white"
                  style={{ background: "var(--c-icon-active)" }}
                >
                  发起借条提议
                </button>
              </>
            )}
          </div>
        ) : null}
      </section>

      {/* ── 待确认借条提议 ── */}
      {pendingProposals.length > 0 ? (
        <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
          <div className="ts-13 font-bold text-[var(--c-text-title)]">
            待确认借条提议（{pendingProposals.length}）
          </div>
          {pendingProposals.map(prop => {
            const isUserLender = prop.lenderAccountId === USER_ACCOUNT_ID;
            return (
              <div key={prop.id} className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="ts-13 font-bold text-[var(--c-text-title)]">
                      {prop.lenderName} → {prop.borrowerName}
                    </div>
                    <div className="ts-11 opacity-65 mt-0.5">
                      {prop.termDays}天 · 年化 {(prop.annualRate * 100).toFixed(1)}% · {prop.note}
                    </div>
                  </div>
                  <div className="ts-15 font-extrabold text-[var(--c-text-title)] shrink-0">
                    {formatCnyInt(prop.principal)}
                  </div>
                </div>

                {!readOnly ? (
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const res = confirmIouProposal({
                          proposalId: prop.id,
                          actorAccountId: accountId,
                          accept: true,
                        });
                        onChanged(
                          res.ok
                            ? `借条已生效${isUserLender ? "，已划出本金" : "，已收到借款"}`
                            : res.error || "确认失败",
                        );
                      }}
                      className="flex-1 py-1.5 rounded-xl ts-12 font-bold text-white flex items-center justify-center gap-1"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      <Check size={13} /> 同意生效
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const res = confirmIouProposal({
                          proposalId: prop.id,
                          actorAccountId: accountId,
                          accept: false,
                        });
                        onChanged(res.ok ? "已拒绝该借条提议" : res.error || "操作失败");
                      }}
                      className="px-3.5 py-1.5 rounded-xl bg-[var(--c-card)] ts-12 font-semibold border border-[var(--c-card-border)] flex items-center gap-1"
                    >
                      <X size={13} /> 拒绝
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </section>
      ) : null}

      {/* ── 在途 / 逾期借条 ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
          <ScrollText size={15} className="text-[var(--c-icon-active)]" />
          生效中借条
        </div>

        {activeIous.length === 0 ? (
          <div className="ts-12 opacity-60 text-center py-3">暂无生效中的借条</div>
        ) : (
          activeIous.map(ct => {
            const isLend = ct.direction === "lend";
            const totalDue = ct.remainingPrincipal + ct.accruedInterest + ct.penaltyInterest;
            return (
              <div key={ct.id} className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-1.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="ts-13 font-bold text-[var(--c-text-title)] flex items-center gap-1.5 flex-wrap">
                      <span
                        className="px-1.5 py-0.5 rounded-md ts-10 text-white"
                        style={{ background: isLend ? "var(--c-success)" : "var(--c-danger)" }}
                      >
                        {isLend ? "我借出" : "我借入"}
                      </span>
                      <span>对方：{ct.counterpartyName}</span>
                      {ct.status === "overdue" ? (
                        <span className="px-1.5 py-0.5 rounded-md ts-10 text-white bg-[var(--c-danger)]">
                          逾期 {ct.overdueDays} 天
                        </span>
                      ) : null}
                    </div>
                    <div className="ts-11 opacity-65 mt-0.5">
                      {ct.note || "借条"} · 年化 {(ct.annualRate * 100).toFixed(1)}% · 到期 {ct.endDate}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div
                      className="ts-14 font-extrabold"
                      style={{ color: isLend ? "var(--c-success)" : "var(--c-danger)" }}
                    >
                      {formatCnyInt(totalDue)}
                    </div>
                    <div className="ts-10 opacity-65">
                      余本 {formatCnyInt(ct.remainingPrincipal)}
                      {ct.accruedInterest + ct.penaltyInterest > 0
                        ? ` + 息罚 ${formatCnyInt(ct.accruedInterest + ct.penaltyInterest)}`
                        : ""}
                    </div>
                  </div>
                </div>

                {!readOnly ? (
                  <div className="flex items-center gap-2 pt-1">
                    {!isLend ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            const res = repayContract({ accountId, contractId: ct.id });
                            onChanged(
                              res.ok
                                ? `已结清借条，共还 ${formatCnyInt(res.paidTotal || 0)}`
                                : res.error || "还款失败",
                            );
                          }}
                          className="flex-1 py-1.5 rounded-xl ts-11 font-bold text-white"
                          style={{ background: "var(--c-icon-active)" }}
                        >
                          全额还清
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRepayId(repayId === ct.id ? null : ct.id);
                            setRepayAmtText(String(Math.min(500, ct.remainingPrincipal)));
                          }}
                          className="px-3 py-1.5 rounded-xl bg-[var(--c-card)] ts-11 font-semibold border border-[var(--c-card-border)]"
                        >
                          部分还
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          const res = forgiveIouContract({
                            lenderAccountId: accountId,
                            contractId: ct.id,
                          });
                          onChanged(
                            res.ok
                              ? `已免除该借条并转为赠与记录（${formatCnyInt(res.forgivenAmount || 0)}）`
                              : res.error || "操作失败",
                          );
                        }}
                        className="flex-1 py-1.5 rounded-xl bg-[var(--c-card)] ts-11 font-semibold text-[var(--c-icon-active)] border border-[var(--c-card-border)] flex items-center justify-center gap-1"
                      >
                        <Gift size={12} /> 免除债务（转为赠与）
                      </button>
                    )}
                  </div>
                ) : null}

                {!readOnly && !isLend && repayId === ct.id ? (
                  <div className="flex items-center gap-2 pt-1">
                    <input
                      type="number"
                      min={1}
                      max={ct.remainingPrincipal}
                      value={repayAmtText}
                      onChange={e => setRepayAmtText(e.target.value)}
                      placeholder="本次归还本金"
                      className="flex-1 rounded-xl px-3 py-1.5 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const res = repayContract({
                          accountId,
                          contractId: ct.id,
                          payPrincipal: toPositiveInt(repayAmtText),
                        });
                        if (res.ok) setRepayId(null);
                        onChanged(
                          res.ok ? `已归还 ${formatCnyInt(res.paidTotal || 0)}` : res.error || "还款失败",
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

      {/* ── 已结清 / 已免除记录 ── */}
      {historyIous.length > 0 ? (
        <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2">
          <button
            type="button"
            onClick={() => setShowHistory(v => !v)}
            className="flex items-center justify-between ts-12 font-semibold text-[var(--c-text-title)]"
          >
            <span>历史已结清 / 免除借条（{historyIous.length}）</span>
            <span className="opacity-60">{showHistory ? "收起" : "展开"}</span>
          </button>
          {showHistory
            ? historyIous.map(ct => (
                <div
                  key={ct.id}
                  className="rounded-xl bg-[var(--c-input)] px-3 py-2 flex items-center justify-between gap-2 ts-12 opacity-75"
                >
                  <div className="min-w-0 truncate">
                    {ct.direction === "lend" ? "借出" : "借入"} · {ct.counterpartyName} · {ct.note || "借条"}
                  </div>
                  <div className="shrink-0 font-semibold">
                    {formatCnyInt(ct.principal)} · {ct.status === "forgiven" ? "已免除" : "已结清"}
                  </div>
                </div>
              ))
            : null}
        </section>
      ) : null}
    </div>
  );
}
