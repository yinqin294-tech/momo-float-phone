// lib/shop-char-life-engine.ts
// 购物系统阶段 C：char 的购物生活、日程联动、富人管家/保姆代买、聊天购买/送礼/代付校验、浏览30/收藏20真实联动

import { formatIsoDate } from "./calendar-utils";
import { loadOwnerCalendarPlans } from "./calendar-storage";
import { pay, settleAccountLazily } from "./account-settlement";
import {
  formatFuzzyAmount,
  generateAccountRecordId,
  loadAccountHot,
  loadAccountProfileCold,
  resolveEffectiveUserAccountId,
  saveAccountHot,
  seededInt,
  seededRandom,
  toPositiveInt,
} from "./account-storage";
import { createUserPaymentRequest, getSpendableAssetsSnapshot } from "./account-transactions";
import { getCharAccountId, USER_ACCOUNT_ID, type AccountHotState, type WealthTierTag } from "./account-types";
import { loadCharacters } from "./character-storage";
import { publishWorldEvent } from "./world-event-bus";
import { isCharacterScheduleFreeForShopping } from "./world-shop-bridge";
import {
  appendShopSmsToCharacterPhone,
  applyShopAfterSale,
  cancelOrderBeforeShipment,
  ensureShopAddresses,
  placeShopOrder,
  reconcileShopOrdersLazily,
} from "./shop-order-engine";
import {
  ensureSaleCouponsAndEventsForAccount,
  evaluateCharSaleStockupDecision,
} from "./shop-promo-engine";
import {
  SHOP_MAX_CHAR_BROWSING,
  SHOP_MAX_CHAR_FAVORITES,
  emitShopDomainEvent,
  emitShopUpdated,
  getSkuFinalPrice,
  loadShopAccountData,
  loadShopCache,
  loadShopGeo,
  makeCityId,
  makeProductId,
  makeSkuId,
  makeStoreId,
  saveShopAccountData,
} from "./shop-storage";
import type {
  ShopAddress,
  ShopBrowsingItem,
  ShopCartItem,
  ShopOrder,
  ShopOrderItem,
  ShopPayForMeRequest,
  ShopProduct,
} from "./shop-types";

// ── 1. 按阶层与人设兴趣的轻量商品模板池（不调 AI） ─────────────────────────────

type HabitTemplateItem = {
  key: string;
  name: string;
  skuName: string;
  storeName: string;
  categoryId: string;
  icon: string;
  minRatio: number;
  maxRatio: number;
  tiers: WealthTierTag[];
  interestRegex?: RegExp;
};

const CHAR_HABIT_TEMPLATE_POOL: HabitTemplateItem[] = [
  { key: "coffee_bean", name: "精品手冲挂耳咖啡礼盒", skuName: "中深烘 20包", storeName: "白昼烘焙研究所", categoryId: "food", icon: "☕", minRatio: 0.004, maxRatio: 0.012, tiers: ["modest", "comfortable", "affluent", "wealthy"], interestRegex: /咖啡|加班|工作|熬夜|写作/ },
  { key: "snack_box", name: "低卡烘焙轻食零食包", skuName: "混合口味箱装", storeName: "山野麦田食品店", categoryId: "food", icon: "🥐", minRatio: 0.003, maxRatio: 0.009, tiers: ["tight", "modest", "comfortable"] },
  { key: "notebook", name: "道林纸精装手账本套装", skuName: "A5 网格款", storeName: "纸间慢行文创", categoryId: "hobby", icon: "📓", minRatio: 0.003, maxRatio: 0.008, tiers: ["tight", "modest", "comfortable"], interestRegex: /学生|画|书|写|记录|文具/ },
  { key: "candle", name: "雪松柑橘无火香薰扩香石", skuName: "200ml 礼盒装", storeName: "雾屿居家香氛", categoryId: "home", icon: "🕯️", minRatio: 0.006, maxRatio: 0.018, tiers: ["comfortable", "affluent", "wealthy"] },
  { key: "bedding", name: "长绒棉裸睡四件套", skuName: "1.8m 暖灰", storeName: "棉语织造生活馆", categoryId: "home", icon: "🛏️", minRatio: 0.012, maxRatio: 0.032, tiers: ["modest", "comfortable", "affluent"] },
  { key: "skincare", name: "氨基酸温和修护精华套组", skuName: "正装 50ml", storeName: "素研实验室旗舰店", categoryId: "beauty", icon: "🧴", minRatio: 0.008, maxRatio: 0.025, tiers: ["modest", "comfortable", "affluent", "wealthy"] },
  { key: "earphone_case", name: "桌面磁吸无线快充支架", skuName: "磨砂深空灰", storeName: "极简桌面数码", categoryId: "digital", icon: "🔋", minRatio: 0.005, maxRatio: 0.016, tiers: ["tight", "modest", "comfortable", "affluent"], interestRegex: /数码|电脑|游戏|程序|办公/ },
  { key: "sport_gear", name: "轻量透气运动速干外套", skuName: "L 码 雾蓝", storeName: "野径机能户外", categoryId: "sports", icon: "🏃", minRatio: 0.008, maxRatio: 0.024, tiers: ["modest", "comfortable", "affluent"], interestRegex: /运动|健身|跑|球|户外/ },
  { key: "cashmere_scarf", name: "纯山羊绒双面围巾", skuName: "燕麦色 礼盒", storeName: "LUMEN 轻奢甄选", categoryId: "luxury_gift", icon: "🧣", minRatio: 0.015, maxRatio: 0.045, tiers: ["affluent", "wealthy"] },
  { key: "tea_set", name: "武夷正岩大红袍品鉴礼盒", skuName: "特级 150g", storeName: "云深茶社直营", categoryId: "luxury_gift", icon: "🍵", minRatio: 0.012, maxRatio: 0.038, tiers: ["affluent", "wealthy"] },
  { key: "daily_pack", name: "家庭装柔韧抽纸与洗护日用", skuName: "整箱囤货装", storeName: "邻家日用百货", categoryId: "home", icon: "🧻", minRatio: 0.002, maxRatio: 0.007, tiers: ["tight", "modest", "comfortable", "affluent", "wealthy"] },
  { key: "knitwear", name: "垂感宽松针织开衫", skuName: "深炭黑", storeName: "素色衣橱工作室", categoryId: "fashion", icon: "🧥", minRatio: 0.009, maxRatio: 0.026, tiers: ["modest", "comfortable", "affluent"] },
];

