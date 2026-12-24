// lib/mail-system-templates.ts
// 纯代码零 Token 自动推送邮件模板（金融账单/股票异动/借条到期/世界金融大事件 + 购物店铺 VIP 专属活动）
// 绝不消耗任何 LLM 额度，自带同事件去重键与角色查手机 VIP 商家短信同步。

import { formatIsoDate } from "./calendar-utils";
import { formatCnyInt, loadAccountHot, seededInt } from "./account-storage";
import { parseAccountId } from "./account-types";
import { loadBankProfile } from "./finance-storage";
import { settleFinanceLazily } from "./finance-bank-engine";
import { settleStockMarketLazily } from "./finance-market-engine";
import { appendShopSmsToCharacterPhone } from "./shop-order-engine";
import { getActiveShopSale } from "./shop-promo-engine";
import {
  SHOP_VIP_TIER_LABELS,
  listShopStoreVips,
  loadShopCache,
  markShopStoreVipPushed,
} from "./shop-storage";
import type { ShopStoreVipRecord } from "./shop-types";
import type { WorldEvent } from "./world-schedule-types";
import {
  deliverMessageToMailbox,
  hasMailDedupKey,
  markMailDedupKey,
  toMailParticipantFromAccount,
} from "./mail-storage";
import type { MailCategory, MailOriginKind, MailParticipant } from "./mail-types";

function makeSystemSender(id: string, name: string, address: string, color: string): MailParticipant {
  return {
    entityId: `sys:${id}`,
    name,
    address,
    avatarText: name.slice(0, 1),
    avatarColor: color,
  };
}

async function deliverSystemMailOnce(params: {
  dedupKey: string;
  ownerAccountId: string;
  conversationKey: string;
  category: MailCategory;
  originKind: MailOriginKind;
  sender: MailParticipant;
  subject: string;
  body: string;
  sourceRef?: { kind: string; refId: string };
}): Promise<boolean> {
  if (hasMailDedupKey(params.dedupKey)) return false;
  const recipient = toMailParticipantFromAccount(params.ownerAccountId);
  await deliverMessageToMailbox({
    ownerAccountId: params.ownerAccountId,
    conversationKey: params.conversationKey,
    folder: "inbox",
    category: params.category,
    from: params.sender,
    to: [recipient],
    subject: params.subject,
    body: params.body,
    isRead: false,
    isSystemTemplate: true,
    originKind: params.originKind,
    sourceRef: params.sourceRef,
  });
  markMailDedupKey(params.dedupKey);
  return true;
}

// ── 1. 金融自动邮件（股票异动 / 月度银行对账单 / 副卡消费 / 借条到期逾期） ─────────────

