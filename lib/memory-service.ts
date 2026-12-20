// lib/memory-service.ts
// High-level memory orchestration: retrieve long-term memories for prompt injection.

import type { MemoryConfig, MemoryEntry } from "./memory-types";
import { loadMemoryEntries, loadMemoryEntriesByType } from "./memory-storage";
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
    /** 群聊共享查询向量：传入懒计算函数或已有向量，避免 N 个成员各自发 N 次 Embedding HTTP 请求 */
    resolveQueryEmbedding?: () => Promise<number[] | null>;
    /** 向量请求超时（毫秒），默认 8000ms */
    embeddingTimeoutMs?: number;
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
        const withEmbeddings = longTermEntries.filter(m => m.embedding && m.embedding.length > 0);
        if (withEmbeddings.length > 0) {
            const queryEmbedding = options?.resolveQueryEmbedding
                ? await options.resolveQueryEmbedding()
                : await generateEmbedding(currentContext, embeddingApiConfig, {
                    timeoutMs: options?.embeddingTimeoutMs ?? 6000,
                });
            if (queryEmbedding) {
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

/**
 * 单次读取 IndexedDB 同时检索角色的 core 与 long_term 记忆（群聊专用），
 * 避免同一角色并发打开两次 IDB 连接并重复反序列化全部 embedding 向量。
 */
export async function retrieveCharacterMemoriesBundle(
    characterId: string,
    currentContext: string,
    config: MemoryConfig,
    options?: RetrieveMemoriesOptions,
): Promise<{ coreMemories: MemoryEntry[]; longTermMemories: MemoryEntry[] }> {
    const allEntries = await loadMemoryEntries(characterId);
    if (allEntries.length === 0) {
        return { coreMemories: [], longTermMemories: [] };
    }

    const effectiveTargetUserId = options?.bypassUserIsolation
        ? null
        : (options?.targetUserId !== undefined ? options.targetUserId : getActiveUserEntityId());
    const allowedEntries = effectiveTargetUserId
        ? filterMemoryEntriesForDialogue(allEntries, characterId, effectiveTargetUserId)
        : allEntries;
    if (allowedEntries.length === 0) {
        return { coreMemories: [], longTermMemories: [] };
    }

    const rawCoreEntries: MemoryEntry[] = [];
    const rawLongTermEntries: MemoryEntry[] = [];
    for (const entry of allowedEntries) {
        if (entry.type === "core") rawCoreEntries.push(entry);
        else if (entry.type === "long_term") rawLongTermEntries.push(entry);
    }

    // Core memories
    let coreMemories: MemoryEntry[] = [];
    if (rawCoreEntries.length > 0 && config.coreMemoryTokenBudget > 0) {
        const sortedCore = [...rawCoreEntries].sort((a, b) => {
            const aActive = a.metadata?.active ? 1 : 0;
            const bActive = b.metadata?.active ? 1 : 0;
            if (aActive !== bActive) return bActive - aActive;
            const aDate = String(a.metadata?.eventDate ?? a.updatedAt ?? a.createdAt);
            const bDate = String(b.metadata?.eventDate ?? b.updatedAt ?? b.createdAt);
            return bDate.localeCompare(aDate);
        });
        coreMemories = fillByBudget(sortedCore, config.coreMemoryTokenBudget);
    }

    // Long-term memories
    let longTermMemories: MemoryEntry[] = [];
    if (rawLongTermEntries.length > 0 && currentContext.trim() && config.longTermTokenBudget > 0) {
        const budget = config.longTermTokenBudget;
        let totalTokens = 0;
        for (const entry of rawLongTermEntries) {
            totalTokens += estimateTokens(entry.content) + 4;
        }
        if (totalTokens <= budget) {
            longTermMemories = rawLongTermEntries;
        } else {
            const embeddingApiConfig = config.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
            if (embeddingApiConfig && resolveEmbeddingModel(embeddingApiConfig)) {
                const withEmbeddings = rawLongTermEntries.filter(m => m.embedding && m.embedding.length > 0);
                if (withEmbeddings.length > 0) {
                    const queryEmbedding = options?.resolveQueryEmbedding
                        ? await options.resolveQueryEmbedding()
                        : await generateEmbedding(currentContext, embeddingApiConfig, {
                            timeoutMs: options?.embeddingTimeoutMs ?? 6000,
                        });
                    if (queryEmbedding) {
                        const scored = withEmbeddings.map(entry => ({
                            entry,
                            score: cosineSimilarity(queryEmbedding, entry.embedding!),
                        }));
                        scored.sort((a, b) => b.score - a.score);
                        longTermMemories = fillByBudget(scored.map(s => s.entry), budget);
                    }
                }
            }
            if (longTermMemories.length === 0) {
                const sortedLt = [...rawLongTermEntries].sort(
                    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
                );
                longTermMemories = fillByBudget(sortedLt, budget);
            }
        }
    }

    return { coreMemories, longTermMemories };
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
