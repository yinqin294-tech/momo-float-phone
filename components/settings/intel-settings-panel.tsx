"use client";

import { useEffect, useMemo, useState } from "react";
import { Eye, FastForward, FileSearch, ShieldAlert, UserSearch } from "lucide-react";
import { loadCharacters } from "@/lib/character-storage";
import { loadUserIdentities } from "@/lib/settings-storage";
import { getActiveChatActor } from "@/lib/chat-scope-storage";
import { CHARACTER_WORLDS_UPDATED_EVENT, CITY_DISTANCE_LABELS } from "@/lib/character-world-storage";
import { makeCharEntityId, makeUserEntityId } from "@/lib/entity-id";
import {
    INTEL_SETTINGS_UPDATED_EVENT,
    INTEL_UPDATED_EVENT,
    loadIntelSettings,
    loadIntelStore,
    saveIntelSettings,
} from "@/lib/intel-storage";
import {
    createIntelCommission,
    estimateIntelCommissionQuote,
    listIntelExecutorCandidates,
    loadCheckPhoneIntelRecordsForCharacter,
    settleIntelCommissionsLazily,
} from "@/lib/intel-engine";
import { syncAllActiveOngoingEventsToIntel } from "@/lib/world-intel-bridge";
import {
    INTEL_CHANNEL_LABELS,
    INTEL_EXECUTOR_ROLE_LABELS,
    INTEL_GRADE_LABELS,
    INTEL_INTENSITY_LABELS,
    type IntelChannel,
    type IntelGrade,
    type IntelIntensity,
} from "@/lib/intel-types";

type IntelSettingsPanelProps = {
    onNotice: (msg: string) => void;
};

