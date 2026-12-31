// lib/user-identity-lifecycle.ts
// 安全删除用户身份（含旧默认用户）的关联影响扫描、角色一键改绑、余额守恒结转、
// 朋友圈旧动态迁移与残留数据清理原语。

import { kvKeysWithPrefix, kvRemove } from "./kv-db";
import { loadCharacters } from "./character-storage";
import {
    loadBindingConfig,
    loadUserIdentities,
    saveBindingConfig,
    saveUserIdentities,
} from "./settings-storage";
import type { BindingConfig, BindingSlot } from "./settings-types";
import {
    deleteChatAltAccount,
    loadChatAltAccounts,
} from "./chat-alt-account-storage";
import {
    loadChatScope,
    setActiveUserIdentity,
} from "./chat-scope-storage";
import {
    loadChatSessions,
    resolveSessionTargetOwnerEntityId,
} from "./chat-storage";
import { extractRawUserId } from "./entity-id";
import {
    deleteAccountData,
    flushAccountStorage,
    getLockedLegacyAccountAliasOwnerId,
    loadAccountHot,
    resolveEffectiveUserAccountId,
    resolveStorageAccountId,
    retireLegacyUserAccountOwner,
} from "./account-storage";
import { earn, pay, settleAccountLazily } from "./account-settlement";
import { isSubCardInactive, revokeSubCard } from "./account-transactions";
import {
    FIN_ACCOUNT_PREFIX,
    flushFinanceStorage,
    invalidateAccountFinanceCache,
    loadAccountFinanceHot,
} from "./finance-storage";
import { withdrawFromDemand } from "./finance-bank-engine";
import {
    cleanupMomentsResidualForUser,
    countMomentsForUserIdentity,
    migrateMomentsToUserIdentity,
} from "./moments-storage";
import { cleanupLivingRelationStatesForUser } from "./chat-living-state";
import {
    loadIdleReconnectRules,
    removeIdleReconnectRule,
} from "./idle-reconnect-storage";
import { cancelBailoutPrefix } from "./push-bailout-client";

export type BoundCharacterRef = {
    characterId: string;
    characterName: string;
    viaDefault: boolean;
    appIds: string[];
};

export type UserIdentityDeletionImpact = {
    identityId: string;
    identityName: string;
    remainingCountAfterDelete: number;
    isLegacyAliasOwner: boolean;
    isGlobalDefaultIdentity: boolean;
    boundCharacters: BoundCharacterRef[];
    activeAltAccountsCount: number;
    accountStorageId: string;
    accountCash: number;
    accountBankDemand: number;
    accountTotalLiquid: number;
    accountNonCashCount: number;
    accountActiveSubCardsCount: number;
    momentsOwnPosts: number;
    momentsUnassignedLegacyPosts: number;
    momentsTotalPosts: number;
    momentsComments: number;
    momentsLikes: number;
    momentsHasProfile: boolean;
    xhsV2BucketKeysCount: number;
    idleReconnectRuleIds: string[];
};

export type DeleteUserIdentityOptions = {
    identityId: string;
    /** 若有角色绑定在该身份下，必须指定改绑目标身份 ID */
    rebindTargetIdentityId?: string | null;
    /** 余额处置方式：transfer=按标准账本守恒结转到目标用户，clear=清空废弃账户，keep=保留原键值不动 */
    balanceAction: "transfer" | "clear" | "keep";
    balanceTargetIdentityId?: string | null;
    /** 若填写则把该用户（及旧默认用户的未归属）朋友圈动态/评论/点赞与封面签名迁移到目标用户 */
    migrateMomentsTargetIdentityId?: string | null;
    /** 是否同时清理小红书 V2 桶、活人感状态、朋友圈封面/水位、主动消息规则等残留 KV */
    cleanupResidualData: boolean;
};

export type DeleteUserIdentityResult = {
    ok: boolean;
    error?: string;
    reboundCharacters: number;
    transferredAmount: number;
    migratedMomentsPosts: number;
    cleanedResidualKeys: number;
    nextActiveIdentityId?: string;
};

