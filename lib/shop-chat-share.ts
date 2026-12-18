// lib/shop-chat-share.ts
// 商城商品分享到聊天：快照构建、多用户隔离目标枚举、安全写入与角色指令本地商品校验

import type { ShopProduct, ShopProductShareSnapshot, ShopSku, ShopStore } from "./shop-types";
import { getSkuFinalPrice, loadShopAccountData, loadShopCache, pinSharedShopProduct } from "./shop-storage";
import { loadCharacters } from "./character-storage";
import {
  createOrGetSession,
  loadChatContacts,
  loadChatSessions,
  pushChatMessage,
  type ChatSession,
} from "./chat-storage";
import {
  getActiveChatActor,
  loadChatScope,
  resolveDefaultUserIdForCharacter,
} from "./chat-scope-storage";
import { loadUserIdentities } from "./settings-storage";
import { filterSessionsForObserver, getActiveUserObserver } from "./data-access";
import { extractRawUserId, makeUserEntityId } from "./entity-id";
import { getCharAccountId } from "./account-types";

export function buildShopProductShareSnapshot(
  product: ShopProduct,
  selectedSku?: ShopSku | null,
  store?: ShopStore | null,
): ShopProductShareSnapshot {
  const sku = selectedSku ?? product.skus[0];
  const price = getSkuFinalPrice(product, sku);
  const resolvedStore = store ?? loadShopCache().stores[product.storeId];
  return {
    productId: product.id,
    storeId: product.storeId,
    storeName: resolvedStore?.name || product.storeName,
    categoryId: product.categoryId,
    name: product.name,
    basePrice: product.basePrice,
    price,
    selectedSkuId: sku?.id,
    selectedSkuName: sku?.name,
    skus: product.skus.map(s => ({ ...s })),
    summary: product.summary,
    tags: [...(product.tags || [])].slice(0, 3),
    shipFromCityId: product.shipFromCityId,
    shipFromCityName: product.shipFromCityName,
    rating: product.rating,
    icon: product.icon,
    toneIdx: product.toneIdx,
    promoDiscount: product.promoDiscount,
    storeTier: resolvedStore?.tier,
    sharedAt: new Date().toISOString(),
  };
}

export function formatShopProductShareForPrompt(
  snapshot: ShopProductShareSnapshot,
  extraNote?: string,
): string {
  const priceText = Number.isFinite(snapshot.price) ? `¥${snapshot.price}` : "";
  const skuText = snapshot.selectedSkuName ? `，规格「${snapshot.selectedSkuName}」` : "";
  const storeText = snapshot.storeName ? `，店铺「${snapshot.storeName}」` : "";
  const cityText = snapshot.shipFromCityName ? `，${snapshot.shipFromCityName}发货` : "";
  const summaryText = snapshot.summary ? `，简介：${snapshot.summary}` : "";
  const noteText = extraNote?.trim() ? `，附言：${extraNote.trim()}` : "";
  return `[分享商品] ${snapshot.name}（${priceText}${skuText}${storeText}${cityText}${summaryText}${noteText}）`;
}

export type ShopShareTargetKind = "session" | "contact" | "user";

export type ShopShareTarget = {
  key: string;
  kind: ShopShareTargetKind;
  group: "recent" | "contacts" | "users";
  title: string;
  subtitle: string;
  avatar?: string;
  isGroup?: boolean;
  sessionId?: string;
  characterId?: string;
  peerUserId?: string;
  updatedAt?: string;
};

function resolveCharacterOwnerEntity(contactOwnerUserId: string | undefined, characterId: string): string | null {
  if (contactOwnerUserId) return makeUserEntityId(contactOwnerUserId);
  const fallback = resolveDefaultUserIdForCharacter(characterId, "chat");
  return fallback ? makeUserEntityId(fallback) : null;
}

/**
 * 列出当前激活身份可见的商城分享目标（严格遵守主号/小号与多用户隐私隔离）：
 * 1. 最近会话：当前作用域下 observer 可见的私聊与群聊（自动排除围观群 isSpectator）
 * 2. 好友：当前身份下尚未有会话或归属当前用户的角色联系人
 * 3. 其他用户：仅主号模式下列出其他用户身份，支持用户之间互发商品卡片
 */
