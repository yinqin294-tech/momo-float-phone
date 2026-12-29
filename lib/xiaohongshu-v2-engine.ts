// lib/xiaohongshu-v2-engine.ts
// 小红书 v2 统一 AI 引擎（Phase 1）：
// 1. 世界观上下文格式化 + AI 一键生成专属世界观；
// 2. 100% 统一走 assemblePromptPayload + 当前激活预设 + 角色完整人设 + 世界书 + 记忆，严禁升级 BUILTIN_PRESET_VERSION；
// 3. 角色首次点击按需懒加载生成小红书档案/唯一号/初始笔记，并由角色按人设自主决定是否隐藏马甲或另养小号。

import { jsonrepair } from "jsonrepair";
import { loadCharacters } from "./character-storage";
import type { Character } from "./character-types";
import { ChatEngineError, sendLLMRequest } from "./chat-engine";
import { getActiveChatActor } from "./chat-scope-storage";
import { makeCharEntityId, makeUserEntityId } from "./entity-id";
import { assemblePromptPayload, type AssemblerInput, type LLMMessage } from "./llm-prompt-assembler";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { loadMemoryConfig } from "./memory-storage";
import {
  loadApiConfigs,
  loadBindingConfig,
  loadPresets,
  loadRegexes,
  loadUserIdentities,
  loadWorldBooks,
  resolveBinding,
} from "./settings-storage";
import type { ApiConfig, PresetConfig, Prompt, RegexConfig } from "./settings-types";
import { prepareShortTermContext } from "./short-term-assembler";
import { cleanStreamText } from "./stream-preview";
import { DEFAULT_XIAOHONGSHU_BILINGUAL_PROMPT, resolveBilingualPrompt } from "./bilingual-prompt-defaults";
import { makeXiaohongshuComment, makeXiaohongshuNpcId } from "./xiaohongshu-storage";
import type { XiaohongshuSettings, XiaohongshuTone } from "./xiaohongshu-types";
import {
  computeXhsWorldviewHash,
  generateUniqueXhsId,
  loadXhsAccountsBucket,
  loadXhsCoreBucket,
  pickXhsDefaultAvatar,
  resolveCurrentXhsOwnerUserId,
  upsertGeneratedCharacterXhsBundle,
} from "./xiaohongshu-v2-storage";
import {
  DEFAULT_XHS_CUSTOM_WORLDVIEW,
  type XhsAccountProfile,
  type XhsCharacterIdentityStrategy,
  type XhsCustomWorldview,
  type XhsNoteV2,
  type XhsWorldviewConfig,
} from "./xiaohongshu-v2-types";

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function cleanText(value: unknown, maxLength: number): string {
  return String(value ?? "")
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, maxLength);
}

function cleanMultiline(value: unknown, maxLength: number): string {
  return cleanText(value, maxLength)
    .replace(/\r\n?/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n");
}

function parseNonNegativeInt(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(/[,，\s]/g, ""));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n);
}

function resolveGlobalApiConfig(): ApiConfig | null {
  const configs = loadApiConfigs();
  const binding = loadBindingConfig();
  if (binding.globalDefaults.apiConfigId) {
    const bound = configs.find(config => config.id === binding.globalDefaults.apiConfigId);
    if (bound) return bound;
  }
  return configs.find(c => c.apiKey?.trim() || c.baseUrl?.trim()) ?? configs[0] ?? null;
}

function parseLooseJsonObject(raw: string): Record<string, unknown> {
  const stripped = cleanStreamText(raw, {
    stripXmlTags: ["think", "thinking", "analysis", "reasoning"],
  })
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("模型未返回有效 JSON 对象");
  }
  const parsed = JSON.parse(jsonrepair(stripped.slice(start, end + 1)));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("返回 JSON 不是对象结构");
  }
  return parsed as Record<string, unknown>;
}

// ── 1. 世界观上下文构造与 AI 一键生成 ────────────────────────────────────────

