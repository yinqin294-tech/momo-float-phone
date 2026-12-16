"use client";

import { useMemo, useState } from "react";
import { Check, Cpu, Database, Plus, RotateCcw, Settings2, Sliders, Trash2, X } from "lucide-react";

import { loadApiConfigs } from "@/lib/settings-storage";
import { SALE_KIND_LABELS } from "@/lib/shop-promo-engine";
import {
  DEFAULT_ECONOMY_PROMPT_BUDGET,
  DEFAULT_SHOP_CATEGORIES,
  DEFAULT_SHOP_LOGISTICS_SETTINGS,
  clearShopCache,
  getShopStorageStats,
  loadShopConfig,
  saveShopConfig,
} from "@/lib/shop-storage";
import type {
  ShopApiBindConfig,
  ShopCategoryDef,
  ShopDistanceLevel,
  ShopLogisticsSettings,
  ShopPromoSettings,
  ShopSaleKind,
} from "@/lib/shop-types";

type ShopSettingsModalProps = {
  onClose: () => void;
  onUpdated?: () => void;
};

function fmtKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function ShopSettingsModal({ onClose, onUpdated }: ShopSettingsModalProps) {
  const apiConfigs = useMemo(() => loadApiConfigs(), []);
  const initialConfig = useMemo(() => loadShopConfig(), []);
  const [stats, setStats] = useState(() => getShopStorageStats());

  const [mode, setMode] = useState<ShopApiBindConfig["mode"]>(initialConfig.apiBind.mode);
  const [apiConfigId, setApiConfigId] = useState<string>(
    initialConfig.apiBind.apiConfigId || apiConfigs[0]?.id || "",
  );
  const [modelOverride, setModelOverride] = useState<string>(initialConfig.apiBind.modelOverride || "");
  const [minRatio, setMinRatio] = useState<string>(String(initialConfig.priceOutlierMinRatio));
  const [maxRatio, setMaxRatio] = useState<string>(String(initialConfig.priceOutlierMaxRatio));
  const [categories, setCategories] = useState<ShopCategoryDef[]>(() =>
    initialConfig.categories.map(c => ({ ...c })),
  );
  const [newCatName, setNewCatName] = useState("");
  const [newCatIcon, setNewCatIcon] = useState("🛍️");
  const [logistics, setLogistics] = useState<ShopLogisticsSettings>(() =>
    JSON.parse(JSON.stringify(initialConfig.logistics ?? DEFAULT_SHOP_LOGISTICS_SETTINGS)),
  );
  const [saleOverride, setSaleOverride] = useState<ShopPromoSettings["saleOverride"]>(
    initialConfig.promo?.saleOverride ?? "auto",
  );
  const [economyPromptBudget, setEconomyPromptBudget] = useState<string>(
    String(initialConfig.economyPromptBudget ?? DEFAULT_ECONOMY_PROMPT_BUDGET),
  );
  const [notice, setNotice] = useState<string | null>(null);

  const selectedApi = useMemo(
    () => apiConfigs.find(c => c.id === apiConfigId),
    [apiConfigs, apiConfigId],
  );

  function toggleCategory(id: string) {
    setCategories(prev => {
      const enabledCount = prev.filter(c => c.enabled !== false).length;
      return prev.map(c => {
        if (c.id !== id) return c;
        if (c.enabled !== false && enabledCount <= 1) return c;
        return { ...c, enabled: c.enabled === false };
      });
    });
  }

  function handleAddCategory() {
    const name = newCatName.trim().slice(0, 12);
    if (!name) return;
    if (categories.length >= 16) {
      setNotice("最多配置 16 个类目。");
      return;
    }
    const id = `custom_${Date.now().toString(36).slice(-5)}`;
    setCategories(prev => [
      ...prev,
      {
        id,
        name,
        subtitle: `${name}精选好物`,
        icon: newCatIcon.trim().slice(0, 4) || "🛍️",
        swatchBg: "#f4f4f5",
        swatchAccent: "#3f3f46",
        typicalPriceRange: [25, 2500],
        enabled: true,
      },
    ]);
    setNewCatName("");
    setNotice(null);
  }

  function handleResetCategories() {
    setCategories(DEFAULT_SHOP_CATEGORIES.map(c => ({ ...c })));
    setNotice("已恢复默认固定类目表（点击保存生效）。");
  }

  function handleClearCache() {
    clearShopCache();
    setStats(getShopStorageStats());
    setNotice("已清空商品/评价/客服缓存，保留购物车与收藏。");
    onUpdated?.();
  }

  function handleSave() {
    const minVal = Math.min(0.8, Math.max(0.05, parseFloat(minRatio) || 0.25));
    const maxVal = Math.min(20, Math.max(1.5, parseFloat(maxRatio) || 4.0));
    saveShopConfig({
      apiBind: {
        mode,
        apiConfigId: mode === "custom" ? apiConfigId : undefined,
        modelOverride: mode === "custom" && modelOverride.trim() ? modelOverride.trim() : undefined,
      },
      priceOutlierMinRatio: minVal,
      priceOutlierMaxRatio: maxVal,
      categories,
      logistics,
      promo: { saleOverride },
      economyPromptBudget: Math.min(900, Math.max(240, Math.round(Number(economyPromptBudget) || DEFAULT_ECONOMY_PROMPT_BUDGET))),
    });
    onUpdated?.();
    onClose();
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 280,
        background: "rgba(0,0,0,0.48)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
      }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="购物系统设置"
        onClick={e => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: "410px",
          maxHeight: "84vh",
          background: "#fff",
          borderRadius: "24px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 18px 48px rgba(0,0,0,0.22)",
        }}
      >
        <div
          style={{
            padding: "15px 18px",
            borderBottom: "1px solid #f1f1f4",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <div
              style={{
                width: "34px",
                height: "34px",
                borderRadius: "12px",
                background: "#fff7ed",
                color: "#ea580c",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Settings2 size={17} />
            </div>
            <div>
              <strong style={{ fontSize: "calc(14.5px*var(--app-text-scale,1))", color: "#18181b", display: "block" }}>
                商城规则与独立 API 设置
              </strong>
              <span style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "#71717a" }}>
                商品/评价/客服统一调用 · 本地固定类目
              </span>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭设置"
            onClick={onClose}
            style={{
              width: "30px",
              height: "30px",
              borderRadius: "50%",
              border: "none",
              background: "#f4f4f5",
              color: "#52525b",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "16px 18px", display: "flex", flexDirection: "column", gap: "14px" }}>
          {/* 1. 独立 API 绑定 */}
          <div style={{ background: "#fafafa", borderRadius: "16px", padding: "12px", display: "flex", flexDirection: "column", gap: "10px", border: "1px solid #f1f1f4" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "calc(12.5px*var(--app-text-scale,1))", fontWeight: 700, color: "#18181b" }}>
              <Cpu size={14} color="#ea580c" />
              <span>AI 接口来源（联动「设置 → API 设置」）</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
              {([
                { id: "follow_chat", label: "跟随聊天默认" },
                { id: "custom", label: "指定独立 API" },
              ] as const).map(opt => {
                const active = mode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setMode(opt.id)}
                    style={{
                      padding: "9px 10px",
                      borderRadius: "12px",
                      border: active ? "1.5px solid #ff6b00" : "1px solid #e4e4e7",
                      background: active ? "#fff7ed" : "#fff",
                      color: active ? "#c2410c" : "#3f3f46",
                      fontSize: "calc(12px*var(--app-text-scale,1))",
                      fontWeight: 600,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      cursor: "pointer",
                    }}
                  >
                    <span>{opt.label}</span>
                    {active && <Check size={14} />}
                  </button>
                );
              })}
            </div>

            {mode === "custom" && (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {apiConfigs.length === 0 ? (
                  <div style={{ fontSize: "12px", color: "#dc2626" }}>
                    尚未在「设置 → API 设置」中添加任何接口
                  </div>
                ) : (
                  <select
                    value={apiConfigId}
                    onChange={e => setApiConfigId(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      borderRadius: "10px",
                      border: "1px solid #e4e4e7",
                      background: "#fff",
                      fontSize: "12.5px",
                      color: "#18181b",
                    }}
                  >
                    {apiConfigs.map(cfg => (
                      <option key={cfg.id} value={cfg.id}>
                        {cfg.name || "未命名接口"} ({cfg.defaultModel || "默认模型"})
                      </option>
                    ))}
                  </select>
                )}
                <input
                  type="text"
                  value={modelOverride}
                  onChange={e => setModelOverride(e.target.value)}
                  placeholder={`可选覆盖模型名（留空使用 ${selectedApi?.defaultModel || "接口默认"}）`}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    borderRadius: "10px",
                    border: "1px solid #e4e4e7",
                    background: "#fff",
                    fontSize: "12px",
                    color: "#18181b",
                    boxSizing: "border-box",
                  }}
                />
              </div>
            )}
          </div>

          {/* 2. 价格离群钳回阈值 */}
          <div style={{ background: "#fafafa", borderRadius: "16px", padding: "12px", display: "flex", flexDirection: "column", gap: "8px", border: "1px solid #f1f1f4" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "calc(12.5px*var(--app-text-scale,1))", fontWeight: 700, color: "#18181b" }}>
              <Sliders size={14} color="#ea580c" />
              <span>价格离群钳回阈值（对比同类缓存中位价）</span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
              <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "11px", color: "#71717a" }}>
                <span>最低倍数 (0.05~0.8)</span>
                <input
                  type="number"
                  step="0.05"
                  min="0.05"
                  max="0.8"
                  value={minRatio}
                  onChange={e => setMinRatio(e.target.value)}
                  style={{ padding: "7px 9px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12.5px", color: "#18181b" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "11px", color: "#71717a" }}>
                <span>最高倍数 (1.5~20)</span>
                <input
                  type="number"
                  step="0.5"
                  min="1.5"
                  max="20"
                  value={maxRatio}
                  onChange={e => setMaxRatio(e.target.value)}
                  style={{ padding: "7px 9px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12.5px", color: "#18181b" }}
                />
              </label>
            </div>
          </div>

          {/* 3. 本地固定类目表（可配置，AI 不增删） */}
          <div style={{ background: "#fafafa", borderRadius: "16px", padding: "12px", display: "flex", flexDirection: "column", gap: "8px", border: "1px solid #f1f1f4" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <strong style={{ fontSize: "calc(12.5px*var(--app-text-scale,1))", color: "#18181b" }}>
                固定类目表（点击启停）
              </strong>
              <button
                type="button"
                onClick={handleResetCategories}
                style={{ border: "none", background: "transparent", color: "#ea580c", fontSize: "11px", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: "3px", cursor: "pointer" }}
              >
                <RotateCcw size={11} /> 恢复默认
              </button>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
              {categories.map(cat => {
                const on = cat.enabled !== false;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => toggleCategory(cat.id)}
                    style={{
                      border: on ? "1px solid rgba(234,88,12,0.35)" : "1px solid #e4e4e7",
                      background: on ? "#fff7ed" : "#f4f4f5",
                      color: on ? "#c2410c" : "#a1a1aa",
                      borderRadius: "999px",
                      padding: "4px 10px",
                      fontSize: "11.5px",
                      fontWeight: on ? 600 : 400,
                      cursor: "pointer",
                    }}
                  >
                    {cat.icon} {cat.name}
                  </button>
                );
              })}
            </div>
            <div style={{ display: "flex", gap: "6px", marginTop: "2px" }}>
              <input
                type="text"
                value={newCatIcon}
                onChange={e => setNewCatIcon(e.target.value)}
                style={{ width: "44px", textAlign: "center", padding: "6px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "14px" }}
              />
              <input
                type="text"
                value={newCatName}
                onChange={e => setNewCatName(e.target.value)}
                placeholder="新增自定义类目名"
                style={{ flex: 1, padding: "6px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
              />
              <button
                type="button"
                onClick={handleAddCategory}
                style={{ border: "none", background: "#18181b", color: "#fff", borderRadius: "10px", padding: "6px 10px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "3px", cursor: "pointer" }}
              >
                <Plus size={13} /> 添加
              </button>
            </div>
          </div>

          {/* 3.5 阶段 B：物流时效、运费、异常概率与天气设置 */}
          <div style={{ background: "#fafafa", borderRadius: "16px", padding: "12px", display: "flex", flexDirection: "column", gap: "8px", border: "1px solid #f1f1f4" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <strong style={{ fontSize: "calc(12.5px*var(--app-text-scale,1))", color: "#18181b" }}>
                物流异常概率与天气规则
              </strong>
              <button
                type="button"
                onClick={() => setLogistics(JSON.parse(JSON.stringify(DEFAULT_SHOP_LOGISTICS_SETTINGS)))}
                style={{ border: "none", background: "transparent", color: "#ea580c", fontSize: "11px", fontWeight: 600, cursor: "pointer" }}
              >
                恢复默认
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "7px", fontSize: "11px", color: "#52525b" }}>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>延误概率 (%)</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  value={Math.round(logistics.anomalyRates.delay * 100)}
                  onChange={e => setLogistics(prev => ({ ...prev, anomalyRates: { ...prev.anomalyRates, delay: Math.min(1, Math.max(0, (Number(e.target.value) || 0) / 100)) } }))}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>极端天气延误 (%)</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="5"
                  value={Math.round(logistics.extremeWeatherDelayRate * 100)}
                  onChange={e => setLogistics(prev => ({ ...prev, extremeWeatherDelayRate: Math.min(1, Math.max(0, (Number(e.target.value) || 0) / 100)) }))}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>丢件概率 (%)</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.5"
                  value={Number((logistics.anomalyRates.lost * 100).toFixed(1))}
                  onChange={e => setLogistics(prev => ({ ...prev, anomalyRates: { ...prev.anomalyRates, lost: Math.min(1, Math.max(0, (Number(e.target.value) || 0) / 100)) } }))}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>破损概率 (%)</span>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.5"
                  value={Number((logistics.anomalyRates.damaged * 100).toFixed(1))}
                  onChange={e => setLogistics(prev => ({ ...prev, anomalyRates: { ...prev.anomalyRates, damaged: Math.min(1, Math.max(0, (Number(e.target.value) || 0) / 100)) } }))}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>自动确认收货 (天)</span>
                <input
                  type="number"
                  min="1"
                  max="30"
                  value={logistics.autoConfirmDays}
                  onChange={e => setLogistics(prev => ({ ...prev, autoConfirmDays: Math.min(30, Math.max(1, Math.round(Number(e.target.value) || 7))) }))}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>天气来源/测试覆写</span>
                <select
                  value={logistics.weatherOverride}
                  onChange={e => setLogistics(prev => ({ ...prev, weatherOverride: e.target.value as ShopLogisticsSettings["weatherOverride"] }))}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                >
                  <option value="auto">自动(按城市日期)</option>
                  <option value="sunny">晴朗(正常)</option>
                  <option value="rain">小雨(正常)</option>
                  <option value="storm">强暴雨(极端延误)</option>
                  <option value="blizzard">暴雪(极端延误)</option>
                  <option value="typhoon">台风(极端延误)</option>
                </select>
              </label>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px" }}>
              <span style={{ fontSize: "11px", color: "#71717a", fontWeight: 600 }}>各距离等级运费（元）</span>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(5, 1fr)", gap: "5px" }}>
                {([0, 1, 2, 3, 4] as ShopDistanceLevel[]).map(lvl => (
                  <label key={lvl} style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "10px", color: "#52525b", textAlign: "center" }}>
                    <span>{logistics.distanceTiers[lvl].label.slice(0, 2)}</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={logistics.distanceTiers[lvl].shippingFee}
                      onChange={e => {
                        const fee = Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0)));
                        setLogistics(prev => ({
                          ...prev,
                          distanceTiers: {
                            ...prev.distanceTiers,
                            [lvl]: { ...prev.distanceTiers[lvl], shippingFee: fee },
                          },
                        }));
                      }}
                      style={{ width: "100%", boxSizing: "border-box", textAlign: "center", padding: "5px 2px", borderRadius: "8px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "11.5px" }}
                    />
                  </label>
                ))}
              </div>
            </div>
          </div>

          {/* 3.8 阶段 D：大促日历开关与整个经济系统提示词总预算 */}
          <div style={{ background: "#fafafa", borderRadius: "16px", padding: "12px", display: "flex", flexDirection: "column", gap: "8px", border: "1px solid #f1f1f4" }}>
            <strong style={{ fontSize: "calc(12.5px*var(--app-text-scale,1))", color: "#18181b" }}>
              大促节奏与经济提示词总预算
            </strong>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", fontSize: "11px", color: "#52525b" }}>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>大促日历模式</span>
                <select
                  value={saleOverride}
                  onChange={e => setSaleOverride(e.target.value as ShopPromoSettings["saleOverride"])}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                >
                  <option value="auto">自动(跟随中国日历)</option>
                  <option value="off">关闭大促</option>
                  {(Object.keys(SALE_KIND_LABELS) as ShopSaleKind[]).map(k => (
                    <option key={k} value={k}>测试开启 · {SALE_KIND_LABELS[k]}</option>
                  ))}
                </select>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                <span>经济提示词总预算(字)</span>
                <input
                  type="number"
                  min="240"
                  max="900"
                  step="20"
                  value={economyPromptBudget}
                  onChange={e => setEconomyPromptBudget(e.target.value)}
                  style={{ padding: "6px 8px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />
              </label>
            </div>
            <div style={{ fontSize: "10.5px", color: "#71717a" }}>
              覆盖账户/金融/购物全部注入，严格执行「事件段(≤60字)优先于一行状态」。
            </div>
          </div>

          {/* 4. 存储体积红线监控 */}
          <div style={{ background: "#fafafa", borderRadius: "16px", padding: "12px", display: "flex", flexDirection: "column", gap: "6px", border: "1px solid #f1f1f4", fontSize: "11.5px", color: "#52525b" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, color: "#18181b" }}>
                <Database size={14} color="#ea580c" />
                <span>存储红线状态</span>
              </div>
              <button
                type="button"
                onClick={handleClearCache}
                style={{ border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", borderRadius: "8px", padding: "3px 8px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}
              >
                <Trash2 size={11} /> 清商品缓存
              </button>
            </div>
            <div>shop:cache：{fmtKb(stats.cacheBytes)} / {fmtKb(stats.cacheMaxBytes)}（{stats.storeCount} 店 · {stats.productCount} 品 · {stats.reviewCount} 评）</div>
            <div>shop:geo：{fmtKb(stats.geoBytes)} / {fmtKb(stats.geoMaxBytes)}</div>
            <div>shop:user：{fmtKb(stats.accountBytes)} / {fmtKb(stats.accountMaxBytes)}</div>
          </div>

          {notice && (
            <div style={{ padding: "8px 10px", borderRadius: "10px", background: "#fff7ed", color: "#9a3412", fontSize: "12px" }}>
              {notice}
            </div>
          )}
        </div>

        <div style={{ padding: "12px 18px 16px", borderTop: "1px solid #f1f1f4", display: "flex", gap: "10px" }}>
          <button
            type="button"
            onClick={onClose}
            style={{ flex: 1, border: "1px solid #e4e4e7", background: "#fff", color: "#52525b", borderRadius: "14px", padding: "10px", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleSave}
            style={{ flex: 1.4, border: "none", background: "#ff6b00", color: "#fff", borderRadius: "14px", padding: "10px", fontSize: "13px", fontWeight: 700, cursor: "pointer" }}
          >
            保存配置
          </button>
        </div>
      </div>
    </div>
  );
}