function findProxyBuyerInfo(charAccountId: string): { proxyName?: string; subCardId?: string; subCardLabel?: string } {
  const hot = loadAccountHot(charAccountId);
  const cold = loadAccountProfileCold(charAccountId);
  if (!hot) return {};

  const npcCard = hot.subCards.find(
    c => c.status === "active" && c.holderType === "npc" && /保姆|管家|阿姨|家政|助理/.test(c.holderName),
  );
  if (npcCard) {
    return {
      proxyName: npcCard.holderName,
      subCardId: npcCard.id,
      subCardLabel: `${npcCard.holderName}副卡(${npcCard.cardNumber.slice(-4)})`,
    };
  }
  const hasDomesticRecurring = Boolean(
    cold?.recurringItems.some(i => /保姆|管家|家政|阿姨/.test(i.name) || /保姆|管家/.test(i.payer)),
  );
  if (hasDomesticRecurring || hot.tierTag === "wealthy" || hot.tierTag === "affluent") {
    return {
      proxyName: hot.tierTag === "wealthy" ? "家庭管家" : "保姆阿姨",
    };
  }
  return {};
}

function resolveDefaultCharAddress(characterId: string, proxyName?: string): ShopAddress {
  const charAcctId = getCharAccountId(characterId);
  const addrs = ensureShopAddresses(charAcctId);
  const base = addrs.find(a => a.isDefault) ?? addrs[0];
  if (proxyName) {
    return {
      ...base,
      recipientKind: "npc",
      recipientName: `${proxyName}（代收）`,
      note: `替${base.recipientName}代买代收`,
    };
  }
  return base;
}

function buildOrderItemFromTemplate(tpl: HabitTemplateItem, unitPrice: number): ShopOrderItem {
  const geo = loadShopGeo();
  const city = geo.cities[seededInt(`tpl_city:${tpl.key}`, 0, Math.max(0, geo.cities.length - 1))] ?? geo.cities[0];
  const storeId = makeStoreId(tpl.storeName);
  const productId = makeProductId(tpl.storeName, tpl.name);
  const skuId = makeSkuId(productId, tpl.skuName);
  return {
    productId,
    skuId,
    storeId,
    storeName: tpl.storeName,
    categoryId: tpl.categoryId,
    productName: tpl.name,
    skuName: tpl.skuName,
    icon: tpl.icon,
    toneIdx: seededInt(`tpl_tone:${tpl.key}`, 0, 7),
    unitPrice: Math.max(1, Math.round(unitPrice)),
    quantity: 1,
    shipFromCityId: city?.id || makeCityId("杭州"),
    shipFromCityName: city?.name || "杭州",
  };
}

function buildOrderItemFromCachedProduct(prod: ShopProduct): ShopOrderItem | null {
  const sku = prod.skus.find(s => s.stock > 0) ?? prod.skus[0];
  if (!sku) return null;
  return {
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
    quantity: 1,
    shipFromCityId: prod.shipFromCityId,
    shipFromCityName: prod.shipFromCityName,
  };
}

function buildAdHocOrderItem(params: {
  productName: string;
  unitPrice: number;
  storeName?: string;
  categoryId?: string;
  icon?: string;
  skuName?: string;
}): ShopOrderItem {
  const geo = loadShopGeo();
  const cleanName = params.productName.trim().slice(0, 28) || "精选商品";
  const storeName = (params.storeName || "星选优品直营店").trim().slice(0, 22);
  const city = geo.cities[seededInt(`adhoc_city:${cleanName}`, 0, Math.max(0, geo.cities.length - 1))] ?? geo.cities[0];
  const storeId = makeStoreId(storeName);
  const productId = makeProductId(storeName, cleanName);
  const skuName = (params.skuName || "标准款").slice(0, 16);
  const skuId = makeSkuId(productId, skuName);
  const categoryId = params.categoryId || inferCategoryFromText(cleanName);
  return {
    productId,
    skuId,
    storeId,
    storeName,
    categoryId,
    productName: cleanName,
    skuName,
    icon: params.icon || inferIconFromCategory(categoryId),
    toneIdx: seededInt(`adhoc_tone:${cleanName}`, 0, 7),
    unitPrice: Math.max(1, Math.round(params.unitPrice)),
    quantity: 1,
    shipFromCityId: city?.id || makeCityId("上海"),
    shipFromCityName: city?.name || "上海",
  };
}

function inferCategoryFromText(text: string): string {
  if (/耳机|键盘|鼠标|手机|充电|电脑|平板|相机|音响|数码/.test(text)) return "digital";
  if (/衣|裙|鞋|包|外套|卫衣|毛衣|围巾|帽子|裤|穿搭|饰品/.test(text)) return "fashion";
  if (/口红|香水|面霜|精华|面膜|护肤|洗发|彩妆|防晒/.test(text)) return "beauty";
  if (/咖啡|茶|零食|蛋糕|甜品|巧克力|水果|牛奶|饼干|吃的|食材/.test(text)) return "food";
  if (/球|健身|跑鞋|哑铃|瑜伽|露营|户外|运动/.test(text)) return "sports";
  if (/书|笔|本子|手账|盲盒|模型|唱片|桌游|画材/.test(text)) return "hobby";
  if (/手表|项链|戒指|手链|礼盒|轻奢|鲜花|礼物/.test(text)) return "luxury_gift";
  return "home";
}

function inferIconFromCategory(categoryId: string): string {
  const map: Record<string, string> = {
    digital: "🎧",
    fashion: "🧥",
    beauty: "🧴",
    home: "🛋️",
    food: "🥐",
    sports: "🏃",
    hobby: "📓",
    luxury_gift: "🎁",
  };
  return map[categoryId] || "🛍️";
}

// ── 2. 日程联动：提取当前/已有日程中所有“买/购/添置/采买”事项，分流亲自去买或网购下单 ─────────────────────────────

