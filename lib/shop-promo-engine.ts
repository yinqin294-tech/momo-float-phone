// lib/shop-promo-engine.ts
// 购物系统阶段 D：大促日历（复用中国日历）、档次折扣、优惠券（上限30自动清过期+最优券）、限时秒杀、char 大促囤货与查手机真实营销短信联动

import { getRealCalendarDayContext, getSchoolBreakForDate } from "./calendar-china";
import { formatIsoDate, parseIsoDate } from "./calendar-utils";
import { computeNetAssets, formatFuzzyAmount, generateAccountRecordId, loadAccountProfileCold, seededInt, seededRandom } from "./account-storage";
import { settleAccountLazily } from "./account-settlement";
import { getCharAccountId, USER_ACCOUNT_ID } from "./account-types";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { appendShopSmsToCharacterPhone } from "./shop-order-engine";
import {
  emitShopDomainEvent,
  emitShopUpdated,
  loadShopAccountData,
  loadShopCache,
  loadShopConfig,
  makeCityId,
  makeProductId,
  makeSkuId,
  makeStoreId,
  registerSaleDiscountResolver,
  saveShopAccountData,
  syncCartPricesFromCache,
} from "./shop-storage";
import type {
  ShopCoupon,
  ShopFlashSaleItem,
  ShopOrderItem,
  ShopProduct,
  ShopSaleEvent,
  ShopSaleKind,
  ShopStoreTier,
} from "./shop-types";

const SHOP_FLASH_STATE_KEY = "shop:flash_sales";
registerKvMigration(SHOP_FLASH_STATE_KEY);

export const MAX_SHOP_COUPONS = 30;

// ── 1. 大促日历（复用 lib/calendar-china.ts：年货节锚定春节、开学季锚定寒暑假、覆盖618/双11/双12/情人节/七夕/520） ──

// 2025-2028 七夕（农历七月初七）公历映射
const QIXI_DATES: Record<number, string> = {
  2025: "08-29",
  2026: "08-19",
  2027: "08-08",
  2028: "08-26",
};

const TIER_DISCOUNTS_MAJOR: Record<ShopStoreTier, [number, number]> = {
  budget: [0.72, 0.84],
  mid: [0.76, 0.88],
  premium: [0.85, 0.93],
  luxury: [0.94, 0.98], // 奢侈档少打折
};

const TIER_DISCOUNTS_ROMANTIC: Record<ShopStoreTier, [number, number]> = {
  budget: [0.82, 0.90],
  mid: [0.84, 0.92],
  premium: [0.88, 0.95],
  luxury: [0.95, 0.99],
};

function addDaysIso(iso: string, days: number): string {
  const d = parseIsoDate(iso);
  d.setDate(d.getDate() + days);
  return formatIsoDate(d);
}

