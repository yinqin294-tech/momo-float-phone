// lib/kv-db.ts
// Generic IndexedDB-backed key-value store with synchronous in-memory cache.
// Replaces all localStorage usage to avoid the ~5-10MB quota limit.

import Dexie from "dexie";
import {
    decodeKvRecordValue,
    encodeKvEntry,
    estimateKvEntryDiskBytes,
    KV_GZIP_MIN_BYTES,
    supportsNativeGzip,
    type KvStoredEntry,
} from "./storage-compression";

class KvDatabase extends Dexie {
    entries!: Dexie.Table<KvStoredEntry, string>;
    constructor() {
        super("AiPhoneKvDB");
        this.version(1).stores({ entries: "key" });
    }
}

const kvDb = new KvDatabase();

// ── In-memory cache ──
const _cache = new Map<string, string>();
// 每个 key 的写操作版本号：防止异步 gzip 压缩完成后，旧写入反超新写入或复活已删除键。
const _writeSeq = new Map<string, number>();
const _persistedUpdateChains = new Map<string, Promise<void>>();
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;
let _hydrateError: unknown = null;

function bumpWriteSeq(key: string): number {
    const next = (_writeSeq.get(key) ?? 0) + 1;
    _writeSeq.set(key, next);
    return next;
}

// ── Migration registry ──
const _fixedKeys: string[] = [];
const _dynamicPrefixes: string[] = [];

export function registerKvMigration(lsKey: string): void {
    _fixedKeys.push(lsKey);
    // If hydration already ran, this module was imported late (e.g. a lazily
    // loaded app). Migrate its key now so its localStorage data isn't stranded
    // forever — hydrateKvDb only migrates keys registered before it ran.
    if (_hydrated) migrateLegacyKey(lsKey);
}

export function registerDynamicPrefix(prefix: string): void {
    _dynamicPrefixes.push(prefix);
    if (_hydrated) migrateLegacyPrefix(prefix);
}

// Migrate a single legacy localStorage key into the cache + IDB, then drop it
// from localStorage. Used by both initial hydration and late registration.
function migrateLegacyKey(lsKey: string): void {
    if (typeof window === "undefined") return;
    const raw = localStorage.getItem(lsKey);
    if (raw === null) return;
    if (_cache.get(lsKey) !== raw) {
        _cache.set(lsKey, raw);
        const seq = bumpWriteSeq(lsKey);
        encodeKvEntry(lsKey, raw).then((entry) => {
            if (_writeSeq.get(lsKey) !== seq) return;
            return kvDb.entries.put(entry);
        }).catch(() => {});
    }
    localStorage.removeItem(lsKey);
}

function migrateLegacyPrefix(prefix: string): void {
    if (typeof window === "undefined") return;
    const matched: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) matched.push(k);
    }
    for (const k of matched) migrateLegacyKey(k);
}

function matchesDynamicPrefix(key: string): boolean {
    return _dynamicPrefixes.some(prefix => key.startsWith(prefix));
}

function isManagedLegacyKey(key: string): boolean {
    return _fixedKeys.includes(key) || matchesDynamicPrefix(key);
}

function removeLegacyLocalStorageKey(key: string): void {
    if (typeof window === "undefined") return;
    try {
        localStorage.removeItem(key);
    } catch {
        // Ignore localStorage cleanup failures; IndexedDB remains the source of truth.
    }
}

function removeLegacyLocalStorageKeyIfValue(key: string, value: string): void {
    if (typeof window === "undefined") return;
    try {
        if (localStorage.getItem(key) === value) localStorage.removeItem(key);
    } catch {
        // Ignore localStorage cleanup failures; IndexedDB remains the source of truth.
    }
}

// localStorage 配额只有 ~5MB,超过这个量级的 value(如自定义APP的整批
// 音频/封面 dataURL)镜像必失败,setItem 前还得整份拷贝一次内存——直接跳过。
const LOCAL_STORAGE_MIRROR_MAX_LENGTH = 400_000;

function writeFallbackLocalStorage(key: string, value: string): void {
    if (typeof window === "undefined" || !isManagedLegacyKey(key)) return;
    if (value.length > LOCAL_STORAGE_MIRROR_MAX_LENGTH) return;
    try {
        localStorage.setItem(key, value);
    } catch {
        // Ignore fallback persistence failures; in-memory cache is already updated.
    }
}

