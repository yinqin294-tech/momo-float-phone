// lib/shop-order-engine.ts
// 购物系统阶段 B 核心引擎：地址簿、下单与资金守恒、状态机、种子随机惰性物流、可配置与AI异常机制、售后与副卡退回主账户、查手机实时联动、提示词摘要

import { formatIsoDate } from "./calendar-utils";
import { earn, pay, settleAccountLazily } from "./account-settlement";
import { formatFuzzyAmount, generateAccountRecordId, resolveEffectiveUserAccountId, resolveStorageAccountId, seededInt, seededRandom } from "./account-storage";
import { listSubCardsHeldBy, payByCard, payByNpcSubCard } from "./account-transactions";
import { getCharAccountId, parseAccountId, USER_ACCOUNT_ID } from "./account-types";
import { getActiveChatActor } from "./chat-scope-storage";
import { loadUserIdentities } from "./settings-storage";
import { dedupeEntityIds, extractRawUserId, makeCharEntityId, makeNpcEntityId, makeUserEntityId } from "./entity-id";
import { loadCharacters } from "./character-storage";
import { scheduleShopGiftLivingReeval } from "./chat-living-reeval";
import { publishWorldEvent } from "./world-event-bus";
import { sendLLMRequest } from "./chat-engine";
import type {
  CheckPhoneMessageBubble,
  CheckPhoneMessageThread,
  CheckPhoneMessagesPayload,
  CheckPhoneSnapshot,
} from "./checkphone-config";
import { loadPhoneSnapshot, savePhoneSnapshot } from "./checkphone-storage";
import { kvGet, kvSet, registerDynamicPrefix } from "./kv-db";
import {
  buildDefaultAddressFromFacingMap,
  computeDeliveryDistanceLevel,
  ensureShopCityRegistered,
  getLogisticsWeatherForCity,
  resolveCharacterDeliveryReceiver,
} from "./shop-geo-engine";
import {
  deductFlashSaleStock,
  ensureSaleCouponsAndEventsForAccount,
  evaluateCouponDiscount,
  getActiveShopSale,
  markShopCouponUsed,
  pruneExpiredCoupons,
} from "./shop-promo-engine";
import {
  deductSkuStock,
  emitShopDomainEvent,
  emitShopUpdated,
  getCachedProductReviews,
  loadShopAccountData,
  loadShopCache,
  loadShopConfig,
  saveProductReviewsToCache,
  saveShopAccountData,
  resolveShopApiConfig,
  recordShopStoreOrderForVip,
} from "./shop-storage";
import type {
  ShopAddress,
  ShopAfterSaleKind,
  ShopAfterSaleReason,
  ShopAfterSaleRecord,
  ShopAnomalyKind,
  ShopDistanceLevel,
  ShopLogisticsAnomaly,
  ShopLogisticsNode,
  ShopOrder,
  ShopOrderItem,
  ShopOrderStatus,
  ShopRecentEvent,
  ShopReview,
  ShopUserReview,
} from "./shop-types";

const SHOP_SMS_DEDUP_PREFIX = "shop_sms:";
const MAX_SHOP_SMS_PER_CHAR = 40;
registerDynamicPrefix(SHOP_SMS_DEDUP_PREFIX);

export const ORDER_STATUS_LABELS: Record<ShopOrderStatus, string> = {
  pending_ship: "待发货",
  shipped: "已发货",
  in_transit: "运输中",
  out_for_delivery: "派送中",
  awaiting_pickup: "待收货",
  signed: "已签收",
  to_review: "待评价",
  completed: "已完成",
  canceled: "已取消",
  refunding: "退款中",
  returning: "退货中",
  refunded: "已退款",
  lost: "丢件异常",
  rejected: "已拒收",
};

export const ANOMALY_KIND_LABELS: Record<ShopAnomalyKind, string> = {
  delay: "物流延误",
  lost: "包裹丢件",
  damaged: "包裹破损",
  rejected: "收件拒收",
};

export const AFTER_SALE_REASON_LABELS: Record<ShopAfterSaleReason, string> = {
  quality: "商品质量问题",
  damaged: "运输破损/包装严重受损",
  lost: "物流丢件/长时间停滞",
  wrong_item: "发错货/规格不符",
  no_reason: "七天无理由退货",
  cancel_before_ship: "发货前取消订单",
};

// ── 1. 地址簿管理（上限 10 条） ─────────────────────────────

export function ensureShopAddresses(accountId: string = USER_ACCOUNT_ID): ShopAddress[] {
  const data = loadShopAccountData(accountId);
  if (data.addresses.length > 0) return data.addresses;

  const parsed = parseAccountId(accountId);
  const initial: ShopAddress[] = [];
  if (parsed.kind === "character" && parsed.characterId) {
    const ch = loadCharacters().find(c => c.id === parsed.characterId);
    initial.push({
      ...buildDefaultAddressFromFacingMap({
        recipientKind: "character",
        characterId: parsed.characterId,
        recipientName: ch?.name || "角色",
      }),
      isDefault: true,
    });
  } else {
    const activeActor = getActiveChatActor();
    const explicitUid = parsed.userId || activeActor.ownerUserId;
    const ownerIdentity = explicitUid
      ? loadUserIdentities().find(u => u.id === explicitUid) || activeActor.ownerIdentity
      : activeActor.ownerIdentity;
    const userAddr = buildDefaultAddressFromFacingMap({
      recipientKind: "user",
      recipientName: ownerIdentity?.name?.trim() || "我",
    });
    initial.push({
      ...userAddr,
      ...(explicitUid ? { recipientId: makeUserEntityId(explicitUid) } : {}),
    });
    // 也自动带出前 3 个角色的默认地址，方便直接给 char 下单
    for (const ch of loadCharacters().slice(0, 3)) {
      initial.push(
        buildDefaultAddressFromFacingMap({
          recipientKind: "character",
          characterId: ch.id,
          recipientName: ch.name,
        }),
      );
    }
  }
  const saved = saveShopAccountData({ ...data, addresses: initial.slice(0, 10) }, { immediate: true });
  return saved.addresses;
}

export async function upsertShopAddress(
  input: Omit<ShopAddress, "id" | "cityId"> & { id?: string; cityId?: string },
  accountId: string = USER_ACCOUNT_ID,
): Promise<{ ok: boolean; address?: ShopAddress; error?: string }> {
  const data = loadShopAccountData(accountId);
  const city = await ensureShopCityRegistered(input.cityName);
  const id = input.id || generateAccountRecordId("addr");
  const existsIdx = data.addresses.findIndex(a => a.id === id);
  if (existsIdx < 0 && data.addresses.length >= 10) {
    return { ok: false, error: "地址簿最多保存 10 条地址，请先删除旧地址。" };
  }
  const addr: ShopAddress = {
    id,
    recipientKind: input.recipientKind,
    recipientId: input.recipientId,
    recipientName: input.recipientName.trim().slice(0, 16) || "收件人",
    cityId: city.id,
    cityName: city.name,
    placeName: input.placeName.trim().slice(0, 48) || "默认地址",
    atlasId: input.atlasId,
    placeId: input.placeId,
    x: input.x,
    y: input.y,
    note: input.note?.trim().slice(0, 40) || undefined,
    isDefault: Boolean(input.isDefault),
  };

  let nextList = existsIdx >= 0
    ? data.addresses.map((a, i) => (i === existsIdx ? addr : a))
    : [addr, ...data.addresses];
  if (addr.isDefault) {
    nextList = nextList.map(a => ({ ...a, isDefault: a.id === addr.id }));
  } else if (!nextList.some(a => a.isDefault) && nextList.length > 0) {
    nextList[0] = { ...nextList[0], isDefault: true };
  }
  saveShopAccountData({ ...data, addresses: nextList }, { immediate: true });
  return { ok: true, address: addr };
}

export function deleteShopAddress(addressId: string, accountId: string = USER_ACCOUNT_ID): ShopAddress[] {
  const data = loadShopAccountData(accountId);
  const next = data.addresses.filter(a => a.id !== addressId);
  if (next.length > 0 && !next.some(a => a.isDefault)) {
    next[0] = { ...next[0], isDefault: true };
  }
  return saveShopAccountData({ ...data, addresses: next }, { immediate: true }).addresses;
}

export function setDefaultShopAddress(addressId: string, accountId: string = USER_ACCOUNT_ID): ShopAddress[] {
  const data = loadShopAccountData(accountId);
  const next = data.addresses.map(a => ({ ...a, isDefault: a.id === addressId }));
  return saveShopAccountData({ ...data, addresses: next }, { immediate: true }).addresses;
}

// ── 2. 运费、时效与下单金额预览 ─────────────────────────────

export type ShopCheckoutPreview = {
  goodsAmount: number;
  shippingFee: number;
  discountAmount: number;
  paidAmount: number;
  distanceLevel: ShopDistanceLevel;
  distanceLabel: string;
  etaText: string;
  estimatedDeliveryAt: string;
  originCityName: string;
  destCityName: string;
  weatherLabel: string;
  isExtremeWeather: boolean;
};

export function previewShopCheckout(params: {
  items: ShopOrderItem[];
  address: ShopAddress;
  discountAmount?: number;
  couponId?: string | null;
  accountId?: string;
  now?: Date;
}): ShopCheckoutPreview {
  const now = params.now ?? new Date();
  const cfg = loadShopConfig().logistics;
  const activeSale = getActiveShopSale(now);
  const first = params.items[0];
  const dist = computeDeliveryDistanceLevel({
    shipFromCityId: first?.shipFromCityId || "",
    shipFromCityName: first?.shipFromCityName || "发货仓",
    destAddress: params.address,
  });
  const tier = cfg.distanceTiers[dist.level];
  const goodsAmount = params.items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  const freeShipping = tier.shippingFee === 0 || (tier.freeThreshold > 0 && goodsAmount >= tier.freeThreshold);
  const shippingFee = freeShipping ? 0 : tier.shippingFee;

  let couponCut = 0;
  if (params.couponId) {
    const coupons = pruneExpiredCoupons(params.accountId || USER_ACCOUNT_ID, now);
    const chosen = coupons.find(c => c.id === params.couponId);
    if (chosen) {
      couponCut = evaluateCouponDiscount({
        coupon: chosen,
        items: params.items,
        goodsAmount,
        shippingFee,
        todayIso: formatIsoDate(now),
      });
    }
  }
  const discountAmount = Math.min(goodsAmount + shippingFee, Math.max(0, Math.round((params.discountAmount ?? 0) + couponCut)));
  const paidAmount = Math.max(1, goodsAmount + shippingFee - discountAmount);

  const weather = getLogisticsWeatherForCity(dist.destCityName, formatIsoDate(now));
  const saleBonusHours = activeSale?.shipDelayBonusHours ?? 0;
  const weatherBonusHours = cfg.enableWeatherEffect && weather.isExtreme ? 18 : 0;
  const avgHours = Math.round((tier.minHours + tier.maxHours) / 2) + weatherBonusHours + saleBonusHours;
  const estimatedDeliveryAt = new Date(now.getTime() + avgHours * 3600_000).toISOString();
  const minDays = Math.max(1, Math.round((tier.minHours + saleBonusHours) / 24));
  const maxDays = Math.max(minDays, Math.ceil((tier.maxHours + weatherBonusHours + saleBonusHours) / 24));
  const etaText = tier.maxHours <= 24 && !weather.isExtreme
    ? "预计次日送达"
    : minDays === maxDays ? `预计 ${minDays} 天送达` : `预计 ${minDays}–${maxDays} 天送达`;

  return {
    goodsAmount,
    shippingFee,
    discountAmount,
    paidAmount,
    distanceLevel: dist.level,
    distanceLabel: tier.label,
    etaText,
    estimatedDeliveryAt,
    originCityName: dist.originCityName,
    destCityName: dist.destCityName,
    weatherLabel: weather.label,
    isExtremeWeather: weather.isExtreme,
  };
}

