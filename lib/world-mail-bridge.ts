// lib/world-mail-bridge.ts
// 邮箱系统全局事件桥（纯代码、零 Token）：
// 1. 订阅金融事件（finance-domain-event）→ 投递动账/异动/借条邮件；
// 2. 订阅世界事件总线（world-events）→ 投递世界金融大事件简报；
// 3. 订阅购物事件（shop-domain-event）→ 投递 VIP 店铺专属活动邮件 + 角色查手机 VIP 商家活动短信；
// 4. 提供手动/打开邮箱时的惰性同步入口 syncAllSystemMailsForActiveUser。

import { resolveEffectiveUserAccountId } from "./account-storage";
import { getCharAccountId, parseAccountId } from "./account-types";
import { loadCharacters } from "./character-storage";
import { FINANCE_EVENT_DISPATCH } from "./finance-storage";
import { SHOP_DOMAIN_EVENT } from "./shop-storage";
import { loadRecentWorldEvents, subscribeWorldEvents } from "./world-event-bus";
import { makeCharEntityId, makeUserEntityId } from "./entity-id";
import { resolveActiveUserMailAccountId } from "./mail-storage";
import {
  pushFinanceTransactionMail,
  pushWorldFinanceBriefMail,
  syncFinanceAutoMailsForAccount,
  syncShopVipPromoForAccount,
} from "./mail-system-templates";

let mailBridgeInitialized = false;
let unsubWorldEvents: (() => void) | null = null;
let lastFullSyncAt = 0;

function toMailOwnerFromStorageAccountId(accountId?: string): string {
  if (!accountId) return resolveActiveUserMailAccountId();
  const parsed = parseAccountId(accountId);
  if (parsed.kind === "character" && parsed.characterId) {
    return makeCharEntityId(parsed.characterId);
  }
  if (parsed.kind === "user" && parsed.userId) {
    return makeUserEntityId(parsed.userId);
  }
  return resolveActiveUserMailAccountId();
}

/**
 * 为当前操作用户 + 角色们执行一次纯代码零 Token 的系统邮件巡检：
 * - 当前用户的金融持仓异动、月度银行卡/副卡对账单、借条到期提醒、世界金融简报、购物 VIP 活动邮件；
 * - 同世界角色的购物 VIP 活动邮件 + 查手机 VIP 商家活动短信同步。
 */
export async function syncAllSystemMailsForActiveUser(options?: { force?: boolean }): Promise<number> {
  if (typeof window === "undefined") return 0;
  const nowMs = Date.now();
  if (!options?.force && nowMs - lastFullSyncAt < 30_000) return 0;
  lastFullSyncAt = nowMs;

  let total = 0;
  const now = new Date(nowMs);
  const userMailAccountId = resolveActiveUserMailAccountId();
  const userStorageAccountId = resolveEffectiveUserAccountId(userMailAccountId);

  try {
    total += await syncFinanceAutoMailsForAccount(userMailAccountId, userStorageAccountId, now);
  } catch (err) {
    console.warn("[WorldMailBridge] finance auto mail sync failed:", err);
  }

  try {
    total += await syncShopVipPromoForAccount(userMailAccountId, userStorageAccountId, now);
  } catch (err) {
    console.warn("[WorldMailBridge] user shop vip mail sync failed:", err);
  }

  // 近期世界金融大事件补投递（纯代码，有 dedupKey 防重）
  try {
    const recentEvents = loadRecentWorldEvents(15);
    for (const ev of recentEvents) {
      if (ev.impact && (ev.impact.company || ev.impact.industry || ev.impact.direction !== "neutral")) {
        const ok = await pushWorldFinanceBriefMail(userMailAccountId, ev);
        if (ok) total += 1;
      }
    }
  } catch {
    // ignore
  }

  // 角色侧 VIP 店铺巡检（纯代码零 Token：同步投递至角色邮箱 + 查手机「信息」APP）
  try {
    for (const ch of loadCharacters().slice(0, 20)) {
      const charMailId = makeCharEntityId(ch.id);
      const charStorageId = getCharAccountId(ch.id);
      total += await syncShopVipPromoForAccount(charMailId, charStorageId, now);
    }
  } catch {
    // ignore
  }

  return total;
}

/** 挂载全局事件桥（在 WorldTimelineScheduler 启动时挂载一次） */
export function initWorldMailBridge(): () => void {
  if (typeof window === "undefined") return () => {};
  if (mailBridgeInitialized) return () => {};
  mailBridgeInitialized = true;

  // 1. 订阅世界事件总线 → 世界金融大事件简报
  unsubWorldEvents = subscribeWorldEvents(event => {
    if (!event.impact) return;
    const ownerId = resolveActiveUserMailAccountId();
    void pushWorldFinanceBriefMail(ownerId, event).catch(() => {});
  });

  // 2. 订阅金融领域事件 → 银行卡/副卡/合约/异动推送
  const onFinanceDomainEvent = (evt: Event) => {
    const detail = (evt as CustomEvent<{ kind?: string; accountId?: string; summary?: string; extra?: Record<string, unknown> }>).detail;
    if (!detail?.kind || !detail.summary) return;
    const targetMailOwner = toMailOwnerFromStorageAccountId(detail.accountId);
    if (["card_transfer", "subcard_audit", "contract", "overdue"].includes(detail.kind)) {
      void pushFinanceTransactionMail({
        ownerAccountId: targetMailOwner,
        eventKind: detail.kind,
        summary: detail.summary,
        extra: detail.extra,
      }).catch(() => {});
    }
    if (detail.kind === "price") {
      const storageId = detail.accountId || resolveEffectiveUserAccountId(targetMailOwner);
      void syncFinanceAutoMailsForAccount(targetMailOwner, storageId).catch(() => {});
    }
  };

  // 3. 订阅购物领域事件 → 新入 VIP 或大促开启时立即推送 VIP 专属活动邮件（与角色查手机短信）
  const onShopDomainEvent = (evt: Event) => {
    const detail = (evt as CustomEvent<{ kind?: string; accountId?: string; summary?: string; extra?: Record<string, unknown> }>).detail;
    if (!detail?.kind) return;
    if (detail.kind === "sale") {
      const targetMailOwner = toMailOwnerFromStorageAccountId(detail.accountId);
      const storageId = detail.accountId || resolveEffectiveUserAccountId(targetMailOwner);
      const forceStoreId =
        detail.extra?.kind === "vip_joined" && typeof detail.extra.storeId === "string"
          ? detail.extra.storeId
          : undefined;
      void syncShopVipPromoForAccount(targetMailOwner, storageId, new Date(), { forceStoreId }).catch(() => {});
    }
  };

  window.addEventListener(FINANCE_EVENT_DISPATCH, onFinanceDomainEvent);
  window.addEventListener(SHOP_DOMAIN_EVENT, onShopDomainEvent);

  // 启动后延迟 6 秒做一次零 Token 巡检，避开首屏渲染峰值
  const bootTimer = setTimeout(() => {
    void syncAllSystemMailsForActiveUser().catch(() => {});
  }, 6000);

  return () => {
    mailBridgeInitialized = false;
    clearTimeout(bootTimer);
    unsubWorldEvents?.();
    unsubWorldEvents = null;
    window.removeEventListener(FINANCE_EVENT_DISPATCH, onFinanceDomainEvent);
    window.removeEventListener(SHOP_DOMAIN_EVENT, onShopDomainEvent);
  };
}
