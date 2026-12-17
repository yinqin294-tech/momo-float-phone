"use client";

import { useCallback, useEffect, useState } from "react";
import {
    AlertTriangle,
    Check,
    CheckCircle2,
    Copy,
    Database,
    Loader2,
    RotateCcw,
    Search,
    ShieldAlert,
} from "lucide-react";
import { ConfirmDialog } from "@/components/ui/modal";
import { formatCnyInt } from "@/lib/account-storage";
import {
    formatMigrationAuditReport,
    loadMigrationBackup,
    loadMigrationState,
    previewMultiUserMigration,
    rollbackMultiUserMigration,
    runMultiUserMigration,
    runPostMigrationAudit,
    type MigrationBackupSnapshot,
    type MigrationExecutionStats,
    type MigrationPersistedState,
    type MigrationPreviewSummary,
    type PostMigrationAuditResult,
} from "@/lib/multi-user-migration";

type MigrationAuditPanelProps = {
    onNotice: (msg: string) => void;
    onDataChanged?: () => void;
};

export function MigrationAuditPanel({ onNotice, onDataChanged }: MigrationAuditPanelProps) {
    const [state, setState] = useState<MigrationPersistedState>(() => loadMigrationState());
    const [backup, setBackup] = useState<MigrationBackupSnapshot | null>(() => loadMigrationBackup());
    const [preview, setPreview] = useState<MigrationPreviewSummary | null>(null);
    const [audit, setAudit] = useState<PostMigrationAuditResult | null>(null);
    const [lastStats, setLastStats] = useState<MigrationExecutionStats | undefined>(undefined);
    const [reportText, setReportText] = useState<string>("");
    const [busy, setBusy] = useState<"preview" | "migrate" | "audit" | "rollback" | null>(null);
    const [copied, setCopied] = useState(false);
    const [confirmAction, setConfirmAction] = useState<"migrate" | "rollback" | null>(null);

    const refreshMeta = useCallback(() => {
        setState(loadMigrationState());
        setBackup(loadMigrationBackup());
    }, []);

    const handlePreview = useCallback(async (silent = false) => {
        setBusy("preview");
        try {
            const res = await previewMultiUserMigration();
            setPreview(res);
            refreshMeta();
            if (!silent) onNotice("旧数据预检扫描完成（未改动任何数据）");
        } catch (err) {
            onNotice(`预检扫描失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setBusy(null);
        }
    }, [onNotice, refreshMeta]);

    const handleAudit = useCallback(async (silent = false) => {
        setBusy("audit");
        try {
            const res = await runPostMigrationAudit();
            setAudit(res);
            const persisted = loadMigrationState();
            const text = formatMigrationAuditReport(res, lastStats ?? persisted.stats);
            setReportText(text);
            refreshMeta();
            if (!silent) {
                const ok = res.moneyConserved && res.totalLeakedSessions === 0 && res.totalLeakedShopOrders === 0;
                onNotice(ok ? "审计通过：资金守恒且查手机无越权泄露" : "审计完成，检测到待核查项目，请查看报告");
            }
        } catch (err) {
            onNotice(`审计运行失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setBusy(null);
        }
    }, [lastStats, onNotice, refreshMeta]);

    useEffect(() => {
        void handlePreview(true);
    }, [handlePreview]);

    const handleRunMigration = async () => {
        setConfirmAction(null);
        setBusy("migrate");
        try {
            const res = await runMultiUserMigration();
            setLastStats(res.stats);
            setAudit(res.audit);
            setReportText(res.reportText);
            refreshMeta();
            const nextPreview = await previewMultiUserMigration();
            setPreview(nextPreview);
            onDataChanged?.();
            if (!res.ok) {
                onNotice(res.error || "迁移已中止");
                return;
            }
            onNotice(
                res.moneyConserved
                    ? "迁移完成并通过总额守恒校验（已保存自动回滚快照）"
                    : "迁移完成，但检测到资金总额差额，请立即查看报告或回滚！",
            );
        } catch (err) {
            onNotice(`迁移执行失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setBusy(null);
        }
    };

    const handleRollback = async () => {
        setConfirmAction(null);
        setBusy("rollback");
        try {
            const res = await rollbackMultiUserMigration();
            refreshMeta();
            onDataChanged?.();
            if (!res.ok) {
                onNotice(res.error || "回滚失败");
                return;
            }
            const nextPreview = await previewMultiUserMigration();
            setPreview(nextPreview);
            const nextAudit = await runPostMigrationAudit();
            setAudit(nextAudit);
            setReportText(
                formatMigrationAuditReport(
                    nextAudit,
                    undefined,
                    `已回滚：会话 ${res.restoredSessions} 个、消息 ${res.restoredMessages} 条、记忆 ${res.restoredMemories} 条、账户 ${res.restoredAccounts} 个、商城 ${res.restoredShopAccounts} 个；回滚后总额${res.matchesOriginalBackupTotal ? "与迁移前一致" : "存在差异"}`,
                ),
            );
            onNotice(
                res.matchesOriginalBackupTotal
                    ? "已成功回滚至迁移前状态，资金总额完全一致"
                    : "已回滚快照，请核查审计报告中的总额差异",
            );
        } catch (err) {
            onNotice(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
            setBusy(null);
        }
    };

    const handleCopyReport = () => {
        if (!reportText) {
            onNotice("请先执行迁移或运行审计生成报告");
            return;
        }
        if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(reportText).then(() => {
                setCopied(true);
                onNotice("迁移与审计报告已复制");
                setTimeout(() => setCopied(false), 1800);
            });
        } else {
            onNotice("当前浏览器不支持剪贴板 API，请长按文本框复制");
        }
    };

    const pendingTotalCount = preview
        ? preview.sessionsNeedMigration
            + preview.messagesNeedMigration
            + preview.memoriesNeedMigration
            + preview.accountLedgerNeedMigration
            + preview.accountSubCardsNeedMigration
            + preview.accountTxsNeedMigration
            + preview.shopOrdersNeedMigration
            + preview.shopPayRequestsNeedMigration
        : 0;

    return (
        <section className="ui-config-card flex flex-col gap-3 p-4">
            <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <Database size={17} />
                    <h3 className="m-0 ts-15 font-bold text-[var(--c-text-title)]">阶段 C · 旧数据迁移与审计</h3>
                </div>
                <span
                    className="ts-11 font-semibold px-2 py-0.5 rounded-full"
                    style={{
                        background: state.status === "migrated"
                            ? "rgba(7, 193, 96, 0.14)"
                            : state.status === "rolled_back"
                                ? "rgba(217, 119, 6, 0.14)"
                                : "var(--c-input)",
                        color: state.status === "migrated"
                            ? "var(--c-success)"
                            : state.status === "rolled_back"
                                ? "#d97706"
                                : "var(--c-text-muted)",
                    }}
                >
                    {state.status === "migrated" ? "已迁移" : state.status === "rolled_back" ? "已回滚" : "未迁移"}
                </span>
            </div>

            <p className="m-0 ts-12 text-[var(--c-text-muted)] leading-relaxed">
                按参与方（对方角色所在城市的默认绑定用户）为旧会话、消息、记忆、流水、副卡与订单补全显式归属。
                迁移前自动备份可一键回滚；无法拆分的旧余额绝不强拆，直接列入待确认清单。
            </p>

            {/* 预检扫描摘要 */}
            {preview && (
                <div className="rounded-xl bg-[var(--c-input)] p-3 flex flex-col gap-1.5 ts-12">
                    <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[var(--c-text-title)]">
                            预检概览（待补归属 {pendingTotalCount} 项）
                        </span>
                        <span className="ts-11 text-[var(--c-text-muted)]">
                            默认用户：{preview.defaultUserName}
                        </span>
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1 ts-11 text-[var(--c-text-muted)]">
                        <span>会话：{preview.sessionsNeedMigration} / {preview.sessionsTotal}</span>
                        <span>旧用户消息：{preview.messagesNeedMigration} 条</span>
                        <span>记忆：{preview.memoriesNeedMigration} / {preview.memoriesTotal}</span>
                        <span>账户流水/副卡/交易：{preview.accountLedgerNeedMigration + preview.accountSubCardsNeedMigration + preview.accountTxsNeedMigration} 项</span>
                        <span>商城订单：{preview.shopOrdersNeedMigration} / {preview.shopOrdersTotal}</span>
                        <span>代付请求：{preview.shopPayRequestsNeedMigration} 笔</span>
                    </div>
                    <div className="pt-1.5 mt-1 border-t border-[var(--c-border)] flex flex-wrap items-center justify-between gap-2 ts-11">
                        <span>全系统资金总额（现金+在途）：<strong>{formatCnyInt(preview.moneySnapshot.grandTotal)}</strong></span>
                        <span>旧 user 余额：<strong>{formatCnyInt(preview.moneySnapshot.legacyUserCash)}</strong></span>
                    </div>
                </div>
            )}

            {/* 待确认项目（无法自动拆分） */}
            {preview && preview.unresolvableItems.length > 0 && (
                <div className="rounded-xl border border-[rgba(217,119,6,0.35)] bg-[rgba(217,119,6,0.07)] p-3 flex flex-col gap-2">
                    <div className="flex items-center gap-1.5 ts-12 font-semibold" style={{ color: "#b45309" }}>
                        <AlertTriangle size={14} />
                        <span>无法自动拆分的待确认项（共 {preview.unresolvableItems.length} 项）</span>
                    </div>
                    <div className="flex flex-col gap-2">
                        {preview.unresolvableItems.map((item, idx) => (
                            <div key={`${item.category}-${idx}`} className="ts-11 leading-relaxed">
                                <div className="font-semibold text-[var(--c-text-title)]">{idx + 1}. {item.title}</div>
                                <div className="text-[var(--c-text-muted)]">{item.detail}</div>
                                <div className="text-[var(--c-text-muted)]">建议：{item.recommendedAction}</div>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* 审计状态条 */}
            {audit && (
                <div
                    className="rounded-xl p-3 flex flex-col gap-1 ts-12"
                    style={{
                        background: audit.moneyConserved && audit.totalLeakedSessions === 0 && audit.totalLeakedShopOrders === 0
                            ? "rgba(7, 193, 96, 0.1)"
                            : "rgba(220, 38, 38, 0.1)",
                    }}
                >
                    <div className="flex items-center gap-1.5 font-semibold">
                        {audit.moneyConserved && audit.totalLeakedSessions === 0 && audit.totalLeakedShopOrders === 0 ? (
                            <CheckCircle2 size={15} color="var(--c-success)" />
                        ) : (
                            <ShieldAlert size={15} color="var(--c-danger)" />
                        )}
                        <span>
                            资金守恒：{audit.moneyConserved ? "通过（差额 ¥0）" : `异常（差额 ${formatCnyInt(audit.moneyDelta)}）`}
                        </span>
                    </div>
                    <div className="ts-11 text-[var(--c-text-muted)]">
                        已抽查 {audit.totalCharactersAudited} 位角色查手机视角：无关会话泄露 {audit.totalLeakedSessions}，无关订单泄露 {audit.totalLeakedShopOrders}。
                    </div>
                </div>
            )}

            {/* 操作按钮组 */}
            <div className="grid grid-cols-2 gap-2">
                <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handlePreview(false)}
                    className="ui-btn ui-btn-outline ts-12 py-2 px-2.5 flex items-center justify-center gap-1.5"
                >
                    {busy === "preview" ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
                    <span>重新预检</span>
                </button>
                <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setConfirmAction("migrate")}
                    className="ui-btn ui-btn-primary ts-12 py-2 px-2.5 flex items-center justify-center gap-1.5"
                >
                    {busy === "migrate" ? <Loader2 size={14} className="animate-spin" /> : <Database size={14} />}
                    <span>备份并执行迁移</span>
                </button>
                <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void handleAudit(false)}
                    className="ui-btn ui-btn-outline ts-12 py-2 px-2.5 flex items-center justify-center gap-1.5"
                >
                    {busy === "audit" ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                    <span>运行迁移后审计</span>
                </button>
                <button
                    type="button"
                    disabled={busy !== null || !backup}
                    onClick={() => setConfirmAction("rollback")}
                    className="ui-btn ui-btn-outline ts-12 py-2 px-2.5 flex items-center justify-center gap-1.5 disabled:opacity-45"
                >
                    {busy === "rollback" ? <Loader2 size={14} className="animate-spin" /> : <RotateCcw size={14} />}
                    <span>回滚至迁移前</span>
                </button>
            </div>

            {backup && (
                <div className="ts-11 text-[var(--c-text-muted)]">
                    最近自动备份：{new Date(backup.createdAt).toLocaleString("zh-CN")}（备份时系统总额 {formatCnyInt(backup.beforeMoney.grandTotal)}）
                </div>
            )}

            {/* 可复制报告正文 */}
            {reportText && (
                <div className="flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                        <span className="ts-12 font-semibold text-[var(--c-text-title)]">迁移与审计报告</span>
                        <button
                            type="button"
                            onClick={handleCopyReport}
                            className="ui-btn ui-btn-primary ts-12 py-1 px-2.5"
                        >
                            {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "已复制" : "复制报告"}
                        </button>
                    </div>
                    <textarea
                        readOnly
                        value={reportText}
                        rows={14}
                        className="ui-textarea ts-12 font-mono leading-relaxed"
                        aria-label="阶段 C 迁移与审计报告"
                    />
                </div>
            )}

            {confirmAction === "migrate" && (
                <ConfirmDialog
                    title="备份并执行旧数据迁移？"
                    message={`将为待迁移的 ${pendingTotalCount} 项旧记录补全显式参与方与归属字段。执行前会自动保存完整回滚快照；不会改动任何现金余额，无法拆分的余额将原样保留并列入报告。`}
                    icon={Database}
                    confirmLabel="立即备份并迁移"
                    cancelLabel="取消"
                    onConfirm={() => void handleRunMigration()}
                    onCancel={() => setConfirmAction(null)}
                />
            )}

            {confirmAction === "rollback" && (
                <ConfirmDialog
                    title="回滚至迁移前状态？"
                    message="将使用迁移前自动保存的快照，把本次迁移改动过的会话、消息、记忆、账户与商城记录恢复为原样。此操作不会凭空增减资金。"
                    icon={RotateCcw}
                    variant="danger"
                    confirmLabel="确认回滚"
                    cancelLabel="取消"
                    onConfirm={() => void handleRollback()}
                    onCancel={() => setConfirmAction(null)}
                />
            )}
        </section>
    );
}