const SCHEDULE_PICKUP_RE = /(?:取快递|拿快递|收快递|去驿站|取包裹|领快递)/;
const SCHEDULE_BUY_RE = /(?:网购|下单|淘宝|京东|采购|采买|添置|买点|买些|去买|买了|购买|逛街|去商场|逛商场|买礼物|挑礼物|买回|补货|囤货|扫货|血拼)/;
const SCHEDULE_OFFLINE_SHOP_RE = /(?:逛街|去商场|逛商场|百货|商业街|实体店|超市|市集)/;
const SCHEDULE_ONLINE_HINT_RE = /(?:网购|下单|网上买|线上买|手机上买|加购|包邮|囤货|在家|宿舍|加班|办公室)/;

function extractBoughtThingFromSchedule(title: string, detail?: string): string {
  const combined = `${title} ${detail || ""}`.trim();
  const m = combined.match(/(?:网购|下单|购买|采购|采买|添置|买点|买些|去买|买了|挑|买|囤货|囤)([^，。；！？、\s]{2,14})/);
  if (m && m[1]) {
    const candidate = m[1].replace(/^(一些|点|个|件|份|盒|套)/, "").trim();
    if (candidate.length >= 2) return candidate.slice(0, 14);
  }
  if (/逛街|商场|商业街/.test(combined)) return "商场精选好物";
  if (/囤货/.test(combined)) return "大促囤货日用品";
  return title.replace(/[【】\[\]]/g, "").trim().slice(0, 14) || "日常采购物品";
}

function handleCharacterScheduleParcelPickup(characterId: string, scheduleLocation?: string, now = new Date()): boolean {
  const charAcctId = getCharAccountId(characterId);
  const data = loadShopAccountData(charAcctId);
  const target = data.orders.find(
    o => o.status === "awaiting_pickup" && (o.recipientCharacterId === characterId || o.buyerAccountId === charAcctId),
  );
  if (!target) return false;

  const ch = loadCharacters().find(c => c.id === characterId);
  const charName = ch?.name || "对方";
  const nowIso = now.toISOString();
  const itemName = target.isGift && target.giftMystery
    ? "包裹"
    : (target.items[0]?.productName?.slice(0, 14) || "包裹");

  const updatedOrder: ShopOrder = {
    ...target,
    status: "to_review",
    signedAt: nowIso,
    updatedAt: nowIso,
    timeline: [
      ...target.timeline,
      {
        id: `nd_${target.id}_signed_sched`,
        stage: "signed",
        at: nowIso,
        city: target.address.cityName,
        title: `${charName}已取件签收`,
        detail: `${charName}按日程前往${scheduleLocation || target.pickupHolder || "快递点"}取回「${itemName}」`,
      },
    ],
  };

  saveShopAccountData(
    {
      ...data,
      orders: data.orders.map(o => (o.id === target.id ? updatedOrder : o)),
      recentEvents: [
        {
          id: generateAccountRecordId("sev"),
          kind: "parcel_arrived",
          orderId: target.id,
          fact: `刚取回并签收了「${itemName}」`,
          createdAt: nowIso,
        },
        ...data.recentEvents,
      ].slice(0, 6),
    },
    { immediate: true },
  );

  // 若订单来自用户赠送，同步镜像状态到用户账户
  if (target.buyerAccountId !== charAcctId) {
    const buyerData = loadShopAccountData(target.buyerAccountId);
    if (buyerData.orders.some(o => o.id === target.id)) {
      saveShopAccountData(
        {
          ...buyerData,
          orders: buyerData.orders.map(o => (o.id === target.id ? updatedOrder : o)),
        },
        { immediate: true },
      );
    }
  }

  publishWorldEvent({
    actorId: characterId,
    actorName: charName,
    actorType: "character",
    locationName: scheduleLocation || target.address.placeName,
    type: "parcel_pickup",
    summary: `${charName}取回了快递「${itemName}」`,
    source: "schedule",
    timestamp: nowIso,
  });
  return true;
}

async function syncCharacterSchedulePurchases(characterId: string, hot: AccountHotState, todayIso: string, now = new Date()): Promise<void> {
  const charAcctId = getCharAccountId(characterId);
  const data = loadShopAccountData(charAcctId);
  const syncedSet = new Set(data.syncedScheduleIds ?? []);
  const ch = loadCharacters().find(c => c.id === characterId);
  const charName = ch?.name || "角色";

  // 读取角色所有已有日程计划，凡是已到达或当日的取快递/逛街/购物/囤货类日程均提取联动
  const plans = loadOwnerCalendarPlans("character", characterId);
  const allItems = plans
    .flatMap(p => p.items || [])
    .filter(item => item.date <= todayIso && !syncedSet.has(item.id))
    .filter(item => {
      const text = `${item.title} ${item.detail || ""}`;
      return SCHEDULE_PICKUP_RE.test(text) || SCHEDULE_BUY_RE.test(text);
    });

  if (allItems.length === 0) return;

  const newlySynced: string[] = [];
  const proxyInfo = findProxyBuyerInfo(charAcctId);

  // 单次惰性同步最多处理 3 条未同步日程，避免瞬时大量扣款
  for (const item of allItems.slice(0, 3)) {
    newlySynced.push(item.id);
    const textAll = `${item.title} ${item.detail || ""} ${item.location || ""}`;

    // 1) 「取快递」日程：核销待取包裹并推入世界事件，不误判为下单购物
    if (SCHEDULE_PICKUP_RE.test(textAll)) {
      handleCharacterScheduleParcelPickup(characterId, item.location, now);
      continue;
    }

    const productName = extractBoughtThingFromSchedule(item.title, item.detail);
    const ratio = 0.006 + seededRandom(`sched_price:${item.id}`) * 0.022;
    const estPrice = Math.max(15, Math.round(hot.estMonthlySpend * ratio));
    const latestSnap = getSpendableAssetsSnapshot(charAcctId);
    if (latestSnap.totalSpendable < estPrice) continue;

    // 2) 实体逛街 / 去商场 / 囤货 / 购买：均生成真实订单记录，实体逛街直接标为当场提货已签收，线上网购走物流时间线
    const isOfflineMallShop = SCHEDULE_OFFLINE_SHOP_RE.test(textAll) && !SCHEDULE_ONLINE_HINT_RE.test(textAll);
    const useProxy = !isOfflineMallShop && Boolean(proxyInfo.proxyName) && /日用|补货|采买|食材|生活|囤货/.test(textAll);
    const addr = resolveDefaultCharAddress(characterId, useProxy ? proxyInfo.proxyName : undefined);
    const orderItem = buildAdHocOrderItem({
      productName,
      unitPrice: estPrice,
      storeName: isOfflineMallShop ? (item.location?.trim() || "商场专柜") : undefined,
    });

    const paymentChoice = useProxy && proxyInfo.subCardId && proxyInfo.subCardLabel
      ? { kind: "subcard" as const, ownerAccountId: charAcctId, cardId: proxyInfo.subCardId, cardLabel: proxyInfo.subCardLabel }
      : { kind: "self" as const };

    const res = await placeShopOrder({
      buyerAccountId: charAcctId,
      items: [orderItem],
      address: addr,
      paymentChoice,
    });
    if (res.ok && res.order) {
      const nowIso = now.toISOString();
      const refreshed = loadShopAccountData(charAcctId);
      const patched = refreshed.orders.map(o =>
        o.id === res.order!.id
          ? {
              ...o,
              orderSource: "schedule" as const,
              linkedScheduleItemId: item.id,
              ...(useProxy && proxyInfo.proxyName ? { purchasedByProxyName: proxyInfo.proxyName } : {}),
              // 实体逛街当场拎回，直接置为已签收（无需走多日快递）
              ...(isOfflineMallShop
                ? {
                  status: "signed" as const,
                  signedAt: nowIso,
                  timeline: [
                    {
                      id: `nd_${o.id}_instore`,
                      stage: "signed" as const,
                      at: nowIso,
                      city: addr.cityName,
                      title: "线下门店购入",
                      detail: `${charName}在「${item.location || "商场"}」逛街购入「${productName}」`,
                    },
                  ],
                }
                : {}),
            }
          : o,
      );
      saveShopAccountData({ ...refreshed, orders: patched }, { immediate: true });
      publishWorldEvent({
        actorId: characterId,
        actorName: charName,
        actorType: "character",
        locationNodeId: item.locationNodeId,
        locationName: item.location || addr.placeName,
        type: isOfflineMallShop ? "offline_shopping" : "online_shopping",
        summary: `${charName}${isOfflineMallShop ? `逛街买了` : `下单购买了`}「${productName.slice(0, 12)}」`,
        source: "schedule",
        timestamp: nowIso,
      });
    }
  }

  if (newlySynced.length > 0) {
    const cur = loadShopAccountData(charAcctId);
    saveShopAccountData(
      {
        ...cur,
        syncedScheduleIds: [...(cur.syncedScheduleIds ?? []), ...newlySynced].slice(-40),
      },
      { immediate: true },
    );
  }
}