function isAbortLikeError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const maybe = err as { name?: string; message?: string; inner?: unknown };
    return (
        maybe.name === "AbortError"
        || maybe.message?.includes("transaction was aborted") === true
        || isAbortLikeError(maybe.inner)
    );
}

// ── Hydration (call once at app startup) ──
// 语义与 chat-storage 对齐：成功才置 _hydrated，失败清掉在途 promise 允许下次重试。
// 此前失败也置 _hydrated=true：IndexedDB 一次临时读不出来，缓存就是空的，kvGet
// 全部返回 null，「读取失败」和「本来就没有」无法区分——下一次任何整包
// 读改写（如线下记录追加）都会拿空数据把 IndexedDB 里的真实历史覆盖掉。
export function hydrateKvDb(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = (async () => {
        // Load existing IDB data into cache (transparently gunzip compressed entries)
        const all = await kvDb.entries.toArray();
        for (const row of all) {
            if (_cache.has(row.key)) continue;
            try {
                const decoded = await decodeKvRecordValue(row);
                if (decoded !== null) _cache.set(row.key, decoded);
            } catch (err) {
                console.warn("[KvDB] failed to decode entry:", row.key, err);
            }
        }

        // Migrate from localStorage
        const batch: KvStoredEntry[] = [];
        const removeKeys = new Set<string>();

        // Fixed keys
        for (const lsKey of _fixedKeys) {
            const raw = localStorage.getItem(lsKey);
            if (raw === null) continue;
            if (_cache.get(lsKey) !== raw) {
                batch.push(await encodeKvEntry(lsKey, raw));
                _cache.set(lsKey, raw);
            }
            removeKeys.add(lsKey);
        }

        // Dynamic prefix keys
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || !matchesDynamicPrefix(k)) continue;
            const raw = localStorage.getItem(k);
            if (raw !== null) {
                if (_cache.get(k) !== raw) {
                    batch.push(await encodeKvEntry(k, raw));
                    _cache.set(k, raw);
                }
                removeKeys.add(k);
            }
        }

        if (batch.length > 0) await kvDb.entries.bulkPut(batch);
        for (const k of removeKeys) localStorage.removeItem(k);
    })().then(() => {
        _hydrated = true;
        _hydrateError = null;
        _hydratePromise = null;
    }).catch(err => {
        // 不向上抛：既有调用方大多不接 catch。失败状态通过 isKvHydrated() /
        // getKvHydrationError() 暴露，入口（MainApp）负责拦住用户并提供重试。
        console.warn("[KvDB] hydration failed, will retry on next call:", err);
        _hydrateError = err;
        _hydratePromise = null;
    });
    return _hydratePromise;
}

/** 最近一次水合失败的错误（成功后清空）。配合 isKvHydrated() 判断失败态。 */
export function getKvHydrationError(): unknown {
    return _hydrateError;
}

// ── Synchronous read (IndexedDB-backed in-memory cache only) ──
/** kv 是否已从 IndexedDB 水合完成。孤儿素材清理等「以 kv 内容为安全依据」的
 *  流程必须先确认此状态：未水合时 kvEntries() 是空的，扫不到引用会导致误删。 */
export function isKvHydrated(): boolean {
    return _hydrated;
}

export function kvGet(key: string): string | null {
    const cached = _cache.get(key);
    if (cached !== undefined) return cached;
    return null;
}

// ── Write: update cache + fire-and-forget to IDB (large values auto-gzipped) ──
export function kvSet(key: string, value: string): void {
    _cache.set(key, value);
    const seq = bumpWriteSeq(key);
    if (isManagedLegacyKey(key)) writeFallbackLocalStorage(key, value);
    encodeKvEntry(key, value).then((entry) => {
        if (_writeSeq.get(key) !== seq) return;
        return kvDb.entries.put(entry).then(() => {
            if (_writeSeq.get(key) === seq && isManagedLegacyKey(key)) {
                removeLegacyLocalStorageKeyIfValue(key, value);
            }
        });
    }).catch(err => {
        if (_writeSeq.get(key) === seq) writeFallbackLocalStorage(key, value);
        if (!isAbortLikeError(err)) {
            console.warn("[KvDB] put failed:", key, err);
        }
    });
}

