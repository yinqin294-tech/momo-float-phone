import type { Character } from "./character-types";
import { loadChatMessages, loadChatSessions, pushChatMessage, saveChatSessions, type ChatMessage, type ChatSession } from "./chat-storage";
import { chatDb } from "./chat-db";
import { getCharacterWorldGroup } from "./character-world-storage";
import { loadCharacters } from "./character-storage";
import { kvGet, kvKeysWithPrefix, kvUpdatePersisted } from "./kv-db";
import { loadShoppingState, SHOPPING_STATE_UPDATED_EVENT } from "./shopping-storage";
import type { ShoppingOrder, ShoppingState } from "./shopping-types";
import { loadShopAccountData, loadShopCache, saveShopAccountData } from "./shop-storage";
import { ensureShopAddresses, ORDER_STATUS_LABELS } from "./shop-order-engine";
import { ensureAccountInitialized } from "./account-profile-engine";
import { pay, settleAccountLazily } from "./account-settlement";
import { emitAccountNotice, formatCnyInt, resolveEffectiveUserAccountId, toPositiveInt } from "./account-storage";
import { sendTransfer } from "./account-transactions";
import { getCharAccountId, USER_ACCOUNT_ID } from "./account-types";
import { settleFinanceLazily } from "./finance-bank-engine";
import { getBankCardDisplayName, isPrivateStashCard, loadFinanceGlobalSettings } from "./finance-storage";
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
        shippingTimeline: [],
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
    const orderItems: ShopOrderItem[] = pending?.shopOrderV2?.items ?? matchedV2Cart.map(ci => ({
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
      shipFromCityId: "city_default",
      shipFromCityName: ci.shipFromCityName || "本地仓",
    }));
    const amount = pending?.amount ?? orderItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
    const addresses = ensureShopAddresses(shopAccountId);
    const defaultAddress = addresses.find(a => a.isDefault) ?? addresses[0] ?? {
      id: `addr_${operationId}`,
      recipientKind: "user" as const,
      recipientName: scope.userName || "用户",
      cityId: "city_default",
      cityName: "本地",
      placeName: "默认收货地址",
      isDefault: true,
    };
    const ownerUserId = scope.identityId ? makeUserEntityId(scope.identityId) : undefined;
    const charEntityId = makeCharEntityId(character.id);
    const summary = orderItems.map(item => item.productName).join("、");
    const v2Order: ShopOrder = pending?.shopOrderV2 ?? {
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
      shipFromCityId: orderItems[0]?.shipFromCityId || "city_default",
      shipFromCityName: orderItems[0]?.shipFromCityName || "本地仓",
      distanceLevel: 1,
      status: "pending_ship",
      timeline: [
        {
          id: `${operationId}:created`,
          stage: "created",
          at: nowIso,
          city: orderItems[0]?.shipFromCityName || "本地仓",
          title: "已下单（角色代付）",
          detail: `${character.name}查岗时替${scope.userName}买单，等待商家发货`,
        },
      ],
      estimatedDeliveryAt: new Date(now.getTime() + 48 * 3600_000).toISOString(),
      giftNote: `${character.name}查岗时替你买单`,
      giftFromName: character.name,
      orderSource: "pay_for_me",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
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
      saveShopAccountData(
        {
          ...currentShop,
          orders: [intent.shopOrderV2, ...currentShop.orders],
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
