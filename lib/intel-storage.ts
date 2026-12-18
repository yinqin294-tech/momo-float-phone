// lib/intel-storage.ts
// 多用户隔离·阶段 E：情报系统持久化存储（委托 / 情报条目 / 目标档案 / 执行者往来 / 设置）

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import {
    DEFAULT_INTEL_SETTINGS,
    type IntelCommission,
    type IntelEntry,
    type IntelExecutorInteraction,
    type IntelSettings,
    type IntelStoreState,
    type IntelTargetDossier,
} from "./intel-types";

const INTEL_STORE_KEY = "ai_phone_intel_store_v1";
const INTEL_SETTINGS_KEY = "ai_phone_intel_settings_v1";

export const INTEL_UPDATED_EVENT = "intel-system-updated";
export const INTEL_SETTINGS_UPDATED_EVENT = "intel-settings-updated";

registerKvMigration(INTEL_STORE_KEY);
registerKvMigration(INTEL_SETTINGS_KEY);

const MAX_COMMISSIONS = 60;
const MAX_ENTRIES = 180;
const MAX_INTERACTIONS = 120;

const EMPTY_STORE: IntelStoreState = {
    commissions: [],
    entries: [],
    dossiers: {},
    interactions: [],
    lastRiskEventAtByPair: {},
    updatedAt: "",
};

function isBrowser(): boolean {
    return typeof window !== "undefined";
}

export function loadIntelSettings(): IntelSettings {
    if (!isBrowser()) return DEFAULT_INTEL_SETTINGS;
    const raw = kvGet(INTEL_SETTINGS_KEY);
    if (!raw) return DEFAULT_INTEL_SETTINGS;
    try {
        const parsed = JSON.parse(raw) as Partial<IntelSettings>;
        const intensity = parsed.intensity === "low" || parsed.intensity === "high" ? parsed.intensity : "normal";
        const rawBias = Number(parsed.successBias);
        const successBias = Number.isFinite(rawBias) ? Math.max(-20, Math.min(20, Math.round(rawBias))) : 0;
        const rawCd = Number(parsed.cooldownHours);
        const cooldownHours = Number.isFinite(rawCd) ? Math.max(1, Math.min(168, Math.round(rawCd))) : 24;
        const rawRiskCd = Number(parsed.riskCooldownHours);
        const riskCooldownHours = Number.isFinite(rawRiskCd) ? Math.max(1, Math.min(336, Math.round(rawRiskCd))) : 48;
        return {
            enabled: parsed.enabled !== false,
            intensity,
            allowQueryUsers: parsed.allowQueryUsers === true,
            allowUserPrivateInteractions: parsed.allowUserPrivateInteractions === true,
            successBias,
            cooldownHours,
            riskCooldownHours,
        };
    } catch {
        return DEFAULT_INTEL_SETTINGS;
    }
}

export function saveIntelSettings(patch: Partial<IntelSettings>): IntelSettings {
    const merged: IntelSettings = {
        ...loadIntelSettings(),
        ...patch,
    };
    merged.successBias = Math.max(-20, Math.min(20, Math.round(Number(merged.successBias) || 0)));
    merged.cooldownHours = Math.max(1, Math.min(168, Math.round(Number(merged.cooldownHours) || 24)));
    merged.riskCooldownHours = Math.max(1, Math.min(336, Math.round(Number(merged.riskCooldownHours) || 48)));
    if (isBrowser()) {
        kvSet(INTEL_SETTINGS_KEY, JSON.stringify(merged));
        window.dispatchEvent(new CustomEvent(INTEL_SETTINGS_UPDATED_EVENT, { detail: merged }));
    }
    return merged;
}

export function loadIntelStore(): IntelStoreState {
    if (!isBrowser()) return { ...EMPTY_STORE };
    const raw = kvGet(INTEL_STORE_KEY);
    if (!raw) return { ...EMPTY_STORE };
    try {
        const parsed = JSON.parse(raw) as Partial<IntelStoreState>;
        return {
            commissions: Array.isArray(parsed.commissions) ? parsed.commissions : [],
            entries: Array.isArray(parsed.entries) ? parsed.entries : [],
            dossiers: parsed.dossiers && typeof parsed.dossiers === "object" && !Array.isArray(parsed.dossiers)
                ? parsed.dossiers
                : {},
            interactions: Array.isArray(parsed.interactions) ? parsed.interactions : [],
            lastRiskEventAtByPair: parsed.lastRiskEventAtByPair && typeof parsed.lastRiskEventAtByPair === "object"
                ? parsed.lastRiskEventAtByPair
                : {},
            updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
        };
    } catch {
        return { ...EMPTY_STORE };
    }
}

export function saveIntelStore(next: IntelStoreState): IntelStoreState {
    const trimmed: IntelStoreState = {
        commissions: next.commissions.slice(0, MAX_COMMISSIONS),
        entries: next.entries.slice(0, MAX_ENTRIES),
        dossiers: next.dossiers,
        interactions: next.interactions.slice(0, MAX_INTERACTIONS),
        lastRiskEventAtByPair: next.lastRiskEventAtByPair,
        updatedAt: new Date().toISOString(),
    };
    if (isBrowser()) {
        kvSet(INTEL_STORE_KEY, JSON.stringify(trimmed));
        window.dispatchEvent(new CustomEvent(INTEL_UPDATED_EVENT, { detail: { updatedAt: trimmed.updatedAt } }));
    }
    return trimmed;
}

export function makeIntelDossierKey(ownerClientEntityId: string, targetEntityId: string): string {
    return `${ownerClientEntityId}::${targetEntityId}`;
}

export function listIntelCommissionsForClient(clientEntityId: string): IntelCommission[] {
    return loadIntelStore().commissions.filter(c => c.clientEntityId === clientEntityId);
}

export function listIntelEntriesForClient(clientEntityId: string, targetEntityId?: string): IntelEntry[] {
    return loadIntelStore().entries.filter(
        e => e.ownerClientEntityId === clientEntityId && (!targetEntityId || e.targetEntityId === targetEntityId),
    );
}

export function getIntelTargetDossier(
    ownerClientEntityId: string,
    targetEntityId: string,
): IntelTargetDossier | null {
    const key = makeIntelDossierKey(ownerClientEntityId, targetEntityId);
    return loadIntelStore().dossiers[key] ?? null;
}

export function listIntelInteractionsForClient(clientEntityId: string): IntelExecutorInteraction[] {
    return loadIntelStore().interactions.filter(
        item => item.clientEntityId === clientEntityId || item.executorEntityId === clientEntityId,
    );
}
