"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Compass, Eye, Loader2, RefreshCw, Search, Shield, Sparkles, UserRound } from "lucide-react";
import type { Character } from "@/lib/character-types";
import {
  startXhsCharProfileTask,
  useXhsBgStore,
  xhsBgCharProfileKey,
} from "@/lib/xiaohongshu-bg-tasks";
import {
  getCharacterXhsRosterEntry,
  isCharacterInOwnerXhsWorld,
  loadXhsAccountsBucket,
  resolveXhsAccountAvatar,
  searchXhsAccounts,
} from "@/lib/xiaohongshu-v2-storage";
import type { XhsAccountProfile, XhsAccountsBucket } from "@/lib/xiaohongshu-v2-types";

type XhsCharacterCircleModalProps = {
  ownerUserId: string;
  characters: Character[];
  accountsBucket: XhsAccountsBucket;
  imageMap?: Record<string, string>;
  chatUserAvatarUrl?: string;
  debugRevealMasks: boolean;
  onOpenAccountProfile: (account: XhsAccountProfile) => void;
  onDataChanged: () => void;
  onClose: () => void;
  onNotice?: (message: string) => void;
};

function formatCompact(value: number): string {
  if (value >= 10000) return `${(value / 10000).toFixed(value >= 100000 ? 0 : 1).replace(/\.0$/, "")}万`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(Math.max(0, Math.round(value)));
}