function scanBoundCharacters(config: BindingConfig, identityId: string): BoundCharacterRef[] {
    const charNameById = new Map(loadCharacters().map(c => [c.id, c.name || "未命名角色"]));
    const result: BoundCharacterRef[] = [];
    for (const cb of config.characterBindings) {
        const viaDefault = cb.defaults?.userIdentityId === identityId;
        const appIds: string[] = [];
        for (const [appId, slot] of Object.entries(cb.appOverrides || {})) {
            if (slot?.userIdentityId === identityId) {
                appIds.push(appId);
            }
        }
        if (viaDefault || appIds.length > 0) {
            result.push({
                characterId: cb.characterId,
                characterName: charNameById.get(cb.characterId) || cb.characterId,
                viaDefault,
                appIds,
            });
        }
    }
    return result;
}

/** 扫描删除某用户身份前的所有跨模块影响面。 */
export function scanUserIdentityDeletionImpact(identityId: string): UserIdentityDeletionImpact | null {
    const identities = loadUserIdentities();
    const target = identities.find(u => u.id === identityId);
    if (!target) return null;

    const bindingConfig = loadBindingConfig();
    const isLegacyAliasOwner = getLockedLegacyAccountAliasOwnerId() === identityId;
    const isGlobalDefaultIdentity = bindingConfig.globalDefaults.userIdentityId === identityId;
    const boundCharacters = scanBoundCharacters(bindingConfig, identityId);

    const activeAltAccountsCount = loadChatAltAccounts()
        .filter(alt => !alt.deletedAt && alt.userIdentityId === identityId)
        .length;

    const effectiveAcctId = resolveEffectiveUserAccountId(identityId);
    const accountStorageId = resolveStorageAccountId(effectiveAcctId);
    const hot = loadAccountHot(effectiveAcctId);
    const fin = hot ? loadAccountFinanceHot(effectiveAcctId) : null;
    const accountCash = hot ? Math.max(0, Math.round(hot.cash || 0)) : 0;
    const accountBankDemand = fin
        ? fin.bankCards.reduce((sum, card) => sum + Math.max(0, Math.round(card.demandBalance || 0)), 0)
        : 0;
    const accountNonCashCount = hot ? hot.nonCash.length : 0;
    const accountActiveSubCardsCount = hot
        ? hot.subCards.filter(card => !isSubCardInactive(card)).length
        : 0;

    const momentsStats = countMomentsForUserIdentity(identityId, {
        includeUnassignedLegacy: isLegacyAliasOwner,
    });

    const xhsV2BucketKeysCount = typeof window !== "undefined"
        ? kvKeysWithPrefix(`xhs:v2:${identityId}:`).length
        : 0;

    const sessionsById = new Map(loadChatSessions().map(s => [s.id, s]));
    const idleReconnectRuleIds = loadIdleReconnectRules()
        .filter(rule => {
            if (rule.ownerUserId === identityId) return true;
            const sess = sessionsById.get(rule.sessionId);
            if (!sess) return false;
            const ownerEntity = resolveSessionTargetOwnerEntityId(sess);
            return ownerEntity ? extractRawUserId(ownerEntity) === identityId : false;
        })
        .map(rule => rule.id);

    return {
        identityId,
        identityName: target.name || "未命名身份",
        remainingCountAfterDelete: Math.max(0, identities.length - 1),
        isLegacyAliasOwner,
        isGlobalDefaultIdentity,
        boundCharacters,
        activeAltAccountsCount,
        accountStorageId,
        accountCash,
        accountBankDemand,
        accountTotalLiquid: accountCash + accountBankDemand,
        accountNonCashCount,
        accountActiveSubCardsCount,
        momentsOwnPosts: momentsStats.ownPosts,
        momentsUnassignedLegacyPosts: momentsStats.unassignedLegacyPosts,
        momentsTotalPosts: momentsStats.totalPosts,
        momentsComments: momentsStats.comments,
        momentsLikes: momentsStats.likes,
        momentsHasProfile: momentsStats.hasProfile,
        xhsV2BucketKeysCount,
        idleReconnectRuleIds,
    };
}

