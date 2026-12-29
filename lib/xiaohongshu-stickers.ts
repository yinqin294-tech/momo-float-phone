// lib/xiaohongshu-stickers.ts
// 统一复用项目现有表情包体系（lib/sticker-data.ts 系统内置 + lib/custom-sticker-storage.ts 用户自传图集）：
// 1. 无需重复上传，聊天 APP 已有图集自动同步至小红书评论/私信/粉丝群；
// 2. 支持在小红书面板内直接上传新表情包写入统一库；
// 3. 轻量化提示词名称清单（不塞大图不膨 Token）+ 协议解析净化（绝不漏出原始 [表情包:xxx] 标签）。

import {
  addStickerToPack,
  checkStickerBlob,
  createStickerPack,
  loadCustomStickers,
  loadStickerPacks,
  resolvePackStickerMap,
  type StickerPack,
} from "./custom-sticker-storage";
import { findStickerByName, STICKER_PACKS } from "./sticker-data";

export type XhsResolvedSticker = {
  name: string;
  emoji?: string;
  url?: string;
  isBuiltin: boolean;
};

export type XhsStickerCatalog = {
  builtin: Array<{ name: string; emoji: string }>;
  customPacks: StickerPack[];
};

const XHS_UPLOAD_DEFAULT_PACK_NAME = "小红书自传表情";
const STICKER_TAG_REGEX = /\[(?:表情包|表情|sticker)[:：]\s*([^\]\n]{1,40})\]/gi;

export function loadAllXhsAvailableStickerCatalog(): XhsStickerCatalog {
  const builtin = STICKER_PACKS.flatMap(pack =>
    pack.stickers.map(item => ({ name: item.name, emoji: item.emoji })),
  );
  const customPacks = typeof window !== "undefined" ? loadStickerPacks() : [];
  return { builtin, customPacks };
}

export async function resolveAllXhsStickerUrlMap(): Promise<Record<string, string>> {
  if (typeof window === "undefined") return {};
  const packs = loadStickerPacks();
  if (packs.length === 0) return {};
  const resolvedEntries = await Promise.all(
    packs.map(async pack => resolvePackStickerMap(pack).catch(() => ({} as Record<string, string>))),
  );
  const urlMap: Record<string, string> = {};
  for (const map of resolvedEntries) {
    for (const [name, url] of Object.entries(map)) {
      if (name && url && !urlMap[name]) {
        urlMap[name] = url;
      }
    }
  }
  return urlMap;
}

export async function uploadStickerFromXhs(
  file: File,
  customName?: string,
): Promise<{ ok: boolean; name?: string; error?: string }> {
  const checkErr = checkStickerBlob(file);
  if (checkErr) return { ok: false, error: checkErr };

  const baseName = (customName?.trim() || file.name.replace(/\.[^.]+$/, "").trim() || "表情")
    .replace(/[\[\]：:]/g, "")
    .slice(0, 18) || "表情";

  const packs = loadStickerPacks();
  let targetPack =
    packs.find(p => p.name === XHS_UPLOAD_DEFAULT_PACK_NAME)
    ?? packs[0]
    ?? null;
  if (!targetPack) {
    targetPack = createStickerPack(XHS_UPLOAD_DEFAULT_PACK_NAME, "在小红书与聊天中均可使用的自传表情包");
  }

  // 防重名：若当前包已有同名表情则追加短后缀
  let finalName = baseName;
  const existingNames = new Set(targetPack.stickers.map(s => s.name));
  let suffix = 2;
  while (existingNames.has(finalName) && suffix < 99) {
    finalName = `${baseName.slice(0, 15)}${suffix}`;
    suffix += 1;
  }

  const item = await addStickerToPack(targetPack.id, finalName, file);
  if (!item) return { ok: false, error: "保存表情包失败，请重试。" };
  return { ok: true, name: item.name };
}

/**
 * 轻量化生成给角色 / NPC 提示词的可用表情包名称清单（纯名称，零大图不膨 Token）
 */
