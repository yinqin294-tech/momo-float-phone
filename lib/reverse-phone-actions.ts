import type { Character } from "./character-types";
import { loadChatMessages, loadChatSessions, pushChatMessage, saveChatSessions, type ChatMessage, type ChatSession } from "./chat-storage";
import { chatDb } from "./chat-db";
import { getCharacterWorldGroup } from "./character-world-storage";
import { loadCharacters } from "./character-storage";
import { kvGet, kvKeysWithPrefix, kvUpdatePersisted } from "./kv-db";
import { loadShoppingState, SHOPPING_STATE_UPDATED_EVENT } from "./shopping-storage";
import type { ShoppingOrder, ShoppingState } from "./shopping-types";
import { loadShopAccountData, loadShopCache, makeCityId, saveShopAccountData } from "./shop-storage";
import { ensureShopCityRegistered } from "./shop-geo-engine";
import {
  buildOrderLogisticsPlan,
  ensureShopAddresses,
  getVisibleLogisticsNodes,
  ORDER_STATUS_LABELS,
  reconcileShopOrdersLazily,
} from "./shop-order-engine";
import { ensureAccountInitialized } from "./account-profile-engine";
import { pay, settleAccountLazily } from "./account-settlement";
import { emitAccountNotice, formatCnyInt, getDefaultBoundUserIdForAccountAlias, resolveEffectiveUserAccountId, toPositiveInt } from "./account-storage";
import { sendTransfer } from "./account-transactions";
import { getCharAccountId, USER_ACCOUNT_ID } from "./account-types";
import { settleFinanceLazily } from "./finance-bank-engine";
import { getBankCardDisplayName, isPrivateStashCard, loadFinanceGlobalSettings } from "./finance-storage";
import {
  ensureMailAccountProfile,
  loadMailThreadById,
  loadMailThreadMessages,
  loadVisibleMailThreadsForUser,
  sendMailBetweenAccounts,
} from "./mail-storage";
import type {
  MailCategory,
  MailFolder,
  MailMessage,
  MailOriginKind,
  MailParticipant,
  MailProxyMeta,
  MailThread,
} from "./mail-types";
import { resolveSessionOwnership } from "./data-access";
import { dedupeEntityIds, makeCharEntityId, makeUserEntityId } from "./entity-id";
import type { ShopOrder, ShopOrderItem } from "./shop-types";
import { buildShoppingShippingTimeline } from "./shopping-payment-request";
import { assertReverseScope, readReverseJson, resolveReversePermissions, REVERSE_PREFIX } from "./reverse-phone-storage";
import type { ReverseScope } from "./reverse-phone-types";

export type ReverseShoppingCartViewItem = {
  id: string;
  title: string;
  subtitle: string;
  detail: string;
  priceLabel: string;
  quantityLabel: string;
  merchantLabel: string;
  previewIcon?: string;
  tagLabel: string;
  tone: "ivory";
};

export type ReverseShoppingOrderViewItem = {
  id: string;
  statusLabel: string;
  timeLabel: string;
  totalLabel: string;
  merchantLabel: string;
  summary: string;
  note: string;
  items: ReverseShoppingCartViewItem[];
  shippingTimeline: unknown[];
};

export type ReverseShoppingFavoriteViewItem = {
  id: string;
  title: string;
  priceLabel: string;
  merchantLabel: string;
};

export type ReverseShoppingView = {
  source: "v2" | "legacy";
  shopAccountId: string;
  cartItems: ReverseShoppingCartViewItem[];
  orders: ReverseShoppingOrderViewItem[];
  favorites: ReverseShoppingFavoriteViewItem[];
};

export type ReverseSanitizedBankCard = {
  id: string;
  bankName: string;
  cardLabel: string;
  alias?: string;
  purpose?: string;
  tail4: string;
  demandBalance: number;
  isPrimary?: boolean;
};

export type ReverseUserFinanceSummary = {
  userAccountId: string;
  cash: number;
  visibleDemandTotal: number;
  termTotal: number;
  visibleCards: ReverseSanitizedBankCard[];
  activeTerms: Array<{
    note: string;
    principal: number;
    annualRate: number;
    startDate: string;
    endDate: string;
  }>;
  recentLedger: Array<{
    time: string;
    dir: "in" | "out";
    amount: number;
    category: string;
    note: string;
  }>;
};

export type ReverseCharacterFundsSummary = {
  charAccountId: string;
  walletCash: number;
  normalCards: ReverseSanitizedBankCard[];
  normalDemandTotal: number;
  largeTransferThreshold: number;
  totalSpendable: number;
};

/** 将反查手机的被查用户作用域解析为真实账本/购物/金融账户 ID（严格隔离多用户）。 */
export function resolveReverseUserAccountId(scope: ReverseScope): string {
  return resolveEffectiveUserAccountId(scope.identityId) || USER_ACCOUNT_ID;
}

/** 将反查手机的被查用户作用域解析为邮箱规范账户 ID（`user:<id>`，与 resolveReverseUserAccountId 保持严格一致的多用户隔离）。 */
export function resolveReverseUserMailAccountId(scope: ReverseScope): string {
  const cleanIdentity = scope.identityId?.trim();
  if (cleanIdentity) return makeUserEntityId(cleanIdentity);
  const effective = resolveReverseUserAccountId(scope);
  if (effective.startsWith("user:")) return effective;
  const locked = getDefaultBoundUserIdForAccountAlias();
  if (locked) return makeUserEntityId(locked);
  return "user:default";
}

export type ReverseMailMessageView = {
  id: string;
  fromName: string;
  fromAddress: string;
  fromEntityId?: string;
  toNames: string[];
  body: string;
  createdAt: string;
  isDraft?: boolean;
  proxyActorName?: string;
  proxyMode?: "user_as_char" | "char_as_user";
};

export type ReverseMailThreadSummary = {
  id: string;
  conversationKey: string;
  folder: MailFolder;
  category: MailCategory;
  subject: string;
  counterpartyName: string;
  counterpartyAddress: string;
  counterpartyEntityId?: string;
  snippet: string;
  updatedAt: string;
  unreadCount: number;
  messageCount: number;
  hasProxyMessage: boolean;
  isBlacklistReachout: boolean;
  canReply: boolean;
  recentMessages: ReverseMailMessageView[];
};

export type ReverseUserMailSummary = {
  userAccountId: string;
  mailAccountId: string;
  address: string;
  displayName: string;
  threads: ReverseMailThreadSummary[];
};

export type ReverseMailProxyReplyResult = {
  ok: boolean;
  alreadyExecuted?: boolean;
  error?: string;
  threadId: string;
  subject: string;
  recipientName: string;
  recipientAddress: string;
  body: string;
  deliveredToCharacter: boolean;
  summaryText: string;
};

