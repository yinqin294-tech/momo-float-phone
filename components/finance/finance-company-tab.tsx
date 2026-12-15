"use client";

import { useMemo, useState } from "react";
import {
  ArrowDownRight,
  Building2,
  Lock,
  Plus,
  Sparkles,
  TrendingUp,
} from "lucide-react";

import { formatCnyInt, toPositiveInt } from "@/lib/account-storage";
import { USER_ACCOUNT_ID, type AccountHotState } from "@/lib/account-types";
import {
  getOrGenerateNpcCompany,
  reduceOwnerCompanyStake,
  registerCompanyEntry,
} from "@/lib/finance-company-engine";
import {
  MAX_COMPANIES,
  SCALE_LABELS,
  SCALE_ORDER,
  loadCompanyRegistry,
  loadStockMarket,
} from "@/lib/finance-storage";
import type { CompanyRegistryEntry, CompanyScale } from "@/lib/finance-types";

type FinanceCompanyTabProps = {
  accountId: string;
  hot: AccountHotState;
  readOnly: boolean;
  onJumpToStock: (code: string) => void;
  onChanged: (msg?: string) => void;
};

const ALL_SCALES: CompanyScale[] = ["individual", "micro", "medium", "large", "group"];

export function FinanceCompanyTab({
  accountId,
  hot,
  readOnly,
  onJumpToStock,
  onChanged,
}: FinanceCompanyTabProps) {
  const registry = useMemo(() => loadCompanyRegistry(), [hot.updatedAt]);
  const market = useMemo(() => loadStockMarket(), [hot.updatedAt]);

  const [filter, setFilter] = useState<"all" | "mine" | "listed" | "npc">("all");
  const [showRegister, setShowRegister] = useState(false);
  const [coName, setCoName] = useState("");
  const [coIndustry, setCoIndustry] = useState("科技文创");
  const [coScale, setCoScale] = useState<CompanyScale>("medium");
  const [coStakePct, setCoStakePct] = useState("80");
  const [coValuationText, setCoValuationText] = useState("10000000");
  const [coWantListed, setCoWantListed] = useState(true);

  // NPC 公司按需生成
  const [showNpcGen, setShowNpcGen] = useState(false);
  const [npcName, setNpcName] = useState("");
  const [npcHint, setNpcHint] = useState("");
  const [npcLoading, setNpcLoading] = useState(false);

  // 老板减持展开态
  const [reduceCompanyId, setReduceCompanyId] = useState<string | null>(null);
  const [reducePctText, setReducePctText] = useState("5");

  const stockByCode = useMemo(() => new Map(market.stocks.map(s => [s.code, s])), [market.stocks]);

  const filteredCompanies = useMemo(() => {
    return registry.companies.filter(c => {
      if (filter === "mine") return c.ownerId === accountId;
      if (filter === "listed") return c.isListed;
      if (filter === "npc") return c.ownerId.startsWith("npc:");
      return true;
    });
  }, [registry.companies, filter, accountId]);

  function getLiveValuation(co: CompanyRegistryEntry): number {
    if (co.isListed && co.stockCode) {
      const st = stockByCode.get(co.stockCode);
      if (st) return Math.round(st.price * (st.totalShares || co.totalShares || 10_000_000));
    }
    return co.valuation;
  }

  function isCompanyPledged(co: CompanyRegistryEntry): boolean {
    if (co.ownerId !== accountId) return false;
    const refAsset = hot.nonCash.find(
      a => a.id === `ref_co_${co.id}` || (a.refType === "company_equity" && a.refId === co.id),
    );
    return Boolean(refAsset?.pledgedByContractId);
  }

  function handleRegisterCompany() {
    const res = registerCompanyEntry({
      name: coName,
      industry: coIndustry,
      scale: coScale,
      ownerId: USER_ACCOUNT_ID,
      ownerName: hot.ownerName,
      ownerStake: Math.max(0.01, Math.min(1, (Number(coStakePct) || 75) / 100)),
      valuation: toPositiveInt(coValuationText) || undefined,
      wantListed: coWantListed,
    });
    if (!res.ok) {
      onChanged(res.error || "登记公司失败");
      return;
    }
    setShowRegister(false);
    setCoName("");
    onChanged(
      res.company?.isListed
        ? `公司「${res.company.name}」已登记并挂牌上市（${res.company.stockCode}）`
        : `公司「${res.company?.name}」已登记入册`,
    );
  }

  async function handleGenerateNpcCompany() {
    if (!npcName.trim()) return;
    setNpcLoading(true);
    const res = await getOrGenerateNpcCompany(npcName.trim(), npcHint.trim() || undefined);
    setNpcLoading(false);
    if (!res.ok) {
      onChanged(res.error || "生成失败");
      return;
    }
    setShowNpcGen(false);
    setNpcName("");
    setNpcHint("");
    onChanged(
      res.cached
        ? `已命中缓存公司「${res.company?.name}」`
        : `已生成 NPC 公司「${res.company?.name}」`,
    );
  }

  const canCurrentScaleList =
    SCALE_ORDER[coScale] >= SCALE_ORDER[registry.listingMinScale || "large"];

  return (
    <div className="flex flex-col gap-3 pb-4">
      {/* ── 头部总览与筛选 ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 ts-14 font-bold text-[var(--c-text-title)]">
            <Building2 size={16} className="text-[var(--c-icon-active)]" />
            公司注册表（{registry.companies.length}/{MAX_COMPANIES}）
          </div>
          <span className="ts-10 px-2 py-0.5 rounded-full bg-[var(--c-input)] opacity-75">
            上市门槛：{SCALE_LABELS[registry.listingMinScale || "large"]}+
          </span>
        </div>

        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {([
            ["all", "全部公司"],
            ["mine", "当前账户名下"],
            ["listed", "已上市"],
            ["npc", "NPC公司"],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className="px-3 py-1 rounded-full ts-11 font-semibold shrink-0"
              style={{
                background: filter === key ? "var(--c-icon-active)" : "var(--c-input)",
                color: filter === key ? "#fff" : "var(--c-text-title)",
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {!readOnly ? (
          <div className="grid grid-cols-2 gap-2 pt-0.5">
            <button
              type="button"
              onClick={() => {
                setShowRegister(v => !v);
                setShowNpcGen(false);
              }}
              className="py-1.5 rounded-xl bg-[var(--c-input)] ts-12 font-semibold text-[var(--c-icon-active)] flex items-center justify-center gap-1"
            >
              <Plus size={13} /> 登记我的公司
            </button>
            <button
              type="button"
              onClick={() => {
                setShowNpcGen(v => !v);
                setShowRegister(false);
              }}
              className="py-1.5 rounded-xl bg-[var(--c-input)] ts-12 font-semibold text-[var(--c-text-title)] flex items-center justify-center gap-1"
            >
              <Sparkles size={13} /> 生成 NPC 公司
            </button>
          </div>
        ) : null}

        {showRegister && !readOnly ? (
          <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2">
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={coName}
                onChange={e => setCoName(e.target.value)}
                maxLength={18}
                placeholder="公司全称"
                className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
              <input
                type="text"
                value={coIndustry}
                onChange={e => setCoIndustry(e.target.value)}
                maxLength={12}
                placeholder="所属行业"
                className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
            </div>

            <div className="grid grid-cols-3 gap-2">
              <select
                value={coScale}
                onChange={e => setCoScale(e.target.value as CompanyScale)}
                className="rounded-xl px-2 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              >
                {ALL_SCALES.map(s => (
                  <option key={s} value={s}>
                    {SCALE_LABELS[s]}
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={1}
                max={100}
                value={coStakePct}
                onChange={e => setCoStakePct(e.target.value)}
                placeholder="持股%"
                className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
              <input
                type="number"
                min={50000}
                step={100000}
                value={coValuationText}
                onChange={e => setCoValuationText(e.target.value)}
                placeholder="估值(元)"
                className="rounded-xl px-2.5 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
              />
            </div>

            <label className="flex items-center gap-2 ts-11">
              <input
                type="checkbox"
                checked={coWantListed && canCurrentScaleList}
                disabled={!canCurrentScaleList}
                onChange={e => setCoWantListed(e.target.checked)}
                className="accent-[var(--c-icon-active)]"
              />
              <span>
                {canCurrentScaleList
                  ? "达到上市门槛，同步挂牌进入股市（锚点股）"
                  : `当前规模「${SCALE_LABELS[coScale]}」未达上市门槛（需 ${SCALE_LABELS[registry.listingMinScale || "large"]} 及以上）`}
              </span>
            </label>

            <button
              type="button"
              onClick={handleRegisterCompany}
              className="py-2 rounded-xl ts-12 font-bold text-white"
              style={{ background: "var(--c-icon-active)" }}
            >
              确认登记
            </button>
          </div>
        ) : null}

        {showNpcGen && !readOnly ? (
          <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2">
            <input
              type="text"
              value={npcName}
              onChange={e => setNpcName(e.target.value)}
              maxLength={12}
              placeholder="NPC 姓名（如：陆沉舟、周总监）"
              className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
            />
            <input
              type="text"
              value={npcHint}
              onChange={e => setNpcHint(e.target.value)}
              maxLength={120}
              placeholder="剧情线索（可选，如：做新能源电池的上市公司老板）"
              className="rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
            />
            <button
              type="button"
              disabled={npcLoading || !npcName.trim()}
              onClick={() => void handleGenerateNpcCompany()}
              className="py-2 rounded-xl ts-12 font-bold text-white disabled:opacity-50"
              style={{ background: "var(--c-icon-active)" }}
            >
              {npcLoading ? "正在按需生成..." : "AI 生成并写入注册表"}
            </button>
          </div>
        ) : null}
      </section>

      {/* ── 公司列表 ── */}
      {filteredCompanies.length === 0 ? (
        <div className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-6 text-center ts-12 opacity-60">
          当前筛选下暂无公司档案
        </div>
      ) : (
        filteredCompanies.map(co => {
          const liveVal = getLiveValuation(co);
          const ownerVal = Math.round(liveVal * co.ownerStake);
          const isMine = co.ownerId === accountId && !readOnly;
          const pledged = isCompanyPledged(co);
          const reduceRatio = Math.max(0.01, Math.min(0.2, (Number(reducePctText) || 5) / 100));
          const estProceeds = Math.round(liveVal * reduceRatio * 0.98);

          return (
            <section
              key={co.id}
              className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="ts-14 font-bold text-[var(--c-text-title)] flex items-center gap-1.5 flex-wrap">
                    <span>{co.name}</span>
                    <span className="px-1.5 py-0.5 rounded-md ts-10 bg-[var(--c-input)] opacity-80">
                      {SCALE_LABELS[co.scale]}
                    </span>
                    {co.isListed && co.stockCode ? (
                      <button
                        type="button"
                        onClick={() => onJumpToStock(co.stockCode!)}
                        className="px-1.5 py-0.5 rounded-md ts-10 font-bold text-white inline-flex items-center gap-0.5"
                        style={{ background: "var(--c-icon-active)" }}
                      >
                        <TrendingUp size={10} /> {co.stockCode}
                      </button>
                    ) : null}
                    {pledged ? (
                      <span className="px-1.5 py-0.5 rounded-md ts-10 text-white bg-[var(--c-danger)] inline-flex items-center gap-0.5">
                        <Lock size={10} /> 已抵押
                      </span>
                    ) : null}
                  </div>
                  <div className="ts-11 opacity-65 mt-0.5">
                    {co.industry} · 老板：{co.ownerName}（持股 {Math.round(co.ownerStake * 100)}%）
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <div className="ts-14 font-extrabold text-[var(--c-text-title)]">
                    {formatCnyInt(liveVal)}
                  </div>
                  <div className="ts-10 opacity-60">
                    {co.isListed ? "实时市值" : "公司估值"}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)] ts-11">
                <span className="opacity-70">
                  老板权益估值：{formatCnyInt(ownerVal)}
                </span>
                {isMine ? (
                  <button
                    type="button"
                    disabled={pledged || co.ownerStake <= 0.02}
                    onClick={() => {
                      setReduceCompanyId(reduceCompanyId === co.id ? null : co.id);
                      setReducePctText("5");
                    }}
                    className="px-2.5 py-1 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] disabled:opacity-40 inline-flex items-center gap-1"
                  >
                    <ArrowDownRight size={12} /> {pledged ? "抵押中禁减持" : "减持套现"}
                  </button>
                ) : null}
              </div>

              {isMine && reduceCompanyId === co.id && !pledged ? (
                <div className="rounded-2xl bg-[var(--c-input)] p-3 flex flex-col gap-2">
                  <div className="ts-11 opacity-75">
                    单次可减持 1%~20%（不可超过当前持股 {Math.round(co.ownerStake * 100)}%），按大宗交易 98% 折价直接变现至现金。
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      max={Math.min(20, Math.floor(co.ownerStake * 100) - 1)}
                      step={1}
                      value={reducePctText}
                      onChange={e => setReducePctText(e.target.value)}
                      className="w-24 rounded-xl px-2.5 py-1.5 ts-12 bg-[var(--c-card)] border border-[var(--c-card-border)]"
                    />
                    <span className="ts-11 opacity-75 flex-1">
                      % · 预计到账 {formatCnyInt(estProceeds)}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        const res = reduceOwnerCompanyStake({
                          accountId,
                          companyId: co.id,
                          reduceRatio,
                        });
                        if (res.ok) setReduceCompanyId(null);
                        onChanged(
                          res.ok
                            ? `已减持并套现 ${formatCnyInt(res.proceeds || 0)}，剩余持股 ${Math.round((res.remainingStake || 0) * 100)}%`
                            : res.error || "减持失败",
                        );
                      }}
                      className="px-3 py-1.5 rounded-xl ts-12 font-bold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      确认减持
                    </button>
                  </div>
                </div>
              ) : null}
            </section>
          );
        })
      )}
    </div>
  );
}