export async function syncFinanceAutoMailsForAccount(
  ownerAccountId: string,
  financeStorageAccountId: string,
  now = new Date(),
): Promise<number> {
  let delivered = 0;
  const todayIso = formatIsoDate(now);
  const currentMonth = todayIso.slice(0, 7);
  const bankProf = loadBankProfile();
  const bankName = bankProf.bankName || "星海商业银行";
  const bankSender = makeSystemSender("bank", `${bankName}电子账单`, "ebill@crestline-bank.com", "#1A73E8");
  const brokerSender = makeSystemSender("broker", "星海证券行情中心", "alerts@crestline-sec.com", "#0F9D58");
  const iouSender = makeSystemSender("iou", "信用合约提醒中心", "notice@credit-ledger.org", "#F4B400");

  const fin = settleFinanceLazily(financeStorageAccountId, now);
  const market = settleStockMarketLazily(now);
  const accountHot = loadAccountHot(financeStorageAccountId);

  // A. 股票持仓异动提醒（单日涨跌幅绝对值 ≥ 5%）
  const stockMap = new Map(market.stocks.map(s => [s.code, s]));
  for (const h of fin.holdings) {
    if (h.shares <= 0) continue;
    const stock = stockMap.get(h.code);
    if (!stock || !stock.prevClose || stock.prevClose <= 0) continue;
    const pct = (stock.price - stock.prevClose) / stock.prevClose;
    if (Math.abs(pct) < 0.05) continue;

    const directionText = pct >= 0 ? "大幅上涨" : "显著回调";
    const pctLabel = `${pct >= 0 ? "+" : ""}${(pct * 100).toFixed(2)}%`;
    const marketValue = Math.round(stock.price * h.shares);
    const pnl = Math.round((stock.price - h.avgCost) * h.shares);
    const dedupKey = `mail:fin_stock:${ownerAccountId}:${stock.code}:${todayIso}`;
    const ok = await deliverSystemMailOnce({
      dedupKey,
      ownerAccountId,
      conversationKey: `sys_stock_${ownerAccountId}_${stock.code}_${currentMonth}`,
      category: "finance",
      originKind: "finance_stock",
      sender: brokerSender,
      subject: `【持仓异动】${stock.name}（${stock.code}）今日${directionText} ${pctLabel}`,
      body: [
        `尊敬的客户您好：`,
        `您持有的「${stock.name}」（代码 ${stock.code}，所属板块：${stock.industry}）今日行情出现明显波动：`,
        `• 最新价：¥${stock.price.toFixed(2)}（昨收 ¥${stock.prevClose.toFixed(2)}，日涨跌 ${pctLabel}）`,
        `• 当前持仓：${h.shares} 股，持仓市值约 ${formatCnyInt(marketValue)}`,
        `• 持仓参考盈亏：${pnl >= 0 ? "+" : ""}${formatCnyInt(pnl)}`,
        `市场有风险，投资需谨慎。您可前往「金融」APP 查看 K 线走势与持仓明细。`,
      ].join("\n\n"),
      sourceRef: { kind: "stock", refId: stock.code },
    });
    if (ok) delivered += 1;
  }

  // B. 银行卡 / 副卡月度电子对账单（每月一份 + 大额单笔消费即时提醒）
  if (fin.bankCards.length > 0) {
    const visibleCards = fin.bankCards.filter(c => c.visibility !== "private" || c.discovered);
    const totalDemand = visibleCards.reduce((sum, c) => sum + (c.demandBalance || 0), 0);
    const recentLedger = visibleCards
      .flatMap(c => (c.recentEntries || []).map(e => ({ card: c.alias || c.cardLabel, tail: c.cardNumber.slice(-4), ...e })))
      .sort((a, b) => b.t.localeCompare(a.t))
      .slice(0, 6);

    const ledgerLines =
      recentLedger.length > 0
        ? recentLedger.map(
            e =>
              `• ${e.t.slice(5, 16).replace("T", " ")}｜尾号${e.tail}${e.card ? `(${e.card})` : ""}｜${e.d === "in" ? "+" : "-"}¥${e.a}｜${e.n}`,
          )
        : ["• 本期暂无新增银行卡明细流水。"];

    const subCards = accountHot?.subCards ?? [];
    const subCardSummary =
      subCards.length > 0
        ? `\n\n【名下副卡额度概览】\n${subCards
            .slice(0, 4)
            .map(sc => `• ${sc.holderName}（尾号${sc.cardNumber.slice(-4)}）：本月已用 ¥${sc.usedThisMonth} / 额度 ¥${sc.monthlyLimit}`)
            .join("\n")}`
        : "";

    const billDedupKey = `mail:fin_bill:${ownerAccountId}:${currentMonth}`;
    const ok = await deliverSystemMailOnce({
      dedupKey: billDedupKey,
      ownerAccountId,
      conversationKey: `sys_bill_${ownerAccountId}_${currentMonth}`,
      category: "finance",
      originKind: "finance_bill",
      sender: bankSender,
      subject: `【${bankName}】${currentMonth} 月度账户与银行卡电子对账单`,
      body: [
        `尊敬的客户您好，您 ${currentMonth} 的电子对账单已生成：`,
        `• 名下常用银行卡活期总余额：${formatCnyInt(totalDemand)}（共 ${visibleCards.length} 张可见卡）`,
        `• 近期主要交易明细：\n${ledgerLines.join("\n")}${subCardSummary}`,
        `如需核对完整账单或调整副卡限额，请打开「金融」APP 查看。`,
      ].join("\n\n"),
      sourceRef: { kind: "bank_bill", refId: currentMonth },
    });
    if (ok) delivered += 1;
  }

  // C. 借条到期提醒（3天内到期）与逾期提醒
  const todayMs = Date.parse(`${todayIso}T00:00:00`);
  for (const ct of fin.contracts) {
    if (ct.kind !== "iou" && ct.kind !== "loan") continue;
    if (ct.status !== "active" && ct.status !== "overdue") continue;
    const dueMs = Date.parse(`${ct.endDate}T00:00:00`);
    const daysLeft = Number.isFinite(dueMs) && Number.isFinite(todayMs) ? Math.round((dueMs - todayMs) / 86_400_000) : 99;
    if (ct.status !== "overdue" && daysLeft > 3) continue;

    const isOverdue = ct.status === "overdue" || daysLeft < 0;
    const label = ct.kind === "loan" ? "银行贷款" : ct.direction === "lend" ? "应收借条" : "待还借条";
    const dedupKey = `mail:fin_iou:${ownerAccountId}:${ct.id}:${isOverdue ? "ov" : "due"}:${todayIso}`;
    const ok = await deliverSystemMailOnce({
      dedupKey,
      ownerAccountId,
      conversationKey: `sys_iou_${ownerAccountId}_${ct.id}`,
      category: "finance",
      originKind: "finance_iou",
      sender: iouSender,
      subject: isOverdue
        ? `【逾期提醒】${label}（${ct.counterpartyName}）已逾期，待结清 ${formatCnyInt(ct.remainingPrincipal)}`
        : `【到期提醒】${label}（${ct.counterpartyName}）将于 ${ct.endDate} 到期`,
      body: [
        `您有一笔${label}需要关注：`,
        `• 对手方：${ct.counterpartyName}`,
        `• 剩余未结本金：${formatCnyInt(ct.remainingPrincipal)}（已计利息 ${formatCnyInt(Math.round(ct.accruedInterest || 0))}）`,
        `• 约定到期日：${ct.endDate}${isOverdue ? `（已逾期 ${Math.max(1, ct.overdueDays || Math.abs(daysLeft))} 天）` : `（距到期还有 ${Math.max(0, daysLeft)} 天）`}`,
        ct.note ? `• 合约事由：${ct.note}` : "",
        `请及时在「金融」APP 中处理还款或核对合约状态。`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      sourceRef: { kind: "contract", refId: ct.id },
    });
    if (ok) delivered += 1;
  }

  return delivered;
}

/** 银行卡/副卡单笔消费即时推送邮件（纯代码零 Token） */
export async function pushFinanceTransactionMail(params: {
  ownerAccountId: string;
  summary: string;
  eventKind: string;
  extra?: Record<string, unknown>;
  now?: Date;
}): Promise<boolean> {
  const now = params.now ?? new Date();
  const todayIso = formatIsoDate(now);
  const bankProf = loadBankProfile();
  const bankName = bankProf.bankName || "星海商业银行";
  const sender = makeSystemSender("bank", `${bankName}动账通知`, "notify@crestline-bank.com", "#1A73E8");
  const dedupKey = `mail:fin_ev:${params.ownerAccountId}:${params.eventKind}:${todayIso}:${params.summary.slice(0, 24)}`;

  return deliverSystemMailOnce({
    dedupKey,
    ownerAccountId: params.ownerAccountId,
    conversationKey: `sys_bank_tx_${params.ownerAccountId}_${todayIso.slice(0, 7)}`,
    category: "finance",
    originKind: "finance_bill",
    sender,
    subject: `【${bankName}】账户变动通知：${params.summary.slice(0, 26)}`,
    body: [
      `尊敬的客户您好：`,
      `您的账户于 ${now.toLocaleString("zh-CN", { hour12: false })} 发生如下金融变动：`,
      `• 事项摘要：${params.summary}`,
      `如非本人操作，请及时前往「金融」APP 核查卡片与副卡授权状态。`,
    ].join("\n\n"),
  });
}

// ── 2. 世界金融大事件简报（纯代码零 Token） ─────────────────────────────────────

export async function pushWorldFinanceBriefMail(
  ownerAccountId: string,
  event: WorldEvent,
): Promise<boolean> {
  if (!event.impact) return false;
  const sender = makeSystemSender("world_brief", "财经快讯 · 世界简报", "briefing@global-wire.news", "#5F6368");
  const dirLabel = event.impact.direction === "up" ? "利好走强" : event.impact.direction === "down" ? "承压回调" : "中性观察";
  const targetLabel = [event.impact.company, event.impact.industry].filter(Boolean).join(" / ") || "宏观市场";
  const dedupKey = `mail:world_fin:${ownerAccountId}:${event.id}`;

  return deliverSystemMailOnce({
    dedupKey,
    ownerAccountId,
    conversationKey: `sys_world_fin_${ownerAccountId}_${event.timestamp.slice(0, 7)}`,
    category: "finance",
    originKind: "world_finance",
    sender,
    subject: `【财经简报】${event.summary.slice(0, 32)}`,
    body: [
      `世界金融时间线速递（${event.timestamp.replace("T", " ").slice(0, 16)}）：`,
      `• 事件摘要：${event.summary}`,
      `• 影响范围：${targetLabel}`,
      `• 市场倾向：${dirLabel}（影响强度 ${event.impact.intensity}/3）`,
      `该动态可能影响相关上市公司的后续股价趋势与行业热度，请留意持仓变化。`,
    ].join("\n\n"),
    sourceRef: { kind: "world_event", refId: event.id },
  });
}

// ── 3. 购物 APP 店铺 VIP 专属活动推送（邮箱 + 角色查手机 VIP 商家短信，纯代码零 Token） ──

const VIP_ACTIVITY_ANGLES = [
  { tag: "新品私享预览", discount: "VIP 专享 88 折", perk: "优先锁库存 + 顺丰包邮" },
  { tag: "会员日限时回馈", discount: "满 300 减 45 隐藏券", perk: "下单即赠定制小样礼袋" },
  { tag: "老客专属内购会", discount: "闭门闪促 85 折起", perk: "72 小时内专享价保" },
  { tag: "季节限定上新", discount: "VIP 抢先购 9 折", perk: "支持免费定制礼盒包装" },
];

function diffDays(fromIso: string, toIso: string): number {
  const a = Date.parse(`${fromIso.slice(0, 10)}T00:00:00`);
  const b = Date.parse(`${toIso.slice(0, 10)}T00:00:00`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 99;
  return Math.round((b - a) / 86_400_000);
}

/**
 * 为指定账户（用户或角色）巡检其 VIP 店铺，按活动节点（大促或每 ≥ 3 天）投递 VIP 邮件；
 * 若账户为角色，同步调用 appendShopSmsToCharacterPhone 写入查手机「信息」APP 的 VIP 商家活动短信。
 */
export async function syncShopVipPromoForAccount(
  ownerAccountId: string,
  shopStorageAccountId: string,
  now = new Date(),
  options?: { forceStoreId?: string },
): Promise<number> {
  const vips = listShopStoreVips(shopStorageAccountId);
  if (vips.length === 0) return 0;

  const todayIso = formatIsoDate(now);
  const activeSale = getActiveShopSale(now);
  const cache = loadShopCache();
  const parsedOwner = parseAccountId(shopStorageAccountId);
  const isCharacter = parsedOwner.kind === "character" && Boolean(parsedOwner.characterId);

  let delivered = 0;

  for (const vip of vips.slice(0, 6)) {
    const isForced = options?.forceStoreId === vip.storeId;
    const daysSinceLast = vip.lastPushDate ? diffDays(vip.lastPushDate, todayIso) : 99;
    // 大促期或距上次推送 ≥ 3 天，或刚刚新加入 VIP
    if (!isForced && daysSinceLast < (activeSale ? 2 : 4)) continue;

    const dedupKey = `mail:shop_vip:${ownerAccountId}:${vip.storeId}:${activeSale ? activeSale.id : todayIso.slice(0, 7) + "_" + Math.floor(now.getDate() / 4)}`;
    if (!isForced && hasMailDedupKey(dedupKey)) continue;

    const tierLabel = SHOP_VIP_TIER_LABELS[vip.vipTier];
    const angle = VIP_ACTIVITY_ANGLES[seededInt(`vip_ang:${vip.storeId}:${todayIso}`, 0, VIP_ACTIVITY_ANGLES.length - 1)];
    const storeProducts = Object.values(cache.products)
      .filter(p => p.storeId === vip.storeId)
      .slice(0, 3);
    const productLines =
      storeProducts.length > 0
        ? storeProducts.map(p => `• ${p.icon} ${p.name}（参考价 ¥${p.basePrice}）`).join("\n")
        : "• 店内当季精选人气款与限定礼盒均已同步开放会员价";

    const saleHeadline = activeSale
      ? `${activeSale.name} · ${tierLabel}专属加赠`
      : `${angle.tag} · ${tierLabel}礼遇`;
    const vipCode = `VIP${vip.storeId.slice(-4).toUpperCase()}${todayIso.slice(5, 7)}`;

    const sender = makeSystemSender(
      `shop_${vip.storeId}`,
      `${vip.storeName} 会员中心`,
      `vip@${vip.storeId.replace(/[^a-z0-9]/gi, "").slice(0, 12) || "store"}.shopmail.co`,
      "#F59E0B",
    );

    const subject = `【${vip.storeName}】${saleHeadline}：${angle.discount}`;
    const body = [
      `亲爱的 ${tierLabel} 会员您好：`,
      activeSale
        ? `正值「${activeSale.name}」（${activeSale.tagline}），感谢您一直以来的支持！我们为您预留了专属会员通道：${angle.discount}，${angle.perk}。`
        : `作为「${vip.storeName}」的尊贵 ${tierLabel}，诚邀您参与本期「${angle.tag}」活动：${angle.discount}，并享 ${angle.perk}。`,
      `【本期推荐单品】\n${productLines}`,
      `专属活动暗号：${vipCode}（打开「购物」APP 进入「${vip.storeName}」即可查看当季商品与优惠券）。`,
      `如不想接收本店会员资讯，可将本邮件移至垃圾箱。`,
    ].join("\n\n");

    const sentMail = await deliverSystemMailOnce({
      dedupKey,
      ownerAccountId,
      conversationKey: `sys_vip_${ownerAccountId}_${vip.storeId}`,
      category: "promotions",
      originKind: "shop_vip",
      sender,
      subject,
      body,
      sourceRef: { kind: "shop_vip", refId: vip.storeId },
    });

    if (sentMail) {
      delivered += 1;
      markShopStoreVipPushed(shopStorageAccountId, vip.storeId, todayIso);

      // 同步需求 5：若为角色账户，同步在查手机「信息」APP 生成对应的 VIP 商家活动短信（静默写入、零 Token）
      if (isCharacter && parsedOwner.characterId) {
        const smsText = `【${vip.storeName}】尊敬的${tierLabel}，${saleHeadline}已开启：${angle.discount}，${angle.perk}！回复TD退订`;
        void appendShopSmsToCharacterPhone({
          characterId: parsedOwner.characterId,
          eventDedupKey: `vip_promo:${vip.storeId}:${activeSale?.id || todayIso}`,
          senderName: `${vip.storeName}`,
          text: smsText,
          dateIso: todayIso,
        });
      }
    }
  }

  return delivered;
}

/** 针对单个 VIP 记录构建查手机短信测试或快速验证辅助 */
export function describeVipRecord(vip: ShopStoreVipRecord): string {
  return `${vip.storeName}（${SHOP_VIP_TIER_LABELS[vip.vipTier]}）`;
}
