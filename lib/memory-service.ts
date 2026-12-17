// lib/memory-service.ts
// High-level memory orchestration: retrieve long-term memories for prompt injection.

import type { MemoryConfig, MemoryEntry } from "./memory-types";
import { loadMemoryEntriesByType } from "./memory-storage";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { generateEmbedding, resolveEmbeddingModel, cosineSimilarity } from "./memory-embedding";
import { estimateTokens } from "./token-counter";
import { getActiveUserEntityId } from "./chat-scope-storage";
import { filterMemoryEntriesForDialogue } from "./data-access";

export type RetrieveMemoriesOptions = {
    /** 当前对话目标主用户 ID（裸 ID 或 "user:<id>"）；未传时默认取当前操作用户 */
    targetUserId?: string | null;
    /** 仅特殊管理视图使用：显式跳过跨用户隔离过滤 */
    bypassUserIsolation?: boolean;
};

/**
 * Retrieve relevant long-term memories for prompt injection.
 * Strategy:
 *   1. Filter by targetUserId + privacy policy (legacy unknown memories stay bound to default user only)
 *   2. Total tokens <= longTermTokenBudget → return all
 *   3. Over budget + embedding API configured → vector-rank, fill until budget
 *   4. Over budget + no embedding → time-sorted (newest first), fill until budget
 * Embedding API is resolved from auxiliary binding (global, not per-character).
 */
export async function retrieveMemoriesForPrompt(
    characterId: string,
    currentContext: string,
    config: MemoryConfig,
    options?: RetrieveMemoriesOptions,
): Promise<MemoryEntry[]> {
    const rawEntries = await loadMemoryEntriesByType(characterId, "long_term");
    if (rawEntries.length === 0 || !currentContext.trim()) return [];

    const effectiveTargetUserId = options?.bypassUserIsolation
        ? null
        : (options?.targetUserId !== undefined ? options.targetUserId : getActiveUserEntityId());
    const longTermEntries = effectiveTargetUserId
        ? filterMemoryEntriesForDialogue(rawEntries, characterId, effectiveTargetUserId)
        : rawEntries;
    if (longTermEntries.length === 0) return [];

    const budget = config.longTermTokenBudget;

    // Calculate total tokens for all entries
    let totalTokens = 0;
    for (const entry of longTermEntries) {
        totalTokens += estimateTokens(entry.content) + 4;
    }

    // Strategy 1: all fit within budget → return all
    if (totalTokens <= budget) {
        return longTermEntries;
    }

    // Strategy 2: vector recall enabled + embedding API configured → vector search, fill by relevance
    const embeddingApiConfig = config.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    if (embeddingApiConfig && resolveEmbeddingModel(embeddingApiConfig)) {
        const queryEmbedding = await generateEmbedding(currentContext, embeddingApiConfig);
        if (queryEmbedding) {
            const withEmbeddings = longTermEntries.filter(m => m.embedding && m.embedding.length > 0);
            if (withEmbeddings.length > 0) {
                const scored = withEmbeddings.map(entry => ({
                    entry,
                    score: cosineSimilarity(queryEmbedding, entry.embedding!),
                }));
                scored.sort((a, b) => b.score - a.score);
                return fillByBudget(scored.map(s => s.entry), budget);
            }
        }
    }

    // Strategy 3: no embedding support → newest first, fill by budget
    const sorted = [...longTermEntries].sort(
        (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
    return fillByBudget(sorted, budget);
}

export async function retrieveCoreMemoriesForPrompt(
    characterId: string,
    config: MemoryConfig,
    options?: RetrieveMemoriesOptions,
): Promise<MemoryEntry[]> {
    const rawCoreEntries = await loadMemoryEntriesByType(characterId, "core");
    if (rawCoreEntries.length === 0) return [];

    const effectiveTargetUserId = options?.bypassUserIsolation
        ? null
        : (options?.targetUserId !== undefined ? options.targetUserId : getActiveUserEntityId());
    const coreEntries = effectiveTargetUserId
        ? filterMemoryEntriesForDialogue(rawCoreEntries, characterId, effectiveTargetUserId)
        : rawCoreEntries;
    if (coreEntries.length === 0) return [];

    const sorted = [...coreEntries].sort((a, b) => {
        const aActive = a.metadata?.active ? 1 : 0;
        const bActive = b.metadata?.active ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const aDate = String(a.metadata?.eventDate ?? a.updatedAt ?? a.createdAt);
        const bDate = String(b.metadata?.eventDate ?? b.updatedAt ?? b.createdAt);
        return bDate.localeCompare(aDate);
    });

    return fillByBudget(sorted, config.coreMemoryTokenBudget);
}

/** Pick entries in order until token budget is exhausted. */
function fillByBudget(entries: MemoryEntry[], budget: number): MemoryEntry[] {
    const result: MemoryEntry[] = [];
    let used = 0;
    for (const entry of entries) {
        const tokens = estimateTokens(entry.content) + 4;
        if (used + tokens > budget) break;
        result.push(entry);
        used += tokens;
    }
    return result;
}