export function buildXhsStickerPromptHint(characterId?: string): string {
  if (typeof window === "undefined") return "";
  const names: string[] = [];
  const seen = new Set<string>();
  const pushName = (n: string) => {
    const clean = n.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    names.push(clean);
  };

  // 1) 优先加入该角色绑定的自定义表情包（最多 16 个）
  if (characterId) {
    loadCustomStickers(characterId).slice(0, 16).forEach(s => pushName(s.name));
  }
  // 2) 加入用户全站自传图集里的表情包（最多补到 26 个）
  for (const pack of loadStickerPacks()) {
    for (const s of pack.stickers) {
      if (names.length >= 26) break;
      pushName(s.name);
    }
    if (names.length >= 26) break;
  }
  // 3) 补充常用系统内置表情名称（确保总清单丰富且紧凑）
  const builtinSample = [
    "捂脸", "偷笑", "笑哭", "大哭", "害羞", "得意", "委屈", "比心",
    "无语", "翻白眼", "生气", "思考", "吃瓜", "可怜", "强", "抱抱", "玫瑰", "狗",
  ];
  builtinSample.forEach(n => {
    if (findStickerByName(n)) pushName(n);
  });

  if (names.length === 0) return "";
  const sample = names[0];
  return [
    "<xhs_sticker_protocol>",
    `你可以像真实小红书网友一样适当使用表情包斗图/表达情绪，格式严格为 [表情包:名称]（例如 [表情包:${sample}]），可单独发送也可配合文字。`,
    `可用表情包名称清单（仅限从中挑选，严禁自造不存在的名称）：${names.join("、")}`,
    "</xhs_sticker_protocol>",
  ].join("\n");
}

export function resolveSingleXhsSticker(
  name: string,
  customUrlMap: Record<string, string>,
): XhsResolvedSticker | null {
  const clean = (name || "").trim();
  if (!clean) return null;
  if (customUrlMap[clean]) {
    return { name: clean, url: customUrlMap[clean], isBuiltin: false };
  }
  const builtin = findStickerByName(clean);
  if (builtin) {
    return { name: builtin.name, emoji: builtin.emoji, url: builtin.stickerUrl, isBuiltin: true };
  }
  return null;
}

/**
 * 解析文本中的 [表情包:xxx] / [表情:xxx]：
 * - 命中真实自定义表情包或系统内置表情 -> 提取进 stickers 列表用于图片/大表情渲染；
 * - 未命中的幻觉协议标签 -> 直接剥离，严禁漏出原始协议文本给前端用户看到。
 */
export function parseXhsTextWithStickers(
  rawText: string,
  customUrlMap: Record<string, string>,
  explicitStickerName?: string,
  explicitStickerUrl?: string,
): { cleanText: string; stickers: XhsResolvedSticker[] } {
  const stickers: XhsResolvedSticker[] = [];
  const seenKey = new Set<string>();

  const pushSticker = (st: XhsResolvedSticker | null) => {
    if (!st) return;
    const key = `${st.name}:${st.url || st.emoji || ""}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    stickers.push(st);
  };

  if (explicitStickerName || explicitStickerUrl) {
    const resolved = explicitStickerName ? resolveSingleXhsSticker(explicitStickerName, customUrlMap) : null;
    if (resolved) {
      pushSticker(resolved);
    } else if (explicitStickerUrl) {
      pushSticker({ name: explicitStickerName || "表情包", url: explicitStickerUrl, isBuiltin: false });
    }
  }

  const stripped = String(rawText || "").replace(STICKER_TAG_REGEX, (_match, rawName: string) => {
    const candidate = String(rawName || "").trim();
    const resolved = resolveSingleXhsSticker(candidate, customUrlMap);
    if (resolved) pushSticker(resolved);
    return "";
  });

  const cleanText = stripped
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { cleanText, stickers };
}

/** 纯文本预览清洗（用于私信列表/通知摘要，绝不漏出原始协议标签） */
export function formatXhsStickerPlainPreview(
  rawText: string,
  explicitStickerName?: string,
): string {
  const names: string[] = [];
  if (explicitStickerName?.trim()) names.push(explicitStickerName.trim());
  const text = String(rawText || "")
    .replace(STICKER_TAG_REGEX, (_match, rawName: string) => {
      const clean = String(rawName || "").trim();
      if (clean && !names.includes(clean)) names.push(clean);
      return "";
    })
    .replace(/\s+/g, " ")
    .trim();
  if (text && names.length > 0) return `${text} [表情]`;
  if (text) return text;
  if (names.length > 0) return "[表情包]";
  return "";
}