export async function kvSetAsync(key: string, value: string): Promise<void> {
    _cache.set(key, value);
    const seq = bumpWriteSeq(key);
    if (isManagedLegacyKey(key)) writeFallbackLocalStorage(key, value);
    try {
        const entry = await encodeKvEntry(key, value);
        if (_writeSeq.get(key) !== seq) return;
        await kvDb.entries.put(entry);
        if (_writeSeq.get(key) === seq && isManagedLegacyKey(key)) {
            removeLegacyLocalStorageKeyIfValue(key, value);
        }
    } catch (err) {
        if (_writeSeq.get(key) === seq) writeFallbackLocalStorage(key, value);
        if (!isAbortLikeError(err)) {
            console.warn("[KvDB] put failed:", key, err);
        }
        throw err;
    }
}

// ── Delete ──
export function kvRemove(key: string): void {
    _cache.delete(key);
    const seq = bumpWriteSeq(key);
    if (isManagedLegacyKey(key)) removeLegacyLocalStorageKey(key);
    kvDb.entries.delete(key).catch(err => {
        if (_writeSeq.get(key) === seq) {
            console.warn("[KvDB] delete failed:", key, err);
        }
    });
}

// ── Iterate keys with a prefix (for dynamic keys) ──
export function kvKeysWithPrefix(prefix: string): string[] {
    const result: string[] = [];
    for (const k of _cache.keys()) {
        if (k.startsWith(prefix)) result.push(k);
    }
    return result;
}

export function kvEntries(): Array<{ key: string; value: string }> {
    return Array.from(_cache.entries()).map(([key, value]) => ({ key, value }));
}

/**
 * 统计指定键列表在 IndexedDB 中的真实落盘字节数（不解压 gzip 条目）。
 * 尚未异步落盘的新增/修改键以内存缓存估算值兜底，确保与 Module Breakdown 统计口径一致。
 */
export async function kvEstimateDiskBytesByKeys(keys: string[]): Promise<Map<string, number>> {
    const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
    const result = new Map<string, number>();
    if (uniqueKeys.length === 0 || typeof window === "undefined") return result;
    try {
        const rows = await kvDb.entries.bulkGet(uniqueKeys);
        for (let i = 0; i < uniqueKeys.length; i += 1) {
            const key = uniqueKeys[i];
            const row = rows[i];
            if (row) {
                result.set(key, estimateKvEntryDiskBytes(row));
            } else {
                const cached = _cache.get(key);
                if (cached !== undefined) {
                    result.set(key, estimateKvEntryDiskBytes({ key, value: cached }));
                }
            }
        }
    } catch {
        for (const key of uniqueKeys) {
            const cached = _cache.get(key);
            if (cached !== undefined) {
                result.set(key, estimateKvEntryDiskBytes({ key, value: cached }));
            }
        }
    }
    return result;
}

/**
 * 统计指定前缀下全部 KV 键在 IndexedDB 中的真实落盘字节数（不解压 gzip 条目）。
 */
export async function kvEstimatePrefixDiskBytes(prefix: string): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (!prefix || typeof window === "undefined") return result;
    try {
        const rows = await kvDb.entries.where("key").startsWith(prefix).toArray();
        for (const row of rows) {
            result.set(row.key, estimateKvEntryDiskBytes(row));
        }
    } catch {
        // IndexedDB 不可用时退回内存缓存估算
    }
    for (const [key, value] of _cache.entries()) {
        if (key.startsWith(prefix) && !result.has(key)) {
            result.set(key, estimateKvEntryDiskBytes({ key, value }));
        }
    }
    return result;
}

// 后台手记调度需跨标签页检查已保存的内容和抢占任务。
export async function kvReadPersisted(key: string): Promise<string | null> {
    const raw = await kvDb.entries.get(key);
    return decodeKvRecordValue(raw);
}

export async function kvDeletePersisted(key: string): Promise<void> {
    bumpWriteSeq(key);
    await kvDb.entries.delete(key);
    _cache.delete(key);
    if (isManagedLegacyKey(key)) removeLegacyLocalStorageKey(key);
}