const REVERSE_MAIL_EXCLUDED_ORIGINS = new Set<MailOriginKind>([
  "finance_stock",
  "finance_bill",
  "finance_iou",
  "world_finance",
  "shop_vip",
]);

function isSystemNoiseMailMessage(msg: MailMessage): boolean {
  if (msg.proxyMeta) return false;
  if (msg.isSystemTemplate) return true;
  if (msg.from.entityId?.startsWith("sys:")) return true;
  if (msg.originKind && REVERSE_MAIL_EXCLUDED_ORIGINS.has(msg.originKind)) return true;
  return false;
}

function resolveMailCounterparty(
  thread: MailThread,
  messages: MailMessage[],
  ownerAccountId: string,
): MailParticipant | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.from.entityId && m.from.entityId !== ownerAccountId && !m.from.entityId.startsWith("sys:")) {
      return m.from;
    }
    const target = m.to.find(t => t.entityId !== ownerAccountId && !t.entityId?.startsWith("sys:"));
    if (target) return target;
  }
  const fallback = thread.participants.find(
    p => p.entityId !== ownerAccountId && !p.entityId?.startsWith("sys:"),
  );
  return fallback ?? null;
}

/**
 * 读取被查用户在反查视角下允许查看的近期关键邮件摘要：
 * - 严格按 resolveReverseUserAccountId / resolveReverseUserMailAccountId 多用户隔离；
 * - 仅保留具备剧情价值的真实往来邮件（自动过滤垃圾箱、拦截箱、纯系统账单、股票提醒与 VIP 推广）。
 */
export async function loadReverseUserMailSummaryForScope(
  scope: ReverseScope,
): Promise<ReverseUserMailSummary> {
  const userAccountId = resolveReverseUserAccountId(scope);
  const mailAccountId = resolveReverseUserMailAccountId(scope);
  const profile = ensureMailAccountProfile(mailAccountId, scope.userName);
  const rawThreads = await loadVisibleMailThreadsForUser(mailAccountId, { folder: "all" });

  const candidateThreads = rawThreads
    .filter(
      thread =>
        thread.ownerAccountId === mailAccountId &&
        (!thread.ownerUserId || thread.ownerUserId === mailAccountId) &&
        thread.folder !== "trash" &&
        thread.folder !== "spam_blocked" &&
        !thread.isSystemOnly,
    )
    .slice(0, 24);

  const threads: ReverseMailThreadSummary[] = [];
  for (const thread of candidateThreads) {
    if (threads.length >= 12) break;
    const msgs = await loadMailThreadMessages(thread.id);
    if (msgs.length === 0) continue;
    const meaningful = msgs.filter(m => !isSystemNoiseMailMessage(m));
    if (meaningful.length === 0) continue;
    if (thread.category === "promotions" && !thread.hasProxyMessage && !thread.isBlacklistReachout) {
      continue;
    }
    const counterparty = resolveMailCounterparty(thread, meaningful, mailAccountId);
    if (!counterparty) continue;

    const recentMessages: ReverseMailMessageView[] = meaningful.slice(-4).map(m => ({
      id: m.id,
      fromName: m.from.name,
      fromAddress: m.from.address,
      ...(m.from.entityId ? { fromEntityId: m.from.entityId } : {}),
      toNames: m.to.map(t => t.name),
      body: m.body.slice(0, 600),
      createdAt: m.createdAt,
      ...(m.isDraft ? { isDraft: true } : {}),
      ...(m.proxyMeta
        ? {
            proxyActorName: m.proxyMeta.actualActorName,
            proxyMode: m.proxyMeta.mode,
          }
        : {}),
    }));

    const hasNonDraft = meaningful.some(m => !m.isDraft);
    threads.push({
      id: thread.id,
      conversationKey: thread.conversationKey,
      folder: thread.folder,
      category: thread.category,
      subject: thread.subject,
      counterpartyName: counterparty.name,
      counterpartyAddress: counterparty.address,
      ...(counterparty.entityId ? { counterpartyEntityId: counterparty.entityId } : {}),
      snippet: thread.snippet,
      updatedAt: thread.updatedAt,
      unreadCount: thread.unreadCount,
      messageCount: meaningful.length,
      hasProxyMessage: thread.hasProxyMessage,
      isBlacklistReachout: Boolean(thread.isBlacklistReachout),
      canReply: hasNonDraft && thread.folder !== "drafts",
      recentMessages,
    });
  }

  return {
    userAccountId,
    mailAccountId,
    address: profile.address,
    displayName: profile.displayName,
    threads,
  };
}

/**
 * 反查手机执行角色代替用户回复邮件：
 * - 严格校验作用域、权限、线索归属与幂等 operationId；
 * - 真实写入被查用户邮箱的对应 Thread（同步体现在「已发送」与线索中），携带 proxyMeta: { mode: "char_as_user", actualActorEntityId: "char:<id>" }；
 * - 若收件人为同世界真实角色，自动双写投递至对方收件箱，并自动触发邮箱记忆投影（recordMailMemoryProjection）。
 */