export function listShopShareTargets(): {
  actorEntityId: string | null;
  actorLabel: string;
  targets: ShopShareTarget[];
} {
  const actor = getActiveChatActor();
  const scope = loadChatScope();
  const observer = getActiveUserObserver();
  const characters = loadCharacters();
  const charById = new Map(characters.map(c => [c.id, c]));
  const users = loadUserIdentities();
  const userById = new Map(users.map(u => [u.id, u]));

  const allSessions = loadChatSessions();
  const scopeAccount = scope.chatAccountId || undefined;
  const visibleSessions: ChatSession[] = (
    observer
      ? filterSessionsForObserver(allSessions, observer)
          .filter(entry => entry.decision.level !== "fuzzy")
          .map(entry => entry.session)
      : allSessions
  )
    .filter(s => {
      if (!s || s.isSpectator) return false;
      if ((s.chatAccountId || undefined) !== scopeAccount) return false;
      return true;
    })
    .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));

  const targets: ShopShareTarget[] = [];
  const coveredCharIds = new Set<string>();
  const coveredPeerUserIds = new Set<string>();

  for (const session of visibleSessions) {
    if (session.isGroup) {
      const memberCount = (session.participantIds?.length ?? 0) + 1;
      targets.push({
        key: `sess:${session.id}`,
        kind: "session",
        group: "recent",
        title: session.groupName?.trim() || "群聊",
        subtitle: `群聊 · ${memberCount} 人`,
        isGroup: true,
        sessionId: session.id,
        updatedAt: session.updatedAt,
      });
      continue;
    }

    const contactId = String(session.contactId || "");
    const isPeerUser = session.peerKind === "user" || contactId.startsWith("user:");
    if (isPeerUser) {
      const rawPeerId = extractRawUserId(session.contactId) || session.contactId;
      coveredPeerUserIds.add(rawPeerId);
      const peerUser = userById.get(rawPeerId);
      targets.push({
        key: `sess:${session.id}`,
        kind: "session",
        group: "recent",
        title: session.alias?.trim() || peerUser?.name || "其他用户",
        subtitle: "用户私聊",
        avatar: peerUser?.avatarUrl,
        sessionId: session.id,
        peerUserId: rawPeerId,
        updatedAt: session.updatedAt,
      });
      continue;
    }

    const ch = charById.get(session.contactId);
    if (!ch) continue;
    coveredCharIds.add(ch.id);
    targets.push({
      key: `sess:${session.id}`,
      kind: "session",
      group: "recent",
      title: session.alias?.trim() || ch.name,
      subtitle: session.lastMessagePreview?.slice(0, 24) || "私聊",
      avatar: session.characterAvatarOverride || ch.avatar,
      sessionId: session.id,
      characterId: ch.id,
      updatedAt: session.updatedAt,
    });
  }

  // 未出现在最近会话中的角色联系人（按当前用户隔离）
  const activeOwnerEntity = actor.ownerUserEntityId;
  const contacts = loadChatContacts();
  for (const contact of contacts) {
    if (coveredCharIds.has(contact.characterId)) continue;
    const ch = charById.get(contact.characterId);
    if (!ch) continue;
    if (!scope.chatAccountId && activeOwnerEntity) {
      const ownerEntity = resolveCharacterOwnerEntity(contact.ownerUserId, contact.characterId);
      if (ownerEntity && ownerEntity !== activeOwnerEntity) continue;
    }
    coveredCharIds.add(ch.id);
    targets.push({
      key: `contact:${ch.id}`,
      kind: "contact",
      group: "contacts",
      title: contact.nickname?.trim() || ch.name,
      subtitle: "好友",
      avatar: ch.avatar,
      characterId: ch.id,
    });
  }

  // 主号模式下可分享给其他用户身份
  if (!scope.chatAccountId) {
    const activeRawUserId = activeOwnerEntity ? extractRawUserId(activeOwnerEntity) : null;
    for (const user of users) {
      if (activeRawUserId && user.id === activeRawUserId) continue;
      if (coveredPeerUserIds.has(user.id)) continue;
      targets.push({
        key: `user:${user.id}`,
        kind: "user",
        group: "users",
        title: user.name || "未命名用户",
        subtitle: "其他用户身份",
        avatar: user.avatarUrl,
        peerUserId: user.id,
      });
    }
  }

  const activeUser = activeOwnerEntity
    ? userById.get(extractRawUserId(activeOwnerEntity) || "")
    : undefined;
  const actorLabel = scope.chatAccountId
    ? `当前小号`
    : (activeUser?.name || "当前用户");

  return {
    actorEntityId: actor.ownerUserEntityId,
    actorLabel,
    targets,
  };
}

