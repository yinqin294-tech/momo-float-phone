"use client";

/**
 * 通用本地存储压缩工具（纯浏览器原生 API，零外部依赖）：
 * 1. 文本/JSON 无损 gzip 透明压缩（CompressionStream / DecompressionStream）
 * 2. 静态图片智能转 WebP（自动跳过 GIF / SVG / APNG / 动画 WebP，保证不负优化）
 * 3. 分块 Base64 ↔ Blob 转换（避免移动端峰值 OOM）
 */

// ── 1. KV 无损 gzip 编解码 ──────────────────────────────────────

export const KV_GZIP_MIN_BYTES = 8 * 1024;
const KV_GZIP_MAX_KEEP_RATIO = 0.92;

export type KvStoredEntry =
  | { key: string; value: string; encoding?: undefined }
  | { key: string; value: Uint8Array; encoding: "gzip" };

const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const textDecoder = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;

export function supportsNativeGzip(): boolean {
  return typeof CompressionStream !== "undefined"
    && typeof DecompressionStream !== "undefined"
    && textEncoder !== null
    && textDecoder !== null;
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export type KvGzipOptions = {
  minBytes?: number;
  maxKeepRatio?: number;
};

export async function gzipString(text: string, options?: KvGzipOptions): Promise<Uint8Array | null> {
  if (!supportsNativeGzip() || !textEncoder) return null;
  try {
    const minBytes = options?.minBytes ?? KV_GZIP_MIN_BYTES;
    const maxKeepRatio = options?.maxKeepRatio ?? KV_GZIP_MAX_KEEP_RATIO;
    const rawBytes = textEncoder.encode(text);
    if (rawBytes.byteLength < minBytes) return null;
    const cs = new CompressionStream("gzip");
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(rawBytes as unknown as BufferSource).then(() => writer.close());
    const [compressed] = await Promise.all([readAllBytes(cs.readable), writePromise]);
    if (compressed.byteLength >= rawBytes.byteLength * maxKeepRatio) {
      return null;
    }
    return compressed;
  } catch {
    return null;
  }
}

export async function gunzipToString(data: Uint8Array | ArrayBuffer | Blob): Promise<string> {
  if (typeof DecompressionStream === "undefined" || !textDecoder) {
    throw new Error("当前浏览器不支持 gzip 解压");
  }
  let bytes: Uint8Array;
  if (data instanceof Uint8Array) {
    bytes = data;
  } else if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else if (typeof Blob !== "undefined" && data instanceof Blob) {
    bytes = new Uint8Array(await data.arrayBuffer());
  } else {
    throw new Error("不支持的压缩数据格式");
  }
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(bytes as unknown as BufferSource).then(() => writer.close());
  const [decompressed] = await Promise.all([readAllBytes(ds.readable), writePromise]);
  return textDecoder.decode(decompressed);
}

/** 将一条 KV 明文编码为适合落盘的记录：大文本自动 gzip，小文本或压缩收益低则保留明文。 */
export async function encodeKvEntry(key: string, value: string, options?: KvGzipOptions): Promise<KvStoredEntry> {
  const minBytes = options?.minBytes ?? KV_GZIP_MIN_BYTES;
  if (value.length >= Math.floor(minBytes / 3) && supportsNativeGzip()) {
    const compressed = await gzipString(value, options);
    if (compressed) {
      return { key, value: compressed, encoding: "gzip" };
    }
  }
  return { key, value };
}

/** 将落盘的 KV 记录解码回明文字符串；100% 兼容旧版纯 string 记录。 */
export async function decodeKvRecordValue(record: unknown): Promise<string | null> {
  if (!record || typeof record !== "object") return null;
  const entry = record as { value?: unknown; encoding?: unknown };
  if (typeof entry.value === "string") return entry.value;
  if (
    entry.encoding === "gzip"
    && (
      entry.value instanceof Uint8Array
      || entry.value instanceof ArrayBuffer
      || (typeof Blob !== "undefined" && entry.value instanceof Blob)
    )
  ) {
    return gunzipToString(entry.value);
  }
  return null;
}

/** 估算一条已落盘 KV 记录在 IndexedDB 中的实际字节数（不解压）。 */
export function estimateKvEntryDiskBytes(record: unknown): number {
  if (!record || typeof record !== "object") return 0;
  const entry = record as { key?: unknown; value?: unknown };
  const keyBytes = typeof entry.key === "string" ? entry.key.length : 0;
  const val = entry.value;
  if (typeof val === "string") {
    let bytes = 0;
    for (let i = 0; i < val.length; i += 1) {
      const code = val.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff) { bytes += 4; i += 1; }
      else bytes += 3;
    }
    return keyBytes + bytes;
  }
  if (val instanceof Uint8Array || ArrayBuffer.isView(val)) return keyBytes + val.byteLength;
  if (val instanceof ArrayBuffer) return keyBytes + val.byteLength;
  if (typeof Blob !== "undefined" && val instanceof Blob) return keyBytes + val.size;
  return keyBytes;
}