export async function executeReverseMailProxyReply(params: {
  character: Character;
  scope: ReverseScope;
  threadId: string;
  body: string;
  subject?: string;
  operationId: string;
  enforcePermission?: boolean;
  background?: boolean;
}): Promise<ReverseMailProxyReplyResult> {
  assertReverseScope(params.scope, { background: params.background, characterId: params.character.id });
  const fail = (error: string): ReverseMailProxyReplyResult => ({
    ok: false,
    error,
    threadId: params.threadId,
    subject: params.subject || "",
    recipientName: "",
    recipientAddress: "",
    body: "",
    deliveredToCharacter: false,
    summaryText: error,
  });

  if (params.enforcePermission !== false) {
    const perms = resolveReversePermissions(params.character.id, params.scope);
    if (perms.modes.mail !== "open") return fail("邮箱当前未开放查看权限。");
    if (!perms.mail.reply) return fail("代回复邮件权限已关闭。");
  }

  const mailAccountId = resolveReverseUserMailAccountId(params.scope);
  const thread = await loadMailThreadById(params.threadId);
  if (
    !thread ||
    thread.ownerAccountId !== mailAccountId ||
    (thread.ownerUserId && thread.ownerUserId !== mailAccountId) ||
    thread.folder === "trash" ||
    thread.folder === "spam_blocked" ||
    thread.isSystemOnly
  ) {
    return fail("目标邮件线索不存在或不可回复。");
  }

  const messages = await loadMailThreadMessages(thread.id);
  const existing = messages.find(m => m.proxyMeta?.operationId === params.operationId);
  if (existing) {
    const rec = existing.to[0];
    return {
      ok: true,
      alreadyExecuted: true,
      threadId: thread.id,
      subject: existing.subject,
      recipientName: rec?.name || "对方",
      recipientAddress: rec?.address || "",
      body: existing.body,
      deliveredToCharacter: Boolean(rec?.entityId?.startsWith("char:")),
      summaryText: `我代替${params.scope.userName}给${rec?.name || "对方"}回复了邮件《${existing.subject}》`,
    };
  }

  const cleanBody = String(params.body || "").trim().slice(0, 4000);
  if (!cleanBody) return fail("代回邮件正文不能为空。");

  const counterparty = resolveMailCounterparty(thread, messages, mailAccountId);
  if (!counterparty) return fail("无法识别可回复的收件对象。");

  const replySubject = (
    params.subject?.trim() ||
    (thread.subject.startsWith("Re:") ? thread.subject : `Re: ${thread.subject}`)
  ).slice(0, 120);

  const proxyMeta: MailProxyMeta = {
    mode: "char_as_user",
    actualActorEntityId: makeCharEntityId(params.character.id),
    actualActorName: params.character.name,
    operationId: params.operationId,
  };

  const res = await sendMailBetweenAccounts({
    senderAccountId: mailAccountId,
    to: [counterparty],
    subject: replySubject,
    body: cleanBody,
    conversationKey: thread.conversationKey,
    category: thread.category,
    originKind: thread.isBlacklistReachout ? "blacklist_reachout" : "normal",
    proxyMeta,
    ownerUserId: mailAccountId,
  });

  const deliveredToCharacter = res.recipientDeliveries.some(d => d.ownerAccountId.startsWith("char:"));
  return {
    ok: true,
    threadId: res.senderThread.id,
    subject: replySubject,
    recipientName: counterparty.name,
    recipientAddress: counterparty.address,
    body: cleanBody,
    deliveredToCharacter,
    summaryText: `我代替${params.scope.userName}给${counterparty.name}回复了邮件《${replySubject}》`,
  };
}

/** 读取被查用户在反查视角下允许暴露的财务摘要：严格隐藏未解锁私房卡，绝不暴露密码或完整卡号。 */
export function loadReverseUserFinanceSummaryForScope(scope: ReverseScope): ReverseUserFinanceSummary {
  const userAccountId = resolveReverseUserAccountId(scope);
  ensureAccountInitialized(userAccountId, scope.userName);
  const hot = settleAccountLazily(userAccountId);
  const fin = settleFinanceLazily(userAccountId);
  const visibleCards: ReverseSanitizedBankCard[] = fin.bankCards
    .filter(card => !isPrivateStashCard(card) || Boolean(card.discovered))
    .map(card => ({
      id: card.id,
      bankName: card.bankName,
      cardLabel: card.cardLabel,
      ...(card.alias ? { alias: card.alias } : {}),
      ...(card.purpose ? { purpose: card.purpose } : {}),
      tail4: card.cardNumber.slice(-4),
      demandBalance: Math.max(0, Math.round(card.demandBalance || 0)),
      isPrimary: card.isPrimary,
    }));
  const visibleDemandTotal = visibleCards.reduce((sum, card) => sum + card.demandBalance, 0);
  const activeTerms = fin.contracts
    .filter(ct => ct.kind === "term" && ct.status === "active")
    .map(ct => ({
      note: ct.note || "定期存单",
      principal: Math.max(0, Math.round(ct.remainingPrincipal || ct.principal || 0)),
      annualRate: ct.annualRate,
      startDate: ct.startDate,
      endDate: ct.endDate,
    }));
  const termTotal = activeTerms.reduce((sum, ct) => sum + ct.principal, 0);
  const recentLedger = hot.ledger.slice(0, 12).map(entry => ({
    time: entry.t.slice(0, 16).replace("T", " "),
    dir: entry.d,
    amount: entry.a,
    category: entry.c,
    note: entry.n,
  }));
  return {
    userAccountId,
    cash: hot.cash,
    visibleDemandTotal,
    termTotal,
    visibleCards,
    activeTerms,
    recentLedger,
  };
}

/** 读取角色名下真实可用资金（钱包现金 + 普通银行卡活期，不含受保护私房卡）。 */
export function loadReverseCharacterFundsSummary(characterId: string, characterName?: string): ReverseCharacterFundsSummary {
  const charAccountId = getCharAccountId(characterId);
  const resolvedName = characterName || loadCharacters().find(c => c.id === characterId)?.name || "角色";
  ensureAccountInitialized(charAccountId, resolvedName);
  const hot = settleAccountLazily(charAccountId);
  const fin = settleFinanceLazily(charAccountId);
  const normalCards: ReverseSanitizedBankCard[] = fin.bankCards
    .filter(card => !isPrivateStashCard(card))
    .map(card => ({
      id: card.id,
      bankName: card.bankName,
      cardLabel: card.cardLabel,
      ...(card.alias ? { alias: card.alias } : {}),
      ...(card.purpose ? { purpose: card.purpose } : {}),
      tail4: card.cardNumber.slice(-4),
      demandBalance: Math.max(0, Math.round(card.demandBalance || 0)),
      isPrimary: card.isPrimary,
    }));
  const normalDemandTotal = normalCards.reduce((sum, card) => sum + card.demandBalance, 0);
  const largeTransferThreshold = loadFinanceGlobalSettings().largeTransferThreshold || 5000;
  return {
    charAccountId,
    walletCash: Math.max(0, Math.round(hot.cash || 0)),
    normalCards,
    normalDemandTotal,
    largeTransferThreshold,
    totalSpendable: Math.max(0, Math.round(hot.cash || 0)) + normalDemandTotal,
  };
}