export function formatXhsWorldviewContext(worldview: XhsWorldviewConfig): string {
  if (worldview.mode === "default") {
    return [
      "<xhs_worldview>",
      "模式：默认现实生态（直接承接当下真实互联网小红书氛围 + 已有角色卡与世界书设定）",
      "平台气质：碎片化、去精致化、口语化、有生活烟火气，包含吐槽、种草、求助、日常、探店、情感与热梗。",
      "</xhs_worldview>",
    ].join("\n");
  }
  const w = worldview.customWorld;
  return [
    "<xhs_worldview>",
    `模式：自定义专属世界观「${w.name}」`,
    w.keywords.length > 0 ? `核心关键词：${w.keywords.join("、")}` : "",
    `时代与背景设定：${w.eraAndSetting}`,
    `小红书生态与平台文化：${w.platformCulture}`,
    `常见路人/大V画像：${w.npcArchetypes}`,
    w.tabooOrRules ? `世界观规则与边界：${w.tabooOrRules}` : "",
    "硬性要求：所有账号名、IP 属地、话题标签、笔记内容、热梗、路人评论与互动必须严格贴合上述小红书世界观。",
    "</xhs_worldview>",
  ].filter(Boolean).join("\n");
}

export async function generateXhsWorldviewWithAI(input: {
  keywords: string[];
  seedDescription?: string;
}): Promise<XhsCustomWorldview> {
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) {
    throw new ChatEngineError("未配置可用 LLM API，请先前往「设置 → API 设置」配置。");
  }
  const keywordText = input.keywords.map(k => k.trim()).filter(Boolean).join("、");
  const seed = (input.seedDescription || "").trim();
  if (!keywordText && !seed) {
    throw new ChatEngineError("请至少输入 1 个关键词或一段背景想法。");
  }

  const systemPrompt = [
    "你是虚拟手机「小红书」APP 的世界观架构师。",
    "请根据用户给出的关键词与背景想法，生成一套高拟真、活人感极强的小红书社区世界观设定。",
    "要求：",
    "- 必须具体到平台上的真实话题、黑话、吃瓜文化、热门分区、典型路人与大 V 画像，让人一眼觉得这个世界真的有小红书在运转；",
    "- 语言凝练有画面感，不空泛，不写官话；",
    "- 只输出严格 JSON 对象，不要输出 Markdown 代码块或任何解释：",
    '{"name":"世界观短名（4~16字）","eraAndSetting":"时代背景、城市格局与社会氛围（80~240字）","platformCulture":"该世界里小红书的主流话题、黑话热梗、热门板块与讨论氛围（80~240字）","npcArchetypes":"典型路人、博主、瓜主、粉丝与黑粉的身份画像（60~180字）","tabooOrRules":"该世界观下需要遵守的合理性边界（30~100字）"}',
  ].join("\n");

  const userPrompt = [
    keywordText ? `关键词：${keywordText}` : "",
    seed ? `补充想法：${seed}` : "",
    "请直接输出严格 JSON。",
  ].filter(Boolean).join("\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: systemPrompt, _debugMeta: { marker: "xhs_worldview_gen_sys" } },
      { role: "user", content: userPrompt, _debugMeta: { marker: "xhs_worldview_gen_user" } },
    ],
    [],
    { characterName: "小红书世界观生成器" },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "worldview_gen"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  return {
    name: cleanText(parsed.name, 40) || keywordText.slice(0, 16) || DEFAULT_XHS_CUSTOM_WORLDVIEW.name,
    keywords: input.keywords.map(k => cleanText(k, 24)).filter(Boolean).slice(0, 12),
    eraAndSetting: cleanMultiline(parsed.eraAndSetting, 1200) || seed || DEFAULT_XHS_CUSTOM_WORLDVIEW.eraAndSetting,
    platformCulture: cleanMultiline(parsed.platformCulture, 1200) || DEFAULT_XHS_CUSTOM_WORLDVIEW.platformCulture,
    npcArchetypes: cleanMultiline(parsed.npcArchetypes, 1200) || DEFAULT_XHS_CUSTOM_WORLDVIEW.npcArchetypes,
    tabooOrRules: cleanMultiline(parsed.tabooOrRules, 600) || undefined,
    generatedBy: "ai",
    updatedAt: new Date().toISOString(),
  };
}

