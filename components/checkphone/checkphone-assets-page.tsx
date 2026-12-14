"use client";

import { useState } from "react";
import { ChevronLeft, RefreshCw } from "lucide-react";

import { RealAccountWalletView } from "@/components/account/real-account-wallet-view";
import type { Character } from "@/lib/character-types";
import { ensureAccountInitialized } from "@/lib/account-profile-engine";
import { settleAccountLazily } from "@/lib/account-settlement";
import { getCharAccountId } from "@/lib/account-types";

type CheckPhoneAssetsPageProps = {
  character: Character;
  onBack: () => void;
};

export function CheckPhoneAssetsPage({ character, onBack }: CheckPhoneAssetsPageProps) {
  const accountId = getCharAccountId(character.id);
  const [refreshTick, setRefreshTick] = useState(0);

  // 确保角色真实账户已初始化（按需懒加载，不轮询）
  ensureAccountInitialized(accountId, character.name);

  function handleRefresh() {
    settleAccountLazily(accountId);
    setRefreshTick(t => t + 1);
  }

  return (
    <div
      className="cp-assets-module cp-assets-premium"
      style={{
        position: "relative",
        display: "flex",
        flexDirection: "column",
        height: "100%",
        overflow: "hidden",
      }}
    >
      <header className="cp-assets-appbar cp-appbar-minimal shrink-0">
        <button type="button" className="cp-float-back" onClick={onBack} aria-label="Back">
          <ChevronLeft size={22} strokeWidth={2.5} />
        </button>
        <div className="cp-appbar-spacer flex items-center justify-center">
          <span className="ts-15 font-bold text-[var(--c-text-title)] truncate px-2">
            {character.name}的资产
          </span>
        </div>
        <div className="cp-appbar-actions">
          <button
            type="button"
            className="cp-float-refresh"
            onClick={handleRefresh}
            aria-label="刷新真实账户结算"
            title="结算并刷新账户"
          >
            <RefreshCw size={18} strokeWidth={2.5} />
          </button>
        </div>
      </header>

      <div
        className="cp-assets-body"
        style={{
          flex: 1,
          minHeight: 0,
          overflow: "hidden",
          position: "relative",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <RealAccountWalletView
          key={`${accountId}:${refreshTick}`}
          accountId={accountId}
          readOnly
        />
      </div>
    </div>
  );
}