// ── 3. 种子随机一次性规划物流时间线（零轮询，离线几天回来自然准确） ─────────────────────────────

function addHoursIso(baseMs: number, hours: number): string {
  return new Date(baseMs + Math.round(hours * 3600_000)).toISOString();
}

export function buildPlannedLogisticsTimeline(params: {
  orderId: string;
  createdAt: Date;
  originCity: string;
  destCity: string;
  hubCity: string;
  destPlaceName: string;
  distanceLevel: ShopDistanceLevel;
  recipientCharacterId?: string;
  address: ShopAddress;
  weatherLabel: string;
  isExtremeWeather: boolean;
  /** 可选自定义首条下单节点（如角色代付保留「已下单（角色代付）」） */
  createdNodeId?: string;
  createdTitle?: string;
  createdDetail?: string;
  /** 历史残缺单自愈时关闭随机丢件/拒收，保证恢复正常物流进度 */
  disableAutoAnomaly?: boolean;
}): {
  timeline: ShopLogisticsNode[];
  estimatedDeliveryAt: string;
  plannedAnomaly?: ShopLogisticsAnomaly;
} {
  const cfg = loadShopConfig().logistics;
  const tier = cfg.distanceTiers[params.distanceLevel] ?? cfg.distanceTiers[2];
  const baseMs = params.createdAt.getTime();

  const activeSale = getActiveShopSale(params.createdAt);
  const saleDelayBonus = activeSale?.delayRateBonus ?? 0;
  const saleShipBonus = activeSale ? Math.min(24, Math.max(4, Math.round(activeSale.shipDelayBonusHours * 0.6))) : 0;

  const totalHours = seededInt(`ord_dur:${params.orderId}`, tier.minHours, tier.maxHours) + saleShipBonus;
  const shipDelayHours = seededInt(`ord_ship:${params.orderId}`, 1, Math.max(2, Math.min(8, Math.round(totalHours * 0.15)))) + saleShipBonus;

  // 判定自动小概率异常（参考可配置概率 + 极端天气延误加成 + 大促繁忙期加成）
  const weatherDelayBase = cfg.enableWeatherEffect && params.isExtremeWeather
    ? Math.max(cfg.anomalyRates.delay, cfg.extremeWeatherDelayRate)
    : cfg.anomalyRates.delay;
  const effectiveDelayRate = Math.min(0.85, weatherDelayBase + saleDelayBonus);

  const rAnom = seededRandom(`ord_anom:${params.orderId}`);
  let plannedAnomaly: ShopLogisticsAnomaly | undefined;
  let extraDelayHours = 0;

  if (!params.disableAutoAnomaly) {
    if (rAnom < cfg.anomalyRates.lost) {
      const anomAt = addHoursIso(baseMs, Math.max(shipDelayHours + 4, Math.round(totalHours * 0.58)));
      plannedAnomaly = {
        id: `anom_${params.orderId}_lost`,
        kind: "lost",
        triggeredAt: anomAt,
        source: "auto",
        reason: `包裹在「${params.hubCity}」分拣装车后长时间未扫描，疑似遗失`,
        weatherTag: params.weatherLabel,
      };
    } else if (rAnom < cfg.anomalyRates.lost + cfg.anomalyRates.damaged) {
      const anomAt = addHoursIso(baseMs, Math.max(shipDelayHours + 6, Math.round(totalHours * 0.72)));
      plannedAnomaly = {
        id: `anom_${params.orderId}_dmg`,
        kind: "damaged",
        triggeredAt: anomAt,
        source: "auto",
        reason: `包裹在运输途中外箱受压破损，网点已登记异常，建议查验或申请售后`,
        weatherTag: params.weatherLabel,
      };
    } else if (rAnom < cfg.anomalyRates.lost + cfg.anomalyRates.damaged + cfg.anomalyRates.rejected) {
      const anomAt = addHoursIso(baseMs, totalHours);
      plannedAnomaly = {
        id: `anom_${params.orderId}_rej`,
        kind: "rejected",
        triggeredAt: anomAt,
        source: "auto",
        reason: `派送时发现外包装异常/收件方拒收，包裹将按原路退回商家`,
        weatherTag: params.weatherLabel,
      };
    } else if (rAnom < cfg.anomalyRates.lost + cfg.anomalyRates.damaged + cfg.anomalyRates.rejected + effectiveDelayRate) {
      extraDelayHours = seededInt(`ord_delay_h:${params.orderId}`, 12, 36);
      const anomAt = addHoursIso(baseMs, Math.max(shipDelayHours + 4, Math.round(totalHours * 0.52)));
      plannedAnomaly = {
        id: `anom_${params.orderId}_dly`,
        kind: "delay",
        triggeredAt: anomAt,
        source: "auto",
        reason: params.isExtremeWeather && cfg.enableWeatherEffect
          ? `受${params.destCity}及沿线${params.weatherLabel}天气影响，干线班车晚点约 ${extraDelayHours} 小时`
          : `转运中心件量繁忙，发车排队延误约 ${extraDelayHours} 小时`,
        delayHours: extraDelayHours,
        weatherTag: params.weatherLabel,
      };
    }
  }

  const finalHours = totalHours + extraDelayHours;
  const tPicked = addHoursIso(baseMs, shipDelayHours);
  const tHubIn = addHoursIso(baseMs, Math.max(shipDelayHours + 2, Math.round(totalHours * 0.34)));
  const tHubOut = addHoursIso(baseMs, Math.max(shipDelayHours + 5, Math.round(totalHours * 0.56) + extraDelayHours));
  const tDestIn = addHoursIso(baseMs, Math.max(shipDelayHours + 8, Math.round(finalHours * 0.82)));
  const tDeliver = addHoursIso(baseMs, Math.max(shipDelayHours + 9, Math.round(finalHours * 0.93)));
  const tArrive = addHoursIso(baseMs, finalHours);

  const nodes: ShopLogisticsNode[] = [
    {
      id: params.createdNodeId || `nd_${params.orderId}_0`,
      stage: "created",
      at: params.createdAt.toISOString(),
      city: params.originCity,
      title: params.createdTitle || "订单已创建",
      detail: params.createdDetail || `商家正在「${params.originCity}」配货打包，等待快递揽收`,
    },
    {
      id: `nd_${params.orderId}_1`,
      stage: "picked",
      at: tPicked,
      city: params.originCity,
      title: "已发货 · 快递揽收",
      detail: `包裹已在「${params.originCity}」完成揽收，发往${params.hubCity}`,
    },
    {
      id: `nd_${params.orderId}_2`,
      stage: "hub_arrive",
      at: tHubIn,
      city: params.hubCity,
      title: `到达${params.hubCity}`,
      detail: `快件已到达「${params.hubCity}」，正在分拣装车`,
    },
  ];

  if (plannedAnomaly?.kind === "delay") {
    nodes.push({
      id: `nd_${params.orderId}_anom`,
      stage: "anomaly",
      at: plannedAnomaly.triggeredAt,
      city: params.hubCity,
      title: "物流延误提醒",
      detail: plannedAnomaly.reason,
      isAnomaly: true,
    });
  }

  if (plannedAnomaly?.kind === "lost") {
    nodes.push({
      id: `nd_${params.orderId}_anom`,
      stage: "anomaly",
      at: plannedAnomaly.triggeredAt,
      city: params.hubCity,
      title: "疑似丢件异常",
      detail: plannedAnomaly.reason,
      isAnomaly: true,
    });
    return { timeline: nodes, estimatedDeliveryAt: tArrive, plannedAnomaly };
  }

  nodes.push(
    {
      id: `nd_${params.orderId}_3`,
      stage: "hub_depart",
      at: tHubOut,
      city: params.hubCity,
      title: `离开${params.hubCity}`,
      detail: `快件已离开「${params.hubCity}」，发往目的城市「${params.destCity}」`,
    },
    {
      id: `nd_${params.orderId}_4`,
      stage: "dest_arrive",
      at: tDestIn,
      city: params.destCity,
      title: `到达${params.destCity}分拨站`,
      detail: `包裹已抵达「${params.destCity}」营业点，即将安排派送`,
    },
  );

  if (plannedAnomaly?.kind === "damaged") {
    nodes.push({
      id: `nd_${params.orderId}_anom`,
      stage: "anomaly",
      at: plannedAnomaly.triggeredAt,
      city: params.destCity,
      title: "包裹破损异常",
      detail: plannedAnomaly.reason,
      isAnomaly: true,
    });
  }

  nodes.push({
    id: `nd_${params.orderId}_5`,
    stage: "delivering",
    at: tDeliver,
    city: params.destCity,
    title: "派送中",
    detail: `快递员正在派送至「${params.destCity} · ${params.destPlaceName}」`,
  });

  if (plannedAnomaly?.kind === "rejected") {
    nodes.push({
      id: `nd_${params.orderId}_anom`,
      stage: "anomaly",
      at: plannedAnomaly.triggeredAt,
      city: params.destCity,
      title: "包裹已拒收",
      detail: plannedAnomaly.reason,
      isAnomaly: true,
    });
    return { timeline: nodes, estimatedDeliveryAt: tArrive, plannedAnomaly };
  }

  nodes.push({
    id: `nd_${params.orderId}_6`,
    stage: "awaiting_pickup",
    at: tArrive,
    city: params.destCity,
    title: params.recipientCharacterId ? "已送达收货地址" : "已送达 · 待确认收货",
    detail: params.recipientCharacterId
      ? `包裹已送达「${params.destPlaceName}」`
      : `包裹已送达「${params.destPlaceName}」，请检查后确认收货`,
  });

  return { timeline: nodes, estimatedDeliveryAt: tArrive, plannedAnomaly };
}

