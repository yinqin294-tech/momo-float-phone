"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Check,
  CloudRain,
  CreditCard,
  Loader2,
  MapPin,
  Plus,
  Trash2,
  Truck,
  UserCheck,
  Wallet,
  X,
} from "lucide-react";

import { USER_ACCOUNT_ID } from "@/lib/account-types";
import { loadCharacters } from "@/lib/character-storage";
import { loadUserIdentities } from "@/lib/settings-storage";
import { getActiveChatActor } from "@/lib/chat-scope-storage";
import { makeUserEntityId } from "@/lib/entity-id";
import { listFacingMapAddressOptions, type ShopMapLocationOption } from "@/lib/shop-geo-engine";
import {
  deleteShopAddress,
  ensureShopAddresses,
  listShopPaymentOptions,
  placeShopOrder,
  previewShopCheckout,
  setDefaultShopAddress,
  upsertShopAddress,
} from "@/lib/shop-order-engine";
import { pickBestCouponForCheckout } from "@/lib/shop-promo-engine";
import type { ShopAddress, ShopOrder, ShopOrderItem, ShopRecipientKind } from "@/lib/shop-types";

type ShopCheckoutModalProps = {
  items: ShopOrderItem[];
  clearCartKeys?: string[];
  flashSaleItemId?: string;
  mode?: "checkout" | "address_only";
  accountId?: string;
  onClose: () => void;
  onOrderCreated?: (order: ShopOrder) => void;
};