/** 按被查会话里的用户（scope.identityId）读取购物页数据，不依赖当前全局操作用户。 */
export function loadReverseShoppingViewForScope(scope: ReverseScope): ReverseShoppingView {
  const shopAccountId = resolveReverseUserAccountId(scope);
  // 读取订单前先惰性推进物流并自愈存量卡死订单
  reconcileShopOrdersLazily(shopAccountId);
  const newShop = loadShopAccountData(shopAccountId);
  const shopCache = loadShopCache();
  const favorites: ReverseShoppingFavoriteViewItem[] = newShop.favoriteProductIds
    .map(id => shopCache.products[id])
    .filter((prod): prod is NonNullable<typeof prod> => Boolean(prod))
    .slice(0, 20)
    .map(prod => ({
      id: prod.id,
      title: prod.name,
      priceLabel: `¥${prod.basePrice}`,
      merchantLabel: prod.storeName,
    }));
  if (newShop.cart.length > 0 || newShop.orders.length > 0 || favorites.length > 0) {
    return {
      source: "v2",
      shopAccountId,
      cartItems: newShop.cart.map(ci => ({
        id: ci.key,
        title: ci.productName,
        subtitle: ci.skuName,
        detail: `${ci.storeName} · ${ci.shipFromCityName}`,
        priceLabel: `¥${ci.currentUnitPrice}`,
        quantityLabel: `x ${ci.quantity}`,
        merchantLabel: ci.storeName,
        previewIcon: ci.icon || "🛍️",
        tagLabel: "购物车",
        tone: "ivory",
      })),
      orders: newShop.orders.map(ord => ({
        id: ord.id,
        statusLabel: ORDER_STATUS_LABELS[ord.status] || ord.status,
        timeLabel: ord.createdAt.slice(0, 16).replace("T", " "),
        totalLabel: `¥${ord.paidAmount}`,
        merchantLabel: ord.storeName,
        summary: ord.items.map(i => `${i.productName} x${i.quantity}`).join("、"),
        note: ord.giftNote || "",
        items: ord.items.map(i => ({
          id: `${i.productId}:${i.skuId}`,
          title: i.productName,
          subtitle: i.skuName,
          detail: `${i.storeName} · ${i.skuName}`,
          priceLabel: `¥${i.unitPrice}`,
          quantityLabel: `x ${i.quantity}`,
          merchantLabel: i.storeName,
          previewIcon: i.icon || "📦",
          tagLabel: "订单",
          tone: "ivory",
        })),
        shippingTimeline: getVisibleLogisticsNodes(ord),
      })),
      favorites,
    };
  }
  if (shopAccountId === USER_ACCOUNT_ID) {
    const legacy = loadShoppingState();
    return {
      source: "legacy",
      shopAccountId,
      cartItems: legacy.cartItems.map(item => ({
        id: item.id,
        title: item.title,
        subtitle: item.subtitle || "",
        detail: item.detail || "",
        priceLabel: item.priceLabel,
        quantityLabel: item.quantityLabel,
        merchantLabel: item.merchantLabel || "",
        previewIcon: item.previewIcon,
        tagLabel: item.tagLabel || "购物车",
        tone: "ivory",
      })),
      orders: legacy.orders.map(ord => ({
        id: ord.id,
        statusLabel: ord.statusLabel,
        timeLabel: ord.timeLabel,
        totalLabel: ord.totalLabel,
        merchantLabel: ord.merchantLabel,
        summary: ord.summary,
        note: ord.note || "",
        items: ord.items.map(item => ({
          id: item.id,
          title: item.title,
          subtitle: item.subtitle || "",
          detail: item.detail || "",
          priceLabel: item.priceLabel,
          quantityLabel: item.quantityLabel,
          merchantLabel: item.merchantLabel || "",
          previewIcon: item.previewIcon,
          tagLabel: item.tagLabel || "订单",
          tone: "ivory",
        })),
        shippingTimeline: ord.shippingTimeline ?? [],
      })),
      favorites: [],
    };
  }
  return { source: "v2", shopAccountId, cartItems: [], orders: [], favorites: [] };
}

export function reverseMoney(value: unknown): number {
  const text = String(value ?? "").replace(/[,\s¥￥$元]/g, "");
  if (!/^[+-]?\d+(?:\.\d+)?(?:万|亿)?$/.test(text)) return 0;
  const factor = text.endsWith("亿") ? 1e8 : text.endsWith("万") ? 1e4 : 1;
  const result = Math.round(parseFloat(text) * factor * 100) / 100;
  return Number.isFinite(result) && result >= 0 ? result : 0;
}
const cents = (amount: number) => Math.round(amount * 100);
export async function reverseCharacterFunds(characterId: string) {
  return loadReverseCharacterFundsSummary(characterId).totalSpendable;
}
export async function debitReverseCharacter(characterId: string, amount: number, operationId: string, title: string) {
  const intAmount = toPositiveInt(amount);
  if (intAmount <= 0) throw new Error("付款金额无效。");
  const charAccountId = getCharAccountId(characterId);
  const character = loadCharacters().find(c => c.id === characterId);
  ensureAccountInitialized(charAccountId, character?.name || "角色");
  const hot = settleAccountLazily(charAccountId);
  const existingEntry = hot.ledger.find(entry => entry.txId === operationId && entry.d === "out");
  if (existingEntry) {
    if (existingEntry.a !== intAmount) throw new Error("这笔操作已有不同的扣款记录，请恢复原操作。");
    return;
  }
  const payRes = pay(charAccountId, {
    amount: intAmount,
    title: title.slice(0, 28),
    category: "反查代付",
    source: "pay",
    txId: operationId,
  });
  if (!payRes.ok) {
    throw new Error(payRes.error || "角色可用资产不足，本次未扣款。");
  }
}
function sessionMatchesReverseUserScope(session: ChatSession, scope: ReverseScope): boolean {
  if ((session.chatAccountId || null) !== scope.chatAccountId) return false;
  if (scope.chatAccountId) return true;
  if (!scope.identityId) return false;
  const ownerEntity = makeUserEntityId(scope.identityId);
  const owners = resolveSessionOwnership(session).ownerUserIds;
  return owners.includes(ownerEntity);
}
export function reverseAllowedSessions(characterId: string, scope: ReverseScope): ChatSession[] {
  const permissions = resolveReversePermissions(characterId, scope);
  const world = getCharacterWorldGroup(characterId);
  const targets = new Set(permissions.chat.targets ?? world?.memberIds ?? [characterId]);
  const characters = new Set(loadCharacters().map(character => character.id));
  return loadChatSessions().filter(session => !session.isGroup
    && sessionMatchesReverseUserScope(session, scope)
    && targets.has(session.contactId) && characters.has(session.contactId));
}
function permittedSession(characterId: string, scope: ReverseScope, sessionId: string, background = false) {
  assertReverseScope(scope, { background, characterId });
  const session = reverseAllowedSessions(characterId, scope).find(item => item.id === sessionId);
  if (!session || resolveReversePermissions(characterId, scope).modes.chat !== "open") throw new Error("这个会话当前不允许查看。");
  return session;
}
export async function sendReverseMessage(character: Character, scope: ReverseScope, sessionId: string, text: string, operationId: string, background = false): Promise<ChatMessage> {
  permittedSession(character.id, scope, sessionId, background);
  if (!resolveReversePermissions(character.id, scope).chat.reply) throw new Error("代回复权限已关闭。");
  const existing = loadChatMessages(sessionId).find(item => item.mediaData?.reversePhoneOperationId === operationId);
  if (existing) { await chatDb.messages.put(existing); window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } })); return existing; }
  if (!text.trim()) throw new Error("代回复内容为空。");
  const senderEntityId = scope.identityId ? makeUserEntityId(scope.identityId) : undefined;
  const message = pushChatMessage({ sessionId, role: "user", senderName: scope.userName, content: text.trim(),
    ...(senderEntityId ? { senderEntityId } : {}),
    mediaData: { reversePhoneOperationId: operationId, reversePhoneActorId: character.id } });
  await chatDb.messages.put(message);
  window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
  return message;
}
export async function renameReverseContact(characterId: string, scope: ReverseScope, sessionId: string, alias: string, operationId: string, background = false) {
  permittedSession(characterId, scope, sessionId, background);
  if (!resolveReversePermissions(characterId, scope).chat.remark) throw new Error("修改备注权限已关闭。");
  const sessions = loadChatSessions(), session = sessions.find(item => item.id === sessionId)!;
  if (session.reversePhoneRemarkOperations?.includes(operationId)) { await chatDb.sessions.put(session); return session.alias; }
  if (!alias.trim()) throw new Error("新备注为空。");
  const updated = { ...session, alias: alias.trim().slice(0, 80), reversePhoneRemarkOperations: [...(session.reversePhoneRemarkOperations ?? []), operationId] };
  await chatDb.sessions.put(updated);
  saveChatSessions(sessions.map(item => item.id === sessionId ? updated : item));
  window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId } }));
  window.dispatchEvent(new CustomEvent("reverse-phone-contact-updated", { detail: { sessionId } }));
  return alias.trim().slice(0, 80);
}
export type ReverseTransferResult = {
  ok: boolean;
  error?: string;
  channel: "wallet" | "bank_card";
  amount: number;
  txId?: string;
  fromCardLabel?: string;
  creditedToBankCard?: boolean;
  characterCashAfter?: number;
  userCashAfter?: number;
  userVisibleDemandAfter?: number;
  summaryText: string;
};