// ── 2. 100% 统一预设装配器（不升级 BUILTIN_PRESET_VERSION！） ────────────────

function buildBilingualInstruction(settings?: XiaohongshuSettings): string {
  const prompt = resolveBilingualPrompt(
    settings?.bilingualTranslationEnabled !== false,
    settings?.bilingualTranslationPrompt,
    DEFAULT_XIAOHONGSHU_BILINGUAL_PROMPT,
  );
  if (!prompt) return "";
  return [
    "<xiaohongshu_bilingual_text_instruction>",
    prompt,
    "</xiaohongshu_bilingual_text_instruction>",
  ].join("\n");
}

function attachRuntimeTaskPromptToPreset(
  basePreset: PresetConfig | null,
  taskIdentifier: string,
  taskName: string,
  taskContent: string,
  taskTags: string[],
): PresetConfig | null {
  if (!basePreset) return null;
  const runtimePrompt: Prompt = {
    identifier: taskIdentifier,
    name: taskName,
    role: "system",
    content: taskContent,
    injection_position: 0,
    injection_depth: 0,
    enabled: true,
    tags: taskTags,
  };
  return {
    ...basePreset,
    prompt_order: [
      ...(basePreset.prompt_order || []).filter(entry => entry.identifier !== taskIdentifier),
      { identifier: taskIdentifier, enabled: true },
    ],
    prompts: [
      ...(basePreset.prompts || []).filter(entry => entry.identifier !== taskIdentifier),
      runtimePrompt,
    ],
  };
}

export async function assembleXhsCharacterTaskPayload(params: {
  characterId: string;
  ownerUserId?: string;
  taskIdentifier: string;
  taskName: string;
  taskTags: string[];
  taskInstruction: string;
  extraWorldBookContext?: string;
}): Promise<{
  character: Character;
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  messages: LLMMessage[];
  userName: string;
}> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const character = loadCharacters().find(item => item.id === params.characterId);
  if (!character) {
    throw new ChatEngineError("找不到指定角色。");
  }

  const bindings = loadBindingConfig();
  const activeSlot = resolveBinding(bindings, character.id, "xiaohongshu");
  const apiConfigs = loadApiConfigs();
  const apiConfig =
    (activeSlot.apiConfigId ? apiConfigs.find(c => c.id === activeSlot.apiConfigId) ?? null : null) ??
    resolveGlobalApiConfig();
  if (!apiConfig) {
    throw new ChatEngineError("未配置可用 LLM API，请先在「设置 → API 设置」中配置。");
  }

  const presets = loadPresets();
  let preset = activeSlot.presetId ? presets.find(item => item.id === activeSlot.presetId) ?? null : null;
  if (!preset) preset = presets.find(item => item.builtIn) ?? null;

  const runtimePreset = attachRuntimeTaskPromptToPreset(
    preset,
    params.taskIdentifier,
    params.taskName,
    params.taskInstruction,
    params.taskTags,
  );

  const worldBooks = (activeSlot.worldBookIds || [])
    .map(id => loadWorldBooks().find(book => book.id === id))
    .filter((book): book is NonNullable<typeof book> => Boolean(book));
  const regexes = (activeSlot.regexIds || [])
    .map(id => loadRegexes().find(regex => regex.id === id))
    .filter((regex): regex is RegexConfig => Boolean(regex));

  const userIdentity =
    loadUserIdentities().find(u => u.id === ownerUserId) ??
    getActiveChatActor().ownerIdentity ??
    null;
  const targetUserEntityId = userIdentity?.id ? makeUserEntityId(userIdentity.id) : null;

  const core = loadXhsCoreBucket(ownerUserId);
  const prepared = prepareShortTermContext(character.id, "xiaohongshu", {
    targetUserId: targetUserEntityId,
    allowedUserIds: targetUserEntityId ? [targetUserEntityId] : undefined,
  });

  const activationText = [
    prepared.wbActivationContext,
    formatXhsWorldviewContext(core.worldview),
    params.extraWorldBookContext || "",
  ].filter(Boolean).join("\n\n");

  const memConfig = loadMemoryConfig();
  const [memories, coreMemories] = await Promise.all([
    retrieveMemoriesForPrompt(character.id, activationText, memConfig).catch(() => []),
    retrieveCoreMemoriesForPrompt(character.id, memConfig).catch(() => []),
  ]);

  const input: AssemblerInput = {
    character,
    history: [],
    preset: runtimePreset,
    worldBooks,
    regexes,
    userIdentity,
    userName: userIdentity?.name || "用户",
    targetUserId: targetUserEntityId,
    allowedUserIds: targetUserEntityId ? [targetUserEntityId] : undefined,
    appId: "xiaohongshu",
    appTags: params.taskTags,
    longTermMemories: formatLongTermMemories(memories),
    coreMemories: formatCoreMemories(coreMemories),
    worldBookActivationContext: activationText,
    recentBlocks: prepared.recentBlocks,
    unifiedRecentItems: prepared.unifiedRecentItems,
    xiaohongshuBilingualInstruction: buildBilingualInstruction(core.settings),
  };

  const messages = assemblePromptPayload(input);
  // 若用户没有配置任何预设对象（极端兜底），仍保证任务指令附带在消息尾部
  if (!runtimePreset) {
    messages.push({
      role: "system",
      content: params.taskInstruction,
      _debugMeta: { marker: params.taskIdentifier },
    });
  }

  return {
    character,
    apiConfig,
    preset,
    regexes,
    messages,
    userName: userIdentity?.name || "用户",
  };
}

