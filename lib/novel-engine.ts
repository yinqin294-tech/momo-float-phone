// lib/novel-engine.ts
// 同人文与小说生成引擎：
// 1. 统一走标准 assemblePromptPayload + sendLLMRequest（完整展开选中角色人设、用户设定、世界书，不做字数硬截断）；
// 2. 无绑定角色（纯原创）时走 resolveBinding(bindings, undefined, "reading") 默认绑定；
// 3. 防吃书滑动窗口：大纲 + 早期章节折叠结构化摘要 + 最近 1~2 章完整正文；
// 4. 抗破损 XML 分块协议解析：单次请求同产正文、强制伴生结构化摘要、作者有话说与活人感读者评论。

import { jsonrepair } from "jsonrepair";
import type { UserIdentity } from "@/components/settings/user-identity";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { sendLLMRequest } from "./chat-engine";
import {
  getActiveChatActor,
  loadChatScope,
  resolveDefaultUserIdForCharacter,
} from "./chat-scope-storage";
import { loadChatContacts } from "./chat-storage";
import { makeUserEntityId } from "./entity-id";
import {
  assemblePromptPayload,
  type AssemblerInput,
  type LLMMessage,
} from "./llm-prompt-assembler";
import {
  loadApiConfigs,
  loadBindingConfig,
  loadPresets,
  loadRegexes,
  loadUserIdentities,
  loadWorldBooks,
  resolveBinding,
} from "./settings-storage";
import type {
  ApiConfig,
  PresetConfig,
  RegexConfig,
  WorldBookConfig,
} from "./settings-types";
import { stripXmlTagBlocks } from "./stream-preview";
import {
  makeNovelRecordId,
  normalizeNovelOwnerUserId,
  pickCoverTheme,
} from "./novel-storage";
import {
  NOVEL_COVER_THEMES,
  type NovelBook,
  type NovelCastMember,
  type NovelCastMode,
  type NovelChapter,
  type NovelChapterSummary,
  type NovelComment,
  type NovelCoverTheme,
  type NovelDiscoveryPitch,
} from "./novel-types";

export type NovelSubTag =
  | "novel_discover"
  | "novel_outline"
  | "novel_chapter"
  | "novel_comment_reply";

// ── 1. 多用户隔离角色库读取 ───────────────────────────────────────────────────

/**
 * 读取当前活跃用户可见的参演角色列表（严格多用户隔离）：
 * - 若联系人记录或角色默认绑定显式归属其他主用户，自动过滤，防止串户；
 * - 未绑定特定用户的公共/新角色以及归属当前用户的角色均可参演。
 */