// ── 3. char 习惯性消费 + 浏览30/收藏20/购物车真实惰性联动（供查手机展示，绝不调 AI） ─────────────────────────────

export async function settleCharShoppingLifeLazily(characterId: string, now: Date = new Date()): Promise<void> {
  if (!characterId || typeof window === "undefined") return;
  const charAcctId = getCharAccountId(characterId);
  const hot = settleAccountLazily(charAcctId);
  const todayIso = formatIsoDate(now);

  // A. 先提取所有未同步的日程购买/逛街/囤货/取快递事项（无论本周还是今日新日程）
  await syncCharacterSchedulePurchases(characterId, hot, todayIso, now);

  // 阶段 E 规则 1：自主网购下单与大促囤货必须发生在日程有空档的时间（睡觉/开会/移动中不下单）
  const isScheduleFree = isCharacterScheduleFreeForShopping(characterId, now);

  // B. 阶层与人设习惯性消费（仅在日程空档时触发，每天最多检查一次，不调 AI）
  const shopData = loadShopAccountData(charAcctId);
  if (isScheduleFree && shopData.lastHabitShopDate !== todayIso) {
    const ch = loadCharacters().find(c => c.id === characterId);
    const personaText = `${ch?.persona || ""} ${ch?.personality || ""}`;
    const shouldShopToday = seededRandom(`char_habit_p:${characterId}:${todayIso}`) < 0.28;

    if (shouldShopToday) {
      const spendableSnap = getSpendableAssetsSnapshot(charAcctId);
      const cache = loadShopCache();
      const cachedProducts = Object.values(cache.products).filter(p => p.basePrice <= Math.floor(spendableSnap.totalSpendable * 0.18));
      let orderItem: ShopOrderItem | null = null;

      // 优先从缓存池挑一件符合阶层价位的真实商品，否则从模板池按人设兴趣挑
      if (cachedProducts.length > 0 && seededRandom(`char_use_cache:${characterId}:${todayIso}`) < 0.45) {
        const picked = cachedProducts[seededInt(`char_cache_idx:${characterId}:${todayIso}`, 0, cachedProducts.length - 1)];
        orderItem = buildOrderItemFromCachedProduct(picked);
      }
      if (!orderItem) {
        const tierCandidates = CHAR_HABIT_TEMPLATE_POOL.filter(t => t.tiers.includes(hot.tierTag));
        const interestMatched = tierCandidates.filter(t => t.interestRegex && t.interestRegex.test(personaText));
        const pool = interestMatched.length > 0 && seededRandom(`char_int:${characterId}:${todayIso}`) < 0.65
          ? interestMatched
          : tierCandidates.length > 0
            ? tierCandidates
            : CHAR_HABIT_TEMPLATE_POOL;
        const tpl = pool[seededInt(`char_tpl_idx:${characterId}:${todayIso}`, 0, pool.length - 1)];
        const ratio = tpl.minRatio + seededRandom(`char_tpl_r:${characterId}:${todayIso}`) * (tpl.maxRatio - tpl.minRatio);
        const price = Math.max(12, Math.round(hot.estMonthlySpend * ratio));
        orderItem = buildOrderItemFromTemplate(tpl, price);
      }

      if (orderItem && spendableSnap.totalSpendable >= orderItem.unitPrice + 20) {
        const proxyInfo = findProxyBuyerInfo(charAcctId);
        const isWealthyProxy = Boolean(proxyInfo.proxyName) && (hot.tierTag === "wealthy" || hot.tierTag === "affluent");
        const addr = resolveDefaultCharAddress(characterId, isWealthyProxy ? proxyInfo.proxyName : undefined);
        const paymentChoice = isWealthyProxy && proxyInfo.subCardId && proxyInfo.subCardLabel
          ? { kind: "subcard" as const, ownerAccountId: charAcctId, cardId: proxyInfo.subCardId, cardLabel: proxyInfo.subCardLabel }
          : { kind: "self" as const };

        const res = await placeShopOrder({
          buyerAccountId: charAcctId,
          items: [orderItem],
          address: addr,
          paymentChoice,
        });
        if (res.ok && res.order) {
          const cur = loadShopAccountData(charAcctId);
          saveShopAccountData(
            {
              ...cur,
              lastHabitShopDate: todayIso,
              orders: cur.orders.map(o =>
                o.id === res.order!.id
                  ? {
                      ...o,
                      orderSource: "habit" as const,
                      ...(isWealthyProxy && proxyInfo.proxyName ? { purchasedByProxyName: proxyInfo.proxyName } : {}),
                    }
                  : o,
              ),
            },
            { immediate: true },
          );
        }
      }
    }

    const afterHabit = loadShopAccountData(charAcctId);
    if (afterHabit.lastHabitShopDate !== todayIso) {
      saveShopAccountData({ ...afterHabit, lastHabitShopDate: todayIso });
    }
  }

  // B2. 阶段 D/E：大促领券、营销短信与按消费画像的大促囤货（严格遵守日程空档下单）
  const saleInfo = ensureSaleCouponsAndEventsForAccount(charAcctId, now);
  if (isScheduleFree && saleInfo.activeSale) {
    const curData = loadShopAccountData(charAcctId);
    const stockupTag = `stockup:${saleInfo.activeSale.id}`;
    if (!(curData.syncedScheduleIds ?? []).includes(stockupTag)) {
      const decision = evaluateCharSaleStockupDecision(characterId, saleInfo.activeSale);
      if (decision.shouldStockup && decision.budgetCap >= 35) {
        const pool = CHAR_HABIT_TEMPLATE_POOL.filter(t => t.tiers.includes(hot.tierTag));
        const tpl = (pool.length > 0 ? pool : CHAR_HABIT_TEMPLATE_POOL)[
          seededInt(`sale_stk_tpl:${characterId}:${saleInfo.activeSale.id}`, 0, (pool.length || CHAR_HABIT_TEMPLATE_POOL.length) - 1)
        ];
        const item = buildOrderItemFromTemplate(tpl, decision.budgetCap);
        const proxyInfo = findProxyBuyerInfo(charAcctId);
        const addr = resolveDefaultCharAddress(characterId, proxyInfo.proxyName);
        const res = await placeShopOrder({
          buyerAccountId: charAcctId,
          items: [item],
          address: addr,
          paymentChoice: { kind: "self" },
        });
        if (res.ok && res.order) {
          const latest = loadShopAccountData(charAcctId);
          saveShopAccountData(
            {
              ...latest,
              syncedScheduleIds: [...(latest.syncedScheduleIds ?? []), stockupTag].slice(-40),
              recentEvents: [
                {
                  id: generateAccountRecordId("sev"),
                  kind: "sale_stockup",
                  orderId: res.order.id,
                  fact: `${saleInfo.activeSale.name}期间(${decision.personalityLabel})囤了「${item.productName.slice(0, 10)}」(${formatFuzzyAmount(res.order.paidAmount)})`,
                  createdAt: now.toISOString(),
                },
                ...latest.recentEvents,
              ].slice(0, 6),
            },
            { immediate: true },
          );
        }
      } else {
        saveShopAccountData({
          ...curData,
          syncedScheduleIds: [...(curData.syncedScheduleIds ?? []), stockupTag].slice(-40),
        });
      }
    }
  }

  // C. 惰性推进角色所有包裹状态
  reconcileShopOrdersLazily(charAcctId, now);

  // D. 惰性同步角色浏览记录（≤30）、收藏（≤20）与少量购物车（基于真实订单 + 缓存/兴趣模板，实时联动）
  ensureCharShoppingShelfLazily(characterId);
}

