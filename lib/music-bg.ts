// lib/music-bg.ts — User-customizable backgrounds for the music app
// App pages and the full-screen player can each have their own image.
// Changes broadcast via a window event.

import { kvGet, kvSet, kvRemove, registerKvMigration } from "./kv-db";
import type { ResolvedMusicTheme } from "./music-theme";
import { compressRasterToWebp } from "./storage-compression";
import {
    extractThemeAssetIdFromRef,
    getCachedThemeAssetRefUrl,
    resolveThemeAssetRef,
    saveThemeAssetFromBlob,
} from "./theme-storage";

export type MusicPlayerBgMode = "cover" | "follow" | "custom";

export type MusicBgConfig = {
    image: string;          // app pages background: data URL or https URL; "" = default
    dim: number;            // 0-100, dark overlay strength for app pages
    playerMode: MusicPlayerBgMode; // player backdrop: cover palette / follow app bg / own image
    playerImage: string;    // player-specific image when playerMode === "custom"
    playerDim: number;      // 0-100, dark overlay strength for the player image
};

const MUSIC_BG_KEY = "music-custom-bg-v1";
registerKvMigration(MUSIC_BG_KEY);

export const MUSIC_BG_EVENT = "music-bg-change";

export const DEFAULT_MUSIC_BG: MusicBgConfig = {
    image: "", dim: 45, playerMode: "follow", playerImage: "", playerDim: 50,
};

function clampDim(value: unknown, fallback: number): number {
    return Number.isFinite(value) ? Math.max(0, Math.min(100, value as number)) : fallback;
}

export function loadMusicBg(): MusicBgConfig {
    if (typeof window === "undefined") return DEFAULT_MUSIC_BG;
    try {
        const raw = kvGet(MUSIC_BG_KEY);
        if (!raw) return DEFAULT_MUSIC_BG;
        const parsed = JSON.parse(raw) as Partial<MusicBgConfig> & { applyPlayer?: boolean };
        let playerMode: MusicPlayerBgMode =
            parsed.playerMode === "cover" || parsed.playerMode === "follow" || parsed.playerMode === "custom"
                ? parsed.playerMode
                // Migrate from the earlier {applyPlayer} shape
                : parsed.applyPlayer === false ? "cover" : "follow";
        return {
            image: typeof parsed.image === "string" ? parsed.image : "",
            dim: clampDim(parsed.dim, 45),
            playerMode,
            playerImage: typeof parsed.playerImage === "string" ? parsed.playerImage : "",
            playerDim: clampDim(parsed.playerDim, 50),
        };
    } catch { return DEFAULT_MUSIC_BG; }
}

export function saveMusicBg(cfg: MusicBgConfig): { ok: boolean; message: string } {
    try {
        if (!cfg.image && !cfg.playerImage && cfg.playerMode === "follow") {
            kvRemove(MUSIC_BG_KEY);
        } else {
            kvSet(MUSIC_BG_KEY, JSON.stringify(cfg));
        }
        window.dispatchEvent(new CustomEvent(MUSIC_BG_EVENT));
        return { ok: true, message: "背景已更新" };
    } catch {
        // Most likely storage quota exceeded by a large data URL
        return { ok: false, message: "保存失败，图片可能过大" };
    }
}

export function clearMusicBg(): void {
    try { kvRemove(MUSIC_BG_KEY); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent(MUSIC_BG_EVENT));
}

/** Compress an uploaded image to a reasonably sized JPEG data URL. */
export function fileToCompressedDataUrl(file: File, maxDim = 1440, quality = 0.82): Promise<string> {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("图片读取失败")); };
        img.onload = () => {
            URL.revokeObjectURL(url);
            try {
                const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                const w = Math.max(1, Math.round(img.width * scale));
                const h = Math.max(1, Math.round(img.height * scale));
                const canvas = document.createElement("canvas");
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext("2d");
                if (!ctx) { reject(new Error("图片处理失败")); return; }
                ctx.drawImage(img, 0, 0, w, h);
                resolve(canvas.toDataURL("image/jpeg", quality));
            } catch {
                reject(new Error("图片处理失败"));
            }
        };
        img.src = url;
    });
}

