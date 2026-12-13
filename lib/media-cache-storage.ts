import Dexie from "dexie";
import { sha256BlobHex } from "./sha256-stream";
import { compressRasterToWebp } from "./storage-compression";

// ── Database ─────────────────────────────────────

interface MediaCacheEntry {
    id: string;
    blob: Blob;
    mimeType: string;
    mediaCategory: "audio" | "image" | "video" | "file";
    createdAt: number;
    /** SHA-256 内容哈希，用于相同媒体自动去重 */
    contentHash?: string;
    /** 去重复用计数：> 1 时单处删除仅递减计数，避免误删其他位置的同图 */
    refCount?: number;
}

class MediaCacheDatabase extends Dexie {
    entries!: Dexie.Table<MediaCacheEntry, string>;

    constructor() {
        super("AiPhoneMediaCacheDB");
        this.version(1).stores({
            entries: "id, createdAt",
        });
        this.version(2).stores({
            entries: "id, createdAt, contentHash",
        });
    }
}

let db: MediaCacheDatabase | null = null;

function getDb(): MediaCacheDatabase {
    if (!db) db = new MediaCacheDatabase();
    return db;
}

// ── MIME Sniffing ────────────────────────────────

const MAGIC_SIGNATURES: Array<{ prefix: string; mime: string; category: MediaCacheEntry["mediaCategory"] }> = [
    // Images
    { prefix: "iVBORw0KGgo", mime: "image/png", category: "image" },
    { prefix: "/9j/", mime: "image/jpeg", category: "image" },
    { prefix: "R0lGOD", mime: "image/gif", category: "image" },
    { prefix: "UklGRg", mime: "image/webp", category: "image" },
    // Audio
    { prefix: "SUQz", mime: "audio/mpeg", category: "audio" },
    { prefix: "//u", mime: "audio/mpeg", category: "audio" },
    { prefix: "T2dnUw", mime: "audio/ogg", category: "audio" },
    { prefix: "ZkxhQw", mime: "audio/flac", category: "audio" },
    // Video
    { prefix: "AAAAIG", mime: "video/mp4", category: "video" },
    { prefix: "AAAAHG", mime: "video/mp4", category: "video" },
    { prefix: "GkXfo", mime: "video/webm", category: "video" },
    // Documents
    { prefix: "JVBERi", mime: "application/pdf", category: "file" },
];

function sniffBase64(b64: string): { mime: string; category: MediaCacheEntry["mediaCategory"] } {
    for (const sig of MAGIC_SIGNATURES) {
        if (b64.startsWith(sig.prefix)) return { mime: sig.mime, category: sig.category };
    }
    return { mime: "application/octet-stream", category: "file" };
}

// WAV shares UklGR prefix with WebP — disambiguate by checking bytes 8-11 for "WAVE"
function refineWavOrWebp(b64: string): { mime: string; category: MediaCacheEntry["mediaCategory"] } | null {
    if (!b64.startsWith("UklGR")) return null;
    try {
        const raw = atob(b64.slice(0, 24));
        if (raw.length >= 12 && raw.slice(8, 12) === "WAVE") {
            return { mime: "audio/wav", category: "audio" };
        }
    } catch { /* ignore */ }
    return null;
}

export function detectMediaType(b64: string, declaredMime?: string): { mime: string; category: MediaCacheEntry["mediaCategory"] } {
    if (declaredMime && declaredMime !== "application/octet-stream") {
        const category: MediaCacheEntry["mediaCategory"] =
            declaredMime.startsWith("image/") ? "image" :
            declaredMime.startsWith("audio/") ? "audio" :
            declaredMime.startsWith("video/") ? "video" : "file";
        return { mime: declaredMime, category };
    }
    const wavCheck = refineWavOrWebp(b64);
    if (wavCheck) return wavCheck;
    return sniffBase64(b64);
}

// ── Store & Retrieve ─────────────────────────────