export type ShareShopProductResult =
  | { ok: true; sessionId: string; messageId: string; snapshot: ShopProductShareSnapshot }
  | { ok: false; error: string };

/**
 * 将商品卡片安全写入目标聊天会话：
 * - 二次校验身份未切换，防止多用户串发；
 * - 固定商品到 shop:cache（防 LRU 淘汰）；
 * - 写入 mediaType: "shop_product_share" 卡片消息；若有附言则紧随发送一条文本消息；
 * - 派发 chat-messages-updated 通知聊天列表与聊天室实时刷新。
 */
export function shareShopProductToTarget(params: {
  product: ShopProduct;
  selectedSku?: ShopSku | null;
  store?: ShopStore | null;
  target: ShopShareTarget;
  note?: string;
  expectedActorEntityId?: string | null;
}): ShareShopProductResult {
  const actor = getActiveChatActor();
  if (
    params.expectedActorEntityId !== undefined
    && actor.ownerUserEntityId !== params.expectedActorEntityId
  ) {
    return { ok: false, error: "当前聊天身份已切换，请重新打开分享窗口" };
  }

  const scope = loadChatScope();
  const observer = getActiveUserObserver();
  let session: ChatSession | undefined;

  if (params.target.kind === "session" && params.target.sessionId) {
    const allSessions = loadChatSessions();
    const visibleSessions = observer
      ? filterSessionsForObserver(allSessions, observer)
          .filter(entry => entry.decision.level !== "fuzzy")
          .map(entry => entry.session)
      : allSessions;
    session = visibleSessions.find(s => s.id === params.target.sessionId && !s.isSpectator);
    if (!session) {
      return { ok: false, error: "当前身份无权向该会话发送消息" };
    }
  } else if (params.target.kind === "contact" && params.target.characterId) {
    session = createOrGetSession(
      params.target.characterId,
      scope.chatAccountId,
      !scope.chatAccountId && actor.ownerUserEntityId
        ? { ownerUserId: actor.ownerUserEntityId }
        : undefined,
    );
  } else if (params.target.kind === "user" && params.target.peerUserId) {
    if (scope.chatAccountId) {
      return { ok: false, error: "小号模式下不支持直接向用户身份发私聊" };
    }
    session = createOrGetSession(makeUserEntityId(params.target.peerUserId), null, {
      peerKind: "user",
      ownerUserId: actor.ownerUserEntityId,
    });
  }

  if (!session) {
    return { ok: false, error: "未找到有效的分享目标" };
  }

  const resolvedStore = params.store ?? loadShopCache().stores[params.product.storeId] ?? null;
  pinSharedShopProduct(params.product, resolvedStore);
  const snapshot = buildShopProductShareSnapshot(params.product, params.selectedSku, resolvedStore);

  const cardMsg = pushChatMessage({
    sessionId: session.id,
    role: "user",
    content: formatShopProductShareForPrompt(snapshot),
    mediaType: "shop_product_share",
    mediaData: {
      shopProductShare: snapshot,
      label: snapshot.name,
    },
  });

  const cleanNote = (params.note || "").trim();
  if (cleanNote) {
    pushChatMessage({
      sessionId: session.id,
      role: "user",
      content: cleanNote,
    });
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: session.id } }));
  }

  return {
    ok: true,
    sessionId: session.id,
    messageId: cardMsg.id,
    snapshot,
  };
}

/**
 * 供角色在聊天中输出 [分享商品:商品名或ID|可选规格] 时进行本地真实商品校验：
 * 只从真实存在的 shop:cache / 角色购物车 / 角色收藏 / 角色历史订单中匹配；
 * 若本地未找到对应真实商品，返回 null（调用方必须丢弃该卡片且不留空消息气泡）。
 */