/** 统一订单物流规划入口（供正常下单、反查角色代付、存量卡死单自愈复用） */
export function buildOrderLogisticsPlan(params: {
  orderId: string;
  createdAt: Date;
  shipFromCityId: string;
  shipFromCityName: string;
  address: ShopAddress;
  recipientCharacterId?: string;
  createdNodeId?: string;
  createdTitle?: string;
  createdDetail?: string;
  disableAutoAnomaly?: boolean;
}): {
  distanceLevel: ShopDistanceLevel;
  originCityName: string;
  destCityName: string;
  hubCityName: string;
  weatherLabel: string;
  isExtremeWeather: boolean;
  timeline: ShopLogisticsNode[];
  estimatedDeliveryAt: string;
  plannedAnomaly?: ShopLogisticsAnomaly;
} {
  const dist = computeDeliveryDistanceLevel({
    shipFromCityId: params.shipFromCityId,
    shipFromCityName: params.shipFromCityName,
    destAddress: params.address,
  });
  const weather = getLogisticsWeatherForCity(dist.destCityName, formatIsoDate(params.createdAt));
  const planned = buildPlannedLogisticsTimeline({
    orderId: params.orderId,
    createdAt: params.createdAt,
    originCity: dist.originCityName,
    destCity: dist.destCityName,
    hubCity: dist.hubCityName,
    destPlaceName: params.address.placeName || "默认收货地址",
    distanceLevel: dist.level,
    recipientCharacterId: params.recipientCharacterId,
    address: params.address,
    weatherLabel: weather.label,
    isExtremeWeather: weather.isExtreme,
    createdNodeId: params.createdNodeId,
    createdTitle: params.createdTitle,
    createdDetail: params.createdDetail,
    disableAutoAnomaly: params.disableAutoAnomaly,
  });
  return {
    distanceLevel: dist.level,
    originCityName: dist.originCityName,
    destCityName: dist.destCityName,
    hubCityName: dist.hubCityName,
    weatherLabel: weather.label,
    isExtremeWeather: weather.isExtreme,
    ...planned,
  };
}

// ── 4. 查手机短信静默写入（同事件同日只一条，总量封顶） ─────────────────────────────

export async function appendShopSmsToCharacterPhone(params: {
  characterId: string;
  eventDedupKey: string;
  senderName: string;
  text: string;
  dateIso?: string;
}): Promise<void> {
  if (typeof window === "undefined" || !params.characterId) return;
  const dayIso = (params.dateIso || formatIsoDate(new Date())).slice(0, 10);
  const dedupKey = `${SHOP_SMS_DEDUP_PREFIX}${params.characterId}`;
  let seen: string[] = [];
  try {
    const raw = kvGet(dedupKey);
    if (raw) seen = JSON.parse(raw) as string[];
  } catch {
    seen = [];
  }
  const fullKey = `${dayIso}:${params.eventDedupKey}`;
  if (seen.includes(fullKey)) return;
  seen = [fullKey, ...seen].slice(0, 80);
  kvSet(dedupKey, JSON.stringify(seen));

  try {
    const existing = await loadPhoneSnapshot<CheckPhoneMessagesPayload>(params.characterId, "messages");
    const nowIso = new Date().toISOString();
    const timeLabel = new Date().toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    const newBubble: CheckPhoneMessageBubble = {
      id: generateAccountRecordId("ssms"),
      text: params.text,
      timeLabel,
      direction: "incoming",
    };

    const threads: CheckPhoneMessageThread[] = existing?.payload?.threads ? [...existing.payload.threads] : [];
    const threadId = `shop_sms_thread_${params.senderName}`;
    const idx = threads.findIndex(t => t.id === threadId || t.sender === params.senderName);
    if (idx >= 0) {
      const target = threads[idx];
      const nextMsgs = [...(target.messages || []), newBubble].slice(-MAX_SHOP_SMS_PER_CHAR);
      threads.splice(idx, 1);
      threads.unshift({
        ...target,
        preview: params.text.slice(0, 42),
        timeLabel,
        unread: true,
        messages: nextMsgs,
      });
    } else {
      threads.unshift({
        id: threadId,
        sender: params.senderName,
        preview: params.text.slice(0, 42),
        timeLabel,
        unread: true,
        kind: "logistics",
        messages: [newBubble],
      });
    }

    // 限制该角色所有商城/物流短信总条数 ≤ MAX_SHOP_SMS_PER_CHAR
    let shopSmsCount = 0;
    const cappedThreads = threads
      .map(t => {
        if (!t.id.startsWith("shop_sms_thread_") && t.kind !== "logistics") return t;
        const kept: CheckPhoneMessageBubble[] = [];
        for (let i = t.messages.length - 1; i >= 0; i -= 1) {
          if (shopSmsCount < MAX_SHOP_SMS_PER_CHAR) {
            kept.unshift(t.messages[i]);
            shopSmsCount += 1;
          }
        }
        return { ...t, messages: kept };
      })
      .filter(t => t.messages.length > 0);

    const nextSnapshot: CheckPhoneSnapshot<CheckPhoneMessagesPayload> = {
      id: `${params.characterId}:messages`,
      characterId: params.characterId,
      appId: "messages",
      generatedAt: existing?.generatedAt ?? nowIso,
      updatedAt: nowIso,
      summary: existing?.summary ?? `${params.senderName}发来物流通知`,
      payload: {
        headerTitle: existing?.payload?.headerTitle || "信息",
        headerSubtitle: existing?.payload?.headerSubtitle || "收件箱",
        featuredThreadId: existing?.payload?.featuredThreadId,
        threads: cappedThreads,
      },
    };
    await savePhoneSnapshot(nextSnapshot, { silent: true });
  } catch (err) {
    console.warn("[ShopSMS] write checkphone sms failed:", err);
  }
}

function pushShopRecentEvent(accountId: string, ev: Omit<ShopRecentEvent, "id" | "createdAt">): void {
  const data = loadShopAccountData(accountId);
  if (data.recentEvents.some(e => e.orderId === ev.orderId && e.kind === ev.kind)) return;
  const nextEvent: ShopRecentEvent = {
    id: generateAccountRecordId("sev"),
    ...ev,
    createdAt: new Date().toISOString(),
  };
  saveShopAccountData({
    ...data,
    recentEvents: [nextEvent, ...data.recentEvents].slice(0, 6),
  });
}

// ── 5. 下单（资金守恒：走 pay/payByCard，分类 shop，付款成功才扣库存） ─────────────────────────────

export type PlaceShopOrderInput = {
  buyerAccountId?: string;
  items: ShopOrderItem[];
  address: ShopAddress;
  paymentChoice:
    | {
        kind: "self";
        paymentMethod?: "auto" | "wallet" | "bank_card" | "subcard";
        bankCardId?: string;
        activeUserAccountId?: string;
      }
    | { kind: "subcard"; ownerAccountId: string; cardId: string; cardLabel: string; activeUserAccountId?: string };
  discountAmount?: number;
  couponId?: string | null;
  flashSaleItemId?: string;
  isGift?: boolean;
  giftNote?: string;
  clearCartKeys?: string[];
  /** 可选订单来源与日程联动硬去重元数据（在扣款前即做原子校验并直接落盘） */
  orderSource?: ShopOrder["orderSource"];
  sourceScheduleEventId?: string;
  linkedScheduleItemId?: string;
  purchasedByProxyName?: string;
};