export function XhsCharacterCircleModal({
  ownerUserId,
  characters,
  accountsBucket,
  imageMap,
  chatUserAvatarUrl,
  debugRevealMasks,
  onOpenAccountProfile,
  onDataChanged,
  onClose,
  onNotice,
}: XhsCharacterCircleModalProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [localError, setLocalError] = useState("");
  const mountedRef = useRef(true);
  const bgSnapshot = useXhsBgStore();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const worldCharacters = useMemo(
    () => characters.filter(c => isCharacterInOwnerXhsWorld(ownerUserId, c.id)),
    [characters, ownerUserId, accountsBucket.updatedAt],
  );

  const searchHits = useMemo(() => {
    const q = searchQuery.trim();
    if (!q) return [];
    return searchXhsAccounts(ownerUserId, q);
  }, [ownerUserId, searchQuery, accountsBucket]);

  async function handleExploreCharacter(character: Character, forceRegenerate = false) {
    const taskKey = xhsBgCharProfileKey(ownerUserId, character.id);
    if (bgSnapshot.tasksByKey[taskKey]?.status === "running") return;
    const roster = getCharacterXhsRosterEntry(ownerUserId, character.id, accountsBucket);
    if (!forceRegenerate && roster.generated) {
      if (roster.publicAccount) {
        onOpenAccountProfile(roster.publicAccount);
      } else {
        onNotice?.(`${character.name}暂未公开小红书账号，也许正在以其他身份冲浪`);
      }
      return;
    }

    setLocalError("");
    try {
      const result = await startXhsCharProfileTask({
        characterId: character.id,
        characterName: character.name,
        ownerUserId,
        forceRegenerate,
      });
      // 若用户已关闭本弹窗，静默落盘不强行抢焦点跳屏
      if (!mountedRef.current) return;
      onDataChanged();

      if (result.publicAccount) {
        onNotice?.(
          forceRegenerate
            ? `已重新生成 ${character.name} 的小红书主页`
            : `已发现 ${character.name} 的小红书（小红书号：${result.publicAccount.xhsId}）`,
        );
        // 方案 A 细化：既有公开大号又养隐藏小号时，只直达公开大号，小号彻底藏匿在信息流中
        const refreshed = loadXhsAccountsBucket(ownerUserId).accounts[result.publicAccount.id] ?? result.publicAccount;
        onOpenAccountProfile(refreshed);
      } else {
        // 方案 A 细化：纯隐藏马甲模式绝不剧透，提示用户暂未公开账号
        onNotice?.(`${character.name}似乎没有公开小红书大号，也许正披着马甲在信息流里冲浪`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "生成角色小红书档案失败";
      setLocalError(msg);
      onNotice?.(msg);
    }
  }

  return (
    <div className="xhs-modal-backdrop" onClick={onClose}>
      <section
        className="xhs-profile-edit-sheet xhs-v2-sheet xhs-v2-circle-sheet"
        onClick={event => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="搜小红书号与角色圈"
      >
        <header className="xhs-profile-edit-header">
          <strong>搜号 / 发现角色</strong>
          <button type="button" className="xhs-sheet-close-btn" onClick={onClose} aria-label="关闭">×</button>
        </header>

        <div className="xhs-profile-edit-body">
          <div className="xhs-v2-search-bar">
            <Search size={15} />
            <input
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="精确搜索全站小红书号、昵称或标签..."
            />
            {searchQuery ? (
              <button type="button" onClick={() => setSearchQuery("")}>清空</button>
            ) : null}
          </div>

          {localError ? <div className="xhs-onboarding-error">{localError}</div> : null}

          {searchQuery.trim() ? (
            <div className="xhs-v2-search-results">
              <span className="xhs-profile-edit-section-title">
                SEARCH <em>匹配账号（{searchHits.length}）</em>
              </span>
              {searchHits.length === 0 ? (
                <div className="xhs-v2-empty-hint">未找到匹配的小红书号或昵称</div>
              ) : (
                <div className="xhs-v2-account-list">
                  {searchHits.map(({ account, matchedBy }) => (
                    <button
                      key={account.id}
                      type="button"
                      className="xhs-v2-account-row xhs-v2-account-pick"
                      onClick={() => onOpenAccountProfile(account)}
                    >
                      <img
                        src={resolveXhsAccountAvatar(account, characters, { imageMap, chatUserAvatarUrl })}
                        alt=""
                        className="xhs-v2-account-avatar"
                      />
                      <div className="xhs-v2-account-meta">
                        <div>
                          <strong>{account.nickname}</strong>
                          {matchedBy === "xhsId_exact" ? (
                            <span className="xhs-v2-kind-pill is-exact">精准匹配</span>
                          ) : null}
                        </div>
                        <em>小红书号：{account.xhsId} · 粉丝 {formatCompact(account.followerCount)}</em>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          <div className="xhs-profile-edit-field">
            <span className="xhs-profile-edit-section-title">
              CHARACTERS <em>角色小红书（首次点击按需走预设生成）</em>
            </span>
            {worldCharacters.length === 0 ? (
              <div className="xhs-v2-empty-hint">当前世界暂无参与角色，可在「小红书设置 → 参与此世界的角色」勾选开启</div>
            ) : (
              <div className="xhs-v2-roster-list">
                {worldCharacters.map((character) => {
                  const roster = getCharacterXhsRosterEntry(ownerUserId, character.id, accountsBucket);
                  const isBusy = bgSnapshot.tasksByKey[xhsBgCharProfileKey(ownerUserId, character.id)]?.status === "running";
                  return (
                    <div key={character.id} className="xhs-v2-roster-card">
                      <button
                        type="button"
                        className="xhs-v2-roster-main"
                        onClick={() => void handleExploreCharacter(character, false)}
                        disabled={isBusy}
                      >
                        <div className="xhs-v2-roster-avatar">
                          {character.avatar ? (
                            <img src={character.avatar} alt="" />
                          ) : (
                            <UserRound size={18} />
                          )}
                        </div>
                        <div className="xhs-v2-roster-copy">
                          <div className="xhs-v2-roster-name-row">
                            <strong>{character.name}</strong>
                            {!roster.generated ? (
                              <span className="xhs-v2-status-pill is-new">
                                <Sparkles size={11} />
                                未探索
                              </span>
                            ) : roster.publicAccount ? (
                              <span className="xhs-v2-status-pill is-open">已公开主页</span>
                            ) : (
                              <span className="xhs-v2-status-pill is-stealth">
                                <Shield size={11} />
                                未公开
                              </span>
                            )}
                          </div>
                          {isBusy ? (
                            <p className="xhs-v2-roster-loading">
                              <Loader2 size={12} className="cp-spin" />
                              正在依据人设、记忆与世界观生成小红书账号...
                            </p>
                          ) : !roster.generated ? (
                            <p>点击按需加载 TA 的小红书账号与动态（TA 会自主决定是否藏马甲）</p>
                          ) : roster.publicAccount ? (
                            <p>
                              {roster.publicAccount.nickname} · 小红书号 {roster.publicAccount.xhsId} · 粉丝{" "}
                              {formatCompact(roster.publicAccount.followerCount)}
                            </p>
                          ) : (
                            <p>暂未公开小红书账号（也许在以其他身份冲浪）</p>
                          )}
                        </div>
                        {!isBusy ? <Compass size={16} className="xhs-v2-roster-arrow" /> : null}
                      </button>

                      {roster.generated && !isBusy ? (
                        <button
                          type="button"
                          className="xhs-v2-roster-regen"
                          title="按当前世界观与预设重新生成"
                          aria-label={`重新生成${character.name}的小红书`}
                          onClick={() => void handleExploreCharacter(character, true)}
                          disabled={isBusy}
                        >
                          <RefreshCw size={13} />
                        </button>
                      ) : null}

                      {debugRevealMasks && roster.hiddenAccounts.length > 0 ? (
                        <div className="xhs-v2-roster-debug-masks">
                          {roster.hiddenAccounts.map(mask => (
                            <button
                              key={mask.id}
                              type="button"
                              onClick={() => onOpenAccountProfile(mask)}
                            >
                              <Eye size={11} />
                              [调试马甲] {mask.nickname}（{mask.xhsId}）
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
