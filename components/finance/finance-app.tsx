"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Building2,
  FileSignature,
  Landmark,
  RefreshCw,
  Settings2,
  TrendingUp,
} from "lucide-react";

import { PageShell } from "@/components/ui/page-shell";
import { loadCharacters } from "@/lib/character-storage";
import { ensureAccountInitialized } from "@/lib/account-profile-engine";
import { settleAccountLazily } from "@/lib/account-settlement";
import {
  ACCOUNT_UPDATED_EVENT,
  computeNetAssets,
  formatCnyInt,
  resolveEffectiveUserAccountId,
} from "@/lib/account-storage";
import { getCharAccountId, parseAccountId, USER_ACCOUNT_ID, type AccountHotState } from "@/lib/account-types";
import { ACTIVE_USER_UPDATED_EVENT, getActiveChatActor } from "@/lib/chat-scope-storage";
import { settleFinanceLazily } from "@/lib/finance-bank-engine";
import { FINANCE_UPDATED_EVENT, isPrivateStashCard } from "@/lib/finance-storage";
import type { AccountFinanceHot } from "@/lib/finance-types";

import { FinanceApiSettingsModal } from "./finance-api-settings-modal";
import { FinanceBankTab } from "./finance-bank-tab";
import { FinanceCompanyTab } from "./finance-company-tab";
import { FinanceIouTab } from "./finance-iou-tab";
import { FinanceMarketTab } from "./finance-market-tab";

type FinanceTab = "bank" | "iou" | "market" | "company";

type FinanceAppProps = {
  onClose: () => void;
  initialAccountId?: string;
  initialTab?: FinanceTab;
  /** 反查手机模式：严格锁定展示被查用户账户，禁止切人、隐藏设置、强制全只读并隐藏未解锁私房卡 */
  lockedAccountId?: string;
  isReverseInspection?: boolean;
  /** 银行主体顶部附加交互区（如反查模式下角色主动向用户转账） */
  extraActionSlot?: React.ReactNode;
};