async function appendReverseTransferChatTrace(params: {
  character: Character;
  scope: ReverseScope;
  operationId: string;
  channel: "wallet" | "bank_card";
  amount: number;
  note: string;
  fromCardLabel?: string;
  creditedToBankCard?: boolean;
}) {
  try {
    const targetSession = loadChatSessions().find(
      s => !s.isGroup && s.contactId === params.character.id && sessionMatchesReverseUserScope(s, params.scope),
    );
    if (!targetSession) return;
    const existing = loadChatMessages(targetSession.id).find(
      m => m.mediaData?.reversePhoneOperationId === params.operationId,
    );
    if (existing) return;
    const channelLabel = params.channel === "bank_card"
      ? `银行卡转账${params.fromCardLabel ? `（${params.fromCardLabel} → 日常卡）` : ""}`
      : "钱包零钱转账";
    const body = `${params.character.name}查看你的手机时，通过${channelLabel}给你转了 ${formatCnyInt(params.amount)}${params.note ? ` · ${params.note}` : ""}（已实时入账${params.creditedToBankCard ? "银行日常卡" : "钱包余额"}）`;
    const msg = pushChatMessage({
      sessionId: targetSession.id,
      role: "assistant",
      senderName: params.character.name,
      mediaType: "app_card",
      content: body,
      mediaData: {
        appId: "reverse-phone",
        appName: params.channel === "bank_card" ? "反查手机 · 银行卡转账" : "反查手机 · 钱包转账",
        appCardTitle: `${params.character.name}给你转了 ${formatCnyInt(params.amount)}`,
        appCardBody: body,
        reversePhoneOperationId: params.operationId,
        reversePhoneActorId: params.character.id,
      },
    });
    await chatDb.messages.put(msg);
    window.dispatchEvent(new CustomEvent("chat-messages-updated", { detail: { sessionId: targetSession.id } }));
  } catch (err) {
    console.warn("[ReverseTransfer] append chat trace failed:", err);
  }
}

/**
 * 角色在反查手机中主动给被查用户转账（支持钱包零钱 + 银行卡双渠道联动）。
 * 严格资金守恒：余额不足则拒绝，不凭空生钱；大额强制走银行卡；同步双边流水、动账通知、银行短信与聊天痕迹。
 */
