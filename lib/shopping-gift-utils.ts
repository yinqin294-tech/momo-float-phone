import { loadChatMessages, loadChatSessions } from "./chat-storage";
import { loadShoppingState } from "./shopping-storage";
import { loadShopAccountData } from "./shop-storage";
import { resolveEffectiveUserAccountId } from "./account-storage";
import { getActiveChatActor } from "./chat-scope-storage";
import { USER_ACCOUNT_ID } from "./account-types";
import type { ShoppingOrder } from "./shopping-types";
import type { CheckPhoneShoppingTone } from "./checkphone-config";

export type ShoppingGiftCandidate = {
  id: string;
  orderId: string;
  itemId: string;
  unitIndex: number;
  productName: string;
  merchantLabel: string;
  priceLabel: string;
  quantityLabel: string;
  subtitle: string;
  detail: string;
  previewIcon: string;
  tone: CheckPhoneShoppingTone;
  deliveredAt?: string;
  deliveredTimeLabel?: string;
  orderTimeLabel: string;
};

type LoadShoppingGiftOptions = {
  includeSent?: boolean;
  nowMs?: number;
};

function parseGiftQuantity(label?: string): number {
  const match = String(label ?? "").match(/\d+/);
  const amount = match ? Number(match[0]) : 1;
  if (!Number.isFinite(amount)) return 1;
  return Math.min(50, Math.max(1, Math.round(amount)));
}

function parseTimestamp(value?: string): number {
  if (!value) return 0;
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

function getDeliveredEvent(order: ShoppingOrder) {
  return order.shippingTimeline?.find(event => event.status === "delivered");
}

function isOrderDelivered(order: ShoppingOrder, nowMs: number): boolean {
  const deliveredEvent = getDeliveredEvent(order);
  if (deliveredEvent) {
    const deliveredMs = parseTimestamp(deliveredEvent.timestamp);
    return deliveredMs > 0 && deliveredMs <= nowMs;
  }
  return /已到货|已签收|已完成/.test(order.statusLabel);
}

export function loadSentShoppingGiftIds(): Set<string> {
  const sentIds = new Set<string>();
  for (const session of loadChatSessions()) {
    for (const message of loadChatMessages(session.id)) {
      if (message.mediaType !== "gift") continue;
      const giftId = message.mediaData?.shoppingGiftId;
      if (giftId) sentIds.add(giftId);
    }
  }
  return sentIds;
}

export function loadDeliveredShoppingGifts(options: LoadShoppingGiftOptions = {}): ShoppingGiftCandidate[] {
  const nowMs = options.nowMs ?? Date.now();
  const sentIds = options.includeSent ? new Set<string>() : loadSentShoppingGiftIds();
  const activeAccountId = resolveEffectiveUserAccountId(getActiveChatActor().ownerUserId);
  const accountData = loadShopAccountData(activeAccountId);
  const gifts: ShoppingGiftCandidate[] = [];
  const seenOrderIds = new Set<string>();

  // 1. 优先读取当前操作用户在商城账户里的已签收/待评价/已完成订单（阶段 B4 多用户隔离）
  for (const order of accountData.orders) {
    if (order.status !== "signed" && order.status !== "to_review" && order.status !== "completed") continue;
    seenOrderIds.add(order.id);
    order.items.forEach((item, itemIndex) => {
      const quantity = Math.min(50, Math.max(1, Math.round(item.quantity || 1)));
      for (let unitIndex = 1; unitIndex <= quantity; unitIndex += 1) {
        const giftId = `${order.id}::${item.skuId || item.productId || itemIndex}::${unitIndex}`;
        if (sentIds.has(giftId)) continue;
        gifts.push({
          id: giftId,
          orderId: order.id,
          itemId: item.skuId || item.productId || `${itemIndex}`,
          unitIndex,
          productName: item.productName,
          merchantLabel: item.storeName || order.storeName || "商城",
          priceLabel: `¥${item.unitPrice}`,
          quantityLabel: quantity > 1 ? `第 ${unitIndex}/${quantity} 件` : `x ${quantity}`,
          subtitle: item.skuName || "",
          detail: item.skuName || item.productName,
          previewIcon: item.icon || "🎁",
          tone: "cream",
          deliveredAt: order.updatedAt || order.createdAt,
          deliveredTimeLabel: "已签收",
          orderTimeLabel: order.createdAt,
        });
      }
    });
  }

  // 2. 兼容默认绑定用户的历史旧版购物订单（仅默认账户合并，非默认用户绝不串入）
  if (activeAccountId === USER_ACCOUNT_ID) {
    const state = loadShoppingState();
    for (const order of state.orders) {
      if (seenOrderIds.has(order.id)) continue;
      if (!isOrderDelivered(order, nowMs)) continue;
      const deliveredEvent = getDeliveredEvent(order);

      order.items.forEach((item, itemIndex) => {
        const quantity = parseGiftQuantity(item.quantityLabel);
        for (let unitIndex = 1; unitIndex <= quantity; unitIndex += 1) {
          const giftId = `${order.id}::${item.id || itemIndex}::${unitIndex}`;
          if (sentIds.has(giftId)) continue;
          gifts.push({
            id: giftId,
            orderId: order.id,
            itemId: item.id || `${itemIndex}`,
            unitIndex,
            productName: item.title,
            merchantLabel: item.merchantLabel || order.merchantLabel,
            priceLabel: item.priceLabel,
            quantityLabel: quantity > 1 ? `第 ${unitIndex}/${quantity} 件` : item.quantityLabel || "x 1",
            subtitle: item.subtitle,
            detail: item.detail,
            previewIcon: item.previewIcon,
            tone: item.tone,
            deliveredAt: deliveredEvent?.timestamp,
            deliveredTimeLabel: deliveredEvent?.timeLabel,
            orderTimeLabel: order.timeLabel,
          });
        }
      });
    }
  }

  return gifts.sort((a, b) => {
    const timeDiff = parseTimestamp(b.deliveredAt) - parseTimestamp(a.deliveredAt);
    if (timeDiff !== 0) return timeDiff;
    return b.orderId.localeCompare(a.orderId);
  });
}