/** 构造指定公历年份的完整大促日历（复用中国日历春节与寒暑假） */
export function buildAnnualSaleCalendar(year: number): ShopSaleEvent[] {
  // 通过中国日历探测当年春节首日，从而锚定年货节（春节前 18 天至春节前 2 天）
  let springFestivalStart = `${year}-01-29`;
  for (let d = 18; d <= 55; d += 1) {
    const probe = addDaysIso(`${year}-01-01`, d);
    const ctx = getRealCalendarDayContext(probe, { includeSchoolBreak: false });
    if (ctx.holidayName && /春节/.test(ctx.holidayName)) {
      springFestivalStart = probe;
      break;
    }
  }

  // 结合寒暑假锚定秋季开学季（暑假最后 10 天至 9 月 5 日）
  const isSummerEnd = getSchoolBreakForDate(`${year}-08-25`) === "summer";
  const btsStart = isSummerEnd ? `${year}-08-22` : `${year}-08-25`;
  const qixiMd = QIXI_DATES[year] || "08-19";
  const qixiCenter = `${year}-${qixiMd}`;

  return [
    {
      id: `sale_${year}_new_year`,
      kind: "new_year",
      name: "年货节大促",
      tagline: "新春囤货 · 满减神券与年礼直降",
      startDate: addDaysIso(springFestivalStart, -18),
      endDate: addDaysIso(springFestivalStart, -2),
      shipDelayBonusHours: 14,
      delayRateBonus: 0.14,
      tierDiscountRanges: TIER_DISCOUNTS_MAJOR,
    },
    {
      id: `sale_${year}_valentine`,
      kind: "valentine",
      name: "情人节礼遇季",
      tagline: "浪漫献礼 · 香氛饰品与精选礼盒",
      startDate: `${year}-02-10`,
      endDate: `${year}-02-15`,
      shipDelayBonusHours: 6,
      delayRateBonus: 0.06,
      tierDiscountRanges: TIER_DISCOUNTS_ROMANTIC,
    },
    {
      id: `sale_${year}_520`,
      kind: "520",
      name: "520 心动告白季",
      tagline: "心意直降 · 满减与免邮券连发",
      startDate: `${year}-05-16`,
      endDate: `${year}-05-21`,
      shipDelayBonusHours: 6,
      delayRateBonus: 0.06,
      tierDiscountRanges: TIER_DISCOUNTS_ROMANTIC,
    },
    {
      id: `sale_${year}_618`,
      kind: "618",
      name: "618 年中购物节",
      tagline: "全场跨店满减 · 限时秒杀每日三场",
      startDate: `${year}-06-01`,
      endDate: `${year}-06-20`,
      shipDelayBonusHours: 16,
      delayRateBonus: 0.18,
      tierDiscountRanges: TIER_DISCOUNTS_MAJOR,
    },
    {
      id: `sale_${year}_qixi`,
      kind: "qixi",
      name: "七夕东方礼遇",
      tagline: "七夕限定好礼 · 浪漫专享折扣",
      startDate: addDaysIso(qixiCenter, -5),
      endDate: addDaysIso(qixiCenter, 1),
      shipDelayBonusHours: 6,
      delayRateBonus: 0.06,
      tierDiscountRanges: TIER_DISCOUNTS_ROMANTIC,
    },
    {
      id: `sale_${year}_back_to_school`,
      kind: "back_to_school",
      name: "开学焕新季",
      tagline: "数码文具与生活好物开学特惠",
      startDate: btsStart,
      endDate: `${year}-09-05`,
      shipDelayBonusHours: 8,
      delayRateBonus: 0.08,
      tierDiscountRanges: TIER_DISCOUNTS_ROMANTIC,
    },
    {
      id: `sale_${year}_double_11`,
      kind: "double_11",
      name: "双11 全球狂欢节",
      tagline: "年度峰值底价 · 大额满减 + 限时秒杀",
      startDate: `${year}-11-01`,
      endDate: `${year}-11-12`,
      shipDelayBonusHours: 20,
      delayRateBonus: 0.22,
      tierDiscountRanges: TIER_DISCOUNTS_MAJOR,
    },
    {
      id: `sale_${year}_double_12`,
      kind: "double_12",
      name: "双12 年终盛典",
      tagline: "暖冬好物返场 · 跨店满减与运费券",
      startDate: `${year}-12-08`,
      endDate: `${year}-12-13`,
      shipDelayBonusHours: 12,
      delayRateBonus: 0.12,
      tierDiscountRanges: TIER_DISCOUNTS_MAJOR,
    },
  ];
}

export const SALE_KIND_LABELS: Record<ShopSaleKind, string> = {
  new_year: "年货节",
  valentine: "情人节",
  "520": "520礼遇季",
  "618": "618年中大促",
  qixi: "七夕礼遇",
  back_to_school: "开学季",
  double_11: "双11狂欢节",
  double_12: "双12年终盛典",
};