export async function transferReverseCharacterToUser(params: {
  character: Character;
  scope: ReverseScope;
  channel: "wallet" | "bank_card";
  amount: number;
  fromCardId?: string;
  note?: string;
  operationId?: string;
  source?: "wallet" | "finance" | "chat_assets";
  enforcePermission?: boolean;
  background?: boolean;
}): Promise<ReverseTransferResult> {
  assertReverseScope(params.scope, { background: params.background, characterId: params.character.id });
  if (!params.scope.identityId) {
    return { ok: false, error: "缺少明确的目标用户身份，已拦截转账以防串户。", channel: params.channel, amount: 0, summaryText: "" };
  }
  const amount = toPositiveInt(params.amount);
  if (amount <= 0) {
    return { ok: false, error: "转账金额必须是正整数。", channel: params.channel, amount: 0, summaryText: "" };
  }

  const permissions = resolveReversePermissions(params.character.id, params.scope);
  if (params.enforcePermission !== false) {
    const allowed =
      params.source === "finance"
        ? permissions.modes.finance === "open" && permissions.finance.transfer
        : params.source === "chat_assets"
          ? permissions.modes.chat === "open" && permissions.chat.assets && permissions.chat.balance
          : permissions.modes.wallet === "open" && permissions.wallet.transfer;
    if (!allowed) {
      return { ok: false, error: "当前未开启角色向你转账的权限。", channel: params.channel, amount, summaryText: "" };
    }
  }

  const opId = params.operationId || `rev_tr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  const existingIntent = readReverseJson<PaymentIntent | null>(kvGet(paymentKey(opId)), null);
  if (existingIntent?.done && existingIntent.summaryText) {
    const userSummary = loadReverseUserFinanceSummaryForScope(params.scope);
    const charSummary = loadReverseCharacterFundsSummary(params.character.id, params.character.name);
    return {
      ok: true,
      channel: existingIntent.channel || params.channel,
      amount: existingIntent.amount,
      txId: existingIntent.txId,
      fromCardLabel: existingIntent.fromCardLabel,
      creditedToBankCard: existingIntent.creditedToBankCard,
      characterCashAfter: charSummary.walletCash,
      userCashAfter: userSummary.cash,
      userVisibleDemandAfter: userSummary.visibleDemandTotal,
      summaryText: existingIntent.summaryText,
    };
  }

  const charAccountId = getCharAccountId(params.character.id);
  const userAccountId = resolveReverseUserAccountId(params.scope);
  ensureAccountInitialized(charAccountId, params.character.name);
  ensureAccountInitialized(userAccountId, params.scope.userName);

  const largeThreshold = loadFinanceGlobalSettings().largeTransferThreshold || 5000;
  if (params.channel === "wallet" && amount > largeThreshold) {
    return {
      ok: false,
      error: `单笔超过 ${formatCnyInt(largeThreshold)} 的大额资金须走银行卡转账，不支持钱包零钱。`,
      channel: params.channel,
      amount,
      summaryText: "",
    };
  }

  // 银行卡渠道严格禁止动用私房卡，且提前校验指定卡是否存在
  let chosenCardLabel: string | undefined;
  if (params.channel === "bank_card") {
    const charFin = settleFinanceLazily(charAccountId);
    if (params.fromCardId) {
      const card = charFin.bankCards.find(c => c.id === params.fromCardId);
      if (!card) {
        return { ok: false, error: "未找到角色对应的银行卡。", channel: params.channel, amount, summaryText: "" };
      }
      if (isPrivateStashCard(card)) {
        return { ok: false, error: "私房卡受保护，反查转账不可直接动用。", channel: params.channel, amount, summaryText: "" };
      }
      chosenCardLabel = getBankCardDisplayName(card);
    }
  }

  const cleanNote = (params.note || "顺手给你转一笔").trim().slice(0, 32);
  const transferRes = sendTransfer({
    fromAccountId: charAccountId,
    toAccountId: userAccountId,
    amount,
    note: cleanNote,
    requireAcceptance: false,
    fundingSource: params.channel,
    fromCardId: params.channel === "bank_card" ? params.fromCardId : undefined,
    allowPrivateStash: false,
    skipPasswordCheck: true,
  });

  if (!transferRes.ok || !transferRes.tx) {
    return {
      ok: false,
      error: transferRes.error || "角色余额不足，转账失败。",
      channel: params.channel,
      amount,
      summaryText: "",
    };
  }

  const fromCardLabel = transferRes.tx.fromCardLabel || chosenCardLabel;
  const creditedToBankCard = Boolean(transferRes.tx.toCardId);
  const userSummary = loadReverseUserFinanceSummaryForScope(params.scope);
  const charSummary = loadReverseCharacterFundsSummary(params.character.id, params.character.name);
  const summaryText =
    params.channel === "bank_card"
      ? `我从自己的银行卡${fromCardLabel ? `（${fromCardLabel}）` : ""}向${params.scope.userName}${creditedToBankCard ? "的日常银行卡" : "的钱包"}转账 ${formatCnyInt(amount)}${cleanNote ? `（${cleanNote}）` : ""}。`
      : `我从自己的钱包零钱向${params.scope.userName}的钱包转账 ${formatCnyInt(amount)}${cleanNote ? `（${cleanNote}）` : ""}；对方钱包余额变为 ${formatCnyInt(userSummary.cash)}。`;

  await kvUpdatePersisted(paymentKey(opId), () =>
    JSON.stringify({
      id: opId,
      characterId: params.character.id,
      characterName: params.character.name,
      scope: params.scope,
      kind: "transfer",
      channel: params.channel,
      amount,
      title: `给${params.scope.userName}转账`,
      txId: transferRes.tx!.id,
      fromCardLabel,
      creditedToBankCard,
      summaryText,
      done: true,
    } satisfies PaymentIntent),
  );

  emitAccountNotice({
    accountId: userAccountId,
    title: params.channel === "bank_card" ? "收到银行卡转账" : "收到钱包转账",
    message: `${params.character.name}给你转了 ${formatCnyInt(amount)}${creditedToBankCard ? "（已入日常卡）" : "（已入钱包）"}${cleanNote ? ` · ${cleanNote}` : ""}`,
    kind: "income",
  });

  await appendReverseTransferChatTrace({
    character: params.character,
    scope: params.scope,
    operationId: opId,
    channel: params.channel,
    amount,
    note: cleanNote,
    fromCardLabel,
    creditedToBankCard,
  });

  return {
    ok: true,
    channel: params.channel,
    amount,
    txId: transferRes.tx.id,
    fromCardLabel,
    creditedToBankCard,
    characterCashAfter: charSummary.walletCash,
    userCashAfter: userSummary.cash,
    userVisibleDemandAfter: userSummary.visibleDemandTotal,
    summaryText,
  };
}

export async function topUpReverseWallet(character: Character, scope: ReverseScope, amount: number, operationId: string, background = false) {
  assertReverseScope(scope, { background, characterId: character.id });
  const intAmount = toPositiveInt(amount);
  if (intAmount <= 0) throw new Error("转账金额无效。");
  const funds = loadReverseCharacterFundsSummary(character.id, character.name);
  const preferBank = intAmount > funds.largeTransferThreshold || funds.walletCash < intAmount;
  const res = await transferReverseCharacterToUser({
    character,
    scope,
    channel: preferBank ? "bank_card" : "wallet",
    amount: intAmount,
    note: "查手机顺手转账",
    operationId,
    source: "chat_assets",
    enforcePermission: true,
    background,
  });
  if (!res.ok) throw new Error(res.error || "角色余额不足，本次未转账。");
  return res;
}
export function reverseCartAmount(items: Array<{ priceLabel: string; quantityLabel: string }>) {
  return items.reduce((sum, item) => sum + cents(reverseMoney(item.priceLabel)) * Math.max(1, parseInt(item.quantityLabel.replace(/\D/g, ""), 10) || 1), 0) / 100;
}
export async function payReverseCart(character: Character, scope: ReverseScope, itemIds: string[], operationId: string, background = false): Promise<string> {
  assertReverseScope(scope, { background, characterId: character.id });
  if (!scope.identityId) throw new Error("缺少明确的目标用户身份，已取消代付。");
  const permissions = resolveReversePermissions(character.id, scope);
  if (permissions.modes.shopping !== "open" || !permissions.shopping.cart) throw new Error("购物车查看权限已关闭。");

  const shopAccountId = resolveEffectiveUserAccountId(scope.identityId);
  const newShop = loadShopAccountData(shopAccountId);
  const existingV2 = newShop.orders.find(ord => ord.id === operationId);
  if (existingV2) return existingV2.items.map(i => i.productName).join("、");

  const pending = readReverseJson<PaymentIntent | null>(kvGet(paymentKey(operationId)), null);
  const matchedV2Cart = newShop.cart.filter(ci => itemIds.includes(ci.key));
  const useV2 = Boolean(pending?.shopOrderV2) || matchedV2Cart.length > 0;

  if (useV2) {
    if (!pending?.shopOrderV2 && (matchedV2Cart.length === 0 || matchedV2Cart.length !== new Set(itemIds).size)) {
      throw new Error("购物车内容已改变，请重新查看。");
    }
    const now = new Date();
    const nowIso = now.toISOString();
    const orderItems: ShopOrderItem[] = pending?.shopOrderV2?.items ?? matchedV2Cart.map(ci => {
      const shipCityName = ci.shipFromCityName || "本地仓";
      return {
        productId: ci.productId,
        skuId: ci.skuId,
        storeId: ci.storeId,
        storeName: ci.storeName,
        categoryId: ci.categoryId,
        productName: ci.productName,
        skuName: ci.skuName,
        icon: ci.icon || "🛍️",
        toneIdx: ci.toneIdx,
        unitPrice: Math.max(1, Math.round(ci.currentUnitPrice)),
        quantity: Math.max(1, Math.round(ci.quantity)),
        shipFromCityId: makeCityId(shipCityName),
        shipFromCityName: shipCityName,
      };
    });
    const amount = pending?.amount ?? orderItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
    const addresses = ensureShopAddresses(shopAccountId);
    const defaultAddress = addresses.find(a => a.isDefault) ?? addresses[0] ?? {
      id: `addr_${operationId}`,
      recipientKind: "user" as const,
      recipientName: scope.userName || "用户",
      cityId: makeCityId("本地"),
      cityName: "本地",
      placeName: "默认收货地址",
      isDefault: true,
    };
    const shipFromCityName = orderItems[0]?.shipFromCityName || "本地仓";
    const shipFromCityId = orderItems[0]?.shipFromCityId && orderItems[0].shipFromCityId !== "city_default"
      ? orderItems[0].shipFromCityId
      : makeCityId(shipFromCityName);
    try {
      await ensureShopCityRegistered(defaultAddress.cityName);
      await ensureShopCityRegistered(shipFromCityName);
    } catch {
      // 城市登记失败不影响代付主流程，走本地距离兜底
    }
    const ownerUserId = scope.identityId ? makeUserEntityId(scope.identityId) : undefined;
    const charEntityId = makeCharEntityId(character.id);
    const summary = orderItems.map(item => item.productName).join("、");
    const createdTitle = "已下单（角色代付）";
    const createdDetail = `${character.name}查岗时替${scope.userName}买单，等待商家发货`;

    let v2Order: ShopOrder;
    if (pending?.shopOrderV2) {
      const prevOrd = pending.shopOrderV2;
      if (Array.isArray(prevOrd.timeline) && prevOrd.timeline.length > 1) {
        v2Order = prevOrd;
      } else {
        const prevCreatedMs = Date.parse(prevOrd.createdAt || prevOrd.timeline?.[0]?.at || "");
        const prevCreatedAt = Number.isFinite(prevCreatedMs) ? new Date(prevCreatedMs) : now;
        const firstNode = prevOrd.timeline?.[0];
        const planned = buildOrderLogisticsPlan({
          orderId: prevOrd.id || operationId,
          createdAt: prevCreatedAt,
          shipFromCityId: prevOrd.shipFromCityId || shipFromCityId,
          shipFromCityName: prevOrd.shipFromCityName || shipFromCityName,
          address: prevOrd.address || defaultAddress,
          createdNodeId: firstNode?.id || `${operationId}:created`,
          createdTitle: firstNode?.title || createdTitle,
          createdDetail: firstNode?.detail || createdDetail,
        });
        v2Order = {
          ...prevOrd,
          shipFromCityId: prevOrd.shipFromCityId || shipFromCityId,
          shipFromCityName: planned.originCityName,
          distanceLevel: planned.distanceLevel,
          weatherTag: prevOrd.weatherTag || planned.weatherLabel,
          timeline: planned.timeline,
          estimatedDeliveryAt: planned.estimatedDeliveryAt,
          anomaly: prevOrd.anomaly ?? planned.plannedAnomaly,
          notifiedStages: prevOrd.notifiedStages ?? [],
        };
      }
    } else {
      const planned = buildOrderLogisticsPlan({
        orderId: operationId,
        createdAt: now,
        shipFromCityId,
        shipFromCityName,
        address: defaultAddress,
        createdNodeId: `${operationId}:created`,
        createdTitle,
        createdDetail,
      });
      v2Order = {
        id: operationId,
        buyerAccountId: shopAccountId,
        ...(ownerUserId ? { ownerUserId, recipientEntityId: ownerUserId } : {}),
        participantIds: dedupeEntityIds([ownerUserId, charEntityId]),
        storeId: orderItems[0]?.storeId || "reverse_pay_store",
        storeName: orderItems.length > 1 ? "多店合并订单" : (orderItems[0]?.storeName || "角色代付"),
        items: orderItems,
        goodsAmount: amount,
        shippingFee: 0,
        discountAmount: 0,
        paidAmount: amount,
        address: defaultAddress,
        payment: {
          kind: "self",
          payerAccountId: getCharAccountId(character.id),
        },
        shipFromCityId,
        shipFromCityName: planned.originCityName,
        distanceLevel: planned.distanceLevel,
        weatherTag: planned.weatherLabel,
        status: "pending_ship",
        timeline: planned.timeline,
        estimatedDeliveryAt: planned.estimatedDeliveryAt,
        anomaly: planned.plannedAnomaly,
        giftNote: `${character.name}查岗时替你买单`,
        giftFromName: character.name,
        orderSource: "pay_for_me",
        notifiedStages: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      };
    }
    const intent = await paymentIntent({
      id: operationId,
      characterId: character.id,
      characterName: character.name,
      scope,
      kind: "shopping",
      amount,
      title: `替${scope.userName}购买${summary}`,
      itemIds,
      shopAccountId,
      shopOrderV2: v2Order,
      summaryText: summary,
      done: false,
    });
    await settlePayment(intent, true);
    return intent.summaryText || summary;
  }

  if (shopAccountId !== USER_ACCOUNT_ID) {
    throw new Error("购物车内容已改变，请重新查看。");
  }
  const state = loadShoppingState(), existing = state.orders.find(item => item.id === operationId);
  if (existing) return existing.summary;
  const items = pending?.order?.items ?? state.cartItems.filter(item => itemIds.includes(item.id));
  if (!items.length || items.length !== new Set(itemIds).size) throw new Error("购物车内容已改变，请重新查看。");
  const amount = pending?.amount ?? reverseCartAmount(items);
  const now = new Date();
  const order: ShoppingOrder = { id: operationId, statusLabel: "待发货", timeLabel: now.toLocaleString("zh-CN"), totalLabel: `¥${amount.toFixed(2)}`,
    merchantLabel: "角色代付", summary: items.map(item => item.title).join("、"), note: `${character.name}查岗时替你买单`,
    items: items.map(item => ({ ...item })), shippingTimeline: buildShoppingShippingTimeline(operationId, now, state.settings),
    paymentStatus: "paid_by_character", payerCharacterId: character.id, payerCharacterName: character.name, paidAt: now.toISOString(), characterPaidAt: now.toISOString() };
  const intent = await paymentIntent({ id: operationId, characterId: character.id, characterName: character.name, scope,
    kind: "shopping", amount, title: `替${scope.userName}购买${order.summary}`, itemIds, order: pending?.order ?? order, summaryText: order.summary, done: false });
  await settlePayment(intent, true); return intent.order!.summary;
}

type PaymentIntent = {
  id: string;
  characterId: string;
  characterName: string;
  scope: ReverseScope;
  kind: "topup" | "transfer" | "shopping";
  channel?: "wallet" | "bank_card";
  amount: number;
  title: string;
  txId?: string;
  fromCardLabel?: string;
  creditedToBankCard?: boolean;
  itemIds?: string[];
  order?: ShoppingOrder;
  shopAccountId?: string;
  shopOrderV2?: ShopOrder;
  summaryText?: string;
  done: boolean;
};
const paymentKey = (id: string) => REVERSE_PREFIX + "payment:" + id;
async function paymentIntent(value: PaymentIntent): Promise<PaymentIntent> {
  if (!Number.isFinite(value.amount) || cents(value.amount) <= 0) throw new Error("付款金额无效。");
  let saved = value;
  await kvUpdatePersisted(paymentKey(value.id), raw => {
    const existing = readReverseJson<PaymentIntent | null>(raw, null);
    if (existing && (existing.characterId !== value.characterId || existing.scope.key !== value.scope.key || existing.kind !== value.kind || cents(existing.amount) !== cents(value.amount))) throw new Error("付款记录与原操作不一致。");
    saved = existing ?? value; return JSON.stringify(saved);
  });
  return saved;
}
/** Finish an already committed debit even after a crash, without starting a new debit on recovery. */
async function settlePayment(intent: PaymentIntent, startDebit: boolean) {
  if (intent.done) return true;
  if (intent.kind === "transfer") return false;
  if (!startDebit) {
    const charHot = settleAccountLazily(getCharAccountId(intent.characterId));
    if (!charHot.ledger.some(entry => entry.txId === intent.id && entry.d === "out")) return false;
  }
  await debitReverseCharacter(intent.characterId, intent.amount, intent.id, intent.title);
  if (intent.shopOrderV2 && intent.shopAccountId) {
    const currentShop = loadShopAccountData(intent.shopAccountId);
    if (!currentShop.orders.some(ord => ord.id === intent.id)) {
      const removeSet = new Set(intent.itemIds ?? []);
      let orderToSave = intent.shopOrderV2;
      // 兜底：若崩溃恢复的旧 intent 仅含单条下单节点，入库前补齐完整惰性物流时间线
      if (!Array.isArray(orderToSave.timeline) || orderToSave.timeline.length <= 1) {
        const createdMs = Date.parse(orderToSave.createdAt || orderToSave.timeline?.[0]?.at || "");
        const createdAt = Number.isFinite(createdMs) ? new Date(createdMs) : new Date();
        const firstNode = orderToSave.timeline?.[0];
        const planned = buildOrderLogisticsPlan({
          orderId: orderToSave.id,
          createdAt,
          shipFromCityId: orderToSave.shipFromCityId || makeCityId(orderToSave.shipFromCityName || "本地仓"),
          shipFromCityName: orderToSave.shipFromCityName || "本地仓",
          address: orderToSave.address,
          createdNodeId: firstNode?.id || `${orderToSave.id}:created`,
          createdTitle: firstNode?.title || "已下单（角色代付）",
          createdDetail: firstNode?.detail || `${intent.characterName}查岗时替${intent.scope.userName}买单，等待商家发货`,
        });
        orderToSave = {
          ...orderToSave,
          shipFromCityName: planned.originCityName,
          distanceLevel: planned.distanceLevel,
          weatherTag: orderToSave.weatherTag || planned.weatherLabel,
          timeline: planned.timeline,
          estimatedDeliveryAt: planned.estimatedDeliveryAt,
          anomaly: orderToSave.anomaly ?? planned.plannedAnomaly,
          notifiedStages: orderToSave.notifiedStages ?? [],
        };
      }
      saveShopAccountData(
        {
          ...currentShop,
          orders: [orderToSave, ...currentShop.orders],
          cart: currentShop.cart.filter(ci => !removeSet.has(ci.key)),
        },
        { immediate: true },
      );
      emitAccountNotice({
        accountId: resolveReverseUserAccountId(intent.scope),
        title: "购物车已由对方代付",
        message: `${intent.characterName}替你买下了「${intent.summaryText || "购物车商品"}」（${formatCnyInt(intent.amount)}）`,
        kind: "info",
      });
    }
  } else if (intent.order) {
    const fallback = loadShoppingState();
    await kvUpdatePersisted("ai_phone_shopping_state_v1", raw => {
      const current = readReverseJson<ShoppingState>(raw, fallback);
      if (current.orders.some(item => item.id === intent.id)) return JSON.stringify(current);
      return JSON.stringify({ ...current, orders: [intent.order!, ...current.orders], cartItems: current.cartItems.filter(item => !intent.itemIds!.includes(item.id)), updatedAt: new Date().toISOString() });
    });
    window.dispatchEvent(new Event(SHOPPING_STATE_UPDATED_EVENT));
  }
  await kvUpdatePersisted(paymentKey(intent.id), () => JSON.stringify({ ...intent, done: true }));
  return true;
}
export async function recoverReversePayments(scope: ReverseScope, sessionId: string, options?: { background?: boolean; characterId?: string }) {
  assertReverseScope(scope, options);
  const receipts: Array<{ id: string; text: string }> = [];
  for (const key of kvKeysWithPrefix(paymentKey(sessionId + ":"))) {
    const intent = readReverseJson<PaymentIntent | null>(kvGet(key), null);
    if (!intent || intent.scope.key !== scope.key) continue;
    if (await settlePayment(intent, false)) {
      receipts.push({
        id: intent.id,
        text:
          intent.summaryText ||
          (intent.kind === "shopping"
            ? `我用自己的资产替${scope.userName}购买了${intent.order?.summary || "购物车商品"}。`
            : `我从自己的账户向${scope.userName}转账 ${formatCnyInt(intent.amount)}。`),
      });
    }
  }
  return receipts;
}
