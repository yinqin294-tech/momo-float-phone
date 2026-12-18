"use client";

import { useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  Clock,
  Heart,
  Home,
  MapPin,
  Package,
  RefreshCw,
  ShoppingCart,
  Trash2,
  Truck,
  type LucideIcon,
} from "lucide-react";

import { ShopOrderViews } from "@/components/shopping/shop-order-views";
import { ShopProductDetail } from "@/components/shopping/shop-product-detail";
import { ShopServiceModal } from "@/components/shopping/shop-service-modal";
import { ShopStoreView } from "@/components/shopping/shop-store-view";
import { ConfirmDialog } from "@/components/ui";
import { getCharAccountId } from "@/lib/account-types";
import type { Character } from "@/lib/character-types";
import type { CheckPhoneShoppingPayload, CheckPhoneSnapshot } from "@/lib/checkphone-config";
import { generateCheckPhoneShopping } from "@/lib/checkphone-engine";
import { useCheckPhoneRefresh } from "@/lib/checkphone-refresh-tracker";
import { clearPhoneSnapshot, loadPhoneSnapshot, savePhoneSnapshot } from "@/lib/checkphone-storage";
import {
  ensureCharShoppingShelfLazily,
  settleCharShoppingLifeLazily,
} from "@/lib/shop-char-life-engine";
import {
  ensureShopAddresses,
  reconcileShopOrdersLazily,
} from "@/lib/shop-order-engine";
import {
  SHOP_UPDATED_EVENT,
  ensureProductInShopCacheFromSnapshot,
  formatSalesLabel,
  getEffectiveProductSales,
  getProductSwatch,
  getSkuFinalPrice,
  loadShopAccountData,
  loadShopCache,
} from "@/lib/shop-storage";
import type { ShopProduct, ShopProductShareSnapshot, ShopStore } from "@/lib/shop-types";

export type CheckPhoneShoppingProductTarget = {
  productId: string;
  skuId?: string;
  snapshot?: ShopProductShareSnapshot;
};

type CheckPhoneShoppingPageProps = {
  character: Character;
  onBack: () => void;
  initialProductTarget?: CheckPhoneShoppingProductTarget | null;
  onInitialProductConsumed?: () => void;
};

type CharShopTabId = "orders" | "cart" | "browsing" | "favorites" | "addresses" | "snapshot";

const CHAR_SHOP_TABS: Array<{ id: CharShopTabId; label: string; icon: LucideIcon }> = [
  { id: "orders", label: "订单", icon: Truck },
  { id: "cart", label: "购物车", icon: ShoppingCart },
  { id: "browsing", label: "足迹", icon: Clock },
  { id: "favorites", label: "收藏", icon: Heart },
  { id: "addresses", label: "地址", icon: MapPin },
  { id: "snapshot", label: "快照", icon: Home },
];

/**
 * 查手机·角色的购物系统（与主商城同源实时联动）：
 * - 直接读取该角色真实账户 `shop:char:<character.id>`，实时同步订单状态、惰性物流时间线、轻量 SVG 路线、购物车、收藏与地址簿；
 * - 监听 SHOP_UPDATED_EVENT 实时更新，不再是一次性静态快照；
 * - 余额与支付明细仍受账户密码门禁保护，此处不暴露账户余额与密码。
 */