/** 获取当前生效的大促活动（支持设置中 saleOverride 覆写体验/自测） */
export function getActiveShopSale(now: Date = new Date()): ShopSaleEvent | null {
  const cfg = loadShopConfig();
  const override = cfg.promo?.saleOverride ?? "auto";
  const todayIso = formatIsoDate(now);
  const year = now.getFullYear();

  if (override === "off") return null;

  const calendar = buildAnnualSaleCalendar(year);
  if (override !== "auto") {
    const matched = calendar.find(s => s.kind === override);
    if (matched) {
      return {
        ...matched,
        id: `sale_${year}_${override}_override`,
        startDate: todayIso,
        endDate: addDaysIso(todayIso, 3),
      };
    }
  }

  // 检查当年及次年年初（应对跨年年货节）
  const active = calendar.find(s => todayIso >= s.startDate && todayIso <= s.endDate);
  if (active) return active;
  const nextYearFirst = buildAnnualSaleCalendar(year + 1)[0];
  if (nextYearFirst && todayIso >= nextYearFirst.startDate && todayIso <= nextYearFirst.endDate) {
    return nextYearFirst;
  }
  return null;
}

/** 计算指定商品在当前大促下的确定性折扣系数（基准价不变；奢侈档少打折；非大促返回 1） */
export function getProductActiveSaleDiscount(
  product: Pick<ShopProduct, "id" | "storeId" | "promoDiscount">,
  storeTier?: ShopStoreTier,
  now: Date = new Date(),
): number {
  const sale = getActiveShopSale(now);
  if (!sale) {
    return typeof product.promoDiscount === "number" && product.promoDiscount > 0 && product.promoDiscount < 1
      ? product.promoDiscount
      : 1;
  }
  const cache = loadShopCache();
  const tier: ShopStoreTier = storeTier ?? cache.stores[product.storeId]?.tier ?? "mid";
  const [minD, maxD] = sale.tierDiscountRanges[tier] ?? sale.tierDiscountRanges.mid ?? [0.85, 0.95];
  const r = seededRandom(`sale_disc:${sale.id}:${product.id}`);
  return Number((minD + r * (maxD - minD)).toFixed(2));
}

// ── 2. 优惠券管理（上限 30 张、过期自动清理、大促发券、自动选最优券与核销） ─────────────────────────────

export function pruneExpiredCoupons(accountId: string = USER_ACCOUNT_ID, now: Date = new Date()): ShopCoupon[] {
  const todayIso = formatIsoDate(now);
  const data = loadShopAccountData(accountId);
  const valid = (data.coupons ?? [])
    .filter(c => c && c.status !== "expired" && c.expiresDate >= todayIso)
    .slice(0, MAX_SHOP_COUPONS);
  if (valid.length !== (data.coupons ?? []).length) {
    saveShopAccountData({ ...data, coupons: valid });
  }
  return valid;
}