/** 惰性补齐角色的浏览足迹(≤30)、收藏(≤20)与购物车，来源于真实订单 + 缓存商品 + 兴趣模板 */
export function ensureCharShoppingShelfLazily(characterId: string): void {
  if (!characterId || typeof window === "undefined") return;
  const charAcctId = getCharAccountId(characterId);
  const data = loadShopAccountData(charAcctId);
  const cache = loadShopCache();
  const hot = loadAccountHot(charAcctId);
  const ch = loadCharacters().find(c => c.id === characterId);
  const personaText = `${ch?.persona || ""} ${ch?.personality || ""}`;
  const nowIso = new Date().toISOString();

  let changed = false;
  const nextBrowsing: ShopBrowsingItem[] = [...data.browsingHistory];
  const seenBrowse = new Set(nextBrowsing.map(b => b.productId));

  // 1. 将真实订单中的商品自动写入足迹顶部
  for (const ord of data.orders.slice(0, 10)) {
    const it = ord.items[0];
    if (!it || seenBrowse.has(it.productId)) continue;
    seenBrowse.add(it.productId);
    nextBrowsing.unshift({
      productId: it.productId,
      storeId: it.storeId,
      storeName: it.storeName,
      categoryId: it.categoryId,
      productName: it.productName,
      price: it.unitPrice,
      icon: it.icon,
      toneIdx: it.toneIdx,
      viewedAt: ord.createdAt,
    });
    changed = true;
  }

  // 2. 若足迹少于 6 条，按缓存商品和人设兴趣模板补充少量浏览记录（总量封顶 30）
  if (nextBrowsing.length < 6) {
    const cachedList = Object.values(cache.products).slice(0, 8);
    for (const p of cachedList) {
      if (nextBrowsing.length >= 10) break;
      if (seenBrowse.has(p.id)) continue;
      seenBrowse.add(p.id);
      nextBrowsing.push({
        productId: p.id,
        storeId: p.storeId,
        storeName: p.storeName,
        categoryId: p.categoryId,
        productName: p.name,
        price: p.basePrice,
        icon: p.icon,
        toneIdx: p.toneIdx,
        viewedAt: nowIso,
      });
      changed = true;
    }

    const tier = hot?.tierTag ?? "comfortable";
    const spendBase = hot?.estMonthlySpend ?? 5000;
    const matchedTpls = CHAR_HABIT_TEMPLATE_POOL
      .filter(t => t.tiers.includes(tier) || (t.interestRegex && t.interestRegex.test(personaText)))
      .slice(0, 6);
    for (const tpl of matchedTpls) {
      if (nextBrowsing.length >= 10) break;
      const pid = makeProductId(tpl.storeName, tpl.name);
      if (seenBrowse.has(pid)) continue;
      seenBrowse.add(pid);
      nextBrowsing.push({
        productId: pid,
        storeId: makeStoreId(tpl.storeName),
        storeName: tpl.storeName,
        categoryId: tpl.categoryId,
        productName: tpl.name,
        price: Math.max(15, Math.round(spendBase * ((tpl.minRatio + tpl.maxRatio) / 2))),
        icon: tpl.icon,
        toneIdx: seededInt(`br_tone:${pid}`, 0, 7),
        viewedAt: nowIso,
      });
      changed = true;
    }
  }

  // 3. 收藏（封顶 20）与少量购物车（仅在空车时基于缓存/足迹放 1~2 件心愿商品）
  const nextFavs = [...data.favoriteProductIds];
  if (nextFavs.length < 2) {
    for (const p of Object.values(cache.products).slice(0, 4)) {
      if (nextFavs.length >= 3) break;
      if (!nextFavs.includes(p.id)) {
        nextFavs.push(p.id);
        changed = true;
      }
    }
  }

  const nextCart: ShopCartItem[] = [...data.cart];
  if (nextCart.length === 0 && nextBrowsing.length > 0) {
    const sample = nextBrowsing.slice(0, 2);
    for (const item of sample) {
      const skuId = makeSkuId(item.productId, "标准款");
      nextCart.push({
        key: `${item.productId}::${skuId}`,
        productId: item.productId,
        skuId,
        storeId: item.storeId,
        storeName: item.storeName,
        categoryId: item.categoryId,
        productName: item.productName,
        skuName: "标准款",
        icon: item.icon,
        toneIdx: item.toneIdx,
        addedUnitPrice: item.price,
        currentUnitPrice: item.price,
        quantity: 1,
        shipFromCityName: "杭州",
        addedAt: nowIso,
      });
    }
    changed = true;
  }

  if (changed) {
    saveShopAccountData({
      ...data,
      browsingHistory: nextBrowsing.slice(0, SHOP_MAX_CHAR_BROWSING),
      favoriteProductIds: nextFavs.slice(0, SHOP_MAX_CHAR_FAVORITES),
      cart: nextCart.slice(0, 12),
    });
  }
}

