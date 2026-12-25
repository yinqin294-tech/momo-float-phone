"use client";

import { useCallback, useEffect, useState } from "react";

import { MailApp } from "@/components/mail/mail-app";
import { CheckPhoneDebugErrorCard } from "@/components/checkphone/checkphone-debug-error-card";
import { getCharAccountId } from "@/lib/account-types";
import type { Character } from "@/lib/character-types";
import type { CheckPhoneEmailPayload, CheckPhoneSnapshot } from "@/lib/checkphone-config";
import { generateCheckPhoneEmail } from "@/lib/checkphone-engine";
import { useCheckPhoneRefresh } from "@/lib/checkphone-refresh-tracker";
import { loadPhoneSnapshot, savePhoneSnapshot } from "@/lib/checkphone-storage";
import { makeCharEntityId } from "@/lib/entity-id";
import { migrateLegacyCheckPhoneEmailSnapshot } from "@/lib/mail-storage";
import { syncShopVipPromoForAccount } from "@/lib/mail-system-templates";

type CheckPhoneEmailPageProps = {
  character: Character;
  onBack: () => void;
};

/**
 * 查手机「邮箱」页（Phase 2 升级版）：
 * - 直接复用真实邮箱引擎 MailApp（mode="checkphone"），展示角色收件箱、已发送与草稿箱；
 * - 严格经 CharacterObserver 过滤涉及其他用户的往来与草稿，保证多用户绝对隔离；
 * - 首次打开自动幂等无损迁移旧版 CheckPhoneEmailPayload 静态快照，同时惰性同步该角色 VIP 店铺活动邮件；
 * - 支持以角色身份代发/代回任意邮件（写 proxyMeta: { mode: "user_as_char" }），并一键触发对方 AI 回信或双写投递至用户收件箱。
 */
export function CheckPhoneEmailPage({ character, onBack }: CheckPhoneEmailPageProps) {
  const [snapshot, setSnapshot] = useState<CheckPhoneSnapshot<CheckPhoneEmailPayload> | null>(null);
  const [loading, setLoading] = useCheckPhoneRefresh(character.id, "email", setSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [debugRawOutput, setDebugRawOutput] = useState<string | null>(null);

  // 打开角色邮箱时：无损兼容迁移旧版静态邮箱快照 + 零 Token 同步角色 VIP 店铺邮件
  useEffect(() => {
    let cancelled = false;
    setError(null);
    setDebugRawOutput(null);

    void (async () => {
      try {
        const cached = await loadPhoneSnapshot<CheckPhoneEmailPayload>(character.id, "email");
        if (cancelled) return;
        setSnapshot(cached);
        if (cached?.payload?.emails?.length) {
          await migrateLegacyCheckPhoneEmailSnapshot(character.id, cached.payload, cached.updatedAt);
        }
      } catch (err) {
        console.warn("[CheckPhoneEmailPage] legacy snapshot migrate failed:", err);
      }

      try {
        if (!cancelled) {
          await syncShopVipPromoForAccount(makeCharEntityId(character.id), getCharAccountId(character.id));
        }
      } catch {
        // ignore silent vip mail sync error
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [character.id]);

  // 可选「AI 刷新」：保留旧版查手机生成新收件箱内容的能力，生成后立即无损导入真实邮箱引擎
  const handleGenerateMoreEmails = useCallback(async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    setDebugRawOutput(null);
    try {
      const {
        payload,
        summary,
        error: nextError,
        debugRawOutput: nextDebugRawOutput,
      } = await generateCheckPhoneEmail(
        character.id,
        snapshot?.payload ?? null,
        snapshot?.updatedAt,
      );
      if (payload) {
        const now = new Date().toISOString();
        const nextSnapshot: CheckPhoneSnapshot<CheckPhoneEmailPayload> = {
          id: `${character.id}:email`,
          characterId: character.id,
          appId: "email",
          generatedAt: snapshot?.generatedAt ?? now,
          updatedAt: now,
          summary,
          payload,
        };
        await savePhoneSnapshot(nextSnapshot);
        setSnapshot(nextSnapshot);
        await migrateLegacyCheckPhoneEmailSnapshot(character.id, payload, now);
      }
      setError(nextError ?? null);
      setDebugRawOutput(nextDebugRawOutput ?? null);
    } finally {
      setLoading(false);
    }
  }, [character.id, loading, setLoading, snapshot]);

  return (
    <div className="cp-email-module relative h-full w-full flex flex-col overflow-hidden">
      {error ? (
        <div
          className="shrink-0 px-3 pb-1"
          style={{
            paddingTop:
              "calc(max(var(--page-header-safe-top, 48px), var(--status-bar-drop, 0px), env(safe-area-inset-top, 0px)) + 8px)",
          }}
        >
          <CheckPhoneDebugErrorCard error={error} debugRawOutput={debugRawOutput} />
        </div>
      ) : null}
      <div className="flex-1 min-h-0 relative overflow-hidden">
        <MailApp
          mode="checkphone"
          character={character}
          onClose={onBack}
          onCheckPhoneGenerateMore={handleGenerateMoreEmails}
          checkPhoneGenerating={loading}
        />
      </div>
    </div>
  );
}
