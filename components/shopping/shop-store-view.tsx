"use client";

import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Crown, Headphones, Heart, MapPin, Megaphone, Plus, Star, Store } from "lucide-react";

import {
  SHOP_PAGE_SIZE,
  SHOP_VIP_TIER_LABELS,
  STORE_TIER_LABELS,
  formatSalesLabel,
  getCityDeliveryEstimate,
  getEffectiveProductSales,
  getProductSwatch,
  getProductTotalStock,
  getSkuFinalPrice,
} from "@/lib/shop-storage";
import type { ShopProduct, ShopStore, ShopStoreVipRecord } from "@/lib/shop-types";

type ShopStoreViewProps = {
  store: ShopStore;
  products: ShopProduct[];
  favoriteIds: Set<string>;
  vipRecord?: ShopStoreVipRecord | null;
  onJoinVip?: (store: ShopStore) => void;
  onSelectProduct: (product: ShopProduct) => void;
  onToggleFavorite: (productId: string) => void;
  onQuickAddCart: (product: ShopProduct) => void;
  onOpenService: (store: ShopStore) => void;
};

export function ShopStoreView({
  store,
  products,
  favoriteIds,
  vipRecord,
  onJoinVip,
  onSelectProduct,
  onToggleFavorite,
  onQuickAddCart,
  onOpenService,
}: ShopStoreViewProps) {
  const [page, setPage] = useState(1);
  const deliveryEst = useMemo(() => getCityDeliveryEstimate(store.shipFromCityId), [store.shipFromCityId]);

  const totalPages = Math.max(1, Math.ceil(products.length / SHOP_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedProducts = useMemo(
    () => products.slice((safePage - 1) * SHOP_PAGE_SIZE, safePage * SHOP_PAGE_SIZE),
    [products, safePage],
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px", paddingBottom: "28px" }}>
      {/* 店铺头部卡片 */}
      <div
        className="shop-card"
        style={{
          background: "var(--shop-surface, #fff)",
          borderRadius: "20px",
          padding: "16px",
          boxShadow: "0 6px 22px rgba(0,0,0,0.035)",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "12px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", minWidth: 0 }}>
            <div
              style={{
                width: "46px",
                height: "46px",
                borderRadius: "16px",
                background: "var(--shop-accent-soft, #fff7ed)",
                color: "var(--shop-accent-strong, #ea580c)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Store size={22} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <strong style={{ fontSize: "calc(16px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)" }}>
                  {store.name}
                </strong>
                <span
                  style={{
                    fontSize: "calc(10px*var(--app-text-scale,1))",
                    fontWeight: 700,
                    padding: "2px 7px",
                    borderRadius: "999px",
                    background: "#fff7ed",
                    color: "#c2410c",
                  }}
                >
                  {STORE_TIER_LABELS[store.tier]}
                </span>
                {vipRecord ? (
                  <span
                    style={{
                      fontSize: "calc(10px*var(--app-text-scale,1))",
                      fontWeight: 700,
                      padding: "2px 7px",
                      borderRadius: "999px",
                      background: vipRecord.vipTier === "black" ? "#18181b" : "#fef3c7",
                      color: vipRecord.vipTier === "black" ? "#fde68a" : "#92400e",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "3px",
                    }}
                  >
                    <Crown size={10} />
                    {SHOP_VIP_TIER_LABELS[vipRecord.vipTier]}
                  </span>
                ) : onJoinVip ? (
                  <button
                    type="button"
                    onClick={() => onJoinVip(store)}
                    style={{
                      border: "1px solid #f59e0b",
                      background: "#fffbeb",
                      color: "#b45309",
                      fontSize: "calc(10px*var(--app-text-scale,1))",
                      fontWeight: 700,
                      padding: "2px 8px",
                      borderRadius: "999px",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "3px",
                      cursor: "pointer",
                    }}
                  >
                    <Crown size={10} />
                    加入VIP
                  </button>
                ) : null}
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  marginTop: "4px",
                  fontSize: "calc(11px*var(--app-text-scale,1))",
                  color: "#71717a",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: "3px", color: "#d97706", fontWeight: 700 }}>
                  <Star size={12} fill="#f59e0b" color="#f59e0b" />
                  {store.rating.toFixed(1)}
                </span>
                <span>{store.fansLabel}</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                  <MapPin size={11} />
                  {store.shipFromCityName}发货
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onOpenService(store)}
            style={{
              border: "1px solid rgba(255,107,0,0.28)",
              background: "#fff7ed",
              color: "#ea580c",
              borderRadius: "14px",
              padding: "8px 12px",
              fontSize: "calc(12px*var(--app-text-scale,1))",
              fontWeight: 700,
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              flexShrink: 0,
              cursor: "pointer",
            }}
          >
            <Headphones size={14} />
            客服
          </button>
        </div>

        <p style={{ margin: 0, fontSize: "calc(12.5px*var(--app-text-scale,1))", color: "#3f3f46", lineHeight: 1.5 }}>
          {store.styleLine}
        </p>

        {/* 店铺公告与物流说明 */}
        <div
          style={{
            background: "#fafafa",
            borderRadius: "12px",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            border: "1px solid #f1f1f4",
          }}
        >
          <div style={{ display: "flex", alignItems: "flex-start", gap: "6px", fontSize: "calc(11.5px*var(--app-text-scale,1))", color: "#52525b", lineHeight: 1.45 }}>
            <Megaphone size={13} color="#ea580c" style={{ flexShrink: 0, marginTop: "2px" }} />
            <span>{store.announcement}</span>
          </div>
          <div style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "#71717a" }}>
            {store.shipFromCityName} → {deliveryEst.destCityName} · {deliveryEst.etaText}（{deliveryEst.shippingFee === 0 ? "免运费" : `满¥${deliveryEst.freeThreshold}包邮`}）
          </div>
        </div>
      </div>

      {/* 商品列表（每页最多 20 条） */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 2px" }}>
        <strong style={{ fontSize: "calc(14px*var(--app-text-scale,1))", color: "#27272a" }}>
          在售商品（{products.length}）
        </strong>
        {totalPages > 1 && (
          <span style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "#71717a" }}>
            第 {safePage} / {totalPages} 页
          </span>
        )}
      </div>

      {pagedProducts.length === 0 ? (
        <div
          style={{
            background: "#fff",
            borderRadius: "16px",
            padding: "28px 16px",
            textAlign: "center",
            color: "#71717a",
            fontSize: "calc(12.5px*var(--app-text-scale,1))",
          }}
        >
          该店铺当前暂无缓存商品。
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "12px" }}>
          {pagedProducts.map(product => {
            const swatch = getProductSwatch(product.toneIdx, product.categoryId);
            const isFav = favoriteIds.has(product.id);
            const stock = getProductTotalStock(product);
            const soldOut = stock <= 0;
            const minPrice = Math.min(...product.skus.map(s => getSkuFinalPrice(product, s)));
            const sales = getEffectiveProductSales(product);

            return (
              <div
                key={product.id}
                role="button"
                tabIndex={0}
                onClick={() => onSelectProduct(product)}
                onKeyDown={e => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectProduct(product);
                  }
                }}
                style={{
                  background: "#fff",
                  borderRadius: "16px",
                  padding: "11px",
                  boxShadow: "0 4px 16px rgba(0,0,0,0.03)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  position: "relative",
                  cursor: "pointer",
                  opacity: soldOut ? 0.72 : 1,
                }}
              >
                <button
                  type="button"
                  aria-label={isFav ? "取消收藏" : "收藏"}
                  onClick={e => {
                    e.stopPropagation();
                    onToggleFavorite(product.id);
                  }}
                  style={{
                    position: "absolute",
                    top: "10px",
                    right: "10px",
                    width: "28px",
                    height: "28px",
                    borderRadius: "50%",
                    border: "1px solid #eee",
                    background: isFav ? "#ff6b00" : "#fff",
                    color: isFav ? "#fff" : "#71717a",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "pointer",
                  }}
                >
                  <Heart size={13} fill={isFav ? "currentColor" : "none"} />
                </button>

                <div
                  style={{
                    width: "100%",
                    height: "92px",
                    borderRadius: "12px",
                    background: swatch.bg,
                    color: swatch.fg,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: "30px",
                    position: "relative",
                  }}
                >
                  <span>{product.icon}</span>
                  {soldOut && (
                    <span
                      style={{
                        position: "absolute",
                        bottom: "6px",
                        right: "6px",
                        fontSize: "10px",
                        fontWeight: 700,
                        background: "rgba(24,24,27,0.75)",
                        color: "#fff",
                        padding: "2px 6px",
                        borderRadius: "6px",
                      }}
                    >
                      缺货
                    </span>
                  )}
                </div>

                <strong
                  style={{
                    fontSize: "calc(13px*var(--app-text-scale,1))",
                    color: "#18181b",
                    lineHeight: 1.35,
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                    overflow: "hidden",
                  }}
                >
                  {product.name}
                </strong>

                <div style={{ fontSize: "calc(10.5px*var(--app-text-scale,1))", color: "#71717a" }}>
                  {formatSalesLabel(sales)} · ★{product.rating.toFixed(1)}
                </div>

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: "auto" }}>
                  <span style={{ fontSize: "calc(14px*var(--app-text-scale,1))", fontWeight: 800, color: "#ea580c" }}>
                    ¥{minPrice}
                  </span>
                  <button
                    type="button"
                    disabled={soldOut}
                    aria-label="加入购物车"
                    onClick={e => {
                      e.stopPropagation();
                      if (!soldOut) onQuickAddCart(product);
                    }}
                    style={{
                      width: "26px",
                      height: "26px",
                      borderRadius: "50%",
                      border: "none",
                      background: soldOut ? "#e4e4e7" : "#ff6b00",
                      color: soldOut ? "#a1a1aa" : "#fff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      cursor: soldOut ? "not-allowed" : "pointer",
                    }}
                  >
                    <Plus size={15} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {totalPages > 1 && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "12px", marginTop: "4px" }}>
          <button
            type="button"
            disabled={safePage <= 1}
            onClick={() => setPage(p => Math.max(1, p - 1))}
            style={{
              border: "1px solid #e4e4e7",
              background: "#fff",
              color: safePage <= 1 ? "#a1a1aa" : "#27272a",
              borderRadius: "12px",
              padding: "6px 12px",
              fontSize: "calc(12px*var(--app-text-scale,1))",
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
            }}
          >
            <ChevronLeft size={14} /> 上一页
          </button>
          <span style={{ fontSize: "calc(12px*var(--app-text-scale,1))", color: "#52525b" }}>
            {safePage} / {totalPages}
          </span>
          <button
            type="button"
            disabled={safePage >= totalPages}
            onClick={() => setPage(p => Math.min(totalPages, p + 1))}
            style={{
              border: "1px solid #e4e4e7",
              background: "#fff",
              color: safePage >= totalPages ? "#a1a1aa" : "#27272a",
              borderRadius: "12px",
              padding: "6px 12px",
              fontSize: "calc(12px*var(--app-text-scale,1))",
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
            }}
          >
            下一页 <ChevronRight size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
