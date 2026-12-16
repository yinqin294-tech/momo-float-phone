"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AlertCircle, CheckCircle2, Headphones, Loader2, Send, ShieldCheck, X } from "lucide-react";

import { sendShopServiceMessage } from "@/lib/shop-catalog-engine";
import { executeServiceProposalOnStore } from "@/lib/shop-order-engine";
import {
  buildServiceFactsForStore,
  getStoreServiceMessages,
  updateServiceProposalStatus,
} from "@/lib/shop-storage";
import type { ShopProduct, ShopServiceMessage, ShopStore } from "@/lib/shop-types";

type ShopServiceModalProps = {
  store: ShopStore;
  product?: ShopProduct;
  onClose: () => void;
};

const QUICK_QUESTIONS = [
  "从哪里发货，大概几天到？",
  "运费和包邮政策怎么算？",
  "不合适的话支持退换货吗？",
  "请问能帮我改一下收货地址吗？",
];

export function ShopServiceModal({ store, product, onClose }: ShopServiceModalProps) {
  const [messages, setMessages] = useState<ShopServiceMessage[]>(() => getStoreServiceMessages(store.id));
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const facts = useMemo(() => buildServiceFactsForStore(store, product), [store, product]);

  useEffect(() => {
    setMessages(getStoreServiceMessages(store.id));
  }, [store.id]);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, sending]);

  async function handleSend(textOverride?: string) {
    const text = (textOverride ?? input).trim();
    if (!text || sending) return;
    setSending(true);
    setError(null);
    if (!textOverride) setInput("");
    const res = await sendShopServiceMessage({ store, userText: text, product });
    setMessages(res.messages);
    setError(res.error ?? null);
    setSending(false);
  }

  function handleFormSubmit(e: FormEvent) {
    e.preventDefault();
    void handleSend();
  }

  async function handleProposalAction(proposalId: string, decision: "confirm" | "reject") {
    const targetMsg = messages.find(m => m.proposal?.id === proposalId);
    const prop = targetMsg?.proposal;
    if (!prop) return;
    if (decision === "reject") {
      setMessages(updateServiceProposalStatus(store.id, proposalId, "rejected", "买家已取消该提议"));
      return;
    }
    setSending(true);
    const res = await executeServiceProposalOnStore({
      storeId: store.id,
      action: prop.action,
      reason: prop.reason,
      suggestedAddress: prop.suggestedAddress,
    });
    setSending(false);
    setMessages(
      updateServiceProposalStatus(
        store.id,
        proposalId,
        res.ok ? "accepted" : "rejected",
        res.note,
      ),
    );
  }

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 280,
        background: "rgba(0,0,0,0.48)",
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "center",
      }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${store.name} 客服`}
        onClick={e => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: "460px",
          height: "min(84vh, 640px)",
          background: "#f8f9fa",
          borderTopLeftRadius: "24px",
          borderTopRightRadius: "24px",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 -10px 36px rgba(0,0,0,0.22)",
        }}
      >
        {/* 顶栏 */}
        <div
          style={{
            background: "#fff",
            padding: "14px 16px",
            borderBottom: "1px solid #f0f0f2",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "10px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0 }}>
            <div
              style={{
                width: "36px",
                height: "36px",
                borderRadius: "12px",
                background: "#fff7ed",
                color: "#ea580c",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <Headphones size={18} />
            </div>
            <div style={{ minWidth: 0 }}>
              <strong style={{ fontSize: "calc(14px*var(--app-text-scale,1))", color: "#18181b", display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {store.name} · 在线客服
              </strong>
              <span style={{ fontSize: "calc(11px*var(--app-text-scale,1))", color: "#71717a" }}>
                风格：{store.serviceTone.slice(0, 22)}
              </span>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭客服"
            onClick={onClose}
            style={{
              width: "32px",
              height: "32px",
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

        {/* 代码注入的事实速览卡（事实不可由 AI 编造） */}
        <div
          style={{
            margin: "10px 14px 4px",
            background: "#fff",
            borderRadius: "14px",
            padding: "10px 12px",
            border: "1px solid #ececef",
            fontSize: "calc(11px*var(--app-text-scale,1))",
            color: "#52525b",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "5px", color: "#18181b", fontWeight: 700 }}>
            <ShieldCheck size={13} color="#16a34a" />
            <span>平台核验事实（客服以此为准）</span>
          </div>
          <div>
            发货地：{facts.shipFromCity} → {facts.destCity}（{facts.estimatedDeliveryText}）
          </div>
          <div>
            运费：{facts.shippingFeeText}
          </div>
          {product && (
            <div style={{ color: "#ea580c", fontWeight: 600 }}>
              正在咨询：{product.name}
            </div>
          )}
        </div>

        {/* 消息流 */}
        <div
          ref={listRef}
          style={{
            flex: 1,
            overflowY: "auto",
            padding: "10px 14px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          {messages.length === 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "6px" }}>
              <div
                style={{
                  alignSelf: "flex-start",
                  maxWidth: "85%",
                  background: "#fff",
                  borderRadius: "16px",
                  padding: "10px 12px",
                  fontSize: "calc(12.5px*var(--app-text-scale,1))",
                  color: "#27272a",
                  boxShadow: "0 2px 10px rgba(0,0,0,0.03)",
                  lineHeight: 1.5,
                }}
              >
                您好，欢迎光临「{store.name}」！关于发货时效、规格挑选或售后政策都可以直接问我。
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {QUICK_QUESTIONS.map(q => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void handleSend(q)}
                    style={{
                      border: "1px solid #e4e4e7",
                      background: "#fff",
                      color: "#3f3f46",
                      borderRadius: "999px",
                      padding: "5px 10px",
                      fontSize: "calc(11px*var(--app-text-scale,1))",
                      cursor: "pointer",
                    }}
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map(msg => {
            const isUser = msg.role === "user";
            return (
              <div
                key={msg.id}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  alignItems: isUser ? "flex-end" : "flex-start",
                  gap: "6px",
                }}
              >
                <div
                  style={{
                    maxWidth: "84%",
                    borderRadius: "16px",
                    padding: "10px 13px",
                    background: isUser ? "#ff6b00" : "#fff",
                    color: isUser ? "#fff" : "#27272a",
                    fontSize: "calc(12.5px*var(--app-text-scale,1))",
                    lineHeight: 1.5,
                    boxShadow: isUser ? "none" : "0 2px 10px rgba(0,0,0,0.03)",
                  }}
                >
                  {msg.text}
                </div>

                {msg.proposal && (
                  <div
                    style={{
                      maxWidth: "88%",
                      background: "#fff7ed",
                      border: "1px solid rgba(234,88,12,0.25)",
                      borderRadius: "14px",
                      padding: "10px 12px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                      fontSize: "calc(12px*var(--app-text-scale,1))",
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#9a3412" }}>
                      客服提议 · {msg.proposal.action === "refund" ? "申请退款" : "修改收货地址"}
                    </div>
                    <div style={{ color: "#431407" }}>{msg.proposal.summary}</div>
                    {msg.proposal.suggestedAddress && (
                      <div style={{ fontSize: "11px", color: "#7c2d12" }}>
                        新地址：{msg.proposal.suggestedAddress}
                      </div>
                    )}
                    {msg.proposal.status === "pending" ? (
                      <div style={{ display: "flex", gap: "8px", marginTop: "2px" }}>
                        <button
                          type="button"
                          onClick={() => void handleProposalAction(msg.proposal!.id, "reject")}
                          style={{
                            flex: 1,
                            border: "1px solid #fed7aa",
                            background: "#fff",
                            color: "#7c2d12",
                            borderRadius: "10px",
                            padding: "6px 8px",
                            fontSize: "11.5px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          暂不处理
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleProposalAction(msg.proposal!.id, "confirm")}
                          style={{
                            flex: 1.2,
                            border: "none",
                            background: "#ea580c",
                            color: "#fff",
                            borderRadius: "10px",
                            padding: "6px 8px",
                            fontSize: "11.5px",
                            fontWeight: 700,
                            cursor: "pointer",
                          }}
                        >
                          提交代码校验
                        </button>
                      </div>
                    ) : msg.proposal.status === "accepted" ? (
                      <div style={{ display: "flex", alignItems: "center", gap: "5px", fontSize: "11px", color: "#15803d" }}>
                        <CheckCircle2 size={13} />
                        <span>{msg.proposal.resolutionNote || "已通过代码校验并执行"}</span>
                      </div>
                    ) : (
                      <div style={{ fontSize: "11px", color: "#71717a" }}>
                        {msg.proposal.resolutionNote || "未执行该提议"}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {sending && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", color: "#71717a", fontSize: "12px" }}>
              <Loader2 size={14} className="animate-spin" />
              <span>客服正在输入...</span>
            </div>
          )}
        </div>

        {error && (
          <div style={{ margin: "0 14px 6px", padding: "7px 10px", borderRadius: "10px", background: "#fef2f2", color: "#b91c1c", fontSize: "11.5px", display: "flex", alignItems: "center", gap: "6px" }}>
            <AlertCircle size={13} />
            <span>{error}</span>
          </div>
        )}

        {/* 输入栏 */}
        <form
          onSubmit={handleFormSubmit}
          style={{
            background: "#fff",
            padding: "10px 12px 14px",
            borderTop: "1px solid #f0f0f2",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <input
            type="text"
            value={input}
            onChange={e => setInput(e.target.value)}
            placeholder="输入想咨询的问题..."
            style={{
              flex: 1,
              border: "1px solid #e4e4e7",
              borderRadius: "18px",
              padding: "9px 13px",
              fontSize: "calc(13px*var(--app-text-scale,1))",
              background: "#fafafa",
              color: "#18181b",
              outline: "none",
            }}
          />
          <button
            type="submit"
            disabled={sending || !input.trim()}
            aria-label="发送消息"
            style={{
              width: "38px",
              height: "38px",
              borderRadius: "50%",
              border: "none",
              background: sending || !input.trim() ? "#e4e4e7" : "#ff6b00",
              color: sending || !input.trim() ? "#a1a1aa" : "#fff",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: sending || !input.trim() ? "not-allowed" : "pointer",
              flexShrink: 0,
            }}
          >
            <Send size={16} />
          </button>
        </form>
      </div>
    </div>
  );
}
