import type { Character } from "./character-types";

const THUMB_SIZE = 64;
const THUMB_MAX_CACHE = 64;

type CacheEntry = {
  key: string;
  thumbUrl: string;
};

const thumbCache = new Map<string, CacheEntry>();
const inflightMap = new Map<string, Promise<string | null>>();

function hashSource(src: string): string {
  const len = src.length;
  const head = src.slice(0, 48);
  const tail = src.slice(-32);
  return `${len}:${head}:${tail}`;
}

function touchLru(cacheKey: string, entry: CacheEntry): void {
  thumbCache.delete(cacheKey);
  thumbCache.set(cacheKey, entry);
  if (thumbCache.size > THUMB_MAX_CACHE) {
    const oldestKey = thumbCache.keys().next().value;
    if (oldestKey) thumbCache.delete(oldestKey);
  }
}

/** 统一解析角色头像源：优先读取聊天 APP 专用头像（若开启），否则回退角色设定页头像 */
export function resolveWorldAvatarSource(character: Pick<Character, "avatar" | "chatAvatar" | "chatAvatarEnabled">): string | null {
  if (character.chatAvatarEnabled && character.chatAvatar && character.chatAvatar.trim()) {
    return character.chatAvatar.trim();
  }
  if (character.avatar && character.avatar.trim()) {
    return character.avatar.trim();
  }
  return null;
}

/** 同步读取已缓存的缩略图；未命中时返回原图引用（或 null），供首帧无闪烁渲染 */
export function getCachedAvatarThumb(characterId: string, rawSource: string | null | undefined): string | null {
  const src = rawSource?.trim();
  if (!src) return null;
  const cacheKey = `${characterId}:${hashSource(src)}`;
  const hit = thumbCache.get(cacheKey);
  if (hit) {
    touchLru(cacheKey, hit);
    return hit.thumbUrl;
  }
  return src;
}

/**
 * 异步将大图压缩为 64×64 WebP/JPEG 缩略图并写入 LRU 内存缓存复用，
 * 避免地图渲染多个角色原图导致内存与重绘开销过高。
 */
export function ensureAvatarThumb(characterId: string, rawSource: string | null | undefined): Promise<string | null> {
  const src = rawSource?.trim();
  if (!src) return Promise.resolve(null);

  const cacheKey = `${characterId}:${hashSource(src)}`;
  const hit = thumbCache.get(cacheKey);
  if (hit) {
    touchLru(cacheKey, hit);
    return Promise.resolve(hit.thumbUrl);
  }

  // 非浏览器或无 canvas 能力（如服务端/单测）：直接缓存原引用
  if (typeof window === "undefined" || typeof document === "undefined" || typeof Image === "undefined") {
    touchLru(cacheKey, { key: cacheKey, thumbUrl: src });
    return Promise.resolve(src);
  }

  // 已经是很小的 data URL 时直接复用，避免无谓重编码
  if (src.startsWith("data:image/") && src.length <= 12_000) {
    touchLru(cacheKey, { key: cacheKey, thumbUrl: src });
    return Promise.resolve(src);
  }

  const existing = inflightMap.get(cacheKey);
  if (existing) return existing;

  const task = new Promise<string | null>(resolve => {
    const img = new Image();
    if (/^https?:\/\//i.test(src)) {
      img.crossOrigin = "anonymous";
    }
    const finish = (url: string) => {
      touchLru(cacheKey, { key: cacheKey, thumbUrl: url });
      resolve(url);
    };
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width || THUMB_SIZE;
        const h = img.naturalHeight || img.height || THUMB_SIZE;
        if (w <= THUMB_SIZE && h <= THUMB_SIZE) {
          finish(src);
          return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = THUMB_SIZE;
        canvas.height = THUMB_SIZE;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish(src);
          return;
        }
        // 居中裁剪成正方形缩略图
        const side = Math.min(w, h);
        const sx = Math.max(0, (w - side) / 2);
        const sy = Math.max(0, (h - side) / 2);
        ctx.drawImage(img, sx, sy, side, side, 0, 0, THUMB_SIZE, THUMB_SIZE);
        let dataUrl = "";
        try {
          dataUrl = canvas.toDataURL("image/webp", 0.72);
        } catch {
          dataUrl = "";
        }
        if (!dataUrl || !dataUrl.startsWith("data:image/")) {
          try {
            dataUrl = canvas.toDataURL("image/jpeg", 0.72);
          } catch {
            dataUrl = src;
          }
        }
        finish(dataUrl || src);
      } catch {
        // 跨域 tainted canvas 等情况安全退回原图
        finish(src);
      }
    };
    img.onerror = () => {
      finish(src);
    };
    img.src = src;
  }).finally(() => {
    inflightMap.delete(cacheKey);
  });

  inflightMap.set(cacheKey, task);
  return task;
}

export function clearAvatarThumbCache(): void {
  thumbCache.clear();
  inflightMap.clear();
}

export function getAvatarThumbCacheSize(): number {
  return thumbCache.size;
}