export function CheckPhoneShoppingPage({
  character,
  onBack,
  initialProductTarget,
  onInitialProductConsumed,
}: CheckPhoneShoppingPageProps) {
  const charAccountId = useMemo(() => getCharAccountId(character.id), [character.id]);
  const [version, setVersion] = useState(0);
  const [activeTab, setActiveTab] = useState<CharShopTabId>("orders");
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [selectedSkuId, setSelectedSkuId] = useState<string | undefined>(undefined);
  const [fallbackProductEntry, setFallbackProductEntry] = useState<{ product: ShopProduct; store?: ShopStore } | null>(null);
  const [selectedStoreId, setSelectedStoreId] = useState<string | null>(null);
  const [serviceContext, setServiceContext] = useState<{ store: ShopStore; product?: ShopProduct } | null>(null);

  // 兼容旧档快照（不丢原有查手机生成数据）
  const [snapshot, setSnapshot] = useState<CheckPhoneSnapshot<CheckPhoneShoppingPayload> | null>(null);
  const [loadingSnapshot, setLoadingSnapshot] = useCheckPhoneRefresh(character.id, "shopping", setSnapshot);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  useEffect(() => {
    reconcileShopOrdersLazily(charAccountId);
    ensureShopAddresses(charAccountId);
    ensureCharShoppingShelfLazily(character.id);
    void settleCharShoppingLifeLazily(character.id).then(() => setVersion(v => v + 1));
    setVersion(v => v + 1);
    const onUpdated = () => setVersion(v => v + 1);
    window.addEventListener(SHOP_UPDATED_EVENT, onUpdated);
    return () => window.removeEventListener(SHOP_UPDATED_EVENT, onUpdated);
  }, [charAccountId, character.id]);

  useEffect(() => {
    let cancelled = false;
    setSelectedProductId(null);
    setSelectedSkuId(undefined);
    setSelectedStoreId(null);
    setActiveTab("orders");
    void loadPhoneSnapshot<CheckPhoneShoppingPayload>(character.id, "shopping").then(cached => {
      if (!cancelled) setSnapshot(cached);
    });
    return () => {
      cancelled = true;
    };
  }, [character.id]);

  useEffect(() => {
    if (!initialProductTarget) return;
    let targetId = initialProductTarget.productId;
    let ensuredEntry: { product: ShopProduct; store?: ShopStore } | null = null;
    if (initialProductTarget.snapshot) {
      try {
        ensuredEntry = ensureProductInShopCacheFromSnapshot(initialProductTarget.snapshot);
        targetId = ensuredEntry.product.id;
      } catch {
        ensuredEntry = null;
      }
    }
    setSelectedStoreId(null);
    setFallbackProductEntry(ensuredEntry);
    setSelectedProductId(targetId);
    setSelectedSkuId(initialProductTarget.skuId || initialProductTarget.snapshot?.selectedSkuId);
    setVersion(v => v + 1);
    onInitialProductConsumed?.();
  }, [initialProductTarget, onInitialProductConsumed]);

  const charShopData = useMemo(() => {
    void version;
    return loadShopAccountData(charAccountId);
  }, [charAccountId, version]);

  const cache = useMemo(() => {
    void version;
    return loadShopCache();
  }, [version]);

  const favoriteProducts = useMemo(
    () => charShopData.favoriteProductIds
      .map(id => cache.products[id])
      .filter((p): p is ShopProduct => Boolean(p)),
    [charShopData.favoriteProductIds, cache.products],
  );

  const selectedProduct = selectedProductId
    ? (cache.products[selectedProductId] ?? (fallbackProductEntry?.product.id === selectedProductId ? fallbackProductEntry.product : null))
    : null;
  const selectedProductStore = selectedProduct
    ? (cache.stores[selectedProduct.storeId] ?? (fallbackProductEntry?.product.id === selectedProduct.id ? fallbackProductEntry.store : undefined))
    : undefined;
  const selectedStore = selectedStoreId ? cache.stores[selectedStoreId] ?? null : null;
  const selectedStoreProducts = useMemo(
    () => (selectedStore ? Object.values(cache.products).filter(p => p.storeId === selectedStore.id) : []),
    [cache.products, selectedStore],
  );

  async function handleRefreshLegacySnapshot() {
    if (loadingSnapshot) return;
    setLoadingSnapshot(true);
    setSnapshotError(null);
    const { payload, summary, error } = await generateCheckPhoneShopping(
      character.id,
      snapshot?.payload ?? null,
      snapshot?.updatedAt,
    );
    if (payload) {
      const now = new Date().toISOString();
      const next: CheckPhoneSnapshot<CheckPhoneShoppingPayload> = {
        id: `${character.id}:shopping`,
        characterId: character.id,
        appId: "shopping",
        generatedAt: snapshot?.generatedAt ?? now,
        updatedAt: now,
        summary,
        payload,
      };
      await savePhoneSnapshot(next);
      setSnapshot(next);
    }
    setSnapshotError(error ?? null);
    setLoadingSnapshot(false);
  }

  async function handleClearSnapshot() {
    await clearPhoneSnapshot(character.id, "shopping");
    setSnapshot(null);
    setConfirmClearOpen(false);
  }

  function handleBack() {
    if (selectedProductId) {
      setSelectedProductId(null);
      return;
    }
    if (selectedStoreId) {
      setSelectedStoreId(null);
      return;
    }
    onBack();
  }

  return (
    <div
      className="cp-shopping-module"
      style={{
        background: "#f8f9fa",
        fontFamily: "sans-serif",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        position: "relative",
      }}
    >
      {/* 顶部栏 */}
      <header
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          height: "var(--page-header-content-height, 42px)",
          marginTop: "var(--page-header-safe-top, 48px)",
          padding: "1px 16px",
          flexShrink: 0,
          gap: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
          <button
            type="button"
            aria-label="返回"
            onClick={handleBack}
            style={{
              width: "36px",
              height: "36px",
              borderRadius: "50%",
              border: "1px solid #eaeaea",
              background: "#fff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#333",
              flexShrink: 0,
              cursor: "pointer",
            }}
          >
            <ChevronLeft size={20} strokeWidth={2.4} />
          </button>
          <div style={{ minWidth: 0 }}>
            <strong style={{ fontSize: "calc(15.5px*var(--app-text-scale,1))", color: "#18181b", display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {character.name}的商城
            </strong>
            <span style={{ fontSize: "11px", color: "#16a34a", fontWeight: 600 }}>
              实时联动 · {charShopData.orders.length} 单 / {charShopData.cart.length} 车 / {(charShopData.coupons ?? []).filter(c => c.status === "available").length} 券
            </span>
          </div>
        </div>

        <button
          type="button"
          aria-label="同步实时包裹"
          onClick={() => {
            void settleCharShoppingLifeLazily(character.id).then(() => setVersion(v => v + 1));
          }}
          style={{
            border: "1px solid #e4e4e7",
            background: "#fff",
            color: "#3f3f46",
            borderRadius: "12px",
            padding: "6px 10px",
            fontSize: "11.5px",
            display: "inline-flex",
            alignItems: "center",
            gap: "4px",
            cursor: "pointer",
          }}
        >
          <RefreshCw size={13} /> 同步
        </button>
      </header>

      {/* 内容区 */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "12px 14px 78px" }}>
        {selectedProduct ? (
          <ShopProductDetail
            product={selectedProduct}
            store={selectedProductStore}
            initialSkuId={selectedSkuId}
            isFavorite={charShopData.favoriteProductIds.includes(selectedProduct.id)}
            onToggleFavorite={() => {}}
            onAddToCart={() => ({ ok: false, error: "查手机视角仅支持浏览角色商品详情。" })}
            onOpenStore={sid => { setSelectedProductId(null); setSelectedSkuId(undefined); setSelectedStoreId(sid); }}
            onOpenService={(st, prod) => setServiceContext({ store: st, product: prod })}
          />
        ) : selectedStore ? (
          <ShopStoreView
            store={selectedStore}
            products={selectedStoreProducts}
            favoriteIds={new Set(charShopData.favoriteProductIds)}
            onSelectProduct={p => setSelectedProductId(p.id)}
            onToggleFavorite={() => {}}
            onQuickAddCart={() => {}}
            onOpenService={st => setServiceContext({ store: st })}
          />
        ) : activeTab === "orders" ? (
          /* 与主商城完全一致的实时订单/物流/SVG 路线系统 */
          <ShopOrderViews accountId={charAccountId} readOnly />
        ) : activeTab === "cart" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {charShopData.cart.length === 0 ? (
              <div style={{ background: "#fff", borderRadius: "16px", padding: "32px 16px", textAlign: "center", color: "#71717a", fontSize: "12.5px" }}>
                {character.name}的购物车目前是空的。
              </div>
            ) : (
              charShopData.cart.map(item => {
                const sw = getProductSwatch(item.toneIdx, item.categoryId);
                const cachedProd = cache.products[item.productId];
                return (
                  <div
                    key={item.key}
                    role="button"
                    tabIndex={0}
                    onClick={() => cachedProd && setSelectedProductId(cachedProd.id)}
                    style={{ background: "#fff", borderRadius: "16px", padding: "12px", display: "flex", gap: "10px", alignItems: "center", cursor: cachedProd ? "pointer" : "default" }}
                  >
                    <div style={{ width: "50px", height: "50px", borderRadius: "12px", background: sw.bg, color: sw.fg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "22px", flexShrink: 0 }}>
                      {item.icon}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <strong style={{ fontSize: "13px", color: "#18181b", display: "block" }}>{item.productName}</strong>
                      <div style={{ fontSize: "11px", color: "#71717a" }}>
                        {item.skuName} × {item.quantity} · {item.storeName}
                      </div>
                    </div>
                    <strong style={{ fontSize: "14px", color: "#ea580c" }}>¥{item.currentUnitPrice}</strong>
                  </div>
                );
              })
            )}
          </div>
        ) : activeTab === "browsing" ? (
          /* 角色最近浏览足迹（上限 30 条，来自真实订单 + 兴趣模板惰性联动） */
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {(charShopData.browsingHistory ?? []).length === 0 ? (
              <div style={{ background: "#fff", borderRadius: "16px", padding: "32px 16px", textAlign: "center", color: "#71717a", fontSize: "12.5px" }}>
                {character.name}暂无浏览足迹。
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "10px" }}>
                {(charShopData.browsingHistory ?? []).map(item => {
                  const sw = getProductSwatch(item.toneIdx, item.categoryId);
                  const cachedProd = cache.products[item.productId];
                  return (
                    <div
                      key={`${item.productId}_${item.viewedAt}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => cachedProd && setSelectedProductId(cachedProd.id)}
                      style={{ background: "#fff", borderRadius: "14px", padding: "10px", display: "flex", flexDirection: "column", gap: "5px", cursor: cachedProd ? "pointer" : "default" }}
                    >
                      <div style={{ height: "72px", borderRadius: "10px", background: sw.bg, color: sw.fg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "26px" }}>
                        {item.icon}
                      </div>
                      <strong style={{ fontSize: "12px", color: "#18181b", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                        {item.productName}
                      </strong>
                      <span style={{ fontSize: "10.5px", color: "#71717a" }}>{item.storeName}</span>
                      <strong style={{ fontSize: "13px", color: "#ea580c", marginTop: "auto" }}>¥{item.price}</strong>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === "favorites" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {favoriteProducts.length === 0 ? (
              <div style={{ background: "#fff", borderRadius: "16px", padding: "32px 16px", textAlign: "center", color: "#71717a", fontSize: "12.5px" }}>
                {character.name}暂无实时收藏商品。
              </div>
            ) : (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "10px" }}>
                {favoriteProducts.map(prod => {
                  const sw = getProductSwatch(prod.toneIdx, prod.categoryId);
                  return (
                    <div
                      key={prod.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedProductId(prod.id)}
                      style={{ background: "#fff", borderRadius: "14px", padding: "10px", display: "flex", flexDirection: "column", gap: "5px", cursor: "pointer" }}
                    >
                      <div style={{ height: "78px", borderRadius: "10px", background: sw.bg, color: sw.fg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "28px" }}>
                        {prod.icon}
                      </div>
                      <strong style={{ fontSize: "12.5px", color: "#18181b" }}>{prod.name}</strong>
                      <div style={{ fontSize: "11px", color: "#71717a" }}>
                        {formatSalesLabel(getEffectiveProductSales(prod))}
                      </div>
                      <strong style={{ fontSize: "13.5px", color: "#ea580c" }}>
                        ¥{getSkuFinalPrice(prod, prod.skus[0])}
                      </strong>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : activeTab === "addresses" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {charShopData.addresses.map(addr => (
              <div key={addr.id} style={{ background: "#fff", borderRadius: "14px", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "3px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <strong style={{ fontSize: "13px", color: "#18181b" }}>{addr.recipientName}</strong>
                  {addr.isDefault && (
                    <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", background: "#fff7ed", color: "#c2410c", fontWeight: 700 }}>默认地址</span>
                  )}
                </div>
                <div style={{ fontSize: "12px", color: "#52525b" }}>{addr.cityName} · {addr.placeName}</div>
                {addr.note && <div style={{ fontSize: "11px", color: "#a1a1aa" }}>{addr.note}</div>}
              </div>
            ))}
          </div>
        ) : (
          /* 旧 AI 查手机快照兼容页 */
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            <div style={{ background: "#fff", borderRadius: "14px", padding: "12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
              <span style={{ fontSize: "12px", color: "#52525b" }}>历史 AI 快照（兼容保留）</span>
              <div style={{ display: "flex", gap: "6px" }}>
                <button
                  type="button"
                  disabled={loadingSnapshot}
                  onClick={() => void handleRefreshLegacySnapshot()}
                  style={{ border: "1px solid #e4e4e7", background: "#fff", borderRadius: "9px", padding: "5px 9px", fontSize: "11.5px", cursor: "pointer" }}
                >
                  {loadingSnapshot ? "生成中..." : "刷新快照"}
                </button>
                {snapshot && (
                  <button
                    type="button"
                    onClick={() => setConfirmClearOpen(true)}
                    style={{ border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", borderRadius: "9px", padding: "5px 8px", fontSize: "11.5px", cursor: "pointer" }}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>
            {snapshotError && (
              <div style={{ padding: "8px 10px", borderRadius: "10px", background: "#fef2f2", color: "#b91c1c", fontSize: "12px" }}>{snapshotError}</div>
            )}
            {!snapshot?.payload ? (
              <div style={{ background: "#fff", borderRadius: "16px", padding: "28px 14px", textAlign: "center", color: "#71717a", fontSize: "12px" }}>
                <Package size={22} style={{ margin: "0 auto 6px", opacity: 0.45 }} />
                <div>暂无旧版快照，建议直接使用左侧实时联动标签页。</div>
              </div>
            ) : (
              snapshot.payload.orders.map(ord => (
                <div key={ord.id} style={{ background: "#fff", borderRadius: "14px", padding: "11px 13px", fontSize: "12px", color: "#52525b" }}>
                  <div style={{ display: "flex", justifyContent: "space-between" }}>
                    <strong style={{ color: "#18181b" }}>{ord.merchantLabel}</strong>
                    <span style={{ color: "#ea580c", fontWeight: 700 }}>{ord.statusLabel}</span>
                  </div>
                  <div style={{ marginTop: "3px" }}>{ord.summary}</div>
                  <div style={{ marginTop: "4px", display: "flex", justifyContent: "space-between", fontSize: "11px", color: "#a1a1aa" }}>
                    <span>{ord.timeLabel}</span>
                    <strong style={{ color: "#18181b" }}>{ord.totalLabel}</strong>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>

      {/* 底部导航 */}
      <nav
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: "58px",
          background: "#fff",
          borderTop: "1px solid #f0f0f2",
          display: "grid",
          gridTemplateColumns: "repeat(6, 1fr)",
          alignItems: "center",
          zIndex: 40,
        }}
      >
        {CHAR_SHOP_TABS.map(tab => {
          const Icon = tab.icon;
          const active = activeTab === tab.id && !selectedProductId && !selectedStoreId;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveTab(tab.id);
                setSelectedProductId(null);
                setSelectedStoreId(null);
              }}
              style={{
                border: "none",
                background: "transparent",
                color: active ? "#ff6b00" : "#71717a",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                gap: "2px",
                cursor: "pointer",
              }}
            >
              <Icon size={18} strokeWidth={active ? 2.4 : 2} />
              <span style={{ fontSize: "10px", fontWeight: active ? 700 : 500 }}>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {serviceContext && (
        <ShopServiceModal
          store={serviceContext.store}
          product={serviceContext.product}
          onClose={() => setServiceContext(null)}
        />
      )}

      {confirmClearOpen && (
        <ConfirmDialog
          title="清空旧版快照？"
          message="仅清空旧版 AI 快照，不会影响实时联动的订单与物流数据。"
          variant="danger"
          confirmLabel="清空"
          cancelLabel="取消"
          onConfirm={() => void handleClearSnapshot()}
          onCancel={() => setConfirmClearOpen(false)}
        />
      )}
    </div>
  );
}
