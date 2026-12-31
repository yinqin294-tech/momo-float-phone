"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowRightLeft, Check, Copy, RefreshCw, ShieldCheck, Trash2, UserRound, Wrench } from "lucide-react";
import { loadCharacters } from "@/lib/character-storage";
import { loadChatMessages, loadChatSessions, type ChatSession } from "@/lib/chat-storage";
import { loadUserIdentities } from "@/lib/settings-storage";
import {
    ACTIVE_USER_UPDATED_EVENT,
    CHAT_SCOPE_UPDATED_EVENT,
    getActiveChatActor,
    setActiveUserIdentity,
} from "@/lib/chat-scope-storage";
import {
    PRIVACY_SETTINGS_UPDATED_EVENT,
    loadPrivacySettings,
    resolvePrivacyPolicy,
    setUserCharacterPrivacyOverride,
    updateGlobalPrivacyDefault,
    type PrivacyVisibilityLevel,
} from "@/lib/privacy-settings";
import {
    clearPromptOwnershipAuditLogs,
    createCharacterObserver,
    createUserObserver,
    evaluateSessionVisibility,
    getRecentPromptOwnershipAuditLogs,
    isMemoryEntryAllowedForDialogue,
    resolveMemoryEntryOwnership,
    resolveSessionOwnership,
    type DataObserver,
} from "@/lib/data-access";
import { loadMemoryEntries } from "@/lib/memory-storage";
import {
    formatCnyInt,
    getDefaultBoundUserIdForAccountAlias,
    loadAccountHot,
    resolveEffectiveUserAccountId,
} from "@/lib/account-storage";
import { extractRawUserId, makeCharEntityId, makeUserEntityId } from "@/lib/entity-id";
import {
    fixMisattributedPrivateSessions,
    reassignPrivateSessionOwner,
    scanMisattributedPrivateSessions,
} from "@/lib/multi-user-migration";
import {
    CHARACTER_WORLDS_UPDATED_EVENT,
    CITY_DISTANCE_LABELS,
    WORLD_GRAPH_SETTINGS_UPDATED_EVENT,
    listAllCityDistancePairs,
    loadWorldGraphSettings,
    saveWorldGraphSettings,
    setCityDistanceLevel,
    type CityDistanceLevel,
} from "@/lib/character-world-storage";
import { MigrationAuditPanel } from "./migration-audit-panel";
import { IntelSettingsPanel } from "./intel-settings-panel";
import { countUnassignedLegacyMoments, migrateMomentsToUserIdentity } from "@/lib/moments-storage";

const VISIBILITY_LABELS: Record<PrivacyVisibilityLevel, string> = {
    hidden: "隐藏",
    fuzzy: "模糊提示（默认）",
    full: "完整显示",
};

type IsolationSelfCheckProps = {
    onNotice: (msg: string) => void;
};

type MemoryAuditStats = {
    total: number;
    allowed: number;
    blocked: number;
    unknownLegacy: number;
};

function formatSessionTitle(session: ChatSession, charNameById: Map<string, string>): string {
    if (session.isGroup) {
        return `[群聊] ${session.groupName || session.id}`;
    }
    const peerName = charNameById.get(session.contactId) || session.contactId;
    return `[私聊] ${peerName}${session.chatAccountId ? " (小号)" : ""}`;
}