// ── 3. 角色首次点击按需懒加载生成小红书账号（含自主藏马甲决策） ──────────────

type ParsedGeneratedAccountSpec = {
  xhsId?: string;
  nickname: string;
  bio: string;
  gender: string;
  ipLocation: string;
  verifiedTitle?: string;
  tags: string[];
  followerCount: number;
  followingCount: number;
  likedAndSavedCount: number;
  wealthLevel: number;
  maskReason?: string;
  notes: Array<{
    type: "post" | "video";
    title: string;
    body: string;
    imageDescription?: string;
    videoDescription?: string;
    coverIcon: string;
    tags: string[];
    likeCount: number;
    saveCount: number;
    commentCount: number;
    comments: Array<{ authorName: string; text: string; replyToIndex?: number }>;
  }>;
};

function normalizeGeneratedAccountSpec(raw: unknown, fallbackNickname: string): ParsedGeneratedAccountSpec {
  const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const rawNotes = Array.isArray(rec.notes) ? rec.notes : [];
  const notes = rawNotes
    .filter((n): n is Record<string, unknown> => Boolean(n && typeof n === "object"))
    .map((n) => {
      const type: "post" | "video" = n.type === "video" ? "video" : "post";
      const title = cleanText(n.title, 80);
      const body = cleanMultiline(n.body, 2000);
      const rawComments = Array.isArray(n.comments) ? n.comments : [];
      const comments = rawComments
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
        .map((c) => ({
          authorName: cleanText(c.authorName ?? c.author, 40) || "小红薯网友",
          text: cleanMultiline(c.text ?? c.content, 400),
          replyToIndex: typeof c.replyToIndex === "number" ? c.replyToIndex : undefined,
        }))
        .filter(c => Boolean(c.text))
        .slice(0, 6);
      const likeCount = parseNonNegativeInt(n.likeCount, 18);
      const saveCount = parseNonNegativeInt(n.saveCount, Math.round(likeCount * 0.35));
      const commentCount = Math.max(comments.length, parseNonNegativeInt(n.commentCount, comments.length));
      return {
        type,
        title: title || body.slice(0, 20) || "日常随手记",
        body: body || title,
        imageDescription: type === "post" ? (cleanMultiline(n.imageDescription, 400) || undefined) : undefined,
        videoDescription: type === "video" ? (cleanMultiline(n.videoDescription ?? n.imageDescription, 400) || undefined) : undefined,
        coverIcon: cleanText(n.coverIcon, 6) || (type === "video" ? "▶" : "✦"),
        tags: Array.isArray(n.tags)
          ? n.tags.map(t => cleanText(t, 18)).filter(Boolean).slice(0, 5)
          : [],
        likeCount,
        saveCount,
        commentCount,
        comments,
      };
    })
    .filter(n => Boolean(n.title || n.body))
    .slice(0, 4);

  const followerCount = parseNonNegativeInt(rec.followerCount, 86);
  const likedAndSavedCount = parseNonNegativeInt(
    rec.likedAndSavedCount,
    notes.reduce((sum, item) => sum + item.likeCount + item.saveCount, 0) + Math.round(followerCount * 1.6),
  );
  return {
    xhsId: cleanText(rec.xhsId, 24) || undefined,
    nickname: cleanText(rec.nickname, 40) || fallbackNickname,
    bio: cleanMultiline(rec.bio, 160) || "暂无简介",
    gender: cleanText(rec.gender, 12) || "♀",
    ipLocation: cleanText(rec.ipLocation, 24) || "上海",
    verifiedTitle: cleanText(rec.verifiedTitle, 40) || undefined,
    tags: Array.isArray(rec.tags) ? rec.tags.map(t => cleanText(t, 16)).filter(Boolean).slice(0, 5) : [],
    followerCount,
    followingCount: parseNonNegativeInt(rec.followingCount, 24),
    likedAndSavedCount,
    wealthLevel: Math.max(1, Math.min(60, parseNonNegativeInt(rec.wealthLevel, 6))),
    maskReason: cleanText(rec.maskReason, 160) || undefined,
    notes,
  };
}

