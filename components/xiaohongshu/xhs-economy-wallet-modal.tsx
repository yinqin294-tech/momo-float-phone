"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDownToLine,
  Coins,
  CreditCard,
  Crown,
  Gift,
  History,
  SlidersHorizontal,
  Sparkles,
  Wallet,
  X,
} from "lucide-react";

import { ACCOUNT_UPDATED_EVENT } from "@/lib/account-storage";
import {
  XHS_COINS_PER_CNY,
  XHS_GIFT_CATEGORIES,
  XHS_HOST_SHARE_RATIO,
  computeWithdrawableCny,
  getEffectiveXhsGifts,
  getUserRealFundingSnapshot,
  getWealthBadgeTier,
  getWealthLevelProgress,
  rechargeXhsCoinsFromRealAccount,
  withdrawHostEarningsToRealAccount,
  type RealFundingBankCardSummary,
} from "@/lib/xiaohongshu-economy";
import {
  XHS_V2_UPDATED_EVENT,
  loadXhsEconomyBucket,
} from "@/lib/xiaohongshu-v2-storage";
import type { XhsEconomyBucket, XhsGiftCategory } from "@/lib/xiaohongshu-v2-types";
import { XhsGiftWorkshopModal, useXhsGiftImageMap } from "./xhs-gift-workshop-modal";

type Props = {
  ownerUserId: string;
  initialTab?: "recharge" | "withdraw" | "ledger";
  /** 反查用户手机时只读锁定：严禁充值、提现与修改礼物工坊 */
  readOnly?: boolean;
  onClose: () => void;
  onUpdated?: (economy: XhsEconomyBucket) => void;
  onNotice?: (message: string) => void;
};

const RECHARGE_PRESETS_CNY = [6, 30, 68, 128, 328, 648];

function formatTimeShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mi = String(date.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function XhsEconomyWalletModal({
  ownerUserId,
  initialTab = "recharge",
  readOnly = false,
  onClose,
  onUpdated,
  onNotice,
}: Props) {
  const [tab, setTab] = useState<"recharge" | "withdraw" | "ledger">(readOnly ? "ledger" : initialTab);
  const [economy, setEconomy] = useState<XhsEconomyBucket>(() => {
    try {
      return loadXhsEconomyBucket(ownerUserId);
    } catch {
      return {
        coins: 0,
        withdrawableBeans: 0,
        totalSpentCoins: 0,
        wealthLevel: 1,
        ledger: [],
        updatedAt: new Date().toISOString(),
      };
    }
  });
  const [walletCash, setWalletCash] = useState<number>(0);
  const [bankCards, setBankCards] = useState<RealFundingBankCardSummary[]>([]);

  const [rechargeCny, setRechargeCny] = useState<number>(30);
  const [customRecharge, setCustomRecharge] = useState<string>("");
  const [rechargeChannel, setRechargeChannel] = useState<"wallet" | "bank_card">("wallet");
  const [selectedRechargeCardId, setSelectedRechargeCardId] = useState<string>("");

  const [withdrawCnyInput, setWithdrawCnyInput] = useState<string>("");
  const [withdrawChannel, setWithdrawChannel] = useState<"wallet" | "bank_card">("wallet");
  const [selectedWithdrawCardId, setSelectedWithdrawCardId] = useState<string>("");

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [giftCategoryFilter, setGiftCategoryFilter] = useState<"all" | XhsGiftCategory>("all");
  const [workshopOpen, setWorkshopOpen] = useState(false);

  const effectiveGifts = useMemo(
    () => getEffectiveXhsGifts(ownerUserId, { includeHidden: false, economy }),
    [ownerUserId, economy],
  );
  const giftImageMap = useXhsGiftImageMap(effectiveGifts);
  const displayedGifts = useMemo(
    () => (giftCategoryFilter === "all" ? effectiveGifts : effectiveGifts.filter(g => g.category === giftCategoryFilter)),
    [effectiveGifts, giftCategoryFilter],
  );

  const refreshSnapshots = useCallback(() => {
    try {
      const nextEco = loadXhsEconomyBucket(ownerUserId);
      setEconomy({
        coins: Number.isFinite(Number(nextEco?.coins)) ? Math.max(0, Math.round(Number(nextEco.coins))) : 0,
        withdrawableBeans: Number.isFinite(Number(nextEco?.withdrawableBeans)) ? Math.max(0, Math.round(Number(nextEco.withdrawableBeans))) : 0,
        totalSpentCoins: Number.isFinite(Number(nextEco?.totalSpentCoins)) ? Math.max(0, Math.round(Number(nextEco.totalSpentCoins))) : 0,
        wealthLevel: Number.isFinite(Number(nextEco?.wealthLevel)) ? Math.max(1, Math.min(60, Math.round(Number(nextEco.wealthLevel)))) : 1,
        ledger: Array.isArray(nextEco?.ledger) ? nextEco.ledger : [],
        ...(nextEco?.giftCatalogOverrides ? { giftCatalogOverrides: nextEco.giftCatalogOverrides } : {}),
        updatedAt: nextEco?.updatedAt || new Date().toISOString(),
      });
    } catch {
      // keep safe default state
    }
    try {
      const funding = getUserRealFundingSnapshot(ownerUserId);
      const safeCards = Array.isArray(funding?.bankCards) ? funding.bankCards : [];
      setWalletCash(Number.isFinite(Number(funding?.walletCash)) ? Math.max(0, Math.round(Number(funding.walletCash))) : 0);
      setBankCards(safeCards);
      if (safeCards.length > 0) {
        setSelectedRechargeCardId(prev =>
          safeCards.some(c => c.id === prev) ? prev : safeCards[0].id,
        );
        setSelectedWithdrawCardId(prev =>
          safeCards.some(c => c.id === prev) ? prev : safeCards[0].id,
        );
      } else {
        setSelectedRechargeCardId("");
        setSelectedWithdrawCardId("");
      }
    } catch {
      setWalletCash(0);
      setBankCards([]);
      setSelectedRechargeCardId("");
      setSelectedWithdrawCardId("");
    }
  }, [ownerUserId]);

  useEffect(() => {
    refreshSnapshots();
    if (typeof window === "undefined") return;
    const onAccount = () => refreshSnapshots();
    const onV2 = () => refreshSnapshots();
    window.addEventListener(ACCOUNT_UPDATED_EVENT, onAccount);
    window.addEventListener(XHS_V2_UPDATED_EVENT, onV2);
    return () => {
      window.removeEventListener(ACCOUNT_UPDATED_EVENT, onAccount);
      window.removeEventListener(XHS_V2_UPDATED_EVENT, onV2);
    };
  }, [refreshSnapshots]);

  const progress = getWealthLevelProgress(economy.totalSpentCoins);
  const badge = getWealthBadgeTier(progress.level);
  const withdrawableCny = computeWithdrawableCny(economy.withdrawableBeans);
  const effectiveRechargeCny = customRecharge.trim()
    ? Math.max(0, Math.round(Number(customRecharge) || 0))
    : rechargeCny;

  const handleConfirmRecharge = () => {
    if (readOnly) {
      setErrorMsg("当前为只读查看模式，禁止充值或动用用户资金。");
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    if (effectiveRechargeCny <= 0) {
      setErrorMsg("请输入大于 0 的整数充值金额（元）。");
      return;
    }
    if (rechargeChannel === "bank_card" && !selectedRechargeCardId) {
      setErrorMsg("当前名下暂无可用银行卡，请先选择钱包零钱或前往金融 APP 开卡。");
      return;
    }
    const res = rechargeXhsCoinsFromRealAccount({
      ownerUserId,
      cnyAmount: effectiveRechargeCny,
      channel: rechargeChannel,
      bankCardId: rechargeChannel === "bank_card" ? selectedRechargeCardId : undefined,
    });
    if (!res.ok || !res.economy) {
      setErrorMsg(res.error || "充值失败，请检查余额。");
      return;
    }
    refreshSnapshots();
    onUpdated?.(res.economy);
    const tip = `充值成功！已到账 ${res.addedCoins} 薯币（实付 ¥${effectiveRechargeCny}）`;
    setSuccessMsg(tip);
    setCustomRecharge("");
    onNotice?.(tip);
  };

  const handleConfirmWithdraw = () => {
    if (readOnly) {
      setErrorMsg("当前为只读查看模式，禁止提现或动用用户资金。");
      return;
    }
    setErrorMsg(null);
    setSuccessMsg(null);
    if (withdrawableCny < 1) {
      setErrorMsg("可提现金额不足 ¥1（满 20 薯币打赏收益即可提现 ¥1）。");
      return;
    }
    const parsedAmount = withdrawCnyInput.trim()
      ? Math.round(Number(withdrawCnyInput) || 0)
      : withdrawableCny;
    if (parsedAmount < 1 || parsedAmount > withdrawableCny) {
      setErrorMsg(`请输入 ¥1 ~ ¥${withdrawableCny} 之间的整数金额。`);
      return;
    }
    if (withdrawChannel === "bank_card" && !selectedWithdrawCardId) {
      setErrorMsg("名下暂无可入账银行卡，请选择提现至钱包零钱。");
      return;
    }
    const res = withdrawHostEarningsToRealAccount({
      ownerUserId,
      cnyAmount: parsedAmount,
      channel: withdrawChannel,
      bankCardId: withdrawChannel === "bank_card" ? selectedWithdrawCardId : undefined,
    });
    if (!res.ok || !res.economy) {
      setErrorMsg(res.error || "提现失败。");
      return;
    }
    refreshSnapshots();
    onUpdated?.(res.economy);
    const tip = `提现 ¥${res.withdrawnCny} 成功，已实时入账至${res.channelLabel || "钱包零钱"}`;
    setSuccessMsg(tip);
    setWithdrawCnyInput("");
    onNotice?.(tip);
  };

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet xhs-live-wallet-sheet"
        onClick={event => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="薯币钱包与财富等级"
      >
        <header className="xhs-profile-edit-header">
          <div className="xhs-v2-sheet-title-wrap">
            <Coins size={17} />
            <strong>薯币钱包 · 财富中心</strong>
          </div>
          <button
            type="button"
            className="xhs-sheet-close-btn"
            onClick={onClose}
            aria-label="关闭"
          >
            <X size={16} />
          </button>
        </header>

        <div className="xhs-profile-edit-body xhs-v2-sheet-body">
          {/* 顶部资产 + 财富等级卡 */}
          <div className={`xhs-eco-hero-card is-tier-${badge.tier}`}>
            <div className="xhs-eco-hero-top">
              <div className="xhs-eco-level-pill">
                <Crown size={13} />
                <span>Lv.{progress.level} · {badge.label}</span>
              </div>
              <span className="xhs-eco-rate-tag">
                1 元 = {XHS_COINS_PER_CNY} 薯币 · 分成 {Math.round(XHS_HOST_SHARE_RATIO * 100)}%
              </span>
            </div>

            <div className="xhs-eco-balance-grid">
              <div className="xhs-eco-balance-cell">
                <span>可用薯币</span>
                <strong>{economy.coins.toLocaleString()}</strong>
                <em>用于直播间刷礼物冲榜</em>
              </div>
              <div className="xhs-eco-balance-cell">
                <span>主播待提现收益</span>
                <strong>¥{withdrawableCny.toLocaleString()}</strong>
                <em>打赏池 {economy.withdrawableBeans.toLocaleString()} 币</em>
              </div>
            </div>

            <div className="xhs-eco-exp-wrap">
              <div className="xhs-eco-exp-head">
                <span>累计消费经验：{progress.currentCoins.toLocaleString()} 薯币</span>
                <span>
                  {progress.nextLevelCoins !== null
                    ? `距 Lv.${progress.level + 1} 还差 ${Math.max(0, progress.nextLevelCoins - progress.currentCoins).toLocaleString()} 币`
                    : "已达满级 Lv.60"}
                </span>
              </div>
              <div className="xhs-eco-exp-track">
                <div className="xhs-eco-exp-fill" style={{ width: `${progress.percent}%` }} />
              </div>
              <div className="xhs-eco-vip-hint">
                <Sparkles size={12} />
                <span>
                  {badge.hasVipEntry
                    ? "已解锁高等级进场横幅特效与直播间飘屏礼遇"
                    : "达到 Lv.18 解锁尊享进场飘屏，Lv.31 解锁鎏金大佬专属进场横幅"}
                </span>
              </div>
            </div>
          </div>

          {/* 真实资金源速览 */}
          <div className="xhs-eco-real-funding-bar">
            <span>
              <Wallet size={13} /> 钱包零钱：<b>¥{walletCash.toLocaleString()}</b>
            </span>
            <span>
              <CreditCard size={13} /> 可用银行卡：<b>{bankCards.length} 张</b>
            </span>
          </div>

          {/* Tab 切换（只读模式下隐藏充值与提现操作） */}
          {!readOnly ? (
            <div className="xhs-v2-segment">
              <button
                type="button"
                className={tab === "recharge" ? "is-active" : ""}
                onClick={() => {
                  setTab("recharge");
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
              >
                薯币充值
              </button>
              <button
                type="button"
                className={tab === "withdraw" ? "is-active" : ""}
                onClick={() => {
                  setTab("withdraw");
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
              >
                主播提现
              </button>
              <button
                type="button"
                className={tab === "ledger" ? "is-active" : ""}
                onClick={() => {
                  setTab("ledger");
                  setErrorMsg(null);
                  setSuccessMsg(null);
                }}
              >
                账单与礼物
              </button>
            </div>
          ) : (
            <div className="xhs-eco-alert">只读模式：仅可查看余额与账单流水，禁止充值、提现或刷礼消费。</div>
          )}

          {errorMsg ? <div className="xhs-eco-alert is-error">{errorMsg}</div> : null}
          {successMsg ? <div className="xhs-eco-alert is-success">{successMsg}</div> : null}

          {tab === "recharge" ? (
            <div className="xhs-eco-panel">
              <div className="xhs-eco-preset-grid">
                {RECHARGE_PRESETS_CNY.map((cny) => {
                  const active = !customRecharge.trim() && rechargeCny === cny;
                  return (
                    <button
                      key={cny}
                      type="button"
                      className={`xhs-eco-preset-card ${active ? "is-active" : ""}`}
                      onClick={() => {
                        setCustomRecharge("");
                        setRechargeCny(cny);
                      }}
                    >
                      <strong>{(cny * XHS_COINS_PER_CNY).toLocaleString()} 薯币</strong>
                      <span>¥{cny}</span>
                    </button>
                  );
                })}
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">CUSTOM AMOUNT <em>自定义金额（元）</em></span>
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="xhs-profile-edit-pill"
                  value={customRecharge}
                  placeholder="输入整数元，如 50（= 500 薯币）"
                  onChange={e => setCustomRecharge(e.target.value)}
                />
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">PAYMENT METHOD <em>真实付款渠道（同步钱包/金融流水）</em></span>
                <div className="xhs-v3-rule-row">
                  <button
                    type="button"
                    className={rechargeChannel === "wallet" ? "is-active" : ""}
                    onClick={() => setRechargeChannel("wallet")}
                  >
                    钱包零钱（¥{walletCash.toLocaleString()}）
                  </button>
                  <button
                    type="button"
                    className={rechargeChannel === "bank_card" ? "is-active" : ""}
                    onClick={() => setRechargeChannel("bank_card")}
                    disabled={bankCards.length === 0}
                  >
                    银行卡（{bankCards.length} 张可用）
                  </button>
                </div>

                {rechargeChannel === "bank_card" && bankCards.length > 0 ? (
                  <div className="xhs-eco-card-list">
                    {bankCards.map(card => (
                      <button
                        key={card.id}
                        type="button"
                        className={`xhs-eco-card-option ${selectedRechargeCardId === card.id ? "is-active" : ""}`}
                        onClick={() => setSelectedRechargeCardId(card.id)}
                      >
                        <span>{card.bankName} · {card.cardLabel}（尾号 {card.tail}）</span>
                        <strong>¥{card.demandBalance.toLocaleString()}</strong>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <button
                type="button"
                className="xhs-v2-primary-btn xhs-eco-submit-btn"
                onClick={handleConfirmRecharge}
                disabled={effectiveRechargeCny <= 0}
              >
                <Coins size={15} />
                <span>确认支付 ¥{effectiveRechargeCny}，充值 {(effectiveRechargeCny * XHS_COINS_PER_CNY).toLocaleString()} 薯币</span>
              </button>
            </div>
          ) : null}

          {tab === "withdraw" ? (
            <div className="xhs-eco-panel">
              <div className="xhs-v2-info-card">
                <p>
                  直播收到的打赏薯币按 <strong>50% 主播分成</strong> 折算为人民币（每 20 薯币 = ¥1）。提现后实时入账至钱包零钱或名下银行卡，并同步写入钱包/金融 APP 账单流水。
                </p>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">
                  WITHDRAW AMOUNT <em>本次提现金额（当前最多可提 ¥{withdrawableCny}）</em>
                </span>
                <div className="xhs-eco-withdraw-input-row">
                  <input
                    type="number"
                    min={1}
                    max={Math.max(1, withdrawableCny)}
                    step={1}
                    className="xhs-profile-edit-pill"
                    value={withdrawCnyInput}
                    placeholder={withdrawableCny > 0 ? `最多 ¥${withdrawableCny}` : "暂无可提现金额"}
                    onChange={e => setWithdrawCnyInput(e.target.value)}
                    disabled={withdrawableCny < 1}
                  />
                  <button
                    type="button"
                    className="xhs-v2-ghost-btn"
                    onClick={() => setWithdrawCnyInput(String(withdrawableCny))}
                    disabled={withdrawableCny < 1}
                  >
                    全部提现
                  </button>
                </div>
              </div>

              <div className="xhs-profile-edit-field">
                <span className="xhs-profile-edit-section-title">RECEIVE CHANNEL <em>提现收款渠道</em></span>
                <div className="xhs-v3-rule-row">
                  <button
                    type="button"
                    className={withdrawChannel === "wallet" ? "is-active" : ""}
                    onClick={() => setWithdrawChannel("wallet")}
                  >
                    提现到钱包零钱
                  </button>
                  <button
                    type="button"
                    className={withdrawChannel === "bank_card" ? "is-active" : ""}
                    onClick={() => setWithdrawChannel("bank_card")}
                    disabled={bankCards.length === 0}
                  >
                    提现到银行卡
                  </button>
                </div>

                {withdrawChannel === "bank_card" && bankCards.length > 0 ? (
                  <div className="xhs-eco-card-list">
                    {bankCards.map(card => (
                      <button
                        key={card.id}
                        type="button"
                        className={`xhs-eco-card-option ${selectedWithdrawCardId === card.id ? "is-active" : ""}`}
                        onClick={() => setSelectedWithdrawCardId(card.id)}
                      >
                        <span>{card.bankName} · {card.cardLabel}（尾号 {card.tail}）</span>
                        <strong>¥{card.demandBalance.toLocaleString()}</strong>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <button
                type="button"
                className="xhs-v2-primary-btn xhs-eco-submit-btn"
                onClick={handleConfirmWithdraw}
                disabled={withdrawableCny < 1}
              >
                <ArrowDownToLine size={15} />
                <span>立即提现{withdrawCnyInput.trim() ? ` ¥${withdrawCnyInput.trim()}` : withdrawableCny > 0 ? ` ¥${withdrawableCny}` : ""}</span>
              </button>
            </div>
          ) : null}

          {tab === "ledger" ? (
            <div className="xhs-eco-panel">
              <div className="xhs-v2-section-bar xhs-eco-gift-head-bar">
                <strong>
                  <Gift size={14} style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }} />
                  直播间礼物图鉴（{effectiveGifts.length} 档）
                </strong>
                <button
                  type="button"
                  className="xhs-v2-ghost-btn xhs-eco-manage-gifts-btn"
                  onClick={() => setWorkshopOpen(true)}
                >
                  <SlidersHorizontal size={12} />
                  <span>管理礼物档位</span>
                </button>
              </div>
              <div className="xhs-gift-ws-filter-bar is-compact">
                <button
                  type="button"
                  className={giftCategoryFilter === "all" ? "is-active" : ""}
                  onClick={() => setGiftCategoryFilter("all")}
                >
                  全部 ({effectiveGifts.length})
                </button>
                {XHS_GIFT_CATEGORIES.map(cat => {
                  const cnt = effectiveGifts.filter(g => g.category === cat.id).length;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      className={giftCategoryFilter === cat.id ? "is-active" : ""}
                      onClick={() => setGiftCategoryFilter(cat.id)}
                    >
                      {cat.label} ({cnt})
                    </button>
                  );
                })}
              </div>
              {displayedGifts.length === 0 ? (
                <div className="xhs-v2-empty-hint">该分组暂无已上架礼物，可在「管理礼物档位」中新增或重新上架</div>
              ) : (
                <div className="xhs-eco-gift-catalog">
                  {displayedGifts.map((gift) => {
                    const imgUrl = gift.imageAssetId ? giftImageMap[gift.imageAssetId] : undefined;
                    return (
                      <div key={gift.id} className={`xhs-eco-gift-tile is-tier-${gift.effectTier}`}>
                        <span className="xhs-eco-gift-icon">
                          {imgUrl ? (
                            <img src={imgUrl} alt={gift.name} className="xhs-gift-custom-img" />
                          ) : (
                            gift.icon
                          )}
                        </span>
                        <strong>{gift.name}</strong>
                        <em>{gift.coins.toLocaleString()} 币</em>
                        {gift.effectTier === "fullscreen" ? (
                          <i className="xhs-eco-gift-fx is-supreme">神豪流光</i>
                        ) : gift.effectTier === "banner" ? (
                          <i className="xhs-eco-gift-fx">飘屏横幅</i>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="xhs-v2-section-bar" style={{ marginTop: 12 }}>
                <strong><History size={14} style={{ display: "inline", verticalAlign: "-2px", marginRight: 4 }} />近期账本流水</strong>
                <span>{economy.ledger.length} 条</span>
              </div>
              {economy.ledger.length === 0 ? (
                <div className="xhs-v2-empty-hint">暂无充值、打赏或提现流水</div>
              ) : (
                <div className="xhs-eco-ledger-list">
                  {economy.ledger.slice(0, 30).map(item => (
                    <div key={item.id} className="xhs-eco-ledger-row">
                      <div className="xhs-eco-ledger-copy">
                        <strong>{item.note}</strong>
                        <time>{formatTimeShort(item.createdAt)}</time>
                      </div>
                      <span
                        className={`xhs-eco-ledger-amt ${
                          item.kind === "gift_out" ? "is-out" : item.kind === "withdraw" ? "is-withdraw" : "is-in"
                        }`}
                      >
                        {item.kind === "recharge"
                          ? `+${item.coins} 币`
                          : item.kind === "gift_out"
                            ? `-${item.coins} 币`
                            : item.kind === "gift_in"
                              ? `+${item.coins} 收益币`
                              : `提现 ¥${item.cnyAmount ?? 0}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </div>
      </section>

      {workshopOpen ? (
        <XhsGiftWorkshopModal
          ownerUserId={ownerUserId}
          onClose={() => setWorkshopOpen(false)}
          onUpdated={(nextEco) => {
            refreshSnapshots();
            onUpdated?.(nextEco);
          }}
          onNotice={onNotice}
        />
      ) : null}
    </div>
  );
}