export function IsolationSelfCheck({ onNotice }: IsolationSelfCheckProps) {
    const [tick, setTick] = useState(0);
    const [copied, setCopied] = useState(false);

    const identities = useMemo(() => {
        void tick;
        return loadUserIdentities();
    }, [tick]);
    const characters = useMemo(() => {
        void tick;
        return loadCharacters();
    }, [tick]);
    const sessions = useMemo(() => {
        void tick;
        return loadChatSessions();
    }, [tick]);
    const privacyStore = useMemo(() => {
        void tick;
        return loadPrivacySettings();
    }, [tick]);
    const activeActor = useMemo(() => {
        void tick;
        return getActiveChatActor();
    }, [tick]);
    const worldGraphSettings = useMemo(() => {
        void tick;
        return loadWorldGraphSettings();
    }, [tick]);
    const cityDistancePairs = useMemo(() => {
        void tick;
        return listAllCityDistancePairs();
    }, [tick]);

    // 报告筛选器状态
    const [selectedSessionId, setSelectedSessionId] = useState<string>("");
    const [selectedCharId, setSelectedCharId] = useState<string>("");
    const [observerMode, setObserverMode] = useState<string>("character"); // "character" | "user:<uid>"
    const [overrideUserId, setOverrideUserId] = useState<string>("");
    const [overrideCharId, setOverrideCharId] = useState<string>("");
    const [memStats, setMemStats] = useState<MemoryAuditStats | null>(null);
    const [manualSessionId, setManualSessionId] = useState<string>("");
    const [manualTargetUserId, setManualTargetUserId] = useState<string>("");
    const [manualMergeExisting, setManualMergeExisting] = useState<boolean>(true);
    const [manualUpdateUserMsgs, setManualUpdateUserMsgs] = useState<boolean>(true);

    const misattributedCandidates = useMemo(() => {
        void tick;
        return scanMisattributedPrivateSessions();
    }, [tick]);

    const [momentsClaimTargetUserId, setMomentsClaimTargetUserId] = useState<string>("");
    const unassignedLegacyMoments = useMemo(() => {
        void tick;
        return countUnassignedLegacyMoments();
    }, [tick]);

    const mainCharPrivateSessions = useMemo(() => {
        return sessions.filter(s => (
            !s.isGroup
            && !s.chatAccountId
            && s.peerKind !== "user"
            && !s.contactId.startsWith("user:")
        ));
    }, [sessions]);

    useEffect(() => {
        const bump = () => setTick(v => v + 1);
        window.addEventListener(ACTIVE_USER_UPDATED_EVENT, bump);
        window.addEventListener(CHAT_SCOPE_UPDATED_EVENT, bump);
        window.addEventListener(PRIVACY_SETTINGS_UPDATED_EVENT, bump);
        window.addEventListener("user-identities-updated", bump);
        window.addEventListener(CHARACTER_WORLDS_UPDATED_EVENT, bump);
        window.addEventListener(WORLD_GRAPH_SETTINGS_UPDATED_EVENT, bump);
        window.addEventListener("chat-messages-updated", bump);
        window.addEventListener("moments-updated", bump);
        return () => {
            window.removeEventListener(ACTIVE_USER_UPDATED_EVENT, bump);
            window.removeEventListener(CHAT_SCOPE_UPDATED_EVENT, bump);
            window.removeEventListener(PRIVACY_SETTINGS_UPDATED_EVENT, bump);
            window.removeEventListener("user-identities-updated", bump);
            window.removeEventListener(CHARACTER_WORLDS_UPDATED_EVENT, bump);
            window.removeEventListener(WORLD_GRAPH_SETTINGS_UPDATED_EVENT, bump);
            window.removeEventListener("chat-messages-updated", bump);
            window.removeEventListener("moments-updated", bump);
        };
    }, []);

    useEffect(() => {
        if (!manualSessionId && mainCharPrivateSessions[0]) {
            setManualSessionId(mainCharPrivateSessions[0].id);
        } else if (manualSessionId && !mainCharPrivateSessions.some(s => s.id === manualSessionId)) {
            setManualSessionId(mainCharPrivateSessions[0]?.id || "");
        }
    }, [manualSessionId, mainCharPrivateSessions]);

    useEffect(() => {
        if (!manualTargetUserId && identities[0]) {
            setManualTargetUserId(identities[0].id);
        }
        if (!momentsClaimTargetUserId && identities[0]) {
            setMomentsClaimTargetUserId(activeActor.ownerUserId || identities[0].id);
        }
    }, [manualTargetUserId, momentsClaimTargetUserId, identities, activeActor.ownerUserId]);

    useEffect(() => {
        if (!selectedSessionId && sessions[0]) setSelectedSessionId(sessions[0].id);
    }, [selectedSessionId, sessions]);

    useEffect(() => {
        if (!selectedCharId && characters[0]) setSelectedCharId(characters[0].id);
        if (!overrideCharId && characters[0]) setOverrideCharId(characters[0].id);
    }, [selectedCharId, overrideCharId, characters]);

    useEffect(() => {
        if (!overrideUserId && identities[0]) setOverrideUserId(identities[0].id);
    }, [overrideUserId, identities]);

    // 异步统计所选角色在当前目标用户对话下的长期/核心记忆隔离情况
    useEffect(() => {
        if (!selectedCharId) {
            setMemStats(null);
            return;
        }
        let cancelled = false;
        const targetUid = observerMode.startsWith("user:")
            ? observerMode
            : (activeActor.ownerUserEntityId || (identities[0] ? makeUserEntityId(identities[0].id) : null));
        void loadMemoryEntries(selectedCharId).then(entries => {
            if (cancelled) return;
            let allowed = 0;
            let blocked = 0;
            let unknownLegacy = 0;
            for (const entry of entries) {
                const own = resolveMemoryEntryOwnership(entry);
                if (own.isLegacyUnknown) unknownLegacy += 1;
                if (targetUid) {
                    if (isMemoryEntryAllowedForDialogue(entry, selectedCharId, targetUid).allowed) {
                        allowed += 1;
                    } else {
                        blocked += 1;
                    }
                } else {
                    allowed += 1;
                }
            }
            setMemStats({ total: entries.length, allowed, blocked, unknownLegacy });
        }).catch(() => {
            if (!cancelled) setMemStats(null);
        });
        return () => { cancelled = true; };
    }, [selectedCharId, observerMode, activeActor.ownerUserEntityId, identities, tick]);

    const charNameById = useMemo(
        () => new Map(characters.map(c => [c.id, c.name])),
        [characters],
    );
    const userNameById = useMemo(
        () => new Map(identities.map(u => [u.id, u.name || "未命名用户"])),
        [identities],
    );

    const buildReportText = useCallback((): string => {
        const lines: string[] = [];
        const now = new Date().toLocaleString("zh-CN");
        const defaultAliasUid = getDefaultBoundUserIdForAccountAlias();
        const effectiveAcctId = resolveEffectiveUserAccountId(activeActor.ownerUserEntityId);
        const activeHot = loadAccountHot(effectiveAcctId);

        lines.push(`=== 多用户隔离自检报告 (${now}) ===`);
        lines.push("");
        lines.push("【1. 当前操作用户与账户别名】");
        lines.push(`- 当前操作主用户：${activeActor.ownerIdentity?.name || "未设置"} (${activeActor.ownerUserEntityId || "无"})`);
        lines.push(`- 当前聊天行动者：${activeActor.actorEntityId || "无"}${activeActor.chatAccountId ? ` (小号马甲: ${activeActor.identity?.name || activeActor.chatAccountId})` : " (主号)"}`);
        lines.push(`- 默认绑定用户别名：${defaultAliasUid ? `${userNameById.get(defaultAliasUid) || defaultAliasUid} (user:${defaultAliasUid} -> acct:user)` : "无"}`);
        lines.push(`- 当前生效存储账户：${effectiveAcctId}（现金：${activeHot ? formatCnyInt(activeHot.cash) : "未初始化"}）`);

        lines.push("");
        lines.push("【2. 选定会话参与方检查】");
        const targetSession = sessions.find(s => s.id === selectedSessionId) || sessions[0];
        if (!targetSession) {
            lines.push("- 暂无聊天会话。");
        } else {
            const own = resolveSessionOwnership(targetSession);
            lines.push(`- 会话：${formatSessionTitle(targetSession, charNameById)} (id=${targetSession.id})`);
            lines.push(`- 显式 entityParticipantIds：${targetSession.entityParticipantIds?.length ? targetSession.entityParticipantIds.join(", ") : "(旧会话无此字段，已走默认绑定兜底)"}`);
            lines.push(`- 解析后规范参与方：${own.participantIds.join(", ") || "无"}`);
            lines.push(`- 归属主用户 ownerUserIds：${own.ownerUserIds.join(", ") || "无"}`);
            lines.push(`- 是否旧数据回退兜底：${own.isLegacyFallback ? "是（阶段 C 精确迁移）" : "否（新数据/显式归属）"}`);
        }

        lines.push("");
        lines.push("【3. 指定角色在选定观察者视角下的可见记录统计】");
        const targetChar = characters.find(c => c.id === selectedCharId) || characters[0];
        if (!targetChar) {
            lines.push("- 暂无角色。");
        } else {
            let observer: DataObserver;
            let observerDesc: string;
            if (observerMode.startsWith("user:")) {
                const rawUid = observerMode.slice(5);
                observer = createUserObserver(rawUid);
                observerDesc = `用户视角 · ${userNameById.get(rawUid) || rawUid} (${observerMode})`;
            } else {
                observer = createCharacterObserver(targetChar.id, activeActor.ownerUserEntityId);
                observerDesc = `角色视角（查手机）· ${targetChar.name} (char:${targetChar.id}, 当前操作用户=${activeActor.ownerUserEntityId || "无"})`;
            }

            const relatedSessions = sessions.filter(s =>
                s.isGroup ? (s.participantIds || []).includes(targetChar.id) : s.contactId === targetChar.id,
            );
            let fullCount = 0;
            let fuzzyCount = 0;
            let hiddenCount = 0;
            const detailLines: string[] = [];
            for (const s of relatedSessions) {
                const dec = evaluateSessionVisibility(s, observer);
                if (!dec.visible || dec.level === "hidden") {
                    hiddenCount += 1;
                } else if (dec.level === "fuzzy") {
                    fuzzyCount += 1;
                } else {
                    fullCount += 1;
                }
                detailLines.push(`  · ${formatSessionTitle(s, charNameById)} => ${dec.level} (${dec.reason})${dec.maskedSummary ? ` [${dec.maskedSummary}]` : ""}`);
            }

            // 同时抽查无关会话是否混入角色视角
            let leakedUnrelated = 0;
            if (observer.kind === "character") {
                for (const s of sessions) {
                    const isRelated = s.isGroup ? (s.participantIds || []).includes(targetChar.id) : s.contactId === targetChar.id;
                    if (!isRelated && evaluateSessionVisibility(s, observer).visible) {
                        leakedUnrelated += 1;
                    }
                }
            }

            lines.push(`- 检查角色：${targetChar.name} (char:${targetChar.id})`);
            lines.push(`- 观察者：${observerDesc}`);
            lines.push(`- 关联会话总计：${relatedSessions.length}（完整可见 ${fullCount} / 模糊提示 ${fuzzyCount} / 隐藏 ${hiddenCount}）`);
            if (observer.kind === "character") {
                lines.push(`- 无关会话越权泄露数：${leakedUnrelated}（预期 0）`);
            }
            lines.push(...detailLines.slice(0, 12));
            if (memStats) {
                lines.push(`- 长期/核心记忆统计：共 ${memStats.total} 条（当前对话允许 ${memStats.allowed} / 隐私拦截 ${memStats.blocked} / 旧记录来源不明 ${memStats.unknownLegacy}）`);
            }
        }

        lines.push("");
        lines.push("【4. 提示词归属二次校验审计日志（最近 15 条）】");
        const logs = getRecentPromptOwnershipAuditLogs(15);
        if (logs.length === 0) {
            lines.push("- 暂无拦截记录（无越权丢弃，或尚未触发过带多用户隔离检查的对话生成）。");
        } else {
            for (const item of logs) {
                lines.push(`- [${item.timestamp}] ${item.sourceLabel} | ${item.kind}${item.summaryLabel ? `(${item.summaryLabel})` : ""} | 原因=${item.reason} | 目标用户=${item.targetUserIds.join(",") || "无"} | 候选归属=${item.candidateOwnerUserIds.join(",") || "无"}`);
            }
        }

        return lines.join("\n");
    }, [activeActor, sessions, selectedSessionId, characters, selectedCharId, observerMode, charNameById, userNameById, memStats]);

    const reportText = useMemo(() => buildReportText(), [buildReportText]);

    const handleCopy = () => {
        if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(reportText).then(() => {
                setCopied(true);
                onNotice("隔离自检报告已复制");
                setTimeout(() => setCopied(false), 1800);
            });
        } else {
            onNotice("当前浏览器不支持剪贴板 API，请长按文本框手动复制");
        }
    };

    const currentOverridePolicy = overrideUserId && overrideCharId
        ? resolvePrivacyPolicy(makeUserEntityId(overrideUserId), makeCharEntityId(overrideCharId))
        : privacyStore.globalDefault;
    const hasExplicitOverride = Boolean(
        overrideUserId && overrideCharId
        && privacyStore.byUserCharacter[makeUserEntityId(overrideUserId)]?.[makeCharEntityId(overrideCharId)],
    );

    return (
        <div className="flex flex-col gap-4">
            {/* 区块 1：当前操作用户快速切换 */}
            <section className="ui-config-card flex flex-col gap-3 p-4">
                <div className="flex items-center gap-2">
                    <UserRound size={17} />
                    <h3 className="m-0 ts-15 font-bold text-[var(--c-text-title)]">当前操作用户</h3>
                </div>
                <p className="m-0 ts-12 text-[var(--c-text-muted)]">
                    当前身份：{activeActor.ownerIdentity?.name || "未设置"}
                    {activeActor.chatAccountId ? `（小号马甲：${activeActor.identity?.name || activeActor.chatAccountId}）` : "（主号）"}
                </p>
                <div className="flex flex-wrap gap-2">
                    {identities.map(identity => {
                        const active = activeActor.ownerUserId === identity.id && !activeActor.chatAccountId;
                        return (
                            <button
                                key={identity.id}
                                type="button"
                                onClick={() => {
                                    setActiveUserIdentity(identity.id, { chatAccountId: null });
                                    onNotice(`已切换当前操作用户为「${identity.name || "未命名"}」`);
                                }}
                                className={`ui-btn ts-12 py-1.5 px-3 ${active ? "ui-btn-primary" : "ui-btn-outline"}`}
                            >
                                {identity.name || "未命名身份"}
                            </button>
                        );
                    })}
                </div>
            </section>

            {/* 区块 2：三档隐私与跨用户记忆设置 */}
            <section className="ui-config-card flex flex-col gap-3 p-4">
                <div className="flex items-center gap-2">
                    <ShieldCheck size={17} />
                    <h3 className="m-0 ts-15 font-bold text-[var(--c-text-title)]">隐私级别与跨用户记忆</h3>
                </div>
                <div className="flex flex-col gap-2">
                    <label className="ts-12 font-semibold text-[var(--c-text-title)]">全局默认：角色查手机看到其他用户往来</label>
                    <div className="grid grid-cols-3 gap-2">
                        {(["hidden", "fuzzy", "full"] as PrivacyVisibilityLevel[]).map(level => (
                            <button
                                key={level}
                                type="button"
                                onClick={() => {
                                    updateGlobalPrivacyDefault({ checkPhoneVisibility: level });
                                    onNotice(`全局查手机隐私已设为：${VISIBILITY_LABELS[level]}`);
                                }}
                                className={`ui-btn ts-12 py-1.5 px-2 ${privacyStore.globalDefault.checkPhoneVisibility === level ? "ui-btn-primary" : "ui-btn-outline"}`}
                            >
                                {level === "hidden" ? "隐藏" : level === "fuzzy" ? "模糊提示" : "完整显示"}
                            </button>
                        ))}
                    </div>
                </div>
                <div className="flex flex-col gap-2 pt-1 border-t border-[var(--c-border)]">
                    <label className="flex items-center justify-between ts-12">
                        <span>允许跨用户带入聊天细节（默认关）</span>
                        <input
                            type="checkbox"
                            checked={privacyStore.globalDefault.shareChatDetails}
                            onChange={e => updateGlobalPrivacyDefault({ shareChatDetails: e.target.checked })}
                        />
                    </label>
                    <label className="flex items-center justify-between ts-12">
                        <span>允许跨用户带入长期记忆（默认关）</span>
                        <input
                            type="checkbox"
                            checked={privacyStore.globalDefault.shareLongTermMemory}
                            onChange={e => updateGlobalPrivacyDefault({ shareLongTermMemory: e.target.checked })}
                        />
                    </label>
                    <label className="flex items-center justify-between ts-12">
                        <span>允许带入粗粒度关系事实（默认开）</span>
                        <input
                            type="checkbox"
                            checked={privacyStore.globalDefault.shareCoarseRelationFacts}
                            onChange={e => updateGlobalPrivacyDefault({ shareCoarseRelationFacts: e.target.checked })}
                        />
                    </label>
                </div>

                {identities.length > 0 && characters.length > 0 && (
                    <div className="flex flex-col gap-2 pt-2 border-t border-[var(--c-border)]">
                        <span className="ts-12 font-semibold text-[var(--c-text-title)]">
                            单用户对单角色单独覆盖{hasExplicitOverride ? "（已自定义）" : "（继承默认）"}
                        </span>
                        <div className="grid grid-cols-2 gap-2">
                            <select className="ui-input ts-12" value={overrideUserId} onChange={e => setOverrideUserId(e.target.value)}>
                                {identities.map(u => <option key={u.id} value={u.id}>用户：{u.name || u.id}</option>)}
                            </select>
                            <select className="ui-input ts-12" value={overrideCharId} onChange={e => setOverrideCharId(e.target.value)}>
                                {characters.map(c => <option key={c.id} value={c.id}>角色：{c.name}</option>)}
                            </select>
                        </div>
                        <div className="grid grid-cols-4 gap-1.5">
                            {(["hidden", "fuzzy", "full"] as PrivacyVisibilityLevel[]).map(level => (
                                <button
                                    key={level}
                                    type="button"
                                    onClick={() => {
                                        setUserCharacterPrivacyOverride(overrideUserId, overrideCharId, { checkPhoneVisibility: level });
                                        onNotice("已保存该用户对该角色的单独隐私档位");
                                    }}
                                    className={`ui-btn ts-12 py-1 px-1.5 ${currentOverridePolicy.checkPhoneVisibility === level ? "ui-btn-primary" : "ui-btn-outline"}`}
                                >
                                    {level === "hidden" ? "隐藏" : level === "fuzzy" ? "模糊" : "完整"}
                                </button>
                            ))}
                            <button
                                type="button"
                                onClick={() => {
                                    setUserCharacterPrivacyOverride(overrideUserId, overrideCharId, null);
                                    onNotice("已清除单独覆盖，恢复继承默认");
                                }}
                                className="ui-btn ui-btn-ghost ts-12 py-1 px-1.5"
                            >
                                重置
                            </button>
                        </div>
                    </div>
                )}
            </section>

            {/* 区块 3：隔离自检一键文字报告 */}
            <section className="ui-config-card flex flex-col gap-3 p-4">
                <div className="flex items-center justify-between gap-2">
                    <h3 className="m-0 ts-15 font-bold text-[var(--c-text-title)]">隔离自检报告</h3>
                    <div className="flex items-center gap-1.5">
                        <button
                            type="button"
                            className="ui-btn ui-btn-outline ts-12 py-1 px-2.5"
                            onClick={() => {
                                setTick(v => v + 1);
                                onNotice("报告已刷新");
                            }}
                        >
                            <RefreshCw size={13} /> 刷新
                        </button>
                        <button
                            type="button"
                            className="ui-btn ui-btn-primary ts-12 py-1 px-2.5"
                            onClick={handleCopy}
                        >
                            {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "已复制" : "复制报告"}
                        </button>
                    </div>
                </div>

                <div className="flex flex-col gap-2">
                    <label className="flex flex-col gap-1 ts-12">
                        <span>抽查会话（查看参与方名单）</span>
                        <select className="ui-input ts-12" value={selectedSessionId} onChange={e => setSelectedSessionId(e.target.value)}>
                            {sessions.length === 0
                                ? <option value="">暂无会话</option>
                                : sessions.map(s => <option key={s.id} value={s.id}>{formatSessionTitle(s, charNameById)}</option>)}
                        </select>
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                        <label className="flex flex-col gap-1 ts-12">
                            <span>抽查角色</span>
                            <select className="ui-input ts-12" value={selectedCharId} onChange={e => setSelectedCharId(e.target.value)}>
                                {characters.length === 0
                                    ? <option value="">暂无角色</option>
                                    : characters.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                            </select>
                        </label>
                        <label className="flex flex-col gap-1 ts-12">
                            <span>观察者视角</span>
                            <select className="ui-input ts-12" value={observerMode} onChange={e => setObserverMode(e.target.value)}>
                                <option value="character">角色查手机视角</option>
                                {identities.map(u => (
                                    <option key={u.id} value={`user:${u.id}`}>用户：{u.name || u.id}</option>
                                ))}
                            </select>
                        </label>
                    </div>
                </div>

                <textarea
                    readOnly
                    value={reportText}
                    rows={14}
                    className="ui-textarea ts-12 font-mono leading-relaxed"
                    aria-label="隔离自检报告正文"
                />

                <div className="flex justify-end">
                    <button
                        type="button"
                        className="ui-btn ui-btn-ghost ts-12 py-1 px-2.5"
                        onClick={() => {
                            clearPromptOwnershipAuditLogs();
                            setTick(v => v + 1);
                            onNotice("已清空提示词归属审计日志");
                        }}
                    >
                        <Trash2 size={13} /> 清空审计日志
                    </button>
                </div>
            </section>

            {/* 区块 4：阶段 D 城市距离与关系图通讯录规则 */}
            <section className="ui-config-card flex flex-col gap-3 p-4">
                <h3 className="m-0 ts-15 font-bold text-[var(--c-text-title)]">阶段 D · 城市距离与关系图规则</h3>
                <label className="flex items-center justify-between gap-3 ts-12">
                    <span className="flex flex-col gap-0.5">
                        <span className="font-semibold text-[var(--c-text-title)]">仅关系图有连线的角色出现在通讯录（默认关）</span>
                        <span className="ts-11 text-[var(--c-text-muted)]">开启后，未在同城或跨城关系图中建立任何连线的角色将从通讯录列表中隐藏。</span>
                    </span>
                    <input
                        type="checkbox"
                        checked={worldGraphSettings.contactsRequireGraphRelation}
                        onChange={e => {
                            saveWorldGraphSettings({ contactsRequireGraphRelation: e.target.checked });
                            onNotice(e.target.checked ? "已开启：仅显示关系图中有连线的角色" : "已关闭：通讯录显示全部角色");
                        }}
                    />
                </label>

                <div className="flex flex-col gap-2 pt-2 border-t border-[var(--c-border)]">
                    <span className="ts-12 font-semibold text-[var(--c-text-title)]">城市间距离等级（用于物流、情报与出行）</span>
                    {cityDistancePairs.length === 0 ? (
                        <p className="m-0 ts-11 text-[var(--c-text-muted)]">
                            当前仅有一个城市。可在「角色」APP 顶部新建第二个城市后，在此处或城市卷宗弹窗中调节城市间距离等级。
                        </p>
                    ) : (
                        <div className="flex flex-col gap-2">
                            {cityDistancePairs.map(pair => (
                                <div key={`${pair.worldIdA}::${pair.worldIdB}`} className="flex items-center justify-between gap-2 ts-12">
                                    <span className="truncate font-medium">
                                        {pair.nameA} ↔ {pair.nameB}
                                    </span>
                                    <div className="flex items-center gap-1 shrink-0">
                                        {(["adjacent", "cross_region", "long_distance"] as CityDistanceLevel[]).map(level => (
                                            <button
                                                key={level}
                                                type="button"
                                                onClick={() => {
                                                    setCityDistanceLevel(pair.worldIdA, pair.worldIdB, level);
                                                    onNotice(`已将「${pair.nameA} ↔ ${pair.nameB}」距离设为：${CITY_DISTANCE_LABELS[level]}`);
                                                }}
                                                className={`ui-btn ts-11 py-1 px-2 ${pair.level === level ? "ui-btn-primary" : "ui-btn-outline"}`}
                                            >
                                                {CITY_DISTANCE_LABELS[level]}
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            </section>

            {/* 区块 5：阶段 E 情报系统（黑客小弟查人） */}
            <IntelSettingsPanel onNotice={onNotice} />

            {/* 区块 5.5：串户私聊会话检测与一键/手动归属修正 */}
            <section className="ui-config-card flex flex-col gap-3 p-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2">
                        <Wrench size={16} className="text-[var(--c-accent)]" />
                        <h3 className="m-0 ts-15 font-bold text-[var(--c-text-title)]">串户私聊检测与归属修正</h3>
                    </div>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            className="ui-btn ui-btn-outline ts-12 py-1 px-2.5"
                            onClick={() => setTick(v => v + 1)}
                        >
                            <RefreshCw size={13} /> 重新扫描
                        </button>
                        {misattributedCandidates.some(c => c.canAutoFix) && (
                            <button
                                type="button"
                                className="ui-btn ui-btn-primary ts-12 py-1 px-2.5"
                                onClick={() => {
                                    const res = fixMisattributedPrivateSessions();
                                    setTick(v => v + 1);
                                    onNotice(
                                        `已完成安全修正：修正 ${res.fixedCount} 个会话（合并 ${res.mergedCount} / 改归属 ${res.reassignedCount}，迁移 ${res.movedMessages} 条消息）`,
                                    );
                                }}
                            >
                                一键修正安全项（{misattributedCandidates.filter(c => c.canAutoFix).length}）
                            </button>
                        )}
                    </div>
                </div>

                <p className="m-0 ts-12 text-[var(--c-text-muted)]">
                    检测主号角色单聊中「归属用户与角色默认绑定用户不一致」的串户会话。仅含角色主动消息的会话支持一键安全合并回原用户；若曾误点进去发过消息，也可在下方手动指定改回正确用户。
                </p>

                {misattributedCandidates.length === 0 ? (
                    <div className="rounded-xl border border-[var(--c-border)] bg-[var(--c-bg-soft)] px-3 py-2.5 ts-12 text-[var(--c-text-muted)]">
                        未发现与角色默认绑定用户不一致的主号单聊会话。
                    </div>
                ) : (
                    <div className="flex flex-col gap-2">
                        {misattributedCandidates.map(item => (
                            <div
                                key={item.sessionId}
                                className="rounded-xl border border-[var(--c-border)] bg-[var(--c-bg-soft)] p-3 flex flex-col gap-2"
                            >
                                <div className="flex items-center justify-between gap-2 flex-wrap">
                                    <div className="flex items-center gap-2 flex-wrap ts-12">
                                        <span className="font-bold text-[var(--c-text-title)]">{item.characterName}</span>
                                        <span className="text-[var(--c-text-muted)]">
                                            当前归属：<strong className="text-[var(--c-text-title)]">{item.currentOwnerName}</strong>
                                            {" → "}
                                            期望归属：<strong className="text-[var(--c-accent)]">{item.expectedOwnerName}</strong>
                                        </span>
                                        <span
                                            className={`px-2 py-0.5 rounded-full ts-11 font-medium ${
                                                item.canAutoFix
                                                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                                    : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                                            }`}
                                        >
                                            {item.canAutoFix ? "仅含角色消息 · 可安全修正" : `含 ${item.wrongOwnerUserMessages} 条用户发言 · 建议核对`}
                                        </span>
                                    </div>
                                    <button
                                        type="button"
                                        className={`ui-btn ts-11 py-1 px-2.5 ${item.canAutoFix ? "ui-btn-primary" : "ui-btn-outline"}`}
                                        onClick={() => {
                                            const res = fixMisattributedPrivateSessions([item.sessionId]);
                                            setTick(v => v + 1);
                                            const detail = res.details[0];
                                            if (detail?.mode === "merged") {
                                                onNotice(`已将「${item.characterName}」串户会话合并回「${item.expectedOwnerName}」（迁移 ${detail.movedMessages} 条消息并按时间重排）`);
                                            } else if (detail?.mode === "reassigned") {
                                                onNotice(`已将「${item.characterName}」会话归属修正为「${item.expectedOwnerName}」`);
                                            } else {
                                                onNotice(detail?.error || "该会话未发生变更");
                                            }
                                        }}
                                    >
                                        {item.existingTargetSessionId ? "合并回原会话" : "改回期望用户"}
                                    </button>
                                </div>
                                <div className="ts-11 text-[var(--c-text-muted)] flex items-center gap-3 flex-wrap">
                                    <span>共 {item.totalMessages} 条消息（角色 {item.assistantMessages} / 用户 {item.wrongOwnerUserMessages}）</span>
                                    <span>{item.existingTargetSessionId ? "将合并到目标用户已有原会话" : "将直接把该会话归属改为目标用户"}</span>
                                    {item.lastMessagePreview && (
                                        <span className="truncate max-w-[260px]">末条预览：{item.lastMessagePreview}</span>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                )}

                {/* 手动指定任意主号单聊改归属 */}
                <div className="flex flex-col gap-2.5 pt-3 border-t border-[var(--c-border)]">
                    <div className="flex items-center gap-1.5 ts-13 font-semibold text-[var(--c-text-title)]">
                        <ArrowRightLeft size={14} />
                        <span>手动指定单聊会话改归属</span>
                    </div>
                    <p className="m-0 ts-11 text-[var(--c-text-muted)]">
                        即使之前误点进串户会话发过消息，也可以在这里任选一条主号角色单聊会话，手动指定改归属或合并回正确用户。
                    </p>
                    {mainCharPrivateSessions.length === 0 || identities.length === 0 ? (
                        <p className="m-0 ts-11 text-[var(--c-text-muted)]">暂无可调整的主号角色单聊会话或用户身份。</p>
                    ) : (
                        <div className="flex flex-col gap-2">
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <label className="flex flex-col gap-1 ts-12">
                                    <span className="text-[var(--c-text-muted)]">选择要修正的主号单聊会话</span>
                                    <select
                                        className="ui-input ts-12"
                                        value={manualSessionId}
                                        onChange={e => setManualSessionId(e.target.value)}
                                    >
                                        {mainCharPrivateSessions.map(s => {
                                            const own = resolveSessionOwnership(s);
                                            const rawOwner = own.ownerUserIds[0] ? extractRawUserId(own.ownerUserIds[0]) : null;
                                            const ownerLabel = rawOwner ? (userNameById.get(rawOwner) || rawOwner) : "未指定";
                                            const msgCount = loadChatMessages(s.id).length;
                                            return (
                                                <option key={s.id} value={s.id}>
                                                    {charNameById.get(s.contactId) || s.contactId} · 归属:{ownerLabel} · {msgCount}条
                                                </option>
                                            );
                                        })}
                                    </select>
                                </label>
                                <label className="flex flex-col gap-1 ts-12">
                                    <span className="text-[var(--c-text-muted)]">改为归属哪个用户</span>
                                    <select
                                        className="ui-input ts-12"
                                        value={manualTargetUserId}
                                        onChange={e => setManualTargetUserId(e.target.value)}
                                    >
                                        {identities.map(u => (
                                            <option key={u.id} value={u.id}>
                                                {u.name || u.id}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                            <div className="flex flex-col gap-1.5 ts-12">
                                <label className="flex items-center gap-2">
                                    <input
                                        type="checkbox"
                                        checked={manualMergeExisting}
                                        onChange={e => setManualMergeExisting(e.target.checked)}
                                    />
                                    <span>若目标用户已有同角色会话，自动合并消息并按时间重排</span>
                                </label>
                                <label className="flex items-center gap-2">
                                    <input
                                        type="checkbox"
                                        checked={manualUpdateUserMsgs}
                                        onChange={e => setManualUpdateUserMsgs(e.target.checked)}
                                    />
                                    <span>同步将该会话中原有的用户发言归属改为目标用户</span>
                                </label>
                            </div>
                            <div className="flex justify-end">
                                <button
                                    type="button"
                                    className="ui-btn ui-btn-primary ts-12 py-1.5 px-3"
                                    disabled={!manualSessionId || !manualTargetUserId}
                                    onClick={() => {
                                        if (!manualSessionId || !manualTargetUserId) return;
                                        const res = reassignPrivateSessionOwner(manualSessionId, manualTargetUserId, {
                                            mergeIntoExisting: manualMergeExisting,
                                            updateUserMessagesOwner: manualUpdateUserMsgs,
                                        });
                                        setTick(v => v + 1);
                                        const targetName = userNameById.get(manualTargetUserId) || manualTargetUserId;
                                        if (!res.ok) {
                                            onNotice(`修正失败：${res.error || "未知原因"}`);
                                        } else if (res.mode === "merged") {
                                            onNotice(`已将该会话合并进「${targetName}」的原会话（迁移 ${res.movedMessages} 条消息并按时间重排）`);
                                        } else if (res.mode === "reassigned") {
                                            onNotice(`已将该会话归属修改为「${targetName}」（同步更新 ${res.updatedMessages} 条消息归属）`);
                                        } else {
                                            onNotice(`该会话本就归属「${targetName}」，无需修改`);
                                        }
                                    }}
                                >
                                    执行归属修正
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            </section>

            {/* 区块 5.5：认领未归属旧朋友圈动态（老存档 / 删除默认用户后手动迁移入口） */}
            <section className="rounded-2xl border border-[var(--c-border)] bg-[var(--c-card)] p-4 flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        <UserRound size={16} className="text-[var(--c-icon-active)]" />
                        <h3 className="m-0 ts-14 font-bold text-[var(--c-text-title)]">认领未归属旧朋友圈动态</h3>
                    </div>
                    <span className="ts-11 text-[var(--c-text-muted)]">
                        动态 {unassignedLegacyMoments.posts} · 评论 {unassignedLegacyMoments.comments} · 点赞 {unassignedLegacyMoments.likes}
                    </span>
                </div>
                <p className="m-0 ts-12 text-[var(--c-text-muted)] leading-relaxed">
                    朋友圈已严格按当前激活用户隔离展示。如老存档里存在未标记用户身份的旧动态、评论、点赞或全局封面/签名，可随时一次性迁移认领到指定用户。
                </p>
                {unassignedLegacyMoments.posts === 0
                    && unassignedLegacyMoments.comments === 0
                    && unassignedLegacyMoments.likes === 0
                    && !unassignedLegacyMoments.hasLegacyProfile ? (
                    <div className="ts-12 text-[var(--c-text-muted)]">
                        当前没有未归属的旧朋友圈记录。
                    </div>
                ) : (
                    <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
                        <label className="flex flex-col gap-1 flex-1 ts-12">
                            <span className="text-[var(--c-text-muted)]">迁移到目标用户</span>
                            <select
                                className="ui-input ts-12"
                                value={momentsClaimTargetUserId}
                                onChange={e => setMomentsClaimTargetUserId(e.target.value)}
                            >
                                {identities.map(u => (
                                    <option key={u.id} value={u.id}>
                                        {u.name || u.id}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <button
                            type="button"
                            className="ui-btn ui-btn-primary ts-12 py-2 px-4 shrink-0"
                            disabled={!momentsClaimTargetUserId}
                            onClick={() => {
                                if (!momentsClaimTargetUserId) return;
                                const res = migrateMomentsToUserIdentity(momentsClaimTargetUserId, {
                                    includeUnassignedLegacy: true,
                                    migrateProfileIfEmpty: true,
                                });
                                setTick(v => v + 1);
                                const targetName = userNameById.get(momentsClaimTargetUserId) || momentsClaimTargetUserId;
                                const summary: string[] = [];
                                if (res.posts > 0) summary.push(`${res.posts} 条动态`);
                                if (res.comments > 0) summary.push(`${res.comments} 条评论`);
                                if (res.likes > 0) summary.push(`${res.likes} 条点赞`);
                                if (res.profileMigrated) summary.push("封面/签名");
                                onNotice(
                                    summary.length > 0
                                        ? `已将旧朋友圈 ${summary.join("、")} 认领到「${targetName}」`
                                        : "没有可迁移的旧朋友圈记录",
                                );
                            }}
                        >
                            一键认领迁移
                        </button>
                    </div>
                )}
            </section>

            {/* 区块 6：阶段 C 旧数据迁移、自动备份回滚与资金/查手机审计 */}
            <MigrationAuditPanel
                onNotice={onNotice}
                onDataChanged={() => setTick(v => v + 1)}
            />
        </div>
    );
}