/** 大促期间为账户惰性发放大促优惠券礼包（每场大促仅发一次，不重复发放，并联动查手机营销短信） */
export function ensureSaleCouponsAndEventsForAccount(
  accountId: string = USER_ACCOUNT_ID,
  now: Date = new Date(),
): { activeSale: ShopSaleEvent | null; newlyIssuedCount: number } {
  const activeSale = getActiveShopSale(now);
  const data = loadShopAccountData(accountId);
  const cleanedCoupons = pruneExpiredCoupons(accountId, now);

  // 派发大促结束事件
  if (!activeSale) {
    if (data.lastNotifiedSaleId) {
      saveShopAccountData({ ...data, lastNotifiedSaleId: undefined });
      emitShopDomainEvent("sale", { accountId, summary: "大促活动已结束，商品恢复日常价" });
      syncCartPricesFromCache(accountId);
    }
    return { activeSale: null, newlyIssuedCount: 0 };
  }

  let newlyIssuedCount = 0;
  const claimed = new Set(data.claimedSaleIds ?? []);
  let nextCoupons = [...cleanedCoupons];
  let nextEvents = [...(data.recentEvents ?? [])];
  let changed = false;

  // 首次检测到本次大促开始：派发 sale 事件 + 写入提示词事件 + 同步刷新购物车大促降价提示
  if (data.lastNotifiedSaleId !== activeSale.id) {
    changed = true;
    emitShopDomainEvent("sale", { accountId, summary: `${activeSale.name}正式开启！` });
    if (!nextEvents.some(e => e.kind === "sale_start" && e.orderId === activeSale.id)) {
      nextEvents = [
        {
          id: generateAccountRecordId("sev"),
          kind: "sale_start",
          orderId: activeSale.id,
          fact: `${activeSale.name}已开启，全场满减折扣与秒杀上线`,
          createdAt: now.toISOString(),
        },
        ...nextEvents,
      ].slice(0, 6);
    }
  }

  // 每场大促自动发放 4 张差异化券（全场满减、大额满减、9折券、免运费券）
  if (!claimed.has(activeSale.id)) {
    const expires = activeSale.endDate;
    const issuedAt = now.toISOString();
    const pack: ShopCoupon[] = [
      {
        id: `cpn_${activeSale.id}_fr1`,
        title: `${activeSale.name}·满199减30`,
        type: "full_reduce",
        threshold: 199,
        value: 30,
        scope: "all",
        scopeLabel: "全场通用",
        expiresDate: expires,
        status: "available",
        saleId: activeSale.id,
        issuedAt,
      },
      {
        id: `cpn_${activeSale.id}_fr2`,
        title: `${activeSale.name}·满499减80`,
        type: "full_reduce",
        threshold: 499,
        value: 80,
        scope: "all",
        scopeLabel: "全场通用",
        expiresDate: expires,
        status: "available",
        saleId: activeSale.id,
        issuedAt,
      },
      {
        id: `cpn_${activeSale.id}_pct`,
        title: `${activeSale.name}·满99享8.8折`,
        type: "percent_off",
        threshold: 99,
        value: 88,
        maxDiscount: 120,
        scope: "all",
        scopeLabel: "全场通用",
        expiresDate: expires,
        status: "available",
        saleId: activeSale.id,
        issuedAt,
      },
      {
        id: `cpn_${activeSale.id}_ship`,
        title: `${activeSale.name}·运费抵扣券`,
        type: "free_shipping",
        threshold: 0,
        value: 0,
        scope: "all",
        scopeLabel: "全场免运费",
        expiresDate: expires,
        status: "available",
        saleId: activeSale.id,
        issuedAt,
      },
    ];
    const existingIds = new Set(nextCoupons.map(c => c.id));
    const toAdd = pack.filter(c => !existingIds.has(c.id));
    newlyIssuedCount = toAdd.length;
    nextCoupons = [...toAdd, ...nextCoupons].slice(0, MAX_SHOP_COUPONS);
    claimed.add(activeSale.id);
    changed = true;

    // 若为角色账户，真实联动写入查手机平台营销短信（轻量模板，同日同事件去重封顶）
    if (accountId.startsWith("char:")) {
      const charId = accountId.slice(5);
      void appendShopSmsToCharacterPhone({
        characterId: charId,
        eventDedupKey: `sale_promo:${activeSale.id}`,
        senderName: "星选商城",
        text: `【${activeSale.name}】大促已开启！您有 ${toAdd.length} 张满减/折扣/运费券已到账（最高减¥80），有效期至 ${expires}。`,
      });
    }
  }

  if (changed) {
    saveShopAccountData({
      ...data,
      coupons: nextCoupons,
      recentEvents: nextEvents,
      claimedSaleIds: Array.from(claimed).slice(-12),
      lastNotifiedSaleId: activeSale.id,
    });
    syncCartPricesFromCache(accountId);
  }
  return { activeSale, newlyIssuedCount };
}