export async function placeShopOrder(
  input: PlaceShopOrderInput,
): Promise<{ ok: boolean; order?: ShopOrder; error?: string }> {
  if (input.items.length === 0) {
    return { ok: false, error: "请选择要购买的商品。" };
  }
  const buyerAccountId = input.buyerAccountId || USER_ACCOUNT_ID;

  // 0. 日程联动网购硬幂等去重校验：同一 sourceScheduleEventId / linkedScheduleItemId 绝不重复扣款下单
  const cleanSourceSchedId = input.sourceScheduleEventId?.trim();
  const cleanLinkedSchedId = input.linkedScheduleItemId?.trim();
  if (cleanSourceSchedId || cleanLinkedSchedId) {
    const existingData = loadShopAccountData(buyerAccountId);
    const duplicate = existingData.orders.find(
      o =>
        (cleanSourceSchedId && o.sourceScheduleEventId === cleanSourceSchedId) ||
        (cleanLinkedSchedId && o.linkedScheduleItemId === cleanLinkedSchedId),
    );
    if (duplicate) {
      return { ok: false, order: duplicate, error: "该日程事件已生成过网购订单，已跳过重复下单。" };
    }
  }

  // 1. 预校验缓存库存（防止超卖）
  const cache = loadShopCache();
  for (const item of input.items) {
    const prod = cache.products[item.productId];
    const sku = prod?.skus.find(s => s.id === item.skuId);
    if (sku && sku.stock < item.quantity) {
      return {
        ok: false,
        error: sku.stock <= 0 ? `「${item.productName}」(${item.skuName}) 已售罄缺货。` : `「${item.productName}」库存不足，仅剩 ${sku.stock} 件。`,
      };
    }
  }

  // 2. 确保发货地与收货地均在城市表中
  await ensureShopCityRegistered(input.address.cityName);
  const first = input.items[0];
  await ensureShopCityRegistered(first.shipFromCityName);

  const now = new Date();
  if (input.flashSaleItemId) {
    const flashRes = deductFlashSaleStock(input.flashSaleItemId, input.items[0]?.quantity || 1);
    if (!flashRes.ok) {
      return { ok: false, error: flashRes.error || "秒杀商品已抢光。" };
    }
  }
  const preview = previewShopCheckout({
    items: input.items,
    address: input.address,
    discountAmount: input.discountAmount,
    couponId: input.couponId,
    accountId: buyerAccountId,
    now,
  });

  const itemSummaryTitle = input.items.length === 1
    ? `${first.productName.slice(0, 14)}`
    : `${first.productName.slice(0, 10)}等${input.items.length}件`;

  // 3. 执行账户扣款（分类严格为 "shop"；钱不够、副卡额度不够下单直接失败）
  let ledgerEntryId: string | undefined;
  let payerAccountId = buyerAccountId;
  let subCardOwnerAccountId: string | undefined;
  let subCardId: string | undefined;
  let subCardLabel: string | undefined;

  if (input.paymentChoice.kind === "subcard") {
    const isNpcPool = input.paymentChoice.ownerAccountId.startsWith("npc:");
    const payRes = isNpcPool
      ? payByNpcSubCard(buyerAccountId, input.paymentChoice.cardId, {
          amount: preview.paidAmount,
          title: `购物·${itemSummaryTitle}`,
          category: "shop",
          source: "subcard",
          ...(input.isGift ? { giftName: first.productName.slice(0, 16) } : {}),
        })
      : payByCard(input.paymentChoice.ownerAccountId, input.paymentChoice.cardId, {
          amount: preview.paidAmount,
          title: `购物·${itemSummaryTitle}`,
          category: "shop",
          source: "subcard",
          ...(input.paymentChoice.activeUserAccountId ? { activeUserAccountId: input.paymentChoice.activeUserAccountId } : {}),
          ...(input.isGift ? { giftName: first.productName.slice(0, 16) } : {}),
        });
    if (!payRes.ok) {
      return { ok: false, error: payRes.error || "副卡扣款失败，下单未完成。" };
    }
    ledgerEntryId = payRes.entry?.id;
    payerAccountId = input.paymentChoice.ownerAccountId;
    subCardOwnerAccountId = input.paymentChoice.ownerAccountId;
    subCardId = input.paymentChoice.cardId;
    subCardLabel = input.paymentChoice.cardLabel;
  } else {
    const payRes = pay(buyerAccountId, {
      amount: preview.paidAmount,
      title: input.isGift ? `礼物·${itemSummaryTitle}` : `购物·${itemSummaryTitle}`,
      category: input.isGift ? "礼物" : "shop",
      source: input.isGift ? "gift" : "pay",
      ...(input.paymentChoice.paymentMethod ? { paymentMethod: input.paymentChoice.paymentMethod } : {}),
      ...(input.paymentChoice.bankCardId ? { bankCardId: input.paymentChoice.bankCardId } : {}),
      ...(input.paymentChoice.activeUserAccountId ? { activeUserAccountId: input.paymentChoice.activeUserAccountId } : {}),
      ...(input.isGift ? { giftName: first.productName.slice(0, 16) } : {}),
    });
    if (!payRes.ok) {
      return { ok: false, error: payRes.error || "余额不足，下单失败。" };
    }
    ledgerEntryId = payRes.entry?.id;
  }

  // 4. 付款成功后才扣减库存并核销优惠券
  for (const item of input.items) {
    deductSkuStock(item.productId, item.skuId, item.quantity);
  }
  if (input.couponId) {
    markShopCouponUsed(input.couponId, buyerAccountId);
  }

  // 5. 创建订单 + 一次性规划种子随机物流时间线
  const orderId = generateAccountRecordId("ord");
  const dist = computeDeliveryDistanceLevel({
    shipFromCityId: first.shipFromCityId,
    shipFromCityName: first.shipFromCityName,
    destAddress: input.address,
  });
  const recipientCharacterId = input.address.recipientKind === "character" ? input.address.recipientId : undefined;
  const buyerParsed = parseAccountId(buyerAccountId);
  const activeActor = getActiveChatActor();
  const buyerEntityId = buyerParsed.kind === "character" && buyerParsed.characterId
    ? makeCharEntityId(buyerParsed.characterId)
    : (buyerParsed.userId
        ? makeUserEntityId(buyerParsed.userId)
        : (activeActor.ownerUserEntityId || undefined));
  const payerParsed = parseAccountId(payerAccountId);
  const payerEntityId = payerParsed.kind === "character" && payerParsed.characterId
    ? makeCharEntityId(payerParsed.characterId)
    : (payerParsed.userId
        ? makeUserEntityId(payerParsed.userId)
        : buyerEntityId);
  const recipientEntityId = input.address.recipientKind === "character" && recipientCharacterId
    ? makeCharEntityId(recipientCharacterId)
    : input.address.recipientKind === "user"
      ? (input.address.recipientId && input.address.recipientId !== "user"
          ? makeUserEntityId(extractRawUserId(input.address.recipientId) || input.address.recipientId)
          : buyerEntityId)
      : input.address.recipientKind === "npc"
        ? makeNpcEntityId(input.address.recipientId || input.address.recipientName || "npc")
        : undefined;
  const orderParticipants = dedupeEntityIds([buyerEntityId, payerEntityId, recipientEntityId]);
  const ownerUserId = buyerParsed.kind === "user" ? buyerEntityId : undefined;

  const planned = buildPlannedLogisticsTimeline({
    orderId,
    createdAt: now,
    originCity: dist.originCityName,
    destCity: dist.destCityName,
    hubCity: dist.hubCityName,
    destPlaceName: input.address.placeName,
    distanceLevel: dist.level,
    recipientCharacterId,
    address: input.address,
    weatherLabel: preview.weatherLabel,
    isExtremeWeather: preview.isExtremeWeather,
  });

  const order: ShopOrder = {
    id: orderId,
    buyerAccountId,
    ...(ownerUserId ? { ownerUserId } : {}),
    recipientCharacterId,
    ...(recipientEntityId ? { recipientEntityId } : {}),
    ...(orderParticipants.length ? { participantIds: orderParticipants } : {}),
    storeId: first.storeId,
    storeName: first.storeName,
    items: input.items,
    goodsAmount: preview.goodsAmount,
    shippingFee: preview.shippingFee,
    discountAmount: preview.discountAmount,
    paidAmount: preview.paidAmount,
    address: input.address,
    payment: {
      kind: input.paymentChoice.kind,
      payerAccountId,
      ...(subCardId ? { subCardId, subCardOwnerAccountId, subCardLabel } : {}),
      ...(ledgerEntryId ? { ledgerEntryId } : {}),
    },
    shipFromCityId: first.shipFromCityId,
    shipFromCityName: dist.originCityName,
    distanceLevel: dist.level,
    weatherTag: preview.weatherLabel,
    status: "pending_ship",
    timeline: planned.timeline,
    estimatedDeliveryAt: planned.estimatedDeliveryAt,
    anomaly: planned.plannedAnomaly,
    isGift: input.isGift,
    giftNote: input.giftNote,
    ...(input.orderSource ? { orderSource: input.orderSource } : {}),
    ...(cleanSourceSchedId ? { sourceScheduleEventId: cleanSourceSchedId } : {}),
    ...(cleanLinkedSchedId ? { linkedScheduleItemId: cleanLinkedSchedId } : {}),
    ...(input.purchasedByProxyName ? { purchasedByProxyName: input.purchasedByProxyName } : {}),
    notifiedStages: [],
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };

  // 写入下单账户订单列表（并清理已结算购物车项）
  const buyerData = loadShopAccountData(buyerAccountId);
  const clearSet = new Set(input.clearCartKeys ?? []);
  saveShopAccountData(
    {
      ...buyerData,
      orders: [order, ...buyerData.orders],
      cart: clearSet.size > 0 ? buyerData.cart.filter(c => !clearSet.has(c.key)) : buyerData.cart,
    },
    { immediate: true },
  );

  // 累计消费自动晋升店铺 VIP 会员（纯代码零 Token，供邮箱 VIP 推送与查手机商家短信联动）
  recordShopStoreOrderForVip({
    accountId: buyerAccountId,
    storeId: first.storeId,
    storeName: first.storeName,
    categoryId: first.categoryId,
    paidAmount: preview.paidAmount,
  });

  // 若寄给另一位用户（送礼/代买），镜像一份到收件用户账户，双方订单视角均可见
  if (input.address.recipientKind === "user" && recipientEntityId) {
    const recipientUserAcctId = resolveEffectiveUserAccountId(recipientEntityId);
    if (resolveStorageAccountId(recipientUserAcctId) !== resolveStorageAccountId(buyerAccountId)) {
      const targetUserData = loadShopAccountData(recipientUserAcctId);
      if (!targetUserData.orders.some(o => o.id === order.id)) {
        saveShopAccountData(
          { ...targetUserData, orders: [order, ...targetUserData.orders] },
          { immediate: true },
        );
      }
    }
  }

  // 若寄给角色（且下单人不是该角色），镜像一份到角色账户以实现查手机实时联动
  if (recipientCharacterId && buyerAccountId !== getCharAccountId(recipientCharacterId)) {
    const charAcctId = getCharAccountId(recipientCharacterId);
    const charData = loadShopAccountData(charAcctId);
    saveShopAccountData(
      {
        ...charData,
        orders: [order, ...charData.orders.filter(o => o.id !== order.id)],
      },
      { immediate: true },
    );
    // 跨 APP 哄人后台重评：用户给正在反向拉黑自己的角色下单送礼时，由该角色后台自行评估（未拉黑时 O(1) 跳过）
    if (ownerUserId) {
      scheduleShopGiftLivingReeval({
        ownerUserId,
        characterId: recipientCharacterId,
        orderId: order.id,
        itemSummary: itemSummaryTitle,
        storeName: order.storeName,
        paidAmount: preview.paidAmount,
        isGift: order.isGift,
        giftNote: order.giftNote,
      });
    }
  }

  emitShopDomainEvent("order", {
    accountId: buyerAccountId,
    summary: `新订单「${itemSummaryTitle}」已付款 ¥${preview.paidAmount}`,
    extra: { orderId: order.id, status: order.status },
  });

  return { ok: true, order };
}

// ── 6. 惰性物流时间线推进（零轮询，离线几天回来自动正确推进） ─────────────────────────────

function syncMirroredOrderToCharAndBuyer(order: ShopOrder): void {
  const targets = new Set<string>([order.buyerAccountId]);
  if (order.recipientCharacterId) targets.add(getCharAccountId(order.recipientCharacterId));

  for (const acctId of targets) {
    const data = loadShopAccountData(acctId);
    const idx = data.orders.findIndex(o => o.id === order.id);
    if (idx < 0) continue;
    const nextOrders = data.orders.map((o, i) => (i === idx ? order : o));
    saveShopAccountData({ ...data, orders: nextOrders }, { immediate: true });
  }
}

export function getVisibleLogisticsNodes(order: ShopOrder, nowMs: number = Date.now()): ShopLogisticsNode[] {
  return order.timeline.filter(n => {
    const t = Date.parse(n.at);
    return !Number.isFinite(t) || t <= nowMs;
  });
}

/**
 * 存量卡死订单自动自愈：
 * 针对历史遗留（含反查手机角色代付）仅有 1 条「已下单」物流节点、且仍停留在「待发货」的订单，
 * 当下单时间已超过发货间隔时，按原下单时间补全缺失的惰性物流时间线（保留首节点文案），随后交由状态机同步推进状态。
 */
export function healStuckPendingShipOrder(order: ShopOrder, now: Date = new Date()): { order: ShopOrder; healed: boolean } {
  if (order.status !== "pending_ship") return { order, healed: false };
  const rawTimeline = Array.isArray(order.timeline) ? order.timeline : [];
  if (rawTimeline.length > 1) return { order, healed: false };

  const existingFirst = rawTimeline[0];
  const createdIso = order.createdAt || existingFirst?.at || "";
  const createdMs = Date.parse(createdIso);
  if (!Number.isFinite(createdMs)) return { order, healed: false };

  const createdAt = new Date(createdMs);
  const shipFromCityName = order.shipFromCityName || order.items[0]?.shipFromCityName || existingFirst?.city || "本地仓";
  const shipFromCityId = order.shipFromCityId || order.items[0]?.shipFromCityId || "";

  const planned = buildOrderLogisticsPlan({
    orderId: order.id,
    createdAt,
    shipFromCityId,
    shipFromCityName,
    address: order.address,
    recipientCharacterId: order.recipientCharacterId,
    createdNodeId: existingFirst?.id,
    createdTitle: existingFirst?.title,
    createdDetail: existingFirst?.detail,
    disableAutoAnomaly: true,
  });

  const pickedNode = planned.timeline.find(n => n.stage === "picked");
  const shipAtMs = pickedNode ? Date.parse(pickedNode.at) : (createdMs + 3600_000);
  if (!Number.isFinite(shipAtMs) || now.getTime() < shipAtMs) {
    return { order, healed: false };
  }

  const firstNode: ShopLogisticsNode = existingFirst
    ? {
        ...existingFirst,
        stage: existingFirst.stage || "created",
        at: existingFirst.at || createdAt.toISOString(),
        city: existingFirst.city || planned.originCityName,
      }
    : planned.timeline[0];

  const repairedTimeline: ShopLogisticsNode[] = [firstNode, ...planned.timeline.slice(1)];

  return {
    order: {
      ...order,
      shipFromCityName: order.shipFromCityName || planned.originCityName,
      distanceLevel: planned.distanceLevel,
      weatherTag: order.weatherTag || planned.weatherLabel,
      timeline: repairedTimeline,
      estimatedDeliveryAt: planned.estimatedDeliveryAt,
    },
    healed: true,
  };
}

