"use client";

import { useMemo, useState } from "react";
import {
  ArrowDownRight,
  Building2,
  ChevronRight,
  Loader2,
  Lock,
  Plus,
  RefreshCw,
  Sparkles,
  TrendingUp,
  X,
} from "lucide-react";

import { formatCnyInt, toPositiveInt } from "@/lib/account-storage";
import { USER_ACCOUNT_ID, type AccountHotState } from "@/lib/account-types";
import {
  getOrGenerateNpcCompany,
  loadCompanyDetailArchive,
  loadOrGenerateCompanyDetail,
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
import type { CompanyDetailArchive, CompanyRegistryEntry, CompanyScale } from "@/lib/finance-types";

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

  // 公司永久详情页弹窗（点入立刻加载或调用 API 生成并永久保存，支持手动刷新删旧换新）
  const [detailCompany, setDetailCompany] = useState<CompanyRegistryEntry | null>(null);
  const [detailArchive, setDetailArchive] = useState<CompanyDetailArchive | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  async function openCompanyDetail(co: CompanyRegistryEntry, forceRefresh = false) {
    setDetailCompany(co);
    setDetailError(null);
    if (!forceRefresh) {
      const existing = loadCompanyDetailArchive(co.id);
      if (existing) {
        setDetailArchive(existing);
        setDetailLoading(false);
        return;
      }
    } else {
      setDetailArchive(null);
    }
    setDetailLoading(true);
    const res = await loadOrGenerateCompanyDetail(co.id, forceRefresh);
    setDetailLoading(false);
    if (res.detail) {
      setDetailArchive(res.detail);
      if (forceRefresh) onChanged(`已删除旧档案并刷新「${co.name}」详情`);
    }
    if (!res.ok && res.error) {
      setDetailError(res.error);
    }
  }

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
                <span className="opacity-70 truncate">
                  老板权益估值：{formatCnyInt(ownerVal)}
                </span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => void openCompanyDetail(co, false)}
                    className="px-2.5 py-1 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-text-title)] inline-flex items-center gap-0.5"
                  >
                    详情档案 <ChevronRight size={12} />
                  </button>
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

      {/* ── 公司永久详情页弹窗（点入立刻调 API 生成并永久保存，点击刷新删旧重生成） ── */}
      {detailCompany ? (
        <div
          className="fixed inset-0 z-[165] flex items-center justify-center px-3 pt-10 pb-8"
          style={{ background: "rgba(0,0,0,0.48)" }}
          role="presentation"
          onClick={() => setDetailCompany(null)}
        >
          <div
            className="w-full max-h-[82%] rounded-[26px] bg-[var(--c-card)] border border-[var(--c-card-border)] shadow-2xl flex flex-col overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-4 pt-4 pb-3 border-b border-[color-mix(in_srgb,var(--c-card-border)_55%,transparent)] flex items-start justify-between gap-2 shrink-0">
              <div className="min-w-0">
                <div className="ts-16 font-bold text-[var(--c-text-title)] flex items-center gap-1.5 flex-wrap">
                  <span>{detailCompany.name}</span>
                  <span className="ts-10 px-1.5 py-0.5 rounded bg-[var(--c-input)] opacity-80">
                    {SCALE_LABELS[detailCompany.scale]}
                  </span>
                  {detailCompany.isListed && detailCompany.stockCode ? (
                    <span
                      className="ts-10 px-1.5 py-0.5 rounded font-bold text-white"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      {detailCompany.stockCode}
                    </span>
                  ) : null}
                </div>
                <div className="ts-11 opacity-65 mt-0.5">
                  {detailCompany.industry} · 实控人：{detailCompany.ownerName}（持股 {Math.round(detailCompany.ownerStake * 100)}%）
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={detailLoading}
                  onClick={() => void openCompanyDetail(detailCompany, true)}
                  className="px-2.5 py-1.5 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] inline-flex items-center gap-1 disabled:opacity-50"
                  title="删除旧详情数据并重新调用 API 生成"
                >
                  <RefreshCw size={12} className={detailLoading ? "animate-spin" : ""} />
                  刷新
                </button>
                <button
                  type="button"
                  onClick={() => setDetailCompany(null)}
                  className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-input)]"
                  aria-label="关闭"
                >
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="p-4 flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 bg-[var(--c-page-body-bg)]">
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3">
                  <div className="ts-10 opacity-60">{detailCompany.isListed ? "实时总市值" : "当前估值"}</div>
                  <div className="ts-15 font-extrabold text-[var(--c-text-title)] mt-0.5">
                    {formatCnyInt(getLiveValuation(detailCompany))}
                  </div>
                </div>
                <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3">
                  <div className="ts-10 opacity-60">实控人权益估值</div>
                  <div className="ts-15 font-extrabold text-[var(--c-text-title)] mt-0.5">
                    {formatCnyInt(Math.round(getLiveValuation(detailCompany) * detailCompany.ownerStake))}
                  </div>
                </div>
              </div>

              {detailLoading ? (
                <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-6 flex flex-col items-center gap-2 text-center">
                  <Loader2 size={24} className="animate-spin text-[var(--c-icon-active)]" />
                  <div className="ts-13 font-semibold text-[var(--c-text-title)]">
                    正在调用金融 AI 生成「{detailCompany.name}」详情档案…
                  </div>
                  <div className="ts-11 opacity-60">生成后将永久保存，后续点击无需重复调用，支持随时手动刷新</div>
                </div>
              ) : detailError && !detailArchive ? (
                <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-5 flex flex-col items-center gap-2 text-center">
                  <div className="ts-12 text-[var(--c-danger)]">{detailError}</div>
                  <button
                    type="button"
                    onClick={() => void openCompanyDetail(detailCompany, true)}
                    className="px-3.5 py-1.5 rounded-xl ts-12 font-bold text-white"
                    style={{ background: "var(--c-icon-active)" }}
                  >
                    重试生成
                  </button>
                </div>
              ) : detailArchive ? (
                <>
                  <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="ts-12 font-bold text-[var(--c-text-title)]">公司概况</span>
                      <span className="ts-10 opacity-55">
                        永久存档 · {(detailArchive.generatedAt || "").slice(0, 10)}
                      </span>
                    </div>
                    <p className="ts-12 leading-relaxed text-[var(--c-text)]">{detailArchive.summary}</p>
                    <div className="grid grid-cols-3 gap-1.5 pt-1 border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)] ts-10">
                      <div>
                        <div className="opacity-55">总部</div>
                        <div className="font-semibold truncate">{detailArchive.headquarters || "本地"}</div>
                      </div>
                      <div>
                        <div className="opacity-55">成立</div>
                        <div className="font-semibold truncate">{detailArchive.foundedYear || "—"}</div>
                      </div>
                      <div>
                        <div className="opacity-55">规模</div>
                        <div className="font-semibold truncate">{detailArchive.employeeScale || "—"}</div>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-1.5">
                    <div className="ts-12 font-bold text-[var(--c-text-title)]">主营业务与核心优势</div>
                    <p className="ts-12 leading-relaxed text-[var(--c-text)]">{detailArchive.mainBusiness}</p>
                  </div>

                  <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-1.5">
                    <div className="ts-12 font-bold text-[var(--c-text-title)]">经营与财务现状</div>
                    <p className="ts-12 leading-relaxed text-[var(--c-text)]">{detailArchive.financialStatus}</p>
                  </div>

                  <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-1.5">
                    <div className="ts-12 font-bold text-[var(--c-text-title)]">管理层与风格</div>
                    <p className="ts-12 leading-relaxed text-[var(--c-text)]">{detailArchive.leadershipStyle}</p>
                  </div>

                  {detailArchive.recentEvents?.length ? (
                    <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-1.5">
                      <div className="ts-12 font-bold text-[var(--c-text-title)]">近期动态与大事件</div>
                      {detailArchive.recentEvents.map((ev, idx) => (
                        <div key={idx} className="ts-12 leading-relaxed text-[var(--c-text)] opacity-85">
                          • {ev}
                        </div>
                      ))}
                    </div>
                  ) : null}

                  {detailCompany.isListed && detailCompany.stockCode ? (
                    <button
                      type="button"
                      onClick={() => {
                        const code = detailCompany.stockCode!;
                        setDetailCompany(null);
                        onJumpToStock(code);
                      }}
                      className="w-full py-2.5 rounded-2xl ts-13 font-bold text-white inline-flex items-center justify-center gap-1.5"
                      style={{ background: "var(--c-icon-active)" }}
                    >
                      <TrendingUp size={15} /> 前往股市查看 {detailCompany.stockCode} 行情
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