// ── 2. 分块 Base64 ↔ Blob 转换 ──────────────────────────────────

export function dataUrlToBlobChunked(dataUrl: string, fallbackMime = "application/octet-stream"): Blob {
  const match = /^data:([^;,]*)(;base64)?,(.*)$/i.exec(dataUrl);
  if (!match) {
    return new Blob([dataUrl], { type: fallbackMime });
  }
  const mimeType = match[1] || fallbackMime;
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? "";
  if (!isBase64) {
    try {
      return new Blob([decodeURIComponent(payload)], { type: mimeType });
    } catch {
      return new Blob([payload], { type: mimeType });
    }
  }
  const clean = payload.replace(/\s+/g, "");
  const parts: BlobPart[] = [];
  const chunkChars = 256 * 1024; // 4 的倍数
  for (let offset = 0; offset < clean.length; offset += chunkChars) {
    const binary = atob(clean.slice(offset, offset + chunkChars));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    parts.push(bytes as unknown as BlobPart);
  }
  return new Blob(parts, { type: mimeType });
}

export function blobToDataUrlSafe(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("无法读取二进制数据"));
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(blob);
  });
}

// ── 3. 静态图片智能转 WebP（保护动图与矢量图） ──────────────────

export type ImageCompressProfile = "icon" | "content" | "wallpaper";

const IMAGE_PROFILES: Record<ImageCompressProfile, { maxSide: number; quality: number; targetMaxBytes: number }> = {
  icon: { maxSide: 768, quality: 0.84, targetMaxBytes: 300 * 1024 },
  content: { maxSide: 1440, quality: 0.82, targetMaxBytes: 600 * 1024 },
  wallpaper: { maxSide: 1920, quality: 0.85, targetMaxBytes: 1200 * 1024 },
};

let _webpEncodeSupported: boolean | null = null;

function canEncodeWebp(): boolean {
  if (_webpEncodeSupported !== null) return _webpEncodeSupported;
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 2;
    canvas.height = 2;
    const url = canvas.toDataURL("image/webp");
    _webpEncodeSupported = url.startsWith("data:image/webp");
  } catch {
    _webpEncodeSupported = false;
  }
  return _webpEncodeSupported;
}

function indexOfAscii(haystack: Uint8Array, needle: string): number {
  const nLen = needle.length;
  outer: for (let i = 0; i <= haystack.length - nLen; i += 1) {
    for (let j = 0; j < nLen; j += 1) {
      if (haystack[i + j] !== needle.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

/** 嗅探二进制头，识别 APNG / 动画 WebP / GIF，避免 canvas 重编码把动图拍平成静帧。 */
export async function isAnimatedImageBinary(blob: Blob): Promise<boolean> {
  const mime = (blob.type || "").toLowerCase();
  if (mime === "image/gif") return true;
  if (!blob.size) return false;

  try {
    const headSize = Math.min(blob.size, 8192);
    const bytes = new Uint8Array(await blob.slice(0, headSize).arrayBuffer());

    // GIF header: GIF87a / GIF89a
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
      return true;
    }

    // PNG signature: 89 50 4E 47 0D 0A 1A 0A -> 检查是否包含 acTL chunk (APNG)
    if (
      bytes.length >= 8
      && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    ) {
      const idatPos = indexOfAscii(bytes, "IDAT");
      const actlPos = indexOfAscii(bytes, "acTL");
      if (actlPos !== -1 && (idatPos === -1 || actlPos < idatPos)) {
        return true;
      }
      return false;
    }

    // WebP header: RIFF....WEBP -> VP8X 标志位 0x02 或含 ANIM chunk
    if (
      bytes.length >= 30
      && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
      && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      if (bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58) {
        // VP8X flags byte at offset 20, bit 1 (0x02) = Animation
        if ((bytes[20] & 0x02) !== 0) return true;
      }
      if (indexOfAscii(bytes.subarray(0, Math.min(bytes.length, 256)), "ANIM") !== -1) {
        return true;
      }
    }
  } catch {
    // 嗅探失败时不冒进，按静态图逻辑受尺寸收益保护
  }
  return false;
}

function decodeImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("图片解码失败"));
    };
    img.src = url;
  });
}

function encodeCanvasBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

export type CompressImageOptions = {
  profile?: ImageCompressProfile;
  maxSide?: number;
  quality?: number;
  targetMaxBytes?: number;
  /** 最少节省比例才替换（例如 0.04 表示至少小 4%），原图超分辨率上限时不受此限 */
  minSavingsRatio?: number;
};

/**
 * 将静态光栅图智能压缩为 WebP（透明通道保留，不破坏 GIF/SVG/APNG/动画 WebP）。
 * 返回 `{ blob, changed }`；若原图已足够小或压缩无收益，原样返回原 blob（`changed: false`）。
 */
export async function compressRasterToWebp(
  blob: Blob,
  options: CompressImageOptions = {},
): Promise<{ blob: Blob; changed: boolean }> {
  if (typeof document === "undefined" || !blob || blob.size === 0) {
    return { blob, changed: false };
  }
  const sourceMime = (blob.type || "").toLowerCase();
  if (!sourceMime.startsWith("image/")) return { blob, changed: false };
  if (sourceMime === "image/gif" || sourceMime === "image/svg+xml" || sourceMime === "image/x-icon") {
    return { blob, changed: false };
  }
  // 极小的静态图（< 12KB）且已是 webp/jpeg 无需折腾
  if (blob.size < 12 * 1024 && (sourceMime === "image/webp" || sourceMime === "image/jpeg")) {
    return { blob, changed: false };
  }
  if (await isAnimatedImageBinary(blob)) {
    return { blob, changed: false };
  }

  const preset = IMAGE_PROFILES[options.profile ?? "content"];
  const maxSide = options.maxSide ?? preset.maxSide;
  const initialQuality = options.quality ?? preset.quality;
  const targetMaxBytes = options.targetMaxBytes ?? preset.targetMaxBytes;
  const minSavingsRatio = options.minSavingsRatio ?? 0.04;

  let img: HTMLImageElement;
  try {
    img = await decodeImageElement(blob);
  } catch {
    return { blob, changed: false };
  }

  const natW = img.naturalWidth;
  const natH = img.naturalHeight;
  if (!natW || !natH) return { blob, changed: false };

  const largestSide = Math.max(natW, natH);
  const resized = largestSide > maxSide;
  const scale = resized ? maxSide / largestSide : 1;
  const width = Math.max(1, Math.round(natW * scale));
  const height = Math.max(1, Math.round(natH * scale));

  // 如果已经是 webp、未超尺寸、且体积已在目标以内，跳过重编码避免代际画质损耗
  if (sourceMime === "image/webp" && !resized && blob.size <= targetMaxBytes) {
    return { blob, changed: false };
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return { blob, changed: false };
  ctx.drawImage(img, 0, 0, width, height);

  const outputMime = canEncodeWebp()
    ? "image/webp"
    : sourceMime === "image/png"
      ? "image/png"
      : "image/jpeg";

  let encoded: Blob | null = null;
  if (outputMime === "image/png") {
    encoded = await encodeCanvasBlob(canvas, "image/png");
  } else {
    let quality = initialQuality;
    encoded = await encodeCanvasBlob(canvas, outputMime, quality);
    while (encoded && encoded.size > targetMaxBytes && quality > 0.58) {
      quality = Number((quality - 0.08).toFixed(2));
      const next = await encodeCanvasBlob(canvas, outputMime, quality);
      if (!next) break;
      encoded = next;
    }
  }

  // 主动释放 canvas 显存
  canvas.width = 0;
  canvas.height = 0;

  if (!encoded || encoded.size === 0) return { blob, changed: false };

  // 必须真的变小（或者原图超边长限制且压缩后没变大）
  const threshold = resized ? blob.size : blob.size * (1 - minSavingsRatio);
  if (encoded.size >= threshold) {
    return { blob, changed: false };
  }
  return { blob: encoded, changed: true };
}