function advanceSingleOrderLazily(order: ShopOrder, now: Date): { order: ShopOrder; changed: boolean } {
  // 终态或售后中不自动覆盖
  if (["completed", "canceled", "refunded", "refunding", "returning"].includes(order.status)) {
    return { order, changed: false };
  }

  const healedRes = healStuckPendingShipOrder(order, now);
  const workingOrder = healedRes.order;

  const nowMs = now.getTime();
  const cfg = loadShopConfig().logistics;
  const visible = getVisibleLogisticsNodes(workingOrder, nowMs);
  if (visible.length === 0) return { order: workingOrder, changed: healedRes.healed };

  let next = { ...workingOrder, notifiedStages: [...(workingOrder.notifiedStages ?? [])] };
  let changed = healedRes.healed;
  const itemName = order.items[0]?.productName?.slice(0, 14) || "包裹";
  const targetCharId = order.recipientCharacterId
    ?? (parseAccountId(order.buyerAccountId).kind === "character" ? parseAccountId(order.buyerAccountId).characterId : undefined);

  // 检查是否到达预设异常节点
  if (next.anomaly && Date.parse(next.anomaly.triggeredAt) <= nowMs) {
    const anomKind = next.anomaly.kind;
    if (anomKind === "lost" && next.status !== "lost") {
      next.status = "lost";
      changed = true;
      pushShopRecentEvent(order.buyerAccountId, {
        kind: "parcel_lost",
        orderId: order.id,
        fact: `「${itemName}」快递在途疑似丢件`,
      });
      if (targetCharId) {
        pushShopRecentEvent(getCharAccountId(targetCharId), {
          kind: "parcel_lost",
          orderId: order.id,
          fact: `「${itemName}」快递疑似丢件`,
        });
        void appendShopSmsToCharacterPhone({
          characterId: targetCharId,
          eventDedupKey: `lost:${order.id}`,
          senderName: "星速快递",
          text: `【物流异常】您的「${itemName}」包裹（单号${order.id.slice(-6)}）疑似丢件，请联系商家申请补发或退款。`,
        });
      }
      emitShopDomainEvent("parcel", { accountId: order.buyerAccountId, summary: `包裹「${itemName}」丢件异常` });
      return { order: { ...next, updatedAt: now.toISOString() }, changed: true };
    }
    if (anomKind === "rejected" && next.status !== "rejected") {
      next.status = "rejected";
      changed = true;
      return { order: { ...next, updatedAt: now.toISOString() }, changed: true };
    }
    if ((anomKind === "delay" || anomKind === "damaged") && !next.notifiedStages.includes(`anom_${anomKind}`)) {
      next.notifiedStages.push(`anom_${anomKind}`);
      changed = true;
      const evKind = anomKind === "delay" ? "parcel_delay" : "parcel_damaged";
      const factText = anomKind === "delay"
        ? `「${itemName}」因${next.anomaly.weatherTag || "中转"}物流延误`
        : `「${itemName}」包裹运输中出现破损`;
      pushShopRecentEvent(order.buyerAccountId, { kind: evKind, orderId: order.id, fact: factText });
      if (targetCharId) {
        pushShopRecentEvent(getCharAccountId(targetCharId), { kind: evKind, orderId: order.id, fact: factText });
        void appendShopSmsToCharacterPhone({
          characterId: targetCharId,
          eventDedupKey: `${anomKind}:${order.id}`,
          senderName: "星速快递",
          text: `【${ANOMALY_KIND_LABELS[anomKind]}】您的「${itemName}」包裹：${next.anomaly.reason}`,
        });
      }
      emitShopDomainEvent("parcel", { accountId: order.buyerAccountId, summary: factText });
    }
  }

  // 若已签收/待评价，不回退物流阶段
  if (next.status === "signed" || next.status === "to_review") {
    return { order: next, changed };
  }

  // 根据最后一个已到达的正常物流节点推进状态
  const latestNormal = [...visible].reverse().find(n => !n.isAnomaly) ?? visible[visible.length - 1];
  const stageToStatus: Partial<Record<ShopLogisticsNode["stage"], ShopOrderStatus>> = {
    created: "pending_ship",
    picked: "shipped",
    hub_arrive: "in_transit",
    hub_depart: "in_transit",
    dest_arrive: "in_transit",
    delivering: "out_for_delivery",
    awaiting_pickup: "awaiting_pickup",
    signed: "to_review",
  };
  const derivedStatus = stageToStatus[latestNormal.stage] ?? next.status;

  if (derivedStatus !== next.status && next.status !== "lost" && next.status !== "rejected") {
    next.status = derivedStatus;
    changed = true;
    emitShopDomainEvent("parcel", {
      accountId: order.buyerAccountId,
      summary: `订单「${itemName}」状态更新：${ORDER_STATUS_LABELS[derivedStatus]}`,
    });
  }

  // 发货短信通知（若涉及角色）
  if (targetCharId && derivedStatus === "shipped" && !next.notifiedStages.includes("shipped")) {
    next.notifiedStages.push("shipped");
    changed = true;
    void appendShopSmsToCharacterPhone({
      characterId: targetCharId,
      eventDedupKey: `ship:${order.id}`,
      senderName: "星速快递",
      text: `【发货提醒】您在「${next.storeName}」的「${itemName}」已从${next.shipFromCityName}发出，预计 ${next.estimatedDeliveryAt.slice(5, 10)} 送达。`,
    });
  }

  // 送达节点处理：
  // - 寄给 char 的包裹：按派送日 char 状态决定本人签收还是保姆/门卫/驿站代收
  // - 寄给 user 的包裹：进入 awaiting_pickup 待确认收货；超过 autoConfirmDays 自动确认收货
  const arriveNode = visible.find(n => n.stage === "awaiting_pickup");
  if (arriveNode && next.status === "awaiting_pickup") {
    const arriveMs = Date.parse(arriveNode.at) || nowMs;
    if (order.recipientCharacterId) {
      const receiver = resolveCharacterDeliveryReceiver(order.recipientCharacterId, order.address, new Date(arriveMs));
      next.pickupHolder = receiver.holderLabel;
      const signAtIso = new Date(Math.min(nowMs, arriveMs + 20 * 60_000)).toISOString();
      if (receiver.mode === "signed_self") {
        next.status = "to_review";
        next.signedAt = signAtIso;
        if (!next.timeline.some(n => n.stage === "signed")) {
          next.timeline = [
            ...next.timeline,
            {
              id: `nd_${order.id}_signed`,
              stage: "signed",
              at: signAtIso,
              city: order.address.cityName,
              title: receiver.holderLabel,
              detail: receiver.detailText,
            },
          ];
        }
        if (order.isGift) {
          const noteSuffix = order.giftNote ? `，附言「${order.giftNote.slice(0, 18)}」` : "";
          pushShopRecentEvent(getCharAccountId(order.recipientCharacterId), {
            kind: "gift_received",
            orderId: order.id,
            fact: `刚签收了对方送的礼物「${itemName}」（约${formatFuzzyAmount(order.paidAmount)}${noteSuffix}），请依人设自然反应`,
          });
          pushShopRecentEvent(order.buyerAccountId, {
            kind: "gift_received",
            orderId: order.id,
            fact: `${order.address.recipientName}已签收你送的礼物「${itemName}」`,
          });
        } else {
          pushShopRecentEvent(getCharAccountId(order.recipientCharacterId), {
            kind: "parcel_arrived",
            orderId: order.id,
            fact: `刚签收了「${itemName}」（${formatFuzzyAmount(order.paidAmount)}）`,
          });
          pushShopRecentEvent(order.buyerAccountId, {
            kind: "parcel_arrived",
            orderId: order.id,
            fact: `${order.address.recipientName}已签收「${itemName}」`,
          });
        }
      } else {
        // 代收状态：若已过 12 小时自动视为对方回家取回签收
        if (!next.notifiedStages.includes("pickup_delegate")) {
          next.notifiedStages.push("pickup_delegate");
          next.timeline = next.timeline.map(n =>
            n.stage === "awaiting_pickup" ? { ...n, title: receiver.holderLabel, detail: receiver.detailText } : n,
          );
          pushShopRecentEvent(getCharAccountId(order.recipientCharacterId), {
            kind: "parcel_pickup",
            orderId: order.id,
            fact: `「${itemName}」已由${receiver.holderLabel}`,
          });
        }
        if (nowMs - arriveMs >= 12 * 3600_000) {
          next.status = "to_review";
          next.signedAt = new Date(arriveMs + 12 * 3600_000).toISOString();
          if (!next.timeline.some(n => n.stage === "signed")) {
            next.timeline = [
              ...next.timeline,
              {
                id: `nd_${order.id}_signed`,
                stage: "signed",
                at: next.signedAt,
                city: order.address.cityName,
                title: "已取件签收",
                detail: `${order.address.recipientName}已从${receiver.holderLabel}处取回包裹`,
              },
            ];
          }
        }
      }
      if (!next.notifiedStages.includes("arrived_sms")) {
        next.notifiedStages.push("arrived_sms");
        void appendShopSmsToCharacterPhone({
          characterId: order.recipientCharacterId,
          eventDedupKey: `arrive:${order.id}`,
          senderName: "星速快递",
          text: `【派送通知】${receiver.detailText}（商品：${itemName}）。`,
        });
        const recipientChar = loadCharacters().find(c => c.id === order.recipientCharacterId);
        const safeItemLabel = order.isGift && order.giftMystery ? "神秘包裹" : `「${itemName}」`;
        publishWorldEvent({
          actorId: order.recipientCharacterId,
          actorName: recipientChar?.name || order.address.recipientName,
          actorType: "character",
          locationNodeId: order.address.atlasId && order.address.placeId
            ? `map:${order.address.atlasId}:${order.address.placeId}`
            : undefined,
          locationName: order.address.placeName,
          type: "parcel_arrived",
          summary: receiver.mode === "signed_self"
            ? `${recipientChar?.name || order.address.recipientName}签收了${safeItemLabel}`
            : `${safeItemLabel}送达并由${receiver.holderLabel}`,
          source: "schedule",
          timestamp: now.toISOString(),
          dedupeKey: `parcel_arrived:${order.id}`,
        });
      }
      changed = true;
    } else {
      // 用户自己的订单：超过配置的自动确认收货天数后自动签收
      const autoMs = cfg.autoConfirmDays * 86_400_000;
      if (nowMs - arriveMs >= autoMs) {
        next.status = "to_review";
        next.signedAt = new Date(arriveMs + autoMs).toISOString();
        if (!next.timeline.some(n => n.stage === "signed")) {
          next.timeline = [
            ...next.timeline,
            {
              id: `nd_${order.id}_signed`,
              stage: "signed",
              at: next.signedAt,
              city: order.address.cityName,
              title: "超时自动确认收货",
              detail: `已超过 ${cfg.autoConfirmDays} 天自动确认收货，可前往评价`,
            },
          ];
        }
        changed = true;
      } else if (!next.notifiedStages.includes("user_arrived")) {
        next.notifiedStages.push("user_arrived");
        pushShopRecentEvent(order.buyerAccountId, {
          kind: "parcel_arrived",
          orderId: order.id,
          fact: `「${itemName}」快递已到达待签收`,
        });
        changed = true;
      }
    }
  }

  return { order: changed ? { ...next, updatedAt: now.toISOString() } : next, changed };
}

