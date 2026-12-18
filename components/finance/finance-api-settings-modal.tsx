"use client";

import { useMemo, useState } from "react";
import { Check, Cpu, RefreshCw, Settings2, Sparkles, X } from "lucide-react";

import { loadApiConfigs } from "@/lib/settings-storage";
import { generateBankProfileWithAI } from "@/lib/finance-bank-engine";
import { updateListingMinScale } from "@/lib/finance-company-engine";
import { updateStockMarketSettings } from "@/lib/finance-market-engine";
import {
  SCALE_LABELS,
  loadBankProfile,
  loadCompanyRegistry,
  loadFinanceApiBind,
  loadFinanceGlobalSettings,
  loadStockMarket,
  saveFinanceApiBind,
  saveFinanceGlobalSettings,
} from "@/lib/finance-storage";
import type {
  AuditFailureStrategy,
  CompanyScale,
  FinanceApiBindConfig,
  RichCardCountTendency,
  SubCardAuditTendency,
} from "@/lib/finance-types";

type FinanceApiSettingsModalProps = {
  onClose: () => void;
  onUpdated?: () => void;
};

const LISTING_SCALE_OPTIONS: CompanyScale[] = ["micro", "medium", "large", "group"];

export function FinanceApiSettingsModal({ onClose, onUpdated }: FinanceApiSettingsModalProps) {
  const apiConfigs = useMemo(() => loadApiConfigs(), []);
  const initialBind = useMemo(() => loadFinanceApiBind(), []);
  const initialMarket = useMemo(() => loadStockMarket(), []);
  const initialRegistry = useMemo(() => loadCompanyRegistry(), []);
  const [bankProfile, setBankProfile] = useState(() => loadBankProfile());

  const [mode, setMode] = useState<FinanceApiBindConfig["mode"]>(initialBind.mode);
  const [apiConfigId, setApiConfigId] = useState<string>(
    initialBind.apiConfigId || apiConfigs[0]?.id || "",
  );
  const [modelOverride, setModelOverride] = useState<string>(initialBind.modelOverride || "");

  // 金融规则可配置参数
  const [feeRatePct, setFeeRatePct] = useState<string>(
    String(Number(((initialMarket.feeRate ?? 0.001) * 100).toFixed(2))),
  );
  const [dailyTradeLimit, setDailyTradeLimit] = useState<string>(
    String(initialMarket.dailyTradeLimitPerStock ?? 10),
  );
  const [listingMinScale, setListingMinScale] = useState<CompanyScale>(
    initialRegistry.listingMinScale || "large",
  );

  // 金融 v2 可调规则
  const initialGlobal = useMemo(() => loadFinanceGlobalSettings(), []);
  const [richCardTendency, setRichCardTendency] = useState<RichCardCountTendency>(initialGlobal.richCardTendency);
  const [largeTransferThreshold, setLargeTransferThreshold] = useState<string>(String(initialGlobal.largeTransferThreshold));
  const [enableSubCardNetwork, setEnableSubCardNetwork] = useState<boolean>(initialGlobal.enableSubCardNetwork);
  const [enablePrivateStashCard, setEnablePrivateStashCard] = useState<boolean>(initialGlobal.enablePrivateStashCard);
  const [historySummaryMonths, setHistorySummaryMonths] = useState<string>(String(initialGlobal.historySummaryMonths));
  const [subCardAuditTendency, setSubCardAuditTendency] = useState<SubCardAuditTendency>(initialGlobal.subCardAuditTendency);
  const [auditFailureStrategy, setAuditFailureStrategy] = useState<AuditFailureStrategy>(initialGlobal.auditFailureStrategy);

  const [generatingBank, setGeneratingBank] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const selectedApi = useMemo(
    () => apiConfigs.find(c => c.id === apiConfigId),
    [apiConfigs, apiConfigId],
  );

  async function handleRegenerateBankProfile() {
    setGeneratingBank(true);
    setStatusNote(null);
    // 先保存当前选择的 API 绑定，确保生成银行画像立刻使用新选择的独立 API
    saveFinanceApiBind({
      mode,
      apiConfigId: mode === "custom" ? apiConfigId : undefined,
      modelOverride: mode === "custom" && modelOverride.trim() ? modelOverride.trim() : undefined,
    });
    const res = await generateBankProfileWithAI();
    setBankProfile(res.profile);
    setGeneratingBank(false);
    setStatusNote(
      res.ok
        ? `已生成银行画像：${res.profile.bankName}（客户经理：${res.profile.managerName}）`
        : res.error || "已使用默认银行画像",
    );
    onUpdated?.();
  }

  function handleSave() {
    saveFinanceApiBind({
      mode,
      apiConfigId: mode === "custom" ? apiConfigId : undefined,
      modelOverride: mode === "custom" && modelOverride.trim() ? modelOverride.trim() : undefined,
    });
    const parsedFee = Math.max(0, Math.min(1, (parseFloat(feeRatePct) || 0.1) / 100));
    const parsedLimit = Math.max(1, Math.min(50, parseInt(dailyTradeLimit, 10) || 10));
    updateStockMarketSettings({
      feeRate: parsedFee,
      dailyTradeLimitPerStock: parsedLimit,
    });
    updateListingMinScale(listingMinScale);
    saveFinanceGlobalSettings({
      richCardTendency,
      largeTransferThreshold: Math.max(500, Math.min(100_000, parseInt(largeTransferThreshold, 10) || 5000)),
      enableSubCardNetwork,
      enablePrivateStashCard,
      historySummaryMonths: Math.max(3, Math.min(6, parseInt(historySummaryMonths, 10) || 4)),
      subCardAuditTendency,
      auditFailureStrategy,
    });
    onUpdated?.();
    onClose();
  }

  return (
    <div
      className="fixed inset-0 z-[260] bg-black/55 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-[400px] max-h-[82vh] rounded-3xl bg-[var(--c-card)] border border-[var(--c-card-border)] shadow-2xl flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[var(--c-card-border)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span
              className="w-8 h-8 rounded-xl flex items-center justify-center"
              style={{
                background: "color-mix(in srgb, var(--c-icon-active) 14%, var(--c-card))",
                color: "var(--c-icon-active)",
              }}
            >
              <Settings2 size={17} />
            </span>
            <div>
              <div className="ts-15 font-bold text-[var(--c-text-title)]">金融与账户独立 API 设置</div>
              <div className="ts-11 text-[var(--c-text)] opacity-60">
                联动「设置 → API 设置」，画像/银行/股市统一调用
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-[var(--c-input)] flex items-center justify-center text-[var(--c-text)]"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
          {/* 1. 独立 API 选择 */}
          <div className="rounded-2xl bg-[var(--c-input)] p-3.5 flex flex-col gap-3">
            <div className="flex items-center gap-1.5 ts-13 font-bold text-[var(--c-text-title)]">
              <Cpu size={15} />
              <span>AI 接口来源（财务画像 / 银行经理 / 股票简报）</span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode("follow_chat")}
                className="px-3 py-2.5 rounded-xl ts-12 font-semibold border text-left flex items-center justify-between"
                style={{
                  background: mode === "follow_chat" ? "var(--c-icon-active)" : "var(--c-card)",
                  color: mode === "follow_chat" ? "#fff" : "var(--c-text-title)",
                  borderColor: mode === "follow_chat" ? "transparent" : "var(--c-card-border)",
                }}
              >
                <span>跟随聊天默认</span>
                {mode === "follow_chat" && <Check size={14} />}
              </button>
              <button
                type="button"
                onClick={() => setMode("custom")}
                className="px-3 py-2.5 rounded-xl ts-12 font-semibold border text-left flex items-center justify-between"
                style={{
                  background: mode === "custom" ? "var(--c-icon-active)" : "var(--c-card)",
                  color: mode === "custom" ? "#fff" : "var(--c-text-title)",
                  borderColor: mode === "custom" ? "transparent" : "var(--c-card-border)",
                }}
              >
                <span>指定独立 API</span>
                {mode === "custom" && <Check size={14} />}
              </button>
            </div>

            {mode === "custom" && (
              <div className="flex flex-col gap-2.5 pt-1">
                <label className="flex flex-col gap-1">
                  <span className="ts-11 text-[var(--c-text)] opacity-70">
                    选择「设置 → API 设置」中已配置的接口
                  </span>
                  {apiConfigs.length === 0 ? (
                    <div className="ts-12 text-[var(--c-danger)] py-1">
                      尚未在「设置 → API 设置」中添加任何 API 配置
                    </div>
                  ) : (
                    <select
                      value={apiConfigId}
                      onChange={e => setApiConfigId(e.target.value)}
                      className="w-full rounded-xl px-3 py-2.5 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)] outline-none"
                    >
                      {apiConfigs.map(cfg => (
                        <option key={cfg.id} value={cfg.id}>
                          {cfg.name || "未命名接口"} ({cfg.model || "默认模型"})
                        </option>
                      ))}
                    </select>
                  )}
                </label>

                <label className="flex flex-col gap-1">
                  <span className="ts-11 text-[var(--c-text)] opacity-70">
                    可选：覆盖模型名称（留空则用接口自带的 {selectedApi?.model || "默认模型"}）
                  </span>
                  <input
                    type="text"
                    value={modelOverride}
                    onChange={e => setModelOverride(e.target.value)}
                    placeholder={selectedApi?.model || "如 gpt-4o-mini / claude-3-5-haiku"}
                    className="w-full rounded-xl px-3 py-2 ts-12 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)] outline-none"
                  />
                </label>
              </div>
            )}
          </div>

          {/* 2. 全局商业银行画像生成 */}
          <div className="rounded-2xl bg-[var(--c-input)] p-3.5 flex flex-col gap-2.5">
            <div className="flex items-center justify-between">
              <div>
                <div className="ts-13 font-bold text-[var(--c-text-title)]">全局银行画像</div>
                <div className="ts-11 text-[var(--c-text)] opacity-65">
                  当前：{bankProfile.bankName} · 活期 {(bankProfile.demandAnnualRate * 100).toFixed(2)}% · 经理 {bankProfile.managerName}
                </div>
              </div>
              <button
                type="button"
                disabled={generatingBank}
                onClick={handleRegenerateBankProfile}
                className="px-3 py-1.5 rounded-xl ts-11 font-semibold flex items-center gap-1 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)] disabled:opacity-50"
              >
                {generatingBank ? <RefreshCw size={13} className="animate-spin" /> : <Sparkles size={13} />}
                <span>{generatingBank ? "生成中…" : "AI 生成画像"}</span>
              </button>
            </div>
            {statusNote && (
              <div className="ts-11 px-2.5 py-1.5 rounded-lg bg-[var(--c-card)] text-[var(--c-text)]">
                {statusNote}
              </div>
            )}
          </div>

          {/* 3. 股票与公司规则参数 */}
          <div className="rounded-2xl bg-[var(--c-input)] p-3.5 flex flex-col gap-3">
            <div className="ts-13 font-bold text-[var(--c-text-title)]">股市与公司上市规则</div>

            <div className="grid grid-cols-2 gap-2.5">
              <label className="flex flex-col gap-1">
                <span className="ts-11 text-[var(--c-text)] opacity-70">股票手续费率 (%)</span>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="1"
                  value={feeRatePct}
                  onChange={e => setFeeRatePct(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)] outline-none"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="ts-11 text-[var(--c-text)] opacity-70">单股每日交易上限 (次)</span>
                <input
                  type="number"
                  min="1"
                  max="50"
                  value={dailyTradeLimit}
                  onChange={e => setDailyTradeLimit(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)] outline-none"
                />
              </label>
            </div>

            <label className="flex flex-col gap-1">
              <span className="ts-11 text-[var(--c-text)] opacity-70">
                公司挂牌上市最低规模门槛（防止小作坊随意上市）
              </span>
              <div className="grid grid-cols-4 gap-1.5">
                {LISTING_SCALE_OPTIONS.map(sc => (
                  <button
                    key={sc}
                    type="button"
                    onClick={() => setListingMinScale(sc)}
                    className="py-1.5 rounded-xl ts-12 font-semibold border"
                    style={{
                      background: listingMinScale === sc ? "var(--c-icon-active)" : "var(--c-card)",
                      color: listingMinScale === sc ? "#fff" : "var(--c-text-title)",
                      borderColor: listingMinScale === sc ? "transparent" : "var(--c-card-border)",
                    }}
                  >
                    {SCALE_LABELS[sc]}
                  </button>
                ))}
              </div>
            </label>
          </div>

          {/* 4. 金融 v2：银行卡、大额转账、副卡网、历史感与审计规则 */}
          <div className="rounded-2xl bg-[var(--c-input)] p-3.5 flex flex-col gap-3">
            <div className="ts-13 font-bold text-[var(--c-text-title)]">卡片、大额渠道与生成规则</div>

            <div className="flex flex-col gap-1">
              <span className="ts-11 text-[var(--c-text)] opacity-70">富人银行卡数量倾向</span>
              <div className="grid grid-cols-3 gap-1.5">
                {([
                  ["few", "少 (2~3张)"],
                  ["normal", "正常 (3~5张)"],
                  ["many", "多 (4~6张)"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setRichCardTendency(key)}
                    className="py-1.5 rounded-xl ts-11 font-semibold border"
                    style={{
                      background: richCardTendency === key ? "var(--c-icon-active)" : "var(--c-card)",
                      color: richCardTendency === key ? "#fff" : "var(--c-text-title)",
                      borderColor: richCardTendency === key ? "transparent" : "var(--c-card-border)",
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <label className="flex flex-col gap-1">
                <span className="ts-11 text-[var(--c-text)] opacity-70">大额转账阈值 (¥)</span>
                <input
                  type="number"
                  min={500}
                  max={100000}
                  step={500}
                  value={largeTransferThreshold}
                  onChange={e => setLargeTransferThreshold(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)] outline-none"
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="ts-11 text-[var(--c-text)] opacity-70">历史月度汇总 (月)</span>
                <input
                  type="number"
                  min={3}
                  max={6}
                  step={1}
                  value={historySummaryMonths}
                  onChange={e => setHistorySummaryMonths(e.target.value)}
                  className="w-full rounded-xl px-3 py-2 ts-13 bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)] outline-none"
                />
              </label>
            </div>
            <div className="ts-10 opacity-60 -mt-1.5">
              单笔转账超过大额阈值时，聊天面板自动禁止零钱并引导切换银行卡渠道。
            </div>

            <label className="flex items-center justify-between gap-2">
              <span className="ts-12 text-[var(--c-text-title)]">生成画像时启用副卡网（保姆/家族/公务卡）</span>
              <input
                type="checkbox"
                checked={enableSubCardNetwork}
                onChange={e => setEnableSubCardNetwork(e.target.checked)}
                className="w-4 h-4 accent-[var(--c-icon-active)]"
              />
            </label>

            <label className="flex items-center justify-between gap-2">
              <span className="ts-12 text-[var(--c-text-title)]">允许生成私房卡（独立密码/剧情线索发现）</span>
              <input
                type="checkbox"
                checked={enablePrivateStashCard}
                onChange={e => setEnablePrivateStashCard(e.target.checked)}
                className="w-4 h-4 accent-[var(--c-icon-active)]"
              />
            </label>

            <div className="flex flex-col gap-1">
              <span className="ts-11 text-[var(--c-text)] opacity-70">副卡查岗世界事件触发倾向</span>
              <div className="grid grid-cols-4 gap-1.5">
                {([
                  ["off", "关闭"],
                  ["low", "低"],
                  ["normal", "正常"],
                  ["high", "高"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSubCardAuditTendency(key)}
                    className="py-1.5 rounded-xl ts-11 font-semibold border"
                    style={{
                      background: subCardAuditTendency === key ? "var(--c-icon-active)" : "var(--c-card)",
                      color: subCardAuditTendency === key ? "#fff" : "var(--c-text-title)",
                      borderColor: subCardAuditTendency === key ? "transparent" : "var(--c-card-border)",
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-col gap-1">
              <span className="ts-11 text-[var(--c-text)] opacity-70">一致性审计修复后仍失败的处理方式</span>
              <div className="grid grid-cols-2 gap-1.5">
                {([
                  ["regenerate", "重生成一次"],
                  ["fallback", "直接用默认画像"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setAuditFailureStrategy(key)}
                    className="py-1.5 rounded-xl ts-11 font-semibold border"
                    style={{
                      background: auditFailureStrategy === key ? "var(--c-icon-active)" : "var(--c-card)",
                      color: auditFailureStrategy === key ? "#fff" : "var(--c-text-title)",
                      borderColor: auditFailureStrategy === key ? "transparent" : "var(--c-card-border)",
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="px-5 py-3.5 border-t border-[var(--c-card-border)] flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl ts-13 font-semibold bg-[var(--c-input)] text-[var(--c-text)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="px-5 py-2 rounded-xl ts-13 font-bold text-white"
            style={{ background: "var(--c-icon-active)" }}
          >
            保存配置
          </button>
        </div>
      </div>
    </div>
  );
}
