"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Headphones,
  Heart,
  Loader2,
  MapPin,
  Minus,
  Plus,
  RefreshCw,
  Share2,
  ShoppingCart,
  Star,
  Store,
  Truck,
} from "lucide-react";

import { fetchProductReviews } from "@/lib/shop-catalog-engine";
import {
  STORE_TIER_LABELS,
  formatSalesLabel,
  getCityDeliveryEstimate,
  getEffectiveProductSales,
  getProductSwatch,
  getSkuFinalPrice,
} from "@/lib/shop-storage";
import type { ShopProduct, ShopReview, ShopSku, ShopStore } from "@/lib/shop-types";

type ShopProductDetailProps = {
  product: ShopProduct;
  store?: ShopStore;
  initialSkuId?: string;
  isFavorite: boolean;
  onToggleFavorite: (productId: string) => void;
  onAddToCart: (product: ShopProduct, sku: ShopSku, quantity: number) => { ok: boolean; error?: string };
  onBuyNow?: (product: ShopProduct, sku: ShopSku, quantity: number) => void;
  onOpenStore: (storeId: string) => void;
  onOpenService: (store: ShopStore, product: ShopProduct) => void;
  onShare?: (product: ShopProduct, sku?: ShopSku) => void;
};

const SENTIMENT_META: Record<ShopReview["sentiment"], { label: string; bg: string; fg: string }> = {
  positive: { label: "好评", bg: "#f0fdf4", fg: "#15803d" },
  neutral: { label: "中评", bg: "#fffbeb", fg: "#b45309" },
  negative: { label: "差评", bg: "#fef2f2", fg: "#b91c1c" },
};

