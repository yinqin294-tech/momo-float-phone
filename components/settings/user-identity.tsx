"use client";

import { useState, useEffect, useCallback, useContext, useMemo } from "react";
import { Plus, User, Trash2, FileEdit, AlertTriangle, X } from "lucide-react";
import { SettingsContext } from "../phone-settings-app";
import { loadUserIdentities, saveUserIdentities } from "@/lib/settings-storage";
import { kvGet } from "@/lib/kv-db";
import { formatCnyInt, getLockedLegacyAccountAliasOwnerId } from "@/lib/account-storage";
import {
    deleteUserIdentitySafely,
    scanUserIdentityDeletionImpact,
    type UserIdentityDeletionImpact,
} from "@/lib/user-identity-lifecycle";
import {
    createEmptyUserIdentity,
    UserIdentityEditorSheet,
    type UserIdentity,
} from "./user-identity-editor-sheet";

export type { UserIdentity } from "./user-identity-editor-sheet";

const USER_IDENTITIES_STORAGE_KEY = "ai_phone_user_identities_v1";

const DEFAULT_IDENTITIES: UserIdentity[] = [
    {
        id: "identity-1",
        name: "李斯特",
        bio: "一个普通的上班族，喜欢在周末去咖啡馆看书。",
        gender: "男",
        age: "26",
        occupation: "程序员",
        customSettings: "性格温和，说话带有一点理性逻辑。",
    },
    {
        id: "identity-2",
        name: "匿名用户",
        bio: "神秘的过客。",
        gender: "保密",
        age: "未知",
        occupation: "自由职业者",
        customSettings: "说话简短，带有神秘色彩。",
    }
];

