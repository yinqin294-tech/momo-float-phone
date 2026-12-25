import { getCharAccountId } from "./account-types";
import { loadCharacters } from "./character-storage";
import { getCharacterWorldGroup } from "./character-world-storage";
import { loadAllFacingAtlases, loadFacingAtlases, mapCharacterResidence } from "./facing-map-storage";
import { loadCharacterLifeState } from "./life-engine-storage";
import { getActiveShopSale } from "./shop-promo-engine";
import { loadShopAccountData } from "./shop-storage";
import { subscribeWorldEvents } from "./world-event-bus";
import { resolveEffectiveSuddenEventConfig } from "./sudden-event-engine";
import { deriveCharacterLocationFromSchedule } from "./world-timeline-query";

let shopBridgeInitialized = false;
let unsubscribeShopBus: (() => void) | null = null;
const lastShopSyncAtByChar = new Map<string, number>();
const SHOP_SYNC_COOLDOWN_MS = 2 * 60_000;

/**
 * 阶段 E 规则 1：下单必须发生在日程有空档的时间。
 * - 若角色未开启生活系统，默认按非深夜时段放行；
 * - 若开启生活系统，读唯一时间线 `deriveCharacterLocationFromSchedule(characterId, now)`：
 *   处于睡觉、移动中、工作/忙碌或不可触达状态时返回 false，仅在日程空档（available）放行。
 */
export function isCharacterScheduleFreeForShopping(
  characterId: string,
  now = new Date(),
): boolean {
  const life = loadCharacterLifeState(characterId);
  if (!life.enabled) {
    const h = now.getHours();
    return h >= 8 && h < 23;
  }

  const derived = deriveCharacterLocationFromSchedule(characterId, now);
  if (derived.status === "unknown") {
    // 暂无当前日程块时，仅在非深夜允许空档下单
    const h = now.getHours();
    return h >= 8 && h < 23;
  }
  if (derived.status === "moving") return false;
  if (derived.activityState === "sleeping" || derived.activityState === "working") return false;
  if (derived.availability && derived.availability !== "available") return false;
  return true;
}

function hasShopLandmarkInCharacterMap(characterId: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const worldId = mapCharacterResidence(characterId) ?? getCharacterWorldGroup(characterId)?.id ?? characterId;
    const atlases = loadFacingAtlases(worldId);
    const pool = atlases.length > 0 ? atlases : loadAllFacingAtlases();
    for (const atlas of pool) {
      if (atlas.isForeign) continue;
      const root = atlas.pages[0];
      if (!root) continue;
      const shopPlace = root.places.find(p => p.category === "shop" || /商场|百货|购物|商业街|市集|超市/.test(p.name));
      if (shopPlace) return shopPlace.name;
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * 阶段 E 规则 2 & 3：为下一次滚动日程提供购物与快递参考素材（绝不强行改写已生成日程）：
 * - 待取快递（放驿站/门卫/代收）→ 催生「取快递」素材；
 * - 大促期（shop-promo-engine）→ 催生「囤货」或逛街素材；
 * - 休闲时段且地图有商圈/商场节点 → 可自然安排「逛街 / 去商场」。
 */
export function collectShoppingScheduleHintsForCharacter(
  characterId: string,
  now = new Date(),
): string[] {
  const hints: string[] = [];
  const charAcctId = getCharAccountId(characterId);

  try {
    const shopData = loadShopAccountData(charAcctId);
    const awaiting = shopData.orders.filter(
      o => o.status === "awaiting_pickup" && (o.recipientCharacterId === characterId || o.buyerAccountId === charAcctId),
    );
    if (awaiting.length > 0) {
      const first = awaiting[0];
      const itemTitle = first.isGift && first.giftMystery
        ? "快递包裹"
        : (first.items[0]?.productName?.slice(0, 10) || "快递");
      const holder = first.pickupHolder ? `（${first.pickupHolder}）` : "";
      hints.push(`有 ${awaiting.length} 个待取快递「${itemTitle}」${holder}，可在空档安排「取快递」`);
    }

    const activeSale = getActiveShopSale(now);
    if (activeSale) {
      hints.push(`正值「${activeSale.name}」大促期，可在空档安排「大促囤货」或线上网购下单`);
    }

    const hour = now.getHours();
    const isLeisureHour = (hour >= 10 && hour <= 11) || (hour >= 15 && hour <= 20);
    if (isLeisureHour && hints.length < 2) {
      const mallName = hasShopLandmarkInCharacterMap(characterId);
      if (mallName) {
        hints.push(`休闲时段可按心情安排去「${mallName}」逛街购物`);
      }
    }
  } catch {
    // ignore
  }

  return hints.slice(0, 3);
}

/**
 * 阶段 E：通过世界事件总线解耦订阅购物相关事件（不与日程引擎直接互相循环调用）。
 * 当角色新生成购物/逛街/取快递类日程事件时，节流触发一次角色购物惰性结算。
 */
export function initWorldShopBridge(): () => void {
  if (shopBridgeInitialized) return () => {};
  shopBridgeInitialized = true;

  unsubscribeShopBus = subscribeWorldEvents(event => {
    if (event.source !== "schedule" || !event.actorId) return;
    // 跳过自身产出的网购/取快递世界事件，防止回环触发
    if (event.type === "online_shopping" || event.type === "parcel_pickup" || event.type === "parcel_arrived") return;
    const text = `${event.type} ${event.summary}`;
    // 仅明确线上网购/快递下单或取快递事件才触发购物同步，避免线下逛街/日常含「买」字动作反复触发
    if (/(?:外卖|美团|饿了么|点餐|打车|叫车|订票|购票|订酒店)/.test(text)) return;
    if (!/(?:网购|网上买|网上购|线上买|线上购|线上采购|线上补货|网上下单|线上下单|快递下单|商城下单|下单买|下单购|淘宝|天猫|京东|拼多多|得物|星选商城|网店|大促囤货|取快递|拿快递|收快递|去驿站|取包裹|领快递)/.test(text)) return;

    const charId = event.actorId;
    // 突发事件触发购物开关：关闭后突发事件不自动联动购物下单
    if (event.type.startsWith("sudden_") || event.type === "sudden_event") {
      const suddenCfg = resolveEffectiveSuddenEventConfig(charId);
      if (!suddenCfg.allowShoppingTrigger) return;
    }
    const nowMs = Date.now();
    const prevMs = lastShopSyncAtByChar.get(charId) ?? 0;
    if (nowMs - prevMs < SHOP_SYNC_COOLDOWN_MS) return;

    const exists = loadCharacters().some(c => c.id === charId);
    if (!exists) return;
    lastShopSyncAtByChar.set(charId, nowMs);

    void import("./shop-char-life-engine")
      .then(mod => mod.settleCharShoppingLifeLazily(charId, new Date()))
      .catch(() => {});
  });

  return () => {
    shopBridgeInitialized = false;
    unsubscribeShopBus?.();
    unsubscribeShopBus = null;
  };
}