/** 惰性刷新某账户下的所有订单（无轮询，页面打开/切 Tab 时调用一次） */
export function reconcileShopOrdersLazily(accountId: string = USER_ACCOUNT_ID, now: Date = new Date()): ShopOrder[] {
  const data = loadShopAccountData(accountId);
  if (data.orders.length === 0) return [];
  let anyChanged = false;
  const updatedOrders = data.orders.map(order => {
    const res = advanceSingleOrderLazily(order, now);
    if (res.changed) anyChanged = true;
    return res.order;
  });
  if (anyChanged) {
    saveShopAccountData({ ...data, orders: updatedOrders }, { immediate: true });
    // 同步镜像订单
    for (const ord of updatedOrders) {
      if (ord.recipientCharacterId && accountId === ord.buyerAccountId) {
        syncMirroredOrderToCharAndBuyer(ord);
      }
    }
  }
  return updatedOrders;
}

/** 读取并惰性刷新单笔订单（打开订单详情时可直接触发存量卡死单自愈与状态同步） */
export function reconcileSingleShopOrderLazily(
  orderId: string,
  accountId: string = USER_ACCOUNT_ID,
  now: Date = new Date(),
): ShopOrder | null {
  const orders = reconcileShopOrdersLazily(accountId, now);
  return orders.find(o => o.id === orderId) ?? null;
}

// ── 7. 确认收货、发货前取消、异常手动/AI触发与丢件补发 ─────────────────────────────

export function confirmOrderReceipt(orderId: string, accountId: string = USER_ACCOUNT_ID): { ok: boolean; order?: ShopOrder; error?: string } {
  const data = loadShopAccountData(accountId);
  const target = data.orders.find(o => o.id === orderId);
  if (!target) return { ok: false, error: "未找到该订单。" };
  if (!["awaiting_pickup", "out_for_delivery", "in_transit", "shipped", "signed"].includes(target.status)) {
    return { ok: false, error: `当前状态「${ORDER_STATUS_LABELS[target.status]}」不可确认收货。` };
  }
  const nowIso = new Date().toISOString();
  const wasMysteryGift = Boolean(target.isGift && target.giftMystery);
  const giftName = target.items[0]?.productName || "礼物";
  const nextOrder: ShopOrder = {
    ...target,
    status: "to_review",
    signedAt: nowIso,
    ...(wasMysteryGift ? { giftMystery: false, giftRevealedAt: nowIso } : {}),
    timeline: [
      ...target.timeline.filter(n => n.stage !== "signed"),
      {
        id: `nd_${target.id}_signed`,
        stage: "signed",
        at: nowIso,
        city: target.address.cityName,
        title: wasMysteryGift ? "已签收并拆开礼物" : "已手动确认收货",
        detail: wasMysteryGift
          ? `惊喜揭晓！收到 ${target.giftFromName || "对方"} 送的「${giftName}」${target.giftNote ? `（留言：${target.giftNote}）` : ""}`
          : `收件人已确认签收「${giftName}」`,
      },
    ],
    updatedAt: nowIso,
  };
  syncMirroredOrderToCharAndBuyer(nextOrder);
  if (wasMysteryGift) {
    // 同步更新双方数据并清理“保密在途”标记，写入“惊喜已揭晓”事件
    const userAcct = loadShopAccountData(USER_ACCOUNT_ID);
    saveShopAccountData(
      {
        ...userAcct,
        orders: userAcct.orders.map(o => (o.id === nextOrder.id ? nextOrder : o)),
      },
      { immediate: true },
    );
    const giverAcct = loadShopAccountData(target.buyerAccountId);
    saveShopAccountData(
      {
        ...giverAcct,
        orders: giverAcct.orders.map(o => (o.id === nextOrder.id ? nextOrder : o)),
        recentEvents: [
          {
            id: generateAccountRecordId("sev"),
            kind: "gift_revealed",
            orderId: nextOrder.id,
            fact: `用户刚刚签收并拆开了你送的礼物「${giftName.slice(0, 14)}」（约${formatFuzzyAmount(target.paidAmount)}）`,
            createdAt: nowIso,
          },
          ...giverAcct.recentEvents.filter(e => !(e.orderId === nextOrder.id && e.kind === "gift_secret_in_transit")),
        ].slice(0, 6),
      },
      { immediate: true },
    );
  }
  emitShopDomainEvent("order", {
    accountId,
    summary: wasMysteryGift ? `惊喜揭晓：拆开礼物「${giftName}」` : `已确认收货：${giftName}`,
  });
  return { ok: true, order: nextOrder };
}

/** 退款统一入账：走 earn 分类 shop 备注"退款"，副卡支付的严格退回主账户 */
function refundOrderAmountToAccount(order: ShopOrder, amount: number, reasonLabel: string): { ok: boolean; targetAccountId: string; error?: string } {
  const safeAmt = Math.min(order.paidAmount, Math.max(1, Math.round(amount)));
  const targetAccountId = order.payment.kind === "subcard"
    ? (order.payment.subCardOwnerAccountId || order.payment.payerAccountId)
    : order.payment.payerAccountId;

  const itemTitle = order.items[0]?.productName?.slice(0, 12) || "商城订单";
  const res = earn(targetAccountId, {
    amount: safeAmt,
    title: `退款·${itemTitle}(${reasonLabel.slice(0, 8)})`,
    category: "shop",
    source: "earn",
    txId: order.id,
  });
  if (!res.ok) return { ok: false, targetAccountId, error: res.error || "退款入账失败。" };

  const targetCharId = order.recipientCharacterId
    ?? (parseAccountId(targetAccountId).kind === "character" ? parseAccountId(targetAccountId).characterId : undefined);
  if (targetCharId) {
    void appendShopSmsToCharacterPhone({
      characterId: targetCharId,
      eventDedupKey: `refund:${order.id}`,
      senderName: "星选商城",
      text: `【退款到账】订单「${itemTitle}」退款 ¥${safeAmt} 已原路退回${order.payment.kind === "subcard" ? "主账户" : "账户"}余额。`,
    });
  }
  pushShopRecentEvent(order.buyerAccountId, {
    kind: "order_refund",
    orderId: order.id,
    fact: `「${itemTitle}」已退款 ${formatFuzzyAmount(safeAmt)}`,
  });
  return { ok: true, targetAccountId };
}

export function cancelOrderBeforeShipment(orderId: string, accountId: string = USER_ACCOUNT_ID): { ok: boolean; order?: ShopOrder; error?: string } {
  const data = loadShopAccountData(accountId);
  const target = data.orders.find(o => o.id === orderId);
  if (!target) return { ok: false, error: "未找到该订单。" };
  if (target.status !== "pending_ship") {
    return { ok: false, error: "商品已发货，无法直接取消，请走售后申请退货退款。" };
  }

  const refund = refundOrderAmountToAccount(target, target.paidAmount, "发货前取消");
  if (!refund.ok) return { ok: false, error: refund.error };

  const nowIso = new Date().toISOString();
  const nextOrder: ShopOrder = {
    ...target,
    status: "canceled",
    afterSale: {
      id: generateAccountRecordId("as"),
      kind: "refund_only",
      reason: "cancel_before_ship",
      reasonDetail: "发货前买家主动取消",
      requestedAmount: target.paidAmount,
      approvedAmount: target.paidAmount,
      status: "completed",
      aiMerchantReply: "已为您拦截出库，全额退款已原路退回。",
      ruleCheckNote: target.payment.kind === "subcard" ? "发货前全额退款，副卡消费已退回主账户。" : "发货前取消全额自动退款。",
      createdAt: nowIso,
      resolvedAt: nowIso,
    },
    timeline: [
      ...getVisibleLogisticsNodes(target),
      {
        id: `nd_${target.id}_cancel`,
        stage: "refunded",
        at: nowIso,
        city: target.shipFromCityName,
        title: "订单已取消 · 全额退款",
        detail: `已退款 ¥${target.paidAmount}（${target.payment.kind === "subcard" ? "已退回主账户" : "已退回余额"}）`,
      },
    ],
    updatedAt: nowIso,
  };
  syncMirroredOrderToCharAndBuyer(nextOrder);
  emitShopDomainEvent("order", { accountId, summary: `已取消订单并全额退款 ¥${target.paidAmount}` });
  return { ok: true, order: nextOrder };
}