export function UserIdentitySettings() {
    const { setSubpageRightAction } = useContext(SettingsContext);
    const [identities, setIdentitiesRaw] = useState<UserIdentity[]>([]);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [isNewIdentity, setIsNewIdentity] = useState(false);
    const [deleteImpact, setDeleteImpact] = useState<UserIdentityDeletionImpact | null>(null);
    const [targetUserId, setTargetUserId] = useState<string>("");
    const [balanceAction, setBalanceAction] = useState<"transfer" | "clear" | "keep">("transfer");
    const [migrateMoments, setMigrateMoments] = useState<boolean>(true);
    const [cleanupResidual, setCleanupResidual] = useState<boolean>(true);
    const [deleteError, setDeleteError] = useState<string>("");
    const [statusNotice, setStatusNotice] = useState<string>("");

    const lockedLegacyOwnerId = useMemo(
        () => getLockedLegacyAccountAliasOwnerId(),
        [identities],
    );

    useEffect(() => {
        const saved = loadUserIdentities();
        if (saved.length > 0) {
            setIdentitiesRaw(saved);
            return;
        }
        // 仅首次全新安装（存储键从未存在过）才写入预置身份；已有用户并删除默认身份后绝不自动复活空白默认用户
        const rawStored = typeof window !== "undefined" ? kvGet(USER_IDENTITIES_STORAGE_KEY) : null;
        if (rawStored === null) {
            setIdentitiesRaw(DEFAULT_IDENTITIES);
            saveUserIdentities(DEFAULT_IDENTITIES);
        } else {
            setIdentitiesRaw([]);
        }
    }, []);

    const setIdentities = useCallback((next: UserIdentity[]) => {
        setIdentitiesRaw(next);
        saveUserIdentities(next);
    }, []);

    const addIdentity = useCallback(() => {
        const newIdentity = createEmptyUserIdentity();
        const next = [newIdentity, ...identities];
        setIdentities(next);
        setIsNewIdentity(true);
        setEditingId(newIdentity.id);
    }, [identities, setIdentities]);

    useEffect(() => {
        setSubpageRightAction("identity",
            <button
                onClick={addIdentity}
                className="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-[20px] bg-black px-4 text-xs font-bold text-white shadow-sm transition-all hover:bg-gray-800 hover:shadow-md active:scale-95 focus:outline-none"
            >
                <Plus size={15} strokeWidth={1.8} />
                <span>新增身份</span>
            </button>
        );
        return () => setSubpageRightAction("identity", null);
    }, [addIdentity, setSubpageRightAction]);

    const updateIdentity = (id: string, updates: Partial<UserIdentity>) => {
        setIdentities(identities.map(i => i.id === id ? { ...i, ...updates } : i));
    };

    const removeIdentity = (id: string) => {
        const next = identities.filter(i => i.id !== id);
        setIdentities(next);
        if (editingId === id) {
            setEditingId(null);
            setIsNewIdentity(false);
        }
    };

    const openSafeDeleteModal = (id: string) => {
        if (identities.length <= 1) {
            setStatusNotice("至少需要保留 1 个用户身份，无法删除最后一个身份。");
            return;
        }
        const impact = scanUserIdentityDeletionImpact(id);
        if (!impact) return;
        const otherCandidates = identities.filter(item => item.id !== id);
        setTargetUserId(otherCandidates[0]?.id || "");
        setBalanceAction(impact.accountTotalLiquid > 0 ? "transfer" : (impact.accountActiveSubCardsCount > 0 ? "clear" : "keep"));
        setMigrateMoments(impact.momentsTotalPosts > 0 || impact.momentsHasProfile);
        setCleanupResidual(true);
        setDeleteError("");
        setDeleteImpact(impact);
    };

    const handleConfirmSafeDelete = () => {
        if (!deleteImpact) return;
        setDeleteError("");
        const result = deleteUserIdentitySafely({
            identityId: deleteImpact.identityId,
            rebindTargetIdentityId: deleteImpact.boundCharacters.length > 0 ? targetUserId : undefined,
            balanceAction,
            balanceTargetIdentityId: balanceAction === "transfer" ? targetUserId : undefined,
            migrateMomentsTargetIdentityId: migrateMoments ? targetUserId : undefined,
            cleanupResidualData: cleanupResidual,
        });
        if (!result.ok) {
            setDeleteError(result.error || "删除失败，请检查选项后重试。");
            return;
        }
        const updatedList = loadUserIdentities();
        setIdentitiesRaw(updatedList);
        if (editingId === deleteImpact.identityId) {
            setEditingId(null);
            setIsNewIdentity(false);
        }
        const summaryParts: string[] = [`已安全删除「${deleteImpact.identityName}」`];
        if (result.reboundCharacters > 0) summaryParts.push(`改绑 ${result.reboundCharacters} 个角色`);
        if (result.transferredAmount > 0) summaryParts.push(`结转余额 ${formatCnyInt(result.transferredAmount)}`);
        if (result.migratedMomentsPosts > 0) summaryParts.push(`迁移 ${result.migratedMomentsPosts} 条朋友圈`);
        setStatusNotice(summaryParts.join(" · "));
        setDeleteImpact(null);
    };

    const otherIdentitiesForDelete = deleteImpact
        ? identities.filter(item => item.id !== deleteImpact.identityId)
        : [];

    return (
        <div className="flex flex-col gap-6">
            <div className="flex items-center">
                <h2 className="m-0 mx-2 ts-28 font-bold italic leading-none text-black">User Identity</h2>
            </div>

            {statusNotice && (
                <div className="mx-1 flex items-center justify-between gap-2 rounded-2xl border border-[var(--c-border)] bg-[var(--c-card)] px-3.5 py-2.5 ts-12 text-[var(--c-text)]">
                    <span>{statusNotice}</span>
                    <button
                        type="button"
                        className="ui-bare-btn shrink-0 opacity-60"
                        aria-label="关闭提示"
                        onClick={() => setStatusNotice("")}
                    >
                        <X size={14} />
                    </button>
                </div>
            )}

            {identities.length === 0 ? (
                <div className="ui-empty">
                    <div className="ui-icon-circle">
                        <User size={24} />
                    </div>
                    <span className="menu-label font-semibold">没有身份卡片</span>
                    <span className="menu-desc max-w-[240px]">
                        在此管理您的个人身份信息，以便 AI 能够更好地了解您。
                    </span>
                    <button onClick={addIdentity} className="ui-btn ui-btn-primary rounded-[20px] mt-2">
                        <Plus size={16} /> 添加身份
                    </button>
                </div>
            ) : (
                <div className="grid grid-cols-2 gap-3">
                    {identities.map(identity => (
                        <div
                            key={identity.id}
                            className="ui-config-card min-w-0 cursor-pointer overflow-hidden"
                            style={{ aspectRatio: "3 / 2", padding: "12px", justifyContent: "space-between" }}
                            role="button"
                            tabIndex={0}
                            aria-label={`编辑 ${identity.name || "身份"}`}
                            onClick={() => setEditingId(identity.id)}
                            onKeyDown={(event) => {
                                if (event.target !== event.currentTarget) return;
                                if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    setEditingId(identity.id);
                                }
                            }}
                        >
                            <div className="min-w-0 flex flex-col gap-1">
                                <div className="flex items-center gap-1.5 min-w-0">
                                    <span className="truncate text-[calc(14.4px*var(--app-text-scale,1))] font-bold leading-tight text-[var(--c-text-title)]">{identity.name || "未命名身份"}</span>
                                    {lockedLegacyOwnerId === identity.id && (
                                        <span className="shrink-0 rounded-full bg-[var(--c-input)] px-1.5 py-0.5 ts-10 text-[var(--c-text)] opacity-75">
                                            旧默认
                                        </span>
                                    )}
                                </div>
                                <span className="menu-desc truncate">{identity.occupation || identity.bio || identity.gender || "未填写身份信息"}</span>
                            </div>
                            <div className="flex items-end justify-between gap-2">
                                {identity.avatarUrl ? (
                                    <img src={identity.avatarUrl} alt={identity.name} className="h-9 w-9 rounded-full object-cover shrink-0" />
                                ) : (
                                    <div className="h-9 w-9 rounded-full bg-[var(--c-page-body-bg)] text-[var(--c-icon)] grid place-items-center shrink-0">
                                        <User size={18} />
                                    </div>
                                )}

                                <div className="flex gap-2 shrink-0 items-center">
                                    <button
                                        type="button"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            setEditingId(identity.id);
                                        }}
                                        className="ui-link-btn"
                                    >
                                        <FileEdit size={18} />
                                    </button>
                                    <button
                                        type="button"
                                        disabled={identities.length <= 1}
                                        title={identities.length <= 1 ? "至少保留 1 个用户身份" : "安全删除该用户身份"}
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            openSafeDeleteModal(identity.id);
                                        }}
                                        className="ui-link-btn disabled:opacity-35 disabled:cursor-not-allowed"
                                        data-variant="danger"
                                    >
                                        <Trash2 size={18} />
                                    </button>
                                </div>
                            </div>
                        </div>
                    ))}
                </div>
            )}

            {editingId && (() => {
                const identity = identities.find(item => item.id === editingId);
                if (!identity) return null;
                return (
                    <UserIdentityEditorSheet
                        identity={identity}
                        title={isNewIdentity ? "添加身份" : "编辑身份"}
                        onChange={(updates) => updateIdentity(identity.id, updates)}
                        onCancel={() => {
                            if (isNewIdentity) removeIdentity(identity.id);
                            setIsNewIdentity(false);
                            setEditingId(null);
                        }}
                        onConfirm={() => {
                            setIsNewIdentity(false);
                            setEditingId(null);
                        }}
                    />
                );
            })()}

            {deleteImpact && (
                <div
                    className="modal-overlay modal-overlay-bottom"
                    data-ui="modal"
                    onClick={() => setDeleteImpact(null)}
                >
                    <div
                        className="modal-sheet"
                        data-ui="modal-sheet"
                        role="dialog"
                        aria-modal="true"
                        aria-label={`安全删除「${deleteImpact.identityName}」`}
                        onClick={event => event.stopPropagation()}
                    >
                        <div className="modal-header" data-ui="modal-header">
                            <div className="flex items-center gap-2 min-w-0">
                                <AlertTriangle size={18} className="shrink-0 text-[var(--c-danger)]" />
                                <span className="modal-header-title truncate">
                                    安全删除「{deleteImpact.identityName}」
                                </span>
                            </div>
                            <button
                                type="button"
                                onClick={() => setDeleteImpact(null)}
                                className="modal-header-btn modal-header-btn-muted"
                                aria-label="取消"
                            >
                                <X size={18} />
                            </button>
                        </div>

                        <div
                            className="modal-body flex flex-col gap-3.5"
                            data-ui="modal-body"
                            style={{ paddingBottom: "calc(24px + env(safe-area-inset-bottom, 0px))" }}
                        >
                            {deleteImpact.isLegacyAliasOwner && (
                                <div className="rounded-xl border border-[var(--c-border)] bg-[var(--c-input)] px-3 py-2 ts-12 text-[var(--c-text)] leading-relaxed">
                                    该身份是旧存档的「默认用户」（关联旧账户 <code>{deleteImpact.accountStorageId}</code>）。删除后系统将退役旧默认锁并动态切换到现存用户，不会再自动复活空白默认身份。
                                </div>
                            )}

                            {/* 关联数据扫描清单 */}
                            <div className="rounded-xl border border-[var(--c-border)] bg-[var(--c-card)] p-3 flex flex-col gap-1.5 ts-12 text-[var(--c-text)]">
                                <div className="font-semibold text-[var(--c-text-title)] mb-0.5">关联数据检测</div>
                                <div>· 绑定角色：{deleteImpact.boundCharacters.length > 0 ? `${deleteImpact.boundCharacters.length} 个（${deleteImpact.boundCharacters.slice(0, 4).map(c => c.characterName).join("、")}${deleteImpact.boundCharacters.length > 4 ? " 等" : ""}）` : "无"}</div>
                                <div>· 真实账户：现金 {formatCnyInt(deleteImpact.accountCash)} / 银行活期 {formatCnyInt(deleteImpact.accountBankDemand)}{deleteImpact.accountActiveSubCardsCount > 0 ? ` / 活跃副卡 ${deleteImpact.accountActiveSubCardsCount} 张` : ""}</div>
                                <div>· 朋友圈动态：{deleteImpact.momentsTotalPosts} 条{deleteImpact.momentsUnassignedLegacyPosts > 0 ? `（含 ${deleteImpact.momentsUnassignedLegacyPosts} 条旧存档未归属动态）` : ""}</div>
                                <div>· 聊天小号：{deleteImpact.activeAltAccountsCount} 个 · 小红书 V2 桶：{deleteImpact.xhsV2BucketKeysCount} 项</div>
                            </div>

                            {/* 接收迁移/改绑的目标用户 */}
                            {(deleteImpact.boundCharacters.length > 0 || balanceAction === "transfer" || migrateMoments) && otherIdentitiesForDelete.length > 0 && (
                                <label className="flex flex-col gap-1.5 ts-12">
                                    <span className="font-semibold text-[var(--c-text-title)]">
                                        {deleteImpact.boundCharacters.length > 0 ? "一键改绑 / 接收迁移的目标用户（必选）" : "接收迁移 / 结转的目标用户"}
                                    </span>
                                    <select
                                        className="ui-input ts-13"
                                        value={targetUserId}
                                        onChange={e => setTargetUserId(e.target.value)}
                                    >
                                        {otherIdentitiesForDelete.map(u => (
                                            <option key={u.id} value={u.id}>
                                                {u.name || "未命名身份"}
                                            </option>
                                        ))}
                                    </select>
                                    {deleteImpact.boundCharacters.length > 0 && (
                                        <span className="ts-11 text-[var(--c-text)] opacity-75">
                                            删除前将自动把上述 {deleteImpact.boundCharacters.length} 个角色的配置绑定全部转移至该用户，避免角色后台失联。
                                        </span>
                                    )}
                                </label>
                            )}

                            {/* 余额处置 */}
                            {(deleteImpact.accountTotalLiquid > 0 || deleteImpact.accountActiveSubCardsCount > 0) && (
                                <div className="flex flex-col gap-1.5 ts-12">
                                    <span className="font-semibold text-[var(--c-text-title)]">账户余额与副卡处置</span>
                                    <select
                                        className="ui-input ts-13"
                                        value={balanceAction}
                                        onChange={e => setBalanceAction(e.target.value as "transfer" | "clear" | "keep")}
                                    >
                                        <option value="transfer">结转全部现金与活期余额到目标用户（严格资金守恒）</option>
                                        <option value="clear">清空该废弃账户余额并撤销其副卡</option>
                                        <option value="keep">暂保留原账户键值不动</option>
                                    </select>
                                </div>
                            )}

                            {/* 朋友圈旧动态迁移 */}
                            {(deleteImpact.momentsTotalPosts > 0 || deleteImpact.momentsHasProfile) && (
                                <label className="flex items-start gap-2.5 ts-12 text-[var(--c-text)] cursor-pointer">
                                    <input
                                        type="checkbox"
                                        className="mt-0.5 shrink-0"
                                        checked={migrateMoments}
                                        onChange={e => setMigrateMoments(e.target.checked)}
                                    />
                                    <span>
                                        将 {deleteImpact.momentsTotalPosts} 条历史朋友圈动态（含评论、点赞及封面/签名）迁移到目标用户
                                    </span>
                                </label>
                            )}

                            {/* 清理残留数据 */}
                            <label className="flex items-start gap-2.5 ts-12 text-[var(--c-text)] cursor-pointer">
                                <input
                                    type="checkbox"
                                    className="mt-0.5 shrink-0"
                                    checked={cleanupResidual}
                                    onChange={e => setCleanupResidual(e.target.checked)}
                                />
                                <span>
                                    同时清理该用户的残留数据（小红书 V2 隔离桶、活人感状态、朋友圈封面/水位、关联小号与冷场重连规则）
                                </span>
                            </label>

                            {deleteError && (
                                <div className="rounded-xl bg-red-500/10 px-3 py-2 ts-12 text-[var(--c-danger)]">
                                    {deleteError}
                                </div>
                            )}

                            <div className="flex gap-2.5 pt-1">
                                <button
                                    type="button"
                                    className="ui-btn ui-btn-ghost flex-1"
                                    onClick={() => setDeleteImpact(null)}
                                >
                                    取消
                                </button>
                                <button
                                    type="button"
                                    className="ui-btn flex-1 font-semibold text-white"
                                    style={{ background: "var(--c-danger)" }}
                                    disabled={
                                        (deleteImpact.boundCharacters.length > 0 && !targetUserId)
                                        || (balanceAction === "transfer" && !targetUserId)
                                    }
                                    onClick={handleConfirmSafeDelete}
                                >
                                    {deleteImpact.boundCharacters.length > 0 ? "一键改绑并删除" : "确认安全删除"}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