// ── 4. 聊天 AI 提议校验执行：char 自购、char 送用户神秘礼物、char 请求代付 ─────────────────────────────

function checkCharShopProposalQuota(
  hot: AccountHotState,
  amount: number,
  todayIso: string,
  activeUserAccountId?: string | null,
): { ok: boolean; reason?: string } {
  if (amount <= 0) return { ok: false, reason: "金额非正整数" };
  const snap = getSpendableAssetsSnapshot(hot.id, activeUserAccountId ?? null);
  const available = snap.totalSpendable;
  if (available < amount) return { ok: false, reason: "角色当前可用资金（零钱/银行卡/副卡）不足" };
  const singleRatio = Math.min(1, Math.max(0.05, hot.settings.aiMaxSingleRatio || 0.2));
  const dailyRatio = Math.min(1, Math.max(singleRatio, hot.settings.aiDailyCapRatio || 0.4));
  const maxSingle = Math.max(200, Math.floor(available * singleRatio));
  if (amount > maxSingle) {
    return { ok: false, reason: `超过角色单笔网购提议上限（¥${maxSingle}）` };
  }
  const usedToday = hot.aiDailyProposal.date === todayIso ? hot.aiDailyProposal.total : 0;
  const dailyCap = Math.max(400, Math.floor((available + usedToday) * dailyRatio));
  if (usedToday + amount > dailyCap) {
    return { ok: false, reason: "超过角色今日提议额度上限" };
  }
  return { ok: true };
}

function recordCharProposalSpend(charAcctId: string, amount: number, todayIso: string): void {
  const hot = loadAccountHot(charAcctId);
  if (!hot) return;
  const used = hot.aiDailyProposal.date === todayIso ? hot.aiDailyProposal.total : 0;
  saveAccountHot({ ...hot, aiDailyProposal: { date: todayIso, total: used + amount } });
}

/** char 在聊天中提议自己网购：校验余额/额度/地址后生成订单（超额直接拒绝视为纯剧情） */
export async function executeCharShopBuyProposal(params: {
  characterId: string;
  productName: string;
  amount: number;
  targetUserAccountId?: string;
  paymentHint?: string;
}): Promise<{ ok: boolean; order?: ShopOrder; reason?: string }> {
  const charAcctId = getCharAccountId(params.characterId);
  const hot = settleAccountLazily(charAcctId);
  const amt = toPositiveInt(params.amount);
  const todayIso = formatIsoDate(new Date());
  const effectiveUserAcctId = params.targetUserAccountId ? resolveEffectiveUserAccountId(params.targetUserAccountId) : undefined;

  const quota = checkCharShopProposalQuota(hot, amt, todayIso, effectiveUserAcctId);
  if (!quota.ok) return { ok: false, reason: quota.reason };

  // 优先在缓存中匹配同名商品并校验库存，否则构造标准商品项
  const cache = loadShopCache();
  const matchedProd = Object.values(cache.products).find(
    p => p.name.includes(params.productName) || params.productName.includes(p.name),
  );
  let orderItem: ShopOrderItem;
  if (matchedProd) {
    const availSku = matchedProd.skus.find(s => s.stock > 0);
    if (!availSku) return { ok: false, reason: "目标商品当前已售罄缺货" };
    orderItem = {
      productId: matchedProd.id,
      skuId: availSku.id,
      storeId: matchedProd.storeId,
      storeName: matchedProd.storeName,
      categoryId: matchedProd.categoryId,
      productName: matchedProd.name,
      skuName: availSku.name,
      icon: matchedProd.icon,
      toneIdx: matchedProd.toneIdx,
      unitPrice: amt,
      quantity: 1,
      shipFromCityId: matchedProd.shipFromCityId,
      shipFromCityName: matchedProd.shipFromCityName,
    };
  } else {
    orderItem = buildAdHocOrderItem({ productName: params.productName, unitPrice: amt });
  }

  const hint = (params.paymentHint || "").trim();
  const paymentMethod: "auto" | "wallet" | "bank_card" | "subcard" = /副卡|亲情卡|家族卡/.test(hint)
    ? "subcard"
    : /银行卡|储蓄卡|日常卡|黑卡|白金卡|刷卡/.test(hint)
      ? "bank_card"
      : /零钱|钱包|现金/.test(hint)
        ? "wallet"
        : "auto";
  const addr = resolveDefaultCharAddress(params.characterId);
  const res = await placeShopOrder({
    buyerAccountId: charAcctId,
    items: [orderItem],
    address: addr,
    paymentChoice: {
      kind: "self",
      paymentMethod,
      ...(effectiveUserAcctId ? { activeUserAccountId: effectiveUserAcctId } : {}),
    },
  });
  if (!res.ok || !res.order) return { ok: false, reason: res.error || "下单失败" };

  recordCharProposalSpend(charAcctId, res.order.paidAmount, todayIso);
  const data = loadShopAccountData(charAcctId);
  saveShopAccountData(
    {
      ...data,
      orders: data.orders.map(o => (o.id === res.order!.id ? { ...o, orderSource: "chat_proposal" as const } : o)),
    },
    { immediate: true },
  );
  return { ok: true, order: res.order };
}