/** 将所有绑定在 fromIdentityId 上的角色配置原子改绑到 toIdentityId（并清理全局默认指向）。 */
export function rebindAllCharactersFromIdentity(
    fromIdentityId: string,
    toIdentityId: string,
): number {
    const config = loadBindingConfig();
    let changed = false;
    let reboundCharacters = 0;

    const replaceSlot = (slot: BindingSlot): BindingSlot => {
        if (slot.userIdentityId !== fromIdentityId) return slot;
        changed = true;
        return { ...slot, userIdentityId: toIdentityId };
    };

    const clearIfMatched = (slot: BindingSlot): BindingSlot => {
        if (slot.userIdentityId !== fromIdentityId) return slot;
        changed = true;
        const { userIdentityId: _removed, ...rest } = slot;
        return rest;
    };

    const nextCharacterBindings = config.characterBindings.map(cb => {
        let charTouched = false;
        const nextDefaults = cb.defaults?.userIdentityId === fromIdentityId
            ? ((charTouched = true), replaceSlot(cb.defaults))
            : cb.defaults;
        const nextAppOverrides: Partial<Record<string, BindingSlot>> = {};
        for (const [appId, slot] of Object.entries(cb.appOverrides || {})) {
            if (slot && slot.userIdentityId === fromIdentityId) {
                charTouched = true;
                nextAppOverrides[appId] = replaceSlot(slot);
            } else {
                nextAppOverrides[appId] = slot;
            }
        }
        if (charTouched) reboundCharacters += 1;
        return {
            ...cb,
            defaults: nextDefaults,
            appOverrides: nextAppOverrides,
        };
    });

    const nextAppDefaults: Partial<Record<string, BindingSlot>> | undefined = config.appDefaults
        ? Object.fromEntries(
            Object.entries(config.appDefaults).map(([appId, slot]) => [
                appId,
                slot ? clearIfMatched(slot) : slot,
            ]),
        )
        : undefined;

    const nextGlobalDefaults = clearIfMatched(config.globalDefaults);

    if (changed) {
        saveBindingConfig({
            ...config,
            globalDefaults: nextGlobalDefaults,
            ...(nextAppDefaults ? { appDefaults: nextAppDefaults } : {}),
            characterBindings: nextCharacterBindings,
        });
    }
    return reboundCharacters;
}

/**
 * 安全删除指定用户身份（支持删除旧默认用户）：
 * 1. 强校验至少保留 1 个其他身份；
 * 2. 若仍有角色绑定，强制改绑后才放行；
 * 3. 余额结转严格走银行提现 + 标准 pay/earn 记账，全站资金严格守恒；
 * 4. 可选迁移旧朋友圈动态与清理残留 KV，并退役旧 "user" 别名锁、切换当前激活用户。
 */
