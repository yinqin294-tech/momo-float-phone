"use client";

import { useMemo, useState } from "react";
import { ShieldBan, UserCheck } from "lucide-react";
import type { Character } from "@/lib/character-types";
import {
  findMatchingCharacterForXhsActor,
  listBlockedXhsAccounts,
  resolveXhsAccountAvatar,
  resolveXhsActorAvatar,
  unblockXhsAccount,
} from "@/lib/xiaohongshu-v2-storage";
import {
  listBlockedAccountsForPerspective,
  toggleBlockAccountForPerspective,
  type XhsProxyActionEvent,
} from "@/lib/xiaohongshu-perspective";
import type { XhsAccountProfile, XhsAccountsBucket, XhsActorPerspective, XhsSocialBucket } from "@/lib/xiaohongshu-v2-types";

type XhsSocialGraphModalProps = {
  ownerUserId: string;
  perspective?: XhsActorPerspective;
  initialTab: "following" | "followers" | "mutual" | "blocked";
  socialBucket: XhsSocialBucket;
  accountsBucket: XhsAccountsBucket;
  characters: Character[];
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  onOpenAccountProfile: (account: XhsAccountProfile) => void;
  onOpenNpcByName: (name: string, accountId?: string, authorType?: "character" | "npc", authorId?: string) => void;
  onDataChanged: () => void;
  onProxyAction?: (action: XhsProxyActionEvent) => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

export function XhsSocialGraphModal({
  ownerUserId,
  perspective,
  initialTab,
  socialBucket,
  accountsBucket,
  characters,
  imageMap,
  chatUserAvatarUrl,
  onOpenAccountProfile,
  onOpenNpcByName,
  onDataChanged,
  onProxyAction,
  onClose,
  onNotice,
}: XhsSocialGraphModalProps) {
  const [tab, setTab] = useState<"following" | "followers" | "mutual" | "blocked">(initialTab);

  const following = socialBucket.socialGraph.following;
  const followers = socialBucket.socialGraph.followers;
  const followerKeySet = useMemo(
    () => new Set(followers.map(a => `${a.type}:${a.id}`)),
    [followers],
  );
  const mutual = useMemo(
    () => following.filter(a => followerKeySet.has(`${a.type}:${a.id}`)),
    [following, followerKeySet],
  );
  const blockedList = useMemo(
    () => (perspective ? listBlockedAccountsForPerspective(perspective) : listBlockedXhsAccounts(ownerUserId)),
    [perspective, ownerUserId, socialBucket.updatedAt, accountsBucket.updatedAt],
  );

  function resolveAndOpen(entry: { type: string; id: string; name: string }) {
    // 优先检索是否命中真实角色（防止点击未建档或改了网名的角色掉进 NPC 懒加载克隆）
    const matchedChar = findMatchingCharacterForXhsActor(
      ownerUserId,
      {
        accountId: accountsBucket.accounts[entry.id] ? entry.id : undefined,
        authorType: entry.type === "character" ? "character" : "npc",
        authorId: entry.id,
        authorName: entry.name,
      },
      accountsBucket,
      characters,
    );
    if (matchedChar) {
      onClose();
      if (matchedChar.publicAccount) {
        onOpenAccountProfile(matchedChar.publicAccount);
      } else {
        onOpenNpcByName(matchedChar.character.name, undefined, "character", matchedChar.character.id);
      }
      return;
    }

    const direct =
      accountsBucket.accounts[entry.id]
      ?? Object.values(accountsBucket.accounts).find(a => a.nickname === entry.name);
    if (direct) {
      onClose();
      onOpenAccountProfile(direct);
      return;
    }
    onClose();
    onOpenNpcByName(entry.name, entry.id, entry.type === "character" ? "character" : "npc", entry.id);
  }

  const activeList = tab === "following" ? following : tab === "followers" ? followers : mutual;

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet"
        onClick={e => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="关注、粉丝与黑名单管理"
      >
        <header className="xhs-profile-edit-header">
          <strong>{tab === "blocked" ? "黑名单管理" : "关注与粉丝"}</strong>
          <button type="button" className="xhs-sheet-close-btn" onClick={onClose} aria-label="关闭">×</button>
        </header>

        <div className="xhs-profile-edit-body">
          <div className="xhs-search-tabs" style={{ marginBottom: 12 }}>
            <button type="button" className={tab === "following" ? "is-active" : ""} onClick={() => setTab("following")}>
              关注 {following.length}
            </button>
            <button type="button" className={tab === "mutual" ? "is-active" : ""} onClick={() => setTab("mutual")}>
              互关 {mutual.length}
            </button>
            <button type="button" className={tab === "followers" ? "is-active" : ""} onClick={() => setTab("followers")}>
              粉丝 {followers.length}
            </button>
            <button type="button" className={tab === "blocked" ? "is-active" : ""} onClick={() => setTab("blocked")}>
              黑名单 {blockedList.length}
            </button>
          </div>

          {tab === "blocked" ? (
            blockedList.length === 0 ? (
              <div className="xhs-v2-empty-hint">
                <ShieldBan size={22} style={{ margin: "0 auto 6px", opacity: 0.45 }} />
                <div>黑名单为空</div>
              </div>
            ) : (
              <div className="xhs-v2-account-list">
                {blockedList.map(({ account }) => (
                  <div key={account.id} className="xhs-v2-account-row">
                    <img
                      src={resolveXhsAccountAvatar(account, characters, { imageMap, chatUserAvatarUrl })}
                      alt=""
                      className="xhs-v2-account-avatar"
                    />
                    <div className="xhs-v2-account-meta">
                      <strong>{account.nickname}</strong>
                      <em>小红书号：{account.xhsId}</em>
                    </div>
                    <button
                      type="button"
                      className="xhs-v3-unblock-btn"
                      onClick={() => {
                        if (perspective) {
                          toggleBlockAccountForPerspective(perspective, account.id, false);
                          onProxyAction?.({
                            kind: "toggle_block",
                            targetAccountId: account.id,
                            targetName: account.nickname,
                            blocked: false,
                          });
                        } else {
                          unblockXhsAccount(ownerUserId, account.id);
                        }
                        onDataChanged();
                        onNotice?.(`已解除拉黑 ${account.nickname}`);
                      }}
                    >
                      解除拉黑
                    </button>
                  </div>
                ))}
              </div>
            )
          ) : activeList.length === 0 ? (
            <div className="xhs-v2-empty-hint">暂无记录</div>
          ) : (
            <div className="xhs-v2-account-list">
              {activeList.map((entry) => (
                <button
                  key={`${entry.type}:${entry.id}`}
                  type="button"
                  className="xhs-v2-account-row xhs-v2-account-pick"
                  onClick={() => resolveAndOpen(entry)}
                >
                  <img
                    src={resolveXhsActorAvatar(
                      { type: entry.type, id: entry.id, name: entry.name, avatar: entry.avatar },
                      accountsBucket,
                      characters,
                      { imageMap, chatUserAvatarUrl },
                    )}
                    alt=""
                    className="xhs-v2-account-avatar"
                  />
                  <div className="xhs-v2-account-meta">
                    <div>
                      <strong>{entry.name}</strong>
                      {followerKeySet.has(`${entry.type}:${entry.id}`) && tab === "following" ? (
                        <span className="xhs-v2-kind-pill is-exact">
                          <UserCheck size={10} style={{ marginRight: 2 }} />
                          互关
                        </span>
                      ) : null}
                    </div>
                    <em>点击查看完整小红书主页</em>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