export function FinanceApp({
  onClose,
  initialAccountId,
  initialTab,
  lockedAccountId,
  isReverseInspection = false,
  extraActionSlot,
}: FinanceAppProps) {
  const characters = useMemo(() => loadCharacters(), []);
  const [activeUserTick, setActiveUserTick] = useState(0);
  const activeActor = useMemo(() => {
    void activeUserTick;
    return getActiveChatActor();
  }, [activeUserTick]);
  const activeUserAccountId = useMemo(
    () => resolveEffectiveUserAccountId(activeActor.ownerUserEntityId) || USER_ACCOUNT_ID,
    [activeActor.ownerUserEntityId],
  );
  const effectiveLockedId = isReverseInspection ? (lockedAccountId || initialAccountId || activeUserAccountId) : undefined;
  const [selectedAccountId, setSelectedAccountId] = useState<string>(effectiveLockedId || initialAccountId || activeUserAccountId);
  const [activeTab, setActiveTab] = useState<FinanceTab>(initialTab || "bank");

  useEffect(() => {
    if (effectiveLockedId) {
      setSelectedAccountId(effectiveLockedId);
    } else if (initialAccountId) {
      setSelectedAccountId(initialAccountId);
    }
    if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [effectiveLockedId, initialAccountId, initialTab]);

  useEffect(() => {
    if (effectiveLockedId) return;
    const syncActiveUser = () => {
      setActiveUserTick(v => v + 1);
      const nextUserAcct = resolveEffectiveUserAccountId(getActiveChatActor().ownerUserEntityId) || USER_ACCOUNT_ID;
      setSelectedAccountId(curr => (parseAccountId(curr).kind === "user" ? nextUserAcct : curr));
    };
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, syncActiveUser);
    window.addEventListener("user-identities-updated", syncActiveUser);
    return () => {
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, syncActiveUser);
      window.removeEventListener("user-identities-updated", syncActiveUser);
    };
  }, [effectiveLockedId]);

  const [focusStockCode, setFocusStockCode] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const initId = effectiveLockedId || initialAccountId || activeUserAccountId;
  const [hot, setHot] = useState<AccountHotState>(() => {
    const initChar = characters.find(c => getCharAccountId(c.id) === initId);
    ensureAccountInitialized(initId, initChar?.name || activeActor.ownerIdentity?.name);
    return settleAccountLazily(initId);
  });
  const [fin, setFin] = useState<AccountFinanceHot>(() => settleFinanceLazily(initId));

  const isUser = !isReverseInspection && selectedAccountId === activeUserAccountId;
  const effectiveReadOnly = isReverseInspection || !isUser;

  const flashToast = useCallback((msg?: string) => {
    if (!msg) return;
    setToast(msg);
    setTimeout(() => {
      setToast(curr => (curr === msg ? null : curr));
    }, 2800);
  }, []);

  const refreshState = useCallback(
    (msg?: string) => {
      const char = characters.find(c => getCharAccountId(c.id) === selectedAccountId);
      ensureAccountInitialized(selectedAccountId, char?.name);
      setHot(settleAccountLazily(selectedAccountId));
      setFin(settleFinanceLazily(selectedAccountId));
      if (msg) flashToast(msg);
    },
    [characters, selectedAccountId, flashToast],
  );

  useEffect(() => {
    refreshState();
  }, [selectedAccountId, refreshState]);

  useEffect(() => {
    const onUpdated = () => refreshState();
    window.addEventListener(FINANCE_UPDATED_EVENT, onUpdated);
    window.addEventListener(ACCOUNT_UPDATED_EVENT, onUpdated);
    return () => {
      window.removeEventListener(FINANCE_UPDATED_EVENT, onUpdated);
      window.removeEventListener(ACCOUNT_UPDATED_EVENT, onUpdated);
    };
  }, [refreshState]);

  const hiddenStashDemand = useMemo(
    () =>
      isReverseInspection
        ? fin.bankCards
            .filter(c => isPrivateStashCard(c) && !c.discovered)
            .reduce((sum, c) => sum + Math.max(0, Math.round(c.demandBalance || 0)), 0)
        : 0,
    [fin.bankCards, isReverseInspection],
  );
  const netInfo = useMemo(() => {
    const raw = computeNetAssets(hot);
    if (!hiddenStashDemand) return raw;
    const adjTotal = Math.max(0, raw.totalAssets - hiddenStashDemand);
    return {
      totalAssets: adjTotal,
      demandDeposit: Math.max(0, raw.demandDeposit - hiddenStashDemand),
      liabilities: raw.liabilities,
      netAssets: adjTotal - raw.liabilities,
    };
  }, [hot, fin.updatedAt, hiddenStashDemand]);

  const headerActions = (
    <div className="flex items-center gap-1.5">
      <button
        type="button"
        onClick={() => refreshState("已同步最新利息与行情结算")}
        className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
        aria-label="刷新结算"
        title="刷新利息与行情"
      >
        <RefreshCw size={15} />
      </button>
      {!isReverseInspection ? (
        <button
          type="button"
          onClick={() => setShowSettings(true)}
          className="w-8 h-8 rounded-full flex items-center justify-center bg-[var(--c-card)] text-[var(--c-text-title)] border border-[var(--c-card-border)]"
          aria-label="金融与AI接口设置"
          title="金融与AI接口设置"
        >
          <Settings2 size={15} />
        </button>
      ) : null}
    </div>
  );

  return (
    <PageShell
      title={isReverseInspection ? `${hot.ownerName}的金融中心` : isUser ? "金融中心" : `${hot.ownerName} · 金融详情`}
      onBack={onClose}
      rightAction={headerActions}
      className="finance-app-root absolute inset-0 z-[100]"
    >
      <style>{`
        .finance-app-root {
          background: var(--c-page-body-bg) !important;
          display: flex;
          flex-direction: column;
          height: 100%;
          overflow: hidden;
        }
        .finance-app-root > .page-body {
          flex: 1 1 auto;
          min-height: 0;
          overflow: hidden;
          display: flex;
          flex-direction: column;
          padding: 0 !important;
        }
        .finance-app-root > .page-body::after {
          display: none !important;
          content: none !important;
        }
      `}</style>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden relative">
        {toast ? (
          <div className="fixed top-14 left-1/2 -translate-x-1/2 z-[180] px-4 py-2 rounded-full ts-12 font-semibold text-white bg-black/80 shadow-lg max-w-[88%] truncate">
            {toast}
          </div>
        ) : null}

        {/* ── 固定顶栏：角色切换 + 资产摘要 + 4 大 Tab ── */}
        <div className="px-4 pt-2 pb-2.5 flex flex-col gap-2 shrink-0 border-b border-[color-mix(in_srgb,var(--c-card-border)_50%,transparent)]">
          {!isReverseInspection && characters.length > 0 ? (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              <button
                type="button"
                onClick={() => setSelectedAccountId(activeUserAccountId)}
                className="px-3 py-1 rounded-full ts-11 font-semibold shrink-0 border"
                style={{
                  background: isUser ? "var(--c-icon-active)" : "var(--c-card)",
                  color: isUser ? "#fff" : "var(--c-text-title)",
                  borderColor: isUser ? "transparent" : "var(--c-card-border)",
                }}
              >
                我的金融
              </button>
              {characters.map(c => {
                const acctId = getCharAccountId(c.id);
                const active = selectedAccountId === acctId;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedAccountId(acctId)}
                    className="px-3 py-1 rounded-full ts-11 font-semibold shrink-0 border"
                    style={{
                      background: active ? "var(--c-icon-active)" : "var(--c-card)",
                      color: active ? "#fff" : "var(--c-text-title)",
                      borderColor: active ? "transparent" : "var(--c-card-border)",
                    }}
                  >
                    {c.name}
                  </button>
                );
              })}
            </div>
          ) : null}

          <div className="grid grid-cols-3 gap-1.5 rounded-2xl bg-[var(--c-card)] border border-[var(--c-card-border)] px-3 py-2">
            <div>
              <div className="ts-10 opacity-60">可用现金</div>
              <div className="ts-13 font-bold text-[var(--c-text-title)] truncate">
                {formatCnyInt(hot.cash)}
              </div>
            </div>
            <div>
              <div className="ts-10 opacity-60">净资产</div>
              <div className="ts-13 font-bold text-[var(--c-text-title)] truncate">
                {formatCnyInt(netInfo.netAssets)}
              </div>
            </div>
            <div>
              <div className="ts-10 opacity-60">当前负债</div>
              <div
                className="ts-13 font-bold truncate"
                style={{ color: netInfo.liabilities > 0 ? "var(--c-danger)" : "var(--c-text-title)" }}
              >
                {formatCnyInt(netInfo.liabilities)}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-1.5">
            {([
              ["bank", "银行", Landmark],
              ["iou", "借条", FileSignature],
              ["market", "股市", TrendingUp],
              ["company", "公司", Building2],
            ] as const).map(([key, label, Icon]) => {
              const active = activeTab === key;
              return (
                <button
                  key={key}
                  type="button"
                  data-rp-target={`finance:tab:${key}`}
                  onClick={() => setActiveTab(key)}
                  className="py-2 rounded-2xl ts-12 font-bold flex items-center justify-center gap-1 border"
                  style={{
                    background: active ? "var(--c-icon-active)" : "var(--c-card)",
                    color: active ? "#fff" : "var(--c-text-title)",
                    borderColor: active ? "transparent" : "var(--c-card-border)",
                  }}
                >
                  <Icon size={13} />
                  {label}
                </button>
              );
            })}
          </div>
        </div>

        {/* ── 可滚动主体内容 ── */}
        <div
          data-rp-scroll="finance"
          className="flex-1 min-h-0 overflow-y-auto px-4 pt-3"
          style={{ paddingBottom: "calc(16px + env(safe-area-inset-bottom, 0px))" }}
        >
          {extraActionSlot ? <div className="mb-3">{extraActionSlot}</div> : null}

          {activeTab === "bank" ? (
            <FinanceBankTab
              accountId={selectedAccountId}
              hot={hot}
              fin={fin}
              readOnly={effectiveReadOnly}
              isReverseInspection={isReverseInspection}
              onChanged={refreshState}
            />
          ) : null}

          {activeTab === "iou" ? (
            <FinanceIouTab
              accountId={selectedAccountId}
              fin={fin}
              readOnly={effectiveReadOnly}
              onChanged={refreshState}
            />
          ) : null}

          {activeTab === "market" ? (
            <FinanceMarketTab
              accountId={selectedAccountId}
              hot={hot}
              fin={fin}
              readOnly={effectiveReadOnly}
              focusStockCode={focusStockCode}
              onFocusConsumed={() => setFocusStockCode(null)}
              onChanged={refreshState}
            />
          ) : null}

          {activeTab === "company" ? (
            <FinanceCompanyTab
              accountId={selectedAccountId}
              hot={hot}
              readOnly={effectiveReadOnly}
              onJumpToStock={code => {
                setFocusStockCode(code);
                setActiveTab("market");
              }}
              onChanged={refreshState}
            />
          ) : null}
        </div>
      </div>

      {showSettings ? (
        <FinanceApiSettingsModal
          onClose={() => setShowSettings(false)}
          onUpdated={() => refreshState("金融设置已保存")}
        />
      ) : null}
    </PageShell>
  );
}