export async function kvClaim(key: string): Promise<boolean> {
    return kvDb.transaction("rw", kvDb.entries, async () => {
        if (await kvDb.entries.get(key)) return false;
        await kvDb.entries.add({ key, value: "1" });
        return true;
    });
}

export async function kvRemoveClaims(prefix: string): Promise<void> {
    await kvDb.entries.where("key").startsWith(prefix).delete();
}

function enqueuePersistedUpdate(key: string, task: () => Promise<void>): Promise<void> {
    const prev = _persistedUpdateChains.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tracked = next.finally(() => {
        if (_persistedUpdateChains.get(key) === tracked) {
            _persistedUpdateChains.delete(key);
        }
    });
    _persistedUpdateChains.set(key, tracked);
    return next;
}

export async function kvUpdatePersisted(key: string, update: (value: string | null) => string): Promise<void> {
    return enqueuePersistedUpdate(key, async () => {
        const raw = await kvDb.entries.get(key);
        const currentValue = (await decodeKvRecordValue(raw)) ?? _cache.get(key) ?? null;
        const nextValue = update(currentValue);
        const encoded = await encodeKvEntry(key, nextValue);
        const seq = bumpWriteSeq(key);
        await kvDb.entries.put(encoded);
        if (_writeSeq.get(key) === seq) {
            _cache.set(key, nextValue);
        }
    });
}

export async function kvUpdatePersistedEntries(updates: Record<string, (value: string | null) => string>): Promise<void> {
    const keys = Object.keys(updates);
    if (keys.length === 0) return;
    const rawRows = await kvDb.entries.bulkGet(keys);
    const decodedValues: Array<{ key: string; nextValue: string; encoded: KvStoredEntry; seq: number }> = [];
    for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const currentValue = (await decodeKvRecordValue(rawRows[i])) ?? _cache.get(key) ?? null;
        const nextValue = updates[key](currentValue);
        const encoded = await encodeKvEntry(key, nextValue);
        const seq = bumpWriteSeq(key);
        decodedValues.push({ key, nextValue, encoded, seq });
    }
    await kvDb.entries.bulkPut(decodedValues.map(item => item.encoded));
    for (const item of decodedValues) {
        if (_writeSeq.get(item.key) === item.seq) {
            _cache.set(item.key, item.nextValue);
        }
    }
}

/**
 * 存量 KV 记录无损压缩：把仍以明文 string 存盘的大文本/JSON 记录转为 gzip 落盘。
 * 内存缓存与明文语义保持 100% 不变，仅减小 IndexedDB 磁盘占用。
 */
export async function compressExistingKvEntries(
    onProgress?: (done: number, total: number) => void,
    options?: { minBytes?: number; maxKeepRatio?: number },
): Promise<{ compressedCount: number; freedBytes: number }> {
    if (typeof window === "undefined" || !supportsNativeGzip()) {
        return { compressedCount: 0, freedBytes: 0 };
    }
    const minBytes = options?.minBytes ?? KV_GZIP_MIN_BYTES;
    const all = await kvDb.entries.toArray();
    const candidates = all.filter(
        (row): row is { key: string; value: string } =>
            typeof row.value === "string" && row.value.length >= Math.floor(minBytes / 3),
    );
    let compressedCount = 0;
    let freedBytes = 0;
    let done = 0;

    for (const row of candidates) {
        done += 1;
        onProgress?.(done, candidates.length);
        // 如果压缩期间该键刚被业务代码改写过，则以最新内存值为准，绝不用旧值覆写！
        const liveValue = _cache.get(row.key) ?? row.value;
        const seqBefore = _writeSeq.get(row.key) ?? 0;
        const beforeBytes = estimateKvEntryDiskBytes({ key: row.key, value: liveValue });
        const encoded = await encodeKvEntry(row.key, liveValue, options);
        if (encoded.encoding !== "gzip") continue;
        const afterBytes = estimateKvEntryDiskBytes(encoded);
        if (afterBytes >= beforeBytes) continue;
        // 再次确认期间没有并发新写入
        if ((_writeSeq.get(row.key) ?? 0) !== seqBefore) continue;
        await kvDb.entries.put(encoded);
        compressedCount += 1;
        freedBytes += Math.max(0, beforeBytes - afterBytes);
        if (done % 10 === 0) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    }
    return { compressedCount, freedBytes };
}