export function resolveRealShopProductForCharacterShare(
  queryRaw: string,
  characterId?: string,
  preferredSkuName?: string,
): ShopProductShareSnapshot | null {
  const query = (queryRaw || "").trim();
  if (!query) return null;

  const cache = loadShopCache();
  const normalizedQuery = query.toLowerCase();

  // 1. 优先精确 productId 命中
  const exactById = cache.products[query];
  if (exactById) {
    const sku = findMatchingSku(exactById, preferredSkuName);
    const store = cache.stores[exactById.storeId] ?? null;
    pinSharedShopProduct(exactById, store);
    return buildShopProductShareSnapshot(exactById, sku, store);
  }

  // 2. 在 shop:cache 商品中按名称精确/包含匹配（优先该角色购物车/收藏里的商品）
  const charAccount = characterId ? loadShopAccountData(getCharAccountId(characterId)) : null;
  const charPriorityIds = new Set<string>([
    ...(charAccount?.cart.map(c => c.productId) ?? []),
    ...(charAccount?.favoriteProductIds ?? []),
  ]);

  const allProducts = Object.values(cache.products);
  const scored: Array<{ product: ShopProduct; score: number }> = [];
  for (const prod of allProducts) {
    const nameLower = prod.name.toLowerCase();
    let score = 0;
    if (nameLower === normalizedQuery) score = 100;
    else if (nameLower.includes(normalizedQuery)) score = 70;
    else if (normalizedQuery.length >= 2 && normalizedQuery.includes(nameLower)) score = 55;
    if (score > 0) {
      if (charPriorityIds.has(prod.id)) score += 20;
      scored.push({ product: prod, score });
    }
  }

  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score || (b.product.lastSeenAt || "").localeCompare(a.product.lastSeenAt || ""));
    const best = scored[0].product;
    const sku = findMatchingSku(best, preferredSkuName);
    const store = cache.stores[best.storeId] ?? null;
    pinSharedShopProduct(best, store);
    return buildShopProductShareSnapshot(best, sku, store);
  }

  // 3. 若 shop:cache 已被淘汰，但角色自己的真实订单里买过这件商品，从订单明细无损还原（零 AI 调用）
  if (charAccount) {
    for (const order of charAccount.orders) {
      for (const item of order.items) {
        const titleLower = item.productName.toLowerCase();
        if (
          item.productId === query
          || titleLower === normalizedQuery
          || titleLower.includes(normalizedQuery)
          || (normalizedQuery.length >= 2 && normalizedQuery.includes(titleLower))
        ) {
          const skuName = preferredSkuName?.trim() || item.skuName || "标准款";
          const skuId = item.skuId || "sku_default";
          const reconstructed: ShopProduct = {
            id: item.productId,
            storeId: item.storeId,
            storeName: item.storeName,
            categoryId: item.categoryId || "home",
            name: item.productName,
            basePrice: item.unitPrice,
            skus: [{ id: skuId, name: skuName, priceDelta: 0, stock: 99 }],
            baseSales: 100,
            heat: 3,
            createdDate: (order.createdAt || new Date().toISOString()).slice(0, 10),
            rating: 4.8,
            summary: `来自「${item.storeName}」的已购商品`,
            tags: [],
            shipFromCityId: item.shipFromCityId,
            shipFromCityName: item.shipFromCityName,
            icon: item.icon || "🛍️",
            toneIdx: item.toneIdx ?? 0,
            lastSeenAt: new Date().toISOString(),
          };
          pinSharedShopProduct(reconstructed, cache.stores[item.storeId] ?? null);
          return buildShopProductShareSnapshot(reconstructed, reconstructed.skus[0], cache.stores[item.storeId] ?? null);
        }
      }
    }
  }

  return null;
}

function findMatchingSku(product: ShopProduct, preferredSkuName?: string): ShopSku | undefined {
  const target = (preferredSkuName || "").trim().toLowerCase();
  if (!target) return product.skus[0];
  return (
    product.skus.find(s => s.id.toLowerCase() === target || s.name.toLowerCase() === target)
    ?? product.skus.find(s => s.name.toLowerCase().includes(target) || target.includes(s.name.toLowerCase()))
    ?? product.skus[0]
  );
}
