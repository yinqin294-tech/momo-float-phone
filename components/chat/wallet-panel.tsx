"use client";

import { useEffect, useMemo, useState } from "react";
import { PageShell } from "@/components/ui/page-shell";
import { RealAccountWalletView } from "@/components/account/real-account-wallet-view";
import { loadCharacters } from "@/lib/character-storage";
import { resolveEffectiveUserAccountId } from "@/lib/account-storage";
import { getCharAccountId, parseAccountId, USER_ACCOUNT_ID } from "@/lib/account-types";
import { ACTIVE_USER_UPDATED_EVENT, getActiveChatActor } from "@/lib/chat-scope-storage";

type WalletPanelProps = {
  onBack: () => void;
  /** 可选默认展示的账户 ID（例如从某角色聊天设置一键打开该角色钱包） */
  initialAccountId?: string;
  /** 反查手机锁定的被查用户账户 ID（严格隔离多用户） */
  lockedAccountId?: string;
  /** 是否处于角色反查手机查看模式：强制仅展示被查用户钱包，隐藏角色切换栏，并强制校验密码 */
  isReverseInspection?: boolean;
  /** 反查手机内点击金融中心入口时的跳转回调 */
  onOpenFinance?: () => void;
  /** 顶部资产卡下方的附加互动插槽（如角色主动向用户转账） */
  extraActionSlot?: React.ReactNode;
};

export function WalletPanel({
  onBack,
  initialAccountId,
  lockedAccountId,
  isReverseInspection = false,
  onOpenFinance,
  extraActionSlot,
}: WalletPanelProps) {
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
  const [selectedAccountId, setSelectedAccountId] = useState<string>(() =>
    isReverseInspection ? activeUserAccountId : initialAccountId || activeUserAccountId,
  );

  useEffect(() => {
    const sync = () => {
      setActiveUserTick(v => v + 1);
      const nextUserAcct = resolveEffectiveUserAccountId(getActiveChatActor().ownerUserEntityId) || USER_ACCOUNT_ID;
      setSelectedAccountId(curr => (parseAccountId(curr).kind === "user" ? nextUserAcct : curr));
    };
    window.addEventListener(ACTIVE_USER_UPDATED_EVENT, sync);
    window.addEventListener("user-identities-updated", sync);
    return () => {
      window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, sync);
      window.removeEventListener("user-identities-updated", sync);
    };
  }, []);

  const effectiveAccountId = isReverseInspection ? (lockedAccountId || activeUserAccountId) : selectedAccountId;
  const isUser = effectiveAccountId === activeUserAccountId;
  const activeUserLabel = activeActor.ownerIdentity?.name?.trim()
    ? `我的钱包 · ${activeActor.ownerIdentity.name.trim()}`
    : "我的钱包";

  const accountSwitcher = !isReverseInspection && characters.length > 0 ? (
    <div className="flex items-center gap-2 overflow-x-auto pb-1">
      <button
        type="button"
        onClick={() => setSelectedAccountId(activeUserAccountId)}
        className="px-3.5 py-1.5 rounded-full ts-12 font-semibold shrink-0 border"
        style={{
          background: isUser ? "var(--c-icon-active)" : "var(--c-card)",
          color: isUser ? "#fff" : "var(--c-text-title)",
          borderColor: isUser ? "transparent" : "var(--c-card-border)",
        }}
      >
        {activeUserLabel}
      </button>
      {characters.map(char => {
        const acctId = getCharAccountId(char.id);
        const active = selectedAccountId === acctId;
        return (
          <button
            key={char.id}
            type="button"
            onClick={() => setSelectedAccountId(acctId)}
            className="px-3.5 py-1.5 rounded-full ts-12 font-semibold shrink-0 border"
            style={{
              background: active ? "var(--c-icon-active)" : "var(--c-card)",
              color: active ? "#fff" : "var(--c-text-title)",
              borderColor: active ? "transparent" : "var(--c-card-border)",
            }}
          >
            {char.name}
          </button>
        );
      })}
    </div>
  ) : null;

  return (
    <PageShell title="钱包" onBack={onBack} className="wallet-page-root absolute inset-0 z-[100]">
      <style>{`
        .wallet-page-root {
          background: var(--c-page-body-bg) !important;
          display: flex;
          flex-direction: column;
          height: 100%;
          overflow: hidden;
        }
        .wallet-page-root > .page-body {
          flex: 1 1 auto;
          min-height: 0;
          overflow: hidden;
          position: relative;
          display: flex;
          flex-direction: column;
          padding-bottom: 0 !important;
          --chat-ios-bottom-scroll-spacer: 0px !important;
        }
        .wallet-page-root > .page-body::after {
          display: none !important;
          content: none !important;
          flex: 0 0 0px !important;
        }
      `}</style>
      <RealAccountWalletView
        accountId={effectiveAccountId}
        readOnly={!isUser || isReverseInspection}
        isReverseInspection={isReverseInspection}
        topHeaderExtra={accountSwitcher}
        onOpenFinance={onOpenFinance}
        extraActionSlot={extraActionSlot}
      />
    </PageShell>
  );
}
