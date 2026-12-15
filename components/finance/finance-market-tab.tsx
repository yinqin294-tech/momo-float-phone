"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Flame,
  RefreshCw,
  Sparkles,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";

import { formatIsoDate } from "@/lib/calendar-utils";
import { formatCnyInt, toPositiveInt } from "@/lib/account-storage";
import type { AccountHotState } from "@/lib/account-types";
import {
  buyStock,
  estimateStockTrade,
  loadOrGenerateStockBriefAndNews,
  refreshPasserbyStocks,
  sellStock,
  settleStockMarketLazily,
} from "@/lib/finance-market-engine";
import { computeAccountStockMarketValue, loadStockMarket } from "@/lib/finance-storage";
import type { AccountFinanceHot, StockItem } from "@/lib/finance-types";

type FinanceMarketTabProps = {
  accountId: string;
  hot: AccountHotState;
  fin: AccountFinanceHot;
  readOnly: boolean;
  focusStockCode?: string | null;
  onFocusConsumed?: () => void;
  onChanged: (msg?: string) => void;
};

function Sparkline({
  data,
  isUp,
  width = 72,
  height = 28,
}: {
  data: number[];
  isUp: boolean;
  width?: number;
  height?: number;
}) {
  const pts = data.length >= 2 ? data : [data[0] || 10, data[0] || 10];
  const min = Math.min(...pts);
  const max = Math.max(...pts);
  const span = max - min || 1;
  const pad = 2;
  const stepX = (width - pad * 2) / Math.max(1, pts.length - 1);
  const points = pts
    .map((v, i) => {
      const x = pad + i * stepX;
      const y = height - pad - ((v - min) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const color = isUp ? "#e11d48" : "#059669";

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="shrink-0">
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points}
      />
    </svg>
  );
}

export function FinanceMarketTab({
  accountId,
  hot,
  fin,
  readOnly,
  focusStockCode,
  onFocusConsumed,
  onChanged,
}: FinanceMarketTabProps) {
  const market = useMemo(() => settleStockMarketLazily(), [fin.updatedAt, hot.updatedAt]);
  const [filter, setFilter] = useState<"all" | "holdings" | "anchor" | "passerby">("all");
  const [selectedCode, setSelectedCode] = useState<string | null>(null);
  const [tradeSide, setTradeSide] = useState<"buy" | "sell">("buy");
  const [sharesText, setSharesText] = useState("100");
  const [briefLoading, setBriefLoading] = useState(false);
  const [refreshingPool, setRefreshingPool] = useState(false);
  const [briefStockOverride, setBriefStockOverride] = useState<StockItem | null>(null);

  useEffect(() => {
    if (focusStockCode) {
      setSelectedCode(focusStockCode);
      setBriefStockOverride(null);
      onFocusConsumed?.();
    }
  }, [focusStockCode, onFocusConsumed]);

  const holdingMap = useMemo(() => new Map(fin.holdings.map(h => [h.code, h])), [fin.holdings]);
  const totalMarketValue = useMemo(() => computeAccountStockMarketValue(fin), [fin, market.updatedAt]);
  const totalCost = useMemo(
    () => Math.round(fin.holdings.reduce((s, h) => s + h.shares * h.avgCost, 0)),
    [fin.holdings],
  );
  const totalPnl = totalMarketValue - totalCost;
  const totalPnlPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;

  const filteredStocks = useMemo(() => {
    return market.stocks.filter(st => {
      if (filter === "holdings") return (holdingMap.get(st.code)?.shares || 0) > 0;
      if (filter === "anchor") return st.isAnchor;
      if (filter === "passerby") return !st.isAnchor;
      return true;
    });
  }, [market.stocks, filter, holdingMap]);

  const selectedStock: StockItem | null = useMemo(() => {
    if (!selectedCode) return null;
    if (briefStockOverride && briefStockOverride.code === selectedCode) return briefStockOverride;
    return loadStockMarket().stocks.find(s => s.code === selectedCode) || null;
  }, [selectedCode, briefStockOverride, market.updatedAt]);

  const selectedHolding = selectedStock ? holdingMap.get(selectedStock.code) : undefined;
  const todayIso = formatIsoDate(new Date());
  const todayUsedTrades =
    selectedHolding?.todayTradeDate === todayIso ? selectedHolding.todayTradeCount || 0 : 0;

  const tradeEstimate = useMemo(() => {
    if (!selectedStock) return null;
    const qty = toPositiveInt(sharesText);
    if (qty <= 0) return null;
    return estimateStockTrade(selectedStock.code, tradeSide, qty);
  }, [selectedStock, tradeSide, sharesText]);

  async function handleLoadBrief(forceRefresh = false) {
    if (!selectedStock) return;
    setBriefLoading(true);
    const res = await loadOrGenerateStockBriefAndNews(selectedStock.code, forceRefresh);
    setBriefLoading(false);
    if (res.stock) {
      setBriefStockOverride(res.stock);
    }
    if (!res.ok && res.error) {
      onChanged(res.error);
    } else if (!res.cached) {
      onChanged("已更新个股简报与快讯");
    }
  }

  function handleSubmitTrade() {
    if (!selectedStock) return;
    const qty = toPositiveInt(sharesText);
    if (qty <= 0) {
      onChanged("请输入正整数股数");
      return;
    }
    const res =
      tradeSide === "buy"
        ? buyStock(accountId, selectedStock.code, qty)
        : sellStock(accountId, selectedStock.code, qty);
    if (!res.ok) {
      onChanged(res.error || "交易失败");
      return;
    }
    onChanged(
      tradeSide === "buy"
        ? `买入 ${selectedStock.name} ${qty} 股，实付 ${formatCnyInt(res.cost || 0)}（含费 ¥${res.fee || 0}）`
        : `卖出 ${selectedStock.name} ${qty} 股，到账 ${formatCnyInt(res.proceeds || 0)}（扣费 ¥${res.fee || 0}）`,
    );
  }

  return (
    <div className="flex flex-col gap-3 pb-4">
      {/* ── 持仓汇总卡 ── */}
      <section className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-4 flex flex-col gap-2.5">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="ts-11 opacity-65">股票持仓总市值（{fin.holdings.length} 只）</div>
            <div className="ts-22 font-extrabold text-[var(--c-text-title)] mt-0.5">
              {formatCnyInt(totalMarketValue)}
            </div>
          </div>
          <div className="text-right">
            <div className="ts-11 opacity-65">持仓浮动盈亏</div>
            <div
              className="ts-15 font-extrabold mt-0.5"
              style={{ color: totalPnl >= 0 ? "#e11d48" : "#059669" }}
            >
              {totalPnl >= 0 ? "+" : ""}
              {formatCnyInt(totalPnl)}
              {totalCost > 0 ? ` (${totalPnlPct >= 0 ? "+" : ""}${totalPnlPct.toFixed(1)}%)` : ""}
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 ts-11 opacity-70 pt-1 border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)]">
          <span>可用现金 {formatCnyInt(hot.cash)}</span>
          <span>
            手续费 {(market.feeRate * 100).toFixed(2)}% · 日限 {market.dailyTradeLimitPerStock} 次/股
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex items-center gap-1.5 overflow-x-auto">
            {([
              ["all", `全部 (${market.stocks.length})`],
              ["holdings", `持仓 (${fin.holdings.length})`],
              ["anchor", "锚点股"],
              ["passerby", "路人股"],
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
            <button
              type="button"
              disabled={refreshingPool}
              onClick={async () => {
                setRefreshingPool(true);
                const res = await refreshPasserbyStocks();
                setRefreshingPool(false);
                onChanged(
                  res.replacedCount > 0
                    ? `已换血 ${res.replacedCount} 只未持仓路人股（锚点股与持仓保留）`
                    : "当前池中无可替换的未持仓路人股",
                );
              }}
              className="px-2.5 py-1 rounded-full bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] shrink-0 inline-flex items-center gap-1 disabled:opacity-50"
              title="更换未持仓的路人股（保留锚点股和已有持仓）"
            >
              <RefreshCw size={11} className={refreshingPool ? "animate-spin" : ""} />
              {refreshingPool ? "换血中" : "换一批"}
            </button>
          ) : null}
        </div>
      </section>

      {/* ── 行情列表 ── */}
      <div className="flex flex-col gap-2">
        {filteredStocks.length === 0 ? (
          <div className="rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-6 text-center ts-12 opacity-60">
            当前筛选下暂无股票
          </div>
        ) : (
          filteredStocks.map(stock => {
            const pct = stock.prevClose > 0 ? ((stock.price - stock.prevClose) / stock.prevClose) * 100 : 0;
            const isUp = pct >= 0;
            const holding = holdingMap.get(stock.code);
            return (
              <button
                key={stock.code}
                type="button"
                onClick={() => {
                  setSelectedCode(stock.code);
                  setBriefStockOverride(null);
                  setTradeSide("buy");
                  setSharesText("100");
                }}
                className="w-full text-left rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] px-3.5 py-3 flex items-center gap-3 active:scale-[0.99] transition-transform"
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="ts-14 font-bold text-[var(--c-text-title)] truncate">{stock.name}</span>
                    <span className="ts-10 px-1.5 py-0.5 rounded bg-[var(--c-input)] opacity-75">
                      {stock.code}
                    </span>
                    {stock.isAnchor ? (
                      <span
                        className="ts-10 px-1.5 py-0.5 rounded font-semibold text-white"
                        style={{ background: "var(--c-icon-active)" }}
                      >
                        {stock.ownerName ? `${stock.ownerName}公司` : "锚点"}
                      </span>
                    ) : null}
                  </div>
                  <div className="ts-11 opacity-65 mt-0.5 flex items-center gap-2">
                    <span>{stock.industry}</span>
                    <span className="inline-flex items-center gap-0.5">
                      <Flame size={10} /> {stock.heat}
                    </span>
                    {holding ? (
                      <span className="text-[var(--c-icon-active)] font-semibold">
                        持 {holding.shares} 股
                      </span>
                    ) : null}
                  </div>
                </div>

                <Sparkline data={stock.history30} isUp={isUp} />

                <div className="text-right shrink-0 w-[72px]">
                  <div className="ts-14 font-extrabold text-[var(--c-text-title)]">
                    ¥{stock.price.toFixed(2)}
                  </div>
                  <div
                    className="ts-11 font-bold inline-flex items-center gap-0.5"
                    style={{ color: isUp ? "#e11d48" : "#059669" }}
                  >
                    {isUp ? <TrendingUp size={11} /> : <TrendingDown size={11} />}
                    {isUp ? "+" : ""}
                    {pct.toFixed(2)}%
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* ── 个股详情与交易弹窗 ── */}
      {selectedStock ? (
        <div
          className="fixed inset-0 z-[155] flex items-center justify-center px-3 pt-10 pb-8"
          style={{ background: "rgba(0,0,0,0.45)" }}
          role="presentation"
          onClick={() => setSelectedCode(null)}
        >
          <div
            className="w-full max-h-[82%] rounded-[26px] bg-[var(--c-card)] border border-[var(--c-card-border)] shadow-2xl flex flex-col overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            <div className="px-4 pt-4 pb-3 border-b border-[color-mix(in_srgb,var(--c-card-border)_55%,transparent)] flex items-start justify-between gap-2 shrink-0">
              <div className="min-w-0">
                <div className="ts-16 font-bold text-[var(--c-text-title)] flex items-center gap-1.5">
                  <span>{selectedStock.name}</span>
                  <span className="ts-11 px-1.5 py-0.5 rounded bg-[var(--c-input)] opacity-75">
                    {selectedStock.code}
                  </span>
                </div>
                <div className="ts-11 opacity-65 mt-0.5">
                  {selectedStock.industry}
                  {selectedStock.ownerName ? ` · 控股人：${selectedStock.ownerName}` : " · 公开路人股"}
                  {" · "}热度 {selectedStock.heat}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedCode(null)}
                className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-input)]"
                aria-label="关闭"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-4 flex-1 min-h-0 overflow-y-auto flex flex-col gap-3 bg-[var(--c-page-body-bg)]">
              {/* 价格与 30 日走势 */}
              {(() => {
                const pct =
                  selectedStock.prevClose > 0
                    ? ((selectedStock.price - selectedStock.prevClose) / selectedStock.prevClose) * 100
                    : 0;
                const isUp = pct >= 0;
                const high30 = Math.max(...selectedStock.history30, selectedStock.price);
                const low30 = Math.min(...selectedStock.history30, selectedStock.price);
                return (
                  <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-2">
                    <div className="flex items-end justify-between gap-2">
                      <div>
                        <div className="ts-24 font-extrabold" style={{ color: isUp ? "#e11d48" : "#059669" }}>
                          ¥{selectedStock.price.toFixed(2)}
                        </div>
                        <div className="ts-12 font-semibold" style={{ color: isUp ? "#e11d48" : "#059669" }}>
                          {isUp ? "+" : ""}
                          {pct.toFixed(2)}%（昨收 ¥{selectedStock.prevClose.toFixed(2)}）
                        </div>
                      </div>
                      <div className="text-right ts-11 opacity-65">
                        <div>30日高 ¥{high30.toFixed(2)}</div>
                        <div>30日低 ¥{low30.toFixed(2)}</div>
                      </div>
                    </div>
                    <div className="w-full flex justify-center py-1">
                      <Sparkline data={selectedStock.history30} isUp={isUp} width={280} height={72} />
                    </div>
                  </div>
                );
              })()}

              {/* 当前持仓 */}
              {selectedHolding ? (
                <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] px-3.5 py-2.5 flex items-center justify-between gap-2 ts-12">
                  <div>
                    <div className="font-bold text-[var(--c-text-title)]">
                      持仓 {selectedHolding.shares} 股 · 成本 ¥{selectedHolding.avgCost.toFixed(2)}
                    </div>
                    <div className="ts-10 opacity-65">
                      今日已交易 {todayUsedTrades}/{market.dailyTradeLimitPerStock} 次
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-bold text-[var(--c-text-title)]">
                      市值 {formatCnyInt(Math.round(selectedHolding.shares * selectedStock.price))}
                    </div>
                    {(() => {
                      const pnl = Math.round(
                        (selectedStock.price - selectedHolding.avgCost) * selectedHolding.shares,
                      );
                      return (
                        <div
                          className="ts-11 font-bold"
                          style={{ color: pnl >= 0 ? "#e11d48" : "#059669" }}
                        >
                          {pnl >= 0 ? "+" : ""}
                          {formatCnyInt(pnl)}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              ) : null}

              {/* 买卖下单区 */}
              {!readOnly ? (
                <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-2.5">
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setTradeSide("buy")}
                      className="py-1.5 rounded-xl ts-12 font-bold"
                      style={{
                        background: tradeSide === "buy" ? "#e11d48" : "var(--c-input)",
                        color: tradeSide === "buy" ? "#fff" : "var(--c-text-title)",
                      }}
                    >
                      买入
                    </button>
                    <button
                      type="button"
                      onClick={() => setTradeSide("sell")}
                      className="py-1.5 rounded-xl ts-12 font-bold"
                      style={{
                        background: tradeSide === "sell" ? "#059669" : "var(--c-input)",
                        color: tradeSide === "sell" ? "#fff" : "var(--c-text-title)",
                      }}
                    >
                      卖出
                    </button>
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      step={10}
                      value={sharesText}
                      onChange={e => setSharesText(e.target.value)}
                      placeholder="股数"
                      className="flex-1 rounded-xl px-3 py-2 ts-13 font-semibold bg-[var(--c-input)] text-[var(--c-text-title)]"
                    />
                    <div className="flex items-center gap-1 shrink-0">
                      {tradeSide === "buy" ? (
                        <>
                          {[100, 500].map(q => (
                            <button
                              key={q}
                              type="button"
                              onClick={() => setSharesText(String(q))}
                              className="px-2 py-1.5 rounded-lg bg-[var(--c-input)] ts-11 font-semibold"
                            >
                              {q}
                            </button>
                          ))}
                          <button
                            type="button"
                            onClick={() => {
                              const maxQ = Math.floor(
                                hot.cash / (selectedStock.price * (1 + (market.feeRate || 0.001))),
                              );
                              setSharesText(String(Math.max(1, maxQ)));
                            }}
                            className="px-2 py-1.5 rounded-lg bg-[var(--c-input)] ts-11 font-semibold"
                          >
                            满仓
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() =>
                              setSharesText(String(Math.max(1, Math.floor((selectedHolding?.shares || 0) / 2))))
                            }
                            className="px-2 py-1.5 rounded-lg bg-[var(--c-input)] ts-11 font-semibold"
                          >
                            半仓
                          </button>
                          <button
                            type="button"
                            onClick={() => setSharesText(String(selectedHolding?.shares || 0))}
                            className="px-2 py-1.5 rounded-lg bg-[var(--c-input)] ts-11 font-semibold"
                          >
                            全卖
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {tradeEstimate?.ok ? (
                    <div className="ts-11 opacity-75 flex items-center justify-between">
                      <span>
                        成交额 {formatCnyInt(tradeEstimate.grossAmount)} · 手续费 ¥{tradeEstimate.fee}
                      </span>
                      <span className="font-bold text-[var(--c-text-title)]">
                        {tradeSide === "buy" ? "实付" : "实收"} {formatCnyInt(tradeEstimate.netCashImpact)}
                      </span>
                    </div>
                  ) : null}

                  <button
                    type="button"
                    onClick={handleSubmitTrade}
                    className="w-full py-2.5 rounded-xl ts-13 font-bold text-white"
                    style={{ background: tradeSide === "buy" ? "#e11d48" : "#059669" }}
                  >
                    确认{tradeSide === "buy" ? "买入" : "卖出"} {toPositiveInt(sharesText)} 股
                  </button>
                </div>
              ) : null}

              {/* 个股 AI 简报与快讯（缓存 3 天，点开才调 AI） */}
              <div className="rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] p-3.5 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="ts-12 font-bold text-[var(--c-text-title)] flex items-center gap-1">
                    <Sparkles size={13} className="text-[var(--c-icon-active)]" />
                    公司简报与快讯（缓存3天）
                  </div>
                  <button
                    type="button"
                    disabled={briefLoading}
                    onClick={() => void handleLoadBrief(Boolean(selectedStock.brief))}
                    className="px-2.5 py-1 rounded-xl bg-[var(--c-input)] ts-11 font-semibold text-[var(--c-icon-active)] inline-flex items-center gap-1 disabled:opacity-50"
                  >
                    <RefreshCw size={11} className={briefLoading ? "animate-spin" : ""} />
                    {briefLoading ? "生成中" : selectedStock.brief ? "刷新简报" : "生成简报"}
                  </button>
                </div>

                {selectedStock.brief ? (
                  <>
                    <p className="ts-12 leading-relaxed text-[var(--c-text)]">{selectedStock.brief}</p>
                    {selectedStock.news?.length ? (
                      <div className="flex flex-col gap-1 pt-1 border-t border-[color-mix(in_srgb,var(--c-card-border)_45%,transparent)]">
                        {selectedStock.news.map((item, i) => (
                          <div key={i} className="ts-11 opacity-75">
                            • {item}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </>
                ) : (
                  <div className="ts-11 opacity-60">
                    尚未加载该股简报，点击右上角按钮按需调用金融 AI 生成（不自动消耗额度）。
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