/** 计算单张优惠券在指定商品总额与运费下的实际减免金额（不满足门槛/范围返回 0） */
export function evaluateCouponDiscount(params: {
  coupon: ShopCoupon;
  items: ShopOrderItem[];
  goodsAmount: number;
  shippingFee: number;
  todayIso?: string;
}): number {
  const todayIso = params.todayIso || formatIsoDate(new Date());
  const c = params.coupon;
  if (c.status !== "available" || c.expiresDate < todayIso) return 0;

  // 范围校验
  const eligibleGoods = params.items
    .filter(item => {
      if (c.scope === "all") return true;
      if (c.scope === "category") return item.categoryId === c.scopeTargetId;
      if (c.scope === "store") return item.storeId === c.scopeTargetId;
      return false;
    })
    .reduce((s, item) => s + item.unitPrice * item.quantity, 0);

  if (eligibleGoods <= 0 || eligibleGoods < c.threshold) return 0;

  if (c.type === "free_shipping") {
    return Math.max(0, params.shippingFee);
  }
  if (c.type === "full_reduce") {
    return Math.min(eligibleGoods, Math.max(0, Math.round(c.value)));
  }
  if (c.type === "percent_off") {
    const rate = Math.min(99, Math.max(50, Math.round(c.value))) / 100;
    const rawCut = Math.max(1, Math.round(eligibleGoods * (1 - rate)));
    const capped = c.maxDiscount ? Math.min(c.maxDiscount, rawCut) : rawCut;
    return Math.min(eligibleGoods, capped);
  }
  return 0;
}

/** 自动为当前结算选出减免金额最高的最优优惠券 */
export function pickBestCouponForCheckout(params: {
  accountId?: string;
  items: ShopOrderItem[];
  goodsAmount: number;
  shippingFee: number;
}): { bestCoupon: ShopCoupon | null; discountAmount: number; eligibleCoupons: Array<{ coupon: ShopCoupon; discount: number }> } {
  const accountId = params.accountId || USER_ACCOUNT_ID;
  const coupons = pruneExpiredCoupons(accountId);
  const todayIso = formatIsoDate(new Date());

  const evaluated = coupons
    .filter(c => c.status === "available")
    .map(coupon => ({
      coupon,
      discount: evaluateCouponDiscount({
        coupon,
        items: params.items,
        goodsAmount: params.goodsAmount,
        shippingFee: params.shippingFee,
        todayIso,
      }),
    }))
    .filter(e => e.discount > 0)
    .sort((a, b) => b.discount - a.discount || a.coupon.expiresDate.localeCompare(b.coupon.expiresDate));

  return {
    bestCoupon: evaluated[0]?.coupon ?? null,
    discountAmount: evaluated[0]?.discount ?? 0,
    eligibleCoupons: evaluated,
  };
}

/** 核销已使用的优惠券 */
export function markShopCouponUsed(couponId: string, accountId: string = USER_ACCOUNT_ID): void {
  const data = loadShopAccountData(accountId);
  if (!data.coupons.some(c => c.id === couponId && c.status === "available")) return;
  saveShopAccountData(
    {
      ...data,
      coupons: data.coupons.map(c => (c.id === couponId ? { ...c, status: "used" as const } : c)),
    },
    { immediate: true },
  );
}

// ── 3. 限时秒杀（大促期每日 3 场：10:00 / 14:00 / 20:00，库存有限抢完即止，零轮询） ─────────────────────────────

type FlashSaleStoreState = {
  slotKey: string;
  items: ShopFlashSaleItem[];
  updatedAt: string;
};

const FALLBACK_FLASH_POOL = [
  { name: "降噪蓝牙头戴耳机", store: "声界数码官方店", cat: "digital", icon: "🎧", price: 399 },
  { name: "冰丝凉感夏被四件套", store: "棉语织造生活馆", cat: "home", icon: "🛋️", price: 249 },
  { name: "冷萃精品咖啡液 30颗", store: "白昼烘焙研究所", cat: "food", icon: "☕", price: 119 },
  { name: "玻尿酸修护精华双支装", store: "素研实验室旗舰店", cat: "beauty", icon: "🧴", price: 288 },
  { name: "轻量化折叠露营椅", store: "野径机能户外", cat: "sports", icon: "🏃", price: 168 },
  { name: "高定礼盒香薰蜡烛", store: "雾屿居家香氛", cat: "luxury_gift", icon: "🎁", price: 328 },
];