function buildNotesFromGeneratedSpec(
  spec: ParsedGeneratedAccountSpec,
  account: XhsAccountProfile,
  character: Character,
  isHiddenMask: boolean,
): XhsNoteV2[] {
  const tones: XiaohongshuTone[] = ["ivory", "mist", "blush", "graphite"];
  return spec.notes.map((item, idx) => {
    const noteId = makeId(item.type === "video" ? "xhs_char_v" : "xhs_char_n");
    const createdAt = new Date(Date.now() - (idx + 1) * 1000 * 60 * 60 * (4 + idx * 5)).toISOString();
    const comments = item.comments.map((c, cIdx) => {
      const isSelf = c.authorName === account.nickname || (!isHiddenMask && c.authorName === character.name);
      const replyTargetId =
        typeof c.replyToIndex === "number" && c.replyToIndex >= 0 && c.replyToIndex < cIdx
          ? `${noteId}_comment_${c.replyToIndex + 1}`
          : undefined;
      return {
        ...makeXiaohongshuComment({
          noteId,
          authorType: isSelf ? "character" : "npc",
          authorId: isSelf ? (isHiddenMask ? account.id : character.id) : makeXiaohongshuNpcId(c.authorName),
          authorName: isSelf ? account.nickname : c.authorName,
          text: c.text,
          replyToCommentId: replyTargetId,
          unread: false,
        }),
        id: `${noteId}_comment_${cIdx + 1}`,
      };
    });

    return {
      id: noteId,
      type: item.type,
      feedScope: "discover",
      // 隐藏马甲发布的内容在外观层面不暴露 characterId 给 UI 头像映射，通过 authorAccountId + hiddenCharacterId 精准索引
      source: isHiddenMask ? "npc" : "character",
      authorId: isHiddenMask ? account.id : character.id,
      authorAccountId: account.id,
      authorXhsId: account.xhsId,
      hiddenCharacterId: isHiddenMask ? character.id : undefined,
      authorName: account.nickname,
      title: item.title,
      body: item.body,
      imageDescription: item.imageDescription,
      videoDescription: item.videoDescription,
      coverIcon: item.coverIcon,
      tone: tones[idx % tones.length],
      tags: item.tags,
      likeCount: item.likeCount,
      saveCount: item.saveCount,
      commentCount: Math.max(item.commentCount, comments.length),
      liked: false,
      saved: false,
      recentLikeNames: comments.slice(0, 2).map(c => c.authorName),
      recentSaveNames: comments.slice(0, 1).map(c => c.authorName),
      comments,
      createdAt,
      updatedAt: createdAt,
    };
  });
}