/**
 * char 在聊天中提议送用户网购礼物（同时兼容 [网购送礼:...] 与现有 [礼物:...]）：
 * - 校验余额、单笔/日额度、收货地址；
 * - 付款走 char 账户 pay（分类 shop + giftName）；
 * - 订单标记 isGift=true & giftMystery=true，同步镜像到 user 订单列表（用户点确认收货前保密不剧透）。
 */
export async function executeCharGiftToUserProposal(params: {
  characterId: string;
  productName: string;
  amount?: number;
  giftNote?: string;
  targetUserAccountId?: string;
}): Promise<{ ok: boolean; order?: ShopOrder; reason?: string }> {
  if (!params.targetUserAccountId) {
    return { ok: false, reason: "缺少明确的目标用户账户，已跳过送礼以防串户。" };
  }
  const charAcctId = getCharAccountId(params.characterId);
  const targetUserAcctId = resolveEffectiveUserAccountId(params.targetUserAccountId);
  const hot = settleAccountLazily(charAcctId);
  const ch = loadCharacters().find(c => c.id === params.characterId);
  const charName = ch?.name || hot.ownerName || "对方";
  const todayIso = formatIsoDate(new Date());

  // 若聊天原生 [礼物:商品名] 未带价格，按角色阶层月均支出与总可用资金推算合理正整数心意价
  const giftSpendable = getSpendableAssetsSnapshot(charAcctId, targetUserAcctId).totalSpendable;
  const fallbackPrice = Math.max(
    39,
    Math.min(
      Math.max(39, Math.floor(giftSpendable * 0.12)),
      Math.round(hot.estMonthlySpend * (0.015 + seededRandom(`gift_p:${params.characterId}:${params.productName}`) * 0.035)),
    ),
  );
  const amt = params.amount && params.amount > 0 ? toPositiveInt(params.amount) : Math.max(1, fallbackPrice);

  const quota = checkCharShopProposalQuota(hot, amt, todayIso, targetUserAcctId);
  if (!quota.ok) return { ok: false, reason: quota.reason };

  const userAddrs = ensureShopAddresses(targetUserAcctId);
  const userAddr = userAddrs.find(a => a.recipientKind === "user" && a.isDefault)
    ?? userAddrs.find(a => a.recipientKind === "user")
    ?? userAddrs[0];

  const orderItem = buildAdHocOrderItem({
    productName: params.productName,
    unitPrice: amt,
    storeName: "星礼甄选旗舰店",
    categoryId: "luxury_gift",
    icon: "🎁",
  });

  const res = await placeShopOrder({
    buyerAccountId: charAcctId,
    items: [orderItem],
    address: userAddr,
    paymentChoice: { kind: "self", paymentMethod: "auto", activeUserAccountId: targetUserAcctId },
    isGift: true,
    giftNote: params.giftNote?.trim().slice(0, 80) || `${charName}为你准备的小惊喜`,
  });
  if (!res.ok || !res.order) return { ok: false, reason: res.error || "礼物下单失败" };

  recordCharProposalSpend(charAcctId, res.order.paidAmount, todayIso);
  const mysteryOrder: ShopOrder = {
    ...res.order,
    isGift: true,
    giftFromName: charName,
    giftMystery: true, // 用户签收拆开前保密不剧透
    orderSource: "chat_proposal",
  };

  // 更新角色订单 + 镜像写入目标用户订单列表（让用户在“订单”页可见神秘包裹并手动确认收货揭晓）
  const charData = loadShopAccountData(charAcctId);
  saveShopAccountData(
    {
      ...charData,
      orders: charData.orders.map(o => (o.id === mysteryOrder.id ? mysteryOrder : o)),
      recentEvents: [
        {
          id: generateAccountRecordId("sev"),
          kind: "gift_secret_in_transit",
          orderId: mysteryOrder.id,
          fact: `给用户寄了一份神秘惊喜快递（签收前保密，严禁剧透商品名）`,
          createdAt: new Date().toISOString(),
        },
        ...charData.recentEvents,
      ].slice(0, 6),
    },
    { immediate: true },
  );

  const userData = loadShopAccountData(targetUserAcctId);
  saveShopAccountData(
    {
      ...userData,
      orders: [mysteryOrder, ...userData.orders.filter(o => o.id !== mysteryOrder.id)],
    },
    { immediate: true },
  );

  emitShopDomainEvent("order", {
    accountId: targetUserAcctId,
    summary: `${charName}给你寄出了一份神秘礼物包裹`,
  });
  return { ok: true, order: mysteryOrder };
}

