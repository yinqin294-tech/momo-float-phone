import type { MemoryEntry } from "./memory-types";
import { DEFAULT_CORE_MEMORY_PROMPT } from "./memory-types";
import {
    loadMemoryConfig,
    loadMemoryEntriesByType,
    saveMemoryEntry,
    getCoreMemoryCounter,
    resetCoreMemoryCounter,
    getLastCoreSummarizedTimestamp,
    setLastCoreSummarizedTimestamp,
    DeletedMemorySourceError,
} from "./memory-storage";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { simpleLLMCall } from "./api-helpers";
import { getActiveUserEntityId } from "./chat-scope-storage";
import { filterMemoryEntriesForDialogue, resolveMemoryEntryOwnership } from "./data-access";
import { dedupeEntityIds, extractRawUserId, makeCharEntityId, makeUserEntityId } from "./entity-id";

const coreBuildingSet = new Set<string>();

type CoreTimelineItem = {
    id: string;
    timestamp: string;
    content: string;
    sourceApp: MemoryEntry["sourceApp"];
    sourceSessionIds: string[];
    sourceEntryKeys: string[];
    sourceEventKeys: string[];
};

function formatCoreTimelineForSummarization(
    entries: CoreTimelineItem[],
): { eventsText: string; earliest: string; latest: string; count: number } | null {
    if (entries.length === 0) return null;
    return {
        eventsText: entries.map(entry => `- ${entry.content}`).join("\n"),
        earliest: entries[0].timestamp,
        latest: entries[entries.length - 1].timestamp,
        count: entries.length,
    };
}