export function IntelSettingsPanel({ onNotice }: IntelSettingsPanelProps) {
    const [tick, setTick] = useState(0);
    const settings = useMemo(() => {
        void tick;
        return loadIntelSettings();
    }, [tick]);
    const store = useMemo(() => {
        void tick;
        return loadIntelStore();
    }, [tick]);
    const characters = useMemo(() => {
        void tick;
        return loadCharacters();
    }, [tick]);
    const identities = useMemo(() => {
        void tick;
        return loadUserIdentities();
    }, [tick]);
    const activeActor = useMemo(() => {
        void tick;
        return getActiveChatActor();
    }, [tick]);

    const [clientEntityId, setClientEntityId] = useState<string>("");
    const [targetEntityId, setTargetEntityId] = useState<string>("");
    const [executorCharId, setExecutorCharId] = useState<string>("");
    const [channel, setChannel] = useState<IntelChannel>("network");
    const [grade, setGrade] = useState<IntelGrade>("medium");
    const [checkPhoneCharId, setCheckPhoneCharId] = useState<string>("");
    const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null);

    useEffect(() => {
        const bump = () => setTick(v => v + 1);
        window.addEventListener(INTEL_UPDATED_EVENT, bump);
        window.addEventListener(INTEL_SETTINGS_UPDATED_EVENT, bump);
        window.addEventListener(CHARACTER_WORLDS_UPDATED_EVENT, bump);
        // 打开面板时顺带幂等同步一次存量调查类突发事件并惰性结算到期委托（纯本地零 AI）
        try {
            const linked = syncAllActiveOngoingEventsToIntel();
            const settled = settleIntelCommissionsLazily();
            if (linked > 0 || settled.settledCount > 0) bump();
        } catch {
            // ignore
        }
        return () => {
            window.removeEventListener(INTEL_UPDATED_EVENT, bump);
            window.removeEventListener(INTEL_SETTINGS_UPDATED_EVENT, bump);
            window.removeEventListener(CHARACTER_WORLDS_UPDATED_EVENT, bump);
        };
    }, []);

    useEffect(() => {
        if (!clientEntityId) {
            if (characters[0]) setClientEntityId(makeCharEntityId(characters[0].id));
            else if (activeActor.ownerUserEntityId) setClientEntityId(activeActor.ownerUserEntityId);
        }
        if (!checkPhoneCharId && characters[0]) {
            setCheckPhoneCharId(characters[0].id);
        }
    }, [activeActor.ownerUserEntityId, characters, checkPhoneCharId, clientEntityId]);

    const targetOptions = useMemo(() => {
        const list: Array<{ id: string; label: string }> = characters
            .map(c => ({ id: makeCharEntityId(c.id), label: `角色：${c.name}` }))
            .filter(item => item.id !== clientEntityId);
        if (settings.allowQueryUsers) {
            for (const u of identities) {
                const eid = makeUserEntityId(u.id);
                if (eid !== clientEntityId) {
                    list.push({ id: eid, label: `用户：${u.name || u.id}` });
                }
            }
        }
        return list;
    }, [characters, clientEntityId, identities, settings.allowQueryUsers]);

    const effectiveTargetId = targetOptions.some(t => t.id === targetEntityId)
        ? targetEntityId
        : (targetOptions[0]?.id ?? "");

    const executorCandidates = useMemo(() => {
        void tick;
        if (!clientEntityId) return [];
        return listIntelExecutorCandidates(clientEntityId)
            .filter(c => c.entityId !== effectiveTargetId);
    }, [clientEntityId, effectiveTargetId, tick]);

    useEffect(() => {
        if (executorCandidates.length > 0 && !executorCandidates.some(c => c.characterId === executorCharId)) {
            setExecutorCharId(executorCandidates[0].characterId);
            setChannel(executorCandidates[0].recommendedChannel);
        } else if (executorCandidates.length === 0) {
            setExecutorCharId("");
        }
    }, [executorCandidates, executorCharId]);

    const commissionQuote = useMemo(() => {
        void tick;
        if (!clientEntityId || !effectiveTargetId) return null;
        return estimateIntelCommissionQuote({
            clientEntityId,
            targetEntityId: effectiveTargetId,
            channel,
            targetGrade: grade,
        });
    }, [channel, clientEntityId, effectiveTargetId, grade, tick]);

    const checkPhoneRecords = useMemo(() => {
        void tick;
        if (!checkPhoneCharId) return [];
        return loadCheckPhoneIntelRecordsForCharacter(checkPhoneCharId, activeActor.ownerUserEntityId);
    }, [activeActor.ownerUserEntityId, checkPhoneCharId, tick]);

    const handleCreateCommission = () => {
        if (!settings.enabled) {
            const msg = "情报系统已关闭，请先在右上角开启「启用」开关";
            setFeedback({ kind: "error", text: msg });
            onNotice(msg);
            return;
        }
        if (!clientEntityId || !effectiveTargetId) {
            const msg = "请先选择委托人与查询目标";
            setFeedback({ kind: "error", text: msg });
            onNotice(msg);
            return;
        }
        if (executorCandidates.length === 0) {
            const msg = "该委托人关系图中暂无可用执行者（且执行者不能是查询目标）";
            setFeedback({ kind: "error", text: msg });
            onNotice(msg);
            return;
        }
        try {
            const res = createIntelCommission({
                clientEntityId,
                targetEntityId: effectiveTargetId,
                executorCharacterId: executorCharId || undefined,
                channel,
                targetGrade: grade,
            });
            setTick(v => v + 1);
            if (!res.ok || !res.commission) {
                const msg = res.error || "委托创建失败，请检查余额、冷却或关系图配置";
                setFeedback({ kind: "error", text: msg });
                onNotice(msg);
                return;
            }
            const msg = `已派发委托：${res.commission.clientName} 托 ${res.commission.executorName} 查「${res.commission.targetName}」（已付 ¥${res.commission.fee}，预计 ${res.commission.durationHours}h）`;
            setFeedback({ kind: "success", text: msg });
            onNotice(msg);
        } catch (err) {
            const msg = `派发委托异常：${err instanceof Error ? err.message : String(err || "未知错误")}`;
            setFeedback({ kind: "error", text: msg });
            onNotice(msg);
        }
    };

    const handleSettleNow = (commissionId?: string) => {
        try {
            const res = settleIntelCommissionsLazily(new Date(), commissionId ? { forceCommissionId: commissionId } : { forceAll: true });
            setTick(v => v + 1);
            if (res.settledCount === 0) {
                const msg = "当前没有进行中的委托需要推进";
                setFeedback({ kind: "error", text: msg });
                onNotice(msg);
                return;
            }
            const msg = `已推进结算 ${res.settledCount} 笔委托，产出 ${res.newlyAddedEntries.length} 条可追溯情报`;
            setFeedback({ kind: "success", text: msg });
            onNotice(msg);
        } catch (err) {
            const msg = `推进结算失败：${err instanceof Error ? err.message : String(err || "未知错误")}`;
            setFeedback({ kind: "error", text: msg });
            onNotice(msg);
        }
    };

    return (
        <section className="ui-config-card flex flex-col gap-3 p-4">
            <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <UserSearch size={17} />
                    <h3 className="m-0 ts-15 font-bold text-[var(--c-text-title)]">阶段 E · 情报系统（黑客小弟查人）</h3>
                </div>
                <label className="flex items-center gap-1.5 ts-12">
                    <span>启用</span>
                    <input
                        type="checkbox"
                        checked={settings.enabled}
                        onChange={e => {
                            saveIntelSettings({ enabled: e.target.checked });
                            onNotice(e.target.checked ? "情报系统已启用" : "情报系统已关闭");
                        }}
                    />
                </label>
            </div>

            <p className="m-0 ts-12 text-[var(--c-text-muted)] leading-relaxed">
                执行者从关系图筛选，成败与被反查完全由代码掷骰决定；情报只能提取世界真实数据并附来源编号，私密聊天与密码永不泄露。
            </p>

            {/* 1. 规则设置区 */}
            <div className="flex flex-col gap-2 pt-2 border-t border-[var(--c-border)]">
                <span className="ts-12 font-semibold text-[var(--c-text-title)]">情报强度</span>
                <div className="grid grid-cols-3 gap-1.5">
                    {(["low", "normal", "high"] as IntelIntensity[]).map(level => (
                        <button
                            key={level}
                            type="button"
                            onClick={() => saveIntelSettings({ intensity: level })}
                            className={`ui-btn ts-11 py-1.5 px-2 ${settings.intensity === level ? "ui-btn-primary" : "ui-btn-outline"}`}
                        >
                            {INTEL_INTENSITY_LABELS[level].split("（")[0]}
                        </button>
                    ))}
                </div>

                <label className="flex items-center justify-between ts-12 pt-1">
                    <span>允许查询用户身份（默认关）</span>
                    <input
                        type="checkbox"
                        checked={settings.allowQueryUsers}
                        onChange={e => saveIntelSettings({ allowQueryUsers: e.target.checked })}
                    />
                </label>
                <label className="flex items-center justify-between ts-12">
                    <span>开放用户之间的私人往来事实（默认关，不含聊天内容）</span>
                    <input
                        type="checkbox"
                        checked={settings.allowUserPrivateInteractions}
                        onChange={e => saveIntelSettings({ allowUserPrivateInteractions: e.target.checked })}
                    />
                </label>

                <div className="grid grid-cols-3 gap-2 pt-1">
                    <label className="flex flex-col gap-1 ts-11">
                        <span>成败倾向 ({settings.successBias >= 0 ? `+${settings.successBias}` : settings.successBias})</span>
                        <input
                            type="range"
                            min={-20}
                            max={20}
                            step={2}
                            value={settings.successBias}
                            onChange={e => saveIntelSettings({ successBias: Number(e.target.value) })}
                        />
                    </label>
                    <label className="flex flex-col gap-1 ts-11">
                        <span>委托冷却(h)</span>
                        <input
                            type="number"
                            min={1}
                            max={168}
                            className="ui-input ts-12 py-1"
                            value={settings.cooldownHours}
                            onChange={e => saveIntelSettings({ cooldownHours: Number(e.target.value) || 24 })}
                        />
                    </label>
                    <label className="flex flex-col gap-1 ts-11">
                        <span>反查风声冷却(h)</span>
                        <input
                            type="number"
                            min={1}
                            max={336}
                            className="ui-input ts-12 py-1"
                            value={settings.riskCooldownHours}
                            onChange={e => saveIntelSettings({ riskCooldownHours: Number(e.target.value) || 48 })}
                        />
                    </label>
                </div>
            </div>

            {/* 2. 发起情报委托 */}
            <div className="flex flex-col gap-2 pt-2 border-t border-[var(--c-border)]">
                <div className="flex items-center justify-between gap-2">
                    <span className="ts-12 font-semibold text-[var(--c-text-title)]">发起/测试情报委托</span>
                    {store.commissions.some(c => c.status === "in_progress") && (
                        <button
                            type="button"
                            className="ui-btn ui-btn-outline ts-11 py-1 px-2 flex items-center gap-1"
                            onClick={() => handleSettleNow()}
                        >
                            <FastForward size={12} /> 全部立即结算
                        </button>
                    )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1 ts-11">
                        <span>委托人</span>
                        <select className="ui-input ts-12" value={clientEntityId} onChange={e => setClientEntityId(e.target.value)}>
                            {characters.map(c => (
                                <option key={c.id} value={makeCharEntityId(c.id)}>角色：{c.name}</option>
                            ))}
                            {identities.map(u => (
                                <option key={u.id} value={makeUserEntityId(u.id)}>用户：{u.name || u.id}</option>
                            ))}
                        </select>
                    </label>
                    <label className="flex flex-col gap-1 ts-11">
                        <span>查询目标</span>
                        <select className="ui-input ts-12" value={effectiveTargetId} onChange={e => setTargetEntityId(e.target.value)}>
                            {targetOptions.length === 0
                                ? <option value="">无可选目标</option>
                                : targetOptions.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                        </select>
                    </label>
                </div>

                <label className="flex flex-col gap-1 ts-11">
                    <span>执行者（仅限委托人关系图已连线角色）</span>
                    <select
                        className="ui-input ts-12"
                        value={executorCharId}
                        onChange={e => setExecutorCharId(e.target.value)}
                        disabled={executorCandidates.length === 0}
                    >
                        {executorCandidates.length === 0 ? (
                            <option value="">关系图暂无连线执行者（请先在角色 APP 拉线）</option>
                        ) : executorCandidates.map(exec => (
                            <option key={exec.characterId} value={exec.characterId}>
                                {exec.name} · {INTEL_EXECUTOR_ROLE_LABELS[exec.role]}（{exec.relationLabel} / {exec.worldName}）
                            </option>
                        ))}
                    </select>
                </label>

                <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1 ts-11">
                        <span>调查渠道</span>
                        <select className="ui-input ts-12" value={channel} onChange={e => setChannel(e.target.value as IntelChannel)}>
                            {(["network", "local", "connections"] as IntelChannel[]).map(ch => (
                                <option key={ch} value={ch}>{INTEL_CHANNEL_LABELS[ch]}</option>
                            ))}
                        </select>
                    </label>
                    <label className="flex flex-col gap-1 ts-11">
                        <span>目标情报分级</span>
                        <select className="ui-input ts-12" value={grade} onChange={e => setGrade(e.target.value as IntelGrade)}>
                            {(["public", "medium", "high"] as IntelGrade[]).map(g => (
                                <option key={g} value={g}>{INTEL_GRADE_LABELS[g]}</option>
                            ))}
                        </select>
                    </label>
                </div>

                {commissionQuote && (
                    <div className="ts-11 text-[var(--c-text-muted)] flex items-center justify-between gap-2 px-1">
                        <span>
                            预计报酬：<strong className="text-[var(--c-text-title)]">¥{commissionQuote.fee}</strong>
                            {" · "}
                            预计耗时：<strong>{commissionQuote.durationHours}h</strong>
                        </span>
                        <span>
                            {commissionQuote.cityDistance === "same" ? "同城" : CITY_DISTANCE_LABELS[commissionQuote.cityDistance]}
                        </span>
                    </div>
                )}

                <button
                    type="button"
                    disabled={!settings.enabled || executorCandidates.length === 0 || !effectiveTargetId}
                    onClick={handleCreateCommission}
                    className="ui-btn ui-btn-primary ts-12 py-2 flex items-center justify-center gap-1.5 disabled:opacity-45"
                >
                    <FileSearch size={14} /> 支付报酬并派发委托{commissionQuote ? `（¥${commissionQuote.fee}）` : ""}
                </button>

                {(!settings.enabled || executorCandidates.length === 0 || !effectiveTargetId) && (
                    <p className="m-0 ts-11 text-[var(--c-text-muted)]">
                        {!settings.enabled
                            ? "提示：请先开启右上角「启用」开关后再派发委托。"
                            : !effectiveTargetId
                                ? "提示：当前没有可选查询目标。"
                                : "提示：该委托人关系图暂无可用执行者（执行者须与委托人连线且不能是查询目标）。"}
                    </p>
                )}

                {feedback && (
                    <div
                        role="status"
                        className="rounded-lg px-2.5 py-2 ts-11 leading-relaxed"
                        style={{
                            backgroundColor: feedback.kind === "success" ? "rgba(16, 185, 129, 0.12)" : "rgba(239, 68, 68, 0.12)",
                            color: feedback.kind === "success" ? "#047857" : "#b91c1c",
                        }}
                    >
                        {feedback.text}
                    </div>
                )}
            </div>

            {/* 3. 委托列表与可追溯情报条目 */}
            {store.commissions.length > 0 && (
                <div className="flex flex-col gap-2 pt-2 border-t border-[var(--c-border)]">
                    <span className="ts-12 font-semibold text-[var(--c-text-title)]">
                        最近委托与核实条目（共 {store.commissions.length} 笔）
                    </span>
                    <div className="flex flex-col gap-2 max-h-[260px] overflow-y-auto">
                        {store.commissions.slice(0, 8).map(c => {
                            const entries = store.entries.filter(e => e.commissionId === c.id);
                            const distLabel = c.cityDistance === "same" ? "同城" : CITY_DISTANCE_LABELS[c.cityDistance];
                            return (
                                <div key={c.id} className="rounded-xl bg-[var(--c-input)] p-2.5 flex flex-col gap-1 ts-11">
                                    <div className="flex items-center justify-between gap-2">
                                        <span className="font-semibold text-[var(--c-text-title)] truncate">
                                            {c.clientName} → 查「{c.targetName}」
                                        </span>
                                        <span className="shrink-0 font-semibold">
                                            {c.status === "in_progress" ? "进行中"
                                                : c.status === "completed" ? "已完成"
                                                    : c.status === "compromised" ? "已暴露"
                                                        : "失败"}
                                        </span>
                                    </div>
                                    <div className="text-[var(--c-text-muted)]">
                                        执行者：{c.executorName}({INTEL_EXECUTOR_ROLE_LABELS[c.executorRole]}) · {INTEL_CHANNEL_LABELS[c.channel]} · {INTEL_GRADE_LABELS[c.targetGrade]} · {distLabel} · ¥{c.fee}
                                    </div>
                                    {c.rollDetail && (
                                        <div className="text-[var(--c-text-muted)] font-mono text-[10px]">
                                            掷骰：{c.rollDetail.roll}/{c.rollDetail.successChance}% | 反查：{c.rollDetail.detectedRoll}/{c.rollDetail.detectedChance}%{c.rollDetail.detected ? " (触发世界风声)" : ""}
                                        </div>
                                    )}
                                    {c.status === "in_progress" && (
                                        <div className="flex justify-end">
                                            <button
                                                type="button"
                                                onClick={() => handleSettleNow(c.id)}
                                                className="ui-btn ui-btn-outline ts-11 py-0.5 px-2"
                                            >
                                                推进结算
                                            </button>
                                        </div>
                                    )}
                                    {entries.length > 0 && (
                                        <div className="flex flex-col gap-1 pt-1 border-t border-[var(--c-border)]">
                                            {entries.map(e => (
                                                <div key={e.id} className="leading-snug">
                                                    <span>[{INTEL_GRADE_LABELS[e.grade]} · 可信 {Math.round(e.confidence * 100)}%] {e.fact}</span>
                                                    <span className="ml-1 opacity-60 font-mono text-[10px]">({e.sourceRef})</span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                    {c.status === "compromised" && (
                                        <div className="flex items-center gap-1 text-[10px]" style={{ color: "#b91c1c" }}>
                                            <ShieldAlert size={12} /> 已向世界事件总线发布「被察觉」风险事件
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}

            {/* 4. 查手机视角预览（与执行者的聊天/转账/通话，按隐私级别过滤） */}
            {characters.length > 0 && (
                <div className="flex flex-col gap-2 pt-2 border-t border-[var(--c-border)]">
                    <div className="flex items-center justify-between gap-2">
                        <span className="ts-12 font-semibold text-[var(--c-text-title)] flex items-center gap-1">
                            <Eye size={13} /> 查手机：与执行者联络记录
                        </span>
                        <select
                            className="ui-input ts-11 py-1 max-w-[140px]"
                            value={checkPhoneCharId}
                            onChange={e => setCheckPhoneCharId(e.target.value)}
                        >
                            {characters.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                        </select>
                    </div>
                    {checkPhoneRecords.length === 0 ? (
                        <p className="m-0 ts-11 text-[var(--c-text-muted)]">该角色暂无对外可见的执行者联络记录。</p>
                    ) : (
                        <div className="flex flex-col gap-1.5 max-h-[140px] overflow-y-auto">
                            {checkPhoneRecords.slice(0, 8).map(({ interaction, decision }) => (
                                <div key={interaction.id} className="rounded-lg bg-[var(--c-input)] px-2.5 py-1.5 ts-11">
                                    <span className="font-semibold mr-1">
                                        [{interaction.kind === "transfer" ? "转账" : interaction.kind === "call" ? "通话" : "聊天"}]
                                    </span>
                                    <span>
                                        {decision.level === "fuzzy"
                                            ? (decision.maskedSummary || "与某人有隐秘往来")
                                            : interaction.summary}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </section>
    );
}
