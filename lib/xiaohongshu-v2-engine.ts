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
import { stripXmlTagBlocks } from "./stream-preview";
import {
  DEFAULT_GROUP_ACTIVITY_PROTOCOL_TEXT,
  applyGroupActivityOpsFromAI,
  buildGroupActivityPromptContext,
  formatGroupChainForHistory,
  formatGroupPollForHistory,
  getGroupChainById,
  getGroupPollById,
  parseGroupActivityProtocols,
  resolveGroupActivityProtocolInstruction,
  stripGroupActivityProtocols,
} from "./group-activity";
import { DEFAULT_XIAOHONGSHU_BILINGUAL_PROMPT, resolveBilingualPrompt } from "./bilingual-prompt-defaults";
import { makeXiaohongshuComment, makeXiaohongshuNpcId } from "./xiaohongshu-storage";
import {
  DEFAULT_XIAOHONGSHU_NPC_DM_REPLY_PROMPT,
  DEFAULT_XIAOHONGSHU_NPC_FAN_GROUP_PROMPT,
  DEFAULT_XIAOHONGSHU_NPC_HOT_TRENDS_PROMPT,
  DEFAULT_XIAOHONGSHU_NPC_PROFILE_GEN_PROMPT,
  DEFAULT_XIAOHONGSHU_NPC_TREND_NOTES_PROMPT,
  type XiaohongshuSettings,
  type XiaohongshuTone,
} from "./xiaohongshu-types";
import {
  recordXiaohongshuDmEvent,
  recordXiaohongshuFanGroupEvent,
  recordXiaohongshuMaskExposedEvent,
} from "./xiaohongshu-memory";
import { buildXhsStickerPromptHint, formatXhsStickerPlainPreview } from "./xiaohongshu-stickers";
import {
  addPeerFollowerToSocialBucket,
  appendDmMessageV2,
  appendFanGroupMessagesV2,
  appendNotesToXhsHotTrend,
  buildXhsHotTrendsPromptBlock,
  canAccountCommentNote,
  canAccountViewNote,
  collectAllXhsAccountDisplayNames,
  computeXhsWorldviewHash,
  findMatchingCharacterForXhsActor,
  findXhsAccountForActor,
  generateUniqueXhsId,
  getActiveXhsUserAccount,
  getCharacterXhsRosterEntry,
  isCharacterInOwnerXhsWorld,
  isOtherUserXhsAccount,
  isXhsAccountHiddenMask,
  listNotesByAccountId,
  loadXhsAccountsBucket,
  loadXhsContentBucket,
  loadXhsCoreBucket,
  loadXhsSocialBucket,
  markXhsAccountMaskExposed,
  pickXhsDefaultAvatar,
  recallDmMessageV2,
  resolveCurrentXhsOwnerUserId,
  resolveXhsAccountAvatar,
  resolveXhsWorldviewIdForOwner,
  saveXhsHotTrends,
  syncFanGroupActivitySnapshotV2,
  upsertGeneratedCharacterXhsBundle,
  upsertGeneratedNpcAccountAndNotes,
} from "./xiaohongshu-v2-storage";
import {
  ensureLightweightXhsAccountForImportantNpc,
  listImportantNpcsForCharacterInXhs,
} from "./xiaohongshu-relation-bridge";
import type { XiaohongshuComment, XiaohongshuNote } from "./xiaohongshu-types";
import {
  DEFAULT_XHS_CUSTOM_WORLDVIEW,
  type XhsAccountProfile,
  type XhsCharacterIdentityStrategy,
  type XhsCustomWorldview,
  type XhsDmThreadV2,
  type XhsFanGroupV2,
  type XhsHotTrend,
  type XhsNoteV2,
  type XhsTextVideoScene,
  type XhsTextVideoScript,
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
  const stripped = stripXmlTagBlocks(raw || "", ["think", "thinking", "analysis", "reasoning"])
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

export const DEFAULT_XHS_LIVE_DIRECTOR_RULE_TEXT = [
  "<xiaohongshu_v2_live_director_and_stage>",
  "你正在协同驱动小红书「视频露脸直播」与「语音声控/电台直播」双模式生态，须遵守以下导演与舞台规范：",
  "1. 双模式氛围区分：",
  "   - 视频直播（video）：可产出简短、有镜头感的画面微字幕 stageCaption（8~28字）；仅当画面发生明显视觉变化（换装、大幅凑近镜头、展示道具/宠物、PK 整活惩罚、灯光或场景切换）时才将 sceneChangeDetected 设为 true 并给出具体 sceneVisualPrompt，普通聊天绝不频繁触发 true。",
  "   - 语音直播（audio）：专注声线、气口、环境白噪音、电台陪伴感与麦位互动化学反应，stageCaption 描述声音氛围，不强行描写露脸镜头，sceneChangeDetected 一律为 false。",
  "2. 主播人设稳定性：若上下文已提供主播的持久化 livePersona（性格、固定外貌描写、声线风格、口头禅）或真实角色卡，所有回应、动作与视觉描述必须严格保持前后一致；严禁剧透未掉马的隐藏马甲，普通路人与 NPC 严禁冒用真实用户或角色姓名。",
  "3. 弹幕节奏与活人感：每条弹幕短平快、口语化（3~24字），身份自然分层，紧扣主播刚刚的话、镜头动作、礼物或 PK 战况，拒绝客服腔与模板夸夸。",
  "</xiaohongshu_v2_live_director_and_stage>",
].join("\n");

export async function assembleXhsCharacterTaskPayload(params: {
  characterId: string;
  ownerUserId?: string;
  taskIdentifier: string;
  taskName: string;
  taskTags: string[];
  taskInstruction: string;
  /** 若对应默认预设里存在可编辑/可开关条目，自定义预设缺省时自动兜底补入；默认预设中用户手动关闭则尊重关闭 */
  builtinRuleIdentifier?: string;
  fallbackRuleText?: string;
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

  // 检查当前激活预设是否已包含对应的默认预设规则条目：
  // - 若存在（默认预设或已导入条目），完全由预设自身的 enabled 开关与用户编辑内容控制；
  // - 若不存在（用户切换到不含新条目的自定义预设），自动兜底补入规则，避免功能失效。
  const hasBuiltinRuleInPreset = Boolean(
    params.builtinRuleIdentifier
    && preset?.prompts?.some(p => p.identifier === params.builtinRuleIdentifier),
  );
  const finalTaskInstruction =
    !hasBuiltinRuleInPreset && params.fallbackRuleText
      ? `${params.fallbackRuleText}\n\n${params.taskInstruction}`
      : params.taskInstruction;

  const runtimePreset = attachRuntimeTaskPromptToPreset(
    preset,
    params.taskIdentifier,
    params.taskName,
    finalTaskInstruction,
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

/**
 * 小红书全链路统一预设装配器（严禁升级 BUILTIN_PRESET_VERSION）：
 * - 传入 characterId 且命中真实角色卡时：走完整角色卡 + 记忆 + 世界书 + 当前激活预设；
 * - 无角色卡（直播广场 / 路人弹幕 / NPC 主播 / NPC 上麦 / PK 推演 / NPC 人设生成）：
 *   同样统一走 assemblePromptPayload + 当前激活预设 + 世界书 + 小红书世界观 + NPC livePersona。
 */
export async function assembleXhsPresetTaskPayload(params: {
  ownerUserId?: string;
  characterId?: string;
  virtualActorName?: string;
  virtualActorPersona?: string;
  virtualActorPersonality?: string;
  taskIdentifier: string;
  taskName: string;
  taskTags: string[];
  taskInstruction: string;
  builtinRuleIdentifier?: string;
  fallbackRuleText?: string;
  extraWorldBookContext?: string;
}): Promise<{
  character: Character | null;
  apiConfig: ApiConfig;
  preset: PresetConfig | null;
  regexes: RegexConfig[];
  messages: LLMMessage[];
  userName: string;
}> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();

  if (params.characterId) {
    const matched = loadCharacters().find(c => c.id === params.characterId);
    if (matched) {
      return assembleXhsCharacterTaskPayload({
        characterId: matched.id,
        ownerUserId,
        taskIdentifier: params.taskIdentifier,
        taskName: params.taskName,
        taskTags: params.taskTags,
        taskInstruction: params.taskInstruction,
        builtinRuleIdentifier: params.builtinRuleIdentifier,
        fallbackRuleText: params.fallbackRuleText,
        extraWorldBookContext: params.extraWorldBookContext,
      });
    }
  }

  const bindings = loadBindingConfig();
  const activeSlot = resolveBinding(bindings, undefined, "xiaohongshu");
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

  const hasBuiltinRuleInPreset = Boolean(
    params.builtinRuleIdentifier
    && preset?.prompts?.some(p => p.identifier === params.builtinRuleIdentifier),
  );
  const finalTaskInstruction =
    !hasBuiltinRuleInPreset && params.fallbackRuleText
      ? `${params.fallbackRuleText}\n\n${params.taskInstruction}`
      : params.taskInstruction;

  // 非角色虚拟主体（直播导演/NPC 主播/路人弹幕）不拉取无关角色的钱包账户、日程或核心记忆 marker
  const VIRTUAL_SKIP_MARKERS = new Set([
    "accountStatus",
    "calendarSchedule",
    "dwellingContext",
    "characterRelations",
    "memoryCore",
    "memoryLongTerm",
  ]);
  const sanitizedPreset: PresetConfig | null = preset
    ? {
        ...preset,
        prompt_order: (preset.prompt_order || []).map(entry =>
          VIRTUAL_SKIP_MARKERS.has(entry.identifier) ? { ...entry, enabled: false } : entry,
        ),
      }
    : null;

  const runtimePreset = attachRuntimeTaskPromptToPreset(
    sanitizedPreset,
    params.taskIdentifier,
    params.taskName,
    finalTaskInstruction,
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

  const now = new Date().toISOString();
  const virtualCharacter: Character = {
    id: `xhs_virtual_${params.taskIdentifier}`,
    name: cleanText(params.virtualActorName, 60) || "小红书直播导演",
    avatar: null,
    persona: cleanMultiline(params.virtualActorPersona, 2000) || "",
    personality: cleanText(params.virtualActorPersonality, 400) || "",
    createdAt: now,
    updatedAt: now,
  };

  const activationText = [
    formatXhsWorldviewContext(core.worldview),
    params.virtualActorPersona || "",
    params.extraWorldBookContext || "",
  ].filter(Boolean).join("\n\n");

  const input: AssemblerInput = {
    character: virtualCharacter,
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
    worldBookActivationContext: activationText,
    characterRelations: null,
    dwellingContext: null,
    xiaohongshuBilingualInstruction: buildBilingualInstruction(core.settings),
  };

  const messages = assemblePromptPayload(input);
  if (!runtimePreset) {
    messages.push({
      role: "system",
      content: finalTaskInstruction,
      _debugMeta: { marker: params.taskIdentifier },
    });
  }

  return {
    character: null,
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
  hasFanGroup: boolean;
  liveWillingness?: "willing" | "rare" | "never";
  liveWillingnessReason?: string;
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
    hasFanGroup: Boolean(rec.hasFanGroup === true && followerCount >= 1000),
    liveWillingness:
      rec.liveWillingness === "willing" || rec.liveWillingness === "rare" || rec.liveWillingness === "never"
        ? rec.liveWillingness
        : undefined,
    liveWillingnessReason: cleanText(rec.liveWillingnessReason, 120) || undefined,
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
    "3. 真实粉丝量级、粉丝群真实化门槛与财富等级：",
    "   - 粉丝数/关注数/获赞数必须贴合 {{char}} 的现实身份（普通人几十到几百，专业圈小博主几千到几万，明星/顶流/网红几十万到数百万，禁止胡乱填不合人设的数字）；",
    "   - hasFanGroup（布尔值）：只有当该账号粉丝数 ≥ 1000 且 {{char}} 本身具备博主/主播/KOL 营业意愿时才设为 true；低粉、普通人设、或高冷非营业人设一律填 false；",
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
    '    "hasFanGroup": false,',
    '    "liveWillingness": "willing | rare | never（结合性格/职业/社恐低调程度客观决定是否会开直播）",',
    '    "liveWillingnessReason": "简短人设理由（如社恐不爱露脸/爱分享日常）",',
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
    builtinRuleIdentifier: "xiaohongshu_v2_character_profile",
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
      hasFanGroup: pubSpec.hasFanGroup,
      ...(pubSpec.liveWillingness ? { liveWillingness: pubSpec.liveWillingness } : {}),
      ...(pubSpec.liveWillingnessReason ? { liveWillingnessReason: pubSpec.liveWillingnessReason } : {}),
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
      hasFanGroup: maskSpec.hasFanGroup,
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

// ── 4. Phase 2：9:16 沉浸式文字版视频分镜合成器 ──────────────────────────────

const BGM_MOOD_POOL = [
  { mood: "warm_film", bgm: "原声 · 晚风胶片电台 (Lo-Fi)" },
  { mood: "neon", bgm: "原声 · 城市霓虹夜行 · 轻节奏" },
  { mood: "mist_minimal", bgm: "原声 · 白噪音与手冲咖啡" },
  { mood: "noir_velvet", bgm: "原声 · 午夜爵士小调" },
] as const;

function splitSentencesSmart(text: string): string[] {
  const normalized = cleanMultiline(text, 2000);
  if (!normalized) return [];
  const rawParts = normalized
    .split(/(?<=[。！？!?；;\n])\s*/)
    .map(part => part.replace(/\s+/g, " ").trim())
    .filter(part => part.length >= 2);
  if (rawParts.length >= 2) return rawParts;
  // 按逗号/顿号兜底切分，保证至少有多镜画面节奏
  const commaParts = normalized
    .split(/[，,、]+/)
    .map(part => part.trim())
    .filter(part => part.length >= 2);
  return commaParts.length > 0 ? commaParts : [normalized];
}

function hashTextSimple(input: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * 把任意视频笔记转换为完整的 9:16 分镜文字版视频脚本（每镜 3.5~5 秒）：
 * - 如果笔记已携带 AI 生成的 videoScript，做兜底规范化后直接返回；
 * - 否则基于 videoDescription + body + title + tags 零开销合成 4~6 个自然分镜。
 */
export function synthesizeTextVideoScript(note: XhsNoteV2): XhsTextVideoScript {
  if (note.videoScript && Array.isArray(note.videoScript.scenes) && note.videoScript.scenes.length > 0) {
    const rawScenes = note.videoScript.scenes;
    const hasExplicitDurations = rawScenes.some(
      s => typeof s.durationSec === "number" && Number.isFinite(s.durationSec) && s.durationSec > 0,
    );
    let cursor = 0;
    const scenes: XhsTextVideoScene[] = rawScenes.map((scene, idx) => {
      const explicitDur =
        typeof scene.durationSec === "number" && Number.isFinite(scene.durationSec) && scene.durationSec > 0
          ? Math.max(2, Math.min(20, Math.round(scene.durationSec)))
          : undefined;
      const atSec = hasExplicitDurations
        ? Number(cursor.toFixed(1))
        : Number.isFinite(scene.atSec)
          ? Math.max(0, scene.atSec)
          : idx * 4;
      cursor += explicitDur ?? 4;
      return {
        id: scene.id || `${note.id}_sc_${idx + 1}`,
        atSec,
        ...(explicitDur ? { durationSec: explicitDur } : {}),
        visualDesc: cleanMultiline(scene.visualDesc, 260) || note.videoDescription || note.title,
        ...(scene.cameraAction ? { cameraAction: cleanText(scene.cameraAction, 48) } : {}),
        subtitle: cleanText(scene.subtitle, 160) || note.title,
        ...(scene.audioAmbience ? { audioAmbience: cleanText(scene.audioAmbience, 48) } : {}),
        stickerNote: scene.stickerNote ? cleanText(scene.stickerNote, 36) : undefined,
      };
    });
    const lastScene = scenes[scenes.length - 1];
    const minDuration = (lastScene?.atSec ?? 0) + (lastScene?.durationSec ?? 4);
    const durationSec = Math.max(
      minDuration,
      Math.round(hasExplicitDurations ? cursor : note.videoScript.durationSec || scenes.length * 4.2),
    );
    return {
      durationSec,
      bgmTitle: cleanText(note.videoScript.bgmTitle, 64) || `原声 - ${note.authorName}`,
      aspectMood: cleanText(note.videoScript.aspectMood, 24) || "warm_film",
      scenes,
    };
  }

  const seed = hashTextSimple(`${note.id}:${note.title}`);
  const preset = BGM_MOOD_POOL[seed % BGM_MOOD_POOL.length];
  const visualChunks = splitSentencesSmart(note.videoDescription || note.imageDescription || "");
  const subtitleChunks = splitSentencesSmart(note.body || note.title);
  const sceneCount = Math.max(3, Math.min(6, Math.max(visualChunks.length, subtitleChunks.length, 4)));

  const cameraHints = [
    "【开场特写】镜头轻晃切入，画面自带随手拍的颗粒与呼吸感：",
    "【中景推进】镜头慢慢扫过现场细节，光影落在画面一角：",
    "【特写停顿】画面微微放大对准主角小动作，节奏顿了一下：",
    "【切镜跟拍】视角顺着动作自然转动，背景里隐约有人声与环境音：",
    "【情绪定格】画面放慢半拍，停留在最有氛围感的这一幕：",
    "【尾声淡出】镜头轻轻移开，字幕收尾，留下一句耐人寻味的余韵：",
  ];

  const scenes: XhsTextVideoScene[] = [];
  let cursorSec = 0;
  for (let i = 0; i < sceneCount; i += 1) {
    const rawVisual = visualChunks[i % Math.max(1, visualChunks.length)] || "";
    const rawSub = subtitleChunks[i % Math.max(1, subtitleChunks.length)] || note.title;
    const visualDesc = rawVisual
      ? (rawVisual.startsWith("【") ? rawVisual : `${cameraHints[i % cameraHints.length]}${rawVisual}`)
      : `${cameraHints[i % cameraHints.length]}${note.title}（${rawSub.slice(0, 36)}）`;
    const subtitle = i === 0 && rawSub === note.title ? note.title : rawSub;
    const stickerNote =
      i === 0 && note.tags[0]
        ? `#${note.tags[0]}`
        : i === sceneCount - 1 && note.tags[1]
          ? `#${note.tags[1]}`
          : undefined;

    scenes.push({
      id: `${note.id}_sc_${i + 1}`,
      atSec: Number(cursorSec.toFixed(1)),
      visualDesc,
      subtitle,
      stickerNote,
    });
    // 每镜 3.8 ~ 4.8 秒自然节奏
    const stepSec = 3.8 + ((seed + i * 17) % 11) * 0.1;
    cursorSec += stepSec;
  }

  return {
    durationSec: Math.max(14, Math.round(cursorSec)),
    bgmTitle: note.tags[0] ? `原声 - ${note.authorName} · #${note.tags[0]}` : preset.bgm,
    aspectMood: note.tone === "graphite" ? "noir_velvet" : note.tone === "blush" ? "warm_film" : note.tone === "mist" ? "mist_minimal" : preset.mood,
    scenes,
  };
}

// ── 5. Phase 2：小红书实时热搜榜 & 话题讨论流按需补全 ──────────────────────────

function collectReservedNamesForTrend(ownerUserId: string): string[] {
  const names = new Set<string>();
  collectAllXhsAccountDisplayNames(ownerUserId).forEach(n => names.add(n));
  loadCharacters().forEach(c => names.add(c.name));
  const actor = getActiveChatActor();
  if (actor.ownerIdentity?.name) names.add(actor.ownerIdentity.name);
  return Array.from(names).filter(Boolean);
}

/**
 * 融合当前生效的 <xhs_worldview>、角色公开动态、用户爆款笔记与真实互联网热梗，生成 8~10 条实时热搜
 */
export async function generateXhsHotTrendsWithAI(
  ownerUserId = resolveCurrentXhsOwnerUserId(),
): Promise<XhsHotTrend[]> {
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) {
    throw new ChatEngineError("未配置可用 LLM API，请先前往「设置 → API 设置」配置。");
  }

  const core = loadXhsCoreBucket(ownerUserId);
  const content = loadXhsContentBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);

  // 仅收集公开角色笔记（隐藏马甲发帖仅作为普通热门帖子不暴露其真实角色名）
  const publicCharHighlights = content.notes
    .filter(n => n.source === "character" && !n.hiddenCharacterId)
    .slice(0, 6)
    .map(n => `- ${n.authorName}：《${n.title}》（赞 ${n.likeCount}）`);

  const userViralHighlights = content.notes
    .filter(n => n.source === "user")
    .sort((a, b) => (b.likeCount + b.saveCount) - (a.likeCount + a.saveCount))
    .slice(0, 4)
    .map(n => `- 用户账号 ${n.authorName}：《${n.title}》（赞 ${n.likeCount} / 藏 ${n.saveCount}）`);

  const recentFeedTags = Array.from(
    new Set(content.notes.slice(0, 20).flatMap(n => n.tags)),
  ).slice(0, 12);

  const hotTrendsPrompt = (core.settings.npcHotTrendsPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_HOT_TRENDS_PROMPT;
  const systemPrompt = [
    hotTrendsPrompt,
    worldviewBlock,
    "",
    "请生成 9 条真实、有网感、有讨论度的小红书实时热搜词条。",
    "构成比例建议：",
    "- 3~4 条紧扣当前 <xhs_worldview> 的世界观事件/行业吃瓜/圈层热议；",
    "- 1~2 条承接下方近期角色公开动态或用户爆款笔记（若列表不为空，不要硬造不存在的私生活）；",
    "- 3~4 条鲜活的互联网生活热梗、争议提问、实用避雷或情绪共鸣话题。",
    "严禁写官话、新闻通稿腔，每条词条要像真正让人忍不住点进去吃瓜或吐槽的小红书热搜。",
    "",
    "只输出严格 JSON 对象，不要输出 Markdown 代码块或任何解释：",
    "{",
    '  "trends": [',
    '    {',
    '      "keyword": "热搜短词条（6~20字，不要带#号）",',
    '      "badge": "爆 或 热 或 新 或 沸 或 空字符串",',
    '      "heatValue": 6842000,',
    '      "category": "world | character | user_viral | live_clip | internet_meme",',
    '      "summary": "一句话导语，概括网友正在吵什么或玩什么梗（20~55字）"',
    "    }",
    "  ]",
    "}",
  ].join("\n");

  const userPrompt = [
    publicCharHighlights.length > 0 ? `近期角色公开动态：\n${publicCharHighlights.join("\n")}` : "近期角色公开动态：暂无",
    userViralHighlights.length > 0 ? `用户高互动笔记：\n${userViralHighlights.join("\n")}` : "用户高互动笔记：暂无",
    recentFeedTags.length > 0 ? `近期信息流高频标签：${recentFeedTags.join("、")}` : "",
    "请直接输出严格 JSON。",
  ].filter(Boolean).join("\n\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: systemPrompt, _debugMeta: { marker: "xhs_hot_trends_sys" } },
      { role: "user", content: userPrompt, _debugMeta: { marker: "xhs_hot_trends_user" } },
    ],
    [],
    { characterName: "小红书实时热搜引擎" },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "hot_trends"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  const rawList = Array.isArray(parsed.trends) ? parsed.trends : [];
  if (rawList.length === 0) {
    throw new Error("未解析到有效的小红书热搜数据");
  }

  const now = new Date().toISOString();
  const trends: XhsHotTrend[] = rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .slice(0, 10)
    .map((item, idx) => {
      const keyword = cleanText(item.keyword, 32).replace(/^#+|#+$/g, "") || `热门话题 ${idx + 1}`;
      const rawBadge = cleanText(item.badge, 4);
      const badge: XhsHotTrend["badge"] =
        rawBadge === "爆" || rawBadge === "热" || rawBadge === "新" || rawBadge === "沸"
          ? rawBadge
          : idx === 0
            ? "爆"
            : idx <= 2
              ? "热"
              : idx === 4
                ? "新"
                : undefined;
      const rawCat = cleanText(item.category, 20);
      const category: XhsHotTrend["category"] =
        rawCat === "world" || rawCat === "character" || rawCat === "user_viral" || rawCat === "live_clip" || rawCat === "internet_meme"
          ? rawCat
          : "internet_meme";
      const heatValue = Math.max(
        180_000,
        parseNonNegativeInt(item.heatValue, Math.max(420_000, 9_200_000 - idx * 820_000)),
      );
      const lowerKw = keyword.toLowerCase();
      const relatedNoteIds = content.notes
        .filter(
          n =>
            n.title.toLowerCase().includes(lowerKw)
            || n.body.toLowerCase().includes(lowerKw)
            || n.tags.some(t => lowerKw.includes(t.toLowerCase()) || t.toLowerCase().includes(lowerKw)),
        )
        .slice(0, 8)
        .map(n => n.id);

      return {
        id: makeId("xhs_trend"),
        rank: idx + 1,
        keyword,
        badge,
        heatValue,
        category,
        summary: cleanText(item.summary, 110) || `网友围绕「${keyword}」展开热议`,
        relatedNoteIds,
        updatedAt: now,
      };
    });

  saveXhsHotTrends(ownerUserId, trends);
  return trends;
}

/**
 * 点击热搜词条后，若该话题下笔记不足，按需补全 3~4 篇高活人感话题讨论笔记（含文字版视频分镜）
 */
export async function generateXhsTrendTopicNotesWithAI(
  trend: XhsHotTrend,
  ownerUserId = resolveCurrentXhsOwnerUserId(),
): Promise<XhsNoteV2[]> {
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) {
    throw new ChatEngineError("未配置可用 LLM API，请先前往「设置 → API 设置」配置。");
  }

  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const reserved = collectReservedNamesForTrend(ownerUserId);
  const reservedSet = new Set(reserved.map(n => n.toLowerCase()));

  const trendNotesPrompt = (core.settings.npcTrendNotesPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_TREND_NOTES_PROMPT;
  const stickerHintForTrend = buildXhsStickerPromptHint();
  const systemPrompt = [
    trendNotesPrompt,
    worldviewBlock,
    stickerHintForTrend,
    "<xiaohongshu_npc_identity_guard>",
    "以下名字属于真实用户或角色，NPC 路人作者与评论者严禁冒用：",
    reserved.length > 0 ? reserved.map(n => `- ${n}`).join("\n") : "- 暂无",
    "</xiaohongshu_npc_identity_guard>",
    "",
    `请围绕热搜话题「${trend.keyword}」（导语：${trend.summary}）生成 3 条图文笔记 + 1 条带分镜脚本的 9:16 文字版视频笔记。`,
    "活人感要求：",
    "- 视角多元（当事人/吃瓜路人/业内爆料/反向吐槽/玩梗整活），禁止千篇一律和说教；",
    "- 每条附带 3~5 条真实楼中楼评论（尖锐/玩梗/看戏/抬杠/蹲后续并存）；",
    "- 视频笔记必须包含 bgmTitle 与 4 个 scenes（每个 scene 含 visualDesc 画面描写 + subtitle 字幕台词）。",
    "",
    "只输出严格 JSON 对象，不要输出 Markdown 代码块或任何解释：",
    "{",
    '  "notes": [',
    "    {",
    '      "type": "post 或 video",',
    '      "authorName": "自创路人网名",',
    '      "title": "吸引人的小红书标题",',
    '      "body": "口语化正文",',
    '      "coverIcon": "单个emoji",',
    '      "imageDescription": "图文配图画面描写",',
    '      "videoDescription": "视频总画面氛围（video必填）",',
    '      "bgmTitle": "背景音乐名（video必填）",',
    '      "aspectMood": "warm_film | neon | mist_minimal | noir_velvet",',
    '      "scenes": [{"visualDesc": "分镜画面", "subtitle": "字幕台词", "stickerNote": "可选花字"}],',
    '      "tags": ["话题标签1", "标签2"],',
    '      "likeCount": 820,',
    '      "saveCount": 240,',
    '      "commentCount": 95,',
    '      "comments": [{"authorName": "路人A", "text": "评论内容", "replyToIndex": -1}]',
    "    }",
    "  ]",
    "}",
  ].join("\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: systemPrompt, _debugMeta: { marker: "xhs_trend_topic_sys" } },
      { role: "user", content: `请为热搜词条「${trend.keyword}」生成 4 条话题讨论内容 JSON。`, _debugMeta: { marker: "xhs_trend_topic_user" } },
    ],
    [],
    { characterName: `小红书话题:${trend.keyword}` },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "trend_topic"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  const rawNotes = Array.isArray(parsed.notes) ? parsed.notes : [];
  if (rawNotes.length === 0) {
    throw new Error("未能生成该话题下的讨论内容");
  }

  const tones: XiaohongshuTone[] = ["ivory", "mist", "blush", "graphite"];
  const generatedNotes: XhsNoteV2[] = [];

  rawNotes
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .slice(0, 4)
    .forEach((item, idx) => {
      const type: "post" | "video" = item.type === "video" ? "video" : "post";
      let authorName = cleanText(item.authorName, 40) || `热心吃瓜薯_${idx + 1}`;
      if (reservedSet.has(authorName.toLowerCase())) {
        authorName = `路人薯_${Math.floor(100 + Math.random() * 899)}`;
      }
      const title = cleanText(item.title, 80);
      const body = cleanMultiline(item.body, 2200);
      if (!title && !body) return;
      const noteId = makeId(type === "video" ? "xhs_trend_v" : "xhs_trend_n");
      const createdAt = new Date(Date.now() - idx * 1000 * 60 * 14).toISOString();
      const rawComments = Array.isArray(item.comments) ? item.comments : [];
      const comments = rawComments
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object"))
        .map((c, cIdx) => {
          let cAuthor = cleanText(c.authorName ?? c.author, 40) || `吃瓜网友_${cIdx + 1}`;
          if (reservedSet.has(cAuthor.toLowerCase())) {
            cAuthor = `围观薯_${cIdx + 1}`;
          }
          const cText = cleanMultiline(c.text ?? c.content, 400);
          const cStickerName = cleanText(c.stickerName, 40) || undefined;
          const cStickerUrl = cleanText(c.stickerUrl, 1200) || undefined;
          if (!cText && !cStickerName) return null;
          const replyIdx = typeof c.replyToIndex === "number" ? c.replyToIndex : -1;
          return {
            ...makeXiaohongshuComment({
              noteId,
              authorType: "npc",
              authorId: makeXiaohongshuNpcId(cAuthor),
              authorName: cAuthor,
              text: cText,
              stickerName: cStickerName,
              stickerUrl: cStickerUrl,
              replyToCommentId: replyIdx >= 0 && replyIdx < cIdx ? `${noteId}_comment_${replyIdx + 1}` : undefined,
              unread: false,
            }),
            id: `${noteId}_comment_${cIdx + 1}`,
          };
        })
        .filter((c): c is NonNullable<typeof c> => Boolean(c))
        .slice(0, 6);

      const rawTags = Array.isArray(item.tags)
        ? item.tags.map(t => cleanText(t, 20).replace(/^#+/, "")).filter(Boolean)
        : [];
      const tags = Array.from(new Set([trend.keyword.slice(0, 18), ...rawTags])).slice(0, 5);
      const likeCount = parseNonNegativeInt(item.likeCount, 120 + idx * 80);
      const saveCount = parseNonNegativeInt(item.saveCount, Math.round(likeCount * 0.35));
      const commentCount = Math.max(comments.length, parseNonNegativeInt(item.commentCount, comments.length * 4));

      let videoScript: XhsTextVideoScript | undefined;
      if (type === "video" && Array.isArray(item.scenes) && item.scenes.length > 0) {
        let cursor = 0;
        const scenes: XhsTextVideoScene[] = item.scenes
          .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
          .slice(0, 6)
          .map((s, sIdx) => {
            const atSec = Number(cursor.toFixed(1));
            cursor += 4.2;
            return {
              id: `${noteId}_sc_${sIdx + 1}`,
              atSec,
              visualDesc: cleanMultiline(s.visualDesc, 260) || title,
              subtitle: cleanText(s.subtitle, 160) || body.slice(0, 60),
              stickerNote: cleanText(s.stickerNote, 36) || undefined,
            };
          });
        if (scenes.length > 0) {
          videoScript = {
            durationSec: Math.max(14, Math.round(cursor)),
            bgmTitle: cleanText(item.bgmTitle, 64) || `原声 - ${authorName}`,
            aspectMood: cleanText(item.aspectMood, 24) || "warm_film",
            scenes,
          };
        }
      }

      generatedNotes.push({
        id: noteId,
        type,
        feedScope: "discover",
        source: "npc",
        authorId: makeXiaohongshuNpcId(authorName),
        authorName,
        title: title || body.slice(0, 22),
        body: body || title,
        coverIcon: cleanText(item.coverIcon, 6) || (type === "video" ? "▶" : "✦"),
        tone: tones[idx % tones.length],
        tags,
        likeCount,
        saveCount,
        commentCount,
        liked: false,
        saved: false,
        recentLikeNames: comments.slice(0, 2).map(c => c.authorName),
        recentSaveNames: comments.slice(0, 1).map(c => c.authorName),
        comments,
        imageDescription: type === "post" ? (cleanMultiline(item.imageDescription, 400) || undefined) : undefined,
        videoDescription: type === "video" ? (cleanMultiline(item.videoDescription, 400) || undefined) : undefined,
        videoScript,
        createdAt,
        updatedAt: createdAt,
      });
    });

  if (generatedNotes.length > 0) {
    appendNotesToXhsHotTrend(ownerUserId, trend.id, generatedNotes);
  }
  return generatedNotes;
}

// ── 6. Phase 3：任意 NPC 懒加载真实主页（首次点击按需生成并落盘，二次秒开） ────

export async function ensureNpcAccountProfileOnDemand(params: {
  ownerUserId?: string;
  nickname: string;
  hintAccountId?: string;
  contextSnippet?: string;
}): Promise<XhsAccountProfile> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const cleanNick = cleanText(params.nickname, 40) || "小红薯网友";
  const accountsBucket = loadXhsAccountsBucket(ownerUserId);

  // 防复发铁闸：若命中现有角色真名或已公开/已掉马角色账号，绝不生成同名 npc_ 克隆号！
  const matchedChar = findMatchingCharacterForXhsActor(
    ownerUserId,
    { accountId: params.hintAccountId, authorName: cleanNick },
    accountsBucket,
  );
  if (matchedChar) {
    const roster = getCharacterXhsRosterEntry(ownerUserId, matchedChar.character.id, accountsBucket);
    if (roster.publicAccount) {
      return roster.publicAccount;
    }
    if (!roster.generated) {
      const charResult = await generateCharacterXhsProfileOnDemand({
        characterId: matchedChar.character.id,
        ownerUserId,
      });
      if (charResult.publicAccount) {
        return charResult.publicAccount;
      }
    }
    throw new ChatEngineError(`${matchedChar.character.name}暂未公开小红书大号，也许正以其他身份冲浪。`);
  }

  const existing = findXhsAccountForActor(
    ownerUserId,
    { accountId: params.hintAccountId, authorType: "npc", authorName: cleanNick },
    accountsBucket,
  );
  if (existing && existing.generationState === "generated") {
    return existing;
  }

  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) {
    throw new ChatEngineError("未配置可用 LLM API，请先前往「设置 → API 设置」配置。");
  }

  const core = loadXhsCoreBucket(ownerUserId);
  const content = loadXhsContentBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const worldviewHash = computeXhsWorldviewHash(core.worldview);

  // 收集该 NPC 在站内历史出镜记录（直播人设/帖子/评论），让生成的人设与之前说的话完全自洽
  const appearances: string[] = [];
  if (existing?.livePersona) {
    const lp = existing.livePersona;
    appearances.push(
      `已固定直播间人设（必须高度一致）：性格「${lp.personality}」，声线/风格「${lp.voiceStyle}」，口头禅「${lp.catchphrase}」，直播标签：${lp.liveTags.join("、") || "日常"}`,
    );
  }
  if (params.contextSnippet?.trim()) {
    appearances.push(`当前出镜语境：${params.contextSnippet.trim().slice(0, 260)}`);
  }
  for (const note of content.notes) {
    if (appearances.length >= 6) break;
    if (note.source === "npc" && note.authorName === cleanNick) {
      appearances.push(`曾发过笔记《${note.title}》：${note.body.slice(0, 100)}`);
    }
    for (const c of note.comments) {
      if (appearances.length >= 6) break;
      if (c.authorType === "npc" && c.authorName === cleanNick) {
        appearances.push(`曾在《${note.title}》下评论：“${c.text.slice(0, 90)}”`);
      }
    }
  }

  const stickerHint = buildXhsStickerPromptHint();
  const npcProfilePrompt = (core.settings.npcProfileGenPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_PROFILE_GEN_PROMPT;
  const systemPrompt = [
    npcProfilePrompt,
    worldviewBlock,
    stickerHint,
    "",
    `现在用户点击了小红书路人「${cleanNick}」的头像/昵称。请为这位网友补全一个真实、鲜活、不脸谱化的个人主页和 2~3 篇过往笔记。`,
    "要求：",
    "- 简介、IP 属地、粉丝量级、财富等级（1~60）与过往笔记必须高度贴合其历史发言风格和当前世界观；",
    "- 粉丝群真实门槛：仅当 followerCount >= 1000 且人设有博主/主播/KOL 营业意愿时设 hasFanGroup: true，普通路人一律 false；",
    "- 严禁使用机械模板，绝不暴露 AI/NPC 概念，笔记带 2~3 条路人评论；",
    "- 只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
    "{",
    '  "xhsId": "9位数字或自然网感字母数字ID",',
    '  "bio": "个人简介（10~80字）",',
    '  "gender": "♀ 或 ♂",',
    '  "ipLocation": "IP属地",',
    '  "verifiedTitle": "可选领域认证，普通路人留空字符串",',
    '  "tags": ["标签1", "标签2"],',
    '  "followerCount": 240,',
    '  "followingCount": 86,',
    '  "likedAndSavedCount": 1480,',
    '  "wealthLevel": 8,',
    '  "hasFanGroup": false,',
    '  "notes": [',
    '    {"type": "post", "title": "标题", "body": "正文", "imageDescription": "配图画面", "coverIcon": "🧋", "tags": ["日常"], "likeCount": 42, "saveCount": 11, "commentCount": 8, "comments": [{"authorName": "路人名", "text": "评论"}]}',
    "  ]",
    "}",
  ].join("\n");

  const userPrompt = [
    `目标小红书网友昵称：${cleanNick}`,
    appearances.length > 0 ? `TA 在站内的过往发言线索：\n${appearances.join("\n")}` : "TA 是首次被点开主页的普通站内网友。",
    "请直接输出严格 JSON。",
  ].join("\n\n");

  const raw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: systemPrompt, _debugMeta: { marker: "xhs_npc_profile_init_sys" } },
      { role: "user", content: userPrompt, _debugMeta: { marker: "xhs_npc_profile_init_user" } },
    ],
    [],
    { characterName: `小红书路人:${cleanNick}` },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "npc_profile_init"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  const spec = normalizeGeneratedAccountSpec(parsed, cleanNick);
  const npcId = existing?.id || params.hintAccountId || makeXiaohongshuNpcId(cleanNick);
  const now = new Date().toISOString();
  const tones: XiaohongshuTone[] = ["ivory", "mist", "blush", "graphite"];

  const account: XhsAccountProfile = {
    id: npcId,
    xhsId: generateUniqueXhsId(accountsBucket, spec.xhsId, `npc:${npcId}:${cleanNick}`, npcId),
    kind: "npc",
    ownerUserId,
    nickname: cleanNick,
    avatar: existing?.avatar || pickXhsDefaultAvatar(`npc:${cleanNick}`),
    bio: spec.bio,
    gender: spec.gender,
    ipLocation: spec.ipLocation,
    verifiedTitle: spec.verifiedTitle,
    tags: spec.tags,
    followerCount: spec.followerCount,
    followingCount: spec.followingCount,
    likedAndSavedCount: spec.likedAndSavedCount,
    wealthLevel: spec.wealthLevel,
    hasFanGroup: spec.hasFanGroup,
    ...(existing?.livePersona ? { livePersona: existing.livePersona } : {}),
    generationState: "generated",
    generatedWorldviewHash: worldviewHash,
    createdAt: existing?.createdAt || now,
    updatedAt: now,
  };

  const generatedNotes: XhsNoteV2[] = spec.notes.slice(0, 3).map((item, idx) => {
    const noteId = makeId(item.type === "video" ? "xhs_npc_v" : "xhs_npc_n");
    const createdAt = new Date(Date.now() - (idx + 1) * 1000 * 60 * 60 * (9 + idx * 14)).toISOString();
    const comments = item.comments.map((c, cIdx) => ({
      ...makeXiaohongshuComment({
        noteId,
        authorType: "npc",
        authorId: makeXiaohongshuNpcId(c.authorName),
        authorName: c.authorName,
        text: c.text,
        replyToCommentId:
          typeof c.replyToIndex === "number" && c.replyToIndex >= 0 && c.replyToIndex < cIdx
            ? `${noteId}_comment_${c.replyToIndex + 1}`
            : undefined,
        unread: false,
      }),
      id: `${noteId}_comment_${cIdx + 1}`,
    }));
    return {
      id: noteId,
      type: item.type,
      feedScope: "discover",
      source: "npc",
      authorId: npcId,
      authorAccountId: npcId,
      authorXhsId: account.xhsId,
      authorName: cleanNick,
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

  const saved = upsertGeneratedNpcAccountAndNotes(ownerUserId, {
    account,
    notes: generatedNotes,
  });
  return saved.account;
}

// ── 7. Phase 3：独立私信 AI 回复（角色 100% 走 assemblePromptPayload + 掉马 + 偶发撤回） ──

export type XhsDmReplyResult = {
  thread: XhsDmThreadV2 | null;
  repliedCount: number;
  maskExposed: boolean;
  followedBack: boolean;
  recalledLastMsg: boolean;
};

export async function generateXhsDmReplyV2(params: {
  ownerUserId?: string;
  threadId: string;
  shouldMarkUnread?: () => boolean;
}): Promise<XhsDmReplyResult> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const social = loadXhsSocialBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const core = loadXhsCoreBucket(ownerUserId);
  const thread = social.dmThreads.find(t => t.id === params.threadId);
  if (!thread) throw new ChatEngineError("私信会话不存在。");

  const peer = accounts.accounts[thread.peerAccountId];
  if (!peer) throw new ChatEngineError("找不到对方小红书账号。");
  const userAcc = accounts.accounts[thread.ownerAccountId] ?? getActiveXhsUserAccount(ownerUserId);
  const userName = userAcc?.nickname || "小红薯用户";

  const recentHistory = thread.messages.slice(-24).map((m) => {
    const speaker = m.senderAccountId === peer.id ? peer.nickname : userName;
    if (m.recalled) return `[${speaker}] （撤回了一条消息）`;
    const preview = formatXhsStickerPlainPreview(m.text, m.stickerName) || m.text;
    const stickerNote = m.stickerName ? ` [表情包:${m.stickerName}]` : "";
    return `[${speaker}] ${m.text ? m.text : preview}${m.text && stickerNote ? stickerNote : ""}`;
  });
  const latestUserMsg = [...thread.messages]
    .reverse()
    .find(m => m.senderAccountId !== peer.id && !m.recalled);
  const latestUserText = latestUserMsg
    ? (latestUserMsg.text || (latestUserMsg.stickerName ? `[表情包:${latestUserMsg.stickerName}]` : ""))
    : "";

  const isCharacterPeer = Boolean(peer.linkedCharacterId);
  const isOtherUserPeer = isOtherUserXhsAccount(peer, ownerUserId);
  const isHiddenMask = isXhsAccountHiddenMask(peer, ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  const stickerHint = buildXhsStickerPromptHint(peer.linkedCharacterId);

  // 记录调用前对方最后一条消息 ID，若生成期间用户切到目标 user 手动发了新消息，则放弃落盘防抢答冲突
  const lastPeerMsgIdBeforeGen =
    [...thread.messages].reverse().find(m => m.senderAccountId === peer.id && !m.recalled)?.id ?? "";

  let raw = "";
  let linkedChar: Character | undefined;

  if (isOtherUserPeer) {
    // 跨 user 私信 AI 代回：读取目标 user 的小红书资料 + 对应 userIdentity 人设 + 近期笔记 + 统一激活预设 + 世界书 + 当前世界观
    const targetUserIdentity = loadUserIdentities().find(u => u.id === peer.ownerUserId) ?? null;
    const peerRecentNotes = listNotesByAccountId(ownerUserId, peer.id)
      .slice(0, 4)
      .map(n => `- 《${n.title}》：${n.body.slice(0, 80)}`);
    const personaLines = [
      `你的小红书资料：昵称「${peer.nickname}」，小红书号 ${peer.xhsId}，性别 ${peer.gender || "未知"}，IP ${peer.ipLocation || "未知"}，简介「${peer.bio || "暂无"}」`,
      targetUserIdentity?.bio ? `补充人设简介：${targetUserIdentity.bio}` : "",
      targetUserIdentity?.occupation ? `职业/身份：${targetUserIdentity.occupation}` : "",
      targetUserIdentity?.age ? `年龄：${targetUserIdentity.age}` : "",
      peerRecentNotes.length > 0 ? `你近期发布的小红书笔记：\n${peerRecentNotes.join("\n")}` : "",
    ].filter(Boolean).join("\n");

    const crossUserTaskInstruction = [
      "<xiaohongshu_cross_user_dm_proxy>",
      `你正在以同世界下小红书用户「${peer.nickname}」的本人视角回复站内私信。`,
      worldviewBlock,
      ...(hotTrendsBlock ? [hotTrendsBlock] : []),
      stickerHint,
      personaLines,
      "",
      `发来私信的对象：${userName}（小红书号：${userAcc?.xhsId || "未知"}）`,
      "近期私信对话记录：",
      recentHistory.length > 0 ? recentHistory.join("\n") : "（新会话）",
      "",
      "要求：",
      "- 严格贴合上述资料、人设与小红书社区口吻，回复 1~3 条自然简短的私信消息，禁止客服腔与 OOC；",
      "- 可自然夹带清单内 [表情包:名称]；",
      "- followBack 表示你是否顺手回关对方；",
      "- 只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
      '{"messages":["回复1","可选回复2"],"followBack":false,"recallLastMessage":false,"afterRecallText":""}',
      "{{xiaohongshuBilingualInstruction}}",
      "</xiaohongshu_cross_user_dm_proxy>",
    ].join("\n");

    const assembled = await assembleXhsPresetTaskPayload({
      ownerUserId,
      virtualActorName: peer.nickname,
      virtualActorPersona: personaLines,
      taskIdentifier: "xhs_v2_cross_user_dm_reply",
      taskName: "▸ 小红书 v2 · 跨用户私信 AI 代回",
      taskTags: ["xiaohongshu", "xhs_dm_v2", "xhs_cross_user_dm"],
      taskInstruction: crossUserTaskInstruction,
      extraWorldBookContext: `小红书私信 ${peer.nickname} ${latestUserText}`,
    });

    raw = await sendLLMRequest(
      assembled.apiConfig,
      assembled.preset,
      assembled.messages,
      assembled.regexes,
      { characterName: `小红书跨用户代回:${peer.nickname}`, userName },
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_dm_v2"], skipOutputRegex: true },
    );
  } else if (isCharacterPeer && peer.linkedCharacterId) {
    linkedChar = loadCharacters().find(c => c.id === peer.linkedCharacterId);
    const taskInstruction = [
      "<xiaohongshu_dm_reply_v2>",
      "你正在以 {{char}} 的身份回复小红书站内私信。",
      worldviewBlock,
      ...(hotTrendsBlock ? [hotTrendsBlock] : []),
      stickerHint,
      "",
      `你当前使用的小红书账号：${peer.nickname}（小红书号：${peer.xhsId}，IP：${peer.ipLocation}）`,
      isHiddenMask
        ? `【马甲状态：隐藏中】你正在披马甲冲浪（原因：${peer.identityMask?.maskReason || "不想直接暴露身份"}）。对方未必知道你是 {{char}}；如果对方在私信里明确戳穿了你的真实身份、或你决定主动摊牌，请把 JSON 中 maskExposed 设为 true，否则保持 false 继续按马甲语气周旋。`
        : "【账号状态：公开/已相认】对方知道这是你的小红书账号。",
      `对方小红书账号：${userName}（小红书号：${userAcc?.xhsId || "未知"}）`,
      "",
      "近期私信对话记录：",
      recentHistory.length > 0 ? recentHistory.join("\n") : "（新会话）",
      "",
      "活人感与真实小红书私信规则：",
      "- 连续输出 1~3 条短句回复（符合 {{char}} 人设，自然口语，禁止客服腔、说教或小作文）；",
      "- 可在消息里自然夹带 [表情包:名称]（仅限清单内名称）；",
      "- 若符合人设（如口嫌体正直、手滑发错、话说重了又怂了），可偶发把 recallLastMessage 设为 true（表示刚发出去的最后一条消息在 2 秒内手滑撤回，概率很低，不要滥用）；",
      "- followBack 表示你是否顺手回关对方的小红书账号（true/false）。",
      "",
      "只输出严格 JSON 对象，不要输出 Markdown 代码块或任何解释：",
      '{"messages":["第1条消息","可选第2条消息"],"followBack":false,"maskExposed":false,"exposeClue":"","recallLastMessage":false,"afterRecallText":""}',
      "{{xiaohongshuBilingualInstruction}}",
      "</xiaohongshu_dm_reply_v2>",
    ].join("\n");

    const assembled = await assembleXhsCharacterTaskPayload({
      characterId: peer.linkedCharacterId,
      ownerUserId,
      taskIdentifier: "xhs_v2_dm_reply",
      taskName: "▸ 小红书 v2 · 私信回复",
      taskTags: ["xiaohongshu", "xhs_dm_v2"],
      builtinRuleIdentifier: "xiaohongshu_v2_dm_reply",
      taskInstruction,
      extraWorldBookContext: `小红书私信 ${peer.nickname} ${latestUserText}`,
    });

    raw = await sendLLMRequest(
      assembled.apiConfig,
      assembled.preset,
      assembled.messages,
      assembled.regexes,
      { characterName: `小红书私信:${assembled.character.name}`, userName: assembled.userName },
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_dm_v2"], skipOutputRegex: true },
    );
  } else {
    const apiConfig = resolveGlobalApiConfig();
    if (!apiConfig) throw new ChatEngineError("未配置可用 LLM API。");
    const npcDmBasePrompt = (core.settings.npcDmReplyPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_DM_REPLY_PROMPT;
    const livePersonaHint = peer.livePersona
      ? `你的直播间持久化人设（下播私信必须保持同一性格与语气）：性格「${peer.livePersona.personality}」；声线与直播风格「${peer.livePersona.voiceStyle}」；口头禅「${peer.livePersona.catchphrase}」；标签：${peer.livePersona.liveTags.join("、") || "日常"}。`
      : "";
    const sysPrompt = [
      npcDmBasePrompt,
      worldviewBlock,
      ...(hotTrendsBlock ? [hotTrendsBlock] : []),
      stickerHint,
      `你的资料：昵称「${peer.nickname}」，小红书号 ${peer.xhsId}，IP ${peer.ipLocation}，简介「${peer.bio}」，标签：${peer.tags.join("、") || "日常"}。`,
      livePersonaHint,
      "要求：",
      "- 像真实陌生/刚认识的小红书网友一样回复 1~3 条短句，口语化、有个人性格，不客服腔不装熟；",
      "- 可自然使用清单里的 [表情包:名称]；",
      "- followBack 表示你是否愿意回关对方；",
      "- 只输出严格 JSON：",
      '{"messages":["回复1","可选回复2"],"followBack":false,"recallLastMessage":false,"afterRecallText":""}',
    ].join("\n");

    raw = await sendLLMRequest(
      apiConfig,
      null,
      [
        { role: "system", content: sysPrompt, _debugMeta: { marker: "xhs_npc_dm_v2_sys" } },
        {
          role: "user",
          content: `对方（${userName}）与你的私信记录：\n${recentHistory.join("\n")}\n\n请以 ${peer.nickname} 身份回复严格 JSON。`,
          _debugMeta: { marker: "xhs_npc_dm_v2_user" },
        },
      ],
      [],
      { characterName: `小红书私信:${peer.nickname}`, userName },
      { appId: "xiaohongshu", appTags: ["xiaohongshu", "npc_dm_v2"], skipOutputRegex: true },
    );
  }

  const parsed = parseLooseJsonObject(raw);
  const rawMsgs = Array.isArray(parsed.messages)
    ? parsed.messages.map(m => cleanMultiline(m, 600)).filter(Boolean).slice(0, 4)
    : [];
  if (rawMsgs.length === 0) {
    throw new Error("未解析到对方私信回复内容");
  }

  // 跨 user 代回防抢答守卫：落盘前重读最新会话，若目标 user 期间已亲自发送回复，则不重复落盘
  if (isOtherUserPeer) {
    const latestThread = loadXhsSocialBucket(ownerUserId).dmThreads.find(t => t.id === thread.id);
    const latestPeerMsgId =
      latestThread
        ? ([...latestThread.messages].reverse().find(m => m.senderAccountId === peer.id && !m.recalled)?.id ?? "")
        : "";
    if (latestPeerMsgId && latestPeerMsgId !== lastPeerMsgIdBeforeGen) {
      return {
        thread: latestThread ?? thread,
        repliedCount: 0,
        maskExposed: false,
        followedBack: false,
        recalledLastMsg: false,
      };
    }
  }

  const shouldMarkUnread = Boolean(params.shouldMarkUnread?.());
  let updatedThread: XhsDmThreadV2 | null = thread;
  let lastMsgId = "";
  for (const text of rawMsgs) {
    const res = appendDmMessageV2(ownerUserId, thread.id, {
      senderAccountId: peer.id,
      isFromUser: false,
      text,
      markUnread: shouldMarkUnread,
    });
    if (res.thread) updatedThread = res.thread;
    if (res.message) lastMsgId = res.message.id;
  }

  let recalledLastMsg = false;
  if (parsed.recallLastMessage === true && lastMsgId) {
    const recRes = recallDmMessageV2(ownerUserId, thread.id, lastMsgId, "peer", { bypassWindowCheck: true });
    if (recRes.ok && recRes.thread) {
      updatedThread = recRes.thread;
      recalledLastMsg = true;
      const afterText = cleanMultiline(parsed.afterRecallText, 300);
      if (afterText) {
        const followUp = appendDmMessageV2(ownerUserId, thread.id, {
          senderAccountId: peer.id,
          isFromUser: false,
          text: afterText,
          markUnread: shouldMarkUnread,
        });
        if (followUp.thread) updatedThread = followUp.thread;
      }
    }
  }

  let followedBack = false;
  if (parsed.followBack === true) {
    addPeerFollowerToSocialBucket(ownerUserId, peer);
    followedBack = true;
  }

  let maskExposed = false;
  if (isCharacterPeer && linkedChar) {
    if (isHiddenMask && parsed.maskExposed === true) {
      const clue = cleanText(parsed.exposeClue, 180) || "在小红书私信中被用户识破了马甲身份";
      markXhsAccountMaskExposed(ownerUserId, peer.id, clue);
      recordXiaohongshuMaskExposedEvent({
        characterId: linkedChar.id,
        characterName: linkedChar.name,
        maskNickname: peer.nickname,
        clue,
        ownerUserId,
      });
      maskExposed = true;
    }

    recordXiaohongshuDmEvent({
      characterId: linkedChar.id,
      characterName: linkedChar.name,
      accountNickname: peer.nickname,
      isHiddenMask: isHiddenMask && !maskExposed,
      userDisplayName: userName,
      userMessage: latestUserText || "（发起私信）",
      characterReply: rawMsgs.join(" / "),
      ownerUserId,
    });
  }

  return {
    thread: updatedThread,
    repliedCount: rawMsgs.length,
    maskExposed,
    followedBack,
    recalledLastMsg,
  };
}

// ── 8. Phase 3：粉丝群高活人感多方群聊（含角色按人设走预设冒泡 + 表情包 + 偶发撤回） ──

export async function generateXhsFanGroupRepliesV2(params: {
  ownerUserId?: string;
  groupId: string;
}): Promise<{ group: XhsFanGroupV2 | null; addedCount: number }> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const social = loadXhsSocialBucket(ownerUserId);
  const accounts = loadXhsAccountsBucket(ownerUserId);
  const core = loadXhsCoreBucket(ownerUserId);
  const group = social.fanGroups.find(g => g.id === params.groupId);
  if (!group || group.dissolved) throw new ChatEngineError("该粉丝群不存在或已解散。");
  if (!group.joined) throw new ChatEngineError("你已退出该粉丝群，无法接收新消息。");

  const ownerAcc = accounts.accounts[group.ownerAccountId];
  const activeUser = getActiveXhsUserAccount(ownerUserId);
  const worldviewId = resolveXhsWorldviewIdForOwner(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  const recentLines = group.messages.slice(-20).map((m) => {
    if (m.recalled) return `[${m.senderName}] （撤回了一条消息）`;
    if (m.activityKind === "chain") {
      const liveChain = (m.activityId ? getGroupChainById(ownerUserId, m.activityId) : null) ?? m.groupChain;
      if (liveChain) return `[${m.senderName}] ${formatGroupChainForHistory(liveChain)}`;
    }
    if (m.activityKind === "poll") {
      const livePoll = (m.activityId ? getGroupPollById(ownerUserId, m.activityId) : null) ?? m.groupPoll;
      if (livePoll) return `[${m.senderName}] ${formatGroupPollForHistory(livePoll)}`;
    }
    const stickerNote = m.stickerName ? ` [表情包:${m.stickerName}]` : "";
    return `[${m.senderName}] ${stripGroupActivityProtocols(m.text)}${stickerNote}`;
  });

  const reservedNames = collectReservedNamesForTrend(ownerUserId);
  const reservedSet = new Set(reservedNames.map(n => n.toLowerCase()));
  const stickerHint = buildXhsStickerPromptHint(ownerAcc?.linkedCharacterId);
  const initialActivityContext = buildGroupActivityPromptContext(ownerUserId, "xhs_fan_group", group.id);
  let activityChangeCount = 0;

  const generatedBatch: Array<{
    senderAccountId: string;
    senderName: string;
    text: string;
    recalled?: boolean;
    recalledBy?: "user" | "other";
  }> = [];

  // 1) 群内粉丝网友热闹接梗（3~5 条）
  const apiConfig = resolveGlobalApiConfig();
  if (!apiConfig) throw new ChatEngineError("未配置可用 LLM API。");

  const npcFanGroupPrompt = (core.settings.npcFanGroupPrompt || "").trim() || DEFAULT_XIAOHONGSHU_NPC_FAN_GROUP_PROMPT;
  const fanSysPrompt = [
    npcFanGroupPrompt,
    worldviewBlock,
    hotTrendsBlock,
    stickerHint,
    initialActivityContext.hasActive
      ? `${DEFAULT_GROUP_ACTIVITY_PROTOCOL_TEXT}\n\n${initialActivityContext.contextText}`
      : "",
    "<xiaohongshu_npc_identity_guard>",
    "以下名字为真实用户或角色，普通粉丝严禁冒用：",
    reservedNames.length > 0 ? reservedNames.map(n => `- ${n}`).join("\n") : "- 暂无",
    "</xiaohongshu_npc_identity_guard>",
    "",
    `粉丝群名称：「${group.name}」`,
    `群主：${ownerAcc?.nickname || "群主"}；群公告：${group.announcement}`,
    "请生成 3~5 条来自不同群友/粉丝的活人群聊消息（抢沙发、接梗、催更、互怼、斗图），短句口语化，可带清单内 [表情包:名称]，不要像机器人排队吹捧。",
    initialActivityContext.hasActive
      ? "若群内有进行中的接龙或投票，部分感兴趣的群友可在自己消息末尾附上对应隐藏协议参与接龙或投票（可同时附带一句自然吐槽，禁止机械全员参加）。"
      : "",
    "偶发可将某条消息的 recalled 设为 true（模拟手滑撤回）。",
    '只输出严格 JSON：{"messages":[{"senderName":"粉丝网名","text":"消息内容","recalled":false}]}',
  ].filter(Boolean).join("\n");

  const fanRaw = await sendLLMRequest(
    apiConfig,
    null,
    [
      { role: "system", content: fanSysPrompt, _debugMeta: { marker: "xhs_fangroup_npc_sys" } },
      {
        role: "user",
        content: `近期群聊记录：\n${recentLines.length > 0 ? recentLines.join("\n") : "（刚开群，大家准备暖场）"}\n\n请生成群友接话严格 JSON。`,
        _debugMeta: { marker: "xhs_fangroup_npc_user" },
      },
    ],
    [],
    { characterName: `小红书粉丝群:${group.name}` },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "fan_group_npc"], skipOutputRegex: true },
  );

  const fanParsed = parseLooseJsonObject(fanRaw);
  const rawFanMsgs = Array.isArray(fanParsed.messages) ? fanParsed.messages : [];
  for (const item of rawFanMsgs.slice(0, 5)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    let senderName = cleanText(rec.senderName ?? rec.name, 40) || "热心粉丝薯";
    if (reservedSet.has(senderName.toLowerCase())) {
      senderName = `群友薯_${Math.floor(100 + Math.random() * 899)}`;
    }
    const rawMsgText = cleanMultiline(rec.text ?? rec.content, 480);
    if (!rawMsgText) continue;
    const npcAccountId = makeXiaohongshuNpcId(senderName);
    const parsedProto = parseGroupActivityProtocols(rawMsgText);
    if (parsedProto.chainOps.length > 0 || parsedProto.pollOps.length > 0) {
      const applied = applyGroupActivityOpsFromAI({
        ownerUserId,
        scopeKind: "xhs_fan_group",
        scopeId: group.id,
        actorId: npcAccountId,
        actorName: senderName,
        actorAvatar: pickXhsDefaultAvatar(`npc:${senderName}`),
        actorKind: "npc",
        chainOps: parsedProto.chainOps,
        pollOps: parsedProto.pollOps,
      });
      for (const updatedChain of applied.updatedChains) {
        syncFanGroupActivitySnapshotV2(ownerUserId, group.id, "chain", updatedChain);
        activityChangeCount += 1;
      }
      for (const updatedPoll of applied.updatedPolls) {
        syncFanGroupActivitySnapshotV2(ownerUserId, group.id, "poll", updatedPoll);
        activityChangeCount += 1;
      }
    }
    const cleanTextMsg = parsedProto.cleanText.trim();
    if (!cleanTextMsg) continue;
    generatedBatch.push({
      senderAccountId: npcAccountId,
      senderName,
      text: cleanTextMsg,
      recalled: rec.recalled === true,
      recalledBy: "other",
    });
  }

  // 2) 若群主或群成员中存在参与当前世界的真实角色，走 100% assemblePromptPayload + 预设让角色冒泡发言并写共享记忆
  const memberCharacterAccounts = group.memberAccountIds
    .map(id => accounts.accounts[id])
    .filter((acc): acc is XhsAccountProfile =>
      Boolean(acc && acc.linkedCharacterId && isCharacterInOwnerXhsWorld(ownerUserId, acc.linkedCharacterId)),
    );
  const charAccountToSpeak =
    (ownerAcc?.linkedCharacterId && isCharacterInOwnerXhsWorld(ownerUserId, ownerAcc.linkedCharacterId) ? ownerAcc : null)
    ?? memberCharacterAccounts[0]
    ?? null;

  if (charAccountToSpeak?.linkedCharacterId) {
    const linkedChar = loadCharacters().find(c => c.id === charAccountToSpeak.linkedCharacterId);
    if (linkedChar) {
      const isMasked = isXhsAccountHiddenMask(charAccountToSpeak, ownerUserId);
      const combinedTranscript = [
        ...recentLines,
        ...generatedBatch.map(m => `[${m.senderName}] ${m.recalled ? "（撤回了一条消息）" : m.text}`),
      ].slice(-22);

      // 读取角色当前激活预设，检查 group_chat_chain_and_poll 开关（尊重用户手动关闭；自定义预设缺省时兜底）
      const charBindings = loadBindingConfig();
      const charSlot = resolveBinding(charBindings, linkedChar.id, "xiaohongshu");
      const allPresets = loadPresets();
      const charPreset =
        (charSlot.presetId ? allPresets.find(p => p.id === charSlot.presetId) ?? null : null)
        ?? allPresets.find(p => p.builtIn)
        ?? null;
      const charActivityProtocol = resolveGroupActivityProtocolInstruction(charPreset);
      const liveActivityContext = buildGroupActivityPromptContext(ownerUserId, "xhs_fan_group", group.id);
      const charActivityBlock =
        charActivityProtocol.enabled && liveActivityContext.hasActive
          ? `${charActivityProtocol.ruleText}\n\n${liveActivityContext.contextText}`
          : "";

      const charTask = [
        "<xiaohongshu_fan_group_speak>",
        `你正在以 {{char}} 的身份在小红书粉丝群「${group.name}」里看消息并冒泡发言。`,
        worldviewBlock,
        hotTrendsBlock,
        buildXhsStickerPromptHint(linkedChar.id),
        charActivityBlock,
        `你当前在群里的账号：${charAccountToSpeak.nickname}（${isMasked ? "隐藏马甲，严禁主动自爆真名" : ownerAcc?.id === charAccountToSpeak.id ? "本群群主" : "群成员"}）`,
        `群里用户账号名：${activeUser?.nickname || "用户"}`,
        "",
        "近期群聊：",
        combinedTranscript.join("\n"),
        "",
        "请输出 1~2 条符合 {{char}} 人设的简短冒泡消息（可带 [表情包:名称]；若觉得此时不想说话可输出空数组 []；偶发手滑撤回可将 recalled 设为 true）。",
        charActivityBlock
          ? "若决定参与当前进行中的接龙或投票，直接在某条发言的 text 末尾附带对应隐藏协议标记即可（也可只带协议不额外说话），系统会自动剥离协议并实时更新卡片。"
          : "",
        '只输出严格 JSON：{"messages":[{"text":"发言内容","recalled":false}]}',
        "{{xiaohongshuBilingualInstruction}}",
        "</xiaohongshu_fan_group_speak>",
      ].filter(Boolean).join("\n");

      try {
        const assembled = await assembleXhsCharacterTaskPayload({
          characterId: linkedChar.id,
          ownerUserId,
          taskIdentifier: "xhs_v2_fan_group_speak",
          taskName: "▸ 小红书 v2 · 粉丝群发言",
          taskTags: ["xiaohongshu", "xhs_fan_group"],
          builtinRuleIdentifier: "xiaohongshu_v2_fan_group",
          taskInstruction: charTask,
          extraWorldBookContext: `小红书粉丝群 ${group.name}`,
        });
        const charRaw = await sendLLMRequest(
          assembled.apiConfig,
          assembled.preset,
          assembled.messages,
          assembled.regexes,
          { characterName: `小红书粉丝群:${linkedChar.name}`, userName: assembled.userName },
          { appId: "xiaohongshu", appTags: ["xiaohongshu", "xhs_fan_group"], skipOutputRegex: true },
        );
        const charParsed = parseLooseJsonObject(charRaw);
        const charMsgs = Array.isArray(charParsed.messages) ? charParsed.messages : [];
        const spokenTexts: string[] = [];
        const charActivitySummaries: string[] = [];
        // 严守隐藏马甲防剧透：卡片参与者头像与昵称必须使用当前群内账号的伪装头像与马甲网名
        const safeCharActorAvatar = resolveXhsAccountAvatar(charAccountToSpeak, [linkedChar]);
        for (const item of charMsgs.slice(0, 2)) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const rawCharText = cleanMultiline(rec.text ?? rec.content, 480);
          if (!rawCharText) continue;
          const parsedProto = parseGroupActivityProtocols(rawCharText);
          if (charActivityProtocol.enabled && (parsedProto.chainOps.length > 0 || parsedProto.pollOps.length > 0)) {
            const applied = applyGroupActivityOpsFromAI({
              ownerUserId,
              scopeKind: "xhs_fan_group",
              scopeId: group.id,
              actorId: charAccountToSpeak.id,
              actorName: charAccountToSpeak.nickname,
              actorAvatar: safeCharActorAvatar,
              actorKind: "character",
              chainOps: parsedProto.chainOps,
              pollOps: parsedProto.pollOps,
            });
            for (const updatedChain of applied.updatedChains) {
              syncFanGroupActivitySnapshotV2(ownerUserId, group.id, "chain", updatedChain);
              activityChangeCount += 1;
              charActivitySummaries.push(`参与了接龙《${updatedChain.title}》`);
            }
            for (const updatedPoll of applied.updatedPolls) {
              syncFanGroupActivitySnapshotV2(ownerUserId, group.id, "poll", updatedPoll);
              activityChangeCount += 1;
              charActivitySummaries.push(`参与了投票《${updatedPoll.title}》`);
            }
          }
          const cleanCharText = parsedProto.cleanText.trim();
          if (!cleanCharText) continue;
          spokenTexts.push(cleanCharText);
          generatedBatch.push({
            senderAccountId: charAccountToSpeak.id,
            senderName: charAccountToSpeak.nickname,
            text: cleanCharText,
            recalled: rec.recalled === true,
            recalledBy: "other",
          });
        }
        if (spokenTexts.length > 0 || charActivitySummaries.length > 0) {
          const summaryParts: string[] = [];
          if (charActivitySummaries.length > 0) summaryParts.push(charActivitySummaries.join("、"));
          if (spokenTexts.length > 0) summaryParts.push(`说：“${spokenTexts.join(" / ")}”`);
          recordXiaohongshuFanGroupEvent({
            characterId: linkedChar.id,
            characterName: linkedChar.name,
            groupName: group.name,
            summary: `${isMasked ? `披着马甲“${charAccountToSpeak.nickname}”` : ""}在群里${summaryParts.join("，")}`,
            ownerUserId,
          });
        }
      } catch (err) {
        console.warn("[XiaohongshuV2] Fan group character speak skipped:", err);
      }
    }
  }

  const saved = appendFanGroupMessagesV2(ownerUserId, group.id, generatedBatch);
  const latestGroup =
    saved.group ?? loadXhsSocialBucket(ownerUserId).fanGroups.find(g => g.id === group.id) ?? null;
  return { group: latestGroup, addedCount: saved.added.length + activityChangeCount };
}

// ── 批次 4C：用户自发「视频笔记」AI 一键生成分镜脚本（100% 走 assembleXhsPresetTaskPayload） ──

export type XhsGeneratedUserVideoDraft = {
  title: string;
  body: string;
  tags: string[];
  videoDescription: string;
  bgmTitle: string;
  aspectMood: "warm_film" | "cool_night" | "vibrant_vlog" | "minimal_mono";
  scenes: XhsTextVideoScene[];
  durationSec: number;
};

const VALID_VIDEO_MOODS = new Set(["warm_film", "cool_night", "vibrant_vlog", "minimal_mono"]);

export async function generateUserVideoScriptWithAI(params: {
  ownerUserId?: string;
  idea: string;
  aspectMood?: string;
  sceneCount?: number;
}): Promise<XhsGeneratedUserVideoDraft> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const idea = cleanMultiline(params.idea, 600);
  if (!idea) {
    throw new ChatEngineError("请先填写视频梗概或想拍的画面想法。");
  }
  const targetCount = Math.max(3, Math.min(10, Math.round(params.sceneCount || 5)));
  const preferredMood = VALID_VIDEO_MOODS.has(params.aspectMood || "") ? params.aspectMood! : "warm_film";
  const core = loadXhsCoreBucket(ownerUserId);
  const activeUser = getActiveXhsUserAccount(ownerUserId);
  const authorName = activeUser?.nickname || "我";
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);

  const taskInstruction = [
    "<xiaohongshu_user_video_script_gen>",
    "你是小红书短视频分镜导演，正在帮用户把一段视频想法扩写成可直接发布的「文字版短视频分镜脚本」。",
    worldviewBlock,
    `作者昵称：${authorName}`,
    `用户提供的视频梗概：${idea}`,
    `目标分镜帧数：${targetCount} 帧（每帧时长 3~8 秒）`,
    `期望画面氛围风格：${preferredMood}（可选值：warm_film / cool_night / vibrant_vlog / minimal_mono）`,
    "",
    "创作要求：",
    "- 标题有小红书真实网感、简短抓人（8~28字）；正文自然口语化（30~260字）；",
    "- 每个分镜必须包含画面描写（visualDesc）、镜头/动作（cameraAction，如“特写缓推”“手持跟拍”）、台词/字幕（subtitle）、单帧时长秒数（durationSec，3~8）、配乐/音效氛围（audioAmbience，如“雨声渐起”“咖啡杯轻碰”）；",
    "- 贴合当前世界观，不要出现 AI、分镜生成、系统提示等出戏词。",
    "- 只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
    "{",
    '  "title": "视频标题",',
    '  "body": "视频配文正文",',
    '  "tags": ["标签1", "标签2", "标签3"],',
    '  "videoDescription": "一句话总览视频封面画面（可用于封面生图）",',
    '  "bgmTitle": "背景音乐名 - 氛围描述",',
    `  "aspectMood": "${preferredMood}",`,
    '  "scenes": [',
    '    {',
    '      "durationSec": 4,',
    '      "visualDesc": "具体画面描写",',
    '      "cameraAction": "镜头与动作",',
    '      "subtitle": "台词或旁白字幕",',
    '      "audioAmbience": "环境音效或配乐变化",',
    '      "stickerNote": "可选贴纸微标，无则留空"',
    "    }",
    "  ]",
    "}",
    "</xiaohongshu_user_video_script_gen>",
  ].join("\n");

  const assembled = await assembleXhsPresetTaskPayload({
    ownerUserId,
    virtualActorName: "小红书视频分镜导演",
    virtualActorPersona: "擅长将生活碎片与剧情梗概转化为高质感小红书短视频分镜脚本的站内导演。",
    taskIdentifier: "xhs_v2_user_video_script_gen",
    taskName: "▸ 小红书 v2 · 视频笔记分镜生成",
    taskTags: ["xiaohongshu", "video_script_gen"],
    taskInstruction,
    extraWorldBookContext: `小红书视频创作 ${idea.slice(0, 120)}`,
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: "小红书视频分镜生成", userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "video_script_gen"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  const rawScenes = Array.isArray(parsed.scenes) ? parsed.scenes : [];
  let cursor = 0;
  const scenes: XhsTextVideoScene[] = rawScenes
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
    .slice(0, 10)
    .map((s, idx) => {
      const rawDur = Number(s.durationSec);
      const durationSec = Number.isFinite(rawDur) ? Math.max(2, Math.min(15, Math.round(rawDur))) : 4;
      const atSec = Number(cursor.toFixed(1));
      cursor += durationSec;
      return {
        id: makeId(`uvsc_${idx + 1}`),
        atSec,
        durationSec,
        visualDesc: cleanMultiline(s.visualDesc ?? s.visual, 260) || idea.slice(0, 100),
        cameraAction: cleanText(s.cameraAction ?? s.camera, 48) || undefined,
        subtitle: cleanText(s.subtitle ?? s.line, 160) || "",
        audioAmbience: cleanText(s.audioAmbience ?? s.audio, 48) || undefined,
        stickerNote: cleanText(s.stickerNote, 36) || undefined,
      };
    });

  if (scenes.length === 0) {
    scenes.push({
      id: makeId("uvsc_1"),
      atSec: 0,
      durationSec: 4,
      visualDesc: idea.slice(0, 220),
      cameraAction: "缓慢推进",
      subtitle: idea.slice(0, 60),
      audioAmbience: "轻柔环境音",
    });
    cursor = 4;
  }

  const aspectMoodRaw = cleanText(parsed.aspectMood, 24);
  const aspectMood = (VALID_VIDEO_MOODS.has(aspectMoodRaw) ? aspectMoodRaw : preferredMood) as XhsGeneratedUserVideoDraft["aspectMood"];
  const title = cleanText(parsed.title, 80) || idea.slice(0, 22);
  const body = cleanMultiline(parsed.body, 2000) || idea;
  const tags = Array.isArray(parsed.tags)
    ? Array.from(new Set(parsed.tags.map(t => cleanText(t, 18).replace(/^#+/, "")).filter(Boolean))).slice(0, 6)
    : [];
  const videoDescription = cleanMultiline(parsed.videoDescription, 320) || scenes[0]?.visualDesc || title;
  const bgmTitle = cleanText(parsed.bgmTitle, 64) || `原声 - ${authorName}`;

  return {
    title,
    body,
    tags,
    videoDescription,
    bgmTitle,
    aspectMood,
    scenes,
    durationSec: Math.max(4, Math.round(cursor)),
  };
}

// ── 关系网重要 NPC 现身主要角色帖子评论区（复用或按需创建当前世界池轻量账号） ──

export async function generateImportantNpcCommentsForCharacterPost(params: {
  ownerUserId?: string;
  worldviewId?: string;
  authorCharacter: Character;
  note: XiaohongshuNote;
  maxCount?: number;
}): Promise<XiaohongshuComment[]> {
  const ownerUserId = params.ownerUserId || resolveCurrentXhsOwnerUserId();
  const worldviewId = params.worldviewId || resolveXhsWorldviewIdForOwner(ownerUserId);
  const { authorCharacter, note } = params;
  const maxCount = Math.max(1, Math.min(2, params.maxCount ?? 2));

  // 严守批次 4B 权限硬拦截：仅当匿名/NPC 可见且可评时触发
  if (
    !canAccountViewNote(worldviewId, note, { isNpc: true })
    || !canAccountCommentNote(worldviewId, note, { isNpc: true })
  ) {
    return [];
  }

  const existingNames = note.comments.map(c => c.authorName);
  const existingAccIds = note.comments.map(c => c.authorAccountId || c.authorId);
  const candidates = listImportantNpcsForCharacterInXhs(worldviewId, authorCharacter.id, {
    excludeNames: existingNames,
    excludeAccountIds: existingAccIds,
  });
  if (candidates.length === 0) return [];

  // 随机抽取 1~maxCount 位尚未出镜的重要 NPC（主要 NPC 已排在前面）
  const pool = candidates.slice(0, Math.min(4, candidates.length));
  const pickedCount = Math.min(pool.length, Math.random() < 0.45 && maxCount >= 2 ? 2 : 1);
  const picked = pool.slice(0, pickedCount);

  const accountByCandidate = picked.map((cand) => ({
    cand,
    account: ensureLightweightXhsAccountForImportantNpc(
      ownerUserId,
      cand.npcCharacter,
      cand.relationLabel,
      authorCharacter.name,
    ),
  }));

  const core = loadXhsCoreBucket(ownerUserId);
  const worldviewBlock = formatXhsWorldviewContext(core.worldview);
  const hotTrendsBlock = buildXhsHotTrendsPromptBlock(worldviewId, { limit: 6, mode: "xhs_internal" });
  const stickerHint = buildXhsStickerPromptHint();

  const existingCommentsPreview = note.comments
    .slice(-6)
    .map(c => `- ${c.authorName}：${c.text}`)
    .join("\n");

  const npcRosterLines = accountByCandidate.map(({ cand, account }, idx) => {
    const brief = cand.brief ? `；人设/说话风格：${cand.brief}` : "";
    return `${idx + 1}. 评论者网名「${account.nickname}」（身份：${authorCharacter.name}的「${cand.relationLabel}」${brief}）`;
  });

  const taskInstruction = [
    "<xiaohongshu_important_npc_post_comments>",
    `主要角色「${authorCharacter.name}」（小红书昵称：${note.authorName}）刚刚发布了一篇小红书笔记，TA 现实生活圈里的以下重要熟人/配角刷到了这条笔记，准备在评论区留言互动：`,
    worldviewBlock,
    hotTrendsBlock,
    stickerHint,
    "",
    "笔记内容：",
    `- 标题：${note.title}`,
    `- 正文：${note.body.slice(0, 400)}`,
    note.tags.length > 0 ? `- 标签：${note.tags.join("、")}` : "",
    note.imageDescription ? `- 配图画面：${note.imageDescription.slice(0, 180)}` : "",
    note.videoDescription ? `- 视频画面：${note.videoDescription.slice(0, 180)}` : "",
    existingCommentsPreview ? `已有评论参考：\n${existingCommentsPreview}` : "",
    "",
    "待发言的重要熟人/配角清单：",
    ...npcRosterLines,
    "",
    "要求：",
    "- 为清单中的每一位分别生成 1 条真实、口语化、有熟人默契与生活感的短评论（8~65字），严格符合各自与发帖人的关系称呼、身份定位与性格语气；",
    "- 禁止写官话、客服腔、生硬自我介绍（不要写成“作为你的助理我觉得…”），也禁止引用原文夸夸；",
    "- 可自然使用清单内的 [表情包:名称]；",
    "- 只输出严格 JSON 对象，不要 Markdown 代码块或任何解释：",
    '{"comments":[{"nickname":"完全照抄清单中的评论者网名","text":"评论正文"}]}',
    "{{xiaohongshuBilingualInstruction}}",
    "</xiaohongshu_important_npc_post_comments>",
  ].filter(Boolean).join("\n");

  const assembled = await assembleXhsPresetTaskPayload({
    ownerUserId,
    virtualActorName: `小红书熟人评论:${authorCharacter.name}`,
    taskIdentifier: "xhs_v2_important_npc_comments",
    taskName: "▸ 小红书 v2 · 重要NPC评论互动",
    taskTags: ["xiaohongshu", "npc_comment_reply"],
    taskInstruction,
    extraWorldBookContext: `小红书 ${authorCharacter.name} ${note.title} ${picked.map(p => p.npcCharacter.name).join(" ")}`,
  });

  const raw = await sendLLMRequest(
    assembled.apiConfig,
    assembled.preset,
    assembled.messages,
    assembled.regexes,
    { characterName: `小红书熟人NPC:${authorCharacter.name}`, userName: assembled.userName },
    { appId: "xiaohongshu", appTags: ["xiaohongshu", "npc_comment_reply"], skipOutputRegex: true },
  );

  const parsed = parseLooseJsonObject(raw);
  const rawComments = Array.isArray(parsed.comments) ? parsed.comments : [];
  const results: XiaohongshuComment[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < rawComments.length; i += 1) {
    const item = rawComments[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const text = cleanMultiline(rec.text ?? rec.content, 360);
    if (!text) continue;
    const rawNick = cleanText(rec.nickname ?? rec.authorName ?? rec.name, 40).toLowerCase();
    const matched =
      accountByCandidate.find(
        entry =>
          !usedIds.has(entry.account.id)
          && (
            entry.account.nickname.toLowerCase() === rawNick
            || entry.cand.npcCharacter.name.toLowerCase() === rawNick
          ),
      )
      ?? accountByCandidate.find(entry => !usedIds.has(entry.account.id));
    if (!matched) continue;
    usedIds.add(matched.account.id);

    const isFormalChar = matched.account.kind === "character_main" && Boolean(matched.account.linkedCharacterId);
    results.push(
      makeXiaohongshuComment({
        noteId: note.id,
        authorType: isFormalChar ? "character" : "npc",
        authorId: isFormalChar ? matched.account.linkedCharacterId! : matched.account.id,
        authorAccountId: matched.account.id,
        authorName: matched.account.nickname,
        text,
        unread: false,
      }),
    );
  }

  return results;
}