export const MEDIA_STORE_PROTOCOL = "media-store://";

function generateId(): string {
    return `mc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export async function storeMediaBlob(
    blob: Blob,
    mimeType: string,
    category: MediaCacheEntry["mediaCategory"],
    options?: { skipCompress?: boolean; skipDedupe?: boolean },
): Promise<string> {
    let finalBlob = blob;
    let finalMime = mimeType || blob.type || "application/octet-stream";

    // 静态图片入库自动转 WebP 瘦身（GIF/SVG/APNG/动画 WebP 原样保留）
    if (category === "image" && !options?.skipCompress && finalBlob.size > 0) {
        const typedBlob = finalBlob.type ? finalBlob : finalBlob.slice(0, finalBlob.size, finalMime);
        const optimized = await compressRasterToWebp(typedBlob, { profile: "content" }).catch(() => null);
        if (optimized?.changed && optimized.blob.size > 0) {
            finalBlob = optimized.blob;
            finalMime = optimized.blob.type || finalMime;
        }
    }

    // 基于 SHA-256 的内容哈希去重（仅对非空媒体启用）
    let contentHash: string | undefined;
    if (!options?.skipDedupe && finalBlob.size > 0) {
        try {
            contentHash = await sha256BlobHex(finalBlob);
            const existing = await getDb().entries
                .where("contentHash")
                .equals(contentHash)
                .filter((row) => row.mediaCategory === category && row.blob?.size === finalBlob.size)
                .first();
            if (existing) {
                await getDb().entries.update(existing.id, {
                    refCount: (existing.refCount ?? 1) + 1,
                }).catch(() => undefined);
                return `${MEDIA_STORE_PROTOCOL}${existing.id}`;
            }
        } catch {
            // 索引不可用或哈希失败时安全回退为常规写入
        }
    }

    const id = generateId();
    await getDb().entries.put({
        id,
        blob: finalBlob,
        mimeType: finalMime,
        mediaCategory: category,
        createdAt: Date.now(),
        ...(contentHash ? { contentHash, refCount: 1 } : {}),
    });
    return `${MEDIA_STORE_PROTOCOL}${id}`;
}

export async function storeMediaBase64(b64: string, declaredMime?: string): Promise<{ ref: string; category: MediaCacheEntry["mediaCategory"]; mime: string }> {
    const { mime, category } = detectMediaType(b64, declaredMime);
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime });
    const ref = await storeMediaBlob(blob, mime, category);
    const stored = await loadMediaBlob(ref).catch(() => null);
    return { ref, category, mime: stored?.mimeType || mime };
}

export async function loadMediaBlob(ref: string): Promise<{ blob: Blob; mimeType: string; category: MediaCacheEntry["mediaCategory"] } | null> {
    const id = ref.startsWith(MEDIA_STORE_PROTOCOL) ? ref.slice(MEDIA_STORE_PROTOCOL.length) : ref;
    const entry = await getDb().entries.get(id);
    if (!entry) return null;
    return { blob: entry.blob, mimeType: entry.mimeType, category: entry.mediaCategory };
}

export async function deleteMediaRef(ref: string | undefined): Promise<void> {
    if (!ref || !ref.startsWith(MEDIA_STORE_PROTOCOL)) return;
    if ((await import("./generated-image-products")).imageProductUsesMedia(ref)) return;
    if (await (await import("./favorites-storage")).favoriteUsesMedia(ref)) return;
    const id = ref.slice(MEDIA_STORE_PROTOCOL.length);
    const existing = await getDb().entries.get(id).catch(() => undefined);
    if (existing && (existing.refCount ?? 1) > 1) {
        await getDb().entries.update(id, { refCount: (existing.refCount ?? 1) - 1 }).catch(() => undefined);
        return;
    }
    await getDb().entries.delete(id);
}

/**
 * 存量媒体库图片原地瘦身（不删记录、不改 ID）：
 * 将尚未压缩的静态图片转为 WebP 并补齐 contentHash，供后续入库去重。
 */
export async function optimizeExistingMediaCacheImages(
    onProgress?: (done: number, total: number) => void,
): Promise<{ compressedCount: number; hashedCount: number; freedBytes: number }> {
    const summaries = await listMediaCacheSummaries();
    const imageIds = summaries.filter((item) => item.category === "image" && item.bytes > 0).map((item) => item.id);
    let compressedCount = 0;
    let hashedCount = 0;
    let freedBytes = 0;
    let done = 0;

    for (const id of imageIds) {
        done += 1;
        onProgress?.(done, imageIds.length);
        try {
            const entry = await getDb().entries.get(id);
            if (!entry || entry.mediaCategory !== "image" || !entry.blob?.size) continue;
            const beforeSize = entry.blob.size;
            const sourceMime = entry.mimeType || entry.blob.type || "image/png";
            const typedBlob = entry.blob.type ? entry.blob : entry.blob.slice(0, entry.blob.size, sourceMime);
            const optimized = await compressRasterToWebp(typedBlob, { profile: "content" }).catch(() => null);
            const nextBlob = optimized?.changed && optimized.blob.size > 0 ? optimized.blob : entry.blob;
            const nextMime = optimized?.changed && optimized.blob.type ? optimized.blob.type : sourceMime;
            const needsHash = !entry.contentHash || Boolean(optimized?.changed);
            if (!optimized?.changed && !needsHash) continue;

            const contentHash = needsHash ? await sha256BlobHex(nextBlob).catch(() => entry.contentHash) : entry.contentHash;
            await getDb().entries.put({
                ...entry,
                blob: nextBlob,
                mimeType: nextMime,
                ...(contentHash ? { contentHash } : {}),
            });
            if (optimized?.changed) {
                compressedCount += 1;
                freedBytes += Math.max(0, beforeSize - nextBlob.size);
            } else if (contentHash && !entry.contentHash) {
                hashedCount += 1;
            }
        } catch {
            // 单条损坏跳过，不中断整批
        }
        if (done % 4 === 0) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
    }

    return { compressedCount, hashedCount, freedBytes };
}

export async function loadMediaObjectUrl(ref: string): Promise<string | null> {
    const result = await loadMediaBlob(ref);
    if (!result?.blob.size) return null;
    return URL.createObjectURL(result.blob);
}

export function isMediaStoreRef(url: string): boolean {
    return url.startsWith(MEDIA_STORE_PROTOCOL);
}

export type MediaCacheSummary = {
    id: string;
    bytes: number;
    category: MediaCacheEntry["mediaCategory"];
    createdAt: number;
};

/** 逐条流式读取 id/大小/类别——blob.size 只读元数据，不会把媒体内容载入内存。 */
export async function listMediaCacheSummaries(): Promise<MediaCacheSummary[]> {
    const out: MediaCacheSummary[] = [];
    await getDb().entries.each((entry) => {
        out.push({
            id: entry.id,
            bytes: entry.blob?.size ?? 0,
            category: entry.mediaCategory,
            createdAt: entry.createdAt,
        });
    });
    return out;
}

// ── Bulk detection in JSON text ──────────────────

const B64_BLOCK_RE = /(?:data:([^;]+);base64,)?([A-Za-z0-9+/]{200,}={0,2})/g;

export function extractBase64Blocks(text: string): Array<{ fullMatch: string; declaredMime?: string; b64: string; start: number }> {
    const results: Array<{ fullMatch: string; declaredMime?: string; b64: string; start: number }> = [];
    let match: RegExpExecArray | null;
    B64_BLOCK_RE.lastIndex = 0;
    while ((match = B64_BLOCK_RE.exec(text)) !== null) {
        results.push({
            fullMatch: match[0],
            declaredMime: match[1] || undefined,
            b64: match[2],
            start: match.index,
        });
    }
    return results;
}
