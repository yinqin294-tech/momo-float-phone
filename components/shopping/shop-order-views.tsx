"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Loader2,
  MapPin,
  Package,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Star,
  Truck,
  X,
} from "lucide-react";

import { parseAccountId, USER_ACCOUNT_ID } from "@/lib/account-types";
import { ACTIVE_USER_UPDATED_EVENT, getActiveUserEntityId, resolveStrictCharacterBoundUserId } from "@/lib/chat-scope-storage";
import { createCharacterObserver, evaluateRecordVisibility } from "@/lib/data-access";
import { makeUserEntityId } from "@/lib/entity-id";
import { PRIVACY_SETTINGS_UPDATED_EVENT } from "@/lib/privacy-settings";
import { respondToCharPayForMeRequest } from "@/lib/shop-char-life-engine";
import {
  AFTER_SALE_REASON_LABELS,
  ANOMALY_KIND_LABELS,
  ORDER_STATUS_LABELS,
  applyShopAfterSale,
  cancelOrderBeforeShipment,
  confirmOrderReceipt,
  getVisibleLogisticsNodes,
  reconcileShopOrdersLazily,
  reshipLostOrder,
  submitOrderReview,
  triggerOrderAnomaly,
} from "@/lib/shop-order-engine";
import { SHOP_PAGE_SIZE, SHOP_UPDATED_EVENT, getProductSwatch, loadShopAccountData } from "@/lib/shop-storage";
import type {
  ShopAfterSaleKind,
  ShopAfterSaleReason,
  ShopAnomalyKind,
  ShopOrder,
  ShopOrderStatus,
} from "@/lib/shop-types";

type ShopOrderViewsProps = {
  accountId?: string;
  /** 查手机只读视角时可隐藏“写评价/确认收货”等只属于买家的强操作，或允许完整联动 */
  readOnly?: boolean;
  initialOrderId?: string | null;
  onOrderDetailOpenChange?: (orderId: string | null) => void;
};

type OrderFilterTab = "all" | "active" | "to_review" | "after_sale" | "completed";

const FILTER_TABS: Array<{ id: OrderFilterTab; label: string }> = [
  { id: "all", label: "全部" },
  { id: "active", label: "进行中" },
  { id: "to_review", label: "待评价" },
  { id: "after_sale", label: "异常/售后" },
  { id: "completed", label: "已完成" },
];

