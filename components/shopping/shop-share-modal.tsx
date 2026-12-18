"use client";

import { useMemo, useState } from "react";
import { Check, MessageCircle, Search, Send, Users, X } from "lucide-react";

import {
  listShopShareTargets,
  shareShopProductToTarget,
  type ShopShareTarget,
} from "@/lib/shop-chat-share";
import { getProductSwatch, getSkuFinalPrice } from "@/lib/shop-storage";
import type { ShopProduct, ShopSku, ShopStore } from "@/lib/shop-types";

type ShopShareModalProps = {
  product: ShopProduct;
  selectedSku?: ShopSku | null;
  store?: ShopStore | null;
  onClose: () => void;
  onShared?: (sessionId: string, targetTitle: string) => void;
};

export function ShopShareModal({
  product,
  selectedSku,
  store,
  onClose,
  onShared,
}: ShopShareModalProps) {
  const [query, setQuery] = useState("");
  const [note, setNote] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sentInfo, setSentInfo] = useState<{ sessionId: string; title: string } | null>(null);

  const shareContext = useMemo(() => {
    try {
      return listShopShareTargets();
    } catch {
      return { actorEntityId: null, actorLabel: "当前用户", targets: [] };
    }
  }, []);
  const swatch = useMemo(
    () => getProductSwatch(product.toneIdx, product.categoryId),
    [product.toneIdx, product.categoryId],
  );
  const activeSku = selectedSku ?? product.skus[0];
  const displayPrice = getSkuFinalPrice(product, activeSku);

  const filteredTargets = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return shareContext.targets;
    return shareContext.targets.filter(
      t => t.title.toLowerCase().includes(q) || t.subtitle.toLowerCase().includes(q),
    );
  }, [shareContext.targets, query]);

  const grouped = useMemo(() => {
    const recent = filteredTargets.filter(t => t.group === "recent");
    const contacts = filteredTargets.filter(t => t.group === "contacts");
    const users = filteredTargets.filter(t => t.group === "users");
    return [
      { id: "recent", label: "最近聊天", items: recent },
      { id: "contacts", label: "好友", items: contacts },
      { id: "users", label: "其他用户", items: users },
    ].filter(g => g.items.length > 0);
  }, [filteredTargets]);

  const selectedTarget: ShopShareTarget | undefined = useMemo(
    () => shareContext.targets.find(t => t.key === selectedKey),
    [shareContext.targets, selectedKey],
  );

  function handleConfirmShare() {
    if (!selectedTarget) return;
    setError(null);
    const res = shareShopProductToTarget({
      product,
      selectedSku: activeSku,
      store,
      target: selectedTarget,
      note,
      expectedActorEntityId: shareContext.actorEntityId,
    });
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setSentInfo({ sessionId: res.sessionId, title: selectedTarget.title });
    onShared?.(res.sessionId, selectedTarget.title);
  }

  function handleJumpToChat() {
    if (!sentInfo) return;
    onClose();
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("open-app", {
          detail: { appId: "chat", sessionId: sentInfo.sessionId },
        }),
      );
    }
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 295,
        background: "rgba(0,0,0,0.48)",
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
      }}
      onClick={onClose}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: "460px",
          maxHeight: "82vh",
          background: "#f8f9fa",
          borderTopLeftRadius: "24px",
          borderTopRightRadius: "24px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 -8px 30px rgba(0,0,0,0.16)",
        }}
      >
        {/* 顶栏 */}
        <div
          style={{
            background: "#fff",
            padding: "14px 18px",
            borderBottom: "1px solid #f0f0f2",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div>
            <strong style={{ fontSize: "15px", color: "#18181b", display: "block" }}>
              分享商品到聊天
            </strong>
            <span style={{ fontSize: "11px", color: "#71717a" }}>
              当前身份：{shareContext.actorLabel}
            </span>
          </div>
          <button
            type="button"
            aria-label="关闭分享弹窗"
            onClick={onClose}
            style={{
              width: "30px",
              height: "30px",
              borderRadius: "50%",
              border: "none",
              background: "#f4f4f5",
              color: "#52525b",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: "pointer",
            }}
          >
            <X size={16} />
          </button>
        </div>

        {/* 商品预览条 */}
        <div
          style={{
            background: "#fff",
            margin: "12px 14px 0",
            padding: "10px 12px",
            borderRadius: "16px",
            display: "flex",
            alignItems: "center",
            gap: "10px",
            border: "1px solid #f0f0f2",
          }}
        >
          <div
            style={{
              width: "46px",
              height: "46px",
              borderRadius: "12px",
              background: swatch.bg,
              color: swatch.fg,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: "24px",
              flexShrink: 0,
            }}
          >
            {product.icon}
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div
              style={{
                fontSize: "13px",
                fontWeight: 700,
                color: "#18181b",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {product.name}
            </div>
            <div style={{ fontSize: "11.5px", color: "#71717a", marginTop: "2px", display: "flex", gap: "8px", alignItems: "center" }}>
              <strong style={{ color: "#ea580c", fontSize: "13px" }}>¥{displayPrice}</strong>
              {activeSku?.name && <span>规格：{activeSku.name}</span>}
            </div>
          </div>
        </div>

        {sentInfo ? (
          <div
            style={{
              padding: "28px 20px 32px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "12px",
              textAlign: "center",
            }}
          >
            <div
              style={{
                width: "48px",
                height: "48px",
                borderRadius: "50%",
                background: "#dcfce7",
                color: "#16a34a",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Check size={24} />
            </div>
            <strong style={{ fontSize: "15px", color: "#18181b" }}>
              已发送给「{sentInfo.title}」
            </strong>
            <span style={{ fontSize: "12px", color: "#71717a" }}>
              商品卡片已同步至该聊天窗口，对方点击即可查看详情。
            </span>
            <div style={{ display: "flex", gap: "10px", marginTop: "6px", width: "100%" }}>
              <button
                type="button"
                onClick={onClose}
                style={{
                  flex: 1,
                  height: "40px",
                  borderRadius: "12px",
                  border: "1px solid #e4e4e7",
                  background: "#fff",
                  color: "#3f3f46",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                继续逛商城
              </button>
              <button
                type="button"
                onClick={handleJumpToChat}
                style={{
                  flex: 1,
                  height: "40px",
                  borderRadius: "12px",
                  border: "none",
                  background: "#ff6b00",
                  color: "#fff",
                  fontSize: "13px",
                  fontWeight: 700,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px",
                  cursor: "pointer",
                }}
              >
                <MessageCircle size={15} />
                去聊天查看
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* 搜索与附言 */}
            <div style={{ padding: "10px 14px 0", display: "flex", flexDirection: "column", gap: "8px" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  background: "#fff",
                  border: "1px solid #e4e4e7",
                  borderRadius: "12px",
                  padding: "0 10px",
                  height: "36px",
                }}
              >
                <Search size={14} color="#71717a" />
                <input
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="搜索聊天、好友或群聊"
                  style={{
                    flex: 1,
                    border: "none",
                    outline: "none",
                    background: "transparent",
                    fontSize: "12.5px",
                    color: "#18181b",
                  }}
                />
              </div>
              <input
                value={note}
                onChange={e => setNote(e.target.value)}
                maxLength={120}
                placeholder="给对方留句话（可选）"
                style={{
                  width: "100%",
                  height: "36px",
                  borderRadius: "12px",
                  border: "1px solid #e4e4e7",
                  background: "#fff",
                  padding: "0 12px",
                  fontSize: "12.5px",
                  color: "#18181b",
                  outline: "none",
                  boxSizing: "border-box",
                }}
              />
            </div>

            {error && (
              <div style={{ margin: "8px 14px 0", padding: "8px 12px", borderRadius: "10px", background: "#fef2f2", color: "#b91c1c", fontSize: "12px" }}>
                {error}
              </div>
            )}

            {/* 目标列表 */}
            <div style={{ flex: 1, overflowY: "auto", padding: "10px 14px 12px", display: "flex", flexDirection: "column", gap: "12px" }}>
              {grouped.length === 0 ? (
                <div style={{ background: "#fff", borderRadius: "14px", padding: "28px 16px", textAlign: "center", color: "#71717a", fontSize: "12.5px" }}>
                  当前身份下暂无可分享的聊天对象。
                </div>
              ) : (
                grouped.map(group => (
                  <div key={group.id} style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    <span style={{ fontSize: "11px", fontWeight: 700, color: "#71717a", paddingLeft: "4px" }}>
                      {group.label}
                    </span>
                    {group.items.map(target => {
                      const active = selectedKey === target.key;
                      return (
                        <button
                          key={target.key}
                          type="button"
                          onClick={() => setSelectedKey(target.key)}
                          style={{
                            width: "100%",
                            border: active ? "1.5px solid #ff6b00" : "1px solid #ececef",
                            background: active ? "#fff7ed" : "#fff",
                            borderRadius: "14px",
                            padding: "9px 11px",
                            display: "flex",
                            alignItems: "center",
                            gap: "10px",
                            textAlign: "left",
                            cursor: "pointer",
                          }}
                        >
                          <div
                            style={{
                              width: "36px",
                              height: "36px",
                              borderRadius: "50%",
                              background: target.isGroup ? "#eef2ff" : "#f4f4f5",
                              color: target.isGroup ? "#4f46e5" : "#52525b",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              overflow: "hidden",
                              flexShrink: 0,
                              fontSize: "14px",
                              fontWeight: 700,
                            }}
                          >
                            {target.avatar ? (
                              <img src={target.avatar} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                            ) : target.isGroup ? (
                              <Users size={16} />
                            ) : (
                              target.title.slice(0, 1)
                            )}
                          </div>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: "13px",
                                fontWeight: 700,
                                color: "#18181b",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {target.title}
                            </div>
                            <div
                              style={{
                                fontSize: "11px",
                                color: "#71717a",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {target.subtitle}
                            </div>
                          </div>
                          <div
                            style={{
                              width: "20px",
                              height: "20px",
                              borderRadius: "50%",
                              border: active ? "none" : "1.5px solid #d4d4d8",
                              background: active ? "#ff6b00" : "transparent",
                              color: "#fff",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              flexShrink: 0,
                            }}
                          >
                            {active && <Check size={12} />}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            {/* 底部发送按钮 */}
            <div
              style={{
                background: "#fff",
                borderTop: "1px solid #f0f0f2",
                padding: "10px 14px calc(12px + env(safe-area-inset-bottom, 0px))",
              }}
            >
              <button
                type="button"
                disabled={!selectedTarget}
                onClick={handleConfirmShare}
                style={{
                  width: "100%",
                  height: "42px",
                  borderRadius: "14px",
                  border: "none",
                  background: selectedTarget ? "#ff6b00" : "#e4e4e7",
                  color: selectedTarget ? "#fff" : "#a1a1aa",
                  fontSize: "13.5px",
                  fontWeight: 700,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px",
                  cursor: selectedTarget ? "pointer" : "not-allowed",
                }}
              >
                <Send size={15} />
                {selectedTarget ? `发送给「${selectedTarget.title}」` : "请选择分享对象"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