export function listAvailableCastCharacters(ownerUserId?: string | null): Character[] {
  const ownerEntityId = normalizeNovelOwnerUserId(ownerUserId);
  const allChars = loadCharacters();
  const contactsByCharId = new Map(loadChatContacts().map(c => [c.characterId, c]));

  return allChars
    .filter(ch => {
      if (!ch || ch.id.startsWith("__")) return false;
      const contactOwner = contactsByCharId.get(ch.id)?.ownerUserId;
      if (contactOwner) {
        const normalizedContactOwner = normalizeNovelOwnerUserId(contactOwner);
        if (normalizedContactOwner !== ownerEntityId) return false;
      }
      const boundRawUserId = resolveDefaultUserIdForCharacter(ch.id, "reading")
        ?? resolveDefaultUserIdForCharacter(ch.id, "chat");
      if (boundRawUserId) {
        const boundEntity = makeUserEntityId(boundRawUserId);
        if (boundEntity !== ownerEntityId) return false;
      }
      return true;
    })
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

/** 读取当前活跃用户身份（用于 1v1 / 修罗场参演） */
export function resolveActiveNovelUserIdentity(): UserIdentity | null {
  const actor = getActiveChatActor();
  if (actor.identity) return actor.identity;
  if (actor.ownerIdentity) return actor.ownerIdentity;
  return loadUserIdentities()[0] ?? null;
}

// ── 2. 参演阵容与完整人设/世界书装配（零硬截断） ───────────────────────────────

function makeOriginalPlaceholderCharacter(): Character {
  const now = new Date().toISOString();
  return {
    id: "__novel_original__",
    name: "原创主角",
    avatar: null,
    persona: "",
    personality: "",
    createdAt: now,
    updatedAt: now,
  };
}

function resolveCastEntities(castMembers: NovelCastMember[], castMode: NovelCastMode): {
  primaryCharacter: Character;
  primaryCharacterId?: string;
  extraCharacters: Character[];
  includeUser: boolean;
  userIdentity: UserIdentity | null;
} {
  const allChars = loadCharacters();
  const charById = new Map(allChars.map(c => [c.id, c]));
  const selectedChars: Character[] = [];
  const seenIds = new Set<string>();

  for (const member of castMembers) {
    if (member.kind !== "character") continue;
    const found = charById.get(member.id);
    if (found && !seenIds.has(found.id)) {
      seenIds.add(found.id);
      selectedChars.push(found);
    }
  }

  const includeUser =
    castMode === "1v1" ||
    castMode === "harem" ||
    castMembers.some(m => m.kind === "user");

  const activeUser = resolveActiveNovelUserIdentity();
  const explicitUserMember = castMembers.find(m => m.kind === "user");
  const userIdentity = includeUser
    ? (explicitUserMember
        ? (loadUserIdentities().find(u => u.id === explicitUserMember.id) ?? activeUser)
        : activeUser)
    : null;

  if (selectedChars.length === 0 || castMode === "original") {
    return {
      primaryCharacter: makeOriginalPlaceholderCharacter(),
      primaryCharacterId: undefined,
      extraCharacters: [],
      includeUser,
      userIdentity,
    };
  }

  return {
    primaryCharacter: selectedChars[0],
    primaryCharacterId: selectedChars[0].id,
    extraCharacters: selectedChars.slice(1),
    includeUser,
    userIdentity,
  };
}

function formatCastRosterForPrompt(params: {
  castMode: NovelCastMode;
  castMembers: NovelCastMember[];
  primaryCharacter: Character;
  primaryCharacterId?: string;
  extraCharacters: Character[];
  includeUser: boolean;
  userIdentity: UserIdentity | null;
}): string {
  const modeLabelMap: Record<NovelCastMode, string> = {
    "1v1": "1v1（单角色 × 用户）",
    harem: "多角色 × 单用户（修罗场 / 买股）",
    char_cp: "纯角色 CP / 群像（用户不参演）",
    original: "纯原创角色（不绑定现有角色卡）",
  };

  const lines: string[] = [`【阵容模式】${modeLabelMap[params.castMode]}`];
  const roleLabelMap = new Map(
    params.castMembers.map(m => [`${m.kind}:${m.id}`, m.roleLabel?.trim() || ""]),
  );

  if (params.primaryCharacterId) {
    const roleTag = roleLabelMap.get(`character:${params.primaryCharacter.id}`);
    lines.push(
      `【主参演角色】${params.primaryCharacter.name}${roleTag ? `（定位：${roleTag}）` : ""} —— 完整人设与性格见上方预设标准角色描述块。`,
    );
  }

  if (params.includeUser && params.userIdentity) {
    const roleTag = roleLabelMap.get(`user:${params.userIdentity.id}`);
    lines.push(
      `【参演用户角色】${params.userIdentity.name}${roleTag ? `（定位：${roleTag}）` : ""} —— 完整设定见上方预设用户人设块。`,
    );
  } else if (!params.includeUser) {
    lines.push("【用户参演】否（请勿将用户本人强行写进正文，聚焦所选角色或原创主角）。");
  }

  // 其余参演角色：完整展开 persona 与 personality，绝不做字数硬截断
  if (params.extraCharacters.length > 0) {
    lines.push("");
    lines.push("【其他同台参演角色完整人设（禁止遗漏或 OOC）】");
    for (const ch of params.extraCharacters) {
      const roleTag = roleLabelMap.get(`character:${ch.id}`);
      lines.push(`### 角色：${ch.name}${roleTag ? `（定位：${roleTag}）` : ""}`);
      if (ch.persona?.trim()) {
        lines.push(`人设背景：\n${ch.persona.trim()}`);
      }
      if (ch.personality?.trim()) {
        lines.push(`性格特征：\n${ch.personality.trim()}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n").trim();
}

function collectWorldBooksForCast(
  primaryCharacterId: string | undefined,
  extraCharacters: Character[],
): {
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  worldBooks: WorldBookConfig[];
  regexes: RegexConfig[];
} {
  const bindings = loadBindingConfig();
  const primarySlot = resolveBinding(bindings, primaryCharacterId, "reading");
  const allApiConfigs = loadApiConfigs();
  const apiConfig =
    (primarySlot.apiConfigId
      ? allApiConfigs.find(c => c.id === primarySlot.apiConfigId)
      : undefined) ?? allApiConfigs[0];
  if (!apiConfig) {
    throw new Error("未找到可用 API 配置，请先在「设置 → API 设置」中配置模型并绑定到阅读或全局默认");
  }

  const presets = loadPresets();
  const preset =
    (primarySlot.presetId ? presets.find(p => p.id === primarySlot.presetId) : undefined) ??
    presets.find(p => p.builtIn) ??
    presets[0] ??
    null;

  // 合并全部参演角色的世界书 ID（去重），保证多角色修罗场 / CP 共享所有相关设定
  const wbIdSet = new Set<string>(primarySlot.worldBookIds ?? []);
  for (const ch of extraCharacters) {
    const extraSlot = resolveBinding(bindings, ch.id, "reading");
    for (const id of extraSlot.worldBookIds ?? []) {
      wbIdSet.add(id);
    }
  }
  const worldBooks = loadWorldBooks().filter(wb => wbIdSet.has(wb.id));
  const regexIds = primarySlot.regexIds ?? [];
  const regexes = loadRegexes().filter(r => regexIds.includes(r.id));

  return { apiConfig, preset, worldBooks, regexes };
}

function assembleNovelPrompt(params: {
  subTag: NovelSubTag;
  castMode: NovelCastMode;
  castMembers: NovelCastMember[];
  novelContext: string;
  novelOutline?: string;
  novelMemoryWindow?: string;
  novelRecentChapters?: string;
  novelDirective?: string;
  worldBookActivationContext?: string;
}): {
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  llmMessages: LLMMessage[];
  characterName: string;
  userName: string;
  appTags: string[];
} {
  const cast = resolveCastEntities(params.castMembers, params.castMode);
  const { apiConfig, preset, worldBooks, regexes } = collectWorldBooksForCast(
    cast.primaryCharacterId,
    cast.extraCharacters,
  );
  const castRoster = formatCastRosterForPrompt({
    castMode: params.castMode,
    castMembers: params.castMembers,
    ...cast,
  });
  const appTags = ["reading", params.subTag];
  const actor = getActiveChatActor();
  const scope = loadChatScope();

  const input: AssemblerInput = {
    character: cast.primaryCharacter,
    history: [],
    preset,
    worldBooks,
    regexes,
    userIdentity: cast.includeUser ? cast.userIdentity : null,
    userName: cast.includeUser ? (cast.userIdentity?.name || "用户") : "读者",
    targetUserId: actor.ownerUserEntityId ?? (scope.userIdentityId ? makeUserEntityId(scope.userIdentityId) : null),
    appId: "reading",
    appTags,
    characterRelations: cast.primaryCharacterId ? undefined : null,
    dwellingContext: null,
    worldBookActivationContext:
      params.worldBookActivationContext ||
      [params.novelContext, params.novelOutline, params.novelMemoryWindow, params.novelDirective]
        .filter(Boolean)
        .join("\n"),
    novelContext: params.novelContext,
    novelCastRoster: castRoster,
    novelOutline: params.novelOutline ?? "",
    novelMemoryWindow: params.novelMemoryWindow ?? "",
    novelRecentChapters: params.novelRecentChapters ?? "",
    novelDirective: params.novelDirective ?? "",
  };

  const llmMessages = assemblePromptPayload(input);
  return {
    apiConfig,
    preset,
    regexes,
    llmMessages,
    characterName: cast.primaryCharacter.name,
    userName: cast.includeUser ? (cast.userIdentity?.name || "用户") : "读者",
    appTags,
  };
}

// ── 3. 防吃书滑动窗口装配器（大纲 + 早期摘要折叠 + 最近全文） ─────────────────

export function formatChapterSummaryText(summary: NovelChapterSummary): string {
  const parts: string[] = [];
  if (summary.timeLocation?.trim()) parts.push(`时间/地点：${summary.timeLocation.trim()}`);
  if (summary.characters?.length) parts.push(`登场人物：${summary.characters.join("、")}`);
  if (summary.coreEvents?.trim()) parts.push(`核心事件：${summary.coreEvents.trim()}`);
  if (summary.keyActions?.trim()) parts.push(`关键行为：${summary.keyActions.trim()}`);
  if (summary.relationChanges?.trim()) parts.push(`情绪/关系变化：${summary.relationChanges.trim()}`);
  if (summary.foreshadowing?.trim()) parts.push(`未解伏笔：${summary.foreshadowing.trim()}`);
  return parts.join("\n");
}

export type NovelMemoryWindowAssembly = {
  foldedCount: number;
  fullCount: number;
  memoryWindowText: string;
  recentChaptersText: string;
};

/**
 * 滑动窗口装配：
 * - 已写章数 <= windowThreshold（默认 3）：全部以完整正文传入 recentChaptersText；
 * - 已写章数 > windowThreshold：早期章节自动折叠进 memoryWindowText（仅传结构化摘要），
 *   仅保留最近 recentFullChapters（默认 2，可设为 1~2）章完整正文。
 */
export function buildNovelMemoryWindow(
  chapters: NovelChapter[],
  windowThreshold = 3,
  recentFullChapters = 2,
): NovelMemoryWindowAssembly {
  const sorted = [...chapters].sort((a, b) => a.index - b.index);
  if (sorted.length === 0) {
    return {
      foldedCount: 0,
      fullCount: 0,
      memoryWindowText: "（本书尚未开始连载，这是第 1 章开篇）",
      recentChaptersText: "（暂无前文）",
    };
  }

  const threshold = Math.max(1, Math.floor(windowThreshold));
  const keepFull = Math.max(1, Math.min(sorted.length, Math.floor(recentFullChapters)));

  let foldedChapters: NovelChapter[] = [];
  let fullChapters: NovelChapter[] = [];

  if (sorted.length <= threshold) {
    fullChapters = sorted;
  } else {
    const splitIdx = Math.max(0, sorted.length - keepFull);
    foldedChapters = sorted.slice(0, splitIdx);
    fullChapters = sorted.slice(splitIdx);
  }

  const memoryWindowText =
    foldedChapters.length === 0
      ? "（所有前文均已完整附在下方最近章节区，尚未触发折叠）"
      : foldedChapters
          .map(ch => {
            const sumText = formatChapterSummaryText(ch.summary) || ch.paragraphs.slice(0, 2).join(" ");
            return `【第 ${ch.index + 1} 章《${ch.title}》剧情摘要】\n${sumText}`;
          })
          .join("\n\n");

  const recentChaptersText = fullChapters
    .map(ch => `### 第 ${ch.index + 1} 章：${ch.title}\n${ch.paragraphs.join("\n\n")}`)
    .join("\n\n---\n\n");

  return {
    foldedCount: foldedChapters.length,
    fullCount: fullChapters.length,
    memoryWindowText,
    recentChaptersText,
  };
}

// ── 4. 抗破损 XML 分块与 JSON 容错解析 ───────────────────────────────────────

function stripModelThinking(raw: string): string {
  return stripXmlTagBlocks(raw, ["think", "thinking", "analysis", "reasoning"]).trim();
}

function extractXmlTag(text: string, tagName: string): string | null {
  const exactRe = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i");
  const exact = exactRe.exec(text);
  if (exact) return exact[1].trim();
  const openRe = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*)$`, "i");
  const open = openRe.exec(text);
  if (!open) return null;
  const tail = open[1];
  const nextTagIdx = tail.search(
    /<(?:discovery_list|chapter_title|chapter_body|chapter_summary|author_note|reader_comments|book_title|author_pen_name|book_tags|book_summary|book_outline|core_settings|reply_content)\b/i,
  );
  return (nextTagIdx >= 0 ? tail.slice(0, nextTagIdx) : tail).trim();
}

function parseJsonLoose<T>(raw: string): T | null {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!cleaned) return null;
  const objStart = cleaned.indexOf("{");
  const arrStart = cleaned.indexOf("[");
  let start = -1;
  let end = -1;
  if (arrStart >= 0 && (objStart < 0 || arrStart < objStart)) {
    start = arrStart;
    end = cleaned.lastIndexOf("]");
  } else if (objStart >= 0) {
    start = objStart;
    end = cleaned.lastIndexOf("}");
  }
  const slice = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;
  try {
    return JSON.parse(jsonrepair(slice)) as T;
  } catch {
    return null;
  }
}

function splitParagraphs(body: string): string[] {
  const normalized = body.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  const rawList = normalized.split(/\n{2,}/);
  const out: string[] = [];
  for (const chunk of rawList) {
    const lines = chunk
      .split("\n")
      .map(l => l.trim())
      .filter(Boolean);
    for (const line of lines) out.push(line);
  }
  return out;
}

function normalizeCoverTheme(raw: unknown, seed: string): NovelCoverTheme {
  if (typeof raw === "string" && (NOVEL_COVER_THEMES as string[]).includes(raw)) {
    return raw as NovelCoverTheme;
  }
  return pickCoverTheme(seed);
}

function parseChapterSummaryBlock(
  rawBlock: string | null,
  fallbackBody: string,
  fallbackChars: string[],
): NovelChapterSummary {
  if (rawBlock) {
    const parsed = parseJsonLoose<Record<string, unknown>>(rawBlock);
    if (parsed && typeof parsed === "object") {
      const characters = Array.isArray(parsed.characters)
        ? parsed.characters.map(c => String(c).trim()).filter(Boolean)
        : typeof parsed.characters === "string"
          ? parsed.characters.split(/[、,，/]/).map(s => s.trim()).filter(Boolean)
          : fallbackChars;
      return {
        timeLocation: String(parsed.timeLocation || parsed.time_location || "").trim() || "未明确标注",
        characters: characters.length > 0 ? characters : fallbackChars,
        coreEvents: String(parsed.coreEvents || parsed.core_events || "").trim() || fallbackBody.slice(0, 120),
        keyActions: String(parsed.keyActions || parsed.key_actions || "").trim() || "推进主线互动",
        relationChanges: String(parsed.relationChanges || parsed.relation_changes || "").trim() || "情绪与关系持续发酵",
        foreshadowing: String(parsed.foreshadowing || "").trim() || "待下一章承接展开",
      };
    }
    const cleanText = rawBlock.replace(/\s+/g, " ").trim();
    if (cleanText) {
      return {
        timeLocation: "见摘要",
        characters: fallbackChars,
        coreEvents: cleanText.slice(0, 260),
        keyActions: "见核心事件",
        relationChanges: "见核心事件",
        foreshadowing: "待续",
      };
    }
  }
  return {
    timeLocation: "本章场景",
    characters: fallbackChars,
    coreEvents: fallbackBody.replace(/\s+/g, " ").trim().slice(0, 180) || "本章剧情推进",
    keyActions: "角色展开互动",
    relationChanges: "关系推进",
    foreshadowing: "待下一章承接",
  };
}

// ── 5. 四大核心业务生成接口 ───────────────────────────────────────────────────

/** ① 逛站模式（刷书单）：按标签与选角生成 3~4 本候选同人文/小说卡片 */
export async function discoverNovelPitches(params: {
  inspirationPrompt: string;
  selectedTags: string[];
  castMode: NovelCastMode;
  castMembers: NovelCastMember[];
  count?: number;
}): Promise<NovelDiscoveryPitch[]> {
  const count = Math.max(3, Math.min(4, params.count ?? 4));
  const novelContext = [
    `用户脑洞 / 搜索词：${params.inspirationPrompt.trim() || "自由发挥，贴合所选标签与参演阵容"}`,
    `选中的标签池：${params.selectedTags.length > 0 ? params.selectedTags.join(" / ") : "不限（自由混搭热门高张力同人标签）"}`,
    `需求书单数量：${count} 本（风格、切入点、笔名各不相同，避免同质化）`,
  ].join("\n");

  const assembled = assembleNovelPrompt({
    subTag: "novel_discover",
    castMode: params.castMode,
    castMembers: params.castMembers,
    novelContext,
    novelDirective: `请一次性推荐 ${count} 本可直接开写的同人文/小说卡片，书名有网感与文学性，简介钩子拉满。`,
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.llmMessages,
    assembled.regexes,
    { characterName: assembled.characterName, userName: assembled.userName },
    { appId: "reading", appTags: assembled.appTags },
  );
  const cleaned = stripModelThinking(raw);
  const xmlBlock = extractXmlTag(cleaned, "discovery_list") ?? cleaned;
  const parsed = parseJsonLoose<unknown>(xmlBlock);
  const rawArray = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).books)
      ? ((parsed as Record<string, unknown>).books as unknown[])
      : [];

  const pitches: NovelDiscoveryPitch[] = [];
  for (const item of rawArray) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = String(rec.title || "").trim();
    if (!title) continue;
    const authorPenName = String(rec.authorPenName || rec.author || "深夜打字机").trim();
    const tags = Array.isArray(rec.tags)
      ? rec.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 6)
      : [...params.selectedTags].slice(0, 5);
    const statusRaw = String(rec.statusBadge || rec.status || "连载中").trim();
    const statusBadge: NovelDiscoveryPitch["statusBadge"] =
      statusRaw.includes("完结") ? "已完结" : statusRaw.includes("新") ? "新坑热更" : "连载中";
    pitches.push({
      id: makeNovelRecordId("pitch"),
      title,
      authorPenName,
      tags: tags.length > 0 ? tags : ["同人", "原创脑洞"],
      blurb: String(rec.blurb || rec.summary || "").trim() || "一段暗流涌动的故事正待展开。",
      hookLine: String(rec.hookLine || rec.hook || "").trim() || "",
      statusBadge,
      estimatedChapters: String(rec.estimatedChapters || "预计 8-12 章").trim(),
      coverTheme: normalizeCoverTheme(rec.coverTheme, `${title}:${authorPenName}`),
    });
  }

  if (pitches.length === 0) {
    throw new Error("书单解析失败，请点击「换一批」重试");
  }
  return pitches.slice(0, 4);
}

/** ② 开书总大纲与核心设定生成（支持从逛站候选卡片开书，或直出模式开书） */
export async function generateNovelOutline(params: {
  inspirationPrompt: string;
  selectedTags: string[];
  castMode: NovelCastMode;
  castMembers: NovelCastMember[];
  pitch?: NovelDiscoveryPitch | null;
  targetChapterHint?: number;
}): Promise<{
  title: string;
  authorPenName: string;
  summary: string;
  tags: string[];
  outline: string;
  coreSettings: string;
  coverTheme: NovelCoverTheme;
  targetChapterHint: number;
}> {
  const hintChapters = params.targetChapterHint ?? 10;
  const contextLines = [
    params.pitch
      ? `【选定的书单候选】\n书名：《${params.pitch.title}》\n作者笔名：${params.pitch.authorPenName}\n简介：${params.pitch.blurb}\n高光钩子：${params.pitch.hookLine}\n标签：${params.pitch.tags.join(" / ")}`
      : `【直出开书脑洞】\n灵感描述：${params.inspirationPrompt.trim() || "结合选中标签与参演阵容原创一个高张力故事"}`,
    `选中的标签：${params.selectedTags.length > 0 ? params.selectedTags.join(" / ") : "无额外限定"}`,
    `预期篇幅参考：约 ${hintChapters} 章（有明确的起承转合与正式结局规划）`,
  ];

  const assembled = assembleNovelPrompt({
    subTag: "novel_outline",
    castMode: params.castMode,
    castMembers: params.castMembers,
    novelContext: contextLines.join("\n\n"),
    novelDirective: "请构建完整的书籍档案、故事总大纲（分阶段起承转合与核心冲突）以及防吃书核心设定锚点。",
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.llmMessages,
    assembled.regexes,
    { characterName: assembled.characterName, userName: assembled.userName },
    { appId: "reading", appTags: assembled.appTags },
  );
  const cleaned = stripModelThinking(raw);

  const title =
    extractXmlTag(cleaned, "book_title") ||
    params.pitch?.title ||
    (params.inspirationPrompt.trim().slice(0, 16) || "未命名同人志");
  const authorPenName =
    extractXmlTag(cleaned, "author_pen_name") ||
    params.pitch?.authorPenName ||
    "午夜观测站";
  const summary =
    extractXmlTag(cleaned, "book_summary") ||
    params.pitch?.blurb ||
    "故事由此刻展开。";
  const outline = extractXmlTag(cleaned, "book_outline") || cleaned;
  const coreSettings =
    extractXmlTag(cleaned, "core_settings") ||
    "严格贴合参演角色人设与关系底色，保持情绪张力与逻辑连贯。";
  const tagsBlock = extractXmlTag(cleaned, "book_tags");
  const extraTags = tagsBlock
    ? tagsBlock.split(/[、,，/\n]/).map(s => s.replace(/^#/, "").trim()).filter(Boolean)
    : [];
  const mergedTags = Array.from(
    new Set([
      ...(params.pitch?.tags ?? []),
      ...params.selectedTags,
      ...extraTags,
    ]),
  ).slice(0, 8);

  return {
    title: title.replace(/^[《「]|[》」]$/g, "").trim(),
    authorPenName: authorPenName.trim(),
    summary: summary.trim(),
    tags: mergedTags.length > 0 ? mergedTags : ["同人连载"],
    outline: outline.trim(),
    coreSettings: coreSettings.trim(),
    coverTheme: params.pitch?.coverTheme ?? pickCoverTheme(`${title}:${authorPenName}`),
    targetChapterHint: hintChapters,
  };
}

/** ③ 生成章节正文 + 强制伴生结构化摘要 + 作者有话说 + 2~3 条活人感读者评论 */
export async function generateNovelChapter(params: {
  book: NovelBook;
  existingChapters: NovelChapter[];
  userDirection?: string;
  carriedUrgeNotes?: string[];
  isFinale?: boolean;
}): Promise<{
  chapter: NovelChapter;
  generatedComments: NovelComment[];
  windowInfo: { foldedCount: number; fullCount: number };
}> {
  const { book, existingChapters } = params;
  const nextIndex = existingChapters.length;
  const nextChapterNo = nextIndex + 1;

  const windowAssembly = buildNovelMemoryWindow(
    existingChapters,
    book.windowThreshold,
    book.recentFullChapters,
  );

  const novelContext = [
    `书名：《${book.title}》`,
    `作者笔名：${book.authorPenName}`,
    `标签：${book.tags.join(" / ")}`,
    `简介：${book.summary}`,
    `核心设定与文风锚点：\n${book.coreSettings}`,
    `当前进度：准备撰写第 ${nextChapterNo} 章（此前已有 ${existingChapters.length} 章）`,
    `作者有话说与伪装评论区开关：${book.enableComments ? "开启（请同时输出 <author_note> 与 <reader_comments>）" : "关闭（无需输出 <author_note> 与 <reader_comments>）"}`,
  ].join("\n\n");

  const directiveParts: string[] = [];
  if (params.isFinale) {
    directiveParts.push(
      `【本轮为正式完结·结局章】请回收核心伏笔与情感主线，给《${book.title}》写一个完整、余韵悠长的正式大结局（第 ${nextChapterNo} 章），不要再留未完悬念。`,
    );
  } else if (nextChapterNo === 1) {
    directiveParts.push(
      `【开篇第 1 章】直接切入高氛围感场景，自然立住人物关系与核心冲突，文笔沉浸扎实（建议 1800~3000 字）。`,
    );
  } else {
    directiveParts.push(
      `【连载第 ${nextChapterNo} 章】紧扣上一章结尾与总大纲推进剧情，注意保持时间线、地点、称呼与伏笔前后一致（建议 1800~3000 字）。`,
    );
  }

  if (params.userDirection?.trim()) {
    directiveParts.push(`【读者/用户本轮走向微调】${params.userDirection.trim()}`);
  }
  if (params.carriedUrgeNotes && params.carriedUrgeNotes.length > 0) {
    directiveParts.push(
      `【评论区采纳的催更/点梗建议】\n${params.carriedUrgeNotes.map((n, i) => `${i + 1}. ${n}`).join("\n")}`,
    );
  }

  const assembled = assembleNovelPrompt({
    subTag: "novel_chapter",
    castMode: book.castMode,
    castMembers: book.castMembers,
    novelContext,
    novelOutline: book.outline,
    novelMemoryWindow: windowAssembly.memoryWindowText,
    novelRecentChapters: windowAssembly.recentChaptersText,
    novelDirective: directiveParts.join("\n\n"),
    worldBookActivationContext: [
      book.title,
      book.summary,
      book.outline,
      book.coreSettings,
      windowAssembly.recentChaptersText.slice(-1600),
      params.userDirection || "",
    ].join("\n"),
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.llmMessages,
    assembled.regexes,
    { characterName: assembled.characterName, userName: assembled.userName },
    { appId: "reading", appTags: assembled.appTags },
  );
  const cleaned = stripModelThinking(raw);

  const rawTitle = extractXmlTag(cleaned, "chapter_title");
  const rawBody = extractXmlTag(cleaned, "chapter_body");
  const rawSummary = extractXmlTag(cleaned, "chapter_summary");
  const rawAuthorNote = book.enableComments ? extractXmlTag(cleaned, "author_note") : null;
  const rawReaderComments = book.enableComments ? extractXmlTag(cleaned, "reader_comments") : null;

  const fallbackBody = cleaned
    .replace(
      /<(?:chapter_title|chapter_summary|author_note|reader_comments)\b[^>]*>[\s\S]*?<\/(?:chapter_title|chapter_summary|author_note|reader_comments)>/gi,
      "",
    )
    .replace(/<\/?(?:chapter_title|chapter_body|chapter_summary|author_note|reader_comments)\b[^>]*>/gi, "")
    .trim();

  const bodyText = (rawBody && rawBody.length >= 40 ? rawBody : fallbackBody).trim();
  const paragraphs = splitParagraphs(bodyText);
  if (paragraphs.length === 0) {
    throw new Error("章节正文生成为空，请稍后重试");
  }

  const chapterTitle =
    rawTitle?.replace(/^第\s*\d+\s*章[\s:：·-]*/, "").trim() ||
    (params.isFinale ? "终章·余韵" : `第${nextChapterNo}章`);
  const fallbackCastNames = book.castMembers.map(m => m.name).filter(Boolean);
  const summary = parseChapterSummaryBlock(rawSummary, bodyText, fallbackCastNames);

  const now = new Date().toISOString();
  const chapterId = makeNovelRecordId("nch");
  const owner = normalizeNovelOwnerUserId(book.ownerUserId);

  const chapter: NovelChapter = {
    id: chapterId,
    novelId: book.id,
    ownerUserId: owner,
    index: nextIndex,
    title: chapterTitle,
    paragraphs,
    wordCount: paragraphs.reduce((sum, p) => sum + p.replace(/\s+/g, "").length, 0),
    isFinale: params.isFinale === true,
    userDirection: params.userDirection?.trim() || undefined,
    summary,
    authorNote: rawAuthorNote?.trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };

  const generatedComments: NovelComment[] = [];
  if (book.enableComments && rawReaderComments) {
    const parsedComments = parseJsonLoose<unknown>(rawReaderComments);
    const list = Array.isArray(parsedComments) ? parsedComments : [];
    list.slice(0, 4).forEach((item, idx) => {
      if (!item || typeof item !== "object") return;
      const rec = item as Record<string, unknown>;
      const content = String(rec.content || "").trim();
      if (!content) return;
      const createdAt = new Date(Date.now() + idx * 1000).toISOString();
      generatedComments.push({
        id: makeNovelRecordId("ncmt"),
        novelId: book.id,
        chapterId,
        ownerUserId: owner,
        authorType: "reader",
        authorName: String(rec.authorName || rec.name || `匿名读者${idx + 1}`).trim().slice(0, 24),
        badge: typeof rec.badge === "string" && rec.badge.trim() ? rec.badge.trim().slice(0, 14) : undefined,
        content,
        likes: Math.max(1, Math.min(999, Number(rec.likes) || Math.floor(12 + Math.random() * 140))),
        replies: [],
        createdAt,
      });
    });
  }

  return {
    chapter,
    generatedComments,
    windowInfo: {
      foldedCount: windowAssembly.foldedCount,
      fullCount: windowAssembly.fullCount,
    },
  };
}

/** ④ 评论区轻量互动：回复任意读者或作者后，触发该读者/作者下场接梗讨论 */
export async function generateNovelCommentReply(params: {
  book: NovelBook;
  chapter: NovelChapter;
  targetType: "author" | "reader";
  targetName: string;
  targetOriginalText: string;
  threadHistory: Array<{ authorName: string; content: string }>;
  userReplyContent: string;
  isUrge?: boolean;
}): Promise<string> {
  const historyLines = params.threadHistory
    .slice(-8)
    .map(item => `${item.authorName}：${item.content}`)
    .join("\n");

  const novelContext = [
    `书名：《${params.book.title}》`,
    `作者笔名：${params.book.authorPenName}`,
    `标签：${params.book.tags.join(" / ")}`,
    `当前章节：第 ${params.chapter.index + 1} 章《${params.chapter.title}》`,
    `本章剧情摘要：\n${formatChapterSummaryText(params.chapter.summary)}`,
    params.chapter.authorNote ? `作者有话说：${params.chapter.authorNote}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const directive = [
    `【当前下场回复身份】${params.targetType === "author" ? `本书作者「${params.book.authorPenName}」` : `同人站活人读者「${params.targetName}」`}`,
    `【原楼层内容】${params.targetName}：${params.targetOriginalText}`,
    historyLines ? `【此前楼中楼】\n${historyLines}` : "",
    `【用户刚刚的回复${params.isUrge ? "（附带催更）" : ""}】${params.userReplyContent}`,
    "请以该身份自然接梗回复 1~3 句，活人感强、贴合本章剧情，不要出戏。",
  ]
    .filter(Boolean)
    .join("\n\n");

  const assembled = assembleNovelPrompt({
    subTag: "novel_comment_reply",
    castMode: params.book.castMode,
    castMembers: params.book.castMembers,
    novelContext,
    novelDirective: directive,
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.llmMessages,
    assembled.regexes,
    { characterName: assembled.characterName, userName: assembled.userName },
    { appId: "reading", appTags: assembled.appTags },
  );
  const cleaned = stripModelThinking(raw);
  const replyText = extractXmlTag(cleaned, "reply_content") || cleaned;
  return replyText.replace(/^["「]|["」]$/g, "").trim() || "哈哈哈哈收到收到，马上安排！";
}
