// lib/sticker-embedding.ts
// 表情包语义向量化：独立 IndexedDB 缓存 + 批量向量化 + 语义联想/角色回复兜底匹配。

import Dexie from "dexie";
import { estimateValueBytes } from "./data-management/serializers";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import {
  cosineSimilarity,
  generateEmbedding,
  generateEmbeddingsBatch,
  resolveEmbeddingModel,
} from "./memory-embedding";
import { STICKER_PACKS } from "./sticker-data";
import { loadCustomStickers, loadStickerPacks, type StickerItem } from "./custom-sticker-storage";

const STICKER_EMBEDDING_CFG_KEY = "ai_phone_sticker_embedding_cfg_v1";
registerKvMigration(STICKER_EMBEDDING_CFG_KEY);

export const STICKER_EMBEDDING_UPDATED_EVENT = "sticker-embedding-updated";

export type StickerEmbeddingConfig = {
  /** 是否开启表情包语义联想与角色表情包语义兜底匹配（默认开启，绑定向量 API 且向量化后生效） */
  enabled: boolean;
  /** 打字输入联想的余弦相似度阈值（0.3–0.85，默认 0.45） */
  suggestThreshold: number;
  /** 角色输出未知表情包名称时的语义匹配阈值（0.35–0.9，默认 0.52） */
  aiMatchThreshold: number;
};

const DEFAULT_CONFIG: StickerEmbeddingConfig = {
  enabled: true,
  suggestThreshold: 0.45,
  aiMatchThreshold: 0.52,
};

type StickerEmbeddingRow = {
  key: string; // `${model}\0${normalizedName}`
  model: string;
  name: string;
  vector: number[];
  updatedAt: number;
};

class StickerEmbeddingDatabase extends Dexie {
  embeddings!: Dexie.Table<StickerEmbeddingRow, string>;

  constructor() {
    super("AiPhoneStickerEmbeddingDB");
    this.version(1).stores({
      embeddings: "key, model, updatedAt",
    });
  }
}

const stickerEmbeddingDb = new StickerEmbeddingDatabase();

// ── 内存缓存 ──
const _vectorCache = new Map<string, number[]>();
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;

// 查询词向量 LRU 缓存，避免打字重复请求 API
const QUERY_CACHE_LIMIT = 120;
const _queryVectorCache = new Map<string, number[]>();
const _inFlightQueries = new Map<string, Promise<number[] | null>>();

// 角色回复语义匹配结果缓存（重启/模型变更/向量更新时清空）
const _aiMatchCache = new Map<string, SemanticStickerMatch | null>();

export type SemanticStickerMatch =
  | { type: "custom"; sticker: StickerItem; score: number }
  | { type: "builtin"; name: string; emoji: string; score: number };

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function makeKey(model: string, name: string): string {
  return `${model}\0${normalizeName(name)}`;
}

function announceUpdated(): void {
  _aiMatchCache.clear();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(STICKER_EMBEDDING_UPDATED_EVENT));
  }
}

// ── 配置读写 ──