export function getCurrentFlashSaleSlot(now: Date = new Date()): { slotKey: string; slotLabel: string; nextSlotLabel: string } {
  const dateIso = formatIsoDate(now);
  const h = now.getHours();
  if (h < 14) return { slotKey: `${dateIso}:10`, slotLabel: "10:00 场进行中", nextSlotLabel: "下场 14:00" };
  if (h < 20) return { slotKey: `${dateIso}:14`, slotLabel: "14:00 场进行中", nextSlotLabel: "下场 20:00" };
  return { slotKey: `${dateIso}:20`, slotLabel: "20:00 晚场狂欢", nextSlotLabel: "明日 10:00" };
}

export function loadCurrentFlashSaleItems(now: Date = new Date()): {
  activeSale: ShopSaleEvent | null;
  slotLabel: string;
  nextSlotLabel: string;
  items: ShopFlashSaleItem[];
} {
  const activeSale = getActiveShopSale(now);
  const { slotKey, slotLabel, nextSlotLabel } = getCurrentFlashSaleSlot(now);
  if (!activeSale) {
    return { activeSale: null, slotLabel, nextSlotLabel, items: [] };
  }

  if (typeof window !== "undefined") {
    const raw = kvGet(SHOP_FLASH_STATE_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as FlashSaleStoreState;
        if (parsed && parsed.slotKey === slotKey && Array.isArray(parsed.items) && parsed.items.length > 0) {
          return { activeSale, slotLabel, nextSlotLabel, items: parsed.items };
        }
      } catch {
        // rebuild
      }
    }
  }

  // 从缓存挑选最多 3 件 + 模板池补足至 4 件限量秒杀品
  const cache = loadShopCache();
  const cachedProds = Object.values(cache.products)
    .filter(p => p.basePrice >= 20 && p.skus.some(s => s.stock > 0))
    .slice(0, 3);

  const generated: ShopFlashSaleItem[] = [];
  for (const p of cachedProds) {
    const sku = p.skus.find(s => s.stock > 0) ?? p.skus[0];
    const orig = Math.max(1, p.basePrice + (sku?.priceDelta ?? 0));
    const flashRate = 0.55 + seededRandom(`flash_r:${slotKey}:${p.id}`) * 0.17;
    const totalStock = seededInt(`flash_stk:${slotKey}:${p.id}`, 3, 8);
    generated.push({
      id: `fl_${slotKey}_${p.id}`,
      slotKey,
      productId: p.id,
      storeId: p.storeId,
      storeName: p.storeName,
      categoryId: p.categoryId,
      productName: p.name,
      skuId: sku.id,
      skuName: sku.name,
      icon: p.icon,
      toneIdx: p.toneIdx,
      shipFromCityId: p.shipFromCityId,
      shipFromCityName: p.shipFromCityName,
      originalPrice: orig,
      flashPrice: Math.max(1, Math.round(orig * flashRate)),
      totalStock,
      remainingStock: totalStock,
    });
  }

  for (let i = 0; generated.length < 4 && i < FALLBACK_FLASH_POOL.length; i += 1) {
    const tpl = FALLBACK_FLASH_POOL[(seededInt(`flash_fb:${slotKey}`, 0, FALLBACK_FLASH_POOL.length - 1) + i) % FALLBACK_FLASH_POOL.length];
    const storeId = makeStoreId(tpl.store);
    const productId = makeProductId(tpl.store, tpl.name);
    if (generated.some(g => g.productId === productId)) continue;
    const skuId = makeSkuId(productId, "秒杀专享款");
    const totalStock = seededInt(`flash_stk:${slotKey}:${productId}`, 3, 9);
    generated.push({
      id: `fl_${slotKey}_${productId}`,
      slotKey,
      productId,
      storeId,
      storeName: tpl.store,
      categoryId: tpl.cat,
      productName: tpl.name,
      skuId,
      skuName: "秒杀专享款",
      icon: tpl.icon,
      toneIdx: i % 8,
      shipFromCityId: makeCityId("杭州"),
      shipFromCityName: "杭州",
      originalPrice: tpl.price,
      flashPrice: Math.max(1, Math.round(tpl.price * 0.62)),
      totalStock,
      remainingStock: totalStock,
    });
  }

  if (typeof window !== "undefined") {
    const payload: FlashSaleStoreState = { slotKey, items: generated, updatedAt: now.toISOString() };
    kvSet(SHOP_FLASH_STATE_KEY, JSON.stringify(payload));
  }
  return { activeSale, slotLabel, nextSlotLabel, items: generated };
}