export async function runCoreMemoryPipeline(
    characterId: string,
    characterName: string,
    options?: { force?: boolean; targetUserId?: string | null },
): Promise<{ success: boolean; error?: string; rebuiltCount?: number }> {
    const config = loadMemoryConfig();
    const rawLongTermEntries = await loadMemoryEntriesByType(characterId, "long_term");
    const explicitUid = options?.targetUserId ? extractRawUserId(options.targetUserId) : null;
    const targetUserEntity = explicitUid ? makeUserEntityId(explicitUid) : getActiveUserEntityId();
    const allLongTermEntries = targetUserEntity
        ? filterMemoryEntriesForDialogue(rawLongTermEntries, characterId, targetUserEntity)
        : rawLongTermEntries;

    if (allLongTermEntries.length === 0) {
        return { success: false, error: "没有可用于总结核心记忆的长期记忆" };
    }

    const apiConfig = resolveAuxiliaryApiConfig("memorySummaryApiConfigId");
    if (!apiConfig) {
        return { success: false, error: "未配置记忆总结 API（请在绑定配置 → 辅助API绑定中设置）" };
    }

    const afterTimestamp = options?.force ? undefined : (getLastCoreSummarizedTimestamp(characterId) ?? undefined);
    const filteredSourceEntries = allLongTermEntries.filter(entry => !afterTimestamp || entry.createdAt > afterTimestamp);
    const entries = filteredSourceEntries
        .map(entry => ({
            id: entry.id,
            timestamp: entry.createdAt,
            content: entry.content,
            sourceApp: entry.sourceApp,
            sourceSessionIds: Array.isArray(entry.metadata?.sourceSessionIds)
                ? entry.metadata.sourceSessionIds.map(String)
                : [],
            sourceEntryKeys: Array.isArray(entry.metadata?.sourceEntryKeys) ? entry.metadata.sourceEntryKeys.filter((key): key is string => typeof key === "string") : [],
            sourceEventKeys: Array.isArray(entry.metadata?.sourceEventKeys) ? entry.metadata.sourceEventKeys.filter((key): key is string => typeof key === "string") : [],
        }))
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    if (entries.length === 0) {
        if (!options?.force) resetCoreMemoryCounter(characterId);
        return { success: false, error: "没有新的长期记忆需要总结" };
    }

    const formatted = formatCoreTimelineForSummarization(entries);
    if (!formatted) return { success: false, error: "格式化核心记忆数据失败" };

    const { eventsText, earliest, latest } = formatted;
    const promptTemplate = config.coreMemoryPrompt?.trim() || DEFAULT_CORE_MEMORY_PROMPT;
    const prompt = promptTemplate
        .replace(/\{\{char\}\}/gi, characterName)
        .replace(/\{\{earliest\}\}/gi, earliest)
        .replace(/\{\{latest\}\}/gi, latest)
        .replace(/\{\{events\}\}/gi, eventsText)
        .replace(/\{\{longTermMemories\}\}/gi, eventsText);

    const result = await simpleLLMCall(
        apiConfig,
        [{ role: "user", content: prompt }],
        { temperature: 0.3 },
    );

    if (!result.content) {
        return { success: false, error: result.error || "核心记忆总结失败" };
    }
    if (result.wasTruncated) {
        return { success: false, error: "核心记忆总结结果疑似被截断，已取消入库，请稍后重试" };
    }

    const summary = result.content.trim();
    if (!summary) {
        return { success: false, error: "核心记忆总结结果为空" };
    }

    const now = new Date().toISOString();
    const sourceCounts = new Map<string, number>();
    for (const entry of entries) {
        sourceCounts.set(entry.sourceApp, (sourceCounts.get(entry.sourceApp) || 0) + 1);
    }
    let dominantSource: MemoryEntry["sourceApp"] = "chat";
    let maxCount = 0;
    for (const [src, count] of sourceCounts) {
        if (count > maxCount) {
            dominantSource = src as MemoryEntry["sourceApp"];
            maxCount = count;
        }
    }
    const sourceSessionIds = Array.from(new Set(entries.flatMap(entry => entry.sourceSessionIds)));

    const sourceOwnerships = filteredSourceEntries.map(resolveMemoryEntryOwnership);
    const distinctOwners = dedupeEntityIds(sourceOwnerships.map(item => item.ownerUserId));
    const coreOwnerUserId = distinctOwners.length === 1
        ? distinctOwners[0]
        : (targetUserEntity || distinctOwners[0] || undefined);
    const coreProvenance: MemoryEntry["provenance"] =
        distinctOwners.length > 1 || sourceOwnerships.every(item => item.provenance === "unknown")
            ? "unknown"
            : (sourceOwnerships.every(item => item.provenance === "group") ? "group" : "direct");
    const coreParticipantIds = dedupeEntityIds([
        makeCharEntityId(characterId),
        coreOwnerUserId,
        ...filteredSourceEntries.flatMap(item => item.participantIds ?? []),
    ]);

    const coreEntry: MemoryEntry = {
        id: `mem_core_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        characterId,
        sourceApp: dominantSource,
        type: "core",
        content: summary,
        importance: 0.95,
        createdAt: now,
        updatedAt: now,
        ...(coreOwnerUserId ? { ownerUserId: coreOwnerUserId } : {}),
        ...(coreParticipantIds.length ? { participantIds: coreParticipantIds } : {}),
        provenance: coreProvenance,
        metadata: {
            summarizedLongTermEntries: entries.length,
            timeSpan: `${earliest} ~ ${latest}`,
            sourceSessionIds,
            sourceMemoryIds: entries.map(entry => entry.id),
            // Only claim complete exact provenance when every input has it; otherwise retain the legacy session fallback.
            ...(entries.every(entry => entry.sourceEntryKeys.length > 0)
                ? { sourceEntryKeys: [...new Set(entries.flatMap(entry => entry.sourceEntryKeys))], sourceEventKeys: [...new Set(entries.flatMap(entry => entry.sourceEventKeys))] } : {}),
        },
    };
    try { await saveMemoryEntry(coreEntry); }
    catch (error) {
        if (error instanceof DeletedMemorySourceError) return { success: false, error: error.message };
        throw error;
    }

    setLastCoreSummarizedTimestamp(characterId, latest);
    if (!options?.force) {
        resetCoreMemoryCounter(characterId);
    }

    return { success: true, rebuiltCount: 1 };
}

export async function maybeRunCoreMemoryPipeline(
    characterId: string,
    characterName: string,
): Promise<void> {
    const config = loadMemoryConfig();
    if (!config.autoBuildCoreEnabled) return;

    const counter = getCoreMemoryCounter(characterId);
    if (counter < config.coreSummarizationInterval) return;

    if (coreBuildingSet.has(characterId)) return;
    coreBuildingSet.add(characterId);
    try {
        const result = await runCoreMemoryPipeline(characterId, characterName);
        if (!result.success) {
            console.warn("[CoreMemory] Auto summary failed:", result.error);
        }
    } finally {
        coreBuildingSet.delete(characterId);
    }
}