/** 上传音乐自定义背景：静态图转 WebP 并存入主题素材库（自动 SHA-256 去重），返回短引用 `asset://<id>`。 */
export async function uploadMusicBgImage(file: File): Promise<string> {
    try {
        const optimized = await compressRasterToWebp(file, {
            maxSide: 1440,
            quality: 0.82,
            targetMaxBytes: 600 * 1024,
        }).catch(() => null);
        const finalBlob = optimized?.changed && optimized.blob.size > 0 ? optimized.blob : file;
        const assetId = await saveThemeAssetFromBlob(finalBlob, "bg");
        return `asset://${assetId}`;
    } catch {
        return fileToCompressedDataUrl(file);
    }
}

export function isMusicBgLocalRef(value: string): boolean {
    const trimmed = value.trim();
    return trimmed.startsWith("data:") || Boolean(extractThemeAssetIdFromRef(trimmed));
}

function resolveBgUrlSync(url: string): string {
    const trimmed = url.trim();
    if (!trimmed) return "";
    if (!extractThemeAssetIdFromRef(trimmed)) return trimmed;
    return getCachedThemeAssetRefUrl(trimmed) ?? "";
}

/** 同步解析已命中缓存的 `asset://` 引用（供首帧无闪烁且避免向 CSS 传未解析 `asset://`）。 */
export function resolveMusicBgSync(cfg: MusicBgConfig): MusicBgConfig {
    const image = resolveBgUrlSync(cfg.image);
    const playerImage = resolveBgUrlSync(cfg.playerImage);
    if (image === cfg.image && playerImage === cfg.playerImage) return cfg;
    return { ...cfg, image, playerImage };
}

/** 异步透明解析 `asset://` / `theme-asset://` 背景引用为可渲染 URL；普通 URL / data URL 原样保留。 */
export async function resolveMusicBgConfig(cfg: MusicBgConfig): Promise<MusicBgConfig> {
    const hasImageRef = Boolean(extractThemeAssetIdFromRef(cfg.image));
    const hasPlayerRef = Boolean(extractThemeAssetIdFromRef(cfg.playerImage));
    if (!hasImageRef && !hasPlayerRef) return cfg;
    const [image, playerImage] = await Promise.all([
        hasImageRef ? resolveThemeAssetRef(cfg.image) : Promise.resolve(cfg.image),
        hasPlayerRef ? resolveThemeAssetRef(cfg.playerImage) : Promise.resolve(cfg.playerImage),
    ]);
    return { ...cfg, image, playerImage };
}

type BgInlineStyle = { backgroundImage: string; backgroundSize: "cover"; backgroundPosition: string };

function buildBgStyle(image: string, dimPct: number, boost: number, theme: ResolvedMusicTheme = "dark"): BgInlineStyle {
    const a = Math.max(0, Math.min(0.95, dimPct / 100 + boost));
    // 日间模式：凝脂白晶高透遮罩；夜间模式：沉稳暗化遮罩
    const rgb = theme === "light" ? "248, 247, 245" : "8, 9, 14";
    return {
        backgroundImage: `linear-gradient(rgba(${rgb}, ${a}), rgba(${rgb}, ${a})), url("${image}")`,
        backgroundSize: "cover",
        backgroundPosition: "center",
    };
}

/** Background style for app pages (home / playlists / mine), or undefined for default. */
export function appBgStyle(cfg: MusicBgConfig, theme?: ResolvedMusicTheme): BgInlineStyle | undefined {
    const image = resolveBgUrlSync(cfg.image);
    if (!image) return undefined;
    return buildBgStyle(image, cfg.dim, 0, theme);
}

/** Background style for the full-screen player, or undefined for the cover-palette default. */
export function playerBgStyle(cfg: MusicBgConfig, theme?: ResolvedMusicTheme): BgInlineStyle | undefined {
    if (cfg.playerMode === "custom") {
        const playerImage = resolveBgUrlSync(cfg.playerImage);
        if (playerImage) return buildBgStyle(playerImage, cfg.playerDim, 0.08, theme);
    }
    if (cfg.playerMode === "follow") {
        const image = resolveBgUrlSync(cfg.image);
        if (image) return buildBgStyle(image, cfg.dim, 0.08, theme);
    }
    return undefined;
}