export type GenerateCharacterXhsProfileResult = {
  characterId: string;
  strategy: XhsCharacterIdentityStrategy;
  publicAccount: XhsAccountProfile | null;
  hiddenAccounts: XhsAccountProfile[];
  generatedNotesCount: number;
};

/**
 * 角色首次点击按需懒加载生成小红书账号（完整走 assemblePromptPayload + 当前激活预设 + 角色卡 + 世界书 + 记忆）
 */
export async function generateCharacterXhsProfileOnDemand(params: {
  characterId: string;
  ownerUserId?: string;
  forceRegenerate?: boolean;
}): Promise<GenerateCharacterXhsProfileResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const core = loadXhsCoreBucket(ownerUserId);
  const existingBucket = loadXhsAccountsBucket(ownerUserId);
  const worldviewContext = formatXhsWorldviewContext(core.worldview);
  const worldviewHash = computeXhsWorldviewHash(core.worldview);

  const taskInstruction = [
    "<xiaohongshu_character_profile_init>",
    "你正在以 {{char}} 的真实视角与人设，初始化 {{char}} 在「小红书」APP 里的账号生态。",
    worldviewContext,
    "",
    "核心决策（请完全遵循 {{char}} 的性格、职业/社会地位、社交习惯与和 {{user}} 的当前关系自主决定，禁止一刀切）：",
    "1. identityStrategy（三选一）：",
    '   - "public_only"：高调、直球、大方分享日常或公众身份，只用一个公开大号；',
    '   - "public_and_hidden_alt"：对外经营一个公开大号，同时私下另养一个不公开身份的隐身小号（用于吐槽、暗中视奸、发私密碎碎念或假装路人冲浪）；',
    '   - "hidden_mask_only"：闷骚、傲娇、极度注重隐私、有顾忌或不想让熟人轻易认出，不公开大号，只披一个伪装马甲号在小红书活动。',
    "2. 隐藏马甲防剧透要求：",
    "   - 凡是隐藏马甲（hiddenAlt 或 hidden_mask_only 的账号），网名与简介必须像真实陌生小红书网友，严禁直接包含 {{char}} 的真名或暴露“这是XX的小号”；",
    "   - 可以通过说话语气、IP 属地、兴趣癖好、细微生活线索留出暗线，让细心的人自己察觉。",
    "3. 真实粉丝量级与财富等级：",
    "   - 粉丝数/关注数/获赞数必须贴合 {{char}} 的现实身份（普通人几十到几百，专业圈小博主几千到几万，明星/顶流/网红几十万到数百万，禁止胡乱填不合人设的数字）；",
    "   - wealthLevel（1~60）体现 {{char}} 在直播间打赏消费的潜在阔绰度（手头紧/节俭 1~8，普通 6~18，宽裕 18~35，极富/阔绰 35~58）。",
    "4. 初始笔记（每个账号生成 2~3 条）：",
    "   - 碎片化、活人感、口语化，贴合 {{char}} 近期生活、记忆与当前小红书世界观，每条带 2~4 条自然路人评论（禁止路人知道 {{char}} 隐私，除非是公众人物）。",
    "",
    "请严格只输出以下 JSON 对象（不要输出 Markdown 代码块、不要输出解释）：",
    "{",
    '  "identityStrategy": "public_only | public_and_hidden_alt | hidden_mask_only",',
    '  "strategyReason": "内部人设理由（1句话）",',
    '  "publicAccount": {',
    '    "xhsId": "9位数字或贴合人设的字母数字ID（如 lin_0421 或 839201456）",',
    '    "nickname": "大号昵称",',
    '    "bio": "简介",',
    '    "gender": "♂或♀",',
    '    "ipLocation": "IP属地（贴合角色所在城市或世界观地点）",',
    '    "verifiedTitle": "可选认证头衔，无则留空字符串",',
    '    "tags": ["标签1", "标签2"],',
    '    "followerCount": 1280,',
    '    "followingCount": 64,',
    '    "likedAndSavedCount": 8900,',
    '    "wealthLevel": 18,',
    '    "notes": [',
    '      {',
    '        "type": "post",',
    '        "title": "标题",',
    '        "body": "正文",',
    '        "imageDescription": "配图画面描写",',
    '        "coverIcon": "☕",',
    '        "tags": ["日常"],',
    '        "likeCount": 120,',
    '        "saveCount": 34,',
    '        "commentCount": 18,',
    '        "comments": [{"authorName": "路人网名", "text": "评论内容"}]',
    '      }',
    "    ]",
    "  },",
    '  "hiddenAccount": {',
    '    "xhsId": "另一个随机9位数字ID",',
    '    "nickname": "完全看不出真名的伪装网名",',
    '    "bio": "伪装简介",',
    '    "gender": "♂或♀",',
    '    "ipLocation": "IP属地",',
    '    "tags": ["碎碎念"],',
    '    "followerCount": 12,',
    '    "followingCount": 38,',
    '    "likedAndSavedCount": 45,',
    '    "wealthLevel": 22,',
    '    "maskReason": "为什么要披马甲的内部理由",',
    '    "notes": []',
    "  }",
    "}",
    "说明：当 identityStrategy 为 public_only 时可省略 hiddenAccount；为 hidden_mask_only 时可省略 publicAccount 并必须提供 hiddenAccount；为 public_and_hidden_alt 时两者都必须提供。",
    "{{xiaohongshuBilingualInstruction}}",
    "</xiaohongshu_character_profile_init>",
  ].join("\n");

  const assembled = await assembleXhsCharacterTaskPayload({
    characterId: params.characterId,
    ownerUserId,
    taskIdentifier: "xhs_v2_character_profile_init",
    taskName: "▸ 小红书 v2 · 角色档案初始化",
    taskTags: ["xiaohongshu", "xhs_profile_init"],
    taskInstruction,
    extraWorldBookContext: "小红书 账号 马甲 社交平台 主页",
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: `小红书初始化:${assembled.character.name}`, userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_profile_init"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  const rawStrategy = String(parsed.identityStrategy || "").trim();
  let strategy: XhsCharacterIdentityStrategy =
    rawStrategy === "public_and_hidden_alt"
      ? "public_and_hidden_alt"
      : rawStrategy === "hidden_mask_only"
        ? "hidden_mask_only"
        : "public_only";

  const hasPublicPayload = Boolean(parsed.publicAccount && typeof parsed.publicAccount === "object");
  const hasHiddenPayload = Boolean(parsed.hiddenAccount && typeof parsed.hiddenAccount === "object");
  if (strategy === "hidden_mask_only" && !hasHiddenPayload && hasPublicPayload) {
    strategy = "public_only";
  } else if (strategy === "public_only" && !hasPublicPayload && hasHiddenPayload) {
    strategy = "hidden_mask_only";
  }

  const now = new Date().toISOString();
  const createdAccounts: XhsAccountProfile[] = [];
  const createdNotes: XhsNoteV2[] = [];
  let publicAccount: XhsAccountProfile | null = null;
  const hiddenAccounts: XhsAccountProfile[] = [];

  if (strategy === "public_only" || strategy === "public_and_hidden_alt") {
    const pubSpec = normalizeGeneratedAccountSpec(parsed.publicAccount, assembled.character.name);
    const mainAccId = `char_${assembled.character.id}_main`;
    const mainAccount: XhsAccountProfile = {
      id: mainAccId,
      xhsId: generateUniqueXhsId(existingBucket, pubSpec.xhsId, `char:${assembled.character.id}:main`, mainAccId),
      kind: "character_main",
      ownerUserId,
      linkedCharacterId: assembled.character.id,
      nickname: pubSpec.nickname,
      avatar: assembled.character.avatar || pickXhsDefaultAvatar(`char:${assembled.character.id}`),
      bio: pubSpec.bio,
      gender: pubSpec.gender,
      ipLocation: pubSpec.ipLocation,
      verifiedTitle: pubSpec.verifiedTitle,
      tags: pubSpec.tags,
      followerCount: pubSpec.followerCount,
      followingCount: pubSpec.followingCount,
      likedAndSavedCount: pubSpec.likedAndSavedCount,
      wealthLevel: pubSpec.wealthLevel,
      identityMask: {
        isHidden: false,
        exposedToUser: true,
      },
      generationState: "generated",
      generatedWorldviewHash: worldviewHash,
      identityStrategy: strategy,
      hasAltAccount: strategy === "public_and_hidden_alt" && hasHiddenPayload,
      createdAt: now,
      updatedAt: now,
    };
    publicAccount = mainAccount;
    createdAccounts.push(mainAccount);
    createdNotes.push(...buildNotesFromGeneratedSpec(pubSpec, mainAccount, assembled.character, false));
  }

  if (strategy === "hidden_mask_only" || (strategy === "public_and_hidden_alt" && hasHiddenPayload)) {
    const hiddenRaw = hasHiddenPayload ? parsed.hiddenAccount : parsed.publicAccount;
    const maskSpec = normalizeGeneratedAccountSpec(hiddenRaw, `momo_${Math.floor(1000 + Math.random() * 9000)}`);
    const altAccId = `char_${assembled.character.id}_alt_1`;
    const maskAccount: XhsAccountProfile = {
      id: altAccId,
      xhsId: generateUniqueXhsId(existingBucket, maskSpec.xhsId, `char:${assembled.character.id}:mask`, altAccId),
      kind: "character_alt",
      ownerUserId,
      linkedCharacterId: assembled.character.id,
      nickname: maskSpec.nickname,
      // 藏马甲严格使用独立伪装头像，绝不使用角色真头像防剧透
      avatar: pickXhsDefaultAvatar(`mask:${assembled.character.id}:${maskSpec.nickname}`),
      bio: maskSpec.bio,
      gender: maskSpec.gender,
      ipLocation: maskSpec.ipLocation,
      tags: maskSpec.tags,
      followerCount: maskSpec.followerCount,
      followingCount: maskSpec.followingCount,
      likedAndSavedCount: maskSpec.likedAndSavedCount,
      wealthLevel: maskSpec.wealthLevel,
      identityMask: {
        isHidden: true,
        maskReason: maskSpec.maskReason || cleanText(parsed.strategyReason, 160) || "不想被熟人直接认出",
        exposedToUser: false,
      },
      generationState: "generated",
      generatedWorldviewHash: worldviewHash,
      identityStrategy: strategy,
      createdAt: now,
      updatedAt: now,
    };
    if (publicAccount) {
      publicAccount.altAccountIds = [altAccId];
    }
    hiddenAccounts.push(maskAccount);
    createdAccounts.push(maskAccount);
    createdNotes.push(...buildNotesFromGeneratedSpec(maskSpec, maskAccount, assembled.character, true));
  }

  upsertGeneratedCharacterXhsBundle(ownerUserId, {
    characterId: assembled.character.id,
    strategy,
    accounts: createdAccounts,
    notes: createdNotes,
    replaceExisting: params.forceRegenerate === true,
  });

  // 触达实体 ID 辅助检查（保持多用户规范导入使用）
  void makeCharEntityId(assembled.character.id);

  return {
    characterId: assembled.character.id,
    strategy,
    publicAccount,
    hiddenAccounts,
    generatedNotesCount: createdNotes.length,
  };
}