export function ShopProductDetail({
  product,
  store,
  initialSkuId,
  isFavorite,
  onToggleFavorite,
  onAddToCart,
  onBuyNow,
  onOpenStore,
  onOpenService,
  onShare,
}: ShopProductDetailProps) {
  const safeSkus = useMemo<ShopSku[]>(
    () => (Array.isArray(product.skus) && product.skus.length > 0
      ? product.skus
      : [{ id: "sku_default", name: "标准款", priceDelta: 0, stock: 99 }]),
    [product.skus],
  );
  const safeTags = useMemo<string[]>(
    () => (Array.isArray(product.tags) ? product.tags : []),
    [product.tags],
  );
  const safeProductRating = Number.isFinite(Number(product.rating)) ? Number(product.rating) : 4.8;
  const safeStoreRating = Number.isFinite(Number(store?.rating)) ? Number(store?.rating) : 4.8;

  const preferredSku = useMemo(() => {
    if (initialSkuId) {
      const matched = safeSkus.find(s => s.id === initialSkuId);
      if (matched) return matched;
    }
    return safeSkus.find(s => s.stock > 0) ?? safeSkus[0];
  }, [safeSkus, initialSkuId]);
  const [selectedSkuId, setSelectedSkuId] = useState<string>(preferredSku?.id ?? "");
  const [quantity, setQuantity] = useState(1);
  const [cartNotice, setCartNotice] = useState<{ ok: boolean; text: string } | null>(null);

  const [reviews, setReviews] = useState<ShopReview[]>([]);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [reviewsError, setReviewsError] = useState<string | null>(null);
  const [reviewsFromCache, setReviewsFromCache] = useState(false);
  const [reviewFilter, setReviewFilter] = useState<"all" | "positive" | "neutral" | "negative">("all");

  const productRef = useRef(product);
  const storeRef = useRef(store);
  productRef.current = product;
  storeRef.current = store;

  useEffect(() => {
    setSelectedSkuId(preferredSku?.id ?? "");
    setQuantity(1);
    setCartNotice(null);
    setReviewFilter("all");
  }, [product.id, preferredSku?.id]);

  // 点开商品详情时按需加载或生成评价并缓存（按 product.id + store?.id 触发，避免缓存刷新引发重复拉取）
  useEffect(() => {
    let cancelled = false;
    setReviews([]);
    setReviewsError(null);
    setReviewsLoading(true);

    void fetchProductReviews(productRef.current, storeRef.current)
      .then(res => {
        if (cancelled) return;
        setReviews(Array.isArray(res.reviews) ? res.reviews : []);
        setReviewsFromCache(Boolean(res.fromCache));
        setReviewsError(res.error ?? null);
        setReviewsLoading(false);
      })
      .catch(err => {
        if (cancelled) return;
        setReviews([]);
        setReviewsError(err instanceof Error ? err.message : "评价加载失败");
        setReviewsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [product.id, store?.id]);

  const activeSku = safeSkus.find(s => s.id === selectedSkuId) ?? safeSkus[0];
  const unitPrice = getSkuFinalPrice(product, activeSku);
  const skuSoldOut = !activeSku || activeSku.stock <= 0;
  const sales = useMemo(() => getEffectiveProductSales(product), [product]);
  const deliveryEst = useMemo(() => getCityDeliveryEstimate(product.shipFromCityId || ""), [product.shipFromCityId]);
  const swatch = useMemo(() => getProductSwatch(product.toneIdx, product.categoryId), [product.toneIdx, product.categoryId]);

  const filteredReviews = useMemo(
    () => (reviewFilter === "all" ? reviews : reviews.filter(r => r.sentiment === reviewFilter)),
    [reviews, reviewFilter],
  );

  async function handleRetryReviews() {
    if (reviewsLoading) return;
    setReviewsLoading(true);
    setReviewsError(null);
    const res = await fetchProductReviews(product, store);
    setReviews(res.reviews);
    setReviewsFromCache(res.fromCache);
    setReviewsError(res.error ?? null);
    setReviewsLoading(false);
  }

  function handleAddCart() {
    if (!activeSku) return;
    const res = onAddToCart(product, activeSku, quantity);
    setCartNotice({
      ok: res.ok,
      text: res.ok ? `已加入购物车（${activeSku.name} × ${quantity}）` : res.error || "加入购物车失败",
    });
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px", paddingBottom: "34px" }}>
      {/* 占位视觉头图（类目色块 + 图标，不生图不加载大图） */}
      <div
        style={{
          width: "100%",
          height: "184px",
          borderRadius: "22px",
          background: swatch.bg,
          color: swatch.fg,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "8px",
          position: "relative",
        }}
      >
        <span style={{ fontSize: "58px", lineHeight: 1 }}>{product.icon}</span>
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", justifyContent: "center" }}>
          {safeTags.map(tag => (
            <span
              key={tag}
              style={{
                fontSize: "calc(10.5px*var(--app-text-scale,1))",
                background: "rgba(255,255,255,0.86)",
                color: swatch.fg,
                padding: "2px 9px",
                borderRadius: "999px",
                fontWeight: 600,
              }}
            >
              {tag}
            </span>
          ))}
        </div>
        <div
          style={{
            position: "absolute",
            top: "14px",
            right: "14px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          {onShare && (
            <button
              type="button"
              aria-label="分享商品到聊天"
              title="分享到聊天"
              onClick={() => onShare(product, activeSku)}
              style={{
                width: "36px",
                height: "36px",
                borderRadius: "50%",
                border: "none",
                background: "rgba(255,255,255,0.9)",
                color: "#52525b",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                boxShadow: "0 4px 12px rgba(0,0,0,0.08)",
                cursor: "pointer",
              }}
            >
              <Share2 size={16} />
            </button>
          )}
          <button
            type="button"
            aria-label={isFavorite ? "取消收藏" : "收藏商品"}
            onClick={() => onToggleFavorite(product.id)}
            style={{
              width: "36px",
              height: "36px",
              borderRadius: "50%",
              border: "none",
              background: isFavorite ? "#ff6b00" : "rgba(255,255,255,0.9)",
              color: isFavorite ? "#fff" : "#52525b",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              boxShadow: "0 4px 12px rgba(0,0,0,0.08)",
              cursor: "pointer",
            }}
          >
            <Heart size={17} fill={isFavorite ? "currentColor" : "none"} />
          </button>
        </div>
      </div>

      {/* 价格与核心信息卡 */}
      <div
        className="shop-card"
        style={{
          background: "var(--shop-surface, #fff)",
          borderRadius: "20px",
          padding: "16px",
          boxShadow: "0 4px 18px rgba(0,0,0,0.03)",
          display: "flex",
          flexDirection: "column",
          gap: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "10px" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: "8px" }}>
            <strong style={{ fontSize: "calc(24px*var(--app-text-scale,1))", color: "var(--shop-accent-strong, #ea580c)", lineHeight: 1 }}>
              ¥{unitPrice}
            </strong>
            {activeSku && activeSku.priceDelta !== 0 && (
              <span style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "var(--shop-ink-muted, #71717a)" }}>
                基准 ¥{product.basePrice} ({activeSku.priceDelta > 0 ? `+${activeSku.priceDelta}` : activeSku.priceDelta})
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "calc(11.5px*var(--app-text-scale,1))", color: "var(--shop-ink-muted, #71717a)" }}>
            <span>{formatSalesLabel(sales)}</span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: "2px", color: "#d97706", fontWeight: 700 }}>
              <Star size={12} fill="#f59e0b" color="#f59e0b" />
              {safeProductRating.toFixed(1)}
            </span>
          </div>
        </div>

        <h2 style={{ margin: 0, fontSize: "calc(16px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)", lineHeight: 1.4 }}>
          {product.name}
        </h2>

        <p style={{ margin: 0, fontSize: "calc(12.5px*var(--app-text-scale,1))", color: "var(--shop-ink-sub, #52525b)", lineHeight: 1.55 }}>
          {product.summary}
        </p>

        {/* 发货地与预计送达 */}
        <div
          style={{
            marginTop: "2px",
            background: "var(--shop-surface-soft, #fafafa)",
            borderRadius: "12px",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
            fontSize: "calc(12px*var(--app-text-scale,1))",
            color: "var(--shop-ink-sub, #3f3f46)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <MapPin size={14} color="var(--shop-accent-strong, #ea580c)" />
            <span>
              <strong>{product.shipFromCityName}</strong> 发货 → {deliveryEst.destCityName}（{deliveryEst.label}）
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", color: "var(--shop-ink-sub, #52525b)" }}>
            <Truck size={14} color="var(--shop-ink-sub, #52525b)" />
            <span>
              {deliveryEst.etaText} · {deliveryEst.shippingFee === 0 ? "免运费" : `运费 ¥${deliveryEst.shippingFee}（满¥${deliveryEst.freeThreshold}包邮）`}
            </span>
          </div>
        </div>
      </div>

      {/* 规格与数量选择卡 */}
      <div
        className="shop-card"
        style={{
          background: "var(--shop-surface, #fff)",
          borderRadius: "20px",
          padding: "16px",
          boxShadow: "0 4px 18px rgba(0,0,0,0.03)",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <strong style={{ fontSize: "calc(13.5px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)" }}>选择规格</strong>
          <span style={{ fontSize: "calc(11.5px*var(--app-text-scale,1))", color: skuSoldOut ? "#dc2626" : "var(--shop-ink-muted, #71717a)" }}>
            {skuSoldOut ? "该规格已售罄缺货" : `剩余库存 ${activeSku.stock} 件`}
          </span>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          {safeSkus.map(sku => {
            const active = sku.id === activeSku?.id;
            const out = sku.stock <= 0;
            const skuPrice = getSkuFinalPrice(product, sku);
            return (
              <button
                key={sku.id}
                type="button"
                onClick={() => {
                  setSelectedSkuId(sku.id);
                  setQuantity(1);
                  setCartNotice(null);
                }}
                style={{
                  border: active ? "1.5px solid var(--shop-accent, #ff6b00)" : "1px solid var(--shop-border, #e4e4e7)",
                  background: active ? "var(--shop-accent-soft, #fff7ed)" : out ? "var(--shop-chip-bg, #f4f4f5)" : "var(--shop-surface, #fff)",
                  color: out ? "var(--shop-ink-faint, #a1a1aa)" : active ? "var(--shop-accent-strong, #c2410c)" : "var(--shop-ink, #27272a)",
                  borderRadius: "12px",
                  padding: "7px 11px",
                  fontSize: "calc(12px*var(--app-text-scale,1))",
                  fontWeight: active ? 700 : 500,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <span>{sku.name}</span>
                <span style={{ fontSize: "calc(11px*var(--app-text-scale,1))", opacity: 0.85 }}>¥{skuPrice}</span>
                {out && <span style={{ fontSize: "10px", color: "#ef4444" }}>缺货</span>}
              </button>
            );
          })}
        </div>

        {/* 数量与加购操作栏 */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", paddingTop: "4px" }}>
          <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", background: "#f4f4f5", borderRadius: "12px", padding: "4px 6px" }}>
            <button
              type="button"
              disabled={skuSoldOut || quantity <= 1}
              onClick={() => setQuantity(q => Math.max(1, q - 1))}
              style={{
                width: "26px",
                height: "26px",
                borderRadius: "8px",
                border: "none",
                background: "#fff",
                color: "#27272a",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Minus size={14} />
            </button>
            <span style={{ minWidth: "24px", textAlign: "center", fontSize: "calc(13px*var(--app-text-scale,1))", fontWeight: 700 }}>
              {quantity}
            </span>
            <button
              type="button"
              disabled={skuSoldOut || (activeSku ? quantity >= activeSku.stock : true)}
              onClick={() => setQuantity(q => (activeSku ? Math.min(activeSku.stock, q + 1) : q))}
              style={{
                width: "26px",
                height: "26px",
                borderRadius: "8px",
                border: "none",
                background: "#fff",
                color: "#27272a",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Plus size={14} />
            </button>
          </div>

          <button
            type="button"
            disabled={skuSoldOut}
            onClick={handleAddCart}
            style={{
              flex: 1,
              border: skuSoldOut ? "none" : "1px solid #fed7aa",
              borderRadius: "14px",
              padding: "10px 10px",
              background: skuSoldOut ? "#e4e4e7" : "#fff7ed",
              color: skuSoldOut ? "#a1a1aa" : "#ea580c",
              fontSize: "calc(12.5px*var(--app-text-scale,1))",
              fontWeight: 700,
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "5px",
              cursor: skuSoldOut ? "not-allowed" : "pointer",
            }}
          >
            <ShoppingCart size={15} />
            {skuSoldOut ? "缺货" : "加购"}
          </button>
          {onBuyNow && (
            <button
              type="button"
              disabled={skuSoldOut}
              onClick={() => activeSku && onBuyNow(product, activeSku, quantity)}
              style={{
                flex: 1.25,
                border: "none",
                borderRadius: "14px",
                padding: "10px 12px",
                background: skuSoldOut ? "#e4e4e7" : "#ff6b00",
                color: skuSoldOut ? "#a1a1aa" : "#fff",
                fontSize: "calc(12.5px*var(--app-text-scale,1))",
                fontWeight: 700,
                cursor: skuSoldOut ? "not-allowed" : "pointer",
              }}
            >
              {skuSoldOut ? "暂时缺货" : `立即购买 ¥${unitPrice * quantity}`}
            </button>
          )}
        </div>

        {cartNotice && (
          <div
            style={{
              borderRadius: "12px",
              padding: "8px 11px",
              background: cartNotice.ok ? "#f0fdf4" : "#fef2f2",
              color: cartNotice.ok ? "#15803d" : "#b91c1c",
              fontSize: "calc(12px*var(--app-text-scale,1))",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {cartNotice.ok ? <Check size={14} /> : <AlertCircle size={14} />}
            <span>{cartNotice.text}</span>
          </div>
        )}
      </div>

      {/* 所属店铺入口卡 */}
      {store && (
        <div
          style={{
            background: "#fff",
            borderRadius: "20px",
            padding: "14px 16px",
            boxShadow: "0 4px 18px rgba(0,0,0,0.03)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
          }}
        >
          <div
            role="button"
            tabIndex={0}
            onClick={() => onOpenStore(store.id)}
            onKeyDown={e => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onOpenStore(store.id);
              }
            }}
            style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0, flex: 1, cursor: "pointer" }}
          >
            <div
              style={{
                width: "38px",
                height: "38px",
                borderRadius: "12px",
                background: "#fff7ed",
                color: "#ea580c",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Store size={19} />
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <strong style={{ fontSize: "calc(13.5px*var(--app-text-scale,1))", color: "#18181b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {store.name}
                </strong>
                <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", background: "#f4f4f5", color: "#52525b" }}>
                  {STORE_TIER_LABELS[store.tier] || "品质店铺"}
                </span>
              </div>
              <div style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "#71717a", marginTop: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                ★{safeStoreRating.toFixed(1)} · {store.fansLabel || "品质好店"} · {store.styleLine || "甄选好物"}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
            <button
              type="button"
              onClick={() => onOpenService(store, product)}
              style={{
                border: "1px solid #e4e4e7",
                background: "#fff",
                color: "#3f3f46",
                borderRadius: "12px",
                padding: "7px 10px",
                fontSize: "calc(11.5px*var(--app-text-scale,1))",
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                cursor: "pointer",
              }}
            >
              <Headphones size={13} /> 客服
            </button>
            <button
              type="button"
              onClick={() => onOpenStore(store.id)}
              style={{
                border: "none",
                background: "#18181b",
                color: "#fff",
                borderRadius: "12px",
                padding: "7px 11px",
                fontSize: "calc(11.5px*var(--app-text-scale,1))",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              进店
            </button>
          </div>
        </div>
      )}

      {/* 买家评价区（按需生成 + 缓存） */}
      <div
        style={{
          background: "#fff",
          borderRadius: "20px",
          padding: "16px",
          boxShadow: "0 4px 18px rgba(0,0,0,0.03)",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <strong style={{ fontSize: "calc(14px*var(--app-text-scale,1))", color: "#18181b" }}>
              买家评价 {reviews.length > 0 ? `(${reviews.length})` : ""}
            </strong>
            {reviewsFromCache && reviews.length > 0 && (
              <span style={{ fontSize: "10px", color: "#71717a", background: "#f4f4f5", padding: "1px 6px", borderRadius: "999px" }}>
                已缓存
              </span>
            )}
          </div>
          {reviewsError && (
            <button
              type="button"
              onClick={() => void handleRetryReviews()}
              style={{
                border: "1px solid #e4e4e7",
                background: "#fff",
                color: "#52525b",
                borderRadius: "10px",
                padding: "4px 9px",
                fontSize: "11px",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
              }}
            >
              <RefreshCw size={12} /> 重试
            </button>
          )}
        </div>

        {/* 筛选胶囊 */}
        {reviews.length > 0 && (
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {([
              { id: "all", label: `全部 (${reviews.length})` },
              { id: "positive", label: `好评 (${reviews.filter(r => r.sentiment === "positive").length})` },
              { id: "neutral", label: `中评 (${reviews.filter(r => r.sentiment === "neutral").length})` },
              { id: "negative", label: `差评 (${reviews.filter(r => r.sentiment === "negative").length})` },
            ] as const).map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setReviewFilter(tab.id)}
                style={{
                  border: "none",
                  borderRadius: "999px",
                  padding: "4px 10px",
                  fontSize: "calc(11px*var(--app-text-scale,1))",
                  fontWeight: reviewFilter === tab.id ? 700 : 500,
                  background: reviewFilter === tab.id ? "#18181b" : "#f4f4f5",
                  color: reviewFilter === tab.id ? "#fff" : "#52525b",
                  cursor: "pointer",
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
        )}

        {reviewsLoading ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", padding: "22px 0", color: "#71717a", fontSize: "calc(12.5px*var(--app-text-scale,1))" }}>
            <Loader2 size={16} className="animate-spin" />
            <span>正在生成真实买家评价...</span>
          </div>
        ) : reviewsError && reviews.length === 0 ? (
          <div style={{ padding: "14px", borderRadius: "12px", background: "#fafafa", color: "#71717a", fontSize: "calc(12px*var(--app-text-scale,1))" }}>
            {reviewsError}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {filteredReviews.map(rev => {
              const meta = SENTIMENT_META[rev.sentiment] ?? SENTIMENT_META.positive;
              const starCount = Math.max(1, Math.min(5, Math.round(Number(rev.rating) || 5)));
              return (
                <div
                  key={rev.id}
                  style={{
                    borderRadius: "14px",
                    background: "#fafafa",
                    padding: "11px 12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                    border: "1px solid #f1f1f4",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <strong style={{ fontSize: "calc(12px*var(--app-text-scale,1))", color: "#27272a" }}>
                        {rev.buyerName}
                      </strong>
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: 700,
                          padding: "1px 6px",
                          borderRadius: "999px",
                          background: meta.bg,
                          color: meta.fg,
                        }}
                      >
                        {meta.label} · {"★".repeat(starCount)}
                      </span>
                    </div>
                    <span style={{ fontSize: "10.5px", color: "#a1a1aa" }}>{rev.dateLabel}</span>
                  </div>

                  <div style={{ fontSize: "10.5px", color: "#71717a" }}>已购规格：{rev.skuName}</div>
                  <p style={{ margin: 0, fontSize: "calc(12.5px*var(--app-text-scale,1))", color: "#27272a", lineHeight: 1.5 }}>
                    {rev.content}
                  </p>
                  {rev.followUp && (
                    <div
                      style={{
                        marginTop: "2px",
                        padding: "7px 9px",
                        borderRadius: "10px",
                        background: "#fff",
                        borderLeft: "2.5px solid #ff6b00",
                        fontSize: "calc(11.5px*var(--app-text-scale,1))",
                        color: "#52525b",
                        lineHeight: 1.45,
                      }}
                    >
                      <strong style={{ color: "#ea580c", marginRight: "4px" }}>买家追评</strong>
                      {rev.followUp}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