export function ShopCheckoutModal({
  items,
  clearCartKeys,
  flashSaleItemId,
  mode = "checkout",
  accountId = USER_ACCOUNT_ID,
  onClose,
  onOrderCreated,
}: ShopCheckoutModalProps) {
  const [addresses, setAddresses] = useState<ShopAddress[]>(() => ensureShopAddresses(accountId));
  const [selectedAddressId, setSelectedAddressId] = useState<string>(
    () => ensureShopAddresses(accountId).find(a => a.isDefault)?.id || ensureShopAddresses(accountId)[0]?.id || "",
  );
  const [paymentOptions, setPaymentOptions] = useState(() => listShopPaymentOptions(accountId));
  const [selectedPaymentId, setSelectedPaymentId] = useState<string>("self");
  const [isGift, setIsGift] = useState(false);
  const [giftNote, setGiftNote] = useState("");
  const [selectedCouponId, setSelectedCouponId] = useState<string | "auto" | "none">("auto");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 新增地址面板状态
  const [addingAddress, setAddingAddress] = useState(false);
  const activeActor = useMemo(() => getActiveChatActor(), []);
  const userIdentities = useMemo(() => loadUserIdentities(), []);
  const [recipientKind, setRecipientKind] = useState<ShopRecipientKind>("user");
  const [recipientUserId, setRecipientUserId] = useState<string>(() => activeActor.ownerUserId || userIdentities[0]?.id || "");
  const [recipientCharId, setRecipientCharId] = useState<string>("");
  const [recipientName, setRecipientName] = useState(() => activeActor.ownerIdentity?.name || "我");
  const [cityName, setCityName] = useState("");
  const [placeName, setPlaceName] = useState("");
  const [note, setNote] = useState("");
  const [selectedMapOpt, setSelectedMapOpt] = useState<ShopMapLocationOption | null>(null);
  const [savingAddr, setSavingAddr] = useState(false);

  const characters = useMemo(() => loadCharacters(), []);
  const mapOptions = useMemo(() => listFacingMapAddressOptions(), []);

  useEffect(() => {
    setPaymentOptions(listShopPaymentOptions(accountId));
  }, [accountId]);

  const activeAddress = useMemo(
    () => addresses.find(a => a.id === selectedAddressId) ?? addresses[0] ?? null,
    [addresses, selectedAddressId],
  );

  const basePreview = useMemo(() => {
    if (mode !== "checkout" || items.length === 0 || !activeAddress) return null;
    return previewShopCheckout({ items, address: activeAddress, accountId });
  }, [mode, items, activeAddress, accountId]);

  const couponEval = useMemo(() => {
    if (!basePreview) return { bestCoupon: null, discountAmount: 0, eligibleCoupons: [] };
    return pickBestCouponForCheckout({
      accountId,
      items,
      goodsAmount: basePreview.goodsAmount,
      shippingFee: basePreview.shippingFee,
    });
  }, [accountId, items, basePreview]);

  const resolvedCouponId = selectedCouponId === "none"
    ? null
    : selectedCouponId === "auto"
      ? couponEval.bestCoupon?.id ?? null
      : selectedCouponId;

  const preview = useMemo(() => {
    if (mode !== "checkout" || items.length === 0 || !activeAddress) return null;
    return previewShopCheckout({ items, address: activeAddress, couponId: resolvedCouponId, accountId });
  }, [mode, items, activeAddress, resolvedCouponId, accountId]);

  const activePayment = useMemo(
    () => paymentOptions.find(p => p.id === selectedPaymentId) ?? paymentOptions[0],
    [paymentOptions, selectedPaymentId],
  );

  const canPay = Boolean(preview && activePayment && activePayment.availableAmount >= preview.paidAmount);

  function applyMapOption(opt: ShopMapLocationOption) {
    setSelectedMapOpt(opt);
    setCityName(opt.cityName);
    setPlaceName(opt.placeName);
  }

  async function handleSaveAddress() {
    if (!cityName.trim() || !placeName.trim()) {
      setError("请填写城市和收货地点。");
      return;
    }
    setSavingAddr(true);
    setError(null);
    const resolvedUserRecipientId = recipientUserId
      ? makeUserEntityId(recipientUserId)
      : (activeActor.ownerUserEntityId || "user");
    const res = await upsertShopAddress(
      {
        recipientKind,
        recipientId: recipientKind === "character"
          ? recipientCharId || undefined
          : recipientKind === "user"
            ? resolvedUserRecipientId
            : undefined,
        recipientName: recipientName.trim() || "收件人",
        cityName: cityName.trim(),
        placeName: placeName.trim(),
        atlasId: selectedMapOpt?.atlasId,
        placeId: selectedMapOpt?.placeId,
        x: selectedMapOpt?.x,
        y: selectedMapOpt?.y,
        note: note.trim() || undefined,
        isDefault: addresses.length === 0,
      },
      accountId,
    );
    setSavingAddr(false);
    if (!res.ok || !res.address) {
      setError(res.error || "保存地址失败。");
      return;
    }
    const nextList = ensureShopAddresses(accountId);
    setAddresses(nextList);
    setSelectedAddressId(res.address.id);
    setAddingAddress(false);
    setCityName("");
    setPlaceName("");
    setNote("");
    setSelectedMapOpt(null);
  }

  async function handleConfirmOrder() {
    if (!activeAddress || !activePayment || !preview || submitting) return;
    setSubmitting(true);
    setError(null);

    const paymentChoice = activePayment.kind === "subcard" && activePayment.cardId
      ? {
          kind: "subcard" as const,
          ownerAccountId: activePayment.ownerAccountId,
          cardId: activePayment.cardId,
          cardLabel: activePayment.cardLabel || activePayment.title,
        }
      : { kind: "self" as const };

    if (isGift && activeAddress.recipientKind !== "character") {
      setError("选择「赠送礼物」时，请先选择一位角色的收货地址。");
      setSubmitting(false);
      return;
    }

    const res = await placeShopOrder({
      buyerAccountId: accountId,
      items,
      address: activeAddress,
      paymentChoice,
      couponId: resolvedCouponId,
      flashSaleItemId,
      isGift,
      giftNote: isGift ? giftNote.trim() || undefined : undefined,
      clearCartKeys,
    });
    setSubmitting(false);
    if (!res.ok || !res.order) {
      setError(res.error || "下单失败。");
      setPaymentOptions(listShopPaymentOptions(accountId));
      return;
    }
    onOrderCreated?.(res.order);
    onClose();
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 290,
        background: "rgba(0,0,0,0.5)",
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
      }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === "address_only" ? "地址簿管理" : "确认下单"}
        onClick={e => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: "460px",
          maxHeight: "88vh",
          background: "#f8f9fa",
          borderTopLeftRadius: "24px",
          borderTopRightRadius: "24px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 -12px 36px rgba(0,0,0,0.22)",
        }}
      >
        {/* 顶栏 */}
        <div style={{ background: "#fff", padding: "14px 18px", borderBottom: "1px solid #f0f0f2", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <strong style={{ fontSize: "calc(15px*var(--app-text-scale,1))", color: "#18181b" }}>
            {mode === "address_only" ? `收货地址簿 (${addresses.length}/10)` : "确认订单与付款"}
          </strong>
          <button
            type="button"
            onClick={onClose}
            style={{ width: "30px", height: "30px", borderRadius: "50%", border: "none", background: "#f4f4f5", color: "#52525b", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer" }}
          >
            <X size={16} />
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "14px 16px 20px", display: "flex", flexDirection: "column", gap: "14px" }}>
          {/* 1. 收货地址簿选择 / 管理 */}
          <div style={{ background: "#fff", borderRadius: "18px", padding: "14px", display: "flex", flexDirection: "column", gap: "10px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, fontSize: "13px", color: "#18181b" }}>
                <MapPin size={15} color="#ea580c" />
                <span>收货地址（支持面对面地图地点 / 寄给角色）</span>
              </div>
              <button
                type="button"
                onClick={() => setAddingAddress(v => !v)}
                style={{ border: "none", background: "#fff7ed", color: "#ea580c", borderRadius: "10px", padding: "4px 9px", fontSize: "11.5px", fontWeight: 700, display: "inline-flex", alignItems: "center", gap: "3px", cursor: "pointer" }}
              >
                <Plus size={12} /> {addingAddress ? "收起" : "新增地址"}
              </button>
            </div>

            {addingAddress && (
              <div style={{ background: "#fafafa", borderRadius: "14px", padding: "11px", border: "1px solid #ececef", display: "flex", flexDirection: "column", gap: "8px" }}>
                <div style={{ display: "flex", gap: "6px" }}>
                  {([
                    { k: "user", label: "本人" },
                    { k: "character", label: "角色" },
                    { k: "npc", label: "NPC" },
                  ] as const).map(opt => (
                    <button
                      key={opt.k}
                      type="button"
                      onClick={() => {
                        setRecipientKind(opt.k);
                        if (opt.k === "user") {
                          setRecipientName("我");
                          setRecipientCharId("");
                        } else if (opt.k === "character" && characters[0]) {
                          setRecipientCharId(characters[0].id);
                          setRecipientName(characters[0].name);
                        } else {
                          setRecipientName("");
                          setRecipientCharId("");
                        }
                      }}
                      style={{
                        flex: 1,
                        padding: "6px",
                        borderRadius: "10px",
                        border: recipientKind === opt.k ? "1.5px solid #ff6b00" : "1px solid #e4e4e7",
                        background: recipientKind === opt.k ? "#fff7ed" : "#fff",
                        color: recipientKind === opt.k ? "#c2410c" : "#52525b",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {recipientKind === "user" && userIdentities.length > 1 && (
                  <select
                    value={recipientUserId}
                    onChange={e => {
                      const u = userIdentities.find(item => item.id === e.target.value);
                      setRecipientUserId(e.target.value);
                      if (u) setRecipientName(u.name || "用户");
                    }}
                    style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                  >
                    {userIdentities.map(u => (
                      <option key={u.id} value={u.id}>
                        {u.name || "未命名用户"}{u.id === activeActor.ownerUserId ? "（当前用户）" : "（其他用户）"}
                      </option>
                    ))}
                  </select>
                )}

                {recipientKind === "character" && characters.length > 0 && (
                  <select
                    value={recipientCharId}
                    onChange={e => {
                      const ch = characters.find(c => c.id === e.target.value);
                      setRecipientCharId(e.target.value);
                      if (ch) setRecipientName(ch.name);
                    }}
                    style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                  >
                    {characters.map(c => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                )}

                <input
                  type="text"
                  value={recipientName}
                  onChange={e => setRecipientName(e.target.value)}
                  placeholder="收件人姓名"
                  style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />

                {mapOptions.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    <span style={{ fontSize: "11px", color: "#71717a" }}>从「面对面」地图快速导入地点：</span>
                    <div style={{ display: "flex", gap: "6px", overflowX: "auto", paddingBottom: "2px" }}>
                      {mapOptions.slice(0, 12).map(opt => (
                        <button
                          key={opt.key}
                          type="button"
                          onClick={() => applyMapOption(opt)}
                          style={{
                            flexShrink: 0,
                            border: selectedMapOpt?.key === opt.key ? "1.5px solid #ff6b00" : "1px solid #e4e4e7",
                            background: selectedMapOpt?.key === opt.key ? "#fff7ed" : "#fff",
                            borderRadius: "999px",
                            padding: "4px 9px",
                            fontSize: "11px",
                            color: "#27272a",
                            cursor: "pointer",
                          }}
                        >
                          {opt.cityName} · {opt.placeName.slice(0, 12)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1.6fr", gap: "6px" }}>
                  <input
                    type="text"
                    value={cityName}
                    onChange={e => setCityName(e.target.value)}
                    placeholder="城市（可写虚构城）"
                    style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                  />
                  <input
                    type="text"
                    value={placeName}
                    onChange={e => setPlaceName(e.target.value)}
                    placeholder="具体地点 / 小区 / 门牌"
                    style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                  />
                </div>

                <input
                  type="text"
                  value={note}
                  onChange={e => setNote(e.target.value)}
                  placeholder="备注（选填，如：放门卫/轻拿轻放）"
                  style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #e4e4e7", background: "#fff", fontSize: "12px" }}
                />

                <button
                  type="button"
                  disabled={savingAddr}
                  onClick={() => void handleSaveAddress()}
                  style={{ border: "none", borderRadius: "10px", padding: "8px", background: "#18181b", color: "#fff", fontSize: "12px", fontWeight: 700, cursor: "pointer" }}
                >
                  {savingAddr ? "正在校验城市并保存..." : "保存到地址簿"}
                </button>
              </div>
            )}

            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {addresses.map(addr => {
                const active = activeAddress?.id === addr.id;
                return (
                  <div
                    key={addr.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedAddressId(addr.id)}
                    style={{
                      border: active && mode === "checkout" ? "1.5px solid #ff6b00" : "1px solid #ececef",
                      background: active && mode === "checkout" ? "#fff7ed" : "#fafafa",
                      borderRadius: "14px",
                      padding: "10px 12px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <strong style={{ fontSize: "12.5px", color: "#18181b" }}>{addr.recipientName}</strong>
                        <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", background: addr.recipientKind === "character" ? "#eef2ff" : "#f4f4f5", color: addr.recipientKind === "character" ? "#4338ca" : "#52525b" }}>
                          {addr.recipientKind === "character" ? "寄给角色" : addr.recipientKind === "npc" ? "NPC" : "本人"}
                        </span>
                        {addr.isDefault && (
                          <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", background: "#ffedd5", color: "#c2410c", fontWeight: 700 }}>
                            默认
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: "11.5px", color: "#52525b", marginTop: "3px" }}>
                        {addr.cityName} · {addr.placeName}
                      </div>
                      {addr.note && <div style={{ fontSize: "10.5px", color: "#a1a1aa", marginTop: "2px" }}>{addr.note}</div>}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                      {mode === "address_only" && !addr.isDefault && (
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            setAddresses(setDefaultShopAddress(addr.id, accountId));
                          }}
                          style={{ border: "1px solid #e4e4e7", background: "#fff", color: "#52525b", borderRadius: "8px", padding: "3px 7px", fontSize: "10.5px", cursor: "pointer" }}
                        >
                          设默认
                        </button>
                      )}
                      {addresses.length > 1 && (
                        <button
                          type="button"
                          aria-label="删除地址"
                          onClick={e => {
                            e.stopPropagation();
                            setAddresses(deleteShopAddress(addr.id, accountId));
                          }}
                          style={{ border: "none", background: "transparent", color: "#a1a1aa", cursor: "pointer" }}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                      {mode === "checkout" && active && <Check size={16} color="#ea580c" strokeWidth={2.8} />}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {mode === "checkout" && preview && (
            <>
              {/* 1.5 阶段 C：作为礼物赠送给角色 */}
              <div style={{ background: "#fff", borderRadius: "18px", padding: "13px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                  <div>
                    <strong style={{ fontSize: "13px", color: "#18181b", display: "block" }}>🎁 作为礼物赠送给 TA</strong>
                    <span style={{ fontSize: "11px", color: "#71717a" }}>寄往角色地址，签收后触发礼物反应并记入礼物交易</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const nextGift = !isGift;
                      setIsGift(nextGift);
                      setError(null);
                      if (nextGift && activeAddress?.recipientKind !== "character") {
                        const firstCharAddr = addresses.find(a => a.recipientKind === "character");
                        if (firstCharAddr) setSelectedAddressId(firstCharAddr.id);
                      }
                    }}
                    style={{
                      border: "none",
                      borderRadius: "999px",
                      padding: "6px 12px",
                      background: isGift ? "#ff6b00" : "#f4f4f5",
                      color: isGift ? "#fff" : "#52525b",
                      fontSize: "11.5px",
                      fontWeight: 700,
                      cursor: "pointer",
                      flexShrink: 0,
                    }}
                  >
                    {isGift ? "已选赠送" : "选为礼物"}
                  </button>
                </div>
                {isGift && (
                  <input
                    type="text"
                    value={giftNote}
                    onChange={e => setGiftNote(e.target.value)}
                    placeholder="附上一句礼物卡片留言（选填）..."
                    style={{ padding: "8px 10px", borderRadius: "10px", border: "1px solid #fed7aa", background: "#fff7ed", fontSize: "12px", color: "#431407" }}
                  />
                )}
              </div>

              {/* 2. 支付方式（本人余额或持有副卡） */}
              <div style={{ background: "#fff", borderRadius: "18px", padding: "14px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, fontSize: "13px", color: "#18181b" }}>
                  <Wallet size={15} color="#ea580c" />
                  <span>支付方式（资金守恒 · 分类 shop）</span>
                </div>
                {paymentOptions.map(opt => {
                  const active = activePayment?.id === opt.id;
                  const enough = opt.availableAmount >= preview.paidAmount;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => { setSelectedPaymentId(opt.id); setError(null); }}
                      style={{
                        width: "100%",
                        textAlign: "left",
                        border: active ? "1.5px solid #ff6b00" : "1px solid #ececef",
                        background: active ? "#fff7ed" : "#fafafa",
                        borderRadius: "14px",
                        padding: "10px 12px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "10px",
                        cursor: "pointer",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "9px", minWidth: 0 }}>
                        {opt.kind === "subcard" ? <CreditCard size={18} color="#ea580c" /> : <UserCheck size={18} color="#ea580c" />}
                        <div style={{ minWidth: 0 }}>
                          <strong style={{ fontSize: "12.5px", color: "#18181b", display: "block" }}>{opt.title}</strong>
                          <span style={{ fontSize: "11px", color: "#71717a" }}>{opt.subtitle}</span>
                        </div>
                      </div>
                      {!enough ? (
                        <span style={{ fontSize: "11px", color: "#dc2626", fontWeight: 700, flexShrink: 0 }}>额度/余额不足</span>
                      ) : active ? (
                        <Check size={16} color="#ea580c" strokeWidth={2.8} />
                      ) : null}
                    </button>
                  );
                })}
              </div>

              {/* 2.5 阶段 D：优惠券选择（自动选最优券，支持手动切换或不选） */}
              <div style={{ background: "#fff", borderRadius: "18px", padding: "13px 14px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12.5px" }}>
                  <strong style={{ color: "#18181b" }}>🎟️ 优惠券（自动最优）</strong>
                  <span style={{ fontSize: "11px", color: couponEval.eligibleCoupons.length > 0 ? "#ea580c" : "#71717a", fontWeight: 600 }}>
                    {couponEval.eligibleCoupons.length > 0 ? `${couponEval.eligibleCoupons.length} 张可用` : "暂无可用券"}
                  </span>
                </div>
                {couponEval.eligibleCoupons.length > 0 && (
                  <div style={{ display: "flex", gap: "6px", overflowX: "auto", paddingBottom: "2px" }}>
                    <button
                      type="button"
                      onClick={() => setSelectedCouponId("none")}
                      style={{
                        flexShrink: 0,
                        border: selectedCouponId === "none" ? "1.5px solid #18181b" : "1px solid #e4e4e7",
                        background: selectedCouponId === "none" ? "#f4f4f5" : "#fff",
                        borderRadius: "10px",
                        padding: "5px 9px",
                        fontSize: "11px",
                        color: "#52525b",
                        cursor: "pointer",
                      }}
                    >
                      不使用
                    </button>
                    {couponEval.eligibleCoupons.map(({ coupon, discount }) => {
                      const active = resolvedCouponId === coupon.id;
                      return (
                        <button
                          key={coupon.id}
                          type="button"
                          onClick={() => setSelectedCouponId(coupon.id)}
                          style={{
                            flexShrink: 0,
                            border: active ? "1.5px solid #ff6b00" : "1px solid #fed7aa",
                            background: active ? "#fff7ed" : "#fff",
                            borderRadius: "10px",
                            padding: "5px 9px",
                            fontSize: "11px",
                            color: active ? "#c2410c" : "#7c2d12",
                            fontWeight: active ? 700 : 500,
                            cursor: "pointer",
                          }}
                        >
                          {coupon.title} (-¥{discount})
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 3. 金额明细与预计送达 */}
              <div style={{ background: "#fff", borderRadius: "18px", padding: "14px", display: "flex", flexDirection: "column", gap: "8px", fontSize: "12.5px", color: "#3f3f46" }}>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>商品总价（{items.reduce((s, i) => s + i.quantity, 0)} 件）</span>
                  <strong>¥{preview.goodsAmount}</strong>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>运费（{preview.originCityName} → {preview.destCityName} · {preview.distanceLabel}）</span>
                  <strong>{preview.shippingFee === 0 ? "免运费" : `¥${preview.shippingFee}`}</strong>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>活动优惠</span>
                  <span>-¥{preview.discountAmount}</span>
                </div>
                <div style={{ borderTop: "1px dashed #e4e4e7", paddingTop: "8px", display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                  <strong style={{ color: "#18181b" }}>实付金额</strong>
                  <strong style={{ fontSize: "20px", color: "#ea580c" }}>¥{preview.paidAmount}</strong>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "#52525b", background: "#fafafa", padding: "8px 10px", borderRadius: "10px" }}>
                  <Truck size={14} color="#ea580c" />
                  <span>{preview.etaText}（预计 {preview.estimatedDeliveryAt.slice(5, 10)} 送达）</span>
                </div>
                {preview.isExtremeWeather && (
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "#b45309", background: "#fffbeb", padding: "8px 10px", borderRadius: "10px" }}>
                    <CloudRain size={14} />
                    <span>目的城市今日「{preview.weatherLabel}」，极端天气下物流延误概率上升。</span>
                  </div>
                )}
              </div>
            </>
          )}

          {error && (
            <div style={{ padding: "9px 12px", borderRadius: "12px", background: "#fef2f2", color: "#b91c1c", fontSize: "12px", display: "flex", alignItems: "center", gap: "6px" }}>
              <AlertCircle size={14} />
              <span>{error}</span>
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        {mode === "checkout" && preview && (
          <div style={{ background: "#fff", padding: "12px 16px 16px", borderTop: "1px solid #f0f0f2", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px" }}>
            <div>
              <div style={{ fontSize: "11px", color: "#71717a" }}>确认付款后扣减库存</div>
              <strong style={{ fontSize: "19px", color: "#ea580c" }}>¥{preview.paidAmount}</strong>
            </div>
            <button
              type="button"
              disabled={!canPay || submitting || !activeAddress}
              onClick={() => void handleConfirmOrder()}
              style={{
                border: "none",
                borderRadius: "14px",
                padding: "11px 22px",
                background: canPay && !submitting ? "#ff6b00" : "#e4e4e7",
                color: canPay && !submitting ? "#fff" : "#a1a1aa",
                fontSize: "13.5px",
                fontWeight: 700,
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                cursor: canPay && !submitting ? "pointer" : "not-allowed",
              }}
            >
              {submitting && <Loader2 size={15} className="animate-spin" />}
              {submitting ? "正在扣款下单..." : "确认付款"}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
