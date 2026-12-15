"use client";

import { useMemo, useState } from "react";
import { PageShell } from "@/components/ui/page-shell";
import { RealAccountWalletView } from "@/components/account/real-account-wallet-view";
import { loadCharacters } from "@/lib/character-storage";
import { getCharAccountId, USER_ACCOUNT_ID } from "@/lib/account-types";

type WalletPanelProps = {
  onBack: () => void;
  /** 可选默认展示的账户 ID（例如从某角色聊天设置一键打开该角色钱包） */
  initialAccountId?: string;
  /** 是否处于角色反查手机查看模式：强制仅展示用户本人钱包，隐藏角色切换栏，并强制校验密码 */
  isReverseInspection?: boolean;
};

export function WalletPanel({ onBack, initialAccountId, isReverseInspection = false }: WalletPanelProps) {
  const characters = useMemo(() => loadCharacters(), []);
  const [selectedAccountId, setSelectedAccountId] = useState<string>(() =>
    isReverseInspection ? USER_ACCOUNT_ID : initialAccountId || USER_ACCOUNT_ID,
  );

  const effectiveAccountId = isReverseInspection ? USER_ACCOUNT_ID : selectedAccountId;
  const isUser = effectiveAccountId === USER_ACCOUNT_ID;

  const accountSwitcher = !isReverseInspection && characters.length > 0 ? (
    <div className="flex items-center gap-2 overflow-x-auto pb-1">
      <button
        type="button"
        onClick={() => setSelectedAccountId(USER_ACCOUNT_ID)}
        className="px-3.5 py-1.5 rounded-full ts-12 font-semibold shrink-0 border"
        style={{
          background: isUser ? "var(--c-icon-active)" : "var(--c-card)",
          color: isUser ? "#fff" : "var(--c-text-title)",
          borderColor: isUser ? "transparent" : "var(--c-card-border)",
        }}
      >
        我的钱包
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
      />
    </PageShell>
  );
}