/** 扣减限时秒杀库存（抢完返回失败） */
export function deductFlashSaleStock(flashItemId: string, quantity = 1): { ok: boolean; error?: string } {
  if (typeof window === "undefined") return { ok: true };
  const raw = kvGet(SHOP_FLASH_STATE_KEY);
  if (!raw) return { ok: true };
  try {
    const parsed = JSON.parse(raw) as FlashSaleStoreState;
    const idx = parsed.items.findIndex(i => i.id === flashItemId);
    if (idx < 0) return { ok: true };
    const target = parsed.items[idx];
    if (target.remainingStock < quantity) {
      return { ok: false, error: target.remainingStock <= 0 ? "该秒杀商品已抢光！" : `秒杀仅剩 ${target.remainingStock} 件。` };
    }
    const nextItems = parsed.items.map((item, i) =>
      i === idx ? { ...item, remainingStock: item.remainingStock - quantity } : item,
    );
    kvSet(SHOP_FLASH_STATE_KEY, JSON.stringify({ ...parsed, items: nextItems, updatedAt: new Date().toISOString() }));
    emitShopUpdated("flash_sale");
    return { ok: true };
  } catch {
    return { ok: true };
  }
}

// ── 4. 金融与消费画像联动：评估角色大促囤货决策 ─────────────────────────────

export function evaluateCharSaleStockupDecision(characterId: string, sale: ShopSaleEvent): {
  shouldStockup: boolean;
  personalityLabel: string;
  budgetCap: number;
  reasonTag: string;
} {
  const charAcctId = getCharAccountId(characterId);
  const hot = settleAccountLazily(charAcctId);
  const cold = loadAccountProfileCold(charAcctId);
  const net = computeNetAssets(hot);

  const sp = cold?.spendingProfile;
  const personality = sp?.personality ?? (hot.tierTag === "tight" ? "frugal" : hot.tierTag === "wealthy" ? "indulgent" : "rational");
  const labelMap = { frugal: "节俭型", rational: "理性型", indulgent: "享乐型", impulsive: "冲动型" } as const;

  // 金融现金流硬约束：若负债高于现金或手头现金吃紧，强制克制不盲目囤货
  if (hot.cash < Math.max(300, Math.round(hot.estMonthlySpend * 0.15)) || (net.liabilities > 0 && net.liabilities > hot.cash * 2)) {
    return {
      shouldStockup: false,
      personalityLabel: labelMap[personality],
      budgetCap: 0,
      reasonTag: "手头资金偏紧或有负债压力，大促保持克制",
    };
  }

  const baseProb =
    personality === "impulsive" ? 0.85
    : personality === "indulgent" ? 0.65
    : personality === "rational" ? 0.40
    : 0.18; // frugal 节俭型极少冲动囤货

  const roll = seededRandom(`char_sale_stockup:${characterId}:${sale.id}`);
  const shouldStockup = roll < baseProb;
  const budgetRatio =
    personality === "impulsive" ? 0.14
    : personality === "indulgent" ? 0.10
    : personality === "rational" ? 0.06
    : 0.03;

  return {
    shouldStockup,
    personalityLabel: labelMap[personality],
    budgetCap: Math.max(40, Math.min(Math.floor(hot.cash * 0.18), Math.round(hot.estMonthlySpend * budgetRatio))),
    reasonTag: `${sale.name}期间(${labelMap[personality]})囤货约${formatFuzzyAmount(Math.round(hot.estMonthlySpend * budgetRatio))}`,
  };
}

// 向 shop-storage 注册大促折扣解析器，保证 getSkuFinalPrice = 基准价 × 活动折扣且零循环依赖
registerSaleDiscountResolver(product => getProductActiveSaleDiscount(product));