/** 手动触发或由 AI 生成物流异常（满足“异常可让用户自己完善或 AI 生成”） */
export async function triggerOrderAnomaly(params: {
  orderId: string;
  accountId?: string;
  kind: ShopAnomalyKind;
  mode: "manual" | "ai";
  customReason?: string;
  delayHours?: number;
}): Promise<{ ok: boolean; order?: ShopOrder; error?: string }> {
  const accountId = params.accountId || USER_ACCOUNT_ID;
  const data = loadShopAccountData(accountId);
  const target = data.orders.find(o => o.id === params.orderId);
  if (!target) return { ok: false, error: "未找到该订单。" };
  if (["completed", "canceled", "refunded"].includes(target.status)) {
    return { ok: false, error: "终态订单无法触发物流异常。" };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const delayH = params.kind === "delay" ? Math.max(6, Math.min(96, Math.round(params.delayHours || 24))) : undefined;
  let reason = (params.customReason || "").trim().slice(0, 90);

  if (params.mode === "ai" && !reason) {
    const apiConfig = resolveShopApiConfig();
    if (apiConfig && (typeof navigator === "undefined" || navigator.onLine !== false)) {
      try {
        const raw = await sendLLMRequest(
          apiConfig,
          null,
          [
            {
              role: "user",
              content: `请为快递异常写一句真实克制的物流追踪说明（45字内，不带引号和解释）。商品：${target.items[0]?.productName}，路线：${target.shipFromCityName}→${target.address.cityName}，异常类型：${ANOMALY_KIND_LABELS[params.kind]}，当地天气：${target.weatherTag || "阴"}。`,
            },
          ],
          [],
          { characterName: "物流异常" },
          { skipOutputRegex: true, appId: "shopping_anomaly" },
        );
        reason = raw.replace(/[\r\n"「」]/g, "").trim().slice(0, 80);
      } catch {
        // fallback below
      }
    }
  }

  if (!reason) {
    const fallbackMap: Record<ShopAnomalyKind, string> = {
      delay: `受沿线${target.weatherTag || "天气与转运高峰"}影响，包裹预计延误 ${delayH} 小时`,
      lost: `包裹在中转站交接后遗失，网点正在核查，可申请补发或全额退款`,
      damaged: `分拣运输中包裹外箱受损，内部商品可能磕碰，建议申请售后处理`,
      rejected: `派送验视时发现异常已拒收，包裹正在原路退回商家`,
    };
    reason = fallbackMap[params.kind];
  }

  const anomaly: ShopLogisticsAnomaly = {
    id: generateAccountRecordId("anom"),
    kind: params.kind,
    triggeredAt: nowIso,
    source: params.mode,
    reason,
    delayHours: delayH,
    weatherTag: target.weatherTag,
  };

  let nextTimeline = [...target.timeline];
  let nextEta = target.estimatedDeliveryAt;
  let nextStatus: ShopOrderStatus = target.status;

  if (params.kind === "delay" && delayH) {
    // 将未来节点统一顺延 delayH 小时
    nextTimeline = nextTimeline.map(n => {
      const t = Date.parse(n.at);
      if (Number.isFinite(t) && t > now.getTime()) {
        return { ...n, at: new Date(t + delayH * 3600_000).toISOString() };
      }
      return n;
    });
    nextEta = new Date((Date.parse(target.estimatedDeliveryAt) || now.getTime()) + delayH * 3600_000).toISOString();
  } else if (params.kind === "lost") {
    nextStatus = "lost";
    nextTimeline = getVisibleLogisticsNodes(target, now.getTime());
  } else if (params.kind === "rejected") {
    nextStatus = "rejected";
    nextTimeline = getVisibleLogisticsNodes(target, now.getTime());
  }

  nextTimeline.push({
    id: generateAccountRecordId("nd"),
    stage: "anomaly",
    at: nowIso,
    city: target.address.cityName,
    title: ANOMALY_KIND_LABELS[params.kind],
    detail: reason,
    isAnomaly: true,
  });
  nextTimeline.sort((a, b) => a.at.localeCompare(b.at));

  const nextOrder: ShopOrder = {
    ...target,
    status: nextStatus,
    anomaly,
    timeline: nextTimeline,
    estimatedDeliveryAt: nextEta,
    updatedAt: nowIso,
  };
  syncMirroredOrderToCharAndBuyer(nextOrder);

  const itemName = target.items[0]?.productName?.slice(0, 14) || "包裹";
  const evKind = params.kind === "lost" ? "parcel_lost" : params.kind === "damaged" ? "parcel_damaged" : "parcel_delay";
  pushShopRecentEvent(accountId, { kind: evKind, orderId: target.id, fact: `「${itemName}」触发${ANOMALY_KIND_LABELS[params.kind]}` });
  if (target.recipientCharacterId) {
    void appendShopSmsToCharacterPhone({
      characterId: target.recipientCharacterId,
      eventDedupKey: `manual_${params.kind}:${target.id}`,
      senderName: "星速快递",
      text: `【${ANOMALY_KIND_LABELS[params.kind]}】「${itemName}」：${reason}`,
    });
    // 购物物流异常计入突发事件近期历史，避免与突发事件叠加成堆
    void import("./sudden-event-engine")
      .then(m => m.recordCrossSystemRecentIncident(target.recipientCharacterId!, {
        tier: "minor",
        category: "daily",
        title: `快递${ANOMALY_KIND_LABELS[params.kind]}：${itemName}`,
        source: "shop",
      }))
      .catch(() => {});
  }
  emitShopDomainEvent("parcel", { accountId, summary: `「${itemName}」${ANOMALY_KIND_LABELS[params.kind]}` });
  return { ok: true, order: nextOrder };
}

/** 丢件一键补发（不重复扣钱，重新规划一条补发物流线） */
export function reshipLostOrder(orderId: string, accountId: string = USER_ACCOUNT_ID): { ok: boolean; order?: ShopOrder; error?: string } {
  const data = loadShopAccountData(accountId);
  const target = data.orders.find(o => o.id === orderId);
  if (!target) return { ok: false, error: "未找到该订单。" };
  if (target.status !== "lost" && target.anomaly?.kind !== "lost") {
    return { ok: false, error: "仅丢件订单支持直接补发。" };
  }

  const now = new Date();
  const dist = computeDeliveryDistanceLevel({
    shipFromCityId: target.shipFromCityId,
    shipFromCityName: target.shipFromCityName,
    destAddress: target.address,
  });
  const newSeedId = `${target.id}_reship_${now.getTime().toString(36)}`;
  const replanned = buildPlannedLogisticsTimeline({
    orderId: newSeedId,
    createdAt: now,
    originCity: dist.originCityName,
    destCity: dist.destCityName,
    hubCity: dist.hubCityName,
    destPlaceName: target.address.placeName,
    distanceLevel: dist.level,
    recipientCharacterId: target.recipientCharacterId,
    address: target.address,
    weatherLabel: "晴",
    isExtremeWeather: false,
  });

  const nextOrder: ShopOrder = {
    ...target,
    status: "pending_ship",
    anomaly: target.anomaly ? { ...target.anomaly, resolved: true } : undefined,
    afterSale: {
      id: generateAccountRecordId("as"),
      kind: "reship",
      reason: "lost",
      reasonDetail: "包裹丢件，商家核实后免费补发",
      requestedAmount: 0,
      approvedAmount: 0,
      status: "completed",
      aiMerchantReply: "非常抱歉给您带来困扰，已为您重新打包安排补发！",
      ruleCheckNote: "丢件补发免收额外费用，已重置物流时间线。",
      createdAt: now.toISOString(),
      resolvedAt: now.toISOString(),
    },
    timeline: [
      {
        id: generateAccountRecordId("nd"),
        stage: "created",
        at: now.toISOString(),
        city: dist.originCityName,
        title: "丢件已受理 · 商家免费补发",
        detail: `原包裹丢件已核实，正在从「${dist.originCityName}」重新出库补发`,
      },
      ...replanned.timeline.slice(1),
    ],
    estimatedDeliveryAt: replanned.estimatedDeliveryAt,
    updatedAt: now.toISOString(),
  };
  syncMirroredOrderToCharAndBuyer(nextOrder);
  emitShopDomainEvent("order", { accountId, summary: `丢件订单已安排免费补发` });
  return { ok: true, order: nextOrder };
}

// ── 8. 售后申请（AI 提议商家回复 + 代码按规则硬校验 + 退货单节点 + 退款走 earn 回主账户） ─────────────────────────────

export async function applyShopAfterSale(params: {
  orderId: string;
  accountId?: string;
  kind: ShopAfterSaleKind;
  reason: ShopAfterSaleReason;
  reasonDetail?: string;
}): Promise<{ ok: boolean; order?: ShopOrder; error?: string }> {
  const accountId = params.accountId || USER_ACCOUNT_ID;
  const data = loadShopAccountData(accountId);
  const target = data.orders.find(o => o.id === params.orderId);
  if (!target) return { ok: false, error: "未找到该订单。" };
  if (["canceled", "refunded"].includes(target.status)) {
    return { ok: false, error: "该订单已取消或已完成退款。" };
  }
  if (params.kind === "reship") {
    return reshipLostOrder(params.orderId, accountId);
  }
  if (target.status === "pending_ship") {
    return cancelOrderBeforeShipment(params.orderId, accountId);
  }

  // 1. 代码按规则硬校验通过率与运费自理规则
  const isFaultReason = params.reason === "quality" || params.reason === "damaged" || params.reason === "lost" || params.reason === "wrong_item" || target.status === "lost" || target.status === "rejected" || Boolean(target.anomaly);
  const isNoReason = params.reason === "no_reason";

  // 质量/物流异常通过率极高（95%~100%），无理由退货默认通过但运费自理（扣回首程运费或 8 元退货运费）
  const approved = isFaultReason
    ? seededRandom(`as_pass:${target.id}:${params.reason}`) < 0.98
    : isNoReason
      ? true
      : seededRandom(`as_pass:${target.id}`) < 0.85;

  const returnFeeDeduct = isNoReason ? Math.max(target.shippingFee, 8) : 0;
  const approvedAmount = approved ? Math.max(1, target.paidAmount - returnFeeDeduct) : 0;
  const ruleCheckNote = !approved
    ? "代码规则核验：暂未达到无条件退款条件，建议补充凭证。"
    : isNoReason
      ? `无理由退货默认通过，买家运费自理（扣除 ¥${returnFeeDeduct}），实退 ¥${approvedAmount}。`
      : `质量/物流异常规则核验通过，全额退款 ¥${approvedAmount}${target.payment.kind === "subcard" ? "（原路退回主账户）" : ""}。`;

  // 2. 由 AI 提议商家客服审核回复文案（仅负责话术，不决定最终资金）
  let aiMerchantReply = approved
    ? isNoReason
      ? "您好，已同意您的七天无理由退货申请，退货运费自理，系统已办理退款。"
      : "非常抱歉给您带来不好的体验，我们已火速通过您的售后退款申请，款项已原路退回。"
    : "抱歉，当前凭证尚不足以直接退款，请联系客服补充照片核实。";

  const apiConfig = resolveShopApiConfig();
  if (apiConfig && (typeof navigator === "undefined" || navigator.onLine !== false)) {
    try {
      const raw = await sendLLMRequest(
        apiConfig,
        null,
        [
          {
            role: "user",
            content: `你是店铺「${target.storeName}」售后客服。系统规则已裁定本次售后【${approved ? "通过" : "暂拒"}】（原因：${AFTER_SALE_REASON_LABELS[params.reason]}，说明：${params.reasonDetail || "无"}，退款金额：¥${approvedAmount}）。请写一句礼貌得体的商家审核回复（45字内，不带引号）。`,
          },
        ],
        [],
        { characterName: `${target.storeName}售后` },
        { skipOutputRegex: true, appId: "shopping_aftersale" },
      );
      const cleaned = raw.replace(/[\r\n"「」]/g, "").trim().slice(0, 75);
      if (cleaned) aiMerchantReply = cleaned;
    } catch {
      // use fallback reply
    }
  }

  const nowIso = new Date().toISOString();
  const returnNode = params.kind === "return_refund" && approved
    ? { at: nowIso, text: `退货包裹已从「${target.address.cityName}」寄回「${target.shipFromCityName}」并签收` }
    : undefined;

  if (approved) {
    const refund = refundOrderAmountToAccount(target, approvedAmount, AFTER_SALE_REASON_LABELS[params.reason]);
    if (!refund.ok) return { ok: false, error: refund.error };
  }

  const record: ShopAfterSaleRecord = {
    id: generateAccountRecordId("as"),
    kind: params.kind,
    reason: params.reason,
    reasonDetail: (params.reasonDetail || AFTER_SALE_REASON_LABELS[params.reason]).slice(0, 80),
    requestedAmount: target.paidAmount,
    approvedAmount,
    status: approved ? "completed" : "rejected",
    aiMerchantReply,
    ruleCheckNote,
    returnNode,
    createdAt: nowIso,
    resolvedAt: nowIso,
  };

  const extraNodes: ShopLogisticsNode[] = [];
  if (returnNode) {
    extraNodes.push({
      id: generateAccountRecordId("nd"),
      stage: "return_transit",
      at: nowIso,
      city: target.shipFromCityName,
      title: "退货物流（单节点）",
      detail: returnNode.text,
    });
  }
  if (approved) {
    extraNodes.push({
      id: generateAccountRecordId("nd"),
      stage: "refunded",
      at: nowIso,
      city: target.shipFromCityName,
      title: "售后退款完成",
      detail: `已退款 ¥${approvedAmount}${target.payment.kind === "subcard" ? "（退回副卡主账户）" : "（退回账户余额）"}`,
    });
  }

  const nextOrder: ShopOrder = {
    ...target,
    status: approved ? "refunded" : target.status,
    afterSale: record,
    timeline: [...getVisibleLogisticsNodes(target), ...extraNodes],
    updatedAt: nowIso,
  };
  syncMirroredOrderToCharAndBuyer(nextOrder);
  emitShopDomainEvent("order", {
    accountId,
    summary: approved ? `售后通过并退款 ¥${approvedAmount}` : "售后申请暂未通过",
  });
  return { ok: true, order: nextOrder };
}

// ── 9. 签收后提交评价（写入"我的评价" + 同步至商品评价缓存） ─────────────────────────────

export function submitOrderReview(params: {
  orderId: string;
  rating: 1 | 2 | 3 | 4 | 5;
  content: string;
  accountId?: string;
}): { ok: boolean; order?: ShopOrder; error?: string } {
  const accountId = params.accountId || USER_ACCOUNT_ID;
  const data = loadShopAccountData(accountId);
  const target = data.orders.find(o => o.id === params.orderId);
  if (!target) return { ok: false, error: "未找到该订单。" };
  if (!["signed", "to_review"].includes(target.status)) {
    return { ok: false, error: "仅签收后待评价订单可提交评价。" };
  }
  const text = params.content.trim().slice(0, 140);
  if (!text) return { ok: false, error: "请填写评价内容。" };

  const nowIso = new Date().toISOString();
  const first = target.items[0];
  const myReview: ShopUserReview = {
    id: generateAccountRecordId("urv"),
    orderId: target.id,
    productId: first.productId,
    productName: first.productName,
    skuName: first.skuName,
    rating: params.rating,
    content: text,
    createdAt: nowIso,
  };

  const nextOrder: ShopOrder = {
    ...target,
    status: "completed",
    reviewed: true,
    updatedAt: nowIso,
  };
  saveShopAccountData(
    {
      ...data,
      orders: data.orders.map(o => (o.id === target.id ? nextOrder : o)),
      myReviews: [myReview, ...data.myReviews].slice(0, 20),
    },
    { immediate: true },
  );
  if (target.recipientCharacterId) syncMirroredOrderToCharAndBuyer(nextOrder);

  // 追加到商品评价缓存顶部
  const existingCache = getCachedProductReviews(first.productId);
  const addedReview: ShopReview = {
    id: myReview.id,
    buyerName: "我（已购评价）",
    rating: params.rating,
    sentiment: params.rating >= 4 ? "positive" : params.rating === 3 ? "neutral" : "negative",
    skuName: first.skuName,
    content: text,
    dateLabel: "刚刚",
    isUserReview: true,
  };
  saveProductReviewsToCache(first.productId, {
    productId: first.productId,
    reviews: [addedReview, ...(existingCache?.reviews ?? [])].slice(0, 10),
    generatedAt: existingCache?.generatedAt ?? nowIso,
    lastUsedAt: nowIso,
  });

  emitShopUpdated("reviews");
  return { ok: true, order: nextOrder };
}

// ── 10. 客服提议代码执行（退款 / 修改收货地址） ─────────────────────────────

export async function executeServiceProposalOnStore(params: {
  storeId: string;
  action: "refund" | "change_address";
  reason?: string;
  suggestedAddress?: string;
  accountId?: string;
}): Promise<{ ok: boolean; note: string }> {
  const accountId = params.accountId || USER_ACCOUNT_ID;
  const orders = reconcileShopOrdersLazily(accountId);
  const candidate = orders.find(o => o.storeId === params.storeId && !["canceled", "refunded", "completed"].includes(o.status));
  if (!candidate) {
    return { ok: false, note: "未在该店铺找到进行中的订单，无法自动执行。" };
  }

  if (params.action === "change_address") {
    if (candidate.status !== "pending_ship") {
      return { ok: false, note: `订单已进入「${ORDER_STATUS_LABELS[candidate.status]}」，发货后无法直接修改收货地址。` };
    }
    const newAddrText = (params.suggestedAddress || "").trim().slice(0, 40);
    if (!newAddrText) {
      return { ok: false, note: "未提供新地址内容，请先告知客服详细新地址。" };
    }
    const nextOrder: ShopOrder = {
      ...candidate,
      address: { ...candidate.address, placeName: newAddrText, note: "经客服核验修改" },
      updatedAt: new Date().toISOString(),
    };
    syncMirroredOrderToCharAndBuyer(nextOrder);
    return { ok: true, note: `已通过代码校验，将未发货订单收货地址修改为「${newAddrText}」。` };
  }

  // action === "refund"
  if (candidate.status === "pending_ship") {
    const res = cancelOrderBeforeShipment(candidate.id, accountId);
    return res.ok
      ? { ok: true, note: `已拦截未发货订单并全额退款 ¥${candidate.paidAmount}。` }
      : { ok: false, note: res.error || "取消退款失败。" };
  }
  const res = await applyShopAfterSale({
    orderId: candidate.id,
    accountId,
    kind: "refund_only",
    reason: "quality",
    reasonDetail: params.reason || "经店铺客服协商发起退款",
  });
  return res.ok
    ? { ok: true, note: res.order?.afterSale?.ruleCheckNote || "售后退款已处理完成。" }
    : { ok: false, note: res.error || "退款处理失败。" };
}

// ── 11. 可选支付方式查询（本人余额 + 持有的激活副卡） ─────────────────────────────

export type ShopPaymentOption = {
  id: string;
  kind: "self" | "subcard";
  title: string;
  subtitle: string;
  availableAmount: number;
  ownerAccountId: string;
  cardId?: string;
  cardLabel?: string;
};

export function listShopPaymentOptions(buyerAccountId: string = USER_ACCOUNT_ID): ShopPaymentOption[] {
  const hot = settleAccountLazily(buyerAccountId);
  const options: ShopPaymentOption[] = [
    {
      id: "self",
      kind: "self",
      title: "本人账户现金支付",
      subtitle: `${hot.ownerName} · 可用余额 ¥${hot.cash}`,
      availableAmount: hot.cash,
      ownerAccountId: buyerAccountId,
    },
  ];

  const parsedBuyer = parseAccountId(buyerAccountId);
  const activeActor = getActiveChatActor();
  const holderLookupKeys: string[] = parsedBuyer.kind === "character" && parsedBuyer.characterId
    ? [parsedBuyer.characterId]
    : Array.from(new Set([
        buyerAccountId,
        ...(parsedBuyer.userId ? [makeUserEntityId(parsedBuyer.userId), parsedBuyer.userId] : []),
        ...(activeActor.ownerUserEntityId ? [activeActor.ownerUserEntityId] : []),
        ...(activeActor.ownerUserId ? [activeActor.ownerUserId] : []),
        ...(resolveStorageAccountId(buyerAccountId) === USER_ACCOUNT_ID ? [USER_ACCOUNT_ID] : []),
      ]));
  const seenCardKeys = new Set<string>();
  const heldCards: ReturnType<typeof listSubCardsHeldBy> = [];
  for (const key of holderLookupKeys) {
    for (const h of listSubCardsHeldBy(key)) {
      const uid = `${h.ownerAccountId}:${h.card.id}`;
      if (seenCardKeys.has(uid)) continue;
      seenCardKeys.add(uid);
      heldCards.push(h);
    }
  }
  for (const h of heldCards) {
    if (h.card.status !== "active") continue;
    const usable = Math.min(h.remainingMonthly, h.card.singleLimit);
    options.push({
      id: `subcard:${h.ownerAccountId}:${h.card.id}`,
      kind: "subcard",
      title: `${h.ownerName}的副卡（${h.card.cardNumber.slice(-4)}）`,
      subtitle: `本月剩余额度 ¥${h.remainingMonthly} · 单笔上限 ¥${h.card.singleLimit}`,
      availableAmount: usable,
      ownerAccountId: h.ownerAccountId,
      cardId: h.card.id,
      cardLabel: `${h.ownerName}副卡(${h.card.cardNumber.slice(-4)})`,
    });
  }
  return options;
}

// ── 12. 提示词注入摘要（严格隐私：只给商品名与状态/量感，不泄露详细地址） ─────────────────────────────

export function buildShopOneLineStatus(accountId: string): string | null {
  ensureSaleCouponsAndEventsForAccount(accountId);
  const orders = reconcileShopOrdersLazily(accountId);
  const activeSale = getActiveShopSale();

  const todayIso = formatIsoDate(new Date());
  const inTransit = orders.filter(o => ["pending_ship", "shipped", "in_transit", "out_for_delivery", "awaiting_pickup"].includes(o.status));
  const arrivingToday = inTransit.filter(o =>
    o.status === "out_for_delivery" || o.status === "awaiting_pickup" || (o.estimatedDeliveryAt || "").slice(0, 10) === todayIso,
  );
  const toReviewCount = orders.filter(o => o.status === "to_review").length;

  const parts: string[] = [];
  if (arrivingToday.length > 0) {
    const firstOrd = arrivingToday[0];
    const firstTitle = firstOrd.isGift && firstOrd.giftMystery
      ? "神秘包裹"
      : firstOrd.items[0]?.productName?.slice(0, 7) || "包裹";
    parts.push(`${arrivingToday.length}包裹今到(${firstTitle})`);
  } else if (inTransit.length > 0) {
    parts.push(`在途${inTransit.length}包裹`);
  }
  if (toReviewCount > 0) {
    parts.push(`${toReviewCount}单待评`);
  }

  // 近期大额购物感（近 7 天单笔 ≥ 500 元，只给商品名和量感，不泄露地址明细）
  const sevenDaysAgo = Date.now() - 7 * 86_400_000;
  const bigOrder = orders.find(
    o =>
      !["canceled", "refunded"].includes(o.status) &&
      !(o.isGift && o.giftMystery) &&
      o.paidAmount >= 500 &&
      Date.parse(o.createdAt) >= sevenDaysAgo,
  );
  if (bigOrder) {
    const name = bigOrder.items[0]?.productName?.slice(0, 7) || "大件";
    parts.push(`近购${name}(${formatFuzzyAmount(bigOrder.paidAmount)})`);
  }

  if (activeSale && accountId === USER_ACCOUNT_ID) {
    parts.push(`正值${activeSale.name.slice(0, 6)}`);
  }

  return parts.length > 0 ? parts.join("，") : null;
}

/** 阶段 D 提示词收尾：购物事件段严格 ≤ 60 字，覆盖包裹到达、延误、礼物、大促、退款，严禁泄露具体门牌与神秘礼物商品名 */
export function buildShopEventPromptNote(
  characterId?: string,
  userAccountId: string = USER_ACCOUNT_ID,
): string | null {
  const effectiveUserAcctId = userAccountId || USER_ACCOUNT_ID;
  ensureSaleCouponsAndEventsForAccount(effectiveUserAcctId);
  reconcileShopOrdersLazily(effectiveUserAcctId);
  const facts: string[] = [];
  const threeDaysAgo = Date.now() - 3 * 86_400_000;

  const collectFrom = (acctId: string, prefix: string) => {
    const data = loadShopAccountData(acctId);
    for (const ev of data.recentEvents.slice(0, 2)) {
      const ts = Date.parse(ev.createdAt);
      if (Number.isFinite(ts) && ts < threeDaysAgo) continue;
      const line = `${prefix}${ev.fact}`;
      if (!facts.some(f => f.includes(ev.fact))) {
        facts.push(line);
      }
    }
  };

  if (characterId) {
    const charAcctId = getCharAccountId(characterId);
    ensureSaleCouponsAndEventsForAccount(charAcctId);
    const charOrders = reconcileShopOrdersLazily(charAcctId);
    const hasSecretGift = charOrders.some(
      o => o.buyerAccountId === charAcctId && o.isGift && o.giftMystery && !["canceled", "refunded"].includes(o.status),
    );
    if (hasSecretGift) {
      facts.push("有寄给对方的神秘礼物在途(保密禁剧透)");
    }
    collectFrom(charAcctId, "");
  }
  collectFrom(effectiveUserAcctId, "用户");

  if (facts.length === 0) return null;
  const combined = `购物动态：${facts.slice(0, 2).join("；")}`;
  return combined.length <= 60 ? combined : `${combined.slice(0, 59)}…`;
}
