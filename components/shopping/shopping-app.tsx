"use client";

import { Component, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Heart,
  Home,
  Loader2,
  MapPin,
  Minus,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  ShoppingCart,
  Sparkles,
  Store,
  Trash2,
  Ticket,
  TrendingDown,
  TrendingUp,
  Truck,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";

import { BlackMarketApp } from "@/components/shopping/black-market-app";
import { ShopCheckoutModal } from "@/components/shopping/shop-checkout-modal";
import { ShopOrderViews } from "@/components/shopping/shop-order-views";
import { ShopProductDetail } from "@/components/shopping/shop-product-detail";
import { ShopShareModal } from "@/components/shopping/shop-share-modal";
import { ShopServiceModal } from "@/components/shopping/shop-service-modal";
import { ShopSettingsModal } from "@/components/shopping/shop-settings-modal";
import { ShopStoreView } from "@/components/shopping/shop-store-view";
import { ConfirmDialog } from "@/components/ui";
import { USER_ACCOUNT_ID } from "@/lib/account-types";
import { resolveEffectiveUserAccountId } from "@/lib/account-storage";
import { ACTIVE_USER_UPDATED_EVENT, getActiveChatActor } from "@/lib/chat-scope-storage";
import { fetchShopCatalogForQuery } from "@/lib/shop-catalog-engine";
import { reconcileShopOrdersLazily } from "@/lib/shop-order-engine";
import {
  ensureSaleCouponsAndEventsForAccount,
  loadCurrentFlashSaleItems,
  pruneExpiredCoupons,
} from "@/lib/shop-promo-engine";
import {
  SHOP_MAX_CART_ITEMS,
  SHOP_PAGE_SIZE,
  SHOP_UPDATED_EVENT,
  SHOP_VIP_TIER_LABELS,
  STORE_TIER_LABELS,
  addItemToShopCart,
  joinShopStoreVip,
  buildLocalHomeRecommendations,
  ensureProductInShopCacheFromSnapshot,
  formatSalesLabel,
  getEffectiveProductSales,
  getEnabledShopCategories,
  getProductSwatch,
  getProductTotalStock,
  getSkuBasePrice,
  getSkuFinalPrice,
  loadShopAccountData,
  loadShopCache,
  removeShopCartItem,
  toggleFavoriteProduct,
  updateShopCartQuantity,
} from "@/lib/shop-storage";
import type {
  ShopCategoryDef,
  ShopOrderItem,
  ShopProduct,
  ShopProductShareSnapshot,
  ShopSku,
  ShopStore,
} from "@/lib/shop-types";
import { loadShoppingState } from "@/lib/shopping-storage";
import type { ShoppingOrder } from "@/lib/shopping-types";

export type ShoppingLaunchTarget = {
  productId: string;
  skuId?: string;
  snapshot?: ShopProductShareSnapshot;
};

export type ShoppingReverseInspectionConfig = {
  characterId: string;
  characterName: string;
  userName?: string;
  permissions: { cart: boolean; orders: boolean };
  controlledTab?: ShoppingTabId;
  focusedOrderId?: string | null;
  onCharacterPayCart?: (cartKeys: string[]) => Promise<{ ok: boolean; message: string }>;
};

type ShoppingAppProps = {
  onClose: (isBusy?: boolean) => void;
  visible?: boolean;
  onIdle?: () => void;
  onBusyChange?: (isBusy: boolean) => void;
  launchTarget?: ShoppingLaunchTarget | null;
  onLaunchTargetConsumed?: () => void;
  returnChatSessionId?: string | null;
  onReturnToChat?: (sessionId: string) => void;
  /** 可选锁定账户 ID（用于反查手机严格按 inspectedScope 读取被查用户购物数据） */
  accountId?: string;
  /** 反查手机只读与代付联动模式 */
  reverseInspection?: ShoppingReverseInspectionConfig;
};

type ShoppingTabId = "home" | "orders" | "cart" | "favorites";

type BrowseQueryState = {
  mode: "category" | "search";
  categoryId: string;
  keyword: string;
  title: string;
  productIds: string[];
  storeIds: string[];
  fromCache: boolean;
  offlineFallback?: boolean;
  clampedPriceCount?: number;
};

const SHOPPING_TABS: Array<{ id: ShoppingTabId; label: string; icon: LucideIcon }> = [
  { id: "home", label: "首页", icon: Home },
  { id: "orders", label: "订单", icon: Truck },
  { id: "cart", label: "购物车", icon: ShoppingCart },
  { id: "favorites", label: "收藏", icon: Heart },
];

function isBlackMarketSearchTrigger(value: string): boolean {
  return value.trim().toLowerCase().replace(/\s+/g, " ") === "black market";
}

class ShopViewErrorBoundary extends Component<
  { resetKey?: string; onRecover?: () => void; children: ReactNode },
  { hasError: boolean; message: string }
> {
  state = { hasError: false, message: "" };

  static getDerivedStateFromError(error: unknown) {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error ?? "渲染异常"),
    };
  }

  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, message: "" });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          className="shop-card"
          style={{
            background: "var(--shop-surface, #fff)",
            borderRadius: "18px",
            padding: "24px 16px",
            textAlign: "center",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: "10px",
            color: "var(--shop-ink-sub, #52525b)",
            fontSize: "12.5px",
          }}
        >
          <strong style={{ color: "var(--shop-ink, #18181b)", fontSize: "14px" }}>商品页面加载异常</strong>
          <span style={{ color: "var(--shop-ink-muted, #71717a)", wordBreak: "break-word" }}>
            {this.state.message || "该商品数据不完整，无法展示详情。"}
          </span>
          {this.props.onRecover && (
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false, message: "" });
                this.props.onRecover?.();
              }}
              style={{
                border: "none",
                borderRadius: "12px",
                padding: "8px 16px",
                background: "#ff6b00",
                color: "#fff",
                fontSize: "12.5px",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              返回商城
            </button>
          )}
        </div>
      );
    }
    return this.props.children;
  }
}