function fmtTime(iso?: string): string {
  if (!iso) return "--";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(5, 16);
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getStatusColor(status: ShopOrderStatus): { bg: string; fg: string } {
  if (["lost", "rejected"].includes(status)) return { bg: "#fef2f2", fg: "#b91c1c" };
  if (["canceled", "refunded", "refunding", "returning"].includes(status)) return { bg: "#f4f4f5", fg: "#52525b" };
  if (["completed", "signed"].includes(status)) return { bg: "#f0fdf4", fg: "#15803d" };
  return { bg: "#fff7ed", fg: "#c2410c" };
}

/** 轻量内联 SVG 物流路线图（不加载任何地图瓦片，严格遵守性能红线） */
function LightweightRouteSvg({ order, visibleCount }: { order: ShopOrder; visibleCount: number }) {
  const totalNormal = Math.max(2, order.timeline.filter(n => !n.isAnomaly).length);
  const progress = order.status === "completed" || order.status === "to_review" || order.status === "signed"
    ? 1
    : Math.min(0.95, Math.max(0.12, visibleCount / totalNormal));
  const isAnomaly = Boolean(order.anomaly && !order.anomaly.resolved);
  const strokeColor = isAnomaly ? "#ef4444" : "#ff6b00";

  const hubNode = order.timeline.find(n => n.stage === "hub_arrive" || n.stage === "hub_depart");
  const hubLabel = (hubNode?.city || "中转站").slice(0, 8);
  const truckX = 36 + Math.round(progress * 248);

  return (
    <div style={{ background: "#fff", borderRadius: "18px", padding: "14px", border: "1px solid #f0f0f2" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
        <strong style={{ fontSize: "12.5px", color: "#18181b" }}>包裹路线示意（SVG 轻量视图）</strong>
        <span style={{ fontSize: "11px", color: isAnomaly ? "#dc2626" : "#ea580c", fontWeight: 700 }}>
          {ORDER_STATUS_LABELS[order.status]}
        </span>
      </div>
      <svg viewBox="0 0 320 92" width="100%" height="92" role="img" aria-label="物流路线示意图">
        <defs>
          <linearGradient id="shopRouteBg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#fff7ed" />
            <stop offset="100%" stopColor="#f8fafc" />
          </linearGradient>
        </defs>
        <rect x="0" y="0" width="320" height="92" rx="14" fill="url(#shopRouteBg)" />
        {/* 底轨虚线 */}
        <path d="M 36 44 Q 160 18 284 44" fill="none" stroke="#e4e4e7" strokeWidth="3.5" strokeDasharray="5 4" />
        {/* 已走进度实线 */}
        <line x1="36" y1="44" x2={truckX} y2="44" stroke={strokeColor} strokeWidth="3.5" strokeLinecap="round" opacity="0.28" />
        {/* 起点：发货地 */}
        <circle cx="36" cy="44" r="6" fill="#18181b" />
        <text x="36" y="70" textAnchor="middle" fontSize="10.5" fill="#27272a" fontWeight="600">
          {order.shipFromCityName.slice(0, 6)}
        </text>
        <text x="36" y="83" textAnchor="middle" fontSize="9" fill="#71717a">发货地</text>
        {/* 中转节点 */}
        <circle cx="160" cy="31" r="5" fill={progress >= 0.45 ? strokeColor : "#cbd5e1"} />
        <text x="160" y="20" textAnchor="middle" fontSize="9.5" fill="#52525b">
          {hubLabel}
        </text>
        {/* 终点：收货地 */}
        <circle cx="284" cy="44" r="6" fill={progress >= 0.95 ? "#16a34a" : "#94a3b8"} />
        <text x="284" y="70" textAnchor="middle" fontSize="10.5" fill="#27272a" fontWeight="600">
          {order.address.cityName.slice(0, 6)}
        </text>
        <text x="284" y="83" textAnchor="middle" fontSize="9" fill="#71717a">
          {order.address.recipientName.slice(0, 5)}
        </text>
        {/* 当前包裹位置指示点 */}
        <circle cx={truckX} cy="44" r="7" fill={strokeColor} />
        <circle cx={truckX} cy="44" r="3" fill="#fff" />
      </svg>
    </div>
  );
}

export function ShopOrderViews({
  accountId = USER_ACCOUNT_ID,
  readOnly = false,
  initialOrderId = null,
  onOrderDetailOpenChange,
}: ShopOrderViewsProps) {
  const [version, setVersion] = useState(0);
  const [filterTab, setFilterTab] = useState<OrderFilterTab>("all");
  const [page, setPage] = useState(1);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(initialOrderId);
  const [subView, setSubView] = useState<"detail" | "logistics" | "after_sale">("detail");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // 售后表单
  const [asKind, setAsKind] = useState<ShopAfterSaleKind>("refund_only");
  const [asReason, setAsReason] = useState<ShopAfterSaleReason>("quality");
  const [asDetail, setAsDetail] = useState("");

  // 评价弹窗
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewRating, setReviewRating] = useState<1 | 2 | 3 | 4 | 5>(5);
  const [reviewContent, setReviewContent] = useState("");

  // 手动 / AI 异常触发面板
  const [anomalyPanelOpen, setAnomalyPanelOpen] = useState(false);
  const [anomalyKind, setAnomalyKind] = useState<ShopAnomalyKind>("delay");
  const [anomalyCustomReason, setAnomalyCustomReason] = useState("");
  const [anomalyDelayHours, setAnomalyDelayHours] = useState("24");

  const onOrderDetailOpenChangeRef = useRef(onOrderDetailOpenChange);
  onOrderDetailOpenChangeRef.current = onOrderDetailOpenChange;
  const lastReconciledOrderRef = useRef<string | null>(null);

  const selectOrderByUser = useCallback((nextId: string | null) => {
    setSelectedOrderId(nextId);
    onOrderDetailOpenChangeRef.current?.(nextId);
  }, []);

  useEffect(() => {
    setSelectedOrderId(prev => {
      if (prev === initialOrderId) return prev;
      return initialOrderId;
    });
    if (initialOrderId) {
      setSubView("detail");
    }
  }, [initialOrderId]);

  useEffect(() => {
    if (!selectedOrderId) {
      lastReconciledOrderRef.current = null;
      return;
    }
    if (lastReconciledOrderRef.current === `${accountId}:${selectedOrderId}`) return;
    lastReconciledOrderRef.current = `${accountId}:${selectedOrderId}`;
    reconcileShopOrdersLazily(accountId);
    setVersion(v => v + 1);
  }, [selectedOrderId, accountId]);

  // 惰性刷新订单（绝不使用 setInterval 轮询）
  useEffect(() => {
    reconcileShopOrdersLazily(accountId);
    setVersion(v => v + 1);
    const onUpdated = () => setVersion(v => v + 1);
    window.addEventListener(SHOP_UPDATED_EVENT, onUpdated);
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, onUpdated);
    window.addEventListener(PRIVACY_SETTINGS_UPDATED_EVENT, onUpdated);
    window.addEventListener("settings-bindings-updated", onUpdated);
    return () => {
      window.removeEventListener(SHOP_UPDATED_EVENT, onUpdated);
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, onUpdated);
      window.removeEventListener(PRIVACY_SETTINGS_UPDATED_EVENT, onUpdated);
      window.removeEventListener("settings-bindings-updated", onUpdated);
    };
  }, [accountId]);

  const accountData = useMemo(() => {
    void version;
    return loadShopAccountData(accountId);
  }, [accountId, version]);

  const parsedAccount = useMemo(() => parseAccountId(accountId), [accountId]);
  // 阶段 B4：角色查手机订单列表经角色观察者 + 隐私档位过滤（hidden 隐藏 / fuzzy 模糊脱敏 / full 完整）
  const orders = useMemo(() => {
    void version;
    if (!readOnly || parsedAccount.kind !== "character" || !parsedAccount.characterId) {
      return accountData.orders;
    }
    const boundUserId = resolveStrictCharacterBoundUserId(parsedAccount.characterId, "checkphone");
    const contextUserEntity = boundUserId ? makeUserEntityId(boundUserId) : getActiveUserEntityId();
    const observer = createCharacterObserver(parsedAccount.characterId, contextUserEntity);
    const out: ShopOrder[] = [];
    for (const ord of accountData.orders) {
      const decision = evaluateRecordVisibility(
        {
          participantIds: ord.participantIds,
          ownerUserId: ord.ownerUserId,
          fallbackCharacterId: parsedAccount.characterId,
        },
        observer,
        { fuzzyLabel: "与某人相关的包裹订单" },
      );
      if (!decision.visible || decision.level === "hidden") continue;
      if (decision.level === "fuzzy") {
        out.push({
          ...ord,
          storeName: "隐私保护订单",
          giftFromName: "某人",
          giftNote: undefined,
          address: {
            ...ord.address,
            recipientName: "某人",
            placeName: "（隐私保护）",
            note: undefined,
          },
          items: ord.items.map(it => ({
            ...it,
            productName: "与某人往来商品",
            skuName: "已隐藏",
          })),
        });
        continue;
      }
      out.push(ord);
    }
    return out;
  }, [accountData.orders, readOnly, parsedAccount, version]);
  const filteredOrders = useMemo(() => {
    return orders.filter(o => {
      if (filterTab === "all") return true;
      if (filterTab === "active") return ["pending_ship", "shipped", "in_transit", "out_for_delivery", "awaiting_pickup"].includes(o.status);
      if (filterTab === "to_review") return o.status === "to_review" || o.status === "signed";
      if (filterTab === "after_sale") return ["lost", "rejected", "refunding", "returning", "refunded", "canceled"].includes(o.status) || Boolean(o.anomaly);
      return o.status === "completed";
    });
  }, [orders, filterTab]);

  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / SHOP_PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pagedOrders = useMemo(
    () => filteredOrders.slice((safePage - 1) * SHOP_PAGE_SIZE, safePage * SHOP_PAGE_SIZE),
    [filteredOrders, safePage],
  );

  const activeOrder = useMemo(
    () => (selectedOrderId ? orders.find(o => o.id === selectedOrderId) ?? null : null),
    [orders, selectedOrderId],
  );

  const pendingPayForMe = useMemo(
    () => (parsedAccount.kind === "user" && !readOnly ? (accountData.payForMeRequests ?? []).filter(r => r.status === "pending") : []),
    [parsedAccount.kind, readOnly, accountData.payForMeRequests],
  );

  function refreshNow() {
    reconcileShopOrdersLazily(accountId);
    setVersion(v => v + 1);
  }

  function handleCancelBeforeShip(order: ShopOrder) {
    const res = cancelOrderBeforeShipment(order.id, accountId);
    setFeedback({ ok: res.ok, text: res.ok ? `已取消订单，¥${order.paidAmount} 已原路退回${order.payment.kind === "subcard" ? "主账户" : "账户余额"}。` : res.error || "取消失败" });
    setVersion(v => v + 1);
  }

  function handleConfirmReceipt(order: ShopOrder) {
    const wasMystery = Boolean(order.isGift && order.giftMystery);
    const res = confirmOrderReceipt(order.id, accountId);
    const giftName = res.order?.items[0]?.productName || "礼物";
    setFeedback({
      ok: res.ok,
      text: res.ok
        ? wasMystery
          ? `🎁 惊喜揭晓！这是 ${order.giftFromName || "TA"} 送你的「${giftName}」${order.giftNote ? `（${order.giftNote}）` : ""}`
          : "已确认收货，可对商品进行评价。"
        : res.error || "确认失败",
    });
    setVersion(v => v + 1);
  }

  async function handleRespondPayForMe(reqId: string, accept: boolean) {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    const res = await respondToCharPayForMeRequest(reqId, accept);
    setBusy(false);
    setFeedback({
      ok: res.ok,
      text: res.ok
        ? accept ? "已完成代付并生成寄给 TA 的订单！" : "已拒绝该代付请求，未扣款。"
        : res.error || "处理代付失败",
    });
    setVersion(v => v + 1);
  }

  function handleReship(order: ShopOrder) {
    const res = reshipLostOrder(order.id, accountId);
    setFeedback({ ok: res.ok, text: res.ok ? "丢件补发已受理，物流时间线已重新规划。" : res.error || "补发失败" });
    setVersion(v => v + 1);
  }

  async function handleSubmitAfterSale(order: ShopOrder) {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    const res = await applyShopAfterSale({
      orderId: order.id,
      accountId,
      kind: asKind,
      reason: asReason,
      reasonDetail: asDetail,
    });
    setBusy(false);
    setFeedback({
      ok: res.ok,
      text: res.ok
        ? res.order?.afterSale?.ruleCheckNote || "售后处理已完成。"
        : res.error || "售后申请失败。",
    });
    if (res.ok) setSubView("detail");
    setVersion(v => v + 1);
  }

  function handleSubmitReview(order: ShopOrder) {
    const res = submitOrderReview({
      orderId: order.id,
      rating: reviewRating,
      content: reviewContent,
      accountId,
    });
    setFeedback({ ok: res.ok, text: res.ok ? "评价已发布并写入「我的评价」。" : res.error || "提交评价失败" });
    if (res.ok) {
      setReviewOpen(false);
      setReviewContent("");
    }
    setVersion(v => v + 1);
  }

  async function handleTriggerAnomaly(order: ShopOrder, mode: "manual" | "ai") {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    const res = await triggerOrderAnomaly({
      orderId: order.id,
      accountId,
      kind: anomalyKind,
      mode,
      customReason: mode === "manual" ? anomalyCustomReason : undefined,
      delayHours: Number(anomalyDelayHours) || 24,
    });
    setBusy(false);
    setFeedback({
      ok: res.ok,
      text: res.ok ? `已触发${ANOMALY_KIND_LABELS[anomalyKind]}，包裹状态与时间线已更新。` : res.error || "触发失败",
    });
    if (res.ok) {
      setAnomalyPanelOpen(false);
      setAnomalyCustomReason("");
    }
    setVersion(v => v + 1);
  }

  // ── 订单详情 / 物流页 / 售后页 ─────────────────────────────

  if (activeOrder) {
    const visibleNodes = getVisibleLogisticsNodes(activeOrder);
    const badge = getStatusColor(activeOrder.status);
    const canCancel = !readOnly && activeOrder.status === "pending_ship";
    const canConfirm = !readOnly && ["awaiting_pickup", "out_for_delivery", "in_transit", "shipped"].includes(activeOrder.status);
    const canReview = !readOnly && ["signed", "to_review"].includes(activeOrder.status) && !activeOrder.reviewed;
    const canAfterSale = !readOnly && !["canceled", "refunded", "pending_ship"].includes(activeOrder.status);
    const canReship = !readOnly && (activeOrder.status === "lost" || activeOrder.anomaly?.kind === "lost");
    const canTriggerAnom = !readOnly && !["completed", "canceled", "refunded"].includes(activeOrder.status);

    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "12px", paddingBottom: "24px" }}>
        {/* 顶部返回与子视图切换 */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <button
            type="button"
            data-reverse-target="back"
            onClick={() => {
              if (subView !== "detail") setSubView("detail");
              else {
                selectOrderByUser(null);
                setFeedback(null);
              }
            }}
            style={{ border: "1px solid #e4e4e7", background: "#fff", color: "#27272a", borderRadius: "12px", padding: "6px 10px", fontSize: "12px", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}
          >
            <ChevronLeft size={14} /> {subView === "detail" ? "返回订单列表" : "返回订单详情"}
          </button>

          <div style={{ display: "flex", gap: "6px" }}>
            <button
              type="button"
              onClick={() => setSubView("logistics")}
              style={{
                border: subView === "logistics" ? "1.5px solid #ff6b00" : "1px solid #e4e4e7",
                background: subView === "logistics" ? "#fff7ed" : "#fff",
                color: subView === "logistics" ? "#c2410c" : "#3f3f46",
                borderRadius: "10px",
                padding: "5px 9px",
                fontSize: "11.5px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              物流路线
            </button>
            {canAfterSale && (
              <button
                type="button"
                onClick={() => setSubView("after_sale")}
                style={{
                  border: subView === "after_sale" ? "1.5px solid #ff6b00" : "1px solid #e4e4e7",
                  background: subView === "after_sale" ? "#fff7ed" : "#fff",
                  color: subView === "after_sale" ? "#c2410c" : "#3f3f46",
                  borderRadius: "10px",
                  padding: "5px 9px",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                售后
              </button>
            )}
          </div>
        </div>

        {feedback && (
          <div style={{ padding: "9px 12px", borderRadius: "12px", background: feedback.ok ? "#f0fdf4" : "#fef2f2", color: feedback.ok ? "#15803d" : "#b91c1c", fontSize: "12px", display: "flex", alignItems: "center", gap: "6px" }}>
            {feedback.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
            <span>{feedback.text}</span>
          </div>
        )}

        {subView === "after_sale" ? (
          /* ── 售后申请页 ── */
          <div style={{ background: "#fff", borderRadius: "18px", padding: "15px", display: "flex", flexDirection: "column", gap: "12px" }}>
            <strong style={{ fontSize: "14px", color: "#18181b" }}>申请售后服务</strong>
            <div style={{ display: "grid", gridTemplateColumns: canReship ? "repeat(3,1fr)" : "repeat(2,1fr)", gap: "8px" }}>
              {([
                { k: "refund_only", label: "仅退款" },
                { k: "return_refund", label: "退货退款" },
                ...(canReship ? [{ k: "reship" as const, label: "丢件补发" }] : []),
              ] as Array<{ k: ShopAfterSaleKind; label: string }>).map(opt => (
                <button
                  key={opt.k}
                  type="button"
                  onClick={() => setAsKind(opt.k)}
                  style={{
                    padding: "8px",
                    borderRadius: "12px",
                    border: asKind === opt.k ? "1.5px solid #ff6b00" : "1px solid #e4e4e7",
                    background: asKind === opt.k ? "#fff7ed" : "#fafafa",
                    color: asKind === opt.k ? "#c2410c" : "#3f3f46",
                    fontSize: "12px",
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <label style={{ display: "flex", flexDirection: "column", gap: "5px", fontSize: "12px", color: "#52525b" }}>
              <span>售后原因</span>
              <select
                value={asReason}
                onChange={e => setAsReason(e.target.value as ShopAfterSaleReason)}
                style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12.5px" }}
              >
                {(["quality", "damaged", "lost", "wrong_item", "no_reason"] as ShopAfterSaleReason[]).map(r => (
                  <option key={r} value={r}>{AFTER_SALE_REASON_LABELS[r]}</option>
                ))}
              </select>
            </label>

            <textarea
              rows={3}
              value={asDetail}
              onChange={e => setAsDetail(e.target.value)}
              placeholder="补充说明（质量问题或物流异常通过率高；无理由退货默认通过但运费自理）"
              style={{ padding: "9px 11px", borderRadius: "12px", border: "1px solid #e4e4e7", fontSize: "12.5px", resize: "none" }}
            />

            <div style={{ fontSize: "11.5px", color: "#71717a", background: "#fafafa", padding: "8px 10px", borderRadius: "10px" }}>
              退款规则：原路退回至{activeOrder.payment.kind === "subcard" ? "副卡所属主账户" : "本人账户"}（分类 shop，备注“退款”）。
            </div>

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSubmitAfterSale(activeOrder)}
              style={{ border: "none", borderRadius: "14px", padding: "11px", background: "#ff6b00", color: "#fff", fontSize: "13px", fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px", cursor: "pointer" }}
            >
              {busy && <Loader2 size={14} className="animate-spin" />}
              提交售后申请（AI 审核 + 代码规则校验）
            </button>
          </div>
        ) : (
          /* ── 订单详情与 SVG 物流页 ── */
          <>
            <LightweightRouteSvg order={activeOrder} visibleCount={visibleNodes.length} />

            {/* 订单头与异常提示 */}
            <div style={{ background: "#fff", borderRadius: "18px", padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <strong style={{ fontSize: "14px", color: "#18181b" }}>{activeOrder.storeName}</strong>
                <span style={{ fontSize: "11px", fontWeight: 700, padding: "2px 9px", borderRadius: "999px", background: badge.bg, color: badge.fg }}>
                  {ORDER_STATUS_LABELS[activeOrder.status]}
                </span>
              </div>

              {activeOrder.pickupHolder && (
                <div style={{ fontSize: "12px", color: "#4338ca", background: "#eef2ff", padding: "7px 10px", borderRadius: "10px" }}>
                  代收状态：{activeOrder.pickupHolder}
                </div>
              )}

              {activeOrder.anomaly && (
                <div style={{ fontSize: "12px", color: "#b91c1c", background: "#fef2f2", padding: "9px 11px", borderRadius: "12px", display: "flex", flexDirection: "column", gap: "4px" }}>
                  <div style={{ fontWeight: 700, display: "flex", alignItems: "center", gap: "5px" }}>
                    <ShieldAlert size={14} />
                    <span>{ANOMALY_KIND_LABELS[activeOrder.anomaly.kind]}（{activeOrder.anomaly.source === "ai" ? "AI生成" : activeOrder.anomaly.source === "manual" ? "手动触发" : "系统触发"}）</span>
                  </div>
                  <span>{activeOrder.anomaly.reason}</span>
                </div>
              )}

              {/* 礼物/代买/日程标签 */}
              {(activeOrder.isGift || activeOrder.purchasedByProxyName || activeOrder.orderSource === "schedule") && (
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  {activeOrder.isGift && (
                    <span style={{ fontSize: "11px", padding: "2px 8px", borderRadius: "999px", background: "#fdf2f8", color: "#be185d", fontWeight: 700 }}>
                      🎁 {activeOrder.giftMystery && accountId === USER_ACCOUNT_ID ? "神秘惊喜礼物（签收揭晓）" : activeOrder.giftFromName ? `${activeOrder.giftFromName}赠送的礼物` : "赠送礼物"}
                    </span>
                  )}
                  {activeOrder.purchasedByProxyName && (
                    <span style={{ fontSize: "11px", padding: "2px 8px", borderRadius: "999px", background: "#eef2ff", color: "#4338ca", fontWeight: 600 }}>
                      {activeOrder.purchasedByProxyName}代买
                    </span>
                  )}
                  {activeOrder.orderSource === "schedule" && (
                    <span style={{ fontSize: "11px", padding: "2px 8px", borderRadius: "999px", background: "#f0fdf4", color: "#15803d", fontWeight: 600 }}>
                      📅 日程联动网购
                    </span>
                  )}
                </div>
              )}

              {/* 商品清单（若为 char 送用户的未签收神秘礼物，签收前保密隐藏商品名与单价） */}
              {activeOrder.isGift && activeOrder.giftMystery && accountId === USER_ACCOUNT_ID ? (
                <div style={{ display: "flex", gap: "10px", alignItems: "center", background: "#fdf2f8", padding: "10px 12px", borderRadius: "14px" }}>
                  <div style={{ width: "48px", height: "48px", borderRadius: "12px", background: "#fce7f3", color: "#be185d", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "24px", flexShrink: 0 }}>
                    🎁
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <strong style={{ fontSize: "13px", color: "#831843", display: "block" }}>
                      来自 {activeOrder.giftFromName || "TA"} 的神秘惊喜包裹
                    </strong>
                    <span style={{ fontSize: "11px", color: "#9d174d" }}>
                      签收前保持神秘不剧透 · 点击下方「确认收货并拆开礼物」即可揭晓
                    </span>
                  </div>
                </div>
              ) : (
                activeOrder.items.map((item, idx) => {
                  const sw = getProductSwatch(item.toneIdx, item.categoryId);
                  return (
                    <div key={`${item.productId}_${idx}`} style={{ display: "flex", gap: "10px", alignItems: "center" }}>
                      <div style={{ width: "48px", height: "48px", borderRadius: "12px", background: sw.bg, color: sw.fg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "22px", flexShrink: 0 }}>
                        {item.icon}
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <strong style={{ fontSize: "12.5px", color: "#18181b", display: "block" }}>{item.productName}</strong>
                        <span style={{ fontSize: "11px", color: "#71717a" }}>{item.skuName} × {item.quantity}</span>
                      </div>
                      <strong style={{ fontSize: "13px", color: "#18181b" }}>¥{item.unitPrice * item.quantity}</strong>
                    </div>
                  );
                })
              )}

              {activeOrder.isGift && activeOrder.giftNote && (!activeOrder.giftMystery || accountId !== USER_ACCOUNT_ID) && (
                <div style={{ fontSize: "11.5px", color: "#9d174d", background: "#fdf2f8", padding: "7px 10px", borderRadius: "10px" }}>
                  🎁 礼物留言：{activeOrder.giftNote}
                </div>
              )}

              {/* 金额与支付明细 */}
              <div style={{ borderTop: "1px solid #f4f4f5", paddingTop: "8px", display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", color: "#52525b" }}>
                {!(activeOrder.isGift && activeOrder.giftMystery && accountId === USER_ACCOUNT_ID) && (
                  <>
                    <div style={{ display: "flex", justifyContent: "space-between" }}>
                      <span>商品总价 / 运费 / 优惠</span>
                      <span>¥{activeOrder.goodsAmount} / ¥{activeOrder.shippingFee} / -¥{activeOrder.discountAmount}</span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", color: "#18181b", fontWeight: 700 }}>
                      <span>实付金额</span>
                      <span style={{ color: "#ea580c" }}>¥{activeOrder.paidAmount}</span>
                    </div>
                  </>
                )}
                <div style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "11.5px", color: "#71717a" }}>
                  <CreditCard size={12} />
                  <span>
                    {activeOrder.payment.kind === "subcard"
                      ? `副卡支付：${activeOrder.payment.subCardLabel || "副卡"}（退款退回主账户）`
                      : activeOrder.orderSource === "pay_for_me" && activeOrder.payment.payerAccountId !== activeOrder.buyerAccountId
                        ? `${activeOrder.giftFromName || "角色"}代付（原路退款退回代付方账户）`
                        : "本人账户现金支付（分类 shop）"}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "11.5px", color: "#71717a" }}>
                  <MapPin size={12} />
                  <span>{activeOrder.address.recipientName} · {activeOrder.address.cityName} {activeOrder.address.placeName}</span>
                </div>
              </div>

              {/* 操作按钮区 */}
              {!readOnly && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", paddingTop: "4px" }}>
                  {canCancel && (
                    <button
                      type="button"
                      onClick={() => handleCancelBeforeShip(activeOrder)}
                      style={{ border: "1px solid #e4e4e7", background: "#fff", color: "#3f3f46", borderRadius: "10px", padding: "7px 11px", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
                    >
                      发货前取消（全额退）
                    </button>
                  )}
                  {canConfirm && (
                    <button
                      type="button"
                      onClick={() => handleConfirmReceipt(activeOrder)}
                      style={{ border: "none", background: activeOrder.isGift && activeOrder.giftMystery ? "#db2777" : "#ff6b00", color: "#fff", borderRadius: "10px", padding: "7px 13px", fontSize: "12px", fontWeight: 700, cursor: "pointer" }}
                    >
                      {activeOrder.isGift && activeOrder.giftMystery ? "🎁 确认收货并拆开礼物" : "确认收货"}
                    </button>
                  )}
                  {canReview && (
                    <button
                      type="button"
                      onClick={() => setReviewOpen(true)}
                      style={{ border: "none", background: "#18181b", color: "#fff", borderRadius: "10px", padding: "7px 13px", fontSize: "12px", fontWeight: 700, display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}
                    >
                      <Star size={12} /> 写评价
                    </button>
                  )}
                  {canReship && (
                    <button
                      type="button"
                      onClick={() => handleReship(activeOrder)}
                      style={{ border: "none", background: "#16a34a", color: "#fff", borderRadius: "10px", padding: "7px 12px", fontSize: "12px", fontWeight: 700, display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}
                    >
                      <RotateCcw size={12} /> 丢件免费补发
                    </button>
                  )}
                  {canAfterSale && (
                    <button
                      type="button"
                      onClick={() => setSubView("after_sale")}
                      style={{ border: "1px solid #fed7aa", background: "#fff7ed", color: "#c2410c", borderRadius: "10px", padding: "7px 11px", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
                    >
                      申请售后
                    </button>
                  )}
                  {canTriggerAnom && (
                    <button
                      type="button"
                      onClick={() => setAnomalyPanelOpen(v => !v)}
                      style={{ border: "1px dashed #fca5a5", background: "#fff", color: "#b91c1c", borderRadius: "10px", padding: "7px 10px", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
                    >
                      异常模拟/完善
                    </button>
                  )}
                </div>
              )}

              {/* 手动 / AI 异常触发与完善面板 */}
              {anomalyPanelOpen && (
                <div style={{ background: "#fafafa", borderRadius: "14px", padding: "11px", border: "1px solid #fecaca", display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#991b1b" }}>
                    自定义或 AI 生成包裹异常（支持延误 / 丢件 / 破损 / 拒收）
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(4,1fr)", gap: "6px" }}>
                    {(["delay", "lost", "damaged", "rejected"] as ShopAnomalyKind[]).map(k => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setAnomalyKind(k)}
                        style={{
                          padding: "6px 4px",
                          borderRadius: "8px",
                          border: anomalyKind === k ? "1.5px solid #dc2626" : "1px solid #e4e4e7",
                          background: anomalyKind === k ? "#fef2f2" : "#fff",
                          color: anomalyKind === k ? "#b91c1c" : "#52525b",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        {ANOMALY_KIND_LABELS[k]}
                      </button>
                    ))}
                  </div>
                  {anomalyKind === "delay" && (
                    <input
                      type="number"
                      min="6"
                      max="96"
                      value={anomalyDelayHours}
                      onChange={e => setAnomalyDelayHours(e.target.value)}
                      placeholder="延误小时数（默认 24）"
                      style={{ padding: "7px 9px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                    />
                  )}
                  <input
                    type="text"
                    value={anomalyCustomReason}
                    onChange={e => setAnomalyCustomReason(e.target.value)}
                    placeholder="自己填写异常说明（留空点击 AI 生成则由 AI 撰写）"
                    style={{ padding: "7px 9px", borderRadius: "9px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                  />
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleTriggerAnomaly(activeOrder, "manual")}
                      style={{ flex: 1, border: "1px solid #dc2626", background: "#fff", color: "#b91c1c", borderRadius: "10px", padding: "7px", fontSize: "12px", fontWeight: 700, cursor: "pointer" }}
                    >
                      按自定义触发
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleTriggerAnomaly(activeOrder, "ai")}
                      style={{ flex: 1, border: "none", background: "#dc2626", color: "#fff", borderRadius: "10px", padding: "7px", fontSize: "12px", fontWeight: 700, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "4px", cursor: "pointer" }}
                    >
                      {busy ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                      AI 生成异常
                    </button>
                  </div>
                </div>
              )}

              {/* 售后结果展示 */}
              {activeOrder.afterSale && (
                <div style={{ background: "#fafafa", borderRadius: "12px", padding: "10px 12px", border: "1px solid #ececef", display: "flex", flexDirection: "column", gap: "4px", fontSize: "11.5px", color: "#3f3f46" }}>
                  <strong style={{ color: "#18181b" }}>售后单 · {AFTER_SALE_REASON_LABELS[activeOrder.afterSale.reason]}</strong>
                  <div>商家回复：{activeOrder.afterSale.aiMerchantReply}</div>
                  <div style={{ color: "#15803d" }}>{activeOrder.afterSale.ruleCheckNote}</div>
                </div>
              )}
            </div>

            {/* 惰性物流时间线（仅显示已到时间的节点） */}
            <div style={{ background: "#fff", borderRadius: "18px", padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <strong style={{ fontSize: "13px", color: "#18181b" }}>物流轨迹（惰性显示已达节点）</strong>
                <span style={{ fontSize: "11px", color: "#71717a" }}>
                  预计 {fmtTime(activeOrder.estimatedDeliveryAt)}
                </span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                {[...visibleNodes].reverse().map((node, idx) => (
                  <div key={node.id} style={{ display: "flex", gap: "10px" }}>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", paddingTop: "4px" }}>
                      <span
                        style={{
                          width: "10px",
                          height: "10px",
                          borderRadius: "50%",
                          background: node.isAnomaly ? "#ef4444" : idx === 0 ? "#ff6b00" : "#d4d4d8",
                        }}
                      />
                      {idx < visibleNodes.length - 1 && (
                        <span style={{ width: "2px", flex: 1, minHeight: "20px", background: "#ececef", marginTop: "3px" }} />
                      )}
                    </div>
                    <div style={{ flex: 1, paddingBottom: "4px" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                        <strong style={{ fontSize: "12.5px", color: node.isAnomaly ? "#dc2626" : idx === 0 ? "#18181b" : "#52525b" }}>
                          {node.title}
                        </strong>
                        <span style={{ fontSize: "10.5px", color: "#a1a1aa" }}>{fmtTime(node.at)}</span>
                      </div>
                      <div style={{ fontSize: "11.5px", color: "#71717a", marginTop: "2px", lineHeight: 1.45 }}>
                        {node.detail}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}

        {/* 写评价弹窗 */}
        {reviewOpen && (
          <div style={{ position: "fixed", inset: 0, zIndex: 300, background: "rgba(0,0,0,0.48)", display: "flex", alignItems: "center", justifyContent: "center", padding: "18px" }} onClick={() => setReviewOpen(false)}>
            <div onClick={e => e.stopPropagation()} style={{ width: "100%", maxWidth: "380px", background: "#fff", borderRadius: "20px", padding: "16px", display: "flex", flexDirection: "column", gap: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <strong style={{ fontSize: "14px" }}>评价已签收商品</strong>
                <button type="button" onClick={() => setReviewOpen(false)} style={{ border: "none", background: "transparent", cursor: "pointer" }}><X size={16} /></button>
              </div>
              <div style={{ display: "flex", gap: "6px" }}>
                {([1, 2, 3, 4, 5] as const).map(star => (
                  <button
                    key={star}
                    type="button"
                    onClick={() => setReviewRating(star)}
                    style={{ border: "none", background: "transparent", cursor: "pointer", color: star <= reviewRating ? "#f59e0b" : "#d4d4d8" }}
                  >
                    <Star size={24} fill={star <= reviewRating ? "currentColor" : "none"} />
                  </button>
                ))}
              </div>
              <textarea
                rows={3}
                value={reviewContent}
                onChange={e => setReviewContent(e.target.value)}
                placeholder="写下你的真实使用体验..."
                style={{ padding: "10px", borderRadius: "12px", border: "1px solid #e4e4e7", fontSize: "12.5px", resize: "none" }}
              />
              <button
                type="button"
                onClick={() => handleSubmitReview(activeOrder)}
                style={{ border: "none", borderRadius: "12px", padding: "10px", background: "#ff6b00", color: "#fff", fontSize: "13px", fontWeight: 700, cursor: "pointer" }}
              >
                发布评价
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ── 订单列表视图（按状态筛选 + 分页 ≤20 条/页 + 待确认代付 + 月度汇总） ─────────────────────────────

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "11px" }}>
      {feedback && (
        <div style={{ padding: "9px 12px", borderRadius: "12px", background: feedback.ok ? "#f0fdf4" : "#fef2f2", color: feedback.ok ? "#15803d" : "#b91c1c", fontSize: "12px", display: "flex", alignItems: "center", gap: "6px" }}>
          {feedback.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* 来自 char 的待确认代付请求（必须用户点了才付款） */}
      {pendingPayForMe.map(req => (
        <div
          key={req.id}
          style={{
            background: "#fff7ed",
            border: "1px solid #fed7aa",
            borderRadius: "16px",
            padding: "12px 13px",
            display: "flex",
            flexDirection: "column",
            gap: "7px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
            <strong style={{ fontSize: "12.5px", color: "#9a3412" }}>
              💳 {req.requesterName} 请求你代付
            </strong>
            <strong style={{ fontSize: "14px", color: "#ea580c" }}>¥{req.totalAmount}</strong>
          </div>
          <div style={{ fontSize: "12px", color: "#431407" }}>
            商品：{req.productName}{req.note ? `（留言：${req.note}）` : ""}
          </div>
          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRespondPayForMe(req.id, false)}
              style={{ flex: 1, border: "1px solid #fed7aa", background: "#fff", color: "#7c2d12", borderRadius: "10px", padding: "6px", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
            >
              拒绝
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleRespondPayForMe(req.id, true)}
              style={{ flex: 1.3, border: "none", background: "#ff6b00", color: "#fff", borderRadius: "10px", padding: "6px", fontSize: "12px", fontWeight: 700, cursor: "pointer" }}
            >
              确认代付并下单
            </button>
          </div>
        </div>
      ))}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
        <div style={{ display: "flex", gap: "6px", overflowX: "auto", paddingBottom: "2px", flex: 1 }}>
          {FILTER_TABS.map(tab => (
            <button
              key={tab.id}
              type="button"
              data-active={filterTab === tab.id ? "true" : "false"}
              className="shop-chip-btn"
              onClick={() => { setFilterTab(tab.id); setPage(1); }}
              style={{
                flexShrink: 0,
                border: "none",
                borderRadius: "999px",
                padding: "5px 11px",
                fontSize: "11.5px",
                fontWeight: filterTab === tab.id ? 700 : 500,
                background: filterTab === tab.id ? "var(--shop-btn-dark, #18181b)" : "var(--shop-surface, #fff)",
                color: filterTab === tab.id ? "#fff" : "var(--shop-ink-sub, #52525b)",
                cursor: "pointer",
              }}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={refreshNow}
          aria-label="刷新物流进度"
          className="shop-chip-btn"
          style={{ border: "1px solid var(--shop-border, #e4e4e7)", background: "var(--shop-surface, #fff)", color: "var(--shop-ink-sub, #52525b)", borderRadius: "10px", padding: "5px 8px", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "3px", flexShrink: 0, cursor: "pointer" }}
        >
          <RefreshCw size={12} /> 同步
        </button>
      </div>

      {pagedOrders.length === 0 ? (
        <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "18px", padding: "32px 16px", textAlign: "center", color: "var(--shop-ink-muted, #71717a)", fontSize: "12.5px" }}>
          <Package size={24} style={{ margin: "0 auto 8px", opacity: 0.5 }} />
          <div>当前筛选下暂无订单记录</div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {pagedOrders.map(order => {
            const first = order.items[0];
            const sw = getProductSwatch(first?.toneIdx ?? 0, first?.categoryId);
            const badge = getStatusColor(order.status);
            const visible = getVisibleLogisticsNodes(order);
            const latestNode = visible[visible.length - 1];
            const hideMystery = Boolean(order.isGift && order.giftMystery && accountId === USER_ACCOUNT_ID);
            return (
              <div
                key={order.id}
                data-rp-target={`order:${order.id}`}
                role="button"
                tabIndex={0}
                className="shop-card"
                onClick={() => { selectOrderByUser(order.id); setSubView("detail"); setFeedback(null); }}
                onKeyDown={e => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    selectOrderByUser(order.id);
                    setSubView("detail");
                  }
                }}
                style={{
                  background: "var(--shop-surface, #fff)",
                  borderRadius: "18px",
                  padding: "13px 14px",
                  boxShadow: "0 3px 14px rgba(0,0,0,0.03)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                  cursor: "pointer",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "5px", minWidth: 0 }}>
                    <strong style={{ fontSize: "13px", color: "var(--shop-ink, #18181b)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {hideMystery ? `${order.giftFromName || "TA"}的神秘礼物` : order.storeName}
                    </strong>
                    {order.isGift && (
                      <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", background: "#fdf2f8", color: "#be185d", fontWeight: 700, flexShrink: 0 }}>
                        🎁 礼物
                      </span>
                    )}
                    {order.purchasedByProxyName && (
                      <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", background: "#eef2ff", color: "#4338ca", flexShrink: 0 }}>
                        {order.purchasedByProxyName}代买
                      </span>
                    )}
                    {order.orderSource === "schedule" && (
                      <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", background: "#f0fdf4", color: "#15803d", flexShrink: 0 }}>
                        日程
                      </span>
                    )}
                  </div>
                  <span style={{ fontSize: "11px", fontWeight: 700, padding: "2px 8px", borderRadius: "999px", background: badge.bg, color: badge.fg, flexShrink: 0 }}>
                    {ORDER_STATUS_LABELS[order.status]}
                  </span>
                </div>

                <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
                  <div style={{ width: "46px", height: "46px", borderRadius: "12px", background: hideMystery ? "#fdf2f8" : sw.bg, color: hideMystery ? "#be185d" : sw.fg, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "22px", flexShrink: 0 }}>
                    {hideMystery ? "🎁" : (first?.icon || "📦")}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <strong style={{ fontSize: "12.5px", color: hideMystery ? "#831843" : "var(--shop-ink, #18181b)", display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {hideMystery
                        ? "神秘惊喜包裹（确认收货后揭晓）"
                        : `${first?.productName}${order.items.length > 1 ? ` 等 ${order.items.length} 件` : ""}`}
                    </strong>
                    <div style={{ fontSize: "11px", color: "var(--shop-ink-muted, #71717a)", marginTop: "2px" }}>
                      寄往 {order.address.cityName} · {order.address.recipientName}
                      {order.payment.kind === "subcard" ? " · 副卡" : ""}
                    </div>
                  </div>
                  <strong style={{ fontSize: "14px", color: hideMystery ? "#be185d" : "var(--shop-ink, #18181b)" }}>
                    {hideMystery ? "保密" : `¥${order.paidAmount}`}
                  </strong>
                </div>

                {latestNode && (
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11px", color: latestNode.isAnomaly ? "#dc2626" : "var(--shop-ink-sub, #52525b)", background: latestNode.isAnomaly ? "rgba(239,68,68,0.12)" : "var(--shop-surface-soft, #fafafa)", padding: "6px 9px", borderRadius: "10px" }}>
                    <Truck size={12} />
                    <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {latestNode.title}：{latestNode.detail}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {totalPages > 1 && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "12px", paddingTop: "4px" }}>
          <button type="button" disabled={safePage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))} style={{ border: "1px solid #e4e4e7", background: "#fff", borderRadius: "10px", padding: "5px 11px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "3px" }}>
            <ChevronLeft size={14} /> 上一页
          </button>
          <span style={{ fontSize: "12px", color: "#52525b" }}>{safePage} / {totalPages}</span>
          <button type="button" disabled={safePage >= totalPages} onClick={() => setPage(p => Math.min(totalPages, p + 1))} style={{ border: "1px solid #e4e4e7", background: "#fff", borderRadius: "10px", padding: "5px 11px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "3px" }}>
            下一页 <ChevronRight size={14} />
          </button>
        </div>
      )}

      {/* 超 50 单自动归并的月度购物汇总 */}
      {accountData.monthlySummaries.length > 0 && (
        <div className="shop-card" style={{ background: "var(--shop-surface, #fff)", borderRadius: "16px", padding: "12px 14px", fontSize: "11.5px", color: "var(--shop-ink-sub, #52525b)", display: "flex", flexDirection: "column", gap: "4px" }}>
          <strong style={{ color: "var(--shop-ink, #18181b)" }}>历史月度归档汇总</strong>
          {accountData.monthlySummaries.slice(0, 4).map(m => (
            <div key={m.month} style={{ display: "flex", justifyContent: "space-between" }}>
              <span>{m.month}（{m.orderCount} 单）</span>
              <strong>¥{m.totalSpent}</strong>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