/** char 说“帮我付一下”：绝不自动扣用户钱，只生成待确认代付请求 */
export function createCharPayForMeRequest(params: {
  characterId: string;
  productName: string;
  amount: number;
  note?: string;
  targetUserAccountId?: string;
}): { ok: boolean; request?: ShopPayForMeRequest; error?: string } {
  const amt = toPositiveInt(params.amount);
  if (amt <= 0 || amt > 1_000_000) return { ok: false, error: "代付金额不合理。" };
  if (!params.targetUserAccountId) {
    return { ok: false, error: "缺少明确的目标用户账户，已跳过代付请求以防串户。" };
  }
  const targetUserAcctId = resolveEffectiveUserAccountId(params.targetUserAccountId);
  const ch = loadCharacters().find(c => c.id === params.characterId);
  const charName = ch?.name || "对方";
  const req: ShopPayForMeRequest = {
    id: generateAccountRecordId("pfm"),
    requesterCharacterId: params.characterId,
    requesterName: charName,
    productName: params.productName.trim().slice(0, 26) || "心愿商品",
    skuName: "标准款",
    unitPrice: amt,
    quantity: 1,
    totalAmount: amt,
    note: params.note?.trim().slice(0, 50) || "帮我付一下嘛",
    status: "pending",
    createdAt: new Date().toISOString(),
  };

  const userData = loadShopAccountData(targetUserAcctId);
  saveShopAccountData(
    {
      ...userData,
      payForMeRequests: [req, ...userData.payForMeRequests],
    },
    { immediate: true },
  );

  // 同步写入目标用户钱包待确认请求列表，双端可见
  createUserPaymentRequest({
    requesterAccountId: getCharAccountId(params.characterId),
    amount: amt,
    kind: "pay_for_me",
    title: `帮TA代付·${req.productName.slice(0, 14)}`,
    note: req.note,
    targetUserAccountId: targetUserAcctId,
  });

  emitShopUpdated("pay_for_me");
  return { ok: true, request: req };
}

/** 用户手动确认或拒绝 char 的代付请求（只有用户点了确认才走 pay 扣用户余额并生成寄给 char 的订单） */
export async function respondToCharPayForMeRequest(
  requestId: string,
  accept: boolean,
  targetUserAccountId?: string,
): Promise<{ ok: boolean; order?: ShopOrder; error?: string }> {
  const effectiveUserAcctId = resolveEffectiveUserAccountId(targetUserAccountId || undefined);
  const userData = loadShopAccountData(effectiveUserAcctId);
  const req = userData.payForMeRequests.find(r => r.id === requestId);
  if (!req) return { ok: false, error: "未找到该代付请求。" };
  if (req.status !== "pending") return { ok: false, error: "该代付请求已处理。" };

  const nowIso = new Date().toISOString();
  if (!accept) {
    saveShopAccountData(
      {
        ...userData,
        payForMeRequests: userData.payForMeRequests.map(r =>
          r.id === requestId ? { ...r, status: "declined", resolvedAt: nowIso } : r,
        ),
      },
      { immediate: true },
    );
    return { ok: true };
  }

  const charAddr = resolveDefaultCharAddress(req.requesterCharacterId);
  const orderItem = buildAdHocOrderItem({
    productName: req.productName,
    unitPrice: req.unitPrice,
    skuName: req.skuName,
  });
  const res = await placeShopOrder({
    buyerAccountId: effectiveUserAcctId,
    items: [orderItem],
    address: charAddr,
    paymentChoice: { kind: "self" },
  });
  if (!res.ok || !res.order) {
    return { ok: false, error: res.error || "余额不足，代付失败。" };
  }

  const paidOrder: ShopOrder = { ...res.order, orderSource: "pay_for_me" };
  const latestUser = loadShopAccountData(effectiveUserAcctId);
  saveShopAccountData(
    {
      ...latestUser,
      orders: latestUser.orders.map(o => (o.id === paidOrder.id ? paidOrder : o)),
      payForMeRequests: latestUser.payForMeRequests.map(r =>
        r.id === requestId ? { ...r, status: "paid", orderId: paidOrder.id, resolvedAt: nowIso } : r,
      ),
    },
    { immediate: true },
  );

  void appendShopSmsToCharacterPhone({
    characterId: req.requesterCharacterId,
    eventDedupKey: `pfm_paid:${paidOrder.id}`,
    senderName: "星选商城",
    text: `【代付成功】对方已为您支付「${req.productName}」（${formatFuzzyAmount(paidOrder.paidAmount)}），商家正在打包发货。`,
  });

  return { ok: true, order: paidOrder };
}

/** 阶段 D 聊天提议指令：char 提议取消未发货订单（代码校验仅允许取消 pending_ship 订单并全额退款） */
export function executeCharCancelOrderProposal(params: {
  characterId: string;
  keyword?: string;
}): { ok: boolean; reason?: string } {
  const charAcctId = getCharAccountId(params.characterId);
  const orders = reconcileShopOrdersLazily(charAcctId);
  const kw = (params.keyword || "").trim();
  const target = orders.find(
    o =>
      o.status === "pending_ship" &&
      o.buyerAccountId === charAcctId &&
      (!kw || o.items.some(i => i.productName.includes(kw)) || o.storeName.includes(kw)),
  );
  if (!target) return { ok: false, reason: "没有可取消的未发货订单" };
  const res = cancelOrderBeforeShipment(target.id, charAcctId);
  return { ok: res.ok, reason: res.error };
}

/** 阶段 D 聊天提议指令：char 提议对已买商品申请售后退款（代码按售后规则硬校验后退回 char 账户） */
export async function executeCharRefundProposal(params: {
  characterId: string;
  keyword?: string;
  reasonDetail?: string;
}): Promise<{ ok: boolean; reason?: string }> {
  const charAcctId = getCharAccountId(params.characterId);
  const orders = reconcileShopOrdersLazily(charAcctId);
  const kw = (params.keyword || "").trim();
  const target = orders.find(
    o =>
      o.buyerAccountId === charAcctId &&
      !["canceled", "refunded"].includes(o.status) &&
      (!kw || o.items.some(i => i.productName.includes(kw)) || o.storeName.includes(kw)),
  );
  if (!target) return { ok: false, reason: "未找到可申请退款的订单" };
  if (target.status === "pending_ship") {
    const res = cancelOrderBeforeShipment(target.id, charAcctId);
    return { ok: res.ok, reason: res.error };
  }
  const detail = params.reasonDetail || "";
  const reason = /破损|坏|裂|碎/.test(detail)
    ? "damaged"
    : /丢|没收到/.test(detail)
      ? "lost"
      : /质量|瑕疵|故障/.test(detail)
        ? "quality"
        : "no_reason";
  const res = await applyShopAfterSale({
    orderId: target.id,
    accountId: charAcctId,
    kind: "refund_only",
    reason,
    reasonDetail: detail || "角色聊天申请售后退款",
  });
  return { ok: res.ok, reason: res.error };
}