export function loadStickerEmbeddingConfig(): StickerEmbeddingConfig {
  if (typeof window === "undefined") return { ...DEFAULT_CONFIG };
  try {
    const raw = kvGet(STICKER_EMBEDDING_CFG_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw) as Partial<StickerEmbeddingConfig>;
    return {
      enabled: parsed.enabled !== false,
      suggestThreshold:
        typeof parsed.suggestThreshold === "number" && Number.isFinite(parsed.suggestThreshold)
          ? Math.max(0.25, Math.min(0.85, parsed.suggestThreshold))
          : DEFAULT_CONFIG.suggestThreshold,
      aiMatchThreshold:
        typeof parsed.aiMatchThreshold === "number" && Number.isFinite(parsed.aiMatchThreshold)
          ? Math.max(0.3, Math.min(0.9, parsed.aiMatchThreshold))
          : DEFAULT_CONFIG.aiMatchThreshold,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveStickerEmbeddingConfig(patch: Partial<StickerEmbeddingConfig>): StickerEmbeddingConfig {
  const next: StickerEmbeddingConfig = {
    ...loadStickerEmbeddingConfig(),
    ...patch,
  };
  kvSet(STICKER_EMBEDDING_CFG_KEY, JSON.stringify(next));
  announceUpdated();
  return next;
}

// ── API 状态与水合 ──

export function getStickerEmbeddingApiStatus(): {
  configured: boolean;
  model: string | null;
  apiName?: string;
} {
  const apiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  if (!apiConfig) return { configured: false, model: null };
  const model = resolveEmbeddingModel(apiConfig);
  return {
    configured: Boolean(model && apiConfig.apiKey),
    model,
    apiName: apiConfig.name,
  };
}

export function isStickerEmbeddingsHydrated(): boolean {
  return _hydrated;
}

export async function hydrateStickerEmbeddings(): Promise<void> {
  if (_hydrated || typeof window === "undefined") return;
  if (_hydratePromise) return _hydratePromise;
  _hydratePromise = stickerEmbeddingDb.embeddings
    .toArray()
    .then((rows) => {
      for (const row of rows) {
        if (row?.key && Array.isArray(row.vector) && row.vector.length > 0) {
          _vectorCache.set(row.key, row.vector);
        }
      }
      _hydrated = true;
    })
    .catch((err) => {
      console.warn("[StickerEmbedding] hydrate failed:", err);
      _hydratePromise = null;
    });
  return _hydratePromise;
}

/** 收集当前全部不重名的表情包名称（所有自定义图集 + 内置经典表情） */
export function collectAllStickerNames(): string[] {
  const seen = new Map<string, string>();
  for (const pack of loadStickerPacks()) {
    for (const sticker of pack.stickers) {
      const trimmed = sticker.name?.trim();
      if (!trimmed) continue;
      const norm = normalizeName(trimmed);
      if (!seen.has(norm)) seen.set(norm, trimmed);
    }
  }
  for (const pack of STICKER_PACKS) {
    for (const sticker of pack.stickers) {
      const trimmed = sticker.name?.trim();
      if (!trimmed) continue;
      const norm = normalizeName(trimmed);
      if (!seen.has(norm)) seen.set(norm, trimmed);
    }
  }
  return [...seen.values()];
}

export async function getStickerVectorCoverage(): Promise<{
  configured: boolean;
  model: string | null;
  apiName?: string;
  indexed: number;
  total: number;
  missingNames: string[];
}> {
  const status = getStickerEmbeddingApiStatus();
  await hydrateStickerEmbeddings();
  const allNames = collectAllStickerNames();
  if (!status.model) {
    return {
      ...status,
      indexed: 0,
      total: allNames.length,
      missingNames: allNames,
    };
  }
  const missingNames: string[] = [];
  for (const name of allNames) {
    if (!_vectorCache.has(makeKey(status.model, name))) {
      missingNames.push(name);
    }
  }
  return {
    ...status,
    indexed: allNames.length - missingNames.length,
    total: allNames.length,
    missingNames,
  };
}

/**
 * 批量向量化指定表情包名称（不传则自动补全所有未向量化的自定义 + 内置表情包）。
 * 已向量化过的同名条目直接跳过。
 */
export async function vectorizeStickers(
  targetNames?: string[],
  options?: {
    onProgress?: (done: number, total: number) => void;
    signal?: AbortSignal;
  },
): Promise<{
  vectorized: number;
  skipped: number;
  failed: number;
  total: number;
  error?: string;
}> {
  const apiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  const model = apiConfig ? resolveEmbeddingModel(apiConfig) : null;
  if (!apiConfig || !model || !apiConfig.apiKey) {
    return {
      vectorized: 0,
      skipped: 0,
      failed: 0,
      total: 0,
      error: "请先在「设置 → 绑定管理 → 辅助 API」绑定可用的向量检索 API。",
    };
  }

  await hydrateStickerEmbeddings();
  const rawList = targetNames ?? collectAllStickerNames();
  const deduped = new Map<string, string>();
  for (const name of rawList) {
    const trimmed = name?.trim();
    if (!trimmed) continue;
    const norm = normalizeName(trimmed);
    if (!deduped.has(norm)) deduped.set(norm, trimmed);
  }

  const allUnique = [...deduped.values()];
  const missing = allUnique.filter((name) => !_vectorCache.has(makeKey(model, name)));
  const skipped = allUnique.length - missing.length;

  if (missing.length === 0) {
    options?.onProgress?.(0, 0);
    return { vectorized: 0, skipped, failed: 0, total: allUnique.length };
  }

  const vectors = await generateEmbeddingsBatch(missing, apiConfig, {
    batchSize: 32,
    signal: options?.signal,
    onProgress: options?.onProgress,
  });

  const now = Date.now();
  const rowsToSave: StickerEmbeddingRow[] = [];
  let failed = 0;

  for (let i = 0; i < missing.length; i++) {
    const vec = vectors[i];
    if (vec && vec.length > 0) {
      const name = missing[i];
      const key = makeKey(model, name);
      _vectorCache.set(key, vec);
      rowsToSave.push({ key, model, name, vector: vec, updatedAt: now });
    } else {
      failed += 1;
    }
  }

  if (rowsToSave.length > 0) {
    await stickerEmbeddingDb.embeddings.bulkPut(rowsToSave).catch((err) => {
      console.warn("[StickerEmbedding] bulkPut failed:", err);
    });
    announceUpdated();
  }

  return {
    vectorized: rowsToSave.length,
    skipped,
    failed,
    total: allUnique.length,
    ...(rowsToSave.length === 0 && failed > 0 ? { error: "向量接口调用失败，请检查向量 API 配置与网络。" } : {}),
  };
}

/** 新增/重命名表情包后在后台静默补算向量（未配置或关闭时直接跳过，不抛错）。 */
export function vectorizeStickerNamesInBackground(names: string[]): void {
  if (typeof window === "undefined" || names.length === 0) return;
  const cfg = loadStickerEmbeddingConfig();
  if (!cfg.enabled) return;
  const status = getStickerEmbeddingApiStatus();
  if (!status.configured) return;
  void vectorizeStickers(names).catch(() => undefined);
}

/** 统计表情包语义向量库（AiPhoneStickerEmbeddingDB）真实条目数与估算占用字节（与 Module Breakdown 同口径）。 */
export async function getStickerEmbeddingStorageStats(): Promise<{ count: number; bytes: number }> {
  if (typeof window === "undefined") return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  await stickerEmbeddingDb.embeddings
    .each((row) => {
      count += 1;
      bytes += estimateValueBytes(row.key) + estimateValueBytes(row);
    })
    .catch(() => undefined);
  return { count, bytes };
}

export async function clearStickerEmbeddings(): Promise<void> {
  _vectorCache.clear();
  _queryVectorCache.clear();
  _aiMatchCache.clear();
  await stickerEmbeddingDb.embeddings.clear().catch(() => undefined);
  announceUpdated();
}

// ── 查询向量获取（带 LRU 缓存 + 并发去重） ──

async function getQueryEmbedding(query: string): Promise<{ model: string; vector: number[] } | null> {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const apiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
  const model = apiConfig ? resolveEmbeddingModel(apiConfig) : null;
  if (!apiConfig || !model || !apiConfig.apiKey) return null;

  const key = makeKey(model, trimmed);
  // 若该查询词本身恰好就是已向量化的表情包名称，直接 0 成本命中本地缓存！
  const existingStickerVec = _vectorCache.get(key);
  if (existingStickerVec) return { model, vector: existingStickerVec };

  const cachedQueryVec = _queryVectorCache.get(key);
  if (cachedQueryVec) return { model, vector: cachedQueryVec };

  let promise = _inFlightQueries.get(key);
  if (!promise) {
    promise = generateEmbedding(trimmed, apiConfig).finally(() => {
      _inFlightQueries.delete(key);
    });
    _inFlightQueries.set(key, promise);
  }
  const vector = await promise;
  if (!vector || vector.length === 0) return null;

  if (_queryVectorCache.size >= QUERY_CACHE_LIMIT) {
    const oldest = _queryVectorCache.keys().next().value;
    if (oldest) _queryVectorCache.delete(oldest);
  }
  _queryVectorCache.set(key, vector);
  return { model, vector };
}

// ── 1. 用户输入联想：语义向量搜索 ──

export async function searchStickersByVector(
  query: string,
  candidateNames: string[],
  options?: { topK?: number; threshold?: number },
): Promise<Array<{ name: string; score: number }>> {
  const cfg = loadStickerEmbeddingConfig();
  if (!cfg.enabled) return [];
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 24 || candidateNames.length === 0) return [];

  const status = getStickerEmbeddingApiStatus();
  if (!status.configured || !status.model) return [];

  await hydrateStickerEmbeddings();

  // 先确认候选列表里至少有一个已向量化，没有就不要白白请求查询向量
  const indexedCandidates: Array<{ name: string; vector: number[] }> = [];
  const seen = new Set<string>();
  for (const name of candidateNames) {
    const norm = normalizeName(name);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const vec = _vectorCache.get(makeKey(status.model, name));
    if (vec) indexedCandidates.push({ name, vector: vec });
  }
  if (indexedCandidates.length === 0) return [];

  const queryRes = await getQueryEmbedding(trimmed);
  if (!queryRes || queryRes.model !== status.model) return [];

  const threshold = options?.threshold ?? cfg.suggestThreshold;
  const topK = options?.topK ?? 12;

  const scored: Array<{ name: string; score: number }> = [];
  for (const cand of indexedCandidates) {
    const score = cosineSimilarity(queryRes.vector, cand.vector);
    if (score >= threshold) {
      scored.push({ name: cand.name, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

// ── 2. 角色发送表情包兜底：语义匹配到最接近的自定义/内置表情包 ──

export async function findSemanticStickerForLabel(
  label: string,
  characterId?: string,
): Promise<SemanticStickerMatch | null> {
  const cfg = loadStickerEmbeddingConfig();
  if (!cfg.enabled) return null;
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > 24) return null;

  const status = getStickerEmbeddingApiStatus();
  if (!status.configured || !status.model) return null;

  const matchCacheKey = `${status.model}\0${characterId || ""}\0${normalizeName(trimmed)}`;
  if (_aiMatchCache.has(matchCacheKey)) {
    return _aiMatchCache.get(matchCacheKey) ?? null;
  }

  await hydrateStickerEmbeddings();

  const customList = characterId ? loadCustomStickers(characterId) : [];
  const builtinList = STICKER_PACKS.flatMap((pack) => pack.stickers);

  const hasAnyIndexed =
    customList.some((s) => _vectorCache.has(makeKey(status.model!, s.name)))
    || builtinList.some((s) => _vectorCache.has(makeKey(status.model!, s.name)));
  if (!hasAnyIndexed) return null;

  const queryRes = await getQueryEmbedding(trimmed);
  if (!queryRes || queryRes.model !== status.model) return null;

  let bestCustom: { sticker: StickerItem; score: number } | null = null;
  for (const sticker of customList) {
    const vec = _vectorCache.get(makeKey(status.model, sticker.name));
    if (!vec) continue;
    const score = cosineSimilarity(queryRes.vector, vec);
    if (!bestCustom || score > bestCustom.score) {
      bestCustom = { sticker, score };
    }
  }

  let bestBuiltin: { name: string; emoji: string; score: number } | null = null;
  for (const sticker of builtinList) {
    const vec = _vectorCache.get(makeKey(status.model, sticker.name));
    if (!vec) continue;
    const score = cosineSimilarity(queryRes.vector, vec);
    if (!bestBuiltin || score > bestBuiltin.score) {
      bestBuiltin = { name: sticker.name, emoji: sticker.emoji, score };
    }
  }

  const threshold = cfg.aiMatchThreshold;
  let winner: SemanticStickerMatch | null = null;

  // 自定义表情包与内置表情同时达标时，给自定义表情小幅优先权（+0.04）
  if (bestCustom && bestCustom.score >= threshold) {
    if (!bestBuiltin || bestCustom.score + 0.04 >= bestBuiltin.score) {
      winner = { type: "custom", sticker: bestCustom.sticker, score: bestCustom.score };
    } else {
      winner = { type: "builtin", name: bestBuiltin.name, emoji: bestBuiltin.emoji, score: bestBuiltin.score };
    }
  } else if (bestBuiltin && bestBuiltin.score >= threshold) {
    winner = { type: "builtin", name: bestBuiltin.name, emoji: bestBuiltin.emoji, score: bestBuiltin.score };
  }

  if (_aiMatchCache.size > 300) {
    const oldest = _aiMatchCache.keys().next().value;
    if (oldest) _aiMatchCache.delete(oldest);
  }
  _aiMatchCache.set(matchCacheKey, winner);
  return winner;
}