export function deleteUserIdentitySafely(
    options: DeleteUserIdentityOptions,
): DeleteUserIdentityResult {
    const identities = loadUserIdentities();
    const target = identities.find(u => u.id === options.identityId);
    if (!target) {
        return {
            ok: false,
            error: "未找到要删除的用户身份。",
            reboundCharacters: 0,
            transferredAmount: 0,
            migratedMomentsPosts: 0,
            cleanedResidualKeys: 0,
        };
    }

    const remaining = identities.filter(u => u.id !== options.identityId);
    if (remaining.length === 0) {
        return {
            ok: false,
            error: "至少需要保留 1 个用户身份，无法删除最后一个身份。",
            reboundCharacters: 0,
            transferredAmount: 0,
            migratedMomentsPosts: 0,
            cleanedResidualKeys: 0,
        };
    }

    const impact = scanUserIdentityDeletionImpact(options.identityId);
    if (!impact) {
        return {
            ok: false,
            error: "身份影响面扫描失败。",
            reboundCharacters: 0,
            transferredAmount: 0,
            migratedMomentsPosts: 0,
            cleanedResidualKeys: 0,
        };
    }

    // 1. 角色绑定安全校验与一键改绑
    let reboundCharacters = 0;
    if (impact.boundCharacters.length > 0) {
        const rebindTarget = options.rebindTargetIdentityId?.trim() || "";
        if (!rebindTarget || rebindTarget === options.identityId || !remaining.some(u => u.id === rebindTarget)) {
            return {
                ok: false,
                error: `仍有 ${impact.boundCharacters.length} 个角色绑定在该身份下，请先选择要一键改绑的目标用户。`,
                reboundCharacters: 0,
                transferredAmount: 0,
                migratedMomentsPosts: 0,
                cleanedResidualKeys: 0,
            };
        }
        reboundCharacters = rebindAllCharactersFromIdentity(options.identityId, rebindTarget);
    } else if (impact.isGlobalDefaultIdentity) {
        // 没有角色绑定但全局默认槽位仍指向该身份时，顺手清掉悬空引用
        rebindAllCharactersFromIdentity(options.identityId, remaining[0].id);
    }

    // 2. 真实账户余额处置（必须在退役旧 "user" 别名锁之前操作，确保能准确定位 acct:user）
    let transferredAmount = 0;
    const sourceAcctId = resolveEffectiveUserAccountId(options.identityId);
    const sourceStorageId = resolveStorageAccountId(sourceAcctId);
    const existingHot = loadAccountHot(sourceAcctId);

    if (options.balanceAction === "transfer" && existingHot) {
        const targetUid = options.balanceTargetIdentityId?.trim() || "";
        if (!targetUid || targetUid === options.identityId || !remaining.some(u => u.id === targetUid)) {
            return {
                ok: false,
                error: "请选择有效的余额结转目标用户。",
                reboundCharacters,
                transferredAmount: 0,
                migratedMomentsPosts: 0,
                cleanedResidualKeys: 0,
            };
        }
        const targetAcctId = resolveEffectiveUserAccountId(targetUid);
        // 先将名下各银行卡活期全部按标准路径提取回钱包零钱（资金守恒）
        const settledSource = settleAccountLazily(sourceAcctId);
        const fin = loadAccountFinanceHot(sourceAcctId);
        for (const card of fin.bankCards) {
            const bal = Math.max(0, Math.round(card.demandBalance || 0));
            if (bal > 0) {
                withdrawFromDemand({
                    accountId: sourceAcctId,
                    cardId: card.id,
                    amount: bal,
                    skipPasswordCheck: true,
                    note: "删除身份结转提现",
                });
            }
        }
        // 撤销名下全部活跃副卡，防止已删身份继续扣款
        for (const subCard of settledSource.subCards) {
            if (!isSubCardInactive(subCard)) {
                revokeSubCard(sourceAcctId, subCard.id);
            }
        }
        const refreshedSource = loadAccountHot(sourceAcctId);
        const cashToMove = refreshedSource ? Math.max(0, Math.round(refreshedSource.cash || 0)) : 0;
        if (cashToMove > 0) {
            const debit = pay(sourceAcctId, {
                amount: cashToMove,
                title: `删除身份结转至目标账户`,
                category: "账户结转",
                source: "transfer",
                paymentMethod: "wallet",
            });
            if (debit.ok) {
                const credit = earn(
                    targetAcctId,
                    {
                        amount: cashToMove,
                        title: `接收旧身份(${impact.identityName})结转`,
                        category: "账户结转",
                        source: "transfer",
                    },
                    { immediate: true },
                );
                if (credit.ok) {
                    transferredAmount = cashToMove;
                } else {
                    // 极端异常回滚，严守全站资金守恒
                    earn(
                        sourceAcctId,
                        {
                            amount: cashToMove,
                            title: "结转异常自动退回",
                            category: "账户结转",
                            source: "transfer",
                        },
                        { immediate: true },
                    );
                }
            }
        }
        flushAccountStorage();
        flushFinanceStorage();
    } else if (options.balanceAction === "clear" && existingHot) {
        for (const subCard of existingHot.subCards) {
            if (!isSubCardInactive(subCard)) {
                revokeSubCard(sourceAcctId, subCard.id);
            }
        }
        deleteAccountData(sourceAcctId);
        if (typeof window !== "undefined") {
            kvRemove(`${FIN_ACCOUNT_PREFIX}${sourceStorageId}`);
        }
        invalidateAccountFinanceCache(sourceAcctId);
    }

    // 3. 朋友圈旧动态与封面/签名迁移
    let migratedMomentsPosts = 0;
    const momentsTargetId = options.migrateMomentsTargetIdentityId?.trim() || "";
    if (momentsTargetId && momentsTargetId !== options.identityId && remaining.some(u => u.id === momentsTargetId)) {
        const res = migrateMomentsToUserIdentity(momentsTargetId, {
            fromIdentityId: options.identityId,
            includeUnassignedLegacy: impact.isLegacyAliasOwner,
            migrateProfileIfEmpty: true,
        });
        migratedMomentsPosts = res.posts;
    }

    // 4. 可选清理残留数据（小红书 V2 桶、活人感、朋友圈封面/水位、聊天小号、废弃账户与主动消息规则）
    let cleanedResidualKeys = 0;
    if (options.cleanupResidualData) {
        cleanupMomentsResidualForUser(options.identityId, {
            clearLegacyGlobalKeys: impact.isLegacyAliasOwner,
        });
        cleanedResidualKeys += cleanupLivingRelationStatesForUser(options.identityId);

        if (typeof window !== "undefined") {
            const xhsKeys = kvKeysWithPrefix(`xhs:v2:${options.identityId}:`);
            for (const key of xhsKeys) {
                kvRemove(key);
                cleanedResidualKeys += 1;
            }
        }

        // 软删除挂在被删用户下的聊天小号，避免悬空小号无法归属
        const altAccounts = loadChatAltAccounts();
        for (const alt of altAccounts) {
            if (!alt.deletedAt && alt.userIdentityId === options.identityId) {
                deleteChatAltAccount(alt.id);
                cleanedResidualKeys += 1;
            }
        }

        // 清理归属于被删用户的冷场重连规则与离线预约
        for (const ruleId of impact.idleReconnectRuleIds) {
            removeIdleReconnectRule(ruleId);
            void cancelBailoutPrefix(`idle:${ruleId}:`);
            cleanedResidualKeys += 1;
        }

        // 若已结转余额且勾选清理残留，一并清掉已清空的旧账户热/冷/金融空壳
        if (options.balanceAction === "transfer") {
            const afterSource = loadAccountHot(sourceAcctId);
            if (!afterSource || (afterSource.cash === 0 && afterSource.nonCash.length === 0)) {
                deleteAccountData(sourceAcctId);
                if (typeof window !== "undefined") {
                    kvRemove(`${FIN_ACCOUNT_PREFIX}${sourceStorageId}`);
                }
                invalidateAccountFinanceCache(sourceAcctId);
                cleanedResidualKeys += 1;
            }
        }
    }

    // 5. 退役旧 "user" 别名锁（若本次删除的是旧默认用户），保存剩余身份并切换当前激活用户
    retireLegacyUserAccountOwner(options.identityId);
    saveUserIdentities(remaining);

    const currentScope = loadChatScope();
    const fallbackNextUserId = (
        options.rebindTargetIdentityId && remaining.some(u => u.id === options.rebindTargetIdentityId)
            ? options.rebindTargetIdentityId
            : (options.migrateMomentsTargetIdentityId && remaining.some(u => u.id === options.migrateMomentsTargetIdentityId)
                ? options.migrateMomentsTargetIdentityId
                : remaining[0].id)
    );
    if (!currentScope.userIdentityId || currentScope.userIdentityId === options.identityId) {
        setActiveUserIdentity(fallbackNextUserId, { chatAccountId: null });
    }

    return {
        ok: true,
        reboundCharacters,
        transferredAmount,
        migratedMomentsPosts,
        cleanedResidualKeys,
        nextActiveIdentityId: fallbackNextUserId,
    };
}