export function ShoppingApp({
  onClose,
  visible = true,
  onIdle,
  onBusyChange,
  launchTarget,
  onLaunchTargetConsumed,
  returnChatSessionId,
  onReturnToChat,
  accountId,
  reverseInspection,
}: ShoppingAppProps) {
  const isReverseMode = Boolean(reverseInspection);
  const [version, setVersion] = useState(0);
  const [selectedTab, setSelectedTab] = useState<ShoppingTabId>(() => {
    if (reverseInspection?.controlledTab) return reverseInspection.controlledTab;
    if (reverseInspection) {
      return reverseInspection.permissions.cart
        ? "cart"
        : reverseInspection.permissions.orders
          ? "orders"
          : "favorites";
    }
    return "home";
  });
  const [reversePayBusy, setReversePayBusy] = useState(false);
  const [searchInput, setSearchInput] = useState("");

  // 二级页面导航栈：类目/搜索页 → 店铺页 / 商品详情页
  const [browseState, setBrowseState] = useState<BrowseQueryState | null>(null);
  const [browsePage, setBrowsePage] = useState(1);
  const [favPage, setFavPage] = useState(1);
  const [selectedStoreId, setSelectedStoreId] = useState<string | null>(null);
  const [selectedProductId, setSelectedProductId] = useState<string | null>(null);
  const [selectedSkuId, setSelectedSkuId] = useState<string | undefined>(undefined);
  const [fallbackProductEntry, setFallbackProductEntry] = useState<{ product: ShopProduct; store?: ShopStore } | null>(null);
  const [shareContext, setShareContext] = useState<{
    product: ShopProduct;
    sku?: ShopSku;
    store?: ShopStore;
  } | null>(null);

  // 加载与提示状态
  const [loading, setLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ ok: boolean; text: string } | null>(null);
  const [checkoutPayload, setCheckoutPayload] = useState<{
    mode: "checkout" | "address_only";
    items: ShopOrderItem[];
    clearCartKeys?: string[];
    flashSaleItemId?: string;
  } | null>(null);
  const [focusedOrderId, setFocusedOrderId] = useState<string | null>(null);
  const [showLegacyOrders, setShowLegacyOrders] = useState(false);
  const [couponsModalOpen, setCouponsModalOpen] = useState(false);

  // 弹窗与彩蛋
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [serviceContext, setServiceContext] = useState<{ store: ShopStore; product?: ShopProduct } | null>(null);
  const [confirmRemoveCartKey, setConfirmRemoveCartKey] = useState<string | null>(null);
  const [blackMarketOpen, setBlackMarketOpen] = useState(false);
  const [blackMarketTransition, setBlackMarketTransition] = useState(false);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blackMarketTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const activeActor = useMemo(() => {
    void version;
    return getActiveChatActor();
  }, [version]);
  const activeShopAccountId = useMemo(
    () => accountId || resolveEffectiveUserAccountId(activeActor.ownerUserEntityId) || USER_ACCOUNT_ID,
    [accountId, activeActor.ownerUserEntityId],
  );

  useEffect(() => {
    if (!reverseInspection) return;
    if (reverseInspection.controlledTab) {
      const nextTab = reverseInspection.controlledTab;
      setSelectedTab(prev => (prev === nextTab ? prev : nextTab));
      setSelectedProductId(prev => (prev === null ? prev : null));
      setSelectedStoreId(prev => (prev === null ? prev : null));
    }
    if (reverseInspection.focusedOrderId !== undefined) {
      const nextFocused = reverseInspection.focusedOrderId ?? null;
      setFocusedOrderId(prev => (prev === nextFocused ? prev : nextFocused));
    }
  }, [reverseInspection?.controlledTab, reverseInspection?.focusedOrderId]);

  useEffect(() => {
    // 惰性检查大促状态、发放大促券并清理过期券，同时刷新订单与自愈存量卡死单（零轮询）
    ensureSaleCouponsAndEventsForAccount(activeShopAccountId);
    reconcileShopOrdersLazily(activeShopAccountId);
    setVersion(v => v + 1);
    const onUpdated = () => setVersion(v => v + 1);
    window.addEventListener(SHOP_UPDATED_EVENT, onUpdated);
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, onUpdated);
    window.addEventListener("user-identities-updated", onUpdated);
    return () => {
      window.removeEventListener(SHOP_UPDATED_EVENT, onUpdated);
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, onUpdated);
      window.removeEventListener("user-identities-updated", onUpdated);
    };
  }, [activeShopAccountId]);

  useEffect(() => {
    onBusyChange?.(loading);
    if (!visible && !loading) onIdle?.();
  }, [loading, visible, onBusyChange, onIdle]);

  useEffect(() => {
    if (!launchTarget) return;
    let targetProductId = launchTarget.productId;
    let ensuredEntry: { product: ShopProduct; store?: ShopStore } | null = null;
    if (launchTarget.snapshot) {
      try {
        ensuredEntry = ensureProductInShopCacheFromSnapshot(launchTarget.snapshot);
        targetProductId = ensuredEntry.product.id;
      } catch {
        ensuredEntry = null;
      }
    }
    setBlackMarketOpen(false);
    setSelectedTab("home");
    setSelectedStoreId(null);
    setFallbackProductEntry(ensuredEntry);
    setSelectedProductId(targetProductId);
    setSelectedSkuId(launchTarget.skuId || launchTarget.snapshot?.selectedSkuId);
    setVersion(v => v + 1);
    resetScroll();
    onLaunchTargetConsumed?.();
  }, [launchTarget, onLaunchTargetConsumed]);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    if (blackMarketTimerRef.current) clearTimeout(blackMarketTimerRef.current);
  }, []);

  function showToast(text: string, ok = true) {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ ok, text });
    toastTimerRef.current = setTimeout(() => setToast(null), 2200);
  }

  function resetScroll() {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }

  // 读取最新缓存、类目、账户购物数据与旧存量订单（零轮询）
  const categories: ShopCategoryDef[] = useMemo(() => {
    void version;
    return getEnabledShopCategories();
  }, [version]);

  const cache = useMemo(() => {
    void version;
    return loadShopCache();
  }, [version]);

  const accountData = useMemo(() => {
    void version;
    return loadShopAccountData(activeShopAccountId);
  }, [version, activeShopAccountId]);

  const legacyOrders: ShoppingOrder[] = useMemo(() => {
    void version;
    // 旧版单用户只读归档仅向默认绑定用户（映射到 USER_ACCOUNT_ID）展示，避免串到其他用户
    if (activeShopAccountId !== USER_ACCOUNT_ID) return [];
    return loadShoppingState().orders;
  }, [version, activeShopAccountId]);

  const localRecommendation = useMemo(() => {
    void version;
    return buildLocalHomeRecommendations(10);
  }, [version]);

  const flashSaleInfo = useMemo(() => {
    void version;
    return loadCurrentFlashSaleItems();
  }, [version]);

  const validCoupons = useMemo(() => {
    void version;
    return pruneExpiredCoupons(activeShopAccountId);
  }, [version, activeShopAccountId]);

  const availableCouponCount = useMemo(
    () => validCoupons.filter(c => c.status === "available").length,
    [validCoupons],
  );

  const favoriteSet = useMemo(
    () => new Set(accountData.favoriteProductIds),
    [accountData.favoriteProductIds],
  );

  const cartBadgeCount = useMemo(
    () => accountData.cart.reduce((sum, item) => sum + item.quantity, 0),
    [accountData.cart],
  );

  const cartTotalAmount = useMemo(
    () => accountData.cart.reduce((sum, item) => sum + item.currentUnitPrice * item.quantity, 0),
    [accountData.cart],
  );

  const selectedProduct = selectedProductId
    ? (cache.products[selectedProductId] ?? (fallbackProductEntry?.product.id === selectedProductId ? fallbackProductEntry.product : null))
    : null;
  const selectedProductStore = selectedProduct
    ? (cache.stores[selectedProduct.storeId] ?? (fallbackProductEntry?.product.id === selectedProduct.id ? fallbackProductEntry.store : undefined))
    : undefined;
  const selectedStore = selectedStoreId ? cache.stores[selectedStoreId] ?? null : null;
  const selectedStoreProducts = useMemo(() => {
    if (!selectedStore) return [];
    return Object.values(cache.products).filter(p => p.storeId === selectedStore.id);
  }, [cache.products, selectedStore]);

  const browseProducts = useMemo(() => {
    if (!browseState) return [];
    return browseState.productIds
      .map(id => cache.products[id])
      .filter((p): p is ShopProduct => Boolean(p));
  }, [browseState, cache.products]);

  const browseStores = useMemo(() => {
    if (!browseState) return [];
    const ids = new Set([...browseState.storeIds, ...browseProducts.map(p => p.storeId)]);
    return Array.from(ids)
      .map(id => cache.stores[id])
      .filter((s): s is ShopStore => Boolean(s));
  }, [browseState, browseProducts, cache.stores]);

  const browseTotalPages = Math.max(1, Math.ceil(browseProducts.length / SHOP_PAGE_SIZE));
  const safeBrowsePage = Math.min(browsePage, browseTotalPages);
  const pagedBrowseProducts = useMemo(
    () => browseProducts.slice((safeBrowsePage - 1) * SHOP_PAGE_SIZE, safeBrowsePage * SHOP_PAGE_SIZE),
    [browseProducts, safeBrowsePage],
  );

  const favoriteProducts = useMemo(
    () => accountData.favoriteProductIds
      .map(id => cache.products[id])
      .filter((p): p is ShopProduct => Boolean(p)),
    [accountData.favoriteProductIds, cache.products],
  );
  const favTotalPages = Math.max(1, Math.ceil(favoriteProducts.length / SHOP_PAGE_SIZE));
  const safeFavPage = Math.min(favPage, favTotalPages);
  const pagedFavorites = useMemo(
    () => favoriteProducts.slice((safeFavPage - 1) * SHOP_PAGE_SIZE, safeFavPage * SHOP_PAGE_SIZE),
    [favoriteProducts, safeFavPage],
  );

  // ── 交互处理 ─────────────────────────────

  function enterBlackMarketFromSearch() {
    if (isReverseMode || blackMarketTransition) return;
    setBlackMarketTransition(true);
    setSelectedProductId(null);
    setSelectedStoreId(null);
    setBrowseState(null);
    blackMarketTimerRef.current = setTimeout(() => {
      setSearchInput("");
      setBlackMarketTransition(false);
      setBlackMarketOpen(true);
      blackMarketTimerRef.current = null;
    }, 780);
  }

  async function openCategory(cat: ShopCategoryDef, forceRefresh = false) {
    if (loading) return;
    setSelectedTab("home");
    setSelectedProductId(null);
    setSelectedStoreId(null);
    setBrowsePage(1);
    setBrowseError(null);
    setLoading(true);
    setBrowseState({
      mode: "category",
      categoryId: cat.id,
      keyword: "",
      title: `${cat.icon} ${cat.name}`,
      productIds: [],
      storeIds: [],
      fromCache: false,
    });
    resetScroll();

    const res = await fetchShopCatalogForQuery({ categoryId: cat.id, keyword: "", forceRefresh });
    setBrowseState({
      mode: "category",
      categoryId: cat.id,
      keyword: "",
      title: `${cat.icon} ${cat.name}`,
      productIds: res.products.map(p => p.id),
      storeIds: res.stores.map(s => s.id),
      fromCache: res.fromCache,
      offlineFallback: res.offlineFallback,
      clampedPriceCount: res.clampedPriceCount,
    });
    setBrowseError(res.error ?? null);
    setLoading(false);
    setVersion(v => v + 1);
  }

  async function runSearch(rawQuery: string, forceRefresh = false) {
    const query = rawQuery.trim();
    if (!query || loading || blackMarketTransition) return;
    if (isBlackMarketSearchTrigger(query)) {
      enterBlackMarketFromSearch();
      return;
    }
    setSelectedTab("home");
    setSelectedProductId(null);
    setSelectedStoreId(null);
    setBrowsePage(1);
    setBrowseError(null);
    setLoading(true);
    setBrowseState({
      mode: "search",
      categoryId: "all",
      keyword: query,
      title: `搜索：${query}`,
      productIds: [],
      storeIds: [],
      fromCache: false,
    });
    resetScroll();

    const res = await fetchShopCatalogForQuery({ categoryId: "all", keyword: query, forceRefresh });
    setBrowseState({
      mode: "search",
      categoryId: "all",
      keyword: query,
      title: `搜索：${query}`,
      productIds: res.products.map(p => p.id),
      storeIds: res.stores.map(s => s.id),
      fromCache: res.fromCache,
      offlineFallback: res.offlineFallback,
      clampedPriceCount: res.clampedPriceCount,
    });
    setBrowseError(res.error ?? null);
    setLoading(false);
    setVersion(v => v + 1);
  }

  function handleSearchSubmit(e: FormEvent) {
    e.preventDefault();
    void runSearch(searchInput);
  }

  function handleToggleFavorite(productId: string) {
    if (isReverseMode) {
      showToast("反查模式下不可修改对方收藏", false);
      return;
    }
    const wasFav = favoriteSet.has(productId);
    toggleFavoriteProduct(productId, activeShopAccountId);
    setVersion(v => v + 1);
    showToast(wasFav ? "已取消收藏" : "已加入收藏");
  }

  function handleAddToCart(product: ShopProduct, sku: ShopSku, quantity: number) {
    if (isReverseMode) {
      showToast("反查模式下不可修改对方购物车", false);
      return { ok: false, error: "反查模式下不可修改对方购物车" };
    }
    const res = addItemToShopCart(product, sku, quantity, activeShopAccountId);
    setVersion(v => v + 1);
    if (res.ok) showToast(`已加购：${product.name.slice(0, 10)} (${sku.name})`);
    else showToast(res.error || "加入购物车失败", false);
    return { ok: res.ok, error: res.error };
  }

  function handleQuickAddCart(product: ShopProduct) {
    if (isReverseMode) {
      showToast("反查模式下不可修改对方购物车", false);
      return;
    }
    const availSku = product.skus.find(s => s.stock > 0);
    if (!availSku) {
      showToast("该商品当前所有规格均已缺货", false);
      return;
    }
    handleAddToCart(product, availSku, 1);
  }

  function handleCartQtyChange(cartKey: string, delta: number) {
    const res = updateShopCartQuantity(cartKey, delta, activeShopAccountId);
    setVersion(v => v + 1);
    if (!res.ok && res.error) showToast(res.error, false);
  }

  function handleOpenProduct(product: ShopProduct, skuId?: string) {
    setSelectedProductId(product.id);
    setSelectedSkuId(skuId);
    resetScroll();
  }

  function handleOpenStore(storeId: string) {
    setSelectedProductId(null);
    setSelectedSkuId(undefined);
    setSelectedStoreId(storeId);
    resetScroll();
  }

  function handleBack() {
    if (selectedProductId) {
      setSelectedProductId(null);
      setSelectedSkuId(undefined);
      setFallbackProductEntry(null);
      return;
    }
    if (selectedStoreId) {
      setSelectedStoreId(null);
      return;
    }
    if (browseState && selectedTab === "home") {
      setBrowseState(null);
      setBrowseError(null);
      return;
    }
    onClose(loading);
  }

  function renderProductCard(product: ShopProduct) {
    const swatch = getProductSwatch(product.toneIdx, product.categoryId);
    const isFav = favoriteSet.has(product.id);
    const safeSkus = Array.isArray(product.skus) && product.skus.length > 0 ? product.skus : undefined;
    const totalStock = getProductTotalStock(product);
    const soldOut = totalStock <= 0;
    const minPrice = safeSkus ? Math.min(...safeSkus.map(s => getSkuFinalPrice(product, s))) : getSkuFinalPrice(product);
    const minBasePrice = safeSkus ? Math.min(...safeSkus.map(s => getSkuBasePrice(product, s))) : getSkuBasePrice(product);
    const hasSaleCut = minPrice < minBasePrice;
    const sales = getEffectiveProductSales(product);
    const store = cache.stores[product.storeId];

    return (
      <div
        key={product.id}
        role="button"
        tabIndex={0}
        onClick={() => handleOpenProduct(product)}
        onKeyDown={e => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleOpenProduct(product);
          }
        }}
        className="shop-product-card"
        style={{
          minWidth: 0,
          background: "var(--shop-surface, #fff)",
          borderRadius: "16px",
          padding: "11px",
          boxShadow: "0 4px 18px rgba(0,0,0,0.03)",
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
            handleToggleFavorite(product.id);
          }}
          className="shop-fav-btn"
          style={{
            position: "absolute",
            top: "10px",
            right: "10px",
            width: "28px",
            height: "28px",
            borderRadius: "50%",
            border: "1px solid var(--shop-border, #eee)",
            background: isFav ? "var(--shop-accent, #ff6b00)" : "var(--shop-surface, #fff)",
            color: isFav ? "#fff" : "var(--shop-ink-muted, #71717a)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
          }}
        >
          <Heart size={13} fill={isFav ? "currentColor" : "none"} />
        </button>

        {/* 类目色块 + 图标占位（不生图） */}
        <div
          style={{
            width: "100%",
            height: "96px",
            borderRadius: "12px",
            background: swatch.bg,
            color: swatch.fg,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: "32px",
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
                background: "rgba(24,24,27,0.78)",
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
            color: "var(--shop-ink, #18181b)",
            lineHeight: 1.35,
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
            overflow: "hidden",
          }}
        >
          {product.name}
        </strong>

        <div
          style={{
            fontSize: "calc(10.5px*var(--app-text-scale,1))",
            color: "var(--shop-ink-muted, #71717a)",
            display: "flex",
            alignItems: "center",
            gap: "4px",
            overflow: "hidden",
            whiteSpace: "nowrap",
            textOverflow: "ellipsis",
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{product.storeName}</span>
          {store && (
            <span style={{ fontSize: "9.5px", padding: "0 5px", borderRadius: "999px", background: "var(--shop-chip-bg, #f4f4f5)", color: "var(--shop-ink-sub, #52525b)", flexShrink: 0 }}>
              {STORE_TIER_LABELS[store.tier].slice(0, 2)}
            </span>
          )}
        </div>

        <div style={{ fontSize: "calc(10.5px*var(--app-text-scale,1))", color: "var(--shop-ink-faint, #a1a1aa)", display: "flex", alignItems: "center", gap: "6px" }}>
          <span>{formatSalesLabel(sales)}</span>
          <span style={{ color: "#d97706" }}>★{(Number.isFinite(Number(product.rating)) ? Number(product.rating) : 4.8).toFixed(1)}</span>
          <span>{product.shipFromCityName}</span>
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: "auto", paddingTop: "2px" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: "4px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "calc(14.5px*var(--app-text-scale,1))", fontWeight: 800, color: "var(--shop-accent-strong, #ea580c)" }}>
              ¥{minPrice}
            </span>
            {hasSaleCut && (
              <span style={{ fontSize: "10.5px", color: "var(--shop-ink-faint, #a1a1aa)", textDecoration: "line-through" }}>
                ¥{minBasePrice}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={soldOut}
            aria-label="加入购物车"
            onClick={e => {
              e.stopPropagation();
              handleQuickAddCart(product);
            }}
            style={{
              width: "26px",
              height: "26px",
              borderRadius: "50%",
              border: "none",
              background: soldOut ? "var(--shop-chip-bg, #e4e4e7)" : "var(--shop-accent, #ff6b00)",
              color: soldOut ? "var(--shop-ink-faint, #a1a1aa)" : "#fff",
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
  }

  if (blackMarketOpen) {
    return <BlackMarketApp onClose={() => setBlackMarketOpen(false)} />;
  }

  const headerTitle = selectedProduct
    ? "商品详情"
    : selectedStore
      ? selectedStore.name
      : browseState && selectedTab === "home"
        ? browseState.title
        : selectedTab === "cart"
          ? `购物车 (${accountData.cart.length}/${SHOP_MAX_CART_ITEMS})`
          : selectedTab === "orders"
            ? "订单记录"
            : selectedTab === "favorites"
              ? `我的收藏 (${favoriteProducts.length})`
              : "在线商城";

  return (
    <div
      className="cp-shopping-module shop-app-root"
      data-shop-reverse={isReverseMode ? "true" : undefined}
      style={{
        background: "var(--shop-bg, #f8f9fa)",
        fontFamily: "sans-serif",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        position: "relative",
      }}
    >
      {/* 顶部栏 */}
      <header
        className="shop-header"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          height: "var(--page-header-content-height, 42px)",
          marginTop: "var(--page-header-safe-top, 48px)",
          padding: "1px 18px",
          flexShrink: 0,
          gap: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
          <button
            type="button"
            data-reverse-target="back"
            aria-label="返回"
            onClick={handleBack}
            className="shop-header-btn"
            style={{
              width: "38px",
              height: "38px",
              borderRadius: "50%",
              border: "1px solid var(--shop-border, #eaeaea)",
              background: "var(--shop-surface, #fff)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--shop-ink, #333)",
              flexShrink: 0,
              cursor: "pointer",
            }}
          >
            <ChevronLeft size={21} strokeWidth={2.4} />
          </button>
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
            <strong
              style={{
                fontSize: "calc(16.5px*var(--app-text-scale,1))",
                color: "var(--shop-ink, #18181b)",
                lineHeight: 1.2,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {headerTitle}
            </strong>
            {!selectedProduct && !selectedStore && !browseState && selectedTab === "home" && (
              <span style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "var(--shop-ink-muted, #71717a)" }}>
                按需逛店 · 3 日本地缓存
              </span>
            )}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
          {returnChatSessionId && onReturnToChat && (
            <button
              type="button"
              onClick={() => onReturnToChat(returnChatSessionId)}
              className="shop-header-pill"
              style={{
                height: "34px",
                padding: "0 11px",
                borderRadius: "999px",
                border: "1px solid var(--shop-accent-border, #fed7aa)",
                background: "var(--shop-accent-soft, #fff7ed)",
                color: "var(--shop-accent-strong, #ea580c)",
                fontSize: "11.5px",
                fontWeight: 700,
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                cursor: "pointer",
              }}
            >
              回聊天
            </button>
          )}
          <button
            type="button"
            aria-label="优惠券包"
            onClick={() => setCouponsModalOpen(true)}
            className="shop-header-btn shop-header-pill"
            data-has-badge={availableCouponCount > 0 ? "true" : undefined}
            style={{
              height: "38px",
              padding: "0 10px",
              borderRadius: "999px",
              border: "1px solid var(--shop-border, #eaeaea)",
              background: availableCouponCount > 0 ? "var(--shop-accent-soft, #fff7ed)" : "var(--shop-surface, #fff)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "4px",
              color: availableCouponCount > 0 ? "var(--shop-accent-strong, #ea580c)" : "var(--shop-ink-sub, #52525b)",
              fontSize: "11.5px",
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            <Ticket size={15} />
            {availableCouponCount > 0 ? availableCouponCount : ""}
          </button>
          <button
            type="button"
            aria-label="收货地址簿"
            onClick={() => setCheckoutPayload({ mode: "address_only", items: [] })}
            className="shop-header-btn"
            style={{
              width: "38px",
              height: "38px",
              borderRadius: "50%",
              border: "1px solid var(--shop-border, #eaeaea)",
              background: "var(--shop-surface, #fff)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--shop-ink, #333)",
              cursor: "pointer",
            }}
          >
            <MapPin size={17} />
          </button>
          {!isReverseMode && (
            <button
              type="button"
              aria-label="商城设置"
              onClick={() => setSettingsOpen(true)}
              className="shop-header-btn"
              style={{
                width: "38px",
                height: "38px",
                borderRadius: "50%",
                border: "1px solid var(--shop-border, #eaeaea)",
                background: "var(--shop-surface, #fff)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--shop-ink, #333)",
                cursor: "pointer",
              }}
            >
              <Settings2 size={18} />
            </button>
          )}
        </div>
      </header>

      {/* 黑市彩蛋转场 */}
      {blackMarketTransition && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            zIndex: 260,
            background: "rgba(9,9,11,0.94)",
            color: "#f4f4f5",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "10px",
          }}
        >
          <Loader2 size={24} className="animate-spin" />
          <span style={{ letterSpacing: "0.2em", fontSize: "13px" }}>ENTERING BLACK MARKET...</span>
        </div>
      )}

      {/* 主滚动区 */}
      <div
        ref={scrollRef}
        className="shop-scroll-body"
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          padding: "12px 16px 86px",
        }}
      >
        {/* 1. 商品详情页 */}
        {selectedProduct ? (
          <ShopViewErrorBoundary
            resetKey={selectedProduct.id}
            onRecover={() => {
              setSelectedProductId(null);
              setSelectedSkuId(undefined);
              setFallbackProductEntry(null);
            }}
          >
            <ShopProductDetail
              product={selectedProduct}
              store={selectedProductStore}
              initialSkuId={selectedSkuId}
              isFavorite={favoriteSet.has(selectedProduct.id)}
              onToggleFavorite={handleToggleFavorite}
              onAddToCart={(prod, sku, qty) => {
                if (isReverseMode) {
                  showToast("反查模式下不可修改对方购物车", false);
                  return { ok: false, error: "反查模式下不可修改对方购物车" };
                }
                return handleAddToCart(prod, sku, qty);
              }}
              onBuyNow={isReverseMode ? undefined : (prod, sku, qty) => {
                setCheckoutPayload({
                  mode: "checkout",
                  items: [
                    {
                      productId: prod.id,
                      skuId: sku.id,
                      storeId: prod.storeId,
                      storeName: prod.storeName,
                      categoryId: prod.categoryId,
                      productName: prod.name,
                      skuName: sku.name,
                      icon: prod.icon,
                      toneIdx: prod.toneIdx,
                      unitPrice: getSkuFinalPrice(prod, sku),
                      quantity: qty,
                      shipFromCityId: prod.shipFromCityId,
                      shipFromCityName: prod.shipFromCityName,
                    },
                  ],
                });
              }}
              onOpenStore={handleOpenStore}
              onOpenService={(st, prod) => setServiceContext({ store: st, product: prod })}
              onShare={(prod, sku) => setShareContext({ product: prod, sku, store: selectedProductStore })}
            />
          </ShopViewErrorBoundary>
        ) : selectedStore ? (
          /* 2. 店铺页 */
          <ShopStoreView
            store={selectedStore}
            products={selectedStoreProducts}
            favoriteIds={favoriteSet}
            vipRecord={(accountData.storeVips ?? []).find(v => v.storeId === selectedStore.id) ?? null}
            onJoinVip={isReverseMode ? undefined : (st) => {
              const rec = joinShopStoreVip(st, activeShopAccountId);
              setVersion(v => v + 1);
              showToast(`已加入「${st.name}」${SHOP_VIP_TIER_LABELS[rec.vipTier]}，活动将推送至邮箱`);
            }}
            onSelectProduct={handleOpenProduct}
            onToggleFavorite={handleToggleFavorite}
            onQuickAddCart={handleQuickAddCart}
            onOpenService={st => setServiceContext({ store: st })}
          />
        ) : selectedTab === "home" && browseState ? (
          /* 3. 类目页 / 搜索结果页 */
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <form onSubmit={handleSearchSubmit} style={{ display: "flex", gap: "8px" }}>
              <div
                className="shop-search-pill"
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  background: "var(--shop-surface, #fff)",
                  borderRadius: "16px",
                  padding: "0 12px",
                  height: "40px",
                  boxShadow: "0 2px 10px rgba(0,0,0,0.03)",
                }}
              >
                <Search size={16} color="var(--shop-ink-faint, #9ca3af)" />
                <input
                  type="text"
                  value={searchInput}
                  onChange={e => setSearchInput(e.target.value)}
                  placeholder="搜商品关键词..."
                  style={{ flex: 1, border: "none", outline: "none", background: "transparent", fontSize: "calc(13px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)" }}
                />
              </div>
              <button
                type="submit"
                disabled={loading || !searchInput.trim()}
                className="shop-search-submit"
                style={{
                  border: "none",
                  borderRadius: "16px",
                  padding: "0 14px",
                  background: "var(--shop-btn-dark, #18181b)",
                  color: "#fff",
                  fontSize: "calc(12.5px*var(--app-text-scale,1))",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                搜索
              </button>
            </form>

            {/* 状态条：缓存命中 / 强制刷新 */}
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "11px", padding: "3px 8px", borderRadius: "999px", background: browseState.fromCache ? "#f0fdf4" : "#fff7ed", color: browseState.fromCache ? "#15803d" : "#c2410c", fontWeight: 600 }}>
                  {loading
                    ? "正在逛店加载..."
                    : browseState.offlineFallback
                      ? "离线缓存展示"
                      : browseState.fromCache
                        ? "已命中 3 日缓存（零 AI 消耗）"
                        : `本次生成 ${browseProducts.length} 件`}
                </span>
                {Boolean(browseState.clampedPriceCount) && (
                  <span style={{ fontSize: "10.5px", color: "#71717a" }}>
                    已自动校准 {browseState.clampedPriceCount} 处离群价
                  </span>
                )}
              </div>
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  if (browseState.mode === "category") {
                    const cat = categories.find(c => c.id === browseState.categoryId);
                    if (cat) void openCategory(cat, true);
                  } else {
                    void runSearch(browseState.keyword, true);
                  }
                }}
                className="shop-chip-btn"
                style={{
                  border: "1px solid var(--shop-border, #e4e4e7)",
                  background: "var(--shop-surface, #fff)",
                  color: "var(--shop-ink-sub, #3f3f46)",
                  borderRadius: "10px",
                  padding: "4px 9px",
                  fontSize: "11.5px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  cursor: "pointer",
                }}
              >
                <RefreshCw size={12} className={loading ? "animate-spin" : ""} /> 换一批
              </button>
            </div>

            {browseError && (
              <div style={{ padding: "10px 12px", borderRadius: "14px", background: "#fff7ed", border: "1px solid #fed7aa", color: "#9a3412", fontSize: "calc(12px*var(--app-text-scale,1))", display: "flex", alignItems: "center", gap: "7px" }}>
                <AlertCircle size={15} style={{ flexShrink: 0 }} />
                <span>{browseError}</span>
              </div>
            )}

            {loading ? (
              <div style={{ padding: "48px 16px", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px", color: "#71717a" }}>
                <Loader2 size={24} className="animate-spin" color="#ff6b00" />
                <span style={{ fontSize: "calc(13px*var(--app-text-scale,1))" }}>正在生成精选店铺与商品（≤ 10 件）...</span>
              </div>
            ) : (
              <>
                {/* 店铺横滑入口 */}
                {browseStores.length > 0 && (
                  <div style={{ display: "flex", gap: "8px", overflowX: "auto", paddingBottom: "2px" }}>
                    {browseStores.map(st => (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => handleOpenStore(st.id)}
                        className="shop-store-chip"
                        style={{
                          minWidth: "152px",
                          background: "var(--shop-surface, #fff)",
                          border: "1px solid var(--shop-border-soft, #f0f0f2)",
                          borderRadius: "14px",
                          padding: "10px 11px",
                          textAlign: "left",
                          display: "flex",
                          flexDirection: "column",
                          gap: "3px",
                          flexShrink: 0,
                          cursor: "pointer",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                          <Store size={13} color="var(--shop-accent-strong, #ea580c)" />
                          <strong style={{ fontSize: "12px", color: "var(--shop-ink, #18181b)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {st.name}
                          </strong>
                        </div>
                        <span style={{ fontSize: "10.5px", color: "var(--shop-ink-muted, #71717a)" }}>
                          {STORE_TIER_LABELS[st.tier]} · ★{st.rating.toFixed(1)} · {st.shipFromCityName}
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {/* 商品网格（分页，每页 ≤ 20 条） */}
                {pagedBrowseProducts.length === 0 ? (
                  <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "18px", padding: "32px 16px", textAlign: "center", color: "var(--shop-ink-muted, #71717a)", fontSize: "calc(12.5px*var(--app-text-scale,1))" }}>
                    暂无可展示商品，可换个关键词或稍后重试。
                  </div>
                ) : (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "12px" }}>
                    {pagedBrowseProducts.map(renderProductCard)}
                  </div>
                )}

                {browseTotalPages > 1 && (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "12px", paddingTop: "6px" }}>
                    <button
                      type="button"
                      disabled={safeBrowsePage <= 1}
                      onClick={() => { setBrowsePage(p => Math.max(1, p - 1)); resetScroll(); }}
                      className="shop-chip-btn"
                      style={{ border: "1px solid var(--shop-border, #e4e4e7)", background: "var(--shop-surface, #fff)", color: "var(--shop-ink, #18181b)", borderRadius: "10px", padding: "5px 11px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "3px" }}
                    >
                      <ChevronLeft size={14} /> 上一页
                    </button>
                    <span style={{ fontSize: "12px", color: "var(--shop-ink-sub, #52525b)" }}>{safeBrowsePage} / {browseTotalPages}</span>
                    <button
                      type="button"
                      disabled={safeBrowsePage >= browseTotalPages}
                      onClick={() => { setBrowsePage(p => Math.min(browseTotalPages, p + 1)); resetScroll(); }}
                      className="shop-chip-btn"
                      style={{ border: "1px solid var(--shop-border, #e4e4e7)", background: "var(--shop-surface, #fff)", color: "var(--shop-ink, #18181b)", borderRadius: "10px", padding: "5px 11px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "3px" }}
                    >
                      下一页 <ChevronRight size={14} />
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : selectedTab === "home" ? (
          /* 4. 首页（类目入口 + 搜索 + 待确认代付提醒 + 纯本地缓存推荐位，零 AI 调用） */
          <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
            {(accountData.payForMeRequests ?? []).some(r => r.status === "pending") && (
              <button
                type="button"
                onClick={() => { setSelectedTab("orders"); resetScroll(); }}
                style={{
                  border: "1px solid #fed7aa",
                  background: "#fff7ed",
                  borderRadius: "16px",
                  padding: "10px 13px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span style={{ fontSize: "12px", color: "#9a3412", fontWeight: 700 }}>
                  💳 有 {(accountData.payForMeRequests ?? []).filter(r => r.status === "pending").length} 条来自 TA 的待确认代付请求
                </span>
                <span style={{ fontSize: "11.5px", color: "#ea580c", fontWeight: 700 }}>去处理 ›</span>
              </button>
            )}
            <form onSubmit={handleSearchSubmit} style={{ display: "flex", gap: "8px" }}>
              <div
                className="shop-search-pill"
                style={{
                  flex: 1,
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  background: "var(--shop-surface, #fff)",
                  borderRadius: "18px",
                  padding: "0 14px",
                  height: "42px",
                  boxShadow: "0 3px 14px rgba(0,0,0,0.035)",
                }}
              >
                <Search size={17} color="var(--shop-ink-faint, #9ca3af)" />
                <input
                  type="text"
                  value={searchInput}
                  onChange={e => setSearchInput(e.target.value)}
                  placeholder="搜索商品或关键词..."
                  style={{ flex: 1, border: "none", outline: "none", background: "transparent", fontSize: "calc(13px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)" }}
                />
              </div>
              <button
                type="submit"
                disabled={loading || !searchInput.trim()}
                className="shop-search-submit"
                style={{
                  border: "none",
                  borderRadius: "18px",
                  padding: "0 16px",
                  background: searchInput.trim() ? "var(--shop-accent, #ff6b00)" : "var(--shop-chip-bg, #e4e4e7)",
                  color: searchInput.trim() ? "#fff" : "var(--shop-ink-faint, #a1a1aa)",
                  fontSize: "calc(13px*var(--app-text-scale,1))",
                  fontWeight: 700,
                  cursor: searchInput.trim() ? "pointer" : "not-allowed",
                }}
              >
                搜索
              </button>
            </form>

            {/* 阶段 D：大促横幅与限时秒杀专区（大促期自动出现，零轮询） */}
            {flashSaleInfo.activeSale && (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <div
                  style={{
                    borderRadius: "18px",
                    padding: "13px 15px",
                    background: "linear-gradient(135deg, #ff6b00 0%, #e11d48 100%)",
                    color: "#fff",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: "11px", opacity: 0.9, fontWeight: 600 }}>
                      🎉 平台大促进行中 · 截至 {flashSaleInfo.activeSale.endDate.slice(5)}
                    </div>
                    <strong style={{ fontSize: "16px", display: "block", marginTop: "2px" }}>
                      {flashSaleInfo.activeSale.name}
                    </strong>
                    <div style={{ fontSize: "11px", opacity: 0.9, marginTop: "2px" }}>
                      {flashSaleInfo.activeSale.tagline}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setCouponsModalOpen(true)}
                    style={{
                      border: "none",
                      borderRadius: "12px",
                      padding: "7px 11px",
                      background: "rgba(255,255,255,0.95)",
                      color: "#e11d48",
                      fontSize: "11.5px",
                      fontWeight: 800,
                      flexShrink: 0,
                      cursor: "pointer",
                    }}
                  >
                    券包({availableCouponCount})
                  </button>
                </div>

                {/* 限时秒杀（每日三场，限量抢完即止） */}
                {flashSaleInfo.items.length > 0 && (
                  <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "18px", padding: "12px", boxShadow: "0 3px 14px rgba(0,0,0,0.03)", display: "flex", flexDirection: "column", gap: "9px" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
                        <Zap size={15} color="#e11d48" fill="#e11d48" />
                        <strong style={{ fontSize: "13.5px", color: "var(--shop-ink, #18181b)" }}>限时秒杀</strong>
                        <span style={{ fontSize: "10.5px", padding: "1px 6px", borderRadius: "999px", background: "var(--shop-rose-soft, #fff1f2)", color: "#e11d48", fontWeight: 700 }}>
                          {flashSaleInfo.slotLabel}
                        </span>
                      </div>
                      <span style={{ fontSize: "10.5px", color: "var(--shop-ink-muted, #71717a)" }}>{flashSaleInfo.nextSlotLabel}</span>
                    </div>

                    <div style={{ display: "flex", gap: "9px", overflowX: "auto", paddingBottom: "2px" }}>
                      {flashSaleInfo.items.map(fi => {
                        const out = fi.remainingStock <= 0;
                        const sw = getProductSwatch(fi.toneIdx, fi.categoryId);
                        return (
                          <div
                            key={fi.id}
                            style={{
                              minWidth: "136px",
                              maxWidth: "136px",
                              borderRadius: "14px",
                              background: "var(--shop-surface-soft, #fafafa)",
                              border: "1px solid var(--shop-border-soft, #f0f0f2)",
                              padding: "9px",
                              display: "flex",
                              flexDirection: "column",
                              gap: "5px",
                              opacity: out ? 0.65 : 1,
                              flexShrink: 0,
                            }}
                          >
                            <div style={{ height: "54px", borderRadius: "10px", background: sw.bg, color: sw.fg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "24px" }}>
                              {fi.icon}
                            </div>
                            <strong style={{ fontSize: "11.5px", color: "var(--shop-ink, #18181b)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {fi.productName}
                            </strong>
                            <div style={{ display: "flex", alignItems: "baseline", gap: "4px" }}>
                              <strong style={{ fontSize: "13.5px", color: "#e11d48" }}>¥{fi.flashPrice}</strong>
                              <span style={{ fontSize: "10px", color: "#a1a1aa", textDecoration: "line-through" }}>¥{fi.originalPrice}</span>
                            </div>
                            <button
                              type="button"
                              disabled={out || isReverseMode}
                              onClick={() => {
                                if (out || isReverseMode) return;
                                setCheckoutPayload({
                                  mode: "checkout",
                                  flashSaleItemId: fi.id,
                                  items: [
                                    {
                                      productId: fi.productId,
                                      skuId: fi.skuId,
                                      storeId: fi.storeId,
                                      storeName: fi.storeName,
                                      categoryId: fi.categoryId,
                                      productName: fi.productName,
                                      skuName: fi.skuName,
                                      icon: fi.icon,
                                      toneIdx: fi.toneIdx,
                                      unitPrice: fi.flashPrice,
                                      quantity: 1,
                                      shipFromCityId: fi.shipFromCityId,
                                      shipFromCityName: fi.shipFromCityName,
                                    },
                                  ],
                                });
                              }}
                              style={{
                                border: "none",
                                borderRadius: "9px",
                                padding: "5px",
                                background: out ? "#e4e4e7" : "#e11d48",
                                color: out ? "#71717a" : "#fff",
                                fontSize: "11px",
                                fontWeight: 700,
                                cursor: out ? "not-allowed" : "pointer",
                              }}
                            >
                              {out ? "已抢光" : `抢购(余${fi.remainingStock})`}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* 固定类目入口网格 */}
            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px" }}>
                <strong style={{ fontSize: "calc(14px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)" }}>全部分类</strong>
                <span style={{ fontSize: "11px", color: "var(--shop-ink-muted, #71717a)" }}>点开类目按需逛店</span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "10px" }}>
                {categories.map(cat => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => void openCategory(cat)}
                    className="shop-category-tile"
                    style={{
                      background: "var(--shop-surface, #fff)",
                      border: "none",
                      borderRadius: "16px",
                      padding: "11px 6px",
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: "6px",
                      boxShadow: "0 3px 12px rgba(0,0,0,0.025)",
                      cursor: "pointer",
                    }}
                  >
                    <span
                      style={{
                        width: "40px",
                        height: "40px",
                        borderRadius: "13px",
                        background: cat.swatchBg,
                        color: cat.swatchAccent,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: "20px",
                      }}
                    >
                      {cat.icon}
                    </span>
                    <span style={{ fontSize: "calc(11.5px*var(--app-text-scale,1))", fontWeight: 600, color: "var(--shop-ink, #27272a)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "100%" }}>
                      {cat.name}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* 本地推荐位（只读缓存 + 生活状态，绝不调 AI） */}
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <Sparkles size={15} color="var(--shop-accent-strong, #ea580c)" />
                  <strong style={{ fontSize: "calc(14px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)" }}>为你推荐</strong>
                </div>
                <span style={{ fontSize: "11px", color: "var(--shop-ink-muted, #71717a)" }}>{localRecommendation.reasonTag}</span>
              </div>

              {localRecommendation.products.length === 0 ? (
                <div
                  className="shop-card"
                  style={{
                    background: "var(--shop-surface, #fff)",
                    borderRadius: "18px",
                    padding: "24px 16px",
                    textAlign: "center",
                    color: "var(--shop-ink-muted, #71717a)",
                    fontSize: "calc(12.5px*var(--app-text-scale,1))",
                    lineHeight: 1.6,
                  }}
                >
                  首页推荐位仅读取本地缓存与生活状态，不会偷偷调 AI。
                  <br />
                  先点开上方任意类目或搜索关键词逛一逛吧。
                </div>
              ) : (
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "12px" }}>
                  {localRecommendation.products.map(renderProductCard)}
                </div>
              )}
            </div>
          </div>
        ) : selectedTab === "cart" ? (
          /* 5. 购物车（上限 30 条 + 规格/数量 + 价格变动提示） */
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {reverseInspection && !reverseInspection.permissions.cart ? (
              <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "18px", padding: "36px 16px", textAlign: "center", color: "var(--shop-ink-muted, #71717a)", fontSize: "calc(13px*var(--app-text-scale,1))" }}>
                用户未开放购物车查看权限。
              </div>
            ) : accountData.cart.length === 0 ? (
              <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "18px", padding: "36px 16px", textAlign: "center", color: "var(--shop-ink-muted, #71717a)", fontSize: "calc(13px*var(--app-text-scale,1))" }}>
                购物车还是空的{isReverseMode ? "。" : "，去首页挑几件喜欢的吧。"}
              </div>
            ) : (
              <>
                {accountData.cart.map(item => {
                  const swatch = getProductSwatch(item.toneIdx, item.categoryId);
                  const cachedProduct = cache.products[item.productId];
                  const cachedSku = cachedProduct?.skus.find(s => s.id === item.skuId);
                  const soldOut = cachedSku ? cachedSku.stock <= 0 : false;
                  const priceDiff = item.currentUnitPrice - item.addedUnitPrice;

                  return (
                    <div
                      key={item.key}
                      data-rp-target={`cart:${item.key}`}
                      className="shop-card"
                      style={{
                        background: "var(--shop-surface, #fff)",
                        borderRadius: "18px",
                        padding: "13px",
                        boxShadow: "0 3px 14px rgba(0,0,0,0.03)",
                        display: "flex",
                        gap: "11px",
                        opacity: soldOut ? 0.68 : 1,
                      }}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        onClick={() => cachedProduct && handleOpenProduct(cachedProduct)}
                        style={{
                          width: "62px",
                          height: "62px",
                          borderRadius: "14px",
                          background: swatch.bg,
                          color: swatch.fg,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          fontSize: "26px",
                          flexShrink: 0,
                          cursor: cachedProduct ? "pointer" : "default",
                        }}
                      >
                        {item.icon}
                      </div>

                      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: "4px" }}>
                        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "6px" }}>
                          <strong style={{ fontSize: "calc(13px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)", lineHeight: 1.35 }}>
                            {item.productName}
                          </strong>
                          {!isReverseMode && (
                            <button
                              type="button"
                              aria-label="删除"
                              onClick={() => setConfirmRemoveCartKey(item.key)}
                              style={{ border: "none", background: "transparent", color: "var(--shop-ink-faint, #a1a1aa)", padding: "2px", cursor: "pointer" }}
                            >
                              <Trash2 size={14} />
                            </button>
                          )}
                        </div>

                        <div style={{ fontSize: "11px", color: "var(--shop-ink-muted, #71717a)", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span style={{ background: "var(--shop-chip-bg, #f4f4f5)", padding: "1px 6px", borderRadius: "6px", color: "var(--shop-ink-sub, #3f3f46)" }}>
                            {item.skuName}
                          </span>
                          <span>{item.storeName}</span>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                            <MapPin size={10} /> {item.shipFromCityName}
                          </span>
                        </div>

                        {priceDiff !== 0 && (
                          <div
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              fontSize: "11px",
                              fontWeight: 600,
                              color: priceDiff < 0 ? "#15803d" : "#b91c1c",
                            }}
                          >
                            {priceDiff < 0 ? <TrendingDown size={12} /> : <TrendingUp size={12} />}
                            <span>
                              {priceDiff < 0
                                ? `比加购时降了 ¥${Math.abs(priceDiff)}`
                                : `比加购时涨了 ¥${priceDiff}`}
                            </span>
                          </div>
                        )}

                        {soldOut && (
                          <div style={{ fontSize: "11px", color: "#dc2626", fontWeight: 600 }}>该规格已售罄缺货</div>
                        )}

                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: "4px" }}>
                          <strong style={{ fontSize: "calc(14.5px*var(--app-text-scale,1))", color: "var(--shop-accent-strong, #ea580c)" }}>
                            ¥{item.currentUnitPrice}
                          </strong>
                          {isReverseMode ? (
                            <span style={{ fontSize: "12px", fontWeight: 700, color: "var(--shop-ink-sub, #52525b)", background: "var(--shop-chip-bg, #f4f4f5)", borderRadius: "8px", padding: "3px 8px" }}>
                              x {item.quantity}
                            </span>
                          ) : (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", background: "var(--shop-chip-bg, #f4f4f5)", borderRadius: "10px", padding: "3px 5px", color: "var(--shop-ink, #18181b)" }}>
                              <button
                                type="button"
                                onClick={() => handleCartQtyChange(item.key, -1)}
                                style={{ width: "22px", height: "22px", borderRadius: "7px", border: "none", background: "var(--shop-surface, #fff)", color: "var(--shop-ink, #18181b)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}
                              >
                                <Minus size={12} />
                              </button>
                              <span style={{ minWidth: "18px", textAlign: "center", fontSize: "12.5px", fontWeight: 700 }}>{item.quantity}</span>
                              <button
                                type="button"
                                disabled={soldOut}
                                onClick={() => handleCartQtyChange(item.key, 1)}
                                style={{ width: "22px", height: "22px", borderRadius: "7px", border: "none", background: "var(--shop-surface, #fff)", color: "var(--shop-ink, #18181b)", display: "flex", alignItems: "center", justifyContent: "center", cursor: soldOut ? "not-allowed" : "pointer" }}
                              >
                                <Plus size={12} />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}

                {/* 底部合计与结算 / 反查代付清空购物车 */}
                <div
                  className="shop-card"
                  style={{
                    background: "var(--shop-surface, #fff)",
                    borderRadius: "18px",
                    padding: "14px 16px",
                    boxShadow: "0 4px 18px rgba(0,0,0,0.035)",
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
                    <div>
                      <div style={{ fontSize: "11px", color: "var(--shop-ink-muted, #71717a)" }}>
                        {isReverseMode ? `由${reverseInspection?.characterName}账户扣款代付` : "商品合计（不含运费）"}
                      </div>
                      <strong style={{ fontSize: "calc(20px*var(--app-text-scale,1))", color: "var(--shop-ink, #18181b)" }}>
                        ¥{cartTotalAmount}
                      </strong>
                    </div>
                    {isReverseMode ? (
                      <button
                        type="button"
                        data-rp-target="buy"
                        disabled={reversePayBusy || !reverseInspection?.onCharacterPayCart}
                        onClick={async () => {
                          if (!reverseInspection?.onCharacterPayCart || reversePayBusy) return;
                          setReversePayBusy(true);
                          try {
                            const res = await reverseInspection.onCharacterPayCart(accountData.cart.map(c => c.key));
                            setVersion(v => v + 1);
                            showToast(res.message, res.ok);
                          } finally {
                            setReversePayBusy(false);
                          }
                        }}
                        style={{
                          border: "none",
                          borderRadius: "14px",
                          padding: "11px 16px",
                          background: reversePayBusy ? "#a1a1aa" : "#ff6b00",
                          color: "#fff",
                          fontSize: "calc(12.5px*var(--app-text-scale,1))",
                          fontWeight: 700,
                          cursor: reversePayBusy ? "wait" : "pointer",
                        }}
                      >
                        {reversePayBusy ? "代付中…" : `${reverseInspection?.characterName}替Ta买单 (${cartBadgeCount})`}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          const orderItems: ShopOrderItem[] = accountData.cart.map(ci => {
                            const prod = cache.products[ci.productId];
                            return {
                              productId: ci.productId,
                              skuId: ci.skuId,
                              storeId: ci.storeId,
                              storeName: ci.storeName,
                              categoryId: ci.categoryId,
                              productName: ci.productName,
                              skuName: ci.skuName,
                              icon: ci.icon,
                              toneIdx: ci.toneIdx,
                              unitPrice: ci.currentUnitPrice,
                              quantity: ci.quantity,
                              shipFromCityId: prod?.shipFromCityId || "",
                              shipFromCityName: ci.shipFromCityName,
                            };
                          });
                          setCheckoutPayload({
                            mode: "checkout",
                            items: orderItems,
                            clearCartKeys: accountData.cart.map(c => c.key),
                          });
                        }}
                        style={{
                          border: "none",
                          borderRadius: "14px",
                          padding: "11px 20px",
                          background: "#ff6b00",
                          color: "#fff",
                          fontSize: "calc(13px*var(--app-text-scale,1))",
                          fontWeight: 700,
                          cursor: "pointer",
                        }}
                      >
                        去结算 ({cartBadgeCount})
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        ) : selectedTab === "favorites" ? (
          /* 6. 收藏 Tab（分页 ≤20 条/页） */
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {pagedFavorites.length === 0 ? (
              <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "18px", padding: "36px 16px", textAlign: "center", color: "var(--shop-ink-muted, #71717a)", fontSize: "calc(13px*var(--app-text-scale,1))" }}>
                暂无收藏商品，点商品右上角爱心即可收藏。
              </div>
            ) : (
              <>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "12px" }}>
                  {pagedFavorites.map(renderProductCard)}
                </div>
                {favTotalPages > 1 && (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "12px" }}>
                    <button
                      type="button"
                      disabled={safeFavPage <= 1}
                      onClick={() => setFavPage(p => Math.max(1, p - 1))}
                      className="shop-chip-btn"
                      style={{ border: "1px solid var(--shop-border, #e4e4e7)", background: "var(--shop-surface, #fff)", color: "var(--shop-ink, #18181b)", borderRadius: "10px", padding: "5px 11px", fontSize: "12px" }}
                    >
                      上一页
                    </button>
                    <span style={{ fontSize: "12px", color: "var(--shop-ink-sub, #52525b)" }}>{safeFavPage} / {favTotalPages}</span>
                    <button
                      type="button"
                      disabled={safeFavPage >= favTotalPages}
                      onClick={() => setFavPage(p => Math.min(favTotalPages, p + 1))}
                      className="shop-chip-btn"
                      style={{ border: "1px solid var(--shop-border, #e4e4e7)", background: "var(--shop-surface, #fff)", color: "var(--shop-ink, #18181b)", borderRadius: "10px", padding: "5px 11px", fontSize: "12px" }}
                    >
                      下一页
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        ) : (
          /* 7. 订单 Tab（阶段 B 完整状态机、SVG 物流、售后与评价，零轮询；下方折叠保留旧历史只读记录） */
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {reverseInspection && !reverseInspection.permissions.orders ? (
              <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "18px", padding: "36px 16px", textAlign: "center", color: "var(--shop-ink-muted, #71717a)", fontSize: "calc(13px*var(--app-text-scale,1))" }}>
                用户未开放订单查看权限。
              </div>
            ) : (
              <ShopOrderViews
                key={activeShopAccountId}
                accountId={activeShopAccountId}
                readOnly={isReverseMode}
                initialOrderId={isReverseMode ? (reverseInspection?.focusedOrderId ?? null) : focusedOrderId}
                onOrderDetailOpenChange={isReverseMode ? undefined : setFocusedOrderId}
              />
            )}
            {legacyOrders.length > 0 && !focusedOrderId && (
              <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "16px", padding: "11px 13px", border: "1px solid var(--shop-border-soft, #ececef)" }}>
                <button
                  type="button"
                  onClick={() => setShowLegacyOrders(v => !v)}
                  style={{ width: "100%", border: "none", background: "transparent", display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12px", fontWeight: 600, color: "var(--shop-ink-muted, #71717a)", cursor: "pointer" }}
                >
                  <span>历史旧版订单归档（{legacyOrders.length} 单，只读）</span>
                  <span>{showLegacyOrders ? "收起" : "展开"}</span>
                </button>
                {showLegacyOrders && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px" }}>
                    {legacyOrders.slice(0, SHOP_PAGE_SIZE).map(order => (
                      <div key={order.id} style={{ padding: "9px 10px", borderRadius: "12px", background: "var(--shop-surface-soft, #fafafa)", fontSize: "11.5px", color: "var(--shop-ink-sub, #52525b)" }}>
                        <div style={{ display: "flex", justifyContent: "space-between" }}>
                          <strong style={{ color: "var(--shop-ink, #27272a)" }}>{order.merchantLabel}</strong>
                          <span>{order.statusLabel} · {order.totalLabel}</span>
                        </div>
                        <div style={{ marginTop: "2px" }}>{order.summary}</div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 轻提示 Toast */}
      {toast && (
        <div
          style={{
            position: "absolute",
            bottom: "74px",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 240,
            background: toast.ok ? "#18181b" : "#b91c1c",
            color: "#fff",
            borderRadius: "999px",
            padding: "8px 14px",
            fontSize: "12px",
            fontWeight: 600,
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            boxShadow: "0 6px 20px rgba(0,0,0,0.18)",
            whiteSpace: "nowrap",
            maxWidth: "88%",
          }}
        >
          {toast.ok ? <Check size={14} /> : <AlertCircle size={14} />}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{toast.text}</span>
        </div>
      )}

      {/* 底部 Tab 导航 */}
      <nav
        className="shop-tab-bar"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: "62px",
          background: "var(--shop-surface, #fff)",
          borderTop: "1px solid var(--shop-border-soft, #f0f0f2)",
          display: "grid",
          gridTemplateColumns: "repeat(4, 1fr)",
          alignItems: "center",
          paddingBottom: "env(safe-area-inset-bottom, 0px)",
          zIndex: 40,
        }}
      >
        {SHOPPING_TABS.map(tab => {
          const Icon = tab.icon;
          const active = selectedTab === tab.id && !selectedProductId && !selectedStoreId;
          return (
            <button
              key={tab.id}
              type="button"
              data-rp-target={tab.id}
              data-active={active ? "true" : "false"}
              className="shop-tab-btn"
              onClick={() => {
                setSelectedTab(tab.id);
                setSelectedProductId(null);
                setSelectedStoreId(null);
                setFocusedOrderId(null);
                if (tab.id !== "home") setBrowseState(null);
                resetScroll();
              }}
              style={{
                border: "none",
                background: "transparent",
                color: active ? "var(--shop-accent, #ff6b00)" : "var(--shop-ink-muted, #71717a)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "3px",
                position: "relative",
                cursor: "pointer",
              }}
            >
              <div style={{ position: "relative", display: "inline-flex" }}>
                <Icon size={20} strokeWidth={active ? 2.4 : 2} />
                {tab.id === "cart" && cartBadgeCount > 0 && (
                  <span
                    style={{
                      position: "absolute",
                      top: "-5px",
                      right: "-9px",
                      minWidth: "16px",
                      height: "16px",
                      borderRadius: "999px",
                      background: "#ef4444",
                      color: "#fff",
                      fontSize: "10px",
                      fontWeight: 700,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: "0 4px",
                    }}
                  >
                    {cartBadgeCount > 99 ? "99+" : cartBadgeCount}
                  </span>
                )}
              </div>
              <span style={{ fontSize: "10.5px", fontWeight: active ? 700 : 500 }}>{tab.label}</span>
            </button>
          );
        })}
      </nav>

      {/* 分享商品到聊天弹窗 */}
      {shareContext && (
        <ShopViewErrorBoundary
          resetKey={shareContext.product.id}
          onRecover={() => setShareContext(null)}
        >
          <ShopShareModal
            product={shareContext.product}
            selectedSku={shareContext.sku}
            store={shareContext.store}
            onClose={() => setShareContext(null)}
            onShared={(_sessionId, targetTitle) => {
              showToast(`已分享给「${targetTitle}」`);
            }}
          />
        </ShopViewErrorBoundary>
      )}

      {/* 万事通客服弹窗 */}
      {serviceContext && (
        <ShopServiceModal
          store={serviceContext.store}
          product={serviceContext.product}
          onClose={() => setServiceContext(null)}
        />
      )}

      {/* 优惠券包弹窗（上限 30 张，过期自动清理） */}
      {couponsModalOpen && (
        <div style={{ position: "fixed", inset: 0, zIndex: 285, background: "rgba(0,0,0,0.48)", display: "flex", alignItems: "flex-end", justifyContent: "center" }} onClick={() => setCouponsModalOpen(false)}>
          <div className="shop-sheet-panel" onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: "460px", maxHeight: "75vh", background: "var(--shop-bg, #f8f9fa)", borderTopLeftRadius: "24px", borderTopRightRadius: "24px", display: "flex", flexDirection: "column", overflow: "hidden" }}>
            <div className="shop-sheet-header" style={{ background: "var(--shop-surface, #fff)", padding: "14px 18px", borderBottom: "1px solid var(--shop-border-soft, #f0f0f2)", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <strong style={{ fontSize: "15px", color: "var(--shop-ink, #18181b)" }}>🎟️ 我的优惠券（{validCoupons.length}/30）</strong>
              <button type="button" onClick={() => setCouponsModalOpen(false)} style={{ width: "30px", height: "30px", borderRadius: "50%", border: "none", background: "var(--shop-chip-bg, #f4f4f5)", color: "var(--shop-ink, #18181b)", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}>
                <X size={16} />
              </button>
            </div>
            <div style={{ flex: 1, overflowY: "auto", padding: "14px 16px 24px", display: "flex", flexDirection: "column", gap: "9px" }}>
              {validCoupons.length === 0 ? (
                <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "16px", padding: "32px 16px", textAlign: "center", color: "var(--shop-ink-muted, #71717a)", fontSize: "12.5px" }}>
                  当前暂无有效优惠券（大促期间自动发放，过期券会自动清理；可在商城设置中测试开启大促体验）。
                </div>
              ) : (
                validCoupons.map(c => {
                  const used = c.status === "used";
                  return (
                    <div key={c.id} className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "16px", padding: "12px 14px", border: used ? "1px solid var(--shop-border-soft, #ececef)" : "1px solid var(--shop-accent-border, #fed7aa)", opacity: used ? 0.6 : 1, display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
                      <div>
                        <strong style={{ fontSize: "13px", color: used ? "var(--shop-ink-muted, #71717a)" : "var(--shop-accent-strong, #9a3412)", display: "block" }}>{c.title}</strong>
                        <div style={{ fontSize: "11px", color: "var(--shop-ink-muted, #71717a)", marginTop: "2px" }}>
                          {c.scopeLabel} · {c.threshold > 0 ? `满¥${c.threshold}可用` : "无门槛"} · 有效期至 {c.expiresDate}
                        </div>
                      </div>
                      <span style={{ fontSize: "11px", fontWeight: 700, padding: "3px 8px", borderRadius: "999px", background: used ? "var(--shop-chip-bg, #f4f4f5)" : "var(--shop-accent-soft, #fff7ed)", color: used ? "var(--shop-ink-muted, #71717a)" : "var(--shop-accent-strong, #ea580c)", flexShrink: 0 }}>
                        {used ? "已使用" : "可用"}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* 下单确认与地址簿弹窗 */}
      {checkoutPayload && (
        <ShopCheckoutModal
          mode={checkoutPayload.mode}
          items={checkoutPayload.items}
          clearCartKeys={checkoutPayload.clearCartKeys}
          flashSaleItemId={checkoutPayload.flashSaleItemId}
          accountId={activeShopAccountId}
          onClose={() => setCheckoutPayload(null)}
          onOrderCreated={order => {
            setSelectedProductId(null);
            setSelectedStoreId(null);
            setSelectedTab("orders");
            setFocusedOrderId(order.id);
            setVersion(v => v + 1);
            showToast(`下单成功，已付款 ¥${order.paidAmount}`);
          }}
        />
      )}

      {/* 独立设置弹窗 */}
      {settingsOpen && (
        <ShopSettingsModal
          onClose={() => setSettingsOpen(false)}
          onUpdated={() => {
            ensureSaleCouponsAndEventsForAccount(activeShopAccountId);
            setVersion(v => v + 1);
          }}
        />
      )}

      {/* 购物车删除确认 */}
      {confirmRemoveCartKey && (
        <ConfirmDialog
          title="移出购物车？"
          message="确认从购物车删除这件商品吗？"
          variant="danger"
          confirmLabel="删除"
          cancelLabel="取消"
          onConfirm={() => {
            removeShopCartItem(confirmRemoveCartKey, activeShopAccountId);
            setConfirmRemoveCartKey(null);
            setVersion(v => v + 1);
          }}
          onCancel={() => setConfirmRemoveCartKey(null)}
        />
      )}
    </div>
  );
}
